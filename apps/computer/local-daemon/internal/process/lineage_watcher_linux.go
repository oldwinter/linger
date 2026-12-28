//go:build linux

package process

import (
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	linuxSweepInterval           = 50 * time.Millisecond
	linuxMaxBarrierDrainPasses   = 16
	linuxMaxBarrierDrainDuration = 50 * time.Millisecond
)

func linuxDirectChildPIDs(ppid int) (children []int, supported bool, incomplete bool) {
	if ppid <= 1 {
		return nil, false, false
	}
	taskDir := filepath.Join("/proc", strconv.Itoa(ppid), "task")
	tasks, err := os.ReadDir(taskDir)
	if err != nil {
		if IsProcessGoneErr(err) {
			return nil, false, false
		}
		return nil, false, true
	}
	var out []int
	seen := make(map[int]bool)
	for _, t := range tasks {
		tidDir := filepath.Join(taskDir, t.Name())
		raw, err := os.ReadFile(filepath.Join(tidDir, "children"))
		if err != nil {
			if IsProcessGoneErr(err) {
				// Distinguish a kernel without CONFIG_PROC_CHILDREN (task dir
				// still exists) from a thread vanishing mid-walk (partial read).
				if _, statErr := os.Stat(tidDir); statErr == nil {
					continue
				}
				if supported || len(tasks) > 1 {
					incomplete = true
				}
				continue
			}
			incomplete = true
			continue
		}
		supported = true
		for _, field := range strings.Fields(string(raw)) {
			childPID, err := strconv.Atoi(field)
			if err != nil || childPID <= 1 || seen[childPID] {
				continue
			}
			seen[childPID] = true
			out = append(out, childPID)
		}
	}
	return out, supported, incomplete
}

func inspectLinuxBasicProcAllowZombie(pid int) (lineageProcessInfo, string, bool) {
	if pid <= 1 {
		return lineageProcessInfo{}, "", false
	}
	procDir := filepath.Join("/proc", strconv.Itoa(pid))
	fi, err := os.Stat(procDir)
	if err != nil {
		return lineageProcessInfo{}, "", false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || st.Uid != uint32(os.Getuid()) {
		return lineageProcessInfo{}, "", false
	}
	statBytes, err := os.ReadFile(filepath.Join(procDir, "stat"))
	if err != nil {
		return lineageProcessInfo{}, "", false
	}
	name, state, ppid, pgid, startToken, ok := parseLinuxProcStat(string(statBytes))
	if !ok || state == "X" {
		return lineageProcessInfo{}, "", false
	}
	return lineageProcessInfo{
		PID:           pid,
		PPID:          ppid,
		PGID:          pgid,
		UID:           st.Uid,
		StartToken:    startToken,
		Name:          name,
		EnvReadFailed: true,
	}, state, true
}

func inspectLinuxBasicProc(pid int) (lineageProcessInfo, bool) {
	info, state, ok := inspectLinuxBasicProcAllowZombie(pid)
	if !ok || state == "Z" || state == "X" {
		return lineageProcessInfo{}, false
	}
	return info, true
}

func pidfdOpenRetryEINTR(pid int, flags int) (int, error) {
	for {
		fd, err := unix.PidfdOpen(pid, flags)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		return fd, err
	}
}

func epollCtlRetryEINTR(epfd int, op int, fd int, event *unix.EpollEvent) error {
	for {
		err := unix.EpollCtl(epfd, op, fd, event)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		return err
	}
}

func epollWaitRetryEINTR(epfd int, events []unix.EpollEvent, msec int, now func() time.Time) (int, error) {
	return epollWaitWithDeadline(now, func(remMs int) (int, error) {
		return unix.EpollWait(epfd, events, remMs)
	}, msec)
}

func writeEventFDRetryEINTR(evfd int) error {
	if evfd < 0 {
		return nil
	}
	var one [8]byte
	binary.LittleEndian.PutUint64(one[:], 1)
	for {
		_, err := unix.Write(evfd, one[:])
		if errors.Is(err, unix.EINTR) {
			continue
		}
		if errors.Is(err, unix.EAGAIN) {
			return nil
		}
		return err
	}
}

type linuxBarrierWaiter struct {
	seq   uint64
	done  chan struct{}
	guard *launchGuardState
}

type linuxCapturedChild struct {
	info        lineageProcessInfo
	parentPID   int
	parentToken string
}

type linuxWatchedLaunch struct {
	lease         *ownership
	pgid          int
	rootPID       int
	rootToken     string
	tags          LineageTags
	guard         *launchGuardState
	watchedTokens map[int]string
	watchedInfo   map[int]lineageProcessInfo
	exitedPIDs    map[int]bool
	pidfds        map[int]int // pid -> pidfd
	unregistered  atomic.Bool
}

type linuxWatchedFD struct {
	wl     *linuxWatchedLaunch
	pid    int
	cookie int32
}

type linuxPidfdWatcher struct {
	mu             sync.Mutex
	epfd           int
	evfd           int
	started        bool
	initFailed     bool
	loopExited     bool
	nextFDCookie   int32
	launches       map[*ownership]*linuxWatchedLaunch
	migrating      map[*ownership]*linuxWatchedLaunch
	byFD           map[int]linuxWatchedFD
	barrierSeq     uint64
	barrierWaiters []linuxBarrierWaiter
	now            func() time.Time
	store          *lineageRegistryStore
	fallbackHub    *launchWatcherHub
}

func newLinuxPidfdWatcher() *linuxPidfdWatcher {
	return &linuxPidfdWatcher{
		epfd:        -1,
		evfd:        -1,
		launches:    make(map[*ownership]*linuxWatchedLaunch),
		migrating:   make(map[*ownership]*linuxWatchedLaunch),
		byFD:        make(map[int]linuxWatchedFD),
		now:         time.Now,
		store:       lineageRegistry,
		fallbackHub: sharedLaunchWatcher,
	}
}

var sharedLinuxWatcher = newLinuxPidfdWatcher()

func (w *linuxPidfdWatcher) currentNow() time.Time {
	if w.now != nil {
		return w.now()
	}
	return time.Now()
}

func (w *linuxPidfdWatcher) hub() *launchWatcherHub {
	if w.fallbackHub != nil {
		return w.fallbackHub
	}
	return sharedLaunchWatcher
}

func (w *linuxPidfdWatcher) currentStore() *lineageRegistryStore {
	if w.store != nil {
		return w.store
	}
	return lineageRegistry
}

func (w *linuxPidfdWatcher) nextCookieLocked() int32 {
	w.nextFDCookie++
	if w.nextFDCookie <= 0 {
		w.nextFDCookie = 1
	}
	return w.nextFDCookie
}

func (w *linuxPidfdWatcher) ensureStartedLocked() bool {
	if w.started && !w.loopExited {
		return true
	}
	if w.initFailed || w.loopExited {
		return false
	}
	epfd, err := unix.EpollCreate1(unix.EPOLL_CLOEXEC)
	if err != nil {
		w.initFailed = true
		return false
	}
	evfd, err := unix.Eventfd(0, unix.EFD_NONBLOCK|unix.EFD_CLOEXEC)
	if err != nil {
		_ = unix.Close(epfd)
		w.initFailed = true
		return false
	}
	if err := epollCtlRetryEINTR(epfd, unix.EPOLL_CTL_ADD, evfd, &unix.EpollEvent{
		Events: unix.EPOLLIN,
		Fd:     int32(evfd),
	}); err != nil {
		_ = unix.Close(evfd)
		_ = unix.Close(epfd)
		w.initFailed = true
		return false
	}
	w.epfd = epfd
	w.evfd = evfd
	w.started = true
	go w.loop(epfd, evfd)
	return true
}

func (w *linuxPidfdWatcher) addPidfdLocked(
	wl *linuxWatchedLaunch,
	pid int,
	expectedPPID int,
	expectedToken string,
	allowZombie bool,
) error {
	if prevTok, seen := wl.watchedTokens[pid]; seen && prevTok == expectedToken {
		return nil
	}
	infoBefore, stateBefore, okBefore := inspectLinuxBasicProcAllowZombie(pid)
	if !okBefore || (!allowZombie && stateBefore == "Z") || infoBefore.StartToken != expectedToken {
		return unix.ESRCH
	}
	if expectedPPID > 1 && infoBefore.PPID != expectedPPID {
		return unix.ESRCH
	}
	pidfd, err := pidfdOpenRetryEINTR(pid, 0)
	if err != nil {
		return err
	}
	// Re-verify exact birth token, non-zombie state (except direct unreaped
	// rootPID), and exact parent relationship AFTER pidfd_open so PID reuse,
	// reparenting (including PPID==1), or early child exit never slips past.
	infoAfter, stateAfter, okAfter := inspectLinuxBasicProcAllowZombie(pid)
	if !okAfter || infoAfter.StartToken != expectedToken {
		_ = unix.Close(pidfd)
		return errors.New("process identity changed during pidfd_open")
	}
	if !allowZombie && stateAfter == "Z" {
		_ = unix.Close(pidfd)
		return errors.New("child process became zombie during pidfd_open")
	}
	if expectedPPID > 1 && infoAfter.PPID != expectedPPID {
		_ = unix.Close(pidfd)
		return errors.New("process parent changed during pidfd_open")
	}
	cookie := w.nextCookieLocked()
	if err := epollCtlRetryEINTR(w.epfd, unix.EPOLL_CTL_ADD, pidfd, &unix.EpollEvent{
		Events: unix.EPOLLIN,
		Fd:     int32(pidfd),
		Pad:    cookie,
	}); err != nil {
		_ = unix.Close(pidfd)
		return err
	}
	wl.watchedTokens[pid] = expectedToken
	wl.watchedInfo[pid] = infoAfter
	wl.pidfds[pid] = pidfd
	w.byFD[pidfd] = linuxWatchedFD{wl: wl, pid: pid, cookie: cookie}
	return nil
}

func (w *linuxPidfdWatcher) register(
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
		w.hub().register(lease, pgid, rootPID, rootToken, tags, guard)
		return
	}
	wl := &linuxWatchedLaunch{
		lease:         lease,
		pgid:          pgid,
		rootPID:       rootPID,
		rootToken:     rootToken,
		tags:          tags,
		guard:         guard,
		watchedTokens: make(map[int]string, 4),
		watchedInfo:   make(map[int]lineageProcessInfo, 4),
		exitedPIDs:    make(map[int]bool, 4),
		pidfds:        make(map[int]int, 4),
	}
	if rootToken == "" {
		w.launches[lease] = wl
		evfd := w.evfd
		w.mu.Unlock()
		guard.markObservationGap("root process exited before birth token captured")
		_ = writeEventFDRetryEINTR(evfd)
		return
	}
	// Register before cmd.Wait() can run: rootPID is guaranteed to be our
	// unreaped direct child (live or zombie "Z" for fast commands like /usr/bin/true).
	if err := w.addPidfdLocked(wl, rootPID, 0, rootToken, true); err != nil {
		if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EOPNOTSUPP) {
			w.mu.Unlock()
			w.hub().register(lease, pgid, rootPID, rootToken, tags, guard)
			return
		}
		guard.markObservationGap("root process exited before pidfd watch attached: " + err.Error())
	}
	w.launches[lease] = wl
	evfd := w.evfd
	w.mu.Unlock()
	_ = writeEventFDRetryEINTR(evfd)
	w.scanWatchedChildren(wl)
}

func (w *linuxPidfdWatcher) unregister(lease *ownership) {
	if lease == nil {
		return
	}
	w.mu.Lock()
	wl := w.launches[lease]
	if wl == nil {
		if mwl := w.migrating[lease]; mwl != nil {
			mwl.unregistered.Store(true)
		}
		w.mu.Unlock()
		w.hub().unregister(lease)
		return
	}
	wl.unregistered.Store(true)
	delete(w.launches, lease)
	ownedPIDs := make([]int, 0, len(wl.watchedTokens))
	for pid := range wl.watchedTokens {
		ownedPIDs = append(ownedPIDs, pid)
	}
	for pid, fd := range wl.pidfds {
		delete(w.byFD, fd)
		if w.epfd >= 0 {
			_ = epollCtlRetryEINTR(w.epfd, unix.EPOLL_CTL_DEL, fd, nil)
		}
		_ = unix.Close(fd)
		delete(wl.pidfds, pid)
	}
	guard := wl.guard
	launchID := wl.tags.LaunchID
	w.mu.Unlock()

	w.hub().evictLaunch(launchID, ownedPIDs...)
	w.hub().unregister(lease)
	w.syncBarrier(guard)
}

func (w *linuxPidfdWatcher) syncBarrier(guard *launchGuardState) {
	_ = w.syncBarrierWait(guard, 0, false)
}

func (w *linuxPidfdWatcher) syncBarrierBounded(guard *launchGuardState, budget time.Duration) bool {
	return w.syncBarrierWait(guard, budget, true)
}

func (w *linuxPidfdWatcher) syncBarrierWait(guard *launchGuardState, budget time.Duration, bounded bool) bool {
	w.mu.Lock()
	if !w.started || w.evfd < 0 || w.loopExited {
		exited := w.loopExited
		w.mu.Unlock()
		if exited {
			guard.markObservationGap("linux pidfd watcher loop exited")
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
	w.barrierWaiters = append(w.barrierWaiters, linuxBarrierWaiter{seq: seq, done: ch, guard: guard})
	if err := writeEventFDRetryEINTR(w.evfd); err != nil {
		w.removeBarrierWaiterLocked(seq)
		w.mu.Unlock()
		guard.markObservationGap("linux eventfd barrier trigger failed: " + err.Error())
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

func (w *linuxPidfdWatcher) removeBarrierWaiterLocked(seq uint64) {
	remaining := w.barrierWaiters[:0]
	for _, bw := range w.barrierWaiters {
		if bw.seq == seq {
			continue
		}
		remaining = append(remaining, bw)
	}
	w.barrierWaiters = remaining
}

func (w *linuxPidfdWatcher) markFloodGapUpToLocked(maxSeq uint64) {
	for _, wl := range w.launches {
		wl.guard.markObservationGap("linux epoll barrier drain budget exhausted under continuous event flood")
	}
	for _, bw := range w.barrierWaiters {
		if bw.seq <= maxSeq {
			bw.guard.markObservationGap("linux epoll barrier drain budget exhausted under continuous event flood")
		}
	}
}

func (w *linuxPidfdWatcher) releaseBarriersUpTo(maxSeq uint64) {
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
	if len(w.barrierWaiters) > 0 && !w.loopExited && w.evfd >= 0 {
		_ = writeEventFDRetryEINTR(w.evfd)
	}
	w.mu.Unlock()
	for _, ch := range toClose {
		close(ch)
	}
}

func (w *linuxPidfdWatcher) scanWatchedChildren(wl *linuxWatchedLaunch) {
	w.mu.Lock()
	tokens := make(map[int]string, len(wl.watchedTokens))
	exitedSet := make(map[int]bool, len(wl.exitedPIDs))
	queue := make([]int, 0, len(wl.watchedTokens))
	seen := make(map[int]bool, len(wl.watchedTokens))
	for pid, tok := range wl.watchedTokens {
		tokens[pid] = tok
		queue = append(queue, pid)
		seen[pid] = true
	}
	for pid := range wl.exitedPIDs {
		exitedSet[pid] = true
	}
	w.mu.Unlock()

	var discovered []linuxCapturedChild
	var stalePIDs []int
	supported := false
	for len(queue) > 0 {
		ppid := queue[0]
		queue = queue[1:]
		expectedTok := tokens[ppid]
		if expectedTok != "" {
			pInfo, _, pOK := inspectLinuxBasicProcAllowZombie(ppid)
			if !pOK || pInfo.StartToken != expectedTok {
				stalePIDs = append(stalePIDs, ppid)
				continue
			}
		}
		children, ok, incomplete := linuxDirectChildPIDs(ppid)
		if ok {
			supported = true
		}
		if incomplete {
			wl.guard.markObservationGap("incomplete /proc task children inspection")
		}
		for _, childPID := range children {
			if seen[childPID] {
				continue
			}
			seen[childPID] = true
			info, ok := inspectLinuxBasicProc(childPID)
			if !ok {
				if !exitedSet[childPID] {
					// A child listed by /proc/<ppid>/task/*/children vanished
					// or turned zombie before we could verify and attach it.
					wl.guard.markObservationGap("listed child disappeared or exited before pidfd watch attached")
				}
				continue
			}
			if info.PPID != ppid {
				wl.guard.markObservationGap("listed child reparented before pidfd watch attached")
				continue
			}
			w.mu.Lock()
			attachErr := error(nil)
			active := w.launches[wl.lease] == wl && !w.loopExited
			if active {
				attachErr = w.addPidfdLocked(wl, childPID, ppid, info.StartToken, false)
			}
			w.mu.Unlock()
			if attachErr != nil {
				wl.guard.markObservationGap("failed to watch child pidfd: " + attachErr.Error())
				continue
			}
			discovered = append(discovered, linuxCapturedChild{
				info:        info,
				parentPID:   ppid,
				parentToken: expectedTok,
			})
			tokens[childPID] = info.StartToken
			queue = append(queue, childPID)
		}
	}
	if len(stalePIDs) > 0 {
		w.mu.Lock()
		if w.launches[wl.lease] == wl {
			for _, pid := range stalePIDs {
				if wl.watchedTokens[pid] == tokens[pid] {
					delete(wl.watchedTokens, pid)
				}
			}
		}
		w.mu.Unlock()
	}
	// Commit verified parent->child edges directly into the lineage registry
	// immediately so detached children that subsequently reparent to PPID 1 or
	// strip env tags keep their kernel-verified birth attribution.
	if len(discovered) > 0 {
		w.commitDiscovered(wl, discovered)
	}
	if !supported {
		wl.lease.mu.Lock()
		rootExited := wl.lease.rootExited
		wl.lease.mu.Unlock()
		w.hub().snapshotNow(wl.pgid, wl.rootPID, wl.rootToken, rootExited, wl.tags, wl.guard)
	}
}

func (w *linuxPidfdWatcher) commitDiscovered(wl *linuxWatchedLaunch, discovered []linuxCapturedChild) {
	if wl == nil || len(discovered) == 0 {
		return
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
			info, ok := inspectLinuxBasicProc(cur)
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

	w.mu.Lock()
	anchors := make(map[int]lineageProcessInfo, len(wl.watchedInfo))
	for pid, info := range wl.watchedInfo {
		anchors[pid] = info
	}
	w.mu.Unlock()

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
		byPID[item.info.PID] = item.info
		if reachesVerifiedRoot(item.parentPID, item.parentToken) {
			usedVerifiedRootAnchor = true
		}
	}

	for pid, anchor := range anchors {
		if live, ok := inspectLinuxBasicProc(pid); ok {
			if _, exists := byPID[pid]; !exists || live.StartToken != anchor.StartToken {
				byPID[pid] = live
			}
		} else if _, exists := byPID[pid]; !exists {
			byPID[pid] = anchor
		}
	}

	initialPIDs := make([]int, 0, len(byPID))
	for pid := range byPID {
		initialPIDs = append(initialPIDs, pid)
	}
	for _, pid := range initialPIDs {
		addBasicWithAncestors(pid)
	}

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
		w.currentStore(),
		isProtectedByLiveResident,
		wl.guard,
		false, // scanMu already held across capture + enrich + commit
	)
}

func (w *linuxPidfdWatcher) transitionToPollingFallback() {
	w.mu.Lock()
	w.loopExited = true
	w.initFailed = true
	active := make([]*linuxWatchedLaunch, 0, len(w.launches))
	for lease, wl := range w.launches {
		for pid, fd := range wl.pidfds {
			delete(w.byFD, fd)
			_ = unix.Close(fd)
			delete(wl.pidfds, pid)
		}
		wl.guard.markObservationGap("linux pidfd epoll loop exited; transitioned to polling fallback")
		w.migrating[lease] = wl
		active = append(active, wl)
	}
	clear(w.launches)
	clear(w.byFD)
	if w.evfd >= 0 {
		_ = unix.Close(w.evfd)
		w.evfd = -1
	}
	if w.epfd >= 0 {
		_ = unix.Close(w.epfd)
		w.epfd = -1
	}
	waiters := w.barrierWaiters
	w.barrierWaiters = nil
	w.mu.Unlock()

	hub := w.hub()
	for _, wl := range active {
		if !wl.unregistered.Load() && !wl.guard.isRetired() {
			hub.register(wl.lease, wl.pgid, wl.rootPID, wl.rootToken, wl.tags, wl.guard)
			// Re-verify retirement/unregistration after registration so a
			// concurrent Release/unregister can never leave a retired lease
			// active on the polling hub.
			if wl.unregistered.Load() || wl.guard.isRetired() {
				hub.unregister(wl.lease)
			}
		}
		w.mu.Lock()
		delete(w.migrating, wl.lease)
		w.mu.Unlock()
	}
	for _, bw := range waiters {
		bw.guard.markObservationGap("linux pidfd epoll loop exited")
		close(bw.done)
	}
}

func (w *linuxPidfdWatcher) loop(epfd, evfd int) {
	defer w.transitionToPollingFallback()

	events := make([]unix.EpollEvent, 32)
	drainEvents := make([]unix.EpollEvent, 32)
	var drainBuf [8]byte
	var nextSweepAt time.Time

	collectEventsLocked := func(evs []unix.EpollEvent) (sawWake bool, exited []*linuxWatchedLaunch) {
		for _, ev := range evs {
			fd := int(ev.Fd)
			if fd == evfd {
				sawWake = true
				for {
					_, rerr := unix.Read(evfd, drainBuf[:])
					if errors.Is(rerr, unix.EINTR) {
						continue
					}
					break
				}
				continue
			}
			item, ok := w.byFD[fd]
			// Drop stale queued events whose 32-bit registration cookie in Pad
			// does not match the currently registered watch on this FD.
			if !ok || item.cookie != ev.Pad {
				continue
			}
			delete(w.byFD, fd)
			_ = epollCtlRetryEINTR(epfd, unix.EPOLL_CTL_DEL, fd, nil)
			_ = unix.Close(fd)
			if curFD, ok := item.wl.pidfds[item.pid]; ok && curFD == fd {
				delete(item.wl.pidfds, item.pid)
			}
			item.wl.exitedPIDs[item.pid] = true
			exited = append(exited, item.wl)
		}
		return sawWake, exited
	}

	for {
		w.mu.Lock()
		activeCount := len(w.launches)
		w.mu.Unlock()

		now := w.currentNow()
		var timeoutMs int
		timeoutMs, nextSweepAt = computePeriodicSweepTimeout(now, nextSweepAt, activeCount, linuxSweepInterval)

		n, err := epollWaitRetryEINTR(epfd, events, timeoutMs, w.currentNow)
		if err != nil {
			return
		}

		w.mu.Lock()
		batchTargetSeq := w.barrierSeq
		sawWake, exitedLaunches := collectEventsLocked(events[:n])
		var coveredSeq uint64
		drainedCleanly := false
		if sawWake {
			// Bounded drain with monotonic forward progress so continuous
			// eventfd wakes can never starve barrier callers indefinitely.
			drainDeadline := w.currentNow().Add(linuxMaxBarrierDrainDuration)
			for pass := 0; pass < linuxMaxBarrierDrainPasses; pass++ {
				preDrainSeq := w.barrierSeq
				w.mu.Unlock()
				dn, derr := epollWaitRetryEINTR(epfd, drainEvents, 0, w.currentNow)
				if derr != nil {
					return
				}
				w.mu.Lock()
				if dn == 0 {
					coveredSeq = preDrainSeq
					drainedCleanly = true
					break
				}
				_, moreExited := collectEventsLocked(drainEvents[:dn])
				exitedLaunches = append(exitedLaunches, moreExited...)
				if !w.currentNow().Before(drainDeadline) {
					break
				}
			}
			if !drainedCleanly {
				w.markFloodGapUpToLocked(batchTargetSeq)
				coveredSeq = batchTargetSeq
			}
		}
		active := make([]*linuxWatchedLaunch, 0, len(w.launches))
		for _, wl := range w.launches {
			active = append(active, wl)
		}
		w.mu.Unlock()

		scanned := make(map[*linuxWatchedLaunch]bool, len(exitedLaunches)+len(active))
		for _, wl := range exitedLaunches {
			if !scanned[wl] {
				scanned[wl] = true
				w.scanWatchedChildren(wl)
			}
		}
		// Schedule periodic sweeps strictly from the absolute monotonic
		// deadline, independent of epoll_wait event count n, so frequent
		// wakes can never starve quiet launches.
		sweepNow := w.currentNow()
		if len(active) > 0 && !nextSweepAt.IsZero() && !sweepNow.Before(nextSweepAt) {
			for _, wl := range active {
				if !scanned[wl] {
					scanned[wl] = true
					w.scanWatchedChildren(wl)
				}
			}
			nextSweepAt = w.currentNow().Add(linuxSweepInterval)
		} else if len(active) == 0 {
			nextSweepAt = time.Time{}
		}

		if sawWake {
			w.releaseBarriersUpTo(coveredSeq)
		}
	}
}

func registerLaunchWatcherPlatform(lease *ownership, pgid, rootPID int, rootToken string, tags LineageTags, guard *launchGuardState) {
	sharedLinuxWatcher.register(lease, pgid, rootPID, rootToken, tags, guard)
}

func unregisterLaunchWatcherPlatform(lease *ownership) {
	sharedLinuxWatcher.unregister(lease)
}

func syncLaunchWatcherBarrierPlatform(lease *ownership) {
	var guard *launchGuardState
	if lease != nil {
		lease.mu.Lock()
		guard = lease.lineageGuard
		lease.mu.Unlock()
	}
	sharedLinuxWatcher.syncBarrier(guard)
}

func syncLaunchWatcherBarrierBoundedPlatform(lease *ownership, budget time.Duration) bool {
	var guard *launchGuardState
	if lease != nil {
		lease.mu.Lock()
		guard = lease.lineageGuard
		lease.mu.Unlock()
	}
	return sharedLinuxWatcher.syncBarrierBounded(guard, budget)
}
