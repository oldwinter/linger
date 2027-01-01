//go:build !windows

package native

import (
	"context"
	"os/exec"
	"sync/atomic"
	"syscall"
	"testing"
)

// TestCodexLaunchRetriesInjectedETXTBSY proves the app-server start rebuilds
// its command after Unix ETXTBSY. A sibling fork can hold the writer's
// descriptor of a script the test process just published (golang/go#22315);
// one Start is not enough under -race -count=10.
func TestCodexLaunchRetriesInjectedETXTBSY(t *testing.T) {
	var calls atomic.Int32
	previous := codexOwnedCommand
	codexOwnedCommand = func(ctx context.Context, inv Invocation, args ...string) *exec.Cmd {
		cmd := previous(ctx, inv, args...)
		if calls.Add(1) == 1 {
			cmd.Err = syscall.ETXTBSY
		}
		return cmd
	}
	t.Cleanup(func() { codexOwnedCommand = previous })

	fake := newCodexFake(t, []codexFakeTurn{{}}, nil)
	rt := fake.runtime(nil)
	out, _ := codexDrain(t, rt, "ping", fake.spec())
	if out.Status != statusCompleted {
		t.Fatalf("status = %s error = %s, want completed after ETXTBSY retry", out.Status, out.Error)
	}
	if calls.Load() < 2 {
		t.Fatalf("owned command builds = %d, want a retry after injected ETXTBSY", calls.Load())
	}
	if fake.launchCount() != 1 {
		t.Fatalf("launches = %d, want the failed start to leave no child", fake.launchCount())
	}
}
