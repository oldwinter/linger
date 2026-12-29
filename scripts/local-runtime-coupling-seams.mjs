// Wave 3 P1-11: C-Style Token/Statement AST Analyzer & Seam 1 Checker.
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

export const GIB_BYTES = 1024 ** 3;
export const SAFE_24GIB_CEILING_BYTES = 15.5 * GIB_BYTES;
export const G1_NEW_FILE_MAX_LINES = 1000;
export const THINK_GEARS_CONCISE_MAX_LINES = 450;
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

const LD = "apps/computer/local-daemon";
const MARKER = "<!-- LINGER_STATIC_PREFIX_END -->";
const REGEX_PRE =
  /^(?:[([{,;:=!?+\-*/%<>&|^~]|===?|!==?|<=|>=|&&|\|\||\?\?|[+\-*/%]=|<<|>>|=>|return|throw|case|typeof|void|delete|in|of|await|yield|else|do)$/;
const GO_NO_END =
  /^(?:func|struct|interface|map|chan|go|defer|case|default|else|for|if|switch|select|var|const|type|package|import|range)$/;
const JS_NO_END =
  /^(?:const|let|var|function|export|import|typeof|void|delete|new|await|yield|case|else|if|for|while|switch|do|in|instanceof|of)$/;
const JS_CONT =
  /^(?:\.|\?\.|[([?:,]|&&|\|\||\?\?|[+\-*/%]|===?|!==?|<=?|>=?|=|=>|in|instanceof)$/;
const END_ATOMS = new Set(") ] } ++ --".split(" "));
const END_JUMPS = new Set("return break continue fallthrough".split(" "));
const GO_LEX_RE =
  /(\s+)|(\/\/[^\n]*)|(\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`)|(===|!==|\.\.\.|<<=|>>=|&\^=|==|!=|<=|>=|&&|\|\||\?\?|\?\.|:=|\+=|-=|\*=|\/=|%=|<<|>>|&\^|<-|=>|\+\+|--|[A-Za-z_$][\w$]*|\d[\w.]*|[\s\S])/y;
const JS_LEX_RE =
  /(\s+)|(\/\/[^\n]*)|(\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(===|!==|\.\.\.|<<=|>>=|==|!=|<=|>=|&&|\|\||\?\?|\?\.|\+=|-=|\*=|\/=|%=|<<|>>|=>|\+\+|--|[A-Za-z_$][\w$]*|\d[\w.]*|[\s\S])/y;
const SEG_KINDS = ["", "ws", "line_comment", "block_comment", "str"];

export const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export const roundMs = (ms) => Math.round(Math.max(0, ms) * 1000) / 1000;
export const isObj = (v) =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);
export const inRange = (n, lo, hi) =>
  typeof n === "number" && n >= lo && n <= hi;
export const hits = (s, re) => (s ? [...s.matchAll(re)].length : 0);
export const has = (s, spec) =>
  Boolean(s) && spec.split("|").every((t) => s.includes(t));
export const isIdent = (t) =>
  typeof t === "string" && /^[A-Za-z_$][\w$]*$/.test(t);
export const validVars = (...vs) => vs.every((v) => isIdent(v) && v !== "_");
const expandRel = (r) => (r.startsWith("@/") ? `${LD}/${r.slice(2)}` : r);

export function countLines(s) {
  if (!s.length) return 0;
  const n = s.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  return (n.endsWith("\n") ? n.slice(0, -1) : n).split("\n").length;
}

export function isStrictAscii(s) {
  for (let i = 0; i < s.length; i += 1)
    if (s.charCodeAt(i) > 0x7f) return false;
  return true;
}

function scanSource(src, lang = "go") {
  const segs = [];
  const re = lang === "go" ? GO_LEX_RE : JS_LEX_RE;
  for (let i = 0, prev = "", n = src.length; i < n; ) {
    const slash = src[i] === "/" && src[i + 1] !== "/" && src[i + 1] !== "*";
    if (lang === "js" && slash && (!prev || REGEX_PRE.test(prev))) {
      let j = i + 1;
      for (let cls = false; j < n; j += 1) {
        if (src[j] === "\\") j += 1;
        else if (src[j] === "[" && !cls) cls = true;
        else if (src[j] === "]" && cls) cls = false;
        else if (src[j] === "/" && !cls) {
          for (j += 1; j < n && /[a-z]/i.test(src[j]); ) j += 1;
          break;
        }
      }
      prev = src.slice(i, (i = Math.min(j, n)));
      segs.push({ k: "regex", text: prev });
      continue;
    }
    re.lastIndex = i;
    const m = re.exec(src);
    i = re.lastIndex;
    const idx = m.findIndex((v, g) => g > 0 && g < 5 && Boolean(v));
    const k = idx > 0 ? SEG_KINDS[idx] : "tok";
    segs.push({ k, text: m[0] });
    if (k === "str" || k === "tok") prev = m[0];
  }
  return segs;
}

export const stripCStyleComments = (src, lang = "go") =>
  scanSource(String(src ?? ""), lang)
    .map((g) =>
      g.k === "line_comment"
        ? ""
        : g.k === "block_comment"
          ? g.text.replace(/[^\n]/g, "")
          : g.text,
    )
    .join("");

export function extractFunctionBody(code, sigRe, lang = "go") {
  if (!code) return null;
  const toSpace = (g) =>
    g.k === "tok" || g.k === "ws" ? g.text : g.text.replace(/[^\n]/g, " ");
  const mask = scanSource(code, lang).map(toSpace).join("");
  const m = sigRe.exec(mask);
  if (!m) return null;
  let i = m.index + m[0].length;
  for (let p = hits(m[0], /\(/g) - hits(m[0], /\)/g); i < mask.length; i += 1) {
    if (mask[i] === "(" || mask[i] === ")")
      p = Math.max(0, p + (mask[i] === "(" ? 1 : -1));
    else if (mask[i] === "{" && p === 0) break;
    else if (mask[i] === ";" && p === 0) return null;
  }
  for (let start = i, d = 0; i < mask.length; i += 1) {
    if (mask[i] === "{") d += 1;
    else if (mask[i] === "}" && --d === 0) return code.slice(start, i + 1);
  }
  return null;
}

export function tokenizeCode(src, lang = "go") {
  const out = [];
  let nl = false;
  for (const g of scanSource(String(src ?? ""), lang)) {
    if (g.k === "ws" || g.k === "line_comment" || g.k === "block_comment")
      nl ||= g.text.includes("\n");
    else {
      out.push({ t: g.text, nl, k: g.k });
      nl = false;
    }
  }
  return out;
}

function findMatch(toks, idx, open, close) {
  for (let i = idx, d = 0; i < toks.length; i += 1) {
    if (toks[i].t === open) d += 1;
    else if (toks[i].t === close && --d === 0) return i;
  }
  return -1;
}

function stepDepth(d, t) {
  d.p = Math.max(0, d.p + (t === "(" ? 1 : t === ")" ? -1 : 0));
  d.b = Math.max(0, d.b + (t === "[" ? 1 : t === "]" ? -1 : 0));
  d.c = Math.max(0, d.c + (t === "{" ? 1 : t === "}" ? -1 : 0));
}

const isZero = (d) => d.p === 0 && d.b === 0 && d.c === 0;
const texts = (arr) => arr.map((x) => x.t);

function findGoHeaderBrace(toks, start) {
  const d = { p: 0, b: 0, c: 0 };
  for (let i = start, fn = false; i < toks.length; i += 1) {
    const t = toks[i].t;
    if (d.p === 0 && d.b === 0 && t === "func") fn = true;
    else if (d.p === 0 && d.b === 0 && t === "{") {
      if (toks[i - 1]?.t !== "struct" && !fn) return i;
      const e = findMatch(toks, i, "{", "}");
      if (e < 0) return -1;
      i = !fn && toks[e + 1]?.t === "{" ? findMatch(toks, e + 1, "{", "}") : e;
      fn = false;
      if (i < 0) return -1;
    } else stepDepth(d, t);
  }
  return -1;
}

function canEndStmt(tok, nx, lang) {
  const t = tok.t;
  const atom = END_ATOMS.has(t) || tok.k === "str" || /^\d/.test(t);
  if (lang === "go")
    return END_JUMPS.has(t) || atom || (isIdent(t) && !GO_NO_END.test(t));
  if (END_JUMPS.has(t) || t === "throw") return true;
  return (
    !JS_CONT.test(nx) &&
    (atom || tok.k === "regex" || (isIdent(t) && !JS_NO_END.test(t)))
  );
}

export function splitDepthZero(toks, sep) {
  const idx = [];
  const d = { p: 0, b: 0, c: 0 };
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i].t ?? toks[i];
    stepDepth(d, t);
    if (t === sep && isZero(d)) idx.push(i);
  }
  return idx;
}

function readSimpleEnd(toks, start, lang) {
  const d = { p: 0, b: 0, c: 0 };
  for (let i = start; i < toks.length; i += 1) {
    stepDepth(d, toks[i].t);
    const nx = toks[i + 1];
    const ends =
      !nx || nx.t === ";" || (nx.nl && canEndStmt(toks[i], nx.t, lang));
    if (isZero(d) && ends) return i;
  }
  return toks.length - 1;
}

function extractCallbacks(stmtToks, lang) {
  const out = [];
  for (let i = 0; i < stmtToks.length; i += 1) {
    const t = stmtToks[i].t;
    const nx = stmtToks[i + 1]?.t;
    let open = lang === "js" && t === "=>" && nx === "{" ? i + 1 : -1;
    if (lang === "go" && t === "func" && nx === "(") {
      const pEnd = findMatch(stmtToks, i + 1, "(", ")");
      if (pEnd < 0) continue;
      const rOpen = stmtToks[pEnd + 1]?.t === "(";
      open = rOpen ? findMatch(stmtToks, pEnd + 1, "(", ")") + 1 : pEnd + 1;
      while (open > 0 && open < stmtToks.length && stmtToks[open].t !== "{")
        open += 1;
    }
    const isBrace = open >= 0 && stmtToks[open]?.t === "{";
    const end = isBrace ? findMatch(stmtToks, open, "{", "}") : -1;
    if (end > open) {
      const body = parseTokens(stmtToks.slice(open + 1, end), lang);
      out.push({ head: texts(stmtToks.slice(0, open)), body });
      i = end;
    }
  }
  return out;
}

function parseSwitchCases(inner, lang) {
  const marks = [];
  const d = { p: 0, b: 0, c: 0 };
  for (let i = 0, q = 0; i < inner.length; i += 1) {
    const t = inner[i].t;
    stepDepth(d, t);
    if (!isZero(d)) continue;
    if (t === "case" || t === "default") {
      marks.push({ kind: t, s: i, c: -1 });
      q = 0;
    } else if (marks.at(-1)?.c === -1) {
      if (t === "?") q += 1;
      else if (t === ":" && q > 0) q -= 1;
      else if (t === ":") marks.at(-1).c = i;
    }
  }
  const valid = marks.filter((m) => m.c > m.s);
  return valid.map((m, k) => ({
    kind: m.kind,
    cond: texts(inner.slice(m.s + 1, m.c)),
    body: parseTokens(
      inner.slice(m.c + 1, valid[k + 1]?.s ?? inner.length),
      lang,
    ),
  }));
}

function parseClause(toks, pos, lang) {
  if (toks[pos]?.t === "{") {
    const cb = findMatch(toks, pos, "{", "}");
    const block = cb < 0 ? null : parseTokens(toks.slice(pos + 1, cb), lang);
    return block ? { block, nextIdx: cb + 1 } : null;
  }
  const one = parseStmtAt(toks, pos, lang);
  return {
    block: one ? [one.node] : [],
    nextIdx: one ? one.nextIdx : toks.length,
  };
}

function findCtlOpen(toks, i, lang) {
  if (lang !== "js") return findGoHeaderBrace(toks, i + 1);
  const cp = toks[i + 1]?.t === "(" ? findMatch(toks, i + 1, "(", ")") : -1;
  return cp >= 0 && toks[cp + 1]?.t === "{" ? cp + 1 : -1;
}

function parseStmtAt(toks, pos, lang) {
  let i = pos;
  while (toks[i]?.t === ";") i += 1;
  if (i >= toks.length) return null;
  const kw = toks[i].t;
  if (kw === "if") {
    let init = [];
    let cond;
    let thenRes;
    if (lang === "js") {
      const cp = toks[i + 1]?.t === "(" ? findMatch(toks, i + 1, "(", ")") : -1;
      if (cp < 0) return null;
      cond = texts(toks.slice(i + 2, cp));
      thenRes = parseClause(toks, cp + 1, lang);
    } else {
      const ob = findGoHeaderBrace(toks, i + 1);
      if (ob < 0) return null;
      const hdr = toks.slice(i + 1, ob);
      const semi = splitDepthZero(hdr, ";")[0] ?? -1;
      init = semi >= 0 ? texts(hdr.slice(0, semi)) : [];
      cond = texts(semi >= 0 ? hdr.slice(semi + 1) : hdr);
      thenRes = parseClause(toks, ob, lang);
    }
    if (!thenRes) return null;
    const thenBlock = thenRes.block;
    let nextIdx = thenRes.nextIdx;
    let elseBlock = [];
    if (toks[nextIdx]?.t === "else") {
      const el = parseClause(toks, nextIdx + 1, lang);
      if (!el) return null;
      elseBlock = el.block;
      nextIdx = el.nextIdx;
    }
    return { node: { kind: "if", init, cond, thenBlock, elseBlock }, nextIdx };
  }
  if (kw === "switch" || kw === "select" || kw === "for") {
    const ob = findCtlOpen(toks, i, lang);
    const cb = ob >= 0 ? findMatch(toks, ob, "{", "}") : -1;
    if (cb >= 0) {
      const [inner, header] = [
        toks.slice(ob + 1, cb),
        texts(toks.slice(i + 1, ob)),
      ];
      const node =
        kw === "for"
          ? { kind: "for", header, body: parseTokens(inner, lang) }
          : { kind: kw, header, cases: parseSwitchCases(inner, lang) };
      return { node, nextIdx: cb + 1 };
    }
  }
  const end = readSimpleEnd(toks, i, lang);
  let nextIdx = end + 1;
  while (toks[nextIdx]?.t === ";") nextIdx += 1;
  const slice = toks.slice(i, end + 1);
  if (kw === "return")
    return { node: { kind: "return", expr: texts(slice.slice(1)) }, nextIdx };
  const callbacks = extractCallbacks(slice, lang);
  return { node: { kind: "stmt", tokens: texts(slice), callbacks }, nextIdx };
}

function parseTokens(toks, lang) {
  const out = [];
  for (let i = 0; i < toks.length; ) {
    const res = parseStmtAt(toks, i, lang);
    if (!res) break;
    out.push(res.node);
    i = res.nextIdx > i ? res.nextIdx : i + 1;
  }
  return out;
}

export function parseBlockStatements(blockCode, lang = "go") {
  if (!blockCode) return [];
  const toks = tokenizeCode(blockCode, lang);
  const trimmed =
    toks[0]?.t === "{" && toks.at(-1)?.t === "}" ? toks.slice(1, -1) : toks;
  return parseTokens(trimmed, lang);
}

function unwrapParens(arr) {
  let cur = arr;
  while (cur.length >= 2 && cur[0] === "(" && cur.at(-1) === ")") {
    let [d, ok] = [0, true];
    for (let i = 0; i < cur.length; i += 1) {
      if (cur[i] === "(") d += 1;
      else if (cur[i] === ")" && --d === 0 && i < cur.length - 1) ok = false;
    }
    if (!ok) break;
    cur = cur.slice(1, -1);
  }
  return cur;
}

export const tokTexts = (s, lang = "go") =>
  tokenizeCode(s, lang).map((x) => x.t);

export function eqToks(actual, expectedStr, lang = "go") {
  if (!Array.isArray(actual)) return false;
  const a = unwrapParens(actual);
  const b = unwrapParens(tokTexts(expectedStr, lang));
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function hasSubseq(hay, needleStr, lang = "go") {
  const n = tokTexts(needleStr, lang);
  if (!Array.isArray(hay) || !n.length || hay.length < n.length) return false;
  for (let i = 0; i <= hay.length - n.length; i += 1)
    if (n.every((v, j) => hay[i + j] === v)) return true;
  return false;
}

export function collectNodes(stmts, pred) {
  const out = [];
  const walk = (list) => {
    for (const s of list ?? []) {
      if (pred(s)) out.push(s);
      if (s.kind === "if") [s.thenBlock, s.elseBlock].forEach(walk);
      else if (s.kind === "for") walk(s.body);
      else if (s.kind === "switch" || s.kind === "select")
        s.cases.forEach((cs) => walk(cs.body));
    }
  };
  walk(stmts);
  return out;
}

export const collectReturns = (stmts) =>
  collectNodes(stmts, (s) => s.kind === "return");
export const isRet = (s, expr, lang = "go") =>
  s?.kind === "return" && eqToks(s.expr, expr, lang);
export const isStmt = (s, code, lang = "go") =>
  s?.kind === "stmt" && eqToks(s.tokens, code, lang);
export const hasStmt = (list, code, lang = "go") =>
  (list ?? []).some((s) => isStmt(s, code, lang));
export const hasRet = (list, expr, lang = "go") =>
  (list ?? []).some((s) => isRet(s, expr, lang));
export function isIfGuard(s, cond, retExpr, lang = "go") {
  if (s?.kind !== "if" || s.elseBlock.length || !eqToks(s.cond, cond, lang))
    return false;
  if (retExpr === null) return s.thenBlock.at(-1)?.kind === "return";
  return s.thenBlock.length === 1 && isRet(s.thenBlock[0], retExpr, lang);
}
export const countIf = (stmts, cond, bodyOk, lang = "go") =>
  collectNodes(
    stmts,
    (s) =>
      s.kind === "if" && eqToks(s.cond, cond, lang) && (!bodyOk || bodyOk(s)),
  ).length;
export const secondReturnElem = (expr) => {
  const commas = splitDepthZero(expr, ",");
  return commas.length ? expr.slice(commas[0] + 1) : [];
};
export const goFn = (code, name) =>
  extractFunctionBody(
    code,
    new RegExp(`\\bfunc(?:\\s*\\([^)]+\\))?\\s+${name}\\s*\\(`),
  );
export const goStmts = (code, name) =>
  parseBlockStatements(goFn(code, name), "go");
export const jsFnStmts = (code, name) => {
  const body = extractFunctionBody(
    code,
    new RegExp(`\\bfunction\\s+${name}\\s*\\(`),
    "js",
  );
  return parseBlockStatements(body, "js");
};

export function parseGoUintExpr(raw) {
  const toks = String(raw ?? "")
    .trim()
    .match(/<<|[+\-*()]|0x[0-9a-f_]+|\d[\d_]*|\S+/gi);
  if (!toks?.length) return null;
  let p = 0;
  const precOf = (op) =>
    op === "*" || op === "<<" ? 2 : op === "+" || op === "-" ? 1 : 0;
  function parse(prec) {
    const t = toks[p++];
    let l = null;
    if (t === "(") {
      const inner = parse(0);
      if (inner !== null && toks[p++] === ")") l = inner;
    } else if (t && /^(?:0x[0-9a-f_]+|\d[\d_]*)$/i.test(t))
      l = BigInt(t.replaceAll("_", ""));
    while (l !== null && precOf(toks[p]) > prec) {
      const [op, r] = [toks[p++], parse(precOf(toks[p]))];
      if (r === null || (op === "<<" && (r < 0n || r > 62n))) return null;
      l =
        op === "<<" ? l << r : op === "*" ? l * r : op === "+" ? l + r : l - r;
    }
    return l;
  }
  const val = parse(0);
  return val !== null && p === toks.length && val >= 0n ? Number(val) : null;
}

export const goConst = (code, name) => {
  const m = code
    ? new RegExp(`\\b${name}\\b(?:\\s+u?int(?:64)?)?\\s*=\\s*([^\\n]+)`).exec(
        code,
      )
    : null;
  return m ? parseGoUintExpr(m[1]) : null;
};

function readRawFile(root, rel, id, violations) {
  const full = expandRel(rel);
  const abs = path.join(root, full);
  try {
    const st = fs.lstatSync(abs);
    if (st.isFile() && !st.isSymbolicLink())
      return fs.readFileSync(abs, "utf8");
    violations.push(`[${id}] ${full}: not a regular file`);
  } catch {
    violations.push(`[${id}] ${full}: missing contract file`);
  }
  return null;
}

function readGoFamilyDir(root, relDir, prefix, id, violations) {
  const dir = expandRel(relDir);
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
  } catch {
    violations.push(`[${id}] ${dir}: missing package directory`);
    return { files: {}, code: "", count: 0 };
  }
  const names = entries
    .filter(
      (e) => e.isFile() && !e.isSymbolicLink() && e.name.startsWith(prefix),
    )
    .map((e) => e.name)
    .filter((n) => n.endsWith(".go") && !n.endsWith("_test.go"))
    .sort(cmp);
  const files = {};
  let code = "";
  for (const n of names) {
    const s = readRawFile(root, `${dir}/${n}`, id, violations);
    if (s === null) continue;
    files[n] = countLines(s);
    code += `\n${stripCStyleComments(s)}`;
  }
  if (!names.length) violations.push(`[${id}] ${dir}/${prefix}*.go: missing`);
  return { files, code, count: names.length };
}

export function createSeamCtx(id, root) {
  const t0 = performance.now();
  const [violations, contracts] = [[], {}];
  const check = (ok, msg) =>
    ok ? true : (violations.push(`[${id}] ${msg}`), false);
  const rule = (key, ok) => (contracts[key] = check(ok, `${key} failed`));
  const raw = (rel) => readRawFile(root, rel, id, violations);
  const go = (rel) => {
    const s = raw(rel);
    return s === null ? null : stripCStyleComments(s, "go");
  };
  const family = (d, pre) => readGoFamilyDir(root, d, pre, id, violations);
  const done = () => ({
    id,
    status: violations.length ? "fail" : "pass",
    duration_ms: roundMs(performance.now() - t0),
    contracts,
    violations,
  });
  return { violations, contracts, check, rule, raw, go, family, done };
}

function verifyAssembleOmlxPrompt(res) {
  const st = goStmts(res, "AssembleOMLXWarmupSystemPrompt");
  const [bVar, , , , hVar] = st[0]?.kind === "if" ? st[0].init : [];
  const sec = goFn(res, "assembleStaticSystemPromptSection") ?? "";
  const cut = `${bVar}, _, ${hVar} := strings.Cut(staticPart, StaticPrefixEndMarker)`;
  const ret =
    "assembleStaticSystemPromptSection(staticPart, daemonStaticGuides)";
  const secClean =
    Boolean(sec) &&
    !sec.includes("StaticPrefixEndMarker") &&
    !sec.includes(MARKER);
  return [
    st.length === 2 && st[0].kind === "if" && !st[0].elseBlock.length,
    validVars(bVar, hVar) && secClean,
    eqToks(st[0].init, cut) && eqToks(st[0].cond, hVar),
    st[0].thenBlock.length === 1 &&
      isStmt(st[0].thenBlock[0], `staticPart = ${bVar}`),
    isRet(st[1], ret),
  ].every(Boolean);
}

function verifyWarmupMeasuredReturns(pi) {
  if (!pi || pi.includes(MARKER)) return false;
  const nonNil = (r) => secondReturnElem(r.expr)[0] !== "nil";
  const wraps = (fn) => {
    const st = goStmts(pi, fn);
    const tail = st.at(-1);
    const okTail =
      tail?.kind === "return" && tail.expr[0] === "warmupPiPrefixCore";
    return okTail && collectReturns(st.slice(0, -1)).every(nonNil);
  };
  const core = goStmts(pi, "warmupPiPrefixCore");
  const fns = ["WarmupPiPrefixWithResult", "WarmupPiOMLXPrefixWithResult"];
  return (
    fns.every(wraps) &&
    isRet(core.at(-1), "int(totalPromptTokens), nil") &&
    collectReturns(core.slice(0, -1)).every(nonNil)
  );
}

export function checkSeam1PrefixWarmupParity(root = DEFAULT_REPO_ROOT) {
  const c = createSeamCtx("seam_1_omlx_prefix_warmup", root);
  const omlx = c.go("@/cmd/linger-computer-daemon/omlx_prefix_warmup.go");
  const res = c.go("@/internal/linger/context/resolver.go");
  const pi = c.go("@/internal/provider/native/pi_prefix_warmup.go");
  const lib = c.go("@/internal/localmodels/prefix_warmup.go");
  const room = c.go("@/internal/daemon/room_prefix_warmup.go");
  const warm = goStmts(omlx, "Warmup");
  const pAsm = "assembled := lingercontext.AssembleOMLXWarmupSystemPrompt(";
  const pWrite = "os.WriteFile(instructionsPath, []byte(assembled), 0o600)";
  const callsAsm =
    collectNodes(warm, (s) => hasSubseq(s.tokens, pAsm)).length === 1 &&
    collectNodes(warm, (s) => hasSubseq(s.init ?? s.tokens, pWrite)).length ===
      1;
  const noBadCall = !/\bAssembleWarmupSystemPrompt\s*\(/.test(omlx ?? "");
  const noLeak =
    Boolean(omlx) &&
    !omlx.includes(MARKER) &&
    !omlx.includes("StaticPrefixEndMarker") &&
    noBadCall;
  c.rule(
    "marker_stripped_in_omlx_warmup",
    callsAsm && noLeak && verifyAssembleOmlxPrompt(res),
  );
  const gdnOk =
    has(omlx, "UnifiedMemory24GiBThresholdBytes|IsOMLXHybridGDNModel") &&
    countIf(warm, "!constrained24GB") === 1 &&
    countIf(warm, "forkedGDN") >= 1;
  c.rule("constrained_24gib_single_meta_and_gdn_fork", gdnOk);
  c.rule("warmup_returns_measured_tokens", verifyWarmupMeasuredReturns(pi));
  const isOkCase = (cs) =>
    cs.kind === "case" && eqToks(cs.cond, "done && err == nil");
  const okCases = collectNodes(
    goStmts(lib, "runPrefixWarmup"),
    (s) => s.kind === "switch",
  ).flatMap((sw) => sw.cases.filter(isOkCase));
  const pCanRec =
    "l.canRecordPrefixWarmedLocked(target.ModelID, fp, verifyLive)";
  const hasWrite = (s) =>
    hasStmt(s.thenBlock, "l.prefixWarmed[target.ModelID] = fp");
  const libSafe =
    hits(lib, /\bl\.prefixWarmed\[[^\]]+\]\s*=[^=]/g) === 1 &&
    okCases.length === 1 &&
    countIf(okCases[0].body, pCanRec, hasWrite) === 1;
  const rCond =
    "err == nil && warmCtx.Err() == nil && warmedTokens > 0 && !d.roomWarmupBlockedLocked()";
  const pPut = "putBoundedTTLMap(&d.roomWarmupWarmed,";
  const hasPut = (s) => s.thenBlock.some((st) => hasSubseq(st.tokens, pPut));
  const putCnt = hits(room, /putBoundedTTLMap\s*\(\s*&d\.roomWarmupWarmed\b/g);
  const rawCnt = hits(room, /\bd\.roomWarmupWarmed\[[^\]]+\]\s*=[^=]/g);
  const roomSafe =
    Boolean(room) &&
    !room.includes(MARKER) &&
    putCnt === 1 &&
    rawCnt === 0 &&
    countIf(goStmts(room, "runRoomPrefixWarmup"), rCond, hasPut) === 1;
  c.rule("transient_error_never_poisons_prefix_warmed", libSafe && roomSafe);
  return c.done();
}
