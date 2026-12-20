import type { CalmStatusTone } from "@/features/rooms/calm-status-lingerx/calm-status-model";

import {
  resourceStatusToneClass,
  type ResourcePressure,
  type ResourceRole,
} from "../resource-manager-client";

export type ResourceMemorySegmentId =
  | "active"
  | "models"
  | "cache"
  | "core"
  | "leftovers";

/**
 * Town semantic telemetry fill classes for the 5 segmented memory bar slots.
 * Reuses existing Tailwind v4 utilities mapped to `--telemetry-*` in globals.css
 * and visual-theme.css (Light, Town Dark, and Pure Black OLED).
 */
export const RESOURCE_SEGMENT_CLASSES: Readonly<
  Record<ResourceMemorySegmentId, string>
> = {
  active: "bg-telemetry-kv",
  models: "bg-telemetry-compute",
  cache: "bg-telemetry-pinned",
  core: "bg-telemetry-wired",
  leftovers: "bg-telemetry-warn",
};

export const RESOURCE_ORPHAN_ICON_CONTAINER_CLASS =
  "border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]";

export const RESOURCE_ASSISTANT_AVATAR_CLASS =
  "border border-[var(--telemetry-kv)]/30 bg-[var(--telemetry-kv)]/15 text-[var(--town-bluebell-700)]";

export const RESOURCE_SWAP_BAR_FILL_CLASS = "bg-telemetry-compressed";

export function resolveProcessRoleBadgeClass(
  role: ResourceRole,
  isOrphan: boolean,
): string {
  if (isOrphan || role === "orphan") {
    return resourceStatusToneClass("danger");
  }
  switch (role) {
    case "agent":
    case "harness":
      return "border-[var(--telemetry-kv)]/35 bg-[var(--telemetry-kv)]/12 text-[var(--town-bluebell-700)]";
    case "model":
      return "border-[var(--telemetry-compute)]/35 bg-[var(--telemetry-compute)]/12 text-[var(--town-lavender-700)]";
    case "resident":
      return "border-[var(--telemetry-pinned)]/35 bg-[var(--telemetry-pinned)]/12 text-[var(--town-lake-700)]";
    case "build":
    case "browser":
      return "border-[var(--telemetry-apps)]/35 bg-[var(--telemetry-apps)]/12 text-[var(--town-acorn-700)]";
    case "core":
    case "shell":
    case "helper":
      return "border-border bg-muted/60 text-muted-foreground";
  }
}

export function resolveHostBarFillClass(pressure: ResourcePressure): string {
  switch (pressure) {
    case "critical":
      return "bg-telemetry-bad";
    case "warning":
      return "bg-telemetry-warn";
    case "normal":
      return "bg-telemetry-kv";
  }
}

export function resolvePressureCalmTone(
  pressure: ResourcePressure,
  hasOrphans: boolean,
): CalmStatusTone {
  if (pressure === "critical") return "error";
  if (pressure === "warning" || hasOrphans) return "attention";
  return "online";
}

function isSkippedCodePoint(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    (cp >= 0xd800 && cp <= 0xdfff) ||
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x2060 ||
    cp === 0xfeff
  );
}

function isWhitespaceCodePoint(cp: number, ch: string): boolean {
  return cp === 0x20 || (cp >= 0x09 && cp <= 0x0d) || ch.trim() === "";
}

function toAsciiLowerCodePoint(cp: number): number {
  return cp >= 0x41 && cp <= 0x5a ? cp + 32 : cp;
}

function toAsciiUpperChar(ch: string, cp: number): string {
  return cp >= 0x61 && cp <= 0x7a ? String.fromCharCode(cp - 32) : ch;
}

// ASCII code points for "agent" prefix matching without regexes.
const AGENT_PREFIX_CPS = [0x61, 0x67, 0x65, 0x6e, 0x74] as const;

/**
 * Single-pass O(n) zero-regex Unicode code-point sanitizer for assistant labels.
 * Strips invisible/control chars and lone UTF-16 surrogates, drops an optional
 * leading case-insensitive `agent_` or `agent-` prefix, collapses `_`, `-`, and
 * whitespace into single spaces, capitalizes ASCII word-initial letters, and
 * truncates cleanly at `maxCodePoints` + Unicode ellipsis.
 */
export function sanitizeAssistantDisplayLabel(
  raw: string,
  fallback: string,
  maxCodePoints = 48,
): string {
  if (typeof raw !== "string" || !raw || maxCodePoints <= 0) {
    return fallback;
  }

  let out = "";
  let count = 0;
  let pendingSpace = false;
  let atWordStart = true;

  // Tiny 5-char prefix state machine for optional leading "agent_" / "agent-".
  let prefixState: "matching" | "done" = "matching";
  const prefixChars: string[] = [];
  const prefixCps: number[] = [];

  function appendVisible(ch: string, cp: number): boolean {
    if (pendingSpace) {
      if (count + 1 >= maxCodePoints) {
        return false;
      }
      out += " ";
      count += 1;
      pendingSpace = false;
      atWordStart = true;
    }
    if (count >= maxCodePoints) {
      return false;
    }
    out += atWordStart ? toAsciiUpperChar(ch, cp) : ch;
    count += 1;
    atWordStart = false;
    return true;
  }

  function flushPrefixBuffer(): boolean {
    prefixState = "done";
    for (let i = 0; i < prefixChars.length; i += 1) {
      if (!appendVisible(prefixChars[i]!, prefixCps[i]!)) {
        return false;
      }
    }
    prefixChars.length = 0;
    prefixCps.length = 0;
    return true;
  }

  for (const ch of raw) {
    const cp = ch.codePointAt(0)!;
    if (isSkippedCodePoint(cp)) {
      continue;
    }

    const isSpace = isWhitespaceCodePoint(cp, ch);
    const isDelim = ch === "_" || ch === "-";

    if (prefixState === "matching") {
      if (prefixChars.length === 0 && (isSpace || isDelim)) {
        continue;
      }
      if (prefixChars.length < AGENT_PREFIX_CPS.length) {
        if (
          toAsciiLowerCodePoint(cp) === AGENT_PREFIX_CPS[prefixChars.length]
        ) {
          prefixChars.push(ch);
          prefixCps.push(cp);
          continue;
        }
        if (!flushPrefixBuffer()) {
          return `${out}\u2026`;
        }
      } else if (isDelim) {
        // Matched leading "agent_" or "agent-"; drop prefix and continue.
        prefixChars.length = 0;
        prefixCps.length = 0;
        prefixState = "done";
        continue;
      } else {
        // Matched "agent" without trailing "_" or "-"; keep as normal text.
        if (!flushPrefixBuffer()) {
          return `${out}\u2026`;
        }
      }
    }

    if (isSpace || isDelim) {
      if (count > 0) {
        pendingSpace = true;
      }
      continue;
    }

    if (!appendVisible(ch, cp)) {
      return `${out}\u2026`;
    }
  }

  if (prefixState === "matching" && prefixChars.length > 0) {
    if (!flushPrefixBuffer()) {
      return `${out}\u2026`;
    }
  }

  return count > 0 ? out : fallback;
}

/**
 * Single-pass O(n) zero-regex Unicode code-point extractor for avatar initials.
 * Preserves full non-BMP emoji (never splits UTF-16 surrogate pairs), skips
 * control/zero-width/lone-surrogate code points, uppercases ASCII a-z, and
 * falls back to `"A"` when no visible code point exists.
 */
export function extractSafeAvatarInitial(name: string): string {
  if (typeof name !== "string" || !name) {
    return "A";
  }

  for (const ch of name) {
    const cp = ch.codePointAt(0)!;
    if (isSkippedCodePoint(cp) || isWhitespaceCodePoint(cp, ch)) {
      continue;
    }
    return toAsciiUpperChar(ch, cp);
  }

  return "A";
}
