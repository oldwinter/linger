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
  let i = 0;
  let atCmd = true;
  let word = "";
  let hasWord = false;
  const flush = () => {
    if (!hasWord) return false;
    const w = word;
    word = "";
    hasWord = false;
    if (!atCmd) return false;
    if (/^[A-Za-z_]\w*=/.test(w) || SH_PREFIXES.has(w.toLowerCase())) {
      return false;
    }
    if (isGitBinaryName(w)) return true;
    atCmd = false;
    return false;
  };
  const scanCmdSubst = (start) => {
    let p = start;
    let par = 1;
    let sq = false;
    let dq = false;
    while (p < cmd.length && par > 0) {
      const c = cmd[p];
      if (sq) {
        if (c === "'") sq = false;
        p += 1;
        continue;
      }
      if (c === "\\" && p + 1 < cmd.length) {
        p += 2;
        continue;
      }
      if (dq) {
        if (c === '"') dq = false;
        else if (c === "$" && cmd[p + 1] === "(") {
          par += 1;
          p += 1;
        }
        p += 1;
        continue;
      }
      if (c === "'") sq = true;
      else if (c === '"') dq = true;
      else if (c === "(") par += 1;
      else if (c === ")") par -= 1;
      p += 1;
    }
    const inner = cmd.slice(start, par === 0 ? p - 1 : p);
    return { next: p, hit: isGitShellCommand(inner, depth + 1) };
  };
  const scanBacktick = (start) => {
    let p = start;
    while (p < cmd.length) {
      if (cmd[p] === "\\" && p + 1 < cmd.length) {
        p += 2;
        continue;
      }
      if (cmd[p] === "`") {
        const inner = cmd.slice(start, p);
        return { next: p + 1, hit: isGitShellCommand(inner, depth + 1) };
      }
      p += 1;
    }
    return { next: p, hit: false };
  };

  while (i < cmd.length) {
    const ch = cmd[i];
    if (ch === "'") {
      hasWord = true;
      const close = cmd.indexOf("'", i + 1);
      if (close < 0) {
        word += cmd.slice(i + 1);
        i = cmd.length;
      } else {
        word += cmd.slice(i + 1, close);
        i = close + 1;
      }
      continue;
    }
    if (ch === '"') {
      hasWord = true;
      i += 1;
      while (i < cmd.length && cmd[i] !== '"') {
        if (cmd[i] === "\\" && i + 1 < cmd.length) {
          word += cmd[i + 1];
          i += 2;
        } else if (cmd[i] === "$" && cmd[i + 1] === "(") {
          const r = scanCmdSubst(i + 2);
          if (r.hit) return true;
          i = r.next;
        } else if (cmd[i] === "`") {
          const r = scanBacktick(i + 1);
          if (r.hit) return true;
          i = r.next;
        } else {
          word += cmd[i];
          i += 1;
        }
      }
      if (i < cmd.length && cmd[i] === '"') i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      hasWord = true;
      word += cmd[i + 1];
      i += 2;
      continue;
    }
    if (ch === "$" && cmd[i + 1] === "(") {
      hasWord = true;
      const r = scanCmdSubst(i + 2);
      if (r.hit) return true;
      i = r.next;
      continue;
    }
    if (ch === "`") {
      hasWord = true;
      const r = scanBacktick(i + 1);
      if (r.hit) return true;
      i = r.next;
      continue;
    }
    if (/\s/.test(ch)) {
      if (flush()) return true;
      if (ch === "\n") atCmd = true;
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      if (flush()) return true;
      if (ch !== ")") atCmd = true;
      i += 1;
      continue;
    }
    hasWord = true;
    word += ch;
    i += 1;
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

function evalConstBool(expr, falseIds, trueIds, lang, depth = 0) {
  if (!expr || depth > 6) return null;
  const s = unwrapOuterParens(expr);
  if (!s) return null;
  const ands = splitTopLevelOp(s, "&&");
  if (ands.length > 1) {
    let allTrue = true;
    for (const p of ands) {
      const v = evalConstBool(p, falseIds, trueIds, lang, depth + 1);
      if (v === false) return false;
      if (v !== true) allTrue = false;
    }
    return allTrue ? true : null;
  }
  const ors = splitTopLevelOp(s, "||");
  if (ors.length > 1) {
    let allFalse = true;
    for (const p of ors) {
      const v = evalConstBool(p, falseIds, trueIds, lang, depth + 1);
      if (v === true) return true;
      if (v !== false) allFalse = false;
    }
    return allFalse ? false : null;
  }
  if (s.startsWith("!") && !s.startsWith("!=")) {
    const inner = evalConstBool(s.slice(1), falseIds, trueIds, lang, depth + 1);
    return inner === null ? null : !inner;
  }
  if (s === "false") return false;
  if (s === "true") return true;
  if (lang === "js") {
    if (
      s === "0" ||
      s === "null" ||
      s === "undefined" ||
      s === "NaN" ||
      s === '""' ||
      s === "''" ||
      s === "``" ||
      s === "Boolean(false)" ||
      s === "Boolean(0)"
    ) {
      return false;
    }
    if (s === "1" || s === "Boolean(true)") return true;
  }
  if (/^[A-Za-z_$]\w*$/.test(s)) {
    if (falseIds.has(s)) return false;
    if (trueIds.has(s)) return true;
  }
  return null;
}

function collectConstBoolIds(code, masked, lang) {
  const decls = [];
  const hasLaterWrite = (id, afterIdx) => {
    const rest = masked.slice(afterIdx);
    const re =
      lang === "js"
        ? new RegExp(
            `(?<![.\\w$])${escapeRegex(id)}\\s*(?:\\+\\+|--|(?:[+\\-*/%&|^]|&&|\\|\\||\\?\\?)?=(?!=|>))`,
          )
        : new RegExp(
            `(?<![.\\w])${escapeRegex(id)}\\s*(?:\\+\\+|--|[+\\-*/%&|^]?=(?!=))`,
          );
    return re.test(rest);
  };
  if (lang === "js") {
    const re =
      /\b(const|let|var)\s+([A-Za-z_$]\w*)\s*(?::[^=\n;]+)?=\s*([^;\n{}]+)/g;
    for (const m of code.matchAll(re)) {
      if (masked[m.index] !== code[m.index]) continue;
      if (m[1] === "const" || !hasLaterWrite(m[2], m.index + m[0].length)) {
        decls.push([m[2], m[3].trim()]);
      }
    }
  } else {
    const re =
      /(?:^|[;{\n])[ \t]*(?:(const|var)\s+)?([A-Za-z_]\w*)(?:\s+bool)?\s*(:=|=(?!=))\s*([^;\n{}]+)/g;
    for (const m of code.matchAll(re)) {
      if (masked[m.index + m[0].indexOf(m[2])] !== m[2][0]) continue;
      if (m[1] === "const" || !hasLaterWrite(m[2], m.index + m[0].length)) {
        decls.push([m[2], m[4].trim()]);
      }
    }
  }
  const [falseIds, trueIds] = [new Set(), new Set()];
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (const [id, rhs] of decls) {
      const v = evalConstBool(rhs, falseIds, trueIds, lang);
      if (v === false && !falseIds.has(id)) {
        falseIds.add(id);
        changed = true;
      } else if (v === true && !trueIds.has(id)) {
        trueIds.add(id);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return { falseIds, trueIds };
}

export function stripDeadFalseBranchesStrict(code, lang = "js") {
  let out = code;
  const maskFn = lang === "go" ? maskGoLiterals : maskJsTsLiterals;
  for (let round = 0; round < 6; round += 1) {
    const masked = maskFn(out);
    const { falseIds, trueIds } = collectConstBoolIds(out, masked, lang);
    let changed = false;
    let next = "";
    let cursor = 0;
    const ifRe = lang === "go" ? /\bif\s+/g : /\bif\s*\(/g;
    for (const m of masked.matchAll(ifRe)) {
      if (m.index < cursor) continue;
      const prev = masked.slice(Math.max(0, m.index - 8), m.index).trimEnd();
      if (prev.endsWith(".")) continue;
      let condRaw;
      let bodyStart = -1;
      if (lang === "js") {
        const pOpen = m.index + m[0].length - 1;
        const pClose = findBalanced(masked, pOpen, "(", ")");
        if (pClose < 0) continue;
        condRaw = out.slice(pOpen + 1, pClose).trim();
        bodyStart = readWhile(masked, pClose + 1, (c) => /\s/.test(c));
      } else {
        let p = m.index + m[0].length;
        let d = 0;
        let semi = -1;
        while (p < masked.length) {
          const c = masked[p];
          if (c === "(" || c === "[") d += 1;
          else if ((c === ")" || c === "]") && d > 0) d -= 1;
          else if (d === 0 && c === ";") semi = p;
          else if (d === 0 && c === "{") {
            bodyStart = p;
            break;
          } else if (d === 0 && c === "\n") break;
          p += 1;
        }
        if (bodyStart < 0) continue;
        condRaw = out
          .slice(semi >= 0 ? semi + 1 : m.index + m[0].length, bodyStart)
          .trim();
      }
      if (evalConstBool(condRaw, falseIds, trueIds, lang) !== false) continue;
      let bodyEnd = -1;
      if (masked[bodyStart] === "{") {
        bodyEnd = findBalanced(masked, bodyStart, "{", "}");
      } else if (lang === "js") {
        let p = bodyStart;
        let d = 0;
        while (p < masked.length) {
          const c = masked[p];
          if (c === "(" || c === "[" || c === "{") d += 1;
          else if ((c === ")" || c === "]" || c === "}") && d > 0) d -= 1;
          else if (d === 0 && (c === ";" || c === "\n")) {
            bodyEnd = p;
            break;
          }
          p += 1;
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

function collectJsCpState(stripped, masked) {
  const cpNs = new Set(["cp", "childProcess", "child_process"]);
  const [fnKinds, arrMap, objProps, arrFns, assigns] = [
    new Map(),
    new Map(),
    new Map(),
    new Map(),
    [],
  ];
  const setProp = (obj, prop, kind) => {
    if (!obj || !prop || !kind) return;
    let m = objProps.get(obj);
    if (!m) objProps.set(obj, (m = new Map()));
    m.set(prop, kind);
  };
  const setElem = (arr, idx, kind) => {
    if (!arr || !kind) return;
    let m = arrFns.get(arr);
    if (!m) arrFns.set(arr, (m = new Map()));
    m.set(String(idx), kind);
  };
  const addSpecs = (raw, sep, targetMap) => {
    for (const part of raw.split(",")) {
      const s = part
        .replace(/^\s*type\s+/, "")
        .split("=")[0]
        .trim();
      if (!s) continue;
      const [imp, loc] = s.split(sep).map((p) => p.trim());
      const k = targetMap ? targetMap.get(imp) : SUBPROCS.has(imp) ? imp : null;
      if (k) fnKinds.set(loc || imp, k);
    }
  };
  const live = (m) => masked[m.index] === stripped[m.index];
  const checkPair = (re, sep) => {
    for (const m of stripped.matchAll(re)) {
      if (!live(m)) continue;
      if (m[3]) addSpecs(m[3], sep, null);
      else cpNs.add(m[1] ?? m[2]);
    }
  };
  checkPair(
    /\bimport\s+(?:\*\s+as\s+([A-Za-z_$]\w*)|([A-Za-z_$]\w*)|\{([^}]+)\})\s+from\s+["'](?:node:)?child_process["']/g,
    /\s+as\s+/,
  );
  checkPair(
    /\b(?:const|let|var)\s+(?:([A-Za-z_$]\w*)|()\{([^}]+)\})\s*(?::[^=]+)?=\s*(?:await\s+)?(?:require|import)\s*\(\s*["'](?:node:)?child_process["']\s*\)/g,
    ":",
  );
  for (const m of masked.matchAll(
    /\b(?:const|let|var)\s+([A-Za-z_$]\w*)\s*(?::[^=\n;]+)?=\s*(?!=|>)/g,
  )) {
    const rhs = readJsRhs(stripped, masked, m.index + m[0].length);
    if (rhs) assigns.push([m[1], rhs]);
  }
  for (const m of masked.matchAll(
    /(?:^|[;{}\n])\s*([A-Za-z_$]\w*)\s*=\s*(?!=|>)/g,
  )) {
    const rhs = readJsRhs(stripped, masked, m.index + m[0].length);
    if (rhs) assigns.push([m[1], rhs]);
  }
  const propAssigns = [];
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
  const resolveFnKind = (rawExpr) => {
    const s = stripTsPostfix(rawExpr);
    if (!s) return null;
    if (SUBPROCS.has(s)) return s;
    if (fnKinds.has(s)) return fnKinds.get(s);
    const pr = /^(?:[A-Za-z_$]\w*\s*\.\s*)?promisify\s*\(([\s\S]+)\)$/.exec(s);
    if (pr) return resolveFnKind(pr[1]);
    const dot = /^([A-Za-z_$]\w*)\s*\.\s*([A-Za-z_$]\w*)$/.exec(s);
    if (dot) {
      if (objProps.get(dot[1])?.has(dot[2])) {
        return objProps.get(dot[1]).get(dot[2]);
      }
      if (SUBPROCS.has(dot[2]) && (dot[2] !== "exec" || cpNs.has(dot[1]))) {
        return dot[2];
      }
    }
    const br = /^([A-Za-z_$]\w*)\s*\[\s*([\s\S]+?)\s*\]$/.exec(s);
    if (br) {
      const idx = br[2].trim();
      if (/^\d+$/.test(idx) && arrFns.get(br[1])?.has(idx)) {
        return arrFns.get(br[1]).get(idx);
      }
      for (const c of resolveJsStringCandidates(idx, bindings)) {
        if (objProps.get(br[1])?.has(c)) return objProps.get(br[1]).get(c);
        if (SUBPROCS.has(c) && (c !== "exec" || cpNs.has(br[1]))) return c;
      }
    }
    return null;
  };
  for (let p = 0; p < 3; p += 1) {
    for (const [n, rhs] of assigns) {
      const clean = stripTsPostfix(rhs);
      const k = resolveFnKind(clean);
      if (k) fnKinds.set(n, k);
      if (/^[A-Za-z_$]\w*$/.test(clean) && objProps.has(clean)) {
        for (const [pr, pk] of objProps.get(clean).entries())
          setProp(n, pr, pk);
      }
      if (clean.startsWith("{") && clean.endsWith("}")) {
        for (const entry of splitTopLevelOp(clean.slice(1, -1), ",")) {
          const e = entry.trim();
          if (!e) continue;
          const m = maskJsTsLiterals(e);
          const col = m.indexOf(":");
          if (col < 0) {
            const ek = resolveFnKind(e);
            if (ek && /^[A-Za-z_$]\w*$/.test(e)) setProp(n, e, ek);
          } else {
            const rawKey = e.slice(0, col).trim();
            const valKind = resolveFnKind(e.slice(col + 1).trim());
            if (!valKind) continue;
            if (/^[A-Za-z_$]\w*$/.test(rawKey)) setProp(n, rawKey, valKind);
            else {
              const keyExpr =
                rawKey.startsWith("[") && rawKey.endsWith("]")
                  ? rawKey.slice(1, -1)
                  : rawKey;
              for (const ck of resolveJsStringCandidates(keyExpr, bindings)) {
                setProp(n, ck, valKind);
              }
            }
          }
        }
      }
      if (clean.startsWith("[") && clean.endsWith("]")) {
        const items = splitTopLevelOp(clean.slice(1, -1), ",");
        for (let idx = 0; idx < items.length; idx += 1) {
          const ik = resolveFnKind(items[idx].trim());
          if (ik) setElem(n, idx, ik);
        }
      }
    }
    for (const [obj, dotProp, brProp, rhs] of propAssigns) {
      const k = resolveFnKind(rhs);
      if (!k) continue;
      if (dotProp) setProp(obj, dotProp, k);
      else if (brProp) {
        const t = brProp.trim();
        if (/^\d+$/.test(t)) setElem(obj, t, k);
        for (const ck of resolveJsStringCandidates(t, bindings)) {
          setProp(obj, ck, k);
        }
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
        if (/^[A-Za-z_$]\w*$/.test(id) && am.has(String(idx))) {
          fnKinds.set(id, am.get(String(idx)));
        }
      });
    }
  }
  return { cpNs, fnKinds, objProps, arrFns, bindings, arrMap, resolveFnKind };
}

function jsArrayItems(expr, arrMap, depth = 0) {
  if (!expr || depth > 4) return null;
  const s = stripTsPostfix(expr);
  const src = /^[A-Za-z_$]\w*$/.test(s) && arrMap.has(s) ? arrMap.get(s) : s;
  if (!src.startsWith("[")) return null;
  const c = findBalanced(maskJsTsLiterals(src), 0, "[", "]");
  if (c < 0) return null;
  const raw = splitTopLevelOp(src.slice(1, c), ",");
  return expandJsCallArgs(raw, arrMap, depth + 1);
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
    } else {
      out.push(t);
    }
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
    return { prop: state.arrFns.get(objName).get(idx), keyExpr, open: after };
  }
  for (const c of resolveJsStringCandidates(keyExpr, state.bindings)) {
    if (state.objProps.get(objName)?.has(c)) {
      return { prop: state.objProps.get(objName).get(c), keyExpr, open: after };
    }
    if (SUBPROCS.has(c)) return { prop: c, keyExpr, open: after };
  }
  return null;
}

export function scanJsTsGitSpawns(rawSource, { jsx = false } = {}) {
  const { stripped, masked } = analyzeJsTsSource(rawSource, { jsx });
  const state = collectJsCpState(stripped, masked);
  const { cpNs, fnKinds, objProps, bindings, arrMap, resolveFnKind } = state;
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
  const inspect = (kind, callee, open, idx) => {
    const rawArgs = readArgs(stripped, masked, open);
    const args = expandJsCallArgs(rawArgs, arrMap);
    if (args.length) {
      checkGit(kind, callee, args[0], args[1] ?? "", open, idx, args);
    }
  };
  const sub = "execFile|execFileSync|spawn|spawnSync|exec|execSync";
  const pat = [...new Set([...SUBPROCS, ...fnKinds.keys()])]
    .map(escapeRegex)
    .join("|");
  for (const m of masked.matchAll(new RegExp(`\\b(${pat})\\s*\\(`, "g"))) {
    const prev = masked.slice(Math.max(0, m.index - 32), m.index).trimEnd();
    if (!/(?:\.|function|class|interface|type)$/.test(prev)) {
      inspect(
        fnKinds.get(m[1]) ?? m[1],
        m[1],
        m.index + m[0].length - 1,
        m.index,
      );
    }
  }
  for (const m of masked.matchAll(
    /\b([A-Za-z_$]\w*)\s*\??\.\s*([A-Za-z_$]\w*)\s*\(/g,
  )) {
    const bound = objProps.get(m[1])?.get(m[2]);
    if (bound) {
      inspect(bound, `${m[1]}.${m[2]}`, m.index + m[0].length - 1, m.index);
    } else if (SUBPROCS.has(m[2]) && (m[2] !== "exec" || cpNs.has(m[1]))) {
      inspect(m[2], `${m[1]}.${m[2]}`, m.index + m[0].length - 1, m.index);
    }
  }
  for (const m of masked.matchAll(/\b([A-Za-z_$]\w*)\s*\[/g)) {
    const br = matchBracket(
      stripped,
      masked,
      m.index + m[0].length - 1,
      m[1],
      state,
    );
    if (br) inspect(br.prop, `${m[1]}[${br.keyExpr}]`, br.open, m.index);
  }
  const reqRe = new RegExp(
    `\\brequire\\s*\\(\\s*["'](?:node:)?child_process["']\\s*\\)\\s*(?:\\.\\s*(${sub})\\s*\\(|\\[)`,
    "g",
  );
  for (const m of stripped.matchAll(reqRe)) {
    if (masked[m.index] !== stripped[m.index]) continue;
    const end = m.index + m[0].length - 1;
    const br = m[1] ? null : matchBracket(stripped, masked, end, "", state);
    if (m[1]) inspect(m[1], `require("child_process").${m[1]}`, end, m.index);
    else if (br) {
      inspect(
        br.prop,
        `require("child_process")[${br.keyExpr}]`,
        br.open,
        m.index,
      );
    }
  }
  const checkApplied = (kind, cal, it, open, idx, args) =>
    checkGit(kind, cal, it[0] ?? "", it[1] ?? "", open, idx, args);
  for (const m of masked.matchAll(
    /\b(?:([A-Za-z_$]\w*)\s*\.\s*)?([A-Za-z_$]\w*)\s*\.\s*(call|apply)\s*\(/g,
  )) {
    const calleeExpr = m[1] ? `${m[1]}.${m[2]}` : m[2];
    const kind = resolveFnKind(calleeExpr);
    if (!kind) continue;
    const open = m.index + m[0].length - 1;
    const args = readArgs(stripped, masked, open);
    if (!args || args.length < 2) continue;
    const it =
      m[3] === "call"
        ? expandJsCallArgs(args.slice(1), arrMap)
        : (jsArrayItems(args[1], arrMap) ?? []);
    checkApplied(kind, `${calleeExpr}.${m[3]}`, it, open, m.index, args);
  }
  for (const m of masked.matchAll(/\bReflect\s*\.\s*apply\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const args = readArgs(stripped, masked, open);
    const kind = args && args.length >= 3 ? resolveFnKind(args[0]) : null;
    if (kind) {
      checkApplied(
        kind,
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
      "fn",
      `\\b(?:export\\s+)?(?:async\\s+)?function\\s+${esc}\\s*(?:<[^>]*>)?\\s*\\(`,
    ],
    [
      "arrow",
      `\\b(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*(?::[^=]+)?=\\s*(?:async\\s*)?\\(`,
    ],
    [
      "method",
      `(?:^|[\\n;{}])[ \\t]*(?:public\\s+|private\\s+|protected\\s+)?(?:static\\s+)?(?:async\\s+)?${lead}${esc}\\s*(?:<[^>]*>)?\\s*\\(`,
    ],
  ];
  for (const [kind, pat] of pats) {
    for (const m of masked.matchAll(new RegExp(pat, "g"))) {
      const pClose = findBalanced(
        masked,
        masked.indexOf("(", m.index),
        "(",
        ")",
      );
      if (pClose < 0) continue;
      const isArr = kind === "arrow";
      const [op, cl] = isArr ? ["([{<", ")]}>"] : ["(<", ")>"];
      let [cur, bodyOpen, d] = [pClose + 1, -1, 0];
      while (cur < masked.length) {
        const ch = masked[cur];
        const gt = isArr && ch === ">" && masked[cur - 1] === "=";
        if (ch && op.includes(ch)) d += 1;
        else if (ch && cl.includes(ch) && d > 0 && !gt) d -= 1;
        else if (isArr && d === 0 && ch === "=" && masked[cur + 1] === ">") {
          cur = readWhile(masked, cur + 2, (c) => /\s/.test(c));
          bodyOpen = masked[cur] === "{" ? cur : -1;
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
        cur += 1;
      }
      const bodyClose = findBalanced(masked, bodyOpen, "{", "}");
      if (bodyClose < 0) continue;
      const rawBody = stripped.slice(bodyOpen, bodyClose + 1);
      const liveRawBody = stripDeadFalseBranchesStrict(rawBody, "js");
      const liveCodeBody = maskJsTsLiterals(liveRawBody);
      return {
        rawBody,
        liveRawBody,
        liveCodeBody,
        bodyStart: bodyOpen,
        bodyEnd: bodyClose,
      };
    }
  }
  return null;
}
