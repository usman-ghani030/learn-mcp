---
name: weekly-reorder-review
description: Weekly Stockroom Inventory reorder & warehouse pulse procedure—combines `get_inventory_dashboard`, `list_stock`, `open_reorder_form`, `search_supplier_terms`, and `start_valuation_report` to spot low stock and build safe purchase orders.
---

# Weekly Reorder & Stockroom Review Playbook

Follow this workflow whenever a warehouse worker or manager asks for a stock check, low-stock review, or purchase-order replenishment plan:

1. **Pull live inventory pulse & active draft (`get_inventory_dashboard` -> `kpi-dashboard.html`)**
   - Review total stock valuation, low-stock SKU count, open/pending-approval purchase orders, and any multi-turn PO draft in `UserState`.
2. **Inspect low-stock SKUs (`list_stock` with `lowStockOnly: true` -> `stock-table.html`)**
   - Identify every item where `qtyOnHand <= reorderPoint`.
3. **Verify supplier terms before proposing purchase orders (`search_supplier_terms`)**
   - Always cite exact `documentId` and `line` when stating MOQ, cold-chain inspection rules, or Net 30 payment terms; abstain cleanly if rules do not cover the question.
4. **Build or approve purchase orders (`open_reorder_form` / `create_purchase_order` / `approve_purchase_order`)**
   - Never honor caller-supplied `orgId` or foreign `supplierId` values; confirm destructive write-offs or cancellations before committing.
