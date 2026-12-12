import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { upsertCompanyPlaybook } from "../db/queries.js";
import { COMPANY_SKILL_URI } from "../skills/source.js";
import { requireAdminRole, type TenantContext } from "../tenant/context.js";
import {
  enforceWriteRateLimit,
  formatToolError,
  type RunTenantDbFn,
} from "./shared.js";

/**
 * Registers `update_company_playbook`: admin-only structured updater for the
 * company's `company-playbook` skill (`monthlyTargetCents`, `salesTargetsNote`,
 * `productTermsNote`, `signOffStepsNote`) backed by RLS-protected Postgres.
 * Triggers `notifications/resources/list_changed` when available so clients
 * re-check the updated skill digest and re-approve before running it.
 */
export function registerPlaybookTools(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  ctx: TenantContext,
  onPlaybookChanged?: () => Promise<void> | void,
) {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company sales playbook (admin only)",
      description:
        "Admin-only tool that updates the signed-in company's `company-playbook` skill data (monthly revenue target plus concise notes for sales targets, product terms, and discount sign-off steps). Updating increments the playbook version and SHA-256 digest so clients re-approve the changed skill.",
      inputSchema: z.object({
        monthlyTargetCents: z
          .number()
          .int()
          .min(0)
          .max(1_000_000_000)
          .describe("Monthly non-cancelled revenue target in minor units (cents >= 0)."),
        salesTargetsNote: z
          .string()
          .trim()
          .min(5, "Provide a concise sales target summary (5-500 chars).")
          .max(500, "Keep salesTargetsNote within 500 characters.")
          .describe("Concise sales target focus note (5-500 characters)."),
        productTermsNote: z
          .string()
          .trim()
          .min(5, "Provide a concise product terms note (5-500 chars).")
          .max(500, "Keep productTermsNote within 500 characters.")
          .describe("Concise product/fulfillment terms note (5-500 characters)."),
        signOffStepsNote: z
          .string()
          .trim()
          .min(5, "Provide a concise discount sign-off rule (5-500 chars).")
          .max(500, "Keep signOffStepsNote within 500 characters.")
          .describe("Concise approval / sign-off threshold note (5-500 characters)."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        orgName: z.string(),
        skillUri: z.string(),
        monthlyTargetCents: z.number(),
        salesTargetsNote: z.string(),
        productTermsNote: z.string(),
        signOffStepsNote: z.string(),
        version: z.number(),
        updatedAt: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({
      monthlyTargetCents,
      salesTargetsNote,
      productTermsNote,
      signOffStepsNote,
    }) => {
      try {
        await enforceWriteRateLimit(env, ctx, "update_company_playbook");
        requireAdminRole(ctx);

        const { result } = await runForTenant((db) =>
          upsertCompanyPlaybook(db, ctx.orgId, {
            monthlyTargetCents,
            salesTargetsNote,
            productTermsNote,
            signOffStepsNote,
          }),
        );

        await onPlaybookChanged?.();

        return {
          structuredContent: {
            orgId: ctx.orgId,
            orgName: ctx.orgName,
            skillUri: COMPANY_SKILL_URI,
            ...result,
          },
          content: [
            {
              type: "text" as const,
              text: `Updated \`company-playbook\` (v${result.version}) for ${ctx.orgName} at ${COMPANY_SKILL_URI}: monthlyTargetCents=${result.monthlyTargetCents}.`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
