import { CINEMA_PALETTE } from "./handoff-lanes";

/**
 * Independent 2.5D Day-Night Cinema Palette for the 10-second overnight
 * timelapse canvas. Uses the unified WCAG AA/AAA visual dictionary so Town Light
 * never washes midnight frames into a white-paper fog, while keeping active web
 * font stacks synchronized with the root document.
 */
export interface TimelapseThemePalette {
  readonly isDark: boolean;
  readonly avatarInitialForeground: string;
  readonly canvas: string;
  readonly surface: string;
  readonly surfaceSoft: string;
  readonly nightVeil: string;
  readonly dawnGlow: string;
  readonly ink: string;
  readonly muted: string;
  readonly border: string;
  readonly info: string;
  readonly success: string;
  readonly warning: string;
  readonly danger: string;
  readonly primaryForeground: string;
  readonly fontSans: string;
  readonly fontSlab: string;
  // 2.0 Cinema Day-Night & Wood Architecture tokens
  readonly shellBg: string;
  readonly nightSkyTop: string;
  readonly nightSkyMid: string;
  readonly nightSkyHorizon: string;
  readonly preDawnTop: string;
  readonly preDawnMid: string;
  readonly preDawnHorizon: string;
  readonly dawnSkyTop: string;
  readonly dawnSkyMid: string;
  readonly dawnSkyHorizon: string;
  readonly dawnBeam: string;
  readonly dawnMote: string;
  readonly woodFloor: string;
  readonly woodFloorPlank: string;
  readonly woodFloorSeam: string;
  readonly deskSurface: string;
  readonly deskBevel: string;
  readonly deskExtrusion: string;
  readonly cardBg: string;
  readonly cardBgAlpha: string;
  readonly ivoryBg: string;
  readonly ivoryPrimary: string;
  readonly ivorySecondary: string;
  readonly ivoryAmber: string;
  readonly protocolCopper: string;
  readonly floorShadow: string;
}

function readToken(
  styles: CSSStyleDeclaration | null,
  property: string,
  fallback: string,
): string {
  const value = styles?.getPropertyValue(property).trim();
  return value && value.length > 0 ? value : fallback;
}

/**
 * Resolves the unified 2.5D Day-Night Cinema Palette for Canvas rendering.
 * Preserves live root typography (`--app-font-sans`, `--app-font-slab`) and
 * theme flag while guaranteeing identical cinema-grade night-to-dawn contrast
 * in both Town Light and Town Dark.
 */
export function readTimelapseThemePalette(
  root: HTMLElement | null = typeof document !== "undefined"
    ? document.documentElement
    : null,
): TimelapseThemePalette {
  const isDark = root?.getAttribute("data-theme") === "dark";
  const styles =
    root &&
    typeof window !== "undefined" &&
    typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(root)
      : null;

  return {
    avatarInitialForeground: "hsl(0 0% 100%)",
    border: CINEMA_PALETTE.cardBorder,
    canvas: CINEMA_PALETTE.shellBg,
    cardBg: CINEMA_PALETTE.cardBg,
    cardBgAlpha: CINEMA_PALETTE.cardBgAlpha,
    danger: CINEMA_PALETTE.stateError,
    dawnBeam: CINEMA_PALETTE.dawnBeam,
    dawnGlow: CINEMA_PALETTE.dawnBeam,
    dawnMote: CINEMA_PALETTE.dawnMote,
    dawnSkyHorizon: CINEMA_PALETTE.dawnSkyHorizon,
    dawnSkyMid: CINEMA_PALETTE.dawnSkyMid,
    dawnSkyTop: CINEMA_PALETTE.dawnSkyTop,
    deskBevel: CINEMA_PALETTE.deskBevel,
    deskExtrusion: CINEMA_PALETTE.deskExtrusion,
    deskSurface: CINEMA_PALETTE.deskSurface,
    floorShadow: CINEMA_PALETTE.floorShadow,
    fontSans: readToken(
      styles,
      "--app-font-sans",
      'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
    ),
    fontSlab: readToken(
      styles,
      "--app-font-slab",
      'ui-serif, Georgia, Cambria, "Times New Roman", serif',
    ),
    info: CINEMA_PALETTE.stateWorking,
    ink: CINEMA_PALETTE.textPrimary,
    isDark,
    ivoryAmber: CINEMA_PALETTE.ivoryAmber,
    ivoryBg: CINEMA_PALETTE.ivoryBg,
    ivoryPrimary: CINEMA_PALETTE.ivoryPrimary,
    ivorySecondary: CINEMA_PALETTE.ivorySecondary,
    muted: CINEMA_PALETTE.textSecondary,
    nightSkyHorizon: CINEMA_PALETTE.nightSkyHorizon,
    nightSkyMid: CINEMA_PALETTE.nightSkyMid,
    nightSkyTop: CINEMA_PALETTE.nightSkyTop,
    nightVeil: "rgba(17, 17, 15, 0.38)",
    preDawnHorizon: CINEMA_PALETTE.preDawnHorizon,
    preDawnMid: CINEMA_PALETTE.preDawnMid,
    preDawnTop: CINEMA_PALETTE.preDawnTop,
    primaryForeground: CINEMA_PALETTE.textPrimary,
    protocolCopper: CINEMA_PALETTE.protocolCopper,
    shellBg: CINEMA_PALETTE.shellBg,
    success: CINEMA_PALETTE.stateDone,
    surface: CINEMA_PALETTE.cardBg,
    surfaceSoft: "#23231F",
    warning: CINEMA_PALETTE.stateNeedsYou,
    woodFloor: CINEMA_PALETTE.woodFloor,
    woodFloorPlank: CINEMA_PALETTE.woodFloorPlank,
    woodFloorSeam: CINEMA_PALETTE.woodFloorSeam,
  };
}

/** Observes `<html data-theme>` changes so the replay canvas repaints live on theme toggle. */
export function subscribeThemePaletteChanges(onChange: () => void): () => void {
  if (
    typeof document === "undefined" ||
    typeof MutationObserver === "undefined"
  ) {
    return () => {};
  }
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.attributeName === "data-theme") {
        onChange();
        return;
      }
    }
  });
  observer.observe(document.documentElement, {
    attributeFilter: ["data-theme"],
    attributes: true,
  });
  return () => observer.disconnect();
}
