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
import { collectReachableGoBodies as collectGoBodies } from "./wave2-worktree-sweep-offboarding-ratchet.mjs";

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

function briefingPoliciesAreAnotherMeOnly(actionPolicyGo) {
  const sensitiveBriefingActions = [
    "briefing_context",
    "briefing_latest",
    "briefing_audio",
  ];
  for (const action of sensitiveBriefingActions) {
    const entry = readMapEntry(actionPolicyGo, action);
    if (!entry) return false;
    if (
      /\b(?:GeneralAgentAllowed|TaskContextAllowed|ReadOnlySweepAllowed)\s*:\s*true\b/.test(
        entry,
      )
    ) {
      return false;
    }
  }
  return true;
}

function daemonBriefingAllowlistAndPathsConfined(allowlistGo, shellGo) {
  const allowlistCoversBoth =
    /"briefing transcribe"/.test(allowlistGo) &&
    /"briefing barge-in"/.test(allowlistGo);
  const allowlistBlocksAllBriefingPrefix =
    /\bisTeamHub\w*Briefing\w*\s*\(/i.test(allowlistGo) ||
    /\bstrings\.HasPrefix\s*\([^)]*"briefing"/.test(allowlistGo) ||
    /\bpath\[0\]\s*==\s*"briefing"/.test(allowlistGo);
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

function briefingCliGuardsAncestorsAndWavHeader(briefingIoTs) {
  const ensureFn = readTsFn(briefingIoTs, "ensureSafeAudioDirectory");
  const readWavFn = readTsFn(briefingIoTs, "readBriefingWavClip");
  if (!ensureFn || !readWavFn) return false;

  // ensureSafeAudioDirectory must NOT stop at the first existing ancestor without walking
  // higher ancestors or comparing canonical realpath against the workspace/resolved path.
  const breaksAtFirstDir =
    /if\s*\(\s*!info\.isDirectory\s*\(\s*\)\s*\)\s*\{[^}]*\}\s*break\s*;/.test(
      ensureFn,
    );
  const verifiesCanonicalAncestors =
    /\bcanonicalDir\s*!==\s*resolvedDir\b|\bresolvedDir\s*!==\s*canonicalDir\b/.test(
      ensureFn,
    ) ||
    /\bassertNoSymlinkAncestors\s*\(|\bwalkAncestors\s*\(|\bverifyAncestor\w*\s*\(/i.test(
      ensureFn,
    ) ||
    (!breaksAtFirstDir && /\bpath\.dirname\s*\(/.test(ensureFn));
  if (!verifiesCanonicalAncestors) return false;

  // readBriefingWavClip must reject protected paths, reject ancestor symlinks, and verify RIFF/WAVE magic header.
  const checksProtected =
    /\bassertNoProtectedPathSegments\s*\(|\bisExcludedPublicationEntry\s*\(/.test(
      readWavFn,
    );
  const checksAncestors =
    /\bensureSafeAudioDirectory\s*\(|\brealpath\s*\(|\bassertNoSymlinkAncestors\s*\(|\bverifyAncestor\w*\s*\(/i.test(
      readWavFn,
    );
  const checksRiff =
    /["']RIFF["']|0x52\b[\s\S]{0,40}0x49\b[\s\S]{0,40}0x46\b/.test(readWavFn);
  const checksWave =
    /["']WAVE["']|0x57\b[\s\S]{0,40}0x41\b[\s\S]{0,40}0x56\b/.test(readWavFn);
  const throwsOnInvalidHeader =
    checksRiff &&
    checksWave &&
    (/\bisValidWavHeader\s*\(/.test(readWavFn) ||
      hasTsIfMatching(
        readWavFn,
        (cond) =>
          /(?:!==|!=)/.test(cond) &&
          /(?:["']RIFF["']|["']WAVE["']|0x52|0x57)/.test(cond),
        (body) => /\bthrow\b/.test(body),
      ));

  return checksProtected && checksAncestors && throwsOnInvalidHeader;
}

function livePanelRunRoutineRequiresApproval(livePanelGo, handlersGo) {
  const validateBlockFn = readGoFnBlock(livePanelGo, "validatePanelBlock");
  const execActionFn = readGoFnBlock(handlersGo, "executeLivePanelAction");
  if (!validateBlockFn || !execActionFn) return false;

  // 1. validatePanelBlock must force ActionSafetyRequiresApproval on ActionKindRunRoutine too (positive polarity).
  const blockForcesApproval =
    /\bif\s+[^{]*(?:==\s*ActionKindRunRoutine\b|ActionKindRunRoutine\s*==|\bkind\s*!=\s*ActionKindRefreshPanel\b)[^{]*\{[\s\S]{0,120}safety\s*=\s*ActionSafetyRequiresApproval/.test(
      validateBlockFn,
    );

  // 2. executeLivePanelAction's `requiresApproval :=` check before `if requiresApproval && !approved`
  // must positively cover ActionKindRunRoutine (or every kind != ActionKindRefreshPanel).
  const reqAppMatch =
    /\brequiresApproval\s*:=\s*([^\n]+(?:\n\s*[^\n]+){0,6})/.exec(execActionFn);
  if (!reqAppMatch) return false;
  const reqAppExpr = reqAppMatch[1];
  const handlerForcesApproval =
    /(?:==\s*(?:pinnedwidget\.)?ActionKindRunRoutine\b|(?:pinnedwidget\.)?ActionKindRunRoutine\s*==)/.test(
      reqAppExpr,
    ) ||
    /ActionKind\s*!=\s*(?:pinnedwidget\.)?ActionKindRefreshPanel\b/.test(
      reqAppExpr,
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
    if (!body || !/\bSegments\s*:/.test(body)) {
      return false;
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

  // 2. DecideCardVerified must NOT gate expectedRemoteUserID check on `if isEmojiReaction || sender != ""`
  // (which skips owner verification when source="text_reply" and sender_external_id="").
  let strippedOptionalGate = decideVerifiedFn;
  const optGateRe =
    /\bif\s+[^{]*(?:isEmojiReaction\s*\|\|\s*sender\s*!=\s*""|sender\s*!=\s*""\s*\|\|\s*isEmojiReaction)[^{]*\{/g;
  let gm;
  while ((gm = optGateRe.exec(strippedOptionalGate)) !== null) {
    const openIdx = gm.index + gm[0].length - 1;
    const body = readBalancedBraces(strippedOptionalGate, openIdx);
    if (!body) break;
    strippedOptionalGate =
      strippedOptionalGate.slice(0, gm.index) +
      " " +
      strippedOptionalGate.slice(openIdx + body.length);
    optGateRe.lastIndex = 0;
  }

  return (
    /\bexpectedRemoteUserID\s*\(/.test(strippedOptionalGate) &&
    /\bConstantTimeCompare\s*\(/.test(strippedOptionalGate)
  );
}

function supervisorAndReactionApprovalAreFailClosed(
  supervisorTs,
  reactionApprovalTs,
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

  // 1. #tryHandlePendingCardReply must verify senderExternalId !== runner.ownerExternalId
  // inside a rejecting `if` branch BEFORE calling decideCard.
  const decideIdx = tryReplyFn.indexOf("decideCard(");
  if (decideIdx < 0) return false;
  const beforeDecide = tryReplyFn.slice(0, decideIdx);
  const checksOwnerBeforeDecide = hasTsIfMatching(
    beforeDecide,
    (cond) =>
      (/\bsenderExternalId\b/.test(cond) &&
        /\bownerExternalId\b/.test(cond) &&
        /(?:!==|!=)/.test(cond)) ||
      /!\s*(?:this\.)?#?isChannelOwner\s*\(/.test(cond),
    (body) => /\breturn\b/.test(body),
  );
  if (!checksOwnerBeforeDecide) return false;

  // 2. #tryHandlePendingCardReply must NOT clear runner.pendingCard unconditionally before checking outcome,
  // and must explicitly handle outcome === "forbidden" WITHOUT clear_pending_card: true.
  const okOutcomeIdx = tryReplyFn.search(
    /\bif\s*\(\s*outcome\s*===\s*["']ok["']\s*\)/,
  );
  if (okOutcomeIdx < 0) return false;
  const betweenDecideAndOk = tryReplyFn.slice(decideIdx, okOutcomeIdx);
  if (/\brunner\.pendingCard\s*=\s*undefined\b/.test(betweenDecideAndOk)) {
    return false;
  }
  const forbiddenIfMatch =
    /\bif\s*\([^)]*\boutcome\s*===\s*["']forbidden["'][^)]*\)\s*\{/.exec(
      tryReplyFn,
    );
  if (!forbiddenIfMatch) return false;
  const forbiddenBody = readBalancedBraces(
    tryReplyFn,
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

  // 3. reaction-approval-lingerx.ts Gate 3 must fail closed when outboundExternalMessageId(s) is missing/empty.
  const gate3FailOpenRe =
    /\bif\s*\(\s*(?:reaction\.targetExternalMessageId\?\.trim\(\)\s*&&\s*meta\.outboundExternalMessageId\s*&&|meta\.outboundExternalMessageId\s*&&\s*reaction\.targetExternalMessageId\?\.trim\(\)\s*&&)/;
  if (gate3FailOpenRe.test(handleReactionFn)) return false;

  const rejectsMissingTarget = hasTsIfMatching(
    handleReactionFn,
    (cond) =>
      /!meta\.outboundExternalMessageId|outboundExternalMessageIds\.length\s*===\s*0|!allowedTargets\.length|!targetMsgId/.test(
        cond,
      ),
    (body) => /\breturn\b[\s\S]{0,160}rejected_/.test(body),
  );
  return rejectsMissingTarget;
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
  // instead of silently treating malformed payload_digest as "" and returning nil.
  const failOpenOnEmpty =
    /\bif\s+storedDigest\s*==\s*""\s*&&\s*approvedDigest\s*==\s*""\s*\{\s*return\s+nil\s*\}/.test(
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

  // 2. OpenExternalAccessRequest must seal the request envelope before InsertDecision.
  const insertIdx = openExtFn.indexOf("InsertDecision(");
  if (
    insertIdx < 0 ||
    !/\bsealDecisionRequestEnvelope\s*\(/.test(openExtFn.slice(0, insertIdx))
  ) {
    return false;
  }

  // 3. ClaimRuntimeComputerTaskApproval must verify payload lock before returning claimed decision.
  if (!/\bVerifyDecisionPayloadLock\s*\(/.test(claimTaskFn)) return false;

  return true;
}

function peerRelayBindHostPopAndRelayBlockCheckEnforced(
  peerRelayGo,
  peerRelayCombinedGo,
  relayGo,
) {
  const bindHostFn = readGoFnBlock(peerRelayGo, "BindHost");
  const handleConnectFn = readGoFnBlock(relayGo, "handleConnect");
  if (!bindHostFn || !handleConnectFn) return false;

  // 1. BindHost (or a reachable helper) must verify private-key Proof-of-Possession, not only sha256(pub)[:16].
  const bindGraph = collectGoBodies(bindHostFn, peerRelayCombinedGo, 2).join(
    "\n",
  );
  const verifiesPop =
    /\b(?:ed25519\.Verify|verifyHostProof|verifyBindProof|verifyPoP|verifyHostSignature|VerifySignature|curve25519\.X25519|ecdh)\b/i.test(
      bindGraph,
    );
  if (!verifiesPop) return false;

  // 2. Relay handleConnect must NOT gate PeerBlockChecker solely on an optional `peerHostID != ""` header.
  const upgradeIdx = handleConnectFn.indexOf("upgrader.Upgrade(");
  if (upgradeIdx < 0) return false;
  const beforeUpgrade = handleConnectFn.slice(0, upgradeIdx);
  const optionalHeaderOnlyRe =
    /\bif\s+peerHostID\s*:=\s*strings\.ToLower\s*\(\s*strings\.TrimSpace\s*\(\s*req\.Header\.Get\s*\(\s*PeerHostHeader\s*\)\s*\)\s*\)\s*;\s*peerHostID\s*!=\s*""\s*\{/;
  if (optionalHeaderOnlyRe.test(beforeUpgrade)) {
    // Only acceptable if handleConnect also enforces PeerBlockChecker or rejects missing peerHostID outside that `if`.
    const m = optionalHeaderOnlyRe.exec(beforeUpgrade);
    const body = readBalancedBraces(beforeUpgrade, m.index + m[0].length - 1);
    const outsideIf = body
      ? beforeUpgrade.slice(0, m.index) +
        beforeUpgrade.slice(m.index + m[0].length - 1 + body.length)
      : beforeUpgrade;
    if (!/\bPeerBlockChecker\b/.test(outsideIf)) {
      return false;
    }
  }

  return /\bPeerBlockChecker\b/.test(beforeUpgrade);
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

  // 1. /public-channel-check route must NOT be exposed to arbitrary RoleMember (`session, notAuditor` without adminOnly).
  const pubRouteLine = routesFn
    .split("\n")
    .find((line) => line.includes("/public-channel-check"));
  if (pubRouteLine && !/\badminOnly\b|\brequireOrgRole\b/.test(pubRouteLine)) {
    return false;
  }

  // 2. CheckPublicChannelMessage must fail closed on RecordLeakAudit errors (no `_ =` or ignored err).
  if (/_\s*=\s*[a-z]\w*\.repo\.RecordLeakAudit\s*\(/.test(checkPublicFn)) {
    return false;
  }
  const hasRecordAudit = /\bRecordLeakAudit\s*\(/.test(checkPublicFn);
  const failsClosedOnAuditErr =
    /\bif\s+([A-Za-z_]\w*)\s*:?=\s*[a-z]\w*\.repo\.RecordLeakAudit\s*\([^;\n]*\)\s*;\s*\1\s*!=\s*nil\s*\{[\s\S]{0,120}\breturn\b/.test(
      checkPublicFn,
    ) ||
    /\b([A-Za-z_]\w*)\s*:?=\s*[a-z]\w*\.repo\.RecordLeakAudit\s*\([^)\n]*\)\s*\n\s*if\s+\1\s*!=\s*nil\s*\{[\s\S]{0,120}\breturn\b/.test(
      checkPublicFn,
    );
  if (hasRecordAudit && !failsClosedOnAuditErr) return false;

  // 3. ListKnowledge must protect unredacted `privacy_precheck_passed=false` contributions from RoleAuditor.
  const auditorRawAccessRe =
    /\bif\s+caller\.CanManage\(\)\s*\|\|\s*caller\.IsAuditor\(\)\s*\|\|/;
  const gatesPrecheckInBranch =
    /\bif\s+[^{]*(?:!c\.PrivacyPrecheckPassed|PrivacyPrecheckPassed\s*==\s*false)[^{]*\{[\s\S]{0,160}(?:\bcontinue\b|\bContentMarkdown\s*=)/.test(
      listKnowledgeFn,
    ) ||
    /\bcaller\.IsAuditor\(\)\s*&&\s*[^\n{]*\bPrivacyPrecheckPassed\b/.test(
      listKnowledgeFn,
    );
  const auditorRemovedFromUnfiltered =
    !auditorRawAccessRe.test(listKnowledgeFn) &&
    !/\bcaller\.IsAuditor\(\)/.test(listKnowledgeFn);
  return gatesPrecheckInBranch || auditorRemovedFromUnfiltered;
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
