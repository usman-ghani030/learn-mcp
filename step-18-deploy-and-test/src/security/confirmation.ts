import {
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { DomainValidationError } from "../db/client.js";
import type { TenantContext } from "../tenant/context.js";

export interface SealedConfirmationPayload {
  orgId: string;
  userId: string;
  toolName: string;
  argsDigest: string;
  expectedPhrase: string;
}

export const CONFIRMATION_TTL_SECONDS = 300;

function resolveCodecSecret(
  env: Partial<Pick<Env, "REQUEST_STATE_HMAC_SECRET" | "BETTER_AUTH_SECRET">>,
): string {
  const candidate =
    env.REQUEST_STATE_HMAC_SECRET?.trim() || env.BETTER_AUTH_SECRET?.trim() || "";
  if (candidate.length >= 32) {
    return candidate;
  }
  return candidate.padEnd(32, "_stockroom_step16_hmac_fallback");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    .join(",")}}`;
}

export async function hashActionArgs(args: Record<string, unknown>): Promise<string> {
  const data = new TextEncoder().encode(stableStringify(args));
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const encA = new TextEncoder().encode(a);
  const encB = new TextEncoder().encode(b);
  const maxLen = Math.max(encA.length, encB.length);
  let diff = encA.length ^ encB.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (encA[i] ?? 0) ^ (encB[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Builds an HMAC-SHA256 `createRequestStateCodec` bound strictly to:
 * - `caller.orgId` (prevents cross-company replay)
 * - `caller.userId` (prevents same-company user replay)
 * - `ctx.mcpReq.method` (prevents cross-method replay)
 * - `ctx.http?.authInfo?.clientId` (binds to client app when HTTP authInfo exists)
 * Plus `toolName` and `argsDigest` inside the sealed payload.
 */
export function createBoundConfirmationCodec(
  env: Partial<Pick<Env, "REQUEST_STATE_HMAC_SECRET" | "BETTER_AUTH_SECRET">>,
  caller: Pick<TenantContext, "orgId" | "userId">,
) {
  return createRequestStateCodec<SealedConfirmationPayload>({
    key: resolveCodecSecret(env),
    ttlSeconds: CONFIRMATION_TTL_SECONDS,
    bind: (ctx: ServerContext) =>
      `${caller.orgId}\0${caller.userId}\0${ctx.mcpReq.method}\0${ctx.http?.authInfo?.clientId ?? ""}`,
  });
}

export interface DestructiveConfirmOptions {
  env: Partial<Pick<Env, "REQUEST_STATE_HMAC_SECRET" | "BETTER_AUTH_SECRET">>;
  caller: Pick<TenantContext, "orgId" | "userId">;
  ctx: ServerContext;
  supportsElicitation: boolean;
  toolName: string;
  actionArgs: Record<string, unknown>;
  expectedPhrase: string;
  summary: string;
  confirmationToken?: string;
  confirmationPhrase?: string;
}

export type DestructiveConfirmOutcome =
  | { confirmed: true }
  | {
      confirmed: false;
      response:
        | ReturnType<typeof inputRequired>
        | {
            structuredContent: Record<string, unknown>;
            content: Array<{ type: "text"; text: string }>;
          };
    };

const elicitConfirmSchema = z.object({
  confirmPhrase: z
    .string()
    .min(1)
    .max(128)
    .describe("Exact confirmation phrase requested by the action."),
});

/**
 * Enforces explicit destructive confirmation using MCP SDK v2 `inputRequired` +
 * `createRequestStateCodec` when the client declares elicitation capability,
 * and falls back cleanly to a two-call sealed `confirmationToken` + phrase
 * flow for clients without elicitation. Refuses any missing, tampered, expired,
 * cross-company, cross-user, or modified-argument confirmation.
 */
export async function enforceDestructiveConfirmation(
  opts: DestructiveConfirmOptions,
): Promise<DestructiveConfirmOutcome> {
  const codec = createBoundConfirmationCodec(opts.env, opts.caller);
  const argsDigest = await hashActionArgs(opts.actionArgs);

  // Path A: 2026-07-28 MRTR Elicitation flow (`requestState` verified by McpServer seam)
  const mrtrState = opts.ctx.mcpReq.requestState<SealedConfirmationPayload>();
  if (mrtrState !== undefined) {
    if (
      mrtrState.orgId !== opts.caller.orgId ||
      mrtrState.userId !== opts.caller.userId ||
      mrtrState.toolName !== opts.toolName ||
      mrtrState.argsDigest !== argsDigest
    ) {
      throw new DomainValidationError(
        "Confirmation rejected: sealed requestState does not match this company, user, tool, or arguments.",
      );
    }

    const elicited = acceptedContent(
      opts.ctx.mcpReq.inputResponses,
      "confirm",
      elicitConfirmSchema,
    );
    if (!elicited) {
      throw new DomainValidationError(
        "Confirmation was declined or missing from elicitation response.",
      );
    }
    if (!constantTimeStringEqual(elicited.confirmPhrase.trim(), opts.expectedPhrase)) {
      throw new DomainValidationError(
        `Confirmation phrase mismatch. Type exact phrase '${opts.expectedPhrase}' to confirm.`,
      );
    }
    return { confirmed: true };
  }

  // Path B: Two-call sealed token fallback for clients without MRTR elicitation
  if (opts.confirmationToken !== undefined || opts.confirmationPhrase !== undefined) {
    if (!opts.confirmationToken || !opts.confirmationPhrase) {
      throw new DomainValidationError(
        "Both `confirmationToken` and `confirmationPhrase` are required to confirm.",
      );
    }
    let verified: SealedConfirmationPayload;
    try {
      verified = await codec.verify(opts.confirmationToken, opts.ctx);
    } catch (err) {
      const code = err instanceof Error ? err.message : "invalid";
      throw new DomainValidationError(
        `Confirmation token rejected (${code}). Request a fresh confirmation first.`,
      );
    }

    if (
      verified.orgId !== opts.caller.orgId ||
      verified.userId !== opts.caller.userId ||
      verified.toolName !== opts.toolName ||
      verified.argsDigest !== argsDigest
    ) {
      throw new DomainValidationError(
        "Confirmation token does not match this company, user, tool, or exact arguments.",
      );
    }

    if (
      !constantTimeStringEqual(
        opts.confirmationPhrase.trim(),
        verified.expectedPhrase,
      )
    ) {
      throw new DomainValidationError(
        `Confirmation phrase mismatch. Type exact phrase '${opts.expectedPhrase}' to confirm.`,
      );
    }

    return { confirmed: true };
  }

  // First attempt without confirmation: mint bound HMAC-SHA256 state
  const sealedState = await codec.mint(
    {
      orgId: opts.caller.orgId,
      userId: opts.caller.userId,
      toolName: opts.toolName,
      argsDigest,
      expectedPhrase: opts.expectedPhrase,
    },
    opts.ctx,
  );

  if (opts.supportsElicitation) {
    return {
      confirmed: false,
      response: inputRequired({
        requestState: sealedState,
        inputRequests: {
          confirm: inputRequired.elicit({
            message: `${opts.summary} Type "${opts.expectedPhrase}" to confirm (expires in ${CONFIRMATION_TTL_SECONDS}s). Never enter passwords, tokens, or payment details.`,
            requestedSchema: elicitConfirmSchema,
          }),
        },
      }),
    };
  }

  return {
    confirmed: false,
    response: {
      structuredContent: {
        orgId: opts.caller.orgId,
        status: "confirmation_required",
        toolName: opts.toolName,
        summary: opts.summary,
        requiredPhrase: opts.expectedPhrase,
        confirmationToken: sealedState,
        expiresInSeconds: CONFIRMATION_TTL_SECONDS,
      },
      content: [
        {
          type: "text" as const,
          text: [
            `Confirmation required before running \`${opts.toolName}\`:`,
            opts.summary,
            `Ask the user to explicitly approve and type exact phrase: ${opts.expectedPhrase}`,
            `Then re-call \`${opts.toolName}\` with the exact same arguments plus \`confirmationPhrase: "${opts.expectedPhrase}"\` and \`confirmationToken: "${sealedState}"\` (valid for ${CONFIRMATION_TTL_SECONDS}s; bound to this user, company, and exact arguments).`,
          ].join("\n"),
        },
      ],
    },
  };
}
