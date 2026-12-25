// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const appDir = resolve(fileURLToPath(new URL(".", import.meta.url)));
const visualThemeCss = readFileSync(
  resolve(appDir, "visual-theme.css"),
  "utf8",
);
const globalsCss = readFileSync(resolve(appDir, "globals.css"), "utf8");

function hslToRgb(
  h: number,
  sPct: number,
  lPct: number,
): [number, number, number] {
  const s = sPct / 100;
  const l = lPct / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r: number;
  let g: number;
  let b: number;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [r + m, g + m, b + m];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const channel = (v: number) =>
    v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(
  fg: [number, number, number],
  bg: [number, number, number],
): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function composite(
  fg: [number, number, number],
  alpha: number,
  bg: [number, number, number],
): [number, number, number] {
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

function parseHslToken(block: string, token: string): [number, number, number] {
  const match = block.match(
    new RegExp(`${token}:\\s*([\\d.]+)\\s+([\\d.]+)%\\s+([\\d.]+)%`, "u"),
  );
  expect(match, `Missing HSL token ${token}`).not.toBeNull();
  return hslToRgb(Number(match![1]), Number(match![2]), Number(match![3]));
}

function parseAlphaToken(block: string, token: string): number {
  const match = block.match(
    new RegExp(`${token}:\\s*hsl\\([^/]+/\\s*([\\d.]+)\\s*\\)`, "u"),
  );
  expect(match, `Missing alpha token ${token}`).not.toBeNull();
  return Number(match![1]);
}

describe("visual-theme.css contrast and globals.css laptop layout guards", () => {
  it("meets WCAG AA (>= 4.5:1) for Town Dark destructive badges and light/dark input placeholders", () => {
    const darkStart = visualThemeCss.indexOf(':root[data-theme="dark"]');
    expect(darkStart).toBeGreaterThan(0);
    const lightBlock = visualThemeCss.slice(0, darkStart);
    const darkBlock = visualThemeCss.slice(darkStart);

    // Town Dark destructive badge foreground on coral destructive background.
    const darkDestructive = parseHslToken(darkBlock, "--town-destructive");
    const darkDestructiveFg = parseHslToken(
      darkBlock,
      "--town-destructive-foreground",
    );
    expect(
      contrastRatio(darkDestructiveFg, darkDestructive),
    ).toBeGreaterThanOrEqual(4.5);

    // Light placeholder text over card and muted surfaces.
    const lightFg = parseHslToken(lightBlock, "--town-foreground");
    const lightCard = parseHslToken(lightBlock, "--town-card");
    const lightMuted = parseHslToken(lightBlock, "--town-muted");
    const lightPlaceholderAlpha = parseAlphaToken(
      lightBlock,
      "--app-placeholder",
    );
    expect(
      contrastRatio(
        composite(lightFg, lightPlaceholderAlpha, lightCard),
        lightCard,
      ),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(
        composite(lightFg, lightPlaceholderAlpha, lightMuted),
        lightMuted,
      ),
    ).toBeGreaterThanOrEqual(4.5);

    // Dark placeholder text over card and muted surfaces.
    const darkFg = parseHslToken(darkBlock, "--town-foreground");
    const darkCard = parseHslToken(darkBlock, "--town-card");
    const darkMuted = parseHslToken(darkBlock, "--town-muted");
    const darkPlaceholderAlpha = parseAlphaToken(
      darkBlock,
      "--app-placeholder",
    );
    expect(
      contrastRatio(
        composite(darkFg, darkPlaceholderAlpha, darkCard),
        darkCard,
      ),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(
        composite(darkFg, darkPlaceholderAlpha, darkMuted),
        darkMuted,
      ),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps dark layers distinct and text readable through the selected row", () => {
    const dark = visualThemeCss.slice(
      visualThemeCss.indexOf(':root[data-theme="dark"]'),
    );
    const layers = ["background", "sidebar", "card", "popover", "muted"];
    let previous = 0;
    for (const layer of layers) {
      const surface = parseHslToken(dark, `--town-${layer}`);
      const luminance = relativeLuminance(surface);
      expect(luminance, layer).toBeGreaterThan(previous);
      previous = luminance;
      for (const role of [
        "foreground",
        "secondary-foreground",
        "muted-foreground",
        "info",
        "send",
      ]) {
        const ink = parseHslToken(dark, `--town-${role}`);
        expect(
          contrastRatio(ink, surface),
          `${role} on ${layer}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
    const onAction = parseHslToken(dark, "--town-primary-foreground");
    for (const role of ["primary", "send", "send-hover"]) {
      const fill = parseHslToken(dark, `--town-${role}`);
      expect(contrastRatio(onAction, fill), role).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("protects >= 380px chat width and uses a 70rem (1120px) overlay breakpoint for the right sidebar", () => {
    expect(globalsCss).toContain(
      "--panel-sidebar-clamp: max(0px, min(100%, calc(100% - 23.75rem)));",
    );
    expect(globalsCss).toMatch(
      /@media\s*\(max-width:\s*70rem\)\s*\{[\s\S]*?\.app-room-layout\s+\.panel-sidebar/u,
    );
  });

  it("binds Tailwind v4 dark: variant to LingerX data-theme=dark after @import rules", () => {
    const visualImportIdx = globalsCss.indexOf('@import "./visual-theme.css";');
    const customVariantIdx = globalsCss.indexOf(
      '@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *));',
    );
    expect(visualImportIdx).toBeGreaterThan(-1);
    expect(customVariantIdx).toBeGreaterThan(visualImportIdx);
  });

  it("keeps Pure Black OLED canvas at #000000 below elevated card surfaces and calibrates dark/OLED guide artwork", () => {
    const librarySurfaceCss = readFileSync(
      resolve(appDir, "library-surface.css"),
      "utf8",
    );
    const wikiHomeCss = readFileSync(
      resolve(appDir, "../features/wiki/wiki-home-page.css"),
      "utf8",
    );

    const oledStart = visualThemeCss.indexOf(
      ':root[data-theme="dark"][data-theme-variant="black"]',
    );
    expect(oledStart).toBeGreaterThan(0);
    const oledEnd = visualThemeCss.indexOf("}", oledStart);
    const oledBlock = visualThemeCss.slice(oledStart, oledEnd);

    // Pure Black OLED canvas must remain true #000000 while card surfaces lift above it.
    expect(oledBlock).toContain("--town-background: 0 0% 0%;");
    expect(oledBlock).toContain("--town-card: 0 0% 6.5%;");
    expect(oledBlock).toContain("--app-guide-art-filter:");
    expect(oledBlock).toContain("--app-guide-art-scrim:");
    expect(oledBlock).toContain("--app-guide-art-bg:");

    // Town Dark must also calibrate guide artwork filter and scrim.
    const darkStart = visualThemeCss.indexOf(':root[data-theme="dark"]');
    const darkBlock = visualThemeCss.slice(darkStart, oledStart);
    expect(darkBlock).toContain("--app-guide-art-filter:");
    expect(darkBlock).toContain("--app-guide-art-scrim:");

    // Work Items surface class must paint L0 --app-canvas instead of L1 --app-work-surface.
    expect(globalsCss).toMatch(
      /\.work-items-surface\s*\{\s*background:\s*var\(--app-canvas\);/u,
    );

    // Library & Wiki guide artwork selectors consume the calibrated theme tokens.
    expect(librarySurfaceCss).toContain("filter: var(--app-guide-art-filter);");
    expect(librarySurfaceCss).toContain(
      "background: var(--app-guide-art-scrim);",
    );
    expect(wikiHomeCss).toContain("filter: var(--app-guide-art-filter);");
    expect(wikiHomeCss).toContain("background: var(--app-guide-art-scrim);");
  });
});
