import { validateClientIdUrl } from "@better-auth/cimd";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Checks whether an HTTP status code is a redirect that must be refused
 * (all 3xx statuses except 304 Not Modified, which CIMD uses for If-None-Match).
 */
export function isDisallowedRedirectStatus(status: number): boolean {
  if (status === 304) {
    return false;
  }
  return REDIRECT_STATUSES.has(status) || (status >= 300 && status < 400);
}

/**
 * Creates a safe metadata-document transport for `@better-auth/cimd`.
 *
 * - Rejects non-HTTPS or non-public URLs via `validateClientIdUrl`.
 * - Uses `redirect: "manual"` and refuses HTTP 301/302/303/307/308 redirects
 *   so an attacker cannot bounce the Worker to an internal metadata endpoint.
 * - Lets HTTP 304 Not Modified pass through so Better Auth's CIMD plugin can
 *   revalidate cached documents using `If-None-Match`.
 */
export function createCimdMetadataFetch(
  fetcher: typeof fetch = globalThis.fetch,
): ClientMetadataResourceFetch {
  return async (input, init) => {
    const targetUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const urlError = validateClientIdUrl(targetUrl);
    if (urlError) {
      throw new Error(`Invalid CIMD metadata URL (${targetUrl}): ${urlError}`);
    }

    const response = await fetcher(targetUrl, {
      ...init,
      redirect: "manual",
      signal: init?.signal ?? AbortSignal.timeout(5000),
    });

    if (isDisallowedRedirectStatus(response.status)) {
      await response.body?.cancel().catch(() => {});
      throw new Error(
        `Refused HTTP ${response.status} redirect while fetching CIMD metadata from ${targetUrl}`,
      );
    }

    return response;
  };
}
