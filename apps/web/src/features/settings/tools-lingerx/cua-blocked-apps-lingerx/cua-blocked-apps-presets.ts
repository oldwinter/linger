import type { DesktopPointChatPrivacyExclusion } from "@/app/desktop-shell";

import type {
  CuaBlockedAppEntry,
  CuaBlockedAppInput,
  CuaBlockedAppMatchKind,
  CuaBlockedAppUserSource,
} from "./cua-blocked-apps-queries";

export const MAX_CUA_BLOCKED_APP_ENTRIES = 200;
export const MAX_CUA_BLOCKED_APP_PATTERN_LEN = 200;

export type ComputerPlatform = string;

export interface CuaBlockedAppPreset {
  readonly id: string;
  readonly key: string;
  readonly label: string;
  readonly matchKind: CuaBlockedAppMatchKind;
  readonly pattern: string;
}

interface PresetTemplate {
  readonly key: string;
  readonly label: string;
  readonly darwin?: {
    readonly matchKind: CuaBlockedAppMatchKind;
    readonly pattern: string;
  };
  readonly windows?: {
    readonly matchKind: CuaBlockedAppMatchKind;
    readonly pattern: string;
  };
  readonly linux?: {
    readonly matchKind: CuaBlockedAppMatchKind;
    readonly pattern: string;
  };
}

const PRESET_TEMPLATES: readonly PresetTemplate[] = [
  {
    key: "1password",
    label: "1Password",
    darwin: { matchKind: "bundle_id", pattern: "com.1password.1password" },
    windows: { matchKind: "process_name", pattern: "1password.exe" },
    linux: { matchKind: "wm_class", pattern: "1password" },
  },
  {
    key: "bitwarden",
    label: "Bitwarden",
    darwin: { matchKind: "bundle_id", pattern: "com.bitwarden.desktop" },
    windows: { matchKind: "process_name", pattern: "bitwarden.exe" },
    linux: { matchKind: "wm_class", pattern: "bitwarden" },
  },
  {
    key: "keepassxc",
    label: "KeePassXC",
    darwin: { matchKind: "bundle_id", pattern: "org.keepassxc.keepassxc" },
    windows: { matchKind: "process_name", pattern: "keepassxc.exe" },
    linux: { matchKind: "wm_class", pattern: "keepassxc" },
  },
  {
    key: "apple-passwords",
    label: "Apple Passwords",
    darwin: { matchKind: "bundle_id", pattern: "com.apple.Passwords" },
  },
  {
    key: "wechat",
    label: "WeChat",
    darwin: { matchKind: "bundle_id", pattern: "com.tencent.xinWeChat" },
    windows: { matchKind: "process_name", pattern: "wechat.exe" },
    linux: { matchKind: "wm_class", pattern: "wechat" },
  },
  {
    key: "telegram",
    label: "Telegram",
    darwin: { matchKind: "bundle_id", pattern: "ru.keepcoder.Telegram" },
    windows: { matchKind: "process_name", pattern: "telegram.exe" },
    linux: { matchKind: "wm_class", pattern: "telegram-desktop" },
  },
  {
    key: "signal",
    label: "Signal",
    darwin: {
      matchKind: "bundle_id",
      pattern: "org.whispersystems.signal-desktop",
    },
    windows: { matchKind: "process_name", pattern: "signal.exe" },
    linux: { matchKind: "wm_class", pattern: "signal" },
  },
];

export function presetsForPlatform(
  platform: ComputerPlatform | undefined,
): readonly CuaBlockedAppPreset[] {
  const os =
    platform === "windows" || platform === "linux" ? platform : "darwin";
  const result: CuaBlockedAppPreset[] = [];
  for (const tpl of PRESET_TEMPLATES) {
    const spec = tpl[os];
    if (!spec) continue;
    result.push({
      id: `preset-${tpl.key}`,
      key: tpl.key,
      label: tpl.label,
      matchKind: spec.matchKind,
      pattern: spec.pattern,
    });
  }
  return result;
}

export type ManualEntryValidationError = "empty" | "too_long" | "invalid";

export type ManualEntryParseResult =
  | { readonly ok: true; readonly entry: CuaBlockedAppInput }
  | { readonly ok: false; readonly reason: ManualEntryValidationError };

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasAlphanumeric(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

function stripAppSuffix(text: string): string {
  return text.replace(/(?:\.exe|\.app|\.desktop)+$/iu, "").trim();
}

export function inferManualBlockedAppInput(
  rawValue: string,
  platform: ComputerPlatform | undefined,
  source: CuaBlockedAppUserSource = "custom",
): ManualEntryParseResult {
  if (hasControlChars(rawValue)) {
    return { ok: false, reason: "invalid" };
  }
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { ok: false, reason: "empty" };
  }
  if ([...trimmed].length > MAX_CUA_BLOCKED_APP_PATTERN_LEN) {
    return { ok: false, reason: "too_long" };
  }
  if (/[*?/\\]/u.test(trimmed) || trimmed.includes("..")) {
    return { ok: false, reason: "invalid" };
  }

  const lower = trimmed.toLowerCase();
  const hasSpaces = /\s/u.test(trimmed);
  let matchKind: CuaBlockedAppMatchKind;

  if (!hasSpaces && trimmed.includes("!")) {
    matchKind = "aumid";
  } else if (
    !hasSpaces &&
    trimmed.includes(".") &&
    !lower.endsWith(".exe") &&
    !lower.endsWith(".app") &&
    !lower.endsWith(".desktop") &&
    !lower.startsWith(".") &&
    !lower.endsWith(".")
  ) {
    matchKind = platform === "linux" ? "wm_class" : "bundle_id";
  } else if (platform === "linux") {
    matchKind = "wm_class";
  } else {
    matchKind = "process_name";
  }

  const stem =
    matchKind === "process_name" || matchKind === "wm_class"
      ? stripAppSuffix(lower)
      : lower;
  if (!stem || !hasAlphanumeric(stem)) {
    return { ok: false, reason: "invalid" };
  }

  const label =
    matchKind === "process_name" ? stripAppSuffix(trimmed) || trimmed : trimmed;

  return {
    ok: true,
    entry: {
      label,
      match_kind: matchKind,
      pattern: lower,
      source,
    },
  };
}

export function blockedAppDedupKey(
  matchKind: CuaBlockedAppMatchKind,
  pattern: string,
): string {
  return `${matchKind}\0${pattern.trim().toLowerCase()}`;
}

export function hasBlockedAppEntry(
  entries: readonly Pick<CuaBlockedAppEntry, "match_kind" | "pattern">[],
  matchKind: CuaBlockedAppMatchKind,
  pattern: string,
): boolean {
  const target = blockedAppDedupKey(matchKind, pattern);
  return entries.some(
    (entry) => blockedAppDedupKey(entry.match_kind, entry.pattern) === target,
  );
}

export function toUserEntryInputs(
  entries: readonly CuaBlockedAppEntry[],
): CuaBlockedAppInput[] {
  const out: CuaBlockedAppInput[] = [];
  for (const entry of entries) {
    if (entry.source === "system") continue;
    out.push({
      id: entry.id,
      label: entry.label,
      match_kind: entry.match_kind,
      pattern: entry.pattern,
      source: entry.source,
    });
  }
  return out;
}

export function mergeBlockedAppInputs(
  existing: readonly CuaBlockedAppEntry[],
  additions: readonly CuaBlockedAppInput[],
): {
  readonly merged: CuaBlockedAppInput[];
  readonly addedCount: number;
  readonly duplicateCount: number;
} {
  const base = toUserEntryInputs(existing);
  const seen = new Set(
    base.map((entry) => blockedAppDedupKey(entry.match_kind, entry.pattern)),
  );
  let addedCount = 0;
  let duplicateCount = 0;
  for (const item of additions) {
    const key = blockedAppDedupKey(item.match_kind, item.pattern);
    if (seen.has(key)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(key);
    base.push({
      ...(item.id ? { id: item.id } : {}),
      ...(item.label ? { label: item.label } : {}),
      match_kind: item.match_kind,
      pattern: item.pattern.trim().toLowerCase(),
      source: item.source ?? "custom",
    });
    addedCount += 1;
  }
  return { merged: base, addedCount, duplicateCount };
}

export function mapPrivacyExclusionsToBlockedInputs(
  exclusions: readonly DesktopPointChatPrivacyExclusion[],
  platform: ComputerPlatform | undefined,
): CuaBlockedAppInput[] {
  const mapped: CuaBlockedAppInput[] = [];
  for (const item of exclusions) {
    const parsed = inferManualBlockedAppInput(
      item.pattern,
      platform,
      "imported_privacy_shield",
    );
    if (parsed.ok) {
      mapped.push(parsed.entry);
    }
  }
  return mapped;
}
