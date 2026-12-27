import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const srcRoot = fileURLToPath(new URL("./", import.meta.url));

// `client.request(...)` bypasses the typed `client.api` openapi-fetch wrapper
// and is reserved exclusively for raw byte-transfer, NDJSON streaming, and
// multipart endpoints.
const RAW_REQUEST_ALLOWLIST = new Set([
  "agent-package-commands.ts",
  "briefing-audio-io.ts",
  "connector-local.ts",
  "document-image-commands.ts",
  "events-commands.ts",
  "file-backend.ts",
  "file-executor.ts",
  "message-send-executor.ts",
  "ocr-commands.ts",
]);

// Knowledge CLI schemas share the Memory evidence-ID pattern and read-only
// response shapes from `node-services-internal/client`, without importing any
// HTTP client factory.
const KNOWLEDGE_PATTERN_ONLY_ALLOWLIST = new Set([
  "domains/knowledge/format-output.ts",
  "domains/knowledge/tools/query.ts",
]);
const ALLOWED_KNOWLEDGE_VALUE_IMPORTS = new Set([
  "PERSONAL_KNOWLEDGE_EVIDENCE_ID_PATTERN",
]);

function parseFile(filePath: string, sourceText: string): ts.SourceFile {
  return ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
}

function hasMemberRequestCall(filePath: string, sourceText: string): boolean {
  const sourceFile = parseFile(filePath, sourceText);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "request"
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function findForbiddenWireContractImports(
  relativePath: string,
  sourceText: string,
): string[] {
  const sourceFile = parseFile(relativePath, sourceText);
  const violations: string[] = [];

  const checkSpecifier = (
    specifier: string,
    importClause?: ts.ImportClause,
  ): void => {
    if (!specifier.startsWith("@linger/wire-contracts")) return;
    if (specifier.startsWith("@linger/wire-contracts/teamhub-agent-api")) {
      return;
    }
    if (
      KNOWLEDGE_PATTERN_ONLY_ALLOWLIST.has(relativePath) &&
      specifier === "@linger/wire-contracts/node-services-internal/client" &&
      importClause
    ) {
      if (importClause.isTypeOnly) return;
      const bindings = importClause.namedBindings;
      if (
        !importClause.name &&
        bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.every(
          (element) =>
            element.isTypeOnly ||
            ALLOWED_KNOWLEDGE_VALUE_IMPORTS.has(
              element.propertyName?.text ?? element.name.text,
            ),
        )
      ) {
        return;
      }
    }
    violations.push(`${relativePath}: ${specifier}`);
  };

  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      checkSpecifier(node.moduleSpecifier.text, node.importClause);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      checkSpecifier(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require")) &&
      node.arguments.length >= 1
    ) {
      const first = node.arguments[0];
      if (first && ts.isStringLiteral(first)) {
        checkSpecifier(first.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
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

describe("teamhub-cli boundaries", () => {
  it("restricts raw client.request(...) calls to the byte-transfer and multipart allowlist", async () => {
    const callers: string[] = [];
    for (const file of await runtimeSourceFiles()) {
      const relative = path.relative(srcRoot, file).split(path.sep).join("/");
      const sourceText = await fs.readFile(file, "utf8");
      if (hasMemberRequestCall(relative, sourceText)) {
        callers.push(relative);
      }
    }
    expect(callers.sort()).toEqual([...RAW_REQUEST_ALLOWLIST].sort());
  });

  it("imports @linger/wire-contracts only from teamhub-agent-api (plus knowledge evidence pattern)", async () => {
    const violations: string[] = [];
    for (const file of await runtimeSourceFiles()) {
      const relative = path.relative(srcRoot, file).split(path.sep).join("/");
      const sourceText = await fs.readFile(file, "utf8");
      violations.push(
        ...findForbiddenWireContractImports(relative, sourceText),
      );
    }
    expect(violations).toEqual([]);
  });

  it("detects synthetic boundary violations", () => {
    expect(
      hasMemberRequestCall(
        "business-commands.ts",
        'await context.client.request("/api/agent/v1/rooms", { method: "GET" });',
      ),
    ).toBe(true);
    expect(
      hasMemberRequestCall(
        "http-client.ts",
        "const response = await request(url, init);",
      ),
    ).toBe(false);

    expect(
      findForbiddenWireContractImports(
        "business-commands.ts",
        'import type { paths } from "@linger/wire-contracts/teamhub-internal/types";',
      ),
    ).toEqual([
      "business-commands.ts: @linger/wire-contracts/teamhub-internal/types",
    ]);
    expect(
      findForbiddenWireContractImports(
        "domains/knowledge/format-output.ts",
        'import { createMemoryInternalClient } from "@linger/wire-contracts/node-services-internal/client";',
      ),
    ).toEqual([
      "domains/knowledge/format-output.ts: @linger/wire-contracts/node-services-internal/client",
    ]);
    expect(
      findForbiddenWireContractImports(
        "http-client.ts",
        'import type { paths } from "@linger/wire-contracts/teamhub-agent-api/types";',
      ),
    ).toEqual([]);
  });
});
