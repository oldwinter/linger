package provider

import (
	"path/filepath"
	"slices"
	"testing"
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

	policy, _ := buildOperationSandboxPolicy(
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
