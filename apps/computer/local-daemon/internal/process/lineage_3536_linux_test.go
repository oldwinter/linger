//go:build linux

package process

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestIssue3536_LinuxLaunchLineageSnapshotSkipsPreLaunchEnvironAndHonorsDeadline(t *testing.T) {
	// 1. Start a pre-launch own-UID sleeper strictly before the tracked launch exists
	// (advance at least 2 kernel jiffies so its starttime is strictly below rootTicks - 1).
	preLaunchSleeper := startHelperSleeper(t)
	prePID := preLaunchSleeper.Process.Pid
	time.Sleep(35 * time.Millisecond)

	// 2. Start a tracked launch via process.Start that spawns a detached setsid child
	// closing all inherited stdio descriptors while retaining LINGERX_LAUNCH_ID.
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	opID := fmt.Sprintf("op-3536-linux-%d", time.Now().UnixNano())
	launcher := exec.Command(exe, "-test.run=^TestLineageHelperProcess$")
	launcher.Env = append(os.Environ(),
		"LINGERX_TEST_LINEAGE_HELPER=spawn-escaped",
		EnvManaged+"=1",
		EnvDaemonInstance+"="+CurrentDaemonInstanceID(),
		EnvDaemonPID+"="+strconv.Itoa(os.Getpid()),
		EnvOperationID+"="+opID,
	)
	outBuf := &lockedOutputBuffer{}
	launcher.Stdout = outBuf
	launcher.Stderr = outBuf
	if startErr := Start(launcher); startErr != nil {
		t.Fatalf("Start(launcher): %v", startErr)
	}
	t.Cleanup(func() {
		_ = ReapLaunchLineage(launcher, 2*time.Second)
		Release(launcher)
	})
	if waitErr := Wait(launcher); waitErr != nil {
		t.Fatalf("Wait(launcher): %v (out=%q)", waitErr, string(outBuf.bytesSnapshot()))
	}

	var escaped, grandchild lineageTargetKey
	if n, scanErr := fmt.Sscan(string(outBuf.bytesSnapshot()), &escaped.pid, &escaped.startToken, &grandchild.pid, &grandchild.startToken); scanErr != nil || n != 4 {
		t.Fatalf("parse detached pair from %q: n=%d err=%v", string(outBuf.bytesSnapshot()), n, scanErr)
	}
	for _, key := range []lineageTargetKey{escaped, grandchild} {
		k := key
		t.Cleanup(func() {
			_, _ = signalVerifiedLineageProcessAtomic(k.pid, k.startToken, syscall.SIGKILL, nil)
		})
	}

	v, ok := launches.Load(launcher)
	if !ok {
		t.Fatal("missing ownership lease for launcher")
	}
	lease := v.(*ownership)
	launchID, _, rootPID, _, immutableRootToken, idOK := extractLeaseReapIdentity(lease)
	if !idOK || immutableRootToken == "" {
		t.Fatalf("expected valid launch identity and immutableRootToken, got ok=%v tok=%q", idOK, immutableRootToken)
	}

	// 3. Verify selective launch snapshot skips /proc/<pid>/environ on pre-launch
	// unrelated own-UID processes while enriching post-launch detached descendants
	// and selfPID.
	scanStart := time.Now()
	snap, snapErr := snapshotLaunchLineageProcessesPlatform(launchID, rootPID, immutableRootToken, time.Time{})
	scanElapsed := time.Since(scanStart)
	if snapErr != nil {
		t.Fatalf("snapshotLaunchLineageProcessesPlatform: %v", snapErr)
	}

	var (
		foundPre      *lineageProcessInfo
		foundEscaped  *lineageProcessInfo
		foundGrand    *lineageProcessInfo
		foundSelf     *lineageProcessInfo
		enrichedCount int
	)
	selfPID := os.Getpid()
	for i := range snap {
		p := &snap[i]
		if !p.EnvReadFailed || p.ExecPath != "" || len(p.Args) > 0 {
			enrichedCount++
		}
		switch p.PID {
		case prePID:
			foundPre = p
		case escaped.pid:
			foundEscaped = p
		case grandchild.pid:
			foundGrand = p
		case selfPID:
			foundSelf = p
		}
	}
	t.Logf("live /proc launch snapshot: ownUID=%d enriched=%d elapsed=%v", len(snap), enrichedCount, scanElapsed)

	if foundPre == nil {
		t.Fatalf("expected pre-launch sleeper pid=%d in basic own-UID table", prePID)
	}
	if !foundPre.EnvReadFailed || foundPre.Env != nil || foundPre.ExecPath != "" {
		t.Fatalf("expected pre-launch unrelated process pid=%d to skip exe/cmdline/environ reads, got %+v", prePID, *foundPre)
	}
	if foundEscaped == nil || foundEscaped.EnvReadFailed || foundEscaped.envValue(EnvLaunchID) == "" {
		t.Fatalf("expected post-launch setsid child pid=%d to be enriched with LINGERX_LAUNCH_ID, got %+v", escaped.pid, foundEscaped)
	}
	if foundGrand == nil || foundGrand.EnvReadFailed || foundGrand.envValue(EnvLaunchID) == "" {
		t.Fatalf("expected post-launch setsid grandchild pid=%d to be enriched with LINGERX_LAUNCH_ID, got %+v", grandchild.pid, foundGrand)
	}
	if foundSelf == nil || foundSelf.ExecPath == "" {
		t.Fatalf("expected selfPID=%d to be enriched, got %+v", selfPID, foundSelf)
	}

	// 4. Verify expired deadline aborts immediately without scanning /proc, and
	// tight 25ms ReapLaunchLineage deadline never stretches to 200-460ms.
	expiredStart := time.Now()
	_, expiredErr := snapshotLaunchLineageProcessesPlatform(launchID, rootPID, immutableRootToken, time.Now().Add(-time.Millisecond))
	expiredElapsed := time.Since(expiredStart)
	if !errors.Is(expiredErr, errLineageSnapshotDeadline) {
		t.Fatalf("expired deadline err = %v, want errLineageSnapshotDeadline", expiredErr)
	}
	if expiredElapsed >= 15*time.Millisecond {
		t.Fatalf("expired deadline took %v, want immediate abort (<15ms)", expiredElapsed)
	}

	tightCmd := exec.Command("/bin/true")
	tightCmd.Env = append(os.Environ(),
		EnvManaged+"=1",
		EnvDaemonInstance+"="+CurrentDaemonInstanceID(),
		EnvDaemonPID+"="+strconv.Itoa(os.Getpid()),
		EnvOperationID+"="+opID+"-tight",
	)
	if err := Start(tightCmd); err != nil {
		t.Fatalf("Start(tightCmd): %v", err)
	}
	t.Cleanup(func() { Release(tightCmd) })
	if err := Wait(tightCmd); err != nil {
		t.Fatalf("Wait(tightCmd): %v", err)
	}
	tightStart := time.Now()
	_ = ReapLaunchLineage(tightCmd, 25*time.Millisecond)
	tightElapsed := time.Since(tightStart)
	if tightElapsed >= 85*time.Millisecond {
		t.Fatalf("ReapLaunchLineage(25ms) overran deadline to %v (want <85ms)", tightElapsed)
	}

	// 5. Verify bounded ReapLaunchLineage reaps both detached setsid descendants
	// while leaving the pre-launch sleeper completely untouched.
	rep := ReapLaunchLineage(launcher, 1500*time.Millisecond)
	if rep.Remaining != 0 || rep.Matched < 2 {
		t.Fatalf("ReapLaunchLineage(launcher) = %+v, want Matched>=2 and Remaining==0", rep)
	}
	waitForPIDDead(t, escaped.pid, 2*time.Second)
	waitForPIDDead(t, grandchild.pid, 2*time.Second)
	if !pidIsAlive(prePID) {
		t.Fatalf("ReapLaunchLineage killed pre-launch unrelated process pid=%d", prePID)
	}
}

func TestIssue3536_LinuxWatcherSkipsFullProcScanAfterWatchedRootExits(t *testing.T) {
	var hubScans atomic.Int32
	hub := newLaunchWatcherHub()
	hub.basicScan = func() ([]lineageProcessInfo, error) {
		hubScans.Add(1)
		return snapshotBasicProcessesPlatform()
	}

	w := newLinuxPidfdWatcher()
	w.fallbackHub = hub

	lease := &ownership{started: true, rootExited: false, launchID: "launch-3536-watcher"}
	guard := newLaunchGuardState()
	wl := &linuxWatchedLaunch{
		lease:         lease,
		pgid:          801,
		rootPID:       801,
		rootToken:     "100",
		tags:          LineageTags{OperationID: "op-3536-watcher", LaunchID: "launch-3536-watcher"},
		guard:         guard,
		watchedTokens: map[int]string{801: "100"},
		watchedInfo:   make(map[int]lineageProcessInfo),
		pidfds:        make(map[int]int),
	}
	w.launches[lease] = wl

	rootAlive := true
	w.inspectAllowZombieFn = func(pid int) (lineageProcessInfo, string, bool) {
		if pid == 801 && rootAlive {
			return lineageProcessInfo{PID: 801, StartToken: "100"}, "S", true
		}
		return lineageProcessInfo{}, "", false
	}
	w.directChildPIDsFn = func(ppid int) ([]int, bool, bool) {
		if ppid == 801 && rootAlive {
			return nil, true, false
		}
		return nil, false, false
	}

	// Initial scan while root is alive confirms CONFIG_PROC_CHILDREN support.
	w.scanWatchedChildren(wl)
	if !wl.childrenSupported.Load() {
		t.Fatal("expected childrenSupported to be latched after live /proc/<pid>/task/*/children probe")
	}
	if got := hubScans.Load(); got != 0 {
		t.Fatalf("expected 0 fallback hub scans while CONFIG_PROC_CHILDREN is supported, got %d", got)
	}

	// Simulate root exit & reap (watchedTokens drains to empty) followed by
	// repeated periodic sweeps while lease sits in quarantine awaiting Release.
	rootAlive = false
	lease.rootExited = true
	for range 5 {
		w.scanWatchedChildren(wl)
	}
	if got := hubScans.Load(); got != 0 {
		t.Fatalf("expected 0 fallback full /proc scans after root exit on CONFIG_PROC_CHILDREN kernel, got %d", got)
	}
}
