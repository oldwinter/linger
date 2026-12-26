import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const srcRoot = fileURLToPath(new URL("../src/", import.meta.url));
const ROLES = ["agent", "document", "llm-wiki", "memory", "voice"] as const;
type RoleName = (typeof ROLES)[number];
const ROLE_SET = new Set<string>(ROLES);

const PROCESS_SIGNAL_METHODS = new Set([
  "on",
  "once",
  "addListener",
  "prependListener",
]);
const LIFECYCLE_SIGNALS = new Set(["SIGINT", "SIGTERM"]);
const LLM_WIKI_FORBIDDEN_MODULES = [
  /^(?:node:)?child_process(?:\/|$)/u,
  /^(?:node:)?https?(?:\/|$)/u,
  /^undici(?:\/|$)/u,
  /^@modelcontextprotocol\/sdk(?:\/|$)/u,
];
const DOCUMENT_FORBIDDEN_MODULES = [
  /^undici(?:\/|$)/u,
  /^@linger\/wire-contracts\/[^/]+\/client(?:\/|$)/u,
];

interface ParsedImport {
  readonly specifier: string;
  readonly isTypeOnly: boolean;
}

function parseSourceFile(filePath: string, sourceText: string): ts.SourceFile {
  return ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

function collectImports(sourceFile: ts.SourceFile): ParsedImport[] {
  const imports: ParsedImport[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const clause = node.importClause;
      let isTypeOnly = false;
      if (clause) {
        if (clause.isTypeOnly) {
          isTypeOnly = true;
        } else if (
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly)
        ) {
          isTypeOnly = true;
        }
      }
      imports.push({ specifier: node.moduleSpecifier.text, isTypeOnly });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      let isTypeOnly = node.isTypeOnly;
      if (
        !isTypeOnly &&
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        isTypeOnly = true;
      }
      imports.push({ specifier: node.moduleSpecifier.text, isTypeOnly });
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1
    ) {
      const first = node.arguments[0];
      if (first && ts.isStringLiteral(first)) {
        imports.push({ specifier: first.text, isTypeOnly: false });
      }
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      node.arguments.length >= 1
    ) {
      const first = node.arguments[0];
      if (first && ts.isStringLiteral(first)) {
        imports.push({ specifier: first.text, isTypeOnly: false });
      }
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      imports.push({ specifier: node.argument.literal.text, isTypeOnly: true });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return imports;
}

function findCrossRoleRuntimeImports(
  role: RoleName,
  filePath: string,
  sourceText: string,
  parsed?: ts.SourceFile,
): string[] {
  const sourceFile = parsed ?? parseSourceFile(filePath, sourceText);
  const violations: string[] = [];
  for (const imp of collectImports(sourceFile)) {
    if (imp.isTypeOnly || !imp.specifier.startsWith(".")) continue;
    const resolved = path.resolve(path.dirname(filePath), imp.specifier);
    const relativeToSrc = path
      .relative(srcRoot, resolved)
      .split(path.sep)
      .join("/");
    const targetRole = relativeToSrc.split("/")[0] ?? "";
    if (ROLE_SET.has(targetRole) && targetRole !== role) {
      violations.push(
        `${path.relative(srcRoot, filePath)} -> ${imp.specifier} (role: ${targetRole})`,
      );
    }
  }
  return violations;
}

function findForbiddenProcessCalls(
  filePath: string,
  sourceText: string,
  parsed?: ts.SourceFile,
): string[] {
  const sourceFile = parsed ?? parseSourceFile(filePath, sourceText);
  const violations: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "process"
    ) {
      const method = node.expression.name.text;
      if (method === "exit" || method === "cwd") {
        violations.push(
          `${path.relative(srcRoot, filePath)}: process.${method}()`,
        );
      } else if (PROCESS_SIGNAL_METHODS.has(method)) {
        const firstArg = node.arguments[0];
        if (
          firstArg &&
          ts.isStringLiteral(firstArg) &&
          LIFECYCLE_SIGNALS.has(firstArg.text)
        ) {
          violations.push(
            `${path.relative(srcRoot, filePath)}: process.${method}("${firstArg.text}")`,
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
}

function hasGlobalFetchUsage(
  filePath: string,
  sourceText: string,
  parsed?: ts.SourceFile,
): boolean {
  const sourceFile = parsed ?? parseSourceFile(filePath, sourceText);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === "globalThis" ||
        node.expression.text === "window") &&
      node.name.text === "fetch"
    ) {
      found = true;
      return;
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (node.expression.text === "fetch") {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function matchesAny(specifier: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(specifier));
}

const sourceFileCache = new Map<
  string,
  { text: string; ast?: ts.SourceFile }
>();
const fileListCache = new Map<string, Promise<string[]>>();

async function readCachedSource(
  filePath: string,
): Promise<{ text: string; ast?: ts.SourceFile }> {
  let entry = sourceFileCache.get(filePath);
  if (!entry) {
    entry = { text: await fs.readFile(filePath, "utf8") };
    sourceFileCache.set(filePath, entry);
  }
  return entry;
}

function getCachedAst(
  filePath: string,
  entry: { text: string; ast?: ts.SourceFile },
): ts.SourceFile {
  entry.ast ??= parseSourceFile(filePath, entry.text);
  return entry.ast;
}

async function listSourceFiles(directory: string): Promise<string[]> {
  let pending = fileListCache.get(directory);
  if (!pending) {
    pending = fs
      .readdir(directory, { recursive: true, withFileTypes: true })
      .then((entries) =>
        entries
          .filter(
            (entry) =>
              entry.isFile() && /\.(?:ts|mts|js|mjs)$/u.test(entry.name),
          )
          .map((entry) => path.join(entry.parentPath, entry.name))
          .sort(),
      );
    fileListCache.set(directory, pending);
  }
  return pending;
}

describe("node-services architectural boundaries", () => {
  it("prevents role directories from importing runtime modules from another role", async () => {
    const violations: string[] = [];
    for (const role of ROLES) {
      for (const file of await listSourceFiles(path.join(srcRoot, role))) {
        const entry = await readCachedSource(file);
        if (!entry.text.includes("..")) continue;
        violations.push(
          ...findCrossRoleRuntimeImports(
            role,
            file,
            entry.text,
            getCachedAst(file, entry),
          ),
        );
      }
    }
    expect(violations).toEqual([]);
  });

  it("prevents role directories from calling process.exit, process.cwd, or SIGINT/SIGTERM handlers", async () => {
    const violations: string[] = [];
    for (const role of ROLES) {
      for (const file of await listSourceFiles(path.join(srcRoot, role))) {
        const entry = await readCachedSource(file);
        if (!entry.text.includes("process.")) continue;
        violations.push(
          ...findForbiddenProcessCalls(
            file,
            entry.text,
            getCachedAst(file, entry),
          ),
        );
      }
    }
    expect(violations).toEqual([]);
  });

  it("isolates jsdom imports exclusively to src/document/**", async () => {
    const outsideDocument: string[] = [];
    const insideDocument: string[] = [];
    for (const file of await listSourceFiles(srcRoot)) {
      const entry = await readCachedSource(file);
      if (!entry.text.includes("jsdom")) continue;
      const sourceFile = getCachedAst(file, entry);
      const importsJsdom = collectImports(sourceFile).some(
        (imp) =>
          imp.specifier === "jsdom" || imp.specifier.startsWith("jsdom/"),
      );
      if (!importsJsdom) continue;
      const relative = path.relative(srcRoot, file).split(path.sep).join("/");
      if (relative.startsWith("document/")) {
        insideDocument.push(relative);
      } else {
        outsideDocument.push(relative);
      }
    }
    expect(outsideDocument).toEqual([]);
    expect(insideDocument.length).toBeGreaterThan(0);
  });

  it("forbids fetch, undici, and wire-contract clients in src/document/**", async () => {
    const violations: string[] = [];
    for (const file of await listSourceFiles(path.join(srcRoot, "document"))) {
      const relative = path.relative(srcRoot, file).split(path.sep).join("/");
      const entry = await readCachedSource(file);
      const sourceFile = getCachedAst(file, entry);
      for (const imp of collectImports(sourceFile)) {
        if (matchesAny(imp.specifier, DOCUMENT_FORBIDDEN_MODULES)) {
          violations.push(`${relative}: import ${imp.specifier}`);
        }
      }
      if (
        entry.text.includes("fetch") &&
        hasGlobalFetchUsage(file, entry.text, sourceFile)
      ) {
        violations.push(`${relative}: global fetch usage`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids subprocesses, raw HTTP, undici, MCP SDK, and fetch in src/llm-wiki/**", async () => {
    const violations: string[] = [];
    for (const file of await listSourceFiles(path.join(srcRoot, "llm-wiki"))) {
      const relative = path.relative(srcRoot, file).split(path.sep).join("/");
      const entry = await readCachedSource(file);
      const sourceFile = getCachedAst(file, entry);
      for (const imp of collectImports(sourceFile)) {
        if (matchesAny(imp.specifier, LLM_WIKI_FORBIDDEN_MODULES)) {
          violations.push(`${relative}: import ${imp.specifier}`);
        }
      }
      if (
        entry.text.includes("fetch") &&
        hasGlobalFetchUsage(file, entry.text, sourceFile)
      ) {
        violations.push(`${relative}: global fetch usage`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("detects synthetic boundary violations without false positives on Hono app.fetch", () => {
    const sampleMemoryFile = path.join(srcRoot, "memory", "sample.ts");
    expect(
      findCrossRoleRuntimeImports(
        "memory",
        sampleMemoryFile,
        'import { startAgentService } from "../agent/service.js";',
      ),
    ).toHaveLength(1);
    expect(
      findCrossRoleRuntimeImports(
        "memory",
        sampleMemoryFile,
        'import type { AgentLogger } from "../agent/observability/agent-log.js";',
      ),
    ).toEqual([]);

    expect(
      findForbiddenProcessCalls(
        sampleMemoryFile,
        'process.exit(1);\nprocess.cwd();\nprocess.on("SIGINT", () => {});\nprocess.once("SIGTERM", () => {});',
      ),
    ).toHaveLength(4);
    expect(
      findForbiddenProcessCalls(
        sampleMemoryFile,
        'process.once("beforeExit", () => {});',
      ),
    ).toEqual([]);

    const sampleWikiFile = path.join(srcRoot, "llm-wiki", "sample.ts");
    expect(
      hasGlobalFetchUsage(
        sampleWikiFile,
        'await fetch("https://example.com");',
      ),
    ).toBe(true);
    expect(
      hasGlobalFetchUsage(
        sampleWikiFile,
        'await globalThis.fetch("https://example.com");',
      ),
    ).toBe(true);
    expect(
      hasGlobalFetchUsage(
        sampleWikiFile,
        "http.mount({ fetch: (request) => app.fetch(request) });",
      ),
    ).toBe(false);
  });
});
