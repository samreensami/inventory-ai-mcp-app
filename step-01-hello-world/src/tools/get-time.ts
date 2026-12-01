import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const DEFAULT_TIMEZONE = "UTC";

const inputSchema = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "An IANA time zone name such as \"Asia/Karachi\", \"Europe/London\" or " +
        "\"America/New_York\". Leave it out to get the time in UTC.",
    ),
});

const outputSchema = z.object({
  timezone: z.string(),
  localTime: z.string(),
  weekday: z.string(),
  utcOffset: z.string(),
  isoUtc: z.string(),
});

/** Registers the get_time tool on one request's server. */
export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time in a time zone. " +
        "Use this when the user asks what time or day it is somewhere. " +
        "Pass an IANA time zone name (for example \"Asia/Karachi\"), not a city or country alone; " +
        "if the user names a city, convert it to its IANA zone first. Defaults to UTC.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true, // reading the clock changes nothing
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const requested = timezone ?? DEFAULT_TIMEZONE;

      // Intl throws a RangeError for a zone it doesn't know. We turn that into
      // a tool error (isError) the model can read and fix, instead of a crash.
      let formatter: Intl.DateTimeFormat;
      try {
        formatter = new Intl.DateTimeFormat("en-GB", {
          timeZone: requested,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hourCycle: "h23",
          weekday: "long",
          timeZoneName: "longOffset",
        });
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                `"${requested}" is not a valid IANA time zone. ` +
                "Use a name like \"Asia/Karachi\", \"Europe/London\" or \"America/New_York\", " +
                "or leave timezone out to get UTC.",
            },
          ],
        };
      }

      const now = new Date();
      const parts = Object.fromEntries(
        formatter.formatToParts(now).map((p) => [p.type, p.value]),
      );
      // The canonical spelling, e.g. "asia/karachi" comes back as "Asia/Karachi".
      const zone = formatter.resolvedOptions().timeZone;
      const localTime = `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
      const weekday = parts.weekday ?? "";
      // "GMT+05:00" reads more clearly as "UTC+05:00"; plain "GMT" means UTC itself.
      const utcOffset = (parts.timeZoneName ?? "GMT").replace(/^GMT/, "UTC");

      return {
        content: [
          { type: "text", text: `${localTime} ${zone} (${weekday}, ${utcOffset})` },
        ],
        structuredContent: {
          timezone: zone,
          localTime,
          weekday,
          utcOffset,
          isoUtc: now.toISOString(),
        },
      };
    },
  );
}
