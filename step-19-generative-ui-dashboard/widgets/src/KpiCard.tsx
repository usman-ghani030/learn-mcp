import {
  formatMoney,
  MetricGrid,
  StatusBadge,
  WidgetCard,
} from "./components.js";
import { useMcpAppWidget } from "./mcp-app-host.js";

export interface DashboardOverviewPayload {
  orgId: string;
  orgName: string;
  periodLabel: string;
  connectionSource: string;
  kpis: {
    orderCount: number;
    pendingCount: number;
    totalUnits: number;
    revenueCents: number;
    avgOrderCents: number;
    topCustomerName: string | null;
  };
  workspace: {
    draftItemCount: number;
    draftCustomerId: string | null;
    recentImports: Array<{
      importId: string;
      status: string;
      rowsDone: number;
      totalRows: number;
    }>;
    recentReports: Array<{
      runId: string;
      status: string;
      reportYear: number;
      progressPct: number;
    }>;
  };
}

function statusTone(status: string): "ok" | "warn" | "danger" | "default" {
  if (status === "completed" || status === "published") return "ok";
  if (status === "failed" || status === "refused" || status === "cancelled") {
    return "danger";
  }
  if (
    status === "queued" ||
    status === "processing" ||
    status === "working" ||
    status === "input_required" ||
    status === "waiting_approval"
  ) {
    return "warn";
  }
  return "default";
}

export function KpiCard() {
  const { data, setData, busy, error, callTool, sendMessage } =
    useMcpAppWidget<DashboardOverviewPayload>("StockroomKpiDashboard");

  async function refreshOverview() {
    const next = await callTool<DashboardOverviewPayload>(
      "get_dashboard_overview",
      data?.periodLabel ? { periodLabel: data.periodLabel } : {},
    );
    if (next) setData(next);
  }

  return (
    <WidgetCard
      title="Executive Sales & Workspace Pulse"
      subtitle={
        data
          ? `${data.orgName} — ${data.periodLabel}`
          : "Loading multi-source Stockroom dashboard..."
      }
      error={error}
      actions={
        <>
          <button
            type="button"
            disabled={busy}
            className="pill"
            onClick={() => void refreshOverview()}
          >
            Refresh KPIs
          </button>
          <button
            type="button"
            disabled={busy}
            className="pill"
            onClick={() =>
              void sendMessage(
                "Plot monthly sales revenue in the Sales Chart widget.",
              )
            }
          >
            Sales Chart
          </button>
          <button
            type="button"
            disabled={busy}
            className="pill"
            onClick={() =>
              void sendMessage(
                "Show pending and recent orders in the Orders Table widget.",
              )
            }
          >
            Orders Table
          </button>
        </>
      }
    >
      {data ? (
        <>
          <MetricGrid
            items={[
              {
                label: "Total Revenue",
                value: formatMoney(data.kpis.revenueCents),
                tone: "ok",
              },
              {
                label: "Orders",
                value: data.kpis.orderCount,
                hint: `${data.kpis.pendingCount} pending`,
                tone: data.kpis.pendingCount > 0 ? "warn" : "default",
              },
              {
                label: "Avg Order Value",
                value: formatMoney(data.kpis.avgOrderCents),
              },
              {
                label: "Units Sold",
                value: data.kpis.totalUnits,
              },
              {
                label: "Top Customer",
                value: data.kpis.topCustomerName ?? "None yet",
              },
              {
                label: "Active Draft (DO)",
                value: `${data.workspace.draftItemCount} line(s)`,
                hint: data.workspace.draftCustomerId
                  ? `Customer ${data.workspace.draftCustomerId}`
                  : "No draft started",
              },
            ]}
          />

          <div className="sr-split">
            <div className="sr-panel">
              <div className="sr-panel-title">Background CSV Imports (Queue)</div>
              {data.workspace.recentImports.length === 0 ? (
                <div className="sr-sub">No recent bulk import batches.</div>
              ) : (
                <ul className="sr-list">
                  {data.workspace.recentImports.map((imp) => (
                    <li key={imp.importId} className="sr-list-row">
                      <span>
                        {imp.importId} ({imp.rowsDone}/{imp.totalRows} rows)
                      </span>
                      <StatusBadge
                        label={imp.status}
                        tone={statusTone(imp.status)}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="sr-panel">
              <div className="sr-panel-title">Sales Reports (Workflow / Tasks)</div>
              {data.workspace.recentReports.length === 0 ? (
                <div className="sr-sub">No sales report runs yet.</div>
              ) : (
                <ul className="sr-list">
                  {data.workspace.recentReports.map((rpt) => (
                    <li key={rpt.runId} className="sr-list-row">
                      <span>
                        {rpt.runId} ({rpt.reportYear}, {rpt.progressPct}%)
                      </span>
                      <StatusBadge
                        label={rpt.status}
                        tone={statusTone(rpt.status)}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </>
      ) : null}
    </WidgetCard>
  );
}
