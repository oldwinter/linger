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
	darwinProcInfoCallPidInfo  = 2
	darwinProcInfoCallRusage   = 9
	darwinProcPgrpOnly         = 2
	darwinProcPpidOnly         = 6
	darwinProcPidTBSDInfo      = 3
	darwinRusageInfoV4Flavor   = 4
	darwinProcFlagInExit       = 0x4
	darwinBarrierUserIdent     = 1

	darwinMaxBarrierDrainPasses   = 16
	darwinMaxBarrierDrainDuration = 50 * time.Millisecond
)

// Static BSS slab for kqueue Udata registration cookies: each watch
// registration takes a distinct &darwinWatchUdataSlab[slot] pointer, which is
// non-heap, never moved or freed by GC, requires zero unsafe casts, and lets
// handleEvents drop stale queued kevents for reused PIDs deterministically.
var darwinWatchUdataSlab [65536]byte

// darwinRusageInfoV4 mirrors macOS <sys/resource.h> struct rusage_info_v4.
type darwinRusageInfoV4 struct {
	UUID                      [16]byte
	UserTime                  uint64
	SystemTime                uint64
	PkgIdleWkups              uint64
	InterruptWkups            uint64
	Pageins                   uint64
	WiredSize                 uint64
	ResidentSize              uint64
	PhysFootprint             uint64
	ProcStartAbstime          uint64
	ProcExitAbstime           uint64
	ChildUserTime             uint64
	ChildSystemTime           uint64
	ChildPkgIdleWkups         uint64
	ChildInterruptWkups       uint64
	ChildPageins              uint64
	ChildElapsedAbstime       uint64
	DiskioBytesRead           uint64
	DiskioBytesWritten        uint64
	CPUTimeQoSDefault         uint64
	CPUTimeQoSMaintenance     uint64
	CPUTimeQoSBackground      uint64
	CPUTimeQoSUtility         uint64
	CPUTimeQoSLegacy          uint64
	CPUTimeQoSUserInitiated   uint64
	CPUTimeQoSUserInteractive uint64
	BilledSystemTime          uint64
	ServicedSystemTime        uint64
	LogicalWrites             uint64
	LifetimeMaxPhysFootprint  uint64
	Instructions              uint64
	Cycles                    uint64
	BilledEnergy              uint64
	ServicedEnergy            uint64
	IntervalMaxPhysFootprint  uint64
	RunnableTime              uint64
}

// darwinProcBSDInfo mirrors macOS <sys/proc_info.h> struct proc_bsdinfo.
type darwinProcBSDInfo struct {
	Flags       uint32
	Status      uint32
	XStatus     uint32
	PID         uint32
	PPID        uint32
	UID         uint32
	GID         uint32
	RUID        uint32
	RGID        uint32
	SVUID       uint32
	SVGID       uint32
	RFU1        uint32
	Comm        [16]byte
	Name        [32]byte
	NFiles      uint32
	PGID        uint32
	PJobC       uint32
	ETDev       uint32
	ETPGID      uint32
	Nice        int32
	StartTVSec  uint64
	StartTVUsec uint64
}

func darwinProcRusage(pid int) (darwinRusageInfoV4, bool, syscall.Errno) {
	if pid <= 1 {
		return darwinRusageInfoV4{}, false, syscall.EINVAL
	}
	var ru darwinRusageInfoV4
	for {
		_, _, errno := unix.Syscall6(
			unix.SYS_PROC_INFO,
			darwinProcInfoCallRusage,
			uintptr(pid),
			darwinRusageInfoV4Flavor,
			0,
			uintptr(unsafe.Pointer(&ru)), //nolint:gosec // G103: SYS_PROC_INFO PIDRUSAGE writes struct rusage_info_v4 into ru.
			0,
		)
		if errno == syscall.EINTR {
			continue
		}
		if errno != 0 {
			return darwinRusageInfoV4{}, false, errno
		}
		return ru, true, 0
	}
}

func darwinQueryProcBSDInfo(pid int) (darwinProcBSDInfo, bool, syscall.Errno) {
	if pid <= 1 {
		return darwinProcBSDInfo{}, false, syscall.EINVAL
	}
	var bsd darwinProcBSDInfo
	for {
		ret, _, errno := unix.Syscall6(
			unix.SYS_PROC_INFO,
			darwinProcInfoCallPidInfo,
			uintptr(pid),
			darwinProcPidTBSDInfo,
			0,
			uintptr(unsafe.Pointer(&bsd)), //nolint:gosec // G103: SYS_PROC_INFO PROC_PIDTBSDINFO writes struct proc_bsdinfo into bsd.
			unsafe.Sizeof(bsd),
		)
		if errno == syscall.EINTR {
			continue
		}
		if errno != 0 || int(ret) < int(unsafe.Sizeof(bsd)) {
			return darwinProcBSDInfo{}, false, errno
		}
		return bsd, true, 0
	}
}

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

type darwinWatchedPID struct {
	wl                     *darwinWatchedLaunch
	pid                    int
	token                  string
	parentPID              int
	parentToken            string
	udata                  *byte
	startAbs               uint64
	accountedChildElapsed  uint64
	pendingExactReaps      map[int]uint64
	unmeasuredWatchedExits int
	exited                 bool
	observedChildren       int
}

func (e *darwinWatchedPID) maxAccountableChildElapsed() uint64 {
	total := e.accountedChildElapsed
	for _, exact := range e.pendingExactReaps {
		total += exact
	}
	return total
}

func (e *darwinWatchedPID) reconcileExactReaps(curChildElapsed uint64) {
	if curChildElapsed <= e.accountedChildElapsed {
		return
	}
	maxTotal := e.maxAccountableChildElapsed()
	if curChildElapsed == maxTotal {
		e.accountedChildElapsed = curChildElapsed
		clear(e.pendingExactReaps)
		return
	}
	delta := curChildElapsed - e.accountedChildElapsed
	for childPID, exact := range e.pendingExactReaps {
		if exact == delta {
			e.accountedChildElapsed = curChildElapsed
			delete(e.pendingExactReaps, childPID)
			return
		}
	}
	// Multiple pending exact zombies reaped partially: advance accounted
	// baseline up to curChildElapsed while clearing consumed exacts only when
	// total catches up.
}

type darwinWatchedLaunch struct {
	watchToken    uint64
	lease         *ownership
	pgid          int
	rootPID       int
	rootToken     string
	tags          LineageTags
	guard         *launchGuardState
	watchedTokens map[int]string
	watchedInfo   map[int]lineageProcessInfo
	entries       map[int]*darwinWatchedPID
	exitedPIDs    map[int]bool
}

type darwinKqueueWatcher struct {
	mu                   sync.Mutex
	kq                   int
	started              bool
	initFailed           bool
	loopExited           bool
	loopDone             chan struct{}
	nextWatchToken       uint64
	nextUdataSlot        uint64
	launches             map[*ownership]*darwinWatchedLaunch
	byPID                map[int]*darwinWatchedPID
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
		byPID:    make(map[int]*darwinWatchedPID),
		store:    lineageRegistry,
	}
}

var sharedDarwinWatcher = newDarwinKqueueWatcher()

func (w *darwinKqueueWatcher) allocUdataLocked() *byte {
	w.nextUdataSlot++
	idx := w.nextUdataSlot % uint64(len(darwinWatchUdataSlab))
	return &darwinWatchUdataSlab[idx]
}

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
	w.loopDone = make(chan struct{})
	go w.loop(kq)
	return true
}

func (w *darwinKqueueWatcher) addWatchLocked(
	wl *darwinWatchedLaunch,
	pid int,
	token string,
	info lineageProcessInfo,
	parentPID int,
	parentToken string,
	ru darwinRusageInfoV4,
	ruOK bool,
) error {
	if cur := w.byPID[pid]; cur != nil && cur.wl == wl && cur.token == token {
		return nil
	}
	udata := w.allocUdataLocked()
	entry := &darwinWatchedPID{
		wl:          wl,
		pid:         pid,
		token:       token,
		parentPID:   parentPID,
		parentToken: parentToken,
		udata:       udata,
	}
	if ruOK {
		entry.startAbs = ru.ProcStartAbstime
		entry.accountedChildElapsed = ru.ChildElapsedAbstime
	}
	entry.pendingExactReaps = make(map[int]uint64, 2)

	_, err := keventRetryEINTR(w.kq, []unix.Kevent_t{{
		Ident:  uint64(pid),
		Filter: unix.EVFILT_PROC,
		Flags:  unix.EV_ADD | unix.EV_ENABLE | unix.EV_CLEAR,
		Fflags: unix.NOTE_FORK | unix.NOTE_EXIT,
		Udata:  udata,
	}}, nil, nil)
	if err != nil {
		return err
	}
	wl.watchedTokens[pid] = token
	if info.PID == pid && info.StartToken == token {
		wl.watchedInfo[pid] = info
	}
	wl.entries[pid] = entry
	w.byPID[pid] = entry
	return nil
}

// discoverChildrenLocked walks direct and transitive children of parentPID,
// inspecting PROC_PIDTBSDINFO and PROC_PID_RUSAGE on every newly discovered
// child so zombies, vanished children, and nested double-forked children
// (ri_child_elapsed_abstime > 0 before attachment) always lock an observation
// gap rather than being silently missed.
func (w *darwinKqueueWatcher) discoverChildrenLocked(
	wl *darwinWatchedLaunch,
	parentPID int,
	parentToken string,
) ([]darwinCapturedChild, bool) {
	var out []darwinCapturedChild
	allComplete := true
	var walk func(ppid int, ptok string)
	walk = func(ppid int, ptok string) {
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
				if !wl.exitedPIDs[childPID] {
					if existingTok, seen := wl.watchedTokens[childPID]; !seen || existingTok == "" {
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

			bsd, bsdOK, _ := darwinQueryProcBSDInfo(childPID)
			ru, ruOK, _ := darwinProcRusage(childPID)
			if !bsdOK || !ruOK {
				wl.guard.markObservationGap("failed to inspect newly discovered child rusage")
			} else {
				if bsd.Status == darwinProcZombie || bsd.Flags&darwinProcFlagInExit != 0 {
					wl.guard.markObservationGap("newly discovered child already exiting before watch attached")
				}
				if ru.ChildElapsedAbstime > 0 || ru.ChildUserTime > 0 || ru.ChildSystemTime > 0 {
					wl.guard.markObservationGap("newly discovered child already reaped a grandchild before watch attached")
				}
			}

			out = append(out, darwinCapturedChild{
				info:        info,
				parentPID:   ppid,
				parentToken: ptok,
			})
			if pEntry := wl.entries[ppid]; pEntry != nil && pEntry.token == ptok {
				pEntry.observedChildren++
			}
			// Pre-arm recursive walk catches live/zombie grandchildren born
			// before EV_ADD; post-arm rusage check catches any grandchild born
			// and reaped across EV_ADD without heuristic fork credits.
			walk(childPID, info.StartToken)
			if err := w.addWatchLocked(wl, childPID, info.StartToken, info, ppid, ptok, ru, ruOK); err != nil {
				wl.guard.markObservationGap("failed to watch child process: " + err.Error())
				continue
			}
			if ruOK {
				if ruAfter, okAfter, _ := darwinProcRusage(childPID); !okAfter || ruAfter.ChildElapsedAbstime > ru.ChildElapsedAbstime {
					wl.guard.markObservationGap("child reaped a grandchild during watch attachment")
				}
			}
		}
	}
	walk(parentPID, parentToken)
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
		bsd, bsdOK, _ := darwinQueryProcBSDInfo(pid)
		ru, ruOK, _ := darwinProcRusage(pid)
		if !bsdOK || !ruOK {
			wl.guard.markObservationGap("failed to inspect process-group member rusage")
		} else {
			if bsd.Status == darwinProcZombie || bsd.Flags&darwinProcFlagInExit != 0 {
				wl.guard.markObservationGap("process-group member already exiting before watch attached")
			}
			if ru.ChildElapsedAbstime > 0 || ru.ChildUserTime > 0 || ru.ChildSystemTime > 0 {
				wl.guard.markObservationGap("process-group member already reaped a grandchild before watch attached")
			}
		}
		parentTok := wl.watchedTokens[info.PPID]
		out = append(out, darwinCapturedChild{
			info:        info,
			parentPID:   info.PPID,
			parentToken: parentTok,
		})
		preChildren, preOK := w.discoverChildrenLocked(wl, pid, info.StartToken)
		if !preOK {
			allComplete = false
		}
		out = append(out, preChildren...)
		if err := w.addWatchLocked(wl, pid, info.StartToken, info, info.PPID, parentTok, ru, ruOK); err != nil {
			wl.guard.markObservationGap("failed to watch process-group member: " + err.Error())
		} else if ruOK {
			if ruAfter, okAfter, _ := darwinProcRusage(pid); !okAfter || ruAfter.ChildElapsedAbstime > ru.ChildElapsedAbstime {
				wl.guard.markObservationGap("process-group member reaped a grandchild during watch attachment")
			}
		}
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
		watchToken:    w.nextWatchToken,
		lease:         lease,
		pgid:          pgid,
		rootPID:       rootPID,
		rootToken:     rootToken,
		tags:          tags,
		guard:         guard,
		watchedTokens: make(map[int]string, 4),
		watchedInfo:   make(map[int]lineageProcessInfo, 4),
		entries:       make(map[int]*darwinWatchedPID, 4),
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
	rootRU, rootRUOK, _ := darwinProcRusage(rootPID)
	if rootRUOK && (rootRU.ChildElapsedAbstime > 0 || rootRU.ChildUserTime > 0 || rootRU.ChildSystemTime > 0) {
		guard.markObservationGap("root process already reaped a child before event watch attached")
	}
	discovered, preOK := w.discoverChildrenLocked(wl, rootPID, rootToken)
	if err := w.addWatchLocked(wl, rootPID, rootToken, rootInfo, 0, "", rootRU, rootRUOK); err != nil {
		guard.markObservationGap("root process exited before event watch attached: " + err.Error())
	} else if rootRUOK {
		if ruAfter, okAfter, _ := darwinProcRusage(rootPID); !okAfter || ruAfter.ChildElapsedAbstime > rootRU.ChildElapsedAbstime {
			guard.markObservationGap("root process reaped a child during watch attachment")
		}
	}
	pgCaptureGen := uint64(0)
	var pgDiscovered []darwinCapturedChild
	pgOK := true
	if pgid > 1 {
		if guard != nil {
			pgCaptureGen = guard.nextGen.Add(1)
		}
		pgDiscovered, pgOK = w.discoverPGIDMembersLocked(wl)
	}
	if !preOK || !pgOK {
		guard.markObservationGap("incomplete initial child discovery")
	}
	w.mu.Unlock()

	if len(discovered) > 0 || len(pgDiscovered) > 0 {
		w.commitDiscovered(wl, discovered, pgDiscovered, pgCaptureGen)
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
		if cur := w.byPID[pid]; cur != nil && cur.wl.watchToken == wl.watchToken {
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

func (w *darwinKqueueWatcher) markFloodGapUpTo(maxSeq uint64) {
	w.mu.Lock()
	for _, wl := range w.launches {
		wl.guard.markObservationGap("darwin kqueue barrier drain budget exhausted under continuous event flood")
	}
	for _, bw := range w.barrierWaiters {
		if bw.seq <= maxSeq {
			bw.guard.markObservationGap("darwin kqueue barrier drain budget exhausted under continuous event flood")
		}
	}
	w.mu.Unlock()
}

func (w *darwinKqueueWatcher) verifyLiveRusageOnBarrier() {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, wl := range w.launches {
		for _, entry := range wl.entries {
			if entry.exited || entry.unmeasuredWatchedExits > 0 {
				continue
			}
			ru, ok, _ := darwinProcRusage(entry.pid)
			if !ok {
				continue
			}
			maxAcc := entry.maxAccountableChildElapsed()
			if ru.ChildElapsedAbstime > maxAcc {
				wl.guard.markObservationGap("watched process reaped unobserved descendant")
			} else if ru.ChildElapsedAbstime > entry.accountedChildElapsed {
				entry.reconcileExactReaps(ru.ChildElapsedAbstime)
			}
		}
	}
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
	wl               *darwinWatchedLaunch
	directDiscovered []darwinCapturedChild
	pgidDiscovered   []darwinCapturedChild
	pgidCaptureGen   uint64
}

func (w *darwinKqueueWatcher) handleEvents(events []unix.Kevent_t) (sawUser bool) {
	if hookPtr := w.onBeforeHandleEvents.Load(); hookPtr != nil && *hookPtr != nil {
		(*hookPtr)()
	}
	var commits []darwinPendingCommit
	w.mu.Lock()

	type matchedEvent struct {
		ev    unix.Kevent_t
		entry *darwinWatchedPID
	}
	matched := make([]matchedEvent, 0, len(events))
	forkedEntries := make(map[*darwinWatchedPID]bool)
	reconcileParents := make(map[*darwinWatchedPID]bool)

	for _, ev := range events {
		if ev.Filter == unix.EVFILT_USER {
			sawUser = true
			continue
		}
		if ev.Filter != unix.EVFILT_PROC {
			continue
		}
		pid := int(ev.Ident)
		entry := w.byPID[pid]
		// Reject stale queued events whose Udata registration cookie does not
		// match the currently active watch entry for this PID.
		if entry == nil || ev.Udata != entry.udata {
			continue
		}
		matched = append(matched, matchedEvent{ev: ev, entry: entry})
		if ev.Fflags&unix.NOTE_FORK != 0 {
			forkedEntries[entry] = true
		}
	}

	// Phase 1: Account for all watched child NOTE_EXIT events first so parents
	// receive exact zombie elapsed credits (or unmeasured exit counters when
	// already reaped) before Phase 3 verifies NOTE_FORK rusage deltas.
	for _, m := range matched {
		if m.ev.Fflags&unix.NOTE_EXIT == 0 {
			continue
		}
		entry := m.entry
		wl := entry.wl
		ru, ruOK, _ := darwinProcRusage(entry.pid)
		var pEntry *darwinWatchedPID
		if entry.parentPID > 0 {
			if pe := wl.entries[entry.parentPID]; pe != nil && pe.token == entry.parentToken {
				pEntry = pe
			}
		}
		if ruOK {
			if entry.unmeasuredWatchedExits == 0 && ru.ChildElapsedAbstime > entry.maxAccountableChildElapsed() {
				wl.guard.markObservationGap("watched process reaped unobserved descendant before exit")
			}
			if pEntry != nil {
				if ru.ProcExitAbstime > 0 && ru.ProcExitAbstime >= ru.ProcStartAbstime {
					pEntry.pendingExactReaps[entry.pid] = (ru.ProcExitAbstime - ru.ProcStartAbstime) + ru.ChildElapsedAbstime
				} else {
					pEntry.unmeasuredWatchedExits++
					reconcileParents[pEntry] = true
				}
			}
		} else {
			if m.ev.Fflags&unix.NOTE_FORK != 0 {
				wl.guard.markObservationGap("watched process forked and was reaped before inspection")
			}
			if pEntry != nil {
				pEntry.unmeasuredWatchedExits++
				reconcileParents[pEntry] = true
			}
		}
	}

	// Phase 2: Reconcile parents whose watched children were already reaped in
	// this batch and that did NOT also fork in this batch.
	for pEntry := range reconcileParents {
		if pEntry.exited || forkedEntries[pEntry] || pEntry.unmeasuredWatchedExits == 0 {
			continue
		}
		if ru, ruOK, _ := darwinProcRusage(pEntry.pid); ruOK {
			if ru.ChildElapsedAbstime > pEntry.accountedChildElapsed {
				pEntry.accountedChildElapsed = ru.ChildElapsedAbstime
			}
			pEntry.unmeasuredWatchedExits = 0
		}
	}

	// Phase 3: Discover newly forked children, enforce kernel rusage accounting
	// against coalesced/unobserved reaped children, and retire exited watches.
	for _, m := range matched {
		ev := m.ev
		entry := m.entry
		wl := entry.wl
		pid := entry.pid
		if ev.Flags&unix.EV_ERROR != 0 || ev.Fflags&unix.NOTE_TRACKERR != 0 {
			wl.guard.markObservationGap("kqueue process tracking error")
		}
		didFork := ev.Fflags&unix.NOTE_FORK != 0
		didExit := ev.Fflags&unix.NOTE_EXIT != 0

		directFound, complete := w.discoverChildrenLocked(wl, pid, entry.token)
		if !complete {
			wl.guard.markObservationGap("incomplete child process list during event handling")
		}
		var pgFound []darwinCapturedChild
		var pgCaptureGen uint64

		if didFork {
			ru, ruOK, _ := darwinProcRusage(pid)
			if !ruOK {
				wl.guard.markObservationGap("forking process disappeared before rusage verification")
			} else if entry.unmeasuredWatchedExits > 0 {
				if len(directFound) > 0 {
					if ru.ChildElapsedAbstime > entry.accountedChildElapsed {
						entry.accountedChildElapsed = ru.ChildElapsedAbstime
					}
					entry.unmeasuredWatchedExits = 0
				} else {
					wl.guard.markObservationGap("watched process forked before child could be observed")
				}
			} else {
				maxExact := entry.maxAccountableChildElapsed()
				if ru.ChildElapsedAbstime > maxExact {
					wl.guard.markObservationGap("watched process reaped unobserved child during coalesced fork")
				} else if ru.ChildElapsedAbstime > entry.accountedChildElapsed {
					entry.reconcileExactReaps(ru.ChildElapsedAbstime)
				}
			}

			if len(directFound) == 0 {
				if didExit {
					if wl.guard != nil {
						pgCaptureGen = wl.guard.nextGen.Add(1)
					}
					var pgComplete bool
					pgFound, pgComplete = w.discoverPGIDMembersLocked(wl)
					if !pgComplete {
						wl.guard.markObservationGap("incomplete process-group list on fork+exit")
					}
					if len(pgFound) == 0 {
						wl.guard.markObservationGap("watched process forked before child could be observed")
					}
				} else if entry.observedChildren == 0 {
					// When the parent is still alive, ruOK succeeded with
					// ru.ChildElapsedAbstime <= maxExact (zero unaccounted reaped
					// children), darwinListPIDs was complete, and zero unwatched
					// zombies exist, an empty directFound on a parent with already
					// observed children is the benign race where two consecutive
					// forks were both captured during the first NOTE_FORK scan
					// before the second NOTE_FORK was dequeued. If the parent has
					// never had an observed child, fail closed.
					wl.guard.markObservationGap("watched process forked before child could be observed")
				}
			}
		} else if didExit {
			if wl.guard != nil {
				pgCaptureGen = wl.guard.nextGen.Add(1)
			}
			var pgComplete bool
			pgFound, pgComplete = w.discoverPGIDMembersLocked(wl)
			if !pgComplete {
				wl.guard.markObservationGap("incomplete process-group list on exit")
			}
		}

		if didExit {
			entry.exited = true
			wl.exitedPIDs[pid] = true
			if w.byPID[pid] == entry {
				delete(w.byPID, pid)
			}
		}
		if len(directFound) > 0 || len(pgFound) > 0 {
			commits = append(commits, darwinPendingCommit{
				wl:               wl,
				directDiscovered: directFound,
				pgidDiscovered:   pgFound,
				pgidCaptureGen:   pgCaptureGen,
			})
		}
	}
	w.mu.Unlock()

	for _, item := range commits {
		w.commitDiscovered(item.wl, item.directDiscovered, item.pgidDiscovered, item.pgidCaptureGen)
	}
	return sawUser
}

func (w *darwinKqueueWatcher) loop(kq int) {
	defer func() {
		w.mu.Lock()
		w.loopExited = true
		waiters := w.barrierWaiters
		w.barrierWaiters = nil
		for _, wl := range w.launches {
			wl.guard.markObservationGap("darwin kqueue watcher loop exited")
		}
		loopDone := w.loopDone
		w.mu.Unlock()
		for _, bw := range waiters {
			bw.guard.markObservationGap("darwin kqueue watcher loop exited")
			close(bw.done)
		}
		if loopDone != nil {
			close(loopDone)
		}
	}()

	events := make([]unix.Kevent_t, 64)
	drainEvents := make([]unix.Kevent_t, 64)
	zeroTimeout := unix.Timespec{}
	for {
		n, err := keventRetryEINTR(kq, nil, events, nil)
		if err != nil {
			return
		}
		w.mu.Lock()
		batchTargetSeq := w.barrierSeq
		w.mu.Unlock()

		sawUser := w.handleEvents(events[:n])
		if sawUser {
			// Drain queued events within a bounded pass and wall-time budget.
			// When the queue drains cleanly (dn == 0), release through the
			// exact preDrainSeq; under continuous trigger floods, lock an
			// observation gap and advance monotonically through batchTargetSeq
			// so barrier callers never starve indefinitely.
			drainDeadline := time.Now().Add(darwinMaxBarrierDrainDuration)
			var coveredSeq uint64
			drainedCleanly := false
			for pass := 0; pass < darwinMaxBarrierDrainPasses; pass++ {
				w.mu.Lock()
				preDrainSeq := w.barrierSeq
				w.mu.Unlock()
				dn, derr := keventRetryEINTR(kq, nil, drainEvents, &zeroTimeout)
				if derr != nil {
					return
				}
				if dn == 0 {
					coveredSeq = preDrainSeq
					drainedCleanly = true
					break
				}
				w.handleEvents(drainEvents[:dn])
				if !time.Now().Before(drainDeadline) {
					break
				}
			}
			if !drainedCleanly {
				w.markFloodGapUpTo(batchTargetSeq)
				coveredSeq = batchTargetSeq
			} else {
				w.verifyLiveRusageOnBarrier()
			}
			if trigErr := w.releaseBarriersUpTo(coveredSeq); trigErr != nil {
				return
			}
		}
	}
}

func (w *darwinKqueueWatcher) commitDiscovered(
	wl *darwinWatchedLaunch,
	directDiscovered []darwinCapturedChild,
	pgidDiscovered []darwinCapturedChild,
	pgidCaptureGen uint64,
) {
	if wl == nil || (len(directDiscovered) == 0 && len(pgidDiscovered) == 0) {
		return
	}
	if hookPtr := w.onBeforeCommit.Load(); hookPtr != nil && *hookPtr != nil {
		(*hookPtr)(wl)
	}
	if wl.guard != nil {
		wl.guard.scanMu.Lock()
		defer wl.guard.scanMu.Unlock()
	}

	// Revalidate PGID-derived discoveries under scanMu against taint and
	// committed generation so stale pre-taint PGID captures are never committed.
	if len(pgidDiscovered) > 0 && wl.guard != nil {
		w.store.mu.Lock()
		tainted := wl.guard.retired || wl.guard.tainted
		committedGen := wl.guard.lastCommittedGen
		w.store.mu.Unlock()
		if tainted || (pgidCaptureGen > 0 && pgidCaptureGen < committedGen) {
			pgidDiscovered = nil
		}
	}
	discovered := make([]darwinCapturedChild, 0, len(directDiscovered)+len(pgidDiscovered))
	discovered = append(discovered, directDiscovered...)
	discovered = append(discovered, pgidDiscovered...)
	if len(discovered) == 0 {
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
