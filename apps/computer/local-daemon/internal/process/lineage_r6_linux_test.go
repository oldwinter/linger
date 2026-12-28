//go:build linux

package process

import (
	"os"
	"os/exec"
	"sync"
	"testing"
	"time"
)

// TestR6LinuxWatcherCookieAndFallbackHandoff verifies Codex R6 P1-3, P2-4, and
// P2-5 on Linux: monotonic non-zero epoll Pad cookies, fallback handoff marking
// observation gaps while never leaking retired leases onto the polling hub, and
// rejecting zombie children during non-root pidfd attachment.
func TestR6LinuxWatcherCookieAndFallbackHandoff(t *testing.T) {
	w := newLinuxPidfdWatcher()
	w.mu.Lock()
	c1 := w.nextCookieLocked()
	c2 := w.nextCookieLocked()
	w.mu.Unlock()
	if c1 == 0 || c2 == 0 || c1 == c2 {
		t.Fatalf("invalid epoll registration cookies: c1=%d c2=%d", c1, c2)
	}

	// Verify transitionToPollingFallback marks observation gap and never leaks
	// a lease retired during handoff.
	hub := newLaunchWatcherHub()
	hub.running = true
	w.fallbackHub = hub

	lease := &ownership{started: true, launchID: "launch-r6-linux-fallback"}
	guard := newLaunchGuardState()
	wl := &linuxWatchedLaunch{
		lease:         lease,
		pgid:          601,
		rootPID:       601,
		rootToken:     "2000",
		tags:          LineageTags{OperationID: "op-r6-linux", LaunchID: "launch-r6-linux-fallback"},
		guard:         guard,
		watchedTokens: map[int]string{601: "2000"},
		watchedInfo:   make(map[int]lineageProcessInfo),
		exitedPIDs:    make(map[int]bool),
		pidfds:        make(map[int]int),
	}
	w.mu.Lock()
	w.launches[lease] = wl
	w.mu.Unlock()

	var once sync.Once
	hub.now = func() time.Time {
		once.Do(func() {
			w.unregister(lease)
			lineageRegistry.retireLaunchGuard(guard)
		})
		return time.Now()
	}

	w.transitionToPollingFallback()

	hub.mu.Lock()
	leaked := len(hub.launches)
	hub.mu.Unlock()
	if !guard.hasObservationGap() {
		t.Fatal("expected transitionToPollingFallback to mark observation gap")
	}
	if !guard.isRetired() || leaked != 0 {
		t.Fatalf("retired lease leaked during fallback handoff: retired=%v leases=%d", guard.isRetired(), leaked)
	}

	// Verify non-root child attachment rejects an unreaped zombie child.
	trueBin, err := exec.LookPath("true")
	if err != nil {
		t.Skip("true binary not found")
	}
	fastCmd := exec.Command(trueBin)
	if err := fastCmd.Start(); err != nil {
		t.Fatalf("start true: %v", err)
	}
	time.Sleep(25 * time.Millisecond)
	pid := fastCmd.Process.Pid
	tok := lookupOwnedRootStartTokenPlatform(pid)
	if tok == "" {
		_ = fastCmd.Wait()
		t.Fatal("missing zombie token for fast true")
	}
	w2 := newLinuxPidfdWatcher()
	wl2 := &linuxWatchedLaunch{
		lease:         &ownership{started: true},
		rootPID:       os.Getpid(),
		rootToken:     "1",
		tags:          LineageTags{OperationID: "op-z", LaunchID: "l-z"},
		guard:         newLaunchGuardState(),
		watchedTokens: make(map[int]string),
		watchedInfo:   make(map[int]lineageProcessInfo),
		exitedPIDs:    make(map[int]bool),
		pidfds:        make(map[int]int),
	}
	w2.mu.Lock()
	zErr := w2.addPidfdLocked(wl2, pid, os.Getpid(), tok, false)
	w2.mu.Unlock()
	_ = fastCmd.Wait()
	if zErr == nil {
		t.Fatal("addPidfdLocked accepted zombie non-root child")
	}
}
