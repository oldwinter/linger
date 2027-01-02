#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_BUDGET = {
  rootAgentsMaxBytes: 3_200,
  claudePointerMaxBytes: 64,
  nestedAgentsMaxBytes: 12_000,
  nestedAgentsTotalMaxBytes: 96_000,
  skillDescMaxBytes: 220,
  skillDescTotalMaxBytes: 2_800,
  unscopedRulesMaxCount: 0,
};

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "target",
  "vendor",
  "coverage",
  ".turbo",
  ".cache",
  ".linger-runtime",
  ".worktrees",
  ".tools",
]);

function walkAgentsMd(rootDir, currentDir = rootDir, out = []) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkAgentsMd(rootDir, full, out);
    } else if (entry.name === "AGENTS.md") {
      out.push(path.relative(rootDir, full).replaceAll("\\", "/"));
    }
  }
  return out.sort();
}

export function extractFrontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  return match ? match[1] : null;
}

export function extractSkillDescription(content) {
  const fm = extractFrontmatter(content);
  if (!fm) return "";
  const match = /^description:\s*(.*)$/m.exec(fm);
  if (!match) return "";
  const raw = match[1].trim();
  if (raw === ">" || raw === "|" || raw === ">-" || raw === "|-") {
    const rest = fm.slice(match.index + match[0].length).split(/\r?\n/);
    const lines = [];
    for (let i = 1; i < rest.length; i++) {
      const ln = rest[i];
      if (/^[ \t]/.test(ln) || ln.trim() === "") {
        if (ln.trim()) lines.push(ln.trim());
      } else {
        break;
      }
    }
    return lines.join(" ");
  }
  return raw.replace(/^["']|["']$/g, "");
}

export function checkAgentContextBudget(repoRoot, budget = DEFAULT_BUDGET) {
  const violations = [];
  const metrics = {
    rootAgentsBytes: 0,
    claudeMdBytes: 0,
    nestedAgentsCount: 0,
    nestedAgentsTotalBytes: 0,
    nestedAgentsMaxObserved: { file: "", bytes: 0 },
    skillCount: 0,
    skillDescTotalBytes: 0,
    skillDescMaxObserved: { skill: "", bytes: 0 },
    rulesCount: 0,
    unscopedRulesCount: 0,
  };

  const rootAgentsPath = path.join(repoRoot, "AGENTS.md");
  if (!existsSync(rootAgentsPath)) {
    violations.push("Missing root AGENTS.md");
  } else {
    metrics.rootAgentsBytes = readFileSync(rootAgentsPath).byteLength;
    if (metrics.rootAgentsBytes > budget.rootAgentsMaxBytes) {
      violations.push(
        `Root AGENTS.md is ${metrics.rootAgentsBytes}B (limit ${budget.rootAgentsMaxBytes}B)`,
      );
    }
  }

  const claudeMdPath = path.join(repoRoot, "CLAUDE.md");
  if (!existsSync(claudeMdPath)) {
    violations.push(
      "Missing root CLAUDE.md pointer (must import @AGENTS.md so Claude Code loads root instructions without duplicating them)",
    );
  } else {
    const claudeRaw = readFileSync(claudeMdPath, "utf8");
    metrics.claudeMdBytes = Buffer.byteLength(claudeRaw, "utf8");
    if (claudeRaw.trim() !== "@AGENTS.md") {
      violations.push(
        `Root CLAUDE.md must contain only "@AGENTS.md" to avoid shadowing AGENTS.md (found ${metrics.claudeMdBytes}B)`,
      );
    } else if (metrics.claudeMdBytes > budget.claudePointerMaxBytes) {
      violations.push(
        `Root CLAUDE.md is ${metrics.claudeMdBytes}B (limit ${budget.claudePointerMaxBytes}B)`,
      );
    }
  }

  for (const rel of walkAgentsMd(repoRoot)) {
    if (rel === "AGENTS.md") continue;
    const bytes = readFileSync(path.join(repoRoot, rel)).byteLength;
    metrics.nestedAgentsCount++;
    metrics.nestedAgentsTotalBytes += bytes;
    if (bytes > metrics.nestedAgentsMaxObserved.bytes) {
      metrics.nestedAgentsMaxObserved = { file: rel, bytes };
    }
    if (bytes > budget.nestedAgentsMaxBytes) {
      violations.push(
        `${rel} is ${bytes}B (limit ${budget.nestedAgentsMaxBytes}B); move detailed specs to docs/architecture/`,
      );
    }
  }
  if (metrics.nestedAgentsTotalBytes > budget.nestedAgentsTotalMaxBytes) {
    violations.push(
      `Total nested AGENTS.md is ${metrics.nestedAgentsTotalBytes}B (limit ${budget.nestedAgentsTotalMaxBytes}B)`,
    );
  }

  const skillsDir = path.join(repoRoot, ".agents", "skills");
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true }).sort(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const skillMd = path.join(skillsDir, entry.name, "SKILL.md");
      if (!existsSync(skillMd)) continue;
      metrics.skillCount++;
      const desc = extractSkillDescription(readFileSync(skillMd, "utf8"));
      const bytes = Buffer.byteLength(desc, "utf8");
      metrics.skillDescTotalBytes += bytes;
      if (bytes > metrics.skillDescMaxObserved.bytes) {
        metrics.skillDescMaxObserved = { skill: entry.name, bytes };
      }
      if (bytes > budget.skillDescMaxBytes) {
        violations.push(
          `.agents/skills/${entry.name}/SKILL.md description is ${bytes}B (limit ${budget.skillDescMaxBytes}B)`,
        );
      }
    }
  }
  if (metrics.skillDescTotalBytes > budget.skillDescTotalMaxBytes) {
    violations.push(
      `Total .agents/skills descriptions are ${metrics.skillDescTotalBytes}B (limit ${budget.skillDescTotalMaxBytes}B)`,
    );
  }

  const rulesDir = path.join(repoRoot, ".claude", "rules");
  if (existsSync(rulesDir)) {
    for (const entry of readdirSync(rulesDir, { withFileTypes: true }).sort(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      metrics.rulesCount++;
      const content = readFileSync(path.join(rulesDir, entry.name), "utf8");
      const fm = extractFrontmatter(content);
      const hasPaths = Boolean(fm && /^paths:\s*/m.test(fm));
      if (!hasPaths) {
        metrics.unscopedRulesCount++;
        violations.push(
          `.claude/rules/${entry.name} is missing a "paths:" frontmatter scope (unscoped rules load every turn)`,
        );
      }
    }
  }
  if (metrics.unscopedRulesCount > budget.unscopedRulesMaxCount) {
    violations.push(
      `Found ${metrics.unscopedRulesCount} unscoped .claude/rules/*.md files (limit ${budget.unscopedRulesMaxCount})`,
    );
  }

  return { ok: violations.length === 0, violations, metrics };
}

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const isCli =
  Boolean(process.argv[1]) &&
  (import.meta.url === pathToFileURL(process.argv[1]).href ||
    path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH));

if (isCli) {
  const repoRoot = path.resolve(path.dirname(SCRIPT_PATH), "../..");
  const result = checkAgentContextBudget(repoRoot);
  if (!result.ok) {
    process.stderr.write(
      "Agent context budget check failed:\n" +
        result.violations.map((v) => `  - ${v}`).join("\n") +
        "\n",
    );
    process.exitCode = 1;
  } else {
    const m = result.metrics;
    process.stdout.write(
      `Agent context budget OK: root AGENTS.md=${m.rootAgentsBytes}B, ` +
        `nested(${m.nestedAgentsCount})=${m.nestedAgentsTotalBytes}B (max ${m.nestedAgentsMaxObserved.bytes}B), ` +
        `skills(${m.skillCount}) desc=${m.skillDescTotalBytes}B (max ${m.skillDescMaxObserved.bytes}B), ` +
        `scoped rules=${m.rulesCount}.\n`,
    );
  }
}
