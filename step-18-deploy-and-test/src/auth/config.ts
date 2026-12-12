import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { createCimdMetadataFetch } from "./cimd-fetch.js";

export interface AuthPluginConfigParams {
  resourceUrl: string;
  cimdFetcher?: typeof fetch;
  customAccessTokenClaims?: NonNullable<
    Parameters<typeof mcp>[0]["customAccessTokenClaims"]
  >;
  postLogin?: Parameters<typeof mcp>[0]["postLogin"];
}

/**
 * Shared Better Auth plugin stack used both at runtime (`src/auth/better-auth.ts`)
 * and by Better Auth's CLI (`auth.config.ts`) when generating D1 SQL migrations.
 */
export function createAuthPlugins({
  resourceUrl,
  cimdFetcher,
  customAccessTokenClaims,
  postLogin,
}: AuthPluginConfigParams) {
  return [
    jwt(),
    organization(),
    mcp({
      loginPage: "/login",
      consentPage: "/consent",
      resource: resourceUrl,
      // Spec 2026-07-28 prefers CIMD, while keeping DCR as a compatibility fallback.
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      scopes: [
        "openid",
        "profile",
        "email",
        "offline_access",
        "sales:read",
        "sales:write",
      ],
      ...(customAccessTokenClaims ? { customAccessTokenClaims } : {}),
      ...(postLogin ? { postLogin } : {}),
    }),
    cimd({
      fetchClientMetadataResource: createCimdMetadataFetch(cimdFetcher),
      metadataProfile: "mcp-2026-07-28",
    }),
  ] satisfies BetterAuthOptions["plugins"];
}
