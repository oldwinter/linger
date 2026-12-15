import { lineNumberAt } from "./walk.mjs";

const GOOSE_DOWN_RE = /(?:^|\n)--\s*\+goose\s+Down\b/i;

export function stripGooseDown(sql) {
  const match = GOOSE_DOWN_RE.exec(sql);
  return match ? sql.slice(0, match.index) : sql;
}

export function stripSqlComments(sql) {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/--[^\n]*/g, (line) => " ".repeat(line.length));
}

export function cleanIdent(raw) {
  return raw.trim().replace(/"/g, "").toLowerCase().split(".").at(-1) ?? "";
}

export function splitTopLevelCommas(input) {
  const items = [];
  let depth = 0;
  let inQuote = false;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "'" && input[i - 1] !== "\\") inQuote = !inQuote;
    if (inQuote) continue;
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      items.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = input.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

export function parseKeyCol(raw) {
  let expr = raw.trim();
  let dir = "asc";
  let nulls = "";
  const nullsMatch = /\s+nulls\s+(first|last)\s*$/i.exec(expr);
  if (nullsMatch) {
    nulls = nullsMatch[1].toLowerCase();
    expr = expr.slice(0, nullsMatch.index).trim();
  }
  const dirMatch = /\s+(asc|desc)\s*$/i.exec(expr);
  if (dirMatch) {
    dir = dirMatch[1].toLowerCase();
    expr = expr.slice(0, dirMatch.index).trim();
  }
  expr = expr
    .replace(/\s+[a-z_]+_ops\s*$/i, "")
    .replace(/"/g, "")
    .replace(/::[a-z_][a-z0-9_\s[\]]*/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return { expr, dir, nulls };
}

function stripOuterParens(text) {
  let out = text.trim();
  while (out.startsWith("(") && out.endsWith(")")) {
    let depth = 0;
    let balanced = true;
    for (let i = 0; i < out.length - 1; i += 1) {
      if (out[i] === "(") depth += 1;
      else if (out[i] === ")") depth -= 1;
      if (depth === 0) {
        balanced = false;
        break;
      }
    }
    if (!balanced) break;
    out = out.slice(1, -1).trim();
  }
  return out;
}

export function normalizeWhereClause(raw) {
  if (!raw) return "";
  const literals = [];
  const masked = raw.replace(/'(?:''|[^'])*'/g, (lit) => {
    literals.push(lit);
    return `__LIT${literals.length - 1}__`;
  });
  let norm = masked
    .replace(/::[a-z_][a-z0-9_\s[\]]*/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  norm = stripOuterParens(norm).replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");
  norm = norm.replace(/\(([^()]+)\)/g, (full, inner) =>
    inner.includes(" and ") || inner.includes(" or ") || inner.includes(",")
      ? full
      : inner.trim(),
  );
  return norm.replace(/__lit(\d+)__/g, (_, idx) => literals[Number(idx)]);
}

export function splitSqlStatements(sql) {
  const statements = [];
  let start = 0;
  let line = 1;
  let stmtLine = 1;
  let sawNonWs = false;
  let inQuote = false;
  let dollarTag = null;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "\n") {
      line += 1;
      continue;
    }
    if (!sawNonWs && ch !== " " && ch !== "\t" && ch !== "\r") {
      sawNonWs = true;
      stmtLine = line;
    }
    if (!inQuote && ch === "$") {
      const nextDollar = sql.indexOf("$", i + 1);
      if (nextDollar !== -1 && nextDollar - i <= 24) {
        const cand = sql.slice(i, nextDollar + 1);
        if (/^\$[a-zA-Z_0-9]*\$$/.test(cand)) {
          dollarTag = dollarTag === cand ? null : (dollarTag ?? cand);
          i = nextDollar;
          continue;
        }
      }
    }
    if (dollarTag) continue;
    if (ch === "'" && sql[i - 1] !== "\\") inQuote = !inQuote;
    if (!inQuote && ch === ";") {
      if (sawNonWs) {
        const text = sql.slice(start, i).trim();
        if (text) statements.push({ text, offset: start, line: stmtLine });
      }
      start = i + 1;
      sawNonWs = false;
    }
  }
  return statements;
}

export function parseCreateIndex(stmt, file, line) {
  const head =
    /^create\s+(unique\s+)?index\s+(?:concurrently\s+)?(?:if\s+not\s+exists\s+)?("?[\w.]+"?)\s+on\s+(?:only\s+)?("?[\w.]+"?)\s*(?:using\s+([a-z0-9_]+)\s*)?\(/i.exec(
      stmt,
    );
  if (!head) return null;
  const openIdx = head[0].length - 1;
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < stmt.length; i += 1) {
    if (stmt[i] === "(") depth += 1;
    else if (stmt[i] === ")" && --depth === 0) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return null;
  const cols = splitTopLevelCommas(stmt.slice(openIdx + 1, closeIdx)).map(
    parseKeyCol,
  );
  const tail = stmt.slice(closeIdx + 1);
  const incMatch = /\binclude\s*\(([^)]+)\)/i.exec(tail);
  const whereMatch = /\bwhere\s+([\s\S]+)$/i.exec(tail);
  const name = cleanIdent(head[2]);
  return {
    name,
    displayName: name,
    table: cleanIdent(head[3]),
    method: (head[4] ?? "btree").toLowerCase(),
    unique: Boolean(head[1]),
    isConstraint: false,
    cols,
    include: incMatch
      ? splitTopLevelCommas(incMatch[1]).map((c) => parseKeyCol(c).expr)
      : [],
    where: normalizeWhereClause(whereMatch?.[1] ?? ""),
    file,
    line,
  };
}

export function recordTableConstraints(stmt, file, baseLine, state) {
  const tbl =
    /^create\s+table\s+(?:if\s+not\s+exists\s+)?("?[\w.]+"?)\s*\(([\s\S]+)\)$/i.exec(
      stmt,
    );
  if (!tbl) return;
  const table = cleanIdent(tbl[1]);
  const addConstraintIdx = (key, label, cols) => {
    state.indexes.set(key, {
      name: key,
      displayName: label,
      table,
      method: "btree",
      unique: true,
      isConstraint: true,
      cols,
      include: [],
      where: "",
      file,
      line: baseLine,
    });
  };
  const addFk = (clause, cols) => {
    const off = stmt.indexOf(clause.slice(0, 28));
    const line = off > 0 ? baseLine + lineNumberAt(stmt, off) - 1 : baseLine;
    state.fks.push({ table, cols, file, line });
  };
  for (const clause of splitTopLevelCommas(tbl[2])) {
    const pk =
      /^(?:constraint\s+"?(\w+)"?\s+)?(primary\s+key|unique)\s*\(([^)]+)\)/i.exec(
        clause,
      );
    if (pk) {
      const cols = splitTopLevelCommas(pk[3]).map(parseKeyCol);
      const kind = pk[2].replace(/\s+/g, " ").toUpperCase();
      const label =
        pk[1]?.toLowerCase() ??
        `${kind} (${cols.map((c) => c.expr).join(", ")})`;
      addConstraintIdx(
        pk[1]?.toLowerCase() ?? `__${table}_${state.seq++}`,
        label,
        cols,
      );
      continue;
    }
    const fk =
      /^(?:constraint\s+"?(\w+)"?\s+)?foreign\s+key\s*\(([^)]+)\)\s+references\s+("?[\w.]+"?)/i.exec(
        clause,
      );
    if (fk) {
      addFk(clause, splitTopLevelCommas(fk[2]).map(cleanIdent));
      continue;
    }
    const colHead = /^"?([a-z_][a-z0-9_]*)"?\s+/i.exec(clause);
    if (!colHead) continue;
    const col = colHead[1].toLowerCase();
    const inline = /\b(primary\s+key|unique)\b/i.exec(clause);
    if (inline) {
      const kind = inline[1].replace(/\s+/g, " ").toUpperCase();
      addConstraintIdx(`__${table}_${col}_${state.seq++}`, `${kind} (${col})`, [
        { expr: col, dir: "asc", nulls: "" },
      ]);
    }
    if (/\breferences\s+"?[\w.]+"?/i.test(clause)) addFk(clause, [col]);
  }
}
