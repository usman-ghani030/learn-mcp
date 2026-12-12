import { DomainValidationError, type QueryExecutor } from "./client.js";
import { sanitizeUntrustedText } from "../security/untrusted.js";

export const PO_STATUSES = [
  "draft",
  "pending_approval",
  "approved",
  "sent",
  "received",
  "cancelled",
] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

export interface SupplierRecord {
  supplierId: string;
  name: string;
  email: string;
  leadTimeDays: number;
  paymentTerms: string;
}

export interface InventoryItemRecord {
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
  description: string;
}

export interface PurchaseOrderRecord {
  poId: string;
  supplierId: string;
  supplierName: string;
  status: PoStatus;
  totalCents: number;
  expectedDate: string | null;
  notes: string;
  createdByUserId: string;
  approvedByUserId: string | null;
  lineCount: number;
  createdAt: string;
}

export async function listSuppliers(
  db: QueryExecutor,
  orgId: string,
): Promise<SupplierRecord[]> {
  const rows = await db.query<SupplierRecord>(
    `SELECT
       supplier_id AS "supplierId",
       name,
       email,
       lead_time_days::int AS "leadTimeDays",
       payment_terms AS "paymentTerms"
     FROM public.suppliers
     WHERE org_id = $1
     ORDER BY name ASC`,
    [orgId],
  );
  return rows.map((r) => ({ ...r, name: sanitizeUntrustedText(r.name) }));
}

export async function listStock(
  db: QueryExecutor,
  orgId: string,
  filters: {
    lowStockOnly?: boolean;
    category?: string;
    sku?: string;
    limit?: number;
  } = {},
): Promise<InventoryItemRecord[]> {
  const params: unknown[] = [orgId];
  const where: string[] = ["i.org_id = $1"];
  if (filters.lowStockOnly) {
    where.push("i.qty_on_hand <= i.reorder_point");
  }
  if (filters.category) {
    params.push(filters.category);
    where.push(`i.category = $${params.length}`);
  }
  if (filters.sku) {
    params.push(filters.sku);
    where.push(`i.sku = $${params.length}`);
  }
  const limit = Math.max(1, Math.min(100, filters.limit ?? 25));
  params.push(limit);

  const rows = await db.query<InventoryItemRecord>(
    `SELECT
       i.sku,
       i.name,
       i.category,
       i.supplier_id AS "supplierId",
       s.name AS "supplierName",
       i.unit_cost_cents::int AS "unitCostCents",
       i.qty_on_hand::int AS "qtyOnHand",
       i.reorder_point::int AS "reorderPoint",
       i.reorder_qty::int AS "reorderQty",
       (i.qty_on_hand <= i.reorder_point) AS "lowStock",
       i.description
     FROM public.inventory_items i
     JOIN public.suppliers s ON s.org_id = i.org_id AND s.supplier_id = i.supplier_id
     WHERE ${where.join(" AND ")}
     ORDER BY (i.qty_on_hand <= i.reorder_point) DESC, i.sku ASC
     LIMIT $${params.length}`,
    params,
  );
  return rows.map((r) => ({
    ...r,
    name: sanitizeUntrustedText(r.name),
    supplierName: sanitizeUntrustedText(r.supplierName),
    description: sanitizeUntrustedText(r.description),
  }));
}

export async function recordStockMovement(
  db: QueryExecutor,
  orgId: string,
  userId: string,
  input: {
    sku: string;
    movementType: "receipt" | "issue" | "adjustment";
    deltaQty: number;
    note?: string;
  },
): Promise<{
  movementId: string;
  sku: string;
  newQtyOnHand: number;
  lowStock: boolean;
}> {
  if (input.deltaQty === 0) {
    throw new DomainValidationError("Stock movement quantity cannot be zero.");
  }
  const signedDelta =
    input.movementType === "issue"
      ? -Math.abs(input.deltaQty)
      : input.movementType === "receipt"
        ? Math.abs(input.deltaQty)
        : input.deltaQty;

  const updated = await db.query<{ qtyOnHand: number; reorderPoint: number }>(
    `UPDATE public.inventory_items
     SET qty_on_hand = qty_on_hand + $3, updated_at = now()
     WHERE org_id = $1 AND sku = $2 AND qty_on_hand + $3 >= 0
     RETURNING qty_on_hand::int AS "qtyOnHand", reorder_point::int AS "reorderPoint"`,
    [orgId, input.sku, signedDelta],
  );

  if (updated.length === 0) {
    throw new DomainValidationError(
      `SKU '${input.sku}' not found in this company or insufficient stock on hand.`,
    );
  }

  const movementId = `mov_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
  await db.query(
    `INSERT INTO public.stock_movements
       (org_id, movement_id, sku, movement_type, delta_qty, note, recorded_by_user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      orgId,
      movementId,
      input.sku,
      input.movementType,
      signedDelta,
      sanitizeUntrustedText(input.note ?? ""),
      userId,
    ],
  );

  return {
    movementId,
    sku: input.sku,
    newQtyOnHand: updated[0].qtyOnHand,
    lowStock: updated[0].qtyOnHand <= updated[0].reorderPoint,
  };
}

export async function listPurchaseOrders(
  db: QueryExecutor,
  orgId: string,
  filters: { status?: PoStatus; limit?: number } = {},
): Promise<PurchaseOrderRecord[]> {
  const params: unknown[] = [orgId];
  const where: string[] = ["po.org_id = $1"];
  if (filters.status) {
    params.push(filters.status);
    where.push(`po.status = $${params.length}`);
  }
  params.push(Math.max(1, Math.min(50, filters.limit ?? 20)));

  const rows = await db.query<PurchaseOrderRecord>(
    `SELECT
       po.po_id AS "poId",
       po.supplier_id AS "supplierId",
       s.name AS "supplierName",
       po.status,
       po.total_cents::int AS "totalCents",
       po.expected_date::text AS "expectedDate",
       po.notes,
       po.created_by_user_id AS "createdByUserId",
       po.approved_by_user_id AS "approvedByUserId",
       COUNT(pol.sku)::int AS "lineCount",
       po.created_at::text AS "createdAt"
     FROM public.purchase_orders po
     JOIN public.suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
     LEFT JOIN public.purchase_order_lines pol ON pol.org_id = po.org_id AND pol.po_id = po.po_id
     WHERE ${where.join(" AND ")}
     GROUP BY po.org_id, po.po_id, s.name
     ORDER BY po.created_at DESC
     LIMIT $${params.length}`,
    params,
  );
  return rows.map((r) => ({
    ...r,
    supplierName: sanitizeUntrustedText(r.supplierName),
    notes: sanitizeUntrustedText(r.notes),
  }));
}

export async function createPurchaseOrder(
  db: QueryExecutor,
  orgId: string,
  userId: string,
  input: {
    supplierId: string;
    expectedDate?: string;
    notes?: string;
    lines: Array<{ sku: string; quantity: number }>;
  },
): Promise<{
  poId: string;
  supplierId: string;
  status: PoStatus;
  totalCents: number;
  lineCount: number;
}> {
  if (input.lines.length === 0) {
    throw new DomainValidationError("Purchase order requires at least one SKU line.");
  }

  const suppliers = await db.query<{ supplierId: string }>(
    `SELECT supplier_id AS "supplierId" FROM public.suppliers WHERE org_id = $1 AND supplier_id = $2 LIMIT 1`,
    [orgId, input.supplierId],
  );
  if (suppliers.length === 0) {
    throw new DomainValidationError(
      `Supplier '${input.supplierId}' was not found for your company.`,
    );
  }

  const skus = input.lines.map((l) => l.sku);
  const catalog = await db.query<{ sku: string; unitCostCents: number }>(
    `SELECT sku, unit_cost_cents::int AS "unitCostCents"
     FROM public.inventory_items
     WHERE org_id = $1 AND sku = ANY($2::text[])`,
    [orgId, skus],
  );
  const costMap = new Map(catalog.map((c) => [c.sku, c.unitCostCents]));

  let totalCents = 0;
  for (const line of input.lines) {
    const cost = costMap.get(line.sku);
    if (!cost) {
      throw new DomainValidationError(
        `SKU '${line.sku}' was not found for your company.`,
      );
    }
    totalCents += cost * line.quantity;
  }

  const poId = `po_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
  const status: PoStatus = totalCents >= 100_000 ? "pending_approval" : "approved";

  await db.query(
    `INSERT INTO public.purchase_orders
       (org_id, po_id, supplier_id, status, total_cents, expected_date, notes, created_by_user_id)
     VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8)`,
    [
      orgId,
      poId,
      input.supplierId,
      status,
      totalCents,
      input.expectedDate ?? null,
      sanitizeUntrustedText(input.notes ?? ""),
      userId,
    ],
  );

  for (const line of input.lines) {
    await db.query(
      `INSERT INTO public.purchase_order_lines
         (org_id, po_id, sku, quantity, unit_cost_cents)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, poId, line.sku, line.quantity, costMap.get(line.sku)!],
    );
  }

  return {
    poId,
    supplierId: input.supplierId,
    status,
    totalCents,
    lineCount: input.lines.length,
  };
}

export async function updatePurchaseOrderStatus(
  db: QueryExecutor,
  orgId: string,
  poId: string,
  nextStatus: PoStatus,
  approverUserId?: string,
): Promise<{ poId: string; status: PoStatus }> {
  const rows = await db.query<{ poId: string; status: PoStatus }>(
    `UPDATE public.purchase_orders
     SET status = $3,
         approved_by_user_id = COALESCE($4, approved_by_user_id),
         updated_at = now()
     WHERE org_id = $1 AND po_id = $2
     RETURNING po_id AS "poId", status`,
    [orgId, poId, nextStatus, approverUserId ?? null],
  );
  if (rows.length === 0) {
    throw new DomainValidationError(`Purchase order '${poId}' was not found.`);
  }
  return rows[0];
}

export async function receivePurchaseOrder(
  db: QueryExecutor,
  orgId: string,
  userId: string,
  poId: string,
): Promise<{ poId: string; status: "received"; itemsRestocked: number }> {
  const po = await db.query<{ status: PoStatus }>(
    `SELECT status FROM public.purchase_orders WHERE org_id = $1 AND po_id = $2 LIMIT 1`,
    [orgId, poId],
  );
  if (po.length === 0) {
    throw new DomainValidationError(`Purchase order '${poId}' was not found.`);
  }
  if (po[0].status === "received" || po[0].status === "cancelled") {
    throw new DomainValidationError(
      `Purchase order '${poId}' is already '${po[0].status}'.`,
    );
  }

  const lines = await db.query<{ sku: string; quantity: number }>(
    `SELECT sku, quantity::int AS quantity FROM public.purchase_order_lines WHERE org_id = $1 AND po_id = $2`,
    [orgId, poId],
  );
  for (const line of lines) {
    await recordStockMovement(db, orgId, userId, {
      sku: line.sku,
      movementType: "receipt",
      deltaQty: line.quantity,
      note: `Received via PO ${poId}`,
    });
  }
  await updatePurchaseOrderStatus(db, orgId, poId, "received");
  return { poId, status: "received", itemsRestocked: lines.length };
}

export async function getInventoryDashboardKpis(
  db: QueryExecutor,
  orgId: string,
): Promise<{
  totalSkus: number;
  lowStockCount: number;
  totalUnitsOnHand: number;
  totalValuationCents: number;
  openPoCount: number;
  pendingApprovalCount: number;
  topSupplierName: string | null;
}> {
  const itemAgg = await db.query<{
    totalSkus: number;
    lowStockCount: number;
    totalUnitsOnHand: number;
    totalValuationCents: number;
  }>(
    `SELECT
       COUNT(*)::int AS "totalSkus",
       COUNT(*) FILTER (WHERE qty_on_hand <= reorder_point)::int AS "lowStockCount",
       COALESCE(SUM(qty_on_hand), 0)::int AS "totalUnitsOnHand",
       COALESCE(SUM(qty_on_hand * unit_cost_cents), 0)::int AS "totalValuationCents"
     FROM public.inventory_items
     WHERE org_id = $1`,
    [orgId],
  );

  const poAgg = await db.query<{
    openPoCount: number;
    pendingApprovalCount: number;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE status IN ('draft', 'pending_approval', 'approved', 'sent'))::int AS "openPoCount",
       COUNT(*) FILTER (WHERE status = 'pending_approval')::int AS "pendingApprovalCount"
     FROM public.purchase_orders
     WHERE org_id = $1`,
    [orgId],
  );

  const topSup = await db.query<{ name: string }>(
    `SELECT s.name
     FROM public.inventory_items i
     JOIN public.suppliers s ON s.org_id = i.org_id AND s.supplier_id = i.supplier_id
     WHERE i.org_id = $1
     GROUP BY s.supplier_id, s.name
     ORDER BY SUM(i.qty_on_hand * i.unit_cost_cents) DESC
     LIMIT 1`,
    [orgId],
  );

  const i = itemAgg[0] ?? {
    totalSkus: 0,
    lowStockCount: 0,
    totalUnitsOnHand: 0,
    totalValuationCents: 0,
  };
  const p = poAgg[0] ?? { openPoCount: 0, pendingApprovalCount: 0 };

  return {
    ...i,
    ...p,
    topSupplierName: topSup[0]?.name ? sanitizeUntrustedText(topSup[0].name) : null,
  };
}

export async function searchSupplierTerms(
  db: QueryExecutor,
  orgId: string,
  vectorLiteral: string,
  similarityThreshold: number = 0.52,
  limit: number = 4,
): Promise<{
  matches: Array<{
    documentId: string;
    line: number;
    content: string;
    similarity: number;
  }>;
  abstained: boolean;
}> {
  const rows = await db.query<{
    documentId: string;
    line: number;
    content: string;
    similarity: number;
  }>(
    `SELECT
       document_id AS "documentId",
       line::int AS line,
       content,
       (1 - (embedding <=> $2::vector(1024)))::float AS similarity
     FROM public.supplier_policy_passages
     WHERE org_id = $1 AND embedding IS NOT NULL
     ORDER BY embedding <=> $2::vector(1024) ASC
     LIMIT $3`,
    [orgId, vectorLiteral, limit],
  );
  const filtered = rows.filter((r) => r.similarity >= similarityThreshold);
  return {
    matches: filtered.map((m) => ({
      ...m,
      content: sanitizeUntrustedText(m.content),
    })),
    abstained: filtered.length === 0,
  };
}
