//go:build !windows

package multimodal

import (
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type pipeInodeID struct {
	dev   uint64
	ino   uint64
	valid bool
}

type verifiedSignalOutcome uint8

const (
	signalOutcomeGone verifiedSignalOutcome = iota
	signalOutcomeSent
	signalOutcomeUnconfirmed
	signalOutcomeInconclusive
)

type procPipeReapOps struct {
	procRoot        string
	selfPID         int
	ownUID          uint32
	rootStartTime   uint64
	outPipe         pipeInodeID
	outLink         string
	leasePipe       pipeInodeID
	leaseLink       string
	unconfirmed     map[int]uint64
	now             func() time.Time
	pipesNaturalEOF func(maxWait time.Duration) bool
	pidDirUID       func(pid int, fi os.FileInfo) (uint32, bool)
	readProcDir     func(dir string) ([]os.DirEntry, error)
	readStatFile    func(statPath string) ([]byte, error)
	readFDDir       func(fdDir string) ([]os.DirEntry, error)
	signalKill      func(pid int, startTime uint64, verifyLiveHolder func() bool) verifiedSignalOutcome
}

func (o procPipeReapOps) cloneWithUnconfirmed(src map[int]uint64) procPipeReapOps {
	out := o
	if len(src) == 0 {
		out.unconfirmed = nil
	} else {
		out.unconfirmed = maps.Clone(src)
	}
	return out
}

func (o procPipeReapOps) active() bool {
	return o.procRoot != ""
}

func (o procPipeReapOps) hasPipeSentinel() bool {
	return o.procRoot != "" && (o.outPipe.valid || o.leasePipe.valid)
}

func signalPidfdVerifiedWith(
	pid int,
	sig syscall.Signal,
	verify func() bool,
	openPidfd func(pid int) (int, error),
	sendPidfd func(pidfd int, sig syscall.Signal) error,
	closePidfd func(pidfd int) error,
) verifiedSignalOutcome {
	if pid <= 1 || openPidfd == nil || sendPidfd == nil || closePidfd == nil {
		return signalOutcomeGone
	}
	var pidfd int
	var openErr error
	for {
		pidfd, openErr = openPidfd(pid)
		if errors.Is(openErr, syscall.EINTR) {
			continue
		}
		break
	}
	if openErr != nil {
		if errors.Is(openErr, syscall.ESRCH) {
			return signalOutcomeGone
		}
		// Never fall back to raw numeric syscall.Kill(pid, sig) on ENOSYS,
		// EOPNOTSUPP, EPERM, or any other pidfd_open error (P1-3). Distinguish
		// failed user-space re-verification (inconclusive) from confirmed ESRCH
		// exit so an already-observed writer is never forgotten without exit proof.
		if verify != nil && !verify() {
			return signalOutcomeInconclusive
		}
		return signalOutcomeUnconfirmed
	}
	defer func() { _ = closePidfd(pidfd) }()

	if verify != nil && !verify() {
		return signalOutcomeInconclusive
	}
	for {
		probeErr := sendPidfd(pidfd, 0)
		if errors.Is(probeErr, syscall.EINTR) {
			continue
		}
		if probeErr != nil {
			if errors.Is(probeErr, syscall.ESRCH) {
				return signalOutcomeGone
			}
			return signalOutcomeUnconfirmed
		}
		break
	}
	for {
		sendErr := sendPidfd(pidfd, sig)
		if errors.Is(sendErr, syscall.EINTR) {
			continue
		}
		if sendErr == nil {
			return signalOutcomeSent
		}
		if errors.Is(sendErr, syscall.ESRCH) {
			return signalOutcomeGone
		}
		return signalOutcomeUnconfirmed
	}
}

func parseProcStatInfo(raw string) (state string, ppid int, startTime uint64, ok bool) {
	openIdx := strings.IndexByte(raw, '(')
	closeIdx := strings.LastIndexByte(raw, ')')
	if openIdx < 0 || closeIdx <= openIdx || closeIdx+2 >= len(raw) {
		return "", 0, 0, false
	}
	fields := strings.Fields(raw[closeIdx+2:])
	if len(fields) < 20 || fields[0] == "" || fields[1] == "" || fields[19] == "" {
		return "", 0, 0, false
	}
	parsedPPID, ppidErr := strconv.Atoi(fields[1])
	if ppidErr != nil || parsedPPID < 0 {
		return "", 0, 0, false
	}
	parsedStart, startErr := strconv.ParseUint(fields[19], 10, 64)
	if startErr != nil {
		return "", 0, 0, false
	}
	return fields[0], parsedPPID, parsedStart, true
}

func hasNonCloexecWritableFDInfo(fdinfoPath string) bool {
	raw, err := os.ReadFile(fdinfoPath)
	if err != nil {
		return false
	}
	cloexecBit := platformProcFDCloexecFlag()
	for _, line := range strings.Split(string(raw), "\n") {
		key, val, ok := strings.Cut(line, ":")
		if !ok || strings.TrimSpace(key) != "flags" {
			continue
		}
		flags, parseErr := strconv.ParseUint(strings.TrimSpace(val), 8, 64)
		if parseErr != nil {
			return false
		}
		// Reject O_CLOEXEC descriptors (such as local-daemon's own pipes and any
		// concurrent pre-exec sibling fork inheriting FD_CLOEXEC) and reject
		// O_RDONLY descriptors (accMode == 0).
		return (flags&cloexecBit) == 0 && (flags&0o3) != 0
	}
	return false
}

type procRawCandidate struct {
	uid       uint32
	state     string
	ppid      int
	startTime uint64
	exists    bool
	readable  bool
}

const (
	naturalEOFFastPathMaxWait = 40 * time.Millisecond
	maxPendingOnlyFastPolls   = 4
)

func extractProcDirUID(pid int, fi os.FileInfo, custom func(int, os.FileInfo) (uint32, bool)) (uint32, bool) {
	if custom != nil {
		return custom(pid, fi)
	}
	if fi == nil {
		return 0, false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, false
	}
	return st.Uid, true
}

func reapProcPipeWriteHolders(ops procPipeReapOps, deadline time.Time) procPipeReapReport {
	nowFn := ops.now
	if nowFn == nil {
		nowFn = time.Now
	}
	unconfirmed := make(map[int]uint64, len(ops.unconfirmed))
	maps.Copy(unconfirmed, ops.unconfirmed)
	if ops.procRoot == "" {
		return procPipeReapReport{status: managedReapClean, ops: ops.cloneWithUnconfirmed(nil)}
	}
	if !ops.outPipe.valid && !ops.leasePipe.valid {
		return procPipeReapReport{
			status:      managedReapUnknown,
			liveHolders: len(unconfirmed),
			unconfirmed: max(len(unconfirmed), 1),
			reason:      "no valid output or lease pipe sentinel available for proc scan",
			ops:         ops.cloneWithUnconfirmed(unconfirmed),
		}
	}
	if ops.rootStartTime == 0 {
		return procPipeReapReport{
			status:      managedReapUnknown,
			liveHolders: len(unconfirmed),
			unconfirmed: max(len(unconfirmed), 1),
			reason:      "missing root process start time for proc pipe scan",
			ops:         ops.cloneWithUnconfirmed(unconfirmed),
		}
	}
	if !nowFn().Before(deadline) {
		return procPipeReapReport{
			status:      managedReapTimedOut,
			liveHolders: len(unconfirmed),
			unconfirmed: len(unconfirmed),
			reason:      "proc pipe scan deadline expired before scan",
			ops:         ops.cloneWithUnconfirmed(unconfirmed),
		}
	}

	isRealProc := ops.procRoot == "/proc"
	readProcDir := ops.readProcDir
	if readProcDir == nil {
		readProcDir = os.ReadDir
	}
	readStatFile := ops.readStatFile
	if readStatFile == nil {
		readStatFile = os.ReadFile
	}
	readFDDir := ops.readFDDir
	if readFDDir == nil {
		readFDDir = os.ReadDir
	}

	canShortCircuitNaturalEOF := isRealProc &&
		ops.outPipe.valid &&
		ops.leasePipe.valid &&
		ops.rootStartTime > 0 &&
		ops.pipesNaturalEOF != nil
	checkPipesNaturalEOF := func() bool {
		if !canShortCircuitNaturalEOF {
			return false
		}
		rem := deadline.Sub(nowFn())
		if rem <= 0 {
			return ops.pipesNaturalEOF(0)
		}
		return ops.pipesNaturalEOF(min(naturalEOFFastPathMaxWait, rem/4))
	}
	if len(unconfirmed) == 0 && checkPipesNaturalEOF() {
		return procPipeReapReport{
			status: managedReapClean,
			ops:    ops.cloneWithUnconfirmed(nil),
		}
	}

	fdMatchesWritePipe := func(pidDir, fdName string) bool {
		fdPath := filepath.Join(pidDir, "fd", fdName)
		link, err := os.Readlink(fdPath)
		if err != nil {
			return false
		}
		if isRealProc {
			matchesOut := ops.outPipe.valid && ops.outLink != "" && link == ops.outLink
			matchesLease := ops.leasePipe.valid && ops.leaseLink != "" && link == ops.leaseLink
			if !matchesOut && !matchesLease {
				return false
			}
		}
		lfi, err := os.Lstat(fdPath)
		if err != nil || lfi.Mode()&0o200 == 0 {
			return false
		}
		if !hasNonCloexecWritableFDInfo(filepath.Join(pidDir, "fdinfo", fdName)) {
			return false
		}
		fi, err := os.Stat(fdPath)
		if err != nil {
			return false
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok {
			return false
		}
		dev, ino := statDevIno(st)
		return (ops.outPipe.valid && dev == ops.outPipe.dev && ino == ops.outPipe.ino) ||
			(ops.leasePipe.valid && dev == ops.leasePipe.dev && ino == ops.leasePipe.ino)
	}

	pidHoldsWritePipe := func(pid int) bool {
		if !nowFn().Before(deadline) {
			return false
		}
		pidDir := filepath.Join(ops.procRoot, strconv.Itoa(pid))
		entries, err := readFDDir(filepath.Join(pidDir, "fd"))
		if err != nil {
			return false
		}
		for _, entry := range entries {
			if !nowFn().Before(deadline) {
				return false
			}
			if fdMatchesWritePipe(pidDir, entry.Name()) {
				return true
			}
		}
		return false
	}

	readCandidateRaw := func(pid int) procRawCandidate {
		procDir := filepath.Join(ops.procRoot, strconv.Itoa(pid))
		fi, err := os.Stat(procDir)
		if err != nil {
			return procRawCandidate{exists: !errors.Is(err, os.ErrNotExist)}
		}
		uid, ok := extractProcDirUID(pid, fi, ops.pidDirUID)
		if !ok {
			return procRawCandidate{exists: true}
		}
		if uid != ops.ownUID {
			return procRawCandidate{uid: uid, exists: true}
		}
		statBytes, err := readStatFile(filepath.Join(procDir, "stat"))
		if err != nil {
			if _, stErr := os.Stat(procDir); errors.Is(stErr, os.ErrNotExist) {
				return procRawCandidate{exists: false}
			}
			return procRawCandidate{uid: uid, exists: true}
		}
		stState, ppid, startTicks, parsedOK := parseProcStatInfo(string(statBytes))
		if !parsedOK {
			return procRawCandidate{uid: uid, exists: true}
		}
		return procRawCandidate{
			uid:       uid,
			state:     stState,
			ppid:      ppid,
			startTime: startTicks,
			exists:    true,
			readable:  true,
		}
	}

	inspectCandidate := func(pid int) (state string, startTime uint64, ok bool) {
		if pid <= 1 || pid == ops.selfPID {
			return "", 0, false
		}
		raw := readCandidateRaw(pid)
		if !raw.exists || !raw.readable || raw.uid != ops.ownUID {
			return "", 0, false
		}
		// Post-reap direct children of selfPID are always unrelated daemon
		// siblings because rootPID has already been reaped before this scan runs.
		if raw.ppid == ops.selfPID {
			return "", 0, false
		}
		if ops.rootStartTime == 0 || raw.startTime < ops.rootStartTime {
			return "", 0, false
		}
		return raw.state, raw.startTime, true
	}

	readProcStatOutcome := func(pid int, savedStartTime uint64) (exitedOrReplaced bool, state string, readable bool) {
		if pid <= 1 {
			return true, "", false
		}
		statPath := filepath.Join(ops.procRoot, strconv.Itoa(pid), "stat")
		statBytes, err := readStatFile(statPath)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ESRCH) {
				return true, "", false
			}
			return false, "", false
		}
		stState, _, curStart, parsedOK := parseProcStatInfo(string(statBytes))
		if !parsedOK {
			return false, "", false
		}
		if stState == "X" || stState == "x" || curStart != savedStartTime {
			return true, stState, true
		}
		return false, stState, true
	}

	isConfirmedExitedOrReplaced := func(pid int, savedStartTime uint64) bool {
		exited, _, _ := readProcStatOutcome(pid, savedStartTime)
		return exited
	}

	signalFn := ops.signalKill
	if signalFn == nil {
		signalFn = func(pid int, expectedStart uint64, verifyLiveHolder func() bool) verifiedSignalOutcome {
			return signalPlatformVerifiedPID(pid, syscall.SIGKILL, func() bool {
				stState, curStart, ok := inspectCandidate(pid)
				return ok && stState != "Z" && stState != "X" && curStart == expectedStart && verifyLiveHolder()
			})
		}
	}

	pending := make(map[int]uint64)
	signaledSeen := make(map[int]bool)
	var signaledOrder []int

	type scanPassResult struct {
		readDirErr    error
		timedOut      bool
		killableFound int
	}

	scanAndSignalPass := func() scanPassResult {
		if !nowFn().Before(deadline) {
			return scanPassResult{timedOut: true}
		}
		entries, err := readProcDir(ops.procRoot)
		if err != nil {
			return scanPassResult{readDirErr: err}
		}
		var out scanPassResult
		for _, entry := range entries {
			if !nowFn().Before(deadline) {
				out.timedOut = true
				return out
			}
			if !entry.IsDir() {
				continue
			}
			pid, convErr := strconv.Atoi(entry.Name())
			if convErr != nil || pid <= 1 || pid == ops.selfPID {
				continue
			}
			stState, startTime, ok := inspectCandidate(pid)
			if !ok || stState == "Z" || stState == "X" {
				continue
			}
			if !pidHoldsWritePipe(pid) {
				if !nowFn().Before(deadline) {
					out.timedOut = true
					return out
				}
				continue
			}
			// Record verified writer identity immediately on discovery so an
			// inconclusive recheck (such as vanished fdinfo) never drops the token
			// unless independent stat inspection proves exit or PID replacement.
			delete(pending, pid)
			unconfirmed[pid] = startTime
			if !nowFn().Before(deadline) {
				out.timedOut = true
				return out
			}
			switch signalFn(pid, startTime, func() bool { return pidHoldsWritePipe(pid) }) {
			case signalOutcomeSent:
				out.killableFound++
				delete(unconfirmed, pid)
				pending[pid] = startTime
				if !signaledSeen[pid] {
					signaledSeen[pid] = true
					signaledOrder = append(signaledOrder, pid)
				}
				if !nowFn().Before(deadline) {
					out.timedOut = true
					return out
				}
			case signalOutcomeUnconfirmed, signalOutcomeInconclusive, signalOutcomeGone:
				if !nowFn().Before(deadline) {
					out.timedOut = true
					return out
				}
				if isConfirmedExitedOrReplaced(pid, startTime) {
					delete(unconfirmed, pid)
				}
			}
		}
		return out
	}

	pruneResolvedUnconfirmed := func() (timedOut bool) {
		for pid, tok := range unconfirmed {
			if !nowFn().Before(deadline) {
				return true
			}
			if isConfirmedExitedOrReplaced(pid, tok) {
				delete(unconfirmed, pid)
			}
		}
		return false
	}

	snapshotUnresolved := func() map[int]uint64 {
		merged := make(map[int]uint64, len(unconfirmed)+len(pending))
		maps.Copy(merged, unconfirmed)
		maps.Copy(merged, pending)
		return merged
	}

	timeoutReport := func(reason string) procPipeReapReport {
		merged := snapshotUnresolved()
		return procPipeReapReport{
			status:       managedReapTimedOut,
			signaledPIDs: signaledOrder,
			liveHolders:  len(merged),
			unconfirmed:  len(merged),
			reason:       reason,
			ops:          ops.cloneWithUnconfirmed(merged),
		}
	}

	readErrReport := func(err error) procPipeReapReport {
		merged := snapshotUnresolved()
		return procPipeReapReport{
			status:       managedReapUnknown,
			signaledPIDs: signaledOrder,
			liveHolders:  len(merged),
			unconfirmed:  max(len(merged), 1),
			reason:       fmt.Sprintf("read %s: %v", ops.procRoot, err),
			ops:          ops.cloneWithUnconfirmed(merged),
		}
	}

	pendingFastPolls := 0
	for {
		if len(pending) == 0 || pendingFastPolls >= maxPendingOnlyFastPolls {
			pendingFastPolls = 0
			pass := scanAndSignalPass()
			if pass.readDirErr != nil {
				return readErrReport(pass.readDirErr)
			}
			if pass.timedOut {
				return timeoutReport("proc pipe scan deadline expired mid-pass")
			}
		} else {
			pendingFastPolls++
		}
		if pruneResolvedUnconfirmed() {
			return timeoutReport("proc pipe scan deadline expired while verifying unconfirmed holders")
		}

		for pid, tok := range pending {
			if !nowFn().Before(deadline) {
				return timeoutReport("proc pipe scan deadline expired while checking pending holders")
			}
			exited, stState, readable := readProcStatOutcome(pid, tok)
			if exited {
				delete(pending, pid)
				continue
			}
			if !readable || stState == "Z" || stState == "z" {
				continue
			}
			if !nowFn().Before(deadline) {
				return timeoutReport("proc pipe scan deadline expired before rechecking pending holder")
			}
			if signalFn(pid, tok, func() bool { return pidHoldsWritePipe(pid) }) == signalOutcomeUnconfirmed {
				delete(pending, pid)
				unconfirmed[pid] = tok
			}
		}

		if len(pending) == 0 {
			if len(unconfirmed) == 0 && checkPipesNaturalEOF() {
				return procPipeReapReport{
					status:       managedReapClean,
					signaledPIDs: signaledOrder,
					ops:          ops.cloneWithUnconfirmed(nil),
				}
			}
			confirm := scanAndSignalPass()
			if confirm.readDirErr != nil {
				return readErrReport(confirm.readDirErr)
			}
			if confirm.timedOut {
				return timeoutReport("proc pipe confirmation scan timed out")
			}
			if pruneResolvedUnconfirmed() {
				return timeoutReport("proc pipe unconfirmed recheck timed out")
			}
			if len(pending) == 0 && confirm.killableFound == 0 {
				if len(unconfirmed) > 0 {
					return procPipeReapReport{
						status:       managedReapUnknown,
						signaledPIDs: signaledOrder,
						liveHolders:  len(unconfirmed),
						unconfirmed:  len(unconfirmed),
						reason:       fmt.Sprintf("%d detached pipe holder(s) could not be signaled safely", len(unconfirmed)),
						ops:          ops.cloneWithUnconfirmed(unconfirmed),
					}
				}
				return procPipeReapReport{
					status:       managedReapClean,
					signaledPIDs: signaledOrder,
					ops:          ops.cloneWithUnconfirmed(nil),
				}
			}
		}

		rem := deadline.Sub(nowFn())
		if rem <= 0 {
			return timeoutReport("detached pipe holder reap timed out")
		}
		time.Sleep(min(5*time.Millisecond, rem))
	}
}
