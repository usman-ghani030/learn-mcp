import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import {
  acceptOrganizationInvitation,
  createAuth,
} from "./auth/better-auth.js";
import {
  renderAcceptInvitationPage,
  renderConsentPage,
  renderLoginPage,
  renderSelectCompanyPage,
} from "./auth/pages.js";
import type { ImportBatchMessage } from "./db/imports.js";
import { UserState } from "./durable-objects/user-state.js";
import type { OutboxQueueMessage } from "./events/types.js";
import {
  EVENTS_DLQ_NAME,
  EVENTS_QUEUE_NAME,
  handleEventsQueueBatch,
} from "./queues/events-consumer.js";
import { handleOrderImportQueueBatch } from "./queues/order-import-consumer.js";
import { createServer } from "./server.js";
import { withSpan } from "./observability/telemetry.js";
import { validateTokenClaims } from "./security/token-guard.js";
import { COMPANY_SKILL_URI, SHARED_SKILL_URI } from "./skills/source.js";
import {
  resolveTenantContext,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant/context.js";
import type { TenantRouterRunner } from "./tenant/router.js";
import {
  KPI_CARD_HTML,
  ORDER_FORM_HTML,
  ORDERS_TABLE_HTML,
  SALES_CHART_HTML,
  TASK_STATUS_HTML,
} from "./widgets/bundles.js";
import { GenerateSalesReportWorkflow } from "./workflows/sales-report.js";

export { GenerateSalesReportWorkflow, UserState };

let customRunTenant: TenantRouterRunner | undefined;

const mcpHandler = createMcpHandler(
  ({ authInfo }) => {
    const ctx = authInfo?.extra?.tenantContext as TenantContext | undefined;
    if (!ctx) {
      throw new Error("Missing verified TenantContext");
    }
    return createServer(env, ctx, {
      runTenant: customRunTenant,
      onResourcesChanged: async () => {
        try {
          await mcpHandler.notify.resourcesChanged();
        } catch {
          // Ignore when running stateless requests without a connected SSE notification bus.
        }
      },
    });
  },
  {
    route: "/mcp",
  },
);

function forbiddenResponse(message: string): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: { code: -32001, message },
      id: null,
    },
    { status: 403 },
  );
}

/**
 * Creates the Step 14 Worker fetch + queue + workflow entrypoint serving
 * MCP Tasks (`tasks/*`) + `TaskStatus` widget backed by `GenerateSalesReportWorkflow`,
 * Queues, `UserState` Durable Objects, Skills over MCP, and Better Auth OAuth 2.1.
 */
export function createApp(
  options: { cimdFetcher?: typeof fetch; runTenant?: TenantRouterRunner } = {},
): ExportedHandler<
  Env,
  TenantEnvelope<ImportBatchMessage | OutboxQueueMessage>
> {
  return {
    async fetch(request: Request, workerEnv: Env): Promise<Response> {
      const url = new URL(request.url);

      if (request.method === "GET" && url.pathname === "/health") {
        const rawEnv = workerEnv as unknown as Record<string, unknown>;
        return Response.json({
          ok: true,
          server: "learn-mcp-step-19",
          environment:
            typeof rawEnv.ENV_NAME === "string" && rawEnv.ENV_NAME
              ? rawEnv.ENV_NAME
              : "dev",
          mcpEndpoint: "/mcp",
          securityHardened: true,
          observabilityEnabled: true,
          deploymentReady: true,
          tasksExtension: true,
          eventsExtension: true,
          durableObjectBound: Boolean(rawEnv.USER_STATE),
          queueBound: Boolean(rawEnv.ORDER_IMPORTS_QUEUE),
          eventsQueueBound: Boolean(rawEnv.EVENTS_QUEUE),
          workflowBound: Boolean(rawEnv.SALES_REPORT_WORKFLOW),
          skills: [SHARED_SKILL_URI, COMPANY_SKILL_URI],
          widgets: [
            "ui://stockroom/kpi-card.html",
            "ui://stockroom/orders-table.html",
            "ui://stockroom/sales-chart.html",
            "ui://stockroom/order-form.html",
            "ui://stockroom/task-status.html",
          ],
          aiBound: Boolean(rawEnv.AI),
          hyperdriveSharedBound: Boolean(
            (rawEnv.HYPERDRIVE_SHARED as { connectionString?: string } | undefined)
              ?.connectionString ||
              (rawEnv.HYPERDRIVE as { connectionString?: string } | undefined)
                ?.connectionString,
          ),
          hyperdriveEnterpriseBound: Boolean(
            (
              rawEnv.HYPERDRIVE_ENTERPRISE as
                | { connectionString?: string }
                | undefined
            )?.connectionString,
          ),
        });
      }

      if (request.method === "GET" && url.pathname.startsWith("/widget-preview/")) {
        const slug = url.pathname.slice("/widget-preview/".length);
        const map: Record<string, string> = {
          "kpi-card": KPI_CARD_HTML,
          "orders-table": ORDERS_TABLE_HTML,
          "sales-chart": SALES_CHART_HTML,
          "order-form": ORDER_FORM_HTML,
          "task-status": TASK_STATUS_HTML,
        };
        const html = map[slug];
        if (!html) {
          return new Response("Unknown widget slug", { status: 404 });
        }
        return new Response(html, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }

      if (request.method === "GET" && url.pathname === "/login") {
        return renderLoginPage();
      }

      if (request.method === "GET" && url.pathname === "/select-company") {
        return renderSelectCompanyPage();
      }

      if (request.method === "GET" && url.pathname === "/consent") {
        return renderConsentPage(url);
      }

      if (request.method === "GET" && url.pathname === "/accept-invitation") {
        return renderAcceptInvitationPage(url);
      }

      const auth = createAuth(workerEnv, {
        ...(options.cimdFetcher ? { cimdFetcher: options.cimdFetcher } : {}),
      });

      if (
        request.method === "POST" &&
        url.pathname === "/api/invitations/accept"
      ) {
        const sessionData = await auth.api.getSession({
          headers: request.headers,
        });
        if (!sessionData?.user) {
          return Response.json(
            { error: "Sign in before accepting this invitation." },
            { status: 401 },
          );
        }
        const body = (await request.json().catch(() => ({}))) as {
          invitationId?: string;
        };
        if (!body.invitationId) {
          return Response.json(
            { error: "invitationId is required." },
            { status: 400 },
          );
        }
        try {
          const accepted = await acceptOrganizationInvitation(
            workerEnv.AUTH_DB,
            { id: sessionData.user.id, email: sessionData.user.email },
            body.invitationId,
          );
          return Response.json(accepted);
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Could not accept invitation.";
          const status = msg.startsWith("Email mismatch") ? 403 : 400;
          return Response.json({ error: msg }, { status });
        }
      }

      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return oauthProviderAuthServerMetadata(auth)(request);
      }

      if (url.pathname === "/.well-known/openid-configuration") {
        return oauthProviderOpenIdConfigMetadata(auth)(request);
      }

      if (
        url.pathname.startsWith("/api/auth/") ||
        url.pathname.startsWith("/.well-known/")
      ) {
        return auth.handler(request);
      }

      if (url.pathname === "/mcp") {
        const resourceUrl = `${workerEnv.BETTER_AUTH_URL.replace(/\/+$/, "")}/mcp`;

        if (request.method === "OPTIONS") {
          return mcpHandler.fetch(request);
        }

        const protectedMcp = requireMcpAuth(
          auth,
          async (authedRequest, claims) => {
            const tokenCheck = validateTokenClaims(
              claims as Record<string, unknown>,
              workerEnv.BETTER_AUTH_URL,
            );
            if (!tokenCheck.ok) {
              return Response.json(
                {
                  jsonrpc: "2.0",
                  error: { code: -32001, message: tokenCheck.message },
                  id: null,
                },
                {
                  status: tokenCheck.status,
                  headers: {
                    "WWW-Authenticate": `Bearer error="${tokenCheck.error}", error_description="${tokenCheck.message}"`,
                  },
                },
              );
            }

            const tenantContext = await resolveTenantContext(
              workerEnv.AUTH_DB,
              claims,
            );
            if (!tenantContext) {
              return forbiddenResponse(
                "Forbidden: user is not an active member of the token's company.",
              );
            }

            customRunTenant = options.runTenant;
            try {
              return await withSpan(
                "http.mcp",
                "http",
                {
                  orgId: tenantContext.orgId,
                  userId: tenantContext.userId,
                  traceId: tenantContext.requestId,
                  attributes: { method: request.method },
                },
                () =>
                  mcpHandler.fetch(authedRequest, {
                    authInfo: {
                      token: "",
                      clientId: typeof claims.azp === "string" ? claims.azp : "",
                      scopes: tokenCheck.scopes,
                      extra: { tenantContext },
                    },
                  }),
              );
            } finally {
              customRunTenant = undefined;
            }
          },
          { resource: resourceUrl },
        );

        return protectedMcp(request);
      }

      return new Response("Not Found", { status: 404 });
    },

    async queue(
      batch: MessageBatch<
        TenantEnvelope<ImportBatchMessage | OutboxQueueMessage>
      >,
      workerEnv: Env,
    ): Promise<void> {
      if (
        batch.queue === EVENTS_QUEUE_NAME ||
        batch.queue === EVENTS_DLQ_NAME ||
        batch.queue.endsWith("-events") ||
        batch.queue.endsWith("-events-dlq")
      ) {
        await handleEventsQueueBatch(
          batch as MessageBatch<TenantEnvelope<OutboxQueueMessage>>,
          workerEnv,
          options.runTenant,
        );
        return;
      }
      await handleOrderImportQueueBatch(
        batch as MessageBatch<TenantEnvelope<ImportBatchMessage>>,
        workerEnv,
        options.runTenant,
      );
    },
  };
}

export default createApp();
