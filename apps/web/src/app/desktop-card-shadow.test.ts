// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

// Only the local rules are needed; jsdom cannot load Tailwind's CSS import.
const appStyles = readFileSync(
  resolve(import.meta.dirname, "globals.css"),
  "utf8",
).replace(/^@import .*;$/gm, "");
let stylesheet: HTMLStyleElement;

// The shared test setup removes head nodes after each test.
beforeEach(() => {
  stylesheet = document.createElement("style");
  stylesheet.textContent = appStyles;
  document.head.append(stylesheet);
});

const shell = ":root[data-desktop-shell]";

// jsdom paints nothing, so guard the CSS that lets the desktop card's shadow
// show on its left edge, as it does on the other three.
describe("desktop page card shadow", () => {
  it("leaves the navigation beside the card unpainted", () => {
    for (const element of [".app-navigation", ".app-primary-navigation"]) {
      const painted = desktopRules(`${shell} ${element}`).filter(
        (rule) =>
          (rule.style.background || rule.style.backgroundColor) !== "" &&
          (rule.style.background || rule.style.backgroundColor) !==
            "transparent",
      );
      expect(painted.map((rule) => rule.selectorText)).toEqual([]);
    }
    expect(
      desktopRules(`${shell} .app-navigation .app-secondary-navigation`).some(
        (rule) => rule.style.background === "var(--app-sidebar)",
      ),
    ).toBe(true);
  });

  it("uses the shared desktop page card for Library without a nested bar or shadow", () => {
    const sharedCard = desktopRules(
      `${shell} .app-work-surface:not(:has(.app-room-surface)) > .app-page-card`,
    );
    expect(sharedCard.some((rule) => rule.style.boxShadow !== "")).toBe(true);
    expect(sharedCard.some((rule) => rule.style.borderRadius !== "")).toBe(
      true,
    );

    const hiddenFrameBar = desktopRules(
      `${shell} .app-work-surface:has(.app-room-surface) > .desktop-frame-bar`,
    );
    expect(hiddenFrameBar.some((rule) => rule.style.display === "none")).toBe(
      true,
    );

    // Library must not hide .desktop-frame-bar or draw a nested card shadow.
    expect(
      desktopRules(
        `${shell} .app-work-surface:has(.app-room-surface, .library-layout) > .desktop-frame-bar`,
      ),
    ).toEqual([]);
    expect(desktopRules(`${shell} .library-layout-body`)).toEqual([]);
    expect(desktopRules(".library-desktop-bar")).toEqual([]);
  });
});

// Rules in the desktop media block whose selector list holds exactly this
// selector.
function desktopRules(selector: string): CSSStyleRule[] {
  return styleRules(stylesheet.sheet!.cssRules).filter((rule) =>
    rule.selectorText
      .split(",")
      .some((part) => part.replace(/\s+/g, " ").trim() === selector),
  );
}

function styleRules(rules: CSSRuleList): CSSStyleRule[] {
  return Array.from(rules).flatMap((rule) => {
    if (rule instanceof CSSStyleRule) return [rule];
    if ("cssRules" in rule)
      return styleRules((rule as CSSGroupingRule).cssRules);
    return [];
  });
}
