import type {
  WorldRadioGlobeThemePreference,
  WorldRadioResolvedGlobeTheme,
} from "./types";

export interface WorldRadioThemePalette {
  readonly id: WorldRadioResolvedGlobeTheme;
  readonly isDark: boolean;
  readonly stageBg: string;
  readonly stageVignette: string;
  readonly oceanCenter: string;
  readonly oceanEdge: string;
  readonly graticule: string;
  readonly landFill: string;
  readonly landStroke: string;
  readonly landDotDay: string;
  readonly landDotNight: string;
  readonly lockedCountryFill: string;
  readonly lockedCountryStroke: string;
  readonly nightOverlay: string;
  readonly terminatorStroke: string;
  readonly rimStroke: string;
  readonly stationDot: string;
  readonly stationDotCluster: string;
  readonly activeDot: string;
  readonly activeRing: string;
  readonly favoritePin: string;
  readonly reticleStroke: string;
  readonly ink: string;
  readonly inkMuted: string;
  readonly accent: string;
  readonly sealStroke: string;
  readonly swatchBg: string;
  readonly swatchRing: string;
}

export const WORLD_RADIO_THEME_PALETTES: Readonly<
  Record<WorldRadioResolvedGlobeTheme, WorldRadioThemePalette>
> = {
  "nocturne-brass": {
    id: "nocturne-brass",
    isDark: true,
    stageBg: "#0C0C0B",
    stageVignette: "#161411",
    oceanCenter: "#1B1A16",
    oceanEdge: "#0E0E0C",
    graticule: "rgba(232, 218, 185, 0.08)",
    landFill: "#25231E",
    landStroke: "rgba(218, 198, 152, 0.25)",
    landDotDay: "rgba(228, 210, 168, 0.45)",
    landDotNight: "rgba(182, 165, 132, 0.18)",
    lockedCountryFill: "rgba(229, 169, 59, 0.22)",
    lockedCountryStroke: "#E5A93B",
    nightOverlay: "rgba(5, 5, 4, 0.44)",
    terminatorStroke: "rgba(229, 169, 59, 0.30)",
    rimStroke: "rgba(232, 218, 185, 0.24)",
    stationDot: "rgba(236, 223, 192, 0.56)",
    stationDotCluster: "rgba(236, 223, 192, 0.80)",
    activeDot: "#E5A93B",
    activeRing: "rgba(229, 169, 59, 0.65)",
    favoritePin: "#DE6B48",
    reticleStroke: "rgba(232, 218, 185, 0.65)",
    ink: "#F3EFE6",
    inkMuted: "#A09A8E",
    accent: "#E5A93B",
    sealStroke: "rgba(229, 169, 59, 0.72)",
    swatchBg: "#1A1814",
    swatchRing: "#E5A93B",
  },
  "dotscape-glass": {
    id: "dotscape-glass",
    isDark: true,
    stageBg: "#0A0D10",
    stageVignette: "#121820",
    oceanCenter: "#141A21",
    oceanEdge: "#0B0F14",
    graticule: "rgba(196, 214, 232, 0.085)",
    landFill: "rgba(198, 216, 234, 0.05)",
    landStroke: "rgba(198, 216, 234, 0.22)",
    landDotDay: "rgba(218, 234, 248, 0.72)",
    landDotNight: "rgba(158, 184, 210, 0.36)",
    lockedCountryFill: "rgba(92, 196, 168, 0.16)",
    lockedCountryStroke: "#5CC4A8",
    nightOverlay: "rgba(4, 7, 11, 0.34)",
    terminatorStroke: "rgba(164, 198, 224, 0.34)",
    rimStroke: "rgba(202, 220, 238, 0.28)",
    stationDot: "rgba(212, 228, 244, 0.62)",
    stationDotCluster: "rgba(212, 228, 244, 0.86)",
    activeDot: "#5CC4A8",
    activeRing: "rgba(92, 196, 168, 0.72)",
    favoritePin: "#E5A93B",
    reticleStroke: "rgba(212, 228, 244, 0.68)",
    ink: "#EEF3F7",
    inkMuted: "#8B9AA8",
    accent: "#5CC4A8",
    sealStroke: "rgba(92, 196, 168, 0.72)",
    swatchBg: "#121820",
    swatchRing: "#5CC4A8",
  },
  "porcelain-ink": {
    id: "porcelain-ink",
    isDark: false,
    stageBg: "#F6F3EC",
    stageVignette: "#EDE8DC",
    oceanCenter: "#EFEAE0",
    oceanEdge: "#E3DCD0",
    graticule: "rgba(28, 27, 25, 0.08)",
    landFill: "#FAF8F2",
    landStroke: "rgba(26, 25, 23, 0.42)",
    landDotDay: "rgba(28, 27, 25, 0.46)",
    landDotNight: "rgba(28, 27, 25, 0.20)",
    lockedCountryFill: "rgba(199, 62, 43, 0.12)",
    lockedCountryStroke: "#C73E2B",
    nightOverlay: "rgba(26, 28, 34, 0.12)",
    terminatorStroke: "rgba(26, 25, 23, 0.26)",
    rimStroke: "rgba(26, 25, 23, 0.34)",
    stationDot: "rgba(38, 36, 33, 0.50)",
    stationDotCluster: "rgba(38, 36, 33, 0.78)",
    activeDot: "#C73E2B",
    activeRing: "rgba(199, 62, 43, 0.62)",
    favoritePin: "#B86B22",
    reticleStroke: "rgba(26, 25, 23, 0.58)",
    ink: "#1B1A18",
    inkMuted: "#6B675E",
    accent: "#C73E2B",
    sealStroke: "rgba(199, 62, 43, 0.78)",
    swatchBg: "#F6F3EC",
    swatchRing: "#C73E2B",
  },
};

export const WORLD_RADIO_THEME_ORDER: readonly WorldRadioResolvedGlobeTheme[] =
  ["nocturne-brass", "dotscape-glass", "porcelain-ink"];

export function resolveWorldRadioGlobeTheme(
  preference: WorldRadioGlobeThemePreference,
  appResolvedTheme: "light" | "dark",
): WorldRadioResolvedGlobeTheme {
  if (preference !== "auto") return preference;
  return appResolvedTheme === "light" ? "porcelain-ink" : "nocturne-brass";
}
