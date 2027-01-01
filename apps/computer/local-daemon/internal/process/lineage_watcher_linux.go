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

var errLinuxCookieExhausted = errors.New("linux epoll registration cookies exhausted")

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
	lease             *ownership
	pgid              int
	rootPID           int
	rootToken         string
	tags              LineageTags
	guard             *launchGuardState
	watchedTokens     map[int]string
	watchedInfo       map[int]lineageProcessInfo
	pidfds            map[int]int // pid -> pidfd
	childrenSupported atomic.Bool
	unregistered      atomic.Bool
}

type linuxBirthKey struct {
	pid   int
	token string
}

type linuxWatchedFD struct {
	wl     *linuxWatchedLaunch
	pid    int
	token  string
	cookie int32
}

type linuxPidfdWatcher struct {
	mu                   sync.Mutex
	epfd                 int
	evfd                 int
	started              bool
	initFailed           bool
	loopExited           bool
	nextFDCookie         int32
	activeCookies        map[int32]bool
	quarantinedCookies   map[int32]uint64
	cleanDrainEpoch      uint64
	launches             map[*ownership]*linuxWatchedLaunch
	migrating            map[*ownership]*linuxWatchedLaunch
	byFD                 map[int]linuxWatchedFD
	barrierMu            sync.Mutex
	barrierEvfd          int
	barrierStarted       bool
	barrierExited        bool
	barrierSeq           uint64
	barrierWaiters       []linuxBarrierWaiter
	now                  func() time.Time
	store                *lineageRegistryStore
	fallbackHub          *launchWatcherHub
	inspectAllowZombieFn func(int) (lineageProcessInfo, string, bool)
	directChildPIDsFn    func(int) ([]int, bool, bool)
	addPidfdFn           func(*linuxWatchedLaunch, int, int, string, bool) error
	commitDiscoveredFn   func(*linuxWatchedLaunch, []linuxCapturedChild)
}

func newLinuxPidfdWatcher() *linuxPidfdWatcher {
	return &linuxPidfdWatcher{
		epfd:               -1,
		evfd:               -1,
		barrierEvfd:        -1,
		activeCookies:      make(map[int32]bool),
		quarantinedCookies: make(map[int32]uint64),
		launches:           make(map[*ownership]*linuxWatchedLaunch),
		migrating:          make(map[*ownership]*linuxWatchedLaunch),
		byFD:               make(map[int]linuxWatchedFD),
		now:                time.Now,
		store:              lineageRegistry,
		fallbackHub:        sharedLaunchWatcher,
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

func (w *linuxPidfdWatcher) reclaimQuarantinedCookiesLocked() {
	for cookie, retireEpoch := range w.quarantinedCookies {
		if w.cleanDrainEpoch >= retireEpoch+2 {
			delete(w.quarantinedCookies, cookie)
		}
	}
}

func (w *linuxPidfdWatcher) retireCookieLocked(cookie int32) {
	if cookie <= 0 {
		return
	}
	if w.activeCookies != nil {
		delete(w.activeCookies, cookie)
	}
	if w.quarantinedCookies == nil {
		w.quarantinedCookies = make(map[int32]uint64)
	}
	w.quarantinedCookies[cookie] = w.cleanDrainEpoch
}

func (w *linuxPidfdWatcher) allocCookieLocked() (int32, error) {
	w.reclaimQuarantinedCookiesLocked()
	if w.activeCookies == nil {
		w.activeCookies = make(map[int32]bool)
	}
	maxProbes := len(w.activeCookies) + len(w.quarantinedCookies) + 1
	if maxProbes > 65536 {
		maxProbes = 65536
	}
	for range maxProbes {
		w.nextFDCookie++
		if w.nextFDCookie <= 0 {
			w.nextFDCookie = 1
		}
		c := w.nextFDCookie
		if w.activeCookies[c] {
			continue
		}
		if _, quarantined := w.quarantinedCookies[c]; quarantined {
			continue
		}
		w.activeCookies[c] = true
		return c, nil
	}
	return 0, errLinuxCookieExhausted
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
	w.barrierMu.Lock()
	w.barrierEvfd = evfd
	w.barrierStarted = true
	w.barrierExited = false
	w.barrierMu.Unlock()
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
	cookie, err := w.allocCookieLocked()
	if err != nil {
		_ = unix.Close(pidfd)
		return err
	}
	if err := epollCtlRetryEINTR(w.epfd, unix.EPOLL_CTL_ADD, pidfd, &unix.EpollEvent{
		Events: unix.EPOLLIN,
		Fd:     int32(pidfd),
		Pad:    cookie,
	}); err != nil {
		delete(w.activeCookies, cookie)
		_ = unix.Close(pidfd)
		return err
	}
	// Retire any superseded pidfd for an older birth on this same numeric PID
	// before replacing wl.pidfds[pid].
	if oldFD, hadOld := wl.pidfds[pid]; hadOld {
		if oldItem, ok := w.byFD[oldFD]; ok && oldItem.wl == wl && oldItem.pid == pid {
			w.retireCookieLocked(oldItem.cookie)
		}
		delete(w.byFD, oldFD)
		if w.epfd >= 0 {
			_ = epollCtlRetryEINTR(w.epfd, unix.EPOLL_CTL_DEL, oldFD, nil)
		}
		_ = unix.Close(oldFD)
		delete(wl.pidfds, pid)
	}
	wl.watchedTokens[pid] = expectedToken
	wl.watchedInfo[pid] = infoAfter
	wl.pidfds[pid] = pidfd
	w.byFD[pidfd] = linuxWatchedFD{wl: wl, pid: pid, token: expectedToken, cookie: cookie}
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
		if item, ok := w.byFD[fd]; ok {
			w.retireCookieLocked(item.cookie)
		}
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
	var deadline time.Time
	if bounded {
		deadline = w.currentNow().Add(budget)
	}
	w.barrierMu.Lock()
	if !w.barrierStarted || w.barrierEvfd < 0 || w.barrierExited {
		exited := w.barrierExited
		w.barrierMu.Unlock()
		if exited {
			guard.markObservationGap("linux pidfd watcher loop exited")
		}
		return true
	}
	if bounded && !w.currentNow().Before(deadline) {
		w.barrierMu.Unlock()
		return false
	}
	w.barrierSeq++
	seq := w.barrierSeq
	ch := make(chan struct{})
	w.barrierWaiters = append(w.barrierWaiters, linuxBarrierWaiter{seq: seq, done: ch, guard: guard})
	if err := writeEventFDRetryEINTR(w.barrierEvfd); err != nil {
		w.removeBarrierWaiterLocked(seq)
		w.barrierMu.Unlock()
		guard.markObservationGap("linux eventfd barrier trigger failed: " + err.Error())
		return true
	}
	w.barrierMu.Unlock()

	if !bounded {
		<-ch
		return true
	}
	rem := deadline.Sub(w.currentNow())
	if rem <= 0 {
		select {
		case <-ch:
			return true
		default:
			w.barrierMu.Lock()
			w.removeBarrierWaiterLocked(seq)
			w.barrierMu.Unlock()
			return false
		}
	}
	timer := time.NewTimer(rem)
	defer timer.Stop()
	select {
	case <-ch:
		return true
	case <-timer.C:
		w.barrierMu.Lock()
		w.removeBarrierWaiterLocked(seq)
		w.barrierMu.Unlock()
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

func (w *linuxPidfdWatcher) markFloodGapUpTo(maxSeq uint64) {
	w.mu.Lock()
	for _, wl := range w.launches {
		wl.guard.markObservationGap("linux epoll barrier drain budget exhausted under continuous event flood")
	}
	w.mu.Unlock()
	w.barrierMu.Lock()
	for _, bw := range w.barrierWaiters {
		if bw.seq <= maxSeq {
			bw.guard.markObservationGap("linux epoll barrier drain budget exhausted under continuous event flood")
		}
	}
	w.barrierMu.Unlock()
}

func (w *linuxPidfdWatcher) releaseBarriersUpTo(maxSeq uint64) {
	w.barrierMu.Lock()
	if len(w.barrierWaiters) == 0 {
		w.barrierMu.Unlock()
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
	if len(w.barrierWaiters) > 0 && !w.barrierExited && w.barrierEvfd >= 0 {
		_ = writeEventFDRetryEINTR(w.barrierEvfd)
	}
	w.barrierMu.Unlock()
	for _, ch := range toClose {
		close(ch)
	}
}

func (w *linuxPidfdWatcher) scanWatchedChildren(wl *linuxWatchedLaunch) {
	inspectAllowZombie := inspectLinuxBasicProcAllowZombie
	if w.inspectAllowZombieFn != nil {
		inspectAllowZombie = w.inspectAllowZombieFn
	}
	directChildren := linuxDirectChildPIDs
	if w.directChildPIDsFn != nil {
		directChildren = w.directChildPIDsFn
	}
	addPidfd := w.addPidfdLocked
	if w.addPidfdFn != nil {
		addPidfd = w.addPidfdFn
	}
	commitDiscovered := w.commitDiscovered
	if w.commitDiscoveredFn != nil {
		commitDiscovered = w.commitDiscoveredFn
	}

	w.mu.Lock()
	tokens := make(map[int]string, len(wl.watchedTokens))
	queue := make([]linuxBirthKey, 0, len(wl.watchedTokens))
	visitedParents := make(map[linuxBirthKey]bool, len(wl.watchedTokens))
	for pid, tok := range wl.watchedTokens {
		key := linuxBirthKey{pid: pid, token: tok}
		tokens[pid] = tok
		queue = append(queue, key)
		visitedParents[key] = true
	}
	w.mu.Unlock()

	var discovered []linuxCapturedChild
	var staleBirths []linuxBirthKey
	probedParent := false
	supported := false
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		ppid := cur.pid
		expectedTok := cur.token
		if expectedTok != "" {
			pInfo, _, pOK := inspectAllowZombie(ppid)
			if !pOK || pInfo.StartToken != expectedTok {
				staleBirths = append(staleBirths, cur)
				continue
			}
		}
		probedParent = true
		children, ok, incomplete := directChildren(ppid)
		if ok {
			supported = true
			wl.childrenSupported.Store(true)
		}
		if incomplete {
			wl.guard.markObservationGap("incomplete /proc task children inspection")
		}
		for _, childPID := range children {
			info, state, ok := inspectAllowZombie(childPID)
			if !ok {
				// Any child listed by /proc/<ppid>/task/*/children that
				// disappears before birth verification triggers an observation
				// gap (no PID-only exemption for recycled PIDs).
				wl.guard.markObservationGap("listed child disappeared before pidfd watch attached")
				continue
			}
			childKey := linuxBirthKey{pid: childPID, token: info.StartToken}
			// Skip ONLY a still-verified identical birth (PID, StartToken).
			if existingTok, known := tokens[childPID]; known && existingTok == info.StartToken {
				if state != "Z" && !visitedParents[childKey] {
					visitedParents[childKey] = true
					queue = append(queue, childKey)
				}
				continue
			}
			if state == "Z" || state == "X" {
				wl.guard.markObservationGap("listed child already zombie before pidfd watch attached")
				continue
			}
			if info.PPID != ppid {
				wl.guard.markObservationGap("listed child reparented before pidfd watch attached")
				continue
			}
			w.mu.Lock()
			active := w.launches[wl.lease] == wl && !w.loopExited
			var attachErr error
			if active {
				attachErr = addPidfd(wl, childPID, ppid, info.StartToken, false)
			}
			w.mu.Unlock()
			if !active {
				continue
			}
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
			if !visitedParents[childKey] {
				visitedParents[childKey] = true
				queue = append(queue, childKey)
			}
		}
	}
	if len(staleBirths) > 0 {
		w.mu.Lock()
		if w.launches[wl.lease] == wl {
			for _, stale := range staleBirths {
				if wl.watchedTokens[stale.pid] == stale.token {
					delete(wl.watchedTokens, stale.pid)
					if oldFD, hasFD := wl.pidfds[stale.pid]; hasFD {
						if item, ok := w.byFD[oldFD]; ok && item.wl == wl && item.pid == stale.pid && item.token == stale.token {
							w.retireCookieLocked(item.cookie)
							delete(w.byFD, oldFD)
							if w.epfd >= 0 {
								_ = epollCtlRetryEINTR(w.epfd, unix.EPOLL_CTL_DEL, oldFD, nil)
							}
							_ = unix.Close(oldFD)
							delete(wl.pidfds, stale.pid)
						}
					}
				}
			}
		}
		w.mu.Unlock()
	}
	// Commit verified parent->child edges directly into the lineage registry
	// immediately so detached children that subsequently reparent to PPID 1 or
	// strip env tags keep their kernel-verified birth attribution.
	if len(discovered) > 0 {
		commitDiscovered(wl, discovered)
	}
	if (probedParent && !supported) || (!probedParent && len(staleBirths) > 0 && !wl.childrenSupported.Load()) {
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
			if item, ok := w.byFD[fd]; ok {
				w.retireCookieLocked(item.cookie)
			}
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
	evfdToClose := w.evfd
	w.evfd = -1
	if w.epfd >= 0 {
		_ = unix.Close(w.epfd)
		w.epfd = -1
	}
	w.mu.Unlock()

	w.barrierMu.Lock()
	w.barrierExited = true
	w.barrierEvfd = -1
	waiters := w.barrierWaiters
	w.barrierWaiters = nil
	w.barrierMu.Unlock()
	if evfdToClose >= 0 {
		_ = unix.Close(evfdToClose)
	}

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
			w.retireCookieLocked(item.cookie)
			_ = epollCtlRetryEINTR(epfd, unix.EPOLL_CTL_DEL, fd, nil)
			_ = unix.Close(fd)
			if curFD, ok := item.wl.pidfds[item.pid]; ok && curFD == fd {
				delete(item.wl.pidfds, item.pid)
			}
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

		w.barrierMu.Lock()
		batchTargetSeq := w.barrierSeq
		w.barrierMu.Unlock()

		w.mu.Lock()
		sawWake, exitedLaunches := collectEventsLocked(events[:n])
		var coveredSeq uint64
		drainedCleanly := false
		if sawWake {
			// Bounded drain with monotonic forward progress so continuous
			// eventfd wakes can never starve barrier callers indefinitely.
			drainDeadline := w.currentNow().Add(linuxMaxBarrierDrainDuration)
			for pass := 0; pass < linuxMaxBarrierDrainPasses; pass++ {
				w.barrierMu.Lock()
				preDrainSeq := w.barrierSeq
				w.barrierMu.Unlock()
				w.mu.Unlock()
				dn, derr := epollWaitRetryEINTR(epfd, drainEvents, 0, w.currentNow)
				if derr != nil {
					return
				}
				w.mu.Lock()
				if dn == 0 {
					coveredSeq = preDrainSeq
					drainedCleanly = true
					w.cleanDrainEpoch++
					w.reclaimQuarantinedCookiesLocked()
					break
				}
				_, moreExited := collectEventsLocked(drainEvents[:dn])
				exitedLaunches = append(exitedLaunches, moreExited...)
				if !w.currentNow().Before(drainDeadline) {
					break
				}
			}
		}
		active := make([]*linuxWatchedLaunch, 0, len(w.launches))
		for _, wl := range w.launches {
			active = append(active, wl)
		}
		w.mu.Unlock()

		if sawWake && !drainedCleanly {
			w.markFloodGapUpTo(batchTargetSeq)
			coveredSeq = batchTargetSeq
		}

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
