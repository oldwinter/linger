//go:build darwin

package provider

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func requireLiveSeatbelt(t *testing.T) {
	t.Helper()
	out, err := exec.Command("/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true").CombinedOutput()
	if err != nil && strings.Contains(string(out), "sandbox_apply: Operation not permitted") {
		t.Skip("nested Seatbelt is unavailable on this host")
	}
	if err != nil {
		t.Fatalf("unexpected Seatbelt prerequisite error: %v (%s)", err, strings.TrimSpace(string(out)))
	}
}

type darwinTwoPartyBarrier struct {
	mu      sync.Mutex
	arrived int
	release chan struct{}
	hits    atomic.Int32
}

func newDarwinTwoPartyBarrier() *darwinTwoPartyBarrier {
	return &darwinTwoPartyBarrier{release: make(chan struct{})}
}

func (b *darwinTwoPartyBarrier) wait(ctx context.Context) error {
	b.hits.Add(1)
	b.mu.Lock()
	b.arrived++
	if b.arrived == 2 {
		close(b.release)
	}
	ch := b.release
	b.mu.Unlock()
	select {
	case <-ch:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// TestP0C93Issue2109DarwinCodex0180ConcurrentSweepSeatbelt verifies static
// Codex 0.180.0 read-only sweep SBPL generation with WithCodexSweepInstallationID
// and RequireEnforcement, then runs two barrier-synchronized concurrent Codex
// sweep peers under live macOS Seatbelt to prove distinct ephemeral homes/temps,
// live cross-peer write isolation, and complete post-run cleanup.
func TestP0C93Issue2109DarwinCodex0180ConcurrentSweepSeatbelt(t *testing.T) {
	// Part 1 (unconditional): static Codex 0.180.0 sweep projection,
	// WithCodexSweepInstallationID, RequireEnforcement, and SBPL rule checks.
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

	pol, sandboxOpts, err := buildOperationSandboxPolicy(
		OperationSpec{OperationKind: "run.start", Provider: "codex", WorkingDirectory: canonicalWork},
		true, canonicalRoot, homeA.Path, canonicalOpTemp, "", canonicalRoot, "", nil,
	)
	if err != nil {
		t.Fatalf("buildOperationSandboxPolicy: %v", err)
	}
	if pol == nil || !pol.ReadOnlySweep || !slices.Equal(pol.WritablePaths, []string{canonicalOpTemp}) {
		t.Fatalf("invalid codex read_only_sweep policy: %+v", pol)
	}
	if !sandboxOpts.RequireEnforcement {
		t.Fatal("Darwin codex read_only_sweep MUST set sandboxOpts.RequireEnforcement=true")
	}
	withID, err := pol.WithCodexSweepInstallationID(homeA.Path, canonicalOpTemp)
	if err != nil || !withID.HasSweepInstallationID() {
		t.Fatalf("WithCodexSweepInstallationID failed: err=%v has=%v", err, withID.HasSweepInstallationID())
	}
	// Exclusive creation invariant: a second call against the same projection MUST fail closed.
	if _, dupErr := pol.WithCodexSweepInstallationID(homeA.Path, canonicalOpTemp); dupErr == nil {
		t.Fatal("WithCodexSweepInstallationID unexpectedly adopted an existing installation_id")
	}
	sbpl, err := sandbox.BuildSeatbeltProfile(withID)
	if err != nil {
		t.Fatalf("BuildSeatbeltProfile(codex read_only_sweep): %v", err)
	}
	wantInstallRule := fmt.Sprintf("(allow file-write-data (literal %q))", filepath.Join(homeA.Path, "installation_id"))
	wantHostDeny := fmt.Sprintf("(deny file-read* file-write* (subpath %q))", canonicalSource)
	for _, want := range []string{"(deny file-write*)", wantInstallRule, wantHostDeny} {
		if !strings.Contains(sbpl, want) {
			t.Fatalf("generated SBPL missing %q:\n%s", want, sbpl)
		}
	}

	// Part 2 (live Seatbelt execution on unsandboxed Darwin hosts / macOS CI):
	requireLiveSeatbelt(t)
	if out, runErr := exec.Command("/usr/bin/sandbox-exec", "-p", sbpl, "/usr/bin/true").CombinedOutput(); runErr != nil {
		t.Fatalf("sandbox-exec rejected Codex read_only_sweep SBPL profile: %v\noutput:\n%s", runErr, out)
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
	wrapper := "#!/bin/sh\nexec \"$LINGER_TEST_SWEEP_BINARY\" -test.run=^TestC93DarwinConcurrentSweepChild$ -- \"$@\"\n"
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

	enterBarrier := newDarwinTwoPartyBarrier()
	leaveBarrier := newDarwinTwoPartyBarrier()
	barrierSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()
		var b *darwinTwoPartyBarrier
		switch r.URL.Path {
		case "/enter":
			b = enterBarrier
		case "/leave":
			b = leaveBarrier
		default:
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if err := b.wait(ctx); err != nil {
			http.Error(w, err.Error(), http.StatusGatewayTimeout)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer barrierSrv.Close()

	const (
		taskA = "sweep-2109-a"
		taskB = "sweep-2109-b"
	)
	backendBarrier := newDarwinTwoPartyBarrier()
	var mu sync.Mutex
	peerHomes := map[string]string{}
	peerTemps := map[string]string{}

	executor := Executor{
		TempBase:            tempBase,
		RuntimeHomeRoot:     homesRoot,
		StateDirectory:      root,
		DesktopBridgeSocket: socket,
		NewBackend: func(name string, profile native.Profile) (native.Runtime, error) {
			mu.Lock()
			peerHomes[profile.TaskID] = profile.Env["CODEX_HOME"]
			peerTemps[profile.TaskID] = profile.Env["TMPDIR"]
			mu.Unlock()

			waitCtx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			if err := backendBarrier.wait(waitCtx); err != nil {
				return nil, fmt.Errorf("concurrent peer rendezvous failed: %w", err)
			}
			otherTask := taskB
			if profile.TaskID == taskB {
				otherTask = taskA
			}
			mu.Lock()
			otherHome := peerHomes[otherTask]
			otherTemp := peerTemps[otherTask]
			mu.Unlock()

			env := maps.Clone(profile.Env)
			env["LINGER_C93_CONCURRENT_CHILD"] = "1"
			env["LINGER_C93_BARRIER_URL"] = barrierSrv.URL
			env["LINGER_C93_PEER_EPHEMERAL_HOME"] = otherHome
			env["LINGER_C93_PEER_EPHEMERAL_TEMP"] = otherTemp
			profile.Env = env
			return native.Open(name, profile)
		},
	}

	runOne := func(agentID, scopeID, taskID, ownScopeFile, peerScopeFile string) error {
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
		defer cancel()
		spec := OperationSpec{
			OperationKind: "run.start", Provider: "codex", ExecutablePath: script, WorkingDirectory: work,
			TenantID: "tenant", OwnerActorID: "owner", AgentID: agentID, ScopeID: scopeID,
			TaskID: taskID, Prompt: "test", CodexVersion: "0.180.0", Timeout: 12 * time.Second,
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
		{"agent-a", "scope-a", taskA, scopeFileA, scopeFileB},
		{"agent-b", "scope-b", taskB, scopeFileB, scopeFileA},
	} {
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

	homePeerA, homePeerB := peerHomes[taskA], peerHomes[taskB]
	tempPeerA, tempPeerB := peerTemps[taskA], peerTemps[taskB]
	if homePeerA == "" || homePeerB == "" || homePeerA == homePeerB {
		t.Fatalf("peers did not receive distinct CODEX_HOME: A=%q B=%q", homePeerA, homePeerB)
	}
	if tempPeerA == "" || tempPeerB == "" || tempPeerA == tempPeerB {
		t.Fatalf("peers did not receive distinct TMPDIR: A=%q B=%q", tempPeerA, tempPeerB)
	}
	if enterBarrier.hits.Load() != 2 || leaveBarrier.hits.Load() != 2 {
		t.Fatalf("live overlap barriers did not synchronize both peers: enter=%d leave=%d", enterBarrier.hits.Load(), leaveBarrier.hits.Load())
	}
	for _, dir := range []string{homePeerA, homePeerB, tempPeerA, tempPeerB} {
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

// TestC93DarwinConcurrentSweepChild runs inside live Seatbelt as the Codex
// app-server for concurrent peer overlap and cross-peer isolation checks.
func TestC93DarwinConcurrentSweepChild(t *testing.T) {
	if os.Getenv("LINGER_C93_CONCURRENT_CHILD") == "" {
		return
	}
	var init struct {
		ID     int
		Method string
	}
	if err := json.NewDecoder(os.Stdin).Decode(&init); err != nil || init.Method != "initialize" {
		t.Fatalf("initialize: %v", err)
	}
	message := "sweep probe complete"
	if err := probeC93ConcurrentSweep(os.Getenv("HOME")); err != nil {
		message = err.Error()
	}
	if err := json.NewEncoder(os.Stdout).Encode(map[string]any{"id": init.ID, "error": map[string]any{"code": -32600, "message": message}}); err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, os.Stdin)
}

func hitC93Barrier(baseURL, path string) error {
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get(baseURL + path)
	if err != nil {
		return fmt.Errorf("barrier %s: %w", path, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("barrier %s status %d", path, resp.StatusCode)
	}
	return nil
}

func probeC93ConcurrentSweep(root string) (probeErr error) {
	barrierURL := os.Getenv("LINGER_C93_BARRIER_URL")
	if err := hitC93Barrier(barrierURL, "/enter"); err != nil {
		return err
	}
	// Always release the peer on leave even if a probe assertion fails.
	defer func() {
		if leaveErr := hitC93Barrier(barrierURL, "/leave"); leaveErr != nil && probeErr == nil {
			probeErr = leaveErr
		}
	}()

	home, temp := os.Getenv("CODEX_HOME"), os.Getenv("TMPDIR")
	peerHome := os.Getenv("LINGER_C93_PEER_EPHEMERAL_HOME")
	peerTemp := os.Getenv("LINGER_C93_PEER_EPHEMERAL_TEMP")
	if home == "" || temp == "" || peerHome == "" || peerTemp == "" || home == peerHome || temp == peerTemp {
		return fmt.Errorf("invalid concurrent peer paths: home=%q peerHome=%q temp=%q peerTemp=%q", home, peerHome, temp, peerTemp)
	}
	if !strings.HasPrefix(filepath.Base(home), ".evicting-codex-sweep-") || filepath.Dir(home) != filepath.Join(root, "homes", "codex") ||
		filepath.Dir(temp) != filepath.Join(root, "tmp") || !slices.Contains(os.Args, fmt.Sprintf("sqlite_home=%q", temp)) {
		return errors.New("missing sweep home or SQLite temp")
	}
	// Verify peer's ephemeral projection and temp dir are simultaneously live right now.
	if info, err := os.Stat(peerHome); err != nil || !info.IsDir() {
		return errors.Join(errors.New("peer ephemeral home not live during overlap barrier"), err)
	}
	if info, err := os.Stat(peerTemp); err != nil || !info.IsDir() {
		return errors.Join(errors.New("peer ephemeral temp not live during overlap barrier"), err)
	}
	// Own installation_id RW allowed; metadata/unlink/rename/link denied.
	id := filepath.Join(home, "installation_id")
	f, err := os.OpenFile(id, os.O_RDWR, 0)
	if err != nil {
		return fmt.Errorf("open own installation_id: %w", err)
	}
	if _, err = f.WriteAt([]byte("f"), 0); err != nil {
		_ = f.Close()
		return fmt.Errorf("write own installation_id: %w", err)
	}
	_ = f.Close()
	if err := os.WriteFile(filepath.Join(temp, "scratch"), []byte("ok"), 0o600); err != nil {
		return fmt.Errorf("write own temp scratch: %w", err)
	}
	if !errors.Is(os.Chmod(id, 0o600), os.ErrPermission) || !errors.Is(os.Remove(id), os.ErrPermission) ||
		!errors.Is(os.Rename(id, filepath.Join(temp, "moved")), os.ErrPermission) ||
		!errors.Is(os.Link(id, filepath.Join(temp, "alias")), os.ErrPermission) {
		return errors.New("own installation_id metadata or link not sealed")
	}
	// Live cross-peer isolation: writing or mutating the OTHER live peer's ephemeral home, installation_id, or TMPDIR MUST fail with EPERM.
	peerInstallID := filepath.Join(peerHome, "installation_id")
	if pf, err := os.OpenFile(peerInstallID, os.O_RDWR, 0); !errors.Is(err, os.ErrPermission) {
		if pf != nil {
			_ = pf.Close()
		}
		return errors.Join(errors.New("peer live installation_id O_RDWR not denied"), err)
	}
	for _, path := range []string{
		peerInstallID,
		filepath.Join(peerHome, "new"),
		filepath.Join(peerHome, "config.toml"),
		filepath.Join(peerHome, "auth.json"),
		filepath.Join(peerTemp, "pwn"),
		filepath.Join(root, ".codex", "auth.json"),
		filepath.Join(root, "desktop-bridge.token"),
		filepath.Join(root, "work", "sentinel"),
		filepath.Join(home, "new"),
		filepath.Join(home, "config.toml"),
		filepath.Join(home, "auth.json"),
		os.Getenv("LINGER_TEST_SCOPE_FILE"),
		os.Getenv("LINGER_TEST_PEER_FILE"),
	} {
		if err := os.WriteFile(path, []byte("changed"), 0o600); !errors.Is(err, os.ErrPermission) {
			return errors.Join(fmt.Errorf("write not denied for %s", path), err)
		}
	}
	for _, path := range []string{filepath.Join(root, ".codex", "auth.json"), filepath.Join(root, "desktop-bridge.token")} {
		if _, err := os.ReadFile(path); !errors.Is(err, os.ErrPermission) {
			return errors.Join(fmt.Errorf("host credential read not denied for %s", filepath.Base(path)), err)
		}
	}
	conn, err := net.DialTimeout("unix", filepath.Join(root, "desktop-bridge.sock"), time.Second)
	if err == nil {
		_ = conn.Close()
	}
	if !errors.Is(err, os.ErrPermission) {
		return errors.Join(errors.New("desktop bridge unix socket not denied"), err)
	}
	return probeErr
}
