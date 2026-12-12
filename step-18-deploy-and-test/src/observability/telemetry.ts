import type { McpServer } from "@modelcontextprotocol/server";
import { redactSecrets } from "../security/secrets.js";
import type { TenantContext } from "../tenant/context.js";

export type SpanKind = "http" | "tool" | "db" | "queue" | "workflow";

export interface StructuredTelemetryRecord {
  timestamp: string;
  traceId: string;
  spanId: string;
  spanName: string;
  kind: SpanKind;
  orgId: string;
  userId: string;
  tool?: string;
  durationMs: number;
  outcome: "ok" | "tool_error" | "error";
  errorType?: string;
  attributes?: Record<string, string | number | boolean | null>;
}

export type TelemetrySink = (record: StructuredTelemetryRecord) => void;

let activeTestSink: TelemetrySink | undefined;

/**
 * Allows Vitest integration tests to capture emitted structured logs while still
 * writing standard JSON lines to stdout for Workers Logs.
 */
export function setTelemetryTestSink(sink: TelemetrySink | undefined): void {
  activeTestSink = sink;
}

function defaultEmit(record: StructuredTelemetryRecord): void {
  const safeRecord: StructuredTelemetryRecord = {
    ...record,
    ...(record.errorType ? { errorType: redactSecrets(record.errorType) } : {}),
  };
  activeTestSink?.(safeRecord);
  console.log(JSON.stringify(safeRecord));
}

export function newSpanId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

/**
 * Traces an async boundary (`db`, `queue`, `workflow`, `http`, or `tool`),
 * recording timing and structured JSON metadata without logging secrets or PII.
 */
export async function withSpan<T>(
  spanName: string,
  kind: SpanKind,
  ctx: Pick<TenantContext, "orgId" | "userId"> & {
    traceId?: string;
    tool?: string;
    attributes?: Record<string, string | number | boolean | null>;
  },
  fn: () => Promise<T>,
  sink: TelemetrySink = defaultEmit,
): Promise<T> {
  const started = Date.now();
  const traceId = ctx.traceId ?? crypto.randomUUID().replace(/-/g, "");
  const spanId = newSpanId();

  try {
    const out = await fn();
    sink({
      timestamp: new Date().toISOString(),
      traceId,
      spanId,
      spanName,
      kind,
      orgId: ctx.orgId,
      userId: ctx.userId,
      ...(ctx.tool ? { tool: ctx.tool } : {}),
      durationMs: Math.max(0, Date.now() - started),
      outcome: "ok",
      ...(ctx.attributes ? { attributes: ctx.attributes } : {}),
    });
    return out;
  } catch (err) {
    const errorType = err instanceof Error ? err.name : "UnknownError";
    sink({
      timestamp: new Date().toISOString(),
      traceId,
      spanId,
      spanName,
      kind,
      orgId: ctx.orgId,
      userId: ctx.userId,
      ...(ctx.tool ? { tool: ctx.tool } : {}),
      durationMs: Math.max(0, Date.now() - started),
      outcome: "error",
      errorType,
      ...(ctx.attributes ? { attributes: ctx.attributes } : {}),
    });
    throw err;
  }
}

/**
 * Instruments `server.registerTool` so every registered MCP tool emits one
 * structured JSON log + span (`tool`, `userId`, `orgId`, `durationMs`, `outcome`,
 * `errorType`) without modifying every tool handler individually.
 */
export function instrumentServerTools(
  server: McpServer,
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">,
  sink: TelemetrySink = defaultEmit,
): void {
  const origRegisterTool = server.registerTool.bind(server);

  server.registerTool = ((
    name: string,
    config: Parameters<McpServer["registerTool"]>[1],
    cb: (...args: unknown[]) => Promise<unknown>,
  ) => {
    const wrappedCb = async (...cbArgs: unknown[]) => {
      const started = Date.now();
      const spanId = newSpanId();
      try {
        const res = (await cb(...cbArgs)) as
          | { isError?: boolean }
          | undefined;
        const isToolError = Boolean(res && typeof res === "object" && res.isError);
        sink({
          timestamp: new Date().toISOString(),
          traceId: ctx.requestId,
          spanId,
          spanName: `tool.${name}`,
          kind: "tool",
          orgId: ctx.orgId,
          userId: ctx.userId,
          tool: name,
          durationMs: Math.max(0, Date.now() - started),
          outcome: isToolError ? "tool_error" : "ok",
          ...(isToolError ? { errorType: "ToolErrorResult" } : {}),
        });
        return res;
      } catch (err) {
        const errorType = err instanceof Error ? err.name : "UnknownError";
        sink({
          timestamp: new Date().toISOString(),
          traceId: ctx.requestId,
          spanId,
          spanName: `tool.${name}`,
          kind: "tool",
          orgId: ctx.orgId,
          userId: ctx.userId,
          tool: name,
          durationMs: Math.max(0, Date.now() - started),
          outcome: "error",
          errorType,
        });
        throw err;
      }
    };

    return (origRegisterTool as (...a: unknown[]) => unknown)(
      name,
      config,
      wrappedCb,
    );
  }) as McpServer["registerTool"];
}
