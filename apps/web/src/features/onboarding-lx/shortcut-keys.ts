import type { DesktopPlatform } from "@/app/desktop-shell";

const MODIFIER_KEYS = new Set([
  "Alt",
  "AltGraph",
  "CapsLock",
  "Control",
  "Meta",
  "OS",
  "Shift",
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
  Enter: "Return",
  Equal: "=",
  Minus: "-",
  Period: ".",
  Quote: "'",
  Semicolon: ";",
  Slash: "/",
  Space: "Space",
};

/** Splits an Electron accelerator into visual keycap tokens for the active OS. */
export function acceleratorKeycaps(
  accelerator: string,
  platform: DesktopPlatform = "darwin",
): string[] {
  const mac = platform === "darwin";
  return accelerator
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((token) => {
      const lower = token.toLowerCase();
      if (lower === "commandorcontrol" || lower === "cmdorctrl") {
        return mac ? "⌘" : "Ctrl";
      }
      if (lower === "command" || lower === "cmd" || lower === "super") {
        return mac ? "⌘" : "Super";
      }
      if (lower === "control" || lower === "ctrl") return mac ? "⌃" : "Ctrl";
      if (lower === "alt" || lower === "option") return mac ? "⌥" : "Alt";
      if (lower === "shift") return mac ? "⇧" : "Shift";
      if (lower === "space") return "Space";
      if (lower === "return" || lower === "enter") return "↵";
      return token.length === 1 ? token.toUpperCase() : token;
    });
}

export function formatAcceleratorInline(
  accelerator: string,
  platform: DesktopPlatform = "darwin",
): string {
  const caps = acceleratorKeycaps(accelerator, platform);
  return platform === "darwin" ? caps.join("") : caps.join("+");
}

function keyTokenFromEvent(
  event: Pick<KeyboardEvent, "code" | "key">,
): string | null {
  if (event.code) {
    if (/^Key[A-Z]$/u.test(event.code)) return event.code.slice(3);
    if (/^Digit[0-9]$/u.test(event.code)) return event.code.slice(5);
    if (/^F(?:[1-9]|1[0-9]|2[0-4])$/u.test(event.code)) return event.code;
    if (event.code in CODE_KEY_TOKENS) return CODE_KEY_TOKENS[event.code]!;
  }
  if (event.key === " ") return "Space";
  if (event.key.length === 1 && /^[A-Za-z0-9]$/u.test(event.key)) {
    return event.key.toUpperCase();
  }
  return null;
}

/** Captures a valid Electron global accelerator from a KeyboardEvent. */
export function captureAcceleratorFromEvent(
  event: Pick<
    KeyboardEvent,
    "altKey" | "code" | "ctrlKey" | "key" | "metaKey" | "shiftKey"
  >,
  platform: DesktopPlatform = "darwin",
): string | null {
  if (MODIFIER_KEYS.has(event.key)) return null;
  if (event.key === "Escape" || event.key === "Tab") return null;
  const key = keyTokenFromEvent(event);
  if (!key) return null;
  const mods: string[] = [];
  if (event.metaKey) {
    mods.push("CommandOrControl");
    if (event.ctrlKey) mods.push("Control");
  } else if (event.ctrlKey) {
    mods.push(platform === "darwin" ? "Control" : "CommandOrControl");
  }
  if (event.altKey) mods.push("Alt");
  if (event.shiftKey) mods.push("Shift");
  if (
    !mods.some(
      (mod) => mod === "CommandOrControl" || mod === "Control" || mod === "Alt",
    )
  ) {
    return null;
  }
  return [...mods, key].join("+");
}

/** Checks whether a live KeyboardEvent matches the configured Electron accelerator. */
export function matchesAcceleratorEvent(
  event: Pick<
    KeyboardEvent,
    "altKey" | "code" | "ctrlKey" | "key" | "metaKey" | "shiftKey"
  >,
  accelerator: string,
  platform: DesktopPlatform = "darwin",
): boolean {
  const captured = captureAcceleratorFromEvent(event, platform);
  if (!captured) return false;
  return captured.toLowerCase() === accelerator.trim().toLowerCase();
}
