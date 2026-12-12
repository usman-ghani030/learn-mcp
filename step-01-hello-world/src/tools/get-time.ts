import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const GetTimeInputSchema = z.object({
  timezone: z
    .string()
    .trim()
    .min(1, "Timezone must not be empty when provided.")
    .max(64, "Timezone identifier must be 64 characters or fewer.")
    .optional()
    .describe(
      "Optional IANA timezone identifier such as 'Asia/Karachi', 'Europe/London', 'America/New_York', or 'UTC'. Defaults to 'UTC' if omitted.",
    ),
});

const GetTimeOutputSchema = z.object({
  timezone: z.string().describe("The IANA timezone used to format the time."),
  isoUtc: z.string().describe("Current timestamp in ISO-8601 UTC format."),
  formatted: z
    .string()
    .describe("Human-readable date and time in the requested timezone."),
});

/**
 * Formats the current instant in the requested IANA timezone, or returns null if invalid.
 */
function formatCurrentTime(
  timezone: string,
): { timezone: string; isoUtc: string; formatted: string } | null {
  try {
    const now = new Date();
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      dateStyle: "full",
      timeStyle: "long",
    });
    // Canonicalize the timezone name (e.g. "utc" -> "UTC") when supported by Intl.
    const resolvedZone = formatter.resolvedOptions().timeZone || timezone;

    return {
      timezone: resolvedZone,
      isoUtc: now.toISOString(),
      formatted: formatter.format(now),
    };
  } catch (error) {
    if (error instanceof RangeError) {
      return null;
    }
    throw error;
  }
}

/**
 * Registers the `get_time` tool on a per-request McpServer instance.
 */
export function registerGetTimeTool(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get Current Time",
      description:
        "Get the current date and time, optionally formatted for a specific IANA timezone (for example 'Asia/Karachi', 'America/New_York', or 'UTC'). Defaults to 'UTC' when no timezone is supplied. Do NOT use this for greetings — use greet instead.",
      inputSchema: GetTimeInputSchema,
      outputSchema: GetTimeOutputSchema,
      annotations: {
        title: "Get Current Time",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const requestedZone = timezone ?? "UTC";
      const result = formatCurrentTime(requestedZone);

      if (!result) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid IANA timezone "${requestedZone}". Provide a valid IANA timezone such as "UTC", "Asia/Karachi", "Europe/London", or "America/New_York".`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Current time in ${result.timezone}: ${result.formatted} (${result.isoUtc})`,
          },
        ],
        structuredContent: result,
      };
    },
  );
}
