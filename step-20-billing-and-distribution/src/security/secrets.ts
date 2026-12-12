/**
 * Redacts connection strings, bearer tokens, passwords, and configured secret
 * values from strings before logging or returning tool errors.
 */
export function redactSecrets(
  input: string,
  extraSecrets: ReadonlyArray<string | undefined> = [],
): string {
  let out = input
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "[REDACTED_POSTGRES_URL]")
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED_TOKEN]")
    .replace(
      /\b(password|secret|token|api_key|apikey|authorization)\s*[:=]\s*[^\s,;'"`]+/gi,
      "$1=[REDACTED]",
    );

  for (const raw of extraSecrets) {
    const trimmed = raw?.trim();
    if (trimmed && trimmed.length >= 8 && !trimmed.startsWith("postgresql://USER:")) {
      out = out.split(trimmed).join("[REDACTED_SECRET]");
    }
  }

  return out;
}

/**
 * Outbound downstream HTTP helper: constructs clean headers using only server
 * metadata and explicitly refuses to pass user Authorization/Cookie headers on
 * to downstream services (strictly enforces no token passthrough).
 */
export function buildDownstreamHeaders(
  headers: Record<string, string> = {},
): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (
      lower === "authorization" ||
      lower === "cookie" ||
      lower === "proxy-authorization"
    ) {
      throw new Error(
        `Refused forwarding user credential header '${k}' to a downstream service.`,
      );
    }
    safe[k] = v;
  }
  return safe;
}

/**
 * Collects configured secret strings from `env` inside `src/security/` so
 * tool modules never read raw secret bindings directly.
 */
export function collectKnownEnvSecrets(
  env: Partial<
    Pick<Env, "BETTER_AUTH_SECRET" | "REQUEST_STATE_HMAC_SECRET" | "DATABASE_URL">
  >,
): Array<string | undefined> {
  return [
    env.BETTER_AUTH_SECRET,
    env.REQUEST_STATE_HMAC_SECRET,
    env.DATABASE_URL,
  ];
}
