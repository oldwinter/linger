import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_DIR = path.join(ROOT, "skills/builtin/magi-reading-club/1.0.0");

describe("magi-reading-club built-in skill security and card template invariants", () => {
  const skillMd = readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8");
  const cardTemplate = readFileSync(
    path.join(SKILL_DIR, "references/magi-card-template.html"),
    "utf8",
  );

  it("enforces mandatory Obsidian/Wiki grounding, hardened https-only clone, real routine CLI flags, and zero autonomous Wiki writes", () => {
    expect(skillMd).toContain("name: magi-reading-club");
    expect(skillMd).toContain("MELCHIOR");
    expect(skillMd).toContain("BALTHASAR");
    expect(skillMd).toContain("CASPER");
    expect(skillMd).toContain("teamhub knowledge search");
    expect(skillMd).toContain("teamhub jury guard");
    expect(skillMd).toContain("teamhub jury run");
    expect(skillMd).toContain("teamhub jury post-verdict");
    expect(skillMd).toContain("teamhub routine create");

    // Hardened git clone command: https-only, end-of-options `--`, disabled hooks/symlinks/fsmonitor/file-protocol/credentials.
    expect(skillMd).toContain("public `https://` ONLY");
    expect(skillMd).toContain("`file://`");
    expect(skillMd).toContain("`ssh://`");
    expect(skillMd).toContain("`ext::`");
    expect(skillMd).toContain(
      "git clone --depth 1 -c core.hooksPath=/dev/null -c core.symlinks=false -c core.fsmonitor=false -c protocol.file.allow=never -c credential.helper= --no-recurse-submodules -- <https-repo-url> ./playground/<scope-id>/magi-repo",
    );

    // Scoped playground paths and no shell redirection chained onto teamhub commands.
    expect(skillMd).toContain("./playground/<scope-id>/magi-context.txt");
    expect(skillMd).toContain("./playground/<scope-id>/magi-result.json");
    expect(skillMd).not.toMatch(/--json\s*>/u);
    expect(skillMd).not.toMatch(/teamhub[^\n]*\s+>\s+/u);

    // Default morning delivery via teamhub jury post-verdict + localization rule.
    expect(skillMd).toContain("MUST default to `teamhub jury post-verdict`");
    expect(skillMd).toContain("HTML-escaped");
    expect(skillMd).toContain("active conversation language");

    // Real teamhub routine create flags (--content, --mention-actor-id self, executable shell --precheck, no --prompt).
    expect(skillMd).toContain("--mention-actor-id self");
    expect(skillMd).toContain(
      '--precheck "test -s ./playground/<scope-id>/magi-queue.json"',
    );
    expect(skillMd).toContain("--content ");
    expect(skillMd).not.toContain("--prompt");

    expect(skillMd).toContain("<= 50 MiB");
    expect(skillMd).toContain("<= 100");
    expect(skillMd).toContain("Zero Exfiltration");
    expect(skillMd).toContain("Zero Autonomous Wiki Write-Back");
    expect(skillMd).not.toMatch(/[\u3400-\u4DBF\u4E00-\u9FFF]/u);
    expect(skillMd).not.toContain("!");
  });

  it("enforces compact host-token HTML card template with safe zone, keyboard focus, coarse targets, zero inline handlers, and read-only decision copy", () => {
    // Only host --color-* variables; never --app-* or raw #hex colors.
    expect(cardTemplate).toContain("var(--color-background-primary)");
    expect(cardTemplate).toContain("var(--color-background-secondary)");
    expect(cardTemplate).toContain("var(--color-text-primary)");
    expect(cardTemplate).toContain("var(--color-text-secondary)");
    expect(cardTemplate).toContain("var(--color-border-tertiary)");
    expect(cardTemplate).toContain("var(--color-accent)");
    expect(cardTemplate).toContain("var(--color-on-accent)");
    expect(cardTemplate).not.toContain("--app-");
    expect(cardTemplate).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
    expect(cardTemplate).not.toContain("<!DOCTYPE");
    expect(cardTemplate).not.toContain("<html");
    expect(cardTemplate).not.toContain("!");
    expect(cardTemplate).not.toMatch(/[\u3400-\u4DBF\u4E00-\u9FFF]/u);

    // Zero inline onclick and zero innerHTML.
    expect(cardTemplate).not.toMatch(/\bonclick\s*=/iu);
    expect(cardTemplate).not.toContain("innerHTML");
    expect(cardTemplate).toContain("addEventListener");
    expect(cardTemplate).toContain("textContent");

    // Top-right host action safe zone, focus-visible rings, and mobile 44px coarse hit targets.
    expect(cardTemplate).toContain("padding-right: 84px;");
    expect(cardTemplate).toContain(":focus-visible");
    expect(cardTemplate).toContain("@media (pointer: coarse)");
    expect(cardTemplate).toContain("min-height: 44px;");
    expect(cardTemplate).toContain("prefers-reduced-motion: reduce");

    // Read-only 60-second morning decision loop + clipboard fallback.
    expect(cardTemplate).toContain("Adopt into Wiki");
    expect(cardTemplate).toContain("Mark for Experiment");
    expect(cardTemplate).toContain("Reject &amp; Archive");
    expect(cardTemplate).toContain("citation-gap");
    expect(cardTemplate).toContain("Copy decisions");
    expect(cardTemplate).toContain('execCommand("copy")');
    expect(cardTemplate).toContain("<details");
    expect(cardTemplate).not.toContain("<details open");

    const propositions =
      cardTemplate.match(/<li class="magi-prop"[^>]*>/gu) ?? [];
    expect(propositions.length).toBeLessThanOrEqual(3);
    expect(propositions.length).toBe(3);
  });
});
