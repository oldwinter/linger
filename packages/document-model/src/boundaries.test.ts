// @vitest-environment node
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const srcRoot = path.join(packageRoot, "src");

interface PackageManifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

const NODE_BUILTINS = new Set([
  "assert",
  "buffer",
  "child_process",
  "crypto",
  "fs",
  "fs/promises",
  "http",
  "https",
  "net",
  "os",
  "path",
  "process",
  "stream",
  "timers",
  "url",
  "util",
  "worker_threads",
]);

const FORBIDDEN_PACKAGES = [
  /^node:/u,
  /^react(?:\/|$|-)/u,
  /^hono(?:\/|$)/u,
  /^postgres(?:\/|$)/u,
  /^@hocuspocus\//u,
  /^apps\//u,
];

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/gu, "$1");
}

function extractModuleSpecifiers(source: string): string[] {
  const cleaned = stripComments(source);
  const specifiers: string[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gu,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/gu,
  ];
  for (const pattern of patterns) {
    for (const match of cleaned.matchAll(pattern)) {
      if (match[1]) specifiers.push(match[1]);
    }
  }
  return specifiers;
}

function isForbiddenSpecifier(specifier: string, filePath: string): boolean {
  if (
    NODE_BUILTINS.has(specifier) ||
    FORBIDDEN_PACKAGES.some((pattern) => pattern.test(specifier))
  ) {
    return true;
  }
  if (specifier.startsWith(".")) {
    const resolved = path.resolve(path.dirname(filePath), specifier);
    const repoRoot = path.resolve(packageRoot, "../..");
    const relativeToRepo = path
      .relative(repoRoot, resolved)
      .split(path.sep)
      .join("/");
    if (relativeToRepo.startsWith("apps/")) return true;
  }
  return false;
}

function findNestedBarrels(relativePaths: readonly string[]): string[] {
  return relativePaths.filter(
    (relative) => relative !== "index.ts" && relative.endsWith("/index.ts"),
  );
}

async function sourceFiles(): Promise<string[]> {
  const entries = await fs.readdir(srcRoot, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith(".ts") &&
        !entry.name.endsWith(".test.ts"),
    )
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
}

describe("document-model boundaries", () => {
  it("declares no forbidden runtime or framework dependencies in package.json", async () => {
    const manifest = JSON.parse(
      await fs.readFile(path.join(packageRoot, "package.json"), "utf8"),
    ) as PackageManifest;
    const dependencyNames = [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
    ];
    const violations = dependencyNames.filter(
      (name) =>
        NODE_BUILTINS.has(name) ||
        FORBIDDEN_PACKAGES.some((pattern) => pattern.test(name)),
    );
    expect(violations).toEqual([]);
  });

  it("imports no node:*, react*, hono, postgres, @hocuspocus/*, or apps/* in src/", async () => {
    const violations: string[] = [];
    for (const file of await sourceFiles()) {
      const relative = path.relative(srcRoot, file).split(path.sep).join("/");
      const source = await fs.readFile(file, "utf8");
      for (const specifier of extractModuleSpecifiers(source)) {
        if (isForbiddenSpecifier(specifier, file)) {
          violations.push(`${relative}: ${specifier}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps no nested src/**/index.ts barrel files", async () => {
    const entries = await fs.readdir(srcRoot, {
      recursive: true,
      withFileTypes: true,
    });
    const relativePaths = entries
      .filter((entry) => entry.isFile())
      .map((entry) =>
        path
          .relative(srcRoot, path.join(entry.parentPath, entry.name))
          .split(path.sep)
          .join("/"),
      );
    expect(findNestedBarrels(relativePaths)).toEqual([]);
  });

  it("detects synthetic boundary violations", () => {
    const sampleFile = path.join(srcRoot, "sample.ts");
    expect(isForbiddenSpecifier("node:crypto", sampleFile)).toBe(true);
    expect(isForbiddenSpecifier("react", sampleFile)).toBe(true);
    expect(isForbiddenSpecifier("react-dom", sampleFile)).toBe(true);
    expect(isForbiddenSpecifier("hono", sampleFile)).toBe(true);
    expect(isForbiddenSpecifier("postgres", sampleFile)).toBe(true);
    expect(isForbiddenSpecifier("@hocuspocus/server", sampleFile)).toBe(true);
    expect(
      isForbiddenSpecifier("../../../apps/web/src/index.ts", sampleFile),
    ).toBe(true);
    expect(isForbiddenSpecifier("@blocknote/core", sampleFile)).toBe(false);

    expect(
      findNestedBarrels(["index.ts", "nested/index.ts", "a/b/index.ts"]),
    ).toEqual(["nested/index.ts", "a/b/index.ts"]);
  });
});
