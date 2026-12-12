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
import { UserState } from "./durable-objects/user-state.js";
import { withSpan } from "./observability/telemetry.js";
import {
  handleStockImportQueueBatch,
  type StockImportMessage,
} from "./queues/stock-import-consumer.js";
import {
  KPI_DASHBOARD_URI,
  PO_CARD_URI,
  REORDER_FORM_URI,
  STOCK_TABLE_URI,
} from "./resources/ui.js";
import { validateTokenClaims } from "./security/token-guard.js";
import { createServer } from "./server.js";
import {
  COMPANY_REORDER_PLAYBOOK_URI,
  SHARED_INVENTORY_SKILL_URI,
} from "./skills/inventory-skills.js";
import {
  resolveTenantContext,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant/context.js";
import type { TenantRouterRunner } from "./tenant/router.js";
import {
  KPI_DASHBOARD_HTML,
  PO_CARD_HTML,
  REORDER_FORM_HTML,
  STOCK_TABLE_HTML,
} from "./widgets/bundles.js";
import { StockValuationWorkflow } from "./workflows/inventory-workflow.js";

export { StockValuationWorkflow, UserState };

let customRunTenant: TenantRouterRunner | undefined;

const mcpHandler = createMcpHandler(
  ({ authInfo }) => {
    const ctx = authInfo?.extra?.tenantContext as TenantContext | undefined;
    if (!ctx) {
      throw new Error("Missing verified TenantContext");
    }
    return createServer(env, ctx, { runTenant: customRunTenant });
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
 * Stockroom Inventory Worker entrypoint (`learn-mcp-step-21`):
 * Streamable HTTP `/mcp`, Better Auth OAuth 2.1 + D1, Hyperdrive + Neon RLS,
 * pgvector + Workers AI, Workers KV, Durable Objects, Queues, and Workflows.
 */
export function createApp(
  options: { cimdFetcher?: typeof fetch; runTenant?: TenantRouterRunner } = {},
): ExportedHandler<Env, TenantEnvelope<StockImportMessage>> {
  return {
    async fetch(request: Request, workerEnv: Env): Promise<Response> {
      const url = new URL(request.url);

      if (request.method === "GET" && url.pathname === "/health") {
        const rawEnv = workerEnv as unknown as Record<string, unknown>;
        return Response.json({
          ok: true,
          server: "learn-mcp-step-21",
          product: "Stockroom Inventory",
          environment:
            typeof rawEnv.ENV_NAME === "string" && rawEnv.ENV_NAME
              ? rawEnv.ENV_NAME
              : "dev",
          mcpEndpoint: "/mcp",
          securityHardened: true,
          observabilityEnabled: true,
          durableObjectBound: Boolean(rawEnv.USER_STATE),
          queueBound: Boolean(rawEnv.STOCK_IMPORTS_QUEUE),
          workflowBound: Boolean(rawEnv.VALUATION_WORKFLOW),
          kvBound: Boolean(rawEnv.TENANT_SETTINGS),
          aiBound: Boolean(rawEnv.AI),
          skills: [SHARED_INVENTORY_SKILL_URI, COMPANY_REORDER_PLAYBOOK_URI],
          widgets: [
            KPI_DASHBOARD_URI,
            STOCK_TABLE_URI,
            REORDER_FORM_URI,
            PO_CARD_URI,
          ],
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
          "kpi-dashboard": KPI_DASHBOARD_HTML,
          "stock-table": STOCK_TABLE_HTML,
          "reorder-form": REORDER_FORM_HTML,
          "po-card": PO_CARD_HTML,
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
      batch: MessageBatch<TenantEnvelope<StockImportMessage>>,
      workerEnv: Env,
    ): Promise<void> {
      await handleStockImportQueueBatch(batch, workerEnv, options.runTenant);
    },
  };
}

export default createApp();
