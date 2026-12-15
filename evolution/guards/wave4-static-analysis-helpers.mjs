// Shared pure-Node static-analysis primitives for Wave 4/5 anti-regression guards
// (#1556, #1590): constant-false dead-branch stripping, Go raw-string & alias
// tracking, TypeScript direct-alias/nullish-binding/discarded-call detection,
// and non-vacuous .filter() predicate verification.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { stripGoSourceComments } from "./security-boundary-ratchet.mjs";
import {
  readBalancedBraces,
  stripCStyleComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");
const DEFAULT_BASELINE_PATH = path.join(GUARD_DIR, "ratchet-baselines.json");

export function loadGuardBaseline(baseline) {
  if (baseline && typeof baseline === "object") {
    return baseline;
  }
  return JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
}

export function loadSourceFiles(repoRoot, guardId, rels) {
  const missing = [];
  const loaded = {};
  for (const [k, rel] of Object.entries(rels)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    const raw = fs.readFileSync(abs, "utf8");
    loaded[k] = rel.endsWith(".go")
      ? stripGoSourceComments(raw)
      : stripCStyleComments(raw);
  }
  return { missing, loaded };
}

export function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function readBalancedParens(src, openIdx) {
  if (openIdx < 0 || src[openIdx] !== "(") return null;
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (quote !== "`" && ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return src.slice(openIdx, i + 1);
    }
  }
  return null;
}

export function unwrapOuterParens(expr) {
  let s = expr.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    const balanced = readBalancedParens(s, 0);
    if (balanced !== s) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

export function splitTopLevelOp(expr, op) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote) {
      if (quote !== "`" && ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) depth -= 1;
    else if (depth === 0 && expr.slice(i, i + op.length) === op) {
      parts.push(expr.slice(start, i));
      i += op.length - 1;
      start = i + 1;
    }
  }
  parts.push(expr.slice(start));
  return parts;
}

// Only fold simple, unambiguous scalars. Unknown operands stay unknown.
function scalar(expr) {
  const value = unwrapOuterParens(expr);
  if (value === "true" || value === "false") return value === "true";
  if (
    /^[+-]?\d+(?:\.\d+)?$/.test(value) &&
    Math.abs(Number(value)) <= Number.MAX_SAFE_INTEGER
  ) {
    return Number(value);
  }
  if (
    /^("[^"\\]*"|'[^'\\]*'|`[^`\\]*`)$/.test(value) &&
    !value.includes("${")
  ) {
    return value.slice(1, -1);
  }
  return undefined;
}

const TOP_LEVEL_COMP_OPS = ["===", "!==", "==", "!=", "<=", ">=", "<", ">"];

function splitTopLevelComparison(expr) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote) {
      if (quote !== "`" && ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      continue;
    }
    if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) {
      depth -= 1;
      continue;
    }
    if (depth !== 0) continue;
    for (const op of TOP_LEVEL_COMP_OPS) {
      if (expr.startsWith(op, i)) {
        return [expr.slice(0, i), op, expr.slice(i + op.length)];
      }
    }
  }
  return null;
}

function constantTruth(expr, depth = 0) {
  if (depth > 12) return undefined;
  const atom = unwrapOuterParens(expr);
  for (const op of ["||", "&&"]) {
    const terms = splitTopLevelOp(atom, op);
    if (terms.length < 2) continue;
    const values = terms.map((term) => constantTruth(term, depth + 1));
    const decisive = op === "||";
    if (values.includes(decisive)) return decisive;
    return values.includes(undefined) ? undefined : !decisive;
  }
  const comparison = splitTopLevelComparison(atom);
  if (comparison) {
    const left = scalar(comparison[0]);
    const right = scalar(comparison[2]);
    if (left === undefined || typeof left !== typeof right) return undefined;
    switch (comparison[1]) {
      case "===":
      case "==":
        return left === right;
      case "!==":
      case "!=":
        return left !== right;
      case "<":
        return left < right;
      case ">":
        return left > right;
      case "<=":
        return left <= right;
      case ">=":
        return left >= right;
    }
  }
  if (atom.startsWith("!")) {
    const value = constantTruth(atom.slice(1), depth + 1);
    return value === undefined ? undefined : !value;
  }
  const value = scalar(atom);
  return value === undefined ? undefined : Boolean(value);
}

export function isAlwaysFalseExpr(rawCond) {
  return constantTruth(splitTopLevelOp(rawCond, ";").at(-1)) === false;
}

export function isAlwaysTrueExpr(rawCond) {
  return constantTruth(splitTopLevelOp(rawCond, ";").at(-1)) === true;
}

function findBracelessStmtEnd(src, startIdx) {
  let depth = 0;
  let quote = null;
  for (let i = startIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (quote !== "`" && ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return i;
      depth -= 1;
    } else if (depth === 0 && ch === ";") {
      return i + 1;
    } else if (depth === 0 && ch === "\n") {
      const trimmedSoFar = src.slice(startIdx, i).trim();
      if (trimmedSoFar.length > 0 && !/[.,([{?:+\-*/&|=]$/.test(trimmedSoFar)) {
        return i;
      }
    }
  }
  return src.length;
}

// Keep else branches alive. Skipping only the dead arm also visits nested
// conditions without recursively rescanning the entire enclosing function.
export function stripDeadFalseBranches(src) {
  const control =
    /\bif\b|(?:^|[;{}\n=]|\breturn\b)\s*(?=(?:false\b|!\s*true\b|0\b|\([^;\n]*\))\s*&&)/g;
  let out = "";
  let cursor = 0;
  for (let m; (m = control.exec(src)); ) {
    const start = control.lastIndex;
    const tail = src.slice(start);
    let end;
    if (m[0] !== "if") {
      const condition = readBalancedParens(tail, 0) ?? tail.split("&&", 1)[0];
      if (m[0].length === 0) control.lastIndex++;
      if (!isAlwaysFalseExpr(condition)) continue;
      end = findBracelessStmtEnd(src, start);
      out += src.slice(cursor, start) + "false;";
    } else {
      const condStart = start + tail.search(/\S/);
      const parens = readBalancedParens(src, condStart);
      const next = parens && condStart + parens.length;
      const jsStyle = parens && !/^\s*(?:&&|\|\|)/.test(src.slice(next));
      const body = jsStyle
        ? next + src.slice(next).search(/\S/)
        : findGoIfOpenBrace(src, start);
      if (body < start || !isAlwaysFalseExpr(src.slice(start, body))) continue;
      if (src[body] === "{") {
        const block = readBalancedBraces(src, body);
        if (!block) continue;
        end = body + block.length;
      } else {
        end = findBracelessStmtEnd(src, body);
      }
      const alternate = /^\s*else\b\s*/.exec(src.slice(end));
      if (alternate) end += alternate[0].length;
      out += src.slice(cursor, m.index);
    }
    cursor = end;
    control.lastIndex = end;
  }
  return out + src.slice(cursor);
}

export function findGoIfOpenBrace(code, afterIfIdx) {
  let pDepth = 0;
  let quote = null;
  for (let i = afterIfIdx; i < code.length; i += 1) {
    const ch = code[i];
    if (quote) {
      if (quote !== "`" && ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") pDepth += 1;
    else if (ch === ")" && pDepth > 0) pDepth -= 1;
    else if (ch === "{" && pDepth === 0) return i;
  }
  return -1;
}

export function goStringLiteralPattern(exactText) {
  const escaped = escapeRegex(exactText);
  return `(?:"${escaped}"|\`${escaped}\`)`;
}

export function goStringLiteralRe(exactText) {
  return new RegExp(goStringLiteralPattern(exactText));
}

// Include Go short declarations in if/switch initializers. Consume "if"
// before the binding so the optional type cannot turn it into the variable.
const goAssignment =
  /(?:^|[\n;{:])[ \t]*(?:(?:if|switch|var|const)\s+)?([A-Za-z_]\w*)\s*(?:\*?[A-Za-z_][\w.*[\]]*\s+)?(?::=|=(?!=))\s*([^\n;{}]+)/g;

function goBindings(code, seeds, accepts) {
  const names = new Set(seeds);
  for (const [, name, value] of code.matchAll(goAssignment)) {
    if (name !== "_" && accepts(unwrapOuterParens(value), names))
      names.add(name);
  }
  return names;
}

export function collectGoStringConstAliases(code, literal) {
  const re = goStringLiteralRe(literal);
  return goBindings(
    code,
    [],
    (value, names) => re.test(value) || names.has(value),
  );
}

export function propagateGoAssignedVars(
  code,
  seeds,
  { skipAlwaysFalse = false } = {},
) {
  return goBindings(
    code,
    seeds,
    (value, names) =>
      !(skipAlwaysFalse && isAlwaysFalseExpr(value)) &&
      value.match(/[A-Za-z_]\w*/g)?.some((name) => names.has(name)),
  );
}

export function collectGoDirectAliases(
  code,
  seeds,
  { allowWrappers = [] } = {},
) {
  return goBindings(code, seeds, (value, names) => {
    const call = /^([\w.]+)\s*\((.*)\)$/.exec(value);
    if (call && allowWrappers.includes(call[1])) value = call[2];
    return names.has(unwrapOuterParens(value.replace(/^[*&]\s*/, "")));
  });
}

function stripTsTypeAssertions(rawExpr) {
  let s = rawExpr.trim();
  while (true) {
    const unwrapped = unwrapOuterParens(s);
    if (unwrapped !== s) {
      s = unwrapped;
      continue;
    }
    if (s.endsWith("!")) {
      s = s.slice(0, -1).trim();
      continue;
    }
    const asIdx = s.search(/\s+(?:as|satisfies)\s+/);
    if (asIdx > 0) {
      s = s.slice(0, asIdx).trim();
      continue;
    }
    break;
  }
  return s;
}

// Track direct aliases without treating normalization or a fallback as an alias.
export function collectTsDirectAliases(code, seeds) {
  const aliases = new Set(seeds);
  const decl =
    /\b(?:const|let|var)\s+(\w+)(?:\s*:\s*[^=;\n]+)?\s*=\s*([^;\n]+)/g;
  for (const [, name, rhs] of code.matchAll(decl)) {
    if (aliases.has(stripTsTypeAssertions(rhs))) aliases.add(name);
  }
  return aliases;
}

// Check the consuming expression at the call site, including bare statements,
// blank assignments, and variables whose only subsequent use is "void name".
export function isDiscardedTsCallAt(code, index) {
  const prefix = code
    .slice(0, index)
    .replace(/(?:\w+\??\.)+$/, "")
    .trimEnd();
  if (/(?:\bvoid\s*\(?|\b_\s*=)\s*(?:await\s*)?$/.test(prefix)) return true;
  const open = code.indexOf("(", index);
  const args = readBalancedParens(code, open);
  if (!args) return true;
  const tail = code.slice(open + args.length);
  if (/(?:^|[;{}])(?:\s*await)?$/.test(prefix) && /^\s*(?:;|}|$)/.test(tail))
    return true;
  const binding = /\b(?:const|let|var)\s+(\w+)(?:\s*:\s*[^=;]+)?\s*=$/.exec(
    prefix,
  );
  if (!binding) return false;
  const used = tail.replace(/\b(?:void\s+|_\s*=\s*)\w+/g, "");
  return !new RegExp(`\\b${binding[1]}\\b`).test(used);
}

export function isTsConstantLiteralArg(args) {
  const arg = args?.slice(1, -1).trim();
  return !arg || /^(?:undefined|null)$/.test(arg) || scalar(arg) !== undefined;
}

export function hasNonNullishTsReturn(block, scope) {
  const nullish = collectTsDirectAliases(scope, ["undefined", "null"]);
  const returns = [...block.matchAll(/\breturn\b([^\n;}]*)/g)];
  return (
    returns.length > 0 &&
    returns.every(([, value]) => {
      const expr = stripTsTypeAssertions(value);
      return expr && !/^void\b/.test(expr) && !nullish.has(expr);
    })
  );
}

export function hasRealNonNullFilterCall(code, open) {
  const args = readBalancedParens(code, open);
  if (!args) return false;
  const predicate = args.slice(1, -1).trim().replace(/,$/, "").trim();
  if (/^(?:Boolean|(?:is|has)[A-Z]\w*)$/.test(predicate)) return true;
  const arrow =
    /^(?:\(\s*(\w+)[^)]*\)|(\w+))\s*(?::[^=]+)?=>\s*([\s\S]+)$/.exec(predicate);
  if (!arrow) return false;
  const arg = arrow[1] || arrow[2];
  const body = arrow[3].replace(/^\{\s*return\s+([\s\S]*?);?\s*\}$/, "$1");
  if (constantTruth(body) !== undefined) return false;
  return new RegExp(
    `\\b(?:Boolean|(?:is|has)[A-Z]\\w*)\\s*\\(\\s*${arg}\\b|\\b${arg}\\s*(?:!==?\\s*null\\b|&&)|\\btypeof\\s+${arg}\\s*===?\\s*["']object["']|!!\\s*${arg}\\b`,
  ).test(body);
}
