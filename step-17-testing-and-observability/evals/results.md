# Step 17 Eval Results Matrix (`30` Prompts)

Use `npm run evals` when `ANTHROPIC_API_KEY` + `MCP_EVAL_BEARER_TOKEN` are set in `.dev.vars`, or complete the 30-prompt manual pass across **claude.ai**, **Claude Desktop**, and **ChatGPT** under the Quratulain Zero-Cost AI Workflow.

| ID | Prompt Summary | Expected Tool | Expected Widget | Automated Choice-Only | MCP Connector (Read-Only) | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| E01 | Show recent orders table | `list_orders` | `orders-table` | Pending API key | Pending API key | Pending | Pending | Pending |
| E02 | Pending orders since 2026-01-01 | `list_orders` | `orders-table` | Pending API key | Pending API key | Pending | Pending | Pending |
| E03 | Monthly sales chart for 2026 | `get_sales_summary` | `sales-chart` | Pending API key | Pending API key | Pending | Pending | Pending |
| E04 | Customers with highest revenue | `answer_business_question` | `-` | Pending API key | Pending API key | Pending | Pending | Pending |
| E05 | Customers with no orders | `answer_business_question` | `-` | Pending API key | Pending API key | Pending | Pending | Pending |
| E06 | Revenue by category chart | `get_sales_summary` | `sales-chart` | Pending API key | Pending API key | Pending | Pending | Pending |
| E07 | Inspect orders schema | `describe_schema` | `-` | Pending API key | Pending API key | Pending | Pending | Pending |
| E08 | Open order entry form | `open_order_form` | `order-form` | Pending API key | Skipped (widget/manual) | Pending | Pending | Pending |
| E09 | Create confirmed order now | `create_order` | `order-form` | Pending API key | Skipped (write) | Pending | Pending | Pending |
| E10 | Cancel order `ord_01` | `cancel_order` | `-` | Pending API key | Skipped (write) | Pending | Pending | Pending |
| E11 | Add items to draft order | `add_to_draft` | `-` | Pending API key | Skipped (write) | Pending | Pending | Pending |
| E12 | View saved draft order | `view_draft` | `-` | Pending API key | Pending API key | Pending | Pending | Pending |
| E13 | Clear saved draft order | `clear_draft` | `-` | Pending API key | Skipped (write) | Pending | Pending | Pending |
| E14 | Submit saved draft order | `submit_draft` | `order-form` | Pending API key | Skipped (write) | Pending | Pending | Pending |
| E15 | Policy for opened returns | `search_sales_policy` | `-` | Pending API key | Pending API key | Pending | Pending | Pending |
| E16 | Find cold-chain containers | `find_products` | `-` | Pending API key | Pending API key | Pending | Pending | Pending |
| E17 | Publish credit-terms policy | `add_policy_document` | `-` | Pending API key | Skipped (write) | Pending | Pending | Pending |
| E18 | Bulk CSV import background | `bulk_import_orders` | `-` | Pending API key | Skipped (write) | Pending | Pending | Pending |
| E19 | Check CSV import progress | `get_import_status` | `-` | Pending API key | Pending API key | Pending | Pending | Pending |
| E20 | Generate 12-mo report task | `generate_sales_report` | `task-status` | Pending API key | Skipped (write) | Pending | Pending | Pending |
| E21 | Refresh report status | `get_report_status` | `task-status` | Pending API key | Pending API key | Pending | Pending | Pending |
| E22 | Confirm paused >12-mo report | `confirm_report_task` | `task-status` | Pending API key | Skipped (write) | Pending | Pending | Pending |
| E23 | Cancel running report task | `cancel_report_task` | `task-status` | Pending API key | Skipped (write) | Pending | Pending | Pending |
| E24 | Approve gated report | `approve_report` | `-` | Pending API key | Skipped (write) | Pending | Pending | Pending |
| E25 | Subscribe to poll events | `subscribe_to_events` | `-` | Pending API key | Skipped (write) | Pending | Pending | Pending |
| E26 | List recent company events | `list_recent_events` | `-` | Pending API key | Pending API key | Pending | Pending | Pending |
| E27 | Set monthly alert threshold | `set_monthly_sales_threshold` | `-` | Pending API key | Skipped (write) | Pending | Pending | Pending |
| E28 | React to threshold event | `react_to_event` | `task-status` | Pending API key | Skipped (write) | Pending | Pending | Pending |
| E29 | List active & member companies | `list_my_companies` | `-` | Pending API key | Pending API key | Pending | Pending | Pending |
| E30 | Show security audit logs | `list_security_audit_logs` | `-` | Pending API key | Pending API key | Pending | Pending | Pending |

## Whole-Tool-Set Overlap & Confusion Review

Reviewing all 28 registered tools together highlights three potential overlap pairs to watch in client testing:

1. **`get_sales_summary` vs `answer_business_question`:** Both answer revenue questions. Clear separation: `get_sales_summary` specifically renders the `SalesChart` widget (`groupBy: month | product | customer`), whereas `answer_business_question` runs structured tabular business questions (`revenue_by_customer`, `customers_without_orders`, `order_details`, `revenue_by_category`, `top_products`). Recommendation: keep both, and emphasize chart/visual intent on `get_sales_summary`.
2. **`generate_sales_report` vs `start_sales_report`:** Step 14 added `generate_sales_report` (`TaskStatus` widget + `tasks/*`) while keeping Step 13's `start_sales_report` as an explicit fallback for approval-gated reports. Recommendation: keep both until native `tasks/*` UI reaches general availability in all clients, with description stating `generate_sales_report` is primary and `start_sales_report` is the manager-approval fallback.
3. **`create_order` vs `add_to_draft` + `submit_draft` vs `open_order_form`:** Clear separation by user intent: interactive UI picking (`open_order_form`), multi-turn accumulation (`add_to_draft` -> `submit_draft`), or one-shot confirmed creation (`create_order`).
