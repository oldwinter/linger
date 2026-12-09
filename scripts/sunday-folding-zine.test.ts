// @vitest-environment node

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_DIR = path.join(ROOT, "skills/builtin/sunday-folding-zine/1.0.0");

describe("sunday-folding-zine built-in Skill and deterministic renderer", () => {
  it("ships a valid local-first SKILL.md with zero exclamation marks and no Han text", () => {
    const skillMd = readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8");
    expect(skillMd).toMatch(/^---\nname: sunday-folding-zine\n/u);
    expect(skillMd).toContain("z-image-turbo");
    expect(skillMd).toContain("StrategyCoexist");
    expect(skillMd).toContain("wan2.1-t2v-1.3b");
    expect(skillMd).toContain("prefers-reduced-motion: reduce");
    expect(skillMd).toContain("Continue in background");
    expect(skillMd).toContain("scripts/render_zine.py");
    expect(skillMd).not.toMatch(/[\u3400-\u4DBF\u4E00-\u9FFF]/u);
    // Keep all user-facing copy free of exclamation marks (allow <!DOCTYPE> technical mention only).
    const stripped = skillMd.replaceAll("<!DOCTYPE>", "");
    expect(stripped).not.toMatch(/[!\uFF01]/u);

    // Breathing Chat Card hardening: zero innerHTML/onclick in fragment, 4-2-6 live cadence,
    // host overlay clearance, focus ring + coarse pointer touch target, and language rule.
    const fragmentHtml = skillMd.match(/```html\n([\s\S]*?)\n```/u)?.[1];
    expect(fragmentHtml).toBeDefined();
    expect(fragmentHtml).not.toContain("innerHTML");
    expect(fragmentHtml).not.toContain("onclick=");
    expect(fragmentHtml).toContain("addEventListener");
    expect(fragmentHtml).toContain("textContent");
    expect(fragmentHtml).toContain("clearInterval");
    expect(fragmentHtml).toContain("btn.disabled = true");
    expect(fragmentHtml).toContain("Inhale slowly for 4 seconds");
    expect(fragmentHtml).toContain("Hold softly for 2 seconds");
    expect(fragmentHtml).toContain("Exhale slowly for 6 seconds");
    expect(fragmentHtml).toContain("Ink settled on paper");
    expect(fragmentHtml).toContain("padding-right: 96px");
    expect(fragmentHtml).toContain(".sz-btn:focus-visible");
    expect(fragmentHtml).toContain("@media (pointer: coarse)");
    expect(fragmentHtml).toContain("min-height: 44px");
    expect(skillMd).toContain("Conversation language rule");

    // Engine metadata pill must sit in the footer row, never in the top-right header overlay zone.
    const headBlock = fragmentHtml!.match(
      /<div class="sz-head">[\s\S]*?<\/div>/u,
    )?.[0];
    const footBlock = fragmentHtml!.match(
      /<div class="sz-foot">[\s\S]*?<\/div>/u,
    )?.[0];
    expect(headBlock).toBeDefined();
    expect(footBlock).toBeDefined();
    expect(headBlock).not.toContain("z-image-turbo");
    expect(footBlock).toContain("z-image-turbo");
  });

  it("passes render_zine.py geometry, XML escaping, sandbox, and 0o600 unit tests", () => {
    const testScript = path.join(ROOT, "scripts/test_render_zine.py");
    const output = execFileSync(
      "python3",
      ["-B", "-m", "unittest", "-v", testScript],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    expect(output).toBeDefined();
  });
});
