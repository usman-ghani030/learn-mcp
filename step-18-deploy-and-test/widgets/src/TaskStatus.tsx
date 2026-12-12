import { useMcpAppWidget } from "./mcp-app-host.js";

interface ReportSummary {
  year: number;
  totals: {
    orderCount: number;
    totalUnits: number;
    revenueCents: number;
  };
  byMonth: Array<{ month: string; orderCount: number; totalUnits: number; revenueCents: number }>;
  topProducts: Array<{ productId: string; productName: string; totalUnits: number; revenueCents: number }>;
  topCustomers: Array<{ customerId: string; customerName: string; orderCount: number; revenueCents: number }>;
}

interface TaskStatusPayload {
  orgId: string;
  runId: string;
  taskId?: string;
  year: number;
  months?: number;
  status: string;
  taskStatus?: string;
  currentStep: string;
  progressPct?: number;
  workflowEngineStatus?: string | null;
  refusalReason?: string | null;
  errorMessage?: string | null;
  summary?: ReportSummary | null;
}

function formatMoney(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function TaskStatus() {
  const { data, setData, busy, error, callTool } =
    useMcpAppWidget<TaskStatusPayload>("Stockroom Task Status");

  if (!data) {
    return (
      <div className="sr-card">
        <div className="sr-header">
          <div>
            <h2 className="sr-title">Sales Report Task</h2>
            <p className="sr-sub">Waiting for task payload…</p>
          </div>
        </div>
      </div>
    );
  }

  const effectiveId = data.taskId ?? data.runId;
  const pct = Math.max(0, Math.min(100, data.progressPct ?? 0));
  const badgeState = data.taskStatus ?? data.status;
  const isTerminal =
    badgeState === "completed" ||
    badgeState === "published" ||
    badgeState === "cancelled" ||
    badgeState === "failed" ||
    badgeState === "refused";

  const refresh = async () => {
    const next = await callTool<TaskStatusPayload>("get_report_status", {
      runId: effectiveId,
    });
    if (next) setData(next);
  };

  const confirmLarge = async (confirm: boolean) => {
    const next = await callTool<TaskStatusPayload>("confirm_report_task", {
      taskId: effectiveId,
      confirm,
    });
    if (next) setData(next);
  };

  const cancelTask = async () => {
    const next = await callTool<TaskStatusPayload>("cancel_report_task", {
      taskId: effectiveId,
    });
    if (next) setData(next);
  };

  return (
    <div className="sr-card">
      <div className="sr-header">
        <div>
          <h2 className="sr-title">
            Sales Report Task · {data.year} ({data.months ?? 12} mo)
          </h2>
          <p className="sr-sub">
            ID: <code>{effectiveId}</code> · Stage: <code>{data.currentStep}</code>
          </p>
        </div>
        <span className={`sr-badge sr-badge-${badgeState}`}>{badgeState}</span>
      </div>

      <div style={{ margin: "12px 0" }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            fontSize: 12,
            marginBottom: 4,
          }}
        >
          <span>Progress ({data.currentStep})</span>
          <span>{pct}%</span>
        </div>
        <div
          style={{
            height: 8,
            borderRadius: 999,
            background: "rgba(127, 127, 127, 0.25)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              width: `${pct}%`,
              height: "100%",
              background:
                badgeState === "failed" || badgeState === "cancelled"
                  ? "#dc2626"
                  : badgeState === "completed" || badgeState === "published"
                    ? "#16a34a"
                    : "#2563eb",
              transition: "width 200ms ease",
            }}
          />
        </div>
      </div>

      {error && <div className="sr-error">{error}</div>}
      {data.refusalReason && <div className="sr-error">{data.refusalReason}</div>}
      {data.errorMessage && <div className="sr-error">{data.errorMessage}</div>}

      {badgeState === "input_required" && (
        <div
          style={{
            padding: 12,
            borderRadius: 8,
            border: "1px solid rgba(234, 179, 8, 0.5)",
            marginBottom: 12,
          }}
        >
          <p style={{ margin: "0 0 8px 0", fontSize: 13 }}>
            This report covers <strong>{data.months ?? 12} months</strong> of orders
            (&gt; 12 months). Confirm to scan all pages and build the report?
          </p>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              className="sr-btn sr-btn-primary"
              disabled={busy}
              onClick={() => confirmLarge(true)}
            >
              Confirm & Continue
            </button>
            <button
              className="sr-btn"
              disabled={busy}
              onClick={() => confirmLarge(false)}
            >
              Cancel Report
            </button>
          </div>
        </div>
      )}

      <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
        <button className="sr-btn" disabled={busy} onClick={refresh}>
          {busy ? "Refreshing…" : "Refresh Status"}
        </button>
        {!isTerminal && (
          <button className="sr-btn" disabled={busy} onClick={cancelTask}>
            Cancel Task
          </button>
        )}
      </div>

      {data.summary && (
        <div>
          <div className="sr-kpis">
            <div className="sr-kpi">
              <div className="sr-kpi-label">Orders</div>
              <div className="sr-kpi-val">{data.summary.totals.orderCount}</div>
            </div>
            <div className="sr-kpi">
              <div className="sr-kpi-label">Units</div>
              <div className="sr-kpi-val">{data.summary.totals.totalUnits}</div>
            </div>
            <div className="sr-kpi">
              <div className="sr-kpi-label">Revenue</div>
              <div className="sr-kpi-val">
                {formatMoney(data.summary.totals.revenueCents)}
              </div>
            </div>
          </div>

          {data.summary.byMonth.length > 0 && (
            <table className="sr-table" style={{ marginTop: 12 }}>
              <thead>
                <tr>
                  <th>Month</th>
                  <th>Orders</th>
                  <th>Units</th>
                  <th>Revenue</th>
                </tr>
              </thead>
              <tbody>
                {data.summary.byMonth.map((m) => (
                  <tr key={m.month}>
                    <td>{m.month}</td>
                    <td>{m.orderCount}</td>
                    <td>{m.totalUnits}</td>
                    <td>{formatMoney(m.revenueCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}
