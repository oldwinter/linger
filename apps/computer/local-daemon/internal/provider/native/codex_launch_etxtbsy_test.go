//go:build !windows

package native

import (
	"context"
	"os"
	"os/exec"
	"runtime"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func openFDCount(t *testing.T) int {
	t.Helper()
	dir := "/proc/self/fd"
	if runtime.GOOS == "darwin" {
		dir = "/dev/fd"
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		if _, statErr := os.Stat(dir); statErr != nil {
			t.Skipf("open file descriptors are not listed at %s", dir)
		}
		t.Fatal(err)
	}
	return len(entries)
}

func withInjectedETXTBSY(t *testing.T, failUntil int32) *atomic.Int32 {
	t.Helper()
	var calls atomic.Int32
	hook := func(ctx context.Context, inv Invocation, args ...string) *exec.Cmd {
		cmd := ownedCommand(ctx, inv, args...)
		if calls.Add(1) <= failUntil {
			cmd.Err = syscall.ETXTBSY
		}
		return cmd
	}
	codexCommandHook.Store(&hook)
	t.Cleanup(func() { codexCommandHook.Store(nil) })
	return &calls
}

// TestCodexLaunchRetriesInjectedETXTBSY proves the app-server start rebuilds
// its command after Unix ETXTBSY. A sibling fork can hold the writer's
// descriptor of a script the test process just published (golang/go#22315);
// one Start is not enough under -race -count=10.
func TestCodexLaunchRetriesInjectedETXTBSY(t *testing.T) {
	before := openFDCount(t)
	calls := withInjectedETXTBSY(t, 4)
	fake := newCodexFake(t, []codexFakeTurn{{}}, nil)
	rt := fake.runtime(nil)
	out, _ := codexDrain(t, rt, "ping", fake.spec())
	if out.Status != statusCompleted {
		t.Fatalf("status = %s error = %s, want completed after ETXTBSY retry", out.Status, out.Error)
	}
	if calls.Load() < 5 {
		t.Fatalf("owned command builds = %d, want retries after injected ETXTBSY", calls.Load())
	}
	if fake.launchCount() != 1 {
		t.Fatalf("launches = %d, want the failed start to leave no child", fake.launchCount())
	}
	// The failed attempt's six pipes must be closed. A small allowance covers
	// fds the successful child still holds.
	if got := openFDCount(t); got > before+8 {
		t.Fatalf("open fds = %d, before = %d, retry leaked pipes", got, before)
	}
}

func TestCodexModelServerRetriesInjectedETXTBSY(t *testing.T) {
	before := openFDCount(t)
	calls := withInjectedETXTBSY(t, 4)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	server, err := startCodexModelServer(ctx, CodexModelRuntime{
		Executable: exe,
		Dir:        t.TempDir(),
		Environment: withFakeGoRace(map[string]string{
			fixtureEnvKey: "codex-model-session",
		}),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(server.stop)
	if calls.Load() < 5 {
		t.Fatalf("owned command builds = %d, want retries after injected ETXTBSY", calls.Load())
	}
	if got := openFDCount(t); got > before+8 {
		t.Fatalf("open fds = %d, before = %d, retry leaked pipes", got, before)
	}
}
