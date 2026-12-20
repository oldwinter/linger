package provider

import (
	"path/filepath"
	"runtime"
	"slices"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestBuildOperationSandboxPolicyIsolatesDesktopBridge(t *testing.T) {
	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "workspace")
	runtimeHome := filepath.Join(root, "runtime-home")
	opTemp := filepath.Join(root, "op-temp")
	stateDir := filepath.Join(root, "state")
	bridgeSock := filepath.Join(root, "lx-db-501-0123456789abcdef", "desktop-bridge.sock")

	spec := OperationSpec{
		OperationKind:    "run.start",
		Provider:         "claude",
		WorkingDirectory: workDir,
	}

	policy, opts := buildOperationSandboxPolicy(
		spec,
		false,
		hostHome,
		runtimeHome,
		opTemp,
		"",
		stateDir,
		bridgeSock,
		nil,
	)
	if policy == nil {
		t.Fatal("expected non-nil sandbox policy for run.start")
	}
	if opts.RequireEnforcement != (runtime.GOOS == "darwin") {
		t.Fatal("sandbox enforcement requirement did not match the active platform")
	}
	if err := policy.Validate(); err != nil {
		t.Fatalf("policy.Validate: %v", err)
	}
	for _, wantDenied := range []string{
		bridgeSock,
		filepath.Join(filepath.Dir(bridgeSock), "desktop-bridge.token"),
		filepath.Dir(bridgeSock),
		filepath.Join(stateDir, "desktop-bridge.sock"),
		filepath.Join(stateDir, "desktop-bridge.token"),
	} {
		if !slices.Contains(policy.DeniedPaths, wantDenied) {
			t.Fatalf("policy.DeniedPaths missing %q: %v", wantDenied, policy.DeniedPaths)
		}
	}
	for _, wantSock := range []string{
		bridgeSock,
		filepath.Join(stateDir, "desktop-bridge.sock"),
	} {
		if !slices.Contains(policy.DeniedUnixSockets, wantSock) {
			t.Fatalf("policy.DeniedUnixSockets missing %q: %v", wantSock, policy.DeniedUnixSockets)
		}
	}
}

func TestBuildOperationSandboxPolicyAntigravityReadOnlySweep(t *testing.T) {
	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "workspace")
	runtimeHome := filepath.Join(root, "runtime-home")
	opTemp := filepath.Join(root, "op-temp")
	stateDir := filepath.Join(root, "state")

	spec := OperationSpec{
		OperationKind:    "run.start",
		Provider:         "antigravity",
		WorkingDirectory: workDir,
	}

	policy, opts := buildOperationSandboxPolicy(
		spec,
		true,
		hostHome,
		runtimeHome,
		opTemp,
		"",
		stateDir,
		"",
		nil,
	)
	if policy == nil || !policy.ReadOnlySweep {
		t.Fatalf("expected ReadOnlySweep policy, got %+v", policy)
	}
	if opts.RequireEnforcement != (runtime.GOOS == "darwin") {
		t.Fatal("sandbox enforcement requirement did not match the active platform")
	}
	if err := policy.Validate(); err != nil {
		t.Fatalf("policy.Validate: %v", err)
	}
	for _, wantRO := range []string{workDir, runtimeHome} {
		if !slices.Contains(policy.ReadOnlyPaths, wantRO) {
			t.Fatalf("policy.ReadOnlyPaths missing %q: %v", wantRO, policy.ReadOnlyPaths)
		}
	}
	if !slices.Equal(policy.WritablePaths, []string{opTemp}) {
		t.Fatalf("policy.WritablePaths = %v, want [%s]", policy.WritablePaths, opTemp)
	}
}

func TestClassifyAntigravityEarlyExitAsExecutionFailed(t *testing.T) {
	exitCode := 1
	diag := native.RuntimeFailureDiagnostics{ExitCode: &exitCode}
	classified := ClassifyExecutionFailure("antigravity", "1.5.30", "failed", "", diag)
	if classified.Code != "execution_failed" || classified.RuntimeType != "antigravity" || classified.RuntimeVersion != "1.5.30" {
		t.Fatalf("classified = %+v, want code=execution_failed runtime_type=antigravity runtime_version=1.5.30", classified)
	}
	detail := FormatFailureDetail("Antigravity exited before ACP handshake completed", diag)
	if detail != "Antigravity exited before ACP handshake completed (exit code 1)" {
		t.Fatalf("FormatFailureDetail = %q", detail)
	}
}
