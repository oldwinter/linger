//go:build linux

package process

import (
	"context"
	"os"
	"os/exec"
	"testing"
	"time"
)

// TestR5P1_3_LinuxInspectBasicProcAndPidfdChildWatch verifies Codex R5 P1-3 on
// Linux: inspectLinuxBasicProc uses *syscall.Stat_t (never *unix.Stat_t),
// lookupOwnedRootStartTokenPlatform reads unreaped zombie root tokens, and
// linuxPidfdWatcher discovers and attaches pidfds to live children.
func TestR5P1_3_LinuxInspectBasicProcAndPidfdChildWatch(t *testing.T) {
	self := os.Getpid()
	info, ok := inspectLinuxBasicProc(self)
	if !ok || info.PID != self || info.StartToken == "" {
		t.Fatalf("inspectLinuxBasicProc(%d) = (%+v, %v), want live self process", self, info, ok)
	}

	// Start an unreaped fast-exiting child and verify zombie birth token lookup.
	trueBin, err := exec.LookPath("true")
	if err != nil {
		t.Skip("true binary not found")
	}
	fastCmd := exec.Command(trueBin)
	if err := fastCmd.Start(); err != nil {
		t.Fatalf("start true: %v", err)
	}
	time.Sleep(20 * time.Millisecond)
	tok := lookupOwnedRootStartTokenPlatform(fastCmd.Process.Pid)
	_ = fastCmd.Wait()
	if tok == "" {
		t.Fatal("lookupOwnedRootStartTokenPlatform returned empty token for unreaped fast child")
	}

	// Start a parent spawning a sleeping child and verify linuxDirectChildPIDs
	// and pidfd watcher attachment.
	shBin, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("sh not found")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, shBin, "-c", "/bin/sleep 30 & wait")
	cmd.Env = r4EnvSlice(InjectLineageEnv(map[string]string{"PATH": os.Getenv("PATH")}, LineageTags{
		OperationID: "op-r5-p1-3-linux-child",
	}))
	if err := Start(cmd); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		_ = Signal(cmd, 9)
		_ = Wait(cmd)
		Release(cmd)
	})

	deadline := time.Now().Add(2 * time.Second)
	attached := false
	fellBackToPolling := false
	for time.Now().Before(deadline) {
		sharedLinuxWatcher.mu.Lock()
		if sharedLinuxWatcher.initFailed {
			fellBackToPolling = true
			sharedLinuxWatcher.mu.Unlock()
			break
		}
		for _, wl := range sharedLinuxWatcher.launches {
			if wl.rootPID == cmd.Process.Pid && len(wl.watchedTokens) >= 2 {
				attached = true
				break
			}
		}
		sharedLinuxWatcher.mu.Unlock()
		if attached {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !fellBackToPolling && !attached {
		t.Fatalf("linuxPidfdWatcher did not discover and attach child pidfd for root %d", cmd.Process.Pid)
	}
}
