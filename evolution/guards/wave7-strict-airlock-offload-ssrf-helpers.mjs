// Pure Node.js O(N) Go static-analysis helpers for Guard 73:
//   - Comment-, literal-, and dead-false-branch-aware Go spec checker
//   - Control-flow ordering checks (required guards before sink/passthrough calls)
//   - Accurate Go import parser (default, aliased, and dot imports)
//   - Zero-regex scanner for hot-path Privacy Airlock Go files
//   - Outbound HTTP client / Transport / Dialer boundary scanner for Compute-Mesh
//     offload packages (blocking unguarded http.DefaultClient, http.Get/Post,
//     raw &http.Client{}, &http.Transport{}, &net.Dialer{}, and net.Dial*)
// Built-ins only; English-only ASCII source.

import fs from "node:fs";
import path from "node:path";

import {
  escapeRegex,
  splitTopLevelOp,
  stripDeadFalseBranches,
  unwrapOuterParens,
} from "./wave4-static-analysis-helpers.mjs";
import {
  findGoFn,
  hasLiveGoCalls,
  hasLiveGoMatch,
} from "./wave6-git-rce-skills-confinement-go-helpers.mjs";
import { hasGuardedReturnBefore } from "./wave6-git-rce-skills-confinement-helpers.mjs";
import {
  extractGoFunctions,
  maskGoLiterals,
  stripGoComments,
} from "./wave6-post1846-dsh-hub-clitools-ratchet.mjs";
import {
  findBalanced,
  lineAt,
} from "./wave6-web-voice-logout-glossary-helpers.mjs";

const blankKeepNewlines = (text) => text.replace(/[^\n]/g, " ");

function evalGoConstBool(expr, falseIds, trueIds, depth = 0) {
  const s = expr && depth <= 6 ? unwrapOuterParens(expr) : "";
  if (!s) return null;
  for (const [op, shortVal] of [
    ["&&", false],
    ["||", true],
  ]) {
    const parts = splitTopLevelOp(s, op);
    if (parts.length > 1) {
      const vals = parts.map((p) =>
        evalGoConstBool(p, falseIds, trueIds, depth + 1),
      );
      if (vals.includes(shortVal)) return shortVal;
      return vals.every((v) => v === !shortVal) ? !shortVal : null;
    }
  }
  if (s.startsWith("!") && !s.startsWith("!=")) {
    const inner = evalGoConstBool(s.slice(1), falseIds, trueIds, depth + 1);
    return inner === null ? null : !inner;
  }
  if (s === "false") return false;
  if (s === "true") return true;
  if (/^[A-Za-z_]\w*$/.test(s)) {
    if (falseIds.has(s)) return false;
    if (trueIds.has(s)) return true;
  }
  return null;
}

/**
 * Collects genuinely immutable Go boolean constants (`const x = false` or a
 * single-write, non-address-taken `x := false` / `var x = false` declared once
 * with zero other assignments anywhere in the scope). Unlike a naive last-write
 * scan, conditional flag updates (`ok := true; if ... { ok = false }`) and
 * pointer-mutated flags (`&strictOpaque`) are never treated as constants.
 */
function collectSoundGoConstBools(code, masked) {
  const writeCounts = new Map();
  const writeRe =
    /(?<![.\w])([A-Za-z_]\w*)\s*(?:\+\+|--|[+\-*/%&|^]?=(?!=)|:=)/g;
  for (const m of masked.matchAll(writeRe)) {
    writeCounts.set(m[1], (writeCounts.get(m[1]) ?? 0) + 1);
  }
  const addrTaken = new Set();
  for (const m of masked.matchAll(/&\s*([A-Za-z_]\w*)\b/g)) {
    addrTaken.add(m[1]);
  }

  const decls = [];
  const declRe =
    /(?:^|[;{\n])[ \t]*(?:(const|var)\s+)?([A-Za-z_]\w*)(?:\s+bool)?\s*(:=|=(?!=))\s*([^;\n{}]+)/g;
  for (const m of code.matchAll(declRe)) {
    const idPos = m.index + m[0].indexOf(m[2]);
    if (masked[idPos] !== m[2][0]) continue;
    const kw = m[1] ?? "";
    const id = m[2];
    const op = m[3];
    const rhs = m[4].trim();
    // Only treat genuine declarations (`const`, `var ... =`, or `:=`) as
    // candidate constants; bare `flag = true` inside an `if` is never a decl.
    if (!kw && op !== ":=") continue;
    const isConst = kw === "const";
    const isSingleUnaliased =
      !addrTaken.has(id) && (writeCounts.get(id) ?? 0) === 1;
    if (isConst || isSingleUnaliased) {
      decls.push([id, rhs]);
    }
  }

  const falseIds = new Set();
  const trueIds = new Set();
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (const [id, rhs] of decls) {
      const val = evalGoConstBool(rhs, falseIds, trueIds);
      if (val === false && !falseIds.has(id)) {
        falseIds.add(id);
        changed = true;
      } else if (val === true && !trueIds.has(id)) {
        trueIds.add(id);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return { falseIds, trueIds };
}

/**
 * Sound Go dead-false branch stripper: strips `if false { ... }`, constant
 * tautology false branches, and `const` / single-assignment-unaliased constant
 * false branches while preserving loop flags and pointer-mutated flags intact.
 */
export function stripGoDeadFalseBranchesSound(code) {
  let out = stripDeadFalseBranches(code);
  for (let round = 0; round < 4; round += 1) {
    const masked = maskGoLiterals(out);
    const { falseIds, trueIds } = collectSoundGoConstBools(out, masked);
    let changed = false;
    let next = "";
    let cursor = 0;
    for (const m of masked.matchAll(/\bif\s+/g)) {
      if (
        m.index < cursor ||
        masked
          .slice(Math.max(0, m.index - 8), m.index)
          .trimEnd()
          .endsWith(".")
      ) {
        continue;
      }
      let p = m.index + m[0].length;
      let d = 0;
      let semi = -1;
      let bodyStart = -1;
      for (; p < masked.length; p += 1) {
        const c = masked[p];
        if (c === "(" || c === "[") d += 1;
        else if ((c === ")" || c === "]") && d > 0) d -= 1;
        else if (d === 0 && c === ";") semi = p;
        else if (d === 0 && c === "{") {
          bodyStart = p;
          break;
        } else if (d === 0 && c === "\n") break;
      }
      if (bodyStart < 0) continue;
      const condRaw = out
        .slice(semi >= 0 ? semi + 1 : m.index + m[0].length, bodyStart)
        .trim();
      if (evalGoConstBool(condRaw, falseIds, trueIds) !== false) continue;
      const bodyEnd = findBalanced(masked, bodyStart, "{", "}");
      if (bodyEnd < 0) continue;
      next += out.slice(cursor, bodyStart + 1);
      next += blankKeepNewlines(out.slice(bodyStart + 1, bodyEnd));
      next += "}";
      cursor = bodyEnd + 1;
      changed = true;
    }
    if (!changed) break;
    out = next + out.slice(cursor);
  }
  return out;
}

export function loadGoFileSound(repoRoot, relPath, fail) {
  const abs = path.join(repoRoot, relPath);
  if (!fs.existsSync(abs)) {
    fail(relPath, "Required Go security file is missing.");
    return null;
  }
  const raw = fs.readFileSync(abs, "utf8");
  const stripped = stripGoComments(raw);
  const liveStripped = stripGoDeadFalseBranchesSound(stripped);
  const liveMasked = maskGoLiterals(liveStripped);
  const fns = extractGoFunctions(raw).map((fn) => {
    const liveRawBody = stripGoDeadFalseBranchesSound(fn.rawBody);
    return { ...fn, liveRawBody, liveCodeBody: maskGoLiterals(liveRawBody) };
  });
  return {
    relPath,
    raw,
    stripped,
    masked: maskGoLiterals(stripped),
    liveStripped,
    liveMasked,
    fns,
  };
}

export const words = (s) =>
  typeof s === "string" ? s.split(" ").filter(Boolean) : s;
export const asList = (v) => (Array.isArray(v) ? v : v ? [v] : []);

export const hasGoLit = (fn, lit) =>
  Boolean(fn) &&
  hasLiveGoMatch(fn, new RegExp(`["\`]${escapeRegex(lit)}["\`]`));

export const hasGoSym = (fn, sym) =>
  Boolean(fn) &&
  new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegex(sym)}(?:$|[^A-Za-z0-9_])`).test(
    fn.liveCodeBody,
  );

export function findLiveGoCallIndices(fn, callName) {
  if (!fn || !fn.liveCodeBody) return [];
  const hasDot = callName.includes(".");
  const re = hasDot
    ? new RegExp(`(?:^|[^A-Za-z0-9_.])${escapeRegex(callName)}\\s*\\(`, "g")
    : new RegExp(`\\b${escapeRegex(callName)}\\s*\\(`, "g");
  const out = [];
  for (const m of fn.liveCodeBody.matchAll(re)) {
    const idx = hasDot ? m.index + m[0].indexOf(callName) : m.index;
    out.push(idx);
  }
  return out;
}

export function firstLiveMatchIndex(fn, target) {
  if (!fn || !fn.liveCodeBody) return -1;
  if (typeof target === "string") {
    const hits = findLiveGoCallIndices(fn, target);
    return hits.length > 0 ? hits[0] : -1;
  }
  const flags = target.flags.replace(/g/g, "");
  const m = new RegExp(target.source, flags).exec(fn.liveCodeBody);
  return m ? m.index : -1;
}

export function hasCallBefore(fn, firstTarget, sinkCallName) {
  const sinks = findLiveGoCallIndices(fn, sinkCallName);
  if (sinks.length === 0) return false;
  const firstIdx = firstLiveMatchIndex(fn, firstTarget);
  return firstIdx >= 0 && firstIdx < sinks[0];
}

export function hasCallBeforeLast(fn, firstTarget, sinkCallName) {
  const sinks = findLiveGoCallIndices(fn, sinkCallName);
  if (sinks.length === 0) return false;
  const firstIdx = firstLiveMatchIndex(fn, firstTarget);
  return firstIdx >= 0 && firstIdx < sinks[sinks.length - 1];
}

export function findGoFnChecked(file, name, recvRe = null) {
  if (!file) return null;
  return findGoFn(file.fns, name, recvRe);
}

export function checkGoFnSpec(file, name, spec, tag, fail) {
  const fn = findGoFn(file.fns, name, spec.recv ?? null);
  if (!fn) {
    fail(file.relPath, `Missing ${name}() (${tag}).`);
    return null;
  }
  const bad = [];
  const pushIf = (cond, label) => {
    if (cond) bad.push(label);
  };
  for (const c of words(spec.c ?? "")) {
    pushIf(!hasLiveGoCalls(fn, c), `call:${c}`);
  }
  for (const l of words(spec.l ?? "")) {
    pushIf(!hasGoLit(fn, l), `lit:${l}`);
  }
  for (const s of words(spec.s ?? "")) {
    pushIf(!hasGoSym(fn, s), `sym:${s}`);
  }
  for (const r of asList(spec.code)) {
    pushIf(!r.test(fn.liveCodeBody), `code:${r}`);
  }
  for (const r of asList(spec.raw)) {
    pushIf(!hasLiveGoMatch(fn, r), `raw:${r}`);
  }
  for (const r of asList(spec.ban)) {
    pushIf(r.test(fn.liveCodeBody), `banned:${r}`);
  }
  for (const r of asList(spec.banRaw)) {
    pushIf(hasLiveGoMatch(fn, r), `bannedRaw:${r}`);
  }
  for (const pair of spec.before ?? []) {
    const [firstTarget, sinkCall] = pair;
    pushIf(
      !hasCallBefore(fn, firstTarget, sinkCall),
      `order:${firstTarget}->${sinkCall}`,
    );
  }
  if (bad.length > 0) {
    fail(file.relPath, `${name}() (${tag}): ${bad.slice(0, 6).join(", ")}.`);
  }
  return fn;
}

export function runGoFileSpecs(repoRoot, relPath, tag, fail, specs) {
  const file = loadGoFileSound(repoRoot, relPath, fail);
  if (!file) return null;
  for (const [fnName, spec] of Object.entries(specs)) {
    checkGoFnSpec(file, fnName, spec, tag, fail);
  }
  return file;
}

/**
 * Parses Go import declarations from comment-stripped source accurately,
 * preserving aliases, dot imports, blank imports, and 1-based line numbers.
 */
export function parseGoImports(rawSource) {
  const stripped = stripGoComments(rawSource);
  const masked = maskGoLiterals(stripped);
  const specs = [];

  const parseLine = (segment, baseOffset) => {
    const re =
      /(?:^|[\n;])[ \t]*(?:([A-Za-z_]\w*|\.|_)[ \t]+)?(["`])([^"`\n]+)\2/g;
    for (const m of segment.matchAll(re)) {
      const pkgPath = m[3];
      const defaultAlias = pkgPath.split("/").pop();
      const alias = m[1] ?? defaultAlias;
      specs.push({
        alias,
        pkgPath,
        isDot: m[1] === ".",
        isBlank: m[1] === "_",
        line: lineAt(stripped, baseOffset + m.index),
      });
    }
  };

  for (const m of masked.matchAll(/(?:^|\n)[ \t]*import\b/g)) {
    let cur = m.index + m[0].length;
    while (
      cur < masked.length &&
      (masked[cur] === " " || masked[cur] === "\t")
    ) {
      cur += 1;
    }
    if (masked[cur] === "(") {
      const close = findBalanced(masked, cur, "(", ")");
      if (close > cur) {
        parseLine(stripped.slice(cur + 1, close), cur + 1);
      }
    } else {
      const nl = stripped.indexOf("\n", cur);
      const end = nl < 0 ? stripped.length : nl;
      parseLine(stripped.slice(cur, end), cur);
    }
  }
  return specs;
}

const REGEX_PKG_PATH_RE = /(?:^|\/)regexp2?(?:\/|$)/;
const REGEX_MEMBER_NAMES =
  "Compile|CompilePOSIX|MustCompile|MustCompilePOSIX|Match|MatchString|MatchReader|QuoteMeta|Escape|Regexp";

/**
 * Splits a masked Go argument list on top-level commas (outside nested
 * parentheses, braces, and brackets).
 */
export function splitTopLevelArgs(argList) {
  const args = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < argList.length; i += 1) {
    const ch = argList[i];
    if (ch === "(" || ch === "{" || ch === "[") {
      depth += 1;
    } else if ((ch === ")" || ch === "}" || ch === "]") && depth > 0) {
      depth -= 1;
    } else if (depth === 0 && ch === ",") {
      args.push(argList.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = argList.slice(start).trim();
  if (tail || args.length > 0) args.push(tail);
  return args;
}

/**
 * Finds all live Go call sites matching `callRe` (whose match MUST end with `(`)
 * inside masked Go code and extracts each call's balanced argument list.
 */
export function findLiveGoCallsWithArgs(code, callRe) {
  const flags = callRe.flags.includes("g") ? callRe.flags : `${callRe.flags}g`;
  const out = [];
  for (const m of code.matchAll(new RegExp(callRe.source, flags))) {
    const openParen = m.index + m[0].length - 1;
    if (code[openParen] !== "(") continue;
    const closeParen = findBalanced(code, openParen, "(", ")");
    if (closeParen < 0) continue;
    const rawCall = m[0].slice(0, -1).trim();
    const callStart = m.index + m[0].indexOf(rawCall);
    out.push({
      idx: callStart,
      match: m,
      callText: rawCall,
      openParen,
      closeParen,
      args: splitTopLevelArgs(code.slice(openParen + 1, closeParen)),
    });
  }
  return out;
}

/**
 * Finds top-level `<fieldName>:` keys inside the masked interior of a Go
 * composite literal (ignoring keys inside nested struct/func literals).
 */
export function findTopLevelCompositeField(literalBody, fieldName) {
  const keyRe = new RegExp(`^${escapeRegex(fieldName)}\\s*:(?!=)`);
  const matches = [];
  let depth = 0;
  for (let i = 0; i < literalBody.length; i += 1) {
    const ch = literalBody[i];
    if (ch === "{" || ch === "(" || ch === "[") {
      depth += 1;
      continue;
    }
    if ((ch === "}" || ch === ")" || ch === "]") && depth > 0) {
      depth -= 1;
      continue;
    }
    if (depth !== 0) continue;
    const prev = i === 0 ? "" : literalBody[i - 1];
    if (prev && /[A-Za-z0-9_.]/.test(prev)) continue;
    const m = keyRe.exec(literalBody.slice(i));
    if (m) {
      matches.push({ idx: i, valueStart: i + m[0].length });
      i += m[0].length - 1;
    }
  }
  return matches;
}

/**
 * Returns the final non-empty top-level statement inside a masked Go block body.
 */
export function lastTopLevelGoStatement(blockBody) {
  let depth = 0;
  let stmtStart = 0;
  let last = "";
  for (let i = 0; i < blockBody.length; i += 1) {
    const ch = blockBody[i];
    if (ch === "{" || ch === "(" || ch === "[") {
      depth += 1;
    } else if ((ch === "}" || ch === ")" || ch === "]") && depth > 0) {
      depth -= 1;
    } else if (depth === 0 && (ch === "\n" || ch === ";")) {
      const stmt = blockBody.slice(stmtStart, i).trim();
      if (stmt) last = stmt;
      stmtStart = i + 1;
    }
  }
  const tail = blockBody.slice(stmtStart).trim();
  if (tail) last = tail;
  return last;
}

/**
 * Counts direct assignments (`:=` or `=`, including multi-value LHS) to `ident`
 * inside masked Go code (ignoring field accesses `x.ident` and `==` / `!=`).
 */
export function countGoWrites(code, ident) {
  const ei = escapeRegex(ident);
  const re = new RegExp(
    `(?<![.\\w])${ei}\\b(?:\\s*,\\s*[A-Za-z_]\\w*)*\\s*(?::=|[+\\-*/%&|^]?=(?!=))`,
    "g",
  );
  return [...code.matchAll(re)].length;
}

/**
 * Scans a Go production file in Privacy Airlock for any `regexp` / `regexp2`
 * import (stdlib or third-party) or live `regexp.*` / `regexp2.*` / aliased
 * regex invocation or `*regexp.Regexp` type reference so hot-path scanners stay
 * strictly O(N) hand-written state machines without regex compilation or
 * backtracking.
 */
export function scanGoAirlockRegexUsage(rawSource) {
  const stripped = stripGoComments(rawSource);
  const liveStripped = stripGoDeadFalseBranchesSound(stripped);
  const liveMasked = maskGoLiterals(liveStripped);
  const imports = parseGoImports(rawSource);

  const hits = [];
  const importedAliases = new Set();
  let dotImported = false;

  for (const imp of imports) {
    if (REGEX_PKG_PATH_RE.test(imp.pkgPath)) {
      hits.push({ line: imp.line, detail: `import "${imp.pkgPath}"` });
      if (imp.isDot) {
        dotImported = true;
      } else if (!imp.isBlank && imp.alias) {
        importedAliases.add(imp.alias);
      }
    }
  }

  for (const alias of importedAliases) {
    const re = new RegExp(
      `(?<![A-Za-z0-9_.])${escapeRegex(alias)}\\.([A-Za-z_]\\w*)`,
      "g",
    );
    for (const m of liveMasked.matchAll(re)) {
      hits.push({
        line: lineAt(liveMasked, m.index),
        detail: `${alias}.${m[1]}`,
      });
    }
  }

  for (const pkg of ["regexp", "regexp2"]) {
    if (importedAliases.has(pkg)) continue;
    const re = new RegExp(
      `(?<![A-Za-z0-9_.])${pkg}\\.(${REGEX_MEMBER_NAMES})\\b`,
      "g",
    );
    for (const m of liveMasked.matchAll(re)) {
      hits.push({
        line: lineAt(liveMasked, m.index),
        detail: `${pkg}.${m[1]}`,
      });
    }
  }

  if (dotImported) {
    const dotRe = new RegExp(
      `(?<![A-Za-z0-9_.])(${REGEX_MEMBER_NAMES})\\b`,
      "g",
    );
    for (const m of liveMasked.matchAll(dotRe)) {
      hits.push({
        line: lineAt(liveMasked, m.index),
        detail: `dot-imported regexp symbol ${m[1]}`,
      });
    }
  }
  return hits;
}

/**
 * Scans a Go production file inside Compute-Mesh offload packages for any
 * unguarded outbound HTTP client, Transport, Dialer, or raw net.Dial* call
 * outside explicitly authorized SSRF/host-NIC-hardened builder functions.
 */
export function scanGoMeshOffloadNetworkBoundary(
  rawSource,
  relPath,
  authorizedFns = {},
) {
  const stripped = stripGoComments(rawSource);
  const liveStripped = stripGoDeadFalseBranchesSound(stripped);
  const liveMasked = maskGoLiterals(liveStripped);
  const fns = extractGoFunctions(rawSource);
  const imports = parseGoImports(rawSource);

  const httpAliases = new Set();
  const netAliases = new Set();
  let httpDot = false;
  let netDot = false;
  for (const imp of imports) {
    if (imp.pkgPath === "net/http" && !imp.isBlank) {
      if (imp.isDot) httpDot = true;
      else httpAliases.add(imp.alias);
    }
    if (imp.pkgPath === "net" && !imp.isBlank) {
      if (imp.isDot) netDot = true;
      else netAliases.add(imp.alias);
    }
  }

  const fnBodyOpens = new Set(fns.map((fn) => fn.bodyOpen));
  const enclosingFnAt = (idx) => {
    for (const fn of fns) {
      if (idx >= fn.bodyOpen && idx <= fn.bodyClose) {
        return fn.name;
      }
    }
    return "<top-level>";
  };

  const isAllowed = (kind, fnName) => {
    const allowedSet = authorizedFns[kind];
    return Boolean(allowedSet && allowedSet.has(`${relPath}:${fnName}`));
  };

  const isFuncDeclHeader = (idx) => {
    const lineStart = liveMasked.lastIndexOf("\n", idx - 1) + 1;
    return /^\s*func(?:\s*\([^)]*\))?\s+$/.test(
      liveMasked.slice(lineStart, idx),
    );
  };

  const varBlocks = [];
  for (const m of liveMasked.matchAll(/\bvar\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = findBalanced(liveMasked, open, "(", ")");
    if (close > open) {
      varBlocks.push({
        start: open + 1,
        body: liveMasked.slice(open + 1, close),
      });
    }
  }

  const hits = [];
  const pushHit = (kind, idx, detail) => {
    const fnName = enclosingFnAt(idx);
    if (isAllowed(kind, fnName)) return;
    hits.push({
      kind,
      fnName,
      line: lineAt(liveMasked, idx),
      detail,
    });
  };

  const recordIfDisallowed = (
    kind,
    re,
    labelFn,
    { skipFnBodyOpen = false, skipFuncDeclHeader = false } = {},
  ) => {
    for (const m of liveMasked.matchAll(re)) {
      const endIdx = m.index + m[0].length - 1;
      if (skipFnBodyOpen && fnBodyOpens.has(endIdx)) continue;
      if (skipFuncDeclHeader && isFuncDeclHeader(m.index)) continue;
      pushHit(kind, m.index, labelFn(m));
    }
  };

  const recordVarOrNewType = (kind, typePattern, prefix = "") => {
    const inlineRe = new RegExp(
      `(?:\\bvar\\s+[A-Za-z_]\\w*(?:\\s*,\\s*[A-Za-z_]\\w*)*\\s+${typePattern}\\b|\\bnew\\s*\\(\\s*${typePattern}\\s*\\))`,
      "g",
    );
    recordIfDisallowed(kind, inlineRe, (m) =>
      prefix ? `${prefix} ${m[0].trim()}` : m[0].trim(),
    );
    const blockLineRe = new RegExp(
      `^[ \\t]*[A-Za-z_]\\w*(?:\\s*,\\s*[A-Za-z_]\\w*)*[ \\t]+${typePattern}\\b`,
      "gm",
    );
    for (const blk of varBlocks) {
      for (const m of blk.body.matchAll(blockLineRe)) {
        const detail = prefix
          ? `${prefix} var (${m[0].trim()})`
          : `var (${m[0].trim()})`;
        pushHit(kind, blk.start + m.index, detail);
      }
    }
  };

  for (const ha of httpAliases) {
    const eh = escapeRegex(ha);
    recordIfDisallowed(
      "default-http",
      new RegExp(
        `(?<![A-Za-z0-9_.])${eh}\\.(?:DefaultClient|DefaultTransport)\\b`,
        "g",
      ),
      (m) => m[0].trim(),
    );
    recordIfDisallowed(
      "direct-http-helper",
      new RegExp(
        `(?<![A-Za-z0-9_.])${eh}\\.(?:Get|Post|Head|PostForm)\\s*\\(`,
        "g",
      ),
      (m) => `${m[0].trim()})`,
    );
    recordIfDisallowed(
      "raw-http-client",
      new RegExp(`(?<![A-Za-z0-9_.*])${eh}\\.Client\\s*\\{`, "g"),
      () => `${ha}.Client{}`,
      { skipFnBodyOpen: true },
    );
    recordVarOrNewType("raw-http-client", `${eh}\\.Client`);
    recordIfDisallowed(
      "raw-http-transport",
      new RegExp(`(?<![A-Za-z0-9_.*])${eh}\\.Transport\\s*\\{`, "g"),
      () => `${ha}.Transport{}`,
      { skipFnBodyOpen: true },
    );
    recordVarOrNewType("raw-http-transport", `${eh}\\.Transport`);
    recordIfDisallowed(
      "outbound-http-request",
      new RegExp(
        `(?<![A-Za-z0-9_.])${eh}\\.(?:NewRequest|NewRequestWithContext)\\s*\\(`,
        "g",
      ),
      (m) => `${m[0].trim()})`,
    );
  }
  if (httpDot) {
    recordIfDisallowed(
      "default-http",
      /(?<![A-Za-z0-9_.])(?:DefaultClient|DefaultTransport)\b/g,
      (m) => `dot-http ${m[0].trim()}`,
    );
    recordIfDisallowed(
      "direct-http-helper",
      /(?<![A-Za-z0-9_.])(?:Get|Post|Head|PostForm)\s*\(/g,
      (m) => `dot-http ${m[0].trim()})`,
      { skipFuncDeclHeader: true },
    );
    recordIfDisallowed(
      "raw-http-client",
      /(?<![A-Za-z0-9_.*])Client\s*\{/g,
      () => "dot-http Client{}",
      { skipFnBodyOpen: true },
    );
    recordVarOrNewType("raw-http-client", "Client", "dot-http");
    recordIfDisallowed(
      "raw-http-transport",
      /(?<![A-Za-z0-9_.*])Transport\s*\{/g,
      () => "dot-http Transport{}",
      { skipFnBodyOpen: true },
    );
    recordVarOrNewType("raw-http-transport", "Transport", "dot-http");
    recordIfDisallowed(
      "outbound-http-request",
      /(?<![A-Za-z0-9_.])(?:NewRequest|NewRequestWithContext)\s*\(/g,
      (m) => `dot-http ${m[0].trim()})`,
      { skipFuncDeclHeader: true },
    );
  }

  for (const na of netAliases) {
    const en = escapeRegex(na);
    recordIfDisallowed(
      "raw-net-dial",
      new RegExp(
        `(?<![A-Za-z0-9_.])${en}\\.(?:Dial|DialTimeout|DialTCP|DialIP|DialUDP)\\s*\\(`,
        "g",
      ),
      (m) => `${m[0].trim()})`,
    );
    recordIfDisallowed(
      "raw-net-dialer",
      new RegExp(`(?<![A-Za-z0-9_.*])${en}\\.Dialer\\s*\\{`, "g"),
      () => `${na}.Dialer{}`,
      { skipFnBodyOpen: true },
    );
    recordVarOrNewType("raw-net-dialer", `${en}\\.Dialer`);
  }
  if (netDot) {
    recordIfDisallowed(
      "raw-net-dial",
      /(?<![A-Za-z0-9_.])(?:Dial|DialTimeout|DialTCP|DialIP|DialUDP)\s*\(/g,
      (m) => `dot-net ${m[0].trim()})`,
      { skipFuncDeclHeader: true },
    );
    recordIfDisallowed(
      "raw-net-dialer",
      /(?<![A-Za-z0-9_.*])Dialer\s*\{/g,
      () => "dot-net Dialer{}",
      { skipFnBodyOpen: true },
    );
    recordVarOrNewType("raw-net-dialer", "Dialer", "dot-net");
  }

  return hits.sort((a, b) => a.line - b.line);
}

export function hasGuardedControlBefore(fn, ifRe, sinkCallName) {
  const sinks = findLiveGoCallIndices(fn, sinkCallName);
  if (sinks.length === 0) return false;
  return hasGuardedReturnBefore(fn.liveCodeBody, ifRe, sinks[0]) >= 0;
}

export function hasGuardedControlBeforeIndex(fn, ifRe, limitIdx) {
  if (!fn || limitIdx < 0) return false;
  return hasGuardedReturnBefore(fn.liveCodeBody, ifRe, limitIdx) >= 0;
}

/**
 * Extracts the balanced `{ ... }` body of the first `if` block matching `ifRe`
 * in `code` (optionally bounded by `[minIdx, maxIdx)`).
 */
export function findBalancedBlockAfter(
  code,
  ifRe,
  minIdx = 0,
  maxIdx = code.length,
) {
  const flags = ifRe.flags.includes("g") ? ifRe.flags : `${ifRe.flags}g`;
  for (const m of code.matchAll(new RegExp(ifRe.source, flags))) {
    if (m.index < minIdx) continue;
    if (m.index >= maxIdx) break;
    const open = m.index + m[0].length - 1;
    if (code[open] !== "{") continue;
    const close = findBalanced(code, open, "{", "}");
    if (close > open && close <= maxIdx) {
      return { open, close, body: code.slice(open + 1, close) };
    }
  }
  return null;
}

export function listProdGoFiles(repoRoot, relDir, filterFn = () => true) {
  const absDir = path.join(repoRoot, relDir);
  if (!fs.existsSync(absDir)) return [];
  return fs
    .readdirSync(absDir, { withFileTypes: true })
    .filter(
      (e) =>
        e.isFile() &&
        e.name.endsWith(".go") &&
        !e.name.endsWith("_test.go") &&
        filterFn(e.name),
    )
    .map((e) => ({
      name: e.name,
      absPath: path.join(absDir, e.name),
      relPath: `${relDir}/${e.name}`,
    }))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
}
