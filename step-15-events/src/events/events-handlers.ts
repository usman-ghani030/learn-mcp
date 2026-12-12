import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getUserStateStub } from "../durable-objects/user-state.js";
import { addCompanySubscriber } from "../events/subscriber-index.js";
import { validateWebhookUrl } from "../events/webhook.js";
import type { TenantContext } from "../tenant/context.js";

const EVENT_TYPE_ENUM = z.enum(["order.created", "sales.threshold_reached"]);
const DELIVERY_MODE_ENUM = z.enum(["poll", "push", "webhook"]);

/**
 * Registers the `io.modelcontextprotocol/events` capability and wire JSON-RPC
 * handlers (`events/subscribe`, `events/unsubscribe`, `events/poll`,
 * `events/ack`) scoped strictly to the verified `(orgId, userId)` caller.
 */
export function registerEventsProtocolHandlers(
  server: McpServer,
  env: Env,
  caller: TenantContext,
) {
  server.server.registerCapabilities({
    events: {
      subscribe: {},
      list: {},
      deliveryModes: ["poll", "push", "webhook"],
    },
  } as Record<string, unknown>);

  server.server.setRequestHandler(
    "events/subscribe" as never,
    {
      params: z.object({
        eventTypes: z.array(EVENT_TYPE_ENUM).min(1).max(10),
        mode: DELIVERY_MODE_ENUM.default("poll"),
        webhookUrl: z.string().url().optional(),
      }),
    } as never,
    (async (params: {
      eventTypes: Array<"order.created" | "sales.threshold_reached">;
      mode?: "poll" | "push" | "webhook";
      webhookUrl?: string;
    }) => {
      const mode = params.mode ?? "poll";
      if (mode === "webhook") {
        if (!params.webhookUrl) {
          throw new Error("webhookUrl is required when mode is 'webhook'.");
        }
        validateWebhookUrl(params.webhookUrl);
      }
      const stub = getUserStateStub(env, caller);
      const sub = await stub.subscribeEvents({
        eventTypes: params.eventTypes,
        mode,
        ...(params.webhookUrl ? { webhookUrl: params.webhookUrl } : {}),
      });
      await addCompanySubscriber(env.TENANT_SETTINGS, caller.orgId, caller.userId);
      return {
        ...sub,
        orgId: caller.orgId,
      };
    }) as never,
  );

  server.server.setRequestHandler(
    "events/unsubscribe" as never,
    {
      params: z.object({
        subscriptionId: z.string().min(1).max(128),
      }),
    } as never,
    (async (params: { subscriptionId: string }) => {
      const stub = getUserStateStub(env, caller);
      return stub.unsubscribeEvents(params.subscriptionId);
    }) as never,
  );

  server.server.setRequestHandler(
    "events/poll" as never,
    {
      params: z
        .object({
          includeAcknowledged: z.boolean().optional(),
          limit: z.number().int().min(1).max(100).optional(),
        })
        .optional(),
    } as never,
    (async (params?: { includeAcknowledged?: boolean; limit?: number }) => {
      const stub = getUserStateStub(env, caller);
      const events = await stub.pollEvents({
        includeAcknowledged: params?.includeAcknowledged ?? false,
        limit: params?.limit ?? 20,
      });
      return {
        orgId: caller.orgId,
        events,
      };
    }) as never,
  );

  server.server.setRequestHandler(
    "events/ack" as never,
    {
      params: z.object({
        eventIds: z.array(z.string().min(1).max(128)).min(1).max(100),
      }),
    } as never,
    (async (params: { eventIds: string[] }) => {
      const stub = getUserStateStub(env, caller);
      return stub.ackEvents(params.eventIds);
    }) as never,
  );
}
