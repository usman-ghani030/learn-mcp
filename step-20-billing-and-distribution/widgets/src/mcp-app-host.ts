import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import { useCallback, useEffect, useRef, useState } from "react";

interface ToolCallOutput {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

function applyThemeContext(ctx: McpUiHostContext | undefined) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.classList.toggle("dark", ctx.theme === "dark");
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
  if (ctx.safeAreaInsets) {
    const { top, right, bottom, left } = ctx.safeAreaInsets;
    document.body.style.padding = `${Math.max(12, top)}px ${Math.max(12, right)}px ${Math.max(12, bottom)}px ${Math.max(12, left)}px`;
  }
}

export function extractResultPayload<T>(result: ToolCallOutput): T | null {
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as T;
  }
  const text = result.content?.find((c) => c.type === "text")?.text;
  if (text) {
    try {
      return JSON.parse(text) as T;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Shared React hook connecting a widget iframe to the MCP Apps host via `@modelcontextprotocol/ext-apps`.
 */
export function useMcpAppWidget<TResult>(widgetName: string) {
  const appRef = useRef<App | null>(null);
  const [data, setData] = useState<TResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    // Support standalone preview mode via `?payload=<json>` when opened directly in browser
    const previewParam = new URLSearchParams(window.location.search).get("payload");
    if (previewParam && window.parent === window) {
      try {
        setData(JSON.parse(previewParam) as TResult);
        setConnected(true);
        return;
      } catch {
        setError("Invalid preview JSON payload.");
      }
    }

    const app = new App(
      { name: widgetName, version: "1.0.0" },
      {},
      { autoResize: true },
    );
    appRef.current = app;

    app.ontoolresult = (result) => {
      if (result.isError) {
        const msg =
          result.content?.find((c) => c.type === "text")?.text ??
          "Tool returned an error.";
        setError(msg);
        return;
      }
      const parsed = extractResultPayload<TResult>(result);
      if (parsed) {
        setError(null);
        setData(parsed);
      }
    };

    app.ontoolcancelled = (params) => {
      setBusy(false);
      if (params.reason) {
        setError(`Cancelled: ${params.reason}`);
      }
    };

    app.onhostcontextchanged = (ctx) => {
      applyThemeContext(ctx);
    };

    let cancelled = false;
    (async () => {
      try {
        await app.connect();
        if (cancelled) return;
        applyThemeContext(app.getHostContext());
        setConnected(true);
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : "Failed to connect to MCP host.",
          );
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [widgetName]);

  const callTool = useCallback(
    async <TOut = TResult>(
      name: string,
      args: Record<string, unknown>,
    ): Promise<TOut | null> => {
      const app = appRef.current;
      if (!app) return null;
      setBusy(true);
      setError(null);
      try {
        const res = await app.callServerTool({ name, arguments: args });
        if (res.isError) {
          const msg =
            res.content?.find((c) => c.type === "text")?.text ??
            `Tool ${name} failed.`;
          setError(msg);
          return null;
        }
        const parsed = extractResultPayload<TOut>(res);
        return parsed;
      } catch (err) {
        setError(err instanceof Error ? err.message : "Tool call failed.");
        return null;
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const sendMessage = useCallback(async (text: string) => {
    const app = appRef.current;
    if (!app) return;
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
    });
  }, []);

  const updateModelContext = useCallback(async (text: string) => {
    const app = appRef.current;
    if (!app) return;
    await app.updateModelContext({
      content: [{ type: "text", text }],
    });
  }, []);

  const openLink = useCallback(async (url: string) => {
    const app = appRef.current;
    if (app && typeof (app as { openLink?: (arg: { url: string }) => Promise<unknown> }).openLink === "function") {
      await (app as { openLink: (arg: { url: string }) => Promise<unknown> }).openLink({ url });
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  }, []);

  return {
    data,
    setData,
    busy,
    error,
    setError,
    connected,
    callTool,
    sendMessage,
    updateModelContext,
    openLink,
  };
}
