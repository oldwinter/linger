import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  checkAgentContextBudget,
  DEFAULT_BUDGET,
} from "./check-agent-context-budget.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CLI_PATH = path.join(
  REPO_ROOT,
  "scripts/ci/check-agent-context-budget.mjs",
);

function makeFixtureRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "linger-context-budget-"));
  writeFileSync(path.join(dir, "AGENTS.md"), "# Repo\nCompact instructions.\n");
  writeFileSync(path.join(dir, "CLAUDE.md"), "@AGENTS.md\n");
  mkdirSync(path.join(dir, ".claude/rules"), { recursive: true });
  writeFileSync(
    path.join(dir, ".claude/rules/scoped.md"),
    "---\npaths:\n  - 'src/**'\n---\nScoped rule.\n",
  );
  mkdirSync(path.join(dir, ".agents/skills/demo"), { recursive: true });
  writeFileSync(
    path.join(dir, ".agents/skills/demo/SKILL.md"),
    '---\nname: demo\ndescription: "Short trigger description."\n---\nBody.\n',
  );
  return dir;
}

describe("check-agent-context-budget", () => {
  it("passes on a minimal valid repository fixture", () => {
    const dir = makeFixtureRepo();
    try {
      const res = checkAgentContextBudget(dir);
      expect(res.ok).toBe(true);
      expect(res.violations).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects shadowing CLAUDE.md, oversized AGENTS.md, oversized skill descriptions, and unscoped rules", () => {
    const dir = makeFixtureRepo();
    try {
      writeFileSync(
        path.join(dir, "AGENTS.md"),
        "x".repeat(DEFAULT_BUDGET.rootAgentsMaxBytes + 1),
      );
      writeFileSync(
        path.join(dir, "CLAUDE.md"),
        "# Separate claude rules that shadow AGENTS.md\n",
      );
      mkdirSync(path.join(dir, "apps/demo"), { recursive: true });
      writeFileSync(
        path.join(dir, "apps/demo/AGENTS.md"),
        "y".repeat(DEFAULT_BUDGET.nestedAgentsMaxBytes + 1),
      );
      writeFileSync(
        path.join(dir, ".agents/skills/demo/SKILL.md"),
        `---\nname: demo\ndescription: "${"z".repeat(DEFAULT_BUDGET.skillDescMaxBytes + 5)}"\n---\n`,
      );
      writeFileSync(
        path.join(dir, ".claude/rules/unscoped.md"),
        "# Always loaded without paths\n",
      );

      const res = checkAgentContextBudget(dir);
      expect(res.ok).toBe(false);
      expect(res.violations.some((v) => v.includes("Root AGENTS.md"))).toBe(
        true,
      );
      expect(res.violations.some((v) => v.includes("Root CLAUDE.md"))).toBe(
        true,
      );
      expect(
        res.violations.some((v) => v.includes("apps/demo/AGENTS.md")),
      ).toBe(true);
      expect(
        res.violations.some((v) => v.includes(".agents/skills/demo/SKILL.md")),
      ).toBe(true);
      expect(
        res.violations.some((v) => v.includes(".claude/rules/unscoped.md")),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes on the real repository", () => {
    const res = checkAgentContextBudget(REPO_ROOT);
    expect(res.violations).toEqual([]);
    expect(res.ok).toBe(true);
  });

  it("executes the CLI entrypoint cross-platform and prints budget metrics", () => {
    const run = spawnSync(process.execPath, [CLI_PATH], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(run.status).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.stdout).toMatch(
      /^Agent context budget OK: root AGENTS\.md=\d+B, nested\(\d+\)=\d+B \(max \d+B\), skills\(\d+\) desc=\d+B \(max \d+B\), scoped rules=\d+\.\r?\n$/,
    );
  });
});
