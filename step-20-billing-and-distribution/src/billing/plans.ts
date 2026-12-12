export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export type SubscriptionStatus = "active" | "past_due" | "cancelled";

export interface BillingPlanSpec {
  planId: PlanId;
  displayName: string;
  monthlyPriceCents: number;
  monthlyToolLimit: number;
  monthlyReportLimit: number;
  monthlyImportLimit: number;
}

export const BILLING_PLANS: Record<PlanId, BillingPlanSpec> = {
  free: {
    planId: "free",
    displayName: "Free Starter",
    monthlyPriceCents: 0,
    monthlyToolLimit: 100,
    monthlyReportLimit: 5,
    monthlyImportLimit: 2,
  },
  pro: {
    planId: "pro",
    displayName: "Stockroom Pro",
    monthlyPriceCents: 2900,
    monthlyToolLimit: 1000,
    monthlyReportLimit: 50,
    monthlyImportLimit: 50,
  },
  team: {
    planId: "team",
    displayName: "Stockroom Team",
    monthlyPriceCents: 9900,
    monthlyToolLimit: 5000,
    monthlyReportLimit: 250,
    monthlyImportLimit: 250,
  },
};

export function getPlanSpec(planId: string | undefined | null): BillingPlanSpec {
  if (planId === "pro" || planId === "team" || planId === "free") {
    return BILLING_PLANS[planId];
  }
  return BILLING_PLANS.free;
}

export function currentBillingMonth(now: Date = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export function isChatGptListingMode(env: Record<string, unknown>): boolean {
  const raw = env.CHATGPT_LISTING_MODE;
  return raw === "true" || raw === true;
}

export function resolveToolQuotaWeight(toolName: string, args: Record<string, unknown>): number {
  if (toolName === "generate_sales_report" || toolName === "start_sales_report") {
    const months = typeof args.months === "number" ? args.months : 12;
    return months >= 6 ? 10 : 5;
  }
  if (toolName === "bulk_import_orders") {
    return 5;
  }
  return 1;
}
