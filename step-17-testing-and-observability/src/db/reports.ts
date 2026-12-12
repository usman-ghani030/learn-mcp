import type { QueryExecutor } from "./client.js";

export type ReportStatus =
  | "running"
  | "waiting_approval"
  | "input_required"
  | "completed"
  | "published"
  | "cancelled"
  | "refused"
  | "failed";

export type McpTaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export interface ReportOrderLine {
  orderId: string;
  orderDate: string;
  customerId: string;
  customerName: string;
  productId: string;
  productName: string;
  quantity: number;
  unitPriceCents: number;
}

export interface SalesReportSummary {
  year: number;
  totals: {
    orderCount: number;
    totalUnits: number;
    revenueCents: number;
  };
  byMonth: Array<{ month: string; orderCount: number; totalUnits: number; revenueCents: number }>;
  topProducts: Array<{ productId: string; productName: string; totalUnits: number; revenueCents: number }>;
  topCustomers: Array<{ customerId: string; customerName: string; orderCount: number; revenueCents: number }>;
}

export interface ReportRecord {
  orgId: string;
  runId: string;
  createdByUserId: string;
  reportYear: number;
  months: number;
  progressPct: number;
  status: ReportStatus;
  currentStep: string;
  approvedByUserId: string | null;
  refusalReason: string | null;
  errorMessage: string | null;
  summaryJson: SalesReportSummary | null;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
}

const REPORT_RETURNING_COLS = `
  org_id AS "orgId",
  run_id AS "runId",
  created_by_user_id AS "createdByUserId",
  report_year::int AS "reportYear",
  months::int AS "months",
  progress_pct::int AS "progressPct",
  status,
  current_step AS "currentStep",
  approved_by_user_id AS "approvedByUserId",
  refusal_reason AS "refusalReason",
  error_message AS "errorMessage",
  summary_json AS "summaryJson",
  created_at::text AS "createdAt",
  updated_at::text AS "updatedAt",
  published_at::text AS "publishedAt"
`;

export const INIT_REPORT_SQL = `
  INSERT INTO public.reports (org_id, run_id, created_by_user_id, report_year, months, progress_pct, status, current_step)
  VALUES ($1, $2, $3, $4, $5, $6, 'running', $7)
  ON CONFLICT (org_id, run_id) DO UPDATE SET
    current_step = CASE
      WHEN public.reports.status = 'running' THEN EXCLUDED.current_step
      ELSE public.reports.current_step
    END,
    progress_pct = GREATEST(public.reports.progress_pct, EXCLUDED.progress_pct),
    updated_at = now()
  RETURNING ${REPORT_RETURNING_COLS}
`;

export const READ_SPAN_ORDERS_PAGE_SQL = `
  SELECT
    o.order_id AS "orderId",
    o.order_date::text AS "orderDate",
    o.customer_id AS "customerId",
    c.name AS "customerName",
    oi.product_id AS "productId",
    p.name AS "productName",
    oi.quantity::int AS "quantity",
    oi.unit_price_cents::bigint AS "unitPriceCents"
  FROM public.orders o
  JOIN public.customers c
    ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  JOIN public.order_items oi
    ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  JOIN public.products p
    ON p.org_id = oi.org_id AND p.product_id = oi.product_id
  WHERE o.org_id = $1
    AND o.status <> 'cancelled'
    AND o.order_date >= ((make_date($2, 12, 31) + interval '1 day') - make_interval(months => $3))::date
    AND o.order_date <= make_date($2, 12, 31)
  ORDER BY o.order_date ASC, o.order_id ASC, oi.line_number ASC
  LIMIT $4 OFFSET $5
`;

export const UPDATE_REPORT_PROGRESS_SQL = `
  UPDATE public.reports
  SET
    status = $3,
    current_step = $4,
    progress_pct = $5,
    updated_at = now()
  WHERE org_id = $1 AND run_id = $2
    AND status NOT IN ('cancelled', 'published', 'refused', 'completed')
`;

export const COMPLETE_REPORT_SQL = `
  INSERT INTO public.reports (
    org_id, run_id, created_by_user_id, report_year, months, progress_pct, status, current_step, summary_json, published_at
  )
  VALUES ($1, $2, $3, $4, $5, 100, 'completed', 'completed', $6::jsonb, now())
  ON CONFLICT (org_id, run_id) DO UPDATE SET
    status = CASE
      WHEN public.reports.status IN ('cancelled', 'refused') THEN public.reports.status
      ELSE 'completed'
    END,
    current_step = CASE
      WHEN public.reports.status IN ('cancelled', 'refused') THEN public.reports.current_step
      ELSE 'completed'
    END,
    progress_pct = CASE
      WHEN public.reports.status IN ('cancelled', 'refused') THEN public.reports.progress_pct
      ELSE 100
    END,
    summary_json = EXCLUDED.summary_json,
    published_at = COALESCE(public.reports.published_at, now()),
    updated_at = now()
`;

export const SAVE_REPORT_DRAFT_SQL = `
  INSERT INTO public.reports (
    org_id, run_id, created_by_user_id, report_year, months, progress_pct, status, current_step, summary_json
  )
  VALUES ($1, $2, $3, $4, $5, 90, 'waiting_approval', 'wait-for-approval', $6::jsonb)
  ON CONFLICT (org_id, run_id) DO UPDATE SET
    status = CASE
      WHEN public.reports.status IN ('published', 'refused', 'cancelled') THEN public.reports.status
      ELSE 'waiting_approval'
    END,
    current_step = CASE
      WHEN public.reports.status IN ('published', 'refused', 'cancelled') THEN public.reports.current_step
      ELSE 'wait-for-approval'
    END,
    progress_pct = CASE
      WHEN public.reports.status IN ('published', 'refused', 'cancelled') THEN public.reports.progress_pct
      ELSE 90
    END,
    summary_json = EXCLUDED.summary_json,
    updated_at = now()
`;

export const PUBLISH_REPORT_SQL = `
  UPDATE public.reports
  SET
    status = 'published',
    current_step = 'published',
    progress_pct = 100,
    approved_by_user_id = $3,
    refusal_reason = NULL,
    updated_at = now(),
    published_at = COALESCE(published_at, now())
  WHERE org_id = $1 AND run_id = $2
`;

export const REFUSE_REPORT_SQL = `
  UPDATE public.reports
  SET
    status = 'refused',
    current_step = 'refused',
    refusal_reason = $3,
    updated_at = now()
  WHERE org_id = $1 AND run_id = $2
`;

export const CANCEL_REPORT_SQL = `
  UPDATE public.reports
  SET
    status = 'cancelled',
    current_step = 'cancelled',
    refusal_reason = $3,
    updated_at = now()
  WHERE org_id = $1 AND run_id = $2
    AND status NOT IN ('published', 'completed')
  RETURNING ${REPORT_RETURNING_COLS}
`;

export const FAIL_REPORT_SQL = `
  UPDATE public.reports
  SET
    status = 'failed',
    current_step = $3,
    error_message = $4,
    updated_at = now()
  WHERE org_id = $1 AND run_id = $2
`;

export const GET_REPORT_BY_RUN_ID_SQL = `
  SELECT ${REPORT_RETURNING_COLS}
  FROM public.reports
  WHERE org_id = $1 AND run_id = $2
`;

export const LIST_REPORTS_BY_ORG_SQL = `
  SELECT ${REPORT_RETURNING_COLS}
  FROM public.reports
  WHERE org_id = $1
  ORDER BY created_at DESC
  LIMIT $2
`;

export const AUDITABLE_REPORT_QUERIES: ReadonlyArray<{
  name: string;
  sql: string;
}> = [
  { name: "reports:init", sql: INIT_REPORT_SQL },
  { name: "reports:read_span_orders_page", sql: READ_SPAN_ORDERS_PAGE_SQL },
  { name: "reports:update_progress", sql: UPDATE_REPORT_PROGRESS_SQL },
  { name: "reports:complete", sql: COMPLETE_REPORT_SQL },
  { name: "reports:save_draft", sql: SAVE_REPORT_DRAFT_SQL },
  { name: "reports:publish", sql: PUBLISH_REPORT_SQL },
  { name: "reports:refuse", sql: REFUSE_REPORT_SQL },
  { name: "reports:cancel", sql: CANCEL_REPORT_SQL },
  { name: "reports:fail", sql: FAIL_REPORT_SQL },
  { name: "reports:get", sql: GET_REPORT_BY_RUN_ID_SQL },
  { name: "reports:list", sql: LIST_REPORTS_BY_ORG_SQL },
];

/**
 * Pure deterministic aggregator turning paged non-cancelled order lines for a
 * year/span into compact totals by month, product, and customer.
 */
export function aggregateSalesReport(
  year: number,
  lines: ReportOrderLine[],
): SalesReportSummary {
  const orderIds = new Set<string>();
  let totalUnits = 0;
  let revenueCents = 0;

  const monthMap = new Map<
    string,
    { orderIds: Set<string>; totalUnits: number; revenueCents: number }
  >();
  const productMap = new Map<
    string,
    { productName: string; totalUnits: number; revenueCents: number }
  >();
  const customerMap = new Map<
    string,
    { customerName: string; orderIds: Set<string>; revenueCents: number }
  >();

  for (const line of lines) {
    const qty = Number(line.quantity);
    const price = Number(line.unitPriceCents);
    const lineCents = qty * price;
    orderIds.add(line.orderId);
    totalUnits += qty;
    revenueCents += lineCents;

    const month = line.orderDate.slice(0, 7);
    let m = monthMap.get(month);
    if (!m) {
      m = { orderIds: new Set(), totalUnits: 0, revenueCents: 0 };
      monthMap.set(month, m);
    }
    m.orderIds.add(line.orderId);
    m.totalUnits += qty;
    m.revenueCents += lineCents;

    let p = productMap.get(line.productId);
    if (!p) {
      p = { productName: line.productName, totalUnits: 0, revenueCents: 0 };
      productMap.set(line.productId, p);
    }
    p.totalUnits += qty;
    p.revenueCents += lineCents;

    let c = customerMap.get(line.customerId);
    if (!c) {
      c = { customerName: line.customerName, orderIds: new Set(), revenueCents: 0 };
      customerMap.set(line.customerId, c);
    }
    c.orderIds.add(line.orderId);
    c.revenueCents += lineCents;
  }

  return {
    year,
    totals: {
      orderCount: orderIds.size,
      totalUnits,
      revenueCents,
    },
    byMonth: Array.from(monthMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, v]) => ({
        month,
        orderCount: v.orderIds.size,
        totalUnits: v.totalUnits,
        revenueCents: v.revenueCents,
      })),
    topProducts: Array.from(productMap.entries())
      .map(([productId, v]) => ({
        productId,
        productName: v.productName,
        totalUnits: v.totalUnits,
        revenueCents: v.revenueCents,
      }))
      .sort((a, b) => b.revenueCents - a.revenueCents)
      .slice(0, 10),
    topCustomers: Array.from(customerMap.entries())
      .map(([customerId, v]) => ({
        customerId,
        customerName: v.customerName,
        orderCount: v.orderIds.size,
        revenueCents: v.revenueCents,
      }))
      .sort((a, b) => b.revenueCents - a.revenueCents)
      .slice(0, 10),
  };
}

export async function initReportRecord(
  db: QueryExecutor,
  orgId: string,
  userId: string,
  runId: string,
  year: number,
  months: number = 12,
  progressPct: number = 10,
  currentStep: string = "queued",
): Promise<ReportRecord> {
  const rows = await db.query<ReportRecord>(INIT_REPORT_SQL, [
    orgId,
    runId,
    userId,
    year,
    months,
    progressPct,
    currentStep,
  ]);
  return rows[0];
}

function normalizeSummary(raw: unknown): SalesReportSummary | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    return JSON.parse(raw) as SalesReportSummary;
  }
  return raw as SalesReportSummary;
}

export async function getReportByRunId(
  db: QueryExecutor,
  orgId: string,
  runId: string,
): Promise<ReportRecord | null> {
  const rows = await db.query<ReportRecord>(GET_REPORT_BY_RUN_ID_SQL, [
    orgId,
    runId,
  ]);
  if (rows.length === 0) {
    return null;
  }
  const row = rows[0];
  return {
    ...row,
    summaryJson: normalizeSummary(row.summaryJson),
  };
}

export async function listReportsForOrg(
  db: QueryExecutor,
  orgId: string,
  limit: number = 25,
): Promise<ReportRecord[]> {
  const rows = await db.query<ReportRecord>(LIST_REPORTS_BY_ORG_SQL, [
    orgId,
    limit,
  ]);
  return rows.map((row) => ({
    ...row,
    summaryJson: normalizeSummary(row.summaryJson),
  }));
}

/**
 * Maps internal Workflow/Postgres state plus optional Cloudflare Workflow engine
 * status onto the standard MCP Task lifecycle state.
 */
export function mapRecordToMcpTaskStatus(
  record: ReportRecord,
  engineStatus?: string | null,
): McpTaskStatus {
  if (record.status === "cancelled" || engineStatus === "terminated") {
    return "cancelled";
  }
  if (record.status === "failed" || record.status === "refused" || engineStatus === "errored") {
    return "failed";
  }
  if (record.status === "input_required") {
    return "input_required";
  }
  if (record.status === "completed" || record.status === "published") {
    return "completed";
  }
  return "working";
}
