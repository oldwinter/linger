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
  findGoIfOpenBrace,
  goStringLiteralPattern,
  hasRealNonNullFilterCall,
  isAlwaysFalseExpr,
  loadSourceFiles,
  readBalancedParens,
  splitTopLevelOp,
  stripDeadFalseBranches,
} from "./wave4-static-analysis-helpers.mjs";

function hasLiveGoIf(liveCode, condPred, bodyPred) {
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

function hasLiveTsIf(liveCode, condPred, bodyPred) {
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

function verifyDaemonConversationRedactionAndRootLocks(convRecordsGo, convGo) {
  const violations = [];

  // 1. #1625: editDiff redacts both before & after via RedactSecrets before formatting hunks
  const editDiffFn = readGoFnBlock(convRecordsGo, "editDiff");
  const liveDiff = editDiffFn ? stripDeadFalseBranches(editDiffFn) : "";
  let diffRedacted = false;
  if (liveDiff) {
    const beforeMatch =
      /(?:^|[\n;{])[ \t]*(?!_\b)([A-Za-z_]\w*)\s*:?=\s*RedactSecrets\s*\([^\n]*(?:old_string|oldText)/m.exec(
        liveDiff,
      );
    const afterMatch =
      /(?:^|[\n;{])[ \t]*(?!_\b)([A-Za-z_]\w*)\s*:?=\s*RedactSecrets\s*\([^\n]*(?:new_string|newText)/m.exec(
        liveDiff,
      );
    if (beforeMatch && afterMatch) {
      const bVar = escapeRegex(beforeMatch[1]);
      const aVar = escapeRegex(afterMatch[1]);
      const maxEnd = Math.max(
        beforeMatch.index + beforeMatch[0].length,
        afterMatch.index + afterMatch[0].length,
      );
      const afterRedact = liveDiff.slice(maxEnd);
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
      "herdrcore/conversation_records.go editDiff must redact both old and new edit text via RedactSecrets before formatting diff hunks (#1625).",
    );
  }

  // 2. #1630: sessionRoot & openSession pin containers under os.OpenRoot(home) with Lstat + os.SameFile checks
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
      (c) => /!\s*info\.IsDir\s*\(\s*\)/.test(c),
      (b) => /\breturn\s+nil\b/.test(b),
    ) &&
    /\bbase\.OpenRoot\s*\(\s*dir\s*\)/.test(liveRoot) &&
    hasLiveGoIf(
      liveRoot,
      (c) => /!\s*os\.SameFile\s*\(\s*info\s*,\s*actual\s*\)/.test(c),
      (b) => /\broot\.Close\s*\(\s*\)/.test(b) && /\breturn\s+nil\b/.test(b),
    );
  const filePinned =
    Boolean(liveOpen) &&
    /\broot\.Lstat\s*\(\s*name\s*\)/.test(liveOpen) &&
    hasLiveGoIf(
      liveOpen,
      (c) => /!\s*info\.Mode\s*\(\s*\)\.IsRegular\s*\(\s*\)/.test(c),
      (b) => /\breturn\s+nil\b/.test(b),
    ) &&
    /\broot\.Open\s*\(\s*name\s*\)/.test(liveOpen) &&
    hasLiveGoIf(
      liveOpen,
      (c) => /!\s*os\.SameFile\s*\(\s*info\s*,\s*actual\s*\)/.test(c),
      (b) => /\bf\.Close\s*\(\s*\)/.test(b) && /\breturn\s+nil\b/.test(b),
    );
  if (!rootPinned || !filePinned) {
    violations.push(
      "herdrcore/conversation.go sessionRoot and openSession must pin session directories beneath os.OpenRoot(home) and verify Lstat + IsDir/IsRegular + os.SameFile before returning handles (#1630).",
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
  const openMatch = /\bopen\s*\(/.exec(livePublic);
  const openArgs = openMatch
    ? readBalancedParens(livePublic, openMatch.index + openMatch[0].length - 1)
    : "";
  const publicOk =
    Boolean(livePublic) &&
    mkdirIdx > 0 &&
    /\bassertOutputSegments\s*\(\s*filename\s*\)/.test(
      livePublic.slice(0, mkdirIdx),
    ) &&
    /\bassertOutputSegments\s*\(\s*output\s*\)/.test(
      livePublic.slice(0, mkdirIdx),
    ) &&
    /\bassertOutputSegments\s*\(\s*canonical\s*\)/.test(
      livePublic.slice(0, mkdirIdx),
    ) &&
    /\binspectOutput\s*\(\s*canonical\s*\)/.test(
      livePublic.slice(0, mkdirIdx),
    ) &&
    /\bassertOutputSegments\s*\(\s*directory\s*\)/.test(
      livePublic.slice(mkdirIdx),
    ) &&
    /\bO_WRONLY\b/.test(openArgs) &&
    /\bO_CREAT\b/.test(openArgs) &&
    /\bO_NOFOLLOW\b/.test(openArgs) &&
    /\bO_EXCL\b/.test(openArgs);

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
    const invoked =
      /\b(?:const|let)\s+\w+\s*=\s*await\s+assertPublicPath\s*\(/.test(live);
    if (!imported || !invoked) missingCallers.push(label);
  }
  if (!segOk || !inspectOk || !publicOk || missingCallers.length > 0) {
    violations.push(
      `teamhub-cli protected-output.ts must validate lexical/resolved/canonical/post-mkdir segments, reject symlinks, open with O_NOFOLLOW|O_EXCL, and be invoked across all 3 download/export commands (missing: ${missingCallers.join(", ") || "protected-output.ts"}) (#1629).`,
    );
  }
  return violations;
}

function verifyTeachTaskSessionAndGatewayParityLocks(loaded) {
  const violations = [];

  // 1. #1527: TeachTaskController.startSession detaches synchronously before start & rechecks session ownership;
  //    attachPreviewView rejects non-recording/non-paused sessions.
  const startFn = readTsMethodBlock(loaded.teachController, "startSession");
  const attachFn = readTsMethodBlock(
    loaded.teachController,
    "attachPreviewView",
  );
  const liveStart = startFn ? stripDeadFalseBranches(startFn) : "";
  const liveAttach = attachFn ? stripDeadFalseBranches(attachFn) : "";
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
    const activeCheckRe =
      /\bthis\.#isActiveRecordingSession\s*\(\s*sessionId\s*\)/;
    startSessionOk =
      detachIdx >= 0 &&
      recStartIdx > detachIdx &&
      tryAttachIdx > recStartIdx &&
      ensureBridgeIdx > tryAttachIdx &&
      activeCheckRe.test(liveStart.slice(tryAttachIdx, ensureBridgeIdx)) &&
      activeCheckRe.test(liveStart.slice(ensureBridgeIdx));
  }
  const attachViewOk =
    Boolean(liveAttach) &&
    /\bthis\.#detachPreview\s*\(\s*\)/.test(liveAttach) &&
    hasLiveTsIf(
      liveAttach,
      (c) =>
        /\bcurrent\.status\s*!==?\s*["']recording["']/.test(c) &&
        /\bcurrent\.status\s*!==?\s*["']paused["']/.test(c),
      (b) => /\breturn\s*\{[^}]*\bok\s*:\s*false\b/.test(b),
    ) &&
    /\bthis\.#tryAttachPreview\s*\(\s*previewId\s*,\s*current\.sessionId\s*\)/.test(
      liveAttach,
    );
  if (!startSessionOk || !attachViewOk) {
    violations.push(
      "desktop teach-task/controller.ts must detach preview synchronously before recorder.start, recheck #isActiveRecordingSession around async attach/bridge setup, and reject non-active attachPreviewView calls (#1527).",
    );
  }

  // 2. #1632: Desktop companion/gateway.ts and TeamHub mobilegateway/dispatch.go path & query %00 parity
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
  const desktopPathParity =
    Boolean(liveNonCanon) &&
    /\.endsWith\s*\(\s*["']\/["']\s*\)/.test(liveNonCanon) &&
    /\.includes\s*\(\s*["']\/\/["']\s*\)/.test(liveNonCanon) &&
    /\.includes\s*\(\s*["']%20["']\s*\)/.test(liveNonCanon) &&
    /\.includes\s*\(\s*["'] ["']\s*\)/.test(liveNonCanon);
  const decodeIdx = liveNormPath.search(/\bdecodeURIComponent\s*\(/);
  const preDecode =
    decodeIdx > 0 ? liveNormPath.slice(0, decodeIdx) : liveNormPath;
  const desktopNormOk =
    decodeIdx > 0 &&
    hasLiveTsIf(
      preDecode,
      (c) => {
        const liveDisjuncts = splitTopLevelOp(c, "||").filter(
          (d) => !isAlwaysFalseExpr(d),
        );
        return (
          liveDisjuncts.some((d) =>
            /\bhasNoncanonicalPath\s*\(\s*rawPath\s*\)/.test(d),
          ) &&
          liveDisjuncts.some((d) =>
            /\bsearch\.includes\s*\(\s*["']%00["']\s*\)/.test(d),
          )
        );
      },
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
      (c) => {
        const liveDisjuncts = splitTopLevelOp(c, "||").filter(
          (d) => !isAlwaysFalseExpr(d),
        );
        return (
          liveDisjuncts.some((d) =>
            /\bhasUnsafeGatewayPath\s*\(\s*rawPathPart\s*\)/.test(d),
          ) &&
          liveDisjuncts.some((d) =>
            /!\s*allowed\s*\(\s*method\s*,\s*target\.Path\s*\)/.test(d),
          ) &&
          liveDisjuncts.some((d) =>
            new RegExp(
              `\\bstrings\\.Contains\\s*\\(\\s*rawQueryPart\\s*,\\s*${goStringLiteralPattern("%00")}\\s*\\)`,
            ).test(d),
          )
        );
      },
      (b) => /\bhttp\.StatusNotFound\b/.test(b) && /\breturn\b/.test(b),
    );

  if (!desktopPathParity || !desktopNormOk || !teamHubGatewayOk) {
    violations.push(
      "Desktop companion/gateway.ts and TeamHub mobilegateway/dispatch.go must keep non-canonical path (trailing /, //, %20, space) and encoded query NUL (%00) 404 rejection parity before upstream dispatch (#1632).",
    );
  }

  return violations;
}

function verifyRecoveryAndTerminalConversationLocks(
  contextExecTs,
  termConvTsx,
) {
  const violations = [];

  // 1. #1361: ContextExecutor settles queued runs on ContextRuntimeCleanupError before throwing
  const liveExec = stripDeadFalseBranches(contextExecTs);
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
    const recordsCleanupFailure =
      Boolean(cleanupBody) &&
      /\bthis\.#activationCleanupFailure\s*=\s*error\b/.test(cleanupBody) &&
      /\bcode\s*:\s*["']cleanup_unconfirmed["']/.test(cleanupBody);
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
      "node-services context-executor.ts must record cleanup_unconfirmed on ContextRuntimeCleanupError and await this.#failQueuedRuns(failure, ...) before throwing (#1361).",
    );
  }

  // 2. #1626: TerminalConversation filters conversation.entries via verified non-null object predicate & guards toolLabel
  const convFn = extractTsFnG56(termConvTsx, "TerminalConversation");
  const toolLabelFn = extractTsFnG56(termConvTsx, "toolLabel");
  const liveConv = convFn ? stripDeadFalseBranches(convFn) : "";
  const liveToolLabel = toolLabelFn ? stripDeadFalseBranches(toolLabelFn) : "";
  const filterMatch = /\bconversation\.entries\.filter\s*\(/.exec(liveConv);
  const entriesFiltered =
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
  if (!entriesFiltered || !toolLabelGuarded) {
    violations.push(
      "herdr-core/terminal-conversation.tsx must filter conversation.entries with a verified non-null predicate and guard typeof name === 'string' before name.toLowerCase() in toolLabel (#1626).",
    );
  }

  return violations;
}

/**
 * Guard 56 (Zero-Debt, PRs #1634 + #1635 + #1636):
 * Permanently locks Round 40 P0/P1 security, session confinement, preview ownership,
 * mobile gateway parity, queued-run cleanup settlement, and TerminalConversation null guards.
 */
export function checkRound40SessionDiffPreviewAndRecoveryLock(
  repoRoot = REPO_ROOT_DEFAULT,
) {
  const guardId = "round40-session-diff-preview-and-recovery-lock";
  const rels = {
    convRecords:
      "apps/computer/local-daemon/internal/linger/herdrcore/conversation_records.go",
    conv: "apps/computer/local-daemon/internal/linger/herdrcore/conversation.go",
    protectedOutput: "apps/teamhub-cli/src/files/protected-output.ts",
    connectorFiles: "apps/teamhub-cli/src/connector-files.ts",
    docImageCommands: "apps/teamhub-cli/src/document-image-commands.ts",
    agentPkgCommands: "apps/teamhub-cli/src/agent-package-commands.ts",
    teachController: "apps/desktop/src/main/teach-task/controller.ts",
    desktopGateway: "apps/desktop/src/main/companion/gateway.ts",
    mobileDispatch: "apps/teamhub/internal/mobilegateway/dispatch.go",
    contextExec: "apps/node-services/src/agent/executor/context-executor.ts",
    termConv: "apps/web/src/features/herdr-core/terminal-conversation.tsx",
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
      loaded.convRecords,
      loaded.conv,
    ),
    ...verifyTeamHubCliProtectedOutputLocks(loaded),
    ...verifyTeachTaskSessionAndGatewayParityLocks(loaded),
    ...verifyRecoveryAndTerminalConversationLocks(
      loaded.contextExec,
      loaded.termConv,
    ),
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
