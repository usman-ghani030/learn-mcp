---
name: monthly-sales-review
description: Intent-driven Generative UI dashboard and monthly sales review playbook—maps user questions to approved composable MCP Apps widgets (`kpi-card`, `sales-chart`, `orders-table`, `order-form`, `task-status`), Neon analytics, UserState drafts, Queues, Workflows, and semantic policy checks.
---

# Intent-Driven Dashboard & Sales Review Playbook

Stockroom managers ask in plain language instead of navigating menus. Choose the right approved widget(s) and tools from this intent map:

## Intent-to-Widget & Tool Mapping Matrix

| User Intent | Primary Tool(s) | Widget Rendered (`ui://`) | Key Data Sources |
| --- | --- | --- | --- |
| "How did we do last quarter / overall pulse?" | `get_dashboard_overview` | `kpi-card.html` | Neon KPIs + DO Draft + Queues + Reports |
| "Show my active draft and pending CSV imports" | `get_dashboard_overview`, `view_draft` | `kpi-card.html` | UserState DO + Neon `imports` |
| "Plot revenue trend by month / product / customer" | `get_sales_summary` | `sales-chart.html` | Neon aggregated sales buckets |
| "Show pending / recent orders or find a customer's orders" | `list_orders` | `orders-table.html` | Neon paginated `orders` |
| "I want to place a new order / open the order form" | `open_order_form` | `order-form.html` | Neon active customers + products |
| "Generate an annual sales report / check progress" | `generate_sales_report` / `get_report_status` | `task-status.html` | Cloudflare Workflow + MCP Tasks |
| "Compare customer concentration and draft a review" | `get_dashboard_overview` + `get_sales_summary` | `kpi-card` + `sales-chart` | Neon + DO (composed multi-widget turn) |
| "Cancel an order or wipe pending draft items" | `cancel_order` / `clear_draft` | Text confirmation + table | HMAC-sealed elicitation / 2-call gate |
| "Check return deadlines or bulk discount policy" | `search_sales_policy` | Cited text (`documentId` + line) | Neon `pgvector` + Workers AI `bge-m3` |
| "Ask a custom SQL slice (unconverted customers, price drift)" | `answer_business_question` | Structured JSON summary | Neon allowlisted read queries |

## Composing Clean, Safe Screens

1. **Tenant identity comes strictly from the verified OAuth token (`caller.orgId`)**: never honor an arbitrary company ID passed inside a prompt or widget callback.
2. **Pre-aggregate before sending to the UI**: prefer `get_dashboard_overview` and `get_sales_summary` over dumping raw line items when answering executive or chart questions.
3. **Never render unescaped HTML**: every widget renders untrusted product, customer, and policy strings strictly as React JSX text nodes.
4. **Stay grounded in tool outputs**: cite exact numbers, dates, and `documentId`/line citations returned by tools; abstain cleanly when data is missing.
5. **Follow `references/CHECKLIST.md`** when delivering a structured executive review.
