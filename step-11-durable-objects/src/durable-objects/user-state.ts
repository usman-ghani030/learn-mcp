import { DurableObject } from "cloudflare:workers";
import { tenantUserObjectName, type TenantContext } from "../tenant/context.js";

export const WRITE_LIMIT_PER_MINUTE = 20;
export const WRITE_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_ITEMS = 25;
export const MAX_ITEM_QUANTITY = 10_000;

const STORAGE_KEYS = {
  draft: "draft",
  rateLimitTimestamps: "rateLimitTimestamps",
  lastAlarmClearedAt: "lastAlarmClearedAt",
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
 * Per-user strongly consistent Durable Object holding:
 * 1. Short-lived multi-turn draft order state + 24-hour cleanup alarm.
 * 2. Exact sliding-window write-tool rate limit (`20` calls / `60s`).
 *
 * One instance serves one `(orgId, userId)` pair (`org:<orgId>:user:<userId>`),
 * keeping `/mcp` stateless while preserving strong per-user consistency.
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
