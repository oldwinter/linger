//go:build darwin

package process

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestR10P1A_MissingParentExitKQRegistrationDisablesChildProof verifies Codex
// R10 P1-A: if the parent's own secondary EV_ADD on exitKQ fails (or loses
// continuity), child admission and parent-total commit MUST reject parent
// credit so a hidden double-fork never returns nil with a live detached child.
func TestR10P1A_MissingParentExitKQRegistrationDisablesChildProof(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}
	script := `
import os, sys, time
d = sys.argv[1]
def note(name, val):
    with open(os.path.join(d, name), 'w') as f:
        f.write(str(val))
def wait_file(name):
    p = os.path.join(d, name)
    while not os.path.exists(p):
        time.sleep(0.0005)
note('root', os.getpid())
wait_file('go')
a = os.fork()
if a == 0:
    wait_file('exitA')
    os._exit(0)
note('a', a)
wait_file('start')
h = os.fork()
if h == 0:
    g = os.fork()
    if g == 0:
        os.setsid()
        fd = os.open(os.devnull, os.O_RDWR)
        for j in range(3):
            os.dup2(fd, j)
        os.close(fd)
        os.execve('/bin/sleep', ['sleep', '6'], {})
    note('g', g)
    os._exit(0)
os.waitpid(h, 0)
b = os.fork()
if b == 0:
    note('b', os.getpid())
    time.sleep(0.24)
    os._exit(0)
os.waitpid(a, 0)
note('aGone', 1)
os.waitpid(b, 0)
time.sleep(0.12)
`
	for _, mode := range []string{"control", "failAdd"} {
		t.Run(mode, func(t *testing.T) {
			old := sharedDarwinWatcher
			w, resume := setupIsolatedDarwinWatcherForR9Test(t)
			sharedDarwinWatcher = w
			defer func() { sharedDarwinWatcher = old }()
			defer closeDarwinWatcherForTest(w)()
			defer resume()

			goodFD := w.exitKQ
			if mode == "failAdd" {
				w.mu.Lock()
				w.exitKQ = 1 << 28
				w.mu.Unlock()
			}

			dir := t.TempDir()
			ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, py, "-c", script, dir)
			cmd.Env = r6EnvSlice("r10-p1-a-" + mode)

			getInt := func(name string) int {
				b, _ := os.ReadFile(filepath.Join(dir, name))
				v, _ := strconv.Atoi(strings.TrimSpace(string(b)))
				return v
			}
			until := func(cond func() bool) bool {
				for range 2000 {
					if cond() {
						return true
					}
					time.Sleep(time.Millisecond)
				}
				return false
			}
			touch := func(name string) {
				_ = os.WriteFile(filepath.Join(dir, name), nil, 0o600)
			}

			done := make(chan error, 1)
			go func() { done <- Run(ctx, cmd, 250*time.Millisecond) }()

			if !until(func() bool { return getInt("root") > 1 }) {
				cancel()
				<-done
				t.Fatal("root never started")
			}
			w.mu.Lock()
			w.exitKQ = goodFD
			w.mu.Unlock()
			resume()
			touch("go")
			if !until(func() bool {
				a := getInt("a")
				if a <= 1 {
					return false
				}
				w.mu.Lock()
				defer w.mu.Unlock()
				return w.byPID[a] != nil
			}) {
				cancel()
				<-done
				t.Fatal("child A never attached")
			}
			w.syncBarrier(newLaunchGuardState())
			aPID := getInt("a")
			w.syncExitSampler(100 * time.Millisecond)

			w.exitSamplesMu.Lock()
			par := w.exitWatchMeta[getInt("root")]
			ch := w.exitWatchMeta[aPID]
			if ch == nil {
				w.exitSamplesMu.Unlock()
				cancel()
				<-done
				t.Fatal("child A metadata missing")
			}
			if mode == "failAdd" && (par != nil || ch.proofEligible) {
				w.exitSamplesMu.Unlock()
				cancel()
				<-done
				t.Fatalf("failAdd must not mark child proofEligible without parent exitKQ watch (par=%v eligible=%v)", par != nil, ch.proofEligible)
			}
			key := darwinExitSampleKey{pid: aPID, startAbs: ch.startAbs}
			w.exitSamplesMu.Unlock()

			var holdOnce sync.Once
			var setupErr string
			hook := func() {
				holdOnce.Do(func() {
					touch("start")
					if !until(func() bool { return getInt("b") > 1 }) {
						setupErr = "sibling B never started"
						return
					}
					time.Sleep(3 * time.Millisecond)
					touch("exitA")
					if !until(func() bool { return getInt("aGone") == 1 }) {
						setupErr = "child A never reaped"
						return
					}
					w.syncExitSampler(100 * time.Millisecond)
					w.exitSamplesMu.Lock()
					if w.exitSamples[key].hasProvenParentElapsed {
						setupErr = "unexpected proven parent total granted after hidden double-fork"
					}
					w.exitSamplesMu.Unlock()
					time.Sleep(10 * time.Millisecond)
				})
			}
			w.onBeforeHandleEvents.Store(&hook)
			w.syncBarrier(newLaunchGuardState())
			w.onBeforeHandleEvents.Store(nil)

			runErr := <-done
			if gPID := getInt("g"); gPID > 1 {
				if tok := r4TrackCleanupPID(t, gPID); tok != "" && verifyProcessIdentity(gPID, tok) {
					_ = syscall.Kill(gPID, syscall.SIGKILL)
				}
			}
			if setupErr != "" {
				t.Fatalf("mode=%s setup error: %s", mode, setupErr)
			}
			if !errors.Is(runErr, ErrCleanupUnconfirmed) {
				t.Fatalf("mode=%s: expected ErrCleanupUnconfirmed, got %v", mode, runErr)
			}
		})
	}
}

// TestR10P1B_FullFastPeekBoundaryNeverDropsEvents verifies Codex R10 P1-B:
// across the 31, 32 (exact full peek buffer), and 34 (> 32 overflow) event
// boundaries after a single fast-path NOTE_EXIT wakeup, EVERY dequeued event
// (including a queued parent NOTE_FORK) is preserved through unified accounting
// and never discarded.
func TestR10P1B_FullFastPeekBoundaryNeverDropsEvents(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}
	script := `
import os, sys, time
d = sys.argv[1]
def note(name, val):
    with open(os.path.join(d, name), 'w') as f:
        f.write(str(val))
def wait_file(name):
    p = os.path.join(d, name)
    while not os.path.exists(p):
        time.sleep(0.0005)
note('root', os.getpid())
wait_file('go')
a = os.fork()
if a == 0:
    wait_file('exitA')
    os._exit(0)
note('a', a)
os.waitpid(a, 0)
note('aGone', 1)
wait_file('start')
h = os.fork()
if h == 0:
    g = os.fork()
    if g == 0:
        os.setsid()
        fd = os.open(os.devnull, os.O_RDWR)
        for j in range(3):
            os.dup2(fd, j)
        os.close(fd)
        os.execve('/bin/sleep', ['sleep', '6'], {})
    note('g', g)
    os._exit(0)
os.waitpid(h, 0)
b = os.fork()
if b == 0:
    note('b', os.getpid())
    time.sleep(0.24)
    os._exit(0)
os.waitpid(b, 0)
time.sleep(0.12)
`
	for _, tc := range []struct {
		name      string
		extraCats int
		wantPeek  int
	}{
		// 30 cat exits + 1 parent NOTE_FORK = 31 events (below 32 cap).
		{name: "peek_31", extraCats: 30, wantPeek: 31},
		// 31 cat exits + 1 parent NOTE_FORK = 32 events (exact full peek buffer).
		{name: "peek_32_full", extraCats: 31, wantPeek: 32},
		// 33 cat exits + 1 parent NOTE_FORK = 34 events (overflows into Step 3 drain).
		{name: "peek_34_overflow", extraCats: 33, wantPeek: 32},
	} {
		t.Run(tc.name, func(t *testing.T) {
			old := sharedDarwinWatcher
			w, resume := setupIsolatedDarwinWatcherForR9Test(t)
			sharedDarwinWatcher = w
			defer func() { sharedDarwinWatcher = old }()
			defer closeDarwinWatcherForTest(w)()
			defer resume()
			resume()

			goodFD := w.exitKQ
			dir := t.TempDir()
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, py, "-c", script, dir)
			cmd.Env = r6EnvSlice("r10-p1-b-" + tc.name)

			getInt := func(name string) int {
				b, _ := os.ReadFile(filepath.Join(dir, name))
				v, _ := strconv.Atoi(strings.TrimSpace(string(b)))
				return v
			}
			until := func(cond func() bool) bool {
				for range 2000 {
					if cond() {
						return true
					}
					time.Sleep(time.Millisecond)
				}
				return false
			}
			touch := func(name string) {
				_ = os.WriteFile(filepath.Join(dir, name), nil, 0o600)
			}

			done := make(chan error, 1)
			var joinRunOnce sync.Once
			var runErr error
			joinRun := func() error {
				joinRunOnce.Do(func() {
					runErr = <-done
				})
				return runErr
			}
			go func() { done <- Run(ctx, cmd, 250*time.Millisecond) }()
			// Always cancel and join Run before closing the isolated watcher
			// and restoring sharedDarwinWatcher, even if setup calls t.Fatal.
			defer func() {
				cancel()
				_ = joinRun()
				if gPID := getInt("g"); gPID > 1 {
					if tok := r4TrackCleanupPID(t, gPID); tok != "" && verifyProcessIdentity(gPID, tok) {
						_ = syscall.Kill(gPID, syscall.SIGKILL)
					}
				}
			}()

			if !until(func() bool { return getInt("root") > 1 }) {
				t.Fatal("root never started")
			}
			touch("go")
			if !until(func() bool {
				a := getInt("a")
				if a <= 1 {
					return false
				}
				w.mu.Lock()
				defer w.mu.Unlock()
				return w.byPID[a] != nil
			}) {
				t.Fatal("child A never attached")
			}
			w.syncBarrier(newLaunchGuardState())
			aPID := getInt("a")
			w.syncExitSampler(100 * time.Millisecond)

			w.exitSamplesMu.Lock()
			ch := w.exitWatchMeta[aPID]
			if ch == nil {
				w.exitSamplesMu.Unlock()
				t.Fatal("child A metadata missing")
			}
			key := darwinExitSampleKey{pid: aPID, startAbs: ch.startAbs}
			w.exitSamplesMu.Unlock()

			type catHelper struct {
				cmd    *exec.Cmd
				in     io.WriteCloser
				waited bool
			}
			helpers := make([]*catHelper, 0, tc.extraCats)
			closeAndWaitHelpers := func() error {
				var firstErr error
				for _, h := range helpers {
					if h.in != nil {
						_ = h.in.Close()
						h.in = nil
					}
				}
				for _, h := range helpers {
					if !h.waited {
						h.waited = true
						if err := h.cmd.Wait(); err != nil && firstErr == nil {
							firstErr = err
						}
					}
				}
				return firstErr
			}
			defer func() { _ = closeAndWaitHelpers() }()
			for range tc.extraCats {
				cat := exec.Command("/bin/cat")
				in, pipeErr := cat.StdinPipe()
				if pipeErr != nil {
					t.Fatal(pipeErr)
				}
				if startErr := cat.Start(); startErr != nil {
					_ = in.Close()
					t.Fatal(startErr)
				}
				helpers = append(helpers, &catHelper{cmd: cat, in: in})
				pid := cat.Process.Pid
				_, keErr := keventRetryEINTR(goodFD, []unix.Kevent_t{{
					Ident:  uint64(pid),
					Filter: unix.EVFILT_PROC,
					Flags:  unix.EV_ADD | unix.EV_ENABLE | unix.EV_CLEAR,
					Fflags: unix.NOTE_FORK | unix.NOTE_EXIT,
				}}, nil, nil)
				if keErr != nil {
					t.Fatal(keErr)
				}
			}

			var watchPID atomic.Int64
			atExit := make(chan struct{}, 1)
			resumeFast := make(chan struct{})
			var resumeFastOnce sync.Once
			unblockFast := func() { resumeFastOnce.Do(func() { close(resumeFast) }) }
			defer unblockFast()
			peeked := make(chan int, 1)

			beforeFast := func(pid int) {
				if int64(pid) == watchPID.Load() {
					select {
					case atExit <- struct{}{}:
					default:
					}
					<-resumeFast
				}
			}
			afterPeek := func(pid int, pn int) {
				if int64(pid) == watchPID.Load() {
					select {
					case peeked <- pn:
					default:
					}
				}
			}
			w.onBeforeFastExitSample.Store(&beforeFast)
			defer w.onBeforeFastExitSample.Store(nil)
			w.onAfterFastExitPeek.Store(&afterPeek)
			defer w.onAfterFastExitPeek.Store(nil)

			watchPID.Store(int64(aPID))
			var holdOnce sync.Once
			var setupErr string
			var observedPeek int
			hook := func() {
				holdOnce.Do(func() {
					touch("exitA")
					select {
					case <-atExit:
					case <-time.After(2 * time.Second):
						setupErr = "fast-path single exit hook never triggered"
						touch("start")
						unblockFast()
						return
					}
					if !until(func() bool { return getInt("aGone") == 1 }) {
						setupErr = "child A never reaped"
						unblockFast()
						return
					}
					touch("start")
					if !until(func() bool { return getInt("b") > 1 }) {
						setupErr = "sibling B never started"
						unblockFast()
						return
					}
					if waitErr := closeAndWaitHelpers(); waitErr != nil {
						setupErr = waitErr.Error()
					}
					unblockFast()
					select {
					case observedPeek = <-peeked:
					case <-time.After(2 * time.Second):
						setupErr = "fast-path peek hook never triggered"
						return
					}
					watchPID.Store(0)
					w.syncExitSampler(100 * time.Millisecond)
					w.exitSamplesMu.Lock()
					if w.exitSamples[key].hasProvenParentElapsed {
						setupErr = "unexpected proven parent total granted after full fast peek"
					}
					w.exitSamplesMu.Unlock()
				})
			}
			w.onBeforeHandleEvents.Store(&hook)
			w.syncBarrier(newLaunchGuardState())
			w.onBeforeHandleEvents.Store(nil)

			gotErr := joinRun()
			if setupErr != "" {
				t.Fatalf("%s setup error: %s", tc.name, setupErr)
			}
			if observedPeek < tc.wantPeek {
				t.Fatalf("%s expected fast peek >= %d events, got %d", tc.name, tc.wantPeek, observedPeek)
			}
			if !errors.Is(gotErr, ErrCleanupUnconfirmed) {
				t.Fatalf("%s (peek=%d): expected ErrCleanupUnconfirmed, got %v", tc.name, observedPeek, gotErr)
			}
		})
	}
}

// TestR10P1C_UnrelatedPGIDMemberNeverMasksMissingChild verifies Codex R10 P1-C:
// when a watched child P forks a detached child G and dies before direct
// discovery while root separately forks a PGID sibling B, discovering B in the
// launch PGID MUST NOT satisfy P's unobserved fork credit.
func TestR10P1C_UnrelatedPGIDMemberNeverMasksMissingChild(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}
	script := `
import os, sys, time
d = sys.argv[1]
def note(name, val):
    with open(os.path.join(d, name), 'w') as f:
        f.write(str(val))
def wait_file(name):
    while not os.path.exists(os.path.join(d, name)):
        time.sleep(0.0005)
p = os.fork()
if p == 0:
    wait_file('go')
    g = os.fork()
    if g == 0:
        os.setsid()
        fd = os.open(os.devnull, os.O_RDWR)
        for i in range(3):
            os.dup2(fd, i)
        os.close(fd)
        note('g', os.getpid())
        os.execve('/bin/sleep', ['sleep', '5'], {})
    wait_file('exitP')
    os._exit(0)
note('p', p)
wait_file('forkB')
if sys.argv[2] == 'sibling':
    b = os.fork()
    if b == 0:
        note('b', os.getpid())
        time.sleep(0.3)
        os._exit(0)
else:
    note('b', 2)
wait_file('reap')
os.waitpid(p, 0)
if sys.argv[2] == 'sibling':
    os.waitpid(b, 0)
time.sleep(0.15)
`
	for _, mode := range []string{"control", "sibling"} {
		t.Run(mode, func(t *testing.T) {
			old := sharedDarwinWatcher
			w, resume := setupIsolatedDarwinWatcherForR9Test(t)
			sharedDarwinWatcher = w
			defer func() { sharedDarwinWatcher = old }()
			defer closeDarwinWatcherForTest(w)()
			resume()

			dir := t.TempDir()
			getInt := func(n string) int {
				b, _ := os.ReadFile(filepath.Join(dir, n))
				v, _ := strconv.Atoi(strings.TrimSpace(string(b)))
				return v
			}
			touch := func(n string) { _ = os.WriteFile(filepath.Join(dir, n), nil, 0o600) }
			until := func(cond func() bool) bool {
				for range 1500 {
					if cond() {
						return true
					}
					time.Sleep(time.Millisecond)
				}
				return false
			}

			ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, py, "-c", script, dir, mode)
			cmd.Env = r6EnvSlice("r10-p1-c-" + mode)
			done := make(chan error, 1)
			go func() { done <- Run(ctx, cmd, 250*time.Millisecond) }()

			if !until(func() bool {
				p := getInt("p")
				w.mu.Lock()
				defer w.mu.Unlock()
				return p > 1 && w.byPID[p] != nil
			}) {
				cancel()
				<-done
				t.Fatal("watched child P never attached")
			}
			w.syncBarrier(newLaunchGuardState())
			pPID := getInt("p")

			hookCh := make(chan bool, 1)
			var once sync.Once
			hook := func() {
				once.Do(func() {
					if !until(func() bool { return getInt("g") > 1 }) {
						hookCh <- false
						return
					}
					touch("forkB")
					if !until(func() bool { return getInt("b") > 1 }) {
						hookCh <- false
						return
					}
					touch("exitP")
					hookCh <- until(func() bool {
						ru, ok, _ := darwinProcRusage(pPID)
						if !ok || ru.ProcExitAbstime == 0 {
							return false
						}
						gInfo, gOK := inspectDarwinBasicProc(getInt("g"), false)
						return gOK && gInfo.PPID == 1
					})
				})
			}
			w.onBeforeHandleEvents.Store(&hook)
			touch("go")
			select {
			case ok := <-hookCh:
				if !ok {
					w.onBeforeHandleEvents.Store(nil)
					cancel()
					<-done
					t.Fatalf("fixture setup failed g=%d b=%d", getInt("g"), getInt("b"))
				}
			case <-ctx.Done():
				w.onBeforeHandleEvents.Store(nil)
				<-done
				t.Fatal("fixture timeout")
			}
			w.onBeforeHandleEvents.Store(nil)
			w.syncBarrier(newLaunchGuardState())
			touch("reap")

			runErr := <-done
			gPID := getInt("g")
			gAlive := gPID > 1 && syscall.Kill(gPID, 0) == nil
			if gPID > 1 {
				if tok := r4TrackCleanupPID(t, gPID); tok != "" && verifyProcessIdentity(gPID, tok) {
					_ = syscall.Kill(gPID, syscall.SIGKILL)
				}
			}
			if !errors.Is(runErr, ErrCleanupUnconfirmed) {
				t.Fatalf("mode=%s: expected ErrCleanupUnconfirmed, got %v (gPID=%d gAlive=%v)", mode, runErr, gPID, gAlive)
			}
		})
	}
}

// TestR10P2A_ProductionSIGKILLFreezesWaitingParent verifies Codex R10 P2-A
// end-to-end on real OS processes: defaultGroupSignalOps() MUST execute
// SIGSTOP on actual waiting parents before per-PID leaves-first SIGKILL so the
// parent never wakes from wait() and spawns a replacement child.
func TestR10P2A_ProductionSIGKILLFreezesWaitingParent(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}
	dir := t.TempDir()
	script := `
import os, sys, time
d = sys.argv[1]
kids = []
for _ in range(10):
    p = os.fork()
    if p == 0:
        time.sleep(4)
        os._exit(0)
    kids.append(str(p))
with open(os.path.join(d, 'kids'), 'w') as out:
    out.write(' '.join(kids))
os.wait()
with open(os.path.join(d, 'woke'), 'w') as out:
    out.write('resumed')
if os.fork() == 0:
    with open(os.path.join(d, 'replacement'), 'w') as out:
        out.write(str(os.getpid()))
    time.sleep(2)
    os._exit(0)
time.sleep(2)
`
	cmd := exec.Command(py, "-c", script, dir)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	root := cmd.Process.Pid
	read := func(name string) string {
		b, _ := os.ReadFile(filepath.Join(dir, name))
		return string(b)
	}
	for range 1500 {
		if len(strings.Fields(read("kids"))) == 10 {
			break
		}
		time.Sleep(time.Millisecond)
	}
	kids := strings.Fields(read("kids"))
	if len(kids) != 10 {
		t.Fatal("children did not start")
	}
	rp, ok := inspectLiveLineageProcess(root)
	if !ok || rp.PGID != root {
		t.Fatal("failed to inspect root")
	}
	procs := []lineageProcessInfo{rp}
	for _, s := range kids {
		pid, _ := strconv.Atoi(s)
		p, pOK := inspectLiveLineageProcess(pid)
		if !pOK || p.PPID != root || p.PGID != root {
			t.Fatalf("failed to inspect child %d", pid)
		}
		procs = append(procs, p)
		defer func(cp lineageProcessInfo) {
			if verifyProcessIdentity(cp.PID, cp.StartToken) {
				_ = syscall.Kill(cp.PID, syscall.SIGKILL)
			}
		}(p)
	}

	ops := defaultGroupSignalOps()
	ops.snapshotStatus = func() (lineageSnapshotResult, error) {
		return lineageSnapshotResult{processes: procs, incomplete: true}, nil
	}
	if err := signalOwnedGroupWith(root, syscall.SIGKILL, root, rp.StartToken, false, LineageTags{}, ops); err != nil {
		t.Fatalf("signalOwnedGroupWith failed: %v", err)
	}
	for range 50 {
		if read("replacement") != "" {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if pid, _ := strconv.Atoi(strings.TrimSpace(read("replacement"))); pid > 1 {
		if r, live := inspectLiveLineageProcess(pid); live && r.PGID == root {
			if verifyProcessIdentity(pid, r.StartToken) {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
			t.Fatalf("waiting parent woke and spawned surviving replacement pid=%d", pid)
		}
	}
	if read("woke") != "" {
		t.Fatal("waiting parent woke from wait() during per-PID SIGKILL")
	}
}
