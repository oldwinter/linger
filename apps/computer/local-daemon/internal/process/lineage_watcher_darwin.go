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
	darwinExitMetaWakeIdent    = 2

	darwinMaxBarrierDrainPasses   = 16
	darwinMaxBarrierDrainDuration = 50 * time.Millisecond
)

var errDarwinUdataExhausted = errors.New("darwin kqueue udata slab exhausted")

type darwinQuarantinedSlot struct {
	slot        uint32
	retireEpoch uint64
}

type darwinExitSampleKey struct {
	pid      int
	startAbs uint64
}

type darwinExitWatchMeta struct {
	pid                   int
	startAbs              uint64
	parentPID             int
	parentStartAbs        uint64
	forkedSelf            bool
	parentForkedWhileLive bool
}

type darwinExitSample struct {
	ru                     darwinRusageInfoV4
	hasExactChild          bool
	hasProvenParentElapsed bool
	provenParentPID        int
	provenParentStartAbs   uint64
	provenParentElapsed    uint64
	recordedAt             time.Time
}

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
	udataSlot              uint32
	udata                  *byte
	startAbs               uint64
	accountedChildElapsed  uint64
	pendingExactReaps      map[int]uint64
	unmeasuredWatchedExits int
	stagedPending          bool
	stagedElapsed          uint64
	stagedReapedExactPIDs  []int
	exited                 bool
	observedChildren       int
	forkEventsHandled      int
}

// reconcileExactReaps advances accountedChildElapsed ONLY when the observed
// increase curChildElapsed - accountedChildElapsed matches an exact measured
// subset of pendingExactReaps. Any unexplained remainder returns false so the
// caller retains an observation gap.
func (e *darwinWatchedPID) reconcileExactReaps(curChildElapsed uint64) bool {
	if curChildElapsed <= e.accountedChildElapsed {
		return true
	}
	if len(e.pendingExactReaps) == 0 {
		return false
	}
	delta := curChildElapsed - e.accountedChildElapsed
	var total uint64
	for _, exact := range e.pendingExactReaps {
		total += exact
	}
	if delta > total {
		return false
	}
	if delta == total {
		e.accountedChildElapsed = curChildElapsed
		clear(e.pendingExactReaps)
		return true
	}
	for childPID, exact := range e.pendingExactReaps {
		if exact == delta {
			e.accountedChildElapsed = curChildElapsed
			delete(e.pendingExactReaps, childPID)
			return true
		}
	}
	if len(e.pendingExactReaps) <= 16 {
		type pidExact struct {
			pid   int
			exact uint64
		}
		items := make([]pidExact, 0, len(e.pendingExactReaps))
		for pid, exact := range e.pendingExactReaps {
			items = append(items, pidExact{pid: pid, exact: exact})
		}
		limit := 1 << len(items)
		for mask := 1; mask < limit; mask++ {
			var sum uint64
			for i, it := range items {
				if mask&(1<<i) != 0 {
					sum += it.exact
					if sum > delta {
						break
					}
				}
			}
			if sum == delta {
				e.accountedChildElapsed = curChildElapsed
				for i, it := range items {
					if mask&(1<<i) != 0 {
						delete(e.pendingExactReaps, it.pid)
					}
				}
				return true
			}
		}
	}
	return false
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
}

type darwinKqueueWatcher struct {
	mu                   sync.Mutex
	kq                   int
	exitKQ               int
	started              bool
	initFailed           bool
	loopExited           bool
	loopDone             chan struct{}
	exitLoopDone         chan struct{}
	nextWatchToken       uint64
	nextFreshUdata       uint32
	freeUdataSlots       []uint32
	activeUdataSlots     map[uint32]bool
	quarantinedUdata     []darwinQuarantinedSlot
	cleanDrainEpoch      uint64
	launches             map[*ownership]*darwinWatchedLaunch
	byPID                map[int]*darwinWatchedPID
	barrierMu            sync.Mutex
	barrierKQ            int
	barrierStarted       bool
	barrierExited        bool
	barrierSeq           uint64
	barrierWaiters       []darwinBarrierWaiter
	exitSamplesMu        sync.Mutex
	exitWatchMeta        map[int]*darwinExitWatchMeta
	pendingExitMeta      []*darwinExitWatchMeta
	exitSamples          map[darwinExitSampleKey]darwinExitSample
	store                *lineageRegistryStore
	onBeforeHandleEvents atomic.Pointer[func()]
	onBeforeCommit       atomic.Pointer[func(*darwinWatchedLaunch)]
}

func newDarwinKqueueWatcher() *darwinKqueueWatcher {
	return &darwinKqueueWatcher{
		kq:               -1,
		exitKQ:           -1,
		barrierKQ:        -1,
		activeUdataSlots: make(map[uint32]bool),
		launches:         make(map[*ownership]*darwinWatchedLaunch),
		byPID:            make(map[int]*darwinWatchedPID),
		exitWatchMeta:    make(map[int]*darwinExitWatchMeta),
		exitSamples:      make(map[darwinExitSampleKey]darwinExitSample),
		store:            lineageRegistry,
	}
}

var sharedDarwinWatcher = newDarwinKqueueWatcher()

func (w *darwinKqueueWatcher) reclaimQuarantinedUdataLocked() {
	if len(w.quarantinedUdata) == 0 {
		return
	}
	kept := w.quarantinedUdata[:0]
	for _, q := range w.quarantinedUdata {
		if w.cleanDrainEpoch >= q.retireEpoch+2 {
			w.freeUdataSlots = append(w.freeUdataSlots, q.slot)
		} else {
			kept = append(kept, q)
		}
	}
	w.quarantinedUdata = kept
}

func (w *darwinKqueueWatcher) retireUdataSlotLocked(slot uint32) {
	if !w.activeUdataSlots[slot] {
		return
	}
	delete(w.activeUdataSlots, slot)
	w.quarantinedUdata = append(w.quarantinedUdata, darwinQuarantinedSlot{
		slot:        slot,
		retireEpoch: w.cleanDrainEpoch,
	})
}

func (w *darwinKqueueWatcher) allocUdataLocked() (uint32, *byte, error) {
	w.reclaimQuarantinedUdataLocked()
	if int(w.nextFreshUdata) < len(darwinWatchUdataSlab) {
		slot := w.nextFreshUdata
		w.nextFreshUdata++
		w.activeUdataSlots[slot] = true
		return slot, &darwinWatchUdataSlab[slot], nil
	}
	if len(w.freeUdataSlots) > 0 {
		last := len(w.freeUdataSlots) - 1
		slot := w.freeUdataSlots[last]
		w.freeUdataSlots = w.freeUdataSlots[:last]
		w.activeUdataSlots[slot] = true
		return slot, &darwinWatchUdataSlab[slot], nil
	}
	return 0, nil, errDarwinUdataExhausted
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
	if exitKQ, exitErr := unix.Kqueue(); exitErr == nil {
		unix.CloseOnExec(exitKQ)
		if _, uerr := keventRetryEINTR(exitKQ, []unix.Kevent_t{{
			Ident:  darwinExitMetaWakeIdent,
			Filter: unix.EVFILT_USER,
			Flags:  unix.EV_ADD | unix.EV_CLEAR,
		}}, nil, nil); uerr == nil {
			w.exitKQ = exitKQ
			w.exitLoopDone = make(chan struct{})
			go w.exitSampleLoop(exitKQ)
		} else {
			_ = unix.Close(exitKQ)
		}
	}
	w.barrierMu.Lock()
	w.barrierKQ = kq
	w.barrierStarted = true
	w.barrierExited = false
	w.barrierMu.Unlock()
	go w.loop(kq)
	return true
}

// exitSampleLoop runs on an independent dedicated kqueue with zero lock
// contention against w.mu or commit I/O. It observes NOTE_FORK | NOTE_EXIT for
// watched processes so watched children obtain exact zombie rusage or a
// causally-proven pre-fork parent ChildElapsedAbstime snapshot before any
// subsequent fork occurs on the parent.
func (w *darwinKqueueWatcher) exitSampleLoop(exitKQ int) {
	defer func() {
		w.mu.Lock()
		done := w.exitLoopDone
		w.mu.Unlock()
		if done != nil {
			close(done)
		}
	}()
	type pendingParentProof struct {
		childPID       int
		childStartAbs  uint64
		parentPID      int
		parentStartAbs uint64
		elapsed        uint64
	}
	storeSample := func(key darwinExitSampleKey, sample darwinExitSample, now time.Time) {
		w.exitSamplesMu.Lock()
		if w.exitSamples == nil {
			w.exitSamples = make(map[darwinExitSampleKey]darwinExitSample)
		}
		if len(w.exitSamples) >= 256 {
			cutoff := now.Add(-30 * time.Second)
			for k, v := range w.exitSamples {
				if v.recordedAt.Before(cutoff) {
					delete(w.exitSamples, k)
				}
			}
			if len(w.exitSamples) >= 256 {
				clear(w.exitSamples)
			}
		}
		w.exitSamples[key] = sample
		w.exitSamplesMu.Unlock()
	}
	recordForks := func(batch []unix.Kevent_t, forked map[int]bool) {
		var forkPIDs []int
		for _, ev := range batch {
			if ev.Filter == unix.EVFILT_PROC && ev.Fflags&unix.NOTE_FORK != 0 {
				fpid := int(ev.Ident)
				forked[fpid] = true
				forkPIDs = append(forkPIDs, fpid)
			}
		}
		if len(forkPIDs) == 0 {
			return
		}
		w.exitSamplesMu.Lock()
		for _, fpid := range forkPIDs {
			if m := w.exitWatchMeta[fpid]; m != nil {
				m.forkedSelf = true
			}
			for _, cm := range w.exitWatchMeta {
				if cm.parentPID == fpid {
					cm.parentForkedWhileLive = true
				}
			}
		}
		w.exitSamplesMu.Unlock()
	}

	flushPendingMetaLocked := func() {
		if len(w.pendingExitMeta) == 0 {
			return
		}
		if w.exitWatchMeta == nil {
			w.exitWatchMeta = make(map[int]*darwinExitWatchMeta)
		}
		for _, pm := range w.pendingExitMeta {
			w.exitWatchMeta[pm.pid] = pm
		}
		w.pendingExitMeta = w.pendingExitMeta[:0]
	}

	evs := make([]unix.Kevent_t, 32)
	peek := make([]unix.Kevent_t, 32)
	zeroTimeout := unix.Timespec{}
	for {
		n, err := keventRetryEINTR(exitKQ, nil, evs, nil)
		if err != nil {
			return
		}
		now := time.Now()
		forkedInBatch := make(map[int]bool, 4)
		// Step 1: Process NOTE_FORK events on previously active watches BEFORE
		// admitting pendingExitMeta so a child's own birth NOTE_FORK never
		// falsely taints its parentForkedWhileLive flag.
		recordForks(evs[:n], forkedInBatch)
		// Step 2: Admit newly registered watches.
		w.exitSamplesMu.Lock()
		flushPendingMetaLocked()
		w.exitSamplesMu.Unlock()

		var pendingProofs []pendingParentProof
		for i := range n {
			ev := evs[i]
			if ev.Filter != unix.EVFILT_PROC || ev.Fflags&unix.NOTE_EXIT == 0 {
				continue
			}
			pid := int(ev.Ident)
			w.exitSamplesMu.Lock()
			flushPendingMetaLocked()
			var metaCopy darwinExitWatchMeta
			hasMeta := false
			if m := w.exitWatchMeta[pid]; m != nil {
				metaCopy = *m
				hasMeta = true
				delete(w.exitWatchMeta, pid)
			}
			soleChildOfParent := false
			if hasMeta && metaCopy.parentPID > 1 {
				soleChildOfParent = true
				for _, other := range w.exitWatchMeta {
					if other.parentPID == metaCopy.parentPID && other.parentStartAbs == metaCopy.parentStartAbs {
						soleChildOfParent = false
						break
					}
				}
			}
			w.exitSamplesMu.Unlock()

			ru, ok, _ := darwinProcRusage(pid)
			if ok && ru.ProcStartAbstime > 0 && ru.ProcExitAbstime >= ru.ProcStartAbstime &&
				(!hasMeta || ru.ProcStartAbstime == metaCopy.startAbs) {
				storeSample(darwinExitSampleKey{pid: pid, startAbs: ru.ProcStartAbstime}, darwinExitSample{
					ru:            ru,
					hasExactChild: true,
					recordedAt:    now,
				}, now)
				continue
			}
			// Child was already reaped (ESRCH): if this child never forked, is
			// the sole tracked child of its parent, and its parent had no
			// intervening NOTE_FORK, sample parent's ChildElapsedAbstime now
			// (t1) and verify via non-blocking drain at t2 > t1 that zero
			// NOTE_FORK events were queued on parent.
			if hasMeta && soleChildOfParent && !metaCopy.forkedSelf && !metaCopy.parentForkedWhileLive &&
				metaCopy.parentPID > 1 && metaCopy.parentStartAbs > 0 &&
				!forkedInBatch[metaCopy.parentPID] {
				if pRU, pOK, _ := darwinProcRusage(metaCopy.parentPID); pOK && pRU.ProcStartAbstime == metaCopy.parentStartAbs {
					pendingProofs = append(pendingProofs, pendingParentProof{
						childPID:       metaCopy.pid,
						childStartAbs:  metaCopy.startAbs,
						parentPID:      metaCopy.parentPID,
						parentStartAbs: metaCopy.parentStartAbs,
						elapsed:        pRU.ChildElapsedAbstime,
					})
				}
			}
		}

		if len(pendingProofs) > 0 {
			forkedDuringPeek := make(map[int]bool, 4)
			drainedClean := false
			for range 8 {
				pn, perr := keventRetryEINTR(exitKQ, nil, peek, &zeroTimeout)
				if perr != nil {
					return
				}
				if pn == 0 {
					drainedClean = true
					break
				}
				recordForks(peek[:pn], forkedDuringPeek)
				for j := range pn {
					pev := peek[j]
					if pev.Filter != unix.EVFILT_PROC || pev.Fflags&unix.NOTE_EXIT == 0 {
						continue
					}
					ppid := int(pev.Ident)
					w.exitSamplesMu.Lock()
					var pm darwinExitWatchMeta
					hasPM := false
					if m := w.exitWatchMeta[ppid]; m != nil {
						pm = *m
						hasPM = true
						delete(w.exitWatchMeta, ppid)
					}
					w.exitSamplesMu.Unlock()
					if pru, pok, _ := darwinProcRusage(ppid); pok && pru.ProcStartAbstime > 0 && pru.ProcExitAbstime >= pru.ProcStartAbstime &&
						(!hasPM || pru.ProcStartAbstime == pm.startAbs) {
						storeSample(darwinExitSampleKey{pid: ppid, startAbs: pru.ProcStartAbstime}, darwinExitSample{
							ru:            pru,
							hasExactChild: true,
							recordedAt:    now,
						}, now)
					}
				}
			}
			if drainedClean {
				for _, pp := range pendingProofs {
					if forkedDuringPeek[pp.parentPID] {
						continue
					}
					storeSample(darwinExitSampleKey{pid: pp.childPID, startAbs: pp.childStartAbs}, darwinExitSample{
						hasProvenParentElapsed: true,
						provenParentPID:        pp.parentPID,
						provenParentStartAbs:   pp.parentStartAbs,
						provenParentElapsed:    pp.elapsed,
						recordedAt:             now,
					}, now)
				}
			}
		}
	}
}

func (w *darwinKqueueWatcher) takeExitSample(pid int, startAbs uint64) (darwinExitSample, bool) {
	if pid <= 1 || startAbs == 0 {
		return darwinExitSample{}, false
	}
	key := darwinExitSampleKey{pid: pid, startAbs: startAbs}
	w.exitSamplesMu.Lock()
	sample, ok := w.exitSamples[key]
	if ok {
		delete(w.exitSamples, key)
	}
	w.exitSamplesMu.Unlock()
	if !ok {
		return darwinExitSample{}, false
	}
	return sample, true
}

func (w *darwinKqueueWatcher) pruneExitSamplesForEntries(entries map[int]*darwinWatchedPID) {
	if len(entries) == 0 {
		return
	}
	w.exitSamplesMu.Lock()
	for _, entry := range entries {
		if entry != nil {
			if m := w.exitWatchMeta[entry.pid]; m != nil && (entry.startAbs == 0 || m.startAbs == entry.startAbs) {
				delete(w.exitWatchMeta, entry.pid)
			}
			if entry.startAbs > 0 {
				delete(w.exitSamples, darwinExitSampleKey{pid: entry.pid, startAbs: entry.startAbs})
			}
		}
	}
	if len(w.pendingExitMeta) > 0 {
		kept := w.pendingExitMeta[:0]
		for _, pm := range w.pendingExitMeta {
			if ent := entries[pm.pid]; ent != nil && (ent.startAbs == 0 || ent.startAbs == pm.startAbs) {
				continue
			}
			kept = append(kept, pm)
		}
		w.pendingExitMeta = kept
	}
	w.exitSamplesMu.Unlock()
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
	slot, udata, err := w.allocUdataLocked()
	if err != nil {
		return err
	}
	entry := &darwinWatchedPID{
		wl:          wl,
		pid:         pid,
		token:       token,
		parentPID:   parentPID,
		parentToken: parentToken,
		udataSlot:   slot,
		udata:       udata,
	}
	if ruOK {
		entry.startAbs = ru.ProcStartAbstime
		entry.accountedChildElapsed = ru.ChildElapsedAbstime
	}
	entry.pendingExactReaps = make(map[int]uint64, 2)

	_, err = keventRetryEINTR(w.kq, []unix.Kevent_t{{
		Ident:  uint64(pid),
		Filter: unix.EVFILT_PROC,
		Flags:  unix.EV_ADD | unix.EV_ENABLE | unix.EV_CLEAR,
		Fflags: unix.NOTE_FORK | unix.NOTE_EXIT,
		Udata:  udata,
	}}, nil, nil)
	if err != nil {
		// Registration never entered the kernel kqueue: release immediately.
		delete(w.activeUdataSlots, slot)
		w.freeUdataSlots = append(w.freeUdataSlots, slot)
		return err
	}
	if prev := w.byPID[pid]; prev != nil {
		w.retireUdataSlotLocked(prev.udataSlot)
	}
	// Register NOTE_FORK | NOTE_EXIT on the independent exitKQ for watched
	// processes so exact zombie exit rusage or a causally-proven pre-fork
	// parent elapsed baseline is captured even when the main loop is delayed.
	if w.exitKQ >= 0 && !w.loopExited && ruOK && ru.ProcStartAbstime > 0 {
		var parentStartAbs uint64
		if parentPID > 0 {
			if pe := wl.entries[parentPID]; pe != nil && pe.token == parentToken {
				parentStartAbs = pe.startAbs
			}
		}
		w.exitSamplesMu.Lock()
		w.pendingExitMeta = append(w.pendingExitMeta, &darwinExitWatchMeta{
			pid:            pid,
			startAbs:       ru.ProcStartAbstime,
			parentPID:      parentPID,
			parentStartAbs: parentStartAbs,
		})
		w.exitSamplesMu.Unlock()
		_, _ = keventRetryEINTR(w.exitKQ, []unix.Kevent_t{
			{
				Ident:  uint64(pid),
				Filter: unix.EVFILT_PROC,
				Flags:  unix.EV_ADD | unix.EV_ENABLE | unix.EV_CLEAR,
				Fflags: unix.NOTE_FORK | unix.NOTE_EXIT,
			},
			{
				Ident:  darwinExitMetaWakeIdent,
				Filter: unix.EVFILT_USER,
				Fflags: unix.NOTE_TRIGGER,
			},
		}, nil, nil)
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
			infoZ, okZ := inspectDarwinBasicProc(childPID, true)
			if !okZ || infoZ.StartToken == "" {
				// Only skip a vanished child if it corresponds to an active
				// unretired watched entry (whose NOTE_EXIT will still undergo
				// full Phase 1-3 rusage accounting). Never exempt a recycled PID.
				if cur := wl.entries[childPID]; cur == nil || cur.exited {
					wl.guard.markObservationGap("child process exited before event watch attached")
				}
				continue
			}
			if existingTok, seen := wl.watchedTokens[childPID]; seen && existingTok == infoZ.StartToken {
				continue
			}
			if infoZ.PPID != ppid {
				continue
			}
			info, okLive := inspectDarwinBasicProc(childPID, false)
			if !okLive || info.StartToken != infoZ.StartToken {
				wl.guard.markObservationGap("newly discovered child already zombie before watch attached")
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
			// Arm the kqueue watch first so NOTE_FORK activates immediately and
			// wl.entries[childPID] exists for observedChildren accounting during
			// the recursive walk; then verify rusage stayed unchanged across EV_ADD.
			if err := w.addWatchLocked(wl, childPID, info.StartToken, info, ppid, ptok, ru, ruOK); err != nil {
				wl.guard.markObservationGap("failed to watch child process: " + err.Error())
				walk(childPID, info.StartToken)
				continue
			}
			walk(childPID, info.StartToken)
			if ruOK {
				if ruAfter, okAfter, _ := darwinProcRusage(childPID); !okAfter || ruAfter.ProcStartAbstime != ru.ProcStartAbstime || ruAfter.ChildElapsedAbstime > ru.ChildElapsedAbstime {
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
		if pEntry := wl.entries[info.PPID]; pEntry != nil && pEntry.token == parentTok {
			pEntry.observedChildren++
		}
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
	var exitDeleteChanges []unix.Kevent_t
	ownedPIDs := make([]int, 0, len(wl.watchedTokens))
	for pid := range wl.watchedTokens {
		ownedPIDs = append(ownedPIDs, pid)
		if cur := w.byPID[pid]; cur != nil && cur.wl.watchToken == wl.watchToken {
			delete(w.byPID, pid)
			w.retireUdataSlotLocked(cur.udataSlot)
			if w.kq >= 0 && !w.loopExited {
				deleteChanges = append(deleteChanges, unix.Kevent_t{
					Ident:  uint64(pid),
					Filter: unix.EVFILT_PROC,
					Flags:  unix.EV_DELETE,
				})
			}
			if w.exitKQ >= 0 && !w.loopExited {
				exitDeleteChanges = append(exitDeleteChanges, unix.Kevent_t{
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
	if len(exitDeleteChanges) > 0 {
		_, _ = keventRetryEINTR(w.exitKQ, exitDeleteChanges, nil, nil)
	}
	w.pruneExitSamplesForEntries(wl.entries)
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
	var deadline time.Time
	if bounded {
		deadline = time.Now().Add(budget)
	}
	w.barrierMu.Lock()
	if !w.barrierStarted || w.barrierKQ < 0 || w.barrierExited {
		exited := w.barrierExited
		w.barrierMu.Unlock()
		if exited {
			guard.markObservationGap("darwin kqueue watcher loop exited")
		}
		return true
	}
	if bounded && !time.Now().Before(deadline) {
		w.barrierMu.Unlock()
		return false
	}
	w.barrierSeq++
	seq := w.barrierSeq
	ch := make(chan struct{})
	w.barrierWaiters = append(w.barrierWaiters, darwinBarrierWaiter{seq: seq, done: ch, guard: guard})
	// NOTE_TRIGGER on EVFILT_USER is non-blocking; executing it under barrierMu
	// (independent of w.mu) guarantees bounded callers never block on w.mu
	// while ensuring any drain observing barrierSeq >= seq runs after trigger.
	_, err := keventRetryEINTR(w.barrierKQ, []unix.Kevent_t{{
		Ident:  darwinBarrierUserIdent,
		Filter: unix.EVFILT_USER,
		Fflags: unix.NOTE_TRIGGER,
	}}, nil, nil)
	if err != nil {
		w.removeBarrierWaiterLocked(seq)
		w.barrierMu.Unlock()
		guard.markObservationGap("darwin kqueue barrier trigger failed: " + err.Error())
		return true
	}
	w.barrierMu.Unlock()

	if !bounded {
		<-ch
		return true
	}
	rem := time.Until(deadline)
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
	w.mu.Unlock()
	w.barrierMu.Lock()
	for _, bw := range w.barrierWaiters {
		if bw.seq <= maxSeq {
			bw.guard.markObservationGap("darwin kqueue barrier drain budget exhausted under continuous event flood")
		}
	}
	w.barrierMu.Unlock()
}

func (w *darwinKqueueWatcher) verifyLiveRusageOnBarrier() {
	w.mu.Lock()
	defer w.mu.Unlock()
	// Every clean non-blocking drain proves earlier queued events have emptied;
	// advance the quarantine epoch and reclaim matured retired udata slots.
	w.cleanDrainEpoch++
	w.reclaimQuarantinedUdataLocked()
	for _, wl := range w.launches {
		for _, entry := range wl.entries {
			if entry.exited || entry.unmeasuredWatchedExits > 0 {
				continue
			}
			ru, ok, _ := darwinProcRusage(entry.pid)
			if !ok || (entry.startAbs > 0 && ru.ProcStartAbstime != entry.startAbs) {
				continue
			}
			if ru.ChildElapsedAbstime > entry.accountedChildElapsed {
				if !entry.reconcileExactReaps(ru.ChildElapsedAbstime) {
					wl.guard.markObservationGap("watched process reaped unobserved descendant")
				}
			}
		}
	}
}

func (w *darwinKqueueWatcher) releaseBarriersUpTo(maxSeq uint64) (retriggerErr error) {
	w.barrierMu.Lock()
	if len(w.barrierWaiters) == 0 {
		w.barrierMu.Unlock()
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
	if len(w.barrierWaiters) > 0 && !w.barrierExited && w.barrierKQ >= 0 {
		_, retriggerErr = keventRetryEINTR(w.barrierKQ, []unix.Kevent_t{{
			Ident:  darwinBarrierUserIdent,
			Filter: unix.EVFILT_USER,
			Fflags: unix.NOTE_TRIGGER,
		}}, nil, nil)
	}
	w.barrierMu.Unlock()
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

func (w *darwinKqueueWatcher) commitStagedReconciles() {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, wl := range w.launches {
		for _, entry := range wl.entries {
			if entry.exited || !entry.stagedPending {
				continue
			}
			if entry.stagedElapsed > entry.accountedChildElapsed {
				entry.accountedChildElapsed = entry.stagedElapsed
			}
			for _, zpid := range entry.stagedReapedExactPIDs {
				delete(entry.pendingExactReaps, zpid)
			}
			entry.unmeasuredWatchedExits = 0
			entry.stagedPending = false
			entry.stagedElapsed = 0
			entry.stagedReapedExactPIDs = nil
		}
	}
}

func (w *darwinKqueueWatcher) cancelAllStagedReconciles() {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, wl := range w.launches {
		for _, entry := range wl.entries {
			entry.stagedPending = false
			entry.stagedElapsed = 0
			entry.stagedReapedExactPIDs = nil
		}
	}
}

func (w *darwinKqueueWatcher) handleEvents(events []unix.Kevent_t) (sawUser bool, needsStageDrain bool) {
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
		// Guard against recycled-cookie aliasing: if the exact recorded birth
		// (PID, StartToken) is still live and neither zombie nor in exit1(),
		// NOTE_EXIT cannot belong to this active watch.
		if ev.Fflags&unix.NOTE_EXIT != 0 {
			if liveInfo, liveOK := inspectDarwinBasicProc(pid, false); liveOK && liveInfo.StartToken == entry.token {
				if bsd, bsdOK, _ := darwinQueryProcBSDInfo(pid); !bsdOK || (bsd.Status != darwinProcZombie && bsd.Flags&darwinProcFlagInExit == 0) {
					ev.Fflags &^= unix.NOTE_EXIT
					if ev.Fflags == 0 && ev.Flags&unix.EV_ERROR == 0 {
						continue
					}
				}
			}
		}
		matched = append(matched, matchedEvent{ev: ev, entry: entry})
		if ev.Fflags&unix.NOTE_FORK != 0 {
			forkedEntries[entry] = true
		}
	}

	// Phase 1: Account for all watched child NOTE_EXIT events first so parents
	// receive exact zombie elapsed credits (from live zombie rusage or the
	// independent exitSampleLoop snapshot) or unmeasured exit counters before
	// Phase 3 verifies NOTE_FORK rusage deltas.
	exitingChildrenByParent := make(map[*darwinWatchedPID]int, len(matched))
	for _, m := range matched {
		if m.ev.Fflags&unix.NOTE_EXIT == 0 || m.entry.parentPID <= 0 {
			continue
		}
		if pe := m.entry.wl.entries[m.entry.parentPID]; pe != nil && pe.token == m.entry.parentToken {
			exitingChildrenByParent[pe]++
		}
	}
	for _, m := range matched {
		if m.ev.Fflags&unix.NOTE_EXIT == 0 {
			continue
		}
		entry := m.entry
		wl := entry.wl
		ru, ruOK, _ := darwinProcRusage(entry.pid)
		if ruOK && entry.startAbs > 0 && ru.ProcStartAbstime != entry.startAbs {
			ruOK = false
		}
		var exitSample darwinExitSample
		hasExitSample := false
		if (!ruOK || ru.ProcExitAbstime == 0) && entry.startAbs > 0 {
			if s, ok := w.takeExitSample(entry.pid, entry.startAbs); ok {
				exitSample = s
				hasExitSample = true
				if s.hasExactChild {
					ru = s.ru
					ruOK = true
				}
			}
		}
		var pEntry *darwinWatchedPID
		if entry.parentPID > 0 {
			if pe := wl.entries[entry.parentPID]; pe != nil && pe.token == entry.parentToken {
				pEntry = pe
			}
		}
		if ruOK {
			if entry.unmeasuredWatchedExits == 0 && ru.ChildElapsedAbstime > entry.accountedChildElapsed {
				if !entry.reconcileExactReaps(ru.ChildElapsedAbstime) {
					wl.guard.markObservationGap("watched process reaped unobserved descendant before exit")
				}
			}
			if pEntry != nil {
				if ru.ProcExitAbstime > 0 && ru.ProcExitAbstime >= ru.ProcStartAbstime {
					pEntry.pendingExactReaps[entry.pid] = (ru.ProcExitAbstime - ru.ProcStartAbstime) + ru.ChildElapsedAbstime
				} else {
					pEntry.unmeasuredWatchedExits++
					reconcileParents[pEntry] = true
				}
			}
		} else if hasExitSample && exitSample.hasProvenParentElapsed &&
			pEntry != nil &&
			exitingChildrenByParent[pEntry] == 1 &&
			pEntry.pid == exitSample.provenParentPID &&
			pEntry.startAbs == exitSample.provenParentStartAbs &&
			pEntry.unmeasuredWatchedExits == 0 &&
			len(pEntry.pendingExactReaps) == 0 &&
			m.ev.Fflags&unix.NOTE_FORK == 0 {
			// Independent exitSampleLoop proved no NOTE_FORK occurred on pEntry
			// before sampling provenParentElapsed (and child itself never forked).
			// Advance only to that pre-fork baseline so any subsequent fork/reap
			// (such as a coalesced double-fork) still exceeds accountedChildElapsed.
			if exitSample.provenParentElapsed > pEntry.accountedChildElapsed {
				pEntry.accountedChildElapsed = exitSample.provenParentElapsed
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

	// Phase 2: Stage (do NOT eagerly credit) rusage samples for parents whose
	// watched children were already reaped unmeasured and that did not fork in
	// this batch. A staged sample commits ONLY after a subsequent non-blocking
	// kevent drain returns dn == 0 with zero intervening NOTE_FORK events on
	// that parent — proving no fork occurred prior to the sample.
	for pEntry := range reconcileParents {
		if pEntry.exited || forkedEntries[pEntry] || pEntry.unmeasuredWatchedExits == 0 {
			continue
		}
		if pEntry.stagedPending {
			needsStageDrain = true
			continue
		}
		if ru, ruOK, _ := darwinProcRusage(pEntry.pid); ruOK && (pEntry.startAbs == 0 || ru.ProcStartAbstime == pEntry.startAbs) {
			var reapedExact []int
			for zpid := range pEntry.pendingExactReaps {
				expectedTok := pEntry.wl.watchedTokens[zpid]
				if zinfo, zOK := inspectDarwinBasicProc(zpid, true); !zOK || (expectedTok != "" && zinfo.StartToken != expectedTok) {
					reapedExact = append(reapedExact, zpid)
				}
			}
			pEntry.stagedPending = true
			pEntry.stagedElapsed = ru.ChildElapsedAbstime
			pEntry.stagedReapedExactPIDs = reapedExact
			needsStageDrain = true
		}
	}

	// Phase 3a: Run direct child discovery across ALL matched entries FIRST,
	// before any PGID discovery, so NOTE_EXIT(child) can never consume a
	// newly forked same-group sibling via PGID discovery before NOTE_FORK(parent).
	directByMatch := make([][]darwinCapturedChild, len(matched))
	pgidByMatch := make([][]darwinCapturedChild, len(matched))
	pgidGenByMatch := make([]uint64, len(matched))
	batchFoundByParent := make(map[*darwinWatchedPID]int, len(matched))

	for i, m := range matched {
		ev := m.ev
		entry := m.entry
		wl := entry.wl
		pid := entry.pid
		if ev.Flags&unix.EV_ERROR != 0 || ev.Fflags&unix.NOTE_TRACKERR != 0 {
			wl.guard.markObservationGap("kqueue process tracking error")
		}
		directFound, complete := w.discoverChildrenLocked(wl, pid, entry.token)
		if !complete {
			wl.guard.markObservationGap("incomplete child process list during event handling")
		}
		directByMatch[i] = directFound
		for _, ch := range directFound {
			if pe := wl.entries[ch.parentPID]; pe != nil && pe.token == ch.parentToken {
				batchFoundByParent[pe]++
			}
		}
	}

	// Phase 3b: Run PGID discovery for exiting entries AFTER direct discovery,
	// attributing any newly discovered PGID member to its watched parent in the
	// same batch so same-group siblings are included in batch matching.
	for i, m := range matched {
		didExit := m.ev.Fflags&unix.NOTE_EXIT != 0
		if !didExit {
			continue
		}
		wl := m.entry.wl
		if wl.guard != nil {
			pgidGenByMatch[i] = wl.guard.nextGen.Add(1)
		}
		pgFound, pgComplete := w.discoverPGIDMembersLocked(wl)
		if !pgComplete {
			wl.guard.markObservationGap("incomplete process-group list on exit")
		}
		pgidByMatch[i] = pgFound
		for _, ch := range pgFound {
			if pe := wl.entries[ch.parentPID]; pe != nil && pe.token == ch.parentToken {
				batchFoundByParent[pe]++
			}
		}
	}

	// Phase 3c: Enforce kernel rusage accounting against coalesced/unobserved
	// reaped children for every NOTE_FORK event, reconciling ONLY measured
	// exact exit deltas and retaining a gap for any unexplained remainder.
	for i, m := range matched {
		didFork := m.ev.Fflags&unix.NOTE_FORK != 0
		if !didFork {
			continue
		}
		didExit := m.ev.Fflags&unix.NOTE_EXIT != 0
		entry := m.entry
		wl := entry.wl
		pid := entry.pid
		entry.forkEventsHandled++
		// Cancel any staged unmeasured reconciliation for this parent: a
		// NOTE_FORK arrived before a clean drain proved the staged sample clean.
		entry.stagedPending = false
		entry.stagedElapsed = 0
		entry.stagedReapedExactPIDs = nil

		ru, ruOK, _ := darwinProcRusage(pid)
		if ruOK && entry.startAbs > 0 && ru.ProcStartAbstime != entry.startAbs {
			ruOK = false
		}
		if !ruOK {
			wl.guard.markObservationGap("forking process disappeared before rusage verification")
		} else if entry.unmeasuredWatchedExits > 0 {
			// A watched child exited and was already reaped (ESRCH, unmeasured)
			// in the same batch as NOTE_FORK: we cannot prove how much of
			// ru.ChildElapsedAbstime belongs to the watched child vs an
			// unobserved coalesced double-fork. Fail closed.
			wl.guard.markObservationGap("watched process forked alongside unmeasured child reap")
		} else if ru.ChildElapsedAbstime > entry.accountedChildElapsed {
			if !entry.reconcileExactReaps(ru.ChildElapsedAbstime) {
				wl.guard.markObservationGap("watched process reaped unobserved child during coalesced fork")
			}
		}

		if batchFoundByParent[entry] == 0 {
			if didExit {
				if len(pgidByMatch[i]) == 0 {
					wl.guard.markObservationGap("watched process forked before child could be observed")
				}
			} else if entry.forkEventsHandled > entry.observedChildren {
				// Only allow an empty direct scan when a prior batch already
				// captured more direct children than NOTE_FORK events handled
				// (two consecutive forks captured in one scan). Otherwise fail closed.
				wl.guard.markObservationGap("watched process forked before child could be observed")
			}
		}
	}

	// Phase 3d: Retire exited watches (quarantining their udata slots) and
	// gather verified discoveries to commit outside w.mu.
	for i, m := range matched {
		didExit := m.ev.Fflags&unix.NOTE_EXIT != 0
		entry := m.entry
		wl := entry.wl
		pid := entry.pid
		if didExit {
			entry.exited = true
			entry.stagedPending = false
			entry.stagedElapsed = 0
			entry.stagedReapedExactPIDs = nil
			if w.byPID[pid] == entry {
				delete(w.byPID, pid)
				w.retireUdataSlotLocked(entry.udataSlot)
			}
		}
		if len(directByMatch[i]) > 0 || len(pgidByMatch[i]) > 0 {
			commits = append(commits, darwinPendingCommit{
				wl:               wl,
				directDiscovered: directByMatch[i],
				pgidDiscovered:   pgidByMatch[i],
				pgidCaptureGen:   pgidGenByMatch[i],
			})
		}
	}
	w.mu.Unlock()

	for _, item := range commits {
		w.commitDiscovered(item.wl, item.directDiscovered, item.pgidDiscovered, item.pgidCaptureGen)
	}
	return sawUser, needsStageDrain
}

func (w *darwinKqueueWatcher) loop(kq int) {
	defer func() {
		w.mu.Lock()
		w.loopExited = true
		exitKQ := w.exitKQ
		w.exitKQ = -1
		for _, wl := range w.launches {
			wl.guard.markObservationGap("darwin kqueue watcher loop exited")
		}
		loopDone := w.loopDone
		w.mu.Unlock()

		if exitKQ >= 0 {
			_ = unix.Close(exitKQ)
		}

		w.barrierMu.Lock()
		w.barrierExited = true
		w.barrierKQ = -1
		waiters := w.barrierWaiters
		w.barrierWaiters = nil
		w.barrierMu.Unlock()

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
		w.barrierMu.Lock()
		batchTargetSeq := w.barrierSeq
		w.barrierMu.Unlock()

		sawUser, needsStageDrain := w.handleEvents(events[:n])
		if sawUser || needsStageDrain {
			// Drain queued events within a bounded pass and wall-time budget.
			// When the queue drains cleanly (dn == 0), commit staged unmeasured
			// reconciliations (now provably free of pre-sample NOTE_FORK events)
			// and release barriers through preDrainSeq; under continuous floods,
			// discard staged reconciliations, lock an observation gap, and
			// advance monotonically through batchTargetSeq so callers never starve.
			drainDeadline := time.Now().Add(darwinMaxBarrierDrainDuration)
			var coveredSeq uint64
			drainedCleanly := false
			for pass := 0; pass < darwinMaxBarrierDrainPasses; pass++ {
				w.barrierMu.Lock()
				preDrainSeq := w.barrierSeq
				w.barrierMu.Unlock()
				dn, derr := keventRetryEINTR(kq, nil, drainEvents, &zeroTimeout)
				if derr != nil {
					return
				}
				if dn == 0 {
					coveredSeq = preDrainSeq
					drainedCleanly = true
					break
				}
				drainSawUser, _ := w.handleEvents(drainEvents[:dn])
				if drainSawUser {
					sawUser = true
				}
				if !time.Now().Before(drainDeadline) {
					break
				}
			}
			if !drainedCleanly {
				w.cancelAllStagedReconciles()
				if sawUser {
					w.markFloodGapUpTo(batchTargetSeq)
					coveredSeq = batchTargetSeq
				}
			} else {
				w.commitStagedReconciles()
				if sawUser {
					w.verifyLiveRusageOnBarrier()
				}
			}
			if sawUser {
				if trigErr := w.releaseBarriersUpTo(coveredSeq); trigErr != nil {
					return
				}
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
