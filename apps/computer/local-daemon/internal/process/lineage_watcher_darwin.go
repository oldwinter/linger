//go:build darwin

package process

import (
	"os"
	"sync"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	darwinProcInfoCallListPids = 1
	darwinProcPgrpOnly         = 2
	darwinProcPpidOnly         = 6
	darwinBarrierUserIdent     = 1
)

func darwinListPIDs(kind uint32, arg int) []int {
	var stackBuf [256]int32
	ret, _, errno := unix.Syscall6(
		unix.SYS_PROC_INFO,
		darwinProcInfoCallListPids,
		uintptr(kind),
		uintptr(arg),
		0,
		uintptr(unsafe.Pointer(&stackBuf[0])), //nolint:gosec // G103: PROC_LISTPIDS writes int32 PIDs into this stack buffer.
		uintptr(len(stackBuf)*4),
	)
	if errno != 0 || int(ret) <= 0 {
		return nil
	}
	buf := stackBuf[:]
	if int(ret) >= len(stackBuf)*4 {
		// Retry with a larger buffer when a process spawns >256 direct children.
		big := make([]int32, 4096)
		ret2, _, errno2 := unix.Syscall6(
			unix.SYS_PROC_INFO,
			darwinProcInfoCallListPids,
			uintptr(kind),
			uintptr(arg),
			0,
			uintptr(unsafe.Pointer(&big[0])), //nolint:gosec // G103: PROC_LISTPIDS writes int32 PIDs into this slice backing array.
			uintptr(len(big)*4),
		)
		if errno2 == 0 && int(ret2) > 0 {
			buf = big
			ret = ret2
		}
	}
	n := int(ret) / 4
	if n > len(buf) {
		n = len(buf)
	}
	out := make([]int, 0, n)
	for i := 0; i < n; i++ {
		if buf[i] > 1 {
			out = append(out, int(buf[i]))
		}
	}
	return out
}

func inspectDarwinBasicProc(pid int, allowZombie bool) (lineageProcessInfo, bool) {
	if pid <= 1 {
		return lineageProcessInfo{}, false
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || kp == nil || int(kp.Proc.P_pid) != pid {
		return lineageProcessInfo{}, false
	}
	if !allowZombie && kp.Proc.P_stat == darwinProcZombie {
		return lineageProcessInfo{}, false
	}
	uid := kp.Eproc.Ucred.Uid
	if uid != uint32(os.Getuid()) {
		return lineageProcessInfo{}, false
	}
	startToken, ok := formatDarwinStartToken(kp.Proc.P_starttime)
	if !ok {
		return lineageProcessInfo{}, false
	}
	return lineageProcessInfo{
		PID:           pid,
		PPID:          int(kp.Eproc.Ppid),
		PGID:          int(kp.Eproc.Pgid),
		UID:           uid,
		StartToken:    startToken,
		Name:          darwinCommString(kp.Proc.P_comm),
		EnvReadFailed: true,
	}, true
}

type darwinCapturedChild struct {
	info        lineageProcessInfo
	parentPID   int
	parentToken string
}

type darwinBarrierWaiter struct {
	seq  uint64
	done chan struct{}
}

type darwinWatchedLaunch struct {
	lease         *ownership
	pgid          int
	rootPID       int
	rootToken     string
	tags          LineageTags
	guard         *launchGuardState
	watchedTokens map[int]string
	watchedInfo   map[int]lineageProcessInfo
	exitedPIDs    map[int]bool
}

type darwinKqueueWatcher struct {
	mu             sync.Mutex
	kq             int
	started        bool
	initFailed     bool
	launches       map[*ownership]*darwinWatchedLaunch
	byPID          map[int]*darwinWatchedLaunch
	barrierSeq     uint64
	barrierWaiters []darwinBarrierWaiter
	store          *lineageRegistryStore
}

func newDarwinKqueueWatcher() *darwinKqueueWatcher {
	return &darwinKqueueWatcher{
		kq:       -1,
		launches: make(map[*ownership]*darwinWatchedLaunch),
		byPID:    make(map[int]*darwinWatchedLaunch),
		store:    lineageRegistry,
	}
}

var sharedDarwinWatcher = newDarwinKqueueWatcher()

func (w *darwinKqueueWatcher) ensureStartedLocked() bool {
	if w.started {
		return true
	}
	if w.initFailed {
		return false
	}
	kq, err := unix.Kqueue()
	if err != nil {
		w.initFailed = true
		return false
	}
	// Set close-on-exec so child processes never inherit our shared kqueue fd.
	unix.CloseOnExec(kq)
	_, err = unix.Kevent(kq, []unix.Kevent_t{{
		Ident:  darwinBarrierUserIdent,
		Filter: unix.EVFILT_USER,
		Flags:  unix.EV_ADD | unix.EV_CLEAR,
	}}, nil, nil)
	if err != nil {
		_ = unix.Close(kq)
		w.initFailed = true
		return false
	}
	w.kq = kq
	w.started = true
	go w.loop()
	return true
}

func (w *darwinKqueueWatcher) addWatchLocked(wl *darwinWatchedLaunch, pid int, token string, info lineageProcessInfo) error {
	if prevTok, seen := wl.watchedTokens[pid]; seen && prevTok == token {
		return nil
	}
	wl.watchedTokens[pid] = token
	if info.PID == pid && info.StartToken == token {
		wl.watchedInfo[pid] = info
	}
	w.byPID[pid] = wl
	_, err := unix.Kevent(w.kq, []unix.Kevent_t{{
		Ident:  uint64(pid),
		Filter: unix.EVFILT_PROC,
		Flags:  unix.EV_ADD | unix.EV_ENABLE | unix.EV_CLEAR,
		Fflags: unix.NOTE_FORK | unix.NOTE_EXIT,
	}}, nil, nil)
	if err != nil {
		if w.byPID[pid] == wl {
			delete(w.byPID, pid)
		}
		return err
	}
	return nil
}

func (w *darwinKqueueWatcher) discoverChildrenLocked(
	wl *darwinWatchedLaunch,
	parentPID int,
	parentToken string,
) []darwinCapturedChild {
	var out []darwinCapturedChild
	var walk func(ppid int, ptok string)
	walk = func(ppid int, ptok string) {
		for _, childPID := range darwinListPIDs(darwinProcPpidOnly, ppid) {
			if childPID <= 1 {
				continue
			}
			info, ok := inspectDarwinBasicProc(childPID, false)
			if !ok || info.StartToken == "" {
				if zInfo, zOK := inspectDarwinBasicProc(childPID, true); zOK && zInfo.PPID == ppid {
					if _, seen := wl.watchedTokens[childPID]; !seen {
						wl.guard.markObservationGap("child process exited before event watch attached")
					}
				}
				continue
			}
			if info.PPID != ppid {
				continue
			}
			if existingTok, seen := wl.watchedTokens[childPID]; seen && existingTok == info.StartToken {
				continue
			}
			if err := w.addWatchLocked(wl, childPID, info.StartToken, info); err != nil {
				wl.guard.markObservationGap("failed to watch child process: " + err.Error())
			}
			out = append(out, darwinCapturedChild{
				info:        info,
				parentPID:   ppid,
				parentToken: ptok,
			})
			walk(childPID, info.StartToken)
		}
	}
	walk(parentPID, parentToken)
	return out
}

func (w *darwinKqueueWatcher) discoverPGIDMembersLocked(wl *darwinWatchedLaunch) []darwinCapturedChild {
	if wl.pgid <= 1 || w.store.isLaunchGuardTainted(wl.guard) {
		return nil
	}
	var out []darwinCapturedChild
	for _, pid := range darwinListPIDs(darwinProcPgrpOnly, wl.pgid) {
		if pid <= 1 || pid == wl.rootPID {
			continue
		}
		info, ok := inspectDarwinBasicProc(pid, false)
		if !ok || info.StartToken == "" || info.PGID != wl.pgid {
			continue
		}
		if !startTokenNotBefore(info.StartToken, wl.rootToken) {
			continue
		}
		if existingTok, seen := wl.watchedTokens[pid]; seen && existingTok == info.StartToken {
			continue
		}
		if err := w.addWatchLocked(wl, pid, info.StartToken, info); err != nil {
			wl.guard.markObservationGap("failed to watch process-group member: " + err.Error())
		}
		parentTok := wl.watchedTokens[info.PPID]
		out = append(out, darwinCapturedChild{
			info:        info,
			parentPID:   info.PPID,
			parentToken: parentTok,
		})
		out = append(out, w.discoverChildrenLocked(wl, pid, info.StartToken)...)
	}
	return out
}

func (w *darwinKqueueWatcher) register(
	lease *ownership,
	pgid int,
	rootPID int,
	rootToken string,
	tags LineageTags,
	guard *launchGuardState,
) {
	if lease == nil || rootPID <= 1 || (tags.OperationID == "" && tags.LaunchID == "") {
		return
	}
	w.mu.Lock()
	if !w.ensureStartedLocked() {
		w.mu.Unlock()
		guard.markObservationGap("darwin kqueue unavailable")
		sharedLaunchWatcher.register(lease, pgid, rootPID, rootToken, tags, guard)
		return
	}
	wl := &darwinWatchedLaunch{
		lease:         lease,
		pgid:          pgid,
		rootPID:       rootPID,
		rootToken:     rootToken,
		tags:          tags,
		guard:         guard,
		watchedTokens: make(map[int]string, 4),
		watchedInfo:   make(map[int]lineageProcessInfo, 4),
		exitedPIDs:    make(map[int]bool, 4),
	}
	w.launches[lease] = wl
	if rootToken == "" {
		w.mu.Unlock()
		guard.markObservationGap("root process exited before birth token captured")
		return
	}
	rootInfo, rootOK := inspectDarwinBasicProc(rootPID, true)
	if !rootOK || rootInfo.StartToken != rootToken {
		rootInfo = lineageProcessInfo{
			PID:           rootPID,
			PPID:          os.Getpid(),
			PGID:          pgid,
			UID:           uint32(os.Getuid()),
			StartToken:    rootToken,
			EnvReadFailed: true,
		}
	}
	if err := w.addWatchLocked(wl, rootPID, rootToken, rootInfo); err != nil {
		guard.markObservationGap("root process exited before event watch attached: " + err.Error())
	}
	discovered := w.discoverChildrenLocked(wl, rootPID, rootToken)
	discovered = append(discovered, w.discoverPGIDMembersLocked(wl)...)
	w.mu.Unlock()

	if len(discovered) > 0 {
		w.commitDiscovered(wl, discovered)
	}
}

func (w *darwinKqueueWatcher) unregister(lease *ownership) {
	if lease == nil {
		return
	}
	w.mu.Lock()
	wl := w.launches[lease]
	if wl == nil {
		w.mu.Unlock()
		sharedLaunchWatcher.unregister(lease)
		return
	}
	delete(w.launches, lease)
	kq := w.kq
	pids := make([]int, 0, len(wl.watchedTokens))
	for pid := range wl.watchedTokens {
		if w.byPID[pid] == wl {
			delete(w.byPID, pid)
		}
		pids = append(pids, pid)
	}
	w.mu.Unlock()

	if kq >= 0 && len(pids) > 0 {
		changes := make([]unix.Kevent_t, 0, len(pids))
		for _, pid := range pids {
			changes = append(changes, unix.Kevent_t{
				Ident:  uint64(pid),
				Filter: unix.EVFILT_PROC,
				Flags:  unix.EV_DELETE,
			})
		}
		_, _ = unix.Kevent(kq, changes, nil, nil)
	}
	// Drain any in-flight event processing in loop() before Release retires guard.
	w.syncBarrier()
}

func (w *darwinKqueueWatcher) syncBarrier() {
	w.mu.Lock()
	if !w.started || w.kq < 0 {
		w.mu.Unlock()
		return
	}
	w.barrierSeq++
	seq := w.barrierSeq
	ch := make(chan struct{})
	w.barrierWaiters = append(w.barrierWaiters, darwinBarrierWaiter{seq: seq, done: ch})
	kq := w.kq
	w.mu.Unlock()

	_, err := unix.Kevent(kq, []unix.Kevent_t{{
		Ident:  darwinBarrierUserIdent,
		Filter: unix.EVFILT_USER,
		Fflags: unix.NOTE_TRIGGER,
	}}, nil, nil)
	if err != nil {
		w.releaseBarriersUpTo(seq)
		return
	}
	<-ch
}

func (w *darwinKqueueWatcher) releaseBarriersUpTo(maxSeq uint64) {
	w.mu.Lock()
	if len(w.barrierWaiters) == 0 {
		w.mu.Unlock()
		return
	}
	remaining := w.barrierWaiters[:0]
	var toClose []chan struct{}
	for _, bw := range w.barrierWaiters {
		if bw.seq <= maxSeq {
			toClose = append(toClose, bw.done)
		} else {
			remaining = append(remaining, bw)
		}
	}
	w.barrierWaiters = remaining
	w.mu.Unlock()
	for _, ch := range toClose {
		close(ch)
	}
}

type darwinPendingCommit struct {
	wl         *darwinWatchedLaunch
	discovered []darwinCapturedChild
}

func (w *darwinKqueueWatcher) handleEvents(events []unix.Kevent_t) (sawUser bool) {
	var commits []darwinPendingCommit
	w.mu.Lock()
	for _, ev := range events {
		if ev.Filter == unix.EVFILT_USER {
			sawUser = true
			continue
		}
		if ev.Filter != unix.EVFILT_PROC {
			continue
		}
		pid := int(ev.Ident)
		wl := w.byPID[pid]
		if wl == nil {
			continue
		}
		if ev.Flags&unix.EV_ERROR != 0 || ev.Fflags&unix.NOTE_TRACKERR != 0 {
			wl.guard.markObservationGap("kqueue process tracking error")
		}
		parentToken := wl.watchedTokens[pid]
		didFork := ev.Fflags&unix.NOTE_FORK != 0
		didExit := ev.Fflags&unix.NOTE_EXIT != 0

		found := w.discoverChildrenLocked(wl, pid, parentToken)
		if didFork && len(found) == 0 {
			// Check whether parent already exited or became zombie while forking.
			parentGone := didExit
			if !parentGone {
				if _, alive := inspectDarwinBasicProc(pid, false); !alive {
					parentGone = true
				}
			}
			if parentGone {
				found = append(found, w.discoverPGIDMembersLocked(wl)...)
				if len(found) == 0 {
					wl.guard.markObservationGap("watched process forked and exited before child could be observed")
				}
			}
		} else if didExit {
			found = append(found, w.discoverPGIDMembersLocked(wl)...)
		}
		if didExit {
			wl.exitedPIDs[pid] = true
			if w.byPID[pid] == wl {
				delete(w.byPID, pid)
			}
		}
		if len(found) > 0 {
			commits = append(commits, darwinPendingCommit{wl: wl, discovered: found})
		}
	}
	w.mu.Unlock()

	for _, item := range commits {
		w.commitDiscovered(item.wl, item.discovered)
	}
	return sawUser
}

func (w *darwinKqueueWatcher) loop() {
	events := make([]unix.Kevent_t, 64)
	drainEvents := make([]unix.Kevent_t, 64)
	zeroTimeout := unix.Timespec{}
	for {
		n, err := unix.Kevent(w.kq, nil, events, nil)
		if err != nil {
			if err == unix.EINTR {
				continue
			}
			w.mu.Lock()
			seq := w.barrierSeq
			w.mu.Unlock()
			w.releaseBarriersUpTo(seq)
			return
		}
		w.mu.Lock()
		barrierTarget := w.barrierSeq
		w.mu.Unlock()

		sawUser := w.handleEvents(events[:n])
		if sawUser {
			// Drain any already-queued EVFILT_PROC events before releasing barriers.
			for pass := 0; pass < 8; pass++ {
				dn, derr := unix.Kevent(w.kq, nil, drainEvents, &zeroTimeout)
				if derr != nil || dn <= 0 {
					break
				}
				w.handleEvents(drainEvents[:dn])
			}
			w.releaseBarriersUpTo(barrierTarget)
		}
	}
}

func (w *darwinKqueueWatcher) commitDiscovered(wl *darwinWatchedLaunch, discovered []darwinCapturedChild) {
	if wl == nil || len(discovered) == 0 {
		return
	}
	selfPID := os.Getpid()
	byPID := make(map[int]lineageProcessInfo, len(discovered)*4+8)

	addBasicWithAncestors := func(pid int) {
		visited := make(map[int]bool, 8)
		cur := pid
		for steps := 0; steps < 128 && cur > 1; steps++ {
			if visited[cur] {
				return
			}
			visited[cur] = true
			if _, ok := byPID[cur]; ok {
				next := byPID[cur].PPID
				if next <= 1 || next == cur {
					return
				}
				cur = next
				continue
			}
			info, ok := inspectDarwinBasicProc(cur, false)
			if !ok {
				return
			}
			byPID[cur] = info
			if info.PPID <= 1 || info.PPID == cur {
				return
			}
			cur = info.PPID
		}
	}

	addBasicWithAncestors(selfPID)
	for _, resPID := range currentLiveResidentPIDs() {
		addBasicWithAncestors(resPID)
	}

	// Copy verified watched anchors for this launch under w.mu so a parent that
	// exited microseconds after NOTE_FORK still anchors the kernel-verified
	// (parentPID, parentToken) -> (childPID, childToken) edge, unless its PID
	// has been reused by a different process.
	w.mu.Lock()
	anchors := make(map[int]lineageProcessInfo, len(wl.watchedInfo))
	for pid, info := range wl.watchedInfo {
		anchors[pid] = info
	}
	w.mu.Unlock()

	pgidsToCheck := make(map[int]bool, len(discovered)+1)
	if wl.pgid > 1 {
		pgidsToCheck[wl.pgid] = true
	}

	// Include captured children with the exact PPID verified at NOTE_FORK time!
	usedVerifiedRootAnchor := false
	for _, item := range discovered {
		child := item.info
		byPID[child.PID] = child
		if child.PGID > 1 {
			pgidsToCheck[child.PGID] = true
		}
		if item.parentPID == wl.rootPID && item.parentToken == wl.rootToken {
			usedVerifiedRootAnchor = true
		}
	}

	// Include live (or verified historical anchor) parents from this launch's
	// watched chain, checking live kern.proc.pid first so PID reuse is NEVER
	// masked by a cached anchor.
	for pid, anchor := range anchors {
		if live, ok := inspectDarwinBasicProc(pid, false); ok {
			if _, exists := byPID[pid]; !exists || live.StartToken != anchor.StartToken {
				byPID[pid] = live
			}
		} else if _, exists := byPID[pid]; !exists {
			// Process exited and was not reused: keep its verified anchor only
			// if a discovered child or another anchor points to it.
			byPID[pid] = anchor
		}
	}

	// Include all live members of relevant PGIDs so PGID contamination checks
	// see the exact same members as a full-table scan.
	for pg := range pgidsToCheck {
		for _, memberPID := range darwinListPIDs(darwinProcPgrpOnly, pg) {
			if _, exists := byPID[memberPID]; !exists {
				if info, ok := inspectDarwinBasicProc(memberPID, false); ok {
					byPID[memberPID] = info
				}
			}
		}
	}

	// Traverse full ancestor chains of every included candidate (P2-E invariant).
	initialPIDs := make([]int, 0, len(byPID))
	for pid := range byPID {
		initialPIDs = append(initialPIDs, pid)
	}
	for _, pid := range initialPIDs {
		addBasicWithAncestors(pid)
	}

	// Enrich only this small candidate set with kern.procargs2.
	snapshot := make([]lineageProcessInfo, 0, len(byPID))
	for _, info := range byPID {
		p := info
		enrichCandidateProcessPlatform(&p)
		snapshot = append(snapshot, p)
	}

	wl.lease.mu.Lock()
	rootExited := wl.lease.rootExited
	wl.lease.mu.Unlock()
	if usedVerifiedRootAnchor {
		if rootInfo, ok := byPID[wl.rootPID]; ok && rootInfo.StartToken == wl.rootToken {
			rootExited = false
		}
	}

	snapshotLaunchDescendantsFromSnapshotWithGuard(
		wl.pgid,
		wl.rootPID,
		wl.rootToken,
		rootExited,
		wl.tags,
		selfPID,
		snapshot,
		w.store,
		isProtectedByLiveResident,
		wl.guard,
		true,
	)
}

func (w *darwinKqueueWatcher) stats() (launches int, watchedPIDs int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.launches), len(w.byPID)
}

func registerLaunchWatcherPlatform(lease *ownership, pgid, rootPID int, rootToken string, tags LineageTags, guard *launchGuardState) {
	sharedDarwinWatcher.register(lease, pgid, rootPID, rootToken, tags, guard)
}

func unregisterLaunchWatcherPlatform(lease *ownership) {
	sharedDarwinWatcher.unregister(lease)
}

func syncLaunchWatcherBarrierPlatform(_ *ownership) {
	sharedDarwinWatcher.syncBarrier()
}
