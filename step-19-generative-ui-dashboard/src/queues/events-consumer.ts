import {
  MARK_OUTBOX_DEAD_LETTERED_SQL,
  MARK_OUTBOX_DELIVERED_SQL,
  MARK_OUTBOX_QUEUED_SQL,
  listPendingOutboxEvents,
} from "../db/events.js";
import { getUserStateStub } from "../durable-objects/user-state.js";
import { listCompanySubscribers } from "../events/subscriber-index.js";
import type { EventOutboxRecord, OutboxQueueMessage } from "../events/types.js";
import { deliverWebhookSafely } from "../events/webhook.js";
import { withSpan } from "../observability/telemetry.js";
import {
  createTenantEnvelope,
  type TenantContext,
  type TenantEnvelope,
} from "../tenant/context.js";
import {
  routeForTenant,
  type TenantDbEnv,
  type TenantRouterRunner,
} from "../tenant/router.js";
import type { RunTenantDbFn } from "../tools/shared.js";
import {
  ALLOWED_IMPORT_ROLES,
  resolveConsumerAuthority,
} from "./order-import-consumer.js";

export const EVENTS_QUEUE_NAME = "learn-mcp-step-19-events";
export const EVENTS_DLQ_NAME = "learn-mcp-step-19-events-dlq";

/**
 * Publishes already-committed outbox rows onto `EVENTS_QUEUE` with the full
 * Step 7 `TenantEnvelope`, then marks each row `queued` in Postgres. If a Queue
 * publish fails after Postgres commit, the row remains `pending` so retries
 * never lose the event.
 */
export async function publishOutboxEventsToQueue(
  env: Pick<Env, "EVENTS_QUEUE">,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
  events: EventOutboxRecord[],
): Promise<{ queuedIds: string[]; pendingIds: string[] }> {
  const queuedIds: string[] = [];
  const pendingIds: string[] = [];

  if (!env.EVENTS_QUEUE || events.length === 0) {
    return {
      queuedIds,
      pendingIds: events.map((e) => e.eventId),
    };
  }

  for (const evt of events) {
    const envelope = createTenantEnvelope<OutboxQueueMessage>(caller, {
      eventId: evt.eventId,
      eventType: evt.eventType,
      payload: evt.payloadJson,
      occurredAt: evt.createdAt,
    });
    try {
      await withSpan(
        "queue.events_publish",
        "queue",
        {
          orgId: caller.orgId,
          userId: caller.userId,
          traceId: caller.requestId,
          attributes: { eventType: evt.eventType, eventId: evt.eventId },
        },
        async () => {
          await env.EVENTS_QUEUE.send(envelope);
          await runForTenant((db) =>
            db.query(MARK_OUTBOX_QUEUED_SQL, [caller.orgId, evt.eventId]),
          );
        },
      );
      queuedIds.push(evt.eventId);
    } catch {
      pendingIds.push(evt.eventId);
    }
  }

  return { queuedIds, pendingIds };
}

/**
 * Flushes any uncommitted-to-queue `pending` rows in `public.event_outbox` for
 * `caller.orgId`.
 */
export async function flushPendingOutboxEvents(
  env: Pick<Env, "EVENTS_QUEUE">,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
  limit = 25,
) {
  const { result: pending } = await runForTenant((db) =>
    listPendingOutboxEvents(db, caller.orgId, limit),
  );
  return publishOutboxEventsToQueue(env, runForTenant, caller, pending);
}

/**
 * Handles both `learn-mcp-step-15-events` and its DLQ `learn-mcp-step-15-events-dlq`.
 * Verifies every target subscriber's live D1 `orgId` + `userId` membership before
 * invoking that user's `UserState` Durable Object (where `eventId` deduplication
 * and `lastThresholdSent` live), and sends webhooks with SSRF/redirect guards.
 */
export async function handleEventsQueueBatch(
  batch: MessageBatch<TenantEnvelope<OutboxQueueMessage>>,
  env: Env,
  runTenant?: TenantRouterRunner,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const isDlq = batch.queue === EVENTS_DLQ_NAME;

  for (const message of batch.messages) {
    const envelope = message.body;
    if (
      !envelope?.orgId ||
      !envelope?.userId ||
      !envelope?.payload?.eventId ||
      !envelope?.payload?.eventType
    ) {
      message.ack();
      continue;
    }

    const emitterRoute = await resolveConsumerAuthority(
      env.AUTH_DB,
      envelope.orgId,
      envelope.userId,
    );
    if (!emitterRoute) {
      message.ack();
      continue;
    }

    const routeCtx: TenantContext = {
      orgId: emitterRoute.orgId,
      orgName: emitterRoute.orgName,
      userId: envelope.userId,
      userName: emitterRoute.userName,
      email: emitterRoute.userEmail,
      role: emitterRoute.memberRole ?? "revoked",
      tier: emitterRoute.tier,
      databaseBinding: emitterRoute.databaseBinding,
      requestId: envelope.requestId ?? envelope.payload.eventId,
    };

    if (isDlq) {
      await routeForTenant(
        routeCtx,
        env as unknown as TenantDbEnv,
        (db) =>
          db.query(MARK_OUTBOX_DEAD_LETTERED_SQL, [
            envelope.orgId,
            envelope.payload.eventId,
            "Exceeded max event delivery retries and moved to DLQ.",
          ]),
        runTenant,
      );
      message.ack();
      continue;
    }

    const indexedUsers = await listCompanySubscribers(
      env.TENANT_SETTINGS,
      envelope.orgId,
    );
    const candidateUserIds = Array.from(
      new Set([envelope.userId, ...indexedUsers]),
    );

    try {
      for (const subscriberUserId of candidateUserIds) {
        const subAuthority = await resolveConsumerAuthority(
          env.AUTH_DB,
          envelope.orgId,
          subscriberUserId,
        );
        if (
          !subAuthority ||
          !subAuthority.memberRole ||
          !ALLOWED_IMPORT_ROLES.has(subAuthority.memberRole)
        ) {
          continue;
        }

        const stub = getUserStateStub(env, {
          orgId: envelope.orgId,
          userId: subscriberUserId,
        });
        const outcome = await stub.recordOrDeliverEvent(
          envelope.orgId,
          envelope.payload,
        );

        if (outcome.status === "delivered") {
          for (const webhookUrl of outcome.webhookUrls) {
            await deliverWebhookSafely(
              webhookUrl,
              envelope.orgId,
              envelope.payload,
              fetchFn,
            );
          }
        }
      }

      await routeForTenant(
        routeCtx,
        env as unknown as TenantDbEnv,
        (db) =>
          db.query(MARK_OUTBOX_DELIVERED_SQL, [
            envelope.orgId,
            envelope.payload.eventId,
          ]),
        runTenant,
      );
      message.ack();
    } catch {
      message.retry({ delaySeconds: 10 });
    }
  }
}
