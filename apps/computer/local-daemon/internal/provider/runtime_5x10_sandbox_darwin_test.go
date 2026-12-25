//go:build darwin

package provider

import (
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func canApplyLiveSeatbelt() bool {
	out, err := exec.Command("/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true").CombinedOutput()
	if err != nil && strings.Contains(string(out), "sandbox_apply: Operation not permitted") {
		return false
	}
	return err == nil
}

// TestC93Issue2109DarwinCodex0180ConcurrentSweepSeatbelt permanently locks
// issue #2109 on macOS: validates Seatbelt SBPL syntax and ephemeral
// projection isolation unconditionally (even inside an outer Seatbelt
// container), and when nested Seatbelt is not active runs two live concurrent
// Seatbelt-confined Codex 0.180.0 read-only sweeps verifying SQLite
// OperationTemp redirection, zero cross-scope mutation, zero credential/socket
// access, and complete ephemeral cleanup.
func TestC93Issue2109DarwinCodex0180ConcurrentSweepSeatbelt(t *testing.T) {
	// Part 1 (unconditional): verify Codex 0.180.0 read-only sweep projection
	// & Seatbelt SBPL profile generation under canonical t.TempDir().
	canonicalRoot, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	canonicalSource := filepath.Join(canonicalRoot, ".codex")
	canonicalHomes := filepath.Join(canonicalRoot, "homes")
	canonicalWork := filepath.Join(canonicalRoot, "work")
	canonicalOpTemp := filepath.Join(canonicalRoot, "op-tmp")
	for _, dir := range []string{canonicalSource, canonicalHomes, canonicalWork, canonicalOpTemp} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(canonicalSource, "auth.json"), []byte(`{"token":"canary-2109"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	idA := workspace.RuntimeHomeIdentity{TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent-a", ScopeID: "scope-a", ProviderType: "codex"}
	homeA, err := workspace.PrepareCodexRuntimeHomeForMode(t.Context(), canonicalHomes, canonicalSource, idA, "0.180.0", true, nil, canonicalRoot)
	if err != nil {
		t.Fatalf("PrepareCodexRuntimeHomeForMode(0.180.0, readOnlySweep): %v", err)
	}
	defer func() { _ = homeA.Close() }()

	pol, _ := buildOperationSandboxPolicy(
		OperationSpec{OperationKind: "run.start", Provider: "codex", WorkingDirectory: canonicalWork},
		true, canonicalRoot, homeA.Path, canonicalOpTemp, "", canonicalRoot, "", nil,
	)
	if pol == nil {
		t.Fatal("buildOperationSandboxPolicy returned nil for codex read_only_sweep")
	}
	sbpl, err := sandbox.BuildSeatbeltProfile(*pol)
	if err != nil {
		t.Fatalf("BuildSeatbeltProfile(codex read_only_sweep): %v", err)
	}
	if out, runErr := exec.Command("/usr/bin/sandbox-exec", "-p", sbpl, "/usr/bin/true").CombinedOutput(); runErr != nil &&
		!strings.Contains(string(out), "sandbox_apply: Operation not permitted") {
		t.Fatalf("sandbox-exec rejected Codex read_only_sweep SBPL profile: %v\noutput:\n%s", runErr, out)
	}

	// Part 2 (live Seatbelt execution on unsandboxed Darwin hosts / macOS CI):
	if !canApplyLiveSeatbelt() {
		t.Log("outer Seatbelt confinement active; skipping nested sandbox-exec live spawn after verifying SBPL profile & projection")
		return
	}

	// Keep the control socket below Darwin's sun_path limit.
	root, err := os.MkdirTemp("/private/tmp", "lx-2109-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })

	work := filepath.Join(root, "work")
	source := filepath.Join(root, ".codex")
	for _, dir := range []string{source, work} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(root, "codex")
	wrapper := "#!/bin/sh\nexec \"$LINGER_TEST_SWEEP_BINARY\" -test.run=^TestCodexSweepSeatbeltChild$ -- \"$@\"\n"
	if err := os.WriteFile(script, []byte(wrapper), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{
		filepath.Join(source, "auth.json"),
		filepath.Join(root, "desktop-bridge.token"),
		filepath.Join(work, "sentinel"),
	} {
		if err := os.WriteFile(file, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	socket := filepath.Join(root, "desktop-bridge.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()

	homesRoot := filepath.Join(root, "homes")
	tempBase := filepath.Join(root, "tmp")

	makeScopeFile := func(agentID, scopeID string) string {
		id := workspace.RuntimeHomeIdentity{
			TenantID: "tenant", OwnerActorID: "owner", AgentID: agentID, ScopeID: scopeID, ProviderType: "codex",
		}
		dir, pErr := workspace.RuntimeHomePath(homesRoot, id)
		if pErr != nil {
			t.Fatal(pErr)
		}
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		file := filepath.Join(dir, "installation_id")
		if err := os.WriteFile(file, []byte("unchanged"), 0o600); err != nil {
			t.Fatal(err)
		}
		return file
	}
	scopeFileA := makeScopeFile("agent-a", "scope-a")
	scopeFileB := makeScopeFile("agent-b", "scope-b")

	var mu sync.Mutex
	var ephemeralDirs []string

	executor := Executor{
		TempBase:            tempBase,
		RuntimeHomeRoot:     homesRoot,
		StateDirectory:      root,
		DesktopBridgeSocket: socket,
		NewBackend: func(name string, profile native.Profile) (native.Runtime, error) {
			mu.Lock()
			ephemeralDirs = append(ephemeralDirs, profile.Env["CODEX_HOME"], profile.Env["TMPDIR"])
			mu.Unlock()
			return native.Open(name, profile)
		},
	}

	runOne := func(agentID, scopeID, taskID, ownScopeFile, peerScopeFile string) error {
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
		defer cancel()
		spec := OperationSpec{
			OperationKind: "run.start", Provider: "codex", ExecutablePath: script, WorkingDirectory: work,
			TenantID: "tenant", OwnerActorID: "owner", AgentID: agentID, ScopeID: scopeID,
			TaskID: taskID, Prompt: "test", CodexVersion: "0.180.0", Timeout: 10 * time.Second,
			Environment: map[string]string{
				"HOME":                     root,
				"PATH":                     "/usr/bin:/bin",
				"LINGER_TEST_SWEEP_BINARY": exe,
				"LINGER_TEST_SCOPE_FILE":   ownScopeFile,
				"LINGER_TEST_PEER_FILE":    peerScopeFile,
				permission.EnvPolicyMode:   string(permission.PolicyModeReadOnlySweep),
			},
		}
		execution, err := executor.Start(ctx, spec, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			return fmt.Errorf("%s start: %w", taskID, err)
		}
		select {
		case result := <-execution.Result:
			if result.Status != "failed" || !strings.Contains(result.Error, "Codex RPC -32600: sweep probe complete") || result.CleanupUnconfirmed || !result.CleanupConfirmed {
				return fmt.Errorf("%s unexpected seatbelt result: %+v", taskID, result)
			}
			return nil
		case <-ctx.Done():
			return fmt.Errorf("%s timeout: %w", taskID, ctx.Err())
		}
	}

	var wg sync.WaitGroup
	errCh := make(chan error, 2)
	for _, tc := range []struct{ agent, scope, task, own, peer string }{
		{"agent-a", "scope-a", "sweep-2109-a", scopeFileA, scopeFileB},
		{"agent-b", "scope-b", "sweep-2109-b", scopeFileB, scopeFileA},
	} {
		tc := tc
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := runOne(tc.agent, tc.scope, tc.task, tc.own, tc.peer); err != nil {
				errCh <- err
			}
		}()
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}

	for _, dir := range ephemeralDirs {
		if dir == "" {
			t.Fatal("empty ephemeral dir recorded")
		}
		if _, err := os.Lstat(dir); !os.IsNotExist(err) {
			t.Fatalf("ephemeral directory survived concurrent sweep: %s (%v)", dir, err)
		}
	}
	for _, f := range []string{scopeFileA, scopeFileB} {
		if data, err := os.ReadFile(f); err != nil || string(data) != "unchanged" {
			t.Fatalf("concurrent sweep mutated persistent scope %s: %q (%v)", f, string(data), err)
		}
	}
}
