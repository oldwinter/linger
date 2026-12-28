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
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const linuxSweepInterval = 50 * time.Millisecond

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

func epollWaitRetryEINTR(epfd int, events []unix.EpollEvent, msec int) (int, error) {
	for {
		n, err := unix.EpollWait(epfd, events, msec)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		return n, err
	}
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

type linuxWatchedLaunch struct {
	lease         *ownership
	pgid          int
	rootPID       int
	rootToken     string
	tags          LineageTags
	guard         *launchGuardState
	watchedTokens map[int]string
	pidfds        map[int]int // pid -> pidfd
}

type linuxWatchedFD struct {
	wl  *linuxWatchedLaunch
	pid int
}

type linuxPidfdWatcher struct {
	mu             sync.Mutex
	epfd           int
	evfd           int
	started        bool
	initFailed     bool
	loopExited     bool
	launches       map[*ownership]*linuxWatchedLaunch
	byFD           map[int]linuxWatchedFD
	barrierSeq     uint64
	barrierWaiters []linuxBarrierWaiter
	now            func() time.Time
}

func newLinuxPidfdWatcher() *linuxPidfdWatcher {
	return &linuxPidfdWatcher{
		epfd:     -1,
		evfd:     -1,
		launches: make(map[*ownership]*linuxWatchedLaunch),
		byFD:     make(map[int]linuxWatchedFD),
		now:      time.Now,
	}
}

var sharedLinuxWatcher = newLinuxPidfdWatcher()

func (w *linuxPidfdWatcher) currentNow() time.Time {
	if w.now != nil {
		return w.now()
	}
	return time.Now()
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
	go w.loop()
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
	// Re-verify exact birth token and parent relationship AFTER pidfd_open so
	// PID reuse between stat and pidfd_open can never attach a foreign process.
	infoAfter, _, okAfter := inspectLinuxBasicProcAllowZombie(pid)
	if !okAfter || infoAfter.StartToken != expectedToken {
		_ = unix.Close(pidfd)
		return errors.New("process identity changed during pidfd_open")
	}
	if expectedPPID > 1 && infoAfter.PPID != expectedPPID && infoAfter.PPID != 1 {
		_ = unix.Close(pidfd)
		return errors.New("process parent changed during pidfd_open")
	}
	if err := epollCtlRetryEINTR(w.epfd, unix.EPOLL_CTL_ADD, pidfd, &unix.EpollEvent{
		Events: unix.EPOLLIN,
		Fd:     int32(pidfd),
	}); err != nil {
		_ = unix.Close(pidfd)
		return err
	}
	wl.watchedTokens[pid] = expectedToken
	wl.pidfds[pid] = pidfd
	w.byFD[pidfd] = linuxWatchedFD{wl: wl, pid: pid}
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
		sharedLaunchWatcher.register(lease, pgid, rootPID, rootToken, tags, guard)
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
			sharedLaunchWatcher.register(lease, pgid, rootPID, rootToken, tags, guard)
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
		w.mu.Unlock()
		sharedLaunchWatcher.unregister(lease)
		return
	}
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

	sharedLaunchWatcher.evictLaunch(launchID, ownedPIDs...)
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
		w.mu.Unlock()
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
	queue := make([]int, 0, len(wl.watchedTokens))
	seen := make(map[int]bool, len(wl.watchedTokens))
	for pid, tok := range wl.watchedTokens {
		tokens[pid] = tok
		queue = append(queue, pid)
		seen[pid] = true
	}
	w.mu.Unlock()

	var discovered []lineageProcessInfo
	var stalePIDs []int
	supported := false
	for len(queue) > 0 {
		ppid := queue[0]
		queue = queue[1:]
		if expectedTok := tokens[ppid]; expectedTok != "" {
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
				if zInfo, zState, zOK := inspectLinuxBasicProcAllowZombie(childPID); zOK && zState == "Z" && zInfo.PPID == ppid {
					wl.guard.markObservationGap("child process exited before pidfd watch attached")
				}
				continue
			}
			if info.PPID != ppid {
				continue
			}
			discovered = append(discovered, info)
			tokens[childPID] = info.StartToken
			queue = append(queue, childPID)
			w.mu.Lock()
			if w.launches[wl.lease] == wl && !w.loopExited {
				if err := w.addPidfdLocked(wl, childPID, ppid, info.StartToken, false); err != nil {
					wl.guard.markObservationGap("failed to watch child pidfd: " + err.Error())
				}
			}
			w.mu.Unlock()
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
	// Snapshot immediately whenever any new child is discovered (so detached
	// children that later strip env tags and reparent to PID 1 are already
	// pinned by PID+StartToken+LaunchID) or when /proc/<pid>/task/*/children
	// is unsupported by the kernel.
	if !supported || len(discovered) > 0 {
		wl.lease.mu.Lock()
		rootExited := wl.lease.rootExited
		wl.lease.mu.Unlock()
		sharedLaunchWatcher.snapshotNow(wl.pgid, wl.rootPID, wl.rootToken, rootExited, wl.tags, wl.guard)
	}
}

func (w *linuxPidfdWatcher) transitionToPollingFallback() {
	w.mu.Lock()
	w.loopExited = true
	w.initFailed = true
	active := make([]*linuxWatchedLaunch, 0, len(w.launches))
	for _, wl := range w.launches {
		for pid, fd := range wl.pidfds {
			delete(w.byFD, fd)
			_ = unix.Close(fd)
			delete(wl.pidfds, pid)
		}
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

	for _, wl := range active {
		sharedLaunchWatcher.register(wl.lease, wl.pgid, wl.rootPID, wl.rootToken, wl.tags, wl.guard)
	}
	for _, bw := range waiters {
		close(bw.done)
	}
}

func (w *linuxPidfdWatcher) loop() {
	defer w.transitionToPollingFallback()

	events := make([]unix.EpollEvent, 32)
	drainEvents := make([]unix.EpollEvent, 32)
	var drainBuf [8]byte
	var nextSweepAt time.Time

	collectEventsLocked := func(evs []unix.EpollEvent) (sawWake bool, exited []*linuxWatchedLaunch) {
		for _, ev := range evs {
			fd := int(ev.Fd)
			if fd == w.evfd {
				sawWake = true
				for {
					_, rerr := unix.Read(w.evfd, drainBuf[:])
					if errors.Is(rerr, unix.EINTR) {
						continue
					}
					break
				}
				continue
			}
			if item, ok := w.byFD[fd]; ok {
				delete(w.byFD, fd)
				_ = epollCtlRetryEINTR(w.epfd, unix.EPOLL_CTL_DEL, fd, nil)
				_ = unix.Close(fd)
				if curFD, ok := item.wl.pidfds[item.pid]; ok && curFD == fd {
					delete(item.wl.pidfds, item.pid)
				}
				exited = append(exited, item.wl)
			}
		}
		return sawWake, exited
	}

	for {
		w.mu.Lock()
		activeCount := len(w.launches)
		epfd := w.epfd
		w.mu.Unlock()

		now := w.currentNow()
		var timeoutMs int
		timeoutMs, nextSweepAt = computePeriodicSweepTimeout(now, nextSweepAt, activeCount, linuxSweepInterval)

		n, err := epollWaitRetryEINTR(epfd, events, timeoutMs)
		if err != nil {
			return
		}

		w.mu.Lock()
		sawWake, exitedLaunches := collectEventsLocked(events[:n])
		var coveredSeq uint64
		if sawWake {
			// Drain any already-queued epoll events non-blockingly while
			// recording the exact barrierSeq observed before an empty drain.
			for pass := 0; pass < 32; pass++ {
				preDrainSeq := w.barrierSeq
				w.mu.Unlock()
				dn, derr := epollWaitRetryEINTR(epfd, drainEvents, 0)
				if derr != nil {
					return
				}
				w.mu.Lock()
				if dn == 0 {
					coveredSeq = preDrainSeq
					break
				}
				_, moreExited := collectEventsLocked(drainEvents[:dn])
				exitedLaunches = append(exitedLaunches, moreExited...)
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
