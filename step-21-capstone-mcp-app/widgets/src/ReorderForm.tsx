import { useState, type FormEvent } from "react";
import { formatMoney, StatusBadge, WidgetCard } from "./components.js";
import { useMcpAppWidget } from "./mcp-app-host.js";

interface ReorderFormPayload {
  orgId: string;
  orgName: string;
  suppliers: Array<{ supplierId: string; name: string; leadTimeDays: number }>;
  items: Array<{
    sku: string;
    name: string;
    supplierId: string;
    unitCostCents: number;
    qtyOnHand: number;
    reorderPoint: number;
    reorderQty: number;
  }>;
}

interface CreatedPoReceipt {
  poId: string;
  status: string;
  totalCents: number;
}

export function ReorderForm() {
  const { data, busy, error, setError, callTool } =
    useMcpAppWidget<ReorderFormPayload>("StockroomReorderForm");
  const [supplierId, setSupplierId] = useState("");
  const [sku, setSku] = useState("");
  const [quantity, setQuantity] = useState(25);
  const [notes, setNotes] = useState("");
  const [receipt, setReceipt] = useState<CreatedPoReceipt | null>(null);

  const selectedSupplier = supplierId || data?.suppliers[0]?.supplierId || "";
  const supplierItems = (data?.items ?? []).filter(
    (it) => !selectedSupplier || it.supplierId === selectedSupplier,
  );
  const selectedSku =
    sku && supplierItems.some((it) => it.sku === sku)
      ? sku
      : supplierItems[0]?.sku || data?.items[0]?.sku || "";

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!selectedSupplier || !selectedSku) {
      setError("Pick both a valid supplier and SKU.");
      return;
    }
    const created = await callTool<CreatedPoReceipt>("create_purchase_order", {
      supplierId: selectedSupplier,
      notes: notes.trim() || undefined,
      lines: [{ sku: selectedSku, quantity }],
    });
    if (created?.poId) {
      setReceipt(created);
    }
  }

  return (
    <WidgetCard
      title="Create Purchase Order"
      subtitle={
        data
          ? `${data.orgName} — direct supplier replenishment`
          : "Loading suppliers and low-stock items..."
      }
      error={error}
    >
      {receipt ? (
        <div className="sr-panel">
          <div className="sr-panel-title">Purchase Order Submitted</div>
          <p className="sr-sub">
            PO {receipt.poId} created ({formatMoney(receipt.totalCents)}){" "}
            <StatusBadge
              label={receipt.status}
              tone={receipt.status === "pending_approval" ? "warn" : "ok"}
            />
          </p>
        </div>
      ) : null}

      {data && (
        <form onSubmit={(e) => void onSubmit(e)} style={{ display: "grid", gap: 10 }}>
          <label>
            <div className="sr-kpi-label">Supplier</div>
            <select
              value={selectedSupplier}
              onChange={(e) => setSupplierId(e.target.value)}
              style={{ width: "100%", padding: 6 }}
            >
              {data.suppliers.map((s) => (
                <option key={s.supplierId} value={s.supplierId}>
                  {s.name} ({s.leadTimeDays}d lead)
                </option>
              ))}
            </select>
          </label>

          <label>
            <div className="sr-kpi-label">SKU</div>
            <select
              value={selectedSku}
              onChange={(e) => setSku(e.target.value)}
              style={{ width: "100%", padding: 6 }}
            >
              {supplierItems.map((it) => (
                <option key={it.sku} value={it.sku}>
                  {it.sku} — {it.name} (On hand: {it.qtyOnHand}, {formatMoney(it.unitCostCents)})
                </option>
              ))}
            </select>
          </label>

          <label>
            <div className="sr-kpi-label">Quantity</div>
            <input
              type="number"
              min={1}
              max={10000}
              value={quantity}
              onChange={(e) => setQuantity(Math.max(1, Number(e.target.value) || 1))}
            />
          </label>

          <label>
            <div className="sr-kpi-label">Notes</div>
            <input
              type="text"
              placeholder="Receiving dock or urgency note..."
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </label>

          <div className="sr-controls">
            <button type="submit" disabled={busy} className="pill active">
              Submit Purchase Order
            </button>
          </div>
        </form>
      )}
    </WidgetCard>
  );
}
