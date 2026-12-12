import { useMemo, useState } from "react";
import { useMcpAppWidget } from "./mcp-app-host.js";

interface OrderRow {
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  lineCount: number;
  totalUnits: number;
  totalCents: number;
}

interface ListOrdersPayload {
  orgId: string;
  orgName: string;
  orders: OrderRow[];
  hasMore: boolean;
  nextCursor: string | null;
}

const STATUS_OPTIONS = ["all", "pending", "confirmed", "shipped", "delivered", "cancelled"];

function formatMoney(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function OrdersTable() {
  const { data, setData, busy, error, callTool, sendMessage } =
    useMcpAppWidget<ListOrdersPayload>("StockroomOrdersTable");
  const [statusFilter, setStatusFilter] = useState("all");
  const [search, setSearch] = useState("");

  const visibleOrders = useMemo(() => {
    const list = data?.orders ?? [];
    const term = search.trim().toLowerCase();
    if (!term) return list;
    return list.filter(
      (o) =>
        o.orderId.toLowerCase().includes(term) ||
        o.customerName.toLowerCase().includes(term),
    );
  }, [data, search]);

  const pageTotalCents = useMemo(
    () => visibleOrders.reduce((acc, row) => acc + Number(row.totalCents || 0), 0),
    [visibleOrders],
  );

  async function reload(nextStatus: string, cursor?: string, append = false) {
    const args: Record<string, unknown> = { limit: 10 };
    if (nextStatus !== "all") args.status = nextStatus;
    if (cursor) args.cursor = cursor;

    const next = await callTool<ListOrdersPayload>("list_orders", args);
    if (!next) return;
    if (append && data) {
      setData({
        ...next,
        orders: [...data.orders, ...next.orders],
      });
    } else {
      setData(next);
    }
  }

  return (
    <div className="sr-card">
      <div className="sr-header">
        <div>
          <h2 className="sr-title">Stockroom Orders</h2>
          <p className="sr-sub">
            {data ? `${data.orgName} — ${visibleOrders.length} shown (${formatMoney(pageTotalCents)})` : "Waiting for order data..."}
          </p>
        </div>
        <div className="sr-controls">
          <input
            type="search"
            aria-label="Filter visible orders"
            placeholder="Filter ID or customer..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            aria-label="Status filter"
            value={statusFilter}
            disabled={busy}
            onChange={(e) => {
              const nextStatus = e.target.value;
              setStatusFilter(nextStatus);
              void reload(nextStatus);
            }}
          >
            {STATUS_OPTIONS.map((s) => (
              <option key={s} value={s}>
                {s === "all" ? "All statuses" : s}
              </option>
            ))}
          </select>
        </div>
      </div>

      {error && <div className="sr-error">{error}</div>}

      <div className="sr-table-wrap">
        <table>
          <thead>
            <tr>
              <th>Order ID</th>
              <th>Date</th>
              <th>Customer</th>
              <th className="num">Units</th>
              <th>Status</th>
              <th className="num">Total</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {visibleOrders.map((order) => (
              <tr key={order.orderId}>
                <td><code>{order.orderId}</code></td>
                <td>{order.orderDate}</td>
                <td>{order.customerName}</td>
                <td className="num">{order.totalUnits}</td>
                <td>
                  <span className={`badge ${order.status}`}>{order.status}</span>
                </td>
                <td className="num">{formatMoney(order.totalCents)}</td>
                <td className="num">
                  <button
                    type="button"
                    className="secondary"
                    onClick={() =>
                      void sendMessage(
                        `Show line-item details for order ${order.orderId} (${order.customerName}).`,
                      )
                    }
                  >
                    Inspect
                  </button>
                </td>
              </tr>
            ))}
            {data && visibleOrders.length === 0 && (
              <tr>
                <td colSpan={7} className="sr-sub">
                  No orders matched your current filter.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="sr-footer">
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => void reload(statusFilter)}
        >
          {busy ? "Refreshing..." : "Refresh"}
        </button>
        {data?.hasMore && data.nextCursor && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void reload(statusFilter, data.nextCursor!, true)}
          >
            {busy ? "Loading..." : "Load next page"}
          </button>
        )}
      </div>
    </div>
  );
}
