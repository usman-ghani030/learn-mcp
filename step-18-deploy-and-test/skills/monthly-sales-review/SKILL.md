---
name: monthly-sales-review
description: End-to-end procedure for running a Stockroom monthly sales review—combining `get_sales_summary`, `list_orders`, `search_sales_policy`, company settings/playbook, and MCP Apps widgets into a concise executive narrative.
---

# Monthly Sales Review Playbook

Follow this sequence whenever a user asks for a monthly sales review, performance recap, or executive pipeline brief:

1. **Check workspace defaults and targets**
   - Load `company-playbook` (if available) or call `get_company_settings` so currency and company-specific targets are accurate.
   - Never assume target numbers or discount caps from memory.

2. **Pull revenue trends & top drivers (visual chart)**
   - Call `get_sales_summary` with `groupBy: "month"` (renders the interactive Sales Chart widget).
   - Optionally call `get_sales_summary` with `groupBy: "product"` or `groupBy: "customer"` to explain concentration and standout growth.

3. **Review open & pending orders (interactive table)**
   - Call `list_orders` with `status: "pending"` (renders the Orders Table widget) to spot unconfirmed deals or slow fulfillment.

4. **Cross-check company rules before recommending discounts or terms**
   - Use `search_sales_policy` for any discount, return, or payment-term recommendation and cite the returned `documentId` and `line`.

5. **Deliver a concise narrative summary**
   - Keep numbers grounded strictly in tool outputs (`totals`, `buckets`).
   - See `references/CHECKLIST.md` for the output outline.
