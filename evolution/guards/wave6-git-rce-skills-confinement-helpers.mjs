// Pure Node.js O(N) static-analysis helpers for Guard 72:
//   - Desktop Git RCE Confinement (#3405, #3426)
//   - TeamHub Git Precheck Symlink / Reflog-Range / Git 2.54 Hooks (#3407)
//   - Local-Daemon Skills Hardlink, Control-Char Path & DOS Drift (#3425)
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
  extractGoFunctions,
  maskGoLiterals,
  stripGoComments,
} from "./wave6-post1846-dsh-hub-clitools-ratchet.mjs";
import {
  analyzeJsTsSource,
  findBalanced,
  lineAt,
  maskJsTsLiterals,
  readWhile,
  unquoteJsString,
} from "./wave6-web-voice-logout-glossary-helpers.mjs";

const MAX_CANDS = 16;
const SHELLS = new Set(
  "sh sh.exe bash bash.exe zsh zsh.exe dash fish ash ksh cmd cmd.exe powershell powershell.exe pwsh pwsh.exe".split(
    " ",
  ),
);
const SUBPROCS = new Set(
  "execFile execFileSync spawn spawnSync exec execSync".split(" "),
);
const SHELL_EXEC = new Set(["exec", "execSync"]);
const GIT_SHELL_RE =
  /(?:^|[;&|(\n])\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:["']?(?:[^\s"'`]*[/\\])?)?git(?:\.exe)?["']?(?=$|[\s;&|)\n])/i;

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
export const isGitShellCommand = (c) =>
  typeof c === "string" && Boolean(c.trim()) && GIT_SHELL_RE.test(c);

function expandConcat(parts, resolvePart) {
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

function resolveJoinTail(s, joinRe, maskFn, resolvePart) {
  const m = joinRe.exec(s);
  const o = m ? m[0].length - 1 : -1;
  const c = o >= 0 ? findBalanced(maskFn(s), o, "(", ")") : -1;
  const last =
    c === s.length - 1 ? splitTopLevelOp(s.slice(o + 1, c), ",").at(-1) : null;
  return last
    ? resolvePart(last).map((t) => `/${t.replace(/^[/\\]+/, "")}`)
    : null;
}

function propagateBindings(assigns, resolveFn, seed = null) {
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

const readArgs = (stripped, masked, open) => {
  const c = findBalanced(masked, open, "(", ")");
  return c < 0 ? null : splitTopLevelOp(stripped.slice(open + 1, c), ",");
};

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
    if ("([{".includes(ch)) d += 1;
    else if (")]}".includes(ch) && d > 0) d -= 1;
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
    if ("([{".includes(ch)) d += 1;
    else if (")]}".includes(ch)) {
      if (d === 0) break;
      d -= 1;
    } else if (d === 0 && ";,\n".includes(ch)) break;
  }
  return stripped.slice(start, i).trim();
}

function collectJsCpState(stripped, masked) {
  const cpNs = new Set(["cp", "childProcess", "child_process"]);
  const [fnKinds, arrMap, assigns] = [new Map(), new Map(), []];
  const addSpecs = (raw, sep) => {
    for (const part of raw.split(",")) {
      const s = part
        .replace(/^\s*type\s+/, "")
        .split("=")[0]
        .trim();
      if (!s) continue;
      const [imp, loc] = s.split(sep).map((p) => p.trim());
      if (SUBPROCS.has(imp)) fnKinds.set(loc || imp, imp);
    }
  };
  const live = (m) => masked[m.index] === stripped[m.index];
  const checkPair = (re, sep) => {
    for (const m of stripped.matchAll(re)) {
      if (!live(m)) continue;
      if (m[3]) addSpecs(m[3], sep);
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
  const declRe =
    /\b(?:const|let|var)\s+([A-Za-z_$]\w*)\s*(?::[^=\n;]+)?=\s*(?!=|>)/g;
  for (const m of masked.matchAll(declRe)) {
    const pos = m.index + m[0].length;
    const rhs = readJsRhs(stripped, masked, pos);
    if (rhs) assigns.push([m[1], rhs]);
    const rs = readWhile(masked, pos, (c) => /\s/.test(c));
    if (masked[rs] === "[") {
      const c = findBalanced(masked, rs, "[", "]");
      if (c > rs) arrMap.set(m[1], stripped.slice(rs, c + 1));
    }
  }
  const setRe = /(?:^|[;{}\n])\s*([A-Za-z_$]\w*)\s*=\s*(?!=|>)/g;
  for (const m of masked.matchAll(setRe)) {
    const rhs = readJsRhs(stripped, masked, m.index + m[0].length);
    if (rhs) assigns.push([m[1], rhs]);
  }

  const bindings = propagateBindings(assigns, resolveJsStringCandidates);
  const resolveFnKind = (rawExpr) => {
    const s = stripTsPostfix(rawExpr);
    if (!s) return null;
    if (SUBPROCS.has(s)) return s;
    if (fnKinds.has(s)) return fnKinds.get(s);
    const pr = /^(?:[A-Za-z_$]\w*\s*\.\s*)?promisify\s*\(([\s\S]+)\)$/.exec(s);
    if (pr) return resolveFnKind(pr[1]);
    const dot = /^([A-Za-z_$]\w*)\s*\.\s*([A-Za-z_$]\w*)$/.exec(s);
    if (dot && SUBPROCS.has(dot[2]) && (dot[2] !== "exec" || cpNs.has(dot[1])))
      return dot[2];
    const br = /^([A-Za-z_$]\w*)\s*\[\s*([\s\S]+?)\s*\]$/.exec(s);
    const hit = br
      ? resolveJsStringCandidates(br[2], bindings).find((c) => SUBPROCS.has(c))
      : null;
    return hit && (hit !== "exec" || cpNs.has(br[1])) ? hit : null;
  };
  for (let p = 0; p < 2; p += 1)
    for (const [n, rhs] of assigns) {
      const k = resolveFnKind(rhs);
      if (k) fnKinds.set(n, k);
    }
  return { cpNs, fnKinds, bindings, arrMap, resolveFnKind };
}

function jsArrayItems(expr, arrMap) {
  const s = stripTsPostfix(expr);
  const src = /^[A-Za-z_$]\w*$/.test(s) && arrMap.has(s) ? arrMap.get(s) : s;
  if (!src.startsWith("[")) return null;
  const c = findBalanced(maskJsTsLiterals(src), 0, "[", "]");
  return c < 0 ? null : splitTopLevelOp(src.slice(1, c), ",");
}

function matchBracket(stripped, masked, bOpen, bindings) {
  const bClose = findBalanced(masked, bOpen, "[", "]");
  const after =
    bClose < 0 ? -1 : readWhile(masked, bClose + 1, (c) => /\s/.test(c));
  if (after < 0 || masked[after] !== "(") return null;
  const keyExpr = stripped.slice(bOpen + 1, bClose).trim();
  const prop = resolveJsStringCandidates(keyExpr, bindings).find((c) =>
    SUBPROCS.has(c),
  );
  return prop ? { prop, keyExpr, open: after } : null;
}

export function scanJsTsGitSpawns(rawSource, { jsx = false } = {}) {
  const { stripped, masked } = analyzeJsTsSource(rawSource, { jsx });
  const { cpNs, fnKinds, bindings, arrMap, resolveFnKind } = collectJsCpState(
    stripped,
    masked,
  );
  const hits = [];
  const seen = new Set();
  const checkGit = (kind, callee, a0, a1, open, idx, args) => {
    if (!a0 || seen.has(open)) return;
    const cs = resolveJsStringCandidates(a0, bindings);
    const ok = SHELL_EXEC.has(kind)
      ? cs.some(isGitShellCommand)
      : cs.some(isGitBinaryName) ||
        (cs.some(isShellBinaryName) &&
          Boolean(a1) &&
          (jsArrayItems(a1, arrMap) ?? []).some((el) =>
            resolveJsStringCandidates(el, bindings).some(isGitShellCommand),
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
    const args = readArgs(stripped, masked, open);
    if (args?.length)
      checkGit(
        kind,
        callee,
        args[0].trim(),
        args[1]?.trim() ?? "",
        open,
        idx,
        args,
      );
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
    new RegExp(`\\b([A-Za-z_$]\\w*)\\s*\\??\\.\\s*(${sub})\\s*\\(`, "g"),
  )) {
    if (m[2] !== "exec" || cpNs.has(m[1])) {
      inspect(m[2], `${m[1]}.${m[2]}`, m.index + m[0].length - 1, m.index);
    }
  }
  for (const m of masked.matchAll(/\b([A-Za-z_$]\w*)\s*\[/g)) {
    const br = matchBracket(
      stripped,
      masked,
      m.index + m[0].length - 1,
      bindings,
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
    const br = m[1] ? null : matchBracket(stripped, masked, end, bindings);
    if (m[1]) inspect(m[1], `require("child_process").${m[1]}`, end, m.index);
    else if (br)
      inspect(
        br.prop,
        `require("child_process")[${br.keyExpr}]`,
        br.open,
        m.index,
      );
  }
  const caRe = new RegExp(
    `\\b(?:([A-Za-z_$]\\w*)\\s*\\.\\s*)?(${pat})\\s*\\.\\s*(call|apply)\\s*\\(`,
    "g",
  );
  const checkApplied = (kind, cal, it, open, idx, args) =>
    checkGit(
      kind,
      cal,
      it[0]?.trim() ?? "",
      it[1]?.trim() ?? "",
      open,
      idx,
      args,
    );
  for (const m of masked.matchAll(caRe)) {
    if (m[1] && m[2] === "exec" && !cpNs.has(m[1])) continue;
    const open = m.index + m[0].length - 1;
    const args = readArgs(stripped, masked, open);
    if (!args || args.length < 2) continue;
    const it =
      m[3] === "call" ? args.slice(1) : (jsArrayItems(args[1], arrMap) ?? []);
    const kind = fnKinds.get(m[2]) ?? m[2];
    const cal = `${m[1] ? `${m[1]}.` : ""}${m[2]}.${m[3]}`;
    checkApplied(kind, cal, it, open, m.index, args);
  }
  for (const m of masked.matchAll(/\bReflect\s*\.\s*apply\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const args = readArgs(stripped, masked, open);
    const kind = args && args.length >= 3 ? resolveFnKind(args[0]) : null;
    if (kind)
      checkApplied(
        kind,
        `Reflect.apply(${args[0].trim()})`,
        jsArrayItems(args[2], arrMap) ?? [],
        open,
        m.index,
        args,
      );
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
        if (op.includes(ch)) d += 1;
        else if (cl.includes(ch) && d > 0 && !gt) d -= 1;
        else if (isArr && d === 0 && ch === "=" && masked[cur + 1] === ">") {
          cur = readWhile(masked, cur + 2, (c) => /\s/.test(c));
          bodyOpen = masked[cur] === "{" ? cur : -1;
          break;
        } else if (!isArr && d === 0 && ch === ";") break;
        else if (!isArr && d === 0 && ch === "{") {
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

// --- Go string resolution, os/exec alias detection & Git spawn scanner ---

export function unquoteGoString(expr) {
  const s = unwrapOuterParens(expr);
  if (s.length < 2) return null;
  if (s[0] === "`" && s.at(-1) === "`") {
    return s.indexOf("`", 1) === s.length - 1 ? s.slice(1, -1) : null;
  }
  if (s[0] !== '"' || s.at(-1) !== '"') return null;
  let out = "";
  const esc = { n: "\n", r: "\r", t: "\t", "\\": "\\", '"': '"' };
  for (let i = 1; i < s.length - 1; i += 1) {
    if (s[i] === '"') return null;
    if (s[i] !== "\\") out += s[i];
    else if (i + 1 >= s.length - 1) return null;
    else out += esc[s[++i]] ?? s[i];
  }
  return out;
}

function resolveGoStringCandidates(expr, bindings, depth = 0) {
  if (!expr || depth > 5) return [];
  const s = unwrapOuterParens(expr);
  if (!s) return [];
  const direct = unquoteGoString(s);
  if (direct !== null) return [direct];
  if (/^[A-Za-z_]\w*$/.test(s)) return [...(bindings.get(s) ?? [])];
  const rec = (p) => resolveGoStringCandidates(p, bindings, depth + 1);
  const plus = splitTopLevelOp(s, "+");
  if (plus.length > 1) return expandConcat(plus, rec);
  const jRe = /^(?:filepath|path)\s*\.\s*Join\s*\(/;
  return resolveJoinTail(s, jRe, maskGoLiterals, rec) ?? [];
}

function parseGoAssignments(stripped, masked) {
  const pairs = [];
  const [ls, mls] = [stripped.split("\n"), masked.split("\n")];
  for (let i = 0; i < ls.length; i += 1) {
    const segs = [];
    for (let s = 0, d = 0, j = 0; j <= mls[i].length; j += 1) {
      const ch = mls[i][j];
      if (ch && "([".includes(ch)) d += 1;
      else if (ch && ")]".includes(ch) && d > 0) d -= 1;
      else if (j === mls[i].length || (d === 0 && ";{}".includes(ch))) {
        segs.push([mls[i].slice(s, j).trim(), ls[i].slice(s, j).trim()]);
        s = j + 1;
      }
    }
    for (let [ml, rl] of segs) {
      const kw = /^(?:const|var|if)\s+/.exec(ml);
      if (kw) [ml, rl] = [ml.slice(kw[0].length), rl.slice(kw[0].length)];
      const am = /^(.*?)\s*(:=|(?<![!<>:=])=(?!=))\s*(.+)$/.exec(ml);
      if (!am) continue;
      const eq = ml.indexOf(am[2]);
      const lhs = rl
        .slice(0, eq)
        .split(",")
        .map((x) => x.trim().split(/\s+/)[0])
        .filter((n) => /^[A-Za-z_]\w*$/.test(n) && n !== "_");
      const rhs = splitTopLevelOp(rl.slice(eq + am[2].length), ",");
      if (lhs.length === rhs.length)
        for (let k = 0; k < lhs.length; k += 1)
          pairs.push([lhs[k], rhs[k].trim()]);
    }
  }
  return pairs;
}

export const collectGoStringBindings = (rawSources) =>
  propagateBindings(
    rawSources.flatMap((r) =>
      parseGoAssignments(stripGoComments(r), maskGoLiterals(r)),
    ),
    resolveGoStringCandidates,
  );

function parseGoExecImports(stripped, masked) {
  const [execAliases, vmAliases] = [new Set(), new Set()];
  let dotExec = false;
  const check = (alias, pkg) => {
    if (pkg === "os/exec") {
      if (alias === ".") dotExec = true;
      else if (alias !== "_") execAliases.add(alias || "exec");
    } else if (pkg.endsWith("/internal/voicemedia") && !"_.".includes(alias)) {
      vmAliases.add(alias || "voicemedia");
    }
  };
  const specRe = /^\s*(?:([A-Za-z_.][\w]*)\s+)?["`']([^"`'\n]+)["`']/;
  for (const m of stripped.matchAll(
    /\bimport\s+(?:\(([\s\S]*?)\)|(?:([A-Za-z_.][\w]*)\s+)?["`']([^"`'\n]+)["`'])/g,
  )) {
    if (masked[m.index] !== stripped[m.index]) continue;
    if (m[1] === undefined) check(m[2] ?? "", m[3]);
    else
      for (const ln of m[1].split(/[\n;]/)) {
        const sm = specRe.exec(ln);
        if (sm) check(sm[1] ?? "", sm[2]);
      }
  }
  return { execAliases, vmAliases, dotExec };
}

export function scanGoGitSpawns(rawSource, pkgBindings = new Map()) {
  const [stripped, masked] = [
    stripGoComments(rawSource),
    maskGoLiterals(rawSource),
  ];
  const { execAliases, vmAliases, dotExec } = parseGoExecImports(
    stripped,
    masked,
  );
  if (!execAliases.size && !vmAliases.size && !dotExec) return [];
  const localPairs = parseGoAssignments(stripped, masked);
  const bindings = propagateBindings(
    localPairs,
    resolveGoStringCandidates,
    pkgBindings,
  );
  const fnAliases = new Map();
  for (const [name, rhs] of localPairs) {
    const clean = unwrapOuterParens(rhs);
    for (const a of execAliases) {
      if (clean === `${a}.Command`) fnAliases.set(name, "Command");
      else if (clean === `${a}.CommandContext`)
        fnAliases.set(name, "CommandContext");
    }
    for (const vm of vmAliases)
      if (clean === `${vm}.NewCommandContext`)
        fnAliases.set(name, "NewCommandContext");
    if (dotExec && (clean === "Command" || clean === "CommandContext"))
      fnAliases.set(name, clean);
  }
  const hits = [];
  const push = (pos, callee, binRaw) =>
    hits.push({
      line: lineAt(rawSource, pos),
      callee,
      binRaw,
      matchIndex: pos,
    });
  const scanCalls = (re, nameOf, idxOf, skipDot = false) => {
    for (const m of masked.matchAll(re)) {
      const prev = skipDot ? masked.slice(0, m.index).trimEnd() : "";
      if (skipDot && (prev.endsWith(".") || /\bfunc\s+$/.test(prev))) continue;
      const args = readArgs(stripped, masked, m.index + m[0].length - 1);
      const idx = idxOf(m);
      if (!args || args.length <= idx) continue;
      const binRaw = args[idx].trim();
      const cs = resolveGoStringCandidates(binRaw, bindings);
      const hit =
        cs.some(isGitBinaryName) ||
        (cs.some(isShellBinaryName) &&
          args
            .slice(idx + 1)
            .some((a) =>
              resolveGoStringCandidates(a, bindings).some(isGitShellCommand),
            ));
      if (hit) push(m.index, nameOf(m), binRaw);
    }
  };
  for (const a of execAliases) {
    const ea = escapeRegex(a);
    scanCalls(
      new RegExp(`\\b${ea}\\.(Command|CommandContext)\\s*\\(`, "g"),
      (m) => `${a}.${m[1]}`,
      (m) => (m[1] === "CommandContext" ? 1 : 0),
    );
    for (const m of masked.matchAll(new RegExp(`\\b${ea}\\.Cmd\\s*\\{`, "g"))) {
      const o = m.index + m[0].length - 1;
      const c = findBalanced(masked, o, "{", "}");
      if (c < 0) continue;
      for (const f of splitTopLevelOp(stripped.slice(o + 1, c), ",")) {
        const pm = /^\s*Path\s*:\s*([\s\S]+)$/.exec(f);
        if (
          pm &&
          resolveGoStringCandidates(pm[1], bindings).some(isGitBinaryName)
        )
          push(m.index, `${a}.Cmd{Path:...}`, pm[1].trim());
      }
    }
  }
  for (const vm of vmAliases)
    scanCalls(
      new RegExp(`\\b${escapeRegex(vm)}\\.NewCommandContext\\s*\\(`, "g"),
      () => `${vm}.NewCommandContext`,
      () => 1,
    );
  if (dotExec)
    scanCalls(
      /\b(Command|CommandContext)\s*\(/g,
      (m) => m[1],
      (m) => (m[1] === "CommandContext" ? 1 : 0),
      true,
    );
  for (const [alias, kind] of fnAliases.entries())
    scanCalls(
      new RegExp(`\\b${escapeRegex(alias)}\\s*\\(`, "g"),
      () => alias,
      () => (kind === "Command" ? 0 : 1),
      true,
    );
  return hits.sort((a, b) => a.matchIndex - b.matchIndex);
}

// --- Go lookup & live-match utilities ---

export function loadGoFileChecked(repoRoot, relPath, fail) {
  const abs = path.join(repoRoot, relPath);
  if (!fs.existsSync(abs)) {
    fail(relPath, "Required Go security file is missing.");
    return null;
  }
  const raw = fs.readFileSync(abs, "utf8");
  const [stripped, masked] = [stripGoComments(raw), maskGoLiterals(raw)];
  return { relPath, raw, stripped, masked, fns: extractGoFunctions(raw) };
}

export const findGoFn = (fns, name, re = null) =>
  fns.find((f) => f.name === name && (!re || re.test(f.receiver ?? ""))) ??
  null;

export function hasLiveFileMatch(rawText, maskedText, pat) {
  if (!rawText || !maskedText) return false;
  const f = pat.flags.includes("g") ? pat.flags : `${pat.flags}g`;
  for (const m of rawText.matchAll(new RegExp(pat.source, f))) {
    const end = m.index + m[0].length;
    if (
      maskedText[m.index] === rawText[m.index] &&
      maskedText[end - 1] === rawText[end - 1]
    )
      return true;
  }
  return false;
}

export const hasLiveGoMatch = (fn, pat) =>
  Boolean(fn) && hasLiveFileMatch(fn.liveRawBody, fn.liveCodeBody, pat);

export const hasLiveGoCalls = (fn, names) =>
  Boolean(fn) &&
  names
    .split(" ")
    .every((n) =>
      new RegExp(`\\b${escapeRegex(n)}\\s*\\(`).test(fn.liveCodeBody),
    );
