import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import {
  inputRequired,
  requireScopes,
  type McpServer,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  BILLING_PLANS,
  currentBillingMonth,
  getPlanSpec,
  isChatGptListingMode,
} from "../billing/plans.js";
import { loadCompanySubscription } from "../billing/guard.js";
import { createCheckoutSessionForCompany } from "../billing/stripe.js";
import { DomainValidationError } from "../db/client.js";
import { getCompanyBillingStub } from "../durable-objects/user-state.js";
import { PLAN_STATUS_URI } from "../resources/ui.js";
import { requireAdminRole, type TenantContext } from "../tenant/context.js";
import { formatToolError, type RunTenantDbFn } from "./shared.js";

/**
 * Registers Step 20 billing tools:
 * - `get_my_plan` (read-only, renders `PlanStatus` widget with live Durable Object usage)
 * - `request_plan_upgrade` (owner/admin only, returns URL-mode elicitation or clickable Stripe Checkout link)
 */
export function registerBillingTools(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Get company plan & monthly usage (Plan Status widget)",
      description:
        "Show the signed-in company's active subscription plan, monthly call usage, and remaining quota inside the interactive Plan & Usage widget (`ui://stockroom/plan-status.html`). Exempt from quota lockout so users at 100% can always inspect usage.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        orgId: z.string(),
        orgName: z.string(),
        planId: z.enum(["free", "pro", "team"]),
        displayName: z.string(),
        status: z.enum(["active", "past_due", "cancelled"]),
        periodMonth: z.string(),
        usedCalls: z.number(),
        monthlyLimit: z.number(),
        remainingCalls: z.number(),
        listingMode: z.boolean(),
        plans: z
          .array(
            z.object({
              planId: z.string(),
              displayName: z.string(),
              monthlyPriceCents: z.number(),
              monthlyToolLimit: z.number(),
              monthlyReportLimit: z.number(),
              monthlyImportLimit: z.number(),
            }),
          )
          .optional(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PLAN_STATUS_URI,
        },
      },
    },
    async () => {
      try {
        const sub = await loadCompanySubscription(runForTenant, caller.orgId);
        const rawEnv = env as unknown as Record<string, unknown>;
        const listingMode = isChatGptListingMode(rawEnv);

        const usage = rawEnv.COMPANY_BILLING
          ? await getCompanyBillingStub(env, caller.orgId).getUsage(
              caller.orgId,
              sub.planId,
              sub.status,
              currentBillingMonth(),
            )
          : {
              orgId: caller.orgId,
              planId: sub.planId,
              status: sub.status,
              periodMonth: currentBillingMonth(),
              usedCalls: 0,
              monthlyLimit: getPlanSpec(sub.planId).monthlyToolLimit,
              remainingCalls: getPlanSpec(sub.planId).monthlyToolLimit,
            };

        const spec = getPlanSpec(usage.planId);
        const payload = {
          orgId: caller.orgId,
          orgName: caller.orgName,
          planId: usage.planId,
          displayName: spec.displayName,
          status: usage.status,
          periodMonth: usage.periodMonth,
          usedCalls: usage.usedCalls,
          monthlyLimit: usage.monthlyLimit,
          remainingCalls: usage.remainingCalls,
          listingMode,
          ...(listingMode
            ? {}
            : { plans: Object.values(BILLING_PLANS) }),
        };

        return {
          content: [
            {
              type: "text" as const,
              text: `${caller.orgName}: ${spec.displayName} (${usage.status}) — ${usage.usedCalls}/${usage.monthlyLimit} calls used (${usage.remainingCalls} remaining for ${usage.periodMonth}).`,
            },
          ],
          structuredContent: payload,
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "request_plan_upgrade",
    {
      title: "Upgrade company plan on Stripe",
      description:
        "Owner/admin only: creates a server-tracked Stripe Checkout Session (test mode) for the signed-in company (`pro` or `team`) and directs payment outside the chat via URL-mode elicitation or clickable Checkout link. Never collects payment details in a form.",
      inputSchema: z.object({
        targetPlan: z
          .enum(["pro", "team"])
          .describe("Paid plan to upgrade to: 'pro' ($29/mo) or 'team' ($99/mo)."),
        confirmReturn: z
          .boolean()
          .optional()
          .describe("Set true after completing Stripe Checkout if retrying manually."),
      }),
      scopeChallenge: requireScopes("sales:write"),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ targetPlan }, ctx) => {
      try {
        requireAdminRole(caller);

        const rawEnv = env as unknown as Record<string, unknown>;
        if (isChatGptListingMode(rawEnv)) {
          throw new DomainValidationError(
            "In-chat upgrade links are disabled in ChatGPT directory mode. Manage subscriptions in your Stockroom web portal.",
          );
        }

        const session = await createCheckoutSessionForCompany(
          env,
          caller,
          runForTenant,
          targetPlan,
        );
        const spec = getPlanSpec(targetPlan);
        const supportsElicitation = Boolean(
          ctx.mcpReq &&
            (ctx as { clientCaps?: { elicitation?: unknown } }).clientCaps
              ?.elicitation,
        );

        if (supportsElicitation) {
          return inputRequired({
            inputRequests: {
              checkout: inputRequired.elicitUrl({
                message: `Complete ${spec.displayName} ($${(spec.monthlyPriceCents / 100).toFixed(2)}/mo) payment on Stripe Checkout for ${caller.orgName}. Your plan updates automatically once Stripe confirms the webhook.`,
                url: session.checkoutUrl,
              }),
            },
          });
        }

        return {
          content: [
            {
              type: "text" as const,
              text: [
                `Open Stripe Checkout outside the chat to upgrade ${caller.orgName} to ${spec.displayName} ($${(spec.monthlyPriceCents / 100).toFixed(2)}/mo):`,
                session.checkoutUrl,
                `Checkout Session ID: ${session.sessionId} (company plan upgrades only after Stripe signs and delivers checkout.session.completed).`,
              ].join("\n"),
            },
          ],
          structuredContent: {
            orgId: caller.orgId,
            planId: targetPlan,
            sessionId: session.sessionId,
            checkoutUrl: session.checkoutUrl,
            mode: session.mode,
          },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
