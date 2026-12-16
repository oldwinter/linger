// Shared pure-Node static-analysis primitives for Wave 4/5 anti-regression guards
// (#1556, #1590, #1613): constant-arithmetic/tautology folding, constant-false
// dead-branch stripping, Go raw-string/alias/helper tracking, TypeScript direct-alias,
// destructuring & discarded-call detection, and verified .filter() predicate checks.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";
import {
  readBalancedBraces,
  stripCStyleComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { stripStringLiterals } from "./wave2-routine-taint-dedupe-briefing-ratchet.mjs";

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

function findTopLevelBinaryOp(expr, ops) {
  let depth = 0;
  let quote = null;
  let lastMatch = null;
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
    if (depth !== 0 || !ops.includes(ch)) continue;
    // Skip unary +/- at start or immediately after another operator, and skip ++/--/+=/-=/==.
    const prev = expr.slice(0, i).trimEnd();
    const next = expr[i + 1] ?? "";
    if (
      (ch === "+" || ch === "-") &&
      (prev === "" || /[+\-*/%=<>!&|,([]$/.test(prev))
    ) {
      continue;
    }
    if (
      next === "=" ||
      (ch === "+" && next === "+") ||
      (ch === "-" && next === "-")
    ) {
      continue;
    }
    lastMatch = { idx: i, op: ch };
  }
  return lastMatch;
}

// Fold unambiguous scalar literals, unary signs, constant arithmetic (+, -, *, /, %),
// and constant string concatenation (+). Unknown operands stay undefined.
function scalar(expr, depth = 0) {
  if (depth > 12) return undefined;
  const value = unwrapOuterParens(expr);
  if (!value) return undefined;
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
  // A comparison operand can itself be a parenthesized boolean expression.
  // Re-enter the truth evaluator only for compound expressions, never bare names.
  if (
    value.startsWith("!") ||
    splitTopLevelComparison(value) ||
    splitTopLevelOp(value, "&&").length > 1 ||
    splitTopLevelOp(value, "||").length > 1
  )
    return constantTruth(value, depth + 1);
  const addSub = findTopLevelBinaryOp(value, ["+", "-"]);
  if (addSub) {
    const left = scalar(value.slice(0, addSub.idx), depth + 1);
    const right = scalar(value.slice(addSub.idx + 1), depth + 1);
    if (typeof left === "number" && typeof right === "number") {
      const res = addSub.op === "+" ? left + right : left - right;
      return Number.isFinite(res) && Math.abs(res) <= Number.MAX_SAFE_INTEGER
        ? res
        : undefined;
    }
    if (
      addSub.op === "+" &&
      typeof left === "string" &&
      typeof right === "string"
    ) {
      return left + right;
    }
    return undefined;
  }
  const mulDiv = findTopLevelBinaryOp(value, ["*", "/", "%"]);
  if (mulDiv) {
    const left = scalar(value.slice(0, mulDiv.idx), depth + 1);
    const right = scalar(value.slice(mulDiv.idx + 1), depth + 1);
    if (typeof left !== "number" || typeof right !== "number") return undefined;
    if ((mulDiv.op === "/" || mulDiv.op === "%") && right === 0) {
      return undefined;
    }
    const res =
      mulDiv.op === "*"
        ? left * right
        : mulDiv.op === "/"
          ? left / right
          : left % right;
    return Number.isFinite(res) && Math.abs(res) <= Number.MAX_SAFE_INTEGER
      ? res
      : undefined;
  }
  if ((value.startsWith("-") || value.startsWith("+")) && value.length > 1) {
    const inner = scalar(value.slice(1), depth + 1);
    if (typeof inner === "number") {
      return value.startsWith("-") ? -inner : inner;
    }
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

function canonicalTermPair(expr) {
  const atom = unwrapOuterParens(expr).replace(/\s+/g, " ");
  if (atom.startsWith("!")) {
    return {
      key: unwrapOuterParens(atom.slice(1)).replace(/\s+/g, " "),
      negated: true,
    };
  }
  const cmp = splitTopLevelComparison(atom);
  if (cmp && ["===", "==", "!==", "!="].includes(cmp[1])) {
    const a = unwrapOuterParens(cmp[0]).replace(/\s+/g, " ");
    const b = unwrapOuterParens(cmp[2]).replace(/\s+/g, " ");
    const sorted = a <= b ? `${a}==${b}` : `${b}==${a}`;
    return { key: sorted, negated: cmp[1].startsWith("!") };
  }
  return { key: atom, negated: false };
}

function hasComplementaryTerms(terms) {
  const seen = new Map();
  for (const term of terms) {
    const { key, negated } = canonicalTermPair(term);
    if (!key) continue;
    const prev = seen.get(key);
    if (prev !== undefined && prev !== negated) return true;
    seen.set(key, negated);
  }
  return false;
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
    if (hasComplementaryTerms(terms)) return decisive;
    return values.includes(undefined) ? undefined : !decisive;
  }
  const comparison = splitTopLevelComparison(atom);
  if (comparison) {
    const left = scalar(comparison[0], depth + 1);
    const right = scalar(comparison[2], depth + 1);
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
  const value = scalar(atom, depth + 1);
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
      if (
        trimmedSoFar.length > 0 &&
        !/(?:=>|[.,([{?:+\-*/&|=])$/.test(trimmedSoFar)
      ) {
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
    /\bif\b|(?:^|[;{}\n]|(?<![=!<>])=(?![=>])|\breturn\b)\s*(?=(?:false\b|!\s*true\b|0\b|\([^;\n]*\))\s*&&)/g;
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
      // Go permits a parenthesized left operand, e.g. if (1 + 1) == 3.
      const jsStyle =
        parens && !/^\s*(?:&&|\|\||[!=]=|[<>+\-*/%])/.test(src.slice(next));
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

function goBindings(code, seeds, accepts, invalidateReassigned = false) {
  const names = new Set(seeds);
  for (const [, name, value] of code.matchAll(goAssignment)) {
    if (name === "_") continue;
    if (accepts(unwrapOuterParens(value), names)) names.add(name);
    else if (invalidateReassigned) names.delete(name);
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
  { allowWrappers = [], invalidateReassigned = false } = {},
) {
  return goBindings(
    code,
    seeds,
    (value, names) => {
      const call = /^([\w.]+)\s*\((.*)\)$/.exec(value);
      if (call && allowWrappers.includes(call[1]))
        value = splitTopLevelOp(call[2], ",")[0].trim();
      return names.has(unwrapOuterParens(value.replace(/^[*&]\s*/, "")));
    },
    invalidateReassigned,
  );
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

export function parseTsObjectDestructuringBindings(braceBlock, properties) {
  const result = new Map();
  if (!braceBlock || !braceBlock.startsWith("{") || !braceBlock.endsWith("}")) {
    return result;
  }
  const propList = Array.isArray(properties) ? properties : [properties];
  for (const prop of propList) {
    result.set(prop, new Set());
  }
  const inner = braceBlock.slice(1, -1);
  for (const part of splitTopLevelOp(inner, ",")) {
    const trimmed = part.trim();
    if (!trimmed || trimmed.startsWith("...")) continue;
    // Strip `= defaultExpr` instead of skipping: JS defaults only fire on undefined, never JSON null (#1590).
    const lhs = splitTopLevelOp(trimmed, "=")[0].trim();
    if (!lhs) continue;
    for (const prop of propList) {
      const escProp = escapeRegex(prop);
      const renamed = new RegExp(`^${escProp}\\s*:\\s*(\\w+)$`).exec(lhs);
      if (renamed) {
        result.get(prop).add(renamed[1]);
      } else if (lhs === prop) {
        result.get(prop).add(prop);
      }
    }
  }
  return result;
}

export function collectTsDestructuredMemberAliases(code, roots, property) {
  const receivers = collectTsDirectAliases(code, roots);
  const fields = [...receivers].map((name) => `${name}.${property}`);
  const aliases = collectTsDirectAliases(code, fields);
  const declRe = /\b(?:const|let|var)\s*\{/g;
  let dm;
  while ((dm = declRe.exec(code)) !== null) {
    const braceIdx = dm.index + dm[0].length - 1;
    const braceBlock = readBalancedBraces(code, braceIdx);
    if (!braceBlock) continue;
    const afterBrace = code.slice(braceIdx + braceBlock.length);
    const rhsMatch = /^(?:\s*:\s*[^=;\n]+)?\s*=\s*([^;\n]+)/.exec(afterBrace);
    if (!rhsMatch) continue;
    const rhs = stripTsTypeAssertions(rhsMatch[1]);
    if (!receivers.has(rhs)) continue;
    const bound = parseTsObjectDestructuringBindings(braceBlock, [property]);
    for (const localName of bound.get(property) ?? []) {
      aliases.add(localName);
    }
  }
  return collectTsDirectAliases(code, [...aliases]);
}

function unquoteSimpleStringLiteral(raw) {
  const s = raw.trim();
  if (s.length < 2) return null;
  const q = s[0];
  if ((q === '"' || q === "'" || q === "`") && s[s.length - 1] === q) {
    if (q === "`" && s.includes("${")) return null;
    if (q === '"') {
      try {
        return JSON.parse(s);
      } catch {
        return s.slice(1, -1);
      }
    }
    return s.slice(1, -1);
  }
  return null;
}

export function evalStringEqCond(cond, varMatcher, testValue) {
  const s = unwrapOuterParens(cond);
  if (!s) return null;
  if (isAlwaysFalseExpr(s)) return false;
  if (isAlwaysTrueExpr(s)) return true;

  const orParts = splitTopLevelOp(s, "||");
  if (orParts.length > 1) {
    let allFalse = true;
    for (const part of orParts) {
      const v = evalStringEqCond(part, varMatcher, testValue);
      if (v === true) return true;
      if (v !== false) allFalse = false;
    }
    return allFalse ? false : null;
  }

  const andParts = splitTopLevelOp(s, "&&");
  if (andParts.length > 1) {
    let allTrue = true;
    for (const part of andParts) {
      const v = evalStringEqCond(part, varMatcher, testValue);
      if (v === false) return false;
      if (v !== true) allTrue = false;
    }
    return allTrue ? true : null;
  }

  if (s.startsWith("!") && !s.startsWith("!=")) {
    const inner = evalStringEqCond(s.slice(1), varMatcher, testValue);
    return inner === null ? null : !inner;
  }

  const cmp = /^(.+?)\s*(===|!==|==|!=)\s*(.+)$/.exec(s);
  if (!cmp) return null;
  const left = unwrapOuterParens(cmp[1]);
  const op = cmp[2];
  const right = unwrapOuterParens(cmp[3]);
  const leftLit = unquoteSimpleStringLiteral(left);
  const rightLit = unquoteSimpleStringLiteral(right);
  const isEq = op === "==" || op === "===";
  if (rightLit !== null && varMatcher(left)) {
    return isEq ? testValue === rightLit : testValue !== rightLit;
  }
  if (leftLit !== null && varMatcher(right)) {
    return isEq ? testValue === leftLit : testValue !== leftLit;
  }
  return null;
}

const GO_CALL_KEYWORDS = new Set([
  "if",
  "for",
  "switch",
  "select",
  "return",
  "func",
  "go",
  "defer",
  "make",
  "new",
  "len",
  "cap",
  "append",
  "copy",
  "delete",
  "close",
  "panic",
  "recover",
  "string",
  "bool",
  "int",
  "int64",
  "uint",
  "byte",
  "rune",
  "any",
  "error",
]);

// Recursively collects bodies of same-file Go helper functions/methods invoked by `snippet`.
export function collectCalledGoHelperBodies(fileSrc, snippet, maxDepth = 2) {
  const visited = new Set();
  const bodies = [];
  const walk = (chunk, depth) => {
    if (depth > maxDepth || !chunk) return;
    const callRe = /\b([A-Za-z_]\w*)\s*\(/g;
    for (const [, name] of stripStringLiterals(chunk).matchAll(callRe)) {
      if (GO_CALL_KEYWORDS.has(name) || visited.has(name)) continue;
      visited.add(name);
      const body = readGoFnBlock(fileSrc, name);
      if (!body) continue;
      const live = stripDeadFalseBranches(body);
      bodies.push({ name, body: live });
      walk(live, depth + 1);
    }
  };
  walk(stripDeadFalseBranches(snippet), 1);
  return bodies;
}

function findLocalTsCallbackSpec(scope, fnName) {
  const esc = escapeRegex(fnName);
  const fnDecl = new RegExp(
    `\\bfunction\\s+${esc}\\s*\\(([^)]*)\\)[^{]*\\{`,
  ).exec(scope);
  if (fnDecl) {
    const openBrace = fnDecl.index + fnDecl[0].length - 1;
    const body = readBalancedBraces(scope, openBrace);
    if (body) {
      const param = /^\s*(\w+)/.exec(fnDecl[1])?.[1] ?? "";
      return { param, body: stripDeadFalseBranches(body) };
    }
  }
  const varDecl = new RegExp(
    `\\b(?:const|let|var)\\s+${esc}(?:\\s*:[^=;]+)?\\s*=\\s*`,
  ).exec(scope);
  if (varDecl) {
    const start = varDecl.index + varDecl[0].length;
    const rhs = scope
      .slice(start, findBracelessStmtEnd(scope, start))
      .replace(/;$/, "")
      .trim();
    const arrow =
      /^(?:\(\s*(\w+)?[^)]*\)|(\w+))\s*(?::[^=]+)?=>\s*([\s\S]+)$/.exec(rhs);
    if (arrow) {
      return {
        param: arrow[1] || arrow[2] || "",
        body: stripDeadFalseBranches(arrow[3].trim()),
      };
    }
    const fnExpr = /^function(?:\s+\w+)?\s*\(([^)]*)\)[^{]*\{/.exec(rhs);
    if (fnExpr) {
      const body = readBalancedBraces(rhs, fnExpr[0].length - 1);
      if (body) {
        const param = /^\s*(\w+)/.exec(fnExpr[1])?.[1] ?? "";
        return { param, body: stripDeadFalseBranches(body) };
      }
    }
  }
  return null;
}

// A conjunction needs one non-null check. Every reachable alternative in a
// disjunction needs its own check. A name alone is never evidence of a check.
function verifiesNonNullExpression(arg, raw, scope, depth) {
  if (depth > 10) return false;
  const expr = unwrapOuterParens(raw);
  if (constantTruth(expr) !== undefined) return false;
  const verifies = (part) =>
    verifiesNonNullExpression(arg, part, scope, depth + 1);
  const alternatives = splitTopLevelOp(expr, "||");
  if (alternatives.length > 1) {
    return alternatives.every(
      (part) => isAlwaysFalseExpr(part) || verifies(part),
    );
  }
  const checks = splitTopLevelOp(expr, "&&");
  if (checks.length > 1) return checks.some(verifies);
  if (
    expr === arg ||
    new RegExp(
      `^(?:!!\\s*${arg}|${arg}\\s*!==?\\s*null|null\\s*!==?\\s*${arg})$`,
    ).test(expr)
  )
    return true;
  const call = /^([A-Za-z_]\w*)\s*\(/.exec(expr);
  if (!call) return false;
  const args = readBalancedParens(expr, call[0].length - 1);
  if (!args || call[0].length - 1 + args.length !== expr.length) return false;
  const input = unwrapOuterParens(args);
  if (call[1] === "Boolean") return verifies(input);
  if (input !== arg) return false;
  const spec = findLocalTsCallbackSpec(scope, call[1]);
  return Boolean(
    spec &&
    isVerifiedNonNullPredicateBody(spec.param, spec.body, scope, depth + 1),
  );
}

function isVerifiedNonNullPredicateBody(arg, rawBody, scope, depth = 0) {
  if (depth > 10 || !arg) return false;
  const live = stripDeadFalseBranches(rawBody).trim();
  if (!live.startsWith("{"))
    return verifiesNonNullExpression(arg, live, scope, depth);
  // Only an unconditional leading null rejection can justify a later return true.
  const earlyReject = new RegExp(
    `^\\{\\s*if\\s*\\(\\s*(?:!\\s*${arg}|${arg}\\s*===?\\s*null|null\\s*===?\\s*${arg})\\s*\\)\\s*\\{?\\s*return\\s+false\\s*[;}]`,
  );
  if (earlyReject.test(live)) return true;
  const singleReturn = /^\{\s*return\s+([^;{}]+?);?\s*\}$/.exec(live);
  return Boolean(
    singleReturn &&
    verifiesNonNullExpression(arg, singleReturn[1], scope, depth),
  );
}

export function hasRealNonNullFilterCall(code, open, fullScope = code) {
  const args = readBalancedParens(code, open);
  if (!args) return false;
  const predicate = args.slice(1, -1).trim().replace(/,$/, "").trim();
  if (predicate === "Boolean") return true;
  if (/^[A-Za-z_]\w*$/.test(predicate)) {
    const spec = findLocalTsCallbackSpec(fullScope, predicate);
    if (spec) {
      return isVerifiedNonNullPredicateBody(
        spec.param,
        spec.body,
        fullScope,
        1,
      );
    }
    return false;
  }
  const arrow =
    /^(?:\(\s*(\w+)?[^)]*\)|(\w+))\s*(?::[^=]+)?=>\s*([\s\S]+)$/.exec(
      predicate,
    );
  if (arrow) {
    return isVerifiedNonNullPredicateBody(
      arrow[1] || arrow[2] || "",
      arrow[3],
      fullScope,
    );
  }
  const fnExpr = /^function(?:\s+\w+)?\s*\(([^)]*)\)[^{]*\{/.exec(predicate);
  if (fnExpr) {
    const body = readBalancedBraces(predicate, fnExpr[0].length - 1);
    if (body) {
      const param = /^\s*(\w+)/.exec(fnExpr[1])?.[1] ?? "";
      return isVerifiedNonNullPredicateBody(param, body, fullScope);
    }
  }
  return false;
}
