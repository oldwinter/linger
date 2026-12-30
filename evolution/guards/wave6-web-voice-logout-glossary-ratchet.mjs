#!/usr/bin/env node
// Guard 71: Wave 6 Web Voice Safety Bridge (#2167), zh-CN Banned Glossary
// Terms (#2171), and Logout Cross-Tenant Storage Isolation (#2166).
// Pure Node.js built-ins only; English-only source (Unicode escapes for CJK).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  REPO_ROOT_DEFAULT,
  escapeRegex,
  loadGuardBaseline,
  splitTopLevelOp,
  stripDeadFalseBranches,
  unwrapOuterParens,
} from "./wave4-static-analysis-helpers.mjs";

export const GUARD_ID = "wave6-web-voice-logout-glossary-ratchet";
export const LEGAL_VOICE_RISK_VALUES = Object.freeze(["confirm", "never"]);
const LEGAL_RISK_SET = new Set(LEGAL_VOICE_RISK_VALUES);

const mkTerm = (id, label, pattern) => Object.freeze({ id, label, pattern });
export const BANNED_ZH_CN_GLOSSARY_TERMS = Object.freeze([
  mkTerm("routine_legacy", "U+4F8B U+884C", /\u4f8b\u884c/g),
  mkTerm("tts_model", "TTS U+6A21 U+578B", /tts\s*\u6a21\u578b/gi),
  mkTerm(
    "proxy_delivery",
    "U+4EE3U+7406U+4EA4U+4ED8",
    /\u4ee3\u7406\u4ea4\u4ed8/g,
  ),
]);

const REL = Object.freeze({
  voiceBridge: "apps/web/src/features/rooms/chat/voice-mode/voice-ui-bridge.ts",
  authState: "apps/web/src/features/auth/local-authenticated-state.ts",
  prefKeys: "apps/web/src/lib/local-preference-keys.ts",
  useLogout: "apps/web/src/features/auth/use-logout.ts",
  authRuntime: "apps/web/src/app/teamhub-authentication-runtime.ts",
  webSrc: "apps/web/src",
  primaryZhCn: "apps/web/src/i18n/locales/zh-CN.json",
});
const ZH_CN_ROOTS = Object.freeze(["apps/web/src/i18n", "apps/desktop/src"]);
const EXCL_TS_DIRS = new Set(
  "__mocks__ __tests__ node_modules test tests".split(" "),
);
const EXCL_LOCALE_DIRS = new Set([...EXCL_TS_DIRS, "fixtures", "testdata"]);
const EXCL_TS_FILE_RE =
  /(?:\.(?:test|spec|stories|fixtures|test-support)\.(?:ts|tsx)|(?:-test-helpers?|-fixtures?)\.(?:ts|tsx))$/;
const ZH_CN_FILE_RE = /(?:^|\.)zh-CN\.json$/i;
const EXCL_LOCALE_FILE_RE = /\.(?:test|spec|fixture|fixtures)\.zh-CN\.json$/i;
const EXPR_LEAD_KW = new Set(
  "await case delete do else in instanceof new of return throw typeof void yield".split(
    " ",
  ),
);
const SENSITIVE_KEY_RE =
  /(?:^|[^a-z0-9])(?:(?:access|refresh|id|auth|session|bearer|csrf|xsrf|jwt|oauth|login|secret)[_.-]?token|token|jwt|(?:api|auth|private|secret|signing|encryption|master|session)[_.-]?key|(?:client|auth|session|api|oauth|webhook|signing|shared)[_.-]?secret|secret|(?:session|auth)[_.-]?id|(?:auth|session)[_.-]?cookie|bearer|credentials?|authorization|(?:(?:user|account|login|admin)[_.-]?)?pass(?:word|wd|phrase))(?:$|[^a-z0-9])/i;
const LOGOUT_CLEARERS =
  "clearAccountPreferenceKeys removePreferenceKeys clearRoomDrafts clearLocalDecisionDrafts clearWorkflowTemplates clearAllPocketNoteDrafts clearAllSpeakerNames clearAllActionHomeLocalState clearAllTeachTaskStorage clearAllSyncDeliveryReceipts clearLocalQueuedPromptsStorage".split(
    " ",
  );

const isIdStart = (c) => Boolean(c && /[A-Za-z_$]/.test(c));
const isIdChar = (c) => Boolean(c && /[A-Za-z0-9_$]/.test(c));
const isJsxChar = (c) => Boolean(c && /[A-Za-z0-9_$.:-]/.test(c));
const isExprLead = (sig, w) =>
  !sig || "([{:;,=!&|?+-*%^~<>".includes(sig) || EXPR_LEAD_KW.has(w);
const isValidCap = (n) => Number.isSafeInteger(n) && n >= 0;
const maskSpan = (s, a, b) => s.slice(a, b).replace(/[^\n]/g, " ");
const readWhile = (s, i, p) => {
  while (i < s.length && p(s[i])) i += 1;
  return i;
};
const lineAt = (s, idx) => {
  let l = 1;
  for (let i = 0; i < idx && i < s.length; i += 1)
    if (s.charCodeAt(i) === 10) l += 1;
  return l;
};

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

function findBalanced(m, openIdx, openCh, closeCh) {
  if (openIdx < 0 || m[openIdx] !== openCh) return -1;
  let d = 0;
  for (let i = openIdx; i < m.length; i += 1) {
    if (m[i] === openCh) d += 1;
    else if (m[i] === closeCh && --d === 0) return i;
  }
  return -1;
}

function hasLiveRawMatch(fn, pat) {
  if (!fn) return false;
  const f = pat.flags.includes("g") ? pat.flags : `${pat.flags}g`;
  for (const m of fn.liveRawBody.matchAll(new RegExp(pat.source, f))) {
    const end = m.index + m[0].length;
    if (
      fn.liveCodeBody[m.index] === fn.liveRawBody[m.index] &&
      fn.liveCodeBody[end - 1] === fn.liveRawBody[end - 1]
    )
      return true;
  }
  return false;
}

const hasCalls = (fn, names) =>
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
 * interiors, and extracts JSX opening/self-closing tags when `jsx: true`.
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
  let stripped = "";
  let masked = "";
  let i = 0;
  let curLine = 1;
  let budget = Math.max(1024, n);
  let prevSig = "";
  let prevWord = "";
  const adv = (s, m = s) => {
    for (let k = 0; k < s.length; k += 1)
      if (s.charCodeAt(k) === 10) curLine += 1;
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
    if (nx === "/") while (end < n && source[end] !== "\n") end += 1;
    else {
      while (end < n && !(source[end] === "*" && source[end + 1] === "/"))
        end += 1;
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
    if (after !== ">" && after !== "/" && !/\s/.test(after)) return false;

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

function unquoteJsString(expr) {
  const s = unwrapOuterParens(expr);
  const q = s[0];
  if (s.length < 2 || (!`"'`.includes(q) && q !== "`") || s.at(-1) !== q)
    return null;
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
      const cands = parts.flatMap(
        (p) => extractResultStringLiterals(p).candidates,
      );
      return { definite: null, candidates: cands };
    }
  }
  return { definite: null, candidates: [] };
}

function walkFiles(repoRoot, relDir, excludedDirs, pred) {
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

// --- Surface A (#2167): Web Voice Safety Bridge & Risk Markers ---

function checkVoiceBridgeCore(repoRoot, err) {
  const abs = path.join(repoRoot, REL.voiceBridge);
  if (!fs.existsSync(abs)) {
    err("voice-ui-bridge-missing", REL.voiceBridge, "Missing bridge file.");
    return false;
  }
  const raw = fs.readFileSync(abs, "utf8");
  const { stripped, masked } = analyzeJsTsSource(raw, { jsx: false });
  let ok = true;
  const fail = (m) => {
    ok = false;
    err("voice-ui-bridge-core-safety-invariant", REL.voiceBridge, m);
  };
  const tm = stripped.match(/\bexport\s+type\s+VoiceRisk\s*=\s*([^;]+);/);
  const lits =
    tm && masked[tm.index] === stripped[tm.index]
      ? [
          ...new Set([...tm[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1])),
        ].sort()
      : null;
  if (!lits || lits.join(",") !== LEGAL_VOICE_RISK_VALUES.join(","))
    fail("VoiceRisk union must stay confirm|never.");
  const fn = (name) => extractJsTsFunctionBody(raw, name);
  const mk = fn("markedRisk");
  if (
    !mk ||
    !/\bdataset\.voiceRisk\b/.test(mk.liveCodeBody) ||
    !hasLiveRawMatch(mk, /"confirm"/) ||
    !hasLiveRawMatch(mk, /"never"/)
  )
    fail("markedRisk() must narrow dataset.voiceRisk to confirm|never.");
  const tg = fn("targetRisk");
  const mIdx = tg?.liveCodeBody.search(/\bmarkedRisk\s*\(/) ?? -1;
  const rIdx = tg?.liveCodeBody.search(/\bvoiceReadonly\b/) ?? -1;
  const fbs =
    "destructiveName.test extendedEnglishHighRiskName.test zhHighRiskName.test";
  const cfRe = /\breturn\s+riskyName\.test\s*\([^)]*\)\s*\?\s*"confirm"/;
  if (
    mIdx < 0 ||
    (rIdx >= 0 && mIdx >= rIdx) ||
    !hasCalls(tg, fbs) ||
    !hasLiveRawMatch(tg, /\breturn\s+"never"/) ||
    !hasLiveRawMatch(tg, cfRe)
  )
    fail("targetRisk() missing markedRisk precedence or EN+ZH fallbacks.");
  if (!hasCalls(fn("voiceRiskyTarget"), "targetRisk"))
    fail("voiceRiskyTarget() must call targetRisk().");
  const nvRe =
    /!\s*options\.riskyTargets\s*&&\s*targetRisk\s*\([^)]*\)\s*===\s*"never"\s*\)\s*\)\s*(?:\{\s*)?continue\b/;
  if (!hasLiveRawMatch(fn("collectVoiceElements"), nvRe)) {
    fail('collectVoiceElements() must continue on "never".');
  }
  const cl = fn("closeButton");
  const fRe =
    /\.filter\s*\(\s*\(?\s*\w+\s*\)?\s*=>\s*(?:\{\s*return\s+)?\bmarkedRisk\s*\(\s*\w+\s*\)\s*!==\s*"never"/;
  const fIdx = cl?.liveRawBody.search(fRe) ?? -1;
  const aIdx =
    cl?.liveRawBody.search(/hasAttribute\s*\(\s*"data-voice-close"/) ?? -1;
  if (fIdx < 0 || aIdx <= fIdx || !hasLiveRawMatch(cl, fRe))
    fail('closeButton() must filter "never" first.');
  return ok;
}

function checkSurfaceA(ctx) {
  const { repoRoot, webFiles, baseline, err, ratchetDown, metrics } = ctx;
  const R_LIT = "voice-risk-legal-literals";
  const R_CEIL = "voice-close-never-contradiction-ceiling";
  const R_CAP = "voice-close-never-invalid-baseline";
  metrics.voiceBridgeCoreOk = checkVoiceBridgeCore(repoRoot, err);
  const limits = baseline.web_voice_close_never_legacy_sites ?? {};
  const measured = {};
  let checked = 0;
  const checkLits = (lits, loc, label) => {
    for (const lit of lits) {
      checked += 1;
      if (!LEGAL_RISK_SET.has(lit))
        err(R_LIT, loc, `Invalid ${label} ${JSON.stringify(lit)}.`);
    }
  };

  for (const f of webFiles) {
    const raw = fs.readFileSync(f.absPath, "utf8");
    if (
      !raw.includes("data-voice-risk") &&
      !raw.includes("data-voice-close") &&
      !raw.includes("dataset.voiceRisk")
    )
      continue;
    const isTsx = f.relPath.endsWith(".tsx");
    const { stripped, masked, tags } = analyzeJsTsSource(raw, { jsx: isTsx });
    if (stripped.includes("data-voice-risk")) {
      for (const m of masked.matchAll(/\bsetAttribute\s*\(/g)) {
        const o = masked.indexOf("(", m.index);
        const c = findBalanced(masked, o, "(", ")");
        if (c < 0) continue;
        const args = splitTopLevelOp(stripped.slice(o + 1, c), ",");
        if (
          args.length >= 2 &&
          unquoteJsString(args[0]) === "data-voice-risk"
        ) {
          const lits = extractResultStringLiterals(args[1]).candidates;
          checkLits(lits, `${f.relPath}:${lineAt(raw, m.index)}`, "setAttr");
        }
      }
    }
    if (stripped.includes("dataset.voiceRisk")) {
      for (const m of stripped.matchAll(
        /\bdataset\.voiceRisk\s*=(?!=)\s*([^;\n]+)/g,
      )) {
        if (masked[m.index] === stripped[m.index]) {
          const lits = extractResultStringLiterals(m[1]).candidates;
          checkLits(lits, `${f.relPath}:${lineAt(raw, m.index)}`, "voiceRisk");
        }
      }
    }
    if (!isTsx) continue;

    const badLines = [];
    for (const tag of tags) {
      let [hasClose, defRisk] = [false, null];
      for (const a of tag.attributes) {
        if (a.name === "data-voice-close") {
          const v = a.kind === "expr" ? unwrapOuterParens(a.value) : null;
          if (v !== "undefined" && v !== "null" && v !== "false")
            hasClose = true;
        }
        if (a.name !== "data-voice-risk") continue;
        const loc = `${f.relPath}:${a.line}`;
        if (a.kind === "boolean") {
          checked += 1;
          err(R_LIT, loc, `Bare data-voice-risk on <${tag.tagName}>.`);
        } else {
          const res =
            a.kind === "string"
              ? { definite: a.value, candidates: [a.value] }
              : extractResultStringLiterals(a.value);
          if (res.definite !== null) defRisk = res.definite;
          checkLits(res.candidates, loc, `<${tag.tagName}>`);
        }
      }
      if (hasClose && defRisk === "never") badLines.push(tag.line);
    }
    if (badLines.length > 0) measured[f.relPath] = badLines.length;
    const cap = limits[f.relPath] ?? 0;
    if (badLines.length > cap) {
      const msg = `${badLines.length} close+never (L${badLines.join(",")}) > ${cap} (#2167).`;
      err(R_CEIL, f.relPath, msg);
    }
  }

  for (const [file, cap] of Object.entries(limits)) {
    const actual = measured[file] ?? 0;
    if (!isValidCap(cap)) err(R_CAP, file, `Bad cap ${cap}.`);
    else if (actual < cap) {
      const guard = `${GUARD_ID}:voice-close-never`;
      ratchetDown.push({ guard, file, baseline: cap, actual });
    }
  }
  metrics.staticVoiceRiskLiteralsChecked = checked;
  metrics.voiceCloseNeverSites = measured;
}

// --- Surface B (#2171): zh-CN Banned Glossary Terms Monotonic Ceiling ---

const zeroTerms = () =>
  Object.fromEntries(BANNED_ZH_CN_GLOSSARY_TERMS.map((t) => [t.id, 0]));

function countBannedJson(val, counts, samples, kp = "") {
  if (typeof val === "string") {
    for (const t of BANNED_ZH_CN_GLOSSARY_TERMS) {
      t.pattern.lastIndex = 0;
      const m = val.match(t.pattern);
      if (!m?.length) continue;
      counts[t.id] += m.length;
      if (samples[t.id].length < 5) samples[t.id].push(kp || "<root>");
    }
  } else if (Array.isArray(val)) {
    val.forEach((v, i) => countBannedJson(v, counts, samples, `${kp}[${i}]`));
  } else if (val && typeof val === "object") {
    for (const [k, v] of Object.entries(val))
      countBannedJson(v, counts, samples, kp ? `${kp}.${k}` : k);
  }
}

function checkSurfaceB(ctx) {
  const { repoRoot, baseline, err, ratchetDown, metrics } = ctx;
  const isZh = (n) => ZH_CN_FILE_RE.test(n) && !EXCL_LOCALE_FILE_RE.test(n);
  const zhFiles = ZH_CN_ROOTS.flatMap((r) =>
    walkFiles(repoRoot, r, EXCL_LOCALE_DIRS, isZh),
  ).sort((a, b) => a.relPath.localeCompare(b.relPath));
  metrics.zhCnFilesScanned = zhFiles.length;
  if (!zhFiles.length || !fs.existsSync(path.join(repoRoot, REL.primaryZhCn))) {
    err(
      "zh-cn-glossary-missing-locales",
      REL.primaryZhCn,
      `Found ${zhFiles.length}.`,
    );
    metrics.zhCnBannedTermCounts = {};
    return;
  }
  const validLimits = {};
  for (const [file, capObj] of Object.entries(
    baseline.zh_cn_banned_glossary_legacy_counts ?? {},
  )) {
    const norm = zeroTerms();
    let bad = false;
    for (const t of BANNED_ZH_CN_GLOSSARY_TERMS) {
      const cap = capObj?.[t.id] ?? 0;
      if (!isValidCap(cap)) {
        err("zh-cn-glossary-invalid-baseline", file, `Bad cap ${t.id}=${cap}.`);
        bad = true;
      } else norm[t.id] = cap;
    }
    if (!bad) validLimits[file] = norm;
  }
  const measured = {};
  for (const f of zhFiles) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(f.absPath, "utf8"));
    } catch (e) {
      err("zh-cn-glossary-valid-json", f.relPath, `Invalid JSON: ${e.message}`);
      continue;
    }
    if (parsed === null || typeof parsed !== "object") {
      err("zh-cn-glossary-valid-json", f.relPath, "Root must be object/array.");
      continue;
    }
    const counts = zeroTerms();
    const samples = Object.fromEntries(
      BANNED_ZH_CN_GLOSSARY_TERMS.map((t) => [t.id, []]),
    );
    countBannedJson(parsed, counts, samples);
    if (Object.values(counts).some((c) => c > 0)) measured[f.relPath] = counts;
    const capObj = validLimits[f.relPath] ?? zeroTerms();
    for (const t of BANNED_ZH_CN_GLOSSARY_TERMS) {
      if (counts[t.id] > capObj[t.id]) {
        const msg = `${t.id} (${t.label}) ${counts[t.id]} > ${capObj[t.id]} (${samples[t.id].join(", ")}) (#2171).`;
        err("zh-cn-banned-glossary-ceiling", f.relPath, msg);
      }
    }
  }
  for (const [file, normCap] of Object.entries(validLimits)) {
    const actual = measured[file] ?? zeroTerms();
    if (BANNED_ZH_CN_GLOSSARY_TERMS.some((t) => actual[t.id] < normCap[t.id])) {
      ratchetDown.push({
        guard: `${GUARD_ID}:zh-cn-banned-glossary`,
        file,
        baseline: normCap,
        actual,
      });
    }
  }
  metrics.zhCnBannedTermCounts = measured;
}

// --- Surface C (#2166): Zero Plaintext Token Storage & Logout Wiring ---

export function isSensitiveStorageKey(candidate) {
  if (!candidate || typeof candidate !== "string") return false;
  const snake = candidate
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
  return SENSITIVE_KEY_RE.test(snake);
}

function extractKeyParts(expr, constMap) {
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
  if (/^[A-Za-z_$]\w*$/.test(s))
    return constMap.has(s) ? [constMap.get(s), s] : [s];
  const litRe =
    /"([^"\n\\]*(?:\\.[^"\n\\]*)*)"|'([^'\n\\]*(?:\\.[^"\n\\]*)*)'/g;
  return [...s.matchAll(litRe)].map((m) => m[1] ?? m[2]);
}

function scanStorageWrites({ webFiles, err, metrics }) {
  let writes = 0;
  const R_TOK = "web-no-plaintext-auth-token-storage";
  const constRe =
    /\b(?:const|let|var)\s+([A-Za-z_$]\w*)\s*(?::[^=]+)?=\s*(?:"([^"\n]*)"|'([^'\n]*)'|`([^`\n$]*)`)/g;
  const aliasRe =
    /\b(?:const|let|var)\s+([A-Za-z_$]\w*)\s*(?::[^=]+)?=\s*[^;\n{]*\b(?:localStorage|sessionStorage)\b/g;

  for (const f of webFiles) {
    const raw = fs.readFileSync(f.absPath, "utf8");
    if (!raw.includes("localStorage") && !raw.includes("sessionStorage"))
      continue;
    const { stripped, masked } = analyzeJsTsSource(raw, {
      jsx: f.relPath.endsWith(".tsx"),
    });
    const constMap = new Map();
    for (const m of stripped.matchAll(constRe)) {
      if (masked[m.index] === stripped[m.index])
        constMap.set(m[1], m[2] ?? m[3] ?? m[4]);
    }
    const aliases = new Set(["localStorage", "sessionStorage"]);
    for (const m of masked.matchAll(aliasRe)) aliases.add(m[1]);
    const ap = [...aliases].map(escapeRegex).join("|");
    const flag = (expr, idx, kind) => {
      const hit = extractKeyParts(expr, constMap).find(isSensitiveStorageKey);
      if (hit) {
        const loc = `${f.relPath}:${lineAt(raw, idx)}`;
        err(R_TOK, loc, `Forbidden ${kind} ${JSON.stringify(hit)} (#2166).`);
      }
    };

    const openRe = new RegExp(
      `\\b(?:${ap})\\s*(?:\\??\\.\\s*setItem\\s*\\(|\\[)`,
      "g",
    );
    for (const m of masked.matchAll(openRe)) {
      const isBracket = m[0].endsWith("[");
      const open = m.index + m[0].length - 1;
      const close = findBalanced(
        masked,
        open,
        isBracket ? "[" : "(",
        isBracket ? "]" : ")",
      );
      if (close < 0) continue;
      if (isBracket) {
        const after = readWhile(masked, close + 1, (c) => /\s/.test(c));
        if (masked[after] !== "=" || masked[after + 1] === "=") continue;
        writes += 1;
        flag(stripped.slice(open + 1, close).trim(), m.index, "bracket write");
      } else {
        writes += 1;
        const args = splitTopLevelOp(stripped.slice(open + 1, close), ",");
        if (args.length >= 2) flag(args[0].trim(), m.index, "setItem");
      }
    }
    const propRe = new RegExp(
      `\\b(?:${ap})\\s*\\.\\s*([A-Za-z_$]\\w*)\\s*=(?!=)`,
      "g",
    );
    for (const m of masked.matchAll(propRe)) {
      writes += 1;
      if (isSensitiveStorageKey(m[1])) {
        const loc = `${f.relPath}:${lineAt(raw, m.index)}`;
        err(R_TOK, loc, `Forbidden property \`${m[1]}\` (#2166).`);
      }
    }
  }
  metrics.storageWritesScanned = writes;
}

function checkLogoutWiring({ repoRoot, err, metrics }) {
  let ok = true;
  const fail = (rel, msg) => {
    ok = false;
    err("logout-storage-cleanup-wiring", rel, msg);
  };
  const fn = (src, name) => extractJsTsFunctionBody(src, name);
  const load = (rel) => {
    const abs = path.join(repoRoot, rel);
    if (fs.existsSync(abs)) return fs.readFileSync(abs, "utf8");
    fail(rel, "Missing logout storage-isolation file (#2166).");
    return null;
  };

  const authState = load(REL.authState);
  if (authState !== null) {
    const cs = fn(authState, "clearLocalAuthenticatedStorage");
    const cst = fn(authState, "clearLocalAuthenticatedState");
    const miss = cs
      ? LOGOUT_CLEARERS.filter((c) => !hasCalls(cs, c))
      : LOGOUT_CLEARERS;
    if (!cs || miss.length) fail(REL.authState, `Missing: ${miss.join(", ")}.`);
    const st =
      "clearTeamHubQueries queryClient.clear clearLocalAuthenticatedStorage";
    if (!hasCalls(cst, st)) fail(REL.authState, "State cleanup broken.");
  }
  const prefKeys = load(REL.prefKeys);
  if (prefKeys !== null) {
    const ca = fn(prefKeys, "clearAccountPreferenceKeys");
    const rp = fn(prefKeys, "removePreferenceKeys");
    const sw =
      /\bremovePreferenceKeys\s*\(\s*Object\.values\s*\(\s*ACCOUNT_PREFERENCE_KEY_PREFIXES\s*\)\s*\)/;
    const okCa =
      ca &&
      sw.test(ca.liveCodeBody) &&
      /\baccountPreferenceCleaners\b/.test(ca.liveCodeBody);
    const okRp =
      rp &&
      /\blocalStorage\b/.test(rp.liveCodeBody) &&
      /\.removeItem\s*\(/.test(rp.liveCodeBody);
    if (!okCa || !okRp) fail(REL.prefKeys, "Preference-prefix sweep broken.");
  }
  const useLogout = load(REL.useLogout);
  if (useLogout !== null) {
    const lg = fn(useLogout, "useLogout");
    const calls =
      "browserRoomMessageOutbox.clearAccount clearInterruptedPage clearTeamHubQueries queryClient.clear clearLocalAuthenticatedStorage deleteRoomDocumentLocalCopies announceTeamHubAuthenticationRequired";
    const postRe = /client\.api\.POST\s*\(\s*["']\/v0\/auth\/logout["']\s*\)/;
    const impRe = /import\s*\(\s*["']\.\/local-authenticated-state["']\s*\)/;
    if (
      !hasLiveRawMatch(lg, postRe) ||
      !hasLiveRawMatch(lg, impRe) ||
      !hasCalls(lg, calls)
    )
      fail(REL.useLogout, "useLogout() detached storage/outbox/doc cleanup.");
  }
  const authRt = load(REL.authRuntime);
  if (authRt !== null) {
    const rt = fn(authRt, "startTeamHubAuthenticationRuntime");
    const clr = rt ? fn(rt.liveRawBody, "clearAuthenticatedState") : null;
    const inv = rt ? fn(rt.liveRawBody, "invalidate") : null;
    const impRe =
      /import\s*\(\s*["']@\/features\/auth\/local-authenticated-state["']\s*\)/;
    const rtOk =
      hasCalls(clr, "clearTeamHubQueries clearLocalAuthenticatedStorage") &&
      hasLiveRawMatch(clr, impRe) &&
      hasCalls(inv, "clearAuthenticatedState");
    if (!rtOk) fail(REL.authRuntime, "Auth runtime detached logout cleanup.");
  }
  metrics.logoutWiringOk = ok;
}

export function checkWave6WebVoiceLogoutGlossaryRatchet(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = loadGuardBaseline(),
) {
  const violations = [];
  const ratchetDown = [];
  const err = (r, loc, msg) =>
    violations.push(`[${GUARD_ID}][${r}] ${loc}: ${msg}`);
  const isProdTs = (n) => /\.(?:ts|tsx)$/.test(n) && !EXCL_TS_FILE_RE.test(n);
  const webFiles = walkFiles(repoRoot, REL.webSrc, EXCL_TS_DIRS, isProdTs);
  const metrics = {
    prodWebTsFilesScanned: webFiles.length,
    voiceBridgeCoreOk: false,
    staticVoiceRiskLiteralsChecked: 0,
    voiceCloseNeverSites: {},
    zhCnFilesScanned: 0,
    zhCnBannedTermCounts: {},
    storageWritesScanned: 0,
    logoutWiringOk: false,
  };
  const ctx = { repoRoot, webFiles, baseline, err, ratchetDown, metrics };
  if (!webFiles.length) err("missing-web-source-tree", REL.webSrc, "0 files.");
  else {
    checkSurfaceA(ctx);
    scanStorageWrites(ctx);
  }
  checkSurfaceB(ctx);
  checkLogoutWiring(ctx);
  return {
    id: GUARD_ID,
    ok: violations.length === 0,
    measured: { ...metrics, violationCount: violations.length },
    violations,
    ratchetDownCandidates: ratchetDown,
    ratchetUpCandidates: [],
  };
}

export const runWave6WebVoiceLogoutGlossaryRatchet = (opts = {}) =>
  checkWave6WebVoiceLogoutGlossaryRatchet(
    opts.repoRoot ?? REPO_ROOT_DEFAULT,
    opts.baseline ?? opts.baselines ?? loadGuardBaseline(),
  );

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const a = process.argv.slice(2);
  const flag = (k) => (a.includes(k) ? a[a.indexOf(k) + 1] : null);
  const root = flag("--repo")
    ? path.resolve(flag("--repo"))
    : REPO_ROOT_DEFAULT;
  const base = flag("--baseline")
    ? JSON.parse(fs.readFileSync(path.resolve(flag("--baseline")), "utf8"))
    : loadGuardBaseline();
  const res = checkWave6WebVoiceLogoutGlossaryRatchet(root, base);
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  process.exitCode = res.ok ? 0 : 1;
}
