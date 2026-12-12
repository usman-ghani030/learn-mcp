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
import { createServer } from "./server.js";
import {
  resolveTenantContext,
  type TenantContext,
} from "./tenant/context.js";
import type { TenantRouterRunner } from "./tenant/router.js";

let customRunTenant: TenantRouterRunner | undefined;

/**
 * Created once at module scope so the Streamable HTTP handler stays stateless
 * across requests while creating a caller-scoped `McpServer` per request.
 */
const mcpHandler = createMcpHandler(
  ({ authInfo }) => {
    const ctx = authInfo?.extra?.tenantContext as TenantContext | undefined;
    if (!ctx) {
      throw new Error("Missing verified TenantContext");
    }
    return createServer(env, ctx, customRunTenant);
  },
  {
    route: "/mcp",
  },
);

function forbiddenResponse(message: string): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message,
      },
      id: null,
    },
    { status: 403 },
  );
}

/**
 * Creates the Worker fetch handler with optional hooks for deterministic tests.
 */
export function createApp(
  options: { cimdFetcher?: typeof fetch; runTenant?: TenantRouterRunner } = {},
): ExportedHandler<Env> {
  return {
    async fetch(request: Request, workerEnv: Env): Promise<Response> {
      const url = new URL(request.url);

      if (request.method === "GET" && url.pathname === "/health") {
        const rawEnv = workerEnv as unknown as Record<string, unknown>;
        return Response.json({
          ok: true,
          server: "learn-mcp-step-07",
          mcpEndpoint: "/mcp",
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
            const tenantContext = await resolveTenantContext(
              workerEnv.AUTH_DB,
              claims,
            );
            if (!tenantContext) {
              return forbiddenResponse(
                "Forbidden: user is not an active member of the token's company.",
              );
            }

            const scopes =
              typeof claims.scope === "string"
                ? claims.scope.split(/\s+/).filter(Boolean)
                : [];

            customRunTenant = options.runTenant;
            try {
              return await mcpHandler.fetch(authedRequest, {
                authInfo: {
                  token: "",
                  clientId: typeof claims.azp === "string" ? claims.azp : "",
                  scopes,
                  extra: { tenantContext },
                },
              });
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
  };
}

export default createApp();
