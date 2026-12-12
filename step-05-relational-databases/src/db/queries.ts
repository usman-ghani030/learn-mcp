import type { QueryExecutor } from "./client.js";

export const ORDER_STATUSES = [
  "pending",
  "confirmed",
  "shipped",
  "delivered",
  "cancelled",
] as const;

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

export interface BusinessQuestionSpec {
  id: BusinessQuestion;
  title: string;
  description: string;
  sql: string;
  buildParams: (orgId: string, opts: BusinessQuestionOptions) => unknown[];
}

export interface BusinessQuestionOptions {
  limit: number;
  status?: string;
  orderId?: string;
}

export interface BusinessQuestionResult {
  question: BusinessQuestion;
  title: string;
  description: string;
  rowCount: number;
  rows: Record<string, unknown>[];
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

export interface DesignComparisonResult {
  orgId: string;
  focus: "all" | "1nf" | "anomalies" | "counts";
  rowCounts: {
    flatSalesRows: number;
    categories: number;
    customers: number;
    products: number;
    orders: number;
    orderItems: number;
  };
  firstNormalFormExample: Array<{
    orderId: string;
    customerName: string;
    productsRaw: string | null;
    normalizedLineCount: number;
  }>;
  updateAnomalyEvidence: Array<{
    customerId: string;
    customerName: string;
    flatRowCount: number;
    distinctFlatCities: string[];
    normalizedRowCount: number;
    normalizedCity: string | null;
  }>;
  insertAndDeleteProtection: {
    customersWithoutOrdersInNormalized: number;
    productsWithoutOrdersInNormalized: number;
    cancelledOrdersPreserved: number;
  };
}

export const BUSINESS_QUESTION_SPECS: Record<BusinessQuestion, BusinessQuestionSpec> = {
  revenue_by_customer: {
    id: "revenue_by_customer",
    title: "Revenue by customer",
    description:
      "Completed and open (non-cancelled) order count, units bought, and total revenue per customer, including customers with zero orders.",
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
      "Products ranked by billed revenue across non-cancelled orders, showing catalog price vs average historical unit price.",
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
    description:
      "Customers in the normalized schema who have placed zero orders (showing why separating customers avoids the insert anomaly).",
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
    description:
      "Catalog products that appear on zero order lines (showing why separating products avoids the insert anomaly).",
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
      "Order lines where the historical unit_price_cents paid at checkout differs from today's catalog_price_cents.",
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

/**
 * Queries Postgres catalog tables to describe the relational schema safely without raw SQL.
 */
export async function describeSchema(
  db: QueryExecutor,
  includeStaging: boolean,
): Promise<SchemaDescriptionResult> {
  const schemas = includeStaging ? ["public", "staging"] : ["public"];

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
 * Converts Postgres `bigint` numeric strings to numbers when safe integers so
 * JSON structured output contains clean numbers for the model.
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

/**
 * Runs one fixed, tenant-scoped, read-only SQL query for a named Stockroom business question.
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

const COMPARE_COUNTS_SQL = `
  SELECT
    (SELECT COUNT(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat_sales_rows,
    (SELECT COUNT(*)::int FROM public.categories WHERE org_id = $1) AS categories,
    (SELECT COUNT(*)::int FROM public.customers WHERE org_id = $1) AS customers,
    (SELECT COUNT(*)::int FROM public.products WHERE org_id = $1) AS products,
    (SELECT COUNT(*)::int FROM public.orders WHERE org_id = $1) AS orders,
    (SELECT COUNT(*)::int FROM public.order_items WHERE org_id = $1) AS order_items
`;

const COMPARE_1NF_SQL = `
  SELECT
    fs.order_id AS "orderId",
    MAX(fs.customer_name) AS "customerName",
    MAX(fs.products_raw) AS "productsRaw",
    (SELECT COUNT(*)::int FROM public.order_items oi WHERE oi.org_id = $1 AND oi.order_id = fs.order_id) AS "normalizedLineCount"
  FROM staging.flat_sales fs
  WHERE fs.org_id = $1
    AND fs.products_raw IS NOT NULL
    AND (fs.products_raw LIKE '%;%' OR fs.products_raw LIKE '%,%')
  GROUP BY fs.order_id
  ORDER BY fs.order_id ASC
`;

const COMPARE_UPDATE_ANOMALY_SQL = `
  SELECT
    fs.customer_id AS "customerId",
    MAX(fs.customer_name) AS "customerName",
    COUNT(*)::int AS "flatRowCount",
    ARRAY_AGG(DISTINCT fs.customer_city ORDER BY fs.customer_city) AS "distinctFlatCities",
    (SELECT COUNT(*)::int FROM public.customers c WHERE c.org_id = $1 AND c.customer_id = fs.customer_id) AS "normalizedRowCount",
    (SELECT c.city FROM public.customers c WHERE c.org_id = $1 AND c.customer_id = fs.customer_id) AS "normalizedCity"
  FROM staging.flat_sales fs
  WHERE fs.org_id = $1
    AND fs.customer_id IS NOT NULL
  GROUP BY fs.customer_id
  HAVING COUNT(*) > 1 OR COUNT(DISTINCT fs.customer_city) > 1
  ORDER BY COUNT(*) DESC, fs.customer_id ASC
`;

const COMPARE_PROTECTION_SQL = `
  SELECT
    (SELECT COUNT(*)::int FROM public.customers c
      LEFT JOIN public.orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
      WHERE c.org_id = $1 AND o.order_id IS NULL) AS customers_without_orders,
    (SELECT COUNT(*)::int FROM public.products p
      LEFT JOIN public.order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
      WHERE p.org_id = $1 AND oi.order_id IS NULL) AS products_never_ordered,
    (SELECT COUNT(*)::int FROM public.orders o
      WHERE o.org_id = $1 AND o.status = 'cancelled') AS cancelled_orders
`;

/**
 * Compares the unnormalized `staging.flat_sales` design against the 3NF `public.*` schema
 * strictly scoped to `orgId`.
 */
export async function compareDesigns(
  db: QueryExecutor,
  orgId: string,
  focus: "all" | "1nf" | "anomalies" | "counts",
): Promise<DesignComparisonResult> {
  const [countsRows, firstNfRows, anomalyRows, protectionRows] = await Promise.all([
    db.query<{
      flat_sales_rows: number;
      categories: number;
      customers: number;
      products: number;
      orders: number;
      order_items: number;
    }>(COMPARE_COUNTS_SQL, [orgId]),
    db.query<{
      orderId: string;
      customerName: string;
      productsRaw: string | null;
      normalizedLineCount: number;
    }>(COMPARE_1NF_SQL, [orgId]),
    db.query<{
      customerId: string;
      customerName: string;
      flatRowCount: number;
      distinctFlatCities: string[];
      normalizedRowCount: number;
      normalizedCity: string | null;
    }>(COMPARE_UPDATE_ANOMALY_SQL, [orgId]),
    db.query<{
      customers_without_orders: number;
      products_never_ordered: number;
      cancelled_orders: number;
    }>(COMPARE_PROTECTION_SQL, [orgId]),
  ]);

  const counts = countsRows[0] ?? {
    flat_sales_rows: 0,
    categories: 0,
    customers: 0,
    products: 0,
    orders: 0,
    order_items: 0,
  };
  const protection = protectionRows[0] ?? {
    customers_without_orders: 0,
    products_never_ordered: 0,
    cancelled_orders: 0,
  };

  return {
    orgId,
    focus,
    rowCounts: {
      flatSalesRows: counts.flat_sales_rows,
      categories: counts.categories,
      customers: counts.customers,
      products: counts.products,
      orders: counts.orders,
      orderItems: counts.order_items,
    },
    firstNormalFormExample: firstNfRows,
    updateAnomalyEvidence: anomalyRows,
    insertAndDeleteProtection: {
      customersWithoutOrdersInNormalized: protection.customers_without_orders,
      productsWithoutOrdersInNormalized: protection.products_never_ordered,
      cancelledOrdersPreserved: protection.cancelled_orders,
    },
  };
}
