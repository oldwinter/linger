import { isRecord } from "@linger/service-kit";

import type { RuntimeActivityEntry } from "./runtime-presentation-events";

/** Extracts command string/argv from an activity's published entries. */
export function commandFromActivityEntries(
  entries: readonly RuntimeActivityEntry[] = [],
): string | string[] | undefined {
  for (const entry of entries) {
    if (entry.type !== "content") continue;
    const label = entry.block.label?.toLowerCase();
    if (
      entry.block.format === "json" &&
      (!label || label === "input" || label === "arguments")
    ) {
      try {
        const parsed: unknown = JSON.parse(entry.block.content);
        if (!isRecord(parsed)) continue;
        const cmd = parsed.cmd ?? parsed.command;
        if (typeof cmd === "string" && cmd.trim()) return cmd;
        if (
          Array.isArray(cmd) &&
          cmd.length > 0 &&
          cmd.every((item): item is string => typeof item === "string")
        ) {
          return cmd;
        }
      } catch {
        continue;
      }
    } else if (
      (label === "command" ||
        (!label && entry.block.format === "code") ||
        (label === "input" && entry.block.format === "code")) &&
      entry.block.content.trim()
    ) {
      return entry.block.content;
    }
  }
  return undefined;
}
