import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const memoryRoot = fileURLToPath(new URL("../../src/memory/", import.meta.url));
/** Relations a statement reads or writes; `${...}` and `(...)` are subqueries. */
const RELATION =
  /(?<!DISTINCT\s+)\b(?:FROM|JOIN(?:\s+LATERAL)?|INSERT\s+INTO|UPDATE)\s+(?!\(|\$\{|SET\b|SKIP\b)([A-Za-z_][\w.]*)/g;
const CTE = /\b([A-Za-z_]\w*)\s+AS\s+(?:NOT\s+)?(?:MATERIALIZED\s+)?\(/g;
const DML_TARGET =
  /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?!\(|\$\{|SET\b)([A-Za-z_][\w.]*)/giu;
const BUILTINS = new Set(["unnest"]);

describe("Memory database boundary", () => {
  it("references only memory_index and memory_source in TeamHub's database", async () => {
    const violations: string[] = [];
    for (const file of await typeScriptFiles(memoryRoot)) {
      const source = await fs.readFile(file, "utf8");
      const ctes = new Set([...source.matchAll(CTE)].map((match) => match[1]));
      for (const match of source.matchAll(RELATION)) {
        const name = match[1]!;
        if (
          /^memory_(?:index|source)\.\w+$/.test(name) ||
          ctes.has(name) ||
          BUILTINS.has(name)
        )
          continue;
        violations.push(`${path.relative(memoryRoot, file)}: ${match[0]}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("opens the database only through Memory's one pool", async () => {
    const pools: string[] = [];
    for (const file of await typeScriptFiles(memoryRoot))
      if (
        /^import postgres from "postgres";$/mu.test(
          await fs.readFile(file, "utf8"),
        )
      )
        pools.push(path.relative(memoryRoot, file));
    expect(pools).toEqual(["database.ts"]);
  });

  it("mutates only memory_index tables in SQL DML statements", async () => {
    const violations: string[] = [];
    const mutatedTables = new Set<string>();
    for (const { file, source } of await sqlTemplates(memoryRoot)) {
      const result = inspectDmlTargets(source);
      for (const table of result.tables) mutatedTables.add(table);
      for (const violation of result.violations) {
        violations.push(`${file}: ${violation}`);
      }
    }
    expect(violations).toEqual([]);
    expect(mutatedTables.size).toBeGreaterThan(0);
    expect(mutatedTables.has("memory_index.sources")).toBe(true);
    expect(mutatedTables.has("memory_index.chunks")).toBe(true);
  });

  it("rejects SQL DML targeting memory_source or non-index tables", () => {
    expect(
      inspectDmlTargets(`
        INSERT INTO memory_source.pocket_notes (id) VALUES (1);
        UPDATE memory_source.subject_rooms SET title = 'x';
        DELETE FROM memory_source.another_me_subjects WHERE id = 'a';
        UPDATE public.documents SET title = 'y';
      `).violations,
    ).toEqual([
      "INSERT INTO memory_source.pocket_notes",
      "UPDATE memory_source.subject_rooms",
      "DELETE FROM memory_source.another_me_subjects",
      "UPDATE public.documents",
    ]);
    expect(
      inspectDmlTargets(
        "INSERT INTO memory_index.sources(id) VALUES (1) ON CONFLICT(id) DO UPDATE SET id = EXCLUDED.id",
      ).violations,
    ).toEqual([]);
  });
});

function inspectDmlTargets(sqlText: string): {
  tables: string[];
  violations: string[];
} {
  const tables: string[] = [];
  const violations: string[] = [];
  for (const match of sqlText.matchAll(DML_TARGET)) {
    const table = match[1]!;
    tables.push(table);
    if (!/^memory_index\.\w+$/u.test(table)) {
      violations.push(match[0]);
    }
  }
  return { tables, violations };
}

async function sqlTemplates(
  directory: string,
): Promise<Array<{ file: string; source: string }>> {
  const templates: Array<{ file: string; source: string }> = [];
  for (const file of await typeScriptFiles(directory)) {
    const text = await fs.readFile(file, "utf8");
    for (const match of text.matchAll(
      /(?:\b|#)sql(?:<[\s\S]*?>)?`([\s\S]*?)`/gu,
    )) {
      templates.push({
        file: path.relative(directory, file),
        source: match[1]!,
      });
    }
  }
  return templates;
}

async function typeScriptFiles(directory: string): Promise<string[]> {
  const entries = await fs.readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => path.join(entry.parentPath, entry.name));
}
