package provider

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestDSHFiveProbeRuntimeHealthGreenWithBridge(t *testing.T) {
	// Reset live bridge verification state: embedded JS presence alone MUST NOT
	// mark dsh as ReadOnlySweepHardEnforced=true or pass the permissions probe!
	localworkspace.ResetDSHBridgeVerificationForTest()
	t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)

	unverifiedCaps, ok := LookupRuntimeSecurityCapabilities("dsh")
	if !ok {
		t.Fatal("LookupRuntimeSecurityCapabilities(dsh) returned ok=false")
	}
	if unverifiedCaps.ReadOnlySweepHardEnforced || !unverifiedCaps.UnverifiedIsolation {
		t.Fatalf("expected unverified dsh to fail closed before live bridge handshake, got %+v", unverifiedCaps)
	}
	if err := ValidateReadOnlySweepRuntime("dsh"); err == nil || !strings.Contains(err.Error(), ErrCodeReadOnlySweepRuntimeUnsupported) {
		t.Fatalf("expected LOOK_AROUND_RUNTIME_UNSUPPORTED before live verification, got %v", err)
	}
	unverifiedHealth := OfflineRuntimeHealth(context.Background(), RuntimeDiagnostic{
		Type:           "dsh",
		Status:         "ready",
		ExecutablePath: "/bin/dsh",
		Models:         []RuntimeModel{{ID: "deepseek-official/deepseek-chat", Label: "DeepSeek Chat"}},
	})
	if unverifiedHealth.Permissions.State != HealthStateFailed {
		t.Fatalf("expected permissions probe to fail before live bridge verification, got %+v", unverifiedHealth.Permissions)
	}

	// Record a live verified handshake for /bin/dsh -> 5-probe health goes GREEN!
	localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
		BinaryPath:           "/bin/dsh",
		DSHVersion:           "0.3.0-rc.4",
		BridgeVersion:        "1.0.0",
		ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
		ReadOnlySweep:        true,
		PreExecuteRegistered: true,
		ToolsGuardRegistered: true,
		Verified:             true,
	})

	caps, ok := LookupRuntimeSecurityCapabilities("dsh")
	if !ok {
		t.Fatal("LookupRuntimeSecurityCapabilities(dsh) returned ok=false")
	}
	if !caps.IsolatedHome || !caps.ForcedApprovalFlags || !caps.ReadOnlySweepHardEnforced || caps.UnverifiedIsolation {
		t.Fatalf("expected dsh capabilities to enforce hard read-only sweep after live verification, got %+v", caps)
	}
	if err := ValidateReadOnlySweepRuntime("dsh"); err != nil {
		t.Fatalf("ValidateReadOnlySweepRuntime(dsh) = %v, want nil", err)
	}

	health := OfflineRuntimeHealth(context.Background(), RuntimeDiagnostic{
		Type:           "dsh",
		Status:         "ready",
		ExecutablePath: "/bin/dsh",
		Models:         []RuntimeModel{{ID: "deepseek-official/deepseek-chat", Label: "DeepSeek Chat"}},
	})
	if health.Model.State != HealthStateHealthy {
		t.Fatalf("dsh model probe = %+v, want healthy", health.Model)
	}
	if health.Files.State != HealthStateHealthy {
		t.Fatalf("dsh files probe = %+v, want healthy", health.Files)
	}
	if health.Permissions.State != HealthStateHealthy || health.Permissions.Evidence != "read_only_denial" {
		t.Fatalf("dsh permissions probe = %+v, want healthy/read_only_denial", health.Permissions)
	}

	// Simulate all 5 probes passing (adding communication + isolated execution marker).
	exitZero := 0
	pid := 4242
	markerHit := true
	health.Communication = HealthObservation{State: HealthStateHealthy, Evidence: "channel_ready", FailureReason: "none", Next: "none"}
	health.Execution = EvaluateAuthorizedExecution(DefaultExecutionCapability, []SyntheticOperationEvent{
		{
			OperationID:       "op-dsh-health-1",
			Scope:             "operation",
			Kind:              "operation.completed",
			Official:          true,
			CompletionStatus:  "succeeded",
			ExitCode:          &exitZero,
			PID:               &pid,
			ExpectedMarkerHit: &markerHit,
		},
	})
	health.Overall = aggregateHealthState(health.Model, health.Communication, health.Execution, health.Files, health.Permissions)
	if health.Overall != HealthStateHealthy {
		t.Fatalf("expected 5-probe aggregate state healthy for dsh, got %+v", health)
	}

	// Revoking live bridge verification (e.g., runtime hook registration failure)
	// immediately closes read-only readiness and fails the health probe.
	localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
		BinaryPath:           "/bin/dsh",
		Verified:             false,
		PreExecuteRegistered: false,
		FailureReason:        "tools/pre-execute hook registration failed",
	})
	revokedHealth := OfflineRuntimeHealth(context.Background(), RuntimeDiagnostic{
		Type:           "dsh",
		Status:         "ready",
		ExecutablePath: "/bin/dsh",
		Models:         []RuntimeModel{{ID: "deepseek-official/deepseek-chat", Label: "DeepSeek Chat"}},
	})
	if revokedHealth.Permissions.State != HealthStateFailed {
		t.Fatalf("expected permissions probe to fail after revocation, got %+v", revokedHealth.Permissions)
	}
}

func TestDSHReadOnlySweepExecutorSealsBridgeAndSuppressesUserExtensions(t *testing.T) {
	localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
		BinaryPath:           "/bin/dsh",
		BridgeVersion:        "1.0.0",
		ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
		ReadOnlySweep:        true,
		PreExecuteRegistered: true,
		Verified:             true,
	})
	t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)

	root := t.TempDir()
	hostHome := filepath.Join(root, "host-home")
	stateDir := filepath.Join(root, "state")
	runtimeHomes := filepath.Join(root, "runtime-homes")
	workDir := filepath.Join(root, "workspace")
	for _, dir := range []string{hostHome, stateDir, runtimeHomes, workDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	// Enable host plugins AND create an active managed linger-acp profile; both
	// MUST be suppressed during PolicyModeReadOnlySweep.
	if _, err := localworkspace.WriteDSHSettings(stateDir, localworkspace.DSHSettings{AllowHostPlugins: true}); err != nil {
		t.Fatal(err)
	}
	managedProfileDir := localworkspace.DSHManagedProfileDir(stateDir)
	if err := os.MkdirAll(managedProfileDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(managedProfileDir, "package.json"), []byte(`{
		"name": "dsh-profile-linger-acp",
		"private": true,
		"dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-acp-app", "@deepseek-ai/dsh-timeline"] } }
	}`), 0o600); err != nil {
		t.Fatal(err)
	}

	var capturedProfile native.Profile
	execInst := Executor{
		StateDirectory:  stateDir,
		RuntimeHomeRoot: runtimeHomes,
		NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
			capturedProfile = profile
			msgs := make(chan native.Event)
			close(msgs)
			outcomes := make(chan native.Outcome, 1)
			outcomes <- native.Outcome{Status: "completed", Output: "sweep-ok"}
			close(outcomes)
			return fakeBackend{session: &native.Run{Events: msgs, Outcome: outcomes}}, nil
		},
	}

	execution, err := execInst.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "dsh",
		ExecutablePath:   "/bin/dsh",
		WorkingDirectory: workDir,
		Prompt:           "inspect workspace",
		Environment: map[string]string{
			"HOME":                   hostHome,
			"PATH":                   "/usr/bin:/bin",
			"DEEPSEEK_API_KEY":       "sk-test-only",
			permission.EnvPolicyMode: string(permission.PolicyModeReadOnlySweep),
		},
		TenantID:     "tenant-dsh",
		OwnerActorID: "owner-dsh",
		AgentID:      "agent-dsh",
		ScopeID:      "scope-dsh-ro",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Executor.Start(dsh, read_only_sweep): %v", err)
	}
	res := <-execution.Result
	if res.Status != "completed" {
		t.Fatalf("unexpected result: %+v", res)
	}

	if capturedProfile.Env[localworkspace.DSHBridgeReadOnlyEnvKey] != "1" {
		t.Fatalf("expected %s=1 in profile env, got %q", localworkspace.DSHBridgeReadOnlyEnvKey, capturedProfile.Env[localworkspace.DSHBridgeReadOnlyEnvKey])
	}
	if capturedProfile.Env[localworkspace.DSHHostPluginsEnvKey] != "" {
		t.Fatalf("host plugins must be suppressed in read_only_sweep, got %q", capturedProfile.Env[localworkspace.DSHHostPluginsEnvKey])
	}
	if capturedProfile.Env[localworkspace.DSHProfileNameEnvKey] != "acp" {
		t.Fatalf("read_only_sweep must force clean acp profile, got %q", capturedProfile.Env[localworkspace.DSHProfileNameEnvKey])
	}
	if capturedProfile.SandboxPolicy != nil {
		patchPath := capturedProfile.Env[localworkspace.DSHOverlayPatchEnvKey]
		bridgePath := capturedProfile.Env[localworkspace.DSHBridgeModuleEnvKey]
		if patchPath != "" && !slices.Contains(capturedProfile.SandboxPolicy.ReadOnlyPaths, patchPath) {
			t.Fatalf("overlay patch %q not sealed read-only in %v", patchPath, capturedProfile.SandboxPolicy.ReadOnlyPaths)
		}
		if bridgePath != "" && !slices.Contains(capturedProfile.SandboxPolicy.ReadOnlyPaths, bridgePath) {
			t.Fatalf("bridge script %q not sealed read-only in %v", bridgePath, capturedProfile.SandboxPolicy.ReadOnlyPaths)
		}
	}
}

func TestDSHNativeExecuteFailsClosedInReadOnlySweepWithoutBridgeMarkers(t *testing.T) {
	t.Parallel()

	rt, err := native.Open("dsh", native.Profile{
		Program: "/bin/dsh",
		Env: map[string]string{
			"HOME":                   t.TempDir(),
			permission.EnvPolicyMode: string(permission.PolicyModeReadOnlySweep),
		},
	})
	if err != nil {
		t.Fatalf("native.Open: %v", err)
	}
	_, execErr := rt.Start(context.Background(), "hello", native.RunSpec{
		Dir: t.TempDir(),
	})
	if execErr == nil || !strings.Contains(execErr.Error(), "LOOK_AROUND_RUNTIME_UNSUPPORTED") {
		t.Fatalf("expected fail-closed LOOK_AROUND_RUNTIME_UNSUPPORTED without bridge overlay, got %v", execErr)
	}
}

func TestDSHNormalRunActivatesManagedProfileAndBridge(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	hostHome := filepath.Join(root, "host-home")
	stateDir := filepath.Join(root, "state")
	runtimeHomes := filepath.Join(root, "runtime-homes")
	workDir := filepath.Join(root, "workspace")
	for _, dir := range []string{hostHome, stateDir, runtimeHomes, workDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	managedProfileDir := localworkspace.DSHManagedProfileDir(stateDir)
	if err := os.MkdirAll(managedProfileDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(managedProfileDir, "package.json"), []byte(`{
		"name": "dsh-profile-linger-acp",
		"private": true,
		"dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-acp-app", "@deepseek-ai/dsh-timeline"] } }
	}`), 0o600); err != nil {
		t.Fatal(err)
	}

	var capturedProfile native.Profile
	var capturedPatchBytes []byte
	execInst := Executor{
		StateDirectory:  stateDir,
		RuntimeHomeRoot: runtimeHomes,
		NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
			capturedProfile = profile
			if p := profile.Env[localworkspace.DSHOverlayPatchEnvKey]; p != "" {
				capturedPatchBytes, _ = os.ReadFile(p)
			}
			msgs := make(chan native.Event)
			close(msgs)
			outcomes := make(chan native.Outcome, 1)
			outcomes <- native.Outcome{Status: "completed", Output: "ok"}
			close(outcomes)
			return fakeBackend{session: &native.Run{Events: msgs, Outcome: outcomes}}, nil
		},
	}

	execution, err := execInst.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "dsh",
		ExecutablePath:   "/bin/dsh",
		WorkingDirectory: workDir,
		Prompt:           "hello",
		Environment: map[string]string{
			"HOME":             hostHome,
			"PATH":             "/usr/bin:/bin",
			"DEEPSEEK_API_KEY": "sk-test-only",
		},
		TenantID:     "tenant-dsh",
		OwnerActorID: "owner-dsh",
		AgentID:      "agent-dsh",
		ScopeID:      "scope-dsh-managed",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Executor.Start(dsh, managed): %v", err)
	}
	res := <-execution.Result
	if res.Status != "completed" {
		t.Fatalf("unexpected result: %+v", res)
	}
	if capturedProfile.Env[localworkspace.DSHProfileNameEnvKey] != "linger-acp" {
		t.Fatalf("expected profile=linger-acp when managed extension active, got %q", capturedProfile.Env[localworkspace.DSHProfileNameEnvKey])
	}
	var entries []map[string]any
	if err := json.Unmarshal(capturedPatchBytes, &entries); err != nil {
		t.Fatalf("unmarshal captured overlay patch: %v", err)
	}
	foundBridge := false
	for _, entry := range entries {
		if inserts, ok := entry["insert"].([]any); ok {
			for _, ins := range inserts {
				if m, ok := ins.(map[string]any); ok && m["id"] == "lingerx-dsh-bridge" {
					foundBridge = true
				}
			}
		}
	}
	if !foundBridge {
		t.Fatalf("expected lingerx-dsh-bridge inserted in overlay patch: %s", string(capturedPatchBytes))
	}
}
