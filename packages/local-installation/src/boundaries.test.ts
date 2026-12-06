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

const FORBIDDEN_PACKAGES = [
  /^apps\//u,
  /^react(?:\/|$)/u,
  /^react-dom(?:\/|$)/u,
  /^electron(?:\/|$)/u,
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

function hasDirectFsRename(source: string): boolean {
  const cleaned = stripComments(source);
  // Named import of `rename` from node:fs/promises or fs/promises.
  const fsPromisesNamed =
    /\bimport\s+(?!type\b)\{([^}]*)\}\s+from\s+["'](?:node:)?fs\/promises["']/gu;
  for (const match of cleaned.matchAll(fsPromisesNamed)) {
    const names = (match[1] ?? "").split(",").map((part) =>
      part
        .trim()
        .split(/\s+as\s+/u)[0]
        ?.trim(),
    );
    if (names.includes("rename")) return true;
  }
  // Namespace or default import of node:fs/promises used with `.rename(`.
  const fsPromisesDefault =
    /\bimport\s+(?!type\b)(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s+["'](?:node:)?fs\/promises["']/gu;
  for (const match of cleaned.matchAll(fsPromisesDefault)) {
    const alias = match[1];
    if (alias && new RegExp(`\\b${alias}\\.rename\\s*\\(`, "u").test(cleaned)) {
      return true;
    }
  }
  // `promises.rename(` or `renameSync` from node:fs.
  if (/\bpromises\.rename\s*\(/u.test(cleaned)) return true;
  return false;
}

function isLocalModelsLockImport(specifier: string): boolean {
  return /(?:^|\/)local-models-lock(?:\.(?:[cm]?js|[cm]?ts))?$/u.test(
    specifier,
  );
}

function isForbiddenSpecifier(specifier: string, filePath: string): boolean {
  if (FORBIDDEN_PACKAGES.some((pattern) => pattern.test(specifier))) {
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

async function runtimeSourceFiles(): Promise<string[]> {
  const entries = await fs.readdir(srcRoot, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => {
      if (!entry.isFile()) return false;
      if (!/\.(?:ts|mts|js|mjs)$/u.test(entry.name)) return false;
      if (entry.name.endsWith(".test.ts")) return false;
      const relative = path
        .relative(srcRoot, path.join(entry.parentPath, entry.name))
        .split(path.sep)
        .join("/");
      return !relative.startsWith("test-support/");
    })
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
}

describe("local-installation boundaries", () => {
  it("routes all node:fs/promises rename calls through fs-retry.ts", async () => {
    const violations: string[] = [];
    for (const file of await runtimeSourceFiles()) {
      const relative = path.relative(srcRoot, file).split(path.sep).join("/");
      if (relative === "fs-retry.ts") continue;
      const source = await fs.readFile(file, "utf8");
      if (hasDirectFsRename(source)) violations.push(relative);
    }
    expect(violations).toEqual([]);
  });

  it("imports local-models-lock only from local-models.ts", async () => {
    const violations: string[] = [];
    for (const file of await runtimeSourceFiles()) {
      const relative = path.relative(srcRoot, file).split(path.sep).join("/");
      if (relative === "local-models.ts") continue;
      const source = await fs.readFile(file, "utf8");
      for (const specifier of extractModuleSpecifiers(source)) {
        if (isLocalModelsLockImport(specifier)) {
          violations.push(`${relative}: ${specifier}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids apps/*, react, react-dom, and electron in source and package.json", async () => {
    const manifest = JSON.parse(
      await fs.readFile(path.join(packageRoot, "package.json"), "utf8"),
    ) as PackageManifest;
    const dependencyNames = [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
    ];
    const forbiddenDeps = dependencyNames.filter((name) =>
      FORBIDDEN_PACKAGES.some((pattern) => pattern.test(name)),
    );
    expect(forbiddenDeps).toEqual([]);

    const violations: string[] = [];
    for (const file of await runtimeSourceFiles()) {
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

  it("detects synthetic boundary violations", () => {
    expect(
      hasDirectFsRename('import { readFile, rename } from "node:fs/promises";'),
    ).toBe(true);
    expect(
      hasDirectFsRename(
        'import fs from "node:fs/promises";\nawait fs.rename(a, b);',
      ),
    ).toBe(true);
    expect(
      hasDirectFsRename('import { renameRetrying } from "./fs-retry.js";'),
    ).toBe(false);

    expect(isLocalModelsLockImport("./local-models-lock.js")).toBe(true);
    expect(
      isLocalModelsLockImport("@linger/local-installation/local-models-lock"),
    ).toBe(true);
    expect(isLocalModelsLockImport("./local-models.js")).toBe(false);

    const sampleFile = path.join(srcRoot, "sample.ts");
    expect(isForbiddenSpecifier("react", sampleFile)).toBe(true);
    expect(isForbiddenSpecifier("react-dom/client", sampleFile)).toBe(true);
    expect(isForbiddenSpecifier("electron", sampleFile)).toBe(true);
    expect(
      isForbiddenSpecifier("../../../apps/desktop/src/main.js", sampleFile),
    ).toBe(true);
    expect(isForbiddenSpecifier("@linger/service-kit", sampleFile)).toBe(false);
  });
});
