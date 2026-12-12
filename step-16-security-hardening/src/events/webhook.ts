import { DomainValidationError } from "../db/client.js";
import type { OutboxQueueMessage } from "./types.js";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
]);

function isPrivateOrLocalIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) {
    return false;
  }
  const octets = match.slice(1).map((n) => Number(n));
  if (octets.some((n) => n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127 || a === 255) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  return false;
}

function isPrivateOrLocalIpv6(host: string): boolean {
  const unbracketed = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!unbracketed.includes(":")) {
    return false;
  }
  if (
    unbracketed === "::" ||
    unbracketed === "::1" ||
    unbracketed.startsWith("fe80:") ||
    unbracketed.startsWith("fc") ||
    unbracketed.startsWith("fd") ||
    unbracketed.startsWith("::ffff:")
  ) {
    return true;
  }
  return false;
}

/**
 * Validates subscriber webhook URLs explicitly against SSRF rules:
 * - HTTPS only
 * - No embedded credentials
 * - Rejects localhost, `.local`, `.internal`, and private/loopback/link-local IPs
 */
export function validateWebhookUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new DomainValidationError("Invalid webhook URL.");
  }

  if (parsed.protocol !== "https:") {
    throw new DomainValidationError("Webhook URL must use https://.");
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new DomainValidationError(
      "Webhook URL must not include embedded credentials.",
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain") ||
    isPrivateOrLocalIpv4(host) ||
    isPrivateOrLocalIpv6(host)
  ) {
    throw new DomainValidationError(
      "Webhook URL host must be a public HTTPS hostname (private or local addresses are blocked).",
    );
  }

  return parsed;
}

/**
 * Sends an event payload to a validated HTTPS webhook endpoint with
 * `redirect: "manual"` so redirects to private/internal targets are refused
 * instead of followed.
 */
export async function deliverWebhookSafely(
  rawUrl: string,
  orgId: string,
  event: OutboxQueueMessage,
  fetchFn: typeof fetch = fetch,
): Promise<{ status: number }> {
  const validated = validateWebhookUrl(rawUrl);

  const response = await fetchFn(validated.toString(), {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/json",
      "X-Stockroom-Event-Id": event.eventId,
      "X-Stockroom-Event-Type": event.eventType,
      "X-Stockroom-Org-Id": orgId,
    },
    body: JSON.stringify({
      eventId: event.eventId,
      eventType: event.eventType,
      orgId,
      occurredAt: event.occurredAt,
      payload: event.payload,
    }),
  });

  if (response.status >= 300 && response.status < 400) {
    throw new Error(
      `Webhook delivery refused redirect status ${response.status}.`,
    );
  }

  if (!response.ok) {
    throw new Error(`Webhook delivery failed with HTTP ${response.status}.`);
  }

  return { status: response.status };
}
