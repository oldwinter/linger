import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkDaemonGitCwdCliSymlinkAndMobileVoiceBiometricBoundary,
  checkTeamHubExternalNonOwnerAndEnterpriseGlobalRbac,
} from "./wave2-taint-rbac-confinement-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(
  GUARD_DIR,
  "wave2-taint-rbac-confinement-ratchet.mjs",
);
const ANDROID_CORE_DIR =
  "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core";
const LIVE_BASELINE = JSON.parse(
  fs.readFileSync(path.join(GUARD_DIR, "ratchet-baselines.json"), "utf8"),
);

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-w2-taint-confine-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeGuard37Fixtures(overrides = {}) {
  return {
    "apps/teamhub/internal/app/handlers_agent_messages.go": `package app
func (a *App) agentHistoryReader(ctx *gin.Context, act string) (agentmessages.Reader, bool) {
	p, ok := a.authorizeAgentAction(ctx, act)
	return agentmessages.Reader{TenantID: p.TenantID, ActorID: p.AgentActorID}, ok
}
func (a *App) searchAgentHistoryMessages(ctx *gin.Context) { _, _ = a.agentHistoryReader(ctx, "search_messages") }
func (a *App) readAgentHistoryMessages(ctx *gin.Context) { _, _ = a.agentHistoryReader(ctx, "read_messages") }
`,
    "apps/teamhub/internal/app/contract_server_agent_cli_skill_publish.go": `package app
func (a *App) publishAgentSkillPackage(ctx *gin.Context) {
	_, ok := a.authorizeAgentAction(ctx, "publish_skill_package")
	if !ok { return }
}
`,
    "apps/teamhub/internal/agentauth/action_policy.go": `package agentauth
var ActionPolicyTable = map[string]ActionPolicy{
	"list_webhooks": { ExternalNonOwnerAllowed: false },
	"get_webhook": { ExternalNonOwnerAllowed: false },
	"list_webhook_deliveries": { ExternalNonOwnerAllowed: false },
}
`,
    "apps/teamhub/internal/agentauth/run_policy.go": `package agentauth
func enforceStage1LegacyRunBinding(c context.Context, db pgx.Tx, au *Authorization, act string, pol ActionPolicy) error {
	if !policyStage1SensitiveWrite(c, act, pol) {
		if !matched && !pol.ExternalNonOwnerAllowed {
			if au.Target.Kind == "" {
				return checkLegacyActiveRestrictedRun(c, db, au)
			}
			return applyActiveRestrictedRunForTarget(c, db, au)
		}
		return nil
	}
	return nil
}
`,
    "apps/teamhub/internal/app/feature_enterprise.go": `package app
func (a *App) enforceEnterprisePublicRouteAccess(c *gin.Context, user principal) bool {
	if user.OrgRole == ent.RoleMember && !isReadOnly {
		if isTenantAdminMutationPath(path) { return false }
	}
	return true
}
func isTenantAdminMutationPath(path string) bool {
	if strings.HasPrefix(path, "/v0/mobile/relays") ||
		path == "/v0/local/runtime-modules" ||
		path == "/v0/local/airgap" {
		return true
	}
	trimmed, ok := strings.CutPrefix(path, "/v0/tenants/")
	if !ok { return false }
	_, rest, ok := strings.Cut(trimmed, "/")
	if !ok { return false }
	return strings.HasPrefix("/"+rest, "/webhooks")
}
`,
    "apps/teamhub/internal/app/routes_public.go": `package app
func (a *App) publicRoutes() []contractRoute {
	return []contractRoute{
		route(http.MethodPut, "/v0/local/airgap", nil, localCtrl, a.setLocalAirgapStatus),
		route(http.MethodPut, "/v0/local/runtime-modules", nil, localCtrl, a.setLocalRuntimeModules),
		route(http.MethodPost, "/v0/mobile/relays", nil, sess, a.createMobileRelayNode),
		route(http.MethodPatch, "/v0/mobile/relays", nil, sess, a.updateMobileRelays),
	}
}
`,
    ...overrides,
  };
}

function makeGuard38Fixtures(overrides = {}) {
  return {
    "apps/computer/local-daemon/internal/permission/read_only_sweep.go": `package permission
func validateAndParseReadOnlyGitInWorkspace(argv []string, ws string) (ReadOnlyGitInvocation, bool, string) {
	switch {
	case flag == "-C":
		if isGitExternalPathOperand(argv[idx+1], ws) { return ReadOnlyGitInvocation{}, false, "ext" }
		idx += 2
	default:
		return ReadOnlyGitInvocation{}, false, "bad"
	}
	return ReadOnlyGitInvocation{}, true, ""
}
`,
    "apps/teamhub-cli/src/document-image-commands.ts": `async function saveAsset(ctx: CommandExecutionContext, output: string): Promise<void> {
  const canonicalParent = await realpath(path.dirname(output));
  const canonicalOut = path.join(canonicalParent, path.basename(output));
  if (canonicalOut.split(/[\\\\/]/u).some(isExcludedPublicationEntry)) throw new Error("blocked");
  await writeFile(output, bytes, { flag: "wx" });
}
`,
    [`${ANDROID_CORE_DIR}/VoicePackInstallReceiver.kt`]: `package dev.oldwinter.lingerx.core
class VoicePackInstallReceiver {
  companion object {
    fun consumeResumeRoomId(intent: Intent?): String? {
      if (!PushBridgeHost.hasValidInternalTapNonce(intent)) return null
      return intent?.getStringExtra(EXTRA_RESUME_VOICE_ROOM_ID)
    }
    private fun buildResumeActivityIntent(ctx: Context, roomId: String): Intent =
      Intent(ctx, PushNotificationTrampolineActivity::class.java)
  }
}
`,
    [`${ANDROID_CORE_DIR}/LingerAppViewModel.kt`]: `package dev.oldwinter.lingerx.core
class LingerAppViewModel {
  fun openVoice(roomId: String) {
    if (_uiState.value.core.biometricLocked) return
  }
  fun handleVoicePackResume(roomId: String? = null) {
    if (_uiState.value.core.biometricLocked) return
  }
}
`,
    "mobile/corebridge/bridge.go": `package corebridge
func (r *Runtime) dispatch(action string) (any, string, error) {
	switch action {
	case "voice.prepareSession":
		if r.store.IsBiometricLocked() { return nil, "BIOMETRIC_LOCKED", nil }
		if r.hasDemo() { return nil, "", nil }
		_, _ = client.CreateVoiceSession(ctx, p.RoomID, "live")
		return nil, "", nil
	case "voice.refreshToken":
		return nil, "", nil
	}
	return nil, "", nil
}
`,
    ...overrides,
  };
}

describe("evolution/guards live Guards 37-38 (ExternalNonOwner, global RBAC, git -C, CLI symlink, voice biometric)", () => {
  test("Guard 37: teamhub-external-non-owner-and-enterprise-global-rbac passes within monotonic #1369/#1370/#1371/#1375 baseline", () => {
    const res = checkTeamHubExternalNonOwnerAndEnterpriseGlobalRbac(
      REPO_ROOT,
      LIVE_BASELINE,
    );
    assert.equal(res.ok, true, res.violations.join("\n"));
    const allowed = new Set(
      LIVE_BASELINE.teamhub_taint_and_global_rbac_legacy_gaps ?? [],
    );
    for (const gap of res.measured.observedGaps) {
      assert.ok(allowed.has(gap), `Unexpected Guard 37 gap: ${gap}`);
    }
  });

  test("Guard 38: daemon-git-cwd-cli-symlink-and-mobile-voice-biometric passes within monotonic #1372/#1380/#1379 baseline", () => {
    const res = checkDaemonGitCwdCliSymlinkAndMobileVoiceBiometricBoundary(
      REPO_ROOT,
      LIVE_BASELINE,
    );
    assert.equal(res.ok, true, res.violations.join("\n"));
    const allowed = new Set(
      LIVE_BASELINE.daemon_cli_mobile_confinement_legacy_gaps ?? [],
    );
    for (const gap of res.measured.observedGaps) {
      assert.ok(allowed.has(gap), `Unexpected Guard 38 gap: ${gap}`);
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

describe("evolution/guards synthetic Guards 37-38 regression proofs", () => {
  test("Guard 37 catches all 8 #1369/#1370/#1371/#1375 bypasses (including dead post-CutPrefix rest checks) and ratchets down cleanly", () => {
    withTempRepo(
      makeGuard37Fixtures({
        "apps/teamhub/internal/app/handlers_agent_messages.go": `package app
func (a *App) agentHistoryReader(ctx *gin.Context) (agentmessages.Reader, bool) {
	p, ok := a.authenticatePublicAgentFile(ctx)
	return agentmessages.Reader{TenantID: p.TenantID}, ok
}
func (a *App) searchAgentHistoryMessages(ctx *gin.Context) { _, _ = a.agentHistoryReader(ctx) }
func (a *App) readAgentHistoryMessages(ctx *gin.Context) { _, _ = a.agentHistoryReader(ctx) }
`,
        "apps/teamhub/internal/app/contract_server_agent_cli_skill_publish.go": `package app
func (a *App) publishAgentSkillPackage(ctx *gin.Context) { _, _ = a.authenticatePublicAgentFile(ctx) }
`,
        "apps/teamhub/internal/agentauth/action_policy.go": `package agentauth
var ActionPolicyTable = map[string]ActionPolicy{
	"list_webhooks": { ExternalNonOwnerAllowed: true },
	"get_webhook": { ExternalNonOwnerAllowed: true },
	"list_webhook_deliveries": { ExternalNonOwnerAllowed: true },
}
`,
        "apps/teamhub/internal/agentauth/run_policy.go": `package agentauth
func enforceStage1LegacyRunBinding(c context.Context, db pgx.Tx, au *Authorization, act string, pol ActionPolicy) error {
	if !policyStage1SensitiveWrite(c, act, pol) {
		if !matched && !pol.ExternalNonOwnerAllowed && au.Target.Kind != "" {
			return applyActiveRestrictedRunForTarget(c, db, au)
		}
		return nil
	}
	return nil
}
`,
        "apps/teamhub/internal/app/feature_enterprise.go": `package app
func (a *App) enforceEnterprisePublicRouteAccess(c *gin.Context, user principal) bool {
	if user.OrgRole == ent.RoleMember && !isReadOnly {
		if isTenantAdminMutationPath(path) { return false }
	}
	return true
}
func isTenantAdminMutationPath(path string) bool {
	trimmed, ok := strings.CutPrefix(path, "/v0/tenants/")
	if !ok { return false }
	_, rest, ok := strings.Cut(trimmed, "/")
	if !ok { return false }
	rest = "/" + rest
	return strings.HasPrefix(rest, "/v0/mobile/relays") || rest == "/v0/local/runtime-modules"
}
`,
      }),
      (dir) => {
        const res = checkTeamHubExternalNonOwnerAndEnterpriseGlobalRbac(dir, {
          teamhub_taint_and_global_rbac_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.equal(
          res.measured.observedGaps.length,
          9,
          res.measured.observedGaps.join(", "),
        );
        assert.ok(
          res.measured.observedGaps.includes(
            "enterprise-rbac:local-airgap-write",
          ),
        );
      },
    );

    // #1442 adversarial mutations against Guard 37 (dead helper, no-op else, return-false branch).
    withTempRepo(
      makeGuard37Fixtures({
        "apps/teamhub/internal/app/handlers_agent_messages.go": `package app
func (a *App) agentHistoryReader(ctx *gin.Context) (agentmessages.Reader, bool) {
	if p.ExternalNonOwner { return agentmessages.Reader{}, false }
	return agentmessages.Reader{}, true
}
func (a *App) searchAgentHistoryMessages(ctx *gin.Context) { _, _ = a.authenticatePublicAgentFile(ctx) }
func (a *App) readAgentHistoryMessages(ctx *gin.Context) { _, _ = a.authenticatePublicAgentFile(ctx) }
`,
        "apps/teamhub/internal/agentauth/run_policy.go": `package agentauth
func enforceStage1LegacyRunBinding(c context.Context, db pgx.Tx, au *Authorization, act string, pol ActionPolicy) error {
	if !policyStage1SensitiveWrite(c, act, pol) {
		if !matched && !pol.ExternalNonOwnerAllowed && au.Target.Kind != "" {
			return applyActiveRestrictedRunForTarget(c, db, au)
		}
		if false {
		} else {
			return nil
		}
	}
	return nil
}
`,
        "apps/teamhub/internal/app/feature_enterprise.go": `package app
func isTenantAdminMutationPath(path string) bool {
	if strings.HasPrefix(path, "/v0/mobile/relays") || path == "/v0/local/airgap" {
		return false
	}
	if path == "/v0/local/runtime-modules" {
		return true
	}
	return false
}
`,
      }),
      (dir) => {
        const res = checkTeamHubExternalNonOwnerAndEnterpriseGlobalRbac(dir, {
          teamhub_taint_and_global_rbac_legacy_gaps: [
            "agent-messages:external-non-owner-guard",
            "agentauth:legacy-header-omission-non-stage1-taint",
            "enterprise-rbac:local-airgap-write",
            "enterprise-rbac:mobile-relays-global-write",
          ],
        });
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.deepEqual(res.measured.observedGaps, [
          "agent-messages:external-non-owner-guard",
          "agentauth:legacy-header-omission-non-stage1-taint",
          "enterprise-rbac:local-airgap-write",
          "enterprise-rbac:mobile-relays-global-write",
        ]);
        assert.deepEqual(res.ratchetDownCandidates, []);
      },
    );

    // #1471 adversarial mutations against Guard 37: empty/inverted `if !p.ExternalNonOwner {}`
    // and inverted nesting `if pol.ExternalNonOwnerAllowed { if au.Target.Kind == "" { return ErrForbidden } }`.
    withTempRepo(
      makeGuard37Fixtures({
        "apps/teamhub/internal/app/handlers_agent_messages.go": `package app
func (a *App) agentHistoryReader(ctx *gin.Context) (agentmessages.Reader, bool) {
	if !p.ExternalNonOwner {}
	return agentmessages.Reader{}, true
}
func (a *App) searchAgentHistoryMessages(ctx *gin.Context) { _, _ = a.agentHistoryReader(ctx) }
func (a *App) readAgentHistoryMessages(ctx *gin.Context) { _, _ = a.agentHistoryReader(ctx) }
`,
        "apps/teamhub/internal/agentauth/run_policy.go": `package agentauth
func enforceStage1LegacyRunBinding(c context.Context, db pgx.Tx, au *Authorization, act string, pol ActionPolicy) error {
	if !policyStage1SensitiveWrite(c, act, pol) {
		if pol.ExternalNonOwnerAllowed {
			if au.Target.Kind == "" { return ErrForbidden }
		}
		if !matched && !pol.ExternalNonOwnerAllowed && au.Target.Kind != "" {
			return applyActiveRestrictedRunForTarget(c, db, au)
		}
		return nil
	}
	return nil
}
`,
      }),
      (dir) => {
        const res = checkTeamHubExternalNonOwnerAndEnterpriseGlobalRbac(dir, {
          teamhub_taint_and_global_rbac_legacy_gaps: [
            "agent-messages:external-non-owner-guard",
            "agentauth:legacy-header-omission-non-stage1-taint",
          ],
        });
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.deepEqual(res.measured.observedGaps, [
          "agent-messages:external-non-owner-guard",
          "agentauth:legacy-header-omission-non-stage1-taint",
        ]);
        assert.deepEqual(res.ratchetDownCandidates, []);
      },
    );

    withTempRepo(makeGuard37Fixtures(), (dir) => {
      const res = checkTeamHubExternalNonOwnerAndEnterpriseGlobalRbac(dir, {
        teamhub_taint_and_global_rbac_legacy_gaps: [
          "action-policy:get_webhook",
          "action-policy:list_webhook_deliveries",
          "action-policy:list_webhooks",
          "agent-messages:external-non-owner-guard",
          "agent-skills:publish-external-non-owner-guard",
          "agentauth:legacy-header-omission-non-stage1-taint",
          "enterprise-rbac:local-airgap-write",
          "enterprise-rbac:local-runtime-modules-write",
          "enterprise-rbac:mobile-relays-global-write",
        ],
      });
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.deepEqual(res.measured.observedGaps, []);
      assert.equal(res.ratchetDownCandidates.length, 9);
    });
  });

  test("Guard 38 catches all 5 #1372/#1380/#1379 bypasses (including post-writeFile realpath & post-demo lock) and ratchets down cleanly", () => {
    withTempRepo(
      makeGuard38Fixtures({
        "apps/computer/local-daemon/internal/permission/read_only_sweep.go": `package permission
func validateAndParseReadOnlyGitInWorkspace(argv []string, ws string) (ReadOnlyGitInvocation, bool, string) {
	switch {
	case flag == "-C":
		if isSweepProtectedPath(argv[idx+1], ws) { return ReadOnlyGitInvocation{}, false, "prot" }
		idx += 2
	default:
		return ReadOnlyGitInvocation{}, false, "bad"
	}
	return ReadOnlyGitInvocation{}, true, ""
}
`,
        "apps/teamhub-cli/src/document-image-commands.ts": `async function saveAsset(ctx: CommandExecutionContext, output: string): Promise<void> {
  if (path.resolve(output).split(/[\\\\/]/u).some(isExcludedPublicationEntry)) throw new Error("blocked");
  await writeFile(output, bytes, { flag: "wx" });
  const tooLate = await realpath(path.dirname(output));
  void tooLate;
}
`,
        [`${ANDROID_CORE_DIR}/VoicePackInstallReceiver.kt`]: `package dev.oldwinter.lingerx.core
class VoicePackInstallReceiver {
  companion object {
    fun consumeResumeRoomId(intent: Intent?): String? = intent?.getStringExtra(EXTRA_RESUME_VOICE_ROOM_ID)
    private fun buildResumeActivityIntent(ctx: Context, roomId: String): Intent = Intent(ctx, MainActivity::class.java)
  }
}
`,
        [`${ANDROID_CORE_DIR}/LingerAppViewModel.kt`]: `package dev.oldwinter.lingerx.core
class LingerAppViewModel {
  fun openVoice(roomId: String) {}
  fun handleVoicePackResume(roomId: String? = null) {}
}
`,
        "mobile/corebridge/bridge.go": `package corebridge
func (r *Runtime) dispatch(action string) (any, string, error) {
	switch action {
	case "voice.prepareSession":
		if r.hasDemo() { return nil, "", nil }
		if r.store.IsBiometricLocked() { return nil, "BIOMETRIC_LOCKED", nil }
		return nil, "", nil
	case "voice.refreshToken":
		return nil, "", nil
	}
	return nil, "", nil
}
`,
      }),
      (dir) => {
        const res = checkDaemonGitCwdCliSymlinkAndMobileVoiceBiometricBoundary(
          dir,
          { daemon_cli_mobile_confinement_legacy_gaps: [] },
        );
        assert.equal(res.ok, false);
        assert.equal(
          res.measured.observedGaps.length,
          5,
          res.measured.observedGaps.join(", "),
        );
      },
    );

    // #1442 adversarial mutations against Guard 38 (compound -C case, unrelated realpath(cwd),
    // renamed consumeResumeRoomId, unused val _ignored = biometricLocked).
    withTempRepo(
      makeGuard38Fixtures({
        "apps/computer/local-daemon/internal/permission/read_only_sweep.go": `package permission
func validateAndParseReadOnlyGitInWorkspace(argv []string, ws string) (ReadOnlyGitInvocation, bool, string) {
	switch {
	case flag == "-C" || flag == "--cwd":
		idx += 2
	default:
		return ReadOnlyGitInvocation{}, false, "bad"
	}
	return ReadOnlyGitInvocation{}, true, ""
}
`,
        "apps/teamhub-cli/src/document-image-commands.ts": `async function saveAsset(ctx: CommandExecutionContext, output: string): Promise<void> {
  const _cwd = await realpath(process.cwd());
  void _cwd;
  if (path.resolve(output).split(/[\\\\/]/u).some(isExcludedPublicationEntry)) throw new Error("blocked");
  await writeFile(output, bytes, { flag: "wx" });
}
`,
        [`${ANDROID_CORE_DIR}/VoicePackInstallReceiver.kt`]: `package dev.oldwinter.lingerx.core
class VoicePackInstallReceiver {
  companion object {
    fun readResumeRoomId(intent: Intent?): String? = intent?.getStringExtra(EXTRA_RESUME_VOICE_ROOM_ID)
    private fun buildResumeActivityIntent(ctx: Context, roomId: String): Intent =
      Intent(ctx, PushNotificationTrampolineActivity::class.java)
  }
}
`,
        [`${ANDROID_CORE_DIR}/LingerAppViewModel.kt`]: `package dev.oldwinter.lingerx.core
class LingerAppViewModel {
  fun openVoice(roomId: String) { val _ignored = _uiState.value.core.biometricLocked }
  fun handleVoicePackResume(roomId: String? = null) { val _ignored = _uiState.value.core.biometricLocked }
}
`,
      }),
      (dir) => {
        const res = checkDaemonGitCwdCliSymlinkAndMobileVoiceBiometricBoundary(
          dir,
          {
            daemon_cli_mobile_confinement_legacy_gaps: [
              "daemon-permission:git-dash-c-workspace-confinement",
              "mobile-android:voice-biometric-lock-guard",
              "mobile-android:voice-pack-resume-intent-auth",
              "teamhub-cli:save-asset-realpath-symlink-guard",
            ],
          },
        );
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.deepEqual(res.measured.observedGaps, [
          "daemon-permission:git-dash-c-workspace-confinement",
          "mobile-android:voice-biometric-lock-guard",
          "mobile-android:voice-pack-resume-intent-auth",
          "teamhub-cli:save-asset-realpath-symlink-guard",
        ]);
        assert.deepEqual(res.ratchetDownCandidates, []);
      },
    );

    // #1471 adversarial mutations against Guard 38: renamed reader with sibling builder carrying
    // EXTRA_INTERNAL_TAP_NONCE, and inverted `biometricLocked == false` condition.
    withTempRepo(
      makeGuard38Fixtures({
        [`${ANDROID_CORE_DIR}/VoicePackInstallReceiver.kt`]: `package dev.oldwinter.lingerx.core
class VoicePackInstallReceiver {
  companion object {
    fun readResumeRoomId(intent: Intent?): String? = intent?.getStringExtra(EXTRA_RESUME_VOICE_ROOM_ID)
    private fun buildResumeActivityIntent(ctx: Context, roomId: String): Intent {
      val i = Intent(ctx, PushNotificationTrampolineActivity::class.java)
      i.putExtra(EXTRA_INTERNAL_TAP_NONCE, "nonce")
      return i
    }
  }
}
`,
        [`${ANDROID_CORE_DIR}/LingerAppViewModel.kt`]: `package dev.oldwinter.lingerx.core
class LingerAppViewModel {
  fun openVoice(roomId: String) { if (_uiState.value.core.biometricLocked == false) return }
  fun handleVoicePackResume(roomId: String? = null) { if (_uiState.value.core.biometricLocked == false) return }
}
`,
      }),
      (dir) => {
        const res = checkDaemonGitCwdCliSymlinkAndMobileVoiceBiometricBoundary(
          dir,
          {
            daemon_cli_mobile_confinement_legacy_gaps: [
              "mobile-android:voice-biometric-lock-guard",
              "mobile-android:voice-pack-resume-intent-auth",
            ],
          },
        );
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.deepEqual(res.measured.observedGaps, [
          "mobile-android:voice-biometric-lock-guard",
          "mobile-android:voice-pack-resume-intent-auth",
        ]);
        assert.deepEqual(res.ratchetDownCandidates, []);
      },
    );

    withTempRepo(makeGuard38Fixtures(), (dir) => {
      const res = checkDaemonGitCwdCliSymlinkAndMobileVoiceBiometricBoundary(
        dir,
        {
          daemon_cli_mobile_confinement_legacy_gaps: [
            "daemon-permission:git-dash-c-workspace-confinement",
            "mobile-android:voice-biometric-lock-guard",
            "mobile-android:voice-pack-resume-intent-auth",
            "mobile-corebridge:voice-prepare-session-biometric-lock",
            "teamhub-cli:save-asset-realpath-symlink-guard",
          ],
        },
      );
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.deepEqual(res.measured.observedGaps, []);
      assert.equal(res.ratchetDownCandidates.length, 5);
    });
  });
});
