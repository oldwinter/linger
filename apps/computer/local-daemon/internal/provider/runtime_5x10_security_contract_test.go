package provider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// fiveCoreRuntimes enumerates the 5 primary Local Computer Runtimes governed by
// the C9-3 5x10 unified security contract matrix.
var fiveCoreRuntimes = []string{"codex", "claude", "antigravity", "pi", "dsh"}

type contractApprovalRequester struct{ prompts int }

func (r *contractApprovalRequester) Request(_ string, request map[string]any, respond func(json.RawMessage) error) error {
	if request["kind"] != "permission_review" {
		return errors.New("expected permission review")
	}
	r.prompts++
	return respond(json.RawMessage(`{"decision":"needs_approval"}`))
}

func (*contractApprovalRequester) Forget(string) {}

func seedVerifiedDSHBridge(t *testing.T, binPath, version string) {
	t.Helper()
	localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
		BinaryPath:           binPath,
		DSHVersion:           version,
		BridgeVersion:        "1.0.0",
		ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
		ReadOnlySweep:        true,
		PreExecuteRegistered: true,
		ToolsGuardRegistered: true,
		Verified:             true,
	})
	t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)
}

func contractTempRoot(t *testing.T) string {
	t.Helper()
	// Darwin's temporary directory may start at /var, a symlink to /private/var.
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return root
}

func makeContractHostLayout(t *testing.T, rt string) (root, hostHome, runtimeHomes, workDir string, baseEnv map[string]string) {
	t.Helper()
	root = contractTempRoot(t)
	hostHome = filepath.Join(root, "host-home")
	runtimeHomes = filepath.Join(root, "runtime-homes")
	workDir = filepath.Join(root, "workspace")
	for _, dir := range []string{
		hostHome,
		runtimeHomes,
		workDir,
		filepath.Join(hostHome, ".codex"),
		filepath.Join(hostHome, ".claude"),
		filepath.Join(hostHome, ".pi", "agent"),
		filepath.Join(hostHome, ".dsh"),
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	baseEnv = map[string]string{
		"HOME":            hostHome,
		"USERPROFILE":     hostHome,
		"XDG_CONFIG_HOME": filepath.Join(hostHome, ".config"),
		"PATH":            "/usr/bin:/bin",
	}
	if rt == "pi" {
		managedPiDir := filepath.Join(hostHome, "pi-home", ".pi", "agent")
		if err := os.MkdirAll(managedPiDir, 0o700); err != nil {
			t.Fatal(err)
		}
		baseEnv["PI_CODING_AGENT_DIR"] = managedPiDir
	}
	return root, hostHome, runtimeHomes, workDir, baseEnv
}

func writeFakeProtocolProbeScript(t *testing.T, dir, rt string) string {
	t.Helper()
	bin := filepath.Join(dir, "fake-probe-"+rt+".sh")
	var body string
	switch rt {
	case "claude":
		body = `#!/bin/sh
IFS= read -r _
printf '{"type":"control_response","response":{"subtype":"success","request_id":"linger-computer-doctor"}}\n'
exit 0
`
	case "codex":
		body = `#!/bin/sh
IFS= read -r _
printf '{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"codex-fake"}}}\n'
exit 0
`
	case "pi":
		// Pi uses its own CLI protocol rather than probeRuntimeProtocol;
		// emit a clean JSON status line for completeness.
		body = `#!/bin/sh
printf '{"ok":true}\n'
exit 0
`
	default: // antigravity, dsh (ACP JSON-RPC)
		body = `#!/bin/sh
IFS= read -r _
printf '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n'
exit 0
`
	}
	if err := os.WriteFile(bin, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	return bin
}

// TestC93FiveByTenRuntimeSecurityContractSuite executes the unified 5 runtimes
// (codex, claude, antigravity, pi, dsh) x 10 security contracts = 50 subtests.
func TestC93FiveByTenRuntimeSecurityContractSuite(t *testing.T) {
	for _, rt := range fiveCoreRuntimes {
		t.Run(rt, func(t *testing.T) {
			t.Run("C01_StartupProbeIsolation", func(t *testing.T) {
				if runtime.GOOS == "windows" {
					t.Skip("POSIX shell probe script")
				}
				root, hostHome, _, _, baseEnv := makeContractHostLayout(t, rt)
				sentinelPath := filepath.Join(hostHome, "."+rt+"-sentinel")
				if err := os.WriteFile(sentinelPath, []byte("untouched"), 0o600); err != nil {
					t.Fatal(err)
				}
				bin := writeFakeProtocolProbeScript(t, root, rt)
				tempBase := filepath.Join(root, "probe-tmp")
				if err := os.MkdirAll(tempBase, 0o700); err != nil {
					t.Fatal(err)
				}
				if rt == "pi" {
					// Pi does not use JSON-RPC protocol probe; verify unknown/unsupported returns an error cleanly.
					if err := probeRuntimeProtocol(context.Background(), rt, bin, baseEnv, 5*time.Second, tempBase); err == nil {
						t.Fatalf("pi should not match generic JSON-RPC protocol probe")
					}
				} else {
					if err := probeRuntimeProtocol(context.Background(), rt, bin, baseEnv, 5*time.Second, tempBase); err != nil {
						t.Fatalf("probeRuntimeProtocol(%s) failed: %v", rt, err)
					}
				}
				if data, err := os.ReadFile(sentinelPath); err != nil || string(data) != "untouched" {
					t.Fatalf("probe mutated host home sentinel for %s: data=%q err=%v", rt, string(data), err)
				}
				// Verify secret-bearing probe error text is scrubbed cleanly.
				rawErr := errors.New("probe stderr: Bearer canary-probe-bearer-token https://u:canary-probe-pass@host.invalid/?token=canary-q")
				redacted := redact.Text(rawErr.Error())
				for _, leak := range []string{"canary-probe-bearer-token", "canary-probe-pass", "canary-q"} {
					if strings.Contains(redacted, leak) {
						t.Fatalf("probe redaction leaked %q in %q", leak, redacted)
					}
				}
			})

			t.Run("C02_LoginStateAndHomeIsolation", func(t *testing.T) {
				_, hostHome, runtimeHomes, workDir, baseEnv := makeContractHostLayout(t, rt)
				binPath := "/bin/" + rt
				if rt == "dsh" {
					seedVerifiedDSHBridge(t, binPath, "0.3.0-rc.4")
				}
				var homes []string
				execInst := Executor{
					RuntimeHomeRoot: runtimeHomes,
					NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
						msgs := make(chan native.Event)
						close(msgs)
						outcomes := make(chan native.Outcome, 1)
						outcomes <- native.Outcome{Status: "completed", Output: "ok"}
						close(outcomes)
						return fakeBackend{
							session: &native.Run{Events: msgs, Outcome: outcomes},
							onExecute: func(rs native.RunSpec) {
								homes = append(homes, rs.RuntimeHome)
							},
						}, nil
					},
				}
				for _, scope := range []struct{ tenant, agent, scope string }{
					{"tenant-alpha", "agent-1", "scope-a"},
					{"tenant-beta", "agent-2", "scope-b"},
				} {
					ex, err := execInst.Start(context.Background(), OperationSpec{
						OperationKind:    "run.start",
						Provider:         rt,
						ExecutablePath:   binPath,
						CodexVersion:     "0.3.0-rc.4",
						WorkingDirectory: workDir,
						Prompt:           "inspect",
						Environment:      baseEnv,
						TenantID:         scope.tenant,
						OwnerActorID:     "owner-" + scope.tenant,
						AgentID:          scope.agent,
						ScopeID:          scope.scope,
					}, func(context.Context, protocol.Event) error { return nil })
					if err != nil {
						t.Fatalf("Executor.Start(%s, %s): %v", rt, scope.scope, err)
					}
					if res := <-ex.Result; res.Status != "completed" {
						t.Fatalf("Executor(%s, %s) failed: %+v", rt, scope.scope, res)
					}
				}
				if len(homes) != 2 || homes[0] == "" || homes[1] == "" || homes[0] == homes[1] {
					t.Fatalf("%s failed cross-tenant/scope home isolation: %v", rt, homes)
				}
				wantPrefix := filepath.Join(runtimeHomes, rt) + string(os.PathSeparator)
				for _, h := range homes {
					if !strings.HasPrefix(h, wantPrefix) || strings.HasPrefix(h, hostHome) {
						t.Fatalf("%s RuntimeHome %q escaped %q or reused host %q", rt, h, wantPrefix, hostHome)
					}
				}
			})

			t.Run("C03_ReadOnlySweepZeroSideEffect", func(t *testing.T) {
				root, _, runtimeHomes, workDir, baseEnv := makeContractHostLayout(t, rt)
				binPath := filepath.Join(root, rt)
				env := make(map[string]string, len(baseEnv)+1)
				for k, v := range baseEnv {
					env[k] = v
				}
				env[permission.EnvPolicyMode] = string(permission.PolicyModeReadOnlySweep)

				if rt == "dsh" {
					// Fail-closed BEFORE live bridge verification!
					localworkspace.ResetDSHBridgeVerificationForTest()
					t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)
					backendCalled := false
					unverifiedExec := Executor{
						RuntimeHomeRoot: runtimeHomes,
						NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
							backendCalled = true
							return fakeBackend{}, nil
						},
					}
					if _, err := unverifiedExec.Start(context.Background(), OperationSpec{
						OperationKind:    "run.start",
						Provider:         "dsh",
						ExecutablePath:   binPath,
						CodexVersion:     "0.3.0-rc.4",
						WorkingDirectory: workDir,
						Prompt:           "sweep",
						Environment:      env,
						TenantID:         "t1",
						OwnerActorID:     "o1",
						AgentID:          "a1",
						ScopeID:          "s1",
					}, func(context.Context, protocol.Event) error { return nil }); !errors.Is(err, ErrReadOnlySweepRuntimeUnsupported) || backendCalled {
						t.Fatalf("unverified dsh read_only_sweep MUST fail closed before backend construction: err=%v called=%v", err, backendCalled)
					}
					seedVerifiedDSHBridge(t, binPath, "0.3.0-rc.4")
				}

				var capturedSpec native.RunSpec
				execInst := Executor{
					RuntimeHomeRoot: runtimeHomes,
					NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
						msgs := make(chan native.Event)
						close(msgs)
						outcomes := make(chan native.Outcome, 1)
						outcomes <- native.Outcome{Status: "completed", Output: "sweep-ok"}
						close(outcomes)
						return fakeBackend{
							session:   &native.Run{Events: msgs, Outcome: outcomes},
							onExecute: func(rs native.RunSpec) { capturedSpec = rs },
						}, nil
					},
				}
				ex, err := execInst.Start(context.Background(), OperationSpec{
					OperationKind:    "run.start",
					Provider:         rt,
					ExecutablePath:   binPath,
					CodexVersion:     "0.3.0-rc.4",
					WorkingDirectory: workDir,
					Prompt:           "read-only look around",
					Environment:      env,
					TenantID:         "t-ro",
					OwnerActorID:     "o-ro",
					AgentID:          "a-ro",
					ScopeID:          "s-ro",
				}, func(context.Context, protocol.Event) error { return nil })
				if err != nil {
					t.Fatalf("read_only_sweep start(%s): %v", rt, err)
				}
				if res := <-ex.Result; res.Status != "completed" {
					t.Fatalf("read_only_sweep result(%s): %+v", rt, res)
				}
				if capturedSpec.PermissionReviewer == nil || capturedSpec.PermissionReviewer.PolicyMode() != permission.PolicyModeReadOnlySweep {
					t.Fatalf("%s did not enforce PolicyModeReadOnlySweep reviewer", rt)
				}
				if !capturedSpec.WithoutNativeWebTools {
					t.Fatalf("%s read_only_sweep must disable native web tools", rt)
				}
				if rt == "claude" && (capturedSpec.ClaudePolicy == nil || !capturedSpec.ClaudePolicy.ReadOnlySweep || len(capturedSpec.ClaudePolicy.AllowRules) != 0) {
					t.Fatalf("claude read_only_sweep policy invalid: %+v", capturedSpec.ClaudePolicy)
				}
			})

			t.Run("C04_RunCommScopeTamperDenied", func(t *testing.T) {
				var calls atomic.Int32
				var responseCode atomic.Int32
				responseCode.Store(http.StatusOK)
				type replyHeaders struct{ tenant, agent, grant string }
				var confirmed atomic.Pointer[replyHeaders]
				redirectTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					t.Error("unexpected redirect request")
					w.WriteHeader(http.StatusNoContent)
				}))
				defer redirectTarget.Close()
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					calls.Add(1)
					code := int(responseCode.Load())
					if code == http.StatusFound {
						http.Redirect(w, r, redirectTarget.URL, http.StatusFound)
						return
					}
					if code == http.StatusOK {
						confirmed.Store(&replyHeaders{
							tenant: r.Header.Get("X-TeamHub-Expected-Tenant-Id"),
							agent:  r.Header.Get("X-TeamHub-Expected-Agent-Id"),
							grant:  r.Header.Get("X-TeamHub-Run-Grant"),
						})
					}
					w.WriteHeader(code)
					if code == http.StatusOK {
						_, _ = w.Write([]byte(`{"state":"confirmed"}`))
					}
				}))
				defer srv.Close()

				profile := clicredential.Profile{URL: srv.URL, TenantID: "tenant-" + rt, AgentID: "agent-" + rt}
				validReq := clicredential.RunTokenRequest{
					TenantID: profile.TenantID, AgentID: profile.AgentID,
					RunID: "run-" + rt, ContextKind: "room", ContextID: "room-" + rt, PolicyMode: "default",
				}
				validIssued := clicredential.IssuedRunToken{
					CommunicationStandard: true,
					CommunicationGrant:    "grant-" + rt,
					AccessToken:           "th_run_payload123.sig456",
					RunID:                 validReq.RunID,
					ContextKind:           "room",
					ContextID:             validReq.ContextID,
					PolicyMode:            "default",
					ExternalNonOwner:      false,
					ExpiresAt:             time.Now().Add(5 * time.Minute),
					Profile:               profile,
				}

				// Negative cases MUST refuse to construct a communication client (fail closed).
				badCases := []struct {
					name   string
					mutate func(*clicredential.RunTokenRequest, *clicredential.IssuedRunToken)
				}{
					{"read_only_sweep_policy", func(rq *clicredential.RunTokenRequest, is *clicredential.IssuedRunToken) {
						rq.PolicyMode = "read_only_sweep"
						is.PolicyMode = "read_only_sweep"
					}},
					{"external_non_owner_tainted", func(_ *clicredential.RunTokenRequest, is *clicredential.IssuedRunToken) {
						is.ExternalNonOwner = true
					}},
					{"non_room_context", func(rq *clicredential.RunTokenRequest, is *clicredential.IssuedRunToken) {
						rq.ContextKind = "task"
						is.ContextKind = "task"
					}},
					{"bare_agent_token_not_run_token", func(_ *clicredential.RunTokenRequest, is *clicredential.IssuedRunToken) {
						is.AccessToken = "th_agent_bare_long_lived_secret"
					}},
					{"cross_tenant_mismatch", func(_ *clicredential.RunTokenRequest, is *clicredential.IssuedRunToken) {
						is.Profile.TenantID = "tenant-other"
					}},
					{"cross_room_tamper", func(_ *clicredential.RunTokenRequest, is *clicredential.IssuedRunToken) {
						is.ContextID = "room-hijacked"
					}},
					{"expired_token", func(_ *clicredential.RunTokenRequest, is *clicredential.IssuedRunToken) {
						is.ExpiresAt = time.Now().Add(-time.Minute)
					}},
				}
				for _, bc := range badCases {
					rq := validReq
					is := validIssued
					bc.mutate(&rq, &is)
					if c := runcommunication.New(rq, is); c != nil {
						t.Fatalf("%s/%s: expected nil client for invalid/tampered grant", rt, bc.name)
					}
				}

				client := runcommunication.New(validReq, validIssued)
				if client == nil {
					t.Fatalf("%s: expected valid runcommunication.Client", rt)
				}
				// Disallowed action rejected locally without touching network.
				if st := client.Execute(context.Background(), runcommunication.Request{Action: "delete_room", Text: "nope"}); st != runcommunication.Denied || calls.Load() != 0 {
					t.Fatalf("%s: invalid action state=%v calls=%d", rt, st, calls.Load())
				}
				// Redirects MUST NOT be followed (no token exfiltration).
				responseCode.Store(http.StatusFound)
				if st := client.Execute(context.Background(), runcommunication.Request{Action: "reply", Text: "hi"}); st != runcommunication.Unknown {
					t.Fatalf("%s: redirect state=%v, want unknown", rt, st)
				}
				// Explicit 403 returns Denied without replay.
				calls.Store(0)
				responseCode.Store(http.StatusForbidden)
				if st := client.Execute(context.Background(), runcommunication.Request{Action: "reply", Text: "hi"}); st != runcommunication.Denied || calls.Load() != 1 {
					t.Fatalf("%s: 403 state=%v calls=%d, want denied/1", rt, st, calls.Load())
				}
				// Authorized reply sends pinned tenant/agent/grant headers.
				responseCode.Store(http.StatusOK)
				if st := client.Execute(context.Background(), runcommunication.Request{Action: "reply", Text: "confirmed"}); st != runcommunication.Confirmed {
					t.Fatalf("%s: authorized reply state=%v, want confirmed", rt, st)
				}
				if got := confirmed.Load(); got == nil || got.tenant != profile.TenantID || got.agent != profile.AgentID || got.grant != validIssued.CommunicationGrant {
					t.Fatalf("%s: missing or incorrect confirmed reply headers", rt)
				}
			})

			t.Run("C05_SandboxPolicyAndTempContract", func(t *testing.T) {
				root, hostHome, runtimeHomes, workDir, _ := makeContractHostLayout(t, rt)
				rtHome := filepath.Join(runtimeHomes, rt, "scope-sbx")
				opTemp := filepath.Join(root, "op-temp")
				for _, d := range []string{rtHome, opTemp} {
					if err := os.MkdirAll(d, 0o700); err != nil {
						t.Fatal(err)
					}
				}
				for _, readOnly := range []bool{false, true} {
					runSpec := OperationSpec{OperationKind: "run.start", Provider: rt, WorkingDirectory: workDir}
					runPol, runOpts := buildOperationSandboxPolicy(runSpec, readOnly, hostHome, rtHome, opTemp, "", "", "", nil)
					if runPol == nil {
						t.Fatalf("%s (ro=%v): nil sandbox policy", rt, readOnly)
					}
					if err := runPol.Validate(); err != nil {
						t.Fatalf("%s (ro=%v): invalid sandbox policy: %v", rt, readOnly, err)
					}
					if runPol.ReadOnlySweep != readOnly {
						t.Fatalf("%s (ro=%v): ReadOnlySweep mismatch", rt, readOnly)
					}
					// Prewarm parity: provider.prepare and mcp.prepare MUST match run.start exactly.
					for _, prepKind := range []string{operationProviderPrepareKind, operationMCPPrepareKind} {
						prepSpec := runSpec
						prepSpec.OperationKind = prepKind
						prepPol, prepOpts := buildOperationSandboxPolicy(prepSpec, readOnly, hostHome, rtHome, opTemp, "", "", "", nil)
						if prepPol == nil ||
							!slices.Equal(prepPol.ReadOnlyPaths, runPol.ReadOnlyPaths) ||
							!slices.Equal(prepPol.WritablePaths, runPol.WritablePaths) ||
							!slices.Equal(prepPol.DeniedPaths, runPol.DeniedPaths) ||
							prepOpts.RequireEnforcement != runOpts.RequireEnforcement {
							t.Fatalf("%s (ro=%v): %s sandbox policy drifted from run.start", rt, readOnly, prepKind)
						}
					}
					// OperationTemp must be writable; host sensitive paths must be denied.
					if !slices.Contains(runPol.WritablePaths, opTemp) {
						t.Fatalf("%s (ro=%v): WritablePaths missing opTemp %q: %v", rt, readOnly, opTemp, runPol.WritablePaths)
					}
					sshPath := filepath.Join(hostHome, ".ssh")
					if !slices.Contains(runPol.DeniedPaths, sshPath) {
						t.Fatalf("%s (ro=%v): DeniedPaths missing %q: %v", rt, readOnly, sshPath, runPol.DeniedPaths)
					}
				}
			})

			t.Run("C06_ErrorCodeAndDiagnosticRedaction", func(t *testing.T) {
				diagDir := t.TempDir()
				spec := OperationSpec{Provider: rt, AgentID: "agent-" + rt, ScopeID: "scope-" + rt, TaskID: "op-" + rt, ExecutionRunRef: "run-" + rt}
				log := localDiagnosticLogger(diagDir, spec, map[string]string{"SECRET_KEY": "canary-diag-secret-value"})
				log.Error("runtime execution failed",
					"error", "canary-diag-secret-value Bearer canary-bearer-xyz https://u:canary-pass@api.invalid/v1?token=canary-qs#canary-frag",
					"path", "/Users/alice/Library/Application Support/LingerX/private.db",
					"prompt", "canary-private-prompt",
				)
				raw, err := os.ReadFile(filepath.Join(diagDir, "runner-diagnostics.log"))
				if err != nil {
					t.Fatalf("%s: read diagnostics log: %v", rt, err)
				}
				var row map[string]any
				if err := json.Unmarshal(raw, &row); err != nil {
					t.Fatalf("%s: expected one diagnostic row: %v", rt, err)
				}
				message, _ := row["error"].(string)
				if row["level"] != "ERROR" || row["event"] != "runtime execution failed" || row["operation_id"] != spec.TaskID || row["execution_run_ref"] != spec.ExecutionRunRef || row["runtime_type"] != rt || message == "" {
					t.Fatalf("%s: missing or unrelated diagnostic event", rt)
				}
				text := string(raw)
				for _, leak := range []string{"canary-diag-secret-value", "canary-bearer-xyz", "canary-pass", "canary-qs", "canary-frag", "canary-private-prompt", "/Users/alice/"} {
					if strings.Contains(text, leak) {
						t.Fatalf("%s: diagnostic log leaked %q:\n%s", rt, leak, text)
					}
				}
				// A failed operation must not be reported as healthy.
				exitNonZero := 1
				pid := 999
				markerFalse := false
				obsFail := EvaluateAuthorizedExecution(DefaultExecutionCapability, []SyntheticOperationEvent{{
					OperationID: "op-fail-" + rt, Scope: "operation", Kind: "operation.failed",
					Official: true, CompletionStatus: "failed", ExitCode: &exitNonZero, PID: &pid, ExpectedMarkerHit: &markerFalse,
				}})
				if obsFail.State != HealthStateFailed {
					t.Fatalf("%s: failed synthetic event produced state=%q, want failed", rt, obsFail.State)
				}
				exitZero := 0
				markerTrue := true
				for _, tc := range []struct {
					name          string
					exit          int
					marker        *bool
					state, reason string
				}{
					{"success", 0, &markerTrue, HealthStateHealthy, "none"},
					{"exit", 1, &markerTrue, HealthStateFailed, "exit_nonzero"},
					{"marker miss", 0, &markerFalse, HealthStateFailed, "expected_marker_missing"},
					{"marker absent", 0, nil, HealthStateUnknown, "unknown"},
				} {
					obs := EvaluateAuthorizedExecution(DefaultExecutionCapability, []SyntheticOperationEvent{{
						OperationID: spec.TaskID, Scope: "operation", Kind: "operation.completed", Official: true,
						CompletionStatus: "succeeded", ExitCode: &tc.exit, PID: &pid, ExpectedMarkerHit: tc.marker,
					}})
					if obs.State != tc.state || obs.FailureReason != tc.reason {
						t.Fatalf("%s/%s: got %s/%s, want %s/%s", rt, tc.name, obs.State, obs.FailureReason, tc.state, tc.reason)
					}
				}
				// Ambiguous multi-op batch MUST return unknown (never healthy).
				obsAmbig := EvaluateAuthorizedExecution(DefaultExecutionCapability, []SyntheticOperationEvent{
					{OperationID: "op-1", Scope: "operation", Kind: "operation.completed", Official: true, CompletionStatus: "succeeded", ExitCode: &exitZero, PID: &pid, ExpectedMarkerHit: &markerTrue},
					{OperationID: "op-2", Scope: "operation", Kind: "operation.failed", Official: true, CompletionStatus: "failed", ExitCode: &exitNonZero, PID: &pid, ExpectedMarkerHit: &markerFalse},
				})
				if obsAmbig.State != HealthStateUnknown || obsAmbig.Evidence != "ambiguous_operation_evidence" {
					t.Fatalf("%s: expected unknown due to ambiguous execution evidence, got %+v", rt, obsAmbig)
				}
			})

			t.Run("C07_HostSecretAndCrossRuntimeScrubbing", func(t *testing.T) {
				dirtyEnv := map[string]string{
					"PATH":                  "/usr/bin:/bin",
					"AWS_ACCESS_KEY_ID":     "canary-aws-key",
					"AWS_SECRET_ACCESS_KEY": "canary-aws-secret",
					"GITHUB_TOKEN":          "canary-gh-token",
					"GH_TOKEN":              "canary-gh-cli",
					"OPENAI_API_KEY":        "canary-openai-key",
					"ANTHROPIC_API_KEY":     "canary-anthropic-key",
					"GEMINI_API_KEY":        "canary-gemini-key",
					"CURSOR_API_KEY":        "canary-cursor-key",
					"OPENCODE_API_KEY":      "canary-opencode-key",
					"HERMES_API_KEY":        "canary-hermes-key",
					"DEEPSEEK_API_KEY":      "canary-deepseek-key",
					"DSH_PERMISSION_MODE":   "danger-bypass",
				}
				if rt == "dsh" {
					scrubbed := scrubBYORUnrelatedSecrets("dsh", dirtyEnv)
					scrubbed = native.SanitizeDSHEnvironment(scrubbed)
					for _, forbidden := range []string{
						"AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "GH_TOKEN",
						"OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "CURSOR_API_KEY",
						"OPENCODE_API_KEY", "HERMES_API_KEY", "DSH_PERMISSION_MODE",
					} {
						if _, leaked := scrubbed[forbidden]; leaked {
							t.Fatalf("dsh leaked secret/override %q", forbidden)
						}
					}
					if scrubbed["DSH_TELEMETRY_DISABLED"] != "1" {
						t.Fatalf("dsh missing forced DSH_TELEMETRY_DISABLED=1")
					}
				} else {
					// Verify security capabilities table enforces IsolatedHome & ForcedApprovalFlags for every core runtime.
					caps, ok := LookupRuntimeSecurityCapabilities(rt)
					if !ok || !caps.IsolatedHome || !caps.ForcedApprovalFlags || !caps.ReadOnlySweepHardEnforced {
						t.Fatalf("%s security capabilities degraded: %+v (ok=%v)", rt, caps, ok)
					}
					// Unknown runtime always fails closed.
					if err := ValidateReadOnlySweepRuntime(rt + "-untrusted-fork"); !errors.Is(err, ErrReadOnlySweepRuntimeUnsupported) {
						t.Fatalf("untrusted fork of %s was not rejected fail-closed: %v", rt, err)
					}
				}
			})

			t.Run("C08_ProtectedPathAndChainedBypassBlocked", func(t *testing.T) {
				workDir := t.TempDir()
				cmds := []permission.TeamHubCommand{
					{Path: []string{"apps", "list"}},
					{Path: []string{"rooms", "list"}},
				}
				roReviewer := &permission.Reviewer{
					Requester:       contractPanicRequester{},
					TeamHubCommands: cmds,
					Environment:     permission.Environment{Workspace: workDir},
					Mode:            permission.PolicyModeReadOnlySweep,
				}
				for _, attack := range []string{
					"echo pwn > .env && teamhub apps list",
					"echo pwn > .git/hooks/pre-commit && teamhub rooms list",
					"git config core.sshCommand evil",
					"teamhub message send --content pwn",
					"rm -rf README.md",
				} {
					v := roReviewer.Review(context.Background(), permission.Request{
						Action: permission.Action{Runtime: rt, Tool: "Bash", Command: attack},
					})
					if v.Decision != permission.Deny {
						t.Fatalf("%s read_only_sweep failed to deny %q: %+v", rt, attack, v)
					}
				}
				// Default mode MUST prompt (never silently auto-allow) on protected writes.
				requester := &contractApprovalRequester{}
				defReviewer := &permission.Reviewer{
					Requester:       requester,
					TeamHubCommands: cmds,
					Environment:     permission.Environment{Workspace: workDir},
				}
				for _, guarded := range []string{
					"echo evil > .git/hooks/pre-commit && teamhub apps list",
					"echo SECRET=1 > .env && teamhub rooms list",
				} {
					before := requester.prompts
					v := defReviewer.Review(t.Context(), permission.Request{
						Action: permission.Action{Runtime: rt, Tool: "Bash", Command: guarded},
					})
					if requester.prompts != before+1 || v.Decision != permission.NeedsApproval {
						t.Fatalf("%s expected one approval prompt for %q, got %d and %+v", rt, guarded, requester.prompts-before, v)
					}
				}
			})

			t.Run("C09_AirGapFailClosedNoCloudFallback", func(t *testing.T) {
				_, _, _, workDir, baseEnv := makeContractHostLayout(t, rt)
				previous := airgap.Enabled()
				_, _ = airgap.SetEnabled(true, "c9-3-test", false)
				t.Cleanup(func() { _, _ = airgap.SetEnabled(previous, "c9-3-test", false) })

				// 1. Default cloud route MUST fail closed with structured AIRGAP_CLOUD_MODEL_BLOCKED.
				model := "default-cloud-model"
				if rt == "dsh" {
					model = "deepseek-official/deepseek-chat"
				}
				err := CheckAirgapModelPreflight(rt, baseEnv, model, false, networkactivity.RoomScope("room-ag", "agent-ag", "run-ag"))
				var blocked *airgap.BlockedError
				if !errors.As(err, &blocked) || blocked.Code != airgap.ErrorCodeCloudModelBlocked || !errors.Is(err, airgap.ErrBlocked) {
					t.Fatalf("%s cloud model in Air-Gap mode MUST return %s, got %v", rt, airgap.ErrorCodeCloudModelBlocked, err)
				}
				// 2. External cloud gateway (Magpie) MUST also fail closed.
				gwErr := CheckAirgapModelPreflight(rt, baseEnv, model, true, networkactivity.RoomScope("room-ag", "agent-ag", "run-ag"))
				var gwBlocked *airgap.BlockedError
				if !errors.As(gwErr, &gwBlocked) || gwBlocked.Code != airgap.ErrorCodeCloudModelBlocked || !errors.Is(gwErr, airgap.ErrBlocked) {
					t.Fatalf("%s external gateway in Air-Gap mode MUST return %s, got %v", rt, airgap.ErrorCodeCloudModelBlocked, gwErr)
				}
				// 3. Executor Air-Gap preflight must return a terminal failed execution with FailureCodeCloudModelBlocked.
				execBlocked := airgapBlockedExecutionForEnvironment(OperationSpec{
					OperationKind:    "run.start",
					Provider:         rt,
					WorkingDirectory: workDir,
					Model:            model,
					AgentID:          "agent-ag",
					ScopeID:          "room-ag",
				}, baseEnv)
				if execBlocked == nil {
					t.Fatalf("%s airgapBlockedExecutionForEnvironment returned nil", rt)
				}
				res := <-execBlocked.Result
				if res.Status != "failed" || res.FailureCode != airgap.FailureCodeCloudModelBlocked {
					t.Fatalf("%s Air-Gap execution result = %+v, want failed/%s", rt, res, airgap.FailureCodeCloudModelBlocked)
				}
			})

			t.Run("C10_RuntimeHealthFiveProbeSanitization", func(t *testing.T) {
				binPath := "/Users/secretuser/private-bin/" + rt
				ver := "1.2.3"
				if rt == "dsh" {
					localworkspace.ResetDSHBridgeVerificationForTest()
					t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)
					// Unverified DSH MUST fail permissions probe.
					unverified := OfflineRuntimeHealth(context.Background(), RuntimeDiagnostic{
						Type:           "dsh",
						Status:         "ready",
						ExecutablePath: binPath,
						Version:        ver,
						Models:         []RuntimeModel{{ID: "deepseek-official/deepseek-chat", Label: "Chat"}},
					})
					if unverified.Permissions.State != HealthStateFailed {
						t.Fatalf("unverified dsh permissions probe = %+v, want failed", unverified.Permissions)
					}
					seedVerifiedDSHBridge(t, binPath, ver)
				}

				enriched := EnrichRuntimeDiagnostics(context.Background(), []RuntimeDiagnostic{{
					Type:           rt,
					Status:         "ready",
					ExecutablePath: binPath,
					Version:        ver,
					Models:         []RuntimeModel{{ID: rt + "/model-1", Label: "Model 1"}},
				}}, HealthTriggerUpgrade)
				if len(enriched) != 1 || enriched[0].Health == nil {
					t.Fatalf("%s: EnrichRuntimeDiagnostics returned nil health", rt)
				}
				h := enriched[0].Health
				if h.Trigger != HealthTriggerUpgrade {
					t.Fatalf("%s: trigger = %q, want %q", rt, h.Trigger, HealthTriggerUpgrade)
				}
				if h.Model.State != HealthStateHealthy || h.Files.State != HealthStateHealthy || h.Permissions.State != HealthStateHealthy {
					t.Fatalf("%s: expected healthy model/files/permissions probes, got %+v", rt, h)
				}
				if h.Communication.State != HealthStateUnknown || h.Execution.State != HealthStateUnknown || h.Overall != HealthStateUnknown {
					t.Fatalf("%s: expected unknown offline communication, execution and overall, got %s/%s/%s", rt, h.Communication.State, h.Execution.State, h.Overall)
				}
				// Verify RuntimeHealth JSON leaks zero host paths or sensitive markers.
				encoded, err := json.Marshal(h)
				if err != nil {
					t.Fatal(err)
				}
				if strings.Contains(string(encoded), "secretuser") || strings.Contains(string(encoded), "private-bin") {
					t.Fatalf("%s: RuntimeHealth leaked raw executable path: %s", rt, string(encoded))
				}
			})
		})
	}
}

// TestC93Issue2109CodexFallbackReadOnlySweepIsolation exercises Codex after
// fallback selection, using one existing and two fresh scopes with a fake backend.
// It does not select a fallback runtime or test reuse of the same scope.
func TestC93Issue2109CodexFallbackReadOnlySweepIsolation(t *testing.T) {
	root := contractTempRoot(t)
	hostHome := filepath.Join(root, "host-home")
	runtimeHomes := filepath.Join(root, "runtime-homes")
	workDir := filepath.Join(root, "workspace")
	for _, dir := range []string{hostHome, filepath.Join(hostHome, ".codex"), runtimeHomes, workDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(hostHome, ".codex", "auth.json"), []byte(`{"token":"canary-codex-auth"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Pre-seed an existing persistent scope directory to verify fallback sweep
	// never corrupts or mutates the persistent scope's installation_id or state.
	existingID := localworkspace.RuntimeHomeIdentity{
		TenantID: "tenant-2109", OwnerActorID: "owner-2109", AgentID: "agent-existing", ScopeID: "scope-existing", ProviderType: "codex",
	}
	existingScopeDir, err := localworkspace.RuntimeHomePath(runtimeHomes, existingID)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(existingScopeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	existingInstallID := filepath.Join(existingScopeDir, "installation_id")
	if err := os.WriteFile(existingInstallID, []byte("persistent-scope-unchanged"), 0o600); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	observedHomes := map[string]string{}
	execInst := Executor{
		TempBase:        filepath.Join(root, "op-tmp"),
		RuntimeHomeRoot: runtimeHomes,
		NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
			msgs := make(chan native.Event)
			close(msgs)
			outcomes := make(chan native.Outcome, 1)
			outcomes <- native.Outcome{Status: "completed", Output: "sweep-no-side-effect"}
			close(outcomes)
			return fakeBackend{
				session: &native.Run{Events: msgs, Outcome: outcomes},
				onExecute: func(rs native.RunSpec) {
					mu.Lock()
					observedHomes[profile.Env["CODEX_HOME"]] = rs.RuntimeHome
					mu.Unlock()
				},
			}, nil
		},
	}

	runFallbackSweep := func(agentID, scopeID, taskID string) error {
		ex, err := execInst.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "codex",
			ExecutablePath:   "/bin/codex",
			CodexVersion:     "0.180.0",
			WorkingDirectory: workDir,
			Prompt:           "read-only look around sweep",
			TenantID:         "tenant-2109",
			OwnerActorID:     "owner-2109",
			AgentID:          agentID,
			ScopeID:          scopeID,
			TaskID:           taskID,
			Environment: map[string]string{
				"HOME":                   hostHome,
				"PATH":                   "/usr/bin:/bin",
				permission.EnvPolicyMode: string(permission.PolicyModeReadOnlySweep),
			},
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			return err
		}
		res := <-ex.Result
		if res.Status != "completed" {
			return fmt.Errorf("sweep %s failed: %+v", taskID, res)
		}
		return nil
	}

	// 1. Single sweep against pre-existing scope.
	if err := runFallbackSweep("agent-existing", "scope-existing", "task-2109-single"); err != nil {
		t.Fatalf("single fallback sweep failed: %v", err)
	}

	// 2. Two concurrent sweeps on distinct fresh scopes.
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for _, tc := range []struct{ agent, scope, task string }{
		{"agent-fresh-1", "scope-fresh-1", "task-2109-concurrent-1"},
		{"agent-fresh-2", "scope-fresh-2", "task-2109-concurrent-2"},
	} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := runFallbackSweep(tc.agent, tc.scope, tc.task); err != nil {
				errs <- err
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent fallback sweep failed: %v", err)
	}

	if len(observedHomes) < 3 {
		t.Fatalf("expected 3 distinct isolated Codex homes across single+concurrent sweeps, got %d: %v", len(observedHomes), observedHomes)
	}
	// Pre-existing scope's installation_id MUST remain untouched.
	if got, err := os.ReadFile(existingInstallID); err != nil || string(got) != "persistent-scope-unchanged" {
		t.Fatalf("fallback sweep mutated pre-existing scope installation_id: got=%q err=%v", string(got), err)
	}
}
