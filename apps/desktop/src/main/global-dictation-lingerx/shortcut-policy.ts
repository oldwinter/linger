// Pure shortcut format validation and reserved-shortcut denylist for Global
// Dictation (Anarlog Wave 2 PR-W2-B2). Zero runtime Electron imports.

import type { GlobalDictationShortcutErrorCode } from "../../shared/global-dictation-api.js";

const KEY_TOKEN_RE =
  /^(?:[A-Za-z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Plus|Space|Tab|Backspace|Delete|Insert|Return|Enter|Up|Down|Left|Right|Home|End|PageUp|PageDown|Escape|Esc|[-=[\]\\;',./`])$/u;

type CanonicalModifier =
  | "command"
  | "control"
  | "commandorcontrol"
  | "alt"
  | "altgr"
  | "shift"
  | "super";

const MODIFIER_CANONICAL_MAP: Readonly<Record<string, CanonicalModifier>> = {
  command: "command",
  cmd: "command",
  control: "control",
  ctrl: "control",
  commandorcontrol: "commandorcontrol",
  cmdorctrl: "commandorcontrol",
  alt: "alt",
  option: "alt",
  altgr: "altgr",
  shift: "shift",
  super: "super",
  meta: "super",
};

const MODIFIER_SORT_ORDER: Readonly<Record<CanonicalModifier, number>> = {
  commandorcontrol: 0,
  command: 1,
  control: 2,
  alt: 3,
  altgr: 4,
  shift: 5,
  super: 6,
};

/**
 * Canonical reserved OS and text-editing shortcuts that Global Dictation
 * refuses fail-closed so users can never shadow Spotlight, IME switching,
 * quit/close, app switching, lock screen, or clipboard primitives.
 *
 * `commandorcontrol` in a candidate shortcut is expanded against BOTH
 * `command` and `control` signatures when checking this denylist.
 */
export const RESERVED_GLOBAL_DICTATION_SHORTCUTS: ReadonlySet<string> = new Set(
  [
    // Spotlight / IME / OS launchers
    "command+space",
    "control+space",
    "alt+space",
    "super+space",
    // Quit / logout / close / hide / minimize
    "command+q",
    "control+q",
    "command+shift+q",
    "control+shift+q",
    "alt+f4",
    "command+w",
    "control+w",
    "command+h",
    "command+m",
    // App switcher / lock screen / task manager / force quit
    "command+tab",
    "alt+tab",
    "control+tab",
    "super+tab",
    "command+control+q",
    "super+l",
    "control+alt+delete",
    "control+shift+escape",
    "alt+escape",
    "command+alt+escape",
    // Universal clipboard & text editing primitives
    "command+c",
    "control+c",
    "command+v",
    "control+v",
    "command+x",
    "control+x",
    "command+a",
    "control+a",
    "command+z",
    "control+z",
    "command+s",
    "control+s",
    "command+f",
    "control+f",
  ],
);

export class GlobalDictationShortcutError extends Error {
  readonly code: GlobalDictationShortcutErrorCode;

  constructor(code: GlobalDictationShortcutErrorCode, message: string) {
    super(message);
    this.name = "GlobalDictationShortcutError";
    this.code = code;
  }
}

export type GlobalDictationShortcutValidation =
  | {
      readonly ok: true;
      readonly accelerator: string;
      readonly canonicalKey: string;
    }
  | {
      readonly ok: false;
      readonly code: GlobalDictationShortcutErrorCode;
      readonly message: string;
    };

function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeKeyToken(key: string): string {
  const lower = key.toLowerCase();
  if (lower === "esc") return "escape";
  if (lower === "enter") return "return";
  return lower;
}

function buildCanonicalSignature(
  modifiers: readonly CanonicalModifier[],
  key: string,
): string {
  const sorted = [...new Set(modifiers)].sort(
    (a, b) => MODIFIER_SORT_ORDER[a] - MODIFIER_SORT_ORDER[b],
  );
  return [...sorted, key].join("+");
}

function expandReservedCheckSignatures(
  modifiers: readonly CanonicalModifier[],
  key: string,
): readonly string[] {
  const hasCmdOrCtrl = modifiers.includes("commandorcontrol");
  if (!hasCmdOrCtrl) {
    return [buildCanonicalSignature(modifiers, key)];
  }
  const rest = modifiers.filter((mod) => mod !== "commandorcontrol");
  return [
    buildCanonicalSignature([...rest, "command"], key),
    buildCanonicalSignature([...rest, "control"], key),
  ];
}

export function validateGlobalDictationShortcut(
  raw: string,
): GlobalDictationShortcutValidation {
  if (typeof raw !== "string") {
    return {
      ok: false,
      code: "INVALID_FORMAT",
      message:
        "Global dictation shortcut must be a non-empty accelerator string.",
    };
  }
  if (hasAsciiControlChars(raw)) {
    return {
      ok: false,
      code: "INVALID_FORMAT",
      message: "Global dictation shortcut must not contain control characters.",
    };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || /\s/u.test(trimmed)) {
    return {
      ok: false,
      code: "INVALID_FORMAT",
      message:
        "Global dictation shortcut must be a valid accelerator without spaces or control characters.",
    };
  }

  const parts = trimmed.split("+");
  if (parts.length < 2) {
    return {
      ok: false,
      code: "INVALID_FORMAT",
      message:
        "Global dictation shortcut requires at least one primary modifier and one key.",
    };
  }

  const rawKey = parts[parts.length - 1]!;
  const rawModifiers = parts.slice(0, -1);
  if (!KEY_TOKEN_RE.test(rawKey)) {
    return {
      ok: false,
      code: "INVALID_FORMAT",
      message: `Unsupported global dictation key "${rawKey}".`,
    };
  }

  const canonicalModifiers: CanonicalModifier[] = [];
  const seenCanonical = new Set<CanonicalModifier>();
  let hasPrimaryModifier = false;
  for (const mod of rawModifiers) {
    const canonical = MODIFIER_CANONICAL_MAP[mod.toLowerCase()];
    if (!canonical || seenCanonical.has(canonical)) {
      return {
        ok: false,
        code: "INVALID_FORMAT",
        message: `Invalid or duplicate modifier "${mod}" in global dictation shortcut.`,
      };
    }
    seenCanonical.add(canonical);
    canonicalModifiers.push(canonical);
    if (canonical !== "shift") hasPrimaryModifier = true;
  }

  if (!hasPrimaryModifier) {
    return {
      ok: false,
      code: "INVALID_FORMAT",
      message:
        "Global dictation shortcut requires a primary modifier (Command, Control, Alt, or Super), not Shift alone.",
    };
  }

  const normalizedKey = normalizeKeyToken(rawKey);
  const candidateSignatures = expandReservedCheckSignatures(
    canonicalModifiers,
    normalizedKey,
  );
  for (const signature of candidateSignatures) {
    if (RESERVED_GLOBAL_DICTATION_SHORTCUTS.has(signature)) {
      return {
        ok: false,
        code: "RESERVED_SHORTCUT",
        message: `Shortcut "${trimmed}" is reserved by the operating system and cannot be used for Global Dictation.`,
      };
    }
  }

  return {
    ok: true,
    accelerator: trimmed,
    canonicalKey: buildCanonicalSignature(canonicalModifiers, normalizedKey),
  };
}

export function assertValidGlobalDictationShortcut(raw: string): string {
  const result = validateGlobalDictationShortcut(raw);
  if (!result.ok) {
    throw new GlobalDictationShortcutError(result.code, result.message);
  }
  return result.accelerator;
}

export function isAllowedGlobalDictationShortcut(raw: string): boolean {
  return validateGlobalDictationShortcut(raw).ok;
}
