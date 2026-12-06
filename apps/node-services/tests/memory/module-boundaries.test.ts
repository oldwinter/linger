import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const memoryRoot = fileURLToPath(new URL("../../src/memory/", import.meta.url));
const searchRoot = path.join(memoryRoot, "search");

// `search/source-store.ts` owns staging/projection persistence under
// `memory-state/raw/`, not query authority. All query-path modules stay
// filesystem-free and only import pure identity helpers from it.
const FS_ALLOWED_FILES = new Set(["search/source-store.ts"]);
const ALLOWED_SOURCE_STORE_VALUE_IMPORTS = new Set([
  "MAX_SOURCE_FILES",
  "rawEvidenceId",
  "rawSourceOriginKind",
]);

const FS_SPECIFIERS = new Set([
  "node:fs",
  "node:fs/promises",
  "fs",
  "fs/promises",
]);
const FORBIDDEN_GRAPH_OR_MODEL_PATTERNS = [
  /(?:^|\/)graph(?:\/|$)/u,
  /(?:^|\/)llm[^/]*$/u,
  /(?:^|\/)runtime-model-call[^/]*$/u,
];

function parseFile(filePath: string, sourceText: string): ts.SourceFile {
  return ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
}

function extractSpecifiers(sourceFile: ts.SourceFile): string[] {
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require")) &&
      node.arguments.length >= 1
    ) {
      const first = node.arguments[0];
      if (first && ts.isStringLiteral(first)) {
        specifiers.push(first.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

function checkModuleImports(
  relativePath: string,
  sourceText: string,
): string[] {
  const sourceFile = parseFile(relativePath, sourceText);
  const violations: string[] = [];
  for (const specifier of extractSpecifiers(sourceFile)) {
    if (!FS_ALLOWED_FILES.has(relativePath) && FS_SPECIFIERS.has(specifier)) {
      violations.push(`${relativePath}: forbidden fs import ${specifier}`);
    }
    if (
      FORBIDDEN_GRAPH_OR_MODEL_PATTERNS.some((pattern) =>
        pattern.test(specifier),
      )
    ) {
      violations.push(
        `${relativePath}: forbidden graph/model import ${specifier}`,
      );
    }
  }
  return violations;
}

function checkSourceStoreValueImports(
  relativePath: string,
  sourceText: string,
): string[] {
  const sourceFile = parseFile(relativePath, sourceText);
  const violations: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /(?:^|\/)source-store(?:\.js)?$/u.test(node.moduleSpecifier.text) &&
      node.importClause &&
      !node.importClause.isTypeOnly
    ) {
      const bindings = node.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          const importedName = element.propertyName?.text ?? element.name.text;
          if (!ALLOWED_SOURCE_STORE_VALUE_IMPORTS.has(importedName)) {
            violations.push(`${relativePath}: source-store.${importedName}`);
          }
        }
      } else {
        violations.push(`${relativePath}: non-named import from source-store`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
}

async function targetFiles(): Promise<string[]> {
  const entries = await fs.readdir(searchRoot, { withFileTypes: true });
  const searchFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => path.join(searchRoot, entry.name))
    .sort();
  return [path.join(memoryRoot, "knowledge-query.ts"), ...searchFiles];
}

describe("Memory search and query module boundaries", () => {
  it("forbids graph/*, llm*, and runtime-model-call* across knowledge-query.ts and search/*.ts, and fs outside source-store.ts", async () => {
    const violations: string[] = [];
    for (const file of await targetFiles()) {
      const relative = path
        .relative(memoryRoot, file)
        .split(path.sep)
        .join("/");
      const sourceText = await fs.readFile(file, "utf8");
      violations.push(...checkModuleImports(relative, sourceText));
    }
    expect(violations).toEqual([]);
  });

  it("restricts query-path imports from search/source-store.ts to pure identity helpers", async () => {
    const violations: string[] = [];
    for (const file of await targetFiles()) {
      const relative = path
        .relative(memoryRoot, file)
        .split(path.sep)
        .join("/");
      if (relative === "search/source-store.ts") continue;
      const sourceText = await fs.readFile(file, "utf8");
      violations.push(...checkSourceStoreValueImports(relative, sourceText));
    }
    expect(violations).toEqual([]);
  });

  it("detects synthetic module boundary violations", () => {
    expect(
      checkModuleImports(
        "knowledge-query.ts",
        [
          'import fs from "node:fs";',
          'import fsp from "node:fs/promises";',
          'import legacyFs from "fs";',
          'import { buildWikiGraph } from "./graph/build.js";',
          'import { memoryContextWindow } from "./llm.js";',
          'import { callRuntimeModel } from "../runtime-model-call.js";',
        ].join("\n"),
      ),
    ).toHaveLength(6);

    expect(
      checkSourceStoreValueImports(
        "knowledge-query.ts",
        'import { readWorkspaceText, rawEvidenceId } from "./search/source-store.js";',
      ),
    ).toEqual(["knowledge-query.ts: source-store.readWorkspaceText"]);
  });
});
