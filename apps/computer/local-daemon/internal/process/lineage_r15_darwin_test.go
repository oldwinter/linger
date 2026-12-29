//go:build darwin

package process

import (
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestR15P1_LateReparentedLaunchTaggedParentCannotAdmitUnverifiedChildAndGrandchild
// verifies Codex R15 Finding 1 (P1): when root R double-forks P so P inherits
// R's launch environment tags, is reparented to PPID=1, forks stripped-env C
// (staying in R's PGID) which forks grandchild D (in its own PGID), and P moves
// to its own PGID, an unwatched late-discovered P MUST still be seeded into
// effectiveLaunchParentPIDs after candidate enrichment so unverified C (and its
// child D) cannot bridge onto P via raw PPID, while a verified-edge control
// still pins R, P, C, and D cleanly.
func TestR15P1_LateReparentedLaunchTaggedParentCannotAdmitUnverifiedChildAndGrandchild(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable")
	}

	tags := LineageTags{
		OperationID:    "r15-p1-op",
		LaunchID:       "r15-p1-launch",
		DaemonPID:      os.Getpid(),
		DaemonInstance: CurrentDaemonInstanceID(),
	}

	childCode := `import os, signal, sys
signal.alarm(15)
d = os.fork()
if d == 0:
    signal.alarm(15)
    os.setpgid(0, 0)
    os.write(int(sys.argv[1]), (str(os.getppid()) + " " + str(os.getpid()) + "\n").encode())
    os.close(int(sys.argv[1]))
    os.read(0, 1)
    os._exit(0)
os.close(int(sys.argv[1]))
os.waitpid(d, 0)
os._exit(0)
`
	code := `
import os, signal, sys, time
child_code = sys.argv[1]
r_fd, w_fd = os.pipe()
os.set_inheritable(w_fd, True)
mid = os.fork()
if mid == 0:
    os.close(r_fd)
    p = os.fork()
    if p == 0:
        signal.alarm(15)
        while os.getppid() != 1:
            time.sleep(0.01)
        c = os.fork()
        if c == 0:
            signal.alarm(15)
            os.execve(sys.executable, [sys.executable, "-c", child_code, str(w_fd)], {"PATH": "/usr/bin:/bin"})
        os.setpgid(0, 0)
        os.write(w_fd, ("P " + str(os.getpid()) + "\n").encode())
        os.close(w_fd)
        os.waitpid(c, 0)
        os._exit(0)
    os.close(w_fd)
    os._exit(0)
os.close(w_fd)
os.waitpid(mid, 0)
buf = b""
while buf.count(b"\n") < 2:
    chunk = os.read(r_fd, 256)
    if not chunk:
        break
    buf += chunk
os.close(r_fd)
p_pid = c_pid = d_pid = 0
for line in buf.decode().splitlines():
    parts = line.split()
    if parts[0] == "P":
        p_pid = int(parts[1])
    else:
        c_pid, d_pid = int(parts[0]), int(parts[1])
print(p_pid, c_pid, d_pid, flush=True)
os.read(0, 1)
`

	run := exec.Command(py, "-c", code, childCode)
	run.Env = []string{
		"PATH=/usr/bin:/bin",
		EnvManaged + "=1",
		EnvOperationID + "=" + tags.OperationID,
		EnvLaunchID + "=" + tags.LaunchID,
		EnvDaemonPID + "=" + strconv.Itoa(tags.DaemonPID),
		EnvDaemonInstance + "=" + tags.DaemonInstance,
	}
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
	var pp, cp, dp int
	defer func() {
		_ = in.Close()
		for _, pid := range []int{dp, cp, pp} {
			if pid > 1 {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}
		_ = run.Wait()
	}()
	if _, err := fmt.Fscanln(out, &pp, &cp, &dp); err != nil {
		t.Fatal(err)
	}
	rp := run.Process.Pid

	// Wait briefly until C finishes execve (stripped env) and D moves to its own PGID.
	deadline := time.Now().Add(3 * time.Second)
	var r, p, c, d lineageProcessInfo
	for {
		var rok, pok, cok, dok bool
		r, rok = inspectDarwinBasicProc(rp, false)
		p, pok = inspectDarwinBasicProc(pp, false)
		c, cok = inspectDarwinBasicProc(cp, false)
		d, dok = inspectDarwinBasicProc(dp, false)
		if rok && pok && cok && dok {
			pe, ce := p, c
			enrichCandidateProcessPlatform(&pe)
			enrichCandidateProcessPlatform(&ce)
			if p.PPID == 1 && p.PGID == pp && p.PGID != rp &&
				c.PPID == pp && c.PGID == rp &&
				d.PPID == cp && d.PGID == dp && d.PGID != rp &&
				hasIndependentLaunchEnvProof(pe, tags, tags.DaemonInstance, tags.DaemonPID) &&
				!hasIndependentLaunchEnvProof(ce, tags, tags.DaemonInstance, tags.DaemonPID) &&
				ce.envKnown() && !ce.isManaged() {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("fixture did not reach expected reparented topology: r=%+v p=%+v c=%+v d=%+v", r, p, c, d)
		}
		time.Sleep(15 * time.Millisecond)
	}

	t.Run("kernel_discovery_unwatched_reparented_P", func(t *testing.T) {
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
			tags:          tags,
		}
		gen := g.nextGen.Add(1)
		w.mu.Lock()
		items, complete := w.discoverPGIDMembersLocked(wl)
		w.mu.Unlock()
		if !complete || len(items) != 2 || items[0].info.PID != cp || items[0].verifiedParentEdge || items[1].info.PID != dp || !items[1].verifiedParentEdge {
			t.Fatalf("unexpected kernel PGID discovery: complete=%t items=%+v", complete, items)
		}
		w.commitDiscovered(wl, nil, items, gen)
		pinned := make(map[int]bool)
		for _, e := range w.store.snapshotEntries() {
			pinned[e.PID] = true
		}
		if !pinned[rp] || !pinned[pp] {
			t.Fatalf("expected R and launch-tagged reparented P pinned; pinned=%v", pinned)
		}
		if pinned[cp] || pinned[dp] {
			t.Fatalf("unverified C or grandchild D bridged onto unwatched reparented launch-tagged P; pinned=%v", pinned)
		}
	})

	for _, tc := range []struct {
		name      string
		watchedP  bool
		verifiedC bool
		wantCD    bool
	}{
		{"unwatched_reparented_P_blocks_unverified_C_and_D", false, false, false},
		{"watched_reparented_P_blocks_unverified_C_and_D", true, false, false},
		{"verified_C_control_pins_R_P_C_D", false, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := newDarwinKqueueWatcher()
			w.store = &lineageRegistryStore{dir: t.TempDir(), entries: make(map[string]lineageRegistryEntry)}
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
				tags:          tags,
			}
			if tc.watchedP {
				wl.watchedInfo[pp] = p
				wl.watchedTokens[pp] = p.StartToken
				wl.entries[pp] = &darwinWatchedPID{pid: pp, token: p.StartToken}
			}
			gen := g.nextGen.Add(1)
			itemC := darwinCapturedChild{info: c}
			cachedC := c
			cachedC.PPID = 0
			if tc.verifiedC {
				itemC.verifiedParentEdge = true
				itemC.parentPID = pp
				itemC.parentToken = p.StartToken
				cachedC = c
			}
			wl.watchedInfo[cp] = cachedC
			wl.watchedTokens[cp] = c.StartToken
			wl.entries[cp] = &darwinWatchedPID{pid: cp, token: c.StartToken, parentPID: itemC.parentPID, parentToken: itemC.parentToken}
			wl.watchedInfo[dp] = d
			wl.watchedTokens[dp] = d.StartToken
			wl.entries[dp] = &darwinWatchedPID{pid: dp, token: d.StartToken, parentPID: cp, parentToken: c.StartToken}
			pgidItems := []darwinCapturedChild{
				itemC,
				{info: d, parentPID: cp, parentToken: c.StartToken, verifiedParentEdge: true},
			}
			w.inspectBasicProcFn = func(id int, allowZombie bool) (lineageProcessInfo, bool) {
				if id == cp {
					return lineageProcessInfo{}, false
				}
				return inspectDarwinBasicProc(id, allowZombie)
			}

			w.commitDiscovered(wl, nil, pgidItems, gen)
			pinned := make(map[int]bool)
			for _, e := range w.store.snapshotEntries() {
				pinned[e.PID] = true
			}
			if !pinned[rp] || !pinned[pp] {
				t.Fatalf("expected R and launch-tagged reparented P pinned; pinned=%v", pinned)
			}
			if pinned[cp] != tc.wantCD || pinned[dp] != tc.wantCD {
				t.Fatalf("pinned[C]=%t pinned[D]=%t want %t (pinned=%v)", pinned[cp], pinned[dp], tc.wantCD, pinned)
			}
		})
	}
}
