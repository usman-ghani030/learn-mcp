import { useMemo, useState } from "react";
import { formatMoney, StatusBadge, WidgetCard } from "./components.js";
import { useMcpAppWidget } from "./mcp-app-host.js";

interface StockItem {
  sku: string;
  name: string;
  category: string;
  supplierId: string;
  supplierName: string;
  unitCostCents: number;
  qtyOnHand: number;
  reorderPoint: number;
  reorderQty: number;
  lowStock: boolean;
}

interface StockTablePayload {
  orgId: string;
  orgName: string;
  lowStockOnly: boolean;
  items: StockItem[];
}

export function StockTable() {
  const { data, setData, busy, error, callTool, sendMessage } =
    useMcpAppWidget<StockTablePayload>("StockroomStockTable");
  const [query, setQuery] = useState("");
  const [lowOnly, setLowOnly] = useState(false);

  const visible = useMemo(() => {
    const list = data?.items ?? [];
    const q = query.trim().toLowerCase();
    return list.filter((it) => {
      if (lowOnly && !it.lowStock) return false;
      if (!q) return true;
      return (
        it.sku.toLowerCase().includes(q) ||
        it.name.toLowerCase().includes(q) ||
        it.category.toLowerCase().includes(q)
      );
    });
  }, [data, query, lowOnly]);

  async function reload(nextLowOnly: boolean) {
    setLowOnly(nextLowOnly);
    const res = await callTool<StockTablePayload>("list_stock", {
      lowStockOnly: nextLowOnly,
      limit: 50,
    });
    if (res) setData(res);
  }

  return (
    <WidgetCard
      title="Warehouse Stock Levels"
      subtitle={
        data
          ? `${data.orgName} — ${visible.length} SKU(s) shown`
          : "Loading warehouse inventory..."
      }
      error={error}
      actions={
        <>
          <input
            type="search"
            placeholder="Search SKU or name..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            type="button"
            disabled={busy}
            className={`pill ${lowOnly ? "active" : ""}`}
            onClick={() => void reload(!lowOnly)}
          >
            {lowOnly ? "Showing Low Stock" : "Filter Low Stock"}
          </button>
        </>
      }
    >
      <div className="sr-table-wrap">
        <table className="sr-table">
          <thead>
            <tr>
              <th>SKU</th>
              <th>Item</th>
              <th>Supplier</th>
              <th>On Hand</th>
              <th>Reorder Pt</th>
              <th>Unit Cost</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {visible.map((item) => (
              <tr key={item.sku}>
                <td>{item.sku}</td>
                <td>{item.name}</td>
                <td>{item.supplierName}</td>
                <td>{item.qtyOnHand}</td>
                <td>{item.reorderPoint}</td>
                <td>{formatMoney(item.unitCostCents)}</td>
                <td>
                  <StatusBadge
                    label={item.lowStock ? "LOW STOCK" : "Healthy"}
                    tone={item.lowStock ? "warn" : "ok"}
                  />
                </td>
                <td>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() =>
                      void sendMessage(
                        `Add ${item.reorderQty} units of ${item.sku} (${item.name}) to my PO draft for supplier ${item.supplierId}.`,
                      )
                    }
                  >
                    Draft Reorder
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </WidgetCard>
  );
}
