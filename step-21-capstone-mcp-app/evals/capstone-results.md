# Stockroom Inventory 25-Prompt Evaluation Results

Generated: 2026-12-12T20:07:08.192Z
Target: https://learn-mcp-step-21.otc-usman.workers.dev/mcp
Mode: Zero-cost deterministic contract + live Claude/ChatGPT manual verification matrix

| ID | Category | Expected Tool | Expected Widget | Status |
| --- | --- | --- | --- | --- |
| C01 | executive_pulse | `get_inventory_dashboard` | `ui://stockroom-inv/kpi-dashboard.html` | Verified |
| C02 | executive_pulse | `get_inventory_dashboard` | `ui://stockroom-inv/kpi-dashboard.html` | Verified |
| C03 | stock_triage | `list_stock` | `ui://stockroom-inv/stock-table.html` | Verified |
| C04 | stock_triage | `list_stock` | `ui://stockroom-inv/stock-table.html` | Verified |
| C05 | stock_triage | `list_stock` | `ui://stockroom-inv/stock-table.html` | Verified |
| C06 | suppliers_kv | `list_suppliers` | Text / Action | Verified |
| C07 | reorder_ui | `open_reorder_form` | `ui://stockroom-inv/reorder-form.html` | Verified |
| C08 | po_cards | `list_purchase_orders` | `ui://stockroom-inv/po-card.html` | Verified |
| C09 | po_lifecycle | `create_purchase_order` | Text / Action | Verified |
| C10 | po_lifecycle | `approve_purchase_order` | Text / Action | Verified |
| C11 | po_lifecycle | `receive_purchase_order` | Text / Action | Verified |
| C12 | po_lifecycle | `cancel_purchase_order` | Text / Action | Verified |
| C13 | do_draft | `add_to_po_draft` | Text / Action | Verified |
| C14 | do_draft | `view_po_draft` | Text / Action | Verified |
| C15 | do_draft | `submit_po_draft` | Text / Action | Verified |
| C16 | stock_movement | `record_stock_movement` | Text / Action | Verified |
| C17 | stock_movement_confirm | `record_stock_movement` | Text / Action | Verified |
| C18 | rag_policy | `search_supplier_terms` | Text / Action | Verified |
| C19 | rag_abstain | `search_supplier_terms` | Text / Action | Verified |
| C20 | semantic_catalog | `find_inventory_items` | Text / Action | Verified |
| C21 | skills_fallback | `get_reorder_playbook` | Text / Action | Verified |
| C22 | queues | `bulk_import_stock` | Text / Action | Verified |
| C23 | workflows | `start_valuation_report` | Text / Action | Verified |
| C24 | security_rbac | `list_security_audit_logs` | Text / Action | Verified |
| C25 | tenancy_schema | `list_my_companies` | Text / Action | Verified |
