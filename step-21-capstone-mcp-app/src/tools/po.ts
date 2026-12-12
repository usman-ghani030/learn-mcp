import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { requireScopes, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  PO_STATUSES,
  createPurchaseOrder,
  listPurchaseOrders,
  listStock,
  listSuppliers,
  receivePurchaseOrder,
  updatePurchaseOrderStatus,
} from "../db/inventory.js";
import { getUserStateStub } from "../durable-objects/user-state.js";
import { PO_CARD_URI, REORDER_FORM_URI } from "../resources/ui.js";
import { enforceDestructiveConfirmation } from "../security/confirmation.js";
import { requireAdminRole, type TenantContext } from "../tenant/context.js";
import {
  enforceWriteRateLimit,
  formatToolError,
  type RunTenantDbFn,
} from "./shared.js";

export function registerPurchaseOrderTools(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  registerAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open Reorder Purchase Order Form (Reorder Form widget)",
      description:
        "Load the active company's suppliers and SKU catalog into the interactive Reorder Form widget (`ui://stockroom-inv/reorder-form.html`) so staff can submit a purchase order.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: REORDER_FORM_URI } },
    },
    async () => {
      try {
        const { result } = await runForTenant(async (db) => {
          const [suppliers, items] = await Promise.all([
            listSuppliers(db, caller.orgId),
            listStock(db, caller.orgId, { limit: 100 }),
          ]);
          return { suppliers, items };
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `Opened Reorder Form for ${caller.orgName} (${result.suppliers.length} suppliers, ${result.items.length} SKUs).`,
            },
          ],
          structuredContent: {
            orgId: caller.orgId,
            orgName: caller.orgName,
            ...result,
          },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "list_purchase_orders",
    {
      title: "List purchase orders (Purchase Orders Card widget)",
      description:
        "Display the signed-in company's purchase orders with status badges (`pending_approval`, `sent`, `received`) and one-click approval/receipt controls (`ui://stockroom-inv/po-card.html`).",
      inputSchema: z.object({
        status: z.enum(PO_STATUSES).optional(),
        limit: z.number().int().min(1).max(50).default(20).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async ({ status, limit }) => {
      try {
        const { result } = await runForTenant((db) =>
          listPurchaseOrders(db, caller.orgId, { status, limit }),
        );
        return {
          content: [{ type: "text" as const, text: `${caller.orgName}: ${result.length} purchase order(s).` }],
          structuredContent: { orgId: caller.orgId, orgName: caller.orgName, purchaseOrders: result },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "create_purchase_order",
    {
      title: "Create supplier purchase order",
      description:
        "Create a normalized 3NF purchase order for your company. Orders >= $1,000 enter `pending_approval` for a manager; smaller POs approve automatically. Foreign supplier IDs are rejected.",
      inputSchema: z.object({
        supplierId: z.string().min(1).max(64),
        expectedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        notes: z.string().max(400).optional(),
        lines: z.array(z.object({ sku: z.string().min(1).max(64), quantity: z.number().int().min(1).max(10_000) })).min(1).max(25),
      }),
      scopeChallenge: requireScopes("sales:write"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        await enforceWriteRateLimit(env, caller, "create_purchase_order");
        const { result } = await runForTenant((db) =>
          createPurchaseOrder(db, caller.orgId, caller.userId, args),
        );
        return {
          content: [
            {
              type: "text" as const,
              text: `Created PO ${result.poId} ($${(result.totalCents / 100).toFixed(2)}, status: ${result.status}).`,
            },
          ],
          structuredContent: { orgId: caller.orgId, ...result },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "approve_purchase_order",
    {
      title: "Approve purchase order (manager/admin only)",
      description: "Manager/admin approval transitions a purchase order to `sent` to the supplier.",
      inputSchema: z.object({ poId: z.string().min(1).max(64) }),
      scopeChallenge: requireScopes("sales:write"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ poId }) => {
      try {
        requireAdminRole(caller);
        await enforceWriteRateLimit(env, caller, "approve_purchase_order");
        const { result } = await runForTenant((db) =>
          updatePurchaseOrderStatus(db, caller.orgId, poId, "sent", caller.userId),
        );
        return {
          content: [{ type: "text" as const, text: `Approved & sent PO ${result.poId}.` }],
          structuredContent: { orgId: caller.orgId, ...result },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "receive_purchase_order",
    {
      title: "Receive purchase order into warehouse stock",
      description: "Marks a PO `received` and atomically increments on-hand inventory for each SKU line.",
      inputSchema: z.object({ poId: z.string().min(1).max(64) }),
      scopeChallenge: requireScopes("sales:write"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ poId }) => {
      try {
        await enforceWriteRateLimit(env, caller, "receive_purchase_order");
        const { result } = await runForTenant((db) =>
          receivePurchaseOrder(db, caller.orgId, caller.userId, poId),
        );
        return {
          content: [{ type: "text" as const, text: `Received PO ${result.poId}: restocked ${result.itemsRestocked} SKU line(s).` }],
          structuredContent: { orgId: caller.orgId, ...result },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel purchase order (confirmation required)",
      description: "Destructive PO cancellation protected by elicitation or two-call confirmationToken.",
      inputSchema: z.object({
        poId: z.string().min(1).max(64),
        confirmationToken: z.string().max(1024).optional(),
        confirmationPhrase: z.string().max(128).optional(),
      }),
      scopeChallenge: requireScopes("sales:write"),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ poId, confirmationToken, confirmationPhrase }, ctx) => {
      try {
        const confirm = await enforceDestructiveConfirmation({
          env,
          caller,
          ctx,
          supportsElicitation: Boolean(ctx.mcpReq && (ctx as { clientCaps?: { elicitation?: unknown } }).clientCaps?.elicitation),
          toolName: "cancel_purchase_order",
          expectedPhrase: poId,
          summary: `Cancel purchase order ${poId}.`,
          actionArgs: { poId },
          confirmationToken,
          confirmationPhrase,
        });
        if (!confirm.confirmed) return confirm.response;

        await enforceWriteRateLimit(env, caller, "cancel_purchase_order");
        const { result } = await runForTenant((db) =>
          updatePurchaseOrderStatus(db, caller.orgId, poId, "cancelled"),
        );
        return {
          content: [{ type: "text" as const, text: `Cancelled PO ${result.poId}.` }],
          structuredContent: { orgId: caller.orgId, ...result },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // Per-user Durable Object PO Draft tools
  server.registerTool(
    "add_to_po_draft",
    {
      title: "Add SKU lines to PO draft (Durable Object)",
      description: "Persist multi-turn purchase order draft lines in UserState Durable Object (24h auto-expiry).",
      inputSchema: z.object({
        supplierId: z.string().max(64).optional(),
        notes: z.string().max(300).optional(),
        lines: z.array(z.object({ sku: z.string().min(1).max(64), quantity: z.number().int().min(1).max(10_000) })).optional(),
      }),
      scopeChallenge: requireScopes("sales:write"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        await enforceWriteRateLimit(env, caller, "add_to_po_draft");
        const res = await getUserStateStub(env, caller).addToPoDraft(args);
        return {
          content: [{ type: "text" as const, text: `Saved PO draft ${res.draft.draftId} (${res.draft.lines.length} line(s)).` }],
          structuredContent: { orgId: caller.orgId, ...res },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "view_po_draft",
    {
      title: "View current PO draft",
      description: "Read the signed-in user's current PO draft from UserState Durable Object.",
      inputSchema: z.object({}),
      scopeChallenge: requireScopes("sales:read"),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const draft = env.USER_STATE ? await getUserStateStub(env, caller).getPoDraft() : null;
      return {
        content: [{ type: "text" as const, text: draft ? `Draft ${draft.draftId}: ${draft.lines.length} line(s).` : "No active PO draft." }],
        structuredContent: { orgId: caller.orgId, draft },
      };
    },
  );

  server.registerTool(
    "submit_po_draft",
    {
      title: "Submit PO draft to Postgres",
      description: "Creates a real purchase order from your active DO PO draft and clears the draft only after commit.",
      inputSchema: z.object({}),
      scopeChallenge: requireScopes("sales:write"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async () => {
      try {
        await enforceWriteRateLimit(env, caller, "submit_po_draft");
        const stub = getUserStateStub(env, caller);
        const draft = await stub.getPoDraft();
        if (!draft || !draft.supplierId || draft.lines.length === 0) {
          return formatToolError(new Error("Draft requires a supplierId and at least one SKU line."));
        }
        const { result } = await runForTenant((db) =>
          createPurchaseOrder(db, caller.orgId, caller.userId, {
            supplierId: draft.supplierId!,
            expectedDate: draft.expectedDate,
            notes: draft.notes,
            lines: draft.lines,
          }),
        );
        await stub.clearPoDraft();
        return {
          content: [{ type: "text" as const, text: `Submitted draft into PO ${result.poId} (${result.status}).` }],
          structuredContent: { orgId: caller.orgId, ...result },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
