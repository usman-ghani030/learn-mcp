import { DurableObject } from "cloudflare:workers";
import {
  BILLING_PLANS,
  currentBillingMonth,
  getPlanSpec,
  type PlanId,
  type SubscriptionStatus,
} from "../billing/plans.js";

export interface CompanyUsageSnapshot {
  orgId: string;
  planId: PlanId;
  status: SubscriptionStatus;
  periodMonth: string;
  usedCalls: number;
  monthlyLimit: number;
  remainingCalls: number;
  lastEventCreatedAt: number;
}

export interface QuotaCheckResult extends CompanyUsageSnapshot {
  allowed: boolean;
  weight: number;
  reason?: string;
}

const KEYS = {
  planId: "planId",
  status: "status",
  lastEventCreatedAt: "lastEventCreatedAt",
  monthPrefix: "usage:",
} as const;

/**
 * Strongly consistent per-company Durable Object (`org:<orgId>`) that meters
 * monthly tool usage atomically on a single thread so concurrent requests
 * never race past the company's plan limit.
 */
export class CompanyBilling extends DurableObject<Env> {
  private monthKey(periodMonth: string): string {
    return `${KEYS.monthPrefix}${periodMonth}`;
  }

  async syncSubscriptionState(input: {
    orgId: string;
    planId: PlanId;
    status: SubscriptionStatus;
    eventCreatedAt?: number;
  }): Promise<CompanyUsageSnapshot> {
    const periodMonth = currentBillingMonth();
    const prevCreated =
      (await this.ctx.storage.get<number>(KEYS.lastEventCreatedAt)) ?? 0;

    if (
      typeof input.eventCreatedAt === "number" &&
      input.eventCreatedAt > 0 &&
      input.eventCreatedAt < prevCreated
    ) {
      return this.getUsage(input.orgId, input.planId, input.status, periodMonth);
    }

    await this.ctx.storage.put(KEYS.planId, input.planId);
    await this.ctx.storage.put(KEYS.status, input.status);
    if (typeof input.eventCreatedAt === "number" && input.eventCreatedAt > prevCreated) {
      await this.ctx.storage.put(KEYS.lastEventCreatedAt, input.eventCreatedAt);
    }
    return this.getUsage(input.orgId, input.planId, input.status, periodMonth);
  }

  async getUsage(
    orgId: string,
    fallbackPlanId: PlanId = "free",
    fallbackStatus: SubscriptionStatus = "active",
    periodMonth: string = currentBillingMonth(),
  ): Promise<CompanyUsageSnapshot> {
    const [storedPlan, storedStatus, used, lastEventCreatedAt] =
      await Promise.all([
        this.ctx.storage.get<PlanId>(KEYS.planId),
        this.ctx.storage.get<SubscriptionStatus>(KEYS.status),
        this.ctx.storage.get<number>(this.monthKey(periodMonth)),
        this.ctx.storage.get<number>(KEYS.lastEventCreatedAt),
      ]);

    const effectivePlan = storedPlan ?? fallbackPlanId;
    const effectiveStatus = storedStatus ?? fallbackStatus;
    const spec = getPlanSpec(effectivePlan);
    const usedCalls = used ?? 0;

    return {
      orgId,
      planId: effectivePlan,
      status: effectiveStatus,
      periodMonth,
      usedCalls,
      monthlyLimit: spec.monthlyToolLimit,
      remainingCalls: Math.max(0, spec.monthlyToolLimit - usedCalls),
      lastEventCreatedAt: lastEventCreatedAt ?? 0,
    };
  }

  async checkAndConsumeQuota(input: {
    orgId: string;
    planId: PlanId;
    status: SubscriptionStatus;
    weight?: number;
    overrideLimit?: number;
    periodMonth?: string;
  }): Promise<QuotaCheckResult> {
    const periodMonth = input.periodMonth ?? currentBillingMonth();
    const weight = Math.max(1, Math.floor(input.weight ?? 1));

    const [storedPlan, storedStatus, usedRaw, lastEventCreatedAt] =
      await Promise.all([
        this.ctx.storage.get<PlanId>(KEYS.planId),
        this.ctx.storage.get<SubscriptionStatus>(KEYS.status),
        this.ctx.storage.get<number>(this.monthKey(periodMonth)),
        this.ctx.storage.get<number>(KEYS.lastEventCreatedAt),
      ]);

    const planId = storedPlan ?? input.planId;
    const status = storedStatus ?? input.status;
    const spec = BILLING_PLANS[planId] ?? BILLING_PLANS.free;
    const monthlyLimit =
      typeof input.overrideLimit === "number" && input.overrideLimit > 0
        ? input.overrideLimit
        : spec.monthlyToolLimit;
    const usedCalls = usedRaw ?? 0;

    if (status === "cancelled" || status === "past_due") {
      return {
        allowed: false,
        weight,
        orgId: input.orgId,
        planId,
        status,
        periodMonth,
        usedCalls,
        monthlyLimit,
        remainingCalls: Math.max(0, monthlyLimit - usedCalls),
        lastEventCreatedAt: lastEventCreatedAt ?? 0,
        reason: `Subscription for this company is currently '${status}'.`,
      };
    }

    if (usedCalls + weight > monthlyLimit) {
      return {
        allowed: false,
        weight,
        orgId: input.orgId,
        planId,
        status,
        periodMonth,
        usedCalls,
        monthlyLimit,
        remainingCalls: Math.max(0, monthlyLimit - usedCalls),
        lastEventCreatedAt: lastEventCreatedAt ?? 0,
        reason: `Monthly quota exceeded (${usedCalls}/${monthlyLimit} units used on ${spec.displayName}, need ${weight}).`,
      };
    }

    const nextUsed = usedCalls + weight;
    await this.ctx.storage.put(this.monthKey(periodMonth), nextUsed);

    return {
      allowed: true,
      weight,
      orgId: input.orgId,
      planId,
      status,
      periodMonth,
      usedCalls: nextUsed,
      monthlyLimit,
      remainingCalls: Math.max(0, monthlyLimit - nextUsed),
      lastEventCreatedAt: lastEventCreatedAt ?? 0,
    };
  }
}
