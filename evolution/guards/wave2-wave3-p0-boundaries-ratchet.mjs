#!/usr/bin/env node
// Pure Node.js monotonic anti-regression ratchets for Wave 3 P0 security boundaries:
// - Guard 44 (#1488 + #1489 + #1485):
//   * TeamHub Voice Briefing AnotherMe-only ActionPolicyTable (#1488)
//   * Local-Daemon briefing transcribe/barge-in allowlist & shell path confinement (#1489)
//   * TeamHub CLI briefing-audio-io ancestor symlink traversal & WAV RIFF/WAVE header guard (#1489)
//   * TeamHub Live Panels ActionKindRunRoutine mandatory approval & MessageCreateRequest Segments (#1485)
// - Guard 45 (#1484 + #1494 + #1480 + #1482):
//   * TeamHub IM channel decision always-verified non-empty sender (#1484)
//   * Node-Services ChannelSupervisor owner check, no 403 pendingCard wipe, & fail-closed reaction Gate 3 (#1484)
//   * TeamHub TypedCard fail-closed malformed payload_digest, OpenExternalAccessRequest sealing,
//     & ClaimRuntimeComputerTaskApproval payload lock verification (#1494)
//   * Companion Cloud PeerRelay BindHost cryptographic Proof-of-Possession & Relay /v1/connect block check (#1480)
//   * TeamHub Enterprise Team Bot /public-channel-check privilege, fail-closed RecordLeakAudit,
//     & Auditor unredacted precheck-failed knowledge protection (#1482)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  readGoFnBlock,
  stripGoSourceComments,
} from "./security-boundary-ratchet.mjs";
import {
  evaluateMonotonicGaps,
  readAllNonTestGoInDir,
  readBalancedBraces,
  readTsMethodBlock,
  stripCStyleComments,
} from "./wave2-push-watermark-recovery-ratchet.mjs";
import { readGoMapEntryBlock as readMapEntry } from "./wave2-taint-rbac-confinement-ratchet.mjs";
import { readTsFunctionBlock as readTsFn } from "./wave2-desktop-companion-idor-ratchet.mjs";
import { stripStringLiterals as stripQuotedLiterals } from "./wave2-routine-taint-dedupe-briefing-ratchet.mjs";
import { collectReachableGoBodies as collectGoBodies } from "./wave2-worktree-sweep-offboarding-ratchet.mjs";
import { stripDeadFalseBranches as stripDeadWave3 } from "./wave4-static-analysis-helpers.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DEFAULT = path.resolve(GUARD_DIR, "../..");
const DEFAULT_BASELINE_PATH = path.join(GUARD_DIR, "ratchet-baselines.json");

function loadGuardBaseline(baseline) {
  if (baseline && typeof baseline === "object") {
    return baseline;
  }
  return JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
}

function loadRequiredFiles(repoRoot, guardId, rels) {
  const missing = [];
  const loaded = {};
  for (const [k, rel] of Object.entries(rels)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`[${guardId}] Missing required file: ${rel}`);
      continue;
    }
    const raw = fs.readFileSync(abs, "utf8");
    loaded[k] = rel.endsWith(".ts")
      ? stripCStyleComments(raw)
      : stripGoSourceComments(raw);
  }
  return { missing, loaded };
}

function hasTsIfMatching(fnBody, condPredicate, bodyPredicate) {
  if (!fnBody) return false;
  const ifRe = /\bif\s*\(/g;
  let m;
  while ((m = ifRe.exec(fnBody)) !== null) {
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < fnBody.length && depth > 0) {
      if (fnBody[i] === "(") depth += 1;
      else if (fnBody[i] === ")") depth -= 1;
      i += 1;
    }
    const cond = fnBody.slice(m.index + m[0].length, i - 1);
    if (!condPredicate(cond)) continue;
    const braceIdx = fnBody.indexOf("{", i);
    if (braceIdx < 0) continue;
    const body = readBalancedBraces(fnBody, braceIdx);
    if (body && bodyPredicate(body)) {
      return true;
    }
  }
  return false;
}

function extractGoVarMapBlock(source, varName) {
  const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `\\bvar\\s+${escaped}\\s*=\\s*map\\[[^\\]]+\\][^{]+\\{`,
  );
  const m = re.exec(source);
  if (!m) return null;
  return readBalancedBraces(source, m.index + m[0].length - 1);
}

function goCallExecutesAtTopLevel(fnBody, callRe) {
  // Returns true iff `callRe` matches outside any nested `{ ... }` block (braceDepth === 1
  // inside the function's own outer `{ ... }`), so conditional wrappers like `if sender != ""`
  // or `if peerHostID != ""` never count as unconditional execution (#1523).
  const startBrace = fnBody.indexOf("{");
  if (startBrace < 0) return false;
  let depth = 0;
  let inStr = null;
  let topLevelBuf = "";
  for (let i = startBrace; i < fnBody.length; i += 1) {
    const ch = fnBody[i];
    if (inStr) {
      if (ch === "\\" && inStr !== "`") {
        if (depth === 1) topLevelBuf += ch + (fnBody[i + 1] ?? "");
        i += 1;
        continue;
      }
      if (ch === inStr) inStr = null;
      if (depth === 1) topLevelBuf += ch;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch;
      if (depth === 1) topLevelBuf += ch;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      if (depth === 2) topLevelBuf += " ";
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      continue;
    }
    if (depth === 1) topLevelBuf += ch;
  }
  return callRe.test(topLevelBuf);
}

function briefingPoliciesAreAnotherMeOnly(actionPolicyGo) {
  const sensitiveBriefingActions = [
    "briefing_context",
    "briefing_latest",
    "briefing_audio",
  ];
  for (const action of sensitiveBriefingActions) {
    const entry = readMapEntry(actionPolicyGo, action);
    if (!entry) return false;
    // Reject ANY non-AnotherMe or external-non-owner allowance (#1488/#1523).
    if (
      /\b(?:GeneralAgentAllowed|TaskContextAllowed|ReadOnlySweepAllowed|ExternalNonOwnerAllowed)\s*:\s*true\b/.test(
        entry,
      )
    ) {
      return false;
    }
  }
  return true;
}

function daemonBriefingAllowlistAndPathsConfined(allowlistGo, shellGo) {
  // Scope strictly to the actual TeamHub judge-flag / allowlist functions & maps
  // (ignoring unrelated maps like readOnlyLocalTools, #1523).
  const outputMap =
    extractGoVarMapBlock(allowlistGo, "defaultTeamHubOutputFlagCommands") ?? "";
  const judgeFlagsFn = readGoFnBlock(allowlistGo, "defaultTeamHubJudgeFlags");
  const allowedCmdsFn = readGoFnBlock(allowlistGo, "TeamHubAllowedCommands");
  const judgeGraph = [
    outputMap,
    ...collectGoBodies(judgeFlagsFn, allowlistGo, 2),
    ...collectGoBodies(allowedCmdsFn, allowlistGo, 2),
  ];
  // Also include any sibling `defaultTeamHub*Commands` map referenced by defaultTeamHubJudgeFlags.
  const mapRefRe = /\b(defaultTeamHub[A-Za-z0-9_]*Commands)\b/g;
  let mm;
  while ((mm = mapRefRe.exec(judgeFlagsFn ?? "")) !== null) {
    const extraMap = extractGoVarMapBlock(allowlistGo, mm[1]);
    if (extraMap) judgeGraph.push(extraMap);
  }
  const scopedAllowlist = judgeGraph.join("\n");

  const allowlistCoversBoth =
    /"briefing transcribe"/.test(scopedAllowlist) &&
    /"briefing barge-in"/.test(scopedAllowlist);
  const allowlistBlocksAllBriefingPrefix =
    /\bisTeamHub\w*Briefing\w*\s*\(/i.test(scopedAllowlist) ||
    /\bstrings\.HasPrefix\s*\([^)]*"briefing"/.test(scopedAllowlist) ||
    /\bpath\[0\]\s*==\s*"briefing"/.test(scopedAllowlist) ||
    /\bcase\b[^\n:]*"briefing"/.test(scopedAllowlist);
  if (!allowlistCoversBoth && !allowlistBlocksAllBriefingPrefix) {
    return false;
  }

  const stepPathsFn = readGoFnBlock(shellGo, "teamhubStepPaths");
  if (!stepPathsFn) return false;
  const coversTranscribePositional = /"briefing"\s*,\s*"transcribe"/.test(
    stepPathsFn,
  );
  if (!coversTranscribePositional) return false;

  // Both `-file` flag parsing and `isPositionalInputCmd` must fail closed (`return nil, nil, false`)
  // when path resolution/confinement reports `!valid` (rather than silently dropping invalid paths).
  const fileFlagIdx = stepPathsFn.indexOf(
    'strings.HasSuffix(lowerFlag, "-file")',
  );
  const posInputIdx = stepPathsFn.indexOf("if isPositionalInputCmd");
  if (fileFlagIdx < 0 || posInputIdx < 0) return false;

  const fileFlagSection = stepPathsFn.slice(fileFlagIdx, posInputIdx);
  const posInputSection = stepPathsFn.slice(posInputIdx);
  const failClosedRe =
    /\bif\s+!valid\s*\{[\s\S]{0,80}\breturn\s+nil\s*,\s*nil\s*,\s*false\b|\belse\s*\{[\s\S]{0,80}\breturn\s+nil\s*,\s*nil\s*,\s*false\b/;
  return (
    failClosedRe.test(fileFlagSection) && failClosedRe.test(posInputSection)
  );
}

function tsExprChecksWavMagicBytes(cond) {
  // Require BOTH "RIFF" (or 0x52) AND "WAVE" (or 0x57) compared against byte/buffer expressions
  // inside the `if` condition itself (never matched inside an error message string, #1523).
  const hasBufferExpr =
    /\b(?:subarray|slice|toString|readUInt32|bytes|buf|header)\b|\[\s*(?:0|8)\s*\]/.test(
      cond,
    );
  const checksRiff =
    /(?:!==|!=)\s*["']RIFF["']|["']RIFF["']\s*(?:!==|!=)|(?:!==|!=)\s*0x52\b/.test(
      cond,
    );
  const checksWave =
    /(?:!==|!=)\s*["']WAVE["']|["']WAVE["']\s*(?:!==|!=)|(?:!==|!=)\s*0x57\b/.test(
      cond,
    );
  return hasBufferExpr && checksRiff && checksWave;
}

function briefingCliGuardsAncestorsAndWavHeader(briefingIoTs) {
  const ensureFn = readTsFn(briefingIoTs, "ensureSafeAudioDirectory");
  const readWavFn = readTsFn(briefingIoTs, "readBriefingWavClip");
  if (!ensureFn || !readWavFn) return false;

  // Positive proof that ensureSafeAudioDirectory checks ALL existing ancestor directories:
  // either rejects `canonicalDir !== resolvedDir` via `throw`, calls a dedicated ancestor-check
  // helper, or walks ancestors with `lstat` WITHOUT breaking on `isDirectory()` (#1523).
  const ensureCode = stripQuotedLiterals(ensureFn);
  const throwsOnCanonicalDrift = hasTsIfMatching(
    ensureCode,
    (cond) =>
      /\bcanonicalDir\s*(?:!==|!=)\s*resolvedDir\b|\bresolvedDir\s*(?:!==|!=)\s*canonicalDir\b/.test(
        cond,
      ),
    (body) => /\bthrow\b/.test(body),
  );
  const callsAncestorHelper =
    /\b(?:assertNoSymlinkAncestors|walkAncestors|verifyAncestor\w*)\s*\(/i.test(
      ensureCode,
    );
  const breaksInDirectoryCheck =
    hasTsIfMatching(
      ensureCode,
      (cond) => /\bisDirectory\s*\(\s*\)/.test(cond),
      (body) => /\bbreak\b/.test(body),
    ) ||
    /if\s*\(\s*!info\.isDirectory\s*\(\s*\)\s*\)\s*\{[^}]*\}\s*break\s*;/.test(
      ensureCode,
    );
  const walksParentsWithoutEarlyBreak =
    !breaksInDirectoryCheck &&
    /\bwhile\b|\bfor\b/.test(ensureCode) &&
    /\blstat\s*\(/.test(ensureCode) &&
    /\bpath\.dirname\s*\(/.test(ensureCode) &&
    !/\bbreak\s*;/.test(
      ensureCode.slice(
        Math.max(0, ensureCode.indexOf("try")),
        Math.max(0, ensureCode.indexOf("catch")),
      ),
    );
  if (
    !throwsOnCanonicalDrift &&
    !callsAncestorHelper &&
    !walksParentsWithoutEarlyBreak
  ) {
    return false;
  }

  // readBriefingWavClip must reject protected paths, reject ancestor symlinks, and verify RIFF/WAVE magic header
  // on actual byte/buffer reads inside the `if` condition (never error message text, #1523).
  const readWavCode = stripQuotedLiterals(readWavFn);
  const checksProtected =
    /\bassertNoProtectedPathSegments\s*\(|\bisExcludedPublicationEntry\s*\(/.test(
      readWavCode,
    );
  const checksAncestors =
    /\bensureSafeAudioDirectory\s*\(|\brealpath\s*\(|\bassertNoSymlinkAncestors\s*\(|\bverifyAncestor\w*\s*\(/i.test(
      readWavCode,
    );
  const wavHelperMatch = /\b(isValidWavHeader|assertWavHeader)\s*\(/.exec(
    readWavCode,
  );
  let wavHeaderVerified = false;
  if (wavHelperMatch) {
    const helperBody = readTsFn(briefingIoTs, wavHelperMatch[1]);
    wavHeaderVerified = Boolean(
      helperBody &&
      /["']RIFF["']|0x52\b/.test(helperBody) &&
      /["']WAVE["']|0x57\b/.test(helperBody),
    );
  }
  if (!wavHeaderVerified) {
    wavHeaderVerified = hasTsIfMatching(
      readWavFn,
      (cond) => tsExprChecksWavMagicBytes(cond),
      (body) => /\bthrow\b/.test(body),
    );
  }

  return checksProtected && checksAncestors && wavHeaderVerified;
}

function goApprovalExprPositivelyCoversRunRoutine(expr, kindIdentPattern) {
  // Reject explicit negation like `!(action.ActionKind == ActionKindRunRoutine)`
  // or `action.ActionKind != ActionKindRunRoutine` (#1523).
  if (
    /!\s*\([^)]*\bActionKindRunRoutine\b/.test(expr) ||
    /!=\s*(?:pinnedwidget\.)?ActionKindRunRoutine\b/.test(expr) ||
    /\bActionKindRunRoutine\s*!=/.test(expr)
  ) {
    return false;
  }
  const directPositive =
    /(?:==\s*(?:pinnedwidget\.)?ActionKindRunRoutine\b|(?:pinnedwidget\.)?ActionKindRunRoutine\s*==)/.test(
      expr,
    );
  const allNonRefresh = new RegExp(
    `(?:${kindIdentPattern})\\s*!=\\s*(?:pinnedwidget\\.)?ActionKindRefreshPanel\\b`,
  ).test(expr);
  return directPositive || allNonRefresh;
}

function livePanelRunRoutineRequiresApproval(livePanelGo, handlersGo) {
  const validateBlockFn = readGoFnBlock(livePanelGo, "validatePanelBlock");
  const execActionFn = readGoFnBlock(handlersGo, "executeLivePanelAction");
  if (!validateBlockFn || !execActionFn) return false;

  // 1. validatePanelBlock must force ActionSafetyRequiresApproval on ActionKindRunRoutine too (positive polarity).
  let blockForcesApproval = false;
  const ifRe = /\bif\b/g;
  let im;
  while ((im = ifRe.exec(validateBlockFn)) !== null) {
    const braceIdx = validateBlockFn.indexOf("{", im.index + 2);
    if (braceIdx < 0) continue;
    const cond = validateBlockFn.slice(im.index + 2, braceIdx);
    const body = readBalancedBraces(validateBlockFn, braceIdx);
    if (
      body &&
      /\bsafety\s*=\s*ActionSafetyRequiresApproval\b/.test(body) &&
      goApprovalExprPositivelyCoversRunRoutine(cond, "\\bkind\\b")
    ) {
      blockForcesApproval = true;
      break;
    }
  }

  // 2. executeLivePanelAction's `requiresApproval :=` check before `if requiresApproval && !approved`
  // must positively cover ActionKindRunRoutine (rejecting `!(ActionKind == ActionKindRunRoutine)`, #1523).
  const reqAppMatch =
    /\brequiresApproval\s*:=\s*([\s\S]{1,320}?)(?=\n\s*\bif\b)/.exec(
      execActionFn,
    );
  if (!reqAppMatch) return false;
  const reqAppExpr = reqAppMatch[1];
  const handlerForcesApproval = goApprovalExprPositivelyCoversRunRoutine(
    reqAppExpr,
    "ActionKind",
  );

  return blockForcesApproval && handlerForcesApproval;
}

function livePanelApprovedPromptPopulatesSegments(handlersGo) {
  const execActionFn = readGoFnBlock(handlersGo, "executeLivePanelAction");
  if (!execActionFn) return false;
  const reqRe = /\bhttpapi\.MessageCreateRequest\s*\{/g;
  let m;
  let foundAny = false;
  while ((m = reqRe.exec(execActionFn)) !== null) {
    foundAny = true;
    const body = readBalancedBraces(execActionFn, m.index + m[0].length - 1);
    if (!body) return false;
    const segIdx = body.search(/\bSegments\s*:/);
    if (segIdx < 0) return false;
    const afterColon = body.slice(body.indexOf(":", segIdx) + 1).trim();
    if (/^nil\b/.test(afterColon)) return false;
    const slicePrefix = /^\[\][A-Za-z0-9_.*]+\s*\{/.exec(afterColon);
    if (slicePrefix) {
      const sliceBody = readBalancedBraces(
        afterColon,
        slicePrefix[0].length - 1,
      );
      if (!sliceBody || /^\{\s*\}$/.test(sliceBody)) {
        return false;
      }
    }
  }
  return foundAny;
}

/**
 * Guard 44 (#1488 + #1489 + #1485, monotonic subset):
 * Tracks Voice Briefing privilege/path confinement and Live Panel action safety:
 * - #1488: `briefing_context`/`briefing_latest`/`briefing_audio` AnotherMe-only policies
 * - #1489a: Local-Daemon `briefing transcribe`/`barge-in` allowlist & fail-closed path validation
 * - #1489b: CLI `briefing-audio-io.ts` ancestor symlink walk & WAV RIFF/WAVE header check
 * - #1485a: Live Panels `ActionKindRunRoutine` mandatory `requires_approval`
 * - #1485b: Live Panels `executeLivePanelAction` populated `MessageCreateRequest.Segments`
 */
export function checkBriefingAndLivePanelPrivilegeAndPathBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "briefing-and-live-panel-privilege-and-path-boundary";
  const rels = {
    actionPolicy: "apps/teamhub/internal/agentauth/action_policy.go",
    allowlist: "apps/computer/local-daemon/internal/permission/allowlist.go",
    shell: "apps/computer/local-daemon/internal/permission/shell.go",
    briefingAudioIo: "apps/teamhub-cli/src/briefing-audio-io.ts",
    livePanel: "apps/teamhub/internal/pinnedwidget/live_panel.go",
    livePanelHandlers: "apps/teamhub/internal/app/handlers_live_panels.go",
  };
  const { missing, loaded } = loadRequiredFiles(repoRoot, guardId, rels);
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
  if (!briefingPoliciesAreAnotherMeOnly(loaded.actionPolicy)) {
    observedGaps.push("briefing-auth:anotherme-only-policy");
  }
  if (
    !daemonBriefingAllowlistAndPathsConfined(loaded.allowlist, loaded.shell)
  ) {
    observedGaps.push(
      "briefing-daemon:no-unconditional-transcribe-or-bargein-allow",
    );
  }
  if (!briefingCliGuardsAncestorsAndWavHeader(loaded.briefingAudioIo)) {
    observedGaps.push("briefing-cli:ancestor-symlink-and-wav-header-guard");
  }
  if (
    !livePanelRunRoutineRequiresApproval(
      loaded.livePanel,
      loaded.livePanelHandlers,
    )
  ) {
    observedGaps.push("live-panel:run-routine-mandatory-approval");
  }
  if (!livePanelApprovedPromptPopulatesSegments(loaded.livePanelHandlers)) {
    observedGaps.push("live-panel:approved-prompt-segments-populated");
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "briefing_and_live_panel_legacy_gaps",
    observedGaps,
    allowedLegacyGaps: effectiveBaseline.briefing_and_live_panel_legacy_gaps,
    violationMessages: {
      "briefing-auth:anotherme-only-policy": `[${guardId}] briefing_context, briefing_latest, and briefing_audio in ${rels.actionPolicy} must be AnotherMe-only (no GeneralAgentAllowed/TaskContextAllowed/ReadOnlySweepAllowed: true) (#1488).`,
      "briefing-cli:ancestor-symlink-and-wav-header-guard": `[${guardId}] ensureSafeAudioDirectory() and readBriefingWavClip() in ${rels.briefingAudioIo} must reject ancestor symlinks, protected paths, and non-WAV (missing RIFF/WAVE header) files (#1489).`,
      "briefing-daemon:no-unconditional-transcribe-or-bargein-allow": `[${guardId}] ${rels.allowlist} and teamhubStepPaths in ${rels.shell} must gate briefing transcribe/barge-in and fail closed on invalid/outside-workspace file arguments (#1489).`,
      "live-panel:approved-prompt-segments-populated": `[${guardId}] executeLivePanelAction in ${rels.livePanelHandlers} must populate MessageCreateRequest.Segments when dispatching approved send_prompt/invoke_skill actions (#1485).`,
      "live-panel:run-routine-mandatory-approval": `[${guardId}] validatePanelBlock (${rels.livePanel}) and executeLivePanelAction (${rels.livePanelHandlers}) must enforce requires_approval on ActionKindRunRoutine (#1485).`,
    },
    ratchetReason: (gap) =>
      `Briefing / Live Panel security gap "${gap}" is now fixed; tighten briefing_and_live_panel_legacy_gaps in ratchet-baselines.json (#1488/#1489/#1485).`,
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

function imApprovalAlwaysVerifiedWithNonEmptySender(imHandlersGo, imInboundGo) {
  const handlerFn = readGoFnBlock(
    imHandlersGo,
    "decideInternalIMChannelDecision",
  );
  const decideVerifiedFn = readGoFnBlock(imInboundGo, "DecideCardVerified");
  if (!handlerFn || !decideVerifiedFn) return false;

  // 1. Handler must always call DecideCardVerified and never fall back to legacy DecideCard(.
  const handlerAlwaysVerified =
    /\bDecideCardVerified\s*\(/.test(handlerFn) &&
    !/\.DecideCard\s*\(/.test(handlerFn);
  if (!handlerAlwaysVerified) return false;

  // 2. DecideCardVerified must execute expectedRemoteUserID() + ConstantTimeCompare()
  // UNCONDITIONALLY at function top-level (rejecting BOTH `if isEmojiReaction || sender != ""`
  // AND weakened `if sender != ""`, #1484/#1523).
  return (
    goCallExecutesAtTopLevel(decideVerifiedFn, /\bexpectedRemoteUserID\s*\(/) &&
    goCallExecutesAtTopLevel(decideVerifiedFn, /\bConstantTimeCompare\s*\(/)
  );
}

function supervisorAndReactionApprovalAreFailClosed(
  supervisorTs,
  reactionApprovalTs,
  pendingCardReplyTs = "",
) {
  const tryReplyFn = readTsMethodBlock(
    supervisorTs,
    "#tryHandlePendingCardReply",
  );
  const handleReactionFn = readTsMethodBlock(
    reactionApprovalTs,
    "handleReaction",
  );
  if (!tryReplyFn || !handleReactionFn) return false;

  const liveTryReply = stripDeadWave3(tryReplyFn);
  const delegatesToPendingCardReply = /\bhandlePendingCardReply\s*\(/.test(
    liveTryReply,
  );
  let replyTargetFn = liveTryReply;
  if (delegatesToPendingCardReply) {
    if (
      !pendingCardReplyTs ||
      !/\benforceOwnerMatch\s*:\s*true\b/.test(liveTryReply)
    ) {
      return false;
    }
    const extracted = readTsFn(pendingCardReplyTs, "handlePendingCardReply");
    if (!extracted) return false;
    replyTargetFn = stripDeadWave3(extracted);
  }

  // 1. Pending-card reply handler must verify senderExternalId against runner.ownerExternalId
  // inside a rejecting `if` branch BEFORE calling decideCard.
  const decideIdx = replyTargetFn.indexOf("decideCard(");
  if (decideIdx < 0) return false;
  const beforeDecide = replyTargetFn.slice(0, decideIdx);
  const checksOwnerBeforeDecide = hasTsIfMatching(
    beforeDecide,
    (cond) =>
      (/\bsenderExternalId\b/.test(cond) &&
        /\bownerExternalId\b/.test(cond) &&
        /(?:!==|!=)/.test(cond)) ||
      (/!\s*constantTimeStringEqual\s*\(/.test(cond) &&
        /\bownerExternalId\b/.test(beforeDecide) &&
        /\bsenderExternalId\b/.test(beforeDecide)) ||
      /!\s*(?:this\.)?#?isChannelOwner\s*\(/.test(cond),
    (body) => /\breturn\b/.test(body),
  );
  if (!checksOwnerBeforeDecide) return false;

  // 2. Pending-card reply handler must handle `outcome === "forbidden"` without clearing
  // runner.pendingCard (returning BEFORE any post-decideCard `runner.pendingCard = undefined`).
  const postDecide = replyTargetFn.slice(decideIdx);
  const forbiddenIfMatch =
    /\bif\s*\([^)]*\boutcome\s*===\s*["']forbidden["'][^)]*\)\s*\{/.exec(
      postDecide,
    );
  if (!forbiddenIfMatch) return false;
  const forbiddenBody = readBalancedBraces(
    postDecide,
    forbiddenIfMatch.index + forbiddenIfMatch[0].length - 1,
  );
  if (
    !forbiddenBody ||
    !/\breturn\b/.test(forbiddenBody) ||
    /\bclear_pending_card\s*:\s*true\b/.test(forbiddenBody) ||
    /\brunner\.pendingCard\s*=\s*undefined\b/.test(forbiddenBody)
  ) {
    return false;
  }
  if (delegatesToPendingCardReply) {
    const firstPostDecideWipe = postDecide.search(
      /\brunner\.pendingCard\s*=\s*undefined\b/,
    );
    if (
      firstPostDecideWipe >= 0 &&
      firstPostDecideWipe < forbiddenIfMatch.index
    ) {
      return false;
    }
  } else {
    const okOutcomeIdx = replyTargetFn.search(
      /\bif\s*\(\s*outcome\s*===\s*["']ok["']\s*\)/,
    );
    if (okOutcomeIdx < 0) return false;
    const beforeOkOutcome = replyTargetFn.slice(0, okOutcomeIdx);
    if (/\brunner\.pendingCard\s*=\s*undefined\b/.test(beforeOkOutcome)) {
      return false;
    }
  }

  // 3. reaction-approval-lingerx.ts Gate 3 must fail closed BEFORE calling decideCard whenever
  // tracked outbound message IDs are missing/empty (forbidding optional `meta.outboundExternalMessageId &&`
  // guards, #1523/#1484), and must preserve runner.pendingCard on 403/forbidden.
  const liveReaction = stripDeadWave3(handleReactionFn);
  const rxDecideIdx = liveReaction.indexOf("decideCard(");
  const gate3Surface =
    rxDecideIdx >= 0 ? liveReaction.slice(0, rxDecideIdx) : liveReaction;
  if (
    hasTsIfMatching(
      gate3Surface,
      (cond) =>
        /(?:&&\s*meta\.outboundExternalMessageId\b|\bmeta\.outboundExternalMessageId\s*&&)/.test(
          cond,
        ),
      () => true,
    )
  ) {
    return false;
  }

  const rejectsMissingTarget = hasTsIfMatching(
    gate3Surface,
    (cond) =>
      /(?:!meta\.outboundExternalMessageId|(?:outboundExternalMessageIds|trackedOutboundIds)\.length\s*===\s*0|!allowedTargets\.length|!targetMsgId)/.test(
        cond,
      ) && !/&&\s*meta\.outboundExternalMessageId\b/.test(cond),
    (body) => /\breturn\b[\s\S]{0,160}rejected_/.test(body),
  );
  if (!rejectsMissingTarget) return false;

  if (rxDecideIdx >= 0) {
    const rxPostDecide = liveReaction.slice(rxDecideIdx);
    const rxWipeIdx = rxPostDecide.search(
      /\brunner\.pendingCard\s*=\s*undefined\b/,
    );
    if (rxWipeIdx >= 0) {
      const rxForbidMatch =
        /\bif\s*\([^)]*\b(?:submitOutcome|outcome)\s*===\s*["']forbidden["'][^)]*\)\s*\{/.exec(
          rxPostDecide,
        );
      if (!rxForbidMatch || rxWipeIdx < rxForbidMatch.index) return false;
      const rxForbidBody = readBalancedBraces(
        rxPostDecide,
        rxForbidMatch.index + rxForbidMatch[0].length - 1,
      );
      if (
        !rxForbidBody ||
        !/\breturn\b/.test(rxForbidBody) ||
        /\brunner\.pendingCard\s*=\s*undefined\b/.test(rxForbidBody)
      ) {
        return false;
      }
    }
  }
  return true;
}

function typedCardPayloadLockIsFailClosedAndComplete(
  payloadLockGo,
  extAccessGo,
  runtimePermGo,
) {
  const verifyLockFn = readGoFnBlock(
    payloadLockGo,
    "VerifyDecisionPayloadLock",
  );
  const extractMetaFn = readGoFnBlock(
    payloadLockGo,
    "extractDecisionPayloadMeta",
  );
  const openExtFn = readGoFnBlock(extAccessGo, "OpenExternalAccessRequest");
  const claimTaskFn = readGoFnBlock(
    runtimePermGo,
    "ClaimRuntimeComputerTaskApproval",
  );
  if (!verifyLockFn || !extractMetaFn || !openExtFn || !claimTaskFn) {
    return false;
  }

  // 1. VerifyDecisionPayloadLock / extractDecisionPayloadMeta must fail closed on malformed payload_digest
  // regardless of `storedDigest`/`approvedDigest` operand order (#1494/#1523).
  const failOpenOnEmpty =
    /\bif\s+(?:storedDigest\s*==\s*""\s*&&\s*approvedDigest\s*==\s*""|approvedDigest\s*==\s*""\s*&&\s*storedDigest\s*==\s*"")\s*\{\s*return\s+nil\s*\}/.test(
      verifyLockFn,
    );
  const extractReturnsMismatch =
    /\breturn\b[^\n]*\bErrPayloadDigestMismatch\b/.test(extractMetaFn);
  const verifyRejectsExtractErr =
    /\bextractDecisionPayloadMeta\s*\([^)\n]*\)[\s\S]{0,120}\bif\s+[^\n{]*!=\s*nil[^{]*\{[\s\S]{0,100}\breturn\b[^\n]*(?:ErrPayloadDigestMismatch|\berr\b)/.test(
      verifyLockFn,
    );
  if (failOpenOnEmpty && !(extractReturnsMismatch && verifyRejectsExtractErr)) {
    return false;
  }

  // 2. OpenExternalAccessRequest must seal the request envelope (and check error) before InsertDecision.
  const insertIdx = openExtFn.indexOf("InsertDecision(");
  if (insertIdx < 0) return false;
  const preInsertExt = openExtFn.slice(0, insertIdx);
  const sealsBeforeInsert =
    /(?:[A-Za-z]\w*|_[A-Za-z0-9_]+)\s*,[\s\S]{0,40}:?=\s*sealDecisionRequestEnvelope\s*\(/.test(
      preInsertExt,
    );
  if (!sealsBeforeInsert) return false;

  // 3. ClaimRuntimeComputerTaskApproval must invoke VerifyDecisionPayloadLock AND fail closed on error
  // (rejecting discarded `_ = VerifyDecisionPayloadLock(...)`, #1523).
  const claimVerifiesAndReturnsErr =
    /\bif\s+([A-Za-z_]\w*)\s*:?=\s*VerifyDecisionPayloadLock\s*\([^;\n]*\)\s*;\s*\1\s*!=\s*nil\s*\{[\s\S]{0,120}\breturn\b/.test(
      claimTaskFn,
    ) ||
    /\b([A-Za-z]\w*|_[A-Za-z0-9_]+)\s*:?=\s*VerifyDecisionPayloadLock\s*\([^)\n]*\)\s*\n\s*if\s+\1\s*!=\s*nil\s*\{[\s\S]{0,120}\breturn\b/.test(
      claimTaskFn,
    );
  return claimVerifiesAndReturnsErr;
}

function peerRelayBindHostPopAndRelayBlockCheckEnforced(
  peerRelayGo,
  peerRelayCombinedGo,
  relayGo,
) {
  const bindHostFn = readGoFnBlock(peerRelayGo, "BindHost");
  const handleConnectFn = readGoFnBlock(relayGo, "handleConnect");
  if (!bindHostFn || !handleConnectFn) return false;

  // 1. BindHost (or a reachable helper) must actively enforce cryptographic Proof-of-Possession
  // inside a rejecting `if` guard (rejecting dead `_ = ed25519.Verify`, #1523).
  const bindGraph = stripQuotedLiterals(
    collectGoBodies(bindHostFn, peerRelayCombinedGo, 2).join("\n"),
  );
  const popCallNames =
    "(?:ed25519\\.Verify|verifyHostProof|verifyBindProof|verifyPoP|verifyHostSignature|VerifySignature|curve25519\\.X25519|ecdh)";
  const enforcesPopCall =
    new RegExp(
      `\\bif\\s+[^{]*${popCallNames}\\s*\\([^{]*\\{[\\s\\S]{0,120}\\breturn\\b`,
      "i",
    ).test(bindGraph) ||
    new RegExp(
      `\\b([A-Za-z]\\w*|_[A-Za-z0-9_]+)(?:\\s*,\\s*[A-Za-z_]\\w*)?\\s*:?=\\s*${popCallNames}\\s*\\([^\\n]*\\)\\s*\\n\\s*if\\s+[^{]*\\{[\\s\\S]{0,120}\\breturn\\b`,
      "i",
    ).test(bindGraph);
  if (!enforcesPopCall) return false;

  // 2. Relay handleConnect must enforce PeerBlockChecker unconditionally BEFORE upgrader.Upgrade
  // (NOT gated only inside an inline OR multi-line `if peerHostID != ""` block, #1523).
  const upgradeIdx = handleConnectFn.indexOf("upgrader.Upgrade(");
  if (upgradeIdx < 0) return false;
  const beforeUpgrade = handleConnectFn.slice(0, upgradeIdx);
  if (!/\bPeerBlockChecker\b/.test(beforeUpgrade)) return false;

  // Strip ANY `if ... peerHostID != ""` block (both single-line and split-line forms).
  let strippedOptionalPeerIf = beforeUpgrade;
  const optPeerIfRe = /\bif\s+[^{]*\bpeerHostID\s*!=\s*""[^{]*\{/g;
  let pm;
  while ((pm = optPeerIfRe.exec(strippedOptionalPeerIf)) !== null) {
    const openIdx = pm.index + pm[0].length - 1;
    const body = readBalancedBraces(strippedOptionalPeerIf, openIdx);
    if (!body) break;
    strippedOptionalPeerIf =
      strippedOptionalPeerIf.slice(0, pm.index) +
      " " +
      strippedOptionalPeerIf.slice(openIdx + body.length);
    optPeerIfRe.lastIndex = 0;
  }

  const rejectsEmptyPeerHeader =
    /\bif\s+[^{]*\bpeerHostID\s*==\s*""[^{]*\{[\s\S]{0,160}\breturn\b/.test(
      beforeUpgrade,
    );
  return (
    /\bPeerBlockChecker\b/.test(strippedOptionalPeerIf) ||
    rejectsEmptyPeerHeader
  );
}

function teamBotPublicCheckAuditAndAuditorProtected(
  teamBotRoutesGo,
  teamBotSvcGo,
) {
  const routesFn = readGoFnBlock(teamBotRoutesGo, "teamBotRoutes");
  const checkPublicFn = readGoFnBlock(
    teamBotSvcGo,
    "CheckPublicChannelMessage",
  );
  const listKnowledgeFn = readGoFnBlock(teamBotSvcGo, "ListKnowledge");
  if (!routesFn || !checkPublicFn || !listKnowledgeFn) return false;

  // 1. /public-channel-check route (if mounted) must require adminOnly or an admin-only requireOrgRole
  // that NEVER includes RoleMember or RoleAuditor (#1482/#1523).
  const pubRouteLine = routesFn
    .split("\n")
    .find((line) => line.includes("/public-channel-check"));
  if (pubRouteLine) {
    const hasAdminOnly = /\badminOnly\b/.test(pubRouteLine);
    const reqRoleMatch = /\brequireOrgRole\s*\(([^)]*)\)/.exec(pubRouteLine);
    const hasStrictAdminRole = Boolean(
      reqRoleMatch &&
      /\b(?:RoleOwner|RoleAdmin|RoleSecurityAdmin)\b/.test(reqRoleMatch[1]) &&
      !/\b(?:RoleMember|RoleAuditor)\b/.test(reqRoleMatch[1]),
    );
    if (!hasAdminOnly && !hasStrictAdminRole) {
      return false;
    }
  }

  // 2. CheckPublicChannelMessage MUST call RecordLeakAudit AND fail closed on non-nil error
  // (never ignore via `_ =` and never delete RecordLeakAudit altogether, #1523).
  if (
    /_\s*=\s*[a-z]\w*\.repo\.RecordLeakAudit\s*\(/.test(checkPublicFn) ||
    !/\bRecordLeakAudit\s*\(/.test(checkPublicFn)
  ) {
    return false;
  }
  const failsClosedOnAuditErr =
    /\bif\s+([A-Za-z_]\w*)\s*:?=\s*[a-z]\w*\.repo\.RecordLeakAudit\s*\([^;\n]*\)\s*;\s*\1\s*!=\s*nil\s*\{[\s\S]{0,120}\breturn\b/.test(
      checkPublicFn,
    ) ||
    /\b([A-Za-z]\w*|_[A-Za-z0-9_]+)\s*:?=\s*[a-z]\w*\.repo\.RecordLeakAudit\s*\([^)\n]*\)\s*\n\s*if\s+\1\s*!=\s*nil\s*\{[\s\S]{0,120}\breturn\b/.test(
      checkPublicFn,
    );
  if (!failsClosedOnAuditErr) return false;

  // 3. ListKnowledge must protect unredacted `privacy_precheck_passed=false` contributions from RoleAuditor
  // (catching both `caller.IsAuditor()` and `caller.Role == RoleAuditor`, #1523).
  const gatesPrecheckInBranch =
    /\bif\s+[^{]*(?:!c\.PrivacyPrecheckPassed|PrivacyPrecheckPassed\s*==\s*false)[^{]*\{[\s\S]{0,160}(?:\bcontinue\b|\bContentMarkdown\s*=)/.test(
      listKnowledgeFn,
    ) ||
    /(?:caller\.IsAuditor\(\)|RoleAuditor)\s*&&\s*[^\n{]*\bPrivacyPrecheckPassed\b/.test(
      listKnowledgeFn,
    );
  const auditorExcludedCompletely =
    !/\bIsAuditor\s*\(/.test(listKnowledgeFn) &&
    !/\bRoleAuditor\b/.test(listKnowledgeFn);
  return gatesPrecheckInBranch || auditorExcludedCompletely;
}

/**
 * Guard 45 (#1484 + #1494 + #1480 + #1482, monotonic subset):
 * Tracks Wave 3 P0 approval/payload-lock, PeerRelay, and Enterprise Team Bot boundaries:
 * - #1484a: IM channel decision always-verified non-empty sender ownership
 * - #1484b: ChannelSupervisor owner check, no 403 pendingCard wipe, & fail-closed reaction Gate 3
 * - #1494: TypedCard fail-closed malformed payload_digest, OpenExternalAccessRequest sealing,
 *   and ClaimRuntimeComputerTaskApproval payload-lock verification
 * - #1480: Companion Cloud PeerRelay BindHost cryptographic PoP & Relay /v1/connect block enforcement
 * - #1482: Team Bot /public-channel-check privilege, fail-closed RecordLeakAudit, & Auditor knowledge redaction
 */
export function checkImApprovalPayloadLockPeerRelayAndTeamBotBoundary(
  repoRoot = REPO_ROOT_DEFAULT,
  baseline = null,
) {
  const guardId = "im-approval-payload-lock-peerrelay-and-teambot-boundary";
  const rels = {
    imHandlers: "apps/teamhub/internal/app/handlers_im_channels.go",
    imInbound: "apps/teamhub/internal/imchannel/inbound_lingerx.go",
    supervisor: "apps/node-services/src/channels/supervisor.ts",
    reactionApproval:
      "apps/node-services/src/channels/reaction-approval-lingerx.ts",
    payloadLock: "apps/teamhub/internal/typedcard/payload_lock_lingerx.go",
    extAccess: "apps/teamhub/internal/typedcard/decision_external_access.go",
    runtimePerm:
      "apps/teamhub/internal/typedcard/decision_runtime_permission.go",
    peerRelay: "services/companion-cloud/internal/peerrelay/peerrelay.go",
    relay: "services/companion-cloud/internal/relay/relay.go",
    teamBotRoutes: "apps/teamhub/internal/app/routes_team_bots.go",
    teamBotSvc: "apps/teamhub/internal/teambot/service.go",
  };
  const { missing, loaded } = loadRequiredFiles(repoRoot, guardId, rels);
  if (missing.length > 0) {
    return {
      id: guardId,
      ok: false,
      measured: null,
      violations: missing,
      ratchetDownCandidates: [],
    };
  }

  const peerRelayCombined = readAllNonTestGoInDir(
    path.join(repoRoot, "services/companion-cloud/internal/peerrelay"),
  );

  const pendingReplyAbs = path.join(
    repoRoot,
    "apps/node-services/src/channels/pending-card-reply.ts",
  );
  const pendingCardReplyTs = fs.existsSync(pendingReplyAbs)
    ? stripCStyleComments(fs.readFileSync(pendingReplyAbs, "utf8"))
    : "";

  const observedGaps = [];
  if (
    !imApprovalAlwaysVerifiedWithNonEmptySender(
      loaded.imHandlers,
      loaded.imInbound,
    )
  ) {
    observedGaps.push("im-approval:always-verified-non-empty-sender");
  }
  if (
    !supervisorAndReactionApprovalAreFailClosed(
      loaded.supervisor,
      loaded.reactionApproval,
      pendingCardReplyTs,
    )
  ) {
    observedGaps.push("im-approval:supervisor-owner-check-and-no-403-wipe");
  }
  if (
    !typedCardPayloadLockIsFailClosedAndComplete(
      loaded.payloadLock,
      loaded.extAccess,
      loaded.runtimePerm,
    )
  ) {
    observedGaps.push("typedcard:payload-lock-fail-closed-and-task-claim");
  }
  if (
    !peerRelayBindHostPopAndRelayBlockCheckEnforced(
      loaded.peerRelay,
      peerRelayCombined,
      loaded.relay,
    )
  ) {
    observedGaps.push("peerrelay:bind-host-pop-and-connect-block-check");
  }
  if (
    !teamBotPublicCheckAuditAndAuditorProtected(
      loaded.teamBotRoutes,
      loaded.teamBotSvc,
    )
  ) {
    observedGaps.push(
      "teambot:public-channel-check-privilege-and-audit-fail-closed",
    );
  }

  observedGaps.sort();
  const effectiveBaseline = loadGuardBaseline(baseline);
  const monotonic = evaluateMonotonicGaps({
    guardId,
    baselineKey: "im_approval_peerrelay_teambot_legacy_gaps",
    observedGaps,
    allowedLegacyGaps:
      effectiveBaseline.im_approval_peerrelay_teambot_legacy_gaps,
    violationMessages: {
      "im-approval:always-verified-non-empty-sender": `[${guardId}] decideInternalIMChannelDecision (${rels.imHandlers}) and DecideCardVerified (${rels.imInbound}) must always enforce verified non-empty sender ownership with no DecideCard fallback (#1484).`,
      "im-approval:supervisor-owner-check-and-no-403-wipe": `[${guardId}] ChannelSupervisor (${rels.supervisor}) must verify ownerExternalId before decideCard and never clear pendingCard on 403/forbidden; reaction-approval (${rels.reactionApproval}) Gate 3 must fail closed on missing outbound target IDs (#1484).`,
      "peerrelay:bind-host-pop-and-connect-block-check": `[${guardId}] BindHost (${rels.peerRelay}) must verify cryptographic Proof-of-Possession and Relay handleConnect (${rels.relay}) must not skip PeerBlockChecker when X-Peer-Host-Id is omitted (#1480).`,
      "teambot:public-channel-check-privilege-and-audit-fail-closed": `[${guardId}] ${rels.teamBotRoutes} and ${rels.teamBotSvc} must restrict /public-channel-check from arbitrary RoleMember, fail closed on RecordLeakAudit errors, and hide/redact unapproved precheck-failed knowledge from RoleAuditor (#1482).`,
      "typedcard:payload-lock-fail-closed-and-task-claim": `[${guardId}] VerifyDecisionPayloadLock (${rels.payloadLock}) must fail closed on malformed payload_digest, OpenExternalAccessRequest (${rels.extAccess}) must call sealDecisionRequestEnvelope, and ClaimRuntimeComputerTaskApproval (${rels.runtimePerm}) must call VerifyDecisionPayloadLock (#1494).`,
    },
    ratchetReason: (gap) =>
      `Wave 3 IM-approval / TypedCard / PeerRelay / TeamBot gap "${gap}" is now fixed; tighten im_approval_peerrelay_teambot_legacy_gaps in ratchet-baselines.json (#1484/#1494/#1480/#1482).`,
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
    checkBriefingAndLivePanelPrivilegeAndPathBoundary(),
    checkImApprovalPayloadLockPeerRelayAndTeamBotBoundary(),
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
