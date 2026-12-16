import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const globalsCss = readFileSync(
  resolve(import.meta.dirname, "globals.css"),
  "utf8",
);

function extractBlock(source: string, headerIndex: number): string {
  const openBrace = source.indexOf("{", headerIndex);
  if (openBrace < 0) return "";
  let depth = 0;
  for (let i = openBrace; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openBrace + 1, i);
    }
  }
  return "";
}

function collectLayerBlocks(source: string, layerName: string): string[] {
  const blocks: string[] = [];
  const pattern = new RegExp(`@layer\\s+${layerName}\\s*\\{`, "gu");
  for (const match of source.matchAll(pattern)) {
    blocks.push(extractBlock(source, match.index));
  }
  return blocks;
}

describe("mobile and touch icon button styles (#1647)", () => {
  it("keeps coarse/narrow .ui-button-icon rules inside @layer components without transparent background or negative margin", () => {
    const componentBlocks = collectLayerBlocks(globalsCss, "components");
    expect(componentBlocks.length).toBeGreaterThan(0);
    const componentCss = componentBlocks.join("\n");

    const coarseIndex = componentCss.indexOf(
      "@media (pointer: coarse), (max-width: 47.999rem)",
    );
    expect(coarseIndex).toBeGreaterThan(-1);
    const coarseBody = extractBlock(componentCss, coarseIndex);

    const iconRuleMatch = coarseBody.match(
      /\.ui-button-icon,\s*\.ui-button-icon-compact\s*\{([^}]*)\}/u,
    );
    expect(iconRuleMatch).not.toBeNull();
    const declarations = iconRuleMatch![1]!;
    expect(declarations).toMatch(/width:\s*2\.75rem;/u);
    expect(declarations).toMatch(/height:\s*2\.75rem;/u);
    expect(declarations).toMatch(/margin:\s*0;/u);
    expect(declarations).not.toMatch(/margin[^:]*:\s*-/u);
    expect(declarations).not.toMatch(
      /background(?:-color)?\s*:\s*transparent/u,
    );
  });

  it("never defines unlayered .ui-button-icon rules in globals.css that would outrank Tailwind .bg-primary", () => {
    let unlayered = globalsCss;
    for (const block of collectLayerBlocks(globalsCss, "components")) {
      unlayered = unlayered.replace(block, "");
    }
    expect(unlayered).not.toMatch(/\.ui-button-icon(?:-compact)?\b/u);
  });
});
