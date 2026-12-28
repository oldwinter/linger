//go:build darwin

package process

import (
	"errors"
	"os"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	darwinProcInfoCallListPids = 1
	darwinProcPgrpOnly         = 2
	darwinProcPpidOnly         = 6
	darwinBarrierUserIdent     = 1
)

func keventRetryEINTR(kq int, changes, events []unix.Kevent_t, timeout *unix.Timespec) (int, error) {
	for {
		n, err := unix.Kevent(kq, changes, events, timeout)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		return n, err
	}
}

// darwinListPIDs queries XNU PROC_LISTPIDS, retrying on EINTR and growing the
// buffer dynamically until the kernel returns fewer bytes than the buffer size
// so large process trees are never silently truncated. complete is false when
// an unexpected error or cap truncation leaves completeness unprovable.
func darwinListPIDs(kind uint32, arg int) ([]int, bool) {
	const maxCap = 65536
	var stackBuf [256]int32
	buf := stackBuf[:]
	for {
		var ret uintptr
		var errno syscall.Errno
		for {
			ret, _, errno = unix.Syscall6(
				unix.SYS_PROC_INFO,
				darwinProcInfoCallListPids,
				uintptr(kind),
				uintptr(arg),
				0,
				uintptr(unsafe.Pointer(&buf[0])), //nolint:gosec // G103: PROC_LISTPIDS writes int32 PIDs into buf.
				uintptr(len(buf)*4),
			)
			if errno == syscall.EINTR {
				continue
			}
			break
		}
		if errno != 0 {
			if errno == syscall.ESRCH {
				return nil, true
			}
			return nil, false
		}
		nBytes := int(ret)
		if nBytes <= 0 {
			return nil, true
		}
		if nBytes >= len(buf)*4 {
			nextCap := len(buf) * 4
			if nextCap > maxCap {
				n := min(nBytes/4, len(buf))
				out := make([]int, 0, n)
				for i := 0; i < n; i++ {
					if buf[i] > 1 {
						out = append(out, int(buf[i]))
					}
				}
				return out, false
			}
			buf = make([]int32, nextCap)
			continue
		}
		n := nBytes / 4
		out := make([]int, 0, n)
		for i := 0; i < n; i++ {
			if buf[i] > 1 {
				out = append(out, int(buf[i]))
			}
		}
		return out, true
	}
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
	seq   uint64
	done  chan struct{}
	guard *launchGuardState
}

type darwinWatchedLaunch struct {
	watchToken          uint64
	lease               *ownership
	pgid                int
	rootPID             int
	rootToken           string
	tags                LineageTags
	guard               *launchGuardState
	watchedTokens       map[int]string
	watchedInfo         map[int]lineageProcessInfo
	exitedPIDs          map[int]bool
	proactiveChildCount map[int]int
}

type darwinKqueueWatcher struct {
	mu                   sync.Mutex
	kq                   int
	started              bool
	initFailed           bool
	loopExited           bool
	nextWatchToken       uint64
	launches             map[*ownership]*darwinWatchedLaunch
	byPID                map[int]*darwinWatchedLaunch
	barrierSeq           uint64
	barrierWaiters       []darwinBarrierWaiter
	store                *lineageRegistryStore
	onBeforeHandleEvents atomic.Pointer[func()]
	onBeforeCommit       atomic.Pointer[func(*darwinWatchedLaunch)]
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
	if w.started && !w.loopExited {
		return true
	}
	if w.initFailed || w.loopExited {
		return false
	}
	kq, err := unix.Kqueue()
	if err != nil {
		w.initFailed = true
		return false
	}
	// Set close-on-exec so child processes never inherit our shared kqueue fd.
	unix.CloseOnExec(kq)
	_, err = keventRetryEINTR(kq, []unix.Kevent_t{{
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
	if prevTok, seen := wl.watchedTokens[pid]; seen && prevTok == token && w.byPID[pid] == wl {
		return nil
	}
	wl.watchedTokens[pid] = token
	if info.PID == pid && info.StartToken == token {
		wl.watchedInfo[pid] = info
	}
	w.byPID[pid] = wl
	_, err := keventRetryEINTR(w.kq, []unix.Kevent_t{{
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

// discoverChildrenLocked walks direct and transitive children of parentPID.
// When creditParent is true, each newly discovered direct child of parentPID
// grants one proactive fork credit so an already-queued NOTE_FORK for that
// child is not falsely flagged as an unresolved fork.
func (w *darwinKqueueWatcher) discoverChildrenLocked(
	wl *darwinWatchedLaunch,
	parentPID int,
	parentToken string,
	creditParent bool,
) ([]darwinCapturedChild, bool) {
	var out []darwinCapturedChild
	allComplete := true
	var walk func(ppid int, ptok string, credit bool)
	walk = func(ppid int, ptok string, credit bool) {
		children, complete := darwinListPIDs(darwinProcPpidOnly, ppid)
		if !complete {
			allComplete = false
		}
		for _, childPID := range children {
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
			if credit {
				wl.proactiveChildCount[ppid]++
			}
			out = append(out, darwinCapturedChild{
				info:        info,
				parentPID:   ppid,
				parentToken: ptok,
			})
			// 3-step exact observation for childPID:
			//  1. Capture grandchildren already present BEFORE NOTE_FORK is armed (no credit).
			//  2. Arm NOTE_FORK | NOTE_EXIT on childPID.
			//  3. Capture grandchildren born right after arming (with credit).
			walk(childPID, info.StartToken, false)
			if err := w.addWatchLocked(wl, childPID, info.StartToken, info); err != nil {
				wl.guard.markObservationGap("failed to watch child process: " + err.Error())
			}
			walk(childPID, info.StartToken, true)
		}
	}
	walk(parentPID, parentToken, creditParent)
	return out, allComplete
}

func (w *darwinKqueueWatcher) discoverPGIDMembersLocked(wl *darwinWatchedLaunch) ([]darwinCapturedChild, bool) {
	if wl.pgid <= 1 || w.store.isLaunchGuardTainted(wl.guard) {
		return nil, true
	}
	members, complete := darwinListPIDs(darwinProcPgrpOnly, wl.pgid)
	allComplete := complete
	var out []darwinCapturedChild
	for _, pid := range members {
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
		parentTok := wl.watchedTokens[info.PPID]
		out = append(out, darwinCapturedChild{
			info:        info,
			parentPID:   info.PPID,
			parentToken: parentTok,
		})
		preChildren, preOK := w.discoverChildrenLocked(wl, pid, info.StartToken, false)
		if !preOK {
			allComplete = false
		}
		out = append(out, preChildren...)
		if err := w.addWatchLocked(wl, pid, info.StartToken, info); err != nil {
			wl.guard.markObservationGap("failed to watch process-group member: " + err.Error())
		}
		postChildren, postOK := w.discoverChildrenLocked(wl, pid, info.StartToken, true)
		if !postOK {
			allComplete = false
		}
		out = append(out, postChildren...)
	}
	return out, allComplete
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
	w.nextWatchToken++
	wl := &darwinWatchedLaunch{
		watchToken:          w.nextWatchToken,
		lease:               lease,
		pgid:                pgid,
		rootPID:             rootPID,
		rootToken:           rootToken,
		tags:                tags,
		guard:               guard,
		watchedTokens:       make(map[int]string, 4),
		watchedInfo:         make(map[int]lineageProcessInfo, 4),
		exitedPIDs:          make(map[int]bool, 4),
		proactiveChildCount: make(map[int]int, 4),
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
	// 3-step exact observation for rootPID:
	//  1. Pre-arm scan (no credit).
	//  2. Arm EVFILT_PROC NOTE_FORK | NOTE_EXIT.
	//  3. Post-arm scan (with credit for children born between step 2 and step 3).
	discovered, preOK := w.discoverChildrenLocked(wl, rootPID, rootToken, false)
	if err := w.addWatchLocked(wl, rootPID, rootToken, rootInfo); err != nil {
		guard.markObservationGap("root process exited before event watch attached: " + err.Error())
	}
	postDiscovered, postOK := w.discoverChildrenLocked(wl, rootPID, rootToken, true)
	discovered = append(discovered, postDiscovered...)
	pgDiscovered, pgOK := w.discoverPGIDMembersLocked(wl)
	discovered = append(discovered, pgDiscovered...)
	if !preOK || !postOK || !pgOK {
		guard.markObservationGap("incomplete initial child discovery")
	}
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
	// Under w.mu, ONLY delete kqueue filters for PIDs still owned by THIS
	// exact watched launch (watchToken match), so an old lease can never
	// EV_DELETE a reused PID now watched by a newer active lease.
	var deleteChanges []unix.Kevent_t
	ownedPIDs := make([]int, 0, len(wl.watchedTokens))
	for pid := range wl.watchedTokens {
		ownedPIDs = append(ownedPIDs, pid)
		if cur := w.byPID[pid]; cur != nil && cur.watchToken == wl.watchToken {
			delete(w.byPID, pid)
			if w.kq >= 0 && !w.loopExited {
				deleteChanges = append(deleteChanges, unix.Kevent_t{
					Ident:  uint64(pid),
					Filter: unix.EVFILT_PROC,
					Flags:  unix.EV_DELETE,
				})
			}
		}
	}
	if len(deleteChanges) > 0 {
		_, _ = keventRetryEINTR(w.kq, deleteChanges, nil, nil)
	}
	guard := wl.guard
	launchID := wl.tags.LaunchID
	w.mu.Unlock()

	sharedLaunchWatcher.evictLaunch(launchID, ownedPIDs...)
	// Drain any in-flight event processing in loop() before Release retires guard.
	w.syncBarrier(guard)
}

func (w *darwinKqueueWatcher) syncBarrier(guard *launchGuardState) {
	_ = w.syncBarrierWait(guard, 0, false)
}

// syncBarrierBounded flushes all kernel events queued prior to this call and
// waits up to budget for loop() to finish handling and committing them. When
// budget <= 0 or the deadline expires before the barrier completes, it returns
// false so the caller can fail closed with ErrCleanupUnconfirmed and continue
// in background.
func (w *darwinKqueueWatcher) syncBarrierBounded(guard *launchGuardState, budget time.Duration) bool {
	return w.syncBarrierWait(guard, budget, true)
}

func (w *darwinKqueueWatcher) syncBarrierWait(guard *launchGuardState, budget time.Duration, bounded bool) bool {
	w.mu.Lock()
	if !w.started || w.kq < 0 || w.loopExited {
		exited := w.loopExited
		w.mu.Unlock()
		if exited {
			guard.markObservationGap("darwin kqueue watcher loop exited")
		}
		return true
	}
	if bounded && budget <= 0 {
		w.mu.Unlock()
		return false
	}
	w.barrierSeq++
	seq := w.barrierSeq
	ch := make(chan struct{})
	w.barrierWaiters = append(w.barrierWaiters, darwinBarrierWaiter{seq: seq, done: ch, guard: guard})
	// NOTE_TRIGGER on EVFILT_USER is non-blocking; executing it under w.mu
	// guarantees that any drain observing barrierSeq >= seq runs strictly after
	// this trigger is visible to the kernel kqueue.
	_, err := keventRetryEINTR(w.kq, []unix.Kevent_t{{
		Ident:  darwinBarrierUserIdent,
		Filter: unix.EVFILT_USER,
		Fflags: unix.NOTE_TRIGGER,
	}}, nil, nil)
	if err != nil {
		w.removeBarrierWaiterLocked(seq)
		w.mu.Unlock()
		guard.markObservationGap("darwin kqueue barrier trigger failed: " + err.Error())
		return true
	}
	w.mu.Unlock()

	if !bounded {
		<-ch
		return true
	}
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case <-ch:
		return true
	case <-timer.C:
		w.mu.Lock()
		w.removeBarrierWaiterLocked(seq)
		w.mu.Unlock()
		return false
	}
}

func (w *darwinKqueueWatcher) removeBarrierWaiterLocked(seq uint64) {
	remaining := w.barrierWaiters[:0]
	for _, bw := range w.barrierWaiters {
		if bw.seq == seq {
			continue
		}
		remaining = append(remaining, bw)
	}
	w.barrierWaiters = remaining
}

func (w *darwinKqueueWatcher) releaseBarriersUpTo(maxSeq uint64) (retriggerErr error) {
	w.mu.Lock()
	if len(w.barrierWaiters) == 0 {
		w.mu.Unlock()
		return nil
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
	if len(w.barrierWaiters) > 0 && !w.loopExited && w.kq >= 0 {
		_, retriggerErr = keventRetryEINTR(w.kq, []unix.Kevent_t{{
			Ident:  darwinBarrierUserIdent,
			Filter: unix.EVFILT_USER,
			Fflags: unix.NOTE_TRIGGER,
		}}, nil, nil)
	}
	w.mu.Unlock()
	for _, ch := range toClose {
		close(ch)
	}
	return retriggerErr
}

type darwinPendingCommit struct {
	wl         *darwinWatchedLaunch
	discovered []darwinCapturedChild
}

func (w *darwinKqueueWatcher) handleEvents(events []unix.Kevent_t) (sawUser bool) {
	if hookPtr := w.onBeforeHandleEvents.Load(); hookPtr != nil && *hookPtr != nil {
		(*hookPtr)()
	}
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

		found, complete := w.discoverChildrenLocked(wl, pid, parentToken, false)
		if !complete {
			wl.guard.markObservationGap("incomplete child process list during event handling")
		}
		if didFork && len(found) == 0 {
			if wl.proactiveChildCount[pid] > 0 {
				wl.proactiveChildCount[pid]--
			} else {
				pgFound, pgComplete := w.discoverPGIDMembersLocked(wl)
				found = append(found, pgFound...)
				if !pgComplete {
					wl.guard.markObservationGap("incomplete process-group list on fork")
				}
				if len(found) == 0 {
					// Observed NOTE_FORK on a watched process (alive or exited)
					// with zero newly observable children and zero proactive
					// credit: a child forked and exited (or was reaped) before
					// we could observe or attach a watch to it, so a detached
					// grandchild cannot be ruled out.
					wl.guard.markObservationGap("watched process forked before child could be observed")
				}
			}
		} else if didExit {
			pgFound, pgComplete := w.discoverPGIDMembersLocked(wl)
			found = append(found, pgFound...)
			if !pgComplete {
				wl.guard.markObservationGap("incomplete process-group list on exit")
			}
		}
		if didExit {
			wl.exitedPIDs[pid] = true
			if cur := w.byPID[pid]; cur != nil && cur.watchToken == wl.watchToken {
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
	defer func() {
		w.mu.Lock()
		w.loopExited = true
		waiters := w.barrierWaiters
		w.barrierWaiters = nil
		for _, wl := range w.launches {
			wl.guard.markObservationGap("darwin kqueue watcher loop exited")
		}
		w.mu.Unlock()
		for _, bw := range waiters {
			bw.guard.markObservationGap("darwin kqueue watcher loop exited")
			close(bw.done)
		}
	}()

	events := make([]unix.Kevent_t, 64)
	drainEvents := make([]unix.Kevent_t, 64)
	zeroTimeout := unix.Timespec{}
	for {
		n, err := keventRetryEINTR(w.kq, nil, events, nil)
		if err != nil {
			return
		}
		sawUser := w.handleEvents(events[:n])
		if sawUser {
			// Drain all already-queued events until the kernel queue is empty
			// so every EVFILT_PROC preceding coveredSeq has been handled and
			// committed before releasing waiters. releaseBarriersUpTo
			// atomically re-triggers EVFILT_USER if newer waiters remain.
			var coveredSeq uint64
			for pass := 0; pass < 64; pass++ {
				w.mu.Lock()
				preDrainSeq := w.barrierSeq
				w.mu.Unlock()
				dn, derr := keventRetryEINTR(w.kq, nil, drainEvents, &zeroTimeout)
				if derr != nil {
					return
				}
				if dn == 0 {
					coveredSeq = preDrainSeq
					break
				}
				w.handleEvents(drainEvents[:dn])
			}
			if trigErr := w.releaseBarriersUpTo(coveredSeq); trigErr != nil {
				return
			}
		}
	}
}

func (w *darwinKqueueWatcher) commitDiscovered(wl *darwinWatchedLaunch, discovered []darwinCapturedChild) {
	if wl == nil || len(discovered) == 0 {
		return
	}
	if hookPtr := w.onBeforeCommit.Load(); hookPtr != nil && *hookPtr != nil {
		(*hookPtr)(wl)
	}
	if wl.guard != nil {
		wl.guard.scanMu.Lock()
		defer wl.guard.scanMu.Unlock()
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
			if existing, ok := byPID[cur]; ok {
				next := existing.PPID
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

	// Include captured children with the exact PPID verified at NOTE_FORK time.
	usedVerifiedRootAnchor := false
	reachesVerifiedRoot := func(startPID int, startToken string) bool {
		curPID := startPID
		curTok := startToken
		visited := make(map[int]bool, 8)
		for steps := 0; steps < 64 && curPID > 1; steps++ {
			if visited[curPID] {
				return false
			}
			visited[curPID] = true
			if curPID == wl.rootPID && curTok == wl.rootToken {
				return true
			}
			anc, ok := anchors[curPID]
			if !ok || anc.StartToken == "" || (curTok != "" && anc.StartToken != curTok) {
				return false
			}
			curPID = anc.PPID
			curTok = ""
			if parentAnc, pOK := anchors[curPID]; pOK {
				curTok = parentAnc.StartToken
			}
		}
		return false
	}
	for _, item := range discovered {
		child := item.info
		byPID[child.PID] = child
		if child.PGID > 1 {
			pgidsToCheck[child.PGID] = true
		}
		if reachesVerifiedRoot(item.parentPID, item.parentToken) {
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
			byPID[pid] = anchor
		}
	}

	// Include all live members of relevant PGIDs so PGID contamination checks
	// see the exact same members as a full-table scan.
	for pg := range pgidsToCheck {
		members, complete := darwinListPIDs(darwinProcPgrpOnly, pg)
		if !complete {
			wl.guard.markObservationGap("incomplete process-group membership list during commit")
		}
		for _, memberPID := range members {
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
		false, // scanMu already held across capture + enrich + commit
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

func syncLaunchWatcherBarrierPlatform(lease *ownership) {
	var guard *launchGuardState
	if lease != nil {
		lease.mu.Lock()
		guard = lease.lineageGuard
		lease.mu.Unlock()
	}
	sharedDarwinWatcher.syncBarrier(guard)
}

func syncLaunchWatcherBarrierBoundedPlatform(lease *ownership, budget time.Duration) bool {
	var guard *launchGuardState
	if lease != nil {
		lease.mu.Lock()
		guard = lease.lineageGuard
		lease.mu.Unlock()
	}
	return sharedDarwinWatcher.syncBarrierBounded(guard, budget)
}
