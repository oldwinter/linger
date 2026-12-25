import type { ITheme } from "@xterm/xterm";

import { readStoredThemePreference } from "@/app/theme";

export type XtermResolvedTheme = "light" | "dark" | "black";

const TOWN_LIGHT_XTERM_THEME: ITheme = {
  background: "#fcfcfa",
  foreground: "#1a1916",
  cursor: "#1a1916",
  cursorAccent: "#fcfcfa",
  selectionBackground: "#d8e6f8",
  selectionForeground: "#1a1916",
  selectionInactiveBackground: "#e8e7e0",
  black: "#1a1916",
  red: "#c23b18",
  green: "#2f6e33",
  yellow: "#946200",
  blue: "#0b67b2",
  magenta: "#7e4696",
  cyan: "#1e6e75",
  white: "#6f6e66",
  brightBlack: "#5c5b53",
  brightRed: "#d94f26",
  brightGreen: "#3f8744",
  brightYellow: "#ad7300",
  brightBlue: "#1d7cc9",
  brightMagenta: "#965eb0",
  brightCyan: "#2b868e",
  brightWhite: "#8e8d83",
};

const TOWN_DARK_XTERM_THEME: ITheme = {
  background: "#0d0e11",
  foreground: "#f5f5f7",
  cursor: "#f5f5f7",
  cursorAccent: "#07080a",
  selectionBackground: "#41444e",
  selectionForeground: "#f5f5f7",
  selectionInactiveBackground: "#252830",
  black: "#6c7280",
  red: "#ff8585",
  green: "#5ed9ac",
  yellow: "#f5bd66",
  blue: "#86baff",
  magenta: "#c7a3f9",
  cyan: "#6dd7dd",
  white: "#c7cad1",
  brightBlack: "#8e929b",
  brightRed: "#ffa3a3",
  brightGreen: "#89e7c6",
  brightYellow: "#ffd699",
  brightBlue: "#aad1ff",
  brightMagenta: "#ddc1ff",
  brightCyan: "#9ae6eb",
  brightWhite: "#f5f5f7",
};

const TOWN_BLACK_XTERM_THEME: ITheme = {
  ...TOWN_DARK_XTERM_THEME,
  background: "#000000",
  cursorAccent: "#000000",
};

export function detectDocumentTheme(): XtermResolvedTheme {
  if (typeof document !== "undefined") {
    const variant = document.documentElement.dataset.themeVariant;
    const attr = document.documentElement.dataset.theme;
    if (variant === "black" && attr !== "light") return "black";
    if (attr === "dark") return "dark";
    if (attr === "light") return "light";
  }
  const stored = readStoredThemePreference();
  if (stored === "light") return "light";
  if (stored === "black") return "black";
  if (stored === "dark") return "dark";
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

/**
 * Builds a complete 16-color Town Light, Town Dark, or Pure Black OLED theme
 * for `@xterm/xterm` so ANSI output remains crisp and WCAG-readable.
 */
export function resolveXtermTheme(mode?: XtermResolvedTheme): ITheme {
  const resolved = mode ?? detectDocumentTheme();
  const base =
    resolved === "black"
      ? TOWN_BLACK_XTERM_THEME
      : resolved === "dark"
        ? TOWN_DARK_XTERM_THEME
        : TOWN_LIGHT_XTERM_THEME;
  return { ...base };
}

export const XTERM_FONT_FAMILY =
  '"JetBrains Mono Variable", "JetBrains Mono", "Symbols Nerd Font Mono", "SF Mono", Menlo, Consolas, "PingFang SC", "Noto Sans Mono CJK SC", "Microsoft YaHei Mono", ui-monospace, SFMono-Regular, monospace';

/**
 * Returns crisp theme-matched decoration colors for `@xterm/addon-search`.
 */
export function resolveXtermSearchDecorations(mode?: XtermResolvedTheme) {
  const resolved = mode ?? detectDocumentTheme();
  if (resolved === "dark" || resolved === "black") {
    return {
      matchBackground: "#3b3522",
      matchBorder: "#6b5a2b",
      matchOverviewRuler: "#a68a3d",
      activeMatchBackground: "#d97706",
      activeMatchBorder: "#f5bd66",
      activeMatchColorOverviewRuler: "#f5bd66",
    };
  }
  return {
    matchBackground: "#fdecc8",
    matchBorder: "#d6b05c",
    matchOverviewRuler: "#b8871c",
    activeMatchBackground: "#f5a64b",
    activeMatchBorder: "#946200",
    activeMatchColorOverviewRuler: "#946200",
  };
}
