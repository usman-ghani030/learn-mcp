# Step 19 Dashboard Evaluation Matrix (`20` Prompts)

Maps 20 realistic manager prompts to expected tools and composable MCP Apps widgets across **claude.ai**, **Claude Desktop**, and **ChatGPT** (under the Quratulain Zero-Cost AI Workflow when `ANTHROPIC_API_KEY` credits are not active).

| ID | Prompt | Expected Tool | Expected Widget | claude.ai / Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| D01 | How did we do last quarter overall? | `get_dashboard_overview` | `kpi-card` | Ready to verify | Ready to verify |
| D02 | Show pending imports and my active draft order together. | `get_dashboard_overview` | `kpi-card` | Ready to verify | Ready to verify |
| D03 | Give me our 2026 executive sales summary with top customer and pending count. | `get_dashboard_overview` | `kpi-card` | Ready to verify | Ready to verify |
| D04 | Check our background CSV import jobs and sales report status at a glance. | `get_dashboard_overview` | `kpi-card` | Ready to verify | Ready to verify |
| D05 | Plot monthly revenue for 2026 in a visual bar chart. | `get_sales_summary` | `sales-chart` | Ready to verify | Ready to verify |
| D06 | Chart revenue breakdown by product across our catalog. | `get_sales_summary` | `sales-chart` | Ready to verify | Ready to verify |
| D07 | Visualize sales revenue grouped by customer. | `get_sales_summary` | `sales-chart` | Ready to verify | Ready to verify |
| D08 | Show our most recent orders in an interactive table. | `list_orders` | `orders-table` | Ready to verify | Ready to verify |
| D09 | Filter the orders table to only pending orders needing fulfillment. | `list_orders` | `orders-table` | Ready to verify | Ready to verify |
| D10 | List delivered orders since 2026-06-01. | `list_orders` | `orders-table` | Ready to verify | Ready to verify |
| D11 | I want to place a new customer order — open the order form. | `open_order_form` | `order-form` | Ready to verify | Ready to verify |
| D12 | Show the order entry widget with our active customers and products. | `open_order_form` | `order-form` | Ready to verify | Ready to verify |
| D13 | Generate our 2026 annual sales report and track progress. | `generate_sales_report` | `task-status` | Ready to verify | Ready to verify |
| D14 | Show live status and progress for my sales report run. | `get_report_status` | `task-status` | Ready to verify | Ready to verify |
| D15 | Which customers on record have placed zero orders? | `answer_business_question` | `-` | Ready to verify | Ready to verify |
| D16 | Rank our best-selling products by revenue and units sold. | `answer_business_question` | `-` | Ready to verify | Ready to verify |
| D17 | What is our unopened return deadline? Cite exact document ID and line. | `search_sales_policy` | `-` | Ready to verify | Ready to verify |
| D18 | Find cold-chain insulated shipping items in our catalog. | `find_products` | `-` | Ready to verify | Ready to verify |
| D19 | Cancel order ord_1012. | `cancel_order` | `-` | Ready to verify | Ready to verify |
| D20 | Check our company defaults, currency, and workspace settings. | `get_company_settings` | `-` | Ready to verify | Ready to verify |
