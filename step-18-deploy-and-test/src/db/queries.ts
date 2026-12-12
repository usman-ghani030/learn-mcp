import { DomainValidationError, type QueryExecutor } from "./client.js";

export const ORDER_STATUSES = [
  "pending",
  "confirmed",
  "shipped",
  "delivered",
  "cancelled",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const BUSINESS_QUESTIONS = [
  "revenue_by_customer",
  "revenue_by_category",
  "top_products",
  "monthly_revenue",
  "order_details",
  "orders_by_status",
  "customers_without_orders",
  "products_never_ordered",
  "price_drift_orders",
  "city_sales_breakdown",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const SUMMARY_GROUP_BY = ["month", "product", "customer"] as const;
export type SummaryGroupBy = (typeof SUMMARY_GROUP_BY)[number];

export interface BusinessQuestionOptions {
  limit: number;
  status?: string;
  orderId?: string;
}

export interface BusinessQuestionSpec {
  id: BusinessQuestion;
  title: string;
  description: string;
  sql: string;
  buildParams: (orgId: string, opts: BusinessQuestionOptions) => unknown[];
}

export interface BusinessQuestionResult {
  question: BusinessQuestion;
  title: string;
  description: string;
  rowCount: number;
  rows: Record<string, unknown>[];
}

export interface ListOrdersFilters {
  customerId?: string;
  productId?: string;
  status?: OrderStatus;
  fromDate?: string;
  toDate?: string;
  cursor?: string;
  limit: number;
}

export interface OrderSummaryRow {
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  lineCount: number;
  totalUnits: number;
  totalCents: number;
}

export interface ListOrdersResult {
  orders: OrderSummaryRow[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface SalesSummaryInput {
  groupBy: SummaryGroupBy;
  fromDate?: string;
  toDate?: string;
  limit: number;
}

export interface SalesSummaryResult {
  groupBy: SummaryGroupBy;
  totals: {
    orderCount: number;
    totalUnits: number;
    revenueCents: number;
  };
  buckets: Record<string, unknown>[];
}

export interface CreateOrderItemInput {
  productId: string;
  quantity: number;
}

export interface CreateOrderInput {
  customerId: string;
  orderDate?: string;
  items: CreateOrderItemInput[];
}

export interface CreatedOrderResult {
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

export interface SchemaColumnInfo {
  schemaName: string;
  tableName: string;
  columnName: string;
  ordinalPosition: number;
  dataType: string;
  isNullable: boolean;
  columnDefault: string | null;
}

export interface SchemaConstraintInfo {
  schemaName: string;
  tableName: string;
  constraintName: string;
  constraintType: string;
  definition: string;
}

export interface SchemaDescriptionResult {
  schemas: string[];
  tableCount: number;
  tables: Array<{
    schemaName: string;
    tableName: string;
    columns: Array<{
      name: string;
      type: string;
      nullable: boolean;
      defaultValue: string | null;
    }>;
    constraints: Array<{
      name: string;
      type: string;
      definition: string;
    }>;
  }>;
}

/**
 * Converts Postgres `bigint` numeric strings to JS numbers when safe integers.
 */
function normalizeRowNumbers(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (typeof value === "string" && /^-?\d+$/.test(value)) {
      const parsed = Number(value);
      out[key] = Number.isSafeInteger(parsed) ? parsed : value;
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function encodeOrderCursor(orderDate: string, orderId: string): string {
  const json = JSON.stringify({ orderDate, orderId });
  return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeOrderCursor(
  cursor: string,
): { orderDate: string; orderId: string } {
  try {
    const padded = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const json = atob(padded);
    const parsed = JSON.parse(json) as {
      orderDate?: unknown;
      orderId?: unknown;
    };
    if (
      typeof parsed.orderDate !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(parsed.orderDate) ||
      typeof parsed.orderId !== "string" ||
      parsed.orderId.length === 0 ||
      parsed.orderId.length > 64
    ) {
      throw new Error("Invalid cursor fields");
    }
    return { orderDate: parsed.orderDate, orderId: parsed.orderId };
  } catch {
    throw new DomainValidationError(
      "Invalid pagination cursor. Pass the exact `nextCursor` returned by a previous `list_orders` call.",
    );
  }
}

export const BUSINESS_QUESTION_SPECS: Record<BusinessQuestion, BusinessQuestionSpec> = {
  revenue_by_customer: {
    id: "revenue_by_customer",
    title: "Revenue by customer",
    description:
      "Completed and open (non-cancelled) order count, units bought, and total revenue per customer.",
    sql: `
      SELECT
        c.customer_id,
        c.name AS customer_name,
        c.city,
        COUNT(DISTINCT CASE WHEN o.status <> 'cancelled' THEN o.order_id END)::int AS order_count,
        COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN oi.quantity ELSE 0 END), 0)::int AS total_units,
        COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN oi.quantity * oi.unit_price_cents ELSE 0 END), 0)::bigint AS revenue_cents
      FROM public.customers c
      LEFT JOIN public.orders o
        ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      LEFT JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE c.org_id = $1
        AND ($2::text IS NULL OR o.status = $2)
      GROUP BY c.customer_id, c.name, c.city
      ORDER BY revenue_cents DESC, c.customer_id ASC
      LIMIT $3
    `,
    buildParams: (orgId, opts) => [orgId, opts.status ?? null, opts.limit],
  },

  revenue_by_category: {
    id: "revenue_by_category",
    title: "Revenue by category",
    description:
      "Units sold and billed revenue grouped by product category, excluding cancelled orders.",
    sql: `
      SELECT
        cat.category_id,
        cat.name AS category_name,
        COUNT(DISTINCT p.product_id)::int AS product_count,
        COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN oi.quantity ELSE 0 END), 0)::int AS units_sold,
        COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN oi.quantity * oi.unit_price_cents ELSE 0 END), 0)::bigint AS revenue_cents
      FROM public.categories cat
      LEFT JOIN public.products p
        ON p.org_id = cat.org_id AND p.category_id = cat.category_id
      LEFT JOIN public.order_items oi
        ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      LEFT JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      WHERE cat.org_id = $1
      GROUP BY cat.category_id, cat.name
      ORDER BY revenue_cents DESC, cat.category_id ASC
      LIMIT $2
    `,
    buildParams: (orgId, opts) => [orgId, opts.limit],
  },

  top_products: {
    id: "top_products",
    title: "Top selling products",
    description:
      "Products ranked by billed revenue across non-cancelled orders.",
    sql: `
      SELECT
        p.product_id,
        p.sku,
        p.name AS product_name,
        cat.name AS category_name,
        p.catalog_price_cents::bigint AS catalog_price_cents,
        COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN oi.quantity ELSE 0 END), 0)::int AS units_sold,
        COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN oi.quantity * oi.unit_price_cents ELSE 0 END), 0)::bigint AS revenue_cents,
        ROUND(AVG(CASE WHEN o.status <> 'cancelled' THEN oi.unit_price_cents END))::bigint AS avg_billed_unit_price_cents
      FROM public.products p
      JOIN public.categories cat
        ON cat.org_id = p.org_id AND cat.category_id = p.category_id
      LEFT JOIN public.order_items oi
        ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      LEFT JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      WHERE p.org_id = $1
      GROUP BY p.product_id, p.sku, p.name, cat.name, p.catalog_price_cents
      ORDER BY revenue_cents DESC, units_sold DESC, p.product_id ASC
      LIMIT $2
    `,
    buildParams: (orgId, opts) => [orgId, opts.limit],
  },

  order_details: {
    id: "order_details",
    title: "Order line-item details",
    description:
      "Order headers joined with customer and line-item details (optionally filtered by orderId or status).",
    sql: `
      SELECT
        o.order_id,
        o.order_date::text AS order_date,
        o.status,
        c.customer_id,
        c.name AS customer_name,
        c.city AS customer_city,
        oi.line_number,
        p.product_id,
        p.sku,
        p.name AS product_name,
        oi.quantity,
        oi.unit_price_cents::bigint AS unit_price_cents,
        (oi.quantity * oi.unit_price_cents)::bigint AS line_total_cents
      FROM public.orders o
      JOIN public.customers c
        ON c.org_id = o.org_id AND c.customer_id = o.customer_id
      JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE o.org_id = $1
        AND ($2::text IS NULL OR o.order_id = $2)
        AND ($3::text IS NULL OR o.status = $3)
      ORDER BY o.order_date DESC, o.order_id ASC, oi.line_number ASC
      LIMIT $4
    `,
    buildParams: (orgId, opts) => [
      orgId,
      opts.orderId ?? null,
      opts.status ?? null,
      opts.limit,
    ],
  },

  orders_by_status: {
    id: "orders_by_status",
    title: "Orders by status",
    description:
      "Order count, total units, and billed value broken down by order lifecycle status.",
    sql: `
      SELECT
        o.status,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        COALESCE(SUM(oi.quantity), 0)::int AS total_units,
        COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::bigint AS total_value_cents
      FROM public.orders o
      LEFT JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
      GROUP BY o.status
      ORDER BY order_count DESC, o.status ASC
      LIMIT $2
    `,
    buildParams: (orgId, opts) => [orgId, opts.limit],
  },

  customers_without_orders: {
    id: "customers_without_orders",
    title: "Customers without orders",
    description: "Customers in the normalized schema who have placed zero orders.",
    sql: `
      SELECT
        c.customer_id,
        c.name AS customer_name,
        c.email,
        c.city,
        c.created_at::text AS created_at
      FROM public.customers c
      LEFT JOIN public.orders o
        ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      WHERE c.org_id = $1
        AND o.order_id IS NULL
      ORDER BY c.customer_id ASC
      LIMIT $2
    `,
    buildParams: (orgId, opts) => [orgId, opts.limit],
  },

  products_never_ordered: {
    id: "products_never_ordered",
    title: "Products never ordered",
    description: "Catalog products that appear on zero order lines.",
    sql: `
      SELECT
        p.product_id,
        p.sku,
        p.name AS product_name,
        cat.name AS category_name,
        p.catalog_price_cents::bigint AS catalog_price_cents,
        p.active
      FROM public.products p
      JOIN public.categories cat
        ON cat.org_id = p.org_id AND cat.category_id = p.category_id
      LEFT JOIN public.order_items oi
        ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      WHERE p.org_id = $1
        AND oi.order_id IS NULL
      ORDER BY p.product_id ASC
      LIMIT $2
    `,
    buildParams: (orgId, opts) => [orgId, opts.limit],
  },

  price_drift_orders: {
    id: "price_drift_orders",
    title: "Historical vs catalog price differences",
    description:
      "Order lines where historical unit_price_cents differs from current catalog_price_cents.",
    sql: `
      SELECT
        o.order_id,
        o.order_date::text AS order_date,
        o.status,
        p.product_id,
        p.name AS product_name,
        oi.quantity,
        oi.unit_price_cents::bigint AS historical_unit_price_cents,
        p.catalog_price_cents::bigint AS current_catalog_price_cents,
        (oi.unit_price_cents - p.catalog_price_cents)::bigint AS unit_price_diff_cents
      FROM public.order_items oi
      JOIN public.orders o
        ON o.org_id = oi.org_id AND o.order_id = oi.order_id
      JOIN public.products p
        ON p.org_id = oi.org_id AND p.product_id = oi.product_id
      WHERE oi.org_id = $1
        AND oi.unit_price_cents <> p.catalog_price_cents
      ORDER BY o.order_date DESC, o.order_id ASC, oi.line_number ASC
      LIMIT $2
    `,
    buildParams: (orgId, opts) => [orgId, opts.limit],
  },

  monthly_revenue: {
    id: "monthly_revenue",
    title: "Monthly revenue summary",
    description:
      "Monthly non-cancelled order counts, distinct buying customers, units sold, and revenue.",
    sql: `
      SELECT
        TO_CHAR(DATE_TRUNC('month', o.order_date), 'YYYY-MM') AS month,
        COUNT(DISTINCT o.order_id)::int AS order_count,
        COUNT(DISTINCT o.customer_id)::int AS active_customers,
        COALESCE(SUM(oi.quantity), 0)::int AS total_units,
        COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::bigint AS revenue_cents
      FROM public.orders o
      LEFT JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE o.org_id = $1
        AND o.status <> 'cancelled'
      GROUP BY DATE_TRUNC('month', o.order_date)
      ORDER BY DATE_TRUNC('month', o.order_date) DESC
      LIMIT $2
    `,
    buildParams: (orgId, opts) => [orgId, opts.limit],
  },

  city_sales_breakdown: {
    id: "city_sales_breakdown",
    title: "Sales by customer city",
    description:
      "Customer count, non-cancelled order count, and revenue grouped by customer city.",
    sql: `
      SELECT
        c.city,
        COUNT(DISTINCT c.customer_id)::int AS customer_count,
        COUNT(DISTINCT CASE WHEN o.status <> 'cancelled' THEN o.order_id END)::int AS order_count,
        COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN oi.quantity * oi.unit_price_cents ELSE 0 END), 0)::bigint AS revenue_cents
      FROM public.customers c
      LEFT JOIN public.orders o
        ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      LEFT JOIN public.order_items oi
        ON oi.org_id = o.org_id AND oi.order_id = o.order_id
      WHERE c.org_id = $1
      GROUP BY c.city
      ORDER BY revenue_cents DESC, c.city ASC
      LIMIT $2
    `,
    buildParams: (orgId, opts) => [orgId, opts.limit],
  },
};

export const LIST_ORDERS_SQL = `
  SELECT
    o.order_id AS "orderId",
    o.order_date::text AS "orderDate",
    o.status AS "status",
    o.customer_id AS "customerId",
    c.name AS "customerName",
    COUNT(oi.line_number)::int AS "lineCount",
    COALESCE(SUM(oi.quantity), 0)::int AS "totalUnits",
    COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::bigint AS "totalCents"
  FROM public.orders o
  JOIN public.customers c
    ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  LEFT JOIN public.order_items oi
    ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::text IS NULL OR o.customer_id = $2)
    AND ($3::text IS NULL OR o.status = $3)
    AND ($4::date IS NULL OR o.order_date >= $4::date)
    AND ($5::date IS NULL OR o.order_date <= $5::date)
    AND (
      $6::text IS NULL OR EXISTS (
        SELECT 1
        FROM public.order_items prod_filter
        WHERE prod_filter.org_id = o.org_id
          AND prod_filter.order_id = o.order_id
          AND prod_filter.product_id = $6
      )
    )
    AND ($7::date IS NULL OR (o.order_date, o.order_id) < ($7::date, $8::text))
  GROUP BY o.order_id, o.order_date, o.status, o.customer_id, c.name
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $9
`;

export const SUMMARY_TOTALS_SQL = `
  SELECT
    COUNT(DISTINCT o.order_id)::int AS "orderCount",
    COALESCE(SUM(oi.quantity), 0)::int AS "totalUnits",
    COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::bigint AS "revenueCents"
  FROM public.orders o
  LEFT JOIN public.order_items oi
    ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND o.status <> 'cancelled'
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
`;

export const SUMMARY_BY_GROUP_SQL: Record<SummaryGroupBy, string> = {
  month: `
    SELECT
      TO_CHAR(DATE_TRUNC('month', o.order_date), 'YYYY-MM') AS group_key,
      TO_CHAR(DATE_TRUNC('month', o.order_date), 'YYYY-MM') AS label,
      COUNT(DISTINCT o.order_id)::int AS order_count,
      COALESCE(SUM(oi.quantity), 0)::int AS total_units,
      COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::bigint AS revenue_cents
    FROM public.orders o
    LEFT JOIN public.order_items oi
      ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE o.org_id = $1
      AND o.status <> 'cancelled'
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date <= $3::date)
    GROUP BY DATE_TRUNC('month', o.order_date)
    ORDER BY DATE_TRUNC('month', o.order_date) DESC
    LIMIT $4
  `,
  product: `
    SELECT
      p.product_id AS group_key,
      p.name AS label,
      COUNT(DISTINCT o.order_id)::int AS order_count,
      COALESCE(SUM(oi.quantity), 0)::int AS total_units,
      COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::bigint AS revenue_cents
    FROM public.products p
    JOIN public.order_items oi
      ON oi.org_id = p.org_id AND oi.product_id = p.product_id
    JOIN public.orders o
      ON o.org_id = oi.org_id AND o.order_id = oi.order_id
    WHERE p.org_id = $1
      AND o.status <> 'cancelled'
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date <= $3::date)
    GROUP BY p.product_id, p.name
    ORDER BY revenue_cents DESC, total_units DESC, p.product_id ASC
    LIMIT $4
  `,
  customer: `
    SELECT
      c.customer_id AS group_key,
      c.name AS label,
      COUNT(DISTINCT o.order_id)::int AS order_count,
      COALESCE(SUM(oi.quantity), 0)::int AS total_units,
      COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::bigint AS revenue_cents
    FROM public.customers c
    JOIN public.orders o
      ON o.org_id = c.org_id AND o.customer_id = c.customer_id
    JOIN public.order_items oi
      ON oi.org_id = o.org_id AND oi.order_id = o.order_id
    WHERE c.org_id = $1
      AND o.status <> 'cancelled'
      AND ($2::date IS NULL OR o.order_date >= $2::date)
      AND ($3::date IS NULL OR o.order_date <= $3::date)
    GROUP BY c.customer_id, c.name
    ORDER BY revenue_cents DESC, order_count DESC, c.customer_id ASC
    LIMIT $4
  `,
};

export const CREATE_ORDER_CHECK_CUSTOMER_SQL = `
  SELECT customer_id AS "customerId", name
  FROM public.customers
  WHERE org_id = $1 AND customer_id = $2
`;

export const CREATE_ORDER_FETCH_PRODUCTS_SQL = `
  SELECT
    product_id AS "productId",
    name,
    catalog_price_cents AS "catalogPriceCents",
    active
  FROM public.products
  WHERE org_id = $1 AND product_id = ANY($2::text[])
`;

export const CREATE_ORDER_INSERT_HEADER_SQL = `
  INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
  VALUES ($1, $2, $3, $4::date, 'confirmed')
`;

export const CREATE_ORDER_INSERT_ITEM_SQL = `
  INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)
  SELECT $1, $2, $3, p.product_id, $4, p.catalog_price_cents
  FROM public.products p
  WHERE p.org_id = $1 AND p.product_id = $5
`;

export const DESCRIBE_COLUMNS_SQL = `
  SELECT
    c.table_schema AS "schemaName",
    c.table_name AS "tableName",
    c.column_name AS "columnName",
    c.ordinal_position::int AS "ordinalPosition",
    c.data_type AS "dataType",
    (c.is_nullable = 'YES') AS "isNullable",
    c.column_default AS "columnDefault"
  FROM information_schema.columns c
  JOIN information_schema.tables t
    ON t.table_schema = c.table_schema AND t.table_name = c.table_name
  WHERE t.table_type = 'BASE TABLE'
    AND c.table_schema = ANY($1::text[])
    AND c.table_name <> 'schema_migrations'
  ORDER BY c.table_schema ASC, c.table_name ASC, c.ordinal_position ASC
`;

export const DESCRIBE_CONSTRAINTS_SQL = `
  SELECT
    n.nspname AS "schemaName",
    cls.relname AS "tableName",
    con.conname AS "constraintName",
    CASE con.contype
      WHEN 'p' THEN 'PRIMARY KEY'
      WHEN 'f' THEN 'FOREIGN KEY'
      WHEN 'u' THEN 'UNIQUE'
      WHEN 'c' THEN 'CHECK'
      ELSE con.contype::text
    END AS "constraintType",
    pg_get_constraintdef(con.oid, true) AS "definition"
  FROM pg_constraint con
  JOIN pg_class cls ON cls.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = cls.relnamespace
  WHERE n.nspname = ANY($1::text[])
    AND cls.relkind = 'r'
    AND cls.relname <> 'schema_migrations'
  ORDER BY n.nspname ASC, cls.relname ASC, con.contype ASC, con.conname ASC
`;

export const ORDER_BY_ID_SQL = `
  SELECT
    o.order_id AS "orderId",
    o.order_date::text AS "orderDate",
    o.status AS "status",
    o.customer_id AS "customerId",
    c.name AS "customerName",
    oi.line_number AS "lineNumber",
    oi.product_id AS "productId",
    p.name AS "productName",
    oi.quantity AS "quantity",
    oi.unit_price_cents::bigint AS "unitPriceCents"
  FROM public.orders o
  JOIN public.customers c
    ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  LEFT JOIN public.order_items oi
    ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  LEFT JOIN public.products p
    ON p.org_id = oi.org_id AND p.product_id = oi.product_id
  WHERE o.org_id = $1 AND o.order_id = $2
  ORDER BY oi.line_number ASC
`;

export const GET_TENANT_SETTINGS_SQL = `
  SELECT
    currency::text AS currency,
    fiscal_year_start_month AS "fiscalYearStartMonth",
    high_value_threshold_cents AS "highValueThresholdCents",
    updated_at::text AS "updatedAt"
  FROM public.tenant_settings
  WHERE org_id = $1
`;

export const UPSERT_TENANT_SETTINGS_SQL = `
  INSERT INTO public.tenant_settings (
    org_id, currency, fiscal_year_start_month, high_value_threshold_cents, updated_at
  )
  VALUES ($1, $2, $3, $4, now())
  ON CONFLICT (org_id) DO UPDATE SET
    currency = EXCLUDED.currency,
    fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
    high_value_threshold_cents = EXCLUDED.high_value_threshold_cents,
    updated_at = now()
  RETURNING
    currency::text AS currency,
    fiscal_year_start_month AS "fiscalYearStartMonth",
    high_value_threshold_cents AS "highValueThresholdCents",
    updated_at::text AS "updatedAt"
`;

export const GET_PLAYBOOK_SQL = `
  SELECT
    monthly_target_cents::bigint AS "monthlyTargetCents",
    sales_targets_note AS "salesTargetsNote",
    product_terms_note AS "productTermsNote",
    sign_off_steps_note AS "signOffStepsNote",
    version AS "version",
    updated_at::text AS "updatedAt"
  FROM public.company_playbook
  WHERE org_id = $1
`;

export const UPSERT_PLAYBOOK_SQL = `
  INSERT INTO public.company_playbook (
    org_id,
    monthly_target_cents,
    sales_targets_note,
    product_terms_note,
    sign_off_steps_note,
    version,
    updated_at
  )
  VALUES ($1, $2, $3, $4, $5, 1, now())
  ON CONFLICT (org_id) DO UPDATE SET
    monthly_target_cents = EXCLUDED.monthly_target_cents,
    sales_targets_note = EXCLUDED.sales_targets_note,
    product_terms_note = EXCLUDED.product_terms_note,
    sign_off_steps_note = EXCLUDED.sign_off_steps_note,
    version = public.company_playbook.version + 1,
    updated_at = now()
  RETURNING
    monthly_target_cents::bigint AS "monthlyTargetCents",
    sales_targets_note AS "salesTargetsNote",
    product_terms_note AS "productTermsNote",
    sign_off_steps_note AS "signOffStepsNote",
    version AS "version",
    updated_at::text AS "updatedAt"
`;

export const LIST_FORM_CUSTOMERS_SQL = `
  SELECT
    customer_id AS "customerId",
    name,
    city
  FROM public.customers
  WHERE org_id = $1
  ORDER BY name ASC
  LIMIT 50
`;

export const LIST_FORM_PRODUCTS_SQL = `
  SELECT
    product_id AS "productId",
    sku,
    name,
    catalog_price_cents::bigint AS "catalogPriceCents"
  FROM public.products
  WHERE org_id = $1 AND active = true
  ORDER BY name ASC
  LIMIT 100
`;

/**
 * Exports every business-data SQL statement so automated checks can verify that
 * every query contains an explicit `org_id` predicate alongside forced RLS.
 */
export const AUDITABLE_BUSINESS_QUERIES: ReadonlyArray<{
  name: string;
  sql: string;
}> = [
  ...BUSINESS_QUESTIONS.map((q) => ({
    name: `answer_business_question:${q}`,
    sql: BUSINESS_QUESTION_SPECS[q].sql,
  })),
  { name: "list_orders", sql: LIST_ORDERS_SQL },
  { name: "order_by_id", sql: ORDER_BY_ID_SQL },
  { name: "order_form:customers", sql: LIST_FORM_CUSTOMERS_SQL },
  { name: "order_form:products", sql: LIST_FORM_PRODUCTS_SQL },
  { name: "get_sales_summary:totals", sql: SUMMARY_TOTALS_SQL },
  { name: "get_sales_summary:month", sql: SUMMARY_BY_GROUP_SQL.month },
  { name: "get_sales_summary:product", sql: SUMMARY_BY_GROUP_SQL.product },
  { name: "get_sales_summary:customer", sql: SUMMARY_BY_GROUP_SQL.customer },
  { name: "create_order:check_customer", sql: CREATE_ORDER_CHECK_CUSTOMER_SQL },
  { name: "create_order:fetch_products", sql: CREATE_ORDER_FETCH_PRODUCTS_SQL },
  { name: "create_order:insert_header", sql: CREATE_ORDER_INSERT_HEADER_SQL },
  { name: "create_order:insert_item", sql: CREATE_ORDER_INSERT_ITEM_SQL },
  { name: "cancel_order", sql: "UPDATE public.orders SET status = 'cancelled' WHERE org_id = $1 AND order_id = $2" },
  { name: "tenant_settings:get", sql: GET_TENANT_SETTINGS_SQL },
  { name: "tenant_settings:upsert", sql: UPSERT_TENANT_SETTINGS_SQL },
  { name: "company_playbook:get", sql: GET_PLAYBOOK_SQL },
  { name: "company_playbook:upsert", sql: UPSERT_PLAYBOOK_SQL },
];

/**
 * Inspects `public` schema tables, columns, and relational constraints.
 */
export async function describeSchema(
  db: QueryExecutor,
): Promise<SchemaDescriptionResult> {
  const schemas = ["public"];

  const [columns, constraints] = await Promise.all([
    db.query<SchemaColumnInfo>(DESCRIBE_COLUMNS_SQL, [schemas]),
    db.query<SchemaConstraintInfo>(DESCRIBE_CONSTRAINTS_SQL, [schemas]),
  ]);

  const tableMap = new Map<
    string,
    SchemaDescriptionResult["tables"][number]
  >();

  for (const col of columns) {
    const key = `${col.schemaName}.${col.tableName}`;
    let entry = tableMap.get(key);
    if (!entry) {
      entry = {
        schemaName: col.schemaName,
        tableName: col.tableName,
        columns: [],
        constraints: [],
      };
      tableMap.set(key, entry);
    }
    entry.columns.push({
      name: col.columnName,
      type: col.dataType,
      nullable: col.isNullable,
      defaultValue: col.columnDefault,
    });
  }

  for (const con of constraints) {
    const key = `${con.schemaName}.${con.tableName}`;
    const entry = tableMap.get(key);
    if (entry) {
      entry.constraints.push({
        name: con.constraintName,
        type: con.constraintType,
        definition: con.definition,
      });
    }
  }

  const tables = Array.from(tableMap.values());
  return {
    schemas,
    tableCount: tables.length,
    tables,
  };
}

/**
 * Executes one fixed parameterized business question scoped to `orgId`.
 */
export async function runBusinessQuestion(
  db: QueryExecutor,
  orgId: string,
  question: BusinessQuestion,
  options: BusinessQuestionOptions,
): Promise<BusinessQuestionResult> {
  const spec = BUSINESS_QUESTION_SPECS[question];
  const params = spec.buildParams(orgId, options);
  const rawRows = await db.query<Record<string, unknown>>(spec.sql, params);
  const rows = rawRows.map(normalizeRowNumbers);
  return {
    question: spec.id,
    title: spec.title,
    description: spec.description,
    rowCount: rows.length,
    rows,
  };
}

/**
 * Lists tenant orders using keyset cursor pagination and filters.
 */
export async function listOrders(
  db: QueryExecutor,
  orgId: string,
  filters: ListOrdersFilters,
): Promise<ListOrdersResult> {
  const cursorValues = filters.cursor
    ? decodeOrderCursor(filters.cursor)
    : null;
  const fetchLimit = filters.limit + 1;

  const rawRows = await db.query<Record<string, unknown>>(LIST_ORDERS_SQL, [
    orgId,
    filters.customerId ?? null,
    filters.status ?? null,
    filters.fromDate ?? null,
    filters.toDate ?? null,
    filters.productId ?? null,
    cursorValues?.orderDate ?? null,
    cursorValues?.orderId ?? null,
    fetchLimit,
  ]);

  const normalized = rawRows.map((row) =>
    normalizeRowNumbers(row),
  ) as unknown as OrderSummaryRow[];

  const hasMore = normalized.length > filters.limit;
  const page = hasMore ? normalized.slice(0, filters.limit) : normalized;
  const lastRow = page.at(-1);
  const nextCursor =
    hasMore && lastRow
      ? encodeOrderCursor(lastRow.orderDate, lastRow.orderId)
      : null;

  return {
    orders: page,
    hasMore,
    nextCursor,
  };
}

/**
 * Returns aggregated sales totals plus grouped buckets by month, product, or customer.
 */
export async function getSalesSummary(
  db: QueryExecutor,
  orgId: string,
  input: SalesSummaryInput,
): Promise<SalesSummaryResult> {
  const [totalsRows, bucketRows] = await Promise.all([
    db.query<Record<string, unknown>>(SUMMARY_TOTALS_SQL, [
      orgId,
      input.fromDate ?? null,
      input.toDate ?? null,
    ]),
    db.query<Record<string, unknown>>(SUMMARY_BY_GROUP_SQL[input.groupBy], [
      orgId,
      input.fromDate ?? null,
      input.toDate ?? null,
      input.limit,
    ]),
  ]);

  const totalsNorm = normalizeRowNumbers(
    totalsRows[0] ?? { orderCount: 0, totalUnits: 0, revenueCents: 0 },
  ) as { orderCount: number; totalUnits: number; revenueCents: number };

  return {
    groupBy: input.groupBy,
    totals: {
      orderCount: Number(totalsNorm.orderCount ?? 0),
      totalUnits: Number(totalsNorm.totalUnits ?? 0),
      revenueCents: Number(totalsNorm.revenueCents ?? 0),
    },
    buckets: bucketRows.map(normalizeRowNumbers),
  };
}

/**
 * Validates customer and active products inside the caller's transaction, creates
 * a new order header and line items, and freezes `catalog_price_cents` into `unit_price_cents`.
 */
export async function createOrder(
  db: QueryExecutor,
  orgId: string,
  input: CreateOrderInput,
): Promise<CreatedOrderResult> {
  const seenProducts = new Set<string>();
  for (const item of input.items) {
    if (seenProducts.has(item.productId)) {
      throw new DomainValidationError(
        `Duplicate productId '${item.productId}' in order items. Combine quantities onto one line.`,
      );
    }
    seenProducts.add(item.productId);
  }

  const customers = await db.query<{ customerId: string; name: string }>(
    CREATE_ORDER_CHECK_CUSTOMER_SQL,
    [orgId, input.customerId],
  );
  if (customers.length === 0) {
    // Identical message whether the ID does not exist or belongs to another company.
    throw new DomainValidationError("Customer not found.");
  }
  const customer = customers[0];

  const productIds = input.items.map((item) => item.productId);
  const products = await db.query<{
    productId: string;
    name: string;
    catalogPriceCents: number;
    active: boolean;
  }>(CREATE_ORDER_FETCH_PRODUCTS_SQL, [orgId, productIds]);

  const productMap = new Map(products.map((p) => [p.productId, p]));
  for (const item of input.items) {
    const product = productMap.get(item.productId);
    if (!product) {
      // Identical message whether the product is missing or owned by another company.
      throw new DomainValidationError(`Product not found: ${item.productId}.`);
    }
    if (!product.active) {
      throw new DomainValidationError(`Product is inactive: ${item.productId}.`);
    }
  }

  const orderDate = input.orderDate ?? new Date().toISOString().slice(0, 10);
  const orderId = `ord_${crypto.randomUUID().slice(0, 8)}`;

  await db.query(CREATE_ORDER_INSERT_HEADER_SQL, [
    orgId,
    orderId,
    customer.customerId,
    orderDate,
  ]);

  const createdItems: CreatedOrderResult["items"] = [];
  let totalUnits = 0;
  let totalCents = 0;

  for (let idx = 0; idx < input.items.length; idx++) {
    const item = input.items[idx];
    const lineNumber = idx + 1;
    const product = productMap.get(item.productId)!;
    const unitPriceCents = Number(product.catalogPriceCents);
    const lineTotalCents = unitPriceCents * item.quantity;

    await db.query(CREATE_ORDER_INSERT_ITEM_SQL, [
      orgId,
      orderId,
      lineNumber,
      item.quantity,
      item.productId,
    ]);

    totalUnits += item.quantity;
    totalCents += lineTotalCents;
    createdItems.push({
      lineNumber,
      productId: product.productId,
      productName: product.name,
      quantity: item.quantity,
      unitPriceCents,
      lineTotalCents,
    });
  }

  return {
    orderId,
    orderDate,
    status: "confirmed",
    customerId: customer.customerId,
    customerName: customer.name,
    totalUnits,
    totalCents,
    items: createdItems,
  };
}

export interface TenantSettingsRecord {
  currency: string;
  fiscalYearStartMonth: number;
  highValueThresholdCents: number;
  updatedAt: string | null;
}

/**
 * Fetches one order for resource reads, returning identical `"Order not found."`
 * whether the order is missing or owned by another tenant.
 */
export async function getOrderById(
  db: QueryExecutor,
  orgId: string,
  orderId: string,
) {
  const rows = await db.query<Record<string, unknown>>(ORDER_BY_ID_SQL, [
    orgId,
    orderId,
  ]);
  if (rows.length === 0) {
    throw new DomainValidationError("Order not found.");
  }
  const normalized = rows.map(normalizeRowNumbers);
  const first = normalized[0];
  return {
    orderId: String(first.orderId),
    orderDate: String(first.orderDate),
    status: String(first.status),
    customerId: String(first.customerId),
    customerName: String(first.customerName),
    items: normalized
      .filter((r) => r.lineNumber !== null)
      .map((r) => ({
        lineNumber: Number(r.lineNumber),
        productId: String(r.productId),
        productName: String(r.productName),
        quantity: Number(r.quantity),
        unitPriceCents: Number(r.unitPriceCents),
      })),
  };
}

/**
 * Reads per-company settings for `orgId`, returning defaults until customized.
 */
export async function getTenantSettings(
  db: QueryExecutor,
  orgId: string,
): Promise<TenantSettingsRecord> {
  const rows = await db.query<TenantSettingsRecord>(GET_TENANT_SETTINGS_SQL, [
    orgId,
  ]);
  if (rows.length === 0) {
    return {
      currency: "USD",
      fiscalYearStartMonth: 1,
      highValueThresholdCents: 50000,
      updatedAt: null,
    };
  }
  return rows[0];
}

/**
 * Persists per-company settings for `orgId` inside forced RLS.
 */
export async function upsertTenantSettings(
  db: QueryExecutor,
  orgId: string,
  input: {
    currency: string;
    fiscalYearStartMonth: number;
    highValueThresholdCents: number;
  },
): Promise<TenantSettingsRecord> {
  const rows = await db.query<TenantSettingsRecord>(UPSERT_TENANT_SETTINGS_SQL, [
    orgId,
    input.currency,
    input.fiscalYearStartMonth,
    input.highValueThresholdCents,
  ]);
  return rows[0];
}

/**
 * Returns active customers and products scoped to `orgId` to populate the OrderForm widget.
 */
export async function getOrderFormCatalog(db: QueryExecutor, orgId: string) {
  const [customers, productsRaw] = await Promise.all([
    db.query<{ customerId: string; name: string; city: string }>(
      LIST_FORM_CUSTOMERS_SQL,
      [orgId],
    ),
    db.query<Record<string, unknown>>(LIST_FORM_PRODUCTS_SQL, [orgId]),
  ]);

  const products = productsRaw.map((row) => {
    const n = normalizeRowNumbers(row);
    return {
      productId: String(n.productId),
      sku: String(n.sku),
      name: String(n.name),
      catalogPriceCents: Number(n.catalogPriceCents),
    };
  });

  return { customers, products };
}

export interface CompanyPlaybookRecord {
  monthlyTargetCents: number;
  salesTargetsNote: string;
  productTermsNote: string;
  signOffStepsNote: string;
  version: number;
  updatedAt: string | null;
}

export const DEFAULT_COMPANY_PLAYBOOK: CompanyPlaybookRecord = {
  monthlyTargetCents: 1_500_000,
  salesTargetsNote:
    "Grow monthly non-cancelled revenue and clear pending orders older than 7 days.",
  productTermsNote:
    "Cold-chain SKUs ship under temperature seal; standard bulk items follow Net-30 after 3 COD orders.",
  signOffStepsNote:
    "Discounts above 10% require written Finance Director approval prior to invoicing.",
  version: 1,
  updatedAt: null,
};

/**
 * Reads the company's custom playbook data for `orgId`, falling back cleanly
 * to Stockroom defaults if an admin hasn't customized it yet.
 */
export async function getCompanyPlaybook(
  db: QueryExecutor,
  orgId: string,
): Promise<CompanyPlaybookRecord> {
  const rows = await db.query<Record<string, unknown>>(GET_PLAYBOOK_SQL, [orgId]);
  if (rows.length === 0) {
    return { ...DEFAULT_COMPANY_PLAYBOOK };
  }
  const n = normalizeRowNumbers(rows[0]);
  return {
    monthlyTargetCents: Number(n.monthlyTargetCents),
    salesTargetsNote: String(n.salesTargetsNote),
    productTermsNote: String(n.productTermsNote),
    signOffStepsNote: String(n.signOffStepsNote),
    version: Number(n.version),
    updatedAt: n.updatedAt === null ? null : String(n.updatedAt),
  };
}

/**
 * Inserts or updates the company's structured playbook fields (`version` auto-increments).
 */
export async function upsertCompanyPlaybook(
  db: QueryExecutor,
  orgId: string,
  input: {
    monthlyTargetCents: number;
    salesTargetsNote: string;
    productTermsNote: string;
    signOffStepsNote: string;
  },
): Promise<CompanyPlaybookRecord> {
  const rows = await db.query<Record<string, unknown>>(UPSERT_PLAYBOOK_SQL, [
    orgId,
    input.monthlyTargetCents,
    input.salesTargetsNote,
    input.productTermsNote,
    input.signOffStepsNote,
  ]);
  const n = normalizeRowNumbers(rows[0]);
  return {
    monthlyTargetCents: Number(n.monthlyTargetCents),
    salesTargetsNote: String(n.salesTargetsNote),
    productTermsNote: String(n.productTermsNote),
    signOffStepsNote: String(n.signOffStepsNote),
    version: Number(n.version),
    updatedAt: n.updatedAt === null ? null : String(n.updatedAt),
  };
}

export const CANCEL_ORDER_SQL = `
  UPDATE public.orders
  SET status = 'cancelled'
  WHERE org_id = $1
    AND order_id = $2
    AND status <> 'cancelled'
  RETURNING
    order_id AS "orderId",
    order_date::text AS "orderDate",
    customer_id AS "customerId",
    status
`;

/**
 * Cancels one order scoped strictly to `orgId`. Returns identical
 * `"Order not found."` whether missing or owned by another tenant.
 */
export async function cancelOrder(
  db: QueryExecutor,
  orgId: string,
  orderId: string,
): Promise<{
  orderId: string;
  orderDate: string;
  customerId: string;
  status: string;
}> {
  const rows = await db.query<{
    orderId: string;
    orderDate: string;
    customerId: string;
    status: string;
  }>(CANCEL_ORDER_SQL, [orgId, orderId]);
  if (rows.length === 0) {
    const existing = await db.query<Record<string, unknown>>(ORDER_BY_ID_SQL, [
      orgId,
      orderId,
    ]);
    if (existing.length > 0) {
      throw new DomainValidationError(`Order '${orderId}' is already cancelled.`);
    }
    throw new DomainValidationError("Order not found.");
  }
  return rows[0];
}
