import type { QueryExecutor } from "./client.js";
import { createOrder } from "./queries.js";

export interface ImportQueueRow {
  rowNumber: number;
  customerId: string;
  productId: string;
  quantityRaw: string;
  orderDateRaw: string;
}

export interface ImportBatchMessage {
  importId: string;
  batchIndex: number;
  rows: ImportQueueRow[];
  requiredRole?: "admin" | "member";
}

export interface ImportStatusRecord {
  importId: string;
  createdByUserId: string;
  status:
    | "queued"
    | "processing"
    | "completed"
    | "completed_with_errors"
    | "refused";
  refusalReason: string | null;
  totalRows: number;
  rowsDone: number;
  rowsFailed: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface ImportFailureRow {
  rowNumber: number;
  errorReason: string;
}

export const CREATE_IMPORT_SQL = `
  INSERT INTO public.imports (org_id, import_id, created_by_user_id, status, total_rows)
  VALUES ($1, $2, $3, 'queued', $4)
  RETURNING
    import_id AS "importId",
    created_by_user_id AS "createdByUserId",
    status,
    refusal_reason AS "refusalReason",
    total_rows::int AS "totalRows",
    rows_done::int AS "rowsDone",
    rows_failed::int AS "rowsFailed",
    created_at::text AS "createdAt",
    updated_at::text AS "updatedAt",
    completed_at::text AS "completedAt"
`;

export const GET_IMPORT_STATUS_FOR_USER_SQL = `
  SELECT
    import_id AS "importId",
    created_by_user_id AS "createdByUserId",
    status,
    refusal_reason AS "refusalReason",
    total_rows::int AS "totalRows",
    rows_done::int AS "rowsDone",
    rows_failed::int AS "rowsFailed",
    created_at::text AS "createdAt",
    updated_at::text AS "updatedAt",
    completed_at::text AS "completedAt"
  FROM public.imports
  WHERE org_id = $1 AND import_id = $2 AND created_by_user_id = $3
`;

export const GET_IMPORT_FOR_CONSUMER_SQL = `
  SELECT
    import_id AS "importId",
    created_by_user_id AS "createdByUserId",
    status,
    total_rows::int AS "totalRows"
  FROM public.imports
  WHERE org_id = $1 AND import_id = $2
`;

export const LIST_IMPORT_FAILURES_SQL = `
  SELECT
    row_number::int AS "rowNumber",
    COALESCE(error_reason, 'Unknown row error') AS "errorReason"
  FROM public.import_rows
  WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
  ORDER BY row_number ASC
  LIMIT $3
`;

export const MARK_IMPORT_REFUSED_SQL = `
  UPDATE public.imports
  SET
    status = 'refused',
    refusal_reason = $3,
    updated_at = now(),
    completed_at = COALESCE(completed_at, now())
  WHERE org_id = $1 AND import_id = $2
`;

export const GET_IMPORT_ROW_SQL = `
  SELECT status, order_id AS "orderId"
  FROM public.import_rows
  WHERE org_id = $1 AND import_id = $2 AND row_number = $3
`;

export const RECORD_IMPORT_ROW_SQL = `
  INSERT INTO public.import_rows (org_id, import_id, row_number, status, order_id, error_reason)
  VALUES ($1, $2, $3, $4, $5, $6)
  ON CONFLICT (org_id, import_id, row_number) DO NOTHING
`;

export const REFRESH_IMPORT_COUNTS_SQL = `
  WITH counts AS (
    SELECT
      COUNT(*) FILTER (WHERE status = 'done')::int AS done_count,
      COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_count
    FROM public.import_rows
    WHERE org_id = $1 AND import_id = $2
  )
  UPDATE public.imports i
  SET
    rows_done = counts.done_count,
    rows_failed = counts.failed_count,
    status = CASE
      WHEN i.status = 'refused' THEN 'refused'
      WHEN (counts.done_count + counts.failed_count) >= i.total_rows THEN
        CASE WHEN counts.failed_count > 0 THEN 'completed_with_errors' ELSE 'completed' END
      ELSE 'processing'
    END,
    completed_at = CASE
      WHEN i.status = 'refused' THEN i.completed_at
      WHEN (counts.done_count + counts.failed_count) >= i.total_rows THEN COALESCE(i.completed_at, now())
      ELSE NULL
    END,
    updated_at = now()
  FROM counts
  WHERE i.org_id = $1 AND i.import_id = $2
  RETURNING
    i.status,
    i.rows_done::int AS "rowsDone",
    i.rows_failed::int AS "rowsFailed",
    i.total_rows::int AS "totalRows"
`;

export const AUDITABLE_IMPORT_QUERIES: ReadonlyArray<{
  name: string;
  sql: string;
}> = [
  { name: "imports:create", sql: CREATE_IMPORT_SQL },
  { name: "imports:get_for_user", sql: GET_IMPORT_STATUS_FOR_USER_SQL },
  { name: "imports:get_for_consumer", sql: GET_IMPORT_FOR_CONSUMER_SQL },
  { name: "imports:list_failures", sql: LIST_IMPORT_FAILURES_SQL },
  { name: "imports:mark_refused", sql: MARK_IMPORT_REFUSED_SQL },
  { name: "import_rows:get", sql: GET_IMPORT_ROW_SQL },
  { name: "import_rows:record", sql: RECORD_IMPORT_ROW_SQL },
  { name: "imports:refresh_counts", sql: REFRESH_IMPORT_COUNTS_SQL },
];

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoCalendarDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) {
    return false;
  }
  const [y, m, d] = raw.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Validates one queued CSV row. Returns either normalized `createOrder` args
 * or a clear permanent error message (non-retryable).
 */
export function validateImportRow(row: ImportQueueRow):
  | {
      ok: true;
      customerId: string;
      productId: string;
      quantity: number;
      orderDate?: string;
    }
  | { ok: false; reason: string } {
  const customerId = row.customerId.trim();
  const productId = row.productId.trim();
  if (!customerId) {
    return { ok: false, reason: "Missing customer_id." };
  }
  if (!productId) {
    return { ok: false, reason: "Missing product_id." };
  }

  const qtyText = row.quantityRaw.trim();
  if (!/^\d+$/.test(qtyText)) {
    return {
      ok: false,
      reason: `Invalid quantity '${row.quantityRaw}': must be a whole positive integer (1-10000).`,
    };
  }
  const quantity = Number(qtyText);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10_000) {
    return {
      ok: false,
      reason: `Quantity ${quantity} out of range (must be 1-10000).`,
    };
  }

  const dateText = row.orderDateRaw.trim();
  if (dateText && !isValidIsoCalendarDate(dateText)) {
    return {
      ok: false,
      reason: `Invalid order_date '${row.orderDateRaw}': expected valid YYYY-MM-DD date.`,
    };
  }

  return {
    ok: true,
    customerId,
    productId,
    quantity,
    ...(dateText ? { orderDate: dateText } : {}),
  };
}

/**
 * Distinguishes transient database/network failures (should retry queue
 * delivery) from deterministic row-level domain errors (record failed & ack).
 */
export function isTransientImportError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return true;
  }
  if (err.name === "DomainValidationError") {
    return false;
  }
  const code = (err as Error & { code?: string }).code;
  if (code === "23503" || code === "23514" || code === "22P02") {
    return false;
  }
  return true;
}

export async function createImportRecord(
  db: QueryExecutor,
  orgId: string,
  userId: string,
  importId: string,
  totalRows: number,
): Promise<ImportStatusRecord> {
  const rows = await db.query<ImportStatusRecord>(CREATE_IMPORT_SQL, [
    orgId,
    importId,
    userId,
    totalRows,
  ]);
  return rows[0];
}

export async function getImportStatusForUser(
  db: QueryExecutor,
  orgId: string,
  importId: string,
  userId: string,
  failureLimit: number = 20,
): Promise<{
  record: ImportStatusRecord | null;
  failures: ImportFailureRow[];
}> {
  const records = await db.query<ImportStatusRecord>(
    GET_IMPORT_STATUS_FOR_USER_SQL,
    [orgId, importId, userId],
  );
  if (records.length === 0) {
    return { record: null, failures: [] };
  }
  const failures = await db.query<ImportFailureRow>(LIST_IMPORT_FAILURES_SQL, [
    orgId,
    importId,
    failureLimit,
  ]);
  return { record: records[0], failures };
}

/**
 * Processes one batch of rows inside an active tenant transaction, ensuring
 * duplicate deliveries never double-insert or double-count via `(org_id, import_id, row_number)`.
 */
export async function applyImportBatchInTenant(
  db: QueryExecutor,
  orgId: string,
  importId: string,
  rows: ImportQueueRow[],
): Promise<{
  skippedAsRefused: boolean;
  doneInBatch: number;
  failedInBatch: number;
  alreadyRecorded: number;
}> {
  const headers = await db.query<{
    importId: string;
    createdByUserId: string;
    status: string;
    totalRows: number;
  }>(GET_IMPORT_FOR_CONSUMER_SQL, [orgId, importId]);

  if (headers.length === 0) {
    throw new Error(
      `Import ${importId} does not exist under org ${orgId}; refusing cross-tenant write.`,
    );
  }
  if (headers[0].status === "refused") {
    return {
      skippedAsRefused: true,
      doneInBatch: 0,
      failedInBatch: 0,
      alreadyRecorded: rows.length,
    };
  }

  let doneInBatch = 0;
  let failedInBatch = 0;
  let alreadyRecorded = 0;

  for (const row of rows) {
    const existing = await db.query<{ status: string }>(GET_IMPORT_ROW_SQL, [
      orgId,
      importId,
      row.rowNumber,
    ]);
    if (existing.length > 0) {
      alreadyRecorded++;
      continue;
    }

    const validated = validateImportRow(row);
    if (!validated.ok) {
      await db.query(RECORD_IMPORT_ROW_SQL, [
        orgId,
        importId,
        row.rowNumber,
        "failed",
        null,
        validated.reason,
      ]);
      failedInBatch++;
      continue;
    }

    try {
      const created = await createOrder(db, orgId, {
        customerId: validated.customerId,
        ...(validated.orderDate ? { orderDate: validated.orderDate } : {}),
        items: [{ productId: validated.productId, quantity: validated.quantity }],
      });
      await db.query(RECORD_IMPORT_ROW_SQL, [
        orgId,
        importId,
        row.rowNumber,
        "done",
        created.orderId,
        null,
      ]);
      doneInBatch++;
    } catch (err) {
      if (isTransientImportError(err)) {
        throw err;
      }
      const reason =
        err instanceof Error ? err.message : "Order validation failed.";
      await db.query(RECORD_IMPORT_ROW_SQL, [
        orgId,
        importId,
        row.rowNumber,
        "failed",
        null,
        reason,
      ]);
      failedInBatch++;
    }
  }

  await db.query(REFRESH_IMPORT_COUNTS_SQL, [orgId, importId]);
  return {
    skippedAsRefused: false,
    doneInBatch,
    failedInBatch,
    alreadyRecorded,
  };
}

/**
 * Records remaining rows in a dead-lettered message as failed so the parent
 * import completes cleanly rather than remaining in `processing` forever.
 */
export async function recordDeadLetterBatchInTenant(
  db: QueryExecutor,
  orgId: string,
  importId: string,
  rows: ImportQueueRow[],
  reason: string,
): Promise<void> {
  const headers = await db.query<{ importId: string; status: string }>(
    GET_IMPORT_FOR_CONSUMER_SQL,
    [orgId, importId],
  );
  if (headers.length === 0 || headers[0].status === "refused") {
    return;
  }

  for (const row of rows) {
    await db.query(RECORD_IMPORT_ROW_SQL, [
      orgId,
      importId,
      row.rowNumber,
      "failed",
      null,
      reason,
    ]);
  }
  await db.query(REFRESH_IMPORT_COUNTS_SQL, [orgId, importId]);
}
