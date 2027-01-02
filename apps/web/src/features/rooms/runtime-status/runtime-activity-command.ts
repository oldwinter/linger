import { isPlainRecord, safeString } from "@/lib/payload-records";

import type { RuntimeActivityEntry } from "./runtime-presentation-events";

/** Extracts command string/argv from an activity's published entries. */
export function commandFromActivityEntries(
  entries: readonly RuntimeActivityEntry[] = [],
): string | string[] | undefined {
  if (!Array.isArray(entries)) return undefined;
  for (const entry of entries) {
    if (
      !entry ||
      entry.type !== "content" ||
      !entry.block ||
      typeof entry.block !== "object"
    ) {
      continue;
    }
    const content =
      typeof entry.block.content === "string" ? entry.block.content : undefined;
    if (content === undefined) continue;
    const rawLabel = safeString(entry.block.label);
    const label = rawLabel ? rawLabel.toLowerCase() : undefined;
    if (
      entry.block.format === "json" &&
      (!label || label === "input" || label === "arguments")
    ) {
      try {
        const parsed: unknown = JSON.parse(content);
        if (!isPlainRecord(parsed)) continue;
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
      content.trim()
    ) {
      return content;
    }
  }
  return undefined;
}
