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
	"time"

	"golang.org/x/sys/unix"
)

func linuxDirectChildPIDs(ppid int) ([]int, bool) {
	if ppid <= 1 {
		return nil, false
	}
	taskDir := filepath.Join("/proc", strconv.Itoa(ppid), "task")
	tasks, err := os.ReadDir(taskDir)
	if err != nil {
		return nil, false
	}
	var out []int
	seen := make(map[int]bool)
	supported := false
	for _, t := range tasks {
		raw, err := os.ReadFile(filepath.Join(taskDir, t.Name(), "children"))
		if err != nil {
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
	return out, supported
}

func inspectLinuxBasicProc(pid int) (lineageProcessInfo, bool) {
	if pid <= 1 {
		return lineageProcessInfo{}, false
	}
	procDir := filepath.Join("/proc", strconv.Itoa(pid))
	fi, err := os.Stat(procDir)
	if err != nil {
		return lineageProcessInfo{}, false
	}
	st, ok := fi.Sys().(*unix.Stat_t)
	if !ok || st.Uid != uint32(os.Getuid()) {
		return lineageProcessInfo{}, false
	}
	statBytes, err := os.ReadFile(filepath.Join(procDir, "stat"))
	if err != nil {
		return lineageProcessInfo{}, false
	}
	name, state, ppid, pgid, startToken, ok := parseLinuxProcStat(string(statBytes))
	if !ok || state == "Z" || state == "X" {
		return lineageProcessInfo{}, false
	}
	return lineageProcessInfo{
		PID:           pid,
		PPID:          ppid,
		PGID:          pgid,
		UID:           st.Uid,
		StartToken:    startToken,
		Name:          name,
		EnvReadFailed: true,
	}, true
}

type linuxBarrierWaiter struct {
	seq  uint64
	done chan struct{}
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

type linuxPidfdWatcher struct {
	mu             sync.Mutex
	epfd           int
	evfd           int
	started        bool
	initFailed     bool
	launches       map[*ownership]*linuxWatchedLaunch
	byFD           map[int]linuxWatchedFD
	barrierSeq     uint64
	barrierWaiters []linuxBarrierWaiter
}

type linuxWatchedFD struct {
	wl  *linuxWatchedLaunch
	pid int
}

func newLinuxPidfdWatcher() *linuxPidfdWatcher {
	return &linuxPidfdWatcher{
		epfd:     -1,
		evfd:     -1,
		launches: make(map[*ownership]*linuxWatchedLaunch),
		byFD:     make(map[int]linuxWatchedFD),
	}
}

var sharedLinuxWatcher = newLinuxPidfdWatcher()

func (w *linuxPidfdWatcher) ensureStartedLocked() bool {
	if w.started {
		return true
	}
	if w.initFailed {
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
	if err := unix.EpollCtl(epfd, unix.EPOLL_CTL_ADD, evfd, &unix.EpollEvent{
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

func (w *linuxPidfdWatcher) wakeEventFD(evfd int) {
	if evfd < 0 {
		return
	}
	var one [8]byte
	binary.LittleEndian.PutUint64(one[:], 1)
	_, _ = unix.Write(evfd, one[:])
}

func (w *linuxPidfdWatcher) addPidfdLocked(wl *linuxWatchedLaunch, pid int, token string) error {
	if prevTok, seen := wl.watchedTokens[pid]; seen && prevTok == token {
		return nil
	}
	pidfd, err := unix.PidfdOpen(pid, 0)
	if err != nil {
		return err
	}
	if err := unix.EpollCtl(w.epfd, unix.EPOLL_CTL_ADD, pidfd, &unix.EpollEvent{
		Events: unix.EPOLLIN,
		Fd:     int32(pidfd),
	}); err != nil {
		_ = unix.Close(pidfd)
		return err
	}
	wl.watchedTokens[pid] = token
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
		w.wakeEventFD(evfd)
		return
	}
	if err := w.addPidfdLocked(wl, rootPID, rootToken); err != nil {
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
	w.wakeEventFD(evfd)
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
	for pid, fd := range wl.pidfds {
		delete(w.byFD, fd)
		_ = unix.EpollCtl(w.epfd, unix.EPOLL_CTL_DEL, fd, nil)
		_ = unix.Close(fd)
		delete(wl.pidfds, pid)
	}
	w.mu.Unlock()
	w.syncBarrier()
}

func (w *linuxPidfdWatcher) syncBarrier() {
	w.mu.Lock()
	if !w.started || w.evfd < 0 {
		w.mu.Unlock()
		return
	}
	w.barrierSeq++
	seq := w.barrierSeq
	ch := make(chan struct{})
	w.barrierWaiters = append(w.barrierWaiters, linuxBarrierWaiter{seq: seq, done: ch})
	evfd := w.evfd
	w.mu.Unlock()

	w.wakeEventFD(evfd)
	<-ch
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
	w.mu.Unlock()
	for _, ch := range toClose {
		close(ch)
	}
}

func (w *linuxPidfdWatcher) scanWatchedChildren(wl *linuxWatchedLaunch) {
	w.mu.Lock()
	pids := make([]int, 0, len(wl.watchedTokens))
	for pid := range wl.watchedTokens {
		pids = append(pids, pid)
	}
	w.mu.Unlock()

	var discovered []lineageProcessInfo
	supported := false
	queue := append([]int(nil), pids...)
	seen := make(map[int]bool, len(pids))
	for _, pid := range pids {
		seen[pid] = true
	}
	for len(queue) > 0 {
		ppid := queue[0]
		queue = queue[1:]
		children, ok := linuxDirectChildPIDs(ppid)
		if ok {
			supported = true
		}
		for _, childPID := range children {
			if seen[childPID] {
				continue
			}
			seen[childPID] = true
			info, ok := inspectLinuxBasicProc(childPID)
			if !ok {
				continue
			}
			discovered = append(discovered, info)
			queue = append(queue, childPID)
			w.mu.Lock()
			if w.launches[wl.lease] == wl {
				_ = w.addPidfdLocked(wl, childPID, info.StartToken)
			}
			w.mu.Unlock()
		}
	}
	if !supported || len(discovered) > 0 {
		wl.lease.mu.Lock()
		rootExited := wl.lease.rootExited
		wl.lease.mu.Unlock()
		sharedLaunchWatcher.snapshotNow(wl.pgid, wl.rootPID, wl.rootToken, rootExited, wl.tags, wl.guard)
	}
}

func (w *linuxPidfdWatcher) loop() {
	events := make([]unix.EpollEvent, 32)
	var drainBuf [8]byte
	for {
		w.mu.Lock()
		activeCount := len(w.launches)
		w.mu.Unlock()

		timeoutMs := -1
		if activeCount > 0 {
			// Lightweight direct /proc/<pid>/task/*/children sweep while active
			// (O(watched PIDs), zero full /proc scans); pidfd EPOLLIN wakes
			// immediately on process exit.
			timeoutMs = int((50 * time.Millisecond).Milliseconds())
		}
		n, err := unix.EpollWait(w.epfd, events, timeoutMs)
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
		sawWake := false
		var exitedLaunches []*linuxWatchedLaunch
		for _, ev := range events[:n] {
			fd := int(ev.Fd)
			if fd == w.evfd {
				sawWake = true
				_, _ = unix.Read(w.evfd, drainBuf[:])
				continue
			}
			if item, ok := w.byFD[fd]; ok {
				delete(w.byFD, fd)
				_ = unix.EpollCtl(w.epfd, unix.EPOLL_CTL_DEL, fd, nil)
				_ = unix.Close(fd)
				if curFD, ok := item.wl.pidfds[item.pid]; ok && curFD == fd {
					delete(item.wl.pidfds, item.pid)
				}
				exitedLaunches = append(exitedLaunches, item.wl)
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
		if n == 0 {
			for _, wl := range active {
				if !scanned[wl] {
					scanned[wl] = true
					w.scanWatchedChildren(wl)
				}
			}
		}
		if sawWake {
			w.releaseBarriersUpTo(barrierTarget)
		}
	}
}

func registerLaunchWatcherPlatform(lease *ownership, pgid, rootPID int, rootToken string, tags LineageTags, guard *launchGuardState) {
	sharedLinuxWatcher.register(lease, pgid, rootPID, rootToken, tags, guard)
}

func unregisterLaunchWatcherPlatform(lease *ownership) {
	sharedLinuxWatcher.unregister(lease)
}

func syncLaunchWatcherBarrierPlatform(_ *ownership) {
	sharedLinuxWatcher.syncBarrier()
}
