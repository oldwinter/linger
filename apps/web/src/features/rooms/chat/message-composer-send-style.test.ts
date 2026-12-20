// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

// Only local rules are needed; jsdom cannot load Tailwind's CSS import.
const chatSurfaceStyles = readFileSync(
  resolve(import.meta.dirname, "../../../app/room-chat-surface.css"),
  "utf8",
).replace(/^@import .*;$/gm, "");
const blocknoteStyles = readFileSync(
  resolve(import.meta.dirname, "../documents/room-document-blocknote.css"),
  "utf8",
).replace(/^@import .*;$/gm, "");

let chatSurfaceSheet: HTMLStyleElement;
let blocknoteSheet: HTMLStyleElement;

beforeEach(() => {
  chatSurfaceSheet = document.createElement("style");
  chatSurfaceSheet.textContent = chatSurfaceStyles;
  blocknoteSheet = document.createElement("style");
  blocknoteSheet.textContent = blocknoteStyles;
  document.head.append(chatSurfaceSheet, blocknoteSheet);
});

describe("composer disabled send button styles", () => {
  it("switches disabled send tokens to the muted composer surface without breaking touch hit boxes", () => {
    const disabledRule = styleRules(chatSurfaceSheet.sheet!.cssRules).find(
      (rule) => rule.selectorText === ".message-composer-send:disabled",
    );

    expect(disabledRule).toBeDefined();
    expect(disabledRule!.style.getPropertyValue("--composer-send").trim()).toBe(
      "var(--composer-action-surface)",
    );
    expect(
      disabledRule!.style.getPropertyValue("--composer-send-hover").trim(),
    ).toBe("var(--composer-action-surface)");
    expect(disabledRule!.style.color).toBe("var(--app-muted)");
    expect(disabledRule!.style.opacity).toBe("1");
    expect(disabledRule!.style.boxShadow).toBe("none");
    expect(disabledRule!.style.cursor).toBe("default");
    // Leave background unset on :disabled so the coarse/narrow media block
    // keeps the outer 44px button transparent while ::before reads --composer-send.
    expect(disabledRule!.style.background).toBe("");
    expect(disabledRule!.style.backgroundColor).toBe("");
  });

  it("preserves foreground contrast for the document comment disabled send button", () => {
    const commentDisabledRule = styleRules(blocknoteSheet.sheet!.cssRules).find(
      (rule) =>
        rule.selectorText ===
        ".room-document-comment-composer .message-composer-send:disabled",
    );

    expect(commentDisabledRule).toBeDefined();
    expect(commentDisabledRule!.style.background).toBe("var(--app-subtle)");
    expect(commentDisabledRule!.style.color).toBe(
      "var(--app-action-foreground)",
    );
  });

  it("styles active Queue follow-up send buttons distinctly with semantic theme tokens", () => {
    const queueRule = styleRules(chatSurfaceSheet.sheet!.cssRules).find(
      (rule) =>
        rule.selectorText ===
        '.message-composer-send[data-delivery-mode="queue"]',
    );

    expect(queueRule).toBeDefined();
    expect(queueRule!.style.background).toBe("var(--composer-send-queue)");
    expect(queueRule!.style.borderColor).toBe(
      "var(--composer-send-queue-border)",
    );
    expect(queueRule!.style.color).toBe(
      "var(--composer-send-queue-foreground)",
    );
  });
});

function styleRules(rules: CSSRuleList): CSSStyleRule[] {
  return Array.from(rules).flatMap((rule) => {
    if (rule instanceof CSSStyleRule) return [rule];
    if ("cssRules" in rule)
      return styleRules((rule as CSSGroupingRule).cssRules);
    return [];
  });
}
