import { DurableObject } from "cloudflare:workers";
import { tenantUserObjectName, type TenantContext } from "../tenant/context.js";

export const WRITE_LIMIT_PER_MINUTE = 20;
export const WRITE_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_PO_DRAFT_LINES = 25;

const STORAGE_KEYS = {
  poDraft: "poDraft",
  rateLimitTimestamps: "rateLimitTimestamps",
  lastAlarmClearedAt: "lastAlarmClearedAt",
} as const;

export interface PoDraftLine {
  sku: string;
  quantity: number;
}

export interface PoDraft {
  draftId: string;
  supplierId?: string;
  expectedDate?: string;
  notes?: string;
  lines: PoDraftLine[];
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
 * 1. Multi-turn Purchase Order draft lines (`PoDraft`) with 24h cleanup alarm.
 * 2. Exact sliding-window write rate limit (`20` write calls / minute).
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
      return {
        allowed: false,
        count: recent.length,
        limit: WRITE_LIMIT_PER_MINUTE,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((resetMs - now) / 1000)),
        resetAtIso: new Date(resetMs).toISOString(),
      };
    }

    const updated = [...recent, now];
    await this.ctx.storage.put(STORAGE_KEYS.rateLimitTimestamps, updated);
    return {
      allowed: true,
      count: updated.length,
      limit: WRITE_LIMIT_PER_MINUTE,
      remaining: Math.max(0, WRITE_LIMIT_PER_MINUTE - updated.length),
      retryAfterSeconds: 0,
      resetAtIso: new Date(now + WRITE_WINDOW_MS).toISOString(),
    };
  }

  async addToPoDraft(input: {
    supplierId?: string;
    expectedDate?: string;
    notes?: string;
    lines?: PoDraftLine[];
  }): Promise<{ draft: PoDraft; alarmScheduledAt: string }> {
    const existing = await this.ctx.storage.get<PoDraft>(STORAGE_KEYS.poDraft);
    const map = new Map<string, number>();
    for (const l of existing?.lines ?? []) {
      map.set(l.sku, l.quantity);
    }
    for (const l of input.lines ?? []) {
      const nextQty = (map.get(l.sku) ?? 0) + l.quantity;
      if (nextQty > 10_000) {
        throw new Error(`PO quantity for SKU '${l.sku}' exceeds 10,000.`);
      }
      map.set(l.sku, nextQty);
    }
    if (map.size > MAX_PO_DRAFT_LINES) {
      throw new Error(`PO draft cannot hold more than ${MAX_PO_DRAFT_LINES} lines.`);
    }

    const next: PoDraft = {
      draftId: existing?.draftId ?? `podraft_${crypto.randomUUID().slice(0, 8)}`,
      supplierId: input.supplierId ?? existing?.supplierId,
      expectedDate: input.expectedDate ?? existing?.expectedDate,
      notes: input.notes ?? existing?.notes,
      lines: Array.from(map.entries()).map(([sku, quantity]) => ({ sku, quantity })),
      updatedAt: new Date().toISOString(),
    };

    const alarmAt = Date.now() + DRAFT_TTL_MS;
    await this.ctx.storage.put(STORAGE_KEYS.poDraft, next);
    await this.ctx.storage.setAlarm(alarmAt);
    return { draft: next, alarmScheduledAt: new Date(alarmAt).toISOString() };
  }

  async getPoDraft(): Promise<PoDraft | null> {
    return (await this.ctx.storage.get<PoDraft>(STORAGE_KEYS.poDraft)) ?? null;
  }

  async clearPoDraft(): Promise<{ cleared: boolean }> {
    const existed = Boolean(await this.ctx.storage.get(STORAGE_KEYS.poDraft));
    await this.ctx.storage.delete(STORAGE_KEYS.poDraft);
    return { cleared: existed };
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.delete(STORAGE_KEYS.poDraft);
    await this.ctx.storage.put(
      STORAGE_KEYS.lastAlarmClearedAt,
      new Date().toISOString(),
    );
  }
}
