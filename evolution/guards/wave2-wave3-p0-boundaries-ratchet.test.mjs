import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkBriefingAndLivePanelPrivilegeAndPathBoundary as checkGuard44,
  checkImApprovalPayloadLockPeerRelayAndTeamBotBoundary as checkGuard45,
} from "./wave2-wave3-p0-boundaries-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(GUARD_DIR, "wave2-wave3-p0-boundaries-ratchet.mjs");
const LIVE_BASELINE = JSON.parse(
  fs.readFileSync(path.join(GUARD_DIR, "ratchet-baselines.json"), "utf8"),
);

const ACTION_POLICY_REL = "apps/teamhub/internal/agentauth/action_policy.go";
const ALLOWLIST_REL =
  "apps/computer/local-daemon/internal/permission/allowlist.go";
const SHELL_REL = "apps/computer/local-daemon/internal/permission/shell.go";
const BRIEFING_IO_REL = "apps/teamhub-cli/src/briefing-audio-io.ts";
const LIVE_PANEL_REL = "apps/teamhub/internal/pinnedwidget/live_panel.go";
const LIVE_PANEL_HANDLERS_REL =
  "apps/teamhub/internal/app/handlers_live_panels.go";

const IM_HANDLERS_REL = "apps/teamhub/internal/app/handlers_im_channels.go";
const IM_INBOUND_REL = "apps/teamhub/internal/imchannel/inbound_lingerx.go";
const SUPERVISOR_REL = "apps/node-services/src/channels/supervisor.ts";
const REACTION_REL =
  "apps/node-services/src/channels/reaction-approval-lingerx.ts";
const PAYLOAD_LOCK_REL =
  "apps/teamhub/internal/typedcard/payload_lock_lingerx.go";
const EXT_ACCESS_REL =
  "apps/teamhub/internal/typedcard/decision_external_access.go";
const RUNTIME_PERM_REL =
  "apps/teamhub/internal/typedcard/decision_runtime_permission.go";
const PEER_RELAY_REL =
  "services/companion-cloud/internal/peerrelay/peerrelay.go";
const RELAY_REL = "services/companion-cloud/internal/relay/relay.go";
const TEAMBOT_ROUTES_REL = "apps/teamhub/internal/app/routes_team_bots.go";
const TEAMBOT_SVC_REL = "apps/teamhub/internal/teambot/service.go";

function runInWave3Sandbox(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-w3-p0-"));
  try {
    for (const [rel, text] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeCleanGuard44Fixtures(overrides = {}) {
  return {
    [ACTION_POLICY_REL]: `package agentauth
var actionPolicies = map[string]ActionPolicy{
	"briefing_context": {Tier: ActionTierA, GeneralAgentAllowed: false, TaskContextAllowed: false, ReadOnlySweepAllowed: false},
	"briefing_latest":  {Tier: ActionTierA, GeneralAgentAllowed: false, TaskContextAllowed: false, ReadOnlySweepAllowed: false},
	"briefing_audio":   {Tier: ActionTierA, GeneralAgentAllowed: false, TaskContextAllowed: false, ReadOnlySweepAllowed: false},
}
`,
    [ALLOWLIST_REL]: `package permission
var defaultTeamHubOutputFlagCommands = map[string][]string{
	"briefing transcribe": {"--input-file"},
	"briefing barge-in":   {"--utterance-file"},
}
`,
    [SHELL_REL]: `package permission
func (sp *shellPaths) teamhubStepPaths(st shellStep, cmd *TeamHubCommand) ([]string, []string, bool) {
	isPositionalInputCmd := slices.Equal(cmd.Path, []string{"briefing", "transcribe"})
	switch {
	case strings.HasSuffix(lowerFlag, "-file"):
		rel, valid := sp.resolveCurrentWorkspaceRelative(val)
		if !valid { return nil, nil, false }
		inputs = append(inputs, rel)
	}
	if isPositionalInputCmd {
		rel, valid := sp.resolveCurrentWorkspaceRelative(arg)
		if !valid { return nil, nil, false }
		inputs = append(inputs, rel)
	}
	return inputs, outputs, true
}
`,
    [BRIEFING_IO_REL]: `async function ensureSafeAudioDirectory(destDir: string): Promise<string> {
  const resolvedDir = path.resolve(destDir);
  await assertNoSymlinkAncestors(resolvedDir);
  const canonicalDir = await realpath(resolvedDir);
  if (canonicalDir !== resolvedDir) { throw new CliError("invalid_input", "symlink ancestor"); }
  return canonicalDir;
}
export async function readBriefingWavClip(clipPath: string) {
  assertNoProtectedPathSegments(clipPath, clipPath);
  await ensureSafeAudioDirectory(path.dirname(clipPath));
  const bytes = await readFile(clipPath);
  if (bytes.subarray(0, 4).toString("ascii") !== "RIFF" || bytes.subarray(8, 12).toString("ascii") !== "WAVE") {
    throw new CliError("invalid_input", "not a WAV file");
  }
  return { base64: bytes.toString("base64"), byteLength: bytes.byteLength };
}
`,
    [LIVE_PANEL_REL]: `package pinnedwidget
func validatePanelBlock(blk LivePanelBlock) (LivePanelBlock, error) {
	if (kind == ActionKindSendPrompt || kind == ActionKindInvokeSkill || kind == ActionKindRunRoutine) && safety != ActionSafetyRequiresApproval {
		safety = ActionSafetyRequiresApproval
	}
	return blk, nil
}
`,
    [LIVE_PANEL_HANDLERS_REL]: `package app
func (a *App) executeLivePanelAction(gc *gin.Context) {
	requiresApproval := act.SafetyLevel == pinnedwidget.ActionSafetyRequiresApproval ||
		act.ActionKind == pinnedwidget.ActionKindSendPrompt ||
		act.ActionKind == pinnedwidget.ActionKindInvokeSkill ||
		act.ActionKind == pinnedwidget.ActionKindRunRoutine
	if requiresApproval && !approved { return }
	msgReq := httpapi.MessageCreateRequest{
		RawMessage: promptBody,
		Segments: []httpapi.MessageSegment{{Type: httpapi.Text, Content: promptBody}},
	}
	_ = msgReq
}
`,
    ...overrides,
  };
}

function makeCleanGuard45Fixtures(overrides = {}) {
  return {
    [IM_HANDLERS_REL]: `package app
func (a *App) decideInternalIMChannelDecision(gc *gin.Context) {
	err := a.imChannels.DecideCardVerified(gc.Request.Context(), gc.Param("bindingId"), gc.Param("decisionId"), in)
	_ = err
}
`,
    [IM_INBOUND_REL]: `package imchannel
func (sv *Service) DecideCardVerified(ctx context.Context, bID, dID string, in VerifiedDecisionInput) error {
	wantUser := strings.TrimSpace(expectedRemoteUserID(binding))
	if wantUser == "" || senderID == "" || subtle.ConstantTimeCompare([]byte(wantUser), []byte(senderID)) != 1 {
		return ErrForbidden
	}
	return nil
}
`,
    [SUPERVISOR_REL]: `export class ChannelSupervisor {
  async #tryHandlePendingCardReply(runner: ActiveRunner, senderExternalId: string) {
    if (senderExternalId.trim() !== runner.ownerExternalId) {
      return { handled: false, patchPersisted: false };
    }
    const outcome = await this.#teamHub.decideCard(runner.bindingId, step.decisionId, {});
    if (outcome === "ok") {
      runner.pendingCard = undefined;
      return { handled: true, patchPersisted: true };
    }
    if (outcome === "forbidden") {
      return { handled: false, patchPersisted: false };
    }
    return { handled: true, patchPersisted: false };
  }
}
`,
    [REACTION_REL]: `export class ReactionApprovalCoordinator {
  async handleReaction(runner: ReactionRunner, reaction: IncomingReaction) {
    if (!meta.outboundExternalMessageId) {
      return { handled: false, patchPersisted: false, outcome: "rejected_target_mismatch" };
    }
    return { handled: true, patchPersisted: true, outcome: "approved" };
  }
}
`,
    [PAYLOAD_LOCK_REL]: `package typedcard
func VerifyDecisionPayloadLock(k string, vJSON, rJSON, aJSON []byte) error {
	storedDigest, _, err := extractDecisionPayloadMeta(rJSON)
	if err != nil { return ErrPayloadDigestMismatch }
	if storedDigest == "" && approvedDigest == "" { return nil }
	return nil
}
func extractDecisionPayloadMeta(rJSON []byte) (string, string, error) {
	if env.PayloadDigest != "" && !IsValidPayloadDigest(env.PayloadDigest) {
		return "", "", ErrPayloadDigestMismatch
	}
	return env.PayloadDigest, env.TriggerSource, nil
}
`,
    [EXT_ACCESS_REL]: `package typedcard
func (sv *Service) OpenExternalAccessRequest(ctx context.Context, tid, rid, aid, sid string, req ExternalAccessRequestDecision) (CreateResult, error) {
	requestJSON, _, err = sealDecisionRequestEnvelope(DecisionKindExternalAccessRequest, viewJSON, requestJSON, TriggerSourceBackground)
	if err != nil { return CreateResult{}, err }
	_ = queries.InsertDecision(ctx, insert)
	return CreateResult{}, nil
}
`,
    [RUNTIME_PERM_REL]: `package typedcard
func (sv *Service) ClaimRuntimeComputerTaskApproval(ctx context.Context, ck, bid, rid string) (string, error) {
	if err := VerifyDecisionPayloadLock(DecisionKindRuntimePermission, viewJSON, reqJSON, ansJSON); err != nil {
		return "", err
	}
	return decisionID, nil
}
`,
    [PEER_RELAY_REL]: `package peerrelay
func (sv *Service) BindHost(ctx context.Context, uid, hid, pubB64, sigB64 string) error {
	if !verifyHostProof(hid, pubB64, sigB64) { return ErrInvalidInput }
	return nil
}
`,
    [RELAY_REL]: `package relay
func (rl *Relay) handleConnect(w http.ResponseWriter, req *http.Request) {
	if rl.opts.PeerBlockChecker != nil && rl.opts.PeerBlockChecker(req.Context(), hostID, authedPeer) {
		httpx.WriteError(w, http.StatusForbidden, "PEER_REVOKED", "revoked")
		return
	}
	_, _ = rl.upgrader.Upgrade(w, req, nil)
}
`,
    [TEAMBOT_ROUTES_REL]: `package app
func (a *App) teamBotRoutes() []contractRoute {
	return []contractRoute{
		route(http.MethodPost, "/v0/tenants/:tenantId/team-bots/:botId/public-channel-check", nil, session, adminOnly, a.checkTeamBotPublicChannelMessage),
	}
}
`,
    [TEAMBOT_SVC_REL]: `package teambot
func (sv *Service) CheckPublicChannelMessage(ctx context.Context, caller CallerContext, bid string, in CheckPublicChannelInput) (PublicChannelCheckResult, error) {
	if err := sv.repo.RecordLeakAudit(ctx, evt); err != nil {
		return PublicChannelCheckResult{}, err
	}
	return res, nil
}
func (sv *Service) ListKnowledge(ctx context.Context, caller CallerContext, bid string) (KnowledgeListResult, error) {
	for _, c := range allContribs {
		if caller.IsAuditor() && !c.PrivacyPrecheckPassed { continue }
		visibleContribs = append(visibleContribs, c)
	}
	return KnowledgeListResult{Contributions: visibleContribs}, nil
}
`,
    ...overrides,
  };
}

describe("evolution/guards live Guards 44-45 (Wave 3 P0 boundaries)", () => {
  test("Guard 44: briefing-and-live-panel-privilege-and-path-boundary passes within monotonic #1488/#1489/#1485 baseline", () => {
    const res = checkGuard44(REPO_ROOT, LIVE_BASELINE);
    assert.equal(res.ok, true, res.violations.join("\n"));
    const allowed = new Set(
      LIVE_BASELINE.briefing_and_live_panel_legacy_gaps ?? [],
    );
    for (const gap of res.measured.observedGaps) {
      assert.ok(allowed.has(gap), `Unexpected Guard 44 gap: ${gap}`);
    }
  });

  test("Guard 45: im-approval-payload-lock-peerrelay-and-teambot-boundary passes within monotonic #1484/#1494/#1480/#1482 baseline", () => {
    const res = checkGuard45(REPO_ROOT, LIVE_BASELINE);
    assert.equal(res.ok, true, res.violations.join("\n"));
    const allowed = new Set(
      LIVE_BASELINE.im_approval_peerrelay_teambot_legacy_gaps ?? [],
    );
    for (const gap of res.measured.observedGaps) {
      assert.ok(allowed.has(gap), `Unexpected Guard 45 gap: ${gap}`);
    }
  });

  test("standalone CLI exits 0 with 2 checks on live repo", () => {
    const stdout = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 2);
  });
});

describe("evolution/guards synthetic Guards 44-45 regression proofs", () => {
  test("Guard 44 catches all 5 #1488/#1489/#1485 escapes and ratchets down cleanly", () => {
    runInWave3Sandbox(
      makeCleanGuard44Fixtures({
        [ACTION_POLICY_REL]: `package agentauth
var actionPolicies = map[string]ActionPolicy{
	"briefing_context": {Tier: ActionTierA},
	"briefing_latest":  {Tier: ActionTierA},
	"briefing_audio":   {Tier: ActionTierA, GeneralAgentAllowed: true},
}
`,
        [SHELL_REL]: `package permission
func (sp *shellPaths) teamhubStepPaths(st shellStep, cmd *TeamHubCommand) ([]string, []string, bool) {
	isPositionalInputCmd := slices.Equal(cmd.Path, []string{"briefing", "transcribe"})
	switch {
	case strings.HasSuffix(lowerFlag, "-file"):
		if rel, valid := sp.resolveCurrentWorkspaceRelative(val); valid { inputs = append(inputs, rel) }
	}
	if isPositionalInputCmd {
		if rel, valid := sp.resolveCurrentWorkspaceRelative(arg); valid { inputs = append(inputs, rel) }
	}
	return inputs, outputs, true
}
`,
        [BRIEFING_IO_REL]: `async function ensureSafeAudioDirectory(destDir: string): Promise<string> {
  const info = await lstat(destDir);
  if (!info.isDirectory()) { throw new CliError("invalid_input", "not dir"); }
  break;
}
export async function readBriefingWavClip(clipPath: string) {
  const bytes = await readFile(clipPath);
  return { base64: bytes.toString("base64"), byteLength: bytes.byteLength };
}
`,
        [LIVE_PANEL_HANDLERS_REL]: `package app
func (a *App) executeLivePanelAction(gc *gin.Context) {
	requiresApproval := act.SafetyLevel == pinnedwidget.ActionSafetyRequiresApproval ||
		act.ActionKind == pinnedwidget.ActionKindSendPrompt ||
		act.ActionKind == pinnedwidget.ActionKindInvokeSkill
	if requiresApproval && !approved { return }
	msgReq := httpapi.MessageCreateRequest{RawMessage: promptBody}
	_ = msgReq
}
`,
      }),
      (dir) => {
        const res = checkGuard44(dir, {
          briefing_and_live_panel_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "briefing-auth:anotherme-only-policy",
          "briefing-cli:ancestor-symlink-and-wav-header-guard",
          "briefing-daemon:no-unconditional-transcribe-or-bargein-allow",
          "live-panel:approved-prompt-segments-populated",
          "live-panel:run-routine-mandatory-approval",
        ]);
      },
    );

    runInWave3Sandbox(makeCleanGuard44Fixtures(), (dir) => {
      const res = checkGuard44(dir, {
        briefing_and_live_panel_legacy_gaps: [
          "briefing-auth:anotherme-only-policy",
          "briefing-cli:ancestor-symlink-and-wav-header-guard",
          "briefing-daemon:no-unconditional-transcribe-or-bargein-allow",
          "live-panel:approved-prompt-segments-populated",
          "live-panel:run-routine-mandatory-approval",
        ],
      });
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.deepEqual(res.measured.observedGaps, []);
      assert.equal(res.ratchetDownCandidates.length, 5);
    });
  });

  test("Guard 45 catches all 5 #1484/#1494/#1480/#1482 escapes and ratchets down cleanly", () => {
    runInWave3Sandbox(
      makeCleanGuard45Fixtures({
        [IM_HANDLERS_REL]: `package app
func (a *App) decideInternalIMChannelDecision(gc *gin.Context) {
	if senderExternalID != "" {
		err = a.imChannels.DecideCardVerified(gc.Request.Context(), gc.Param("bindingId"), gc.Param("decisionId"), in)
	} else {
		err = a.imChannels.DecideCard(gc.Request.Context(), gc.Param("bindingId"), gc.Param("decisionId"), cmd)
	}
}
`,
        [SUPERVISOR_REL]: `export class ChannelSupervisor {
  async #tryHandlePendingCardReply(runner: ActiveRunner, senderExternalId: string) {
    const outcome = await this.#teamHub.decideCard(runner.bindingId, step.decisionId, {});
    runner.pendingCard = undefined;
    if (outcome === "ok") { return { handled: true, patchPersisted: true }; }
    await this.#teamHub.reportStatus(runner.bindingId, { clear_pending_card: true });
    return { handled: true, patchPersisted: false };
  }
}
`,
        [PAYLOAD_LOCK_REL]: `package typedcard
func VerifyDecisionPayloadLock(k string, vJSON, rJSON, aJSON []byte) error {
	storedDigest, _ := extractDecisionPayloadMeta(rJSON)
	if storedDigest == "" && approvedDigest == "" { return nil }
	return nil
}
func extractDecisionPayloadMeta(rJSON []byte) (string, string) {
	if IsValidPayloadDigest(env.PayloadDigest) { payloadDigest = env.PayloadDigest }
	return payloadDigest, ""
}
`,
        [PEER_RELAY_REL]: `package peerrelay
func (sv *Service) BindHost(ctx context.Context, uid, hid, pubB64 string) error {
	if !verifyHostKeyBinding(hid, pubB64) { return ErrInvalidInput }
	return nil
}
`,
        [TEAMBOT_SVC_REL]: `package teambot
func (sv *Service) CheckPublicChannelMessage(ctx context.Context, caller CallerContext, bid string, in CheckPublicChannelInput) (PublicChannelCheckResult, error) {
	_ = sv.repo.RecordLeakAudit(ctx, evt)
	return res, nil
}
func (sv *Service) ListKnowledge(ctx context.Context, caller CallerContext, bid string) (KnowledgeListResult, error) {
	for _, c := range allContribs {
		if caller.CanManage() || caller.IsAuditor() || c.Status == ContributionStatusApproved {
			visibleContribs = append(visibleContribs, c)
		}
	}
	return KnowledgeListResult{Contributions: visibleContribs}, nil
}
`,
      }),
      (dir) => {
        const res = checkGuard45(dir, {
          im_approval_peerrelay_teambot_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "im-approval:always-verified-non-empty-sender",
          "im-approval:supervisor-owner-check-and-no-403-wipe",
          "peerrelay:bind-host-pop-and-connect-block-check",
          "teambot:public-channel-check-privilege-and-audit-fail-closed",
          "typedcard:payload-lock-fail-closed-and-task-claim",
        ]);
      },
    );

    runInWave3Sandbox(makeCleanGuard45Fixtures(), (dir) => {
      const res = checkGuard45(dir, {
        im_approval_peerrelay_teambot_legacy_gaps: [
          "im-approval:always-verified-non-empty-sender",
          "im-approval:supervisor-owner-check-and-no-403-wipe",
          "peerrelay:bind-host-pop-and-connect-block-check",
          "teambot:public-channel-check-privilege-and-audit-fail-closed",
          "typedcard:payload-lock-fail-closed-and-task-claim",
        ],
      });
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.deepEqual(res.measured.observedGaps, []);
      assert.equal(res.ratchetDownCandidates.length, 5);
    });
  });

  test("Guard 44 (#1523) catches all 5 adversarial bypass mutations (ExternalNonOwnerAllowed, readOnlyLocalTools, isDirectory break, error-string WAVE, negated RunRoutine & nil Segments)", () => {
    runInWave3Sandbox(
      makeCleanGuard44Fixtures({
        [ACTION_POLICY_REL]: `package agentauth
var actionPolicies = map[string]ActionPolicy{
	"briefing_context": {Tier: ActionTierA, ExternalNonOwnerAllowed: true},
	"briefing_latest":  {Tier: ActionTierA},
	"briefing_audio":   {Tier: ActionTierA},
}
`,
        [ALLOWLIST_REL]: `package permission
var readOnlyLocalTools = map[string]bool{
	"briefing transcribe": true,
	"briefing barge-in":   true,
}
var defaultTeamHubOutputFlagCommands = map[string][]string{
	"briefing audio": {"-o", "--output"},
}
func defaultTeamHubJudgeFlags(p []string) []string {
	return defaultTeamHubOutputFlagCommands[strings.Join(p, " ")]
}
`,
        [BRIEFING_IO_REL]: `async function ensureSafeAudioDirectory(destDir: string): Promise<string> {
  let cursor = path.resolve(destDir);
  while (true) {
    const info = await lstat(cursor);
    if (info.isDirectory()) { break; }
    cursor = path.dirname(cursor);
  }
  return cursor;
}
export async function readBriefingWavClip(clipPath: string) {
  assertNoProtectedPathSegments(clipPath, clipPath);
  await ensureSafeAudioDirectory(path.dirname(clipPath));
  const bytes = await readFile(clipPath);
  if (bytes.byteLength !== 44) { throw new CliError("invalid_input", "expected RIFF/WAVE"); }
  return { base64: bytes.toString("base64"), byteLength: bytes.byteLength };
}
`,
        [LIVE_PANEL_REL]: `package pinnedwidget
func validatePanelBlock(blk LivePanelBlock) (LivePanelBlock, error) {
	if !(kind == ActionKindRunRoutine) && safety != ActionSafetyRequiresApproval {
		safety = ActionSafetyRequiresApproval
	}
	return blk, nil
}
`,
        [LIVE_PANEL_HANDLERS_REL]: `package app
func (a *App) executeLivePanelAction(gc *gin.Context) {
	requiresApproval := !(act.ActionKind == pinnedwidget.ActionKindRunRoutine)
	if requiresApproval && !approved { return }
	msgReq := httpapi.MessageCreateRequest{
		RawMessage: promptBody,
		Segments: nil,
	}
	_ = msgReq
}
`,
      }),
      (dir) => {
        const res = checkGuard44(dir, {
          briefing_and_live_panel_legacy_gaps: [
            "briefing-auth:anotherme-only-policy",
            "briefing-cli:ancestor-symlink-and-wav-header-guard",
            "briefing-daemon:no-unconditional-transcribe-or-bargein-allow",
            "live-panel:approved-prompt-segments-populated",
            "live-panel:run-routine-mandatory-approval",
          ],
        });
        assert.deepEqual(res.measured.observedGaps, [
          "briefing-auth:anotherme-only-policy",
          "briefing-cli:ancestor-symlink-and-wav-header-guard",
          "briefing-daemon:no-unconditional-transcribe-or-bargein-allow",
          "live-panel:approved-prompt-segments-populated",
          "live-panel:run-routine-mandatory-approval",
        ]);
        assert.deepEqual(res.ratchetDownCandidates, []);
      },
    );
  });

  test("Guard 45 (#1523) catches all 5 adversarial bypass mutations (weakened if sender, pre-decide wipe, swapped digest/ignored verify, split peerHostID/dead Verify, RoleMember/deleted RecordLeakAudit/RoleAuditor)", () => {
    runInWave3Sandbox(
      makeCleanGuard45Fixtures({
        [IM_INBOUND_REL]: `package imchannel
func (sv *Service) DecideCardVerified(ctx context.Context, bID, dID string, in VerifiedDecisionInput) error {
	if sender != "" {
		wantUser := strings.TrimSpace(expectedRemoteUserID(binding))
		if wantUser == "" || subtle.ConstantTimeCompare([]byte(wantUser), []byte(sender)) != 1 { return ErrForbidden }
	}
	return nil
}
`,
        [SUPERVISOR_REL]: `export class ChannelSupervisor {
  async #tryHandlePendingCardReply(runner: ActiveRunner, senderExternalId: string) {
    if (senderExternalId.trim() !== runner.ownerExternalId) { return { handled: false, patchPersisted: false }; }
    runner.pendingCard = undefined;
    const outcome = await this.#teamHub.decideCard(runner.bindingId, step.decisionId, {});
    if (outcome === "ok") { return { handled: true, patchPersisted: true }; }
    if (outcome === "forbidden") { return { handled: false, patchPersisted: false }; }
    return { handled: true, patchPersisted: false };
  }
}
`,
        [PAYLOAD_LOCK_REL]: `package typedcard
func VerifyDecisionPayloadLock(k string, vJSON, rJSON, aJSON []byte) error {
	storedDigest, _ := extractDecisionPayloadMeta(rJSON)
	if approvedDigest == "" && storedDigest == "" { return nil }
	return nil
}
func extractDecisionPayloadMeta(rJSON []byte) (string, string) {
	if IsValidPayloadDigest(env.PayloadDigest) { payloadDigest = env.PayloadDigest }
	return payloadDigest, ""
}
`,
        [RUNTIME_PERM_REL]: `package typedcard
func (sv *Service) ClaimRuntimeComputerTaskApproval(ctx context.Context, ck, bid, rid string) (string, error) {
	_ = VerifyDecisionPayloadLock(DecisionKindRuntimePermission, viewJSON, reqJSON, ansJSON)
	return decisionID, nil
}
`,
        [PEER_RELAY_REL]: `package peerrelay
func (sv *Service) BindHost(ctx context.Context, uid, hid, pubB64 string) error {
	_ = ed25519.Verify
	if !verifyHostKeyBinding(hid, pubB64) { return ErrInvalidInput }
	return nil
}
`,
        [RELAY_REL]: `package relay
func (rl *Relay) handleConnect(w http.ResponseWriter, req *http.Request) {
	peerHostID := strings.ToLower(strings.TrimSpace(req.Header.Get(PeerHostHeader)))
	if peerHostID != "" {
		if rl.opts.PeerBlockChecker != nil && rl.opts.PeerBlockChecker(req.Context(), hostID, peerHostID) {
			httpx.WriteError(w, http.StatusForbidden, "PEER_REVOKED", "revoked")
			return
		}
	}
	_, _ = rl.upgrader.Upgrade(w, req, nil)
}
`,
        [TEAMBOT_ROUTES_REL]: `package app
func (a *App) teamBotRoutes() []contractRoute {
	return []contractRoute{
		route(http.MethodPost, "/v0/tenants/:tenantId/team-bots/:botId/public-channel-check", nil, session, a.requireOrgRole(ent.RoleMember), a.checkTeamBotPublicChannelMessage),
	}
}
`,
        [TEAMBOT_SVC_REL]: `package teambot
func (sv *Service) CheckPublicChannelMessage(ctx context.Context, caller CallerContext, bid string, in CheckPublicChannelInput) (PublicChannelCheckResult, error) {
	return res, nil
}
func (sv *Service) ListKnowledge(ctx context.Context, caller CallerContext, bid string) (KnowledgeListResult, error) {
	for _, c := range allContribs {
		if caller.CanManage() || caller.Role == RoleAuditor || c.Status == ContributionStatusApproved {
			visibleContribs = append(visibleContribs, c)
		}
	}
	return KnowledgeListResult{Contributions: visibleContribs}, nil
}
`,
      }),
      (dir) => {
        const res = checkGuard45(dir, {
          im_approval_peerrelay_teambot_legacy_gaps: [
            "im-approval:always-verified-non-empty-sender",
            "im-approval:supervisor-owner-check-and-no-403-wipe",
            "peerrelay:bind-host-pop-and-connect-block-check",
            "teambot:public-channel-check-privilege-and-audit-fail-closed",
            "typedcard:payload-lock-fail-closed-and-task-claim",
          ],
        });
        assert.deepEqual(res.measured.observedGaps, [
          "im-approval:always-verified-non-empty-sender",
          "im-approval:supervisor-owner-check-and-no-403-wipe",
          "peerrelay:bind-host-pop-and-connect-block-check",
          "teambot:public-channel-check-privilege-and-audit-fail-closed",
          "typedcard:payload-lock-fail-closed-and-task-claim",
        ]);
        assert.deepEqual(res.ratchetDownCandidates, []);
      },
    );
  });

  test("Guard 45 (#1598) verifies delegated supervisor -> pending-card-reply.ts owner enforcement & 403 preservation", () => {
    const PENDING_REPLY_REL =
      "apps/node-services/src/channels/pending-card-reply.ts";
    const delegatedSupervisor = `export class ChannelSupervisor {
  async #tryHandlePendingCardReply(runner: any, senderExternalId: string) {
    return await handlePendingCardReply(runner, { enforceOwnerMatch: true }, senderExternalId);
  }
}
`;
    const hardenedPendingReply = `export async function handlePendingCardReply(runner: any, ctx: any, senderExternalId: string) {
  const ownerId = runner.ownerExternalId?.trim() ?? "";
  const senderId = senderExternalId.trim();
  if (!ownerId || !senderId || !constantTimeStringEqual(ownerId, senderId)) {
    return { handled: true, patchPersisted: false, outcomeKind: "invalid" };
  }
  const outcome = await ctx.teamHub.decideCard(runner.bindingId, "dec_1", {});
  if (outcome === "forbidden") {
    return { handled: true, patchPersisted: false, outcomeKind: "invalid" };
  }
  runner.pendingCard = undefined;
  return { handled: true, patchPersisted: true };
}
`;
    const hardenedReaction = `export class ChannelReactionApprovalHook {
  async handleReaction(runner: any, reaction: any) {
    if (trackedOutboundIds.length === 0) {
      return { handled: false, patchPersisted: false, outcome: "rejected_target_mismatch" };
    }
    const submitOutcome = await this.#teamHub.decideCard(runner.bindingId, "dec_1", {});
    if (submitOutcome === "forbidden") {
      return { handled: true, patchPersisted: false, outcome: "forbidden" };
    }
    runner.pendingCard = undefined;
    return { handled: true, patchPersisted: true, outcome: "approved" };
  }
}
`;
    // Passing delegated architecture
    runInWave3Sandbox(
      makeCleanGuard45Fixtures({
        [SUPERVISOR_REL]: delegatedSupervisor,
        [PENDING_REPLY_REL]: hardenedPendingReply,
        [REACTION_REL]: hardenedReaction,
      }),
      (dir) => {
        const res = checkGuard45(dir, {
          im_approval_peerrelay_teambot_legacy_gaps: [],
        });
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.deepEqual(res.measured.observedGaps, []);
      },
    );

    // Dropping enforceOwnerMatch: true must fail
    runInWave3Sandbox(
      makeCleanGuard45Fixtures({
        [SUPERVISOR_REL]: delegatedSupervisor.replace(
          "enforceOwnerMatch: true",
          "enforceOwnerMatch: false",
        ),
        [PENDING_REPLY_REL]: hardenedPendingReply,
        [REACTION_REL]: hardenedReaction,
      }),
      (dir) => {
        const res = checkGuard45(dir, {
          im_approval_peerrelay_teambot_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "im-approval:supervisor-owner-check-and-no-403-wipe",
        ]);
      },
    );

    // Wiping runner.pendingCard BEFORE `if (submitOutcome === "forbidden")` in reaction hook must fail
    runInWave3Sandbox(
      makeCleanGuard45Fixtures({
        [SUPERVISOR_REL]: delegatedSupervisor,
        [PENDING_REPLY_REL]: hardenedPendingReply,
        [REACTION_REL]: hardenedReaction.replace(
          'if (submitOutcome === "forbidden") {\n      return { handled: true, patchPersisted: false, outcome: "forbidden" };\n    }\n    runner.pendingCard = undefined;',
          'runner.pendingCard = undefined;\n    if (submitOutcome === "forbidden") {\n      return { handled: true, patchPersisted: false, outcome: "forbidden" };\n    }',
        ),
      }),
      (dir) => {
        const res = checkGuard45(dir, {
          im_approval_peerrelay_teambot_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "im-approval:supervisor-owner-check-and-no-403-wipe",
        ]);
      },
    );
  });
});
