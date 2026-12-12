/**
 * Supported Stockroom MCP event types under the `io.modelcontextprotocol/events`
 * extension.
 *
 * - `order.created`: Small summary emitted via transactional outbox when an order
 *   commits. Carries `orderId`, `orderDate`, `customerName`, `totalUnits`,
 *   `totalCents`, and `currency`. Explicitly excludes phone, email, address, and
 *   payment notes; models fetch details on demand via `get_order` / `orders/{id}`.
 * - `sales.threshold_reached`: Emitted when cumulative non-cancelled sales for a
 *   `YYYY-MM` month cross the company's configured threshold (`monthlyTargetCents`).
 *   Carries `month`, `monthlyTotalCents`, `thresholdCents`, `currency`,
 *   `triggerOrderId`, and `suggestedAction: "generate_sales_report"`.
 */
export type StockroomEventType = "order.created" | "sales.threshold_reached";

export type EventDeliveryMode = "poll" | "push" | "webhook";

export type OutboxDeliveryStatus =
  | "pending"
  | "queued"
  | "delivered"
  | "dead_lettered";

export interface OrderCreatedEventPayload {
  orderId: string;
  orderDate: string;
  customerName: string;
  totalUnits: number;
  totalCents: number;
  currency: string;
}

export interface SalesThresholdReachedPayload {
  month: string;
  monthlyTotalCents: number;
  thresholdCents: number;
  currency: string;
  triggerOrderId: string;
  suggestedAction: "generate_sales_report";
}

export type StockroomEventPayload =
  | OrderCreatedEventPayload
  | SalesThresholdReachedPayload;

export interface EventOutboxRecord {
  orgId: string;
  eventId: string;
  eventType: StockroomEventType;
  createdByUserId: string;
  payloadJson: StockroomEventPayload;
  deliveryStatus: OutboxDeliveryStatus;
  publishedToQueueAt: string | null;
  deliveredAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface EventSubscription {
  subscriptionId: string;
  eventTypes: StockroomEventType[];
  mode: EventDeliveryMode;
  webhookUrl?: string;
  createdAt: string;
}

export interface StoredUserEvent {
  eventId: string;
  orgId: string;
  eventType: StockroomEventType;
  payload: StockroomEventPayload;
  occurredAt: string;
  receivedAt: string;
  acknowledgedAt: string | null;
}

export interface OutboxQueueMessage {
  eventId: string;
  eventType: StockroomEventType;
  payload: StockroomEventPayload;
  occurredAt: string;
}
