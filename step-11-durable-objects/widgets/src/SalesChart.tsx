import { useMemo, useState } from "react";
import { useMcpAppWidget } from "./mcp-app-host.js";

interface SummaryBucket {
  group_key: string;
  label: string;
  order_count: number;
  total_units: number;
  revenue_cents: number;
}

interface SalesSummaryPayload {
  orgId: string;
  orgName: string;
  groupBy: "month" | "product" | "customer";
  totals: {
    orderCount: number;
    totalUnits: number;
    revenueCents: number;
  };
  buckets: SummaryBucket[];
}

function formatMoney(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function SalesChart() {
  const { data, setData, busy, error, callTool, sendMessage } =
    useMcpAppWidget<SalesSummaryPayload>("StockroomSalesChart");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const buckets = data?.buckets ?? [];
  const maxRevenue = useMemo(
    () => Math.max(1, ...buckets.map((b) => Number(b.revenue_cents || 0))),
    [buckets],
  );

  async function switchDimension(groupBy: "month" | "product" | "customer") {
    setSelectedKey(null);
    const next = await callTool<SalesSummaryPayload>("get_sales_summary", {
      groupBy,
      limit: 12,
    });
    if (next) setData(next);
  }

  return (
    <div className="sr-card">
      <div className="sr-header">
        <div>
          <h2 className="sr-title">Sales Analytics</h2>
          <p className="sr-sub">
            {data ? `${data.orgName} — grouped by ${data.groupBy}` : "Waiting for summary data..."}
          </p>
        </div>
        <div className="sr-controls">
          {(["month", "product", "customer"] as const).map((dim) => (
            <button
              key={dim}
              type="button"
              disabled={busy}
              className={`pill ${data?.groupBy === dim ? "active" : ""}`}
              onClick={() => void switchDimension(dim)}
            >
              By {dim}
            </button>
          ))}
        </div>
      </div>

      {error && <div className="sr-error">{error}</div>}

      {data && (
        <div className="sr-kpis">
          <div className="sr-kpi">
            <div className="sr-kpi-label">Orders</div>
            <div className="sr-kpi-value">{data.totals.orderCount}</div>
          </div>
          <div className="sr-kpi">
            <div className="sr-kpi-label">Units Sold</div>
            <div className="sr-kpi-value">{data.totals.totalUnits}</div>
          </div>
          <div className="sr-kpi">
            <div className="sr-kpi-label">Total Revenue</div>
            <div className="sr-kpi-value">{formatMoney(data.totals.revenueCents)}</div>
          </div>
        </div>
      )}

      {buckets.length > 0 && (
        <div className="sr-table-wrap">
          <svg
            role="img"
            aria-label="Sales revenue bar chart"
            viewBox={`0 0 600 ${Math.max(140, buckets.length * 32 + 20)}`}
            style={{ width: "100%", height: "auto", display: "block" }}
          >
            {buckets.map((bucket, idx) => {
              const rev = Number(bucket.revenue_cents || 0);
              const barWidth = Math.max(4, Math.round((rev / maxRevenue) * 320));
              const y = idx * 32 + 12;
              const isSelected = selectedKey === bucket.group_key;
              return (
                <g
                  key={bucket.group_key}
                  style={{ cursor: "pointer" }}
                  onClick={() => setSelectedKey(bucket.group_key)}
                >
                  <title>{`${bucket.label}: ${formatMoney(rev)} (${bucket.total_units} units)`}</title>
                  <text
                    x="0"
                    y={y + 14}
                    fill="currentColor"
                    fontSize="11"
                    fontWeight={isSelected ? "700" : "500"}
                  >
                    {String(bucket.label).slice(0, 22)}
                  </text>
                  <rect
                    x="160"
                    y={y}
                    width={barWidth}
                    height="20"
                    rx="4"
                    fill={isSelected ? "#1d4ed8" : "var(--sr-accent)"}
                    opacity={isSelected ? 1 : 0.85}
                  />
                  <text
                    x={168 + barWidth}
                    y={y + 14}
                    fill="currentColor"
                    fontSize="11"
                    fontWeight="600"
                  >
                    {formatMoney(rev)}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      )}

      {selectedKey && (
        <div className="sr-footer">
          <span className="sr-sub">Selected: {selectedKey}</span>
          <button
            type="button"
            className="secondary"
            onClick={() =>
              void sendMessage(
                `Break down sales performance for "${selectedKey}" (${data?.groupBy}).`,
              )
            }
          >
            Analyze in chat
          </button>
        </div>
      )}
    </div>
  );
}
