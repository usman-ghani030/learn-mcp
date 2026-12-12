import { formatMoney, StatusBadge, WidgetCard } from "./components.js";
import { useMcpAppWidget } from "./mcp-app-host.js";

interface PurchaseOrderRow {
  poId: string;
  supplierId: string;
  supplierName: string;
  status: string;
  totalCents: number;
  expectedDate: string | null;
  lineCount: number;
}

interface PoListPayload {
  orgId: string;
  orgName: string;
  purchaseOrders: PurchaseOrderRow[];
}

function poTone(status: string): "ok" | "warn" | "danger" | "default" {
  if (status === "received" || status === "approved") return "ok";
  if (status === "pending_approval" || status === "sent") return "warn";
  if (status === "cancelled") return "danger";
  return "default";
}

export function PoCard() {
  const { data, setData, busy, error, callTool } =
    useMcpAppWidget<PoListPayload>("StockroomPoCard");

  async function refresh() {
    const next = await callTool<PoListPayload>("list_purchase_orders", { limit: 20 });
    if (next) setData(next);
  }

  async function approvePo(poId: string) {
    await callTool("approve_purchase_order", { poId });
    await refresh();
  }

  async function receivePo(poId: string) {
    await callTool("receive_purchase_order", { poId });
    await refresh();
  }

  return (
    <WidgetCard
      title="Purchase Orders & Approvals"
      subtitle={
        data
          ? `${data.orgName} — ${data.purchaseOrders.length} PO(s)`
          : "Loading purchase orders..."
      }
      error={error}
      actions={
        <button type="button" disabled={busy} className="pill" onClick={() => void refresh()}>
          Refresh
        </button>
      }
    >
      <div className="sr-table-wrap">
        <table className="sr-table">
          <thead>
            <tr>
              <th>PO ID</th>
              <th>Supplier</th>
              <th>Lines</th>
              <th>Total</th>
              <th>Expected</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {(data?.purchaseOrders ?? []).map((po) => (
              <tr key={po.poId}>
                <td>{po.poId}</td>
                <td>{po.supplierName}</td>
                <td>{po.lineCount}</td>
                <td>{formatMoney(po.totalCents)}</td>
                <td>{po.expectedDate ?? "-"}</td>
                <td>
                  <StatusBadge label={po.status} tone={poTone(po.status)} />
                </td>
                <td>
                  {po.status === "pending_approval" ? (
                    <button
                      type="button"
                      disabled={busy}
                      className="pill active"
                      onClick={() => void approvePo(po.poId)}
                    >
                      Approve
                    </button>
                  ) : po.status === "sent" || po.status === "approved" ? (
                    <button
                      type="button"
                      disabled={busy}
                      className="secondary"
                      onClick={() => void receivePo(po.poId)}
                    >
                      Receive
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </WidgetCard>
  );
}
