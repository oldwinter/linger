import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const srcRoot = path.join(packageRoot, "src");

interface PackageManifest {
  dependencies?: Record<string, string>;
}

const NODE_ONLY_ENTRIES = new Set([
  "channel-bridge.ts",
  "node.ts",
  "windows-private.ts",
]);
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

function isNodeSpecifier(specifier: string): boolean {
  return specifier.startsWith("node:") || NODE_BUILTINS.has(specifier);
}

function readsProcessEnv(source: string): boolean {
  return /\bprocess\.env\b/u.test(stripComments(source));
}

function isNodeOnlyPath(relativePath: string): boolean {
  return (
    NODE_ONLY_ENTRIES.has(relativePath) || relativePath.startsWith("node/")
  );
}

async function runtimeSourceFiles(): Promise<string[]> {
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

describe("service-kit boundaries", () => {
  it("declares zero runtime dependencies in package.json", async () => {
    const manifest = JSON.parse(
      await fs.readFile(path.join(packageRoot, "package.json"), "utf8"),
    ) as PackageManifest;
    expect(Object.keys(manifest.dependencies ?? {})).toEqual([]);
  });

  it("never reads process.env in runtime source files", async () => {
    const violations: string[] = [];
    for (const file of await runtimeSourceFiles()) {
      const relative = path.relative(srcRoot, file).split(path.sep).join("/");
      const source = await fs.readFile(file, "utf8");
      if (readsProcessEnv(source)) violations.push(relative);
    }
    expect(violations).toEqual([]);
  });

  it("keeps isomorphic source files free of node:* imports", async () => {
    const violations: string[] = [];
    for (const file of await runtimeSourceFiles()) {
      const relative = path.relative(srcRoot, file).split(path.sep).join("/");
      if (isNodeOnlyPath(relative)) continue;
      const source = await fs.readFile(file, "utf8");
      for (const specifier of extractModuleSpecifiers(source)) {
        if (isNodeSpecifier(specifier)) {
          violations.push(`${relative}: ${specifier}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("detects synthetic boundary violations", () => {
    expect(readsProcessEnv("const x = process.env.FOO;")).toBe(true);
    expect(readsProcessEnv("// process.env is passed by callers")).toBe(false);
    expect(isNodeSpecifier("node:crypto")).toBe(true);
    expect(isNodeSpecifier("path")).toBe(true);
    expect(isNodeSpecifier("./json-logger.js")).toBe(false);
    expect(isNodeOnlyPath("node.ts")).toBe(true);
    expect(isNodeOnlyPath("node/helper.ts")).toBe(true);
    expect(isNodeOnlyPath("windows-private.ts")).toBe(true);
    expect(isNodeOnlyPath("index.ts")).toBe(false);
  });
});
