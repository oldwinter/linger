/**
 * Dynamic Town Light/Dark palette resolved live from CSS custom properties on
 * `document.documentElement` so canvas frames match the active theme without
 * hardcoded clashing colors.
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
}

function readToken(
  styles: CSSStyleDeclaration | null,
  property: string,
  fallback: string,
): string {
  const value = styles?.getPropertyValue(property).trim();
  return value && value.length > 0 ? value : fallback;
}

function readHslToken(
  styles: CSSStyleDeclaration | null,
  property: string,
  fallbackTriplet: string,
  alpha?: number,
): string {
  const triplet = readToken(styles, property, fallbackTriplet);
  if (triplet.startsWith("hsl(") || triplet.startsWith("rgb(")) {
    return triplet;
  }
  return alpha === undefined ? `hsl(${triplet})` : `hsl(${triplet} / ${alpha})`;
}

/**
 * Reads all timelapse canvas palette colors from the live root CSS variables.
 * Uses Town Light / Town Dark HSL defaults only when computed styles are empty
 * (for example in unit tests without stylesheets mounted).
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

  const bgTriplet = isDark ? "60 4.8% 8.2%" : "60 20% 99%";
  const cardTriplet = isDark ? "60 5.3% 11.2%" : "0 0% 100%";
  const mutedTriplet = isDark ? "60 5.6% 14.1%" : "60 16% 95%";
  const fgTriplet = isDark ? "50 11.5% 89.8%" : "60 8% 9.4%";
  const mutedFgTriplet = isDark ? "53 4.7% 62.2%" : "55 6% 42.5%";
  const borderTriplet = isDark ? "60 4.5% 17.3%" : "72 9% 92%";
  const infoTriplet = isDark ? "207 90% 62%" : "207 92% 42%";
  const successTriplet = isDark ? "102 45% 54%" : "98 48% 35%";
  const warningTriplet = isDark ? "39 95% 58%" : "37 100% 39%";
  const dangerTriplet = isDark ? "12 85% 60%" : "14 89% 41%";
  const primaryFgTriplet = isDark ? "60 4.8% 8.2%" : "0 0% 100%";

  return {
    // Curated mascot avatar backgrounds are saturated dark/mid tones in both themes,
    // so crisp white guarantees AA/AAA initial legibility in Town Light and Town Dark.
    avatarInitialForeground: "hsl(0 0% 100%)",
    border: readToken(
      styles,
      "--app-border",
      readHslToken(styles, "--town-border", borderTriplet),
    ),
    canvas: readToken(
      styles,
      "--app-canvas",
      readHslToken(styles, "--town-background", bgTriplet),
    ),
    danger: readToken(
      styles,
      "--app-status-danger-text",
      readHslToken(styles, "--town-destructive", dangerTriplet),
    ),
    dawnGlow: readHslToken(
      styles,
      "--town-warning",
      warningTriplet,
      isDark ? 0.16 : 0.14,
    ),
    fontSans: readToken(
      styles,
      "--app-font-sans",
      'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
    ),
    fontSlab: readToken(
      styles,
      "--app-font-slab",
      'Georgia, "Times New Roman", serif',
    ),
    info: readToken(
      styles,
      "--app-info",
      readHslToken(styles, "--town-info", infoTriplet),
    ),
    ink: readToken(
      styles,
      "--app-ink",
      readHslToken(styles, "--town-foreground", fgTriplet),
    ),
    isDark,
    muted: readToken(
      styles,
      "--app-muted",
      readHslToken(styles, "--town-muted-foreground", mutedFgTriplet),
    ),
    nightVeil: readHslToken(
      styles,
      "--town-info",
      infoTriplet,
      isDark ? 0.14 : 0.08,
    ),
    primaryForeground: readHslToken(
      styles,
      "--town-primary-foreground",
      primaryFgTriplet,
    ),
    success: readToken(
      styles,
      "--app-status-success-text",
      readHslToken(styles, "--town-success", successTriplet),
    ),
    surface: readToken(
      styles,
      "--app-surface",
      readHslToken(styles, "--town-card", cardTriplet),
    ),
    surfaceSoft: readToken(
      styles,
      "--app-surface-soft",
      readHslToken(styles, "--town-muted", mutedTriplet),
    ),
    warning: readToken(
      styles,
      "--app-status-warning-text",
      readHslToken(styles, "--town-warning", warningTriplet),
    ),
  };
}

function readThemeSignature(root: HTMLElement): string {
  return `${root.getAttribute("data-theme") ?? ""}|${root.classList.contains("dark") ? "1" : "0"}`;
}

/**
 * Observes theme attribute/class changes on `document.documentElement` so the
 * timelapse canvas repaints immediately when switching between Town Light and
 * Town Dark without reacting to unrelated inline style or layout mutations.
 */
export function subscribeThemePaletteChanges(onChange: () => void): () => void {
  if (
    typeof document === "undefined" ||
    typeof MutationObserver === "undefined"
  ) {
    return () => {};
  }
  const root = document.documentElement;
  let lastSignature = readThemeSignature(root);
  const observer = new MutationObserver(() => {
    const nextSignature = readThemeSignature(root);
    if (nextSignature === lastSignature) return;
    lastSignature = nextSignature;
    onChange();
  });
  observer.observe(root, {
    attributeFilter: ["data-theme", "class"],
    attributes: true,
  });
  return () => observer.disconnect();
}
