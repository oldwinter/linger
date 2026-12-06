import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..");

function walkFiles(
  dir: string,
  predicate: (relPath: string) => boolean,
): string[] {
  const results: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (
        entry.name === "node_modules" ||
        entry.name === ".git" ||
        entry.name === "dist" ||
        entry.name === "build" ||
        entry.name === ".next" ||
        entry.name === "vendor"
      ) {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      const relPath = path
        .relative(repoRoot, fullPath)
        .split(path.sep)
        .join("/");
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && predicate(relPath)) {
        results.push(relPath);
      }
    }
  }
  return results.sort();
}

describe("repository security drift-prevention gates", () => {
  it("forbids duplicate nonPublicPrefixes definitions outside packages/secguard-go/netaddr/", () => {
    const goFiles = [
      ...walkFiles(path.join(repoRoot, "apps"), (p) => p.endsWith(".go")),
      ...walkFiles(path.join(repoRoot, "packages"), (p) => p.endsWith(".go")),
    ];
    const violations: string[] = [];
    const declPattern =
      /\b(?:nonPublicPrefixes|nonPublicOnlyPrefixes|disallowedSpecialPrefixes|relayDisallowedPrefixes|relayNonPublicOnlyPrefixes)\s*(?::?=|\[\])/u;
    for (const relPath of goFiles) {
      if (relPath.startsWith("packages/secguard-go/netaddr/")) continue;
      if (relPath.endsWith("_test.go")) continue;
      const content = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
      if (declPattern.test(content)) {
        violations.push(relPath);
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids duplicate protectedPaths or protectedWorkspaceEntries definitions outside permission/protected_paths.go", () => {
    const canonicalPath =
      "apps/computer/local-daemon/internal/permission/protected_paths.go";
    const goFiles = [
      ...walkFiles(path.join(repoRoot, "apps"), (p) => p.endsWith(".go")),
      ...walkFiles(path.join(repoRoot, "packages"), (p) => p.endsWith(".go")),
    ];
    const violations: string[] = [];
    const declPattern =
      /\b(?:protectedPaths|protectedWorkspaceEntries|protectedWorkspaceSegments|protectedWorkspaceRootDirs)\s*(?::?=|map\[)/u;
    for (const relPath of goFiles) {
      if (relPath === canonicalPath) continue;
      if (relPath.endsWith("_test.go")) continue;
      const content = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
      if (declPattern.test(content)) {
        violations.push(relPath);
      }
    }
    expect(violations).toEqual([]);
  });

  it("requires read_only_sweep runtime policy helpers to be wired into non-test production code", () => {
    const daemonRoot = path.join(repoRoot, "apps/computer/local-daemon");
    const prodGoFiles = walkFiles(
      daemonRoot,
      (p) =>
        p.endsWith(".go") &&
        !p.endsWith("_test.go") &&
        p !==
          "apps/computer/local-daemon/internal/permission/read_only_sweep.go",
    );
    const requiredHelpers = [
      "ClaudeReadOnlySweepDisallowedTools",
      "CodexReadOnlySweepRules",
    ] as const;
    for (const helper of requiredHelpers) {
      const callers = prodGoFiles.filter((relPath) =>
        fs
          .readFileSync(path.join(repoRoot, relPath), "utf8")
          .includes(`${helper}(`),
      );
      expect(
        callers.length,
        `${helper} must be called in non-test production code (zero-caller dead-code regression)`,
      ).toBeGreaterThan(0);
    }
  });

  it("requires every Authorize*Read query in apps/teamhub/internal/store/queries/*.sql to enforce Sponsor/Owner visibility", () => {
    const queriesDir = path.join(
      repoRoot,
      "apps/teamhub/internal/store/queries",
    );
    const sqlFiles = walkFiles(queriesDir, (p) => p.endsWith(".sql"));
    const checked: string[] = [];
    const violations: string[] = [];

    for (const relPath of sqlFiles) {
      const content = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
      const blocks = content.split(/(?=^--\s*name:\s*)/mu);
      for (const block of blocks) {
        const header = block.match(/^--\s*name:\s*(Authorize\w*Read)\b/mu);
        if (!header) continue;
        const queryName = header[1]!;
        checked.push(`${relPath}:${queryName}`);
        const whereIdx = block.search(/\bWHERE\b/iu);
        const whereClause = whereIdx >= 0 ? block.slice(whereIdx) : "";
        const hasOwnershipPredicate =
          /\b(?:created_by_actor_id|represented_human_actor_id|user_artifact_owner_actor_id)\b/iu.test(
            whereClause,
          );
        if (!hasOwnershipPredicate) {
          violations.push(`${relPath}:${queryName}`);
        }
      }
    }

    expect(checked.length).toBeGreaterThanOrEqual(3);
    expect(violations).toEqual([]);
  });
});
