import {
  cleanIdent,
  normalizeWhereClause,
  parseCreateIndex,
  recordTableConstraints,
  splitSqlStatements,
  splitTopLevelCommas,
  stripGooseDown,
  stripSqlComments,
} from "../lib/sql-replay.mjs";
import { isIgnored, makeFinding } from "../lib/walk.mjs";

export { normalizeWhereClause, stripGooseDown };

export const POSTGRES_RULES = [
  {
    id: "pg-redundant-left-prefix-index",
    domain: "postgres",
    severity: "error",
    description:
      "Flag active non-unique B-tree indexes strictly covered by another B-tree index with identical WHERE clause.",
  },
  {
    id: "pg-unindexed-fk-in-diff",
    domain: "postgres",
    severity: "warn",
    description:
      "Flag newly added foreign keys in diff migrations lacking a covering leading-column B-tree index.",
  },
];

const BY_ID = Object.fromEntries(POSTGRES_RULES.map((rule) => [rule.id, rule]));

function applyStatement(text, line, file, state) {
  if (/^create\s+(?:unique\s+)?index\b/i.test(text)) {
    const idx = parseCreateIndex(text, file, line);
    if (idx) state.indexes.set(idx.name, idx);
    return;
  }
  if (/^drop\s+index\b/i.test(text)) {
    const drop =
      /^drop\s+index\s+(?:concurrently\s+)?(?:if\s+exists\s+)?([\s\S]+?)(?:\s+(?:cascade|restrict))?$/i.exec(
        text,
      );
    if (!drop) return;
    for (const rawName of splitTopLevelCommas(drop[1])) {
      state.indexes.delete(cleanIdent(rawName));
    }
    return;
  }
  if (/^create\s+table\b/i.test(text)) {
    recordTableConstraints(text, file, line, state);
    return;
  }
  if (/^drop\s+table\b/i.test(text)) {
    const dropTbl = /^drop\s+table\s+(?:if\s+exists\s+)?("?[\w.]+"?)/i.exec(
      text,
    );
    if (!dropTbl) return;
    const tblName = cleanIdent(dropTbl[1]);
    for (const [key, idx] of state.indexes) {
      if (idx.table === tblName) state.indexes.delete(key);
    }
    return;
  }
  if (/^alter\s+table\b/i.test(text)) {
    const alt = /^alter\s+table\s+(?:only\s+)?("?[\w.]+"?)\s+([\s\S]+)$/i.exec(
      text,
    );
    if (!alt) return;
    const table = cleanIdent(alt[1]);
    for (const dropC of alt[2].matchAll(
      /\bdrop\s+constraint\s+(?:if\s+exists\s+)?"?(\w+)"?/gi,
    )) {
      state.indexes.delete(dropC[1].toLowerCase());
    }
    for (const addFk of alt[2].matchAll(
      /\badd\s+(?:constraint\s+"?\w+"?\s+)?foreign\s+key\s*\(([^)]+)\)\s+references\b/gi,
    )) {
      state.fks.push({
        table,
        cols: splitTopLevelCommas(addFk[1]).map(cleanIdent),
        file,
        line,
      });
    }
  }
}

export function replayMigrations(migrationFiles) {
  const state = { indexes: new Map(), fks: [], seq: 0 };
  const rawLinesByFile = new Map();
  for (const { file, content } of migrationFiles) {
    const upOnly = stripGooseDown(content);
    rawLinesByFile.set(file, upOnly.split("\n"));
    const clean = stripSqlComments(upOnly);
    for (const { text, line } of splitSqlStatements(clean)) {
      applyStatement(text, line, file, state);
    }
  }
  return { ...state, rawLinesByFile };
}

function isCoveredBy(candidate, cover) {
  if (candidate.name === cover.name || candidate.table !== cover.table) {
    return false;
  }
  if (candidate.method !== "btree" || cover.method !== "btree") return false;
  if (candidate.where !== cover.where) return false;
  if (
    candidate.cols.length === 0 ||
    candidate.cols.length > cover.cols.length
  ) {
    return false;
  }
  const sameLen = candidate.cols.length === cover.cols.length;
  if (sameLen && !cover.unique && candidate.name < cover.name) return false;
  const colsMatch = candidate.cols.every((a, i) => {
    const b = cover.cols[i];
    return a.expr === b.expr && a.dir === b.dir && a.nulls === b.nulls;
  });
  if (!colsMatch) return false;
  const coverCols = new Set([
    ...cover.cols.map((c) => c.expr),
    ...cover.include,
  ]);
  return candidate.include.every((inc) => coverCols.has(inc));
}

function fkCoveredByIndex(fk, idx) {
  if (idx.table !== fk.table || idx.method !== "btree" || idx.where) {
    return false;
  }
  if (idx.cols.length < fk.cols.length) return false;
  const fkSet = new Set(fk.cols);
  const leading = new Set(idx.cols.slice(0, fk.cols.length).map((c) => c.expr));
  return (
    fk.cols.every((col) => leading.has(col)) && leading.size === fkSet.size
  );
}

export function runPostgresRules(migrationFiles, enabledRules, options = {}) {
  if (migrationFiles.length === 0) return [];
  const enabled = new Set(enabledRules);
  const { indexes, fks, rawLinesByFile } = replayMigrations(migrationFiles);
  const activeList = [...indexes.values()];
  const findings = [];
  const scopeFiles = options.scopeFiles ? new Set(options.scopeFiles) : null;

  if (enabled.has("pg-redundant-left-prefix-index")) {
    for (const idx of activeList) {
      if (idx.unique || idx.isConstraint || idx.method !== "btree") continue;
      if (scopeFiles && !scopeFiles.has(idx.file)) continue;
      const lines = rawLinesByFile.get(idx.file) ?? [];
      if (isIgnored(lines, idx.line, "pg-redundant-left-prefix-index"))
        continue;
      const cover = activeList.find((other) => isCoveredBy(idx, other));
      if (!cover) continue;
      const relation =
        idx.cols.length === cover.cols.length
          ? "duplicate"
          : "strict left-prefix";
      const colList = idx.cols.map((c) => c.expr).join(", ");
      findings.push(
        makeFinding(
          BY_ID["pg-redundant-left-prefix-index"],
          idx.file,
          idx.line,
          `Non-unique btree index ${idx.name} (${colList}) is a ${relation} of ${cover.displayName} with identical WHERE clause.`,
          "Drop the redundant index in a new forward migration (never edit historical migrations).",
        ),
      );
    }
  }

  if (enabled.has("pg-unindexed-fk-in-diff") && options.addedFiles?.size > 0) {
    for (const fk of fks) {
      if (!options.addedFiles.has(fk.file)) continue;
      const lines = rawLinesByFile.get(fk.file) ?? [];
      if (isIgnored(lines, fk.line, "pg-unindexed-fk-in-diff")) continue;
      if (activeList.some((idx) => fkCoveredByIndex(fk, idx))) continue;
      findings.push(
        makeFinding(
          BY_ID["pg-unindexed-fk-in-diff"],
          fk.file,
          fk.line,
          `Foreign key (${fk.cols.join(", ")}) on ${fk.table} lacks a covering leading-column B-tree index.`,
          "Add a B-tree index starting with the foreign-key columns to avoid full table scans on parent deletes.",
        ),
      );
    }
  }
  return findings;
}
