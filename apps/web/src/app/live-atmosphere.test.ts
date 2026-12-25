// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ATMOSPHERE_STORAGE_KEY,
  computeAtmospherePhaseForCoords,
  computeAtmospherePhaseForLocalClock,
  getLiveAtmosphereSnapshot,
  initLiveAtmosphere,
  publishWorldRadioAtmosphereStation,
  resetLiveAtmosphereForTest,
  setLiveAtmosphereCity,
  setLiveAtmosphereEnabled,
  setLiveAtmospherePhaseOverride,
  setLiveAtmosphereSyncWorldRadio,
} from "./live-atmosphere";
import {
  OFFLINE_ATMOSPHERE_CITIES,
  offlineAtmosphereCityLabel,
} from "./live-atmosphere-cities";
import {
  AGENT_AVATAR_KEYS,
  agentAvatarAppearance,
} from "@/features/rooms/members/agent-avatar";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { resetThemeForTest, setThemePreference } from "./theme";

afterEach(() => {
  resetLiveAtmosphereForTest();
  resetThemeForTest();
  resetLanguageForTest();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("Subtle Live Atmosphere (offline solar & World Radio sync)", () => {
  it("computes dawn, noon, dusk, and night cleanly from local wall-clock time without network or geolocation", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(
      computeAtmospherePhaseForLocalClock(new Date(2026, 5, 15, 6, 30)),
    ).toBe("dawn");
    expect(
      computeAtmospherePhaseForLocalClock(new Date(2026, 5, 15, 13, 0)),
    ).toBe("noon");
    expect(
      computeAtmospherePhaseForLocalClock(new Date(2026, 5, 15, 18, 15)),
    ).toBe("dusk");
    expect(
      computeAtmospherePhaseForLocalClock(new Date(2026, 5, 15, 23, 0)),
    ).toBe("night");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("computes astronomical solar phase offline for selected city coordinates", () => {
    // 2026-06-21 03:00 UTC is noon in Tokyo (UTC+9, 12:00 local) and night in New York (23:00 EDT).
    const solsticeUtc = new Date("2026-06-21T03:00:00Z");
    expect(computeAtmospherePhaseForCoords(35.68, 139.69, solsticeUtc)).toBe(
      "noon",
    );
    expect(computeAtmospherePhaseForCoords(40.71, -74.01, solsticeUtc)).toBe(
      "night",
    );
  });

  it("applies DOM attributes, suppresses glow on Pure Black theme, and persists toggles", () => {
    initLiveAtmosphere();
    setLiveAtmospherePhaseOverride("dusk");
    expect(document.documentElement.dataset.atmosphere).toBe("on");
    expect(document.documentElement.dataset.atmospherePhase).toBe("dusk");
    expect(document.documentElement.dataset.atmosphereSource).toBe("manual");

    // Switching to Pure Black theme keeps OLED pure black with zero ambient glow.
    setThemePreference("black");
    expect(getLiveAtmosphereSnapshot().suppressedByBlackTheme).toBe(true);
    expect(getLiveAtmosphereSnapshot().effectiveEnabled).toBe(false);
    expect(document.documentElement.dataset.atmosphere).toBe("off");

    // Returning to dark restores atmosphere automatically.
    setThemePreference("dark");
    expect(getLiveAtmosphereSnapshot().effectiveEnabled).toBe(true);
    expect(document.documentElement.dataset.atmosphere).toBe("on");

    // One-click off toggle persists in storage.
    setLiveAtmosphereEnabled(false);
    expect(document.documentElement.dataset.atmosphere).toBe("off");
    expect(localStorage.getItem(ATMOSPHERE_STORAGE_KEY)).toContain(
      '"enabled":false',
    );
  });

  it("links naturally with World Radio playback and falls back to offline city/local clock when stopped", () => {
    initLiveAtmosphere();
    setLiveAtmosphereCity("tokyo");
    expect(getLiveAtmosphereSnapshot().source).toBe("city");
    expect(getLiveAtmosphereSnapshot().activeCity?.id).toBe("tokyo");

    publishWorldRadioAtmosphereStation({
      city: "Reykjavik",
      countryCode: "IS",
      lat: 64.15,
      lon: -21.94,
    });
    expect(getLiveAtmosphereSnapshot().source).toBe("world-radio");
    expect(getLiveAtmosphereSnapshot().worldRadioStation?.city).toBe(
      "Reykjavik",
    );

    // Turning off World Radio sync returns immediately to the chosen offline city.
    setLiveAtmosphereSyncWorldRadio(false);
    expect(getLiveAtmosphereSnapshot().source).toBe("city");

    // Re-enabling sync and clearing the station returns to city.
    setLiveAtmosphereSyncWorldRadio(true);
    expect(getLiveAtmosphereSnapshot().source).toBe("world-radio");
    publishWorldRadioAtmosphereStation(null);
    expect(getLiveAtmosphereSnapshot().source).toBe("city");
  });

  it("localizes offline atmosphere city names in zh-CN (#1528)", async () => {
    await setLanguage("zh-CN");
    const shanghai = OFFLINE_ATMOSPHERE_CITIES.find((c) => c.id === "shanghai");
    const tokyo = OFFLINE_ATMOSPHERE_CITIES.find((c) => c.id === "tokyo");
    expect(shanghai && offlineAtmosphereCityLabel(shanghai, translate)).toBe(
      zhCN.liveAtmosphere.cityShanghai,
    );
    expect(tokyo && offlineAtmosphereCityLabel(tokyo, translate)).toBe(
      zhCN.liveAtmosphere.cityTokyo,
    );
  });

  it("enforces the complete z-index ladder and per-rule visual-theme.css scoping guards", () => {
    const appDir = path.dirname(fileURLToPath(import.meta.url));
    const webSrcDir = path.resolve(appDir, "..");
    const css = readFileSync(path.resolve(appDir, "visual-theme.css"), "utf8");
    const globalsCss = readFileSync(
      path.resolve(appDir, "globals.css"),
      "utf8",
    );

    const parsedRules = parseCssRules(css);

    // Must render via .app-shell::after (not occluded .app-shell::before) at z-index 46.
    expect(
      parsedRules.some((rule) =>
        rule.selectors.some((sel) => /\.app-shell::before\b/u.test(sel)),
      ),
    ).toBe(false);

    const afterBaseRule = parsedRules.find(
      (rule) =>
        rule.media === null &&
        rule.selectors.length === 1 &&
        rule.selectors[0] === ".app-shell::after",
    );
    expect(afterBaseRule).toBeDefined();
    expect(afterBaseRule!.declarations.get("position")).toBe("fixed");
    expect(afterBaseRule!.declarations.get("inset")).toBe("0 0 auto 0");
    expect(afterBaseRule!.declarations.get("height")).toBe("240px");
    expect(afterBaseRule!.declarations.get("pointer-events")).toBe("none");
    expect(afterBaseRule!.declarations.get("opacity")).toBe("0");
    const afterZ = Number(afterBaseRule!.declarations.get("z-index"));
    expect(afterZ).toBe(46);

    // Parse full z-index ladder directly from source files so any drift fails immediately.
    const roomNavSrc = readFileSync(
      path.resolve(webSrcDir, "features/rooms/room-navigation.tsx"),
      "utf8",
    );
    const navZ = extractTailwindZ(
      roomNavSrc,
      /className=\{`app-navigation [^`]*\bz-(\[?\d+\]?)/u,
    );
    const globalsRules = parseCssRules(globalsCss);
    const webTopbarRule = globalsRules.find((rule) =>
      rule.selectors.some((sel) => sel.endsWith(".app-web-topbar")),
    );
    const webTopbarZ = Number(webTopbarRule?.declarations.get("z-index"));

    const pocketNoteSrc = readFileSync(
      path.resolve(
        webSrcDir,
        "features/rooms/pocket-notes/pocket-note-panel.tsx",
      ),
      "utf8",
    );
    const pocketBackdropZ = extractTailwindZ(
      pocketNoteSrc,
      /bg-black\/25[^\n]*|\bfixed inset-0 z-(\[?\d+\]?) bg-black\/25/u,
    );
    const pocketPanelZ = extractTailwindZ(
      pocketNoteSrc,
      /app-floating-enter fixed z-(\[?\d+\]?)/u,
    );

    const btwCabinSrc = readFileSync(
      path.resolve(webSrcDir, "features/rooms/side-chat/btw-side-cabin.tsx"),
      "utf8",
    );
    const btwMobileZ = extractTailwindZ(
      btwCabinSrc,
      /"fixed inset-0 z-(\[?\d+\]?) flex/u,
    );

    const fileDropSrc = readFileSync(
      path.resolve(webSrcDir, "components/ui/file-drop-target.tsx"),
      "utf8",
    );
    const fileDropZ = extractTailwindZ(
      fileDropSrc,
      /pointer-events-none absolute inset-0 z-(\[?\d+\]?)/u,
    );

    const activityShellSrc = readFileSync(
      path.resolve(
        webSrcDir,
        "features/rooms/action-center/popover-lingerx/activity-popover-shell.tsx",
      ),
      "utf8",
    );
    const activityAnchoredBackdropZ = extractTailwindZ(
      activityShellSrc,
      /panelMode === "overlay" \|\| !isAnchored \? "z-\[58\]" : "z-(\[\d+\])"/u,
    );
    const activityAnchoredPanelZ = extractTailwindZ(
      activityShellSrc,
      /panelMode === "overlay" \|\| !isAnchored \? "z-\[59\]" : "z-(\[\d+\])"/u,
    );

    const debugDrawerSrc = readFileSync(
      path.resolve(
        webSrcDir,
        "features/developer-mode/debug-panel/debug-panel-drawer.tsx",
      ),
      "utf8",
    );
    const debugDrawerZ = extractTailwindZ(
      debugDrawerSrc,
      /className="fixed inset-0 z-(\[?\d+\]?) flex justify-end"/u,
    );

    const actionCenterDrawerSrc = readFileSync(
      path.resolve(
        webSrcDir,
        "features/rooms/action-center/action-center-drawer.tsx",
      ),
      "utf8",
    );
    const actionCenterDrawerZ = extractTailwindZ(
      actionCenterDrawerSrc,
      /className="action-center-backdrop fixed inset-0 z-(\[?\d+\]?) flex justify-start"/u,
    );

    const workItemInspectorSrc = readFileSync(
      path.resolve(
        webSrcDir,
        "features/rooms/chat/direct-room-work-item-inspector.tsx",
      ),
      "utf8",
    );
    const workItemInspectorZ = extractTailwindZ(
      workItemInspectorSrc,
      /work-item-inspector-backdrop fixed inset-0 z-(\[?\d+\]?)/u,
    );

    const workItemMoreMenuSrc = readFileSync(
      path.resolve(webSrcDir, "features/work-items/work-item-more-menu.tsx"),
      "utf8",
    );
    const workItemMoreMenuZ = extractTailwindZ(
      workItemMoreMenuSrc,
      /app-popover-card absolute left-0 top-full z-(\[?\d+\]?)/u,
    );

    const genesisStripSrc = readFileSync(
      path.resolve(
        webSrcDir,
        "features/evolution-atlas/evolution-genesis-strip.tsx",
      ),
      "utf8",
    );
    const genesisStripZ = extractTailwindZ(
      genesisStripSrc,
      /absolute top-\[98px\] z-(\[?\d+\]?)/u,
    );

    const liveCenterControlsSrc = readFileSync(
      path.resolve(
        webSrcDir,
        "features/rooms/action-center/live-center-controls.tsx",
      ),
      "utf8",
    );
    expect(liveCenterControlsSrc).toMatch(/createPortal\(/u);
    const liveCenterFilterZ = extractTailwindZ(
      liveCenterControlsSrc,
      /workspace-scrollbar fixed z-(\[?\d+\]?)/u,
    );

    // Strict ladder: <= 45 < 46 < 47 < 48 < 49 < 50.
    expect(navZ).toBeLessThanOrEqual(45);
    expect(webTopbarZ).toBe(45);
    expect(afterZ).toBeGreaterThan(webTopbarZ);
    expect(pocketBackdropZ).toBe(47);
    expect(pocketPanelZ).toBe(47);
    expect(btwMobileZ).toBe(47);
    expect(fileDropZ).toBe(47);
    expect(pocketPanelZ).toBeGreaterThan(afterZ);
    expect(activityAnchoredBackdropZ).toBe(48);
    expect(activityAnchoredPanelZ).toBe(49);
    expect(activityAnchoredBackdropZ).toBeGreaterThan(pocketPanelZ);
    expect(activityAnchoredPanelZ).toBeGreaterThan(activityAnchoredBackdropZ);
    for (const modalOrPopoverZ of [
      debugDrawerZ,
      actionCenterDrawerZ,
      workItemInspectorZ,
      workItemMoreMenuZ,
      genesisStripZ,
      liveCenterFilterZ,
    ]) {
      expect(modalOrPopoverZ).toBe(50);
      expect(modalOrPopoverZ).toBeGreaterThan(activityAnchoredPanelZ);
    }

    // No :root rule in visual-theme.css may override --desktop-seam or --app-card-shadow
    // (which would leak into non-room pages, right detail panels, and embedded HTML fragments).
    for (const rule of parsedRules) {
      if (
        rule.selectors.some(
          (sel) => sel.startsWith(":root") && !sel.includes(" "),
        )
      ) {
        expect(rule.declarations.has("--desktop-seam")).toBe(false);
        expect(rule.declarations.has("--app-card-shadow")).toBe(false);
      }
    }

    // Every Plan B sidebar/topbar/card immersion rule must carry ALL four scoping guards:
    // @media (min-width: 48rem), [data-atmosphere="on"], :not([data-theme-variant="black"]),
    // and .app-shell:not(:has(.wr-stage)).
    const immersionTargetRe =
      /\.(?:room-secondary-navigation-list|live-center-sidebar-surface|room-surface-card|room-header|app-secondary-navigation|app-primary-navigation|app-navigation|app-web-topbar|another-me-card)\b/u;
    const immersionRules = parsedRules.filter((rule) =>
      rule.selectors.some((sel) => immersionTargetRe.test(sel)),
    );
    expect(immersionRules.length).toBeGreaterThanOrEqual(10);
    for (const rule of immersionRules) {
      expect(
        rule.media,
        `Missing @media (min-width: 48rem) on ${rule.selectors.join(", ")}`,
      ).toBe("(min-width: 48rem)");
      for (const selector of rule.selectors) {
        expect(
          selector,
          `Missing [data-atmosphere="on"] guard on ${selector}`,
        ).toContain('[data-atmosphere="on"]');
        expect(
          selector,
          `Missing :not([data-theme-variant="black"]) guard on ${selector}`,
        ).toContain(':not([data-theme-variant="black"])');
        expect(
          selector,
          `Missing .app-shell:not(:has(.wr-stage)) guard on ${selector}`,
        ).toContain(".app-shell:not(:has(.wr-stage))");
      }
    }

    // Gradient centers sit on the top viewport edge instead of clipped off-screen negative y.
    const atmosphereOnRoot = parsedRules.find(
      (rule) =>
        rule.media === null &&
        rule.selectors.includes(':root[data-atmosphere="on"]'),
    );
    expect(
      atmosphereOnRoot?.declarations.get("--app-atmosphere-glow"),
    ).toContain("at 22% 0%");
    expect(
      atmosphereOnRoot?.declarations.get("--app-atmosphere-glow"),
    ).toContain("at 80% 0%");
    expect(
      atmosphereOnRoot?.declarations.get("--app-atmosphere-glow"),
    ).not.toMatch(/at \d+% -\d+%/u);

    // World Radio full-screen stage, Pure Black OLED, and prefers-reduced-motion guards.
    const wrSuppressRule = parsedRules.find(
      (rule) =>
        rule.media === null &&
        rule.selectors.includes(
          ':root[data-atmosphere="on"] .app-shell:has(.wr-stage)::after',
        ),
    );
    expect(wrSuppressRule?.declarations.get("opacity")).toBe("0");

    const blackSuppressRule = parsedRules.find(
      (rule) =>
        rule.media === null &&
        rule.selectors.includes(
          ':root[data-theme="dark"][data-theme-variant="black"] .app-shell::after',
        ),
    );
    expect(blackSuppressRule?.declarations.get("opacity")).toBe("0");

    const blackTokenRule = parsedRules.find(
      (rule) =>
        rule.media === null &&
        rule.selectors.includes(
          ':root[data-theme="dark"][data-theme-variant="black"]',
        ) &&
        rule.declarations.has("--app-atmosphere-glow"),
    );
    expect(blackTokenRule?.declarations.get("--app-atmosphere-glow")).toBe(
      "none",
    );

    const reducedMotionRule = parsedRules.find(
      (rule) =>
        rule.media === "(prefers-reduced-motion: reduce)" &&
        rule.selectors.includes(".app-shell::after"),
    );
    expect(reducedMotionRule?.declarations.get("transition")).toBe("none");
  });

  it("maintains WCAG AA (>= 4.5:1) contrast under peak light atmosphere glow for search shortcut and all active Another Me cards", () => {
    const appDir = path.dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(path.resolve(appDir, "visual-theme.css"), "utf8");
    const parsedRules = parseCssRules(css);

    const lightRoot = parsedRules.find(
      (rule) =>
        rule.media === null &&
        rule.selectors.includes(":root") &&
        rule.declarations.has("--town-foreground"),
    );
    const atmoDefaults = parsedRules.find(
      (rule) =>
        rule.media === null &&
        rule.selectors.includes(":root") &&
        rule.declarations.has("--atmo-alpha-a"),
    );
    expect(lightRoot).toBeDefined();
    expect(atmoDefaults).toBeDefined();

    const ink = parseHslTriplet(
      lightRoot!.declarations.get("--town-foreground")!,
    );
    const white: Rgb = [1, 1, 1];
    const secondaryFg = parseHslTriplet(
      lightRoot!.declarations.get("--town-secondary-foreground")!,
    );
    const mutedBg = parseHslTriplet(
      lightRoot!.declarations.get("--town-muted")!,
    );
    const peakAlpha = Number(atmoDefaults!.declarations.get("--atmo-alpha-a"));
    expect(peakAlpha).toBeGreaterThan(0);

    const phaseRgbEntries = (["dawn", "noon", "dusk", "night"] as const).map(
      (phase) => {
        const phaseRule = parsedRules.find(
          (rule) =>
            rule.media === null &&
            rule.selectors.includes(`:root[data-atmosphere-phase="${phase}"]`),
        );
        expect(phaseRule, `Missing phase rule ${phase}`).toBeDefined();
        return [
          phase,
          parseRgbTriplet(phaseRule!.declarations.get("--atmo-a")!),
        ] as const;
      },
    );

    // 1. Web topbar search shortcut (<kbd>) must use secondary-foreground under light atmosphere.
    const searchContrastRule = parsedRules.find(
      (rule) =>
        rule.media === "(min-width: 48rem)" &&
        rule.selectors.some((sel) =>
          sel.includes(".app-web-topbar-search-kbd"),
        ),
    );
    expect(searchContrastRule?.declarations.get("color")).toBe(
      "hsl(var(--town-secondary-foreground))",
    );
    for (const [phase, glowRgb] of phaseRgbEntries) {
      const visibleFg = compositeRgb(glowRgb, peakAlpha, secondaryFg);
      const visibleBg = compositeRgb(glowRgb, peakAlpha, mutedBg);
      expect(
        wcagContrast(visibleFg, visibleBg),
        `Web topbar search kbd contrast under ${phase}`,
      ).toBeGreaterThanOrEqual(4.5);
    }

    // 2. Active Another Me card contrast across EVERY curated avatar palette color & solar phase.
    const lightInkCardRule = parsedRules.find(
      (rule) =>
        rule.media === "(min-width: 48rem)" &&
        rule.selectors.some((sel) =>
          sel.includes(
            '.another-me-card[data-active="true"][data-am-ink="light"]',
          ),
        ),
    );
    const darkInkCardRule = parsedRules.find(
      (rule) =>
        rule.media === "(min-width: 48rem)" &&
        rule.selectors.some((sel) =>
          sel.includes(
            '.another-me-card[data-active="true"][data-am-ink="dark"]',
          ),
        ),
    );
    expect(lightInkCardRule).toBeDefined();
    expect(darkInkCardRule).toBeDefined();
    const lightInkBrandPct = Number(
      lightInkCardRule!.declarations
        .get("background-color")
        ?.match(
          /color-mix\(in srgb,\s*var\(--am-brand\)\s*(\d+)%,\s*var\(--app-ink\)\)/u,
        )?.[1],
    );
    const darkInkBrandPct = Number(
      darkInkCardRule!.declarations
        .get("background-color")
        ?.match(
          /color-mix\(in srgb,\s*var\(--am-brand\)\s*(\d+)%,\s*var\(--app-surface\)\)/u,
        )?.[1],
    );
    expect(lightInkBrandPct).toBeGreaterThan(0);
    expect(darkInkBrandPct).toBeGreaterThan(0);

    const uniqueColors = [
      ...new Set(
        AGENT_AVATAR_KEYS.map((key) => agentAvatarAppearance(key).color),
      ),
    ];
    expect(uniqueColors).toContain("#5673B0");

    for (const hex of uniqueColors) {
      const brandRgb = parseHexRgb(hex);
      const baseLuminance = relativeLuminance(brandRgb);
      const darkText = baseLuminance > 0.218;
      const baseContrast = darkText
        ? (baseLuminance + 0.05) / 0.0597
        : 1.05 / (baseLuminance + 0.05);
      const subOpacity = baseContrast >= 7 ? 0.82 : 1;
      const textRgb = darkText ? ink : white;
      const adjustedBg = darkText
        ? compositeRgb(brandRgb, darkInkBrandPct / 100, white)
        : compositeRgb(brandRgb, lightInkBrandPct / 100, ink);
      const subTextRgb = compositeRgb(textRgb, subOpacity, adjustedBg);

      for (const [phase, glowRgb] of phaseRgbEntries) {
        const visibleTitle = compositeRgb(glowRgb, peakAlpha, textRgb);
        const visibleSub = compositeRgb(glowRgb, peakAlpha, subTextRgb);
        const visibleBg = compositeRgb(glowRgb, peakAlpha, adjustedBg);
        expect(
          wcagContrast(visibleTitle, visibleBg),
          `Active AnotherMe ${hex} title under ${phase}`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          wcagContrast(visibleSub, visibleBg),
          `Active AnotherMe ${hex} subtitle under ${phase}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

type Rgb = readonly [number, number, number];

interface ParsedCssRule {
  readonly declarations: ReadonlyMap<string, string>;
  readonly media: string | null;
  readonly selectors: readonly string[];
}

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//gu, "");
}

function normalizeCssWhitespace(raw: string): string {
  return raw
    .replace(/\s+/gu, " ")
    .replace(/\(\s+/gu, "(")
    .replace(/\s+\)/gu, ")")
    .trim();
}

function splitTopLevelCommas(selectorText: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selectorText.length; i += 1) {
    const ch = selectorText[i];
    if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      const chunk = normalizeCssWhitespace(selectorText.slice(start, i));
      if (chunk) parts.push(chunk);
      start = i + 1;
    }
  }
  const tail = normalizeCssWhitespace(selectorText.slice(start));
  if (tail) parts.push(tail);
  return parts;
}

function parseDeclarations(body: string): Map<string, string> {
  const declarations = new Map<string, string>();
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= body.length; i += 1) {
    const ch = body[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if ((ch === ";" || i === body.length) && depth === 0) {
      const entry = body.slice(start, i).trim();
      start = i + 1;
      const colonIdx = entry.indexOf(":");
      if (colonIdx <= 0) continue;
      const prop = entry.slice(0, colonIdx).trim();
      const val = normalizeCssWhitespace(entry.slice(colonIdx + 1));
      declarations.set(prop, val);
    }
  }
  return declarations;
}

function parseCssRules(
  source: string,
  media: string | null = null,
): ParsedCssRule[] {
  const clean = stripCssComments(source);
  const rules: ParsedCssRule[] = [];
  let index = 0;

  while (index < clean.length) {
    while (index < clean.length && /\s/u.test(clean[index]!)) index += 1;
    if (index >= clean.length) break;

    const openBrace = clean.indexOf("{", index);
    const semi = clean.indexOf(";", index);
    if (semi !== -1 && (openBrace === -1 || semi < openBrace)) {
      index = semi + 1;
      continue;
    }
    if (openBrace === -1) break;

    const prelude = clean.slice(index, openBrace).replace(/\s+/gu, " ").trim();
    let depth = 1;
    let cursor = openBrace + 1;
    while (cursor < clean.length && depth > 0) {
      if (clean[cursor] === "{") depth += 1;
      else if (clean[cursor] === "}") depth -= 1;
      cursor += 1;
    }
    const blockBody = clean.slice(openBrace + 1, cursor - 1);
    index = cursor;

    if (prelude.startsWith("@media")) {
      const condition = prelude.slice("@media".length).trim();
      rules.push(...parseCssRules(blockBody, condition));
    } else if (!prelude.startsWith("@")) {
      rules.push({
        declarations: parseDeclarations(blockBody),
        media,
        selectors: splitTopLevelCommas(prelude),
      });
    }
  }
  return rules;
}

function extractTailwindZ(source: string, pattern: RegExp): number {
  const match = source.match(pattern);
  expect(match, `Missing z-index match for ${pattern}`).not.toBeNull();
  const raw = match![1] ?? "";
  return Number(raw.replace(/^\[|\]$/gu, ""));
}

function parseHexRgb(hex: string): Rgb {
  const clean = hex.replace(/^#/u, "");
  return [
    parseInt(clean.slice(0, 2), 16) / 255,
    parseInt(clean.slice(2, 4), 16) / 255,
    parseInt(clean.slice(4, 6), 16) / 255,
  ];
}

function parseRgbTriplet(raw: string): Rgb {
  const [r, g, b] = raw.trim().split(/\s+/u).map(Number);
  return [r! / 255, g! / 255, b! / 255];
}

function parseHslTriplet(raw: string): Rgb {
  const match = raw.match(/([\d.]+)\s+([\d.]+)%\s+([\d.]+)%/u);
  expect(match, `Invalid HSL triplet: ${raw}`).not.toBeNull();
  const h = Number(match![1]);
  const s = Number(match![2]) / 100;
  const l = Number(match![3]) / 100;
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

function compositeRgb(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

function relativeLuminance([r, g, b]: Rgb): number {
  const ch = (v: number) =>
    v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}

function wcagContrast(a: Rgb, b: Rgb): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
