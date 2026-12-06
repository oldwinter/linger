import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const srcRoot = fileURLToPath(new URL("./", import.meta.url));

function extractLocalImports(filePath: string, sourceText: string): string[] {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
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
  return specifiers.filter((specifier) => specifier.startsWith("."));
}

function collectTransitiveModules(
  entryRelative: string,
  readModule: (relativePath: string) => string | undefined,
): Set<string> {
  const visited = new Set<string>([entryRelative]);
  const queue = [entryRelative];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const sourceText = readModule(current);
    if (sourceText === undefined) continue;
    for (const specifier of extractLocalImports(current, sourceText)) {
      const normalized = path.posix.normalize(
        path.posix.join(path.posix.dirname(current), specifier),
      );
      const candidates = [
        normalized.replace(/\.js$/u, ".ts"),
        `${normalized}.ts`,
        normalized,
      ];
      for (const candidate of candidates) {
        if (readModule(candidate) !== undefined) {
          if (!visited.has(candidate)) {
            visited.add(candidate);
            queue.push(candidate);
          }
          break;
        }
      }
    }
  }
  return visited;
}

function readSrcModule(relativePath: string): string | undefined {
  const fullPath = path.join(srcRoot, relativePath);
  return existsSync(fullPath) ? readFileSync(fullPath, "utf8") : undefined;
}

describe("voice-runtime worker import-graph boundaries", () => {
  it("keeps the ASR worker (agent.ts) isolated from capture recording", () => {
    const reachable = collectTransitiveModules("agent.ts", readSrcModule);
    expect(reachable.has("asr.ts")).toBe(true);
    expect(reachable.has("capture-recorder.ts")).toBe(false);
    expect(reachable.has("recorder-agent.ts")).toBe(false);
  });

  it("keeps the Capture Recorder worker (recorder-agent.ts) isolated from ASR modules", () => {
    const reachable = collectTransitiveModules(
      "recorder-agent.ts",
      readSrcModule,
    );
    expect(reachable.has("capture-recorder.ts")).toBe(true);
    for (const forbidden of [
      "asr.ts",
      "soniox.ts",
      "local-asr.ts",
      "dictation-asr.ts",
      "recovering-asr.ts",
      "livekit-worker.ts",
    ]) {
      expect(
        reachable.has(forbidden),
        `unexpected import of ${forbidden}`,
      ).toBe(false);
    }
  });

  it("detects multi-hop transitive boundary leaks", () => {
    const files: Record<string, string> = {
      "recorder-agent.ts": 'import { helper } from "./shared.js";',
      "shared.ts": 'import { provider } from "./local-asr.js";',
      "local-asr.ts": 'export const provider = "local";',
    };
    const reachable = collectTransitiveModules(
      "recorder-agent.ts",
      (name) => files[name],
    );
    expect(reachable.has("local-asr.ts")).toBe(true);
  });
});
