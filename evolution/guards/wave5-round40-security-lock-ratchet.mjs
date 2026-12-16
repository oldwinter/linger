#!/usr/bin/env node
// Pure Node.js zero-debt anti-regression ratchet for Guard 56 (Round 40 security, session, preview & recovery lock, PRs #1634, #1635, #1636):
// - Local-Daemon Conversation Redaction & Root Confinement (PR #1634 — #1625, #1630):
//   * editDiff redacts both old and new edit text via RedactSecrets BEFORE formatting diff hunks
//   * sessionRoot & openSession pin session containers beneath os.OpenRoot(home) with Lstat + os.SameFile TOCTOU verification
// - TeamHub CLI Protected Output Boundary (PR #1634 — #1629):
//   * protected-output.ts validates lexical/resolved/canonical/post-mkdir segments, rejects symlinks via inspectOutput,
//     and opens with O_WRONLY | O_CREAT | O_NOFOLLOW | (force ? O_TRUNC : O_EXCL)
//   * connector-files.ts, document-image-commands.ts, and agent-package-commands.ts all invoke assertPublicPath
// - Desktop Teach-a-Task Session Ownership & Mobile Gateway Parity (PR #1636 — #1527, #1632):
//   * TeachTaskController.startSession detaches old preview synchronously before recorder.start and rechecks
//     #isActiveRecordingSession after async preview attach and before/after native bridge setup;
//     attachPreviewView rejects non-recording/non-paused sessions
//   * Desktop companion/gateway.ts and TeamHub mobilegateway/dispatch.go both reject non-canonical paths
//     (trailing slash, //, %20, space) and encoded query NULs (%00) with 404 before upstream dispatch
// - Node-Services Queued Run Cleanup Settlement (PR #1636 — #1361):
//   * ContextExecutor records cleanup_unconfirmed on ContextRuntimeCleanupError and awaits #failQueuedRuns before throwing
// - Web TerminalConversation Null/Non-String Hardening (PR #1635 — #1626):
//   * TerminalConversation filters conversation.entries via verified non-null object predicate and guards toolLabel against non-string names

import path from "node:path";
import { fileURLToPath } from "node:url";

import { readGoFnBlock } from "./security-boundary-ratchet.mjs";
import {
  readBalancedBraces,
  readTsMethodBlock,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { readTsFunctionBlock as extractTsFnG56 } from "./wave2-desktop-companion-idor-ratchet.mjs";
import {
  REPO_ROOT_DEFAULT,
  escapeRegex,
  evalStringEqCond,
  findGoIfOpenBrace,
  goStringLiteralPattern,
  hasRealNonNullFilterCall,
  isAlwaysFalseExpr,
  loadSourceFiles,
  readBalancedParens,
  splitTopLevelOp,
  stripDeadFalseBranches,
  unwrapOuterParens,
} from "./wave4-static-analysis-helpers.mjs";

export function hasTopLevelDisjunct(cond, pred) {
  return splitTopLevelOp(unwrapOuterParens(cond), "||").some(
    (d) => !isAlwaysFalseExpr(d) && pred(unwrapOuterParens(d)),
  );
}

export function hasLiveGoIf(liveCode, condPred, bodyPred) {
  const ifRe = /\bif\b/g;
  let m;
  while ((m = ifRe.exec(liveCode)) !== null) {
    const bIdx = findGoIfOpenBrace(liveCode, m.index + 2);
    if (bIdx < 0) continue;
    const cond = liveCode.slice(m.index + 2, bIdx);
    if (isAlwaysFalseExpr(cond)) continue;
    const body = readBalancedBraces(liveCode, bIdx);
    if (!body) continue;
    if (condPred(cond) && bodyPred(stripDeadFalseBranches(body))) return true;
  }
  return false;
}

export function hasLiveTsIf(liveCode, condPred, bodyPred) {
  const ifRe = /\bif\s*\(/g;
  let m;
  while ((m = ifRe.exec(liveCode)) !== null) {
    const openIdx = m.index + m[0].length - 1;
    const condParens = readBalancedParens(liveCode, openIdx);
    if (!condParens) continue;
    const cond = condParens.slice(1, -1);
    if (isAlwaysFalseExpr(cond)) continue;
    const afterCond = liveCode.slice(openIdx + condParens.length).trimStart();
    let body;
    if (afterCond.startsWith("{")) {
      body = readBalancedBraces(afterCond, 0) ?? "";
    } else {
      const semi = afterCond.search(/[;\n]/);
      body = semi >= 0 ? afterCond.slice(0, semi) : afterCond;
    }
    if (condPred(cond) && bodyPred(stripDeadFalseBranches(body))) return true;
  }
  return false;
}

function verifyDaemonConversationRedactionAndRootLocks(
  redactSanitizeGo,
  convRecordsGo,
  convGo,
) {
  const violations = [];

  // 1a. #1625/#1649 (G56-1A): provider/redact/sanitize.go Text skips leading (unconditional or
  //     line-start) diff/option markers (- / +) after privateKeyEnd and before word() tokenization.
  const textFn = readGoFnBlock(redactSanitizeGo, "Text");
  const liveText = textFn ? stripDeadFalseBranches(textFn) : "";
  const privKeyIdx = liveText.search(/\bprivateKeyEnd\s*\(/);
  const wordCheckIdx = liveText.search(
    /!\s*word\s*\(\s*input\s*\[\s*i\s*\]\s*\)/,
  );
  const diffMarkerWindow =
    privKeyIdx >= 0 && wordCheckIdx > privKeyIdx
      ? liveText.slice(privKeyIdx, wordCheckIdx)
      : "";
  const isLineStartCheck = (expr) =>
    hasTopLevelDisjunct(expr, (d) => !/&&/.test(d) && /^i\s*==\s*0$/.test(d)) &&
    hasTopLevelDisjunct(
      expr,
      (d) =>
        !/&&/.test(d) && /^input\s*\[\s*i\s*-\s*1\s*\]\s*==\s*'\\n'$/.test(d),
    );
  const isSignCheck = (expr) =>
    hasTopLevelDisjunct(
      expr,
      (d) => !/&&/.test(d) && /^input\s*\[\s*i\s*\]\s*==\s*'-'$/.test(d),
    ) &&
    hasTopLevelDisjunct(
      expr,
      (d) => !/&&/.test(d) && /^input\s*\[\s*i\s*\]\s*==\s*'\+'$/.test(d),
    );
  const sanitizeSkipsDiffMarkers =
    Boolean(diffMarkerWindow) &&
    hasLiveGoIf(
      diffMarkerWindow,
      (cond) => {
        const conj = splitTopLevelOp(unwrapOuterParens(cond), "&&");
        if (conj.length === 1) return isSignCheck(conj[0]);
        if (conj.length === 2) {
          return conj.some(isLineStartCheck) && conj.some(isSignCheck);
        }
        return false;
      },
      (body) => /\bi\+\+/.test(body) && /\bcontinue\b/.test(body),
    );
  if (!sanitizeSkipsDiffMarkers) {
    violations.push(
      "provider/redact/sanitize.go Text must skip leading or line-start diff/option markers ('-' or '+') after privateKeyEnd and before word() tokenization (#1625/#1652).",
    );
  }

  // 1b. #1625 (G56-1B): editDiff redacts BOTH old_string+oldText and new_string+newText via RedactSecrets
  const editDiffFn = readGoFnBlock(convRecordsGo, "editDiff");
  const liveDiff = editDiffFn ? stripDeadFalseBranches(editDiffFn) : "";
  let diffRedacted = false;
  if (liveDiff) {
    const beforeMatch =
      /(?:^|[\n;{])[ \t]*(?!_\b)([A-Za-z_]\w*)\s*:?=\s*RedactSecrets\s*\(/m.exec(
        liveDiff,
      );
    const beforeArgs = beforeMatch
      ? readBalancedParens(
          liveDiff,
          beforeMatch.index + beforeMatch[0].length - 1,
        )
      : "";
    const afterStart = beforeMatch
      ? beforeMatch.index + beforeMatch[0].length + beforeArgs.length - 1
      : -1;
    const afterMatch =
      afterStart >= 0
        ? /(?:^|[\n;{])[ \t]*(?!_\b)([A-Za-z_]\w*)\s*:?=\s*RedactSecrets\s*\(/m.exec(
            liveDiff.slice(afterStart),
          )
        : null;
    const afterAbsIdx = afterMatch ? afterStart + afterMatch.index : -1;
    const afterArgs = afterMatch
      ? readBalancedParens(liveDiff, afterAbsIdx + afterMatch[0].length - 1)
      : "";
    const hasBothOld =
      new RegExp(goStringLiteralPattern("old_string")).test(beforeArgs) &&
      new RegExp(goStringLiteralPattern("oldText")).test(beforeArgs);
    const hasBothNew =
      new RegExp(goStringLiteralPattern("new_string")).test(afterArgs) &&
      new RegExp(goStringLiteralPattern("newText")).test(afterArgs);
    if (beforeMatch && afterMatch && hasBothOld && hasBothNew) {
      const bVar = escapeRegex(beforeMatch[1]);
      const aVar = escapeRegex(afterMatch[1]);
      const afterRedact = liveDiff.slice(
        afterAbsIdx + afterMatch[0].length + afterArgs.length - 1,
      );
      diffRedacted =
        new RegExp(
          `\\bhunks\\s*=\\s*append\\s*\\([^\\n]*\\b${bVar}\\b[^\\n]*\\b${aVar}\\b`,
        ).test(afterRedact) &&
        !new RegExp(
          `(?:^|[\\n;{])[ \\t]*${bVar}\\s*=\\s*(?!RedactSecrets\\s*\\()`,
          "m",
        ).test(afterRedact) &&
        !new RegExp(
          `(?:^|[\\n;{])[ \\t]*${aVar}\\s*=\\s*(?!RedactSecrets\\s*\\()`,
          "m",
        ).test(afterRedact);
    }
  }
  if (!diffRedacted) {
    violations.push(
      "herdrcore/conversation_records.go editDiff must redact both (old_string + oldText) and (new_string + newText) via RedactSecrets before formatting diff hunks (#1625/#1652).",
    );
  }

  // 2. #1630 (G56-2A/2B): ReadConversation project symlink check + 512KiB->4MiB tail growth,
  //    and sessionRoot / openSession strict top-level || Lstat + IsDir/IsRegular + os.SameFile checks.
  const readConvFn = readGoFnBlock(convGo, "ReadConversation");
  const liveReadConv = readConvFn ? stripDeadFalseBranches(readConvFn) : "";
  const readConvOk =
    Boolean(liveReadConv) &&
    /\bsessionRoot\s*\(\s*home\s*,\s*dir\s*\)/.test(liveReadConv) &&
    hasLiveGoIf(
      liveReadConv,
      (c) => /\bproject\s*!=\s*""/.test(c),
      (b) =>
        /\broot\.Lstat\s*\(\s*project\s*\)/.test(b) &&
        hasLiveGoIf(
          b,
          (ic) =>
            hasTopLevelDisjunct(ic, (d) => /\berr\s*!=\s*nil\b/.test(d)) &&
            hasTopLevelDisjunct(ic, (d) =>
              /^!\s*info\.IsDir\s*\(\s*\)$/.test(d),
            ),
          (ib) => /\breturn\s+nil\b/.test(ib),
        ),
    ) &&
    /\bopenSession\s*\(\s*root\s*,/.test(liveReadConv) &&
    /\bfor\s+window\s*:=\s*int64\s*\(\s*conversationTail\s*\)\s*;\s*window\s*<=\s*maxConversationTail\s*&&\s*ctx\.Err\s*\(\s*\)\s*==\s*nil\s*;\s*window\s*\*=\s*2\b/.test(
      liveReadConv,
    ) &&
    /\bf\.ReadAt\s*\(\s*tail\s*,\s*start\s*\)/.test(liveReadConv);

  const rootFn = readGoFnBlock(convGo, "sessionRoot");
  const openFn = readGoFnBlock(convGo, "openSession");
  const liveRoot = rootFn ? stripDeadFalseBranches(rootFn) : "";
  const liveOpen = openFn ? stripDeadFalseBranches(openFn) : "";
  const rootPinned =
    Boolean(liveRoot) &&
    /\bos\.OpenRoot\s*\(\s*home\s*\)/.test(liveRoot) &&
    /\bbase\.Lstat\s*\(\s*dir\s*\)/.test(liveRoot) &&
    hasLiveGoIf(
      liveRoot,
      (c) =>
        hasTopLevelDisjunct(c, (d) => /^err\s*!=\s*nil$/.test(d)) &&
        hasTopLevelDisjunct(c, (d) => /^!\s*info\.IsDir\s*\(\s*\)$/.test(d)),
      (b) => /\breturn\s+nil\b/.test(b),
    ) &&
    /\bbase\.OpenRoot\s*\(\s*dir\s*\)/.test(liveRoot) &&
    hasLiveGoIf(
      liveRoot,
      (c) =>
        hasTopLevelDisjunct(c, (d) => /\berr\s*!=\s*nil$/.test(d)) &&
        hasTopLevelDisjunct(c, (d) =>
          /^!\s*os\.SameFile\s*\(\s*info\s*,\s*actual\s*\)$/.test(d),
        ),
      (b) => /\broot\.Close\s*\(\s*\)/.test(b) && /\breturn\s+nil\b/.test(b),
    );
  const filePinned =
    Boolean(liveOpen) &&
    /\broot\.Lstat\s*\(\s*name\s*\)/.test(liveOpen) &&
    hasLiveGoIf(
      liveOpen,
      (c) =>
        hasTopLevelDisjunct(c, (d) => /^err\s*!=\s*nil$/.test(d)) &&
        hasTopLevelDisjunct(c, (d) =>
          /^!\s*info\.Mode\s*\(\s*\)\.IsRegular\s*\(\s*\)$/.test(d),
        ),
      (b) => /\breturn\s+nil\b/.test(b),
    ) &&
    /\broot\.Open\s*\(\s*name\s*\)/.test(liveOpen) &&
    hasLiveGoIf(
      liveOpen,
      (c) =>
        hasTopLevelDisjunct(c, (d) => /\berr\s*!=\s*nil$/.test(d)) &&
        hasTopLevelDisjunct(c, (d) =>
          /^!\s*os\.SameFile\s*\(\s*info\s*,\s*actual\s*\)$/.test(d),
        ),
      (b) => /\bf\.Close\s*\(\s*\)/.test(b) && /\breturn\s+nil\b/.test(b),
    );
  if (!readConvOk || !rootPinned || !filePinned) {
    violations.push(
      "herdrcore/conversation.go ReadConversation, sessionRoot, and openSession must enforce root.Lstat(project), bounded conversationTail->maxConversationTail growth, and top-level || Lstat/IsDir/IsRegular/os.SameFile checks (#1630/#1652).",
    );
  }

  return violations;
}

function verifyTeamHubCliProtectedOutputLocks(loaded) {
  const violations = [];
  const segFn = extractTsFnG56(loaded.protectedOutput, "assertOutputSegments");
  const inspectFn = extractTsFnG56(loaded.protectedOutput, "inspectOutput");
  const publicFn = extractTsFnG56(loaded.protectedOutput, "assertPublicPath");
  const liveSeg = segFn ? stripDeadFalseBranches(segFn) : "";
  const liveInspect = inspectFn ? stripDeadFalseBranches(inspectFn) : "";
  const livePublic = publicFn ? stripDeadFalseBranches(publicFn) : "";

  const segOk =
    Boolean(liveSeg) &&
    hasLiveTsIf(
      liveSeg,
      (c) => /\bisExcludedPublicationEntry\b/.test(c),
      (b) => /\bthrow\s+new\s+CliError\b/.test(b),
    );
  const inspectOk =
    Boolean(liveInspect) &&
    hasLiveTsIf(
      liveInspect,
      (c) => /!\s*entry\.isFile\s*\(\s*\)/.test(c),
      (b) => /\bthrow\s+new\s+CliError\b/.test(b),
    );
  const mkdirIdx = livePublic.search(/\bmkdir\s*\(/);
  const preMkdir = mkdirIdx > 0 ? livePublic.slice(0, mkdirIdx) : "";
  const postMkdir = mkdirIdx > 0 ? livePublic.slice(mkdirIdx) : "";
  const openMatch = /\bopen\s*\(/.exec(postMkdir);
  const openArgs = openMatch
    ? readBalancedParens(postMkdir, openMatch.index + openMatch[0].length - 1)
    : "";
  const openArgParts = openArgs
    ? splitTopLevelOp(openArgs.slice(1, -1), ",")
    : [];
  const openFlagsExpr = openArgParts[1] ?? "";
  // Require O_WRONLY, O_CREAT, and O_NOFOLLOW as unconditional top-level bitwise-OR terms (never gated on !force, #1652 G56-3B).
  const flagTerms = splitTopLevelOp(openFlagsExpr, "|").map((t) =>
    unwrapOuterParens(t),
  );
  const hasUnconditionalFlag = (flag) =>
    flagTerms.some(
      (t) => !t.includes("?") && new RegExp(`\\b${flag}\\b`).test(t),
    );
  const hasForceTruncOrExcl = flagTerms.some((t) =>
    /\bforce\s*\?[^:]*\bO_TRUNC\b[^:]*:[^\n]*\bO_EXCL\b/.test(t),
  );
  const publicOk =
    Boolean(livePublic) &&
    mkdirIdx > 0 &&
    /\bawait\s+realpath\s*\(\s*ancestor\s*\)/.test(preMkdir) &&
    /\bassertOutputSegments\s*\(\s*filename\s*\)/.test(preMkdir) &&
    /\bassertOutputSegments\s*\(\s*output\s*\)/.test(preMkdir) &&
    /\bassertOutputSegments\s*\(\s*canonical\s*\)/.test(preMkdir) &&
    /\binspectOutput\s*\(\s*canonical\s*\)/.test(preMkdir) &&
    /\bconst\s+directory\s*=\s*await\s+realpath\s*\(\s*parent\s*\)/.test(
      postMkdir,
    ) &&
    /\bassertOutputSegments\s*\(\s*directory\s*\)/.test(postMkdir) &&
    hasLiveTsIf(
      postMkdir,
      (c) => /^\s*force\s*$/.test(c.trim()),
      (b) => /\bawait\s+inspectOutput\s*\(\s*target\s*\)/.test(b),
    ) &&
    hasUnconditionalFlag("O_WRONLY") &&
    hasUnconditionalFlag("O_CREAT") &&
    hasUnconditionalFlag("O_NOFOLLOW") &&
    hasForceTruncOrExcl;

  const missingCallers = [];
  for (const [label, src] of [
    ["connector-files.ts", loaded.connectorFiles],
    ["document-image-commands.ts", loaded.docImageCommands],
    ["agent-package-commands.ts", loaded.agentPkgCommands],
  ]) {
    const live = stripDeadFalseBranches(src);
    const imported =
      /\bimport\s+[^;]*\bassertPublicPath\b[^;]*from\s+["']\.\/files\/protected-output\.js["']/.test(
        live,
      );
    const bindMatch =
      /\b(?:const|let)\s+(\w+)\s*=\s*await\s+assertPublicPath\s*\(/.exec(live);
    const rawFsWrite =
      /\bimport\s+[^;]*\bwriteFile\b[^;]*from\s+["']node:fs(?:\/promises)?["']/.test(
        live,
      ) || /\bfs(?:\.promises)?\.writeFile\s*\(/.test(live);
    const callsProtectedWrite =
      Boolean(bindMatch) &&
      (new RegExp(
        `\\bawait\\s+${escapeRegex(bindMatch[1])}\\.writeFile\\s*\\(`,
      ).test(live) ||
        /\bawait\s+\w+\.writeFile\s*\(\s*bytes\b/.test(live));
    if (!imported || !callsProtectedWrite || rawFsWrite) {
      missingCallers.push(label);
    }
  }
  if (!segOk || !inspectOk || !publicOk || missingCallers.length > 0) {
    violations.push(
      `teamhub-cli protected-output.ts must resolve realpath pre/post-mkdir, call if (force) await inspectOutput(target), keep unconditional O_NOFOLLOW, and route all 3 download/export commands through output.writeFile without raw fs.writeFile (failed: ${missingCallers.join(", ") || "protected-output.ts"}) (#1629/#1652).`,
    );
  }
  return violations;
}

function verifyTeachTaskSessionAndGatewayParityLocks(loaded) {
  const violations = [];

  // 1. #1527 (G56-4A/4B/4C): TeachTaskController startSession checks EACH #isActiveRecordingSession site
  //    independently (:198, :205, :208), #tryAttachPreview verifies #isAttachableSession, and attachPreviewView detaches before attach.
  const startFn = readTsMethodBlock(loaded.teachController, "startSession");
  const attachFn = readTsMethodBlock(
    loaded.teachController,
    "attachPreviewView",
  );
  const tryAttachFn = readTsMethodBlock(
    loaded.teachController,
    "#tryAttachPreview",
  );
  const attachableFn = readTsMethodBlock(
    loaded.teachController,
    "#isAttachableSession",
  );
  const liveStart = startFn ? stripDeadFalseBranches(startFn) : "";
  const liveAttach = attachFn ? stripDeadFalseBranches(attachFn) : "";
  const liveTryAttach = tryAttachFn ? stripDeadFalseBranches(tryAttachFn) : "";
  const liveAttachable = attachableFn
    ? stripDeadFalseBranches(attachableFn)
    : "";
  let startSessionOk = false;
  if (liveStart) {
    const detachIdx = liveStart.search(/\bthis\.#detachPreview\s*\(\s*\)/);
    const recStartIdx = liveStart.search(/\bthis\.#recorder\.start\s*\(/);
    const tryAttachIdx = liveStart.search(
      /\bawait\s+this\.#tryAttachPreview\s*\(/,
    );
    const ensureBridgeIdx = liveStart.search(
      /\bawait\s+this\.#ensureNativeBridge\s*\(/,
    );
    const activeRe = /\bthis\.#isActiveRecordingSession\s*\(\s*sessionId\s*\)/;
    const guardsClearAttached =
      tryAttachIdx >= 0 &&
      ensureBridgeIdx > tryAttachIdx &&
      hasLiveTsIf(
        liveStart.slice(tryAttachIdx, ensureBridgeIdx),
        (c) => /!\s*attached\b/.test(c) && activeRe.test(c),
        (b) => /\bthis\.#recorder\.setAttachedPreview\s*\(\s*null\s*\)/.test(b),
      );
    const guardsBeforeBridge =
      tryAttachIdx >= 0 &&
      hasLiveTsIf(
        liveStart.slice(tryAttachIdx),
        (c) => activeRe.test(c),
        (b) => /\bawait\s+this\.#ensureNativeBridge\s*\(/.test(b),
      );
    const guardsAfterBridge =
      ensureBridgeIdx >= 0 &&
      hasLiveTsIf(
        liveStart.slice(ensureBridgeIdx),
        (c) => activeRe.test(c),
        (b) => /\bbridge\?\.warmup\b/.test(b),
      );
    startSessionOk =
      detachIdx >= 0 &&
      recStartIdx > detachIdx &&
      tryAttachIdx > recStartIdx &&
      ensureBridgeIdx > tryAttachIdx &&
      guardsClearAttached &&
      guardsBeforeBridge &&
      guardsAfterBridge;
  }
  const tryAttachDetachIdx = liveAttach.search(
    /\bthis\.#detachPreview\s*\(\s*\)/,
  );
  const tryAttachCallIdx = liveAttach.search(
    /\bthis\.#tryAttachPreview\s*\(\s*previewId\s*,\s*current\.sessionId\s*\)/,
  );
  const attachViewOk =
    Boolean(liveAttach) &&
    tryAttachDetachIdx >= 0 &&
    tryAttachCallIdx > tryAttachDetachIdx &&
    hasLiveTsIf(
      liveAttach,
      (c) => {
        const isStatus = (e) => e.trim() === "current.status";
        return (
          evalStringEqCond(c, isStatus, "idle") === true &&
          evalStringEqCond(c, isStatus, "recording") === false &&
          evalStringEqCond(c, isStatus, "paused") === false
        );
      },
      (b) => /\breturn\s*\{[^}]*\bok\s*:\s*false\b/.test(b),
    );
  const resolveHostIdx = liveTryAttach.search(
    /\bthis\.#resolvePreviewHost\s*\(/,
  );
  const tryAttachGuarded =
    Boolean(liveTryAttach) &&
    resolveHostIdx > 0 &&
    hasLiveTsIf(
      liveTryAttach.slice(0, resolveHostIdx),
      (c) =>
        /!\s*this\.#isAttachableSession\s*\(\s*expectedSessionId\s*\)/.test(c),
      (b) => /\breturn\s+false\b/.test(b),
    ) &&
    Boolean(liveAttachable) &&
    hasLiveTsIf(
      liveAttachable,
      (c) => {
        const isSnapStatus = (e) => e.trim() === "snap.status";
        return (
          evalStringEqCond(c, isSnapStatus, "idle") === true &&
          evalStringEqCond(c, isSnapStatus, "recording") === false &&
          evalStringEqCond(c, isSnapStatus, "paused") === false
        );
      },
      (b) => /\breturn\s+false\b/.test(b),
    ) &&
    hasLiveTsIf(
      liveAttachable,
      (c) => /\bsnap\.sessionId\s*!==?\s*sessionId\b/.test(c),
      (b) => /\breturn\s+false\b/.test(b),
    );
  if (!startSessionOk || !attachViewOk || !tryAttachGuarded) {
    violations.push(
      "desktop teach-task/controller.ts must detach preview before recorder.start/attach, independently guard all 3 #isActiveRecordingSession sites in startSession, and verify #isAttachableSession inside #tryAttachPreview (#1527/#1652).",
    );
  }

  // 2. #1632 (G56-5A/5B): Desktop companion/gateway.ts (top-level || & before FORBIDDEN_PATH_CHARS)
  //    and TeamHub mobilegateway/dispatch.go + allowlist.go parity
  const nonCanonFn = extractTsFnG56(
    loaded.desktopGateway,
    "hasNoncanonicalPath",
  );
  const normPathFn = extractTsFnG56(
    loaded.desktopGateway,
    "normalizeRequestPath",
  );
  const liveNonCanon = nonCanonFn ? stripDeadFalseBranches(nonCanonFn) : "";
  const liveNormPath = normPathFn ? stripDeadFalseBranches(normPathFn) : "";
  const nonCanonRet = /\breturn\s+([\s\S]+?);/.exec(liveNonCanon)?.[1] ?? "";
  const desktopPathParity =
    Boolean(nonCanonRet) &&
    hasTopLevelDisjunct(nonCanonRet, (d) =>
      /\.endsWith\s*\(\s*["']\/["']\s*\)/.test(d),
    ) &&
    hasTopLevelDisjunct(
      nonCanonRet,
      (d) => !/&&/.test(d) && /\.includes\s*\(\s*["']\/\/["']\s*\)/.test(d),
    ) &&
    hasTopLevelDisjunct(
      nonCanonRet,
      (d) => !/&&/.test(d) && /\.includes\s*\(\s*["']%20["']\s*\)/.test(d),
    ) &&
    hasTopLevelDisjunct(
      nonCanonRet,
      (d) => !/&&/.test(d) && /\.includes\s*\(\s*["'] ["']\s*\)/.test(d),
    );
  const forbiddenCharsIdx = liveNormPath.search(/\bFORBIDDEN_PATH_CHARS\b/);
  const decodeIdx = liveNormPath.search(/\bdecodeURIComponent\s*\(/);
  const normLimit =
    forbiddenCharsIdx > 0 && decodeIdx > 0
      ? Math.min(forbiddenCharsIdx, decodeIdx)
      : decodeIdx;
  const preForbidden = normLimit > 0 ? liveNormPath.slice(0, normLimit) : "";
  const desktopNormOk =
    normLimit > 0 &&
    hasLiveTsIf(
      preForbidden,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /\bhasNoncanonicalPath\s*\(\s*rawPath\s*\)/.test(d),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /\bsearch\.includes\s*\(\s*["']%00["']\s*\)/.test(d),
        ),
      (b) =>
        /\breturn\s*\{[^}]*\bok\s*:\s*false\b[^}]*\breason\s*:\s*["']not_found["']/.test(
          b,
        ),
    );

  const dispatchFn = readGoFnBlock(loaded.mobileDispatch, "dispatchRequest");
  const liveDispatch = dispatchFn ? stripDeadFalseBranches(dispatchFn) : "";
  const newReqIdx = liveDispatch.search(/\bhttp\.NewRequestWithContext\s*\(/);
  const preNewReq =
    newReqIdx > 0 ? liveDispatch.slice(0, newReqIdx) : liveDispatch;
  const teamHubGatewayOk =
    newReqIdx > 0 &&
    hasLiveGoIf(
      preNewReq,
      (c) =>
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /\bhasUnsafeGatewayPath\s*\(\s*rawPathPart\s*\)/.test(d),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            /!\s*allowed\s*\(\s*method\s*,\s*target\.Path\s*\)/.test(d),
        ) &&
        hasTopLevelDisjunct(
          c,
          (d) =>
            !/&&/.test(d) &&
            new RegExp(
              `\\bstrings\\.Contains\\s*\\(\\s*rawQueryPart\\s*,\\s*${goStringLiteralPattern("%00")}\\s*\\)`,
            ).test(d),
        ),
      (b) => /\bhttp\.StatusNotFound\b/.test(b) && /\breturn\b/.test(b),
    );

  const unsafePathFn = readGoFnBlock(
    loaded.mobileAllowlist,
    "hasUnsafeGatewayPath",
  );
  const allowedFn = readGoFnBlock(loaded.mobileAllowlist, "allowed");
  const liveUnsafePath = unsafePathFn
    ? stripDeadFalseBranches(unsafePathFn)
    : "";
  const liveAllowed = allowedFn ? stripDeadFalseBranches(allowedFn) : "";
  const allowlistOk =
    Boolean(liveUnsafePath) &&
    hasLiveGoIf(
      liveUnsafePath,
      (c) =>
        hasTopLevelDisjunct(c, (d) => /^path\s*==\s*""$/.test(d)) &&
        hasTopLevelDisjunct(c, (d) =>
          /^!\s*strings\.HasPrefix\s*\(\s*path\s*,\s*"\/"\s*\)$/.test(d),
        ) &&
        hasTopLevelDisjunct(c, (d) =>
          /^strings\.HasSuffix\s*\(\s*path\s*,\s*"\/"\s*\)$/.test(d),
        ) &&
        hasTopLevelDisjunct(c, (d) =>
          /^strings\.Contains\s*\(\s*path\s*,\s*"\/\/"\s*\)$/.test(d),
        ),
      (b) => /\breturn\s+true\b/.test(b),
    ) &&
    hasLiveGoIf(
      liveUnsafePath,
      (c) =>
        /\bforbiddenGatewayRawPathEncodings\.MatchString\s*\(\s*path\s*\)/.test(
          c,
        ),
      (b) => /\breturn\s+true\b/.test(b),
    ) &&
    hasLiveGoIf(
      liveUnsafePath,
      (c) => hasTopLevelDisjunct(c, (d) => /^ch\s*<=\s*0x20$/.test(d)),
      (b) => /\breturn\s+true\b/.test(b),
    ) &&
    Boolean(liveAllowed) &&
    hasLiveGoIf(
      liveAllowed,
      (c) => /\bhasUnsafeGatewayPath\s*\(\s*path\s*\)/.test(c),
      (b) => /\breturn\s+false\b/.test(b),
    );

  if (
    !desktopPathParity ||
    !desktopNormOk ||
    !teamHubGatewayOk ||
    !allowlistOk
  ) {
    violations.push(
      "Desktop companion/gateway.ts (top-level || before FORBIDDEN_PATH_CHARS) and TeamHub mobilegateway/dispatch.go + allowlist.go must keep non-canonical path and %00 query 404 parity (#1632/#1652).",
    );
  }

  return violations;
}

function verifyRecoveryAndTerminalConversationLocks(loaded) {
  const violations = [];

  // 1. #1361 (G56-6A): ContextExecutor assigns outer `failure` (no shadowed const/let/var!) on ContextRuntimeCleanupError
  const liveExec = stripDeadFalseBranches(loaded.contextExec);
  const cleanupMatch =
    /\bif\s*\(\s*error\s+instanceof\s+ContextRuntimeCleanupError\s*\)\s*\{/.exec(
      liveExec,
    );
  let cleanupFailsQueued = false;
  if (cleanupMatch) {
    const cleanupBody = readBalancedBraces(
      liveExec,
      cleanupMatch.index + cleanupMatch[0].length - 1,
    );
    const afterCleanup = cleanupBody
      ? liveExec.slice(
          cleanupMatch.index + cleanupMatch[0].length - 1 + cleanupBody.length,
        )
      : "";
    const throwIdx = afterCleanup.search(/\bthrow\b/);
    const beforeThrow =
      throwIdx > 0 ? afterCleanup.slice(0, throwIdx) : afterCleanup;
    const shadowsFailure =
      Boolean(cleanupBody) &&
      /\b(?:const|let|var)\s+failure\b/.test(cleanupBody);
    const recordsCleanupFailure =
      Boolean(cleanupBody) &&
      !shadowsFailure &&
      /\bthis\.#activationCleanupFailure\s*=\s*error\b/.test(cleanupBody) &&
      /(?:^|[\n;{])[ \t]*failure\s*=\s*\{[^}]*\bcode\s*:\s*["']cleanup_unconfirmed["']/m.test(
        cleanupBody,
      );
    const drainsQueuedBeforeThrow =
      throwIdx > 0 &&
      hasLiveTsIf(
        beforeThrow,
        (c) => /^\s*failure\s*$/.test(c),
        (b) => /\bawait\s+this\.#failQueuedRuns\s*\(\s*failure\b/.test(b),
      );
    cleanupFailsQueued = recordsCleanupFailure && drainsQueuedBeforeThrow;
  }
  if (!cleanupFailsQueued) {
    violations.push(
      "node-services context-executor.ts must assign outer failure (without shadowing) on ContextRuntimeCleanupError and await this.#failQueuedRuns(failure, ...) before throwing (#1361/#1652).",
    );
  }

  // 2. #1626 (G56-7A/7B): TerminalConversation (no raw entries.map), toolLabel, MessageBody, and CodeCard guards
  const termConvTsx = loaded.termConv;
  const convFn = extractTsFnG56(termConvTsx, "TerminalConversation");
  const toolLabelFn = extractTsFnG56(termConvTsx, "toolLabel");
  const msgBodyFn = extractTsFnG56(termConvTsx, "MessageBody");
  const codeCardFn = extractTsFnG56(termConvTsx, "CodeCard");
  const liveConv = convFn ? stripDeadFalseBranches(convFn) : "";
  const liveToolLabel = toolLabelFn ? stripDeadFalseBranches(toolLabelFn) : "";
  const liveMsgBody = msgBodyFn ? stripDeadFalseBranches(msgBodyFn) : "";
  const liveCodeCard = codeCardFn ? stripDeadFalseBranches(codeCardFn) : "";
  const rawEntriesMap = /\bconversation\??\.entries\??\.map\s*\(/.test(
    liveConv,
  );
  const filterMatch = /\bconversation\.entries\.filter\s*\(/.exec(liveConv);
  const entriesFiltered =
    !rawEntriesMap &&
    Boolean(filterMatch) &&
    hasRealNonNullFilterCall(
      liveConv,
      filterMatch.index + filterMatch[0].length - 1,
      termConvTsx,
    );
  const toolLabelGuarded =
    Boolean(liveToolLabel) &&
    /\btypeof\s+name\s*===?\s*["']string["']\s*\?\s*name\.toLowerCase\s*\(\s*\)/.test(
      liveToolLabel,
    );
  const msgBodySplitIdx = liveMsgBody.search(/\.split\s*\(/);
  const msgBodyGuarded =
    Boolean(liveMsgBody) &&
    msgBodySplitIdx > 0 &&
    /\btypeof\s+text\s*===?\s*["']string["']/.test(
      liveMsgBody.slice(0, msgBodySplitIdx),
    );
  const codeCardGuarded =
    Boolean(liveCodeCard) &&
    /\btypeof\s+text\s*===?\s*["']string["']/.test(liveCodeCard) &&
    /\btypeof\s+name\s*===?\s*["']string["']/.test(liveCodeCard);
  if (
    !entriesFiltered ||
    !toolLabelGuarded ||
    !msgBodyGuarded ||
    !codeCardGuarded
  ) {
    violations.push(
      "herdr-core/terminal-conversation.tsx must filter conversation.entries without bare .map(), guard toolLabel, and guard typeof text/name === 'string' in MessageBody and CodeCard (#1626/#1652).",
    );
  }

  // 3. #1525 (G56-8A): Open Kitchen single-site sign-out (no SQLite LIKE wildcard, offline SPA storage, CDP subdomains, Linux Snap roots)
  const delCookiesFn = readGoFnBlock(
    loaded.openKitchenProfiles,
    "deleteDomainFromSQLiteCookies",
  );
  const clearSiteFn = readGoFnBlock(
    loaded.openKitchenProfiles,
    "ClearOpenKitchenSiteSession",
  );
  const clearOfflineFn = readGoFnBlock(
    loaded.openKitchenProfiles,
    "clearOfflineProfileSiteStorage",
  );
  const rootsFn = readGoFnBlock(
    loaded.openKitchenProfiles,
    "openKitchenBrowserProfilesRoots",
  );
  const liveDelCookies = delCookiesFn
    ? stripDeadFalseBranches(delCookiesFn)
    : "";
  const liveClearSite = clearSiteFn ? stripDeadFalseBranches(clearSiteFn) : "";
  const liveClearOffline = clearOfflineFn
    ? stripDeadFalseBranches(clearOfflineFn)
    : "";
  const liveRoots = rootsFn ? stripDeadFalseBranches(rootsFn) : "";
  const liveCdp = stripDeadFalseBranches(loaded.openKitchenCdp);
  const openKitchenSignOutOk =
    Boolean(liveDelCookies) &&
    !/\bLIKE\b/i.test(liveDelCookies) &&
    /\bLOWER\s*\(\s*host_key\s*\)\s*=\s*\?/i.test(liveDelCookies) &&
    /\bSUBSTR\s*\(\s*LOWER\s*\(\s*host_key\s*\)/i.test(liveDelCookies) &&
    Boolean(liveClearSite) &&
    /\bdiscoverProfileOriginsForDomain\s*\(/.test(liveClearSite) &&
    /\bclearOpenKitchenSiteViaCDP\s*\(/.test(liveClearSite) &&
    /\bclearOfflineProfileSiteStorage\s*\(/.test(liveClearSite) &&
    Boolean(liveClearOffline) &&
    /\bos\.OpenRoot\s*\(\s*profileDir\s*\)/.test(liveClearOffline) &&
    new RegExp(goStringLiteralPattern("Default/IndexedDB")).test(
      liveClearOffline,
    ) &&
    new RegExp(goStringLiteralPattern("Default/Local Storage")).test(
      liveClearOffline,
    ) &&
    new RegExp(goStringLiteralPattern("Default/WebStorage")).test(
      liveClearOffline,
    ) &&
    /\bhostMatchesManagedDomain\s*\(/.test(liveClearOffline) &&
    Boolean(liveRoots) &&
    /\bsnapProfileRoot\s*\(/.test(liveRoots) &&
    new RegExp(goStringLiteralPattern("snap")).test(liveRoots) &&
    new RegExp(goStringLiteralPattern("Storage.clearDataForOrigin")).test(
      liveCdp,
    ) &&
    /\bcookies,local_storage,indexeddb,cache_storage,service_workers\b/.test(
      liveCdp,
    );
  if (!openKitchenSignOutOk) {
    violations.push(
      "open_kitchen_profiles.go and open_kitchen_cdp.go must avoid SQLite LIKE wildcards, clear offline IndexedDB/Local Storage/WebStorage via os.OpenRoot, discover CDP subdomain origins, and include Linux Snap profile roots (#1525/#1652).",
    );
  }

  // 4. #1627 / #1628 (G56-8B): TerminalLightView 429 poll pause + {terminal:null} stale guard & ComposerNetwork pending polling
  const liveLight = stripDeadFalseBranches(loaded.termLightView);
  const refetchMatch = /\brefetchInterval\s*:\s*\([^)]*\)\s*=>\s*\{/.exec(
    liveLight,
  );
  const refetchBody = refetchMatch
    ? readBalancedBraces(
        liveLight,
        refetchMatch.index + refetchMatch[0].length - 1,
      )
    : "";
  const pausesOn429 =
    Boolean(refetchBody) &&
    hasLiveTsIf(
      refetchBody,
      (c) => hasTopLevelDisjunct(c, (d) => /^status\s*===?\s*429$/.test(d)),
      (b) => /\breturn\s+false\b/.test(b),
    );
  const getTermIdx = liveLight.search(/\bclient\.getTerminal\s*\(/);
  const afterGetTerm = getTermIdx >= 0 ? liveLight.slice(getTermIdx) : "";
  const guardsNullTerminal =
    Boolean(afterGetTerm) &&
    /\bresponse\?\.terminal\b/.test(afterGetTerm) &&
    hasLiveTsIf(
      afterGetTerm,
      (c) => hasTopLevelDisjunct(c, (d) => /^!\s*current$/.test(d)),
      (b) => /\bthrow\s+stale\b/.test(b),
    );
  const liveComposerNet = stripDeadFalseBranches(loaded.composerNetwork);
  const pollMatch = /\bpollIntervalMs\s*:\s*\([^)]*\)\s*=>\s*\{/.exec(
    liveComposerNet,
  );
  const pollBody = pollMatch
    ? readBalancedBraces(
        liveComposerNet,
        pollMatch.index + pollMatch[0].length - 1,
      )
    : "";
  const composerPollOk =
    Boolean(pollBody) &&
    /\bArray\.isArray\s*\(\s*snapshot\?\.server\?\.pending\s*\)/.test(
      pollBody,
    ) &&
    hasLiveTsIf(
      pollBody,
      (c) => /\bpendingApprovals\.length\s*>\s*0/.test(c),
      (b) => /\breturn\s+1000\b/.test(b),
    ) &&
    /\breturn\s+IDLE_PENDING_SAFETY_POLL_MS\b/.test(pollBody);
  if (!pausesOn429 || !guardsNullTerminal || !composerPollOk) {
    violations.push(
      "terminal-light-view.tsx must pause auto-refresh on HTTP 429 and guard null getTerminal responses with stale conflict, and composer-network.tsx must keep active pending-approval polling (#1627/#1628/#1652).",
    );
  }

  return violations;
}

/**
 * Guard 56 (Zero-Debt, PRs #1634 + #1635 + #1636, hardened in #1652):
 * Permanently locks Round 40 P0/P1 security, session confinement, Open Kitchen sign-out,
 * preview ownership, mobile gateway parity, queued-run cleanup settlement, and Web polling/null guards.
 */
export function checkRound40SessionDiffPreviewAndRecoveryLock(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const guardId = "round40-session-diff-preview-and-recovery-lock";
  const rels = {
    redactSanitize:
      "apps/computer/local-daemon/internal/provider/redact/sanitize.go",
    convRecords:
      "apps/computer/local-daemon/internal/linger/herdrcore/conversation_records.go",
    conv: "apps/computer/local-daemon/internal/linger/herdrcore/conversation.go",
    openKitchenProfiles:
      "apps/computer/local-daemon/internal/linger/localtools/open_kitchen_profiles.go",
    openKitchenCdp:
      "apps/computer/local-daemon/internal/linger/localtools/open_kitchen_cdp.go",
    protectedOutput: "apps/teamhub-cli/src/files/protected-output.ts",
    connectorFiles: "apps/teamhub-cli/src/connector-files.ts",
    docImageCommands: "apps/teamhub-cli/src/document-image-commands.ts",
    agentPkgCommands: "apps/teamhub-cli/src/agent-package-commands.ts",
    teachController: "apps/desktop/src/main/teach-task/controller.ts",
    desktopGateway: "apps/desktop/src/main/companion/gateway.ts",
    mobileDispatch: "apps/teamhub/internal/mobilegateway/dispatch.go",
    mobileAllowlist: "apps/teamhub/internal/mobilegateway/allowlist.go",
    contextExec: "apps/node-services/src/agent/executor/context-executor.ts",
    termConv: "apps/web/src/features/herdr-core/terminal-conversation.tsx",
    termLightView: "apps/web/src/features/herdr-core/terminal-light-view.tsx",
    composerNetwork:
      "apps/web/src/features/system-monitor/composer-network.tsx",
  };
  const { missing, loaded } = loadSourceFiles(repoRoot, guardId, rels);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const violations = [
    ...verifyDaemonConversationRedactionAndRootLocks(
      loaded.redactSanitize,
      loaded.convRecords,
      loaded.conv,
    ),
    ...verifyTeamHubCliProtectedOutputLocks(loaded),
    ...verifyTeachTaskSessionAndGatewayParityLocks(loaded),
    ...verifyRecoveryAndTerminalConversationLocks(loaded),
  ].map((msg) => `[${guardId}] ${msg}`);

  return {
    id: guardId,
    ok: violations.length === 0,
    measured: {
      checkedFiles: Object.values(rels),
      violationCount: violations.length,
    },
    violations,
    ratchetDownCandidates: [],
  };
}

function main() {
  const result = checkRound40SessionDiffPreviewAndRecoveryLock();
  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${result.ok ? "PASS" : "FAIL"} ${result.id}\n`);
    for (const v of result.violations) {
      process.stderr.write(`  - ${v}\n`);
    }
  }
  process.exitCode = result.ok ? 0 : 1;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
