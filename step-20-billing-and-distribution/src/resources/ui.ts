import {
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  KPI_CARD_HTML,
  ORDER_FORM_HTML,
  ORDERS_TABLE_HTML,
  PLAN_STATUS_HTML,
  SALES_CHART_HTML,
  TASK_STATUS_HTML,
} from "../widgets/bundles.js";

export const KPI_CARD_URI = "ui://stockroom/kpi-card.html";
export const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";
export const SALES_CHART_URI = "ui://stockroom/sales-chart.html";
export const ORDER_FORM_URI = "ui://stockroom/order-form.html";
export const TASK_STATUS_URI = "ui://stockroom/task-status.html";
export const PLAN_STATUS_URI = "ui://stockroom/plan-status.html";

const STRICT_WIDGET_CSP = {
  connectDomains: [],
  resourceDomains: [],
};

/**
 * Registers the three self-contained React MCP App UI bundles as `ui://` resources
 * using standard `@modelcontextprotocol/ext-apps/server` helpers so both Claude and ChatGPT render them cleanly.
 */
export function registerUiResources(server: McpServer) {
  registerAppResource(
    server,
    "Stockroom KPI Dashboard Widget",
    KPI_CARD_URI,
    {
      title: "Stockroom Executive KPI Dashboard",
      description:
        "Composable KPI grid and multi-source workspace pulse widget (Neon sales, DO active draft, Queue imports, Workflow report tasks).",
      mimeType: RESOURCE_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: KPI_CARD_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: KPI_CARD_HTML,
          _meta: {
            ui: {
              csp: STRICT_WIDGET_CSP,
              prefersBorder: true,
            },
          },
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Orders Table Widget",
    ORDERS_TABLE_URI,
    {
      title: "Stockroom Orders Table",
      description: "Interactive paginated Stockroom orders table widget.",
      mimeType: RESOURCE_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: ORDERS_TABLE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: ORDERS_TABLE_HTML,
          _meta: {
            ui: {
              csp: STRICT_WIDGET_CSP,
              prefersBorder: true,
            },
          },
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Sales Chart Widget",
    SALES_CHART_URI,
    {
      title: "Stockroom Sales Chart",
      description: "Interactive Stockroom revenue bar chart by month, product, or customer.",
      mimeType: RESOURCE_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: SALES_CHART_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: SALES_CHART_HTML,
          _meta: {
            ui: {
              csp: STRICT_WIDGET_CSP,
              prefersBorder: true,
            },
          },
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Order Form Widget",
    ORDER_FORM_URI,
    {
      title: "Stockroom Order Form",
      description: "Interactive Stockroom order entry form and receipt card.",
      mimeType: RESOURCE_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: ORDER_FORM_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: ORDER_FORM_HTML,
          _meta: {
            ui: {
              csp: STRICT_WIDGET_CSP,
              prefersBorder: true,
            },
          },
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Task Status Widget",
    TASK_STATUS_URI,
    {
      title: "Stockroom Task Status",
      description: "Interactive sales report task progress bar, confirmation prompt, and summary widget.",
      mimeType: RESOURCE_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: TASK_STATUS_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: TASK_STATUS_HTML,
          _meta: {
            ui: {
              csp: STRICT_WIDGET_CSP,
              prefersBorder: true,
            },
          },
        },
      ],
    }),
  );

  registerAppResource(
    server,
    "Stockroom Plan & Usage Widget",
    PLAN_STATUS_URI,
    {
      title: "Stockroom Plan & Usage",
      description:
        "Company subscription tier and monthly usage meter widget (no embedded card form).",
      mimeType: RESOURCE_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: PLAN_STATUS_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: PLAN_STATUS_HTML,
          _meta: {
            ui: {
              csp: STRICT_WIDGET_CSP,
              prefersBorder: true,
            },
          },
        },
      ],
    }),
  );
}
