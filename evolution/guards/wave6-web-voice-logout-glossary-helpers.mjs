// Pure Node.js static-analysis helpers for Guard 71 (Wave 6 Web Voice Safety
// Bridge, zh-CN Glossary, and Logout Storage Isolation).
// Single-pass O(N) JS/TS/TSX lexer with balanced TypeScript generic JSX tag
// parsing, balanced-brace finally extraction, dataset write scanning, and
// sensitive storage key classification. English-only source.

import fs from "node:fs";
import path from "node:path";

import {
  escapeRegex,
  splitTopLevelOp,
  stripDeadFalseBranches,
  unwrapOuterParens,
} from "./wave4-static-analysis-helpers.mjs";

const EXPR_LEAD_KW = new Set(
  "await case delete do else in instanceof new of return throw typeof void yield".split(
    " ",
  ),
);
const TYPE_ARG_CLOSERS = Object.freeze({ ">": "<", ")": "(", "]": "[" });

const NON_TOKEN_SENSITIVE_RE =
  /(?:^|[^a-z0-9])(?:jwt|(?:api|auth|private|secret|signing|encryption|master|session)[_.-]?key|(?:client|auth|session|api|oauth|webhook|signing|shared)[_.-]?secret|secrets?|(?:session|auth)[_.-]?id|(?:auth|session)[_.-]?cookie|bearer|credentials?|authorization|(?:(?:user|account|login|admin)[_.-]?)?pass(?:word|wd|phrase))(?:$|[^a-z0-9])/i;

const AUTH_QUALIFIED_TOKEN_RE =
  /(?:^|[^a-z0-9])(?:access|refresh|id|auth|session|bearer|csrf|xsrf|jwt|oauth|login|secret|api|service|user|account|teamhub|device|recovery|reset|verify|verification|invite|magic|signing|pat|personal)[_.-]?tokens?(?:$|[^a-z0-9])/i;

const BENIGN_TOKEN_METRIC_SEGS = new Set(
  "budget budgets cached cap caps completion completions context cost costs count counter counters counts display estimate estimates input inputs limit limits max meter metric metrics min output outputs price pricing prompt prompts quota quotas rate rates reasoning speed stat stats summary telemetry thinking total totals usage visibility window windows".split(
    " ",
  ),
);

const isIdStart = (c) => Boolean(c && /[A-Za-z_$]/.test(c));
const isIdChar = (c) => Boolean(c && /[A-Za-z0-9_$]/.test(c));
const isJsxChar = (c) => Boolean(c && /[A-Za-z0-9_$.:-]/.test(c));
const isExprLead = (sig, w) =>
  !sig || "([{:;,=!&|?+-*%^~<>".includes(sig) || EXPR_LEAD_KW.has(w);

export const maskSpan = (s, a, b) => s.slice(a, b).replace(/[^\n]/g, " ");
export const readWhile = (s, i, p) => {
  while (i < s.length && p(s[i])) i += 1;
  return i;
};

export function lineAt(s, idx) {
  let l = 1;
  for (let i = 0; i < idx && i < s.length; i += 1) {
    if (s.charCodeAt(i) === 10) l += 1;
  }
  return l;
}

function scanRegexEnd(src, slashIdx) {
  let inClass = false;
  for (let i = slashIdx + 1; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "\n" || ch === "\r") return -1;
    if (ch === "\\" && i + 1 < src.length) {
      if (src[i + 1] === "\n" || src[i + 1] === "\r") return -1;
      i += 1;
    } else if (inClass) inClass = ch !== "]";
    else if (ch === "[") inClass = true;
    else if (ch === "/") return readWhile(src, i + 1, (c) => /[a-z]/i.test(c));
  }
  return -1;
}

export function findBalanced(m, openIdx, openCh, closeCh) {
  if (openIdx < 0 || m[openIdx] !== openCh) return -1;
  let d = 0;
  for (let i = openIdx; i < m.length; i += 1) {
    if (m[i] === openCh) d += 1;
    else if (m[i] === closeCh && --d === 0) return i;
  }
  return -1;
}

export function hasLiveRawMatch(fn, pat) {
  if (!fn) return false;
  const f = pat.flags.includes("g") ? pat.flags : `${pat.flags}g`;
  for (const m of fn.liveRawBody.matchAll(new RegExp(pat.source, f))) {
    const end = m.index + m[0].length;
    if (
      fn.liveCodeBody[m.index] === fn.liveRawBody[m.index] &&
      fn.liveCodeBody[end - 1] === fn.liveRawBody[end - 1]
    ) {
      return true;
    }
  }
  return false;
}

export const hasCalls = (fn, names) =>
  Boolean(fn) &&
  names
    .split(" ")
    .every((n) =>
      new RegExp(`\\b${escapeRegex(n)}\\s*\\(`).test(fn.liveCodeBody),
    );

const mkAttr = (name, kind, value, line) => ({ name, kind, value, line });
const mkFrame = (mode, braceDepth = 0, tagName = "") => ({
  mode,
  braceDepth,
  tagName,
});

/**
 * Single-pass O(N) JS/TS/TSX lexer: strips comments, masks literal/JSX-text
 * interiors, and extracts JSX opening/self-closing tags (including balanced
 * TypeScript generic type arguments `<...>`) when `jsx: true`.
 * Bounded rollback budget guarantees O(N) worst-case time on malformed inputs.
 */
export function analyzeJsTsSource(source, { jsx = false } = {}) {
  const n = source.length;
  const closeRe = /<\/([A-Za-z_$][A-Za-z0-9_$.:-]*)\s*>/g;
  const closingTags = jsx
    ? new Set([...source.matchAll(closeRe)].map((m) => m[1]))
    : null;
  const hasFragClose = jsx && source.includes("</>");
  const tags = [];
  const stack = [mkFrame("js")];
  let [stripped, masked, i, curLine] = ["", "", 0, 1];
  let [budget, prevSig, prevWord] = [Math.max(1024, n), "", ""];

  const adv = (s, m = s) => {
    for (let k = 0; k < s.length; k += 1) {
      if (s.charCodeAt(k) === 10) curLine += 1;
    }
    stripped += s;
    masked += m;
    i += s.length;
  };
  const setPrev = (sig, w = "") => {
    prevSig = sig;
    prevWord = w;
  };
  const advMask = (ch) => adv(ch, ch === "\n" ? "\n" : " ");
  const pushBrace = () => {
    adv("{");
    stack.push(mkFrame("js", 1));
    setPrev("{");
  };
  const scanBraceExpr = () => {
    const d = stack.length;
    pushBrace();
    runUntil(d);
    return stack.length === d;
  };
  const skipComment = () => {
    const nx = source[i + 1];
    if (source[i] !== "/" || (nx !== "/" && nx !== "*")) return false;
    let end = i + 2;
    if (nx === "/") {
      while (end < n && source[end] !== "\n") end += 1;
    } else {
      while (end < n && !(source[end] === "*" && source[end + 1] === "/")) {
        end += 1;
      }
      if (end < n) end += 2;
    }
    adv(maskSpan(source, i, end));
    return true;
  };
  const skipWs = () => {
    while (i < n) {
      if (/\s/.test(source[i])) adv(source[i]);
      else if (!skipComment()) break;
    }
  };

  // Scans optional balanced TypeScript generic type arguments `<...>` after a
  // JSX opening tag name (nested `<A<B>>`, object/tuple/paren types, `=>`,
  // quoted string/template literal types, comments) within bounded O(N) budget.
  const scanTypeArgs = (startIdx) => {
    if (source[i] !== "<") return false;
    adv("<");
    const ctx = ["<"];
    while (i < n && ctx.length > 0) {
      if (i - startIdx > budget) return false;
      const top = ctx[ctx.length - 1];
      const ch = source[i];
      if (top === "tpl") {
        if (ch === "\\" && i + 1 < n) {
          adv(source.slice(i, i + 2), source[i + 1] === "\n" ? " \n" : "  ");
        } else if (ch === "`") {
          adv("`");
          ctx.pop();
        } else if (ch === "$" && source[i + 1] === "{") {
          adv("${");
          ctx.push("tplExpr");
        } else advMask(ch);
        continue;
      }
      if (skipComment()) continue;
      if (ch === '"' || ch === "'") {
        let j = i + 1;
        while (j < n && source[j] !== ch) {
          if (source[j] === "\n" || source[j] === "\r") return false;
          if (source[j] === "\\") {
            if (j + 1 >= n) return false;
            j += source[j + 1] === "\r" && source[j + 2] === "\n" ? 3 : 2;
          } else j += 1;
        }
        if (j >= n || source[j] !== ch) return false;
        adv(source.slice(i, j + 1), ch + maskSpan(source, i + 1, j) + ch);
        continue;
      }
      if (ch === "`") {
        adv("`");
        ctx.push("tpl");
      } else if (ch === "=" && source[i + 1] === ">") adv("=>");
      else if ("<([{".includes(ch)) {
        adv(ch);
        ctx.push(ch);
      } else if (TYPE_ARG_CLOSERS[ch]) {
        if (top !== TYPE_ARG_CLOSERS[ch]) return false;
        adv(ch);
        ctx.pop();
      } else if (ch === "}") {
        if (top !== "{" && top !== "tplExpr") return false;
        adv("}");
        ctx.pop();
      } else adv(ch);
    }
    return ctx.length === 0;
  };

  const tryParseTag = () => {
    if (budget <= 0) return false;
    const [startIdx, startLine] = [i, curLine];
    const [sLen, mLen, tLen] = [stripped.length, masked.length, tags.length];
    if (source[i + 1] === ">" && hasFragClose) {
      adv("<>");
      stack.push(mkFrame("jsxText"));
      setPrev(">");
      return true;
    }
    if (!isIdStart(source[i + 1])) return false;
    const nameEnd = readWhile(source, i + 2, isJsxChar);
    const tagName = source.slice(i + 1, nameEnd);
    const after = source[nameEnd] ?? "";
    if (!">/<".includes(after) && !/\s/.test(after)) return false;

    adv(source.slice(i, nameEnd));
    const attrs = [];
    const rollback = () => {
      budget -= Math.max(1, i - startIdx);
      stripped = stripped.slice(0, sLen);
      masked = masked.slice(0, mLen);
      tags.length = tLen;
      [i, curLine] = [startIdx, startLine];
      return false;
    };

    skipWs();
    if (source[i] === "<") {
      if (!scanTypeArgs(startIdx)) return rollback();
      const afterTa = source[i] ?? "";
      if (afterTa !== ">" && afterTa !== "/" && !/\s/.test(afterTa)) {
        return rollback();
      }
      skipWs();
    }

    while (i < n) {
      if (source[i] === ">" || (source[i] === "/" && source[i + 1] === ">")) {
        const sc = source[i] === "/";
        adv(sc ? "/>" : ">");
        tags.push({ tagName, line: startLine, attributes: attrs });
        if (!sc && closingTags.has(tagName)) {
          stack.push(mkFrame("jsxText", 0, tagName));
        }
        setPrev(">");
        return true;
      }
      if (source[i] === "{") {
        if (!scanBraceExpr()) return rollback();
        skipWs();
        continue;
      }
      if (!isIdStart(source[i])) return rollback();
      const [attrStart, aLine] = [i, curLine];
      const name = source.slice(attrStart, readWhile(source, i + 1, isJsxChar));
      adv(name);
      skipWs();
      if (source[i] !== "=") {
        attrs.push(mkAttr(name, "boolean", "", aLine));
        continue;
      }
      adv("=");
      skipWs();
      const q = source[i];
      if (q === '"' || q === "'") {
        const endQ = source.indexOf(q, i + 1);
        if (endQ < 0) return rollback();
        attrs.push(mkAttr(name, "string", source.slice(i + 1, endQ), aLine));
        adv(source.slice(i, endQ + 1), q + maskSpan(source, i + 1, endQ) + q);
      } else if (q === "{") {
        const exprStart = stripped.length + 1;
        if (!scanBraceExpr()) return rollback();
        const val = stripped.slice(exprStart, stripped.length - 1).trim();
        attrs.push(mkAttr(name, "expr", val, aLine));
      } else return rollback();
      skipWs();
    }
    return rollback();
  };

  const runUntil = (targetDepth) => {
    while (i < n && stack.length > targetDepth) {
      const top = stack[stack.length - 1];
      const ch = source[i];
      if (top.mode === "jsxText") {
        if (ch === "{") pushBrace();
        else if (ch === "<" && source[i + 1] === "/") {
          const end = readWhile(source, i + 2, isJsxChar);
          const gt = readWhile(source, end, (c) => /\s/.test(c));
          if (source[gt] === ">") {
            const closeName = source.slice(i + 2, end);
            adv(source.slice(i, gt + 1));
            const idx = stack.findLastIndex(
              (f) => f.mode === "jsxText" && f.tagName === closeName,
            );
            if (closeName === top.tagName) stack.pop();
            else if (idx >= targetDepth) stack.length = idx;
            setPrev(">");
          } else adv(ch, " ");
        } else if (!(ch === "<" && tryParseTag())) advMask(ch);
        continue;
      }
      if (top.mode === "tpl") {
        if (ch === "\\" && i + 1 < n) {
          adv(source.slice(i, i + 2), source[i + 1] === "\n" ? " \n" : "  ");
        } else if (ch === "`") {
          adv("`");
          stack.pop();
          setPrev("`");
        } else if (ch === "$" && source[i + 1] === "{") {
          adv("$");
          pushBrace();
        } else advMask(ch);
        continue;
      }
      if (skipComment()) continue;
      if (ch === "/" && isExprLead(prevSig, prevWord)) {
        const reEnd = scanRegexEnd(source, i);
        if (reEnd > i) {
          adv(source.slice(i, reEnd), "/" + maskSpan(source, i + 1, reEnd));
          setPrev("/");
          continue;
        }
      }
      if (ch === '"' || ch === "'") {
        let j = i + 1;
        while (j < n && source[j] !== "\n" && source[j] !== ch) {
          j += source[j] === "\\" && j + 1 < n ? 2 : 1;
        }
        const ok = j < n && source[j] === ch;
        adv(
          ok ? source.slice(i, j + 1) : ch,
          ok ? ch + maskSpan(source, i + 1, j) + ch : ch,
        );
        setPrev(ch);
      } else if (ch === "`") {
        adv("`");
        stack.push(mkFrame("tpl"));
      } else if (
        jsx &&
        ch === "<" &&
        isExprLead(prevSig, prevWord) &&
        tryParseTag()
      ) {
        continue;
      } else if (ch === "{") {
        top.braceDepth += 1;
        adv("{");
        setPrev("{");
      } else if (ch === "}") {
        adv("}");
        setPrev("}");
        if (top.braceDepth > 0 && --top.braceDepth === 0 && stack.length > 1) {
          stack.pop();
        }
      } else if (isIdStart(ch)) {
        const w = source.slice(i, readWhile(source, i + 1, isIdChar));
        adv(w);
        setPrev(w.at(-1), w);
      } else {
        adv(ch);
        if (!/\s/.test(ch)) setPrev(ch);
      }
    }
  };

  runUntil(0);
  return { stripped, masked, tags };
}

export const stripJsTsComments = (src, opts = {}) =>
  analyzeJsTsSource(src, { jsx: Boolean(opts.jsx) })[
    opts.maskLiterals ? "masked" : "stripped"
  ];
export const maskJsTsLiterals = (src, opts = {}) =>
  analyzeJsTsSource(src, { jsx: Boolean(opts.jsx) }).masked;
export const scanJsxOpeningTags = (src) =>
  analyzeJsTsSource(src, { jsx: true }).tags;

export function extractJsTsFunctionBody(source, fnName) {
  const { stripped, masked } = analyzeJsTsSource(source, { jsx: false });
  const esc = escapeRegex(fnName);
  const pats = [
    new RegExp(
      `\\b(?:export\\s+)?(?:async\\s+)?function\\s+${esc}\\s*(?:<[^>]*>)?\\s*\\(`,
    ),
    new RegExp(
      `\\b(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*(?::[^=]+)?=\\s*(?:async\\s*)?\\(`,
    ),
  ];
  for (let kind = 0; kind < 2; kind += 1) {
    const m = pats[kind].exec(masked);
    if (!m) continue;
    const pClose = findBalanced(masked, masked.indexOf("(", m.index), "(", ")");
    if (pClose < 0) continue;
    const [opens, closes] = kind ? ["([{<", ")]}>"] : ["(<", ")>"];
    let [cur, bodyOpen, d] = [pClose + 1, -1, 0];
    while (cur < masked.length) {
      const ch = masked[cur];
      const arrowGt = kind && ch === ">" && masked[cur - 1] === "=";
      if (opens.includes(ch)) d += 1;
      else if (closes.includes(ch) && d > 0 && !arrowGt) d -= 1;
      else if (kind && d === 0 && ch === "=" && masked[cur + 1] === ">") {
        cur = readWhile(masked, cur + 2, (c) => /\s/.test(c));
        bodyOpen = masked[cur] === "{" ? cur : -1;
        break;
      } else if (!kind && ch === "{" && d === 0) {
        const end = findBalanced(masked, cur, "{", "}");
        if (end < 0) break;
        const nx = masked[readWhile(masked, end + 1, (c) => /\s/.test(c))];
        if (nx && "{|&".includes(nx)) cur = end;
        else {
          bodyOpen = cur;
          break;
        }
      }
      cur += 1;
    }
    const bodyClose = findBalanced(masked, bodyOpen, "{", "}");
    if (bodyClose < 0) continue;
    const rawBody = stripped.slice(bodyOpen, bodyClose + 1);
    const liveRawBody = stripDeadFalseBranches(rawBody);
    return {
      rawBody,
      liveRawBody,
      liveCodeBody: maskJsTsLiterals(liveRawBody),
    };
  }
  return null;
}

/**
 * Structurally extracts live `finally { ... }` block bodies using balanced
 * brace scanning on comment-stripped, literal-masked, dead-branch-stripped code.
 */
export function extractFinallyBlocks(fnOrSource) {
  if (!fnOrSource) return [];
  const code =
    typeof fnOrSource === "string"
      ? maskJsTsLiterals(stripDeadFalseBranches(stripJsTsComments(fnOrSource)))
      : fnOrSource.liveCodeBody;
  if (!code) return [];
  const blocks = [];
  for (const m of code.matchAll(/\}\s*\bfinally\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    const close = findBalanced(code, open, "{", "}");
    if (close > open) blocks.push(code.slice(open + 1, close));
  }
  return blocks;
}

export function unquoteJsString(expr) {
  const s = unwrapOuterParens(expr);
  const q = s[0];
  if (s.length < 2 || (!`"'`.includes(q) && q !== "`") || s.at(-1) !== q) {
    return null;
  }
  const escMap = { n: "\n", r: "\r", t: "\t" };
  let out = "";
  for (let i = 1; i < s.length - 1; i += 1) {
    const ch = s[i];
    if (ch === q || (q === "`" && ch === "$" && s[i + 1] === "{")) return null;
    if (ch !== "\\") out += ch;
    else if (i + 1 >= s.length - 1) return null;
    else out += escMap[s[++i]] ?? s[i];
  }
  return out;
}

export function extractResultStringLiterals(expr) {
  const s = unwrapOuterParens(expr);
  if (!s) return { definite: null, candidates: [] };
  const direct = unquoteJsString(s);
  if (direct !== null) return { definite: direct, candidates: [direct] };
  const m = maskJsTsLiterals(s);
  let [d, qIdx, cIdx, td] = [0, -1, -1, 0];
  for (let i = 0; i < m.length; i += 1) {
    const ch = m[i];
    if ("([{".includes(ch)) d += 1;
    else if (")]}".includes(ch) && d > 0) d -= 1;
    else if (d === 0 && ch === "?" && m[i + 1] !== "?" && m[i + 1] !== ".") {
      if (qIdx < 0) qIdx = i;
      td += 1;
    } else if (d === 0 && ch === ":" && td > 0 && --td === 0 && qIdx >= 0) {
      cIdx = i;
      break;
    }
  }
  if (qIdx >= 0 && cIdx > qIdx) {
    const l = extractResultStringLiterals(s.slice(qIdx + 1, cIdx));
    const r = extractResultStringLiterals(s.slice(cIdx + 1));
    const def =
      l.definite !== null && l.definite === r.definite ? l.definite : null;
    return { definite: def, candidates: [...l.candidates, ...r.candidates] };
  }
  for (const op of ["??", "||"]) {
    const parts = splitTopLevelOp(s, op);
    if (parts.length > 1) {
      return {
        definite: null,
        candidates: parts.flatMap(
          (p) => extractResultStringLiterals(p).candidates,
        ),
      };
    }
  }
  return { definite: null, candidates: [] };
}

export function collectConstStringMap(stripped, masked) {
  const constRe =
    /\b(?:const|let|var)\s+([A-Za-z_$]\w*)\s*(?::[^=]+)?=\s*(?:"([^"\n]*)"|'([^'\n]*)'|`([^`\n$]*)`)/g;
  const constMap = new Map();
  for (const m of stripped.matchAll(constRe)) {
    if (masked[m.index] === stripped[m.index]) {
      constMap.set(m[1], m[2] ?? m[3] ?? m[4]);
    }
  }
  return constMap;
}

function readAssignRhs(stripped, masked, startIdx) {
  let i = readWhile(masked, startIdx, (c) => /\s/.test(c));
  const exprStart = i;
  let depth = 0;
  while (i < masked.length) {
    const ch = masked[i];
    if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) {
      if (depth === 0) break;
      depth -= 1;
    } else if (depth === 0 && (ch === ";" || ch === ",")) break;
    else if (depth === 0 && ch === "\n") {
      const soFar = stripped.slice(exprStart, i).trimEnd();
      const next = readWhile(masked, i + 1, (c) => /\s/.test(c));
      const nx = masked[next] ?? "";
      const contBefore = /(?:[?:=+(]|&&|\|\||\?\?)$/.test(soFar);
      const contAfter =
        nx === "?" ||
        nx === ":" ||
        (nx === "|" && masked[next + 1] === "|") ||
        (nx === "&" && masked[next + 1] === "&");
      if (soFar.length > 0 && !contBefore && !contAfter) break;
    }
    i += 1;
  }
  return stripped.slice(exprStart, i).trim();
}

/**
 * Finds both dot (`dataset.voiceRisk = <expr>`) and bracket
 * (`dataset["voiceRisk"] = <expr>`, `dataset['voiceRisk'] = ...`,
 * ``dataset[`voiceRisk`] = ...``) assignments to `voiceRisk`.
 */
export function scanDatasetVoiceRiskWrites(stripped, masked) {
  const constMap = collectConstStringMap(stripped, masked);
  const results = [];
  for (const m of masked.matchAll(/\bdataset\s*(?:\.\s*voiceRisk\b|\[)/g)) {
    let afterLhs = m.index + m[0].length;
    if (m[0].endsWith("[")) {
      const open = afterLhs - 1;
      const close = findBalanced(masked, open, "[", "]");
      if (close < 0) continue;
      const keyExpr = stripped.slice(open + 1, close).trim();
      const keyVal =
        unquoteJsString(keyExpr) ??
        (/^[A-Za-z_$]\w*$/.test(keyExpr)
          ? (constMap.get(keyExpr) ?? null)
          : null);
      if (keyVal !== "voiceRisk") continue;
      afterLhs = close + 1;
    }
    let eqIdx = readWhile(masked, afterLhs, (c) => /\s/.test(c));
    if (
      (masked[eqIdx] === "?" && masked[eqIdx + 1] === "?") ||
      (masked[eqIdx] === "|" && masked[eqIdx + 1] === "|") ||
      (masked[eqIdx] === "&" && masked[eqIdx + 1] === "&")
    ) {
      eqIdx += 2;
    }
    if (
      masked[eqIdx] !== "=" ||
      masked[eqIdx + 1] === "=" ||
      masked[eqIdx + 1] === ">"
    ) {
      continue;
    }
    const expr = readAssignRhs(stripped, masked, eqIdx + 1);
    if (expr) results.push({ index: m.index, expr });
  }
  return results;
}

/**
 * Classifies whether a Web Storage key name represents an auth/credential/
 * secret/token value, while allowing benign LLM/UI token metric keys such as
 * `tokenCount`, `token_count`, `maxTokens`, `tokenBudget`, `promptTokens`,
 * and `outputTokens`.
 */
export function isSensitiveStorageKey(candidate) {
  if (!candidate || typeof candidate !== "string") return false;
  const snake = candidate
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
  const segs = snake.split(/[^a-z0-9]+/).filter(Boolean);
  if (segs.length === 0) return false;
  if (NON_TOKEN_SENSITIVE_RE.test(snake)) return true;
  if (AUTH_QUALIFIED_TOKEN_RE.test(snake)) return true;
  if (segs.includes("token")) {
    return !segs.some((seg) => BENIGN_TOKEN_METRIC_SEGS.has(seg));
  }
  return false;
}

export function extractKeyParts(expr, constMap) {
  const s = unwrapOuterParens(expr);
  if (!s) return [];
  const direct = unquoteJsString(s);
  if (direct !== null) return [direct];
  if (s.startsWith("`") && s.endsWith("`")) {
    let text = "";
    for (let i = 1; i < s.length - 1; i += 1) {
      if (s[i] === "\\" && i + 1 < s.length - 1) text += s[++i];
      else if (s[i] === "$" && s[i + 1] === "{") {
        const end = findBalanced(s, i + 1, "{", "}");
        const inner = end > i + 2 ? s.slice(i + 2, end).trim() : "";
        text += constMap.get(inner) ?? "_";
        i = end < 0 ? s.length : end;
      } else text += s[i];
    }
    return text ? [text] : [];
  }
  if (/^[A-Za-z_$]\w*$/.test(s)) {
    return constMap.has(s) ? [constMap.get(s), s] : [s];
  }
  const litRe =
    /"([^"\n\\]*(?:\\.[^"\n\\]*)*)"|'([^'\n\\]*(?:\\.[^'\n\\]*)*)'/g;
  return [...s.matchAll(litRe)].map((m) => m[1] ?? m[2]);
}

export function walkFiles(repoRoot, relDir, excludedDirs, pred) {
  const absDir = path.join(repoRoot, relDir);
  if (!fs.existsSync(absDir)) return [];
  const results = [];
  for (const stack = [absDir]; stack.length; ) {
    const dir = stack.pop();
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory() && !excludedDirs.has(e.name)) stack.push(abs);
      else if (e.isFile() && pred(e.name, abs)) {
        const relPath = path.relative(repoRoot, abs).split(path.sep).join("/");
        results.push({ absPath: abs, relPath });
      }
    }
  }
  return results.sort((a, b) => a.relPath.localeCompare(b.relPath));
}
