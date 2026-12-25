// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

// Only the local rules are needed; jsdom cannot load Tailwind's CSS import.
const appStyles = readFileSync(
  resolve(import.meta.dirname, "globals.css"),
  "utf8",
)
  .replace(/^@import .*;$/gm, "")
  .replace(/^@custom-variant .*;$/gm, "");
const authStyles = readFileSync(
  resolve(import.meta.dirname, "auth-page.css"),
  "utf8",
);
const wrappedStyles = readFileSync(
  resolve(import.meta.dirname, "wrapped-lingerx.css"),
  "utf8",
);
let stylesheet: HTMLStyleElement;

// The shared test setup removes head nodes after each test.
beforeEach(() => {
  stylesheet = document.createElement("style");
  stylesheet.textContent = appStyles;
  document.head.append(stylesheet);
});

const insetShell = ':root[data-desktop-shell][data-desktop-chrome="inset"]';
const overlay = ':root[data-desktop-chrome="overlay"]';
const collapsedShell = ".app-shell:not(:has(.app-secondary-navigation))";
const desktopMedia = "(min-width: 48rem)";
const mediumDesktopMedia = "(min-width: 48rem) and (max-width: 63.999rem)";

describe("desktop macOS traffic-light clearance", () => {
  it("pads the maximized panel toolbar clear of the macOS traffic lights", () => {
    const maximizedNav = matchingRules(
      ':root[data-desktop-shell] .app-shell:has(.panel-sidebar[data-maximized="true"]) .app-navigation',
      desktopMedia,
    );
    expect(
      maximizedNav.some((rule) => rule.style.width === "var(--app-rail-width)"),
    ).toBe(true);

    const hiddenSecondary = matchingRules(
      ':root[data-desktop-shell] .app-shell:has(.panel-sidebar[data-maximized="true"]) .app-navigation > :not(.app-primary-navigation)',
      desktopMedia,
    );
    expect(hiddenSecondary.some((rule) => rule.style.display === "none")).toBe(
      true,
    );

    const matches = matchingRules(
      `${insetShell} .panel-sidebar[data-maximized="true"] .panel-sidebar-body > :first-child`,
      desktopMedia,
    );
    expect(matches.some((rule) => rule.style.paddingLeft === "24px")).toBe(
      true,
    );
  });

  it("pads detail headers below 64rem only when the chat list is collapsed", () => {
    const panelToolbar = matchingRules(
      `${insetShell} ${collapsedShell} .app-room-layout[data-detail-open="true"] .panel-sidebar-body > :first-child`,
      mediumDesktopMedia,
    );
    expect(panelToolbar.some((rule) => rule.style.paddingLeft === "24px")).toBe(
      true,
    );

    const profileHeader = matchingRules(
      `${insetShell} ${collapsedShell} .app-room-layout[data-detail-open="true"] .room-profile-panel > header`,
      mediumDesktopMedia,
    );
    expect(
      profileHeader.some((rule) => rule.style.paddingLeft === "24px"),
    ).toBe(true);
  });

  it("only offsets panel toolbars for native controls or narrow history controls", () => {
    const toolbarPaddingSelectors = collectRules(stylesheet.sheet!.cssRules)
      .filter(
        ({ rule }) =>
          rule.style.paddingLeft !== "" ||
          rule.style.paddingInline !== "" ||
          rule.style.padding !== "",
      )
      .flatMap(({ media, rule }) =>
        rule.selectorText
          .split(",")
          .map((part) => ({ media, selector: normalizeSpaces(part) })),
      )
      .filter(({ selector }) =>
        selector.includes(".panel-sidebar-body > :first-child"),
      );

    expect(toolbarPaddingSelectors.length).toBeGreaterThan(0);
    for (const { media, selector } of toolbarPaddingSelectors) {
      if (selector.startsWith(overlay)) {
        expect(media).toContain(mediumDesktopMedia);
        continue;
      }
      expect(selector).toContain(insetShell);
      const isMaximized =
        selector.includes('.panel-sidebar[data-maximized="true"]') &&
        media.some((entry) => normalizeSpaces(entry) === desktopMedia);
      const isCollapsedMediumDetail =
        selector.includes(collapsedShell) &&
        selector.includes('.app-room-layout[data-detail-open="true"]') &&
        media.some((entry) => normalizeSpaces(entry) === mediumDesktopMedia);
      expect(isMaximized || isCollapsedMediumDetail).toBe(true);
    }
  });

  it("protects a collapsed-list chat header without breaking symmetric centering", () => {
    const desktopHeader = matchingRules(
      ":root[data-desktop-shell] .app-room-surface > .room-header",
      desktopMedia,
    );
    expect(
      desktopHeader.some((rule) => rule.style.paddingInline === "8px"),
    ).toBe(true);
    expect(desktopHeader.every((rule) => rule.style.paddingLeft === "")).toBe(
      true,
    );

    const collapsedInsetHeader = matchingRules(
      `${insetShell} ${collapsedShell} .app-room-surface > .room-header`,
      desktopMedia,
    );
    expect(
      collapsedInsetHeader.some(
        (rule) =>
          normalizeCssValue(rule.style.gridTemplateColumns) ===
          "minmax(12px, 1fr) minmax(0, auto) minmax(max-content, 1fr)",
      ),
    ).toBe(true);
    expect(
      collapsedInsetHeader.every(
        (rule) =>
          rule.style.paddingLeft === "" && rule.style.paddingInline === "",
      ),
    ).toBe(true);
  });

  it("preserves the macOS inset window drag regions and interactive no-drag exclusions", () => {
    const dragCap = matchingRules(
      ':root[data-desktop-chrome="inset"] .app-primary-navigation-drag-cap',
    );
    expect(dragCap.some((rule) => rule.style.pointerEvents === "auto")).toBe(
      true,
    );
    // jsdom's CSSOM drops non-standard -webkit-app-region declarations, so
    // guard those directly from the parsed stylesheet source.
    expect(appStyles).toMatch(
      /:root\[data-desktop-chrome\]\s+:is\([^{]*\.app-primary-navigation-drag-cap[^{]*\.panel-sidebar-body > :first-child[^{]*\)\s*\{[^}]*-webkit-app-region:\s*drag;/s,
    );
    expect(appStyles).toMatch(
      /:root\[data-desktop-chrome\]\s+:is\([^{]*button[^{]*\[role="tab"\][^{]*\)\s*\{[^}]*-webkit-app-region:\s*no-drag;/s,
    );
  });

  it("keeps the desktop frame bar above Library and reserves Room banner clearance on macOS inset", () => {
    const hiddenFrameBarRules = collectRules(stylesheet.sheet!.cssRules).filter(
      ({ rule }) =>
        rule.selectorText.includes(".desktop-frame-bar") &&
        rule.style.display === "none",
    );
    expect(
      hiddenFrameBarRules.some(({ rule }) =>
        rule.selectorText.includes(".library-layout"),
      ),
    ).toBe(false);

    const collapsedRoomBanner = matchingRules(
      `${insetShell} .app-shell:not([data-interface="simple"]):has(.app-navigation:not([data-secondary-navigation])) .app-page-card:has(.app-room-layout, .room-chat-loading) > :is([role="status"], [role="alert"], [role="region"]):first-child`,
      desktopMedia,
    );
    expect(
      collapsedRoomBanner.some(
        (rule) =>
          rule.style.paddingLeft === "156px" &&
          rule.style.minHeight === "var(--app-header-height)",
      ),
    ).toBe(true);

    const simpleRoomBanner = matchingRules(
      `${insetShell} .app-shell[data-interface="simple"] .app-page-card:has(.app-room-layout, .room-chat-loading) > :is([role="status"], [role="alert"], [role="region"]):first-child`,
      desktopMedia,
    );
    expect(
      simpleRoomBanner.some(
        (rule) =>
          rule.style.paddingLeft === "86px" &&
          rule.style.minHeight === "var(--app-header-height)",
      ),
    ).toBe(true);
  });

  it("reserves desktop traffic-light, caption, and drag regions for SimpleSettingsReturnBar, ActionCenterDrawer, Login, Route Error, and Wrapped", () => {
    const simpleReturnInset = matchingRules(
      `${insetShell} .app-shell[data-interface="simple"] .olx-settings-return-bar`,
    );
    expect(
      simpleReturnInset.some(
        (rule) =>
          rule.style.paddingLeft === "86px" &&
          rule.style.minHeight === "var(--app-header-height)",
      ),
    ).toBe(true);

    const simpleReturnOverlay = matchingRules(
      ':root[data-desktop-shell][data-desktop-chrome="overlay"] .app-shell[data-interface="simple"] .olx-settings-return-bar',
    );
    expect(
      simpleReturnOverlay.some(
        (rule) =>
          rule.style.paddingRight === "var(--caption-space)" &&
          rule.style.minHeight === "var(--app-header-height)",
      ),
    ).toBe(true);

    const actionCenterDesktop = matchingRules(
      ":root[data-desktop-shell] .action-center-backdrop",
    );
    expect(
      actionCenterDesktop.some(
        (rule) => rule.style.paddingTop === "var(--app-header-height, 44px)",
      ),
    ).toBe(true);

    expect(appStyles).toMatch(
      /\.olx-settings-return-bar[\s\S]*?-webkit-app-region:\s*drag;/u,
    );
    expect(appStyles).toMatch(
      /\.route-error-mobile-header[\s\S]*?-webkit-app-region:\s*drag;/u,
    );

    // Login desktop drag/clearance + unclipped mobile flex layout.
    expect(authStyles).toMatch(
      /:root\[data-desktop-chrome\]\s+\.auth-brand\s*\{[^}]*-webkit-app-region:\s*drag;/u,
    );
    expect(authStyles).toMatch(
      /:root\[data-desktop-chrome="inset"\]\s+\.auth-page\s*\{[^}]*padding-top:\s*calc\(var\(--desktop-inset-top,\s*38px\)\s*\+\s*0\.5rem\);/u,
    );
    expect(authStyles).not.toContain("calc(100dvh - 6rem)");
    expect(authStyles).toMatch(/\.auth-stage\s*\{[^}]*flex:\s*1 0 auto;/u);

    // Wrapped desktop top drag & sample strip clearance.
    expect(wrappedStyles).toMatch(
      /:root\[data-desktop-chrome\]\s+\.lxw-sample-strip\s*\{[^}]*-webkit-app-region:\s*drag;/u,
    );
    expect(wrappedStyles).toMatch(
      /:root\[data-desktop-chrome="inset"\]\s+\.lxw-sample-strip\s*\{[^}]*padding-left:\s*86px;/u,
    );
    expect(wrappedStyles).toMatch(
      /:root\[data-desktop-chrome="overlay"\]\s+\.lxw-sample-strip\s*\{[^}]*padding-right:\s*var\(--caption-space,\s*154px\);/u,
    );
  });
});

describe("Windows caption overlay", () => {
  it("moves the caption clearance from chat to the open panel or leading banner", () => {
    const root = document.documentElement;
    const card = document.createElement("div");
    card.className = "app-page-card";
    card.innerHTML = `
      <div class="app-room-layout" data-detail-open="false">
        <div class="app-room-surface"><header class="room-header"></header></div>
        <div class="panel-sidebar-body"><div></div></div>
      </div>`;
    document.body.append(card);
    const layout = card.querySelector<HTMLElement>(".app-room-layout")!;
    const chat = card.querySelector("header")!;
    const panel = card.querySelector(".panel-sidebar-body > div")!;
    const clearance = () =>
      getComputedStyle(layout).getPropertyValue("--caption-space");
    try {
      expect(getComputedStyle(chat).marginRight).not.toBe(
        "var(--caption-space)",
      );
      root.dataset.desktopChrome = "overlay";
      expect(
        getComputedStyle(root).getPropertyValue("--caption-space"),
      ).toContain("titlebar-area-width");
      expect(getComputedStyle(chat).marginRight).toBe("var(--caption-space)");
      layout.dataset.detailOpen = "true";
      expect(getComputedStyle(chat).marginRight).not.toBe(
        "var(--caption-space)",
      );
      expect(getComputedStyle(panel).paddingRight).toBe("var(--caption-space)");
      const banner = document.createElement("div");
      banner.setAttribute("role", "status");
      card.prepend(banner);
      expect(getComputedStyle(banner).paddingRight).toBe(
        "var(--caption-space)",
      );
      expect(clearance()).toBe("0px");
      banner.remove();
      expect(clearance()).not.toBe("0px");
    } finally {
      delete root.dataset.desktopChrome;
      card.remove();
    }
  });
});

interface IndexedRule {
  media: string[];
  rule: CSSStyleRule;
}

function matchingRules(
  selector: string,
  mediaCondition?: string,
): CSSStyleRule[] {
  const normalizedTarget = normalizeCssValue(selector);
  return collectRules(stylesheet.sheet!.cssRules)
    .filter(({ media, rule }) => {
      if (
        mediaCondition !== undefined &&
        !media.some((entry) => normalizeSpaces(entry) === mediaCondition)
      ) {
        return false;
      }
      return splitSelectorList(rule.selectorText).some(
        (part) => normalizeCssValue(part) === normalizedTarget,
      );
    })
    .map(({ rule }) => rule);
}

function splitSelectorList(selectorText: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selectorText.length; i += 1) {
    const ch = selectorText[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(selectorText.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(selectorText.slice(start));
  return parts;
}

function collectRules(rules: CSSRuleList, media: string[] = []): IndexedRule[] {
  return Array.from(rules).flatMap((rule) => {
    if (rule instanceof CSSStyleRule) return [{ media, rule }];
    if (rule instanceof CSSMediaRule) {
      return collectRules(rule.cssRules, [...media, rule.conditionText]);
    }
    if ("cssRules" in rule) {
      return collectRules((rule as CSSGroupingRule).cssRules, media);
    }
    return [];
  });
}

function normalizeSpaces(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeCssValue(value: string): string {
  return normalizeSpaces(value).replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");
}
