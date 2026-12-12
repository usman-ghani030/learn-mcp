import type { McpServer } from "@modelcontextprotocol/server";
import { getCompanyBillingStub } from "../durable-objects/user-state.js";
import type { TenantContext } from "../tenant/context.js";
import {
  routeForTenant,
  type TenantDbEnv,
  type TenantRouterRunner,
} from "../tenant/router.js";
import type { RunTenantDbFn } from "../tools/shared.js";
import {
  BILLING_PLANS,
  getPlanSpec,
  isChatGptListingMode,
  resolveToolQuotaWeight,
  type PlanId,
  type SubscriptionStatus,
} from "./plans.js";

const QUOTA_EXEMPT_TOOLS = new Set([
  "get_my_plan",
  "request_plan_upgrade",
  "list_my_companies",
]);

export interface CompanySubscriptionState {
  orgId: string;
  planId: PlanId;
  status: SubscriptionStatus;
  lastEventCreatedAt: number;
}

export async function loadCompanySubscription(
  runForTenant: RunTenantDbFn,
  orgId: string,
): Promise<CompanySubscriptionState> {
  try {
    const out = await runForTenant(async (db) => {
      try {
        const rows = await db.query<{
          planId: PlanId;
          status: SubscriptionStatus;
          lastEventCreatedAt: number;
        }>(
          `SELECT
             plan_id AS "planId",
             status,
             last_event_created_at::bigint AS "lastEventCreatedAt"
           FROM public.company_subscriptions
           WHERE org_id = $1
           LIMIT 1`,
          [orgId],
        );
        return rows[0] ?? null;
      } catch {
        return null;
      }
    });
    if (out.result) {
      return {
        orgId,
        planId: getPlanSpec(out.result.planId).planId,
        status: out.result.status,
        lastEventCreatedAt: Number(out.result.lastEventCreatedAt ?? 0),
      };
    }
  } catch {
    // Default cleanly to free active plan when DB is absent in lightweight unit stubs.
  }

  return {
    orgId,
    planId: "free",
    status: "active",
    lastEventCreatedAt: 0,
  };
}

/**
 * Runtime authority + billing status re-check used inside Queues and Workflows
 * right before mutating or publishing work, so a cancelled subscription stops
 * queued jobs immediately.
 */
export async function verifySubscriptionActiveAtRuntime(
  env: Env,
  ctx: TenantContext,
  runTenant?: TenantRouterRunner,
): Promise<{ active: boolean; status: SubscriptionStatus; planId: PlanId }> {
  const sub = await loadCompanySubscription(
    (fn) =>
      routeForTenant(ctx, env as unknown as TenantDbEnv, fn, runTenant),
    ctx.orgId,
  );
  const rawEnv = env as unknown as Record<string, unknown>;
  if (rawEnv.COMPANY_BILLING) {
    const usage = await getCompanyBillingStub(env, ctx.orgId).getUsage(
      ctx.orgId,
      sub.planId,
      sub.status,
    );
    return {
      active: usage.status === "active",
      status: usage.status,
      planId: usage.planId,
    };
  }
  return {
    active: sub.status === "active",
    status: sub.status,
    planId: sub.planId,
  };
}

/**
 * Wraps `server.registerTool` cleanly before `instrumentServerTools` so every
 * company-scoped tool call checks subscription status and consumes monthly
 * quota atomically inside `CompanyBilling` (`org:<orgId>` DO).
 */
export function enforceBillingOnServerTools(
  server: McpServer,
  env: Env,
  caller: TenantContext,
  runForTenant: RunTenantDbFn,
): void {
  const origRegisterTool = server.registerTool.bind(server);

  server.registerTool = ((
    name: string,
    config: Parameters<McpServer["registerTool"]>[1],
    cb: (...args: unknown[]) => Promise<unknown>,
  ) => {
    if (QUOTA_EXEMPT_TOOLS.has(name)) {
      return (origRegisterTool as (...a: unknown[]) => unknown)(name, config, cb);
    }

    const guardedCb = async (...cbArgs: unknown[]) => {
      const rawEnv = env as unknown as Record<string, unknown>;
      if (!rawEnv.COMPANY_BILLING) {
        return cb(...cbArgs);
      }

      const argsObj =
        cbArgs[0] && typeof cbArgs[0] === "object"
          ? (cbArgs[0] as Record<string, unknown>)
          : {};
      const weight = resolveToolQuotaWeight(name, argsObj);
      const sub = await loadCompanySubscription(runForTenant, caller.orgId);
      const decision = await getCompanyBillingStub(
        env,
        caller.orgId,
      ).checkAndConsumeQuota({
        orgId: caller.orgId,
        planId: sub.planId,
        status: sub.status,
        weight,
      });

      if (!decision.allowed) {
        const listingMode = isChatGptListingMode(rawEnv);
        const upgradeHint = listingMode
          ? "Contact your company administrator to adjust your workspace quota."
          : `Call \`request_plan_upgrade\` or \`get_my_plan\` to upgrade from ${BILLING_PLANS[decision.planId].displayName}.`;
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `${decision.reason ?? "Monthly plan quota reached."} ${upgradeHint}`,
            },
          ],
        };
      }

      return cb(...cbArgs);
    };

    return (origRegisterTool as (...a: unknown[]) => unknown)(
      name,
      config,
      guardedCb,
    );
  }) as McpServer["registerTool"];
}
