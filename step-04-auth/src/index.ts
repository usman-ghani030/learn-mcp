import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import {
  createAuth,
  resolveVerifiedCaller,
  type VerifiedCaller,
} from "./auth/better-auth.js";
import {
  renderConsentPage,
  renderLoginPage,
  renderSelectCompanyPage,
} from "./auth/pages.js";
import { createServer } from "./server.js";

/**
 * Created once at module scope so its `subscriptions/listen` router lives across
 * requests while building a fresh, caller-scoped `McpServer` per request.
 */
const mcpHandler = createMcpHandler(
  ({ authInfo }) => {
    const caller = authInfo?.extra?.caller as VerifiedCaller | undefined;
    if (!caller) {
      throw new Error("Missing verified caller context");
    }
    return createServer(env, caller, () =>
      mcpHandler.notify.resourcesChanged(),
    );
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
 * Creates the Worker fetch handler. Accepts an optional `cimdFetcher` so tests
 * can exercise CIMD redirect/304 behavior deterministically without network calls.
 */
export function createApp(options: { cimdFetcher?: typeof fetch } = {}): ExportedHandler<Env> {
  return {
    async fetch(request: Request, workerEnv: Env): Promise<Response> {
      const url = new URL(request.url);

      if (request.method === "GET" && url.pathname === "/health") {
        return Response.json({
          ok: true,
          server: "learn-mcp-step-04",
          mcpEndpoint: "/mcp",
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

      const auth = createAuth(workerEnv, {
        ...(options.cimdFetcher ? { cimdFetcher: options.cimdFetcher } : {}),
      });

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

        // Allow CORS preflight on /mcp before token verification so browser tools (e.g. MCP Inspector) work.
        if (request.method === "OPTIONS") {
          return mcpHandler.fetch(request);
        }

        const protectedMcp = requireMcpAuth(
          auth,
          async (authedRequest, claims) => {
            const caller = await resolveVerifiedCaller(
              workerEnv.AUTH_DB,
              claims,
            );
            if (!caller) {
              return forbiddenResponse(
                "Forbidden: user is not an active member of the token's company.",
              );
            }

            const scopes =
              typeof claims.scope === "string"
                ? claims.scope.split(/\s+/).filter(Boolean)
                : [];

            return mcpHandler.fetch(authedRequest, {
              authInfo: {
                token: "",
                clientId: typeof claims.azp === "string" ? claims.azp : "",
                scopes,
                extra: { caller },
              },
            });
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
