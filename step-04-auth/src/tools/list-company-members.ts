import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listCompanyMembers, type VerifiedCaller } from "../auth/better-auth.js";

const ListCompanyMembersInputSchema = z.object({});

const CompanyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
  joinedAt: z.string(),
});

const ListCompanyMembersOutputSchema = z.object({
  organizationId: z.string(),
  organizationName: z.string(),
  members: z.array(CompanyMemberSchema),
});

/**
 * Registers the admin-only `list_company_members` tool.
 * Enforces the caller's live D1 role on every call (never trusting client input).
 */
export function registerListCompanyMembersTool(
  server: McpServer,
  authDb: D1Database,
  caller: VerifiedCaller,
): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description:
        "List all members and their roles in your active Stockroom company. Admin-only: requires an admin or owner role in the verified company membership.",
      inputSchema: ListCompanyMembersInputSchema,
      outputSchema: ListCompanyMembersOutputSchema,
      annotations: {
        title: "List Company Members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (caller.role !== "admin" && caller.role !== "owner") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Forbidden (403): list_company_members requires an admin role in ${caller.orgName}. Your current role is "${caller.role}". Ask a company admin to promote your account if you need member visibility.`,
            },
          ],
        };
      }

      const members = await listCompanyMembers(authDb, caller.orgId);
      const output = {
        organizationId: caller.orgId,
        organizationName: caller.orgName,
        members,
      };

      const lines = members
        .map((m) => `- ${m.name} (${m.email}) — ${m.role}`)
        .join("\n");

      return {
        content: [
          {
            type: "text",
            text: `Members of ${caller.orgName} (${members.length}):\n${lines}`,
          },
        ],
        structuredContent: output,
      };
    },
  );
}
