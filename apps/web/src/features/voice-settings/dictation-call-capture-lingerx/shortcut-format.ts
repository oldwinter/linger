import type { DesktopPlatform } from "@/app/desktop-shell";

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

// Mirrors apps/desktop/src/main/global-dictation-lingerx/shortcut-policy.ts 1:1.
export const RESERVED_DICTATION_SHORTCUTS: ReadonlySet<string> = new Set([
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
]);

const BARE_MODIFIER_KEYS = new Set([
  "Alt",
  "AltGraph",
  "CapsLock",
  "Control",
  "Dead",
  "Meta",
  "OS",
  "Shift",
  "Unidentified",
]);

const CODE_KEY_TOKENS: Readonly<Record<string, string>> = {
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  Backquote: "`",
  Backslash: "\\",
  Backspace: "Backspace",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Delete: "Delete",
  End: "End",
  Enter: "Return",
  Equal: "=",
  Escape: "Escape",
  Home: "Home",
  Insert: "Insert",
  Minus: "-",
  PageDown: "PageDown",
  PageUp: "PageUp",
  Period: ".",
  Quote: "'",
  Semicolon: ";",
  Slash: "/",
  Space: "Space",
  Tab: "Tab",
};

const KEY_FALLBACK_TOKENS: Readonly<Record<string, string>> = {
  " ": "Space",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  Backspace: "Backspace",
  Delete: "Delete",
  End: "End",
  Enter: "Return",
  Escape: "Escape",
  Home: "Home",
  Insert: "Insert",
  PageDown: "PageDown",
  PageUp: "PageUp",
  Tab: "Tab",
};

export type DictationShortcutErrorCode = "INVALID_FORMAT" | "RESERVED_SHORTCUT";

export type DictationShortcutValidation =
  | {
      readonly ok: true;
      readonly accelerator: string;
      readonly canonicalKey: string;
    }
  | {
      readonly ok: false;
      readonly code: DictationShortcutErrorCode;
    };

export type DictationShortcutCaptureResult =
  | { readonly kind: "ignored" }
  | { readonly kind: "cancel" }
  | { readonly kind: "valid"; readonly accelerator: string }
  | { readonly kind: "error"; readonly code: DictationShortcutErrorCode };

export interface ShortcutKeyboardLike {
  readonly altKey?: boolean;
  readonly code?: string;
  readonly ctrlKey?: boolean;
  readonly isComposing?: boolean;
  readonly key?: string;
  readonly keyCode?: number;
  readonly metaKey?: boolean;
  readonly repeat?: boolean;
  readonly shiftKey?: boolean;
}

export function isImeCompositionEvent(event: {
  readonly isComposing?: boolean;
  readonly key?: string;
  readonly keyCode?: number;
}): boolean {
  return (
    Boolean(event.isComposing) ||
    event.keyCode === 229 ||
    event.key === "Process"
  );
}

export function isBareModifierKey(key: string): boolean {
  return BARE_MODIFIER_KEYS.has(key);
}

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
  if (!modifiers.includes("commandorcontrol")) {
    return [buildCanonicalSignature(modifiers, key)];
  }
  const rest = modifiers.filter((mod) => mod !== "commandorcontrol");
  return [
    buildCanonicalSignature([...rest, "command"], key),
    buildCanonicalSignature([...rest, "control"], key),
  ];
}

export function validateDictationShortcut(
  raw: string,
): DictationShortcutValidation {
  if (typeof raw !== "string" || hasAsciiControlChars(raw)) {
    return { ok: false, code: "INVALID_FORMAT" };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || /\s/u.test(trimmed)) {
    return { ok: false, code: "INVALID_FORMAT" };
  }
  const parts = trimmed.split("+");
  if (parts.length < 2) {
    return { ok: false, code: "INVALID_FORMAT" };
  }
  const rawKey = parts[parts.length - 1] ?? "";
  const rawModifiers = parts.slice(0, -1);
  if (!KEY_TOKEN_RE.test(rawKey)) {
    return { ok: false, code: "INVALID_FORMAT" };
  }

  const canonicalModifiers: CanonicalModifier[] = [];
  const seenCanonical = new Set<CanonicalModifier>();
  let hasPrimaryModifier = false;
  for (const mod of rawModifiers) {
    const canonical = MODIFIER_CANONICAL_MAP[mod.toLowerCase()];
    if (!canonical || seenCanonical.has(canonical)) {
      return { ok: false, code: "INVALID_FORMAT" };
    }
    seenCanonical.add(canonical);
    canonicalModifiers.push(canonical);
    if (canonical !== "shift") hasPrimaryModifier = true;
  }

  if (!hasPrimaryModifier) {
    return { ok: false, code: "INVALID_FORMAT" };
  }

  const normalizedKey = normalizeKeyToken(rawKey);
  for (const signature of expandReservedCheckSignatures(
    canonicalModifiers,
    normalizedKey,
  )) {
    if (RESERVED_DICTATION_SHORTCUTS.has(signature)) {
      return { ok: false, code: "RESERVED_SHORTCUT" };
    }
  }

  return {
    ok: true,
    accelerator: trimmed,
    canonicalKey: buildCanonicalSignature(canonicalModifiers, normalizedKey),
  };
}

function keyTokenFromKeyboardEvent(event: ShortcutKeyboardLike): string | null {
  const code = event.code ?? "";
  if (code) {
    if (/^Key[A-Z]$/u.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/u.test(code)) return code.slice(5);
    if (/^F(?:[1-9]|1[0-9]|2[0-4])$/u.test(code)) return code;
    const mappedCode = CODE_KEY_TOKENS[code];
    if (mappedCode) return mappedCode;
  }
  const key = event.key ?? "";
  const mappedKey = KEY_FALLBACK_TOKENS[key];
  if (mappedKey) return mappedKey;
  if (/^F(?:[1-9]|1[0-9]|2[0-4])$/iu.test(key)) {
    return key.toUpperCase();
  }
  if (key.length === 1 && /^[a-z0-9\-=[\]\\;',./`]$/iu.test(key)) {
    return key.toUpperCase();
  }
  return null;
}

/**
 * Converts a live KeyboardEvent during shortcut recording into a validated
 * accelerator, a bare-Escape cancel signal, an ignored IME/modifier event,
 * or a local policy error matching desktop `shortcut-policy.ts`.
 */
export function captureDictationShortcutEvent(
  event: ShortcutKeyboardLike,
  platform: DesktopPlatform,
): DictationShortcutCaptureResult {
  if (event.repeat || isImeCompositionEvent(event)) {
    return { kind: "ignored" };
  }
  const key = event.key ?? "";
  const hasAnyModifier = Boolean(
    event.metaKey || event.ctrlKey || event.altKey || event.shiftKey,
  );
  if ((key === "Escape" || event.code === "Escape") && !hasAnyModifier) {
    return { kind: "cancel" };
  }
  if (isBareModifierKey(key)) {
    return { kind: "ignored" };
  }
  const keyToken = keyTokenFromKeyboardEvent(event);
  if (!keyToken) {
    return { kind: "error", code: "INVALID_FORMAT" };
  }

  const modifiers: string[] = [];
  if (platform === "darwin") {
    if (event.metaKey && event.ctrlKey) {
      modifiers.push("Command", "Control");
    } else if (event.metaKey) {
      modifiers.push("CommandOrControl");
    } else if (event.ctrlKey) {
      modifiers.push("Control");
    }
  } else {
    if (event.ctrlKey) modifiers.push("CommandOrControl");
    if (event.metaKey) modifiers.push("Super");
  }
  if (event.altKey) modifiers.push("Alt");
  if (event.shiftKey) modifiers.push("Shift");

  if (modifiers.length === 0) {
    return { kind: "error", code: "INVALID_FORMAT" };
  }

  const candidate = [...modifiers, keyToken].join("+");
  const validated = validateDictationShortcut(candidate);
  if (!validated.ok) {
    return { kind: "error", code: validated.code };
  }
  return { kind: "valid", accelerator: validated.accelerator };
}

function formatKeyCapToken(token: string, platform: DesktopPlatform): string {
  const mac = platform === "darwin";
  const lower = token.toLowerCase();
  if (lower === "commandorcontrol" || lower === "cmdorctrl") {
    return mac ? "\u2318" : "Ctrl";
  }
  if (lower === "command" || lower === "cmd") {
    return mac ? "\u2318" : "Super";
  }
  if (lower === "control" || lower === "ctrl") {
    return mac ? "\u2303" : "Ctrl";
  }
  if (lower === "alt" || lower === "option") {
    return mac ? "\u2325" : "Alt";
  }
  if (lower === "altgr") {
    return mac ? "\u2325" : "AltGr";
  }
  if (lower === "shift") {
    return mac ? "\u21e7" : "Shift";
  }
  if (lower === "super" || lower === "meta") {
    return mac ? "\u2318" : platform === "win32" ? "Win" : "Super";
  }
  if (lower === "up") return "\u2191";
  if (lower === "down") return "\u2193";
  if (lower === "left") return "\u2190";
  if (lower === "right") return "\u2192";
  if (lower === "return" || lower === "enter") return "Enter";
  if (lower === "escape" || lower === "esc") return "Esc";
  if (lower === "space") return "Space";
  if (lower === "plus") return "+";
  if (token.length === 1) return token.toUpperCase();
  return token;
}

/**
 * Formats an accelerator for display:
 * - macOS: `⌘ ⌥ ⇧ D`
 * - Windows / Linux: `Ctrl + Alt + Shift + D`
 */
export function formatDictationShortcutDisplay(
  accelerator: string,
  platform: DesktopPlatform,
): { readonly tokens: readonly string[]; readonly text: string } {
  const tokens = accelerator
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => formatKeyCapToken(part, platform));
  return {
    tokens,
    text: platform === "darwin" ? tokens.join(" ") : tokens.join(" + "),
  };
}

export function classifyShortcutSaveError(
  error: unknown,
): DictationShortcutErrorCode | "SAVE_FAILED" {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (code === "RESERVED_SHORTCUT" || code === "INVALID_FORMAT") {
      return code;
    }
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  if (message.includes("RESERVED_SHORTCUT")) return "RESERVED_SHORTCUT";
  if (message.includes("INVALID_FORMAT")) return "INVALID_FORMAT";
  return "SAVE_FAILED";
}
