import {
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  KPI_DASHBOARD_HTML,
  PO_CARD_HTML,
  REORDER_FORM_HTML,
  STOCK_TABLE_HTML,
} from "../widgets/bundles.js";

export const KPI_DASHBOARD_URI = "ui://stockroom-inv/kpi-dashboard.html";
export const STOCK_TABLE_URI = "ui://stockroom-inv/stock-table.html";
export const REORDER_FORM_URI = "ui://stockroom-inv/reorder-form.html";
export const PO_CARD_URI = "ui://stockroom-inv/po-card.html";

const STRICT_CSP = { connectDomains: [], resourceDomains: [] };

export function registerUiResources(server: McpServer) {
  const specs = [
    {
      name: "Stockroom Inventory KPI Dashboard",
      uri: KPI_DASHBOARD_URI,
      title: "Stockroom Inventory KPI Dashboard",
      description: "Executive warehouse valuation, low-stock alerts, open POs, and active DO draft.",
      html: KPI_DASHBOARD_HTML,
    },
    {
      name: "Stockroom Warehouse Stock Table",
      uri: STOCK_TABLE_URI,
      title: "Warehouse Stock Levels",
      description: "Interactive SKU table with low-stock filtering and one-click reorder drafting.",
      html: STOCK_TABLE_HTML,
    },
    {
      name: "Stockroom Reorder Form",
      uri: REORDER_FORM_URI,
      title: "Create Purchase Order",
      description: "Interactive supplier replenishment form.",
      html: REORDER_FORM_HTML,
    },
    {
      name: "Stockroom Purchase Orders Card",
      uri: PO_CARD_URI,
      title: "Purchase Orders & Approvals",
      description: "Interactive purchase order list with manager approval and receipt buttons.",
      html: PO_CARD_HTML,
    },
  ];

  for (const s of specs) {
    registerAppResource(
      server,
      s.name,
      s.uri,
      { title: s.title, description: s.description, mimeType: RESOURCE_MIME_TYPE },
      async () => ({
        contents: [
          {
            uri: s.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: s.html,
            _meta: { ui: { csp: STRICT_CSP, prefersBorder: true } },
          },
        ],
      }),
    );
  }
}
