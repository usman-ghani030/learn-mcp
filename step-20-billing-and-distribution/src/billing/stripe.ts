import { getCompanyBillingStub } from "../durable-objects/user-state.js";
import { DomainValidationError } from "../db/client.js";
import { requireAdminRole, type TenantContext } from "../tenant/context.js";
import {
  resolveWebhookCompanyTarget,
  routeForTenant,
  type TenantDbEnv,
  type TenantRouterRunner,
} from "../tenant/router.js";
import type { RunTenantDbFn } from "../tools/shared.js";
import { getPlanSpec, type PlanId, type SubscriptionStatus } from "./plans.js";

export interface StripeCheckoutResult {
  sessionId: string;
  orgId: string;
  planId: PlanId;
  checkoutUrl: string;
  mode: "stripe_test_api" | "test_fallback";
}

export interface StripeWebhookProcessResult {
  handled: boolean;
  orgId?: string;
  planId?: PlanId;
  status?: SubscriptionStatus;
  duplicate?: boolean;
  staleIgnored?: boolean;
  reason?: string;
}

export interface StripeEventPayload {
  id: string;
  type: string;
  created: number;
  data?: {
    object?: {
      id?: string;
      customer?: string;
      subscription?: string;
      status?: string;
      metadata?: Record<string, string>;
    };
  };
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function signStripeWebhookPayload(
  payload: string,
  secret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const signedPayload = `${timestampSeconds}.${payload}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signedPayload),
  );
  const v1 = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `t=${timestampSeconds},v1=${v1}`;
}

/**
 * Verifies a Stripe `Stripe-Signature` header (`HMAC-SHA256` over
 * `<timestamp>.<rawBody>`) using Web Crypto and constant-time equality.
 */
export async function verifyStripeSignature(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecret: string,
  toleranceSeconds: number = 300,
): Promise<{ ok: boolean; error?: string }> {
  if (!webhookSecret.trim()) {
    return { ok: false, error: "STRIPE_WEBHOOK_SECRET is not configured." };
  }
  if (!signatureHeader) {
    return { ok: false, error: "Missing Stripe-Signature header." };
  }

  let timestamp = "";
  const signatures: string[] = [];
  for (const part of signatureHeader.split(",")) {
    const [k, v] = part.split("=", 2).map((s) => s.trim());
    if (k === "t" && v) timestamp = v;
    if (k === "v1" && v) signatures.push(v.toLowerCase());
  }

  const tsNum = Number(timestamp);
  if (!timestamp || !Number.isFinite(tsNum) || signatures.length === 0) {
    return { ok: false, error: "Malformed Stripe-Signature header." };
  }

  const age = Math.abs(Math.floor(Date.now() / 1000) - tsNum);
  if (age > toleranceSeconds) {
    return { ok: false, error: "Expired Stripe webhook timestamp." };
  }

  const expectedHeader = await signStripeWebhookPayload(
    rawBody,
    webhookSecret,
    tsNum,
  );
  const expectedV1 = expectedHeader.split("v1=")[1]!.toLowerCase();
  const matched = signatures.some((sig) =>
    constantTimeHexEqual(sig, expectedV1),
  );
  return matched
    ? { ok: true }
    : { ok: false, error: "Invalid Stripe webhook signature." };
}

/**
 * Creates a Stripe Checkout Session on the server strictly for the signed-in
 * company owner or admin, storing `(session_id, org_id, plan_id)` under forced
 * RLS so webhooks resolve the company safely without trusting metadata.
 */
export async function createCheckoutSessionForCompany(
  env: Env,
  caller: TenantContext,
  runForTenant: RunTenantDbFn,
  planId: Exclude<PlanId, "free">,
): Promise<StripeCheckoutResult> {
  requireAdminRole(caller);
  const spec = getPlanSpec(planId);
  const baseUrl = env.BETTER_AUTH_URL.replace(/\/+$/, "");
  const stripeKey = (env as unknown as { STRIPE_SECRET_KEY?: string })
    .STRIPE_SECRET_KEY?.trim();

  let sessionId = `cs_test_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  let checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}#stockroom-test-${planId}`;
  let mode: "stripe_test_api" | "test_fallback" = "test_fallback";

  if (stripeKey && stripeKey.startsWith("sk_test_")) {
    const form = new URLSearchParams();
    form.set("mode", "subscription");
    form.set("success_url", `${baseUrl}/billing/success?session_id={CHECKOUT_SESSION_ID}`);
    form.set("cancel_url", `${baseUrl}/billing/cancelled`);
    form.set("client_reference_id", caller.orgId);
    form.set("line_items[0][quantity]", "1");
    form.set("line_items[0][price_data][currency]", "usd");
    form.set("line_items[0][price_data][unit_amount]", String(spec.monthlyPriceCents));
    form.set("line_items[0][price_data][recurring][interval]", "month");
    form.set("line_items[0][price_data][product_data][name]", spec.displayName);

    const stripeRes = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${stripeKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    if (!stripeRes.ok) {
      throw new DomainValidationError(
        `Stripe test Checkout API returned HTTP ${stripeRes.status}.`,
      );
    }
    const created = (await stripeRes.json()) as { id: string; url?: string };
    sessionId = created.id;
    checkoutUrl = created.url ?? checkoutUrl;
    mode = "stripe_test_api";
  }

  await runForTenant(async (db) => {
    await db.query(
      `INSERT INTO public.stripe_checkout_sessions
         (session_id, org_id, plan_id, created_by_user_id, status, checkout_url)
       VALUES ($1, $2, $3, $4, 'pending', $5)`,
      [sessionId, caller.orgId, planId, caller.userId, checkoutUrl],
    );
  });

  return {
    sessionId,
    orgId: caller.orgId,
    planId,
    checkoutUrl,
    mode,
  };
}

/**
 * Processes a verified Stripe webhook event:
 * 1. Looks up `(orgId, planId)` strictly from stored Checkout/Subscription records (never metadata).
 * 2. Sets `app.tenant_id` via `routeForTenant`.
 * 3. Deduplicates by `event.id` (`stripe_webhook_events`).
 * 4. Ignores out-of-order events (`event.created < last_event_created_at`).
 * 5. Updates Postgres subscription AND syncs `CompanyBilling` Durable Object.
 */
export async function processStripeWebhookEvent(
  env: Env,
  event: StripeEventPayload,
  options: {
    runTenant?: TenantRouterRunner;
    lookupTarget?: (
      sessionId?: string | null,
      subscriptionId?: string | null,
    ) => Promise<{ orgId: string; planId: string } | null>;
  } = {},
): Promise<StripeWebhookProcessResult> {
  const obj = event.data?.object ?? {};
  const sessionId =
    event.type.startsWith("checkout.session.") ? (obj.id ?? null) : null;
  const subscriptionId =
    obj.subscription ??
    (event.type.startsWith("customer.subscription.") ? (obj.id ?? null) : null);

  const target = await resolveWebhookCompanyTarget(
    env as unknown as TenantDbEnv,
    sessionId,
    subscriptionId,
    options.lookupTarget,
  );
  if (!target) {
    return {
      handled: false,
      reason: "Unknown Checkout session or subscription ID; ignored safely.",
    };
  }

  const webhookCtx: TenantContext = {
    orgId: target.orgId,
    orgName: target.orgId,
    userId: "stripe-webhook",
    userName: "Stripe Webhook",
    email: "billing@stripe.webhook",
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE_SHARED",
    requestId: event.id,
  };

  let nextPlanId: PlanId = getPlanSpec(target.planId).planId;
  let nextStatus: SubscriptionStatus = "active";
  if (
    event.type === "customer.subscription.deleted" ||
    obj.status === "canceled"
  ) {
    nextStatus = "cancelled";
    nextPlanId = "free";
  } else if (event.type === "invoice.payment_failed" || obj.status === "past_due") {
    nextStatus = "past_due";
  }

  let duplicate = false;
  let staleIgnored = false;

  await routeForTenant(
    webhookCtx,
    env as unknown as TenantDbEnv,
    async (db) => {
      const inserted = await db.query<{ event_id: string }>(
        `INSERT INTO public.stripe_webhook_events
           (event_id, org_id, event_type, stripe_created_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [event.id, target.orgId, event.type, event.created],
      );
      if (inserted.length === 0) {
        duplicate = true;
        return;
      }

      const existing = await db.query<{ last_event_created_at: number }>(
        `SELECT last_event_created_at::bigint AS last_event_created_at
         FROM public.company_subscriptions
         WHERE org_id = $1
         LIMIT 1`,
        [target.orgId],
      );
      const prevCreated = Number(existing[0]?.last_event_created_at ?? 0);
      if (event.created < prevCreated) {
        staleIgnored = true;
        return;
      }

      await db.query(
        `INSERT INTO public.company_subscriptions
           (org_id, plan_id, status, stripe_customer_id, stripe_subscription_id, last_event_created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (org_id) DO UPDATE SET
           plan_id = EXCLUDED.plan_id,
           status = EXCLUDED.status,
           stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, public.company_subscriptions.stripe_customer_id),
           stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, public.company_subscriptions.stripe_subscription_id),
           last_event_created_at = GREATEST(public.company_subscriptions.last_event_created_at, EXCLUDED.last_event_created_at),
           updated_at = now()`,
        [
          target.orgId,
          nextPlanId,
          nextStatus,
          obj.customer ?? null,
          subscriptionId,
          event.created,
        ],
      );

      if (sessionId) {
        await db.query(
          `UPDATE public.stripe_checkout_sessions
           SET status = 'completed'
           WHERE org_id = $1 AND session_id = $2`,
          [target.orgId, sessionId],
        );
      }
    },
    options.runTenant,
  );

  if (duplicate) {
    return { handled: true, orgId: target.orgId, duplicate: true };
  }
  if (staleIgnored) {
    return { handled: true, orgId: target.orgId, staleIgnored: true };
  }

  const rawEnv = env as unknown as Record<string, unknown>;
  if (rawEnv.COMPANY_BILLING) {
    await getCompanyBillingStub(env, target.orgId).syncSubscriptionState({
      orgId: target.orgId,
      planId: nextPlanId,
      status: nextStatus,
      eventCreatedAt: event.created,
    });
  }

  return {
    handled: true,
    orgId: target.orgId,
    planId: nextPlanId,
    status: nextStatus,
  };
}
