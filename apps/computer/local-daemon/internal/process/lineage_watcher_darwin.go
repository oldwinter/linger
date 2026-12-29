//go:build darwin

package process

import (
	"errors"
	"os"
	"runtime"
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
	darwinProcFlagNoCldWait    = 0x40000000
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

type darwinParentWatchKey struct {
	pid      int
	startAbs uint64
	admitGen uint64
}

type darwinExitWatchMeta struct {
	pid                     int
	startAbs                uint64
	parentPID               int
	parentStartAbs          uint64
	admitGen                uint64
	parentAdmitGen          uint64
	parentCreditDisabled    bool
	regVerifiedClean        bool
	verifiedParentBaseline  uint64
	verifiedParentChildUser uint64
	verifiedParentChildSys  uint64
	sawForkBeforeAdmit      bool
	proofEligible           bool
	forkedSelf              bool
	parentForkedWhileLive   bool
}

type darwinExitSyncWaiter struct {
	seq  uint64
	done chan struct{}
}

type darwinExitSample struct {
	ru                     darwinRusageInfoV4
	hasExactChild          bool
	hasProvenParentElapsed bool
	provenParentPID        int
	provenParentStartAbs   uint64
	provenParentAdmitGen   uint64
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
	info               lineageProcessInfo
	parentPID          int
	parentToken        string
	verifiedParentEdge bool
}

type darwinBarrierWaiter struct {
	seq   uint64
	done  chan struct{}
	guard *launchGuardState
}

type darwinWatchedPID struct {
	wl                       *darwinWatchedLaunch
	pid                      int
	token                    string
	parentPID                int
	parentToken              string
	udataSlot                uint32
	udata                    *byte
	startAbs                 uint64
	exitWatchActive          bool
	exitWatchGen             uint64
	exitParentCreditDisabled bool
	accountedChildElapsed    uint64
	pendingExactReaps        map[int]uint64
	unmeasuredWatchedExits   int
	stagedPending            bool
	stagedElapsed            uint64
	stagedReapedExactPIDs    []int
	exited                   bool
	observedChildren         int
	forkEventsHandled        int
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
	mu                      sync.Mutex
	kq                      int
	exitKQ                  int
	started                 bool
	initFailed              bool
	loopExited              bool
	loopDone                chan struct{}
	exitLoopDone            chan struct{}
	nextWatchToken          uint64
	nextFreshUdata          uint32
	freeUdataSlots          []uint32
	activeUdataSlots        map[uint32]bool
	quarantinedUdata        []darwinQuarantinedSlot
	cleanDrainEpoch         uint64
	launches                map[*ownership]*darwinWatchedLaunch
	byPID                   map[int]*darwinWatchedPID
	barrierMu               sync.Mutex
	barrierKQ               int
	barrierStarted          bool
	barrierExited           bool
	barrierSeq              uint64
	barrierWaiters          []darwinBarrierWaiter
	exitSamplesMu           sync.Mutex
	exitAdmitGen            uint64
	exitSyncSeq             uint64
	exitSyncWaiters         []darwinExitSyncWaiter
	exitLoopExited          bool
	exitRevokedAllUpToGen   uint64
	revokedParentProofs     map[darwinParentWatchKey]bool
	exitWatchMeta           map[int]*darwinExitWatchMeta
	pendingExitMeta         []*darwinExitWatchMeta
	exitSamples             map[darwinExitSampleKey]darwinExitSample
	store                   *lineageRegistryStore
	inspectBasicProcFn      func(pid int, allowZombie bool) (lineageProcessInfo, bool)
	onBeforeHandleEvents    atomic.Pointer[func()]
	onBeforeCommit          atomic.Pointer[func(*darwinWatchedLaunch)]
	onBeforeFastExitSample  atomic.Pointer[func(pid int)]
	onAfterFastExitPeek     atomic.Pointer[func(pid int, pn int)]
	onBeforeAdmissionChilds atomic.Pointer[func(parentPID, childPID int)]
	onBeforeAdmissionPostPk atomic.Pointer[func(parentPID, childPID int)]
}

func newDarwinKqueueWatcher() *darwinKqueueWatcher {
	return &darwinKqueueWatcher{
		kq:                  -1,
		exitKQ:              -1,
		barrierKQ:           -1,
		activeUdataSlots:    make(map[uint32]bool),
		launches:            make(map[*ownership]*darwinWatchedLaunch),
		byPID:               make(map[int]*darwinWatchedPID),
		revokedParentProofs: make(map[darwinParentWatchKey]bool),
		exitWatchMeta:       make(map[int]*darwinExitWatchMeta),
		exitSamples:         make(map[darwinExitSampleKey]darwinExitSample),
		store:               lineageRegistry,
	}
}

func (w *darwinKqueueWatcher) inspectBasicProc(pid int, allowZombie bool) (lineageProcessInfo, bool) {
	if w != nil && w.inspectBasicProcFn != nil {
		return w.inspectBasicProcFn(pid, allowZombie)
	}
	return inspectDarwinBasicProc(pid, allowZombie)
}

// verifyParentChildEdge brackets the child's live PPID check between two
// identical-birth inspections of parentPID (alive or zombie). Because a PID
// cannot leave birth parentToken and return to parentToken later, matching
// parentToken on both sides proves parentPID was NOT reused across the child
// PPID observation.
func (w *darwinKqueueWatcher) verifyParentChildEdge(parentPID int, parentToken string, childPID int, childToken string) bool {
	if parentPID <= 1 || parentToken == "" || childPID <= 1 || childToken == "" {
		return false
	}
	p1, ok1 := w.inspectBasicProc(parentPID, true)
	if !ok1 || p1.StartToken != parentToken {
		return false
	}
	ch, okC := w.inspectBasicProc(childPID, false)
	if !okC || ch.StartToken != childToken || ch.PPID != parentPID {
		return false
	}
	p2, ok2 := w.inspectBasicProc(parentPID, true)
	if !ok2 || p2.StartToken != parentToken {
		return false
	}
	return true
}

func (w *darwinKqueueWatcher) isExitSamplerStopped() bool {
	w.exitSamplesMu.Lock()
	stopped := w.exitLoopExited
	w.exitSamplesMu.Unlock()
	return stopped
}

func (w *darwinKqueueWatcher) isParentProofInvalidated(pid int, startAbs uint64, admitGen uint64) bool {
	w.exitSamplesMu.Lock()
	defer w.exitSamplesMu.Unlock()
	if w.exitLoopExited || admitGen == 0 || admitGen <= w.exitRevokedAllUpToGen {
		return true
	}
	if w.revokedParentProofs[darwinParentWatchKey{pid: pid, startAbs: startAbs, admitGen: admitGen}] {
		return true
	}
	return false
}

// stripParentProofsForKeyLocked drops stored parent-total proofs referencing
// key (preserving exact zombie rusage evidence) without recording a targeted
// revocation tombstone or advancing the global revocation watermark. Used for
// normal watch retirement so unrelated retirements never invalidate healthy
// long-lived watches. Caller must hold exitSamplesMu.
func (w *darwinKqueueWatcher) stripParentProofsForKeyLocked(key darwinParentWatchKey) {
	if key.pid <= 1 || key.startAbs == 0 || key.admitGen == 0 {
		return
	}
	delete(w.revokedParentProofs, key)
	for sk, s := range w.exitSamples {
		if s.hasProvenParentElapsed &&
			s.provenParentPID == key.pid &&
			s.provenParentStartAbs == key.startAbs &&
			s.provenParentAdmitGen == key.admitGen {
			s.hasProvenParentElapsed = false
			s.provenParentPID = 0
			s.provenParentStartAbs = 0
			s.provenParentAdmitGen = 0
			s.provenParentElapsed = 0
			if s.hasExactChild {
				w.exitSamples[sk] = s
			} else {
				delete(w.exitSamples, sk)
			}
		}
	}
}

// revokeParentProofsForKeyLocked revokes any already-stored parent-total proof
// matching key (preserving exact zombie rusage evidence) and records key as
// revoked so takeExitSample and commitStagedReconciles reject it. Called ONLY
// on actual per-parent secondary watch invalidation (EV_ERROR / NOTE_TRACKERR),
// never on ordinary watch retirement. At the bounded map cap, conservatively
// advance the global revocation watermark to cover all previously revoked
// generations rather than pruning entries that the primary loop may still hold
// in staged reconciles. Caller must hold exitSamplesMu.
func (w *darwinKqueueWatcher) revokeParentProofsForKeyLocked(key darwinParentWatchKey) {
	if key.pid <= 1 || key.startAbs == 0 || key.admitGen == 0 {
		return
	}
	if w.revokedParentProofs == nil {
		w.revokedParentProofs = make(map[darwinParentWatchKey]bool)
	}
	if len(w.revokedParentProofs) >= 512 {
		maxGen := w.exitAdmitGen
		for rk := range w.revokedParentProofs {
			if rk.admitGen > maxGen {
				maxGen = rk.admitGen
			}
		}
		if maxGen > w.exitRevokedAllUpToGen {
			w.exitRevokedAllUpToGen = maxGen
		}
		clear(w.revokedParentProofs)
	}
	w.stripParentProofsForKeyLocked(key)
	w.revokedParentProofs[key] = true
}

// revokeAllParentProofsLocked disables parent-total credit on all active and
// pending watches, strips parent-total proofs from exitSamples (preserving
// exact zombie evidence), and advances exitRevokedAllUpToGen. Caller must hold
// exitSamplesMu.
func (w *darwinKqueueWatcher) revokeAllParentProofsLocked() {
	if w.exitAdmitGen > w.exitRevokedAllUpToGen {
		w.exitRevokedAllUpToGen = w.exitAdmitGen
	}
	for _, m := range w.exitWatchMeta {
		m.parentCreditDisabled = true
		m.proofEligible = false
	}
	for _, pm := range w.pendingExitMeta {
		pm.parentCreditDisabled = true
		pm.proofEligible = false
	}
	for sk, s := range w.exitSamples {
		if s.hasProvenParentElapsed {
			s.hasProvenParentElapsed = false
			s.provenParentPID = 0
			s.provenParentStartAbs = 0
			s.provenParentAdmitGen = 0
			s.provenParentElapsed = 0
			if s.hasExactChild {
				w.exitSamples[sk] = s
			} else {
				delete(w.exitSamples, sk)
			}
		}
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

// isDarwinProcessAliveWithStartAbs verifies that pid is currently live
// (neither zombie nor in exit1) and still matches startAbs.
func isDarwinProcessAliveWithStartAbs(pid int, startAbs uint64) (darwinRusageInfoV4, bool) {
	if pid <= 1 || startAbs == 0 {
		return darwinRusageInfoV4{}, false
	}
	bsd, bsdOK, _ := darwinQueryProcBSDInfo(pid)
	if !bsdOK || bsd.Status == darwinProcZombie || bsd.Flags&darwinProcFlagInExit != 0 {
		return darwinRusageInfoV4{}, false
	}
	ru, ruOK, _ := darwinProcRusage(pid)
	if !ruOK || ru.ProcStartAbstime != startAbs || ru.ProcExitAbstime != 0 {
		return darwinRusageInfoV4{}, false
	}
	return ru, true
}

// darwinParentAutoReaps reports whether pid has P_NOCLDWAIT (set by XNU for
// both signal(SIGCHLD, SIG_IGN) and sigaction(SIGCHLD, SA_NOCLDWAIT)), in which
// case kernel auto-reaping could discard child exit rusage without waitpid().
// Returns (true, false) on inspection failure so callers fail closed.
func darwinParentAutoReaps(pid int) (bool, bool) {
	if pid <= 1 {
		return true, false
	}
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || kp == nil || int(kp.Proc.P_pid) != pid {
		return true, false
	}
	if uint32(kp.Proc.P_flag)&darwinProcFlagNoCldWait != 0 {
		return true, true
	}
	return false, true
}

// syncExitSampler flushes any events already queued in exitKQ so main loop
// Phase 1 sees exact zombie rusage or causally-proven pre-fork parent totals
// independently of goroutine scheduling order between w.loop and exitSampleLoop.
// Bounded by budget so a halted or exited sampler can never stall w.loop.
func (w *darwinKqueueWatcher) syncExitSampler(budget time.Duration) {
	if budget <= 0 {
		return
	}
	exitKQ := w.exitKQ
	if exitKQ < 0 {
		return
	}
	w.exitSamplesMu.Lock()
	if w.exitLoopExited {
		w.exitSamplesMu.Unlock()
		return
	}
	w.exitSyncSeq++
	seq := w.exitSyncSeq
	ch := make(chan struct{})
	w.exitSyncWaiters = append(w.exitSyncWaiters, darwinExitSyncWaiter{seq: seq, done: ch})
	_, err := keventRetryEINTR(exitKQ, []unix.Kevent_t{{
		Ident:  darwinExitMetaWakeIdent,
		Filter: unix.EVFILT_USER,
		Fflags: unix.NOTE_TRIGGER,
	}}, nil, nil)
	if err != nil {
		remaining := w.exitSyncWaiters[:0]
		for _, sw := range w.exitSyncWaiters {
			if sw.seq != seq {
				remaining = append(remaining, sw)
			}
		}
		w.exitSyncWaiters = remaining
		w.exitSamplesMu.Unlock()
		return
	}
	w.exitSamplesMu.Unlock()

	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case <-ch:
	case <-timer.C:
		w.exitSamplesMu.Lock()
		remaining := w.exitSyncWaiters[:0]
		for _, sw := range w.exitSyncWaiters {
			if sw.seq != seq {
				remaining = append(remaining, sw)
			}
		}
		w.exitSyncWaiters = remaining
		w.exitSamplesMu.Unlock()
	}
}

// exitSampleLoop runs on an independent dedicated kqueue with zero lock
// contention against w.mu or commit I/O. It observes NOTE_FORK | NOTE_EXIT for
// watched processes so watched children obtain exact zombie rusage or — ONLY
// when causally proven from a post-registration, post-drain unchanged parent
// baseline with all siblings watched and alive and zero intervening parent
// NOTE_FORK — a pre-fork parent ChildElapsedAbstime snapshot.
//
// Kernel observability boundary (explicit bound on zero-false-positive
// guarantee): XNU exposes no reaped-child counter on rusage_info_v6 or
// proc_bsdinfo and coalesces NOTE_FORK bits under EV_CLEAR. Therefore, if a
// parent reaps a watched child (ESRCH, discarding child rusage) AND forks a
// new child before exitSampleLoop observes the exit — either because both
// w.loop and exitSampleLoop were halted simultaneously, or because a tight
// shell wait4()->fork() loop completes inside the ~10-15us kevent wakeup /
// OS thread preemption window — the benign history is information-theoretically
// indistinguishable from a reap plus an unobserved coalesced double-fork. In
// those cases this watcher intentionally preserves P1 fail-closed uncertainty
// (ErrCleanupUnconfirmed) rather than risking a silent detached escape.
func (w *darwinKqueueWatcher) exitSampleLoop(exitKQ int) {
	// Pin the single lightweight exit sampler to its own OS thread so XNU
	// wakes it directly from blocking kevent(exitKQ) with minimal scheduling
	// latency (0% idle CPU, 0 B idle alloc, unlocked on loop exit).
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer func() {
		// Wake all syncExitSampler waiters and revoke all stored parent proofs
		// (preserving exact zombie evidence) BEFORE acquiring w.mu so a main
		// loop holding w.mu in Phase 1 can never block on exitSampleLoop shutdown.
		w.exitSamplesMu.Lock()
		w.exitLoopExited = true
		w.revokeAllParentProofsLocked()
		waiters := w.exitSyncWaiters
		w.exitSyncWaiters = nil
		w.exitSamplesMu.Unlock()
		for _, sw := range waiters {
			close(sw.done)
		}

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
		parentAdmitGen uint64
		elapsed        uint64
	}
	type fastExitSampleEntry struct {
		key    darwinExitSampleKey
		sample darwinExitSample
	}
	// isParentExitWatchActiveLocked verifies that the parent's own secondary
	// exitKQ watch (exact PID, startAbs, and registration admitGen) was
	// admitted and has not lost continuity. Caller must hold w.exitSamplesMu.
	isParentExitWatchActiveLocked := func(parentPID int, parentStartAbs uint64, parentAdmitGen uint64) bool {
		if w.exitLoopExited || parentPID <= 1 || parentStartAbs == 0 || parentAdmitGen == 0 {
			return false
		}
		if parentAdmitGen <= w.exitRevokedAllUpToGen {
			return false
		}
		if w.revokedParentProofs[darwinParentWatchKey{pid: parentPID, startAbs: parentStartAbs, admitGen: parentAdmitGen}] {
			return false
		}
		pm := w.exitWatchMeta[parentPID]
		return pm != nil &&
			pm.startAbs == parentStartAbs &&
			pm.admitGen == parentAdmitGen &&
			!pm.parentCreditDisabled
	}
	disableParentCreditForPIDLocked := func(pid int) {
		if m := w.exitWatchMeta[pid]; m != nil {
			m.parentCreditDisabled = true
			m.proofEligible = false
			w.revokeParentProofsForKeyLocked(darwinParentWatchKey{
				pid:      m.pid,
				startAbs: m.startAbs,
				admitGen: m.admitGen,
			})
		}
		for _, cm := range w.exitWatchMeta {
			if cm.parentPID == pid {
				cm.parentForkedWhileLive = true
				cm.proofEligible = false
			}
		}
		for _, pm := range w.pendingExitMeta {
			if pm.pid == pid {
				pm.parentCreditDisabled = true
				pm.proofEligible = false
				w.revokeParentProofsForKeyLocked(darwinParentWatchKey{
					pid:      pm.pid,
					startAbs: pm.startAbs,
					admitGen: pm.admitGen,
				})
			}
			if pm.parentPID == pid {
				pm.sawForkBeforeAdmit = true
				pm.proofEligible = false
			}
		}
		// Also revoke any stored parent proofs referencing pid even if pid's
		// own exitWatchMeta entry was already removed by an earlier exit event.
		var extraKeys []darwinParentWatchKey
		for _, s := range w.exitSamples {
			if s.hasProvenParentElapsed && s.provenParentPID == pid {
				extraKeys = append(extraKeys, darwinParentWatchKey{
					pid:      s.provenParentPID,
					startAbs: s.provenParentStartAbs,
					admitGen: s.provenParentAdmitGen,
				})
			}
		}
		for _, k := range extraKeys {
			w.revokeParentProofsForKeyLocked(k)
		}
	}
	disableAllParentCreditLocked := func() {
		w.revokeAllParentProofsLocked()
	}
	storeSampleLocked := func(key darwinExitSampleKey, sample darwinExitSample, now time.Time) {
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
	}
	storeSample := func(key darwinExitSampleKey, sample darwinExitSample, now time.Time) {
		w.exitSamplesMu.Lock()
		storeSampleLocked(key, sample, now)
		w.exitSamplesMu.Unlock()
	}
	storeParentProofIfActive := func(pp pendingParentProof, now time.Time) {
		w.exitSamplesMu.Lock()
		if isParentExitWatchActiveLocked(pp.parentPID, pp.parentStartAbs, pp.parentAdmitGen) {
			storeSampleLocked(darwinExitSampleKey{pid: pp.childPID, startAbs: pp.childStartAbs}, darwinExitSample{
				hasProvenParentElapsed: true,
				provenParentPID:        pp.parentPID,
				provenParentStartAbs:   pp.parentStartAbs,
				provenParentAdmitGen:   pp.parentAdmitGen,
				provenParentElapsed:    pp.elapsed,
				recordedAt:             now,
			}, now)
		}
		w.exitSamplesMu.Unlock()
	}
	recordForksLocked := func(batch []unix.Kevent_t, forked map[int]bool) {
		for _, ev := range batch {
			if ev.Filter != unix.EVFILT_PROC {
				continue
			}
			pid := int(ev.Ident)
			if ev.Flags&unix.EV_ERROR != 0 || ev.Fflags&unix.NOTE_TRACKERR != 0 {
				forked[pid] = true
				disableParentCreditForPIDLocked(pid)
			}
			if ev.Fflags&unix.NOTE_FORK != 0 {
				forked[pid] = true
				if m := w.exitWatchMeta[pid]; m != nil {
					m.forkedSelf = true
					m.proofEligible = false
				}
				for _, cm := range w.exitWatchMeta {
					if cm.parentPID == pid {
						cm.parentForkedWhileLive = true
						cm.proofEligible = false
					}
				}
				// Record pending fork observations too so a delayed sampler wake
				// never admits a pending watch without full post-drain verification.
				for _, pm := range w.pendingExitMeta {
					if pm.pid == pid {
						pm.forkedSelf = true
						pm.proofEligible = false
					}
					if pm.parentPID == pid {
						pm.sawForkBeforeAdmit = true
						pm.proofEligible = false
					}
				}
			}
		}
	}
	recordForks := func(batch []unix.Kevent_t, forked map[int]bool) {
		hasProcNotice := false
		for _, ev := range batch {
			if ev.Filter == unix.EVFILT_PROC && (ev.Fflags&(unix.NOTE_FORK|unix.NOTE_TRACKERR) != 0 || ev.Flags&unix.EV_ERROR != 0) {
				hasProcNotice = true
				break
			}
		}
		if !hasProcNotice {
			return
		}
		w.exitSamplesMu.Lock()
		recordForksLocked(batch, forked)
		w.exitSamplesMu.Unlock()
	}

	// verifyTrackedSiblingsAlive verifies that every remaining tracked child
	// of (parentPID, parentStartAbs) in exitWatchMeta/pendingExitMeta (other
	// than excludePID) is currently live. Because a dead process cannot return
	// with the same startAbs, running this after sampling parent rusage proves
	// those siblings contributed zero ticks to the sampled parent total.
	verifyTrackedSiblingsAlive := func(parentPID int, parentStartAbs uint64, excludePID int) bool {
		if parentPID <= 1 || parentStartAbs == 0 {
			return false
		}
		type sibInfo struct {
			pid      int
			startAbs uint64
		}
		w.exitSamplesMu.Lock()
		sibs := make([]sibInfo, 0, 4)
		for _, m := range w.exitWatchMeta {
			if m.pid != excludePID && m.parentPID == parentPID && m.parentStartAbs == parentStartAbs {
				sibs = append(sibs, sibInfo{pid: m.pid, startAbs: m.startAbs})
			}
		}
		for _, pm := range w.pendingExitMeta {
			if pm.pid != excludePID && pm.parentPID == parentPID && pm.parentStartAbs == parentStartAbs {
				sibs = append(sibs, sibInfo{pid: pm.pid, startAbs: pm.startAbs})
			}
		}
		w.exitSamplesMu.Unlock()

		for _, s := range sibs {
			if _, alive := isDarwinProcessAliveWithStartAbs(s.pid, s.startAbs); !alive {
				return false
			}
		}
		return true
	}

	// verifyParentAdmissionChildren checks during post-drain admission that
	// PROC_PPID_ONLY(parentPID) is complete, contains targetPID, and every
	// child of parentPID is already tracked (in exitWatchMeta or queued in
	// pendingExitMeta) and verified live.
	verifyParentAdmissionChildren := func(parentPID int, parentStartAbs uint64, targetPID int) bool {
		if parentPID <= 1 || parentStartAbs == 0 {
			return false
		}
		w.exitSamplesMu.Lock()
		known := make(map[int]uint64, 4)
		for _, m := range w.exitWatchMeta {
			if m.parentPID == parentPID && m.parentStartAbs == parentStartAbs {
				known[m.pid] = m.startAbs
			}
		}
		for _, pm := range w.pendingExitMeta {
			if pm.parentPID == parentPID && pm.parentStartAbs == parentStartAbs {
				if _, exists := known[pm.pid]; !exists {
					known[pm.pid] = pm.startAbs
				}
			}
		}
		w.exitSamplesMu.Unlock()

		liveKids, complete := darwinListPIDs(darwinProcPpidOnly, parentPID)
		if !complete || len(liveKids) == 0 {
			return false
		}
		foundTarget := false
		for _, kpid := range liveKids {
			if kpid == targetPID {
				foundTarget = true
			}
			sabs, ok := known[kpid]
			if !ok {
				return false
			}
			if _, alive := isDarwinProcessAliveWithStartAbs(kpid, sabs); !alive {
				return false
			}
		}
		return foundTarget
	}

	// captureFastZombieRusage reads PROC_PID_RUSAGE immediately after kevent
	// returns — before any mutex lock, map allocation, or clock read — so
	// exact zombie exit timestamps are captured before fast shells reap them.
	captureFastZombieRusage := func(batch []unix.Kevent_t, dst []darwinRusageInfoV4, dstOK []bool) {
		for i, ev := range batch {
			dstOK[i] = false
			if ev.Filter != unix.EVFILT_PROC || ev.Fflags&unix.NOTE_EXIT == 0 {
				continue
			}
			ru, ok, _ := darwinProcRusage(int(ev.Ident))
			if ok && ru.ProcStartAbstime > 0 && ru.ProcExitAbstime >= ru.ProcStartAbstime {
				dst[i] = ru
				dstOK[i] = true
			}
		}
	}

	// Goroutine-local mirror of exitWatchMeta for zero-lock single-exit fast
	// path: only exitSampleLoop mutates admission/fork/proofEligible flags, so
	// reading localMeta before kevent(peek) avoids mutex contention on the
	// ~10-20us shell reap->fork window (verified under exitSamplesMu before commit).
	localMeta := make(map[int]*darwinExitWatchMeta, 16)

	// handleBatchExits processes EVERY NOTE_EXIT in batch (both primary wakes
	// and non-blocking drain/peek passes) through the same unified exact-zombie
	// and causally-proven parent-baseline sampling path.
	handleBatchExits := func(
		batch []unix.Kevent_t,
		fastRU []darwinRusageInfoV4,
		fastRUOK []bool,
		now time.Time,
		forked map[int]bool,
		exitedParents map[int]int,
		pendingProofs *[]pendingParentProof,
	) {
		for i, ev := range batch {
			if ev.Filter != unix.EVFILT_PROC || ev.Fflags&unix.NOTE_EXIT == 0 {
				continue
			}
			pid := int(ev.Ident)
			delete(localMeta, pid)
			w.exitSamplesMu.Lock()
			var metaCopy darwinExitWatchMeta
			hasMeta := false
			parentWatchOK := false
			if m := w.exitWatchMeta[pid]; m != nil {
				metaCopy = *m
				hasMeta = true
				delete(w.exitWatchMeta, pid)
				parentWatchOK = isParentExitWatchActiveLocked(metaCopy.parentPID, metaCopy.parentStartAbs, metaCopy.parentAdmitGen)
			} else if len(w.pendingExitMeta) > 0 {
				// Child exited before admission: remove from pending queue so
				// it cannot leak, and allow exact-zombie rusage only (never
				// parent-total proof).
				kept := w.pendingExitMeta[:0]
				for _, pm := range w.pendingExitMeta {
					if pm.pid == pid && !hasMeta {
						metaCopy = *pm
						metaCopy.proofEligible = false
						hasMeta = true
						continue
					}
					kept = append(kept, pm)
				}
				w.pendingExitMeta = kept
			}
			w.exitSamplesMu.Unlock()

			if hasMeta && metaCopy.parentPID > 1 {
				exitedParents[metaCopy.parentPID]++
			}

			// Exact zombie rusage always takes priority and never depends on
			// parent-total eligibility.
			var ru darwinRusageInfoV4
			var ok bool
			if i < len(fastRUOK) && fastRUOK[i] {
				ru = fastRU[i]
				ok = true
			} else {
				ru, ok, _ = darwinProcRusage(pid)
			}
			if ok && ru.ProcStartAbstime > 0 && ru.ProcExitAbstime >= ru.ProcStartAbstime &&
				(!hasMeta || ru.ProcStartAbstime == metaCopy.startAbs) {
				storeSample(darwinExitSampleKey{pid: pid, startAbs: ru.ProcStartAbstime}, darwinExitSample{
					ru:            ru,
					hasExactChild: true,
					recordedAt:    now,
				}, now)
				continue
			}

			// Already reaped (ESRCH): permit parent-total proof ONLY when the
			// watch passed strict post-registration + post-drain baseline
			// admission, its pinned parent exitKQ watch is still active, it
			// never forked itself, saw zero parent forks, and is the sole
			// exiting child of its parent in this cycle. Sample parent rusage
			// IMMEDIATELY, then verify tracked siblings are still live before
			// committing.
			if hasMeta && parentWatchOK && metaCopy.proofEligible && !metaCopy.forkedSelf && !metaCopy.parentForkedWhileLive &&
				metaCopy.parentPID > 1 && metaCopy.parentStartAbs > 0 && metaCopy.parentAdmitGen > 0 &&
				!forked[metaCopy.parentPID] && exitedParents[metaCopy.parentPID] == 1 {
				if pRU, pOK, _ := darwinProcRusage(metaCopy.parentPID); pOK && pRU.ProcStartAbstime == metaCopy.parentStartAbs && pRU.ChildElapsedAbstime > metaCopy.verifiedParentBaseline {
					*pendingProofs = append(*pendingProofs, pendingParentProof{
						childPID:       metaCopy.pid,
						childStartAbs:  metaCopy.startAbs,
						parentPID:      metaCopy.parentPID,
						parentStartAbs: metaCopy.parentStartAbs,
						parentAdmitGen: metaCopy.parentAdmitGen,
						elapsed:        pRU.ChildElapsedAbstime,
					})
				}
			}
		}
	}

	finishExitSampleCycle := func(maxSeq uint64) {
		w.exitSamplesMu.Lock()
		var toClose []chan struct{}
		if len(w.exitSyncWaiters) > 0 {
			remaining := w.exitSyncWaiters[:0]
			for _, sw := range w.exitSyncWaiters {
				if sw.seq <= maxSeq {
					toClose = append(toClose, sw.done)
				} else {
					remaining = append(remaining, sw)
				}
			}
			w.exitSyncWaiters = remaining
		}
		// Re-trigger the user wake if EITHER uncovered sync waiters OR newer
		// pending admissions (admitGen > coveredAdmitGen whose wake may have
		// been consumed by a peek in this cycle) remain queued. Never extend
		// coveredAdmitGen past the pre-drain snapshot.
		retrigger := !w.exitLoopExited && (len(w.exitSyncWaiters) > 0 || len(w.pendingExitMeta) > 0)
		w.exitSamplesMu.Unlock()

		for _, ch := range toClose {
			close(ch)
		}
		if retrigger {
			_, _ = keventRetryEINTR(exitKQ, []unix.Kevent_t{{
				Ident:  darwinExitMetaWakeIdent,
				Filter: unix.EVFILT_USER,
				Fflags: unix.NOTE_TRIGGER,
			}}, nil, nil)
		}
	}

	// hasAnyProcEvent reports whether batch contains any EVFILT_PROC event.
	// When kevent(&zeroTimeout) returns pn < len(peek) with zero EVFILT_PROC
	// events (for example only EVFILT_USER from syncExitSampler or watch
	// admission wake), the kernel has already proved zero EVFILT_PROC events
	// were queued at the moment of the peek.
	hasAnyProcEvent := func(batch []unix.Kevent_t) bool {
		for _, ev := range batch {
			if ev.Filter == unix.EVFILT_PROC {
				return true
			}
		}
		return false
	}

	var evsBuf [32]unix.Kevent_t
	var peekBuf [32]unix.Kevent_t
	// batchBuf strictly accommodates len(evsBuf) + len(peekBuf) = 64 events so
	// a full fast peek (pn == 32) NEVER truncates or drops any dequeued event.
	var batchBuf [64]unix.Kevent_t
	evs := evsBuf[:]
	peek := peekBuf[:]
	var fastRU [64]darwinRusageInfoV4
	var fastRUOK [64]bool
	var fastSamplesBuf [64]fastExitSampleEntry
	var needParentProofBuf [64]darwinExitWatchMeta
	forkedInCycle := make(map[int]bool, 8)
	exitedParentsInCycle := make(map[int]int, 8)
	var pendingProofs []pendingParentProof
	zeroTimeout := unix.Timespec{}
	for {
		n, err := keventRetryEINTR(exitKQ, nil, evs, nil)
		if err != nil {
			return
		}
		batch := evs[:n]
		fastPeekOverflow := false
		// Zero-lock single-exit fast path: when woken solely by a single
		// NOTE_EXIT (optionally alongside EVFILT_USER from syncExitSampler or
		// watch-admission wakes), probe child zombie rusage, parent rusage, and
		// non-blocking clean peek back-to-back with zero mutex acquisitions in
		// the [reap, fork] critical window.
		fastExitIdx := -1
		fastSawUser := false
		if n == 1 || n == 2 {
			fastExitCandidate := -1
			allFastEligible := true
			for i, ev := range evs[:n] {
				if ev.Filter == unix.EVFILT_PROC && ev.Fflags == unix.NOTE_EXIT && ev.Flags&unix.EV_ERROR == 0 && fastExitCandidate < 0 {
					fastExitCandidate = i
				} else if ev.Filter == unix.EVFILT_USER {
					fastSawUser = true
				} else {
					allFastEligible = false
					break
				}
			}
			if allFastEligible && fastExitCandidate >= 0 {
				fastExitIdx = fastExitCandidate
			}
		}
		if fastExitIdx >= 0 {
			pid := int(evs[fastExitIdx].Ident)
			if lm := localMeta[pid]; lm != nil {
				if hookPtr := w.onBeforeFastExitSample.Load(); hookPtr != nil && *hookPtr != nil {
					(*hookPtr)(pid)
				}
				ru, ok, _ := darwinProcRusage(pid)
				if ok && ru.ProcStartAbstime > 0 && ru.ProcExitAbstime >= ru.ProcStartAbstime && ru.ProcStartAbstime == lm.startAbs {
					delete(localMeta, pid)
					w.exitSamplesMu.Lock()
					if w.exitWatchMeta[pid] == lm {
						delete(w.exitWatchMeta, pid)
					}
					needMore := fastSawUser || len(w.pendingExitMeta) > 0 || len(w.exitSyncWaiters) > 0
					w.exitSamplesMu.Unlock()
					now := time.Now()
					storeSample(darwinExitSampleKey{pid: pid, startAbs: ru.ProcStartAbstime}, darwinExitSample{
						ru:            ru,
						hasExactChild: true,
						recordedAt:    now,
					}, now)
					if !needMore {
						continue
					}
					batch = nil
				} else if lm.proofEligible && !lm.forkedSelf && !lm.parentForkedWhileLive &&
					lm.parentPID > 1 && lm.parentStartAbs > 0 && lm.parentAdmitGen > 0 {
					if pRU, pOK, _ := darwinProcRusage(lm.parentPID); pOK && pRU.ProcStartAbstime == lm.parentStartAbs && pRU.ChildElapsedAbstime > lm.verifiedParentBaseline {
						pn, perr := keventRetryEINTR(exitKQ, nil, peek, &zeroTimeout)
						if perr != nil {
							return
						}
						if hookPtr := w.onAfterFastExitPeek.Load(); hookPtr != nil && *hookPtr != nil {
							(*hookPtr)(pid, pn)
						}
						if pn == 0 || (pn < len(peek) && !hasAnyProcEvent(peek[:pn])) {
							delete(localMeta, pid)
							w.exitSamplesMu.Lock()
							stillTracked := w.exitWatchMeta[pid] == lm &&
								isParentExitWatchActiveLocked(lm.parentPID, lm.parentStartAbs, lm.parentAdmitGen)
							if w.exitWatchMeta[pid] == lm {
								delete(w.exitWatchMeta, pid)
							}
							needMore := fastSawUser || pn > 0 || len(w.pendingExitMeta) > 0 || len(w.exitSyncWaiters) > 0
							w.exitSamplesMu.Unlock()
							if stillTracked && verifyTrackedSiblingsAlive(lm.parentPID, lm.parentStartAbs, pid) {
								now := time.Now()
								storeParentProofIfActive(pendingParentProof{
									childPID:       lm.pid,
									childStartAbs:  lm.startAbs,
									parentPID:      lm.parentPID,
									parentStartAbs: lm.parentStartAbs,
									parentAdmitGen: lm.parentAdmitGen,
									elapsed:        pRU.ChildElapsedAbstime,
								}, now)
							}
							if !needMore {
								continue
							}
							batch = nil
						} else {
							// Merge ALL initial events AND ALL pn peeked events
							// (including full pn == len(peek)) into batchBuf so
							// every consumed event goes through the unified
							// fork/exit accounting loop without any drop.
							merged := append(batchBuf[:0], evs[:n]...)
							merged = append(merged, peek[:pn]...)
							batch = merged
							fastPeekOverflow = pn == len(peek)
						}
					}
				}
			}
		}
		captureFastZombieRusage(batch, fastRU[:len(batch)], fastRUOK[:len(batch)])

		// Collapse wake metadata snapshot, fork marking, exit metadata extraction,
		// and needDrain check into minimal lock acquisitions on the hot path so
		// parent rusage sampling and the non-blocking clean peek execute back-to-back
		// within microseconds of kevent wakeup (beating fast shell reap->fork loops).
		clear(forkedInCycle)
		clear(exitedParentsInCycle)
		pendingProofs = pendingProofs[:0]

		var wakeSyncSeq, wakeAdmitGen uint64
		fastSamples := fastSamplesBuf[:0]
		needParentProof := needParentProofBuf[:0]

		w.exitSamplesMu.Lock()
		wakeSyncSeq = w.exitSyncSeq
		wakeAdmitGen = w.exitAdmitGen
		// Step 1: Record forks and EV_ERROR/NOTE_TRACKERR on BOTH active
		// exitWatchMeta and pendingExitMeta.
		recordForksLocked(batch, forkedInCycle)
		// Step 2a: Extract exit metadata under the SAME lock.
		for i, ev := range batch {
			if ev.Filter != unix.EVFILT_PROC || ev.Fflags&unix.NOTE_EXIT == 0 {
				continue
			}
			pid := int(ev.Ident)
			var metaCopy darwinExitWatchMeta
			hasMeta := false
			parentWatchOK := false
			if m := w.exitWatchMeta[pid]; m != nil {
				metaCopy = *m
				hasMeta = true
				delete(w.exitWatchMeta, pid)
				delete(localMeta, pid)
				parentWatchOK = isParentExitWatchActiveLocked(metaCopy.parentPID, metaCopy.parentStartAbs, metaCopy.parentAdmitGen)
			} else if len(w.pendingExitMeta) > 0 {
				kept := w.pendingExitMeta[:0]
				for _, pm := range w.pendingExitMeta {
					if pm.pid == pid && !hasMeta {
						metaCopy = *pm
						metaCopy.proofEligible = false
						hasMeta = true
						continue
					}
					kept = append(kept, pm)
				}
				w.pendingExitMeta = kept
			}
			if hasMeta && metaCopy.parentPID > 1 {
				exitedParentsInCycle[metaCopy.parentPID]++
			}
			if fastRUOK[i] && (!hasMeta || fastRU[i].ProcStartAbstime == metaCopy.startAbs) {
				fastSamples = append(fastSamples, fastExitSampleEntry{
					key:    darwinExitSampleKey{pid: pid, startAbs: fastRU[i].ProcStartAbstime},
					sample: darwinExitSample{ru: fastRU[i], hasExactChild: true},
				})
				continue
			}
			if hasMeta && parentWatchOK && metaCopy.proofEligible && !metaCopy.forkedSelf && !metaCopy.parentForkedWhileLive &&
				metaCopy.parentPID > 1 && metaCopy.parentStartAbs > 0 && metaCopy.parentAdmitGen > 0 &&
				!forkedInCycle[metaCopy.parentPID] && exitedParentsInCycle[metaCopy.parentPID] == 1 {
				needParentProof = append(needParentProof, metaCopy)
			}
		}
		needDrain := fastPeekOverflow || fastSawUser || len(needParentProof) > 0 || len(w.pendingExitMeta) > 0 || len(w.exitSyncWaiters) > 0
		w.exitSamplesMu.Unlock()

		// Step 2b: Sample parent rusage IMMEDIATELY (outside lock, before time.Now()).
		// Require ChildElapsedAbstime > verifiedParentBaseline so a pre-reap sample
		// (where wait4 has not yet folded the exiting child into parent rusage) is
		// never stored as an already-accounted reap.
		for _, mc := range needParentProof {
			if exitedParentsInCycle[mc.parentPID] != 1 {
				continue
			}
			if pRU, pOK, _ := darwinProcRusage(mc.parentPID); pOK && pRU.ProcStartAbstime == mc.parentStartAbs && pRU.ChildElapsedAbstime > mc.verifiedParentBaseline {
				pendingProofs = append(pendingProofs, pendingParentProof{
					childPID:       mc.pid,
					childStartAbs:  mc.startAbs,
					parentPID:      mc.parentPID,
					parentStartAbs: mc.parentStartAbs,
					parentAdmitGen: mc.parentAdmitGen,
					elapsed:        pRU.ChildElapsedAbstime,
				})
			}
		}

		// Step 3: Drain exitKQ cleanly (dn == 0) immediately after sampling
		// parent rusage so the [sample, peek] critical window is ~2-5us.
		drainedClean := false
		coveredSyncSeq := wakeSyncSeq
		coveredAdmitGen := wakeAdmitGen
		var now time.Time
		if needDrain {
			for pass := range 16 {
				var preDrainSyncSeq, preDrainAdmitGen uint64
				if pass == 0 {
					preDrainSyncSeq = wakeSyncSeq
					preDrainAdmitGen = wakeAdmitGen
				} else {
					w.exitSamplesMu.Lock()
					preDrainSyncSeq = w.exitSyncSeq
					preDrainAdmitGen = w.exitAdmitGen
					w.exitSamplesMu.Unlock()
				}
				pn, perr := keventRetryEINTR(exitKQ, nil, peek, &zeroTimeout)
				if perr != nil {
					return
				}
				if pn == 0 || (pn < len(peek) && !hasAnyProcEvent(peek[:pn])) {
					drainedClean = true
					coveredSyncSeq = preDrainSyncSeq
					coveredAdmitGen = preDrainAdmitGen
					break
				}
				captureFastZombieRusage(peek[:pn], fastRU[:pn], fastRUOK[:pn])
				if now.IsZero() {
					now = time.Now()
				}
				recordForks(peek[:pn], forkedInCycle)
				handleBatchExits(peek[:pn], fastRU[:pn], fastRUOK[:pn], now, forkedInCycle, exitedParentsInCycle, &pendingProofs)
			}
			if !drainedClean {
				// Drain budget exhausted under event overflow: continuity is
				// unprovable, so disable parent-total credit on active watches
				// and defer sync-waiter release to a subsequent cycle after
				// the remaining tail is sampled (without advancing coveredAdmitGen).
				coveredSyncSeq = 0
				w.exitSamplesMu.Lock()
				disableAllParentCreditLocked()
				w.exitSamplesMu.Unlock()
			}
		}
		if now.IsZero() && (len(fastSamples) > 0 || len(pendingProofs) > 0) {
			now = time.Now()
		}
		for _, fs := range fastSamples {
			fs.sample.recordedAt = now
			storeSample(fs.key, fs.sample, now)
		}

		// Step 4: Commit causally-proven parent-total snapshots ONLY after a
		// clean drain proved zero intervening parent forks and zero sibling
		// exits for that parent, the parent's pinned exitKQ watch is still
		// active, and every remaining tracked sibling is still verified live.
		if drainedClean && len(pendingProofs) > 0 {
			for _, pp := range pendingProofs {
				if forkedInCycle[pp.parentPID] || exitedParentsInCycle[pp.parentPID] != 1 {
					continue
				}
				if !verifyTrackedSiblingsAlive(pp.parentPID, pp.parentStartAbs, pp.childPID) {
					continue
				}
				storeParentProofIfActive(pp, now)
			}
		}

		// Step 5: Generation-bound admission of pending watches with
		// admitGen <= coveredAdmitGen. Always enter exitWatchMeta for exact
		// zombie measurement, and grant proofEligible ONLY after clean drain +
		// active pinned parent exitKQ watch + live unchanged parent baseline +
		// zero unwatched children + non-auto-reaping parent + post-verification
		// clean peek.
		var admitCandidates []*darwinExitWatchMeta
		w.exitSamplesMu.Lock()
		if len(w.pendingExitMeta) > 0 {
			if w.exitWatchMeta == nil {
				w.exitWatchMeta = make(map[int]*darwinExitWatchMeta)
			}
			kept := w.pendingExitMeta[:0]
			for _, pm := range w.pendingExitMeta {
				if pm.admitGen <= coveredAdmitGen {
					pm.proofEligible = false
					w.exitWatchMeta[pm.pid] = pm
					localMeta[pm.pid] = pm
					if drainedClean && pm.regVerifiedClean && !pm.forkedSelf && !pm.parentForkedWhileLive &&
						!pm.parentCreditDisabled &&
						pm.parentPID > 1 && pm.parentStartAbs > 0 && pm.parentAdmitGen > 0 &&
						exitedParentsInCycle[pm.parentPID] == 0 &&
						isParentExitWatchActiveLocked(pm.parentPID, pm.parentStartAbs, pm.parentAdmitGen) {
						admitCandidates = append(admitCandidates, pm)
					} else if pm.sawForkBeforeAdmit || forkedInCycle[pm.parentPID] {
						pm.parentForkedWhileLive = true
					}
				} else {
					kept = append(kept, pm)
				}
			}
			w.pendingExitMeta = kept
		}
		if len(localMeta) > 256 {
			for pid, lm := range localMeta {
				if w.exitWatchMeta[pid] != lm {
					delete(localMeta, pid)
				}
			}
		}
		w.exitSamplesMu.Unlock()

		if len(admitCandidates) > 0 {
			var verified []*darwinExitWatchMeta
			for _, pm := range admitCandidates {
				cRU, cAlive := isDarwinProcessAliveWithStartAbs(pm.pid, pm.startAbs)
				cKids, cKidsComplete := darwinListPIDs(darwinProcPpidOnly, pm.pid)
				pRU, pAlive := isDarwinProcessAliveWithStartAbs(pm.parentPID, pm.parentStartAbs)
				autoReaps, arOK := darwinParentAutoReaps(pm.parentPID)
				okClean := cAlive && cRU.ChildElapsedAbstime == 0 && cKidsComplete && len(cKids) == 0 &&
					pAlive && arOK && !autoReaps &&
					pRU.ChildElapsedAbstime == pm.verifiedParentBaseline &&
					pRU.ChildUserTime == pm.verifiedParentChildUser &&
					pRU.ChildSystemTime == pm.verifiedParentChildSys
				if okClean {
					if hookPtr := w.onBeforeAdmissionChilds.Load(); hookPtr != nil && *hookPtr != nil {
						(*hookPtr)(pm.parentPID, pm.pid)
					}
					okClean = verifyParentAdmissionChildren(pm.parentPID, pm.parentStartAbs, pm.pid)
				}
				if okClean {
					// Re-read the SAME live parent birth AFTER completing child
					// enumeration and live-child checks so an unobserved child
					// reaped between the first rusage read and darwinListPIDs
					// can never enter the registration baseline.
					pRU2, pAlive2 := isDarwinProcessAliveWithStartAbs(pm.parentPID, pm.parentStartAbs)
					autoReaps2, arOK2 := darwinParentAutoReaps(pm.parentPID)
					okClean = pAlive2 && arOK2 && !autoReaps2 &&
						pRU2.ChildElapsedAbstime == pm.verifiedParentBaseline &&
						pRU2.ChildUserTime == pm.verifiedParentChildUser &&
						pRU2.ChildSystemTime == pm.verifiedParentChildSys
				}
				if !okClean {
					if pm.sawForkBeforeAdmit || forkedInCycle[pm.parentPID] {
						w.exitSamplesMu.Lock()
						pm.parentForkedWhileLive = true
						w.exitSamplesMu.Unlock()
					}
					continue
				}
				verified = append(verified, pm)
			}
			if len(verified) > 0 {
				if hookPtr := w.onBeforeAdmissionPostPk.Load(); hookPtr != nil && *hookPtr != nil {
					(*hookPtr)(verified[0].parentPID, verified[0].pid)
				}
				postN, postErr := keventRetryEINTR(exitKQ, nil, peek, &zeroTimeout)
				if postErr != nil {
					return
				}
				if postN == 0 {
					w.exitSamplesMu.Lock()
					for _, pm := range verified {
						if cur := w.exitWatchMeta[pm.pid]; cur == pm &&
							!pm.forkedSelf && !pm.parentForkedWhileLive &&
							isParentExitWatchActiveLocked(pm.parentPID, pm.parentStartAbs, pm.parentAdmitGen) {
							pm.proofEligible = true
						}
					}
					w.exitSamplesMu.Unlock()
				} else {
					postForked := make(map[int]bool, 4)
					postExitedParents := make(map[int]int, 4)
					var postProofs []pendingParentProof
					postNow := time.Now()
					// Consume the first post-verification batch and continue
					// draining up to maxPostPasses full batches, stopping
					// BEFORE fetching another batch when the budget is reached
					// so remaining events stay safely queued in exitKQ (zero
					// dequeued-and-dropped events).
					const maxPostPasses = 16
					postDrainedClean := false
					curN := postN
					for postPass := 0; postPass < maxPostPasses; postPass++ {
						captureFastZombieRusage(peek[:curN], fastRU[:curN], fastRUOK[:curN])
						recordForks(peek[:curN], postForked)
						if postPass == 0 && curN < len(peek) {
							// Batch was non-full (all queued events observed in
							// this peek): promote verified watches whose own pid
							// and parent did not fork and whose parent exitKQ
							// watch remains active before handling exits in this
							// batch.
							w.exitSamplesMu.Lock()
							for _, pm := range verified {
								if cur := w.exitWatchMeta[pm.pid]; cur == pm &&
									!pm.forkedSelf && !pm.parentForkedWhileLive &&
									!postForked[pm.parentPID] && !postForked[pm.pid] &&
									isParentExitWatchActiveLocked(pm.parentPID, pm.parentStartAbs, pm.parentAdmitGen) {
									pm.proofEligible = true
								}
							}
							w.exitSamplesMu.Unlock()
						}
						handleBatchExits(peek[:curN], fastRU[:curN], fastRUOK[:curN], postNow, postForked, postExitedParents, &postProofs)
						if curN < len(peek) {
							postDrainedClean = true
							break
						}
						if postPass+1 >= maxPostPasses {
							// Budget reached after processing the 16th full batch:
							// do NOT call kevent again so subsequent events stay
							// queued in exitKQ for the next loop cycle.
							break
						}
						nextN, nextErr := keventRetryEINTR(exitKQ, nil, peek, &zeroTimeout)
						if nextErr != nil {
							return
						}
						if nextN == 0 || (nextN < len(peek) && !hasAnyProcEvent(peek[:nextN])) {
							postDrainedClean = true
							break
						}
						curN = nextN
					}
					if !postDrainedClean {
						// Events remain queued in exitKQ beyond the 16-pass
						// budget: revoke parent proofs and defer sync-waiter
						// release to the next cycle after the tail drains.
						coveredSyncSeq = 0
						w.exitSamplesMu.Lock()
						disableAllParentCreditLocked()
						w.exitSamplesMu.Unlock()
					} else if len(postProofs) > 0 {
						p2Clean := false
						for range 16 {
							p2n, p2err := keventRetryEINTR(exitKQ, nil, peek, &zeroTimeout)
							if p2err != nil {
								return
							}
							if p2n == 0 || (p2n < len(peek) && !hasAnyProcEvent(peek[:p2n])) {
								p2Clean = true
								break
							}
							captureFastZombieRusage(peek[:p2n], fastRU[:p2n], fastRUOK[:p2n])
							recordForks(peek[:p2n], postForked)
							handleBatchExits(peek[:p2n], fastRU[:p2n], fastRUOK[:p2n], postNow, postForked, postExitedParents, &postProofs)
						}
						if !p2Clean {
							coveredSyncSeq = 0
							w.exitSamplesMu.Lock()
							disableAllParentCreditLocked()
							w.exitSamplesMu.Unlock()
						} else {
							for _, pp := range postProofs {
								if !postForked[pp.parentPID] && postExitedParents[pp.parentPID] == 1 &&
									verifyTrackedSiblingsAlive(pp.parentPID, pp.parentStartAbs, pp.childPID) {
									storeParentProofIfActive(pp, postNow)
								}
							}
						}
					}
				}
			}
		}

		// Step 6: Release covered syncExitSampler waiters and re-trigger wake
		// if any uncovered sync waiters or pending admissions remain queued.
		finishExitSampleCycle(coveredSyncSeq)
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
		if sample.hasProvenParentElapsed {
			pKey := darwinParentWatchKey{
				pid:      sample.provenParentPID,
				startAbs: sample.provenParentStartAbs,
				admitGen: sample.provenParentAdmitGen,
			}
			if w.exitLoopExited ||
				sample.provenParentAdmitGen == 0 ||
				sample.provenParentAdmitGen <= w.exitRevokedAllUpToGen ||
				w.revokedParentProofs[pKey] {
				sample.hasProvenParentElapsed = false
				sample.provenParentPID = 0
				sample.provenParentStartAbs = 0
				sample.provenParentAdmitGen = 0
				sample.provenParentElapsed = 0
			}
		}
	}
	w.exitSamplesMu.Unlock()
	if !ok || (!sample.hasExactChild && !sample.hasProvenParentElapsed) {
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
			prevGen := entry.exitWatchGen
			entry.exitWatchActive = false
			entry.exitParentCreditDisabled = true
			if entry.startAbs > 0 && prevGen > 0 {
				w.stripParentProofsForKeyLocked(darwinParentWatchKey{
					pid:      entry.pid,
					startAbs: entry.startAbs,
					admitGen: prevGen,
				})
			}
			if m := w.exitWatchMeta[entry.pid]; m != nil && (entry.startAbs == 0 || m.startAbs == entry.startAbs) {
				if m.startAbs > 0 && m.admitGen > 0 {
					w.stripParentProofsForKeyLocked(darwinParentWatchKey{
						pid:      m.pid,
						startAbs: m.startAbs,
						admitGen: m.admitGen,
					})
				}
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
				if pm.startAbs > 0 && pm.admitGen > 0 {
					w.stripParentProofsForKeyLocked(darwinParentWatchKey{
						pid:      pm.pid,
						startAbs: pm.startAbs,
						admitGen: pm.admitGen,
					})
				}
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
	// processes, checking EV_ADD success, pinning the parent's own successful
	// exitKQ watch identity/generation, and verifying post-registration
	// liveness and unchanged parent baseline before queueing generation-bound
	// admission. Any failed required secondary EV_ADD (other than ESRCH from a
	// normal fast exit) permanently disables parent-total credit AND latches an
	// observation gap so staged primary reconciliation cannot mask lost coverage.
	exitWatchRegistered := false
	if !w.loopExited && ruOK && ru.ProcStartAbstime > 0 {
		if w.exitKQ < 0 || w.isExitSamplerStopped() {
			wl.guard.markObservationGap("secondary exit watch sampler unavailable")
		} else {
			_, regErr := keventRetryEINTR(w.exitKQ, []unix.Kevent_t{{
				Ident:  uint64(pid),
				Filter: unix.EVFILT_PROC,
				Flags:  unix.EV_ADD | unix.EV_ENABLE | unix.EV_CLEAR,
				Fflags: unix.NOTE_FORK | unix.NOTE_EXIT,
			}}, nil, nil)
			if regErr != nil {
				if !errors.Is(regErr, syscall.ESRCH) {
					wl.guard.markObservationGap("failed to register secondary exit watch: " + regErr.Error())
				}
			} else {
				exitWatchRegistered = true
				var parentStartAbs uint64
				var parentAdmitGen uint64
				var parentBaseline uint64
				var parentChildUser uint64
				var parentChildSys uint64
				var parentEntry *darwinWatchedPID
				regVerifiedClean := false
				if parentPID > 1 {
					if pe := wl.entries[parentPID]; pe != nil && pe.token == parentToken && pe.startAbs > 0 &&
						pe.exitWatchActive && !pe.exitParentCreditDisabled && pe.exitWatchGen > 0 {
						parentEntry = pe
						parentStartAbs = pe.startAbs
						parentAdmitGen = pe.exitWatchGen
						parentBaseline = pe.accountedChildElapsed
						if pe.unmeasuredWatchedExits == 0 && len(pe.pendingExactReaps) == 0 {
							cRU, cAlive := isDarwinProcessAliveWithStartAbs(pid, ru.ProcStartAbstime)
							cKids, cKidsComplete := darwinListPIDs(darwinProcPpidOnly, pid)
							pRU, pAlive := isDarwinProcessAliveWithStartAbs(parentPID, parentStartAbs)
							autoReaps, arOK := darwinParentAutoReaps(parentPID)
							if cAlive && cRU.ChildElapsedAbstime == 0 && cKidsComplete && len(cKids) == 0 &&
								pAlive && arOK && !autoReaps && pRU.ChildElapsedAbstime == parentBaseline {
								parentChildUser = pRU.ChildUserTime
								parentChildSys = pRU.ChildSystemTime
								// Sibling completeness is enforced at post-drain
								// admission (verifyParentAdmissionChildren) once all
								// children discovered in this batch are registered.
								regVerifiedClean = true
							}
						}
					}
				}
				w.exitSamplesMu.Lock()
				if regVerifiedClean && parentEntry != nil {
					parentWatchPresent := false
					pKey := darwinParentWatchKey{pid: parentPID, startAbs: parentStartAbs, admitGen: parentAdmitGen}
					if !w.exitLoopExited && parentAdmitGen > w.exitRevokedAllUpToGen && !w.revokedParentProofs[pKey] {
						if m := w.exitWatchMeta[parentPID]; m != nil && m.startAbs == parentStartAbs && m.admitGen == parentAdmitGen && !m.parentCreditDisabled {
							parentWatchPresent = true
						} else {
							for _, pm := range w.pendingExitMeta {
								if pm.pid == parentPID && pm.startAbs == parentStartAbs && pm.admitGen == parentAdmitGen && !pm.parentCreditDisabled {
									parentWatchPresent = true
									break
								}
							}
						}
					}
					if !parentWatchPresent {
						regVerifiedClean = false
						parentAdmitGen = 0
						parentEntry.exitWatchActive = false
						parentEntry.exitParentCreditDisabled = true
					}
				}
				w.exitAdmitGen++
				gen := w.exitAdmitGen
				entry.exitWatchActive = true
				entry.exitWatchGen = gen
				w.pendingExitMeta = append(w.pendingExitMeta, &darwinExitWatchMeta{
					pid:                     pid,
					startAbs:                ru.ProcStartAbstime,
					parentPID:               parentPID,
					parentStartAbs:          parentStartAbs,
					admitGen:                gen,
					parentAdmitGen:          parentAdmitGen,
					regVerifiedClean:        regVerifiedClean,
					verifiedParentBaseline:  parentBaseline,
					verifiedParentChildUser: parentChildUser,
					verifiedParentChildSys:  parentChildSys,
				})
				w.exitSamplesMu.Unlock()
				_, _ = keventRetryEINTR(w.exitKQ, []unix.Kevent_t{{
					Ident:  darwinExitMetaWakeIdent,
					Filter: unix.EVFILT_USER,
					Fflags: unix.NOTE_TRIGGER,
				}}, nil, nil)
			}
		}
	}
	if !exitWatchRegistered {
		entry.exitWatchActive = false
		entry.exitWatchGen = 0
		entry.exitParentCreditDisabled = true
	}
	wl.watchedTokens[pid] = token
	if info.PID == pid && info.StartToken == token {
		stored := info
		if pid != wl.rootPID && (parentPID <= 1 || parentToken == "") {
			stored.PPID = 0
		}
		wl.watchedInfo[pid] = stored
	}
	wl.entries[pid] = entry
	w.byPID[pid] = entry
	return nil
}

// discoverChildrenLocked walks direct and transitive children of parentPID,
// verifying the current parent birth around each child's PPID observation
// (so a reused numeric parent PID can never supply a child attributed to an
// old parent birth) and inspecting PROC_PIDTBSDINFO and PROC_PID_RUSAGE on
// every newly discovered child.
func (w *darwinKqueueWatcher) discoverChildrenLocked(
	wl *darwinWatchedLaunch,
	parentPID int,
	parentToken string,
) ([]darwinCapturedChild, bool) {
	var out []darwinCapturedChild
	allComplete := true
	var walk func(ppid int, ptok string)
	walk = func(ppid int, ptok string) {
		// Verify that ppid still refers to the exact watched parent birth ptok
		// (alive or zombie) before enumerating by numeric PPID so a reused PID
		// cannot introduce an unrelated process's children.
		pPre, pPreOK := w.inspectBasicProc(ppid, true)
		if !pPreOK || pPre.StartToken != ptok {
			return
		}
		children, complete := darwinListPIDs(darwinProcPpidOnly, ppid)
		if !complete {
			allComplete = false
		}
		for _, childPID := range children {
			if childPID <= 1 {
				continue
			}
			infoZ, okZ := w.inspectBasicProc(childPID, true)
			if !okZ || infoZ.StartToken == "" {
				// Only skip a vanished child if it corresponds to an active
				// unretired watched entry (whose NOTE_EXIT will still undergo
				// full Phase 1-3 rusage accounting). Never exempt a recycled PID.
				if cur := wl.entries[childPID]; cur == nil || cur.exited {
					// Confirm parent birth did not change before charging gap.
					if pCheck, pCheckOK := w.inspectBasicProc(ppid, true); pCheckOK && pCheck.StartToken == ptok {
						wl.guard.markObservationGap("child process exited before event watch attached")
					}
				}
				continue
			}
			if existingTok, seen := wl.watchedTokens[childPID]; seen && existingTok == infoZ.StartToken {
				continue
			}
			if infoZ.PPID != ppid {
				continue
			}
			info, okLive := w.inspectBasicProc(childPID, false)
			if !okLive || info.StartToken != infoZ.StartToken {
				if pCheck, pCheckOK := w.inspectBasicProc(ppid, true); pCheckOK && pCheck.StartToken == ptok {
					wl.guard.markObservationGap("newly discovered child already zombie before watch attached")
				}
				continue
			}
			// Re-verify parent birth -> child PPID -> parent birth so a parent
			// PID reused mid-scan can NEVER be credited with a replacement's child.
			if !w.verifyParentChildEdge(ppid, ptok, childPID, info.StartToken) {
				if pCheck, pCheckOK := w.inspectBasicProc(ppid, true); pCheckOK && pCheck.StartToken == ptok {
					wl.guard.markObservationGap("child process exited or reparented before parent-child edge could be verified")
				}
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
				info:               info,
				parentPID:          ppid,
				parentToken:        ptok,
				verifiedParentEdge: true,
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
		info, ok := w.inspectBasicProc(pid, false)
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
		// Never trust a cached parent token by numeric PPID alone: verify that
		// info.PPID currently holds the exact watched parent birth around this
		// child's PPID observation. Unverified/reparented PGID members remain
		// in out for separately validated cleanup ONLY and never credit any
		// parent's observedChildren or batchFoundByParent.
		verifiedParentPID := 0
		verifiedParentTok := ""
		verifiedEdge := false
		if cachedParentTok := wl.watchedTokens[info.PPID]; cachedParentTok != "" {
			if pEntry := wl.entries[info.PPID]; pEntry != nil && pEntry.token == cachedParentTok {
				if w.verifyParentChildEdge(info.PPID, cachedParentTok, pid, info.StartToken) {
					verifiedParentPID = info.PPID
					verifiedParentTok = cachedParentTok
					verifiedEdge = true
					pEntry.observedChildren++
				}
			}
		}
		out = append(out, darwinCapturedChild{
			info:               info,
			parentPID:          verifiedParentPID,
			parentToken:        verifiedParentTok,
			verifiedParentEdge: verifiedEdge,
		})
		preChildren, preOK := w.discoverChildrenLocked(wl, pid, info.StartToken)
		if !preOK {
			allComplete = false
		}
		out = append(out, preChildren...)
		if err := w.addWatchLocked(wl, pid, info.StartToken, info, verifiedParentPID, verifiedParentTok, ru, ruOK); err != nil {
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

func (w *darwinKqueueWatcher) checkLiveRusageOnBarrier() []*darwinWatchedLaunch {
	w.mu.Lock()
	defer w.mu.Unlock()
	// Every clean non-blocking drain proves earlier queued events have emptied;
	// advance the quarantine epoch and reclaim matured retired udata slots.
	w.cleanDrainEpoch++
	w.reclaimQuarantinedUdataLocked()
	var unexplained []*darwinWatchedLaunch
	for _, wl := range w.launches {
		launchUnexplained := false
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
					launchUnexplained = true
				}
			}
		}
		if launchUnexplained {
			unexplained = append(unexplained, wl)
		}
	}
	return unexplained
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
			if entry.exitParentCreditDisabled || w.isParentProofInvalidated(entry.pid, entry.startAbs, entry.exitWatchGen) {
				// Secondary coverage was lost for this parent: refuse staged
				// unmeasured reconciliation and latch an explicit gap instead.
				entry.stagedPending = false
				entry.stagedElapsed = 0
				entry.stagedReapedExactPIDs = nil
				wl.guard.markObservationGap("secondary exit watch continuity lost before unmeasured reap reconciliation")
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
		// (PID, StartToken) is confirmed live and neither zombie nor in exit1()
		// (both before and after verifying StartToken), NOTE_EXIT cannot belong
		// to this active watch. Never suppress NOTE_EXIT on ESRCH (!bsdOK):
		// ESRCH means the process exited and was reaped between probes.
		if ev.Fflags&unix.NOTE_EXIT != 0 {
			if bsd, bsdOK, _ := darwinQueryProcBSDInfo(pid); bsdOK && bsd.Status != darwinProcZombie && bsd.Flags&darwinProcFlagInExit == 0 {
				if liveInfo, liveOK := inspectDarwinBasicProc(pid, false); liveOK && liveInfo.StartToken == entry.token {
					if bsd2, bsd2OK, _ := darwinQueryProcBSDInfo(pid); bsd2OK && bsd2.Status != darwinProcZombie && bsd2.Flags&darwinProcFlagInExit == 0 {
						ev.Fflags &^= unix.NOTE_EXIT
						if ev.Fflags == 0 && ev.Flags&unix.EV_ERROR == 0 {
							continue
						}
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
	syncedExitSampler := false
	exitRUByMatch := make([]darwinRusageInfoV4, len(matched))
	exitRUOKByMatch := make([]bool, len(matched))
	for i, m := range matched {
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
			s, ok := w.takeExitSample(entry.pid, entry.startAbs)
			if !ok && !syncedExitSampler {
				// Synchronize exitSampleLoop once per batch on ESRCH miss so
				// proof availability does not depend on goroutine scheduling
				// order between w.loop and exitSampleLoop.
				syncedExitSampler = true
				w.syncExitSampler(50 * time.Millisecond)
				s, ok = w.takeExitSample(entry.pid, entry.startAbs)
			}
			if ok {
				exitSample = s
				hasExitSample = true
				if s.hasExactChild {
					ru = s.ru
					ruOK = true
				}
			}
		}
		if ruOK {
			exitRUByMatch[i] = ru
			exitRUOKByMatch[i] = true
		}
		var pEntry *darwinWatchedPID
		if entry.parentPID > 0 {
			if pe := wl.entries[entry.parentPID]; pe != nil && pe.token == entry.parentToken {
				pEntry = pe
			}
		}
		if ruOK {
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
			pEntry.exitWatchActive && !pEntry.exitParentCreditDisabled &&
			pEntry.exitWatchGen > 0 && pEntry.exitWatchGen == exitSample.provenParentAdmitGen &&
			exitingChildrenByParent[pEntry] == 1 &&
			pEntry.pid == exitSample.provenParentPID &&
			pEntry.startAbs == exitSample.provenParentStartAbs &&
			pEntry.unmeasuredWatchedExits == 0 &&
			len(pEntry.pendingExactReaps) == 0 &&
			m.ev.Fflags&unix.NOTE_FORK == 0 {
			// Independent exitSampleLoop proved from a verified post-drain
			// unchanged baseline that no NOTE_FORK occurred on pEntry before
			// sampling provenParentElapsed (and child itself never forked).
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

	// Phase 1b: Verify exiting processes' own ChildElapsedAbstime AFTER all
	// exiting children in this batch have deposited their credits into their
	// parents (kqueue can deliver a parent's NOTE_EXIT ahead of its child's
	// NOTE_EXIT in the same batch when the parent's knote was already active).
	for i, m := range matched {
		if m.ev.Fflags&unix.NOTE_EXIT == 0 || !exitRUOKByMatch[i] {
			continue
		}
		entry := m.entry
		ru := exitRUByMatch[i]
		if entry.unmeasuredWatchedExits == 0 && ru.ChildElapsedAbstime > entry.accountedChildElapsed {
			if !entry.reconcileExactReaps(ru.ChildElapsedAbstime) {
				entry.wl.guard.markObservationGap("watched process reaped unobserved descendant before exit")
			}
		}
	}

	// Reconcile any exact measured child exits already reaped by their parent
	// BEFORE Phase 3a registers newly forked siblings (covering both parents
	// with exiting children in this batch AND forking parents whose earlier
	// zombie exit arrived in a prior batch before being reaped) so newly
	// discovered siblings observe the parent's updated accountedChildElapsed
	// baseline and empty pendingExactReaps.
	reconcileBeforeDiscover := func(pEntry *darwinWatchedPID) {
		if pEntry == nil || pEntry.exited || pEntry.unmeasuredWatchedExits > 0 || len(pEntry.pendingExactReaps) == 0 {
			return
		}
		if pRU, pOK, _ := darwinProcRusage(pEntry.pid); pOK && (pEntry.startAbs == 0 || pRU.ProcStartAbstime == pEntry.startAbs) {
			_ = pEntry.reconcileExactReaps(pRU.ChildElapsedAbstime)
		}
	}
	for pEntry := range exitingChildrenByParent {
		reconcileBeforeDiscover(pEntry)
	}
	for pEntry := range forkedEntries {
		reconcileBeforeDiscover(pEntry)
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
			if ch.verifiedParentEdge {
				if pe := wl.entries[ch.parentPID]; pe != nil && pe.token == ch.parentToken {
					batchFoundByParent[pe]++
				}
			}
		}
	}

	// Phase 3b: Run PGID discovery for exiting entries AFTER direct discovery,
	// crediting ONLY children with a live-verified parent birth edge so
	// unrelated or reused-PID PGID members never satisfy an unobserved fork.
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
			if ch.verifiedParentEdge {
				if pe := wl.entries[ch.parentPID]; pe != nil && pe.token == ch.parentToken {
					batchFoundByParent[pe]++
				}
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
		// Reuse exact zombie rusage captured by Phase 1 / exitSampleLoop when
		// the forking process exited and was reaped before Phase 3c ran.
		if !ruOK && exitRUOKByMatch[i] {
			ru = exitRUByMatch[i]
			ruOK = true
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
				// PGID discoveries from Phase 3b are retained for cleanup/reaping,
				// but only children with verified parent == (entry.pid, entry.token)
				// increment batchFoundByParent[entry]. Ambiguous PPID=1 reparents
				// or unrelated PGID siblings must preserve the observation gap.
				wl.guard.markObservationGap("watched process forked before child could be observed")
			} else if entry.forkEventsHandled > entry.observedChildren {
				// If the forking process died or became a zombie between
				// kevent() returning NOTE_FORK and discoverChildrenLocked
				// running (before its NOTE_EXIT is dequeued), still scan the
				// launch PGID so same-PGID children are pinned for cleanup, but
				// credit ONLY a child whose verified parent is this exact
				// (pid, entry.token) birth. Never mask a missing child with an
				// unrelated PGID sibling or an ambiguous PPID=1 reparent.
				if bsd, bsdOK, _ := darwinQueryProcBSDInfo(pid); !bsdOK || bsd.Status == darwinProcZombie || bsd.Flags&darwinProcFlagInExit != 0 {
					if wl.guard != nil {
						pgidGenByMatch[i] = wl.guard.nextGen.Add(1)
					}
					pgFound, pgComplete := w.discoverPGIDMembersLocked(wl)
					if !pgComplete {
						wl.guard.markObservationGap("incomplete process-group list on exit")
					}
					if len(pgFound) > 0 {
						pgidByMatch[i] = append(pgidByMatch[i], pgFound...)
						for _, ch := range pgFound {
							if ch.verifiedParentEdge && ch.parentPID == pid && ch.parentToken == entry.token {
								batchFoundByParent[entry]++
							}
						}
					}
				}
				if batchFoundByParent[entry] == 0 {
					// Only allow an empty direct scan when a prior batch already
					// captured more direct children than NOTE_FORK events handled
					// (two consecutive forks captured in one scan). Otherwise fail closed.
					wl.guard.markObservationGap("watched process forked before child could be observed")
				}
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
			entry.exitWatchActive = false
			entry.exitParentCreditDisabled = true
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
			budgetExhausted := false
			for pass := 0; ; pass++ {
				w.barrierMu.Lock()
				preDrainSeq := w.barrierSeq
				w.barrierMu.Unlock()
				dn, derr := keventRetryEINTR(kq, nil, drainEvents, &zeroTimeout)
				if derr != nil {
					return
				}
				if dn == 0 {
					w.commitStagedReconciles()
					if sawUser {
						unexplained := w.checkLiveRusageOnBarrier()
						if len(unexplained) > 0 {
							// XNU posts NOTE_EXIT to kq before waking the parent
							// to reap and increment ri_child_elapsed_abstime.
							// Peek kq after sampling rusage: if new events arrived
							// (e.g. a watched child's NOTE_EXIT queued between
							// dn == 0 and darwinProcRusage), drain and recheck
							// before declaring an unobserved reap.
							pn, perr := keventRetryEINTR(kq, nil, drainEvents, &zeroTimeout)
							if perr != nil {
								return
							}
							if pn > 0 {
								drainSawUser, _ := w.handleEvents(drainEvents[:pn])
								if drainSawUser {
									sawUser = true
								}
								if budgetExhausted {
									break
								}
								if pass+1 >= darwinMaxBarrierDrainPasses || !time.Now().Before(drainDeadline) {
									budgetExhausted = true
								}
								continue
							}
							for _, wl := range unexplained {
								wl.guard.markObservationGap("watched process reaped unobserved descendant")
							}
						}
					}
					coveredSeq = preDrainSeq
					drainedCleanly = true
					break
				}
				drainSawUser, _ := w.handleEvents(drainEvents[:dn])
				if drainSawUser {
					sawUser = true
				}
				if budgetExhausted {
					break
				}
				if pass+1 >= darwinMaxBarrierDrainPasses || !time.Now().Before(drainDeadline) {
					// Perform one final non-blocking probe on the next
					// iteration so a single slow handleEvents pass under CPU
					// load does not report a continuous event flood when kq is
					// already empty.
					budgetExhausted = true
				}
			}
			if !drainedCleanly {
				w.cancelAllStagedReconciles()
				if sawUser {
					w.markFloodGapUpTo(batchTargetSeq)
					coveredSeq = batchTargetSeq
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

	// Copy verified watched anchors and each watch's recorded birth token and
	// verified (parentPID, parentToken) edge under w.mu so a parent that exited
	// microseconds after NOTE_FORK still anchors verified chains while any
	// unverified or mismatched link breaks root reachability and never leaks
	// raw historical PPID links into snapshot tree expansion.
	type verifiedWatchEdge struct {
		token       string
		parentPID   int
		parentToken string
	}
	w.mu.Lock()
	anchors := make(map[int]lineageProcessInfo, len(wl.watchedInfo))
	for pid, info := range wl.watchedInfo {
		anchors[pid] = info
	}
	verifiedEdges := make(map[int]verifiedWatchEdge, len(wl.entries))
	for pid, entry := range wl.entries {
		if entry != nil && entry.token != "" {
			verifiedEdges[pid] = verifiedWatchEdge{
				token:       entry.token,
				parentPID:   entry.parentPID,
				parentToken: entry.parentToken,
			}
		}
	}
	w.mu.Unlock()

	pgidsToCheck := make(map[int]bool, len(discovered)+1)
	if wl.pgid > 1 {
		pgidsToCheck[wl.pgid] = true
	}

	// Combine recorded verified edges from watched entries AND directly
	// captured children in this batch (including any whose EV_ADD failed so
	// they are absent from anchors/verifiedEdges). Track every launch-parent
	// PID so all positive PPID links targeting launch parents are validated
	// against the final selected parent and child tokens before expansion.
	recordedVerifiedEdges := make(map[int]verifiedWatchEdge, len(verifiedEdges)+len(discovered))
	launchParentPIDs := make(map[int]bool, len(anchors)+len(verifiedEdges)+len(discovered)+1)
	if wl.rootPID > 1 {
		launchParentPIDs[wl.rootPID] = true
	}
	for pid := range anchors {
		if pid > 1 {
			launchParentPIDs[pid] = true
		}
	}
	for pid, edge := range verifiedEdges {
		if pid > 1 {
			launchParentPIDs[pid] = true
		}
		if edge.token != "" && edge.parentPID > 1 && edge.parentToken != "" {
			recordedVerifiedEdges[pid] = edge
		}
	}
	for _, item := range discovered {
		if item.info.PID > 1 {
			launchParentPIDs[item.info.PID] = true
		}
		if item.verifiedParentEdge && item.info.PID > 1 && item.info.StartToken != "" && item.parentPID > 1 && item.parentToken != "" {
			launchParentPIDs[item.parentPID] = true
			recordedVerifiedEdges[item.info.PID] = verifiedWatchEdge{
				token:       item.info.StartToken,
				parentPID:   item.parentPID,
				parentToken: item.parentToken,
			}
		}
	}
	if w.store != nil {
		for _, entry := range w.store.snapshotEntries() {
			if entry.PID <= 1 {
				continue
			}
			if wl.tags.LaunchID != "" && entry.LaunchID != wl.tags.LaunchID {
				continue
			}
			if wl.tags.OperationID != "" && entry.OperationID != wl.tags.OperationID {
				continue
			}
			launchParentPIDs[entry.PID] = true
		}
	}

	hasRecordedVerifiedEdge := func(pid int, token string) bool {
		if pid == wl.rootPID && token == wl.rootToken {
			return true
		}
		edge, ok := recordedVerifiedEdges[pid]
		return ok && edge.token == token && edge.parentPID > 1 && edge.parentToken != ""
	}
	explicitlyUnverifiedBirths := make(map[string]bool, len(verifiedEdges)+len(discovered))
	for pid, edge := range verifiedEdges {
		if pid > 1 && edge.token != "" && !hasRecordedVerifiedEdge(pid, edge.token) {
			explicitlyUnverifiedBirths[lineageEntryKey(pid, edge.token)] = true
		}
	}
	for pid, anchor := range anchors {
		if pid > 1 && anchor.StartToken != "" && !hasRecordedVerifiedEdge(pid, anchor.StartToken) {
			explicitlyUnverifiedBirths[lineageEntryKey(pid, anchor.StartToken)] = true
		}
	}
	for _, item := range discovered {
		if !item.verifiedParentEdge && item.info.PID > 1 && item.info.StartToken != "" && !hasRecordedVerifiedEdge(item.info.PID, item.info.StartToken) {
			explicitlyUnverifiedBirths[lineageEntryKey(item.info.PID, item.info.StartToken)] = true
		}
	}

	for _, item := range discovered {
		child := item.info
		if existing, exists := byPID[child.PID]; !exists || existing.StartToken != child.StartToken {
			byPID[child.PID] = child
		}
		if child.PGID > 1 {
			pgidsToCheck[child.PGID] = true
		}
	}

	// Include live (or verified historical anchor) parents from this launch's
	// watched chain, checking live kern.proc.pid first so PID reuse is NEVER
	// masked by a cached anchor.
	for pid, anchor := range anchors {
		if live, ok := w.inspectBasicProc(pid, false); ok {
			if _, exists := byPID[pid]; !exists || live.StartToken != anchor.StartToken {
				byPID[pid] = live
			}
		} else if _, exists := byPID[pid]; !exists {
			if !hasRecordedVerifiedEdge(anchor.PID, anchor.StartToken) {
				anchor.PPID = 0
			}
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

	targetInstance := wl.tags.DaemonInstance
	if targetInstance == "" {
		targetInstance = CurrentDaemonInstanceID()
	}
	targetPID := wl.tags.DaemonPID
	if targetPID <= 1 {
		targetPID = selfPID
	}

	// Walk strictly through matching verified (pid, token) -> (parentPID, parentToken)
	// edges all the way to (wl.rootPID, wl.rootToken), rejecting any hop whose
	// final selected process in byPID holds a different birth token.
	reachesVerifiedRoot := func(startPID int, startToken string) bool {
		if startPID <= 1 || startToken == "" {
			return false
		}
		curPID := startPID
		curTok := startToken
		visited := make(map[int]bool, 8)
		for steps := 0; steps < 64 && curPID > 1; steps++ {
			if visited[curPID] {
				return false
			}
			visited[curPID] = true
			if finalInfo, ok := byPID[curPID]; ok && finalInfo.StartToken != curTok {
				return false
			}
			if curPID == wl.rootPID && curTok == wl.rootToken {
				return true
			}
			edge, ok := recordedVerifiedEdges[curPID]
			if !ok || edge.token == "" || edge.token != curTok {
				return false
			}
			if edge.parentPID <= 1 || edge.parentToken == "" {
				return false
			}
			curPID = edge.parentPID
			curTok = edge.parentToken
		}
		return false
	}
	usedVerifiedRootAnchor := false
	for _, item := range discovered {
		if item.verifiedParentEdge && reachesVerifiedRoot(item.parentPID, item.parentToken) {
			usedVerifiedRootAnchor = true
			break
		}
	}

	commitSnapshot := func() {
		enrichedByPID := make(map[int]lineageProcessInfo, len(byPID))
		for pid, info := range byPID {
			p := info
			enrichCandidateProcessPlatform(&p)
			enrichedByPID[pid] = p
		}

		// Seed effectiveLaunchParentPIDs with a superset of every process that
		// lineage_registry_unix.go can independently admit into verifiedTree
		// (root, watched anchors/entries/discoveries, existing launch registry
		// entries, launch-env-tagged processes, legacy OperationID-tagged
		// processes, and eligible exclusive-PGID orphans), then extend
		// deterministically across the completed enrichedByPID parent->children
		// graph before validating positive PPID links.
		effectiveLaunchParentPIDs := make(map[int]bool, len(launchParentPIDs)+len(enrichedByPID))
		for pid := range launchParentPIDs {
			effectiveLaunchParentPIDs[pid] = true
		}
		if w.store != nil {
			for _, entry := range w.store.snapshotEntries() {
				if entry.PID <= 1 {
					continue
				}
				if wl.tags.LaunchID != "" && entry.LaunchID != wl.tags.LaunchID {
					continue
				}
				if wl.tags.OperationID != "" && entry.OperationID != wl.tags.OperationID {
					continue
				}
				effectiveLaunchParentPIDs[entry.PID] = true
			}
		}
		_, rootExists := enrichedByPID[wl.rootPID]
		for pid, p := range enrichedByPID {
			if pid <= 1 {
				continue
			}
			if hasIndependentLaunchEnvProof(p, wl.tags, targetInstance, targetPID) {
				effectiveLaunchParentPIDs[pid] = true
				continue
			}
			if wl.tags.LaunchID == "" && wl.tags.OperationID != "" &&
				p.envKnown() && p.isManaged() && p.envValue(EnvOperationID) == wl.tags.OperationID {
				effectiveLaunchParentPIDs[pid] = true
				continue
			}
			if !rootExists && wl.pgid > 1 && p.PPID == 1 && p.PGID == wl.pgid &&
				p.EnvReadFailed && len(p.Env) == 0 && !p.EnvTagConflict {
				effectiveLaunchParentPIDs[pid] = true
			}
		}

		childrenByPPID := make(map[int][]int, len(enrichedByPID))
		for pid, info := range enrichedByPID {
			if info.PPID > 1 && info.PPID != pid {
				childrenByPPID[info.PPID] = append(childrenByPPID[info.PPID], pid)
			}
		}
		parentQueue := make([]int, 0, len(effectiveLaunchParentPIDs))
		for pid := range effectiveLaunchParentPIDs {
			parentQueue = append(parentQueue, pid)
		}
		for len(parentQueue) > 0 {
			parentPID := parentQueue[0]
			parentQueue = parentQueue[1:]
			for _, childPID := range childrenByPPID[parentPID] {
				if !effectiveLaunchParentPIDs[childPID] {
					effectiveLaunchParentPIDs[childPID] = true
					parentQueue = append(parentQueue, childPID)
				}
			}
		}

		// Validate every positive PPID link targeting a launch parent against the
		// final selected parent and child tokens before snapshot tree expansion.
		// Require either a matching recorded verified edge or (for pure PGID/walk
		// candidates not explicitly unverified) live bracketed verification via
		// verifyParentChildEdge. Unproved links are stripped (PPID = 0) while
		// keeping the entry in snapshot for PGID contamination checks.
		for pid, info := range enrichedByPID {
			if info.PID == wl.rootPID && info.StartToken == wl.rootToken {
				continue
			}
			if info.PPID <= 1 || !effectiveLaunchParentPIDs[info.PPID] {
				continue
			}
			parent, parentOK := enrichedByPID[info.PPID]
			if !parentOK || parent.StartToken == "" {
				info.PPID = 0
				enrichedByPID[pid] = info
				continue
			}
			if edge, ok := recordedVerifiedEdges[info.PID]; ok &&
				edge.token == info.StartToken &&
				edge.parentPID == info.PPID &&
				edge.parentToken == parent.StartToken {
				continue
			}
			if explicitlyUnverifiedBirths[lineageEntryKey(info.PID, info.StartToken)] {
				info.PPID = 0
				enrichedByPID[pid] = info
				continue
			}
			if !w.verifyParentChildEdge(info.PPID, parent.StartToken, info.PID, info.StartToken) {
				info.PPID = 0
				enrichedByPID[pid] = info
			}
		}

		snapshot := make([]lineageProcessInfo, 0, len(enrichedByPID))
		for _, info := range enrichedByPID {
			snapshot = append(snapshot, info)
		}
		wl.lease.mu.Lock()
		rootExited := wl.lease.rootExited
		wl.lease.mu.Unlock()
		if usedVerifiedRootAnchor {
			if rootInfo, ok := enrichedByPID[wl.rootPID]; ok && rootInfo.StartToken == wl.rootToken {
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
	commitSnapshot()

	// Verify every live direct-discovered child was actually pinned in the
	// lineage registry (e.g. a transient mid-execve truncated kern.procargs2
	// read can temporarily fail isPinEligibleChild). Retry enrichment once on
	// miss, and lock an observation gap if any live direct child still cannot
	// be pinned so Run can never return nil with an unpinned watched survivor.
	if len(directDiscovered) > 0 {
		hasUnpinnedLiveDirect := func() bool {
			entries := w.store.snapshotEntries()
			pinned := make(map[lineageTargetKey]bool, len(entries))
			for _, e := range entries {
				if wl.tags.LaunchID != "" && e.LaunchID != wl.tags.LaunchID {
					continue
				}
				if wl.tags.OperationID != "" && e.OperationID != wl.tags.OperationID {
					continue
				}
				pinned[lineageTargetKey{pid: e.PID, startToken: e.StartToken}] = true
			}
			for _, item := range directDiscovered {
				key := lineageTargetKey{pid: item.info.PID, startToken: item.info.StartToken}
				if pinned[key] {
					continue
				}
				if probeProcessIdentity(item.info.PID, item.info.StartToken) != ProbeExited {
					return true
				}
			}
			return false
		}
		if hasUnpinnedLiveDirect() {
			commitSnapshot()
			if hasUnpinnedLiveDirect() {
				wl.guard.markObservationGap("watched direct descendant could not be pinned in lineage registry")
			}
		}
	}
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
