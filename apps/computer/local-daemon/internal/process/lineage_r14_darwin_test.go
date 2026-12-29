//go:build darwin

package process

import (
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

// TestR14P1A_LateDiscoveredParentCannotBypassUnverifiedChildValidation verifies
// Codex R14 P1-A: when an unwatched intermediate parent P enters byPID only
// during PGID enumeration or ancestor traversal (after initial launchParentPIDs
// seeding), extending launchParentPIDs deterministically over the completed
// byPID parent->children graph ensures an explicitly unverified child C cannot
// bridge onto P through its raw numeric PPID, while P itself and a genuinely
// recorded verified child control remain pinned.
func TestR14P1A_LateDiscoveredParentCannotBypassUnverifiedChildValidation(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable")
	}

	for _, moveParent := range []bool{true, false} {
		t.Run(fmt.Sprintf("move_parent=%v", moveParent), func(t *testing.T) {
			code := `
import os, signal, sys
p = os.fork()
if not p:
    c = os.fork()
    if not c:
        signal.alarm(12)
        os.read(0, 1)
        os._exit(0)
    if sys.argv[1] == 'true':
        os.setpgid(0, 0)
    print(os.getpid(), c, flush=True)
    os.waitpid(c, 0)
    os._exit(0)
os.waitpid(p, 0)
`
			run := exec.Command(py, "-c", code, fmt.Sprint(moveParent))
			run.Env = []string{"PATH=/usr/bin:/bin"}
			run.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
			in, err := run.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			out, err := run.StdoutPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := run.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() {
				_ = in.Close()
				if waitErr := run.Wait(); waitErr != nil {
					t.Errorf("fixture wait failed: %v", waitErr)
				}
			}()

			var pp, cp int
			if _, err := fmt.Fscanln(out, &pp, &cp); err != nil {
				t.Fatal(err)
			}
			rp := run.Process.Pid
			r, rok := inspectDarwinBasicProc(rp, false)
			p, pok := inspectDarwinBasicProc(pp, false)
			c, cok := inspectDarwinBasicProc(cp, false)
			if !rok || !pok || !cok || p.PPID != rp || c.PPID != pp || r.PGID != rp || c.PGID != rp || (p.PGID == rp) == moveParent {
				t.Fatalf("unexpected fixture topology: r=%+v p=%+v c=%+v move=%v", r, p, c, moveParent)
			}

			if moveParent {
				t.Run("kernel_discovery_ancestor_walk_parent", func(t *testing.T) {
					w := newDarwinKqueueWatcher()
					w.store = &lineageRegistryStore{dir: t.TempDir(), entries: make(map[string]lineageRegistryEntry)}
					w.kq, err = unix.Kqueue()
					if err != nil {
						t.Fatal(err)
					}
					defer func() { _ = unix.Close(w.kq) }()
					w.exitKQ, err = unix.Kqueue()
					if err != nil {
						t.Fatal(err)
					}
					defer func() { _ = unix.Close(w.exitKQ) }()

					g := newLaunchGuardState()
					wl := &darwinWatchedLaunch{
						lease:         &ownership{},
						guard:         g,
						rootPID:       rp,
						rootToken:     r.StartToken,
						pgid:          rp,
						watchedInfo:   map[int]lineageProcessInfo{rp: r},
						watchedTokens: map[int]string{rp: r.StartToken},
						entries:       map[int]*darwinWatchedPID{rp: {pid: rp, token: r.StartToken}},
						tags: LineageTags{
							OperationID:    "r14-p1a-op",
							LaunchID:       "r14-p1a-launch",
							DaemonPID:      os.Getpid(),
							DaemonInstance: CurrentDaemonInstanceID(),
						},
					}
					gen := g.nextGen.Add(1)
					w.mu.Lock()
					items, complete := w.discoverPGIDMembersLocked(wl)
					w.mu.Unlock()
					if !complete || len(items) != 1 || items[0].info.PID != cp || items[0].info.PPID != pp || items[0].verifiedParentEdge || wl.entries[pp] != nil || wl.entries[cp] == nil || wl.watchedInfo[cp].PPID != 0 {
						t.Fatalf("unexpected PGID discovery: complete=%t items=%+v", complete, items)
					}
					w.commitDiscovered(wl, nil, items, gen)
					pinned := make(map[int]bool)
					for _, e := range w.store.snapshotEntries() {
						pinned[e.PID] = true
					}
					if !pinned[rp] || !pinned[pp] {
						t.Fatalf("expected verified R and live ancestor-walk P to be pinned; pinned=%v", pinned)
					}
					if pinned[cp] {
						t.Fatalf("unverified child C bridged through late ancestor-walk parent P; pinned=%v", pinned)
					}
				})
			}

			for _, mode := range []string{"watched_parent", "late_parent", "verified_control"} {
				t.Run(mode, func(t *testing.T) {
					w := newDarwinKqueueWatcher()
					w.store = &lineageRegistryStore{dir: t.TempDir(), entries: make(map[string]lineageRegistryEntry)}
					g := newLaunchGuardState()
					wl := &darwinWatchedLaunch{
						lease:       &ownership{},
						guard:       g,
						rootPID:     rp,
						rootToken:   r.StartToken,
						pgid:        rp,
						watchedInfo: map[int]lineageProcessInfo{rp: r},
						entries:     map[int]*darwinWatchedPID{rp: {pid: rp, token: r.StartToken}},
						tags: LineageTags{
							OperationID:    "r14-p1a-op-" + mode,
							LaunchID:       "r14-p1a-launch-" + mode,
							DaemonPID:      os.Getpid(),
							DaemonInstance: CurrentDaemonInstanceID(),
						},
					}
					if mode != "late_parent" {
						wl.watchedInfo[pp] = p
						wl.entries[pp] = &darwinWatchedPID{pid: pp, token: p.StartToken, parentPID: rp, parentToken: r.StartToken}
					}
					item := darwinCapturedChild{info: c}
					cached := c
					cached.PPID = 0
					if mode == "verified_control" {
						item.verifiedParentEdge = true
						item.parentPID = pp
						item.parentToken = p.StartToken
						cached = c
					}
					wl.watchedInfo[cp] = cached
					wl.entries[cp] = &darwinWatchedPID{pid: cp, token: c.StartToken, parentPID: item.parentPID, parentToken: item.parentToken}
					w.inspectBasicProcFn = func(id int, allowZombie bool) (lineageProcessInfo, bool) {
						if id == cp {
							return lineageProcessInfo{}, false
						}
						return inspectDarwinBasicProc(id, allowZombie)
					}
					w.commitDiscovered(wl, nil, []darwinCapturedChild{item}, g.nextGen.Add(1))
					pinned := make(map[int]bool)
					for _, e := range w.store.snapshotEntries() {
						pinned[e.PID] = true
					}
					if !pinned[rp] || !pinned[pp] {
						t.Fatalf("mode=%s: lost verified R/P; pinned=%v", mode, pinned)
					}
					if pinned[cp] != item.verifiedParentEdge {
						t.Fatalf("mode=%s: pinned[C]=%t want %t (pinned=%v)", mode, pinned[cp], item.verifiedParentEdge, pinned)
					}
				})
			}
		})
	}
}
