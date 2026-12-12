import {
  formatMoney,
  MetricGrid,
  StatusBadge,
  WidgetCard,
} from "./components.js";
import { useMcpAppWidget } from "./mcp-app-host.js";

export interface PlanStatusPayload {
  orgId: string;
  orgName: string;
  planId: "free" | "pro" | "team";
  displayName: string;
  status: "active" | "past_due" | "cancelled";
  periodMonth: string;
  usedCalls: number;
  monthlyLimit: number;
  remainingCalls: number;
  listingMode: boolean;
  plans?: Array<{
    planId: string;
    displayName: string;
    monthlyPriceCents: number;
    monthlyToolLimit: number;
    monthlyReportLimit: number;
    monthlyImportLimit: number;
  }>;
  upgradeSessionUrl?: string;
}

export function PlanStatus() {
  const { data, busy, error, sendMessage, openLink } =
    useMcpAppWidget<PlanStatusPayload>("StockroomPlanStatus");

  const pct =
    data && data.monthlyLimit > 0
      ? Math.min(100, Math.round((data.usedCalls / data.monthlyLimit) * 100))
      : 0;

  return (
    <WidgetCard
      title="Plan & Monthly Usage"
      subtitle={
        data
          ? `${data.orgName} — ${data.displayName} (${data.periodMonth})`
          : "Loading company billing status..."
      }
      error={error}
      actions={
        data ? (
          <StatusBadge
            label={data.status}
            tone={
              data.status === "active"
                ? "ok"
                : data.status === "past_due"
                  ? "warn"
                  : "danger"
            }
          />
        ) : null
      }
    >
      {data ? (
        <>
          <MetricGrid
            items={[
              {
                label: "Current Plan",
                value: data.displayName,
              },
              {
                label: "Used This Month",
                value: `${data.usedCalls} / ${data.monthlyLimit}`,
                tone: pct >= 90 ? "warn" : "default",
              },
              {
                label: "Remaining Calls",
                value: data.remainingCalls,
                tone: data.remainingCalls === 0 ? "danger" : "ok",
              },
            ]}
          />

          <div className="sr-panel" style={{ marginBottom: 10 }}>
            <div className="sr-panel-title">Quota Consumption ({pct}%)</div>
            <div
              style={{
                width: "100%",
                height: 10,
                borderRadius: 999,
                background: "var(--sr-border)",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  width: `${pct}%`,
                  height: "100%",
                  background:
                    pct >= 90 ? "var(--sr-warn)" : "var(--sr-accent)",
                }}
              />
            </div>
          </div>

          {!data.listingMode && data.plans && (
            <div className="sr-panel">
              <div className="sr-panel-title">
                Available Plans (Payment opens outside chat on Stripe)
              </div>
              <ul className="sr-list">
                {data.plans.map((p) => (
                  <li key={p.planId} className="sr-list-row">
                    <span>
                      {p.displayName} ({formatMoney(p.monthlyPriceCents)}/mo ·{" "}
                      {p.monthlyToolLimit} calls)
                    </span>
                    {p.planId !== "free" && p.planId !== data.planId ? (
                      <button
                        type="button"
                        disabled={busy}
                        className="pill active"
                        onClick={() =>
                          void sendMessage(
                            `Upgrade my company to the ${p.planId} plan on Stripe.`,
                          )
                        }
                      >
                        Upgrade to {p.planId}
                      </button>
                    ) : (
                      <StatusBadge
                        label={p.planId === data.planId ? "current" : "starter"}
                      />
                    )}
                  </li>
                ))}
              </ul>
              {data.upgradeSessionUrl ? (
                <div className="sr-footer">
                  <button
                    type="button"
                    className="pill active"
                    onClick={() => void openLink(data.upgradeSessionUrl!)}
                  >
                    Open Stripe Checkout
                  </button>
                </div>
              ) : null}
            </div>
          )}
        </>
      ) : null}
    </WidgetCard>
  );
}
