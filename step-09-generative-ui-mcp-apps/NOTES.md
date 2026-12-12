https://learn-mcp-step-09.otc-usman.workers.dev/mcp

# Step 09: Generative UI with MCP Apps (React Widgets)

- **Worker name:** `learn-mcp-step-09`
- **Hosted URL:** https://learn-mcp-step-09.otc-usman.workers.dev
- **Health endpoint:** https://learn-mcp-step-09.otc-usman.workers.dev/health
- **MCP endpoint:** https://learn-mcp-step-09.otc-usman.workers.dev/mcp
- **Auth DB (D1):** `learn-mcp-step-09-auth` (`a6901b6f-bdd2-42a1-9ebc-d659e6622902`)
- **KV Cache (`TENANT_SETTINGS`):** `9893b1268b7e413bb530a44765db6582` (`learn-mcp-step-09-settings`)

---

## 1. Architecture & Registered MCP App Widgets

Every interactive UI screen uses standard **React 19** + **`@modelcontextprotocol/ext-apps`** (zero client-specific `window.openai` calls), compiled into self-contained single-file HTML bundles via **Vite + `vite-plugin-singlefile`** ([widgets/build-widgets.ts](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-09-generative-ui-mcp-apps/widgets/build-widgets.ts)) -> [src/widgets/bundles.ts](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-09-generative-ui-mcp-apps/src/widgets/bundles.ts) and served with `mimeType: "text/html;profile=mcp-app"` and strict zero-external-domain CSP (`connectDomains: [], resourceDomains: []`).

| Tool | UI Resource URI | Purpose & Bidirectional Behavior |
| --- | --- | --- |
| `list_orders` | `ui://stockroom/orders-table.html` | Interactive **Orders Table** with status dropdown, quick text filter, cursor pagination (**Load next page** via `app.callServerTool`), and **Inspect** (`app.sendMessage`). |
| `get_sales_summary` | `ui://stockroom/sales-chart.html` | Interactive SVG **Sales Chart** with KPI cards and **By month / By product / By customer** dimension pills (`app.callServerTool`). |
| `open_order_form` & `create_order` | `ui://stockroom/order-form.html` | Interactive **Order Entry Form** pre-populated with active company customers/products inside `routeForTenant`, submitting directly via `app.callServerTool("create_order")` and displaying a confirmed receipt card (`app.updateModelContext`). |

Every tool also keeps complete `content` text + `structuredContent` behind every screen so clients without UI support degrade cleanly, and every user-supplied value renders as React text (no `innerHTML`) for XSS protection.

---

## 2. Portability Notes (Claude vs. ChatGPT)

- Both `claude.ai` / Claude Desktop and ChatGPT support `_meta.ui.resourceUri` normalized by `@modelcontextprotocol/ext-apps/server` (`registerAppTool` + `registerAppResource`).
- Theme variables (`applyDocumentTheme`, `applyHostStyleVariables`, `applyHostFonts`) and `safeAreaInsets` automatically sync light/dark mode across hosts via `app.getHostContext()` and `app.onhostcontextchanged`.
- Test widgets locally in any browser using `/widget-preview/orders-table`, `/widget-preview/sales-chart`, or `/widget-preview/order-form`.

---

## 3. Verification Evidence, Practice & Reflection

- **Deployed endpoint:** `https://learn-mcp-step-09.otc-usman.workers.dev/mcp` (D1 `learn-mcp-step-09-auth`, KV `TENANT_SETTINGS`, Vitest `2 passed (2)`).
- **Claude ([claude.png](claude.png), [claude-2.png](claude-2.png))**: Connected `Otc-usman MCP` classifying `create_order`, `get_sales_summary`, `list_orders`, and `open_order_form` under **Interactive tools** (`_meta.ui.resourceUri`), and rendered the live **Orders Table** widget in dark mode for `company a's Company` (`12 shown ($6,319.00)`) with live status badges, search filter, status dropdown, and `Inspect` action buttons.
- **ChatGPT ([chatgpt.png](chatgpt.png), [chatgpt-2.png](chatgpt-2.png))**: Connected `step-09` as `companya@email.com` (`https://learn-mcp-step-09.otc-usman.workers.dev/mcp`) and plotted the live monthly revenue chart (`6,319.00` across `12` orders and `224` units).

<!-- Practice answers (fill before checking README answers):
Practice: 1 ?, 2 ?, ...
-->

- **What I learned:** Bundling self-contained React widgets with `vite-plugin-singlefile` and `@modelcontextprotocol/ext-apps` lets the exact same `ui://` resources and `_meta.ui.resourceUri` tools render tables, SVG charts, and interactive forms inside Claude and ChatGPT sandboxes while preserving full text fallbacks and strict tenant isolation.
- **What was hard and how I got past it:** Workers isolates have no filesystem for `readFileSync`, and host iframe CSP blocks external scripts; emitting generated HTML string constants into `src/widgets/bundles.ts` during `npm run build:widgets` let TypeScript, Vitest (`workerd`), and Wrangler bundle every widget cleanly.
- **What I will learn next on my own:** Exposing reusable shared and company-specific Markdown instruction packages via `@modelcontextprotocol/server/ext/skills` with `cacheScope: "private"` in Step 10.
