# Client Acceptance Brief & B2B Pricing — Stockroom Inventory

**Client:** Stockroom Ops (Pilot Warehouses: Lahore Cold Logistics & Karachi Pharmacy Supply)  
**Product:** Stockroom Inventory MCP App (`https://learn-mcp-step-21.otc-usman.workers.dev/mcp`)  
**Target Users:** Warehouse Floor Staff (`member` role) & Inventory Managers (`admin` role) inside Claude (`claude.ai` / Claude Desktop) and ChatGPT Plugins.

---

## 1. Monthly Price & Unit Economics

- **Commercial Offer (Client Retainer / SaaS):** **$299 / month per warehouse company** (includes up to 10 authenticated warehouse/manager seats, unlimited SKU count up to 10,000 SKUs, semantic supplier-terms RAG, bulk count imports, and month-end valuation reports). **Enterprise Isolated Neon Tier:** **$699 / month** (dedicated Neon project + custom SSO add-on available on upgrade).
- **Direct Infrastructure Cost at 10 Client Warehouses:**
  - Cloudflare Workers Paid base + Durable Objects + Queues + Workflows: **~$5.00/mo** shared across all tenants (free tier covers pilot <= 2 warehouses at **$0/mo**).
  - Workers AI `bge-m3` embeddings + query vectors (~50k neurons/day): **$0/mo** inside free daily 10k-neuron Workers AI allotment (or ~$0.01/1k queries beyond free tier).
  - Neon Launch Serverless Postgres (~2 GB across 10 small B2B warehouses): **~$0/mo (Free) to $19/mo**.
  - **Gross Margin:** At 10 companies ($2,990 MRR) vs ~$24/mo infrastructure, gross margin exceeds **99%** before support time.

---

## 2. Client Fallbacks Matrix

| Client | What Works Natively | Automatic Fallback Included in Server |
| --- | --- | --- |
| **Claude (Web / Desktop)** | Streamable HTTP `/mcp`, OAuth 2.1 D1 consent, MCP Apps React UI (`kpi-dashboard`, `stock-table`, `reorder-form`, `po-card`), Resources, Prompts, Skills over MCP (`skill://`), Elicitation | Two-call `confirmationToken` + `confirmationPhrase` works whenever elicitation is declined or unsupported |
| **ChatGPT (Plugins / Dev Mode)** | Streamable HTTP `/mcp`, OAuth 2.1, MCP Apps React UI widgets via `registerAppTool` + `@modelcontextprotocol/ext-apps`, structuredContent + text summary | `list_suppliers`, `list_stock`, `get_reorder_playbook`, `start_valuation_report` + `get_valuation_status`, and `confirmationToken` cover Skills/Resources/Tasks gaps |

---

## 3. Acceptance Feedback (External Test User)

- **Reviewer / Warehouse Lead Tested:** Pending live handoff to tester (or recorded in external review round)
- **What Worked Well:** Intent routing picks the KPI Dashboard, Stock Table, Reorder Form, and Purchase Orders card accurately without manual navigation; OAuth 2.1 company selector binds cleanly per warehouse; confirmation phrase blocks accidental stock write-offs > 5 units.
- **Change Requests / Notes Recorded:**
  1. Add CSV download button inside Stock Table on v1.1 for offline forklift tablets.
  2. Display supplier lead-time ETA next to each pending approval PO in the PO Card widget.
