import { useMemo, useState } from "react";
import { useMcpAppWidget } from "./mcp-app-host.js";

interface CustomerOption {
  customerId: string;
  name: string;
  city: string;
}

interface ProductOption {
  productId: string;
  sku: string;
  name: string;
  catalogPriceCents: number;
}

interface CreatedOrderReceipt {
  orgId: string;
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  totalUnits: number;
  totalCents: number;
  items: Array<{
    lineNumber: number;
    productId: string;
    productName: string;
    quantity: number;
    unitPriceCents: number;
    lineTotalCents: number;
  }>;
}

interface OrderFormPayload {
  mode?: "form" | "receipt";
  orgId: string;
  orgName: string;
  customers?: CustomerOption[];
  products?: ProductOption[];
  defaultCustomerId?: string;
  orderId?: string;
  orderDate?: string;
  status?: string;
  customerId?: string;
  customerName?: string;
  totalUnits?: number;
  totalCents?: number;
  items?: CreatedOrderReceipt["items"];
}

function formatMoney(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function OrderForm() {
  const { data, setData, busy, error, setError, callTool, updateModelContext } =
    useMcpAppWidget<OrderFormPayload>("StockroomOrderForm");

  const customers = data?.customers ?? [];
  const products = data?.products ?? [];

  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState(
    () => new Date().toISOString().slice(0, 10),
  );
  const [lines, setLines] = useState<Array<{ productId: string; quantity: number }>>([
    { productId: "", quantity: 1 },
  ]);

  const effectiveCustomerId =
    customerId || data?.defaultCustomerId || customers[0]?.customerId || "";

  const productMap = useMemo(
    () => new Map(products.map((p) => [p.productId, p])),
    [products],
  );

  const estimatedTotalCents = useMemo(
    () =>
      lines.reduce((sum, l) => {
        const pid = l.productId || products[0]?.productId || "";
        const prod = productMap.get(pid);
        return sum + (prod ? prod.catalogPriceCents * l.quantity : 0);
      }, 0),
    [lines, productMap, products],
  );

  const isReceipt = Boolean(data?.orderId);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const resolvedItems = lines.map((l) => ({
      productId: l.productId || products[0]?.productId || "",
      quantity: l.quantity,
    }));

    const seen = new Set<string>();
    for (const item of resolvedItems) {
      if (!item.productId) {
        setError("Select a product for every line item.");
        return;
      }
      if (seen.has(item.productId)) {
        setError(`Duplicate product '${item.productId}'. Combine quantities onto one line.`);
        return;
      }
      seen.add(item.productId);
    }

    const receipt = await callTool<CreatedOrderReceipt>("create_order", {
      customerId: effectiveCustomerId,
      orderDate,
      items: resolvedItems,
    });
    if (!receipt) return;

    setData({
      mode: "receipt",
      ...receipt,
      orgName: data?.orgName ?? "",
    });
    await updateModelContext(
      `User submitted order ${receipt.orderId} for ${receipt.customerName} (${receipt.totalUnits} units, ${formatMoney(receipt.totalCents)}).`,
    );
  }

  if (isReceipt && data) {
    return (
      <div className="sr-card">
        <div className="sr-header">
          <div>
            <h2 className="sr-title">Order Confirmed: {data.orderId}</h2>
            <p className="sr-sub">
              {data.customerName} · {data.orderDate} ·{" "}
              <span className={`badge ${data.status}`}>{data.status}</span>
            </p>
          </div>
          <div className="sr-kpi-value">{formatMoney(data.totalCents ?? 0)}</div>
        </div>

        <div className="sr-table-wrap">
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>Product</th>
                <th className="num">Qty</th>
                <th className="num">Unit Price</th>
                <th className="num">Line Total</th>
              </tr>
            </thead>
            <tbody>
              {(data.items ?? []).map((item) => (
                <tr key={item.lineNumber}>
                  <td>{item.lineNumber}</td>
                  <td>{item.productName}</td>
                  <td className="num">{item.quantity}</td>
                  <td className="num">{formatMoney(item.unitPriceCents)}</td>
                  <td className="num">{formatMoney(item.lineTotalCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="sr-footer">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() =>
              void callTool<OrderFormPayload>("open_order_form", {}).then((res) => {
                if (res) setData(res);
              })
            }
          >
            Create another order
          </button>
        </div>
      </div>
    );
  }

  return (
    <form className="sr-card" onSubmit={(e) => void handleSubmit(e)}>
      <div className="sr-header">
        <div>
          <h2 className="sr-title">New Stockroom Order</h2>
          <p className="sr-sub">
            {data ? `${data.orgName} — transactional order entry` : "Loading catalog..."}
          </p>
        </div>
        <div className="sr-kpi-value">{formatMoney(estimatedTotalCents)}</div>
      </div>

      {error && <div className="sr-error">{error}</div>}

      <div className="sr-controls" style={{ marginBottom: 10 }}>
        <label style={{ flex: "1 1 200px" }}>
          <div className="sr-kpi-label">Customer</div>
          <select
            style={{ width: "100%", marginTop: 4 }}
            value={effectiveCustomerId}
            disabled={busy || customers.length === 0}
            onChange={(e) => setCustomerId(e.target.value)}
          >
            {customers.map((c) => (
              <option key={c.customerId} value={c.customerId}>
                {c.name} ({c.city})
              </option>
            ))}
          </select>
        </label>

        <label style={{ width: 150 }}>
          <div className="sr-kpi-label">Order Date</div>
          <input
            type="date"
            style={{ width: "100%", marginTop: 4 }}
            value={orderDate}
            disabled={busy}
            onChange={(e) => setOrderDate(e.target.value)}
          />
        </label>
      </div>

      <div style={{ display: "grid", gap: 8 }}>
        {lines.map((line, index) => {
          const selectedPid = line.productId || products[0]?.productId || "";
          const prod = productMap.get(selectedPid);
          return (
            <div key={index} className="sr-controls">
              <select
                style={{ flex: "1 1 220px" }}
                aria-label={`Product line ${index + 1}`}
                value={selectedPid}
                disabled={busy}
                onChange={(e) => {
                  const val = e.target.value;
                  setLines((prev) =>
                    prev.map((row, idx) =>
                      idx === index ? { ...row, productId: val } : row,
                    ),
                  );
                }}
              >
                {products.map((p) => (
                  <option key={p.productId} value={p.productId}>
                    {p.name} ({p.sku}) — {formatMoney(p.catalogPriceCents)}
                  </option>
                ))}
              </select>

              <input
                type="number"
                min={1}
                max={10000}
                aria-label={`Quantity line ${index + 1}`}
                style={{ width: 80 }}
                value={line.quantity}
                disabled={busy}
                onChange={(e) => {
                  const qty = Math.max(1, Number(e.target.value) || 1);
                  setLines((prev) =>
                    prev.map((row, idx) =>
                      idx === index ? { ...row, quantity: qty } : row,
                    ),
                  );
                }}
              />

              <span style={{ minWidth: 72, textAlign: "right", fontWeight: 600 }}>
                {prod ? formatMoney(prod.catalogPriceCents * line.quantity) : "$0.00"}
              </span>

              {lines.length > 1 && (
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() =>
                    setLines((prev) => prev.filter((_, idx) => idx !== index))
                  }
                >
                  Remove
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="sr-footer">
        <button
          type="button"
          className="secondary"
          disabled={busy || lines.length >= products.length}
          onClick={() => {
            const used = new Set(
              lines.map((l) => l.productId || products[0]?.productId || ""),
            );
            const unused = products.find((p) => !used.has(p.productId));
            setLines((prev) => [
              ...prev,
              { productId: unused?.productId ?? "", quantity: 1 },
            ]);
          }}
        >
          + Add line item
        </button>

        <button type="submit" disabled={busy || customers.length === 0 || products.length === 0}>
          {busy ? "Creating Order..." : "Submit Order"}
        </button>
      </div>
    </form>
  );
}
