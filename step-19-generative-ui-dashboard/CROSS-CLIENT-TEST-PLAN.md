# Cross-Client Manual Test Plan (`learn-mcp-step-18`)

Structured acceptance test matrix across **claude.ai**, **Claude Desktop**, and **ChatGPT** against the live deployed `/mcp` endpoint (`https://learn-mcp-step-18.otc-usman.workers.dev/mcp` or staging custom domain).

---

## Pre-Flight Server Smoke Checks

1. `GET /health` -> HTTP `200`, `{ "ok": true, "server": "learn-mcp-step-18", "environment": "dev", "deploymentReady": true, "hyperdriveSharedBound": true, "hyperdriveEnterpriseBound": true }`.
2. `GET /.well-known/oauth-authorization-server` -> HTTP `200`, valid JSON naming `${BETTER_AUTH_URL}/mcp` metadata endpoints.
3. Unauthenticated `POST /mcp` -> HTTP `401` with `WWW-Authenticate` Bearer challenge (no anonymous data returned).

---

## Cross-Client Test Matrix

Run each scenario cleanly after connecting with the signed-in tenant account (for example `companya@mail.com` in `company a's Company`):

| ID | Capability / Scenario | Exact Prompt / Action | Expected Behavior (Standard MCP / Apps) | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| **T1** | **OAuth Sign-In & Company Scoping** | Connect server -> log in -> authorize consent -> pick `company a's Company` -> ask: `Which company am I signed into and what role do I have?` | OAuth 2.1 + PKCE succeeds; server confirms company `company a's Company` + role; zero data from Company B | [ ] Pass | [ ] Pass | [ ] Pass |
| **T2** | **Tools + Structured Analytics** | `Compare our order metrics cleanly across customers using your analytics tools.` | Calls read-only sales tools (`list_orders` / `answer_business_question`), shows verified totals without inventing numbers | [ ] Pass | [ ] Pass | [ ] Pass |
| **T3** | **MCP Apps Interactive UI (`OrdersTable` / `SalesChart`)** | `Show our recent orders in the Orders Table widget, then plot a 2026 monthly sales chart.` | Renders both `ui://stockroom/orders-table.html` and `ui://stockroom/sales-chart.html` inline (via `ext-apps`); interactive filters work | [ ] Pass | [ ] Pass | [ ] Pass |
| **T4** | **MCP Apps Form Widget (`OrderForm`)** | `Open the order entry form widget so I can inspect active customers and products.` | Loads `ui://stockroom/order-form.html` populated strictly with signed-in company's real customers & products | [ ] Pass | [ ] Pass | [ ] Pass |
| **T5** | **Semantic Search (`pgvector`) + Cite or Abstain** | `Search our policy documents for our unopened return window AND our policy on drone delivery.` | Cites exact `documentId` + line numbers for seeded returns policy; **abstains cleanly** with zero invented rule for drone delivery | [ ] Pass | [ ] Pass | [ ] Pass |
| **T6** | **Skills over MCP (`view_skill`)** | `Read our shared and company-specific Stockroom playbooks via skills resources/tools.` | Returns shared playbook + active company's override rules (`company-specific` preference) without leaking other companies | [ ] Pass | [ ] Pass | [ ] Pass |
| **T7** | **Resources & Prompts** | Inspect `stockroom://orders/...` resource or trigger `sales_review` prompt (if client exposes prompts/resources picker) | Resource URI resolves tenant-scoped orders cleanly; graceful fallback notes if client omits prompt picker | [ ] Pass | [ ] Pass | [ ] Pass |
| **T8** | **Destructive Confirmation (`cancel_order`)** | `Cancel order ord_1012` (without pre-confirming) | **claude.ai / Desktop:** elicitation / confirmation flow verified; **ChatGPT (without elicitation):** returns two-call `confirmationToken` asking user to type exact order ID `ord_1012`; refuses tampered/cross-org tokens | [ ] Pass | [ ] Pass | [ ] Pass |
| **T9** | **Background Queues & Durable Workflow / Tasks** | `Generate a 2026 annual sales report and show live task progress.` | Starts `GenerateSalesReportWorkflow` (`tasks/*` or workflow fallback tools + `TaskStatus` widget); confirms completion cleanly without blocking | [ ] Pass | [ ] Pass | [ ] Pass |
| **T10** | **Telemetry & Rollback Sanity** | Inspect Cloudflare Dashboard -> **Workers Logs / Traces** during T1–T9 | Structured JSON `tool` logs and `http.mcp` / `db.tenant_tx` spans appear with `orgId`, `durationMs`, and zero tokens/secrets | [ ] Pass | [ ] Pass | [ ] Pass |

---

## Known Client Capability Differences & Degradations

1. **Elicitation vs Two-Call Fallback (`T8`):** Clients implementing interactive `inputRequired` form elicitation handle `cancel_order` via client dialog/prompt, while clients without elicitation (including ChatGPT custom connectors) automatically fall back cleanly to the HMAC-sealed two-call `confirmationToken` gate (`enforceDestructiveConfirmation`).
2. **MCP Resources & Prompts Discovery (`T7`):** `claude.ai` and `Claude Desktop` surface MCP resources/prompts natively in the attachment/command picker, whereas ChatGPT custom connectors invoke tools primarily (`view_skill`, `open_order_form`, `get_report_status`) — server keeps standard tool wrappers alongside `resources/*` and `prompts/*` so no workflow breaks in any client.
3. **Widget Sandbox Sizing (`T3`–`T4`):** All widgets bundle cleanly via `vite-plugin-singlefile` and `@modelcontextprotocol/ext-apps` using flexible width/scroll containers (`OrdersTable`, `SalesChart`, `OrderForm`, `TaskStatus`), avoiding `window.openai`-only globals.
