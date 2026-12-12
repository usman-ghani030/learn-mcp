export interface VerifiedTokenResult {
  ok: true;
  issuer: string;
  audience: string[];
  expiresAt: number;
  scopes: string[];
}

export interface RejectedTokenResult {
  ok: false;
  status: 401 | 403;
  error: "invalid_token" | "insufficient_scope";
  message: string;
}

export type TokenCheckResult = VerifiedTokenResult | RejectedTokenResult;

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function normalizeAudience(aud: unknown): string[] {
  if (typeof aud === "string" && aud.trim()) {
    return [normalizeBaseUrl(aud.trim())];
  }
  if (Array.isArray(aud)) {
    return aud
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .map((v) => normalizeBaseUrl(v.trim()));
  }
  return [];
}

/**
 * Independently verifies OAuth access token claims beyond signature validation:
 * - `sub` must be non-empty
 * - `iss` must match this server's Better Auth issuer
 * - `aud` must explicitly name this server's `/mcp` resource URL (prevents token replay from another service)
 * - `exp` must be a valid future UNIX epoch timestamp (prevents expired tokens)
 */
export function validateTokenClaims(
  claims: Record<string, unknown>,
  expectedBaseUrl: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): TokenCheckResult {
  const sub = typeof claims.sub === "string" ? claims.sub.trim() : "";
  if (!sub) {
    return {
      ok: false,
      status: 401,
      error: "invalid_token",
      message: "Unauthorized: token is missing subject (`sub`).",
    };
  }

  const base = normalizeBaseUrl(expectedBaseUrl);
  const expectedResource = `${base}/mcp`;
  const allowedIssuers = new Set([base, `${base}/api/auth`]);

  const rawIss = typeof claims.iss === "string" ? normalizeBaseUrl(claims.iss.trim()) : "";
  if (!rawIss || !allowedIssuers.has(rawIss)) {
    return {
      ok: false,
      status: 401,
      error: "invalid_token",
      message: "Unauthorized: token issuer does not match this server.",
    };
  }

  const audList = normalizeAudience(claims.aud);
  if (!audList.includes(expectedResource)) {
    return {
      ok: false,
      status: 401,
      error: "invalid_token",
      message: `Unauthorized: token audience is not bound to ${expectedResource}.`,
    };
  }

  const exp = typeof claims.exp === "number" ? claims.exp : Number(claims.exp);
  if (!Number.isFinite(exp) || exp <= nowSeconds) {
    return {
      ok: false,
      status: 401,
      error: "invalid_token",
      message: "Unauthorized: access token has expired.",
    };
  }

  const scopes =
    typeof claims.scope === "string"
      ? claims.scope.split(/\s+/).filter(Boolean)
      : [];

  return {
    ok: true,
    issuer: rawIss,
    audience: audList,
    expiresAt: exp,
    scopes,
  };
}
