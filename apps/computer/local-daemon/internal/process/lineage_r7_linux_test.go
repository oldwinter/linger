//go:build linux

package process

import (
	"errors"
	"math"
	"testing"
	"time"
)

// TestR7P1_2_LinuxRecycledChildPIDVanishedAlwaysMarksGapAndInactiveNeverCommits
// verifies Codex R7 P1-2: removing PID-only exitedPIDs prevents a recycled
// child PID that disappears before inspection from suppressing an observation
// gap, skips only an identical still-verified birth, and never commits
// discovered children when the launch became inactive mid-scan.
func TestR7P1_2_LinuxRecycledChildPIDVanishedAlwaysMarksGapAndInactiveNeverCommits(t *testing.T) {
	t.Run("recycled_pid_vanished_marks_gap", func(t *testing.T) {
		w := newLinuxPidfdWatcher()
		lease := &ownership{started: true, launchID: "launch-r7-linux-reuse"}
		guard := newLaunchGuardState()
		wl := &linuxWatchedLaunch{
			lease:         lease,
			pgid:          601,
			rootPID:       601,
			rootToken:     "10",
			tags:          LineageTags{OperationID: "op-r7", LaunchID: "launch-r7-linux-reuse"},
			guard:         guard,
			watchedTokens: map[int]string{601: "10", 700: "11"},
			watchedInfo:   make(map[int]lineageProcessInfo),
			pidfds:        make(map[int]int),
		}
		w.launches[lease] = wl

		var listedChildren []int
		w.inspectAllowZombieFn = func(pid int) (lineageProcessInfo, string, bool) {
			if pid == 601 {
				return lineageProcessInfo{PID: 601, StartToken: "10"}, "S", true
			}
			return lineageProcessInfo{}, "", false
		}
		w.directChildPIDsFn = func(ppid int) ([]int, bool, bool) {
			if ppid == 601 {
				return listedChildren, true, false
			}
			return nil, true, false
		}
		w.addPidfdFn = func(*linuxWatchedLaunch, int, int, string, bool) error {
			t.Fatal("unexpected addPidfd call")
			return nil
		}
		w.commitDiscoveredFn = func(*linuxWatchedLaunch, []linuxCapturedChild) {
			t.Fatal("unexpected commitDiscovered call")
		}

		// Step 1: old child 700 exits and is pruned cleanly without a gap.
		listedChildren = nil
		w.scanWatchedChildren(wl)
		if guard.hasObservationGap() {
			t.Fatalf("unexpected gap after clean pruning of exited child: %v", guard.gapReason.Load())
		}
		if _, stillTracked := wl.watchedTokens[700]; stillTracked {
			t.Fatal("expected exited child 700 to be removed from watchedTokens")
		}

		// Step 2: a new child reuses PID 700 and disappears before inspection.
		listedChildren = []int{700}
		w.scanWatchedChildren(wl)
		if !guard.hasObservationGap() {
			t.Fatal("expected observation gap when recycled child PID 700 vanished before inspection")
		}
	})

	t.Run("verified_same_birth_zombie_skipped_but_recycled_zombie_marks_gap", func(t *testing.T) {
		w := newLinuxPidfdWatcher()
		lease := &ownership{started: true, launchID: "launch-r7-linux-zombie"}
		guard := newLaunchGuardState()
		wl := &linuxWatchedLaunch{
			lease:         lease,
			pgid:          601,
			rootPID:       601,
			rootToken:     "10",
			tags:          LineageTags{OperationID: "op-r7", LaunchID: "launch-r7-linux-zombie"},
			guard:         guard,
			watchedTokens: map[int]string{601: "10", 700: "11"},
			watchedInfo:   make(map[int]lineageProcessInfo),
			pidfds:        make(map[int]int),
		}
		w.launches[lease] = wl

		childTok := "11"
		w.inspectAllowZombieFn = func(pid int) (lineageProcessInfo, string, bool) {
			switch pid {
			case 601:
				return lineageProcessInfo{PID: 601, StartToken: "10"}, "S", true
			case 700:
				return lineageProcessInfo{PID: 700, PPID: 601, StartToken: childTok}, "Z", true
			default:
				return lineageProcessInfo{}, "", false
			}
		}
		w.directChildPIDsFn = func(ppid int) ([]int, bool, bool) {
			if ppid == 601 {
				return []int{700}, true, false
			}
			return nil, true, false
		}
		w.commitDiscoveredFn = func(*linuxWatchedLaunch, []linuxCapturedChild) {}

		// Identical birth (700, "11") as zombie must not trigger a false gap.
		w.scanWatchedChildren(wl)
		if guard.hasObservationGap() {
			t.Fatalf("unexpected gap for identical already-watched zombie: %v", guard.gapReason.Load())
		}

		// Recycled birth (700, "22") already zombie must mark a gap.
		childTok = "22"
		w.scanWatchedChildren(wl)
		if !guard.hasObservationGap() {
			t.Fatal("expected gap when newly listed recycled child 700 was already a zombie")
		}
	})

	t.Run("inactive_launch_never_appends_discovered", func(t *testing.T) {
		w := newLinuxPidfdWatcher()
		lease := &ownership{started: true, launchID: "launch-r7-linux-inactive"}
		guard := newLaunchGuardState()
		wl := &linuxWatchedLaunch{
			lease:         lease,
			pgid:          601,
			rootPID:       601,
			rootToken:     "10",
			tags:          LineageTags{OperationID: "op-r7", LaunchID: "launch-r7-linux-inactive"},
			guard:         guard,
			watchedTokens: map[int]string{601: "10"},
			watchedInfo:   make(map[int]lineageProcessInfo),
			pidfds:        make(map[int]int),
		}
		// Intentionally NOT in w.launches[lease] (simulates concurrent unregister).
		w.inspectAllowZombieFn = func(pid int) (lineageProcessInfo, string, bool) {
			switch pid {
			case 601:
				return lineageProcessInfo{PID: 601, StartToken: "10"}, "S", true
			case 701:
				return lineageProcessInfo{PID: 701, PPID: 601, StartToken: "20"}, "S", true
			default:
				return lineageProcessInfo{}, "", false
			}
		}
		w.directChildPIDsFn = func(ppid int) ([]int, bool, bool) {
			if ppid == 601 {
				return []int{701}, true, false
			}
			return nil, true, false
		}
		committed := false
		w.commitDiscoveredFn = func(*linuxWatchedLaunch, []linuxCapturedChild) {
			committed = true
		}
		w.scanWatchedChildren(wl)
		if committed {
			t.Fatal("expected inactive launch scan not to commit unattached children")
		}
	})
}

// TestR7P2_4_LinuxBoundedBarrierDoesNotBlockOnWatcherMutex verifies Codex R7
// P2-4 on Linux: holding watcher.mu for 350ms does not block a 20ms bounded
// syncBarrierBounded call because barrier state uses barrierMu.
func TestR7P2_4_LinuxBoundedBarrierDoesNotBlockOnWatcherMutex(t *testing.T) {
	w := newLinuxPidfdWatcher()
	w.mu.Lock()
	started := w.ensureStartedLocked()
	w.mu.Unlock()
	if !started {
		t.Skip("linux epoll/eventfd watcher unavailable")
	}
	defer w.transitionToPollingFallback()

	w.mu.Lock()
	unlockDone := make(chan struct{})
	time.AfterFunc(350*time.Millisecond, func() {
		w.mu.Unlock()
		close(unlockDone)
	})

	startAt := time.Now()
	ok := w.syncBarrierBounded(newLaunchGuardState(), 20*time.Millisecond)
	elapsed := time.Since(startAt)
	<-unlockDone

	if ok {
		t.Fatal("expected bounded barrier to time out while watcher.mu held")
	}
	if elapsed > 120*time.Millisecond {
		t.Fatalf("bounded barrier blocked on watcher.mu: elapsed=%s", elapsed)
	}
}

// TestR7P2_5_LinuxCookieWrapSkipsActiveAndQuarantinedCookies verifies Codex R7
// P2-5 on Linux: wrapping past math.MaxInt32 skips active and quarantined
// cookies and reclaims quarantined cookies only after two clean drains.
func TestR7P2_5_LinuxCookieWrapSkipsActiveAndQuarantinedCookies(t *testing.T) {
	w := newLinuxPidfdWatcher()
	w.mu.Lock()
	defer w.mu.Unlock()

	w.nextFDCookie = math.MaxInt32
	w.activeCookies[1] = true
	w.retireCookieLocked(2) // quarantined at epoch 0

	c, err := w.allocCookieLocked()
	if err != nil {
		t.Fatalf("allocCookieLocked failed: %v", err)
	}
	if c != 3 {
		t.Fatalf("expected wrap to skip active cookie 1 and quarantined cookie 2 and allocate 3, got %d", c)
	}

	// Still quarantined at epoch 1.
	w.cleanDrainEpoch = 1
	w.reclaimQuarantinedCookiesLocked()
	if _, stillQ := w.quarantinedCookies[2]; !stillQ {
		t.Fatal("cookie 2 reclaimed too early at epoch 1")
	}

	// Reclaimed at epoch 2.
	w.cleanDrainEpoch = 2
	w.reclaimQuarantinedCookiesLocked()
	if _, stillQ := w.quarantinedCookies[2]; stillQ {
		t.Fatal("cookie 2 was not reclaimed after two clean drains")
	}

	// Verify exhaustion fails closed with errLinuxCookieExhausted.
	w.nextFDCookie = 100
	for i := int32(101); i <= 105; i++ {
		w.activeCookies[i] = true
	}
	w.activeCookies = make(map[int32]bool, 65536)
	for i := int32(1); i <= 65536; i++ {
		w.activeCookies[i] = true
	}
	w.nextFDCookie = 0
	_, exhaustErr := w.allocCookieLocked()
	if !errors.Is(exhaustErr, errLinuxCookieExhausted) {
		t.Fatalf("expected errLinuxCookieExhausted, got %v", exhaustErr)
	}
}

// TestR8P1_2_LinuxStaleScanNeverPrunesReplacementBirthOrSkipsSubtree verifies
// Codex R8 P1-2: visiting stale birth 700/11 before parent 601 lists live
// replacement 700/22 never skips 700/22's subtree and never prunes 700/22.
func TestR8P1_2_LinuxStaleScanNeverPrunesReplacementBirthOrSkipsSubtree(t *testing.T) {
	var lost, retained int
	for range 128 {
		w := newLinuxPidfdWatcher()
		lease := &ownership{started: true, launchID: "launch-r8-linux-birth"}
		guard := newLaunchGuardState()
		wl := &linuxWatchedLaunch{
			lease:         lease,
			guard:         guard,
			watchedTokens: map[int]string{601: "10", 700: "11"},
			watchedInfo:   make(map[int]lineageProcessInfo),
			pidfds:        make(map[int]int),
		}
		w.launches[lease] = wl
		w.inspectAllowZombieFn = func(id int) (lineageProcessInfo, string, bool) {
			if id == 601 {
				return lineageProcessInfo{PID: 601, StartToken: "10"}, "S", true
			}
			return lineageProcessInfo{PID: 700, PPID: 601, StartToken: "22"}, "S", true
		}
		visitedNew := false
		w.directChildPIDsFn = func(id int) ([]int, bool, bool) {
			if id == 601 {
				return []int{700}, true, false
			}
			visitedNew = true
			return nil, true, false
		}
		w.addPidfdFn = func(l *linuxWatchedLaunch, pid, _ int, tok string, _ bool) error {
			l.watchedTokens[pid] = tok
			return nil
		}
		w.commitDiscoveredFn = func(_ *linuxWatchedLaunch, b []linuxCapturedChild) {
			if len(b) != 1 || b[0].info.StartToken != "22" {
				t.Fatalf("unexpected commit batch: %+v", b)
			}
		}
		w.scanWatchedChildren(wl)
		if wl.watchedTokens[700] != "22" || !visitedNew {
			lost++
		} else {
			retained++
		}
	}
	if lost != 0 || retained != 128 {
		t.Fatalf("expected 0 lost and 128 retained replacement births, got lost=%d retained=%d", lost, retained)
	}
}
