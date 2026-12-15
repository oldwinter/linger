import symbolsNerdFontSubsetUrl from "./assets/SymbolsNerdFontMono-subset.woff2?url";
import { readPreference, writePreference } from "./terminal-project";

export const XTERM_FONT_SIZE_STORAGE_KEY = "linger.terminal.fontSize.v1";
export const XTERM_FONT_SIZE_EVENT = "linger:terminal-font-size";
export const DEFAULT_XTERM_FONT_SIZE = 13;
export const MIN_XTERM_FONT_SIZE = 10;
export const MAX_XTERM_FONT_SIZE = 24;

let terminalFontsPromise: Promise<void> | null = null;

export function clampXtermFontSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_XTERM_FONT_SIZE;
  return Math.max(
    MIN_XTERM_FONT_SIZE,
    Math.min(MAX_XTERM_FONT_SIZE, Math.round(size)),
  );
}

export function readTerminalFontSize(): number {
  const raw = readPreference(XTERM_FONT_SIZE_STORAGE_KEY);
  if (!raw) return DEFAULT_XTERM_FONT_SIZE;
  const parsed = Number(raw);
  return Number.isFinite(parsed)
    ? clampXtermFontSize(parsed)
    : DEFAULT_XTERM_FONT_SIZE;
}

export function writeTerminalFontSize(size: number): number {
  const clamped = clampXtermFontSize(size);
  writePreference(XTERM_FONT_SIZE_STORAGE_KEY, String(clamped));
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<number>(XTERM_FONT_SIZE_EVENT, { detail: clamped }),
    );
  }
  return clamped;
}

/**
 * Lazily loads the bundled `JetBrains Mono Variable` and `Symbols Nerd Font Mono`
 * terminal webfont subsets on first xterm mount so initial Web/Room bundles pay
 * zero font weight while macOS, Windows, and Linux terminals render identically.
 */
export function ensureTerminalFontsLoaded(): Promise<void> {
  if (terminalFontsPromise) {
    return terminalFontsPromise;
  }
  terminalFontsPromise = (async () => {
    const tasks: Promise<unknown>[] = [
      import("@fontsource-variable/jetbrains-mono").catch(() => undefined),
    ];

    if (
      typeof document !== "undefined" &&
      typeof FontFace !== "undefined" &&
      "fonts" in document &&
      symbolsNerdFontSubsetUrl
    ) {
      const alreadyRegistered = [...document.fonts].some(
        (face) =>
          face.family.replace(/^["']|["']$/gu, "") === "Symbols Nerd Font Mono",
      );
      if (!alreadyRegistered) {
        try {
          const face = new FontFace(
            "Symbols Nerd Font Mono",
            `url("${symbolsNerdFontSubsetUrl}") format("woff2")`,
            {
              display: "swap",
              style: "normal",
              weight: "400",
            },
          );
          document.fonts.add(face);
          tasks.push(face.load().catch(() => undefined));
        } catch {
          // Non-browser or mocked DOM environments fall back cleanly.
        }
      }
    }

    await Promise.all(tasks);
    if (typeof document !== "undefined" && "fonts" in document) {
      const fonts = document.fonts as FontFaceSet | undefined;
      if (fonts) {
        await Promise.all([
          fonts
            .load('400 13px "JetBrains Mono Variable"')
            .catch(() => undefined),
          fonts
            .load('700 13px "JetBrains Mono Variable"')
            .catch(() => undefined),
          fonts
            .load('400 13px "Symbols Nerd Font Mono"')
            .catch(() => undefined),
        ]);
        await fonts.ready.catch(() => undefined);
      }
    }
  })();
  return terminalFontsPromise;
}
