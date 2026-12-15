import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkMobilePushIntentAndCoreBridgePathBoundary,
  checkTeamHubWatermarkMcpRedactionAndRecoveryBoundary,
} from "./wave2-push-watermark-recovery-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(
  GUARD_DIR,
  "wave2-push-watermark-recovery-ratchet.mjs",
);
const PUSH_HOST_REL =
  "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/PushBridgeHost.kt";
const LIVE_BASELINE = JSON.parse(
  fs.readFileSync(path.join(GUARD_DIR, "ratchet-baselines.json"), "utf8"),
);

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-w2-push-wm-rec-"));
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

function makePushAndPathFixtures(overrides = {}) {
  return {
    "mobile/android/app/src/main/AndroidManifest.xml": `<manifest><application>
  <activity android:name=".core.PushNotificationTrampolineActivity" android:exported="false" />
</application></manifest>
`,
    "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/PushNotificationTrampolineActivity.kt": `package dev.oldwinter.lingerx.core
class PushNotificationTrampolineActivity : Activity() {
  override fun onCreate(b: Bundle?) {
    val fwd = PushBridgeHost.buildAuthenticatedMainActivityIntent(this, intent)
    if (fwd != null) startActivity(fwd)
  }
}
`,
    [PUSH_HOST_REL]: `package dev.oldwinter.lingerx.core
object PushBridgeHost {
  const val EXTRA_INTERNAL_TAP_NONCE = "nonce"
  private val internalTapNonce = SecureRandom().nextInt().toString()
  fun hasValidInternalTapNonce(i: Intent?): Boolean {
    return MessageDigest.isEqual(ByteArray(0), ByteArray(0))
  }
  fun postLocalAlert(ctx: Context): Boolean {
    val t = Intent(ctx, PushNotificationTrampolineActivity::class.java)
    return t != null
  }
  fun handleAndroidProgressOp(ctx: Context): Boolean {
    val t = Intent(ctx, PushNotificationTrampolineActivity::class.java)
    return t != null
  }
  fun extractNotificationTap(intent: Intent?): NotificationTapPayload {
    val ok = hasValidInternalTapNonce(intent)
    intent?.removeExtra(EXTRA_INTERNAL_TAP_NONCE)
    intent?.removeExtra(EXTRA_PUSH_PAYLOAD)
    intent?.removeExtra(EXTRA_DEEP_LINK)
    return NotificationTapPayload(null, if (ok) "ok" else null)
  }
}
`,
    "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/LingerAppViewModel.kt": `package dev.oldwinter.lingerx.core
class LingerAppViewModel {
  fun notifyPushOpened(raw: String) {
    if (_uiState.value.core.biometricLocked) return
  }
}
`,
    "mobile/corebridge/bridge.go": `package corebridge
func (r *Runtime) dispatch(action string, payload []byte) (any, string, error) {
	switch action {
	case "push.notificationOpened":
		if r.store.IsBiometricLocked() {
			return nil, "BIOMETRIC_LOCKED", nil
		}
		return nil, "", nil
	case "other":
		return nil, "", nil
	}
	return nil, "", nil
}
`,
    "mobile/internal/state/store_relay.go": `package state
func (s *AppStore) HandlePushOpened(h pushbridge.PushHandle) {
	if s.IsBiometricLocked() { return }
	if !deeplink.IsValidID(h.RoomID) { return }
}
`,
    "mobile/corebridge/work_routine_actions.go": `package corebridge
func (r *Runtime) handleWorkRoutineCreate() { _ = deeplink.IsValidID(roomID) }
func (r *Runtime) handleWorkRoutineUpdate() { _ = deeplink.IsValidID(routineID) }
func (r *Runtime) handleWorkRoutineRunNow() { _ = deeplink.IsValidID(routineID) }
func (r *Runtime) handleWorkRoutineDelete() { _ = deeplink.IsValidID(routineID) }
func (r *Runtime) handleWorkRoutineRuns() { _ = deeplink.IsValidID(routineID) }
func (r *Runtime) handleWorkRoutineRunCancel() { _ = deeplink.IsValidID(routineID); _ = deeplink.IsValidID(runID) }
`,
    "mobile/corebridge/room_admin.go": `package corebridge
func (r *Runtime) handleRoomsRemoveMember() { _ = deeplink.IsValidID(roomID); _ = deeplink.IsValidID(actorID) }
func (r *Runtime) handleRoomsRevokeShare() { _ = deeplink.IsValidID(roomID); _ = deeplink.IsValidID(shareID) }
`,
    "mobile/corebridge/docs_actions.go": `package corebridge
func (r *Runtime) handleDocsDelete() { _ = deeplink.IsValidID(docID) }
`,
    "mobile/internal/api/c2_ext.go": `package api
func validateSafeSegment(s string) error {
	if s == "" || s == "." || s == ".." || strings.ContainsAny(s, "/\\\x00") { return errBad }
	return nil
}
func (c *Client) CreateRoomRoutineTyped(id string) error { return validateSafeSegment(id) }
func (c *Client) UpdateRoutineTyped(id string) error { return validateSafeSegment(id) }
func (c *Client) RunRoutineNowTyped(id string) error { return validateSafeSegment(id) }
func (c *Client) ListRoutineRuns(id string) error { return validateSafeSegment(id) }
func (c *Client) CancelRoutineRun(id, run string) error { _ = validateSafeSegment(id); return validateSafeSegment(run) }
func (c *Client) DeleteRoutineWithRevision(id string) error { return validateSafeSegment(id) }
`,
    "mobile/internal/api/client.go": `package api
func (c *Client) resolveRequestURL(p string) (string, error) {
	if strings.Contains(p, "..") || strings.Contains(strings.ToLower(p), "%00") { return "", errBad }
	return p, nil
}
`,
    ...overrides,
  };
}

function makeWatermarkMcpRecoveryFixtures(overrides = {}) {
  return {
    "apps/teamhub/internal/externalchannel/watermark.go": `package externalchannel
func findHTMLScriptCloseTag(s string) (int, string) {
	const scriptDataDoubleEscaped = 4
	_ = scriptDataDoubleEscaped
	return -1, " --></script>"
}
`,
    "apps/teamhub/internal/app/contract_server_agent_widgets.go": `package app
func (a *App) listAgentPinnedWidgets(ctx *gin.Context) {
	_, _ = a.resolveAgentRedactFlag(ctx, auth, &flag)
	_, _ = a.canAgentReadPinnedWidget(ctx, svc, auth, w, cache)
}
`,
    "apps/teamhub/internal/agentruntimestate/redact.go": `package agentruntimestate
var rules = []string{
	"(?i)/Users/",
	"~/",
	"file://",
	"\\\\{2,4}",
}
func StripHostPaths(v string) string { return v }
func RedactRoutineRunText(v string) string { return StripHostPaths(v) }
`,
    "apps/teamhub/internal/typedcard/decision_cli_action.go": `package typedcard
func StripHostPaths(v string) string { return agentruntimestate.StripHostPaths(v) }
`,
    "apps/teamhub/internal/app/cli_facade.go": `package app
func SanitizeAgentSensitiveText(v string) string {
	return agentruntimestate.RedactRoutineRunText(StripHostPaths(v))
}
`,
    "apps/teamhub/internal/app/feature_mcp_servers.go": `package app
func (a *App) resolveAgentMcpServerPolicyName(ctx *gin.Context) (string, bool) {
	n, _ := mut.LookupAgentServerNameForWrite(ctx)
	return n, true
}
func (a *App) updateAgentMcpServer(ctx *gin.Context) {
	name, _ := a.resolveAgentMcpServerPolicyName(ctx)
	_ = a.enterprise.EnforceMCPPolicy(ctx, name)
}
`,
    "apps/teamhub/internal/mcpserver/service.go": `package mcpserver
func (s *Service) LookupAgentServerNameForWrite(ctx context.Context) (string, error) { return "srv", nil }
`,
    "apps/teamhub/internal/app/feature_web_search.go": `package app
func (a *App) enforceEnterpriseWebSearchPolicy(ctx *gin.Context) bool {
	return a.enterprise.EnforceExternalCapability(ctx, policy.CapabilityWebSearch) == nil
}
func (a *App) saveWebSearchKey(ctx *gin.Context) { _ = a.enforceEnterpriseWebSearchPolicy(ctx) }
func (a *App) deleteWebSearchKey(ctx *gin.Context) { _ = a.enforceEnterpriseWebSearchPolicy(ctx) }
func (a *App) setWebSearchDefault(ctx *gin.Context) { _ = a.enforceEnterpriseWebSearchPolicy(ctx) }
func (a *App) clearWebSearchDefault(ctx *gin.Context) { _ = a.enforceEnterpriseWebSearchPolicy(ctx) }
`,
    "apps/node-services/src/agent/executor/runtime-recovery-coordinator.ts": `export class RuntimeRecoveryCoordinator {
  async #runStep(): Promise<void> {
    let mode;
    try {
      mode = await this.hooks.resolveActivationMode();
    } catch (err) {
      await this.hooks.failQueuedRun(err);
      return;
    }
    try {
      await this.hooks.beginActivation(mode);
    } catch (error) {
      if (error instanceof ContextRuntimeCleanupError) {
        await this.hooks.failQueuedRun(error);
        this.#recordTerminalFailure(error);
        return;
      }
    }
  }
}
`,
    ...overrides,
  };
}

describe("evolution/guards live Guards 35-36 (push intent, path traversal, watermark/MCP/recovery)", () => {
  test("Guard 35: mobile-push-intent-and-corebridge-path-boundary passes within monotonic #1360 baseline", () => {
    const res = checkMobilePushIntentAndCoreBridgePathBoundary(
      REPO_ROOT,
      LIVE_BASELINE,
    );
    assert.equal(res.ok, true, res.violations.join("\n"));
    const allowed = new Set(
      LIVE_BASELINE.mobile_corebridge_path_traversal_legacy_gaps ?? [],
    );
    for (const gap of res.measured.observedGaps) {
      assert.ok(allowed.has(gap), `Unexpected Guard 35 gap: ${gap}`);
    }
  });

  test("Guard 36: teamhub-watermark-mcp-redaction-and-recovery-boundary passes within monotonic #1361 baseline", () => {
    const res = checkTeamHubWatermarkMcpRedactionAndRecoveryBoundary(
      REPO_ROOT,
      LIVE_BASELINE,
    );
    assert.equal(res.ok, true, res.violations.join("\n"));
    const allowed = new Set(
      LIVE_BASELINE.node_services_recovery_coordinator_legacy_gaps ?? [],
    );
    for (const gap of res.measured.observedGaps) {
      assert.ok(allowed.has(gap), `Unexpected Guard 36 gap: ${gap}`);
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

describe("evolution/guards synthetic Guards 35-36 regression proofs", () => {
  test("Guard 35 catches exported trampoline, direct MainActivity tap intent, biometric bypass (#1325), and #1360 path traversal", () => {
    withTempRepo(
      makePushAndPathFixtures({
        "mobile/android/app/src/main/AndroidManifest.xml": `<manifest><application>
  <activity android:name=".core.PushNotificationTrampolineActivity" android:exported="true" />
</application></manifest>
`,
        [PUSH_HOST_REL]: `package dev.oldwinter.lingerx.core
object PushBridgeHost {
  fun hasValidInternalTapNonce(i: Intent?): Boolean = true
  fun postLocalAlert(ctx: Context): Boolean {
    val t = Intent(ctx, MainActivity::class.java)
    return t != null
  }
  fun handleAndroidProgressOp(ctx: Context): Boolean {
    val t = Intent(ctx, MainActivity::class.java)
    return t != null
  }
  fun extractNotificationTap(intent: Intent?): NotificationTapPayload = NotificationTapPayload()
}
`,
        "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/LingerAppViewModel.kt": `package dev.oldwinter.lingerx.core
class LingerAppViewModel { fun notifyPushOpened(raw: String) {} }
`,
        "mobile/corebridge/bridge.go": `package corebridge
func (r *Runtime) dispatch(action string) (any, string, error) {
	switch action {
	case "push.notificationOpened":
		return nil, "", nil
	}
	return nil, "", nil
}
`,
        "mobile/internal/state/store_relay.go": `package state
func (s *AppStore) HandlePushOpened(h pushbridge.PushHandle) {}
`,
        "mobile/corebridge/work_routine_actions.go": `package corebridge
func (r *Runtime) handleWorkRoutineCreate() { if roomID == "" { return } }
func (r *Runtime) handleWorkRoutineUpdate() { if routineID == "" { return } }
func (r *Runtime) handleWorkRoutineRunNow() { if routineID == "" { return } }
func (r *Runtime) handleWorkRoutineDelete() { if routineID == "" { return } }
func (r *Runtime) handleWorkRoutineRuns() { if routineID == "" { return } }
func (r *Runtime) handleWorkRoutineRunCancel() { if routineID == "" { return } }
`,
        "mobile/corebridge/room_admin.go": `package corebridge
func (r *Runtime) handleRoomsRemoveMember() { _ = deeplink.IsValidID(roomID) }
func (r *Runtime) handleRoomsRevokeShare() { if roomID == "" || shareID == "" { return } }
`,
        "mobile/corebridge/docs_actions.go": `package corebridge
func (r *Runtime) handleDocsDelete() { if docID == "" { return } }
`,
        "mobile/internal/api/c2_ext.go": `package api
func (c *Client) CreateRoomRoutineTyped(id string) error { _ = url.PathEscape(id); return nil }
func (c *Client) UpdateRoutineTyped(id string) error { _ = url.PathEscape(id); return nil }
func (c *Client) RunRoutineNowTyped(id string) error { _ = url.PathEscape(id); return nil }
func (c *Client) ListRoutineRuns(id string) error { _ = url.PathEscape(id); return nil }
func (c *Client) CancelRoutineRun(id, run string) error { _ = url.PathEscape(id); return nil }
func (c *Client) DeleteRoutineWithRevision(id string) error { _ = url.PathEscape(id); return nil }
`,
        "mobile/internal/api/client.go": `package api
func (c *Client) resolveRequestURL(p string) (string, error) { return p, nil }
`,
      }),
      (dir) => {
        const res = checkMobilePushIntentAndCoreBridgePathBoundary(dir, {
          mobile_corebridge_path_traversal_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes('android:exported="false"')),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("MessageDigest.isEqual")),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("BIOMETRIC_LOCKED")),
          res.violations.join("\n"),
        );
        assert.deepEqual(res.measured.observedGaps, [
          "corebridge:destructive-room-doc-id-validation",
          "corebridge:work-routine-id-validation",
          "mobile-api:resolve-request-url-dot-nul-guard",
          "mobile-api:routine-path-segment-guard",
        ]);
      },
    );

    // #1410 anti-cross-contamination proof: fixing ONLY mobile/internal/api/c2_ext.go
    // while CoreBridge handlers call client.* without CoreBridge-side ID validation
    // MUST NOT falsely clear corebridge:work-routine-id-validation.
    withTempRepo(
      makePushAndPathFixtures({
        "mobile/corebridge/work_routine_actions.go": `package corebridge
func (r *Runtime) handleWorkRoutineCreate() { _ = client.CreateRoomRoutineTyped(roomID) }
func (r *Runtime) handleWorkRoutineUpdate() { _ = client.UpdateRoutineTyped(routineID) }
func (r *Runtime) handleWorkRoutineRunNow() { _ = client.RunRoutineNowTyped(routineID) }
func (r *Runtime) handleWorkRoutineDelete() { _ = client.DeleteRoutineWithRevision(routineID) }
func (r *Runtime) handleWorkRoutineRuns() { _ = client.ListRoutineRuns(routineID) }
func (r *Runtime) handleWorkRoutineRunCancel() { _ = client.CancelRoutineRun(routineID, runID) }
`,
        "mobile/internal/api/client.go": `package api
func (c *Client) resolveRequestURL(p string) (string, error) { return p, nil }
`,
      }),
      (dir) => {
        const res = checkMobilePushIntentAndCoreBridgePathBoundary(dir, {
          mobile_corebridge_path_traversal_legacy_gaps: [
            "corebridge:work-routine-id-validation",
            "mobile-api:resolve-request-url-dot-nul-guard",
            "mobile-api:routine-path-segment-guard",
          ],
        });
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.deepEqual(res.measured.observedGaps, [
          "corebridge:work-routine-id-validation",
          "mobile-api:resolve-request-url-dot-nul-guard",
        ]);
        assert.deepEqual(
          res.ratchetDownCandidates.map((c) => c.baseline),
          ["mobile-api:routine-path-segment-guard"],
        );
      },
    );

    // #1471 adversarial proofs: inverted `biometricLocked == false` (zero-debt fail) and
    // single-field `p.RoutineID` / `p.RoomID` omitting sibling `p.RunID` / `p.ActorID` / `p.ShareID`.
    withTempRepo(
      makePushAndPathFixtures({
        "mobile/android/app/src/main/kotlin/dev/oldwinter/lingerx/core/LingerAppViewModel.kt": `package dev.oldwinter.lingerx.core
class LingerAppViewModel {
  fun notifyPushOpened(raw: String) {
    if (_uiState.value.core.biometricLocked == false) return
  }
}
`,
        "mobile/corebridge/work_routine_actions.go": `package corebridge
func (r *Runtime) handleWorkRoutineCreate() { _ = deeplink.IsValidID(p.RoomID) }
func (r *Runtime) handleWorkRoutineUpdate() { _ = deeplink.IsValidID(p.RoutineID) }
func (r *Runtime) handleWorkRoutineRunNow() { _ = deeplink.IsValidID(p.RoutineID) }
func (r *Runtime) handleWorkRoutineDelete() { _ = deeplink.IsValidID(p.RoutineID) }
func (r *Runtime) handleWorkRoutineRuns() { _ = deeplink.IsValidID(p.RoutineID) }
func (r *Runtime) handleWorkRoutineRunCancel() { _ = deeplink.IsValidID(p.RoutineID) }
`,
        "mobile/corebridge/room_admin.go": `package corebridge
func (r *Runtime) handleRoomsRemoveMember() { _ = deeplink.IsValidID(p.RoomID) }
func (r *Runtime) handleRoomsRevokeShare() { _ = deeplink.IsValidID(p.RoomID) }
`,
      }),
      (dir) => {
        const res = checkMobilePushIntentAndCoreBridgePathBoundary(dir, {
          mobile_corebridge_path_traversal_legacy_gaps: [
            "corebridge:destructive-room-doc-id-validation",
            "corebridge:work-routine-id-validation",
          ],
        });
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("notifyPushOpened")),
          res.violations.join("\n"),
        );
        assert.deepEqual(res.measured.observedGaps, [
          "corebridge:destructive-room-doc-id-validation",
          "corebridge:work-routine-id-validation",
        ]);
        assert.deepEqual(res.ratchetDownCandidates, []);
      },
    );

    // #1360/#1410 fixed via deeplink.IsValidID + resolveRequestURL central dot/NUL guard emits 4 ratchetDownCandidates.
    withTempRepo(
      makePushAndPathFixtures({
        "mobile/internal/api/c2_ext.go": `package api
func (c *Client) CreateRoomRoutineTyped(id string) error { _ = url.PathEscape(id); return nil }
func (c *Client) UpdateRoutineTyped(id string) error { _ = url.PathEscape(id); return nil }
func (c *Client) RunRoutineNowTyped(id string) error { _ = url.PathEscape(id); return nil }
func (c *Client) ListRoutineRuns(id string) error { _ = url.PathEscape(id); return nil }
func (c *Client) CancelRoutineRun(id, run string) error { _ = url.PathEscape(id); return nil }
func (c *Client) DeleteRoutineWithRevision(id string) error { _ = url.PathEscape(id); return nil }
`,
        "mobile/internal/api/client.go": `package api
func (c *Client) resolveRequestURL(p string) (string, error) {
	if strings.Contains(p, "..") || strings.Contains(strings.ToLower(p), "%00") { return "", errBad }
	return p, nil
}
`,
      }),
      (dir) => {
        const res = checkMobilePushIntentAndCoreBridgePathBoundary(dir, {
          mobile_corebridge_path_traversal_legacy_gaps: [
            "corebridge:destructive-room-doc-id-validation",
            "corebridge:work-routine-id-validation",
            "mobile-api:resolve-request-url-dot-nul-guard",
            "mobile-api:routine-path-segment-guard",
          ],
        });
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.deepEqual(res.measured.observedGaps, []);
        assert.equal(res.ratchetDownCandidates.length, 4);
      },
    );
  });

  test("Guard 36 catches watermark/widgets/redaction/MCP/web-search regressions (PR #1351) and #1361 recovery hang", () => {
    withTempRepo(
      makeWatermarkMcpRecoveryFixtures({
        "apps/teamhub/internal/externalchannel/watermark.go": `package externalchannel
func findHTMLScriptCloseTag(s string) (int, string) { return -1, "</script>" }
`,
        "apps/teamhub/internal/app/contract_server_agent_widgets.go": `package app
func (a *App) listAgentPinnedWidgets(ctx *gin.Context) {}
`,
        "apps/teamhub/internal/typedcard/decision_cli_action.go": `package typedcard
func StripHostPaths(v string) string { return v }
`,
        "apps/teamhub/internal/app/feature_mcp_servers.go": `package app
func (a *App) updateAgentMcpServer(ctx *gin.Context) {
	_ = a.enterprise.EnforceMCPPolicy(ctx, "")
}
`,
        "apps/teamhub/internal/app/feature_web_search.go": `package app
func (a *App) enforceEnterpriseWebSearchPolicy(ctx *gin.Context) bool { return true }
func (a *App) saveWebSearchKey(ctx *gin.Context) {}
func (a *App) deleteWebSearchKey(ctx *gin.Context) {}
func (a *App) setWebSearchDefault(ctx *gin.Context) {}
func (a *App) clearWebSearchDefault(ctx *gin.Context) {}
`,
        "apps/node-services/src/agent/executor/runtime-recovery-coordinator.ts": `export class RuntimeRecoveryCoordinator {
  async #runStep(): Promise<void> {
    try { await this.hooks.deactivate(); } catch (e) { await this.hooks.failQueuedRun(e); return; }
    const mode = await this.hooks.resolveActivationMode();
    try {
      await this.hooks.beginActivation(mode);
    } catch (error) {
      if (error instanceof ContextRuntimeCleanupError) {
        this.#recordTerminalFailure(error);
        this.#resetAfterTerminalFailure();
        return;
      }
    }
  }
}
`,
      }),
      (dir) => {
        const res = checkTeamHubWatermarkMcpRedactionAndRecoveryBoundary(dir, {
          node_services_recovery_coordinator_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("scriptDataDoubleEscaped")),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("canAgentReadPinnedWidget")),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) =>
            v.includes("agentruntimestate.StripHostPaths"),
          ),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) =>
            v.includes("LookupAgentServerNameForWrite"),
          ),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("clearWebSearchDefault")),
          res.violations.join("\n"),
        );
        assert.deepEqual(res.measured.observedGaps, [
          "recovery-coordinator:cleanup-error-fail-queued-run",
          "recovery-coordinator:resolve-activation-mode-try-boundary",
        ]);
      },
    );

    // #1361 fixed via helper delegation passes cleanly and emits 2 ratchetDownCandidates.
    withTempRepo(
      makeWatermarkMcpRecoveryFixtures({
        "apps/node-services/src/agent/executor/runtime-recovery-coordinator.ts": `export class RuntimeRecoveryCoordinator {
  async #settleTerminalFailure(err: unknown): Promise<void> {
    await this.hooks.failQueuedRun(err);
    this.#recordTerminalFailure(err);
  }
  async #runStep(): Promise<void> {
    let mode;
    try {
      mode = await this.hooks.resolveActivationMode();
    } catch (err) {
      await this.#settleTerminalFailure(err);
      return;
    }
    try {
      await this.hooks.beginActivation(mode);
    } catch (error) {
      if (error instanceof ContextRuntimeCleanupError) {
        await this.#settleTerminalFailure(error);
        return;
      }
    }
  }
}
`,
      }),
      (dir) => {
        const res = checkTeamHubWatermarkMcpRedactionAndRecoveryBoundary(dir, {
          node_services_recovery_coordinator_legacy_gaps: [
            "recovery-coordinator:cleanup-error-fail-queued-run",
            "recovery-coordinator:resolve-activation-mode-try-boundary",
          ],
        });
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.deepEqual(res.measured.observedGaps, []);
        assert.equal(res.ratchetDownCandidates.length, 2);
      },
    );
  });
});
