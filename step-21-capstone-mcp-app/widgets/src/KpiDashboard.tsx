import {
  formatMoney,
  MetricGrid,
  WidgetCard,
} from "./components.js";
import { useMcpAppWidget } from "./mcp-app-host.js";

export interface InventoryDashboardPayload {
  orgId: string;
  orgName: string;
  connectionSource: string;
  kpis: {
    totalSkus: number;
    lowStockCount: number;
    totalUnitsOnHand: number;
    totalValuationCents: number;
    openPoCount: number;
    pendingApprovalCount: number;
    topSupplierName: string | null;
  };
  draft: {
    lineCount: number;
    supplierId: string | null;
  };
}

export function KpiDashboard() {
  const { data, setData, busy, error, callTool, sendMessage } =
    useMcpAppWidget<InventoryDashboardPayload>("StockroomInventoryDashboard");

  async function refresh() {
    const next = await callTool<InventoryDashboardPayload>(
      "get_inventory_dashboard",
      {},
    );
    if (next) setData(next);
  }

  return (
    <WidgetCard
      title="Stockroom Inventory Overview"
      subtitle={
        data
          ? `${data.orgName} — live warehouse KPIs & PO draft`
          : "Loading Stockroom Inventory KPIs..."
      }
      error={error}
      actions={
        <>
          <button
            type="button"
            disabled={busy}
            className="pill"
            onClick={() => void refresh()}
          >
            Refresh
          </button>
          <button
            type="button"
            disabled={busy}
            className="pill"
            onClick={() =>
              void sendMessage("Show all low-stock SKUs in the Stock Table widget.")
            }
          >
            Low Stock Table
          </button>
          <button
            type="button"
            disabled={busy}
            className="pill"
            onClick={() =>
              void sendMessage("Open the reorder form to restock low items.")
            }
          >
            Reorder Form
          </button>
          <button
            type="button"
            disabled={busy}
            className="pill"
            onClick={() =>
              void sendMessage("Show our purchase orders in the Purchase Orders widget.")
            }
          >
            Purchase Orders
          </button>
        </>
      }
    >
      {data ? (
        <MetricGrid
          items={[
            {
              label: "Inventory Valuation",
              value: formatMoney(data.kpis.totalValuationCents),
              tone: "ok",
            },
            {
              label: "Active SKUs",
              value: data.kpis.totalSkus,
              hint: `${data.kpis.totalUnitsOnHand} units on hand`,
            },
            {
              label: "Low-Stock Alerts",
              value: data.kpis.lowStockCount,
              tone: data.kpis.lowStockCount > 0 ? "warn" : "ok",
            },
            {
              label: "Open POs",
              value: data.kpis.openPoCount,
              hint: `${data.kpis.pendingApprovalCount} awaiting approval`,
              tone: data.kpis.pendingApprovalCount > 0 ? "warn" : "default",
            },
            {
              label: "Top Supplier",
              value: data.kpis.topSupplierName ?? "None yet",
            },
            {
              label: "Active PO Draft (DO)",
              value: `${data.draft.lineCount} line(s)`,
              hint: data.draft.supplierId
                ? `Supplier ${data.draft.supplierId}`
                : "Empty draft",
            },
          ]}
        />
      ) : null}
    </WidgetCard>
  );
}
