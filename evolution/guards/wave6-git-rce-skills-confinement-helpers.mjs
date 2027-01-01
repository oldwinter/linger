// Pure Node.js O(N) static-analysis helpers for Guard 72 (shared + JS/TS).
// Covers POSIX shell-command tokenization, strict constant-false dead-branch
// stripping (JS/TS + Go), and JS/TS Git spawn detection (direct, member,
// bracket, object/array-wrapped, spread args, template/indirect bindings).
// Built-ins only; English-only ASCII source.

import {
  escapeRegex,
  splitTopLevelOp,
  unwrapOuterParens,
} from "./wave4-static-analysis-helpers.mjs";
import { maskGoLiterals } from "./wave6-post1846-dsh-hub-clitools-ratchet.mjs";
import {
  analyzeJsTsSource,
  findBalanced,
  lineAt,
  maskJsTsLiterals,
  readWhile,
  unquoteJsString,
} from "./wave6-web-voice-logout-glossary-helpers.mjs";

export const MAX_CANDS = 16;
const SHELLS = new Set(
  "sh sh.exe bash bash.exe zsh zsh.exe dash fish ash ksh cmd cmd.exe powershell powershell.exe pwsh pwsh.exe".split(
    " ",
  ),
);
const SUBPROCS = new Set(
  "execFile execFileSync spawn spawnSync exec execSync".split(" "),
);
const SHELL_EXEC = new Set(["exec", "execSync"]);
const SH_PREFIXES = new Set(
  "exec command builtin env time ! sudo nohup nice".split(" "),
);

const normBase = (raw) => {
  const s = String(raw ?? "")
    .trim()
    .replace(/^["']|["']$/g, "")
    .replaceAll("\\", "/");
  return s ? s.slice(s.lastIndexOf("/") + 1).toLowerCase() : "";
};
export const isGitBinaryName = (c) =>
  typeof c === "string" && /^git(?:\.exe)?$/.test(normBase(c));
export const isShellBinaryName = (c) =>
  typeof c === "string" && SHELLS.has(normBase(c));

// Quote-aware POSIX shell command detector:
// - Single quotes '...' suppress $(...) and `...` (no false positive on '$(git)').
// - Double quotes "..." only execute unescaped $(...) and `...`, never plain '(git)'.
// - Unquoted command positions follow ^, ;, |, &, \n, (, env assignments, and
//   wrapper prefixes (exec/env/command/sudo/...).
export function isGitShellCommand(cmd, depth = 0) {
  if (typeof cmd !== "string" || !cmd.trim() || depth > 4) return false;
  let [i, atCmd, word, hasWord] = [0, true, "", false];
  const flush = () => {
    if (!hasWord) return false;
    const w = word;
    [word, hasWord] = ["", false];
    if (!atCmd || /^[A-Za-z_]\w*=/.test(w) || SH_PREFIXES.has(w.toLowerCase()))
      return false;
    if (isGitBinaryName(w)) return true;
    atCmd = false;
    return false;
  };
  const scanSubst = (start) => {
    let [p, par, sq, dq] = [start, 1, false, false];
    while (p < cmd.length && par > 0) {
      const c = cmd[p];
      if (sq) {
        if (c === "'") sq = false;
      } else if (c === "\\" && p + 1 < cmd.length) {
        p += 1;
      } else if (dq) {
        if (c === '"') dq = false;
        else if (c === "$" && cmd[p + 1] === "(") {
          par += 1;
          p += 1;
        }
      } else if (c === "'") sq = true;
      else if (c === '"') dq = true;
      else if (c === "(") par += 1;
      else if (c === ")") par -= 1;
      p += 1;
    }
    return {
      next: p,
      hit: isGitShellCommand(
        cmd.slice(start, par === 0 ? p - 1 : p),
        depth + 1,
      ),
    };
  };
  const scanTick = (start) => {
    for (let p = start; p < cmd.length; p += 1) {
      if (cmd[p] === "\\" && p + 1 < cmd.length) p += 1;
      else if (cmd[p] === "`") {
        return {
          next: p + 1,
          hit: isGitShellCommand(cmd.slice(start, p), depth + 1),
        };
      }
    }
    return { next: cmd.length, hit: false };
  };
  const runSub = (fn, start) => {
    const r = fn(start);
    i = r.next;
    return r.hit;
  };
  while (i < cmd.length) {
    const ch = cmd[i];
    if (ch === "'") {
      hasWord = true;
      const close = cmd.indexOf("'", i + 1);
      word += close < 0 ? cmd.slice(i + 1) : cmd.slice(i + 1, close);
      i = close < 0 ? cmd.length : close + 1;
    } else if (ch === '"') {
      hasWord = true;
      i += 1;
      while (i < cmd.length && cmd[i] !== '"') {
        if (cmd[i] === "\\" && i + 1 < cmd.length) {
          word += cmd[i + 1];
          i += 2;
        } else if (cmd[i] === "$" && cmd[i + 1] === "(") {
          if (runSub(scanSubst, i + 2)) return true;
        } else if (cmd[i] === "`") {
          if (runSub(scanTick, i + 1)) return true;
        } else {
          word += cmd[i];
          i += 1;
        }
      }
      if (cmd[i] === '"') i += 1;
    } else if (ch === "\\" && i + 1 < cmd.length) {
      hasWord = true;
      word += cmd[i + 1];
      i += 2;
    } else if (ch === "$" && cmd[i + 1] === "(") {
      hasWord = true;
      if (runSub(scanSubst, i + 2)) return true;
    } else if (ch === "`") {
      hasWord = true;
      if (runSub(scanTick, i + 1)) return true;
    } else if (/\s/.test(ch)) {
      if (flush()) return true;
      if (ch === "\n") atCmd = true;
      i += 1;
    } else if (";|&()".includes(ch)) {
      if (flush()) return true;
      if (ch !== ")") atCmd = true;
      i += 1;
    } else {
      hasWord = true;
      word += ch;
      i += 1;
    }
  }
  return flush();
}

export function expandConcat(parts, resolvePart) {
  let acc = [""];
  for (const p of parts) {
    const cs = resolvePart(p);
    if (!cs.length) return [];
    const next = [];
    for (const a of acc) {
      for (const c of cs) if (next.length < MAX_CANDS) next.push(a + c);
    }
    acc = next;
  }
  return [...new Set(acc)];
}

export function resolveJoinTail(s, joinRe, maskFn, resolvePart) {
  const m = joinRe.exec(s);
  const o = m ? m[0].length - 1 : -1;
  const c = o >= 0 ? findBalanced(maskFn(s), o, "(", ")") : -1;
  const last =
    c === s.length - 1 ? splitTopLevelOp(s.slice(o + 1, c), ",").at(-1) : null;
  return last
    ? resolvePart(last).map((t) => `/${t.replace(/^[/\\]+/, "")}`)
    : null;
}

export function propagateBindings(assigns, resolveFn, seed = null) {
  const map = new Map();
  if (seed) for (const [k, s] of seed.entries()) map.set(k, new Set(s));
  for (let pass = 0; pass < 4; pass += 1) {
    let ch = false;
    for (const [k, rhs] of assigns) {
      for (const v of resolveFn(rhs, map)) {
        if (!k || typeof v !== "string") continue;
        let set = map.get(k);
        if (!set) map.set(k, (set = new Set()));
        if (set.size < MAX_CANDS && !set.has(v)) {
          set.add(v);
          ch = true;
        }
      }
    }
    if (!ch) break;
  }
  return map;
}

export const readArgs = (stripped, masked, open) => {
  const c = findBalanced(masked, open, "(", ")");
  return c < 0 ? null : splitTopLevelOp(stripped.slice(open + 1, c), ",");
};

export function hasGuardedReturnBefore(liveCode, ifRe, limitIdx) {
  for (const m of liveCode.matchAll(ifRe)) {
    if (m.index >= limitIdx) break;
    const end = m.index + m[0].length;
    const start =
      liveCode[end - 1] === "{"
        ? end - 1
        : readWhile(liveCode, end, (c) => /\s/.test(c));
    if (start >= limitIdx) continue;
    if (liveCode[start] === "{") {
      const close = findBalanced(liveCode, start, "{", "}");
      if (close < 0 || close > limitIdx) continue;
      if (/\breturn\b/.test(liveCode.slice(start + 1, close))) return m.index;
    } else if (/^return\b/.test(liveCode.slice(start, limitIdx))) {
      return m.index;
    }
  }
  return -1;
}

// --- Strict constant-false dead-branch stripper (JS/TS and Go) ---

const blankKeepNewlines = (text) => text.replace(/[^\n]/g, " ");

const JS_FALSY = new Set(
  "0 null undefined NaN \"\" '' `` Boolean(false) Boolean(0)".split(" "),
);

function evalConstBool(expr, falseIds, trueIds, lang, depth = 0) {
  const s = expr && depth <= 6 ? unwrapOuterParens(expr) : "";
  if (!s) return null;
  for (const [op, shortVal] of [
    ["&&", false],
    ["||", true],
  ]) {
    const ps = splitTopLevelOp(s, op);
    if (ps.length > 1) {
      const vs = ps.map((p) =>
        evalConstBool(p, falseIds, trueIds, lang, depth + 1),
      );
      return vs.includes(shortVal)
        ? shortVal
        : vs.every((v) => v === !shortVal)
          ? !shortVal
          : null;
    }
  }
  if (s.startsWith("!") && !s.startsWith("!=")) {
    const v = evalConstBool(s.slice(1), falseIds, trueIds, lang, depth + 1);
    return v === null ? null : !v;
  }
  if (s === "false" || (lang === "js" && JS_FALSY.has(s))) return false;
  if (s === "true" || (lang === "js" && (s === "1" || s === "Boolean(true)")))
    return true;
  return /^[A-Za-z_$]\w*$/.test(s)
    ? falseIds.has(s)
      ? false
      : trueIds.has(s)
        ? true
        : null
    : null;
}

function collectConstBoolIds(code, masked, lang) {
  const decls = [];
  const wTail =
    lang === "js"
      ? `(?:\\+\\+|--|(?:[+\\-*/%&|^]|&&|\\|\\||\\?\\?)?=(?!=|>))`
      : `(?:\\+\\+|--|[+\\-*/%&|^]?=(?!=))`;
  const hasLaterWrite = (id, after) =>
    new RegExp(
      `(?<![.\\w${lang === "js" ? "$" : ""}])${escapeRegex(id)}\\s*${wTail}`,
    ).test(masked.slice(after));
  const re =
    lang === "js"
      ? /\b(const|let|var)\s+([A-Za-z_$]\w*)\s*(?::[^=\n;]+)?=\s*([^;\n{}]+)/g
      : /(?:^|[;{\n])[ \t]*(?:(const|var)\s+)?([A-Za-z_]\w*)(?:\s+bool)?\s*(?::=|=(?!=))\s*([^;\n{}]+)/g;
  for (const m of code.matchAll(re)) {
    if (masked[m.index + m[0].indexOf(m[2])] !== m[2][0]) continue;
    if (m[1] === "const" || !hasLaterWrite(m[2], m.index + m[0].length)) {
      decls.push([m[2], m[3].trim()]);
    }
  }
  const [falseIds, trueIds] = [new Set(), new Set()];
  for (let pass = 0; pass < 3; pass += 1) {
    let ch = false;
    for (const [id, rhs] of decls) {
      const v = evalConstBool(rhs, falseIds, trueIds, lang);
      if (v === false && !falseIds.has(id)) {
        falseIds.add(id);
        ch = true;
      } else if (v === true && !trueIds.has(id)) {
        trueIds.add(id);
        ch = true;
      }
    }
    if (!ch) break;
  }
  return { falseIds, trueIds };
}

export function stripDeadFalseBranchesStrict(code, lang = "js") {
  let out = code;
  const maskFn = lang === "go" ? maskGoLiterals : maskJsTsLiterals;
  for (let round = 0; round < 6; round += 1) {
    const masked = maskFn(out);
    const { falseIds, trueIds } = collectConstBoolIds(out, masked, lang);
    let [changed, next, cursor] = [false, "", 0];
    for (const m of masked.matchAll(
      lang === "go" ? /\bif\s+/g : /\bif\s*\(/g,
    )) {
      if (
        m.index < cursor ||
        masked
          .slice(Math.max(0, m.index - 8), m.index)
          .trimEnd()
          .endsWith(".")
      ) {
        continue;
      }
      let condRaw;
      let bodyStart = -1;
      if (lang === "js") {
        const pOpen = m.index + m[0].length - 1;
        const pClose = findBalanced(masked, pOpen, "(", ")");
        if (pClose < 0) continue;
        condRaw = out.slice(pOpen + 1, pClose).trim();
        bodyStart = readWhile(masked, pClose + 1, (c) => /\s/.test(c));
      } else {
        let [p, d, semi] = [m.index + m[0].length, 0, -1];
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
        condRaw = out
          .slice(semi >= 0 ? semi + 1 : m.index + m[0].length, bodyStart)
          .trim();
      }
      if (evalConstBool(condRaw, falseIds, trueIds, lang) !== false) continue;
      let bodyEnd =
        masked[bodyStart] === "{"
          ? findBalanced(masked, bodyStart, "{", "}")
          : -1;
      if (bodyEnd < 0 && lang === "js") {
        for (let p = bodyStart, d = 0; p < masked.length; p += 1) {
          const c = masked[p];
          if (c === "(" || c === "[" || c === "{") d += 1;
          else if ((c === ")" || c === "]" || c === "}") && d > 0) d -= 1;
          else if (d === 0 && (c === ";" || c === "\n")) {
            bodyEnd = p;
            break;
          }
        }
      }
      if (bodyEnd < 0) continue;
      let blankUntil = bodyEnd + 1;
      const after = readWhile(masked, blankUntil, (c) => /\s/.test(c));
      if (/^else\b/.test(masked.slice(after))) blankUntil = after + 4;
      next +=
        out.slice(cursor, m.index) +
        blankKeepNewlines(out.slice(m.index, blankUntil));
      cursor = blankUntil;
      changed = true;
    }
    if (!changed) break;
    out = next + out.slice(cursor);
  }
  return out;
}

// --- JS / TS string resolution, callable extraction & Git spawn scanner ---

function stripTsPostfix(raw) {
  let s = unwrapOuterParens(raw);
  while (s) {
    const u = unwrapOuterParens(s);
    if (u !== s) s = u;
    else if (s.endsWith("!")) s = s.slice(0, -1).trim();
    else {
      const am = /\s+(?:as|satisfies)\s+[^)]*$/.exec(maskJsTsLiterals(s));
      if (am && am.index > 0) s = s.slice(0, am.index).trim();
      else break;
    }
  }
  return s;
}

function splitTernary(s) {
  const m = maskJsTsLiterals(s);
  let [d, q, td] = [0, -1, 0];
  for (let i = 0; i < m.length; i += 1) {
    const ch = m[i];
    if (ch === "(" || ch === "[" || ch === "{") d += 1;
    else if ((ch === ")" || ch === "]" || ch === "}") && d > 0) d -= 1;
    else if (d === 0 && ch === "?" && m[i + 1] !== "?" && m[i + 1] !== ".") {
      if (q < 0) q = i;
      td += 1;
    } else if (d === 0 && ch === ":" && td > 0 && --td === 0 && q >= 0) {
      return [s.slice(q + 1, i), s.slice(i + 1)];
    }
  }
  return null;
}

function resolveJsTpl(tpl, bindings) {
  const out = [];
  const go = (idx, acc) => {
    if (out.length >= MAX_CANDS) return;
    if (idx >= tpl.length - 1) return void out.push(acc);
    if (tpl[idx] === "\\" && idx + 1 < tpl.length - 1) {
      const e = tpl[idx + 1];
      return go(idx + 2, acc + ({ n: "\n", r: "\r", t: "\t" }[e] ?? e));
    }
    if (tpl[idx] === "$" && tpl[idx + 1] === "{") {
      const c = findBalanced(maskJsTsLiterals(tpl), idx + 1, "{", "}");
      if (c < 0) return;
      const vs = resolveJsStringCandidates(
        tpl.slice(idx + 2, c).trim(),
        bindings,
        2,
      );
      if (!vs.length) return go(c + 1, `${acc} `);
      for (const v of vs.slice(0, 4)) go(c + 1, acc + v);
      return;
    }
    go(idx + 1, acc + tpl[idx]);
  };
  go(1, "");
  return [...new Set(out)];
}

export function resolveJsStringCandidates(expr, bindings, depth = 0) {
  if (!expr || depth > 5) return [];
  const s = stripTsPostfix(expr);
  if (!s) return [];
  const direct = unquoteJsString(s);
  if (direct !== null) return [direct];
  if (s.startsWith("`") && s.endsWith("`") && s.length >= 2) {
    return resolveJsTpl(s, bindings);
  }
  if (/^[A-Za-z_$]\w*$/.test(s)) return [...(bindings.get(s) ?? [])];
  const rec = (p) => resolveJsStringCandidates(p, bindings, depth + 1);
  const tern = splitTernary(s);
  if (tern) return [...new Set(tern.flatMap(rec))].slice(0, MAX_CANDS);
  for (const op of ["??", "||"]) {
    const ps = splitTopLevelOp(s, op);
    if (ps.length > 1) return [...new Set(ps.flatMap(rec))].slice(0, MAX_CANDS);
  }
  const plus = splitTopLevelOp(s, "+");
  if (plus.length > 1) return expandConcat(plus, rec);
  const jRe = /^(?:path(?:\.(?:posix|win32))?\s*\.\s*(?:join|resolve))\s*\(/;
  return resolveJoinTail(s, jRe, maskJsTsLiterals, rec) ?? [];
}

function readJsRhs(stripped, masked, startIdx) {
  let i = readWhile(masked, startIdx, (c) => /\s/.test(c));
  const start = i;
  for (let d = 0; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === "(" || ch === "[" || ch === "{") d += 1;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (d === 0) break;
      d -= 1;
    } else if (d === 0 && (ch === ";" || ch === "," || ch === "\n")) break;
  }
  return stripped.slice(start, i).trim();
}

const mkFn = (kind, boundArgs = []) => ({ kind, boundArgs });
const putNested = (map, k, sub, v) =>
  k && sub !== null && sub !== undefined && sub !== "" && v
    ? (map.get(k) ?? map.set(k, new Map()).get(k)).set(String(sub), v)
    : null;

function findOpenBack(masked, closeIdx, openCh, closeCh) {
  for (let i = closeIdx, d = 0; i >= 0; i -= 1) {
    if (masked[i] === closeCh) d += 1;
    else if (masked[i] === openCh && --d === 0) return i;
  }
  return -1;
}

function readJsTargetBack(stripped, masked, endIdx) {
  let i = endIdx - 1;
  while (i >= 0 && /\s/.test(masked[i])) i -= 1;
  while (i >= 0) {
    const ch = masked[i];
    if (ch === ")" || ch === "]") {
      const o = findOpenBack(masked, i, ch === ")" ? "(" : "[", ch);
      if (o < 0) break;
      i = o - 1;
    } else if (/[A-Za-z0-9_$.?]/.test(ch)) i -= 1;
    else break;
  }
  return { start: i + 1, expr: stripped.slice(i + 1, endIdx).trim() };
}

function collectJsCpState(stripped, masked) {
  const cpNs = new Set(["cp", "childProcess", "child_process"]);
  const [fnSpecs, arrMap, objProps, arrFns, assigns, propAssigns] = [
    new Map(),
    new Map(),
    new Map(),
    new Map(),
    [],
    [],
  ];
  const addSpecs = (raw, sep, targetMap) => {
    for (const part of raw.split(",")) {
      const s = part
        .replace(/^\s*type\s+/, "")
        .split("=")[0]
        .trim();
      if (!s) continue;
      const [imp, loc] = s.split(sep).map((p) => p.trim());
      const sp = targetMap
        ? targetMap.get(imp)
        : SUBPROCS.has(imp)
          ? mkFn(imp)
          : null;
      if (sp) fnSpecs.set(loc || imp, sp);
    }
  };
  const live = (m) => masked[m.index] === stripped[m.index];
  for (const [re, sep] of [
    [
      /\bimport\s+(?:\*\s+as\s+([A-Za-z_$]\w*)|([A-Za-z_$]\w*)|\{([^}]+)\})\s+from\s+["'](?:node:)?child_process["']/g,
      /\s+as\s+/,
    ],
    [
      /\b(?:const|let|var)\s+(?:([A-Za-z_$]\w*)|()\{([^}]+)\})\s*(?::[^=]+)?=\s*(?:await\s+)?(?:require|import)\s*\(\s*["'](?:node:)?child_process["']\s*\)/g,
      ":",
    ],
  ]) {
    for (const m of stripped.matchAll(re)) {
      if (!live(m)) continue;
      if (m[3]) addSpecs(m[3], sep, null);
      else cpNs.add(m[1] ?? m[2]);
    }
  }
  for (const re of [
    /\b(?:const|let|var)\s+([A-Za-z_$]\w*)\s*(?::[^=\n;]+)?=\s*(?!=|>)/g,
    /(?:^|[;{}\n])\s*([A-Za-z_$]\w*)\s*=\s*(?!=|>)/g,
  ]) {
    for (const m of masked.matchAll(re)) {
      const rhs = readJsRhs(stripped, masked, m.index + m[0].length);
      if (rhs) assigns.push([m[1], rhs]);
    }
  }
  for (const m of masked.matchAll(
    /(?:^|[;{}\n])\s*([A-Za-z_$]\w*)\s*(?:\.\s*([A-Za-z_$]\w*)|\[\s*([^\]]+)\s*\])\s*=\s*(?!=|>)/g,
  )) {
    const rhs = readJsRhs(stripped, masked, m.index + m[0].length);
    if (rhs) propAssigns.push([m[1], m[2] ?? null, m[3] ?? null, rhs]);
  }
  const bindings = propagateBindings(assigns, resolveJsStringCandidates);
  for (const [name, rhs] of assigns) {
    const clean = stripTsPostfix(rhs);
    if (clean.startsWith("[") && clean.endsWith("]")) arrMap.set(name, clean);
  }
  const resolveFnSpec = (rawExpr, depth = 0) => {
    const s = depth <= 5 ? stripTsPostfix(rawExpr) : "";
    if (!s) return null;
    if (SUBPROCS.has(s)) return mkFn(s);
    if (fnSpecs.has(s)) return fnSpecs.get(s);
    const pr = /^(?:[A-Za-z_$]\w*\s*\.\s*)?promisify\s*\(([\s\S]+)\)$/.exec(s);
    if (pr) return resolveFnSpec(pr[1], depth + 1);
    const reqM =
      /^require\s*\(\s*["'](?:node:)?child_process["']\s*\)\s*(?:\.\s*([A-Za-z_$]\w*)|\[\s*([\s\S]+?)\s*\])$/.exec(
        s,
      );
    if (reqM) {
      const p = reqM[1]
        ? SUBPROCS.has(reqM[1])
          ? reqM[1]
          : null
        : resolveJsStringCandidates(reqM[2], bindings).find((c) =>
            SUBPROCS.has(c),
          );
      if (p) return mkFn(p);
    }
    if (s.endsWith(")")) {
      const ms = maskJsTsLiterals(s);
      const open = findOpenBack(ms, ms.length - 1, "(", ")");
      const before = open > 0 ? ms.slice(0, open).trimEnd() : "";
      let target = null;
      if (/\.\s*bind$/.test(before)) {
        target = s.slice(0, before.replace(/\.\s*bind$/, "").length).trim();
      } else if (before.endsWith("]")) {
        const bOpen = findOpenBack(before, before.length - 1, "[", "]");
        if (
          bOpen > 0 &&
          resolveJsStringCandidates(
            s.slice(bOpen + 1, before.length - 1),
            bindings,
          ).includes("bind")
        ) {
          target = s.slice(0, bOpen).trim();
        }
      }
      const base = target ? resolveFnSpec(target, depth + 1) : null;
      if (base) {
        const rawBind = splitTopLevelOp(s.slice(open + 1, -1), ",");
        return mkFn(base.kind, [
          ...base.boundArgs,
          ...expandJsCallArgs(rawBind, arrMap).slice(1),
        ]);
      }
    }
    const dot = /^([A-Za-z_$]\w*)\s*\.\s*([A-Za-z_$]\w*)$/.exec(s);
    if (dot) {
      return (
        objProps.get(dot[1])?.get(dot[2]) ??
        (SUBPROCS.has(dot[2]) && (dot[2] !== "exec" || cpNs.has(dot[1]))
          ? mkFn(dot[2])
          : null)
      );
    }
    const br = /^([A-Za-z_$]\w*)\s*\[\s*([\s\S]+?)\s*\]$/.exec(s);
    if (br) {
      const idx = br[2].trim();
      if (/^\d+$/.test(idx) && arrFns.get(br[1])?.has(idx)) {
        return arrFns.get(br[1]).get(idx);
      }
      for (const c of resolveJsStringCandidates(idx, bindings)) {
        const hit =
          objProps.get(br[1])?.get(c) ??
          (SUBPROCS.has(c) && (c !== "exec" || cpNs.has(br[1]))
            ? mkFn(c)
            : null);
        if (hit) return hit;
      }
    }
    return null;
  };
  for (let p = 0; p < 3; p += 1) {
    for (const [n, rhs] of assigns) {
      const clean = stripTsPostfix(rhs);
      const sp = resolveFnSpec(clean);
      if (sp) fnSpecs.set(n, sp);
      if (/^[A-Za-z_$]\w*$/.test(clean) && objProps.has(clean)) {
        for (const [pr, pk] of objProps.get(clean).entries())
          putNested(objProps, n, pr, pk);
      }
      if (clean.startsWith("{") && clean.endsWith("}")) {
        for (const entry of splitTopLevelOp(clean.slice(1, -1), ",")) {
          const e = entry.trim();
          if (!e) continue;
          const col = maskJsTsLiterals(e).indexOf(":");
          if (col < 0) {
            const ek = resolveFnSpec(e);
            if (ek && /^[A-Za-z_$]\w*$/.test(e)) putNested(objProps, n, e, ek);
          } else {
            const rk = e.slice(0, col).trim();
            const vs = resolveFnSpec(e.slice(col + 1).trim());
            if (!vs) continue;
            if (/^[A-Za-z_$]\w*$/.test(rk)) putNested(objProps, n, rk, vs);
            else {
              const ke =
                rk.startsWith("[") && rk.endsWith("]") ? rk.slice(1, -1) : rk;
              for (const ck of resolveJsStringCandidates(ke, bindings))
                putNested(objProps, n, ck, vs);
            }
          }
        }
      }
      if (clean.startsWith("[") && clean.endsWith("]")) {
        splitTopLevelOp(clean.slice(1, -1), ",").forEach((item, idx) => {
          const ik = resolveFnSpec(item.trim());
          if (ik) putNested(arrFns, n, idx, ik);
        });
      }
    }
    for (const [obj, dp, bp, rhs] of propAssigns) {
      const sp = resolveFnSpec(rhs);
      if (!sp) continue;
      if (dp) putNested(objProps, obj, dp, sp);
      else if (bp) {
        const t = bp.trim();
        if (/^\d+$/.test(t)) putNested(arrFns, obj, t, sp);
        for (const ck of resolveJsStringCandidates(t, bindings))
          putNested(objProps, obj, ck, sp);
      }
    }
    for (const m of stripped.matchAll(
      /\b(?:const|let|var)\s*\{([^}]+)\}\s*=\s*([A-Za-z_$]\w*)\b/g,
    )) {
      if (live(m) && objProps.has(m[2]))
        addSpecs(m[1], ":", objProps.get(m[2]));
    }
    for (const m of stripped.matchAll(
      /\b(?:const|let|var)\s*\[([^\]]+)\]\s*=\s*([A-Za-z_$]\w*)\b/g,
    )) {
      if (!live(m) || !arrFns.has(m[2])) continue;
      const am = arrFns.get(m[2]);
      m[1].split(",").forEach((part, idx) => {
        const id = part.split("=")[0].trim();
        if (/^[A-Za-z_$]\w*$/.test(id) && am.has(String(idx)))
          fnSpecs.set(id, am.get(String(idx)));
      });
    }
  }
  return { cpNs, fnSpecs, objProps, arrFns, bindings, arrMap, resolveFnSpec };
}

function jsArrayItems(expr, arrMap, depth = 0) {
  if (!expr || depth > 4) return null;
  const s = stripTsPostfix(expr);
  const src = /^[A-Za-z_$]\w*$/.test(s) && arrMap.has(s) ? arrMap.get(s) : s;
  if (!src.startsWith("[")) return null;
  const c = findBalanced(maskJsTsLiterals(src), 0, "[", "]");
  if (c < 0) return null;
  return expandJsCallArgs(
    splitTopLevelOp(src.slice(1, c), ","),
    arrMap,
    depth + 1,
  );
}

function expandJsCallArgs(rawArgs, arrMap, depth = 0) {
  if (!rawArgs || depth > 4) return rawArgs ?? [];
  const out = [];
  for (const raw of rawArgs) {
    const t = raw.trim();
    if (t.startsWith("...")) {
      const expanded = jsArrayItems(t.slice(3).trim(), arrMap, depth + 1);
      if (expanded) out.push(...expanded);
      else out.push(t);
    } else out.push(t);
  }
  return out;
}

function matchBracket(stripped, masked, bOpen, objName, state) {
  const bClose = findBalanced(masked, bOpen, "[", "]");
  const after =
    bClose < 0 ? -1 : readWhile(masked, bClose + 1, (c) => /\s/.test(c));
  if (after < 0 || masked[after] !== "(") return null;
  const keyExpr = stripped.slice(bOpen + 1, bClose).trim();
  const idx = keyExpr.trim();
  if (/^\d+$/.test(idx) && state.arrFns.get(objName)?.has(idx)) {
    return { spec: state.arrFns.get(objName).get(idx), keyExpr, open: after };
  }
  for (const c of resolveJsStringCandidates(keyExpr, state.bindings)) {
    if (state.objProps.get(objName)?.has(c)) {
      return { spec: state.objProps.get(objName).get(c), keyExpr, open: after };
    }
    if (SUBPROCS.has(c)) return { spec: mkFn(c), keyExpr, open: after };
  }
  return null;
}

export function scanJsTsGitSpawns(rawSource, { jsx = false } = {}) {
  const { stripped, masked } = analyzeJsTsSource(rawSource, { jsx });
  const state = collectJsCpState(stripped, masked);
  const { cpNs, fnSpecs, objProps, bindings, arrMap, resolveFnSpec } = state;
  const hits = [];
  const seen = new Set();
  const checkGit = (kind, callee, a0, a1, open, idx, args) => {
    if (!a0 || seen.has(open)) return;
    const cs = resolveJsStringCandidates(a0, bindings);
    const ok = SHELL_EXEC.has(kind)
      ? cs.some((v) => isGitShellCommand(v))
      : cs.some(isGitBinaryName) ||
        (cs.some(isShellBinaryName) &&
          Boolean(a1) &&
          (jsArrayItems(a1, arrMap) ?? []).some((el) =>
            resolveJsStringCandidates(el, bindings).some((v) =>
              isGitShellCommand(v),
            ),
          ));
    if (!ok) return;
    seen.add(open);
    hits.push({
      line: lineAt(rawSource, idx),
      kind,
      callee,
      arg0Raw: a0,
      arg1Raw: a1,
      args,
      matchIndex: idx,
    });
  };
  const inspect = (spec, callee, open, idx) => {
    const args = [
      ...spec.boundArgs,
      ...expandJsCallArgs(readArgs(stripped, masked, open), arrMap),
    ];
    if (args.length)
      checkGit(spec.kind, callee, args[0], args[1] ?? "", open, idx, args);
  };
  const sub = "execFile|execFileSync|spawn|spawnSync|exec|execSync";
  const pat = [...new Set([...SUBPROCS, ...fnSpecs.keys()])]
    .map(escapeRegex)
    .join("|");
  for (const m of masked.matchAll(new RegExp(`\\b(${pat})\\s*\\(`, "g"))) {
    const prev = masked.slice(Math.max(0, m.index - 32), m.index).trimEnd();
    if (!/(?:\.|function|class|interface|type)$/.test(prev)) {
      inspect(
        fnSpecs.get(m[1]) ?? mkFn(m[1]),
        m[1],
        m.index + m[0].length - 1,
        m.index,
      );
    }
  }
  for (const m of masked.matchAll(
    /\b([A-Za-z_$]\w*)\s*\??\.\s*([A-Za-z_$]\w*)\s*\(/g,
  )) {
    const sp =
      objProps.get(m[1])?.get(m[2]) ??
      (SUBPROCS.has(m[2]) && (m[2] !== "exec" || cpNs.has(m[1]))
        ? mkFn(m[2])
        : null);
    if (sp) inspect(sp, `${m[1]}.${m[2]}`, m.index + m[0].length - 1, m.index);
  }
  for (const m of masked.matchAll(/\b([A-Za-z_$]\w*)\s*\[/g)) {
    const br = matchBracket(
      stripped,
      masked,
      m.index + m[0].length - 1,
      m[1],
      state,
    );
    if (br) inspect(br.spec, `${m[1]}[${br.keyExpr}]`, br.open, m.index);
  }
  const reqRe = new RegExp(
    `\\brequire\\s*\\(\\s*["'](?:node:)?child_process["']\\s*\\)\\s*(?:\\.\\s*(${sub})\\s*\\(|\\[)`,
    "g",
  );
  for (const m of stripped.matchAll(reqRe)) {
    if (masked[m.index] !== stripped[m.index]) continue;
    const end = m.index + m[0].length - 1;
    const br = m[1] ? null : matchBracket(stripped, masked, end, "", state);
    if (m[1])
      inspect(mkFn(m[1]), `require("child_process").${m[1]}`, end, m.index);
    else if (br)
      inspect(
        br.spec,
        `require("child_process")[${br.keyExpr}]`,
        br.open,
        m.index,
      );
  }
  for (const m of masked.matchAll(/(?:\.\s*bind|\[\s*[^\]]+\s*\])\s*\(/g)) {
    if (m[0].startsWith("[")) {
      const key = stripped
        .slice(m.index + 1, findBalanced(masked, m.index, "[", "]"))
        .trim();
      if (!resolveJsStringCandidates(key, bindings).includes("bind")) continue;
    }
    const bOpen = m.index + m[0].length - 1;
    const bClose = findBalanced(masked, bOpen, "(", ")");
    const after =
      bClose < 0 ? -1 : readWhile(masked, bClose + 1, (c) => /\s/.test(c));
    if (after < 0 || masked[after] !== "(") continue;
    const { start, expr } = readJsTargetBack(stripped, masked, m.index);
    const base = resolveFnSpec(expr);
    if (!base) continue;
    const bArgs = expandJsCallArgs(
      readArgs(stripped, masked, bOpen),
      arrMap,
    ).slice(1);
    inspect(
      mkFn(base.kind, [...base.boundArgs, ...bArgs]),
      `${expr}.bind(...)()`,
      after,
      start,
    );
  }
  const checkApplied = (spec, cal, it, open, idx, args) => {
    const all = [...spec.boundArgs, ...it];
    checkGit(spec.kind, cal, all[0] ?? "", all[1] ?? "", open, idx, args);
  };
  for (const m of masked.matchAll(
    /\b(?:([A-Za-z_$]\w*)\s*\.\s*)?([A-Za-z_$]\w*)\s*\.\s*(call|apply)\s*\(/g,
  )) {
    const cal = m[1] ? `${m[1]}.${m[2]}` : m[2];
    const spec = resolveFnSpec(cal);
    const open = m.index + m[0].length - 1;
    const args = spec ? readArgs(stripped, masked, open) : null;
    if (!args || args.length < 2) continue;
    const it =
      m[3] === "call"
        ? expandJsCallArgs(args.slice(1), arrMap)
        : (jsArrayItems(args[1], arrMap) ?? []);
    checkApplied(spec, `${cal}.${m[3]}`, it, open, m.index, args);
  }
  for (const m of masked.matchAll(/\bReflect\s*\.\s*apply\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const args = readArgs(stripped, masked, open);
    const spec = args && args.length >= 3 ? resolveFnSpec(args[0]) : null;
    if (spec) {
      checkApplied(
        spec,
        `Reflect.apply(${args[0].trim()})`,
        jsArrayItems(args[2], arrMap) ?? [],
        open,
        m.index,
        args,
      );
    }
  }
  return hits.sort((a, b) => a.matchIndex - b.matchIndex);
}

export function extractJsTsCallableBody(source, fnName) {
  const { stripped, masked } = analyzeJsTsSource(source, { jsx: false });
  const esc = escapeRegex(fnName);
  const lead = fnName.startsWith("#") ? "" : "\\b";
  const pats = [
    [
      false,
      `\\b(?:export\\s+)?(?:async\\s+)?function\\s+${esc}\\s*(?:<[^>]*>)?\\s*\\(`,
    ],
    [
      true,
      `\\b(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*(?::[^=]+)?=\\s*(?:async\\s*)?\\(`,
    ],
    [
      false,
      `(?:^|[\\n;{}])[ \\t]*(?:public\\s+|private\\s+|protected\\s+)?(?:static\\s+)?(?:async\\s+)?${lead}${esc}\\s*(?:<[^>]*>)?\\s*\\(`,
    ],
  ];
  for (const [isArr, pat] of pats) {
    for (const m of masked.matchAll(new RegExp(pat, "g"))) {
      const pClose = findBalanced(
        masked,
        masked.indexOf("(", m.index),
        "(",
        ")",
      );
      if (pClose < 0) continue;
      const [op, cl] = isArr ? ["([{<", ")]}>"] : ["(<", ")>"];
      let [cur, bodyOpen, d] = [pClose + 1, -1, 0];
      for (; cur < masked.length; cur += 1) {
        const ch = masked[cur];
        const gt = isArr && ch === ">" && masked[cur - 1] === "=";
        if (ch && op.includes(ch)) d += 1;
        else if (ch && cl.includes(ch) && d > 0 && !gt) d -= 1;
        else if (isArr && d === 0 && ch === "=" && masked[cur + 1] === ">") {
          const nx = readWhile(masked, cur + 2, (c) => /\s/.test(c));
          bodyOpen = masked[nx] === "{" ? nx : -1;
          break;
        } else if (!isArr && d === 0 && ch === ";") break;
        else if (!isArr && d === 0 && ch === "{") {
          const end = findBalanced(masked, cur, "{", "}");
          if (end < 0) break;
          const nx = masked[readWhile(masked, end + 1, (c) => /\s/.test(c))];
          if (nx === "{" || nx === "|" || nx === "&") cur = end;
          else {
            bodyOpen = cur;
            break;
          }
        }
      }
      const bodyClose = findBalanced(masked, bodyOpen, "{", "}");
      if (bodyClose < 0) continue;
      const rawBody = stripped.slice(bodyOpen, bodyClose + 1);
      const liveRawBody = stripDeadFalseBranchesStrict(rawBody, "js");
      return {
        rawBody,
        liveRawBody,
        liveCodeBody: maskJsTsLiterals(liveRawBody),
        bodyStart: bodyOpen,
        bodyEnd: bodyClose,
      };
    }
  }
  return null;
}
