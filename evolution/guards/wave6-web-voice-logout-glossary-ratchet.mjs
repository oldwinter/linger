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
  unwrapOuterParens,
} from "./wave4-static-analysis-helpers.mjs";
import {
  analyzeJsTsSource,
  collectConstStringMap,
  extractFinallyBlocks,
  extractJsTsFunctionBody,
  extractKeyParts,
  extractResultStringLiterals,
  findBalanced,
  hasCalls,
  hasLiveRawMatch,
  isSensitiveStorageKey,
  lineAt,
  maskJsTsLiterals,
  readWhile,
  scanDatasetVoiceRiskWrites,
  unquoteJsString,
  walkFiles,
} from "./wave6-web-voice-logout-glossary-helpers.mjs";

export {
  analyzeJsTsSource,
  extractFinallyBlocks,
  extractJsTsFunctionBody,
  extractResultStringLiterals,
  isSensitiveStorageKey,
  maskJsTsLiterals,
  scanJsxOpeningTags,
  stripJsTsComments,
} from "./wave6-web-voice-logout-glossary-helpers.mjs";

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
const LOGOUT_CLEARERS =
  "clearAccountPreferenceKeys removePreferenceKeys clearRoomDrafts clearLocalDecisionDrafts clearWorkflowTemplates clearAllPocketNoteDrafts clearAllSpeakerNames clearAllActionHomeLocalState clearAllTeachTaskStorage clearAllSyncDeliveryReceipts clearLocalQueuedPromptsStorage".split(
    " ",
  );

const isValidCap = (n) => Number.isSafeInteger(n) && n >= 0;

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
  if (!hasLiveRawMatch(fn("collectVoiceElements"), nvRe))
    fail('collectVoiceElements() must continue on "never".');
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
      if (!LEGAL_RISK_SET.has(lit)) {
        err(R_LIT, loc, `Invalid ${label} ${JSON.stringify(lit)}.`);
      }
    }
  };

  for (const f of webFiles) {
    const raw = fs.readFileSync(f.absPath, "utf8");
    if (!/(?:data-voice-risk|data-voice-close|voiceRisk)/.test(raw)) continue;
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
    if (stripped.includes("voiceRisk")) {
      for (const write of scanDatasetVoiceRiskWrites(stripped, masked)) {
        const lits = extractResultStringLiterals(write.expr).candidates;
        checkLits(
          lits,
          `${f.relPath}:${lineAt(raw, write.index)}`,
          "voiceRisk",
        );
      }
    }
    if (!isTsx) continue;

    const badLines = [];
    for (const tag of tags) {
      let [hasClose, defRisk] = [false, null];
      for (const a of tag.attributes) {
        if (a.name === "data-voice-close") {
          const v = a.kind === "expr" ? unwrapOuterParens(a.value) : null;
          if (v !== "undefined" && v !== "null" && v !== "false") {
            hasClose = true;
          }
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
    for (const [k, v] of Object.entries(val)) {
      countBannedJson(v, counts, samples, kp ? `${kp}.${k}` : k);
    }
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

function extractApplyFirstArg(expr, constArrayMap) {
  const raw = unwrapOuterParens(expr);
  if (!raw) return null;
  const s =
    /^[A-Za-z_$]\w*$/.test(raw) && constArrayMap.has(raw)
      ? constArrayMap.get(raw)
      : raw;
  if (!s.startsWith("[")) return null;
  const close = findBalanced(maskJsTsLiterals(s), 0, "[", "]");
  if (close < 0) return null;
  const tail = s.slice(close + 1).trim();
  if (tail && !/^(?:as|satisfies)\b/.test(tail)) return null;
  const elems = splitTopLevelOp(s.slice(1, close), ",");
  return elems.length >= 2 ? elems[0].trim() : null;
}

const PROTO_PREFIX =
  "(?:(?:window|globalThis|self)\\s*\\.\\s*)?Storage\\s*\\.\\s*prototype";
const PROTO_DOT_RE = new RegExp(`^${PROTO_PREFIX}\\s*\\.\\s*setItem$`);
const PROTO_BRACKET_RE = new RegExp(
  `^${PROTO_PREFIX}\\s*\\[\\s*([\\s\\S]+?)\\s*\\]$`,
);
const PROTO_ALIAS_RE = new RegExp(
  `\\b(?:const|let|var)\\s+([A-Za-z_$]\\w*)\\s*(?::[^=]+)?=\\s*${PROTO_PREFIX}\\s*(?:\\.\\s*setItem\\b|\\[\\s*(?:"setItem"|'setItem'|\`setItem\`)\\s*\\])`,
  "g",
);
const PROTO_DESTRUCT_RE = new RegExp(
  `\\b(?:const|let|var)\\s*\\{\\s*setItem(?:\\s*:\\s*([A-Za-z_$]\\w*))?\\s*\\}\\s*=\\s*${PROTO_PREFIX}\\b`,
  "g",
);
const PROTO_BRACKET_START_RE = new RegExp(`\\b${PROTO_PREFIX}\\s*\\[`, "g");

function isStorageSetItemFn(expr, aliases, setItemAliases) {
  const s = unwrapOuterParens(expr);
  if (!s) return false;
  if (setItemAliases.has(s) || PROTO_DOT_RE.test(s)) return true;
  const br = s.match(PROTO_BRACKET_RE);
  if (br && unquoteJsString(br[1]) === "setItem") return true;
  const am = s.match(
    /^(?:(?:window|globalThis|self)\s*\.\s*)?([A-Za-z_$]\w*)\s*\.\s*setItem$/,
  );
  return Boolean(am && aliases.has(am[1]));
}

function scanStorageWrites({ webFiles, err, metrics }) {
  let writes = 0;
  const R_TOK = "web-no-plaintext-auth-token-storage";
  const aliasRe =
    /\b(?:const|let|var)\s+([A-Za-z_$]\w*)\s*(?::[^=]+)?=\s*[^;\n{]*\b(?:localStorage|sessionStorage)\b/g;

  for (const f of webFiles) {
    const raw = fs.readFileSync(f.absPath, "utf8");
    if (!/(?:localStorage|sessionStorage|Storage)/.test(raw)) continue;
    const { stripped, masked } = analyzeJsTsSource(raw, {
      jsx: f.relPath.endsWith(".tsx"),
    });
    const constMap = collectConstStringMap(stripped, masked);
    const constArrayMap = new Map();
    for (const m of masked.matchAll(
      /\b(?:const|let|var)\s+([A-Za-z_$]\w*)\s*(?::[^=]+)?=\s*\[/g,
    )) {
      const o = m.index + m[0].length - 1;
      const c = findBalanced(masked, o, "[", "]");
      if (c > o) constArrayMap.set(m[1], stripped.slice(o, c + 1));
    }
    const aliases = new Set(["localStorage", "sessionStorage"]);
    for (const m of masked.matchAll(aliasRe)) aliases.add(m[1]);
    const setItemAliases = new Set();
    for (const m of stripped.matchAll(PROTO_ALIAS_RE)) {
      if (masked[m.index] === stripped[m.index]) setItemAliases.add(m[1]);
    }
    for (const m of masked.matchAll(PROTO_DESTRUCT_RE)) {
      setItemAliases.add(m[1] ?? "setItem");
    }
    const ap = [...aliases].map(escapeRegex).join("|");
    const flag = (expr, idx, kind) => {
      const hit = extractKeyParts(expr, constMap).find(isSensitiveStorageKey);
      if (hit) {
        err(
          R_TOK,
          `${f.relPath}:${lineAt(raw, idx)}`,
          `Forbidden ${kind} ${JSON.stringify(hit)} (#2166).`,
        );
      }
    };
    const callArgs = (open) => {
      const close = findBalanced(masked, open, "(", ")");
      return close < 0
        ? null
        : splitTopLevelOp(stripped.slice(open + 1, close), ",");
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
        err(
          R_TOK,
          `${f.relPath}:${lineAt(raw, m.index)}`,
          `Forbidden property \`${m[1]}\` (#2166).`,
        );
      }
    }

    const handleInvoke = (method, openParen, matchIdx, label) => {
      const args = callArgs(openParen);
      if (!args) return;
      writes += 1;
      if (method === "call" && args.length >= 3) {
        flag(args[1].trim(), matchIdx, `${label}.call`);
      } else if (method === "apply" && args.length >= 2) {
        const keyExpr = extractApplyFirstArg(args[1].trim(), constArrayMap);
        if (keyExpr) flag(keyExpr, matchIdx, `${label}.apply`);
      }
    };

    const fnTargets = [
      `${PROTO_PREFIX}\\s*\\.\\s*setItem`,
      `(?:${ap})\\s*\\.\\s*setItem`,
      ...[...setItemAliases].map(escapeRegex),
    ].join("|");
    const protoRe = new RegExp(
      `\\b(?:${fnTargets})\\s*\\.\\s*(call|apply)\\s*\\(`,
      "g",
    );
    for (const m of masked.matchAll(protoRe)) {
      const prev = masked.slice(0, m.index).trimEnd();
      if (
        prev.endsWith(".") &&
        !/\b(?:window|globalThis|self)\s*\.$/.test(prev)
      )
        continue;
      handleInvoke(
        m[1],
        m.index + m[0].length - 1,
        m.index,
        "Storage.prototype.setItem",
      );
    }

    for (const m of masked.matchAll(PROTO_BRACKET_START_RE)) {
      const bOpen = m.index + m[0].length - 1;
      const bClose = findBalanced(masked, bOpen, "[", "]");
      if (
        bClose < 0 ||
        unquoteJsString(stripped.slice(bOpen + 1, bClose)) !== "setItem"
      )
        continue;
      const tail = masked.slice(bClose + 1).match(/^\s*\.\s*(call|apply)\s*\(/);
      if (tail)
        handleInvoke(
          tail[1],
          bClose + 1 + tail[0].length - 1,
          m.index,
          "Storage.prototype.setItem",
        );
    }

    for (const m of masked.matchAll(/\bReflect\s*\.\s*apply\s*\(/g)) {
      const args = callArgs(m.index + m[0].length - 1);
      if (!args || args.length < 3) continue;
      if (!isStorageSetItemFn(args[0].trim(), aliases, setItemAliases))
        continue;
      writes += 1;
      const keyExpr = extractApplyFirstArg(args[2].trim(), constArrayMap);
      if (keyExpr)
        flag(keyExpr, m.index, "Reflect.apply(Storage.prototype.setItem)");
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
    const signOutMatch = lg?.liveCodeBody.match(
      /\b(?:const|let|var)\s+([A-Za-z_$]\w*)\s*(?::[^=]+)?=\s*beginTeamHubSignOut\s*\(\s*\)/,
    );
    const finallyBlocks = extractFinallyBlocks(lg);
    const endSignOutRe = signOutMatch
      ? new RegExp(`\\b${escapeRegex(signOutMatch[1])}\\s*\\(`)
      : null;
    const hasFinallyRelease = Boolean(
      endSignOutRe && finallyBlocks.some((block) => endSignOutRe.test(block)),
    );
    if (
      !hasLiveRawMatch(lg, postRe) ||
      !hasLiveRawMatch(lg, impRe) ||
      !hasCalls(lg, calls) ||
      !hasFinallyRelease
    ) {
      fail(
        REL.useLogout,
        "useLogout() detached storage/outbox/doc cleanup or finally sign-out release.",
      );
    }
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
