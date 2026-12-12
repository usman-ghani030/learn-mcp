# Cross-Client Verification Plan (`Stockroom Inventory`)

Run the connected connector (`https://learn-mcp-step-21.otc-usman.workers.dev/mcp`) in **both** Claude and ChatGPT after signing in with OAuth 2.1:

| Check | Expected Client Behavior | Expected Screen / Tool |
| --- | --- | --- |
| 1. Executive pulse | Renders compact KPI cards (total valuation, low-stock count, open POs, PO draft badge) | `get_inventory_dashboard` -> `ui://stockroom-inv/kpi-dashboard.html` |
| 2. Low-stock triage | Shows filtered warehouse table highlighting `lowStock: true` rows | `list_stock` (`lowStockOnly: true`) -> `ui://stockroom-inv/stock-table.html` |
| 3. Supplier reorder | Loads suppliers & SKUs cleanly into the form and creates a PO (`create_purchase_order`) | `open_reorder_form` -> `ui://stockroom-inv/reorder-form.html` |
| 4. PO approval workflow | Shows PO cards with `pending_approval` and approve/receive actions | `list_purchase_orders` -> `ui://stockroom-inv/po-card.html` |
| 5. Semantic supplier terms | Returns `documentId:line` citations on covered policy questions; sets `abstained: true` on off-policy questions | `search_supplier_terms` |
| 6. Write-off confirmation | Negative movement > 5 units prompts/requires sealed `confirmationToken` + SKU phrase before mutating DB | `record_stock_movement` |
| 7. Plain-tool Skill fallback | ChatGPT reads company reorder rules smoothly without requiring `skill://` resource loading | `get_reorder_playbook` |
