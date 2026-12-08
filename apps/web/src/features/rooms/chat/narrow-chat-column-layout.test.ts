import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const globalsCss = readFileSync(
  resolve(import.meta.dirname, "../../../app/globals.css"),
  "utf8",
);
const modelSwitchCss = readFileSync(
  resolve(import.meta.dirname, "./direct-agent-model-switch.css"),
  "utf8",
);

describe("narrow chat column container query layout", () => {
  it("declares inline-size containment on the room chat column", () => {
    const columnRule = findRuleBlock(globalsCss, ".room-chat-column");
    expect(columnRule).not.toBeNull();
    expect(columnRule).toMatch(/container-type:\s*inline-size;/u);
  });

  it("reclaims message action gutter and places actions below in narrow chat columns", () => {
    const narrowContainer = findAtRuleBlock(
      globalsCss,
      "@container (max-width: 560px)",
    );
    expect(narrowContainer).not.toBeNull();
    const block = narrowContainer!.body;

    // Both standard and read-aloud message cards must drop the side gutter.
    expect(block).toMatch(
      /\.room-message-card,\s*\.room-message-card\[data-has-read-aloud="true"\]\s*\{[^}]*--message-actions-room:\s*0px;/u,
    );

    // Wide cards fill the lane beside the avatar without overriding the phone <= 479px 100% rule.
    expect(block).toMatch(
      /\.room-message-card\.has-wide-card\s*>\s*\.room-message-content\s*\{[^}]*width:\s*calc\(100% - 44px\);[^}]*max-width:\s*calc\(100% - 44px\);/u,
    );
    expect(block).not.toContain(
      ".room-message-card.has-wide-card[data-current-actor] > .room-message-content",
    );

    // Non-bubbled cards and files stack row actions statically below instead of negatively above.
    expect(block).toMatch(
      /\.room-message-body-line:has\(>\s*\.message-row-actions\)\s*\{[^}]*flex-direction:\s*column;[^}]*align-items:\s*flex-start;/u,
    );
    expect(block).toMatch(
      /\.room-message-card\.has-wide-card\s+\.room-message-body-line\s*>\s*\.message-row-actions\s*\{[^}]*position:\s*static;[^}]*top:\s*auto;/u,
    );
    expect(block).not.toMatch(/top:\s*-/u);

    // Bubbled messages reserve space underneath and anchor actions below without overlapping reactions.
    expect(block).toMatch(
      /\.room-message-bubble:has\(>\s*\.message-row-actions\)\s*\{[^}]*margin-bottom:\s*36px;/u,
    );
    expect(block).toMatch(
      /\.room-message-bubble\s*>\s*\.message-row-actions\s*\{[^}]*top:\s*calc\(100% \+ 2px\);[^}]*left:\s*0;/u,
    );
    expect(block).toMatch(
      /\.room-message-card\[data-current-actor="true"\]\s+\.room-message-bubble\s*>\s*\.message-row-actions\s*\{[^}]*right:\s*0;[^}]*left:\s*auto;/u,
    );
    expect(block).toMatch(
      /\.room-message-bubble\[data-has-reactions="true"\]\s*\{[^}]*padding-bottom:\s*var\(--chat-bubble-padding-y\);/u,
    );
  });

  it("orders the container query after wide desktop rules and before mobile touch overrides", () => {
    const baseDesktopIndex = globalsCss.indexOf("\n.room-message-card {");
    const baseActionsIndex = globalsCss.indexOf("\n.message-row-actions {");
    const narrowContainerIndex = globalsCss.indexOf(
      "\n@container (max-width: 560px)",
    );
    const mobileCoarseIndex = globalsCss.indexOf(
      "\n@media (pointer: coarse), (max-width: 47.999rem)",
    );
    const mobileAlwaysVisibleIndex = globalsCss.indexOf(
      "\n@media (pointer: coarse), (max-width: 48rem)",
    );

    expect(baseDesktopIndex).toBeGreaterThan(-1);
    expect(baseActionsIndex).toBeGreaterThan(baseDesktopIndex);
    expect(narrowContainerIndex).toBeGreaterThan(baseActionsIndex);
    expect(mobileCoarseIndex).toBeGreaterThan(narrowContainerIndex);
    expect(mobileAlwaysVisibleIndex).toBeGreaterThan(mobileCoarseIndex);
  });

  it("allows the composer model switch to shrink and ellipsize instead of overlapping toolbar siblings", () => {
    const wrapperRule = findRuleBlock(modelSwitchCss, ".agent-model-switch");
    const triggerRule = findRuleBlock(
      modelSwitchCss,
      ".agent-model-switch-trigger",
    );
    const labelRule = findRuleBlock(
      modelSwitchCss,
      ".agent-model-switch-trigger-label",
    );
    const engineRule = findRuleBlock(
      modelSwitchCss,
      ".agent-model-switch-trigger-engine",
    );

    expect(wrapperRule).not.toBeNull();
    expect(wrapperRule).toMatch(/min-width:\s*0;/u);
    expect(wrapperRule).toMatch(/max-width:\s*100%;/u);

    expect(triggerRule).not.toBeNull();
    expect(triggerRule).toMatch(/min-width:\s*0;/u);

    expect(labelRule).not.toBeNull();
    expect(labelRule).toMatch(/min-width:\s*0;/u);
    expect(labelRule).toMatch(/text-overflow:\s*ellipsis;/u);

    expect(engineRule).not.toBeNull();
    expect(engineRule).toMatch(/white-space:\s*nowrap;/u);

    const compactEngineBlock = findAtRuleBlock(
      modelSwitchCss,
      "@container (max-width: 520px)",
    );
    expect(compactEngineBlock).not.toBeNull();
    expect(compactEngineBlock!.body).toMatch(
      /\.agent-model-switch-trigger-engine\s*\{[^}]*display:\s*none;/u,
    );
  });
});

function findRuleBlock(css: string, selector: string): string | null {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, "u").exec(
    css,
  );
  return match ? match[1]! : null;
}

function findAtRuleBlock(
  css: string,
  header: string,
): { body: string; start: number } | null {
  const start = css.indexOf(header);
  if (start === -1) return null;
  const openBrace = css.indexOf("{", start);
  if (openBrace === -1) return null;
  let depth = 0;
  for (let index = openBrace; index < css.length; index += 1) {
    const char = css[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return { body: css.slice(openBrace + 1, index), start };
      }
    }
  }
  return null;
}
