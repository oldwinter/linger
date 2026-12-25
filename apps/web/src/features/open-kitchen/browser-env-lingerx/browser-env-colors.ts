// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import type { CSSProperties } from "react";

import type { BrowserEnvironmentColor } from "../open-kitchen-types";

export const BROWSER_ENV_COLOR_ORDER: readonly BrowserEnvironmentColor[] = [
  "blue",
  "green",
  "orange",
  "red",
  "purple",
  "pink",
  "teal",
  "yellow",
];

export interface BrowserEnvColorStyle {
  readonly hex: string;
  readonly dotStyle: CSSProperties;
  readonly badgeStyle: CSSProperties;
  readonly ringStyle: CSSProperties;
}

const COLOR_HEX: Readonly<Record<BrowserEnvironmentColor | "neutral", string>> =
  {
    neutral: "#8c8c96",
    blue: "#3b82f6",
    green: "#10b981",
    orange: "#f97316",
    red: "#f43f5e",
    purple: "#a855f7",
    pink: "#ec4899",
    teal: "#14b8a6",
    yellow: "#eab308",
  };

function makeColorStyle(hex: string, isNeutral = false): BrowserEnvColorStyle {
  return {
    hex,
    dotStyle: { backgroundColor: hex },
    badgeStyle: isNeutral
      ? {}
      : {
          backgroundColor: `color-mix(in srgb, ${hex} 12%, transparent)`,
          borderColor: `color-mix(in srgb, ${hex} 34%, transparent)`,
        },
    ringStyle: {
      boxShadow: `0 0 0 2px color-mix(in srgb, ${hex} 50%, transparent)`,
    },
  };
}

const COLOR_STYLES: Readonly<
  Record<BrowserEnvironmentColor | "neutral", BrowserEnvColorStyle>
> = {
  neutral: makeColorStyle(COLOR_HEX.neutral, true),
  blue: makeColorStyle(COLOR_HEX.blue),
  green: makeColorStyle(COLOR_HEX.green),
  orange: makeColorStyle(COLOR_HEX.orange),
  red: makeColorStyle(COLOR_HEX.red),
  purple: makeColorStyle(COLOR_HEX.purple),
  pink: makeColorStyle(COLOR_HEX.pink),
  teal: makeColorStyle(COLOR_HEX.teal),
  yellow: makeColorStyle(COLOR_HEX.yellow),
};

/**
 * Returns the visual swatch styles for a browser environment color, strictly
 * guarding against prototype keys and unknown color strings while keeping zero
 * extra Tailwind utility classes in the global CSS bundle.
 */
export function getBrowserEnvColorStyle(
  color: string | undefined,
): BrowserEnvColorStyle {
  if (typeof color === "string" && Object.hasOwn(COLOR_STYLES, color)) {
    return COLOR_STYLES[color as BrowserEnvironmentColor | "neutral"];
  }
  return COLOR_STYLES.neutral;
}
