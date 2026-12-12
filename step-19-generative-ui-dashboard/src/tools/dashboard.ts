import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getUserStateStub } from "../durable-objects/user-state.js";
import { KPI_CARD_URI } from "../resources/ui.js";
import { sanitizeUntrustedText } from "../security/untrusted.js";
import type { TenantContext } from "../tenant/context.js";
import { formatToolError, type RunTenantDbFn } from "./shared.js";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Registers Step 19 `get_dashboard_overview`: composes live Neon sales KPIs,
 * recent background Queue import statuses, recent Workflow report tasks, and the
 * signed-in user's `UserState` Durable Object draft order into the
 * `ui://stockroom/kpi-card.html` executive widget.
 */
export function registerDashboardTools(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  registerAppTool(
    server,
    "get_dashboard_overview",
    {
      title: "Executive sales KPIs & workspace overview (KPI Dashboard widget)",
      description:
        "Return a compact multi-source executive dashboard card (`ui://stockroom/kpi-card.html`) combining the signed-in company's Neon sales KPIs (revenue, order count, average order value, pending count, top customer), active UserState draft order lines, recent bulk CSV import Queue jobs, and recent sales report Workflow runs. Choose this widget when the user asks for an overall health check, quarter/month KPI overview, pending imports plus draft status, or an executive briefing.",
      inputSchema: z.object({
        fromDate: z
          .string()
          .regex(DATE_PATTERN, "Use YYYY-MM-DD date format")
          .optional()
          .describe("Optional inclusive start date (YYYY-MM-DD)."),
        toDate: z
          .string()
          .regex(DATE_PATTERN, "Use YYYY-MM-DD date format")
          .optional()
          .describe("Optional inclusive end date (YYYY-MM-DD)."),
        periodLabel: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("Human-readable label for the requested period (e.g. '2026 YTD' or 'Q3 2026')."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        orgName: z.string(),
        periodLabel: z.string(),
        connectionSource: z.string(),
        kpis: z.object({
          orderCount: z.number(),
          pendingCount: z.number(),
          totalUnits: z.number(),
          revenueCents: z.number(),
          avgOrderCents: z.number(),
          topCustomerName: z.string().nullable(),
        }),
        workspace: z.object({
          draftItemCount: z.number(),
          draftCustomerId: z.string().nullable(),
          recentImports: z.array(
            z.object({
              importId: z.string(),
              status: z.string(),
              rowsDone: z.number(),
              totalRows: z.number(),
            }),
          ),
          recentReports: z.array(
            z.object({
              runId: z.string(),
              status: z.string(),
              reportYear: z.number(),
              progressPct: z.number(),
            }),
          ),
        }),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: KPI_CARD_URI,
        },
      },
    },
    async ({ fromDate, toDate, periodLabel }) => {
      try {
        const draftPromise = (async () => {
          try {
            const rawEnv = env as unknown as {
              USER_STATE?: DurableObjectNamespace;
            };
            if (!rawEnv.USER_STATE) return null;
            return await getUserStateStub(env, caller).getDraft();
          } catch {
            return null;
          }
        })();

        const dbOut = await runForTenant(async (db) => {
          const params: unknown[] = [caller.orgId];
          const dateClauses: string[] = [];
          if (fromDate) {
            params.push(fromDate);
            dateClauses.push(`o.order_date >= $${params.length}::date`);
          }
          if (toDate) {
            params.push(toDate);
            dateClauses.push(`o.order_date <= $${params.length}::date`);
          }
          const dateSql =
            dateClauses.length > 0 ? `AND ${dateClauses.join(" AND ")}` : "";

          const totalsRows = await db.query<{
            orderCount: number;
            pendingCount: number;
            totalUnits: number;
            revenueCents: number;
          }>(
            `SELECT
               COUNT(DISTINCT o.order_id) FILTER (WHERE o.status <> 'cancelled')::int AS "orderCount",
               COUNT(DISTINCT o.order_id) FILTER (WHERE o.status = 'pending')::int AS "pendingCount",
               COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN oi.quantity ELSE 0 END), 0)::int AS "totalUnits",
               COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN oi.quantity * oi.unit_price_cents ELSE 0 END), 0)::int AS "revenueCents"
             FROM public.orders o
             LEFT JOIN public.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             WHERE o.org_id = $1 ${dateSql}`,
            params,
          );

          const topCustRows = await db.query<{ customerName: string }>(
            `SELECT c.name AS "customerName"
             FROM public.orders o
             JOIN public.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
             JOIN public.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             WHERE o.org_id = $1 AND o.status <> 'cancelled' ${dateSql}
             GROUP BY c.customer_id, c.name
             ORDER BY SUM(oi.quantity * oi.unit_price_cents) DESC
             LIMIT 1`,
            params,
          );

          let recentImports: Array<{
            importId: string;
            status: string;
            rowsDone: number;
            totalRows: number;
          }> = [];
          try {
            recentImports = await db.query(
              `SELECT
                 import_id AS "importId",
                 status,
                 rows_done::int AS "rowsDone",
                 total_rows::int AS "totalRows"
               FROM public.imports
               WHERE org_id = $1
               ORDER BY created_at DESC
               LIMIT 3`,
              [caller.orgId],
            );
          } catch {
            recentImports = [];
          }

          let recentReports: Array<{
            runId: string;
            status: string;
            reportYear: number;
            progressPct: number;
          }> = [];
          try {
            recentReports = await db.query(
              `SELECT
                 run_id AS "runId",
                 status,
                 report_year::int AS "reportYear",
                 progress_pct::int AS "progressPct"
               FROM public.reports
               WHERE org_id = $1
               ORDER BY created_at DESC
               LIMIT 3`,
              [caller.orgId],
            );
          } catch {
            recentReports = [];
          }

          const t = totalsRows[0] ?? {
            orderCount: 0,
            pendingCount: 0,
            totalUnits: 0,
            revenueCents: 0,
          };
          const avgOrderCents =
            t.orderCount > 0 ? Math.round(t.revenueCents / t.orderCount) : 0;

          return {
            kpis: {
              orderCount: t.orderCount,
              pendingCount: t.pendingCount,
              totalUnits: t.totalUnits,
              revenueCents: t.revenueCents,
              avgOrderCents,
              topCustomerName: topCustRows[0]?.customerName
                ? sanitizeUntrustedText(topCustRows[0].customerName)
                : null,
            },
            recentImports,
            recentReports,
          };
        });

        const draft = await draftPromise;
        const resolvedPeriod =
          periodLabel ??
          (fromDate || toDate
            ? `${fromDate ?? "start"} to ${toDate ?? "today"}`
            : "All recorded dates");

        const payload = {
          orgId: caller.orgId,
          orgName: caller.orgName,
          periodLabel: resolvedPeriod,
          connectionSource: dbOut.source,
          kpis: dbOut.result.kpis,
          workspace: {
            draftItemCount: draft?.items.length ?? 0,
            draftCustomerId: draft?.customerId ?? null,
            recentImports: dbOut.result.recentImports,
            recentReports: dbOut.result.recentReports,
          },
        };

        return {
          content: [
            {
              type: "text" as const,
              text:
                `${caller.orgName} (${resolvedPeriod}): ${payload.kpis.orderCount} non-cancelled order(s) ` +
                `(${payload.kpis.pendingCount} pending), ${payload.kpis.totalUnits} units, ` +
                `$${(payload.kpis.revenueCents / 100).toFixed(2)} revenue, ` +
                `${payload.workspace.draftItemCount} active draft line(s), ` +
                `${payload.workspace.recentImports.length} recent import(s), ` +
                `${payload.workspace.recentReports.length} report run(s). Rendered KPI Dashboard widget.`,
            },
          ],
          structuredContent: payload,
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
