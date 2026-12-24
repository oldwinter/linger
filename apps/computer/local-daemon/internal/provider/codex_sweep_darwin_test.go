//go:build darwin

package provider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestP0CodexSweepDiagnostics(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	source, homes := filepath.Join(root, ".codex"), filepath.Join(root, "homes")
	if err := os.Mkdir(source, 0o700); err != nil {
		t.Fatal(err)
	}
	id := workspace.RuntimeHomeIdentity{TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "scope", ProviderType: "codex"}
	scope, err := workspace.RuntimeHomePath(homes, id)
	if err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(root, "linked-state")
	if err := os.Symlink(root, alias); err != nil {
		t.Fatal(err)
	}
	if bad, err := workspace.PrepareCodexRuntimeHomeForMode(t.Context(), filepath.Join(alias, "homes"), source, id, "0.180.0", true, nil, root); err == nil {
		_ = bad.Close()
		t.Fatal("sweep accepted a noncanonical state directory")
	}
	home, err := workspace.PrepareCodexRuntimeHomeForMode(t.Context(), homes, source, id, "0.180.0", true, nil, root)
	if err != nil {
		t.Fatal(err)
	}
	defer home.Close()
	persistent := filepath.Join(scope, "runner-diagnostics.log")
	transient := filepath.Join(home.Path, "runner-diagnostics.log")
	spec := OperationSpec{Provider: "codex", AgentID: id.AgentID, ScopeID: id.ScopeID, TaskID: "diag-op", ExecutionRunRef: "diag-run"}
	log := localDiagnosticLogger(home.Path, spec, map[string]string{"API_KEY": "synthetic-key"})
	log.Error("sweep failed",
		"error", "synthetic-key Bearer private-value https://mock-user:mock-pass@example.invalid/route?token=query-data#fragment password=hidden-value /private/tmp/mock-scope/auth.json",
		"reason", "open:/Users/fixture-user/Library/Application Support/hidden-home/private.db",
		"cause", "stat:/Volumes/Secret Drive/hidden-volume/secret",
		"prompt", "private-prompt",
	)
	if _, err := os.Lstat(transient); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("disposable diagnostic: %v", err)
	}
	for _, other := range []OperationSpec{
		{Provider: "codex", AgentID: "other", ScopeID: id.ScopeID},
		{Provider: "codex", AgentID: id.AgentID, ScopeID: "other"},
		{Provider: "claude", AgentID: id.AgentID, ScopeID: id.ScopeID},
	} {
		localDiagnosticLogger(home.Path, other, nil).Info("unrelated operation")
	}
	unrelated, err := os.ReadFile(transient)
	if err != nil || strings.Count(string(unrelated), "unrelated operation") != 3 {
		t.Fatalf("misrouted unrelated entries: %v", err)
	}
	// Recovery must also handle a sealed directory left by the projection.
	sealed := filepath.Join(home.Path, "sealed")
	if err := os.Mkdir(sealed, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sealed, "config"), []byte("managed"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(sealed, 0o500); err != nil {
		t.Fatal(err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(home.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("sweep home survived close: %v", err)
	}
	data, err := os.ReadFile(persistent)
	if err != nil {
		t.Fatal(err)
	}
	var row map[string]any
	if err := json.Unmarshal(data, &row); err != nil {
		t.Fatalf("expected only the matching entry: %v", err)
	}
	if row["event"] != "sweep failed" || row["operation_id"] != spec.TaskID || row["agent_id"] != id.AgentID ||
		row["execution_run_ref"] != spec.ExecutionRunRef || !strings.Contains(string(data), "https://example.invalid/route") {
		t.Fatal("lost redacted, correlated sweep diagnostic")
	}
	for _, secret := range []string{"synthetic-key", "private-value", "mock-user", "mock-pass", "query-data", "fragment", "hidden-value", "private-prompt", "mock-scope", "fixture-user", "hidden-home", "hidden-volume"} {
		if strings.Contains(string(data), secret) {
			t.Errorf("diagnostic leaked %s", secret)
		}
	}
}

func TestP0CodexSweepExecutorSeatbelt(t *testing.T) {
	// Keep the control socket below Darwin's sun_path limit.
	root, err := os.MkdirTemp("/private/tmp", "lx-cs-")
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
	wrapper := `#!/bin/sh
exec "$LINGER_TEST_SWEEP_BINARY" -test.run=^TestCodexSweepSeatbeltChild$ -- "$@"
`
	if err := os.WriteFile(script, []byte(wrapper), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{filepath.Join(source, "auth.json"), filepath.Join(root, "desktop-bridge.token"), filepath.Join(work, "sentinel")} {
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
	var projected, temp string
	var rejectStorage bool
	executor := Executor{
		TempBase: filepath.Join(root, "tmp"), RuntimeHomeRoot: filepath.Join(root, "homes"),
		StateDirectory: root, DesktopBridgeSocket: socket,
		NewBackend: func(name string, profile native.Profile) (native.Runtime, error) {
			projected, temp = profile.Env["CODEX_HOME"], profile.Env["TMPDIR"]
			if rejectStorage {
				if err := os.Symlink(filepath.Join(work, "sentinel"), filepath.Join(projected, "installation_id")); err != nil {
					return nil, err
				}
			}
			return native.Open(name, profile)
		},
	}
	spec := OperationSpec{
		OperationKind: "run.start", Provider: "codex", ExecutablePath: script, WorkingDirectory: work,
		TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "scope",
		TaskID: "sweep-op", Prompt: "test", CodexVersion: "0.180.0", Timeout: 10 * time.Second,
		Environment: map[string]string{
			"HOME": root, "PATH": "/usr/bin:/bin", "LINGER_TEST_SWEEP_BINARY": exe,
			permission.EnvPolicyMode: string(permission.PolicyModeReadOnlySweep),
		},
	}
	identity := workspace.RuntimeHomeIdentity{TenantID: spec.TenantID, OwnerActorID: spec.OwnerActorID,
		AgentID: spec.AgentID, ScopeID: spec.ScopeID, ProviderType: spec.Provider}
	scope, err := workspace.RuntimeHomePath(executor.RuntimeHomeRoot, identity)
	if err != nil {
		t.Fatal(err)
	}
	identity.ScopeID = "peer"
	peer, err := workspace.PrepareCodexRuntimeHomeForMode(t.Context(), executor.RuntimeHomeRoot, source, identity, spec.CodexVersion, true, nil, root)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := peer.Close(); err != nil {
			t.Error(err)
		}
	}()
	scopeFile := filepath.Join(scope, "installation_id")
	peerFile := filepath.Join(peer.Path, "installation_id")
	if err := os.MkdirAll(scope, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{scopeFile, peerFile} {
		if err := os.WriteFile(path, []byte("unchanged"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	spec.Environment["LINGER_TEST_SCOPE_FILE"] = scopeFile
	spec.Environment["LINGER_TEST_PEER_FILE"] = peerFile
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	execution, err := executor.Start(ctx, spec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	select {
	case result := <-execution.Result:
		if result.Status != "failed" || !strings.Contains(result.Error, "Codex RPC -32600: sweep probe complete") || result.CleanupUnconfirmed || !result.CleanupConfirmed {
			t.Fatalf("expected controlled refusal after all Seatbelt checks: %+v", result)
		}
		assertSweepPrivacy(t, result.Error, result.PublicDetail)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	native.FlushTimings()
	log, err := os.ReadFile(filepath.Join(scope, "runner-diagnostics.log"))
	if err != nil || !strings.Contains(string(log), "sweep probe complete") || !strings.Contains(string(log), spec.TaskID) {
		t.Fatalf("missing original scope failure diagnostic: %v", err)
	}
	assertSweepPrivacy(t, string(log))
	assertSweepReleased(t, projected, temp)

	// Inject a disallowed alias after projection, before native.Start. No
	// provider event may precede this failure, and the wire needs a reason.
	rejectStorage = true
	spec.TaskID = "storage-refusal"
	execution, err = executor.Start(ctx, spec, func(context.Context, protocol.Event) error {
		t.Error("unexpected provider event on storage rejection")
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case result := <-execution.Result:
		if result.Status != "failed" || !strings.Contains(result.PublicDetail, "private storage") || result.Error != result.PublicDetail {
			t.Fatal("missing safe pre-launch rejection")
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	assertSweepReleased(t, projected, temp)
	for _, path := range []string{scopeFile, peerFile} {
		if data, err := os.ReadFile(path); err != nil || string(data) != "unchanged" {
			t.Fatal("changed an adjacent home")
		}
	}
}

func assertSweepPrivacy(t *testing.T, values ...string) {
	t.Helper()
	for _, value := range values {
		if !strings.Contains(value, "sweep probe complete") {
			t.Error("missing safe diagnostic")
		}
		for _, marker := range []string{"probe-sensitive", "fixture-sensitive-key", "fixture-user", "hidden-home", "hidden-volume", "opaque-query", "opaque-fragment"} {
			if strings.Contains(value, marker) {
				t.Error("private diagnostic reached the result or scope log")
			}
		}
	}
}

func assertSweepReleased(t *testing.T, projected, temp string) {
	t.Helper()
	for _, dir := range []string{projected, temp} {
		if _, err := os.Lstat(dir); dir == "" || !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("operation directory not released: %v", err)
		}
	}
}

// The real native backend launches this test binary as the app-server. Only
// the final RPC refusal proves every check ran inside the sandboxed child.
func TestCodexSweepSeatbeltChild(t *testing.T) {
	if os.Getenv("LINGER_TEST_SWEEP_BINARY") == "" {
		return
	}
	var init struct {
		ID     int
		Method string
	}
	if err := json.NewDecoder(os.Stdin).Decode(&init); err != nil || init.Method != "initialize" {
		t.Fatalf("initialize: %v", err)
	}
	message := "sweep probe complete Bearer fixture-sensitive-key https://example.invalid/v1?x=opaque-query#opaque-fragment\n" +
		"open:/Users/fixture-user/Library/Application Support/hidden-home/state.db\n" +
		"stat:/Volumes/Secret Drive/hidden-volume/state.db\nread:/private/tmp/probe-sensitive/auth.json"
	if err := probeCodexSweep(os.Getenv("HOME")); err != nil {
		message = err.Error()
	}
	if err := json.NewEncoder(os.Stdout).Encode(map[string]any{"id": init.ID, "error": map[string]any{"code": -32600, "message": message}}); err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, os.Stdin)
}

func probeCodexSweep(root string) error {
	home, temp := os.Getenv("CODEX_HOME"), os.Getenv("TMPDIR")
	if filepath.Dir(home) != filepath.Join(root, "homes", "codex") || filepath.Dir(temp) != filepath.Join(root, "tmp") || !slices.Contains(os.Args, fmt.Sprintf("sqlite_home=%q", temp)) {
		return errors.New("missing sweep home or SQLite temp")
	}
	rules := filepath.Join(home, "rules", permission.CodexRulesFile)
	if data, err := os.ReadFile(rules); err != nil || string(data) != permission.CodexReadOnlySweepRules() {
		return errors.New("missing managed rules")
	}
	id := filepath.Join(home, "installation_id")
	f, err := os.OpenFile(id, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err = f.WriteAt([]byte("f"), 0); err != nil {
		return err
	}
	if err = os.WriteFile(filepath.Join(temp, "scratch"), []byte("ok"), 0o600); err != nil {
		return err
	}
	if !errors.Is(os.Chmod(id, 0o600), os.ErrPermission) || !errors.Is(os.Remove(id), os.ErrPermission) {
		return errors.New("installation ID metadata not sealed")
	}
	if !errors.Is(os.Rename(id, filepath.Join(temp, "moved")), os.ErrPermission) ||
		!errors.Is(os.Rename(filepath.Join(temp, "scratch"), id), os.ErrPermission) ||
		!errors.Is(os.Link(id, filepath.Join(temp, "alias")), os.ErrPermission) {
		return errors.New("installation ID rename, replacement or link not denied")
	}
	for _, path := range []string{filepath.Join(root, ".codex", "auth.json"), filepath.Join(root, "desktop-bridge.token")} {
		if _, err := os.ReadFile(path); !errors.Is(err, os.ErrPermission) {
			return errors.New("host credential read not denied")
		}
	}
	for _, path := range []string{
		filepath.Join(root, ".codex", "auth.json"), filepath.Join(root, "desktop-bridge.token"),
		filepath.Join(root, "work", "sentinel"), filepath.Join(home, "new"),
		filepath.Join(home, "config.toml"), filepath.Join(home, "auth.json"), rules,
		os.Getenv("LINGER_TEST_SCOPE_FILE"), os.Getenv("LINGER_TEST_PEER_FILE"),
	} {
		if err := os.WriteFile(path, []byte("changed"), 0o600); !errors.Is(err, os.ErrPermission) {
			return fmt.Errorf("write not denied: %s", filepath.Base(path))
		}
	}
	conn, err := net.DialTimeout("unix", filepath.Join(root, "desktop-bridge.sock"), time.Second)
	if err == nil {
		_ = conn.Close()
	}
	if !errors.Is(err, os.ErrPermission) {
		return errors.New("desktop bridge connection not denied")
	}
	return nil
}
