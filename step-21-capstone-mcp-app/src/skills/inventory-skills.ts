import type { McpServer } from "@modelcontextprotocol/server";
import type { TenantContext } from "../tenant/context.js";
import { WEEKLY_REORDER_SKILL_MD } from "./shared-assets.js";

export const SHARED_INVENTORY_SKILL_URI = "skill://stockroom-inv/weekly-reorder-review/SKILL.md";
export const COMPANY_REORDER_PLAYBOOK_URI = "skill://stockroom-inv/company-playbook/SKILL.md";

/**
 * Registers shared (`weekly-reorder-review`) and per-company (`company-playbook`)
 * Skills over MCP resources, alongside a plain-tool fallback (`get_reorder_playbook`)
 * so clients without native Skills support still receive identical guidance.
 */
export function registerInventorySkills(server: McpServer, caller: TenantContext) {
  server.registerResource(
    "Weekly Reorder Review Skill",
    SHARED_INVENTORY_SKILL_URI,
    {
      title: "Weekly Reorder Review Playbook",
      description: "Shared Stockroom Inventory reorder & approval workflow.",
      mimeType: "text/markdown",
    },
    async () => ({
      contents: [
        {
          uri: SHARED_INVENTORY_SKILL_URI,
          mimeType: "text/markdown",
          text: WEEKLY_REORDER_SKILL_MD,
        },
      ],
    }),
  );

  server.registerResource(
    "Company Reorder Playbook",
    COMPANY_REORDER_PLAYBOOK_URI,
    {
      title: `${caller.orgName} Reorder Rules`,
      description: "Tenant-scoped reorder approval threshold and cold-chain playbook.",
      mimeType: "text/markdown",
    },
    async () => ({
      contents: [
        {
          uri: COMPANY_REORDER_PLAYBOOK_URI,
          mimeType: "text/markdown",
          text: [
            `# ${caller.orgName} Inventory Rules (${caller.orgId})`,
            `- POs >= $1,000 require manager approval before sending.`,
            `- Write-offs > 5 units require explicit phrase confirmation.`,
            `- Always cite \`search_supplier_terms\` (\`documentId\` + \`line\`) before quoting MOQ or Net terms.`,
          ].join("\n"),
        },
      ],
    }),
  );

  server.registerTool(
    "get_reorder_playbook",
    {
      title: "Get weekly reorder playbook (plain-tool skill fallback)",
      description:
        "Returns the shared weekly reorder checklist and your company's approval rules. Works in all clients including those without Skills-over-MCP support.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => ({
      content: [
        {
          type: "text" as const,
          text: `${WEEKLY_REORDER_SKILL_MD}\n\n## ${caller.orgName} Rules\n- POs >= $1,000 require manager approval.\n- Negative stock write-offs > 5 units require confirmation.`,
        },
      ],
    }),
  );
}
