import type {
  EventOutboxRecord,
  OrderCreatedEventPayload,
  SalesThresholdReachedPayload,
  StockroomEventPayload,
  StockroomEventType,
} from "../events/types.js";
import type { QueryExecutor } from "./client.js";
import type { CreatedOrderResult } from "./queries.js";

export type { EventOutboxRecord };

const OUTBOX_RETURNING_COLS = `
  org_id AS "orgId",
  event_id AS "eventId",
  event_type AS "eventType",
  created_by_user_id AS "createdByUserId",
  payload_json AS "payloadJson",
  delivery_status AS "deliveryStatus",
  published_to_queue_at::text AS "publishedToQueueAt",
  delivered_at::text AS "deliveredAt",
  last_error AS "lastError",
  created_at::text AS "createdAt"
`;

export const INSERT_EVENT_OUTBOX_SQL = `
  INSERT INTO public.event_outbox (
    org_id, event_id, event_type, created_by_user_id, payload_json, delivery_status
  )
  VALUES ($1, $2, $3, $4, $5::jsonb, 'pending')
  ON CONFLICT (org_id, event_id) DO NOTHING
  RETURNING ${OUTBOX_RETURNING_COLS}
`;

export const GET_PENDING_OUTBOX_SQL = `
  SELECT ${OUTBOX_RETURNING_COLS}
  FROM public.event_outbox
  WHERE org_id = $1 AND delivery_status = 'pending'
  ORDER BY created_at ASC
  LIMIT $2
`;

export const MARK_OUTBOX_QUEUED_SQL = `
  UPDATE public.event_outbox
  SET
    delivery_status = 'queued',
    published_to_queue_at = COALESCE(published_to_queue_at, now()),
    last_error = NULL
  WHERE org_id = $1 AND event_id = $2
    AND delivery_status IN ('pending', 'queued')
`;

export const MARK_OUTBOX_DELIVERED_SQL = `
  UPDATE public.event_outbox
  SET
    delivery_status = 'delivered',
    delivered_at = COALESCE(delivered_at, now()),
    last_error = NULL
  WHERE org_id = $1 AND event_id = $2
    AND delivery_status <> 'dead_lettered'
`;

export const MARK_OUTBOX_DEAD_LETTERED_SQL = `
  UPDATE public.event_outbox
  SET
    delivery_status = 'dead_lettered',
    last_error = $3
  WHERE org_id = $1 AND event_id = $2
`;

export const LIST_RECENT_EVENTS_SQL = `
  SELECT ${OUTBOX_RETURNING_COLS}
  FROM public.event_outbox
  WHERE org_id = $1
    AND ($2::text IS NULL OR event_type = $2)
  ORDER BY created_at DESC
  LIMIT $3
`;

export const GET_EVENT_BY_ID_SQL = `
  SELECT ${OUTBOX_RETURNING_COLS}
  FROM public.event_outbox
  WHERE org_id = $1 AND event_id = $2
`;

export const MONTHLY_SALES_SUM_SQL = `
  SELECT COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::bigint AS "monthlyTotalCents"
  FROM public.orders o
  JOIN public.order_items oi
    ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1
    AND o.status <> 'cancelled'
    AND to_char(o.order_date, 'YYYY-MM') = $2
`;

export const CHECK_THRESHOLD_EVENT_EXISTS_SQL = `
  SELECT event_id AS "eventId"
  FROM public.event_outbox
  WHERE org_id = $1
    AND event_type = 'sales.threshold_reached'
    AND payload_json->>'month' = $2
    AND (payload_json->>'thresholdCents')::bigint = $3
  LIMIT 1
`;

export const AUDITABLE_EVENT_QUERIES: ReadonlyArray<{
  name: string;
  sql: string;
}> = [
  { name: "events:insert_outbox", sql: INSERT_EVENT_OUTBOX_SQL },
  { name: "events:get_pending", sql: GET_PENDING_OUTBOX_SQL },
  { name: "events:mark_queued", sql: MARK_OUTBOX_QUEUED_SQL },
  { name: "events:mark_delivered", sql: MARK_OUTBOX_DELIVERED_SQL },
  { name: "events:mark_dead_lettered", sql: MARK_OUTBOX_DEAD_LETTERED_SQL },
  { name: "events:list_recent", sql: LIST_RECENT_EVENTS_SQL },
  { name: "events:get_by_id", sql: GET_EVENT_BY_ID_SQL },
  { name: "events:monthly_sales_sum", sql: MONTHLY_SALES_SUM_SQL },
  { name: "events:check_threshold_exists", sql: CHECK_THRESHOLD_EVENT_EXISTS_SQL },
];

function parsePayload(raw: unknown): StockroomEventPayload {
  if (typeof raw === "string") {
    return JSON.parse(raw) as StockroomEventPayload;
  }
  return raw as StockroomEventPayload;
}

function normalizeOutboxRow(row: EventOutboxRecord): EventOutboxRecord {
  return {
    ...row,
    payloadJson: parsePayload(row.payloadJson),
  };
}

/**
 * Writes `order.created` (and, when a monthly threshold is crossed for the first
 * time at `thresholdCents`, `sales.threshold_reached`) into `public.event_outbox`
 * inside the **same Postgres transaction** that created the order. If the order
 * fails and rolls back, no outbox rows commit either.
 */
export async function recordOrderEventsInTx(
  db: QueryExecutor,
  orgId: string,
  userId: string,
  order: CreatedOrderResult,
  options: {
    currency: string;
    monthlyThresholdCents: number;
  },
): Promise<EventOutboxRecord[]> {
  const inserted: EventOutboxRecord[] = [];

  const orderEventId = `evt_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
  const orderPayload: OrderCreatedEventPayload = {
    orderId: order.orderId,
    orderDate: order.orderDate,
    customerName: order.customerName,
    totalUnits: order.totalUnits,
    totalCents: order.totalCents,
    currency: options.currency,
  };

  const orderRows = await db.query<EventOutboxRecord>(INSERT_EVENT_OUTBOX_SQL, [
    orgId,
    orderEventId,
    "order.created",
    userId,
    JSON.stringify(orderPayload),
  ]);
  if (orderRows[0]) {
    inserted.push(normalizeOutboxRow(orderRows[0]));
  }

  if (options.monthlyThresholdCents > 0) {
    const month = order.orderDate.slice(0, 7);
    const sumRows = await db.query<{ monthlyTotalCents: string | number }>(
      MONTHLY_SALES_SUM_SQL,
      [orgId, month],
    );
    const monthlyTotalCents = Number(sumRows[0]?.monthlyTotalCents ?? 0);

    if (monthlyTotalCents >= options.monthlyThresholdCents) {
      const existing = await db.query<{ eventId: string }>(
        CHECK_THRESHOLD_EVENT_EXISTS_SQL,
        [orgId, month, options.monthlyThresholdCents],
      );
      if (existing.length === 0) {
        const thresholdEventId = `evt_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
        const thresholdPayload: SalesThresholdReachedPayload = {
          month,
          monthlyTotalCents,
          thresholdCents: options.monthlyThresholdCents,
          currency: options.currency,
          triggerOrderId: order.orderId,
          suggestedAction: "generate_sales_report",
        };
        const thresholdRows = await db.query<EventOutboxRecord>(
          INSERT_EVENT_OUTBOX_SQL,
          [
            orgId,
            thresholdEventId,
            "sales.threshold_reached",
            userId,
            JSON.stringify(thresholdPayload),
          ],
        );
        if (thresholdRows[0]) {
          inserted.push(normalizeOutboxRow(thresholdRows[0]));
        }
      }
    }
  }

  return inserted;
}

export async function listRecentEventsForOrg(
  db: QueryExecutor,
  orgId: string,
  options: { eventType?: StockroomEventType; limit?: number } = {},
): Promise<EventOutboxRecord[]> {
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const rows = await db.query<EventOutboxRecord>(LIST_RECENT_EVENTS_SQL, [
    orgId,
    options.eventType ?? null,
    limit,
  ]);
  return rows.map(normalizeOutboxRow);
}

export async function getEventByIdForOrg(
  db: QueryExecutor,
  orgId: string,
  eventId: string,
): Promise<EventOutboxRecord | null> {
  const rows = await db.query<EventOutboxRecord>(GET_EVENT_BY_ID_SQL, [
    orgId,
    eventId,
  ]);
  return rows[0] ? normalizeOutboxRow(rows[0]) : null;
}

export async function listPendingOutboxEvents(
  db: QueryExecutor,
  orgId: string,
  limit = 25,
): Promise<EventOutboxRecord[]> {
  const rows = await db.query<EventOutboxRecord>(GET_PENDING_OUTBOX_SQL, [
    orgId,
    Math.min(Math.max(limit, 1), 100),
  ]);
  return rows.map(normalizeOutboxRow);
}
