package provider

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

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
	dshPath := filepath.Join(t.TempDir(), "dsh")
	localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
		BinaryPath:           dshPath,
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
		ExecutablePath:   dshPath,
		WorkingDirectory: workDir,
		Prompt:           "inspect workspace",
		Environment: map[string]string{
			"HOME":                   hostHome,
			"PATH":                   filepath.Dir(dshPath),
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

func TestDSHProbeOverlayNeverLeaksNonceToChildEnv(t *testing.T) {

	overlay, err := native.PrepareDSHProbeOverlay(t.TempDir(), map[string]string{
		"HOME":                              t.TempDir(),
		localworkspace.DSHBridgeNonceEnvKey: "must-be-stripped",
	})
	if err != nil {
		t.Fatalf("PrepareDSHProbeOverlay: %v", err)
	}
	defer overlay.Release()
	if overlay.BridgeNonce == "" {
		t.Fatal("expected non-empty parent-side BridgeNonce")
	}
	if got := localworkspace.EnvLookup(overlay.ChildEnv, localworkspace.DSHBridgeNonceEnvKey); got != "" {
		t.Fatalf("PrepareDSHProbeOverlay leaked bridge nonce into ChildEnv: %q", got)
	}

	_, probeEnv, release, err := native.PrepareDSHProbePatch(t.TempDir(), map[string]string{
		"HOME":                              t.TempDir(),
		localworkspace.DSHBridgeNonceEnvKey: "must-be-stripped-2",
	})
	if err != nil {
		t.Fatalf("PrepareDSHProbePatch: %v", err)
	}
	defer release()
	if got := localworkspace.EnvLookup(probeEnv, localworkspace.DSHBridgeNonceEnvKey); got != "" {
		t.Fatalf("PrepareDSHProbePatch leaked bridge nonce into probeEnv: %q", got)
	}
}

func TestByorLiveReplyDSHHelperProcess(t *testing.T) {
	mode := os.Getenv("LINGER_DSH_LIVE_PROBE_MODE")
	if mode == "" {
		return
	}
	recordPath := os.Getenv("LINGER_DSH_LIVE_PROBE_RECORD")
	var methods []string
	save := func() {
		if recordPath != "" {
			b, _ := json.Marshal(methods)
			_ = os.WriteFile(recordPath, b, 0o600)
		}
	}
	defer save()

	// Ensure child env NEVER contains LINGER_DSH_BRIDGE_NONCE.
	if os.Getenv(localworkspace.DSHBridgeNonceEnvKey) != "" {
		os.Exit(9)
	}

	// Read bridgeNonce from --patch file (same as real Cordis plugin config).
	patchNonce := ""
	for i := 0; i < len(os.Args)-1; i++ {
		if os.Args[i] == "--patch" {
			if raw, err := os.ReadFile(os.Args[i+1]); err == nil {
				var ops []struct {
					Insert []struct {
						Config map[string]any `json:"config"`
					} `json:"insert"`
				}
				if json.Unmarshal(raw, &ops) == nil {
					for _, op := range ops {
						for _, ins := range op.Insert {
							if n, ok := ins.Config["bridgeNonce"].(string); ok && n != "" {
								patchNonce = n
							}
						}
					}
				}
			}
			break
		}
	}

	scanner := bufio.NewScanner(os.Stdin)
	enc := json.NewEncoder(os.Stdout)
	for scanner.Scan() {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if json.Unmarshal(scanner.Bytes(), &req) != nil || req.Method == "" {
			continue
		}
		methods = append(methods, req.Method)
		switch req.Method {
		case "initialize":
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"protocolVersion": 1},
			})
			if mode == "with_handshake" || mode == "whitespace_session_id" {
				_ = enc.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  localworkspace.DSHBridgeReadyMethod,
					"params": map[string]any{
						"package":              localworkspace.DSHBridgePackageName,
						"bridgeVersion":        localworkspace.DSHBridgeVersion,
						"protocolVersion":      localworkspace.DSHBridgeProtocolVersion,
						"readOnlySweep":        true,
						"preExecuteRegistered": true,
						"toolsGuardRegistered": true,
						"nonce":                patchNonce,
					},
				})
			}
		case "session/new":
			sid := "live-probe-sess"
			if mode == "whitespace_session_id" {
				sid = "   \t  "
			}
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"sessionId": sid},
			})
		case "session/prompt":
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"sessionId": "live-probe-sess",
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]any{"type": "text", "text": "OK"},
					},
				},
			})
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"stopReason": "end_turn"},
			})
		}
	}
	save()
	os.Exit(0)
}

func TestByorLiveReplyDSHRequiresLiveBridgeHandshakeFailClosed(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX wrapper script")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	wrapper := filepath.Join(t.TempDir(), "fake-dsh-live")
	script := "#!/bin/sh\nexec \"" + exe + "\" -test.run=^TestByorLiveReplyDSHHelperProcess$ -- \"$@\"\n"
	if err := os.WriteFile(wrapper, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	localworkspace.ResetDSHBridgeVerificationForTest()
	t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)

	// 1. Without bridge_ready handshake, byorLiveReply MUST fail closed and NEVER send session/prompt!
	recNoHandshake := filepath.Join(t.TempDir(), "rec-no-handshake.json")
	_, err = byorLiveReply(context.Background(), "dsh", wrapper, map[string]string{
		"HOME":                         t.TempDir(),
		"LINGER_DSH_LIVE_PROBE_MODE":   "missing_handshake",
		"LINGER_DSH_LIVE_PROBE_RECORD": recNoHandshake,
	}, t.TempDir(), 10*time.Second)
	if err == nil || !strings.Contains(err.Error(), "LOOK_AROUND_RUNTIME_UNSUPPORTED") {
		t.Fatalf("expected byorLiveReply to fail closed with LOOK_AROUND_RUNTIME_UNSUPPORTED, got %v", err)
	}
	rawMethods, rErr := os.ReadFile(recNoHandshake)
	if rErr != nil {
		t.Fatalf("read recorded methods: %v", rErr)
	}
	if strings.Contains(string(rawMethods), "session/prompt") {
		t.Fatalf("byorLiveReply MUST NOT send session/prompt without bridge handshake! methods=%s", string(rawMethods))
	}

	// 2. With valid bridge_ready matching --patch nonce (and nonce absent from child env), byorLiveReply succeeds!
	recOK := filepath.Join(t.TempDir(), "rec-ok.json")
	reply, err := byorLiveReply(context.Background(), "dsh", wrapper, map[string]string{
		"HOME":                         t.TempDir(),
		"LINGER_DSH_LIVE_PROBE_MODE":   "with_handshake",
		"LINGER_DSH_LIVE_PROBE_RECORD": recOK,
	}, t.TempDir(), 10*time.Second)
	if err != nil {
		t.Fatalf("expected byorLiveReply with valid handshake to succeed, got %v", err)
	}
	if strings.TrimSpace(reply) != "OK" {
		t.Fatalf("expected live reply OK, got %q", reply)
	}
}

func TestDSHRound4TargetScopedReadinessLivePrepRevokeAndUnconfirmedLeaseHandoff(t *testing.T) {
	localworkspace.ResetDSHBridgeVerificationForTest()
	t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)

	// 1. P1-1: Target-scoped (executablePath, runtimeVersion) readiness isolation.
	pathA := filepath.Join(t.TempDir(), "dsh-a")
	pathB := filepath.Join(t.TempDir(), "dsh-b")
	_ = os.WriteFile(pathA, []byte("#!/bin/sh\nexit 0\n"), 0o700)
	_ = os.WriteFile(pathB, []byte("#!/bin/sh\nexit 0\n"), 0o700)

	localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
		BinaryPath:           pathA,
		DSHVersion:           "0.3.0-rc.4",
		BridgeVersion:        "1.0.0",
		ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
		ReadOnlySweep:        true,
		PreExecuteRegistered: true,
		Verified:             true,
	})

	// Binary A passes target preflight; unverified Binary B MUST fail preflight!
	if err := ValidateReadOnlySweepRuntimeForTarget("dsh", pathA, "0.3.0-rc.4"); err != nil {
		t.Fatalf("expected verified pathA to pass target preflight, got %v", err)
	}
	if err := ValidateReadOnlySweepRuntimeForTarget("dsh", pathB, "0.3.0-rc.4"); err == nil {
		t.Fatal("unverified pathB MUST NOT pass preflight just because pathA was verified")
	}
	if err := ValidateReadOnlySweepRuntimeForTarget("dsh", pathA, "0.4.0"); err == nil {
		t.Fatal("different version 0.4.0 on pathA MUST NOT pass preflight")
	}

	// Revoking pathB MUST NOT falsely reject verified pathA in preflight or health!
	localworkspace.RevokeDSHBridgeVerification(pathB, "0.3.0-rc.4", "pathB failed probe")
	if err := ValidateReadOnlySweepRuntimeForTarget("dsh", pathA, "0.3.0-rc.4"); err != nil {
		t.Fatalf("revoking pathB MUST NOT reject verified pathA, got %v", err)
	}
	healthA := OfflineRuntimeHealth(context.Background(), RuntimeDiagnostic{
		Type:           "dsh",
		Status:         "ready",
		ExecutablePath: pathA,
		Version:        "0.3.0-rc.4",
		Models:         []RuntimeModel{{ID: "deepseek-official/deepseek-chat", Label: "DeepSeek Chat"}},
	})
	if healthA.Permissions.State != HealthStateHealthy {
		t.Fatalf("revoking pathB MUST NOT fail pathA permissions health probe, got %+v", healthA.Permissions)
	}

	// Executor.Start with unverified pathB MUST fail preflight immediately.
	execReject := Executor{StateDirectory: t.TempDir(), RuntimeHomeRoot: t.TempDir()}
	if _, err := execReject.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "dsh",
		ExecutablePath:   pathB,
		CodexVersion:     "0.3.0-rc.4",
		WorkingDirectory: t.TempDir(),
		Prompt:           "sweep",
		Environment: map[string]string{
			"HOME":                   t.TempDir(),
			permission.EnvPolicyMode: string(permission.PolicyModeReadOnlySweep),
		},
	}, func(context.Context, protocol.Event) error { return nil }); err == nil || !strings.Contains(err.Error(), ErrCodeReadOnlySweepRuntimeUnsupported) {
		t.Fatalf("Executor.Start for unverified pathB MUST fail preflight, got %v", err)
	}

	// 2. P1-1: byorLiveReplyWithVersion prep failure MUST immediately revoke pathA readiness!
	// Pass a regular file as tempBase so PrepareDSHProbeOverlay fails during setup.
	blockedTempBase := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(blockedTempBase, []byte("file"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := byorLiveReplyWithVersion(context.Background(), "dsh", pathA, "0.3.0-rc.4", map[string]string{"HOME": t.TempDir()}, blockedTempBase, 5*time.Second); err == nil {
		t.Fatal("expected byorLiveReplyWithVersion with invalid tempBase to fail")
	}
	if ok, _ := localworkspace.DSHBridgeReadOnlyVerifiedForVersion(pathA, "0.3.0-rc.4"); ok {
		t.Fatal("byorLiveReply preparation failure MUST immediately revoke pathA readiness")
	}

	// 3. P1-2: Executor hands off active managed generation lease on ExitUnconfirmed
	// so GC cannot reclaim G1 until the reaper releases it!
	stateDir := t.TempDir()
	genID := "gen-unconfirmed-1"
	genProfileDir := filepath.Join(localworkspace.DSHManagedGenerationsDir(stateDir), genID, "profiles", "linger-acp")
	if err := os.MkdirAll(genProfileDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(genProfileDir, "package.json"), []byte(`{
		"name": "dsh-profile-linger-acp",
		"private": true,
		"dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-acp-app", "@deepseek-ai/dsh-timeline"] } }
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	ptrBytes, _ := json.Marshal(localworkspace.DSHManagedActiveProfilePointer{
		Schema:       localworkspace.DSHManagedActiveProfilePointerSchema,
		GenerationID: genID,
	})
	if err := os.WriteFile(localworkspace.DSHManagedActiveProfilePointerPath(stateDir), ptrBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	var handedOffRelease func() error
	execUnconfirmed := Executor{
		StateDirectory:  stateDir,
		RuntimeHomeRoot: t.TempDir(),
		NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
			handedOffRelease = profile.DSHProfileLeaseRelease
			msgs := make(chan native.Event)
			close(msgs)
			outcomes := make(chan native.Outcome, 1)
			outcomes <- native.Outcome{Status: "failed", Error: "shutdown timed out", ExitUnconfirmed: true}
			close(outcomes)
			return fakeBackend{session: &native.Run{Events: msgs, Outcome: outcomes}}, nil
		},
	}
	ex, err := execUnconfirmed.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "dsh",
		ExecutablePath:   pathA,
		WorkingDirectory: t.TempDir(),
		Prompt:           "normal chat with managed extensions",
		Environment:      map[string]string{"HOME": t.TempDir(), "PATH": "/usr/bin:/bin"},
		TenantID:         "t1",
		OwnerActorID:     "u1",
		AgentID:          "a1",
		ScopeID:          "s1",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Executor.Start unconfirmed: %v", err)
	}
	res := <-ex.Result
	if !res.CleanupUnconfirmed {
		t.Fatalf("expected CleanupUnconfirmed=true, got %+v", res)
	}
	if handedOffRelease == nil {
		t.Fatal("expected Executor to pass DSHProfileLeaseRelease to native.Profile")
	}
	// Generation G1 MUST STILL BE PROTECTED against GC after Executor finishes with ExitUnconfirmed!
	reclaimed, inUse, rcErr := localworkspace.ReclaimUnusedDSHGeneration(stateDir, genID)
	if rcErr != nil || reclaimed || !inUse {
		t.Fatalf("ExitUnconfirmed MUST keep G1 leased until reaper releases it (reclaimed=%v inUse=%v err=%v)", reclaimed, inUse, rcErr)
	}
	// Once reaper confirms child exit and invokes handedOffRelease, GC reclaims G1 cleanly.
	if err := handedOffRelease(); err != nil {
		t.Fatalf("handedOffRelease: %v", err)
	}
	reclaimed, inUse, rcErr = localworkspace.ReclaimUnusedDSHGeneration(stateDir, genID)
	if rcErr != nil || !reclaimed || inUse {
		t.Fatalf("expected G1 reclaimed once reaper released lease (reclaimed=%v inUse=%v err=%v)", reclaimed, inUse, rcErr)
	}
}

func TestDSHRound5ByorLiveReplyWhitespaceSessionIDRevokesAndSkipsPrompt(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX wrapper script")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	wrapper := filepath.Join(t.TempDir(), "fake-dsh-live-ws")
	script := "#!/bin/sh\nexec \"" + exe + "\" -test.run=^TestByorLiveReplyDSHHelperProcess$ -- \"$@\"\n"
	if err := os.WriteFile(wrapper, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	localworkspace.ResetDSHBridgeVerificationForTest()
	t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)

	localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
		BinaryPath:           wrapper,
		DSHVersion:           "0.3.0-rc.4",
		BridgeVersion:        localworkspace.DSHBridgeVersion,
		ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
		ReadOnlySweep:        true,
		PreExecuteRegistered: true,
		ToolsGuardRegistered: true,
		Verified:             true,
	})

	recPath := filepath.Join(t.TempDir(), "rec-whitespace-sid.json")
	_, err = byorLiveReplyWithVersion(context.Background(), "dsh", wrapper, "0.3.0-rc.4", map[string]string{
		"HOME":                         t.TempDir(),
		"LINGER_DSH_LIVE_PROBE_MODE":   "whitespace_session_id",
		"LINGER_DSH_LIVE_PROBE_RECORD": recPath,
	}, t.TempDir(), 10*time.Second)
	if err == nil {
		t.Fatal("byorLiveReplyWithVersion MUST fail when session/new returns whitespace-only sessionId")
	}
	rawMethods, rErr := os.ReadFile(recPath)
	if rErr != nil {
		t.Fatalf("read recorded methods: %v", rErr)
	}
	if strings.Contains(string(rawMethods), "session/prompt") {
		t.Fatalf("byorLiveReplyWithVersion MUST NOT send session/prompt after whitespace sessionId! methods=%s", string(rawMethods))
	}
	if ok, _ := localworkspace.DSHBridgeReadOnlyVerifiedForVersion(wrapper, "0.3.0-rc.4"); ok {
		t.Fatal("byorLiveReplyWithVersion whitespace sessionId MUST revoke (wrapper, 0.3.0-rc.4) readiness")
	}
}

func TestDSHRound5TargetScopedBlankPathRejectedAndDefaultResolution(t *testing.T) {
	localworkspace.ResetDSHBridgeVerificationForTest()
	t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)

	dirA := t.TempDir()
	dirB := t.TempDir()
	binName := "dsh"
	if runtime.GOOS == "windows" {
		t.Setenv("PATHEXT", ".EXE")
		binName = "dsh.EXE"
	}
	pathA := filepath.Join(dirA, binName)
	pathB := filepath.Join(dirB, binName)
	if err := os.WriteFile(pathA, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pathB, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	// Verify ONLY binary A (which becomes the global latest verification record).
	localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
		BinaryPath:           pathA,
		DSHVersion:           "0.3.0-rc.4",
		BridgeVersion:        localworkspace.DSHBridgeVersion,
		ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
		ReadOnlySweep:        true,
		PreExecuteRegistered: true,
		ToolsGuardRegistered: true,
		Verified:             true,
	})

	// 1. Blank and whitespace executablePath MUST be rejected by ALL target-scoped
	// lookups and NEVER borrow global latest A!
	for _, blank := range []string{"", "   ", "\t\n"} {
		if _, ok := localworkspace.LookupDSHBridgeVerificationForVersion(blank, "0.3.0-rc.4"); ok {
			t.Fatalf("LookupDSHBridgeVerificationForVersion(%q) MUST NOT borrow global latest A", blank)
		}
		if verified, _ := localworkspace.DSHBridgeReadOnlyVerifiedForVersion(blank, "0.3.0-rc.4"); verified {
			t.Fatalf("DSHBridgeReadOnlyVerifiedForVersion(%q) MUST NOT borrow global latest A", blank)
		}
		caps, ok := LookupRuntimeSecurityCapabilitiesForTarget("dsh", blank, "0.3.0-rc.4")
		if !ok || caps.ReadOnlySweepHardEnforced || !caps.UnverifiedIsolation {
			t.Fatalf("LookupRuntimeSecurityCapabilitiesForTarget(dsh, %q) MUST reject blank path, got %+v (ok=%v)", blank, caps, ok)
		}
		if err := ValidateReadOnlySweepRuntimeForTarget("dsh", blank, "0.3.0-rc.4"); !errors.Is(err, ErrReadOnlySweepRuntimeUnsupported) {
			t.Fatalf("ValidateReadOnlySweepRuntimeForTarget(dsh, %q) = %v, want ErrReadOnlySweepRuntimeUnsupported", blank, err)
		}
		health := OfflineRuntimeHealth(context.Background(), RuntimeDiagnostic{
			Type:           "dsh",
			Status:         "ready",
			ExecutablePath: blank,
			Version:        "0.3.0-rc.4",
			Models:         []RuntimeModel{{ID: "deepseek-official/deepseek-chat", Label: "DeepSeek Chat"}},
		})
		if health.Permissions.State != HealthStateFailed {
			t.Fatalf("OfflineRuntimeHealth with blank ExecutablePath=%q MUST fail permissions probe, got %+v", blank, health.Permissions)
		}
	}

	// Executor.Start with whitespace ExecutablePath MUST fail immediately.
	execInst := Executor{StateDirectory: t.TempDir(), RuntimeHomeRoot: t.TempDir()}
	if _, err := execInst.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "dsh",
		ExecutablePath:   "   ",
		CodexVersion:     "0.3.0-rc.4",
		WorkingDirectory: t.TempDir(),
		Prompt:           "sweep",
		Environment: map[string]string{
			"HOME":                   t.TempDir(),
			"PATH":                   dirB,
			permission.EnvPolicyMode: string(permission.PolicyModeReadOnlySweep),
		},
	}, func(context.Context, protocol.Event) error { return nil }); err == nil {
		t.Fatal("Executor.Start MUST reject whitespace ExecutablePath")
	}

	// 2. When default dsh on PATH resolves to binary B while ONLY A is verified,
	// preflight MUST fail closed (never authorize B via A)!
	if _, err := ResolveAndValidateReadOnlySweepRuntime("dsh", "", "0.3.0-rc.4", map[string]string{"PATH": dirB}); !errors.Is(err, ErrReadOnlySweepRuntimeUnsupported) {
		t.Fatalf("ResolveAndValidateReadOnlySweepRuntime(default->B, only A verified) = %v, want ErrReadOnlySweepRuntimeUnsupported", err)
	}
	if _, err := ResolveAndValidateReadOnlySweepRuntime("dsh", "dsh", "0.3.0-rc.4", map[string]string{"PATH": dirB}); !errors.Is(err, ErrReadOnlySweepRuntimeUnsupported) {
		t.Fatalf("ResolveAndValidateReadOnlySweepRuntime(dsh->B, only A verified) = %v, want ErrReadOnlySweepRuntimeUnsupported", err)
	}
	if _, err := execInst.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "dsh",
		ExecutablePath:   "dsh",
		CodexVersion:     "0.3.0-rc.4",
		WorkingDirectory: t.TempDir(),
		Prompt:           "sweep",
		Environment: map[string]string{
			"HOME":                   t.TempDir(),
			"PATH":                   dirB,
			permission.EnvPolicyMode: string(permission.PolicyModeReadOnlySweep),
		},
	}, func(context.Context, protocol.Event) error { return nil }); !errors.Is(err, ErrReadOnlySweepRuntimeUnsupported) {
		t.Fatalf("Executor.Start(dsh->B, only A verified) = %v, want ErrReadOnlySweepRuntimeUnsupported", err)
	}

	// 3. When even the default dsh binary cannot be resolved on PATH, preflight MUST fail closed.
	for _, unresolvablePath := range []string{"", t.TempDir()} {
		if _, err := ResolveAndValidateReadOnlySweepRuntime("dsh", "", "0.3.0-rc.4", map[string]string{"PATH": unresolvablePath}); !errors.Is(err, ErrReadOnlySweepRuntimeUnsupported) {
			t.Fatalf("ResolveAndValidateReadOnlySweepRuntime(unresolvable PATH=%q) = %v, want ErrReadOnlySweepRuntimeUnsupported", unresolvablePath, err)
		}
	}

	// 4. Once binary B itself is verified, default resolution to B succeeds and
	// Executor pins the exact resolved pathB into the launched native.Profile!
	localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
		BinaryPath:           pathB,
		DSHVersion:           "0.3.0-rc.4",
		BridgeVersion:        localworkspace.DSHBridgeVersion,
		ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
		ReadOnlySweep:        true,
		PreExecuteRegistered: true,
		ToolsGuardRegistered: true,
		Verified:             true,
	})
	resolved, err := ResolveAndValidateReadOnlySweepRuntime("dsh", "", "0.3.0-rc.4", map[string]string{"PATH": dirB})
	if err != nil {
		t.Fatalf("ResolveAndValidateReadOnlySweepRuntime(default->B, B verified) = %v, want nil", err)
	}
	if filepath.Clean(resolved) != filepath.Clean(pathB) {
		t.Fatalf("resolved executable = %q, want %q", resolved, pathB)
	}

	var capturedProgram string
	execOK := Executor{
		StateDirectory:  t.TempDir(),
		RuntimeHomeRoot: t.TempDir(),
		NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
			capturedProgram = profile.Program
			msgs := make(chan native.Event)
			close(msgs)
			outcomes := make(chan native.Outcome, 1)
			outcomes <- native.Outcome{Status: "completed", Output: "sweep-ok"}
			close(outcomes)
			return fakeBackend{session: &native.Run{Events: msgs, Outcome: outcomes}}, nil
		},
	}
	ex, err := execOK.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "dsh",
		ExecutablePath:   "dsh",
		CodexVersion:     "0.3.0-rc.4",
		WorkingDirectory: t.TempDir(),
		Prompt:           "sweep",
		Environment: map[string]string{
			"HOME":                   t.TempDir(),
			"PATH":                   dirB,
			"DEEPSEEK_API_KEY":       "sk-test-only",
			permission.EnvPolicyMode: string(permission.PolicyModeReadOnlySweep),
		},
		TenantID:     "t-r5",
		OwnerActorID: "u-r5",
		AgentID:      "a-r5",
		ScopeID:      "s-r5",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Executor.Start(dsh->B, B verified): %v", err)
	}
	res := <-ex.Result
	if res.Status != "completed" {
		t.Fatalf("expected completed sweep on verified B, got %+v", res)
	}
	if filepath.Clean(capturedProgram) != filepath.Clean(pathB) {
		t.Fatalf("launched profile.Program = %q, want resolved %q", capturedProgram, pathB)
	}
}

func TestDSHRound5ExecutorExitUnconfirmedFinalEmitFailureKeepsLease(t *testing.T) {
	stateDir := t.TempDir()
	genID := "gen-unconfirmed-emit-fail-1"
	genProfileDir := filepath.Join(localworkspace.DSHManagedGenerationsDir(stateDir), genID, "profiles", "linger-acp")
	if err := os.MkdirAll(genProfileDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(genProfileDir, "package.json"), []byte(`{
		"name": "dsh-profile-linger-acp",
		"private": true,
		"dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-acp-app", "@deepseek-ai/dsh-timeline"] } }
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	ptrBytes, _ := json.Marshal(localworkspace.DSHManagedActiveProfilePointer{
		Schema:       localworkspace.DSHManagedActiveProfilePointerSchema,
		GenerationID: genID,
	})
	if err := os.WriteFile(localworkspace.DSHManagedActiveProfilePointerPath(stateDir), ptrBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	var handedOffRelease func() error
	execInst := Executor{
		StateDirectory:  stateDir,
		RuntimeHomeRoot: t.TempDir(),
		NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
			handedOffRelease = profile.DSHProfileLeaseRelease
			// Emit zero text events, then complete with non-empty Output AND ExitUnconfirmed=true
			// so Executor enters the post-completion closing text emit branch.
			msgs := make(chan native.Event)
			close(msgs)
			outcomes := make(chan native.Outcome, 1)
			outcomes <- native.Outcome{
				Status:          "completed",
				Output:          "final unstreamed reply",
				ExitUnconfirmed: true,
			}
			close(outcomes)
			return fakeBackend{session: &native.Run{Events: msgs, Outcome: outcomes}}, nil
		},
	}

	ex, err := execInst.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "dsh",
		ExecutablePath:   "/bin/dsh",
		WorkingDirectory: t.TempDir(),
		Prompt:           "hello",
		Environment:      map[string]string{"HOME": t.TempDir(), "PATH": "/usr/bin:/bin"},
		TenantID:         "t1",
		OwnerActorID:     "u1",
		AgentID:          "a1",
		ScopeID:          "s1",
		TaskID:           "task-r5-emit-fail",
	}, func(context.Context, protocol.Event) error {
		return errors.New("simulated ledger emit failure")
	})
	if err != nil {
		t.Fatalf("Executor.Start: %v", err)
	}
	res := <-ex.Result
	if res.Status != "failed" || !strings.Contains(res.Error, "emit final provider output") {
		t.Fatalf("expected failed result from final emit error, got %+v", res)
	}
	if !res.CleanupUnconfirmed {
		t.Fatalf("expected CleanupUnconfirmed=true preserved on final emit failure, got %+v", res)
	}
	if handedOffRelease == nil {
		t.Fatal("expected Executor to pass DSHProfileLeaseRelease to native.Profile")
	}

	// Even though final text emit failed, G1 MUST remain leased (never prematurely closed!).
	reclaimed, inUse, rcErr := localworkspace.ReclaimUnusedDSHGeneration(stateDir, genID)
	if rcErr != nil || reclaimed || !inUse {
		t.Fatalf("final emit failure with ExitUnconfirmed MUST keep G1 leased (reclaimed=%v inUse=%v err=%v)", reclaimed, inUse, rcErr)
	}

	// Only after the reaper confirms process tree exit and invokes handedOffRelease may GC reclaim G1.
	if err := handedOffRelease(); err != nil {
		t.Fatalf("handedOffRelease: %v", err)
	}
	reclaimed, inUse, rcErr = localworkspace.ReclaimUnusedDSHGeneration(stateDir, genID)
	if rcErr != nil || !reclaimed || inUse {
		t.Fatalf("expected G1 reclaimed after handedOffRelease (reclaimed=%v inUse=%v err=%v)", reclaimed, inUse, rcErr)
	}
}
