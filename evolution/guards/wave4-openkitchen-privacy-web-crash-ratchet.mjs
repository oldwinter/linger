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

import path from "node:path";
import { fileURLToPath } from "node:url";

import { readGoFnBlock } from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps as evalMonotonic,
  readBalancedBraces as scanBraces,
  readTsMethodBlock,
  stripCStyleComments as stripTsComms,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { extractSwitchCaseBodies as splitGoCases } from "./wave2-taint-rbac-confinement-ratchet.mjs";
import { readTsFunctionBlock as readRawTsFunction } from "./wave2-desktop-companion-idor-ratchet.mjs";
import { stripStringLiterals as maskQuoted } from "./wave2-routine-taint-dedupe-briefing-ratchet.mjs";

import {
  REPO_ROOT_DEFAULT,
  collectGoDirectAliases,
  collectTsDestructuredMemberAliases,
  collectTsDirectAliases,
  escapeRegex,
  findGoIfOpenBrace,
  hasNonNullishTsReturn,
  hasRealNonNullFilterCall,
  isDiscardedTsCallAt,
  isTsConstantLiteralArg,
  loadGuardBaseline as resolveBaseline,
  loadSourceFiles as readSourceMap,
  readBalancedParens as scanBalancedParens,
  stripDeadFalseBranches,
} from "./wave4-static-analysis-helpers.mjs";

// Evaluate assertions on reachable code, before masking literal comparisons.
const liveBlock = (read) => (source, name) =>
  stripDeadFalseBranches(read(source, name) ?? "");
const extractGoFn = liveBlock(readGoFnBlock);
const extractTsFunc = liveBlock(readRawTsFunction);
const extractTsMethod = liveBlock(readTsMethodBlock);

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

function sessionAccesses(code, receiver) {
  const aliases = collectGoDirectAliases(code, [receiver]);
  // Match both `op.agentBrowserSession` and dereferenced `(*op).agentBrowserSession` (#1590).
  const op = `(?:\\(\\s*\\*\\s*)?\\b(?:${[...aliases].join("|")})\\b(?:\\s*\\))?\\s*\\.\\s*`;
  const mutex = op + "(?:mu|browserMu|sessionMu)\\.";
  return {
    ...allFieldAccessesHoldMutex(
      code,
      new RegExp(op + "agentBrowserSession\\b"),
      new RegExp(mutex + "(?:Lock|RLock)\\s*\\("),
      new RegExp(mutex + "(?:Unlock|RUnlock)\\s*\\("),
    ),
    calls: new RegExp(op + "(\\w+)\\s*\\(", "g"),
  };
}

function goOpBrowserSessionSynchronized(fnBody, helperSources) {
  const code = maskQuoted(fnBody);
  const direct = sessionAccesses(code, "op");
  if (direct.seenAccess && !direct.allLocked) return false;
  let guarded = direct.seenAccess;
  for (const call of code.matchAll(direct.calls)) {
    const helper = maskQuoted(extractGoFn(helperSources, call[1]));
    const receiver = new RegExp(
      `^func\\s*\\(\\s*(\\w+)\\s+\\*operation\\s*\\)\\s*${call[1]}\\s*\\(`,
      "m",
    ).exec(helperSources)?.[1];
    if (!receiver) continue;
    const accesses = sessionAccesses(helper, receiver);
    if (!accesses.seenAccess) continue;
    if (!accesses.allLocked) return false;
    if (!/_\s*=\s*$/.test(code.slice(0, call.index))) guarded = true;
  }
  return guarded;
}

function watcherUsesCancellableContext(source, loop) {
  const derived =
    /\b(\w+)\s*,\s*(\w+)\s*:?=\s*context\.With(?:Cancel|Timeout|Deadline)\s*\(/g;
  const constructor = maskQuoted(extractGoFn(source, "newOpenKitchenHub"));
  const safe = new Set();
  // When the hub owns cancellation, the loop must receive the same
  // context that was paired with the cancellation callback in its constructor.
  if (
    !constructor ||
    [...constructor.matchAll(derived)].some(
      ([, ctx, cancel]) =>
        ctx !== "_" &&
        cancel !== "_" &&
        new RegExp(`\\bwatchCtx\\s*:\\s*${ctx}\\b`).test(constructor) &&
        new RegExp(`\\bcancelWatch\\s*:\\s*${cancel}\\b`).test(constructor),
    )
  ) {
    safe.add("h.watchCtx");
  }
  for (const [, ctx, cancel] of loop.matchAll(derived)) {
    if (
      ctx !== "_" &&
      cancel !== "_" &&
      new RegExp(`\\b${cancel}\\s*\\(\\s*\\)`).test(loop)
    )
      safe.add(ctx);
  }
  const captures = [
    ...loop.matchAll(/\bcaptureAndPublishFrame\s*\(\s*([^,]+)/g),
  ];
  return (
    captures.length > 0 &&
    captures.every((call) =>
      collectGoDirectAliases(loop.slice(0, call.index), safe).has(
        call[1].trim(),
      ),
    )
  );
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

  return watcherUsesCancellableContext(openKitchenGo, maskQuoted(watchFn));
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

// A classifier must control capture, either directly or via its result.
function gatesCapture(before, calls, accepts) {
  for (const call of before.matchAll(calls)) {
    const open = call.index + call[0].length - 1;
    const args = scanBalancedParens(before, open);
    if (
      !args ||
      !accepts(args, call[0]) ||
      isDiscardedTsCallAt(before, call.index)
    )
      continue;
    const prefix = before.slice(0, call.index);
    const binding = /\b(?:const|let|var)\s+(\w+)\s*=\s*$/.exec(prefix);
    const check = binding ? escapeRegex(binding[1]) : "CLASSIFIER";
    const usage = binding
      ? before.slice(open + args.length)
      : prefix + "CLASSIFIER" + before.slice(open + args.length);
    if (
      new RegExp(
        `\\bif\\s*\\(\\s*!\\s*${check}\\b[^;{}]*\\)\\s*\\{?[^{}]*$`,
      ).test(usage) ||
      new RegExp(
        `\\bif\\s*\\(\\s*${check}\\b[^)]*\\)\\s*\\{?\\s*return\\b`,
      ).test(usage) ||
      new RegExp(
        `\\b${check}\\b[^;?:]*\\?\\s*(?:undefined|null)\\s*:\\s*(?:await\\s+)?this\\.$`,
      ).test(usage)
    )
      return true;
  }
  return false;
}

function nativePointFeedsSelectedTextToClassifier(beforeRegion) {
  const selected = new Set(["selectedText"]);
  for (const [, name, rhs] of beforeRegion.matchAll(
    /\b(?:const|let|var)\s+(\w+)\s*=([^;]+)/g,
  )) {
    if (/\bselectedText\b/.test(rhs)) selected.add(name);
  }
  return gatesCapture(
    beforeRegion,
    /\b(?:classifyFieldMaskReason|classifyTeachTaskMaskReason|containsTeachTaskSecretPattern)\s*\(/g,
    (args) =>
      [...selected].some((name) => new RegExp(`\\b${name}\\b`).test(args)),
  );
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
  const regionIdx = nativeCode.search(/\bcaptureRegionAnchor\s*\(/);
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
  return gatesCapture(
    beforeNavAnchor,
    /\b(?:classifyFieldMaskReason|isSensitiveNavigationUrl|isSensitiveUrl|isLoginUrl|isAuthUrl|shouldSuppress\w*Screenshot|isProtectedAuthPage)\s*\(/g,
    (args, call) =>
      call.startsWith("classify")
        ? /(?:^|[{,\n])[ \t]*url\s*(?::|,|\})/.test(args)
        : /\burl\b/.test(args),
  );
}

function usedCall(code, pattern, accepts = () => true) {
  for (const call of code.matchAll(pattern)) {
    const args = scanBalancedParens(code, call.index + call[0].length - 1);
    if (args && accepts(args) && !isDiscardedTsCallAt(code, call.index))
      return true;
  }
  return false;
}

function tsFuncOrHelperStripsNulEffectively(privacyTs, fnName) {
  const fn = extractTsFunc(privacyTs, fnName);
  const replace =
    /\b\w+\.replace\s*\(\s*\/\\(?:x00|u0000|u\{0\}|0)\/[a-z]*g[a-z]*\s*,\s*(?:""|'')\s*\)/;
  // Require the normalization result to reach .test(), .replace() or return.
  function consumed(body, value, helper = false) {
    for (const [, lhs, rhs] of body.matchAll(
      /\b(?:(?:const|let|var)\s+(\w+)\s*=|return\s+)([^;]+);/g,
    )) {
      if (!value.test(rhs) || /\bvoid\b/.test(rhs)) continue;
      if (!lhs) return true;
      const use = helper
        ? `return\\s+${lhs}\\b`
        : `(?:return\\s+${lhs}\\b|\\.test\\s*\\(\\s*${lhs}\\b|${lhs}\\.replace\\s*\\()`;
      if (new RegExp(use).test(body)) return true;
    }
    return false;
  }
  if (consumed(fn, replace)) return true;
  for (const [, name] of fn.matchAll(/\b(\w+)\s*\(\s*text\s*\)/g)) {
    const helper = extractTsFunc(privacyTs, name);
    if (
      helper &&
      consumed(helper, replace, true) &&
      consumed(fn, new RegExp(`\\b${name}\\s*\\(\\s*text\\s*\\)`))
    )
      return true;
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
  if (
    !usedCall(hashBlock, /\b\w+\.(?:indexOf|split)\s*\(/g, (args) =>
      /^\(\s*["']\?["']\s*\)$/.test(args),
    ) ||
    !/\bparsed\.hash\s*=(?!=)/.test(hashBlock)
  )
    return false;

  // A discarded redaction call leaves the URL unchanged.
  if (!/\bparsed\.pathname\s*=(?!=)/.test(maskQuoted(scrubUrlFn))) return false;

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
      return stripDeadFalseBranches(
        stripTsComms(buildFn.slice(tplStart + 1, i)),
      );
    }
    i += 1;
  }
  return null;
}

function teachTaskDomHookCoversShadowDomAndPreTrimSecrets(domHookTs) {
  const script = extractInjectedObserverScript(domHookTs);
  if (!script) return false;

  if (!usedCall(script, /\b\w+\.composedPath\s*\(/g)) return false;
  const sensitive = extractTsFunc(script, "isSensitiveElement");
  if (
    !usedCall(sensitive, /\b\w+\.getAttribute\s*\(/g, (args) =>
      /^\(\s*["']data-testid["']\s*\)$/.test(args),
    )
  )
    return false;

  const css = extractTsFunc(script, "hasCssTextSecurity");
  if (css && !usedCall(sensitive, /\bhasCssTextSecurity\s*\(/g)) return false;
  const style = css || sensitive;
  if (
    !usedCall(style, /\bgetComputedStyle\s*\(/g) ||
    !/(?:webkitTextSecurity|text-security|WebkitTextSecurity)/.test(style)
  )
    return false;

  const emit = extractTsFunc(script, "emitInputLike");
  const trim = emit.search(/\btrimText\s*\(\s*[^,)\n]+,\s*160\s*\)/);
  const before = trim < 0 ? emit : emit.slice(0, trim);
  return usedCall(
    before,
    /\b(?:(?:SECRET_VALUE|SECRET_PATTERN|JWT)\w*\.test|isSecretValue|containsSecret|hasSecretPattern|redact\w*Secret|mask\w*Secret|containsInlineSecret)\s*\(/g,
    (args) =>
      !isTsConstantLiteralArg(args) &&
      /\b(?:rawValue|value|textContent|innerText)\b/.test(args),
  );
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
      const liveBody = stripDeadFalseBranches(body);
      const testPatterns = [
        rasterRe.test(liveBody)
          ? /\/[^/\n]*data:image[^/\n]*\/[a-z]*\.test\s*\([^)]+\)/
          : null,
        ...[...regexConsts].map(
          (reName) =>
            new RegExp(`\\b${escapeRegex(reName)}\\.test\\s*\\([^)]+\\)`),
        ),
      ].filter(Boolean);
      return testPatterns.some((testRe) => {
        const tm = testRe.exec(liveBody);
        if (!tm) return false;
        const before = liveBody.slice(0, tm.index);
        const after = liveBody.slice(tm.index + tm[0].length);
        // Case 1: ternary `RE.test(x) ? x : undefined|null|""`
        const tested = /\(\s*(\w+)\s*\)$/.exec(tm[0])?.[1];
        const result =
          /^\s*\?\s*(\w+)\s*:\s*(?:undefined|null|""|'')\s*(?:;|})/.exec(after);
        if (
          result &&
          tested === result[1] &&
          /\breturn\s+(?:\w+\s*&&\s*)?$/.test(before)
        ) {
          return true;
        }
        // Case 2: `if (!RE.test(x)) return undefined|null|""`
        if (
          /\bif\s*\(\s*!\s*$/.test(before) &&
          /^\s*\)\s*(?:\{[^}]*)?\breturn\s+(?:undefined|null|""|'')\b/.test(
            after,
          )
        ) {
          return true;
        }
        // Case 3: `if (RE.test(x)) { return x; } return undefined|null|""`
        if (
          /\bif\s*\(\s*$/.test(before) &&
          /^\s*\)\s*(?:\{[^}]*\breturn\b[^}]*\}|\breturn\b[^;]+;)\s*(?:else\s*\{?\s*)?return\s+(?:undefined|null|""|'')\b/.test(
            after,
          )
        ) {
          return true;
        }
        return false;
      });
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
  const live = stripDeadFalseBranches(tsx);
  const images = [...live.matchAll(/<img\b[^>]*?\bsrc\s*=\s*\{([^}]+)\}/g)];
  if (images.length === 0) return false;
  const validated = (value) => {
    const call = /^(\w+)\s*\(\s*[\w.]+\.frameDataUrl\s*\)$/.exec(value.trim());
    return (
      (call && validatorNames.has(call[1])) ||
      (hasInlineRegex(value) &&
        /\?\s*[\w.]+\.frameDataUrl\s*:\s*(?:null|undefined)/.test(value))
    );
  };
  return images.every((image) => {
    if (validated(image[1])) return true;
    const prefix = live.slice(0, image.index);
    const safe = new Set();
    for (const [, name, expr] of prefix.matchAll(
      /\bconst\s+(\w+)\s*=\s*([^;]+);/g,
    )) {
      if (validated(expr)) safe.add(name);
    }
    return collectTsDirectAliases(prefix, safe).has(image[1].trim());
  });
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
  const validReturn = (block) => hasNonNullishTsReturn(block, fnBody);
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
      if (/\breturn\b/.test(immediateDef)) return validReturn(immediateDef);
      // Support fallthrough `default:\n case "foo": return ...;`
      if (immediateDef.trim() === "") {
        const stopIdx = defTail.search(/\bbreak\b/);
        const fallthrough = stopIdx >= 0 ? defTail.slice(0, stopIdx) : defTail;
        if (/\breturn\b/.test(fallthrough)) return validReturn(fallthrough);
      }
    }
    const afterSwitch = fnBody.slice(openIdx + swBody.length);
    return validReturn(afterSwitch);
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

// Expand aliases one property at a time, including idiomatic JS/TS object destructuring
// (`const { config, personal_rules } = overview`, #1590 R39-G49-M2/M3/M4).
function memberAliases(code, roots, property) {
  return collectTsDestructuredMemberAliases(code, roots, property);
}

function dereferences(code, names, members) {
  const aliases = [...names].map(escapeRegex).join("|");
  return new RegExp(`\\b(?:${aliases})\\s*\\.\\s*(?:${members})\\b`).test(code);
}

function outboundBannerGuardsNullAlerts(code) {
  const aliases = collectTsDirectAliases(code, ["alerts"]);
  const earlyGuard =
    /\bif\s*\(\s*!\s*Array\.isArray\s*\(\s*alerts\s*\)(?:\s*\|\|\s*alerts\.length\s*===\s*0)?\s*\)\s*(?:return\s+null|\{[^}]*\breturn\s+null)/.exec(
      code,
    );
  const unchecked = earlyGuard ? code.slice(0, earlyGuard.index) : code;
  return (
    /\balerts\b/.test(code) && !dereferences(unchecked, aliases, "map|length")
  );
}

function autoReviewOverviewNullGuards(consoleTsx, breakerBannerTsx) {
  const consoleFn = extractTsFunc(consoleTsx, "AutoreviewConsoleSection");
  const bannerFn = extractTsFunc(
    breakerBannerTsx,
    "OutboundBreakerAlertBanner",
  );
  if (!consoleFn || !bannerFn) return false;

  const consoleCode = maskQuoted(consoleFn);
  const config = memberAliases(consoleCode, ["overview"], "config");
  if (dereferences(consoleCode, config, "circuit_breaker")) return false;
  for (const field of [
    "personal_rules",
    "irreversible_boundaries",
    "autonomy_categories",
    "circuit_breaker_alerts",
  ]) {
    const lists = memberAliases(consoleCode, ["overview"], field);
    if (dereferences(consoleCode, lists, "length|map|filter")) return false;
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
    dereferences(
      mergeCode,
      memberAliases(mergeCode, ["prev", "incoming"], "sessions"),
      "map|length|filter",
    ) ||
    dereferences(
      selectCode,
      memberAliases(selectCode, ["snapshot"], "sessions"),
      "map|length|filter",
    );
  if (rawStoreDeref) return false;

  const storeCode = maskQuoted(stripDeadFalseBranches(storeTs));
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
  const filtersSites =
    /(?:\bArray\.isArray\s*\(\s*data\?\.sites\s*\)\s*\?\s*data\.sites|\(\s*Array\.isArray\s*\(\s*data\?\.sites\s*\)\s*\?\s*data\.sites\s*:\s*\[\s*\]\s*\)|\bdata\?\.sites\?)\.filter\s*\(/.exec(
      sectionCode,
    );
  if (filtersSites)
    return hasRealNonNullFilterCall(
      sectionFn,
      filtersSites.index + filtersSites[0].length - 1,
      sessionsSectionTsx,
    );
  return usedCall(
    sectionCode,
    /\b(?:normalize\w*Sites|sanitize\w*Sites|filterValid\w*Sites)\s*\(/g,
    (args) => /\bdata\?\.sites\b/.test(args),
  );
}

function actionHomeIconFallbackAndNullMuteGuards(cardTsx, modelTs, queriesTs) {
  const sourceIconFn = extractTsFunc(cardTsx, "sourceIcon");
  const mergeMutesFn = extractTsFunc(modelTs, "mergeActionHomeMuteRules");
  const labelFn = extractTsFunc(modelTs, "localizeActionHomeMuteLabel");
  const mutesQueryFn = extractTsFunc(queriesTs, "actionHomeMutesQueryOptions");
  if (!sourceIconFn || !mergeMutesFn || !labelFn || !mutesQueryFn) return false;

  if (!hasTsSwitchDefaultOrFallback(sourceIconFn)) return false;

  const mergeCode = maskQuoted(mergeMutesFn);
  if (
    dereferences(
      mergeCode,
      memberAliases(mergeCode, ["a", "b"], "muted_at"),
      "localeCompare",
    )
  )
    return false;

  for (const label of memberAliases(labelFn, ["rule"], "label")) {
    const name = escapeRegex(label);
    for (const use of labelFn.matchAll(
      new RegExp(`\\b${name}\\.trim\\s*\\(`, "g"),
    )) {
      if (
        !new RegExp(
          `\\btypeof\\s+${name}\\s*===?\\s*["']string["']\\s*\\?\\s*$`,
        ).test(labelFn.slice(0, use.index))
      )
        return false;
    }
  }

  const query = maskQuoted(mutesQueryFn);
  const filter =
    /(?:\braw\??\.items|\(\s*Array\.isArray\s*\(\s*raw\?\.items\s*\)\s*\?\s*raw\.items\s*:\s*\[\s*\]\s*\))\.filter\s*\(/.exec(
      query,
    );
  if (filter)
    return hasRealNonNullFilterCall(
      mutesQueryFn,
      filter.index + filter[0].length - 1,
      queriesTs,
    );
  return /\breturn\s+normalize\w*Mute\w*\s*\(\s*raw(?:\?\.items)?\s*\)/.test(
    query,
  );
}

// Match the returned transformation, not arbitrary Array.isArray calls in the
// storage module. Support a returned filter, inline map, or one local mapper.
function storageHydrationGuardsArrayFields(storeTs, requiredFields) {
  const read = maskQuoted(extractTsFunc(storeTs, "readFromStorage"));
  const transform = /\breturn\s+\w+\s*\.(filter|map)\s*\(/.exec(read);
  if (!transform) return false;
  const args = scanBalancedParens(
    read,
    transform.index + transform[0].length - 1,
  );
  if (!args) return false;
  const callback = args.slice(1, -1).trim().replace(/,$/, "").trim();
  const expression = callback.split("=>").at(-1).trim();
  if (transform[1] === "filter") {
    if (/[|;{}]/.test(expression)) return false;
    const checks = expression.split("&&").map((part) => part.trim());
    return requiredFields.every((field) =>
      checks.some((check) =>
        new RegExp(`^Array\\.isArray\\s*\\(\\s*\\w+\\.${field}\\s*\\)$`).test(
          check,
        ),
      ),
    );
  }

  const mapper = /^(\w+)(?:\s*\(\s*\w+\s*\))?$/.exec(expression);
  const body = mapper
    ? maskQuoted(extractTsFunc(storeTs, mapper[1]))
    : callback;
  const objectStart = (
    mapper ? /\breturn\s*\{/ : /(?:\breturn\s*|=>\s*\(\s*)\{/
  ).exec(body);
  if (!objectStart) return false;
  const result = scanBraces(
    body,
    objectStart.index + objectStart[0].length - 1,
  );
  if (!result) return false;

  // Reject trailing raw-object spread (`{ transcript: ..., ...entry }`, #1590 R39-G49-M5-spread-overwrite)
  // that overwrites validated array fields, while permitting safe single-key conditional spreads like
  // `...(typeof raw.livePageDocumentId === "string" ? { livePageDocumentId: raw.livePageDocumentId } : {})`.
  let lastOverwriteSpreadIdx = -1;
  {
    let depth = 0;
    for (let i = 1; i < result.length - 1; i += 1) {
      const ch = result[i];
      if (ch === "{" || ch === "(" || ch === "[") depth += 1;
      else if (ch === "}" || ch === ")" || ch === "]") depth -= 1;
      else if (depth === 0 && result.startsWith("...", i)) {
        const afterDots = result.slice(i + 3).trimStart();
        let isSafeSingleFieldSpread = false;
        if (afterDots.startsWith("(")) {
          const parens = scanBalancedParens(afterDots, 0);
          if (parens) {
            const inner = parens.slice(1, -1);
            const ternaryArms = /\?\s*(\{[^}]*\})\s*:\s*(\{[^}]*\})\s*$/.exec(
              inner,
            );
            if (ternaryArms) {
              const armText = `${ternaryArms[1]} ${ternaryArms[2]}`;
              const touchesRequired = requiredFields.some((f) =>
                new RegExp(`\\b${escapeRegex(f)}\\b`).test(armText),
              );
              if (!touchesRequired) isSafeSingleFieldSpread = true;
            }
          }
        }
        if (!isSafeSingleFieldSpread) {
          lastOverwriteSpreadIdx = i;
        }
      }
    }
  }

  return requiredFields.every((field) => {
    const property = new RegExp(
      `(?:^|[,{])\\s*${field}\\s*(?::\\s*([^,}]+))?(?=[,}])`,
    ).exec(result);
    if (!property || property.index < lastOverwriteSpreadIdx) return false;
    let value = property[1]?.trim() ?? field;
    if (/^\w+$/.test(value)) {
      const initializer = new RegExp(
        `\\b(?:const|let)\\s+${value}\\b(?:\\s*:[^=]+)?\\s*=\\s*([^;]+);`,
      ).exec(body);
      if (!initializer) return false;
      value = initializer[1].trim();
    }
    // Require the checked field in the true arm and an empty array fallback.
    const ternary = new RegExp(
      `^Array\\.isArray\\s*\\(\\s*(\\w+\\.${field})\\s*\\)\\s*\\?\\s*\\1\\b[\\s\\S]*:\\s*\\[\\s*\\]$`,
    );
    if (ternary.test(value)) return true;
    const helper = new RegExp(`^(\\w+)\\s*\\(\\s*\\w+\\.${field}\\s*\\)$`).exec(
      value,
    );
    if (!helper) return false;
    const normalizer = extractTsFunc(storeTs, helper[1]);
    return /\breturn\s+Array\.isArray\s*\(\s*(\w+)\s*\)\s*\?\s*\1\s*:\s*\[\s*\]/.test(
      normalizer,
    );
  });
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
