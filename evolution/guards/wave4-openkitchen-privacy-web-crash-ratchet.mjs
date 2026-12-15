#!/usr/bin/env node
// Pure Node.js monotonic anti-regression ratchets for Wave 4 P0 concurrency,
// privacy, and frontend crash boundaries:
// - Guard 48 (#1515 + #1518 + #1519 + #1516 frameDataUrl SSRF):
//   * Local-Daemon Open Kitchen op.agentBrowserSession mutex locking across
//     teardownOperationAndBrowser & dropBrowserSession, plus cancellable
//     watchLoop context (#1515)
//   * Local-Daemon Open Kitchen ResumeTakeover, StartTakeover (isolated), and
//     captureAndPublishFrame state-machine guards (#1515)
//   * Desktop Teach-a-Task paused-state capturePage guard, captureNativePoint
//     selectedText classification, and navigation URL sensitivity check (#1519)
//   * Service-Kit Teach-a-Task URL hash `?` query + pathname scrubbing and
//     pre-match NUL byte stripping (#1518)
//   * Desktop Teach-a-Task DOM observer composedPath() Shadow DOM retargeting,
//     CSS text-security / data-testid detection, and pre-trim secret masking (#1518)
//   * Web Open Kitchen strict data:image/ raster validation on <img src> frames (#1516)
// - Guard 49 (#1513 + #1516 null IPC + #1520 + #1521):
//   * Web Auto-Review & Room Graduated Autonomy unknown-enum default fallbacks (#1513)
//   * Web Auto-Review Console & Outbound Breaker Banner Go-null slice/config guards (#1513)
//   * Web Open Kitchen null sessions & [null] sites array normalization (#1516)
//   * Web Action Home sourceIcon default fallback, null muted_at/label guards, &
//     null mute item filtering (#1520)
//   * Web Voice Call & Meeting Companion localStorage array-field hydration guards (#1521)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock as extractGoFn,
  stripGoSourceComments as stripGoComms,
} from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps as evalMonotonic,
  readBalancedBraces as scanBraces,
  readTsMethodBlock as extractTsMethod,
  stripCStyleComments as stripTsComms,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { extractSwitchCaseBodies as splitGoCases } from "./wave2-taint-rbac-confinement-ratchet.mjs";
import { readTsFunctionBlock as extractTsFunc } from "./wave2-desktop-companion-idor-ratchet.mjs";
import { stripStringLiterals as maskQuoted } from "./wave2-routine-taint-dedupe-briefing-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");
const DEFAULT_BASELINE_PATH = path.join(GUARD_DIR, "ratchet-baselines.json");

function resolveBaseline(baseline) {
  if (baseline && typeof baseline === "object") return baseline;
  return JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
}

function readSourceMap(repoRoot, guardId, relMap) {
  const missing = [];
  const loaded = {};
  for (const [key, rel] of Object.entries(relMap)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    const raw = fs.readFileSync(abs, "utf8");
    loaded[key] = rel.endsWith(".go") ? stripGoComms(raw) : stripTsComms(raw);
  }
  return { missing, loaded };
}

function scanBalancedParens(src, openIdx) {
  if (openIdx < 0 || src[openIdx] !== "(") return null;
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (quote !== "`" && ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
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

function findGoIfOpenBrace(code, afterIfIdx) {
  let parenDepth = 0;
  for (let i = afterIfIdx; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "{" && parenDepth === 0) return i;
  }
  return -1;
}

function hasGoRejectingIf(code, condPred) {
  const ifRe = /\bif\b/g;
  let match;
  while ((match = ifRe.exec(code)) !== null) {
    const braceIdx = findGoIfOpenBrace(code, match.index + 2);
    if (braceIdx < 0) continue;
    const cond = code.slice(match.index + 2, braceIdx);
    const body = scanBraces(code, braceIdx);
    if (!body) continue;
    if (condPred(cond) && /\breturn\b/.test(body)) {
      return true;
    }
  }
  return false;
}

function hasGoAllowlistingStateSwitch(code, forbiddenStates) {
  const swRe = /\bswitch\s+rec\.state\s*\{/g;
  let match;
  while ((match = swRe.exec(code)) !== null) {
    const body = scanBraces(code, match.index + match[0].length - 1);
    if (!body) continue;
    const clauses = splitGoCases(body);
    const defaultClause = clauses.find((c) => /^\s*default\s*:/.test(c.header));
    if (!defaultClause || !/\breturn\b/.test(defaultClause.body)) continue;
    const allowedNonReturnCases = clauses.filter(
      (c) => !/^\s*default\s*:/.test(c.header) && !/\breturn\b/.test(c.body),
    );
    if (allowedNonReturnCases.length === 0) continue;
    const allowsForbidden = allowedNonReturnCases.some((c) =>
      forbiddenStates.some((st) => new RegExp(`\\b${st}\\b`).test(c.header)),
    );
    if (!allowsForbidden) return true;
  }
  return false;
}

function sliceToClosingBrace(code, startIdx) {
  let nested = 0;
  for (let i = startIdx; i < code.length; i += 1) {
    if (code[i] === "{") nested += 1;
    else if (code[i] === "}") {
      if (nested === 0) return code.slice(startIdx, i);
      nested -= 1;
    }
  }
  return code.slice(startIdx);
}

// Tracks mutex lock stack across brace scopes in comment+literal-stripped Go code.
// Preserves outer lock across inner early-return `if ... { mu.Unlock(); return }` branches.
function allFieldAccessesHoldMutex(code, fieldRe, lockRe, unlockRe) {
  let seenAccess = false;
  let depth = 0;
  const lockStack = [];
  const tokenRe = /\{|\}|[^\n;{}]+/g;
  let tok;
  while ((tok = tokenRe.exec(code)) !== null) {
    const seg = tok[0];
    if (seg === "{") {
      depth += 1;
      continue;
    }
    if (seg === "}") {
      depth = Math.max(0, depth - 1);
      while (
        lockStack.length > 0 &&
        lockStack[lockStack.length - 1].depth > depth
      ) {
        lockStack.pop();
      }
      continue;
    }
    if (/\bdefer\b/.test(seg) && unlockRe.test(seg)) {
      if (lockStack.length > 0) {
        lockStack[lockStack.length - 1].deferred = true;
      }
      continue;
    }
    if (lockRe.test(seg)) {
      lockStack.push({ depth, deferred: false });
      continue;
    }
    if (unlockRe.test(seg)) {
      for (let i = lockStack.length - 1; i >= 0; i -= 1) {
        if (lockStack[i].deferred) continue;
        if (depth > lockStack[i].depth) {
          const restOfBranch = sliceToClosingBrace(
            code,
            tok.index + seg.length,
          );
          if (/\breturn\b/.test(restOfBranch)) {
            break;
          }
        }
        lockStack.splice(i, 1);
        break;
      }
      continue;
    }
    if (fieldRe.test(seg)) {
      seenAccess = true;
      const locked = lockStack.some((entry) => entry.depth <= depth);
      if (!locked) return { seenAccess: true, allLocked: false };
    }
  }
  return { seenAccess, allLocked: seenAccess };
}

function goOpBrowserSessionSynchronized(fnBody, helperSources) {
  if (!fnBody) return false;
  const code = maskQuoted(fnBody);
  const fieldRe = /\bop\.agentBrowserSession\b/;
  const lockRe = /\bop\.(?:mu|browserMu|sessionMu)\.(?:Lock|RLock)\s*\(/;
  const unlockRe = /\bop\.(?:mu|browserMu|sessionMu)\.(?:Unlock|RUnlock)\s*\(/;

  const direct = allFieldAccessesHoldMutex(code, fieldRe, lockRe, unlockRe);
  if (direct.seenAccess) {
    return direct.allLocked;
  }

  // If the function delegates op.agentBrowserSession access to a helper method
  // on `op`, verify that helper holds op's mutex on every access.
  const callRe = /\bop\.([A-Za-z_]\w*)\s*\(/g;
  let cm;
  while ((cm = callRe.exec(code)) !== null) {
    const helperBody = extractGoFn(helperSources, cm[1]);
    if (!helperBody) continue;
    const helperCode = maskQuoted(helperBody);
    const recvMatch = /^func\s*\(\s*(\w+)\s+\*operation\s*\)/.exec(helperCode);
    const recv = recvMatch ? recvMatch[1] : "op";
    const res = allFieldAccessesHoldMutex(
      helperCode,
      new RegExp(`\\b${recv}\\.agentBrowserSession\\b`),
      new RegExp(
        `\\b${recv}\\.(?:mu|browserMu|sessionMu)\\.(?:Lock|RLock)\\s*\\(`,
      ),
      new RegExp(
        `\\b${recv}\\.(?:mu|browserMu|sessionMu)\\.(?:Unlock|RUnlock)\\s*\\(`,
      ),
    );
    if (res.seenAccess && res.allLocked) return true;
  }
  return false;
}

function openKitchenTeardownLockAndCancellableWatcher(
  openKitchenGo,
  browserGo,
) {
  const teardownFn = extractGoFn(openKitchenGo, "teardownOperationAndBrowser");
  const dropFn = extractGoFn(browserGo, "dropBrowserSession");
  const watchFn = extractGoFn(openKitchenGo, "watchLoop");
  if (!teardownFn || !dropFn || !watchFn) return false;

  const combined = `${openKitchenGo}\n${browserGo}`;
  if (!goOpBrowserSessionSynchronized(teardownFn, combined)) return false;
  if (!goOpBrowserSessionSynchronized(dropFn, combined)) return false;

  // watchLoop must not pass bare context.Background() or root stub contexts into
  // captureAndPublishFrame so Close() can cancel in-flight CDP captures (#1515).
  const watchCode = maskQuoted(watchFn);
  if (!/\bcaptureAndPublishFrame\s*\(/.test(watchCode)) return false;
  if (
    /\bcaptureAndPublishFrame\s*\(\s*context\.(?:Background|TODO)\s*\(\s*\)/.test(
      watchCode,
    )
  ) {
    return false;
  }
  if (/\bcontext\.(?:Background|TODO)\s*\(\s*\)/.test(watchCode)) {
    const cancelDecl =
      /,\s*([A-Za-z_]\w*)\s*:?=\s*context\.With(?:Cancel|Timeout|Deadline)\s*\(/.exec(
        watchCode,
      );
    if (!cancelDecl || cancelDecl[1] === "_") return false;
    const cancelCalled = new RegExp(`\\b${cancelDecl[1]}\\s*\\(\\s*\\)`).test(
      watchCode,
    );
    if (!cancelCalled) return false;
  }
  return true;
}

function isGoRejectingBothStoppedAndAirgap(cond) {
  // Reject impossible `rec.state == Stopped && rec.state == AirgapBlocked` (De Morgan bug).
  const hasStopped = /\brec\.state\s*==\s*OpenKitchenStateStopped\b/.test(cond);
  const hasAirgap = /\brec\.state\s*==\s*OpenKitchenStateAirgapBlocked\b/.test(
    cond,
  );
  if (!hasStopped || !hasAirgap) return false;
  return /\|\|/.test(cond) && !/&&/.test(cond);
}

function openKitchenTakeoverAndFrameStateMachine(openKitchenGo) {
  const resumeFn = extractGoFn(openKitchenGo, "ResumeTakeover");
  const startFn = extractGoFn(openKitchenGo, "StartTakeover");
  const captureFn = extractGoFn(openKitchenGo, "captureAndPublishFrame");
  if (!resumeFn || !startFn || !captureFn) return false;

  // 1. ResumeTakeover must reject stopped and airgap_blocked sessions before
  // transitioning rec.state = OpenKitchenStateResuming (#1515).
  const resumeCode = maskQuoted(resumeFn);
  const resumeMutIdx = resumeCode.search(
    /\brec\.state\s*=\s*OpenKitchenStateResuming\b/,
  );
  if (resumeMutIdx < 0) return false;
  const beforeResumeMut = resumeCode.slice(0, resumeMutIdx);
  const resumeGuarded =
    hasGoRejectingIf(beforeResumeMut, (cond) => {
      if (
        /!\s*isActiveOpenKitchenState\s*\(\s*rec\.state\s*\)/.test(cond) &&
        !/&&/.test(cond)
      ) {
        return true;
      }
      if (
        /\brec\.state\s*!=\s*OpenKitchenState(?:UserTakingOver|NeedsTakeover)\b/.test(
          cond,
        ) &&
        !/\brec\.state\s*==\s*OpenKitchenState(?:UserTakingOver|NeedsTakeover)\b/.test(
          cond,
        )
      ) {
        return true;
      }
      return isGoRejectingBothStoppedAndAirgap(cond);
    }) ||
    (hasGoRejectingIf(
      beforeResumeMut,
      (c) =>
        /\brec\.state\s*==\s*OpenKitchenStateStopped\b/.test(c) &&
        !/&&/.test(c),
    ) &&
      hasGoRejectingIf(
        beforeResumeMut,
        (c) =>
          /\brec\.state\s*==\s*OpenKitchenStateAirgapBlocked\b/.test(c) &&
          !/&&/.test(c),
      )) ||
    hasGoAllowlistingStateSwitch(beforeResumeMut, [
      "OpenKitchenStateStopped",
      "OpenKitchenStateAirgapBlocked",
    ]);
  if (!resumeGuarded) return false;

  // 2. StartTakeover must enforce rec.isolated before mutating to UserTakingOver (#1515).
  const startCode = maskQuoted(startFn);
  const startMutIdx = startCode.search(
    /\brec\.state\s*=\s*OpenKitchenStateUserTakingOver\b/,
  );
  if (startMutIdx < 0) return false;
  const beforeStartMut = startCode.slice(0, startMutIdx);
  const startIsolatedGuarded = hasGoRejectingIf(
    beforeStartMut,
    (cond) =>
      /(?:!\s*rec\.isolated\b|\brec\.isolated\s*==\s*false\b|\bfalse\s*==\s*rec\.isolated\b)/.test(
        cond,
      ) &&
      !/&&/.test(cond) &&
      !/\brec\.isolated\s*==\s*true\b/.test(cond),
  );
  if (!startIsolatedGuarded) return false;

  // 3. captureAndPublishFrame must refuse writing frames to stopped AND airgap_blocked (#1515).
  const captureCode = maskQuoted(captureFn);
  const frameAssignIdx = captureCode.search(/\brec\.frameDataURL\s*=/);
  if (frameAssignIdx < 0) return false;
  const beforeFrameAssign = captureCode.slice(0, frameAssignIdx);
  const captureGuarded =
    hasGoRejectingIf(beforeFrameAssign, (cond) => {
      if (
        /!\s*isActiveOpenKitchenState\s*\(\s*rec\.state\s*\)/.test(cond) &&
        !/&&/.test(cond)
      ) {
        return true;
      }
      return isGoRejectingBothStoppedAndAirgap(cond);
    }) ||
    (hasGoRejectingIf(
      beforeFrameAssign,
      (c) =>
        /\brec\.state\s*==\s*OpenKitchenStateStopped\b/.test(c) &&
        !/&&/.test(c),
    ) &&
      hasGoRejectingIf(
        beforeFrameAssign,
        (c) =>
          /\brec\.state\s*==\s*OpenKitchenStateAirgapBlocked\b/.test(c) &&
          !/&&/.test(c),
      )) ||
    hasGoAllowlistingStateSwitch(beforeFrameAssign, [
      "OpenKitchenStateStopped",
      "OpenKitchenStateAirgapBlocked",
    ]);
  return captureGuarded;
}

function hasTsRecordingStatusGuardBefore(fnBody, sinkRe) {
  const sinkIdx = fnBody.search(sinkRe);
  if (sinkIdx < 0) return false;
  const beforeSink = fnBody.slice(0, sinkIdx);

  const ifRe = /\bif\s*\(/g;
  let match;
  while ((match = ifRe.exec(beforeSink)) !== null) {
    const cond = scanBalancedParens(
      beforeSink,
      match.index + match[0].length - 1,
    );
    if (!cond) continue;
    // Reject outer negation `!(... !== "recording")` or `&& false` weakening.
    if (/^\(\s*!\s*\(/.test(cond) || /&&\s*false\b/.test(cond)) continue;
    const isNonRecordingCond =
      /(?:\.status|\bstatus)\s*!==?\s*["']recording["']/.test(cond) ||
      /["']recording["']\s*!==?\s*(?:[A-Za-z_.\w]*\.status|\bstatus)\b/.test(
        cond,
      ) ||
      /!\s*(?:this\.#?isRecording\s*\(\s*\)|isRecording\b)/.test(cond);
    if (!isNonRecordingCond) continue;
    const afterCondIdx = match.index + match[0].length - 1 + cond.length;
    const tail = beforeSink.slice(afterCondIdx).trimStart();
    if (tail.startsWith("{")) {
      const branch = scanBraces(
        beforeSink,
        afterCondIdx + beforeSink.slice(afterCondIdx).indexOf("{"),
      );
      if (branch && /\breturn\b/.test(branch)) return true;
    } else if (/^return\b/.test(tail)) {
      return true;
    }
  }
  return false;
}

function nativePointFeedsSelectedTextToClassifier(beforeRegion) {
  // Collect any local variable assigned from `selectedText` before captureRegionAnchor.
  const taintedVars = new Set(["selectedText"]);
  const assignRe = /\b(?:const|let|var)\s+([A-Za-z_]\w*)\s*=([^;]+)/g;
  let am;
  while ((am = assignRe.exec(beforeRegion)) !== null) {
    if (/\bselectedText\b/.test(am[2])) {
      taintedVars.add(am[1]);
    }
  }

  // Verify `selectedText` (or a variable derived from it) is actually passed
  // into a mask/secret classifier call before captureRegionAnchor.
  const callRe =
    /\b(?:classifyFieldMaskReason|classifyTeachTaskMaskReason|containsTeachTaskSecretPattern)\s*\(/g;
  let cm;
  while ((cm = callRe.exec(beforeRegion)) !== null) {
    const args = scanBalancedParens(beforeRegion, cm.index + cm[0].length - 1);
    if (!args) continue;
    for (const v of taintedVars) {
      if (new RegExp(`\\b${v}\\b`).test(args)) {
        return true;
      }
    }
  }
  return false;
}

function teachTaskControllerGuardsPausedAndSelectedText(controllerTs) {
  const anchorFn = extractTsMethod(controllerTs, "#capturePreviewAnchor");
  const navFn = extractTsMethod(controllerTs, "#recordPreviewNavigation");
  const domFn = extractTsMethod(controllerTs, "#recordPreviewDomEvent");
  const nativeFn = extractTsMethod(controllerTs, "captureNativePoint");
  if (!anchorFn || !navFn || !domFn || !nativeFn) return false;

  // 1. Paused state must never invoke capturePage() (#1519).
  const anchorGuarded = hasTsRecordingStatusGuardBefore(
    anchorFn,
    /\.capturePage\s*\(/,
  );
  const callersGuarded =
    hasTsRecordingStatusGuardBefore(navFn, /#capturePreviewAnchor\s*\(/) &&
    hasTsRecordingStatusGuardBefore(domFn, /#capturePreviewAnchor\s*\(/);
  if (!anchorGuarded && !callersGuarded) return false;

  // 2. captureNativePoint must feed inspected.selectedText into classification
  // before captureRegionAnchor (#1519).
  const nativeCode = maskQuoted(nativeFn);
  const regionIdx = nativeCode.search(/\bcaptureRegionAnchor\b/);
  if (regionIdx < 0) return false;
  if (
    !nativePointFeedsSelectedTextToClassifier(nativeCode.slice(0, regionIdx))
  ) {
    return false;
  }

  // 3. #recordPreviewNavigation must pass `url` as a dedicated property to
  // classifyFieldMaskReason or run an explicit sensitive/login URL check (#1519).
  const navAnchorIdx = navFn.search(/#capturePreviewAnchor\s*\(/);
  if (navAnchorIdx < 0) return false;
  const beforeNavAnchor = navFn.slice(0, navAnchorIdx);
  let passesUrlToClassifier = false;
  const clsMatch = /\bclassifyFieldMaskReason\s*\(/.exec(beforeNavAnchor);
  if (clsMatch) {
    const clsArgs = scanBalancedParens(
      beforeNavAnchor,
      clsMatch.index + clsMatch[0].length - 1,
    );
    if (clsArgs && /(?:^|[{,\n])[ \t]*url\s*(?::|,|\})/.test(clsArgs)) {
      passesUrlToClassifier = true;
    }
  }
  const hasExplicitUrlSuppress =
    /\b(?:isSensitiveNavigationUrl|isSensitiveUrl|isLoginUrl|isAuthUrl|shouldSuppress\w*Screenshot|isProtectedAuthPage)\s*\([^)]*\burl\b/.test(
      beforeNavAnchor,
    );
  return passesUrlToClassifier || hasExplicitUrlSuppress;
}

function tsFuncOrHelperStripsNulEffectively(privacyTs, fnName) {
  const fnBody = extractTsFunc(privacyTs, fnName);
  if (!fnBody) return false;
  // Result of NUL-stripping .replace(...) must be assigned or returned (never discarded).
  const effectiveNulReplaceRe =
    /(?:(?:const|let|var)\s+[A-Za-z_]\w*\s*=|[A-Za-z_]\w*\s*=|\breturn\b)[^\n;]*\.replace\s*\(\s*(?:\/[^/\n]*(?:\\x00|\\u0000|\\u\{0\}|\\0)[^/\n]*\/[a-z]*|["']\\(?:x00|u0000|0)["'])/;
  if (effectiveNulReplaceRe.test(fnBody)) return true;

  // Allow 1-hop delegation to a file-local normalizer helper whose return value is used.
  const callRe =
    /(?:(?:const|let|var)\s+[A-Za-z_]\w*\s*=\s*|[A-Za-z_]\w*\s*=\s*|\breturn\s+|[(,]\s*)([A-Za-z_]\w*)\s*\(/g;
  let cm;
  while ((cm = callRe.exec(fnBody)) !== null) {
    const callee = cm[1];
    if (callee === fnName || callee === "if" || callee === "for") continue;
    const helperBody = extractTsFunc(privacyTs, callee);
    if (helperBody && effectiveNulReplaceRe.test(helperBody)) {
      return true;
    }
  }
  return false;
}

function teachTaskPrivacyScrubsHashQueryPathAndNul(privacyTs) {
  const scrubUrlFn = extractTsFunc(privacyTs, "scrubTeachTaskUrlShared");
  if (!scrubUrlFn) return false;

  // 1. scrubTeachTaskUrlShared must split SPA hash routes on "?" before parsing
  // query parameters (so `#/oauth/callback?code=SECRET` is redacted, #1518).
  const hashBlockMatch = /\bif\s*\(\s*parsed\.hash\s*\)\s*\{/.exec(scrubUrlFn);
  if (!hashBlockMatch) return false;
  const hashBlock = scanBraces(
    scrubUrlFn,
    hashBlockMatch.index + hashBlockMatch[0].length - 1,
  );
  if (!hashBlock) return false;
  const splitsHashQuery =
    /(?:\.indexOf\s*\(\s*["']\?["']\s*\)|\.split\s*\(\s*["']\?["']\s*\)|\/[^/\n]*\\\?[^/\n]*\/)/.test(
      hashBlock,
    );
  if (!splitsHashQuery) return false;

  // 2. scrubTeachTaskUrlShared must actively scrub/rewrite parsed.pathname (#1518).
  const scrubCode = maskQuoted(scrubUrlFn);
  const scrubsPathname =
    /\bparsed\.pathname\s*=/.test(scrubCode) ||
    /\b(?:redactTeachTaskInlineSecrets|containsTeachTaskSecretPattern|scrub\w*Path\w*)\s*\([^)\n]*\bparsed\.pathname\b/.test(
      scrubCode,
    );
  if (!scrubsPathname) return false;

  // 3. Both containsTeachTaskSecretPattern and redactTeachTaskInlineSecrets must
  // effectively strip NUL bytes before secret regex evaluation (#1518).
  return (
    tsFuncOrHelperStripsNulEffectively(
      privacyTs,
      "containsTeachTaskSecretPattern",
    ) &&
    tsFuncOrHelperStripsNulEffectively(
      privacyTs,
      "redactTeachTaskInlineSecrets",
    )
  );
}

function extractInjectedObserverScript(domHookTs) {
  const buildFn = extractTsFunc(domHookTs, "buildBrowserDomObserverScript");
  if (!buildFn) return null;
  const tplStart = buildFn.indexOf("`");
  if (tplStart < 0) return null;
  let i = tplStart + 1;
  while (i < buildFn.length) {
    if (buildFn[i] === "\\") {
      i += 2;
      continue;
    }
    if (buildFn[i] === "`") {
      return stripTsComms(buildFn.slice(tplStart + 1, i));
    }
    i += 1;
  }
  return null;
}

function teachTaskDomHookCoversShadowDomAndPreTrimSecrets(domHookTs) {
  const script = extractInjectedObserverScript(domHookTs);
  if (!script) return false;

  // 1. Must use event.composedPath() so open Shadow DOM inputs aren't hidden (#1518).
  if (!/\.composedPath\s*\(\s*\)/.test(script)) return false;

  // 2. isSensitiveElement must read data-testid AND check CSS -webkit-text-security (#1518).
  const sensFn = extractTsFunc(script, "isSensitiveElement");
  if (!sensFn) return false;
  const checksTestId = /\.getAttribute\s*\(\s*["']data-testid["']\s*\)/.test(
    sensFn,
  );
  const checksCssMask =
    /\bgetComputedStyle\s*\(/.test(sensFn) &&
    /(?:webkitTextSecurity|text-security|WebkitTextSecurity)/.test(sensFn);
  if (!checksTestId || !checksCssMask) return false;

  // 3. emitInputLike must execute a secret check/redaction on the raw value
  // BEFORE 160-char trimText truncation (preventing truncated-JWT leaks, #1518).
  const emitFn = extractTsFunc(script, "emitInputLike");
  if (!emitFn) return false;
  const activeSecretCallRe =
    /(?:(?:\b(?:SECRET_VALUE|SECRET_PATTERN|JWT)\w*)\.test\s*\(|\b(?:isSecretValue|containsSecret|hasSecretPattern|redact\w*Secret|mask\w*Secret|containsInlineSecret)\s*\()/;
  const trimValueIdx = emitFn.search(/\btrimText\s*\(\s*[^,)\n]+,\s*160\s*\)/);
  if (trimValueIdx < 0) {
    return activeSecretCallRe.test(emitFn);
  }
  return activeSecretCallRe.test(emitFn.slice(0, trimValueIdx));
}

function collectFrameDataUrlValidatorNames(files) {
  const rasterRe =
    /data:image\\?\/(?:\((?:\?:)?)?(?:png|jpeg|jpg|webp)[^`'"\n]*(?:png|jpeg|jpg|webp)|data:image\/png;base64,/;
  const names = new Set();
  for (const src of files) {
    // Collect module-level regex constants declaring safe raster data:image/ patterns.
    const regexConsts = new Set();
    const constRe = /\bconst\s+([A-Za-z_]\w*)\s*=\s*([^;\n]+)/g;
    let cm;
    while ((cm = constRe.exec(src)) !== null) {
      if (rasterRe.test(cm[2])) {
        regexConsts.add(cm[1]);
      }
    }
    const bodyValidatesRaster = (body) => {
      if (rasterRe.test(body)) return true;
      for (const reName of regexConsts) {
        if (new RegExp(`\\b${reName}\\.test\\s*\\(`).test(body)) return true;
      }
      return false;
    };

    const fnRe = /\bfunction\s+([A-Za-z_]\w*)\s*\(/g;
    let m;
    while ((m = fnRe.exec(src)) !== null) {
      const body = extractTsFunc(src, m[1]);
      if (body && bodyValidatesRaster(body)) {
        names.add(m[1]);
      }
    }
    const constFnRe = /\bconst\s+([A-Za-z_]\w*)\s*=\s*\(/g;
    while ((m = constFnRe.exec(src)) !== null) {
      const body = extractTsFunc(src, m[1]);
      if (body && bodyValidatesRaster(body)) {
        names.add(m[1]);
      }
    }
  }
  return {
    names,
    hasInlineRegex: (src) =>
      rasterRe.test(src) && /\.test\s*\([^)\n]*frameDataUrl\b/.test(src),
  };
}

function rendererSanitizesFrameDataUrl(tsx, validatorNames, hasInlineRegex) {
  // Reject raw `src={session.frameDataUrl}` and trivial unvalidated alias.
  if (/\bsrc\s*=\s*\{\s*session\.frameDataUrl\s*\}/.test(tsx)) return false;
  if (!/<img\b/.test(tsx) || !/\bframeDataUrl\b/.test(tsx)) return false;
  if (hasInlineRegex(tsx)) return true;

  for (const fnName of validatorNames) {
    const callRe = new RegExp(`\\b${fnName}\\s*\\([^)\\n]*\\bframeDataUrl\\b`);
    if (callRe.test(tsx)) return true;
  }
  return false;
}

function openKitchenWebValidatesFrameDataUrl(
  viewportTsx,
  modalTsx,
  sharedTsx,
  storeTs,
) {
  const { names, hasInlineRegex } = collectFrameDataUrlValidatorNames([
    viewportTsx,
    modalTsx,
    sharedTsx,
    storeTs,
  ]);
  return (
    rendererSanitizesFrameDataUrl(viewportTsx, names, hasInlineRegex) &&
    rendererSanitizesFrameDataUrl(modalTsx, names, hasInlineRegex)
  );
}

/**
 * Guard 48 (#1515 + #1518 + #1519 + #1516 frameDataUrl SSRF, monotonic subset):
 * Tracks Open Kitchen concurrency/state-machine safety, Teach-a-Task capture &
 * privacy masking boundaries, and Web Open Kitchen frameDataUrl scheme validation.
 */
export function checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "openkitchen-concurrency-and-teachtask-privacy-boundary";
  const rels = {
    openKitchen:
      "apps/computer/local-daemon/internal/linger/localtools/open_kitchen.go",
    browserGo:
      "apps/computer/local-daemon/internal/linger/localtools/browser.go",
    controller: "apps/desktop/src/main/teach-task/controller.ts",
    privacy: "packages/service-kit/src/teach-task-privacy.ts",
    domHook: "apps/desktop/src/main/teach-task/browser-dom-hook.ts",
    viewport: "apps/web/src/features/open-kitchen/open-kitchen-viewport.tsx",
    modal: "apps/web/src/features/open-kitchen/open-kitchen-expanded-modal.tsx",
    shared: "apps/web/src/features/open-kitchen/open-kitchen-shared.tsx",
    store: "apps/web/src/features/open-kitchen/open-kitchen-store.ts",
  };
  const { missing, loaded } = readSourceMap(repoRoot, guardId, rels);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const observedGaps = [];
  if (
    !openKitchenTeardownLockAndCancellableWatcher(
      loaded.openKitchen,
      loaded.browserGo,
    )
  ) {
    observedGaps.push(
      "openkitchen-daemon:teardown-lock-and-cancellable-watcher",
    );
  }
  if (!openKitchenTakeoverAndFrameStateMachine(loaded.openKitchen)) {
    observedGaps.push("openkitchen-daemon:takeover-and-frame-state-machine");
  }
  if (!teachTaskControllerGuardsPausedAndSelectedText(loaded.controller)) {
    observedGaps.push(
      "teachtask-desktop:recording-status-and-selectedtext-capture-guard",
    );
  }
  if (!teachTaskPrivacyScrubsHashQueryPathAndNul(loaded.privacy)) {
    observedGaps.push("teachtask-privacy:url-hash-query-and-nul-secret-scrub");
  }
  if (!teachTaskDomHookCoversShadowDomAndPreTrimSecrets(loaded.domHook)) {
    observedGaps.push(
      "teachtask-desktop:dom-hook-shadow-dom-and-pretrim-redaction",
    );
  }
  if (
    !openKitchenWebValidatesFrameDataUrl(
      loaded.viewport,
      loaded.modal,
      loaded.shared,
      loaded.store,
    )
  ) {
    observedGaps.push("openkitchen-web:frame-data-url-scheme-validation");
  }

  observedGaps.sort();
  const effectiveBaseline = resolveBaseline(baseline);
  const monotonic = evalMonotonic({
    guardId,
    baselineKey: "openkitchen_concurrency_and_teachtask_privacy_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.openkitchen_concurrency_and_teachtask_privacy_legacy_gaps,
    violationMessages: {
      "openkitchen-daemon:takeover-and-frame-state-machine": `[${guardId}] ResumeTakeover, StartTakeover, and captureAndPublishFrame (${rels.openKitchen}) must enforce active/isolated state preconditions and block stopped/airgap_blocked sessions (#1515).`,
      "openkitchen-daemon:teardown-lock-and-cancellable-watcher": `[${guardId}] teardownOperationAndBrowser (${rels.openKitchen}) and dropBrowserSession (${rels.browserGo}) must guard op.agentBrowserSession under op.mu, and watchLoop must not pass uncancelable context.Background() (#1515).`,
      "openkitchen-web:frame-data-url-scheme-validation": `[${guardId}] Open Kitchen viewport and modal (${rels.viewport}, ${rels.modal}) must validate frameDataUrl against safe raster data:image/ URIs instead of binding raw src={session.frameDataUrl} (#1516).`,
      "teachtask-desktop:dom-hook-shadow-dom-and-pretrim-redaction": `[${guardId}] buildBrowserDomObserverScript (${rels.domHook}) must use event.composedPath(), check data-testid & CSS text-security, and mask secrets before 160-char trimText truncation (#1518).`,
      "teachtask-desktop:recording-status-and-selectedtext-capture-guard": `[${guardId}] Teach-a-Task controller (${rels.controller}) must gate capturePage on recording status, classify inspected.selectedText before captureRegionAnchor, and pass navigation URL sensitivity checks (#1519).`,
      "teachtask-privacy:url-hash-query-and-nul-secret-scrub": `[${guardId}] Teach-a-Task privacy core (${rels.privacy}) must split SPA hash routes on "?", scrub parsed.pathname, and strip NUL bytes before secret matching (#1518).`,
    },
    ratchetReason: (gap) =>
      `Wave 4 Open Kitchen / Teach-a-Task gap "${gap}" is now fixed; tighten openkitchen_concurrency_and_teachtask_privacy_legacy_gaps in ratchet-baselines.json (#1515/#1516/#1518/#1519).`,
  });

  return {
    id: guardId,
    ok: monotonic.violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      observedGaps,
    },
    violations: monotonic.violations,
    ratchetDownCandidates: monotonic.ratchetDownCandidates,
  };
}

function hasTsSwitchDefaultOrFallback(fnBody) {
  if (!fnBody) return false;
  const nonNullReturnRe = /\breturn\s+(?!undefined\b|null\b|;|\})[^\s;}\n]/;
  const swMatch = /\bswitch\s*\(/.exec(fnBody);
  if (swMatch) {
    const cond = scanBalancedParens(
      fnBody,
      swMatch.index + swMatch[0].length - 1,
    );
    if (!cond) return false;
    const afterCond = swMatch.index + swMatch[0].length - 1 + cond.length;
    const openRel = fnBody.slice(afterCond).indexOf("{");
    if (openRel < 0) return false;
    const openIdx = afterCond + openRel;
    const swBody = scanBraces(fnBody, openIdx);
    if (!swBody) return false;

    const defMatch = /\bdefault\s*:/.exec(swBody);
    if (defMatch) {
      const defTail = swBody.slice(defMatch.index + defMatch[0].length);
      const nextCaseIdx = defTail.search(/\bcase\s+/);
      const immediateDef =
        nextCaseIdx >= 0 ? defTail.slice(0, nextCaseIdx) : defTail;
      if (nonNullReturnRe.test(immediateDef)) return true;
      // Support fallthrough `default:\n case "foo": return ...;`
      if (immediateDef.trim() === "") {
        const stopIdx = defTail.search(/\bbreak\b/);
        const fallthrough = stopIdx >= 0 ? defTail.slice(0, stopIdx) : defTail;
        if (nonNullReturnRe.test(fallthrough)) return true;
      }
    }
    const afterSwitch = fnBody.slice(openIdx + swBody.length);
    return nonNullReturnRe.test(afterSwitch);
  }

  return /\breturn\b[^;\n]*(?:\?\?|\|\|)[^;\n]*(?!undefined\b|null\b)\w/.test(
    fnBody,
  );
}

function autoReviewBoundaryEnumHasFallbacks(consoleTsx, bannerTsx) {
  const consoleFn = extractTsFunc(consoleTsx, "boundaryLabel");
  const bannerFn = extractTsFunc(bannerTsx, "boundaryLabel");
  return (
    hasTsSwitchDefaultOrFallback(consoleFn) &&
    hasTsSwitchDefaultOrFallback(bannerFn)
  );
}

function outboundBannerGuardsNullAlerts(bannerCode) {
  // Pattern A: normalizes `alerts` into a safe local array and never dereferences raw `alerts.length`/`.map`.
  const normalizesToVar =
    /\b(?:const|let)\s+([A-Za-z_]\w*)\s*=\s*Array\.isArray\s*\(\s*alerts\s*\)\s*\?/.test(
      bannerCode,
    );
  const rawDeref = /\balerts\.(?:length|map)\b/.test(bannerCode);
  if (normalizesToVar && !rawDeref) return true;

  // Pattern B: early-returns on `!Array.isArray(alerts)` BEFORE any `alerts.map` or later `alerts.length`.
  const earlyGuardMatch =
    /\bif\s*\(\s*!\s*Array\.isArray\s*\(\s*alerts\s*\)(?:\s*\|\|\s*alerts\.length\s*===\s*0)?\s*\)\s*(?:return\s+null|\{[^}]*\breturn\s+null)/.exec(
      bannerCode,
    );
  if (earlyGuardMatch) {
    const beforeGuard = bannerCode.slice(0, earlyGuardMatch.index);
    if (!/\balerts\.(?:length|map)\b/.test(beforeGuard)) return true;
  }

  // Pattern C: no raw `alerts.length` or `alerts.map` at all (uses optional chaining / normalized helper).
  return !rawDeref && /\balerts\b/.test(bannerCode);
}

function autoReviewOverviewNullGuards(consoleTsx, breakerBannerTsx) {
  const consoleFn = extractTsFunc(consoleTsx, "AutoreviewConsoleSection");
  const bannerFn = extractTsFunc(
    breakerBannerTsx,
    "OutboundBreakerAlertBanner",
  );
  if (!consoleFn || !bannerFn) return false;

  const consoleCode = maskQuoted(consoleFn);
  if (/\boverview\.config\.circuit_breaker\b/.test(consoleCode)) return false;
  if (
    /\boverview\.(?:personal_rules|irreversible_boundaries|autonomy_categories|circuit_breaker_alerts)\.(?:length|map|filter)\b/.test(
      consoleCode,
    )
  ) {
    return false;
  }

  return outboundBannerGuardsNullAlerts(maskQuoted(bannerFn));
}

function openKitchenNullSessionsAndSitesNormalized(
  storeTs,
  sessionsSectionTsx,
) {
  const mergeFn = extractTsFunc(storeTs, "mergeIncomingSnapshot");
  const selectFn = extractTsFunc(storeTs, "selectOpenKitchenSession");
  const sectionFn = extractTsFunc(
    sessionsSectionTsx,
    "OpenKitchenSessionsSection",
  );
  if (!mergeFn || !selectFn || !sectionFn) return false;

  const mergeCode = maskQuoted(mergeFn);
  const selectCode = maskQuoted(selectFn);
  const rawStoreDeref =
    /\b(?:prev|incoming)\.sessions\.map\s*\(/.test(mergeCode) ||
    /\bsnapshot\.sessions\.(?:length|filter)\b/.test(selectCode);
  if (rawStoreDeref) return false;

  const storeCode = maskQuoted(storeTs);
  if (!/\bArray\.isArray\s*\([^)\n]*sessions\b/.test(storeCode)) {
    return false;
  }

  // OpenKitchenSessionsSection must filter null/malformed elements in data?.sites (#1516).
  const sectionCode = maskQuoted(sectionFn);
  if (
    /\bconst\s+sites\s*=\s*data\?\.sites\s*\?\?\s*\[\s*\]/.test(sectionCode)
  ) {
    return false;
  }
  const filtersSitesDirectly =
    /\bArray\.isArray\s*\(\s*data\?\.sites\s*\)\s*\?\s*data\.sites\.filter\s*\(/.test(
      sectionCode,
    ) ||
    /\(\s*Array\.isArray\s*\(\s*data\?\.sites\s*\)\s*\?\s*data\.sites\s*:\s*\[\s*\]\s*\)\.filter\s*\(/.test(
      sectionCode,
    ) ||
    /\bdata\?\.sites\?\.filter\s*\(/.test(sectionCode);
  const usesSiteNormalizer =
    /\b(?:normalize\w*Sites|sanitize\w*Sites|filterValid\w*Sites)\s*\(\s*data\?\.sites\b/.test(
      sectionCode,
    );
  return filtersSitesDirectly || usesSiteNormalizer;
}

function actionHomeIconFallbackAndNullMuteGuards(cardTsx, modelTs, queriesTs) {
  const sourceIconFn = extractTsFunc(cardTsx, "sourceIcon");
  const mergeMutesFn = extractTsFunc(modelTs, "mergeActionHomeMuteRules");
  const labelFn = extractTsFunc(modelTs, "localizeActionHomeMuteLabel");
  const mutesQueryFn = extractTsFunc(queriesTs, "actionHomeMutesQueryOptions");
  if (!sourceIconFn || !mergeMutesFn || !labelFn || !mutesQueryFn) return false;

  if (!hasTsSwitchDefaultOrFallback(sourceIconFn)) return false;

  const mergeCode = maskQuoted(mergeMutesFn);
  if (/\b[ab]\.muted_at\.localeCompare\s*\(/.test(mergeCode)) return false;

  const labelCode = maskQuoted(labelFn);
  if (/\brule\.label\.trim\s*\(/.test(labelCode)) {
    const guardsType = /\btypeof\s+rule\.label\s*===?\s*/.test(labelCode);
    if (!guardsType) return false;
  }

  const queryCode = maskQuoted(mutesQueryFn);
  if (
    /\breturn\s+Array\.isArray\s*\(\s*raw\?\.items\s*\)\s*\?\s*raw\.items\s*:\s*\[\s*\]/.test(
      queryCode,
    )
  ) {
    return false;
  }
  const filtersMuteItemsDirectly =
    /\braw(?:\?\.|\.)items\.filter\s*\(/.test(queryCode) ||
    /\(\s*Array\.isArray\s*\(\s*raw\?\.items\s*\)\s*\?\s*raw\.items\s*:\s*\[\s*\]\s*\)\.filter\s*\(/.test(
      queryCode,
    ) ||
    /\bnormalize\w*Mute\w*\s*\(\s*raw(?:\?\.items)?\b/.test(queryCode);
  return filtersMuteItemsDirectly;
}

function storageHydrationGuardsArrayFields(storeTs, requiredFields) {
  const readFn = extractTsFunc(storeTs, "readFromStorage");
  if (!readFn) return false;

  const scopeChunks = [readFn];
  const helperRe = /\b([A-Za-z_]\w*)\s*\(/g;
  const seen = new Set(["readFromStorage", "Array", "JSON", "Boolean"]);
  let hm;
  while ((hm = helperRe.exec(readFn)) !== null) {
    const name = hm[1];
    if (seen.has(name)) continue;
    seen.add(name);
    const body = extractTsFunc(storeTs, name);
    if (body) scopeChunks.push(body);
  }
  const combined = maskQuoted(scopeChunks.join("\n"));

  const arrayHelpers = [];
  const fnDeclRe = /\bfunction\s+([A-Za-z_]\w*)\s*\(/g;
  let fm;
  while ((fm = fnDeclRe.exec(storeTs)) !== null) {
    const name = fm[1];
    if (name === "readFromStorage") continue;
    const body = extractTsFunc(storeTs, name);
    if (body && /\bArray\.isArray\s*\(/.test(body)) {
      arrayHelpers.push(name);
    }
  }

  for (const field of requiredFields) {
    const directArrayCheck = new RegExp(
      `(?<!\\!)\\bArray\\.isArray\\s*\\([^)\\n]*\\b${field}\\b`,
    ).test(combined);
    const helperArrayCheck = arrayHelpers.some((helper) =>
      new RegExp(`\\b${helper}\\s*\\([^)\\n]*\\b${field}\\b`).test(combined),
    );
    if (!directArrayCheck && !helperArrayCheck) return false;
  }
  return true;
}

function voiceRecapLocalStorageArrayGuards(voiceCallStoreTs, meetingStoreTs) {
  return (
    storageHydrationGuardsArrayFields(voiceCallStoreTs, [
      "transcript",
      "actionItems",
    ]) &&
    storageHydrationGuardsArrayFields(meetingStoreTs, [
      "participants",
      "actionItems",
      "transcript",
    ])
  );
}

/**
 * Guard 49 (#1513 + #1516 null IPC + #1520 + #1521, monotonic subset):
 * Tracks Wave 4 P0 frontend Go-null slice/field hydration and forward-enum
 * crash boundaries across Auto-Review, Open Kitchen, Action Home, and Voice Recaps.
 */
export function checkWave4WebNullHydrationAndEnumCrashBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "wave4-web-null-hydration-and-forward-enum-crash-boundary";
  const rels = {
    autoreviewConsole:
      "apps/web/src/features/autoreview/autoreview-console-section.tsx",
    graduatedBanner:
      "apps/web/src/features/rooms/cards/graduated-autonomy-banner.tsx",
    breakerBanner:
      "apps/web/src/features/autoreview/outbound-breaker-alert-banner.tsx",
    openKitchenStore:
      "apps/web/src/features/open-kitchen/open-kitchen-store.ts",
    openKitchenSessions:
      "apps/web/src/features/open-kitchen/open-kitchen-sessions-section.tsx",
    actionHomeCard: "apps/web/src/features/action-home/action-home-card.tsx",
    actionHomeModel: "apps/web/src/features/action-home/action-home-model.ts",
    actionHomeQueries:
      "apps/web/src/features/action-home/action-home-queries.ts",
    voiceCallStore:
      "apps/web/src/features/rooms/chat/voice-mode/voice-call-summary-store.ts",
    meetingRecapStore:
      "apps/web/src/features/voice-companion/meeting-companion-recap-store.ts",
  };
  const { missing, loaded } = readSourceMap(repoRoot, guardId, rels);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const observedGaps = [];
  if (
    !autoReviewBoundaryEnumHasFallbacks(
      loaded.autoreviewConsole,
      loaded.graduatedBanner,
    )
  ) {
    observedGaps.push("autoreview-web:boundary-enum-default-fallback");
  }
  if (
    !autoReviewOverviewNullGuards(
      loaded.autoreviewConsole,
      loaded.breakerBanner,
    )
  ) {
    observedGaps.push("autoreview-web:overview-null-slice-and-config-guards");
  }
  if (
    !openKitchenNullSessionsAndSitesNormalized(
      loaded.openKitchenStore,
      loaded.openKitchenSessions,
    )
  ) {
    observedGaps.push("openkitchen-web:null-sessions-and-sites-normalization");
  }
  if (
    !actionHomeIconFallbackAndNullMuteGuards(
      loaded.actionHomeCard,
      loaded.actionHomeModel,
      loaded.actionHomeQueries,
    )
  ) {
    observedGaps.push(
      "actionhome-web:source-icon-fallback-and-null-mute-guards",
    );
  }
  if (
    !voiceRecapLocalStorageArrayGuards(
      loaded.voiceCallStore,
      loaded.meetingRecapStore,
    )
  ) {
    observedGaps.push(
      "voice-recap-web:localstorage-array-field-hydration-guard",
    );
  }

  observedGaps.sort();
  const effectiveBaseline = resolveBaseline(baseline);
  const monotonic = evalMonotonic({
    guardId,
    baselineKey: "wave4_web_null_and_enum_crash_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.wave4_web_null_and_enum_crash_legacy_gaps,
    violationMessages: {
      "actionhome-web:source-icon-fallback-and-null-mute-guards": `[${guardId}] Action Home (${rels.actionHomeCard}, ${rels.actionHomeModel}, ${rels.actionHomeQueries}) must provide a sourceIcon default fallback, guard null muted_at/label strings, and filter null mute items (#1520).`,
      "autoreview-web:boundary-enum-default-fallback": `[${guardId}] boundaryLabel in ${rels.autoreviewConsole} and ${rels.graduatedBanner} must handle unknown forward irreversible_boundary enums via a default fallback instead of returning undefined into t() (#1513).`,
      "autoreview-web:overview-null-slice-and-config-guards": `[${guardId}] ${rels.autoreviewConsole} and ${rels.breakerBanner} must guard Go-null overview.config and slice fields with optional chaining / Array.isArray (#1513).`,
      "openkitchen-web:null-sessions-and-sites-normalization": `[${guardId}] ${rels.openKitchenStore} and ${rels.openKitchenSessions} must normalize Go-null sessions slices and filter null entries from profile sites (#1516).`,
      "voice-recap-web:localstorage-array-field-hydration-guard": `[${guardId}] ${rels.voiceCallStore} and ${rels.meetingRecapStore} must validate/normalize array fields (actionItems, participants, transcript) during localStorage hydration (#1521).`,
    },
    ratchetReason: (gap) =>
      `Wave 4 Web null/enum crash gap "${gap}" is now fixed; tighten wave4_web_null_and_enum_crash_legacy_gaps in ratchet-baselines.json (#1513/#1516/#1520/#1521).`,
  });

  return {
    id: guardId,
    ok: monotonic.violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      observedGaps,
    },
    violations: monotonic.violations,
    ratchetDownCandidates: monotonic.ratchetDownCandidates,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const checks = [
    checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary(),
    checkWave4WebNullHydrationAndEnumCrashBoundary(),
  ];
  const violations = checks.flatMap((entry) => entry.violations);
  const ratchetDownCandidates = checks.flatMap(
    (entry) => entry.ratchetDownCandidates,
  );
  const summary = {
    ok: violations.length === 0,
    checks,
    violations,
    ratchetDownCandidates,
  };
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    for (const entry of checks) {
      process.stdout.write(`${entry.ok ? "PASS" : "FAIL"} ${entry.id}\n`);
    }
    for (const msg of violations) {
      process.stderr.write(`  - ${msg}\n`);
    }
  }
  process.exitCode = summary.ok ? 0 : 1;
}
