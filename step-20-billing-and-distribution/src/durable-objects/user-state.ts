import { DurableObject } from "cloudflare:workers";
import type {
  EventDeliveryMode,
  EventSubscription,
  OutboxQueueMessage,
  SalesThresholdReachedPayload,
  StockroomEventType,
  StoredUserEvent,
} from "../events/types.js";
import { validateWebhookUrl } from "../events/webhook.js";
import { tenantUserObjectName, type TenantContext } from "../tenant/context.js";
import type { CompanyBilling } from "./company-billing.js";

export const WRITE_LIMIT_PER_MINUTE = 20;
export const WRITE_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_ITEMS = 25;
export const MAX_ITEM_QUANTITY = 10_000;
export const MAX_SEEN_EVENT_IDS = 500;
export const MAX_EVENT_INBOX = 100;

const STORAGE_KEYS = {
  draft: "draft",
  rateLimitTimestamps: "rateLimitTimestamps",
  lastAlarmClearedAt: "lastAlarmClearedAt",
  eventSubscriptions: "eventSubscriptions",
  seenEventIds: "seenEventIds",
  lastThresholdSent: "lastThresholdSent",
  eventInbox: "eventInbox",
} as const;

export interface DraftOrderItem {
  productId: string;
  quantity: number;
}

export interface DraftOrder {
  draftId: string;
  customerId?: string;
  orderDate?: string;
  items: DraftOrderItem[];
  updatedAt: string;
}

export interface RateLimitDecision {
  allowed: boolean;
  count: number;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAtIso: string;
}

export interface DraftMutationResult {
  draft: DraftOrder;
  alarmScheduledAt: string;
}

export interface DeliverEventOutcome {
  status:
    | "delivered"
    | "duplicate_ignored"
    | "no_subscription"
    | "threshold_already_sent";
  webhookUrls: string[];
  modesMatched: EventDeliveryMode[];
}

/**
 * Resolves the calling user's `UserState` Durable Object stub using ONLY verified
 * identity (`org:<orgId>:user:<userId>`). Tool arguments never influence routing.
 */
export function getUserStateStub(
  env: Pick<Env, "USER_STATE">,
  ctx: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  const objectName = tenantUserObjectName(ctx);
  const id = env.USER_STATE.idFromName(objectName);
  return env.USER_STATE.get(id);
}

/**
 * Resolves the company's `CompanyBilling` Durable Object stub using ONLY the
 * verified `orgId` (`org:<orgId>`). Keeps `.idFromName(` inside this module
 * so Step 17 architecture boundary rule-tenant-keys stays satisfied.
 */
export function getCompanyBillingStub(
  env: Pick<Env, "COMPANY_BILLING">,
  orgId: string,
): DurableObjectStub<CompanyBilling> {
  const id = env.COMPANY_BILLING.idFromName(`org:${orgId}`);
  return env.COMPANY_BILLING.get(id);
}

/**
 * Per-user strongly consistent Durable Object holding:
 * 1. Short-lived multi-turn draft order state + 24-hour cleanup alarm.
 * 2. Exact sliding-window write-tool rate limit (`20` calls / `60s`).
 * 3. Per-user MCP Event subscriptions, seen-event deduplication set, monthly
 *    `lastThresholdSent` guard, and user event inbox.
 */
export class UserState extends DurableObject<Env> {
  async checkAndConsumeRateLimit(): Promise<RateLimitDecision> {
    const now = Date.now();
    const cutoff = now - WRITE_WINDOW_MS;
    const stored =
      (await this.ctx.storage.get<number[]>(STORAGE_KEYS.rateLimitTimestamps)) ??
      [];
    const recent = stored.filter((ts) => ts > cutoff);

    if (recent.length >= WRITE_LIMIT_PER_MINUTE) {
      const oldestMs = recent[0];
      const resetMs = oldestMs + WRITE_WINDOW_MS;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetMs - now) / 1000));
      return {
        allowed: false,
        count: recent.length,
        limit: WRITE_LIMIT_PER_MINUTE,
        remaining: 0,
        retryAfterSeconds,
        resetAtIso: new Date(resetMs).toISOString(),
      };
    }

    recent.push(now);
    await this.ctx.storage.put(STORAGE_KEYS.rateLimitTimestamps, recent);

    const oldestMs = recent[0];
    return {
      allowed: true,
      count: recent.length,
      limit: WRITE_LIMIT_PER_MINUTE,
      remaining: Math.max(0, WRITE_LIMIT_PER_MINUTE - recent.length),
      retryAfterSeconds: 0,
      resetAtIso: new Date(oldestMs + WRITE_WINDOW_MS).toISOString(),
    };
  }

  async getDraft(): Promise<DraftOrder | null> {
    return (await this.ctx.storage.get<DraftOrder>(STORAGE_KEYS.draft)) ?? null;
  }

  async addToDraft(input: {
    customerId?: string;
    orderDate?: string;
    items: DraftOrderItem[];
  }): Promise<DraftMutationResult> {
    const existing = await this.ctx.storage.get<DraftOrder>(STORAGE_KEYS.draft);
    const mergedMap = new Map<string, number>();

    for (const item of existing?.items ?? []) {
      mergedMap.set(item.productId, item.quantity);
    }

    for (const incoming of input.items) {
      const currentQty = mergedMap.get(incoming.productId) ?? 0;
      const nextQty = currentQty + incoming.quantity;
      if (nextQty > MAX_ITEM_QUANTITY) {
        throw new Error(
          `Quantity for ${incoming.productId} would exceed ${MAX_ITEM_QUANTITY} units in the draft.`,
        );
      }
      mergedMap.set(incoming.productId, nextQty);
    }

    if (mergedMap.size > MAX_DRAFT_ITEMS) {
      throw new Error(
        `A draft order can contain at most ${MAX_DRAFT_ITEMS} distinct line items.`,
      );
    }

    const nowIso = new Date().toISOString();
    const draft: DraftOrder = {
      draftId: existing?.draftId ?? crypto.randomUUID(),
      ...(input.customerId ?? existing?.customerId
        ? { customerId: input.customerId ?? existing?.customerId }
        : {}),
      ...(input.orderDate ?? existing?.orderDate
        ? { orderDate: input.orderDate ?? existing?.orderDate }
        : {}),
      items: Array.from(mergedMap.entries()).map(([productId, quantity]) => ({
        productId,
        quantity,
      })),
      updatedAt: nowIso,
    };

    const alarmAtMs = Date.now() + DRAFT_TTL_MS;
    await this.ctx.storage.put(STORAGE_KEYS.draft, draft);
    await this.ctx.storage.setAlarm(alarmAtMs);

    return {
      draft,
      alarmScheduledAt: new Date(alarmAtMs).toISOString(),
    };
  }

  async clearDraft(): Promise<{ cleared: boolean; previousDraftId: string | null }> {
    const existing = await this.ctx.storage.get<DraftOrder>(STORAGE_KEYS.draft);
    await this.ctx.storage.delete(STORAGE_KEYS.draft);
    await this.ctx.storage.deleteAlarm();
    return {
      cleared: existing !== undefined,
      previousDraftId: existing?.draftId ?? null,
    };
  }

  async subscribeEvents(input: {
    eventTypes: StockroomEventType[];
    mode: EventDeliveryMode;
    webhookUrl?: string;
  }): Promise<EventSubscription> {
    if (input.mode === "webhook") {
      if (!input.webhookUrl) {
        throw new Error("webhookUrl is required when delivery mode is 'webhook'.");
      }
      validateWebhookUrl(input.webhookUrl);
    }

    const current =
      (await this.ctx.storage.get<EventSubscription[]>(
        STORAGE_KEYS.eventSubscriptions,
      )) ?? [];

    const dedupTypes = Array.from(new Set(input.eventTypes));
    const subscription: EventSubscription = {
      subscriptionId: `sub_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      eventTypes: dedupTypes,
      mode: input.mode,
      ...(input.mode === "webhook" && input.webhookUrl
        ? { webhookUrl: validateWebhookUrl(input.webhookUrl).toString() }
        : {}),
      createdAt: new Date().toISOString(),
    };

    const next = [...current.slice(-19), subscription];
    await this.ctx.storage.put(STORAGE_KEYS.eventSubscriptions, next);
    return subscription;
  }

  async unsubscribeEvents(subscriptionId: string): Promise<{ removed: boolean }> {
    const current =
      (await this.ctx.storage.get<EventSubscription[]>(
        STORAGE_KEYS.eventSubscriptions,
      )) ?? [];
    const next = current.filter((s) => s.subscriptionId !== subscriptionId);
    if (next.length === current.length) {
      return { removed: false };
    }
    await this.ctx.storage.put(STORAGE_KEYS.eventSubscriptions, next);
    return { removed: true };
  }

  async listSubscriptions(): Promise<{
    subscriptions: EventSubscription[];
    lastThresholdSent: Record<string, number>;
  }> {
    const [subscriptions, lastThresholdSent] = await Promise.all([
      this.ctx.storage.get<EventSubscription[]>(STORAGE_KEYS.eventSubscriptions),
      this.ctx.storage.get<Record<string, number>>(STORAGE_KEYS.lastThresholdSent),
    ]);
    return {
      subscriptions: subscriptions ?? [],
      lastThresholdSent: lastThresholdSent ?? {},
    };
  }

  /**
   * Deduplicates by `eventId`, checks matching user subscriptions, enforces the
   * once-per-month-and-threshold `lastThresholdSent` guard, stores the event in
   * the user's poll inbox, and returns any matching webhook URLs to deliver to.
   */
  async recordOrDeliverEvent(
    orgId: string,
    event: OutboxQueueMessage,
  ): Promise<DeliverEventOutcome> {
    const [seenIdsRaw, subscriptionsRaw, lastThresholdRaw, inboxRaw] =
      await Promise.all([
        this.ctx.storage.get<string[]>(STORAGE_KEYS.seenEventIds),
        this.ctx.storage.get<EventSubscription[]>(
          STORAGE_KEYS.eventSubscriptions,
        ),
        this.ctx.storage.get<Record<string, number>>(
          STORAGE_KEYS.lastThresholdSent,
        ),
        this.ctx.storage.get<StoredUserEvent[]>(STORAGE_KEYS.eventInbox),
      ]);

    const seenIds = seenIdsRaw ?? [];
    if (seenIds.includes(event.eventId)) {
      return {
        status: "duplicate_ignored",
        webhookUrls: [],
        modesMatched: [],
      };
    }

    const nextSeen = [...seenIds.slice(-(MAX_SEEN_EVENT_IDS - 1)), event.eventId];
    const subscriptions = subscriptionsRaw ?? [];
    const matching = subscriptions.filter((s) =>
      s.eventTypes.includes(event.eventType),
    );

    if (matching.length === 0) {
      await this.ctx.storage.put(STORAGE_KEYS.seenEventIds, nextSeen);
      return {
        status: "no_subscription",
        webhookUrls: [],
        modesMatched: [],
      };
    }

    const lastThresholdSent = { ...(lastThresholdRaw ?? {}) };
    if (event.eventType === "sales.threshold_reached") {
      const payload = event.payload as SalesThresholdReachedPayload;
      const prevSent = lastThresholdSent[payload.month];
      if (prevSent !== undefined && prevSent >= payload.thresholdCents) {
        await this.ctx.storage.put(STORAGE_KEYS.seenEventIds, nextSeen);
        return {
          status: "threshold_already_sent",
          webhookUrls: [],
          modesMatched: [],
        };
      }
      lastThresholdSent[payload.month] = payload.thresholdCents;
    }

    const nowIso = new Date().toISOString();
    const inbox = inboxRaw ?? [];
    const entry: StoredUserEvent = {
      eventId: event.eventId,
      orgId,
      eventType: event.eventType,
      payload: event.payload,
      occurredAt: event.occurredAt,
      receivedAt: nowIso,
      acknowledgedAt: null,
    };
    const nextInbox = [entry, ...inbox].slice(0, MAX_EVENT_INBOX);

    await Promise.all([
      this.ctx.storage.put(STORAGE_KEYS.seenEventIds, nextSeen),
      this.ctx.storage.put(STORAGE_KEYS.lastThresholdSent, lastThresholdSent),
      this.ctx.storage.put(STORAGE_KEYS.eventInbox, nextInbox),
    ]);

    const modesMatched = Array.from(new Set(matching.map((m) => m.mode)));
    const webhookUrls = Array.from(
      new Set(
        matching
          .filter((m) => m.mode === "webhook" && typeof m.webhookUrl === "string")
          .map((m) => m.webhookUrl!),
      ),
    );

    return {
      status: "delivered",
      webhookUrls,
      modesMatched,
    };
  }

  async pollEvents(options: {
    includeAcknowledged?: boolean;
    limit?: number;
  } = {}): Promise<StoredUserEvent[]> {
    const inbox =
      (await this.ctx.storage.get<StoredUserEvent[]>(STORAGE_KEYS.eventInbox)) ??
      [];
    const filtered = options.includeAcknowledged
      ? inbox
      : inbox.filter((e) => e.acknowledgedAt === null);
    return filtered.slice(0, Math.min(Math.max(options.limit ?? 20, 1), 100));
  }

  async ackEvents(eventIds: string[]): Promise<{ acknowledgedCount: number }> {
    const idSet = new Set(eventIds);
    const inbox =
      (await this.ctx.storage.get<StoredUserEvent[]>(STORAGE_KEYS.eventInbox)) ??
      [];
    const nowIso = new Date().toISOString();
    let count = 0;
    const next = inbox.map((item) => {
      if (idSet.has(item.eventId) && item.acknowledgedAt === null) {
        count += 1;
        return { ...item, acknowledgedAt: nowIso };
      }
      return item;
    });
    if (count > 0) {
      await this.ctx.storage.put(STORAGE_KEYS.eventInbox, next);
    }
    return { acknowledgedCount: count };
  }

  async getStatus(): Promise<{
    hasDraft: boolean;
    rateLimitCount: number;
    alarmAt: number | null;
    lastAlarmClearedAt: string | null;
  }> {
    const now = Date.now();
    const cutoff = now - WRITE_WINDOW_MS;
    const [draft, timestamps, alarmAt, lastAlarmClearedAt] = await Promise.all([
      this.ctx.storage.get<DraftOrder>(STORAGE_KEYS.draft),
      this.ctx.storage.get<number[]>(STORAGE_KEYS.rateLimitTimestamps),
      this.ctx.storage.getAlarm(),
      this.ctx.storage.get<string>(STORAGE_KEYS.lastAlarmClearedAt),
    ]);
    return {
      hasDraft: draft !== undefined,
      rateLimitCount: (timestamps ?? []).filter((ts) => ts > cutoff).length,
      alarmAt,
      lastAlarmClearedAt: lastAlarmClearedAt ?? null,
    };
  }

  /**
   * Fires when the draft has remained untouched for 24 hours. While idle, the
   * Durable Object stays hibernated with zero compute usage until Cloudflare
   * wakes it at the alarm timestamp to remove the stale draft.
   */
  async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<DraftOrder>(STORAGE_KEYS.draft);
    if (draft) {
      await this.ctx.storage.delete(STORAGE_KEYS.draft);
    }
    await this.ctx.storage.put(
      STORAGE_KEYS.lastAlarmClearedAt,
      new Date().toISOString(),
    );
  }
}
