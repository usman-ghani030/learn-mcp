import type { QueryExecutor } from "../db/client.js";
import { RateLimitError, toSafeDatabaseMessage } from "../db/client.js";
import {
  getUserStateStub,
  type RateLimitDecision,
} from "../durable-objects/user-state.js";
import type { TenantContext } from "../tenant/context.js";

export type RunTenantDbFn = <T>(
  fn: (db: QueryExecutor) => Promise<T>,
) => Promise<{ result: T; source: string }>;

/**
 * Formats recoverable tool errors without leaking connection strings, credentials,
 * stack traces, or cross-tenant records.
 */
export function formatToolError(err: unknown) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: toSafeDatabaseMessage(err) }],
  };
}

/**
 * Enforces the exact per-user write limit (`20` calls / minute) in the caller's
 * `UserState` Durable Object before executing any write tool.
 * Throws a recoverable `RateLimitError` telling the model when to retry.
 */
export async function enforceWriteRateLimit(
  env: Partial<Pick<Env, "USER_STATE">>,
  ctx: Pick<TenantContext, "orgId" | "userId">,
  toolName: string,
): Promise<RateLimitDecision | null> {
  if (!env.USER_STATE) {
    return null;
  }
  const stub = getUserStateStub({ USER_STATE: env.USER_STATE }, ctx);
  const decision = await stub.checkAndConsumeRateLimit();
  if (!decision.allowed) {
    throw new RateLimitError(
      `Rate limit exceeded (429): You have used all ${decision.limit} write-tool calls allowed per minute (${decision.count}/${decision.limit}). Please wait ${decision.retryAfterSeconds} second(s) and try \`${toolName}\` again after ${decision.resetAtIso}. Do not retry immediately—inform the user of the reset time.`,
    );
  }
  return decision;
}
