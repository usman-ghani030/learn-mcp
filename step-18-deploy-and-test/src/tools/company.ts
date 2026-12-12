import { requireScopes, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  createOrganizationInvitation,
  listUserCompanies,
  removeOrganizationMember,
} from "../auth/better-auth.js";
import {
  getTenantSettings,
  upsertTenantSettings,
  type TenantSettingsRecord,
} from "../db/queries.js";
import { recordSecurityAudit } from "../security/audit.js";
import { enforceDestructiveConfirmation } from "../security/confirmation.js";
import {
  requireAdminRole,
  tenantKey,
  type TenantContext,
} from "../tenant/context.js";
import {
  enforceWriteRateLimit,
  formatToolError,
  type RunTenantDbFn,
} from "./shared.js";

/**
 * Registers company lifecycle & settings tools:
 * - `list_my_companies`: lists memberships cleanly and explains reconnect-to-switch.
 * - `get_company_settings`: KV-cached under `tenantKey(ctx, "settings")` backed by Postgres.
 * - `update_company_settings`: admin-only Postgres update + KV cache invalidation.
 * - `invite_member`: admin-only Better Auth D1 invitation returning `/accept-invitation` link.
 * - `remove_member`: admin-only D1 membership removal + immediate session cleanup.
 * None of these tools accept `org_id` or `user_id` as input.
 */
export function registerCompanyTools(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  ctx: TenantContext,
  onSettingsChanged?: () => Promise<void> | void,
) {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my Stockroom companies",
      description:
        "List all Stockroom companies you belong to and show which workspace your current OAuth token is bound to. A token speaks for one company for its entire lifetime: reconnect and choose another company at sign-in to switch workspaces.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        activeOrgId: z.string(),
        activeOrgName: z.string(),
        role: z.string(),
        tier: z.enum(["shared", "enterprise"]),
        companies: z.array(
          z.object({
            orgId: z.string(),
            orgName: z.string(),
            slug: z.string(),
            role: z.string(),
            tier: z.string(),
            isActive: z.boolean(),
          }),
        ),
        switchInstruction: z.string(),
      }),
      scopeChallenge: requireScopes("sales:read"),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const companies = await listUserCompanies(
          env.AUTH_DB,
          ctx.userId,
          ctx.orgId,
        );
        const switchInstruction =
          "Tokens are permanently bound to one company. Reconnect this connector in Claude or ChatGPT and pick another workspace on the sign-in/consent screen to switch.";

        return {
          structuredContent: {
            activeOrgId: ctx.orgId,
            activeOrgName: ctx.orgName,
            role: ctx.role,
            tier: ctx.tier,
            companies,
            switchInstruction,
          },
          content: [
            {
              type: "text" as const,
              text: [
                `Active workspace: ${ctx.orgName} (${ctx.orgId}, role: ${ctx.role}, tier: ${ctx.tier})`,
                ...companies.map(
                  (c) =>
                    `- ${c.orgName} [${c.role}, ${c.tier}]${c.isActive ? " (ACTIVE)" : ""}`,
                ),
                switchInstruction,
              ].join("\n"),
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read your active company's currency, fiscal year start month, and high-value order threshold. Reads from the tenant-prefixed KV cache (`org:<orgId>:settings`) and falls back to Postgres.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        orgId: z.string(),
        orgName: z.string(),
        tier: z.enum(["shared", "enterprise"]),
        cacheHit: z.boolean(),
        currency: z.string(),
        fiscalYearStartMonth: z.number(),
        highValueThresholdCents: z.number(),
        updatedAt: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const cacheKey = tenantKey(ctx, "settings");
        const kv = env.TENANT_SETTINGS;
        if (kv) {
          const cached = await kv.get<TenantSettingsRecord>(cacheKey, "json");
          if (cached) {
            return {
              structuredContent: {
                orgId: ctx.orgId,
                orgName: ctx.orgName,
                tier: ctx.tier,
                cacheHit: true,
                ...cached,
              },
              content: [
                {
                  type: "text" as const,
                  text: `Settings for ${ctx.orgName} (KV cache hit): currency=${cached.currency}, fiscalYearStartMonth=${cached.fiscalYearStartMonth}, highValueThresholdCents=${cached.highValueThresholdCents}.`,
                },
              ],
            };
          }
        }

        const { result, source } = await runForTenant((db) =>
          getTenantSettings(db, ctx.orgId),
        );
        if (kv) {
          await kv.put(cacheKey, JSON.stringify(result), { expirationTtl: 300 });
        }

        return {
          structuredContent: {
            orgId: ctx.orgId,
            orgName: ctx.orgName,
            tier: ctx.tier,
            cacheHit: false,
            ...result,
          },
          content: [
            {
              type: "text" as const,
              text: `Settings for ${ctx.orgName} (${source}): currency=${result.currency}, fiscalYearStartMonth=${result.fiscalYearStartMonth}, highValueThresholdCents=${result.highValueThresholdCents}.`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings (admin only)",
      description:
        "Admin-only tool that updates your company's currency, fiscal year start month, and high-value threshold in Postgres and invalidates the tenant KV cache.",
      inputSchema: z.object({
        currency: z
          .string()
          .regex(/^[A-Z]{3}$/, "Use an uppercase 3-letter ISO currency code like USD or PKR.")
          .describe("3-letter uppercase currency code (e.g. USD, PKR, EUR)."),
        fiscalYearStartMonth: z
          .number()
          .int()
          .min(1)
          .max(12)
          .describe("Fiscal year start month (1-12)."),
        highValueThresholdCents: z
          .number()
          .int()
          .min(0)
          .max(100_000_000)
          .describe("High-value order threshold in cents (>= 0)."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        orgName: z.string(),
        currency: z.string(),
        fiscalYearStartMonth: z.number(),
        highValueThresholdCents: z.number(),
        updatedAt: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ currency, fiscalYearStartMonth, highValueThresholdCents }) => {
      try {
        await enforceWriteRateLimit(env, ctx, "update_company_settings");
        requireAdminRole(ctx);

        const { result } = await runForTenant((db) =>
          upsertTenantSettings(db, ctx.orgId, {
            currency,
            fiscalYearStartMonth,
            highValueThresholdCents,
          }),
        );

        const kv = env.TENANT_SETTINGS;
        if (kv) {
          await kv.delete(tenantKey(ctx, "settings"));
        }

        await onSettingsChanged?.();

        return {
          structuredContent: {
            orgId: ctx.orgId,
            orgName: ctx.orgName,
            ...result,
          },
          content: [
            {
              type: "text" as const,
              text: `Updated settings for ${ctx.orgName}: currency=${result.currency}, fiscalYearStartMonth=${result.fiscalYearStartMonth}, highValueThresholdCents=${result.highValueThresholdCents}.`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite company member (admin only)",
      description:
        "Admin-only tool that creates a pending company invitation in Better Auth and returns the `/accept-invitation` URL for the invitee to accept once signed in with that exact email.",
      inputSchema: z.object({
        email: z
          .string()
          .email("Provide a valid email address.")
          .max(254)
          .describe("Email address of the person to invite."),
        role: z
          .enum(["member", "admin"])
          .default("member")
          .describe("Role assigned upon acceptance: 'member' or 'admin'."),
      }),
      outputSchema: z.object({
        invitationId: z.string(),
        orgId: z.string(),
        email: z.string(),
        role: z.string(),
        expiresAt: z.string(),
        acceptUrl: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      try {
        await enforceWriteRateLimit(env, ctx, "invite_member");
        requireAdminRole(ctx);

        const invitation = await createOrganizationInvitation(
          env.AUTH_DB,
          ctx.orgId,
          ctx.userId,
          email,
          role,
        );
        const baseUrl = env.BETTER_AUTH_URL.replace(/\/+$/, "");
        const acceptUrl = `${baseUrl}/accept-invitation?id=${encodeURIComponent(invitation.invitationId)}`;

        return {
          structuredContent: {
            ...invitation,
            acceptUrl,
          },
          content: [
            {
              type: "text" as const,
              text: `Invitation ${invitation.invitationId} created for ${invitation.email} (${invitation.role}) in ${ctx.orgName}. Share this acceptance URL (requires signing in with ${invitation.email}): ${acceptUrl}`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove company member (admin only, confirmation required)",
      description:
        "Admin-only destructive action: removes a member by email from your active company and revokes their active company session. Requires elicitation or two-call confirmation typing the member email.",
      inputSchema: z.object({
        email: z
          .string()
          .email("Provide a valid member email address.")
          .max(254)
          .describe("Email of the member to remove from this company."),
        confirmationToken: z
          .string()
          .min(10)
          .max(4096)
          .optional()
          .describe("Sealed confirmation token (two-call fallback clients)."),
        confirmationPhrase: z
          .string()
          .min(1)
          .max(254)
          .optional()
          .describe("Exact member email typed to confirm removal."),
      }),
      scopeChallenge: requireScopes("sales:write"),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, confirmationToken, confirmationPhrase }, reqCtx) => {
      const started = Date.now();
      try {
        await enforceWriteRateLimit(env, ctx, "remove_member");
        requireAdminRole(ctx);

        const normalizedEmail = email.trim().toLowerCase();
        const confirm = await enforceDestructiveConfirmation({
          env,
          caller: ctx,
          ctx: reqCtx,
          supportsElicitation: Boolean(
            server.server.getClientCapabilities()?.elicitation,
          ),
          toolName: "remove_member",
          actionArgs: { email: normalizedEmail },
          expectedPhrase: normalizedEmail,
          summary: `Remove member '${normalizedEmail}' from ${ctx.orgName} and immediately revoke their active sessions.`,
          confirmationToken,
          confirmationPhrase: confirmationPhrase?.trim().toLowerCase(),
        });

        if (!confirm.confirmed) {
          await recordSecurityAudit(runForTenant, ctx, {
            toolName: "remove_member",
            outcome: "confirmation_required",
            durationMs: Date.now() - started,
            detailSummary: `Awaiting confirmation to remove member ${normalizedEmail}.`,
          });
          return confirm.response;
        }

        const removed = await removeOrganizationMember(
          env.AUTH_DB,
          ctx.orgId,
          normalizedEmail,
          ctx.userId,
        );

        await recordSecurityAudit(runForTenant, ctx, {
          toolName: "remove_member",
          outcome: "allowed",
          durationMs: Date.now() - started,
          detailSummary: `Removed member ${removed.removedEmail}.`,
        });

        return {
          structuredContent: {
            orgId: ctx.orgId,
            removedEmail: removed.removedEmail,
          },
          content: [
            {
              type: "text" as const,
              text: `Removed ${removed.removedEmail} from ${ctx.orgName}; their next MCP request will be rejected with 403 Forbidden.`,
            },
          ],
        };
      } catch (err) {
        await recordSecurityAudit(runForTenant, ctx, {
          toolName: "remove_member",
          outcome: "denied",
          durationMs: Date.now() - started,
          detailSummary: `remove_member denied: ${err instanceof Error ? err.message : "error"}`,
        });
        return formatToolError(err);
      }
    },
  );
}
