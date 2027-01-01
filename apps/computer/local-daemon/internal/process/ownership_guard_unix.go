//go:build darwin || linux

package process

import (
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"sync"
	"syscall"
)

type groupSignalOps struct {
	selfPID                 int
	snapshot                func() ([]lineageProcessInfo, error)
	snapshotStatus          func() (lineageSnapshotResult, error)
	inspectPID              func(pid int) (lineageProcessInfo, bool)
	probe                   func(pid int, startToken string) ProcessProbeStatus
	registry                func() []TrackedLineageEntry
	snapshotRegistryWith    func(fn func(entries []TrackedLineageEntry))
	activeOps               func() map[string]bool
	isProtectedResident     func(pid int, opID string, ancestorPIDs []int) bool
	liveResidentPIDs        func() []int
	killGroup               func(pgid int, sig syscall.Signal) error
	killPID                 func(pid int, sig syscall.Signal) error
	probeGroup              func(pgid int) error
	signalProc              verifiedProcessSignaler
	signalAtomic            atomicProcessSignaler
	freezeParentsForSIGKILL bool
	guard                   *launchGuardState
}

var (
	groupSignalOpsMu       sync.RWMutex
	groupSignalOpsOverride func() groupSignalOps
)

func defaultGroupSignalOps() groupSignalOps {
	return groupSignalOps{
		selfPID:                 os.Getpid(),
		snapshotStatus:          snapshotLineageProcessesWithStatus,
		inspectPID:              inspectLiveLineageProcess,
		probe:                   probeProcessIdentity,
		snapshotRegistryWith:    snapshotTrackedLineageWithPlatform,
		activeOps:               currentActiveOperationIDs,
		isProtectedResident:     isProtectedByLiveResident,
		liveResidentPIDs:        currentLiveResidentPIDs,
		killGroup:               killProcessGroup,
		probeGroup:              probeProcessGroup,
		signalAtomic:            signalVerifiedLineageProcessAtomic,
		freezeParentsForSIGKILL: true,
	}
}

func activeGroupSignalOpsForPGID(pgid, rootPID int) groupSignalOps {
	groupSignalOpsMu.RLock()
	override := groupSignalOpsOverride
	groupSignalOpsMu.RUnlock()
	if override != nil {
		return override()
	}
	ops := defaultGroupSignalOps()
	ops.snapshotStatus = func() (lineageSnapshotResult, error) {
		return snapshotGroupProcessesWithStatusPlatform(pgid, rootPID)
	}
	return ops
}

func normalizeGroupSignalOps(ops groupSignalOps) groupSignalOps {
	if ops.selfPID <= 0 {
		ops.selfPID = os.Getpid()
	}
	if ops.snapshotStatus == nil && ops.snapshot == nil {
		ops.snapshotStatus = snapshotLineageProcessesWithStatus
	}
	if ops.inspectPID == nil {
		ops.inspectPID = inspectLiveLineageProcess
	}
	if ops.probe == nil {
		ops.probe = probeProcessIdentity
	}
	if ops.snapshotRegistryWith == nil && ops.registry == nil {
		ops.snapshotRegistryWith = snapshotTrackedLineageWithPlatform
	}
	if ops.activeOps == nil {
		ops.activeOps = currentActiveOperationIDs
	}
	if ops.isProtectedResident == nil {
		ops.isProtectedResident = isProtectedByLiveResident
	}
	if ops.liveResidentPIDs == nil {
		ops.liveResidentPIDs = currentLiveResidentPIDs
	}
	if ops.killGroup == nil {
		ops.killGroup = killProcessGroup
	}
	if ops.probeGroup == nil {
		ops.probeGroup = probeProcessGroup
	}
	if ops.signalAtomic == nil && ops.signalProc == nil && ops.killPID == nil {
		ops.signalAtomic = signalVerifiedLineageProcessAtomic
		ops.freezeParentsForSIGKILL = true
	}
	return ops
}

func (ops groupSignalOps) snapshotWithStatus() (lineageSnapshotResult, error) {
	if ops.snapshotStatus != nil {
		return ops.snapshotStatus()
	}
	if ops.snapshot != nil {
		procs, err := ops.snapshot()
		if err != nil {
			return lineageSnapshotResult{incomplete: true}, err
		}
		return lineageSnapshotResult{processes: procs}, nil
	}
	return snapshotLineageProcessesWithStatus()
}

// withRegistryLock executes fn inside the lineageRegistry.mu critical section
// along with live active operations so final ownership checks and non-blocking
// signal delivery share one atomic linearization point with concurrent
// recordBatch writes.
func (ops groupSignalOps) withRegistryLock(fn func(entries []TrackedLineageEntry, activeOps map[string]bool)) {
	activeFn := ops.activeOps
	if activeFn == nil {
		activeFn = currentActiveOperationIDs
	}
	if ops.snapshotRegistryWith != nil {
		ops.snapshotRegistryWith(func(snap []TrackedLineageEntry) {
			fn(snap, activeFn())
		})
		return
	}
	if ops.registry != nil {
		fn(ops.registry(), activeFn())
		return
	}
	snapshotTrackedLineageWithPlatform(func(snap []TrackedLineageEntry) {
		fn(snap, activeFn())
	})
}

func (ops groupSignalOps) snapshotRegistryAndActiveOps() ([]TrackedLineageEntry, map[string]bool) {
	var entries []TrackedLineageEntry
	var active map[string]bool
	ops.withRegistryLock(func(snap []TrackedLineageEntry, liveActive map[string]bool) {
		entries = snap
		active = liveActive
	})
	return entries, active
}

func (ops groupSignalOps) snapshotRegistryEntries() []TrackedLineageEntry {
	if ops.snapshotRegistryWith != nil {
		var entries []TrackedLineageEntry
		ops.snapshotRegistryWith(func(snap []TrackedLineageEntry) {
			entries = snap
		})
		return entries
	}
	if ops.registry != nil {
		return ops.registry()
	}
	return snapshotTrackedLineageEntriesPlatform()
}

func killProcessGroup(pgid int, sig syscall.Signal) error {
	if pgid <= 0 {
		return os.ErrProcessDone
	}
	err := syscall.Kill(-pgid, sig)
	if errors.Is(err, syscall.ESRCH) {
		return nil
	}
	return err
}

func probeProcessGroup(pgid int) error {
	if pgid <= 0 {
		return os.ErrProcessDone
	}
	return syscall.Kill(-pgid, 0)
}

func signalOwnedGroupPlatform(pgid int, sig syscall.Signal, rootPID int, rootStartToken string, tracked bool, tags LineageTags, guard *launchGuardState) error {
	if pgid <= 0 {
		return os.ErrProcessDone
	}
	if sig == 0 {
		return killProcessGroup(pgid, sig)
	}
	ops := activeGroupSignalOpsForPGID(pgid, rootPID)
	ops.guard = guard
	return signalOwnedGroupWith(pgid, sig, rootPID, rootStartToken, tracked, tags, ops)
}

func isOwnedGroupEmptyPlatform(pgid int, rootPID int, rootStartToken string, tracked bool, tags LineageTags, guard *launchGuardState) (bool, error) {
	if pgid <= 0 {
		return false, os.ErrProcessDone
	}
	ops := activeGroupSignalOpsForPGID(pgid, rootPID)
	ops.guard = guard
	return isOwnedGroupEmptyWith(pgid, rootPID, rootStartToken, tracked, tags, ops)
}

func isVerifiedRootProcess(p lineageProcessInfo, rootPID int, rootStartToken string) bool {
	return rootPID > 1 && rootStartToken != "" && p.PID == rootPID && p.StartToken == rootStartToken
}

func excludePIDFromSlice(pids []int, skip int) []int {
	if skip <= 0 || len(pids) == 0 {
		return pids
	}
	var out []int
	for i, pid := range pids {
		if pid != skip {
			if out != nil {
				out = append(out, pid)
			}
			continue
		}
		if out == nil {
			out = make([]int, 0, len(pids)-1)
			out = append(out, pids[:i]...)
		}
	}
	if out == nil {
		return pids
	}
	return out
}

func hasMatchingOwnerRegistryEntry(
	pid int,
	startToken string,
	ownerOpID string,
	ownerLaunchID string,
	targetInstance string,
	targetPID int,
	tracked bool,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
) bool {
	if !tracked || (ownerOpID == "" && ownerLaunchID == "") || pid <= 1 || startToken == "" || len(regIndex) == 0 {
		return false
	}
	for _, entry := range trackedEntriesForTarget(regIndex, pid, startToken) {
		if ownerLaunchID != "" {
			if entry.LaunchID != ownerLaunchID || ownerOpID == "" || entry.OperationID != ownerOpID {
				continue
			}
		} else if ownerOpID != "" && entry.OperationID != ownerOpID {
			continue
		}
		if entry.DaemonPID <= 1 || (targetPID > 1 && entry.DaemonPID != targetPID) {
			continue
		}
		if ownerLaunchID != "" {
			if targetInstance == "" || entry.DaemonInstance != targetInstance {
				continue
			}
		} else if targetInstance != "" && hasDifferentDaemonInstance(entry.DaemonInstance, targetInstance) {
			continue
		}
		return true
	}
	return false
}

func hasProvenOwnerIdentity(
	p lineageProcessInfo,
	rootPID int,
	rootStartToken string,
	ownerOpID string,
	ownerLaunchID string,
	targetInstance string,
	targetPID int,
	tracked bool,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
) bool {
	if p.EnvTagConflict {
		return false
	}
	if isVerifiedRootProcess(p, rootPID, rootStartToken) {
		return true
	}
	if hasMatchingOwnerRegistryEntry(p.PID, p.StartToken, ownerOpID, ownerLaunchID, targetInstance, targetPID, tracked, regIndex) {
		return true
	}
	if tracked && p.envKnown() && p.isManaged() &&
		!processOwnedByDifferentOrMissingDaemon(p, targetInstance, targetPID) {
		if ownerLaunchID != "" {
			// Launch-scoped ownership requires all four non-empty identity fields
			// (LaunchID, OperationID, DaemonInstance, DaemonPID) to match strictly;
			// an empty owner OperationID must never act as a wildcard.
			return ownerOpID != "" &&
				p.envValue(EnvLaunchID) == ownerLaunchID &&
				p.envValue(EnvOperationID) == ownerOpID &&
				targetInstance != "" &&
				p.envValue(EnvDaemonInstance) == targetInstance &&
				targetPID > 1 &&
				p.envValue(EnvDaemonPID) == strconv.Itoa(targetPID)
		}
		if ownerOpID != "" && p.envValue(EnvOperationID) == ownerOpID {
			return (targetInstance == "" || p.envValue(EnvDaemonInstance) == targetInstance) &&
				(targetPID <= 1 || p.envValue(EnvDaemonPID) == strconv.Itoa(targetPID))
		}
	}
	return false
}

func isRootStatusReusedOrUnverified(rootPID int, rootStartToken string, byPID map[int]lineageProcessInfo) (reused, notLiveVerified bool) {
	if rootPID <= 1 {
		return false, true
	}
	rootProc, exists := byPID[rootPID]
	if exists && !isVerifiedRootProcess(rootProc, rootPID, rootStartToken) {
		return true, true
	}
	if rootStartToken == "" || !exists || !isVerifiedRootProcess(rootProc, rootPID, rootStartToken) {
		return false, true
	}
	return false, false
}

func isRootLiveVerifiedInPGID(rootPID, pgid int, rootStartToken string, byPID map[int]lineageProcessInfo) bool {
	if rootPID <= 1 || pgid <= 1 || rootStartToken == "" {
		return false
	}
	rootProc, exists := byPID[rootPID]
	return exists && isVerifiedRootProcess(rootProc, rootPID, rootStartToken) && rootProc.PGID == pgid
}

func isProcessProtectedFromGroupOwner(
	p lineageProcessInfo,
	ancInfos []lineageProcessInfo,
	ancPIDs []int,
	rootPID int,
	rootStartToken string,
	rootReused bool,
	rootNotLiveVerified bool,
	selfPID int,
	selfAncestors map[int]bool,
	ownerOpID string,
	ownerLaunchID string,
	targetInstance string,
	targetPID int,
	tracked bool,
	activeOps map[string]bool,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
	isProtectedResident func(pid int, opID string, ancestorPIDs []int) bool,
) bool {
	if p.PID <= 1 || p.PID == selfPID || selfAncestors[p.PID] || p.isDaemonBinary() || p.EnvTagConflict {
		return true
	}
	// If this process (or any ancestor) holds the launch's rootPID, it MUST
	// match the immutable pinned birth StartToken captured at Start(); missing
	// or mismatched token means rootPID was reused (or exited) and neither
	// rootPID nor any descendant spawned under the reused root may be signaled.
	if rootPID > 1 && p.PID == rootPID && !isVerifiedRootProcess(p, rootPID, rootStartToken) {
		return true
	}
	for _, anc := range ancInfos {
		if rootPID > 1 && anc.PID == rootPID && !isVerifiedRootProcess(anc, rootPID, rootStartToken) {
			return true
		}
	}
	if rootPID > 1 && rootStartToken == "" {
		for _, ancPID := range ancPIDs {
			if ancPID == rootPID {
				return true
			}
		}
	}
	if tracked {
		if hasOtherLaunchEnv(p, ownerLaunchID) || hasOtherRegistryLaunch(p.PID, p.StartToken, ownerLaunchID, regIndex) {
			return true
		}
		if processOwnedByDifferentOrMissingDaemon(p, targetInstance, targetPID) ||
			hasForeignRegistryDaemon(p.PID, p.StartToken, targetInstance, targetPID, regIndex) {
			return true
		}
		for _, anc := range ancInfos {
			if hasOtherLaunchEnv(anc, ownerLaunchID) || hasOtherRegistryLaunch(anc.PID, anc.StartToken, ownerLaunchID, regIndex) {
				return true
			}
			if processOwnedByDifferentOrMissingDaemon(anc, targetInstance, targetPID) ||
				hasForeignRegistryDaemon(anc.PID, anc.StartToken, targetInstance, targetPID, regIndex) {
				return true
			}
		}
	}
	if ownerOpID != "" {
		if isVetoedByOtherOperation(p, ownerOpID, ancInfos, activeOps, regIndex) {
			return true
		}
	} else {
		if hasOtherActiveOpEnv(p, "", activeOps) ||
			hasOtherActiveRegistryOp(p.PID, p.StartToken, "", activeOps, regIndex) {
			return true
		}
		for _, anc := range ancInfos {
			if hasOtherActiveOpEnv(anc, "", activeOps) ||
				hasOtherActiveRegistryOp(anc.PID, anc.StartToken, "", activeOps, regIndex) {
				return true
			}
		}
	}
	// Only the launch's birth-verified root process (StartToken == rootStartToken)
	// may bypass its own resident guard during explicit self-stop. Any OTHER live
	// resident, any reused rootPID with a different StartToken, or any descendant
	// of another live resident in the PGID stays strictly protected.
	if !isVerifiedRootProcess(p, rootPID, rootStartToken) {
		otherAncPIDs := ancPIDs
		for _, anc := range ancInfos {
			if isVerifiedRootProcess(anc, rootPID, rootStartToken) {
				otherAncPIDs = excludePIDFromSlice(ancPIDs, rootPID)
				break
			}
		}
		residentOp := p.envValue(EnvOperationID)
		if residentOp == ownerOpID {
			residentOp = ""
		}
		if isProtectedResident(p.PID, residentOp, otherAncPIDs) {
			return true
		}
		for _, anc := range ancInfos {
			if isVerifiedRootProcess(anc, rootPID, rootStartToken) {
				continue
			}
			if ancOp := anc.envValue(EnvOperationID); ancOp != "" && ancOp != ownerOpID && isProtectedResident(anc.PID, ancOp, nil) {
				return true
			}
		}
	}
	provenOwner := hasProvenOwnerIdentity(p, rootPID, rootStartToken, ownerOpID, ownerLaunchID, targetInstance, targetPID, tracked, regIndex)
	// Launch-scoped group signaling requires positive 4-field launch proof
	// (verified root, valid pinned birth in lineageRegistry, or all 4 matching
	// LINGERX_* launch env fields) for EVERY member of the group — even while
	// the root process is still live — so an unrelated or incomplete-tag
	// process in the same PGID can never receive a whole-group or fallback
	// signal. Legacy operation-only callers (ownerLaunchID == "") retain
	// their existing live-root behavior.
	if tracked && ownerLaunchID != "" && !provenOwner {
		return true
	}
	// Fail closed when environment read failed/truncated: never pretend an
	// unreadable environment is a verified untagged process. Only a pinned
	// birth-verified root or a previously verified (PID, StartToken) registry
	// entry for this owner may bypass unknown-environment protection.
	if !p.envKnown() && !provenOwner {
		return true
	}
	// Fail closed when rootPID was reused (or exited/unverified on a tracked
	// launch/operation): refuse to expand through the process group to unproven
	// members such as children spawned by a reused rootPID. Only previously
	// proven descendants of this launch/operation remain eligible.
	if (rootReused || (tracked && (ownerOpID != "" || ownerLaunchID != "") && rootNotLiveVerified)) && !provenOwner {
		return true
	}
	return false
}

func inspectOwnedPIDContext(
	pid int,
	startToken string,
	rootPID int,
	rootStartToken string,
	ops groupSignalOps,
) (live lineageProcessInfo, selfAncestors map[int]bool, liveAncInfos []lineageProcessInfo, liveAncPIDs []int, liveRootReused bool, liveRootNotVerified bool, ok bool) {
	live, liveOK := ops.inspectPID(pid)
	if !liveProcessMatchesKillableIdentity(live, liveOK, pid, startToken) {
		return lineageProcessInfo{}, nil, nil, nil, false, false, false
	}
	if live.PID <= 1 || live.PID == ops.selfPID {
		return lineageProcessInfo{}, nil, nil, nil, false, false, false
	}
	if rootPID > 1 && live.PID == rootPID && !isVerifiedRootProcess(live, rootPID, rootStartToken) {
		return lineageProcessInfo{}, nil, nil, nil, false, false, false
	}
	selfAncestors = walkLiveSelfAncestors(ops.selfPID, ops.inspectPID)
	if selfAncestors[live.PID] {
		return lineageProcessInfo{}, nil, nil, nil, false, false, false
	}
	liveAncInfos, liveAncPIDs = walkLiveLineageAncestors(live, ops.inspectPID)
	if rootPID > 1 {
		var rootProc lineageProcessInfo
		var rootExists bool
		if live.PID == rootPID {
			rootProc, rootExists = live, true
		} else {
			rootProc, rootExists = ops.inspectPID(rootPID)
		}
		if rootExists && !isVerifiedRootProcess(rootProc, rootPID, rootStartToken) {
			liveRootReused = true
			liveRootNotVerified = true
		} else if rootStartToken == "" || !rootExists || !isVerifiedRootProcess(rootProc, rootPID, rootStartToken) {
			liveRootNotVerified = true
		}
	}
	return live, selfAncestors, liveAncInfos, liveAncPIDs, liveRootReused, liveRootNotVerified, true
}

func makeOwnedPIDRevalidator(
	pid int,
	startToken string,
	rootPID int,
	rootStartToken string,
	ownerOpID string,
	ownerLaunchID string,
	targetInstance string,
	targetPID int,
	tracked bool,
	ops groupSignalOps,
) func() bool {
	return func() bool {
		live, selfAncestors, liveAncInfos, liveAncPIDs, liveRootReused, liveRootNotVerified, ok := inspectOwnedPIDContext(pid, startToken, rootPID, rootStartToken, ops)
		if !ok {
			return false
		}
		// Read registry and live activeOps atomically inside lineageRegistry.mu
		// so another operation cannot activate and claim this PID between reads.
		freshReg, freshActive := ops.snapshotRegistryAndActiveOps()
		freshRegIndex := indexRegistryEntriesByIdentity(freshReg)
		return !isProcessProtectedFromGroupOwner(
			live,
			liveAncInfos,
			liveAncPIDs,
			rootPID,
			rootStartToken,
			liveRootReused,
			liveRootNotVerified,
			ops.selfPID,
			selfAncestors,
			ownerOpID,
			ownerLaunchID,
			targetInstance,
			targetPID,
			tracked,
			freshActive,
			freshRegIndex,
			ops.isProtectedResident,
		)
	}
}

func signalOwnedPID(
	pid int,
	startToken string,
	sig syscall.Signal,
	rootPID int,
	rootStartToken string,
	ownerOpID string,
	ownerLaunchID string,
	targetInstance string,
	targetPID int,
	tracked bool,
	ops groupSignalOps,
) (bool, error) {
	if ops.signalProc != nil {
		revalidate := makeOwnedPIDRevalidator(pid, startToken, rootPID, rootStartToken, ownerOpID, ownerLaunchID, targetInstance, targetPID, tracked, ops)
		return ops.signalProc(pid, startToken, sig, revalidate), nil
	}
	runCritical := func(send func() error) (bool, error) {
		// Perform all slow OS inspection outside lineageRegistry.mu (while
		// pidfd pins the process on Linux), then execute final registry +
		// activeOps + resident checks AND the non-blocking signal syscall
		// inside the exact same lineageRegistry.mu critical section.
		live, selfAncestors, liveAncInfos, liveAncPIDs, liveRootReused, liveRootNotVerified, ok := inspectOwnedPIDContext(pid, startToken, rootPID, rootStartToken, ops)
		if !ok {
			return false, nil
		}
		var snapshotWith func(func([]TrackedLineageEntry))
		switch {
		case ops.snapshotRegistryWith != nil:
			snapshotWith = ops.snapshotRegistryWith
		case ops.registry != nil:
			regFn := ops.registry
			snapshotWith = func(fn func([]TrackedLineageEntry)) { fn(regFn()) }
		default:
			snapshotWith = snapshotTrackedLineageWithPlatform
		}
		return ExecuteAtomicVerifiedSignalWith(
			snapshotWith,
			ops.activeOps,
			func(freshReg []TrackedLineageEntry, freshActive map[string]bool) bool {
				freshRegIndex := indexRegistryEntriesByIdentity(freshReg)
				return !isProcessProtectedFromGroupOwner(
					live,
					liveAncInfos,
					liveAncPIDs,
					rootPID,
					rootStartToken,
					liveRootReused,
					liveRootNotVerified,
					ops.selfPID,
					selfAncestors,
					ownerOpID,
					ownerLaunchID,
					targetInstance,
					targetPID,
					tracked,
					freshActive,
					freshRegIndex,
					ops.isProtectedResident,
				)
			},
			send,
		)
	}
	if ops.killPID != nil {
		return runCritical(func() error {
			return ops.killPID(pid, sig)
		})
	}
	signalAtomic := ops.signalAtomic
	if signalAtomic == nil {
		signalAtomic = signalVerifiedLineageProcessAtomic
	}
	return signalAtomic(pid, startToken, sig, runCritical)
}

type pgidMemberSnapshot struct {
	proc     lineageProcessInfo
	ancInfos []lineageProcessInfo
	ancPIDs  []int
}

func resumeStoppedOwnedPID(pid int, startToken string, ops groupSignalOps) error {
	if pid <= 1 || startToken == "" {
		return nil
	}
	// If the exact stopped birth has already exited or been replaced by a
	// different process birth, no SIGCONT recovery is needed.
	live, liveOK := ops.inspectPID(pid)
	if !liveOK {
		if ops.probe(pid, startToken) == ProbeExited {
			return nil
		}
	} else if live.StartToken != startToken {
		return nil
	}

	if ops.signalProc != nil {
		resumed := ops.signalProc(pid, startToken, syscall.SIGCONT, func() bool {
			cur, ok := ops.inspectPID(pid)
			return ok && cur.StartToken == startToken
		})
		if resumed || ops.probe(pid, startToken) == ProbeExited {
			return nil
		}
		if cur, ok := ops.inspectPID(pid); ok && cur.StartToken != startToken {
			return nil
		}
		return fmt.Errorf("%w: pid %d", errStoppedProcessResumeFailed, pid)
	}
	if ops.killPID != nil {
		cur, ok := ops.inspectPID(pid)
		if !ok {
			if ops.probe(pid, startToken) == ProbeExited {
				return nil
			}
			return fmt.Errorf("%w: pid %d", errStoppedProcessResumeFailed, pid)
		}
		if cur.StartToken != startToken {
			return nil
		}
		if err := ops.killPID(pid, syscall.SIGCONT); err != nil && !errors.Is(err, syscall.ESRCH) {
			return fmt.Errorf("%w: pid %d: %w", errStoppedProcessResumeFailed, pid, err)
		}
		return nil
	}
	signalAtomic := ops.signalAtomic
	if signalAtomic == nil {
		signalAtomic = signalVerifiedLineageProcessAtomic
	}
	sent, sendErr := signalAtomic(pid, startToken, syscall.SIGCONT, func(send func() error) (bool, error) {
		cur, ok := ops.inspectPID(pid)
		if !ok || cur.StartToken != startToken {
			return false, nil
		}
		return true, send()
	})
	if (sent && sendErr == nil) || errors.Is(sendErr, syscall.ESRCH) || errors.Is(sendErr, os.ErrProcessDone) || ops.probe(pid, startToken) == ProbeExited {
		return nil
	}
	if cur, ok := ops.inspectPID(pid); ok && cur.StartToken != startToken {
		return nil
	}
	if sent && sendErr != nil {
		return fmt.Errorf("%w: pid %d: %w", errStoppedProcessResumeFailed, pid, sendErr)
	}
	return fmt.Errorf("%w: pid %d", errStoppedProcessResumeFailed, pid)
}

func signalOwnedGroupWith(
	pgid int,
	sig syscall.Signal,
	rootPID int,
	rootStartToken string,
	tracked bool,
	tags LineageTags,
	ops groupSignalOps,
) (retErr error) {
	ops = normalizeGroupSignalOps(ops)
	targetInstance := tags.DaemonInstance
	if targetInstance == "" {
		targetInstance = CurrentDaemonInstanceID()
	}
	targetPID := tags.DaemonPID
	if targetPID <= 1 {
		targetPID = ops.selfPID
	}
	ownerOpID := tags.OperationID
	ownerLaunchID := tags.LaunchID

	snapResult, err := ops.snapshotWithStatus()
	if err != nil {
		// Enumeration failed: cannot prove pgid exclusivity, so NEVER send a
		// whole-group -pgid signal. Fall back to ordered, verified per-PID
		// signaling with parent-freeze safety checks for SIGKILL.
		return signalUnverifiedGroupPerPID(pgid, sig, rootPID, rootStartToken, ownerOpID, ownerLaunchID, targetInstance, targetPID, tracked, ops)
	}
	snapshot := snapResult.processes

	byPID := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPID[p.PID] = p
	}
	selfAncestors := buildAncestors(ops.selfPID, byPID)
	rootReused, rootNotLiveVerified := isRootStatusReusedOrUnverified(rootPID, rootStartToken, byPID)
	if rootReused && ops.guard != nil {
		invalidateLaunchGuardPlatform(ops.guard)
	}
	rootLiveVerifiedInPGID := isRootLiveVerifiedInPGID(rootPID, pgid, rootStartToken, byPID)

	// Read lineage registry and live activeOps atomically inside lineageRegistry.mu
	// for the pre-check phase. Slow OS probes stay outside the mutex.
	regEntries, activeOps := ops.snapshotRegistryAndActiveOps()
	regIndex := indexRegistryEntriesByIdentity(regEntries)

	// Fail closed: whole-group -pgid signaling requires ALL preconditions:
	//  - complete process-table snapshot (!incomplete)
	//  - pgid is not self/daemon PGID
	//  - launch root has NOT exited, pinned rootStartToken is non-empty, and
	//    rootPID is present in the snapshot with matching StartToken & PGID == pgid
	//  - len(pgidMembers) > 0 and every member has readable env (EnvReadFailed==false)
	//    and passes ownership/resident/other-operation verification.
	hasProtected := snapResult.incomplete ||
		pgid == ops.selfPID ||
		pgid == syscall.Getpgrp() ||
		rootReused ||
		rootNotLiveVerified ||
		!rootLiveVerifiedInPGID
	var pgidMembers []pgidMemberSnapshot
	var eligible []lineageProcessInfo
	for _, p := range snapshot {
		if p.PGID != pgid {
			continue
		}
		ancInfos := collectAncestorInfos(p.PID, byPID)
		if !p.envKnown() && !hasProvenOwnerIdentity(p, rootPID, rootStartToken, ownerOpID, ownerLaunchID, targetInstance, targetPID, tracked, regIndex) {
			if live, ok := ops.inspectPID(p.PID); ok && live.StartToken == p.StartToken && live.envKnown() {
				p = live
				byPID[p.PID] = live
				ancInfos = collectAncestorInfos(p.PID, byPID)
			}
		}
		ancPIDs := collectAncestorsSlice(p.PID, byPID)
		pgidMembers = append(pgidMembers, pgidMemberSnapshot{
			proc:     p,
			ancInfos: ancInfos,
			ancPIDs:  ancPIDs,
		})
		if isProcessProtectedFromGroupOwner(
			p,
			ancInfos,
			ancPIDs,
			rootPID,
			rootStartToken,
			rootReused,
			rootNotLiveVerified,
			ops.selfPID,
			selfAncestors,
			ownerOpID,
			ownerLaunchID,
			targetInstance,
			targetPID,
			tracked,
			activeOps,
			regIndex,
			ops.isProtectedResident,
		) {
			hasProtected = true
			continue
		}
		if !p.envKnown() {
			hasProtected = true
		}
		eligible = append(eligible, p)
	}
	if len(pgidMembers) == 0 {
		hasProtected = true
	}

	// Guard against a single-scan miss of an active sibling op registered in pgid.
	// Fail closed: if an active sibling entry is missing from snapshot and
	// inspectPID fails, ONLY an explicit ProbeExited proves it is not in pgid.
	confirmedNotInPGID := make(map[lineageTargetKey]bool)
	if !hasProtected && len(activeOps) > 0 {
		for _, entry := range regEntries {
			if entry.OperationID == "" || entry.OperationID == ownerOpID || !activeOps[entry.OperationID] {
				continue
			}
			key := lineageTargetKey{pid: entry.PID, startToken: entry.StartToken}
			if p, seen := byPID[entry.PID]; seen {
				if (p.StartToken == "" || p.StartToken == entry.StartToken) && p.PGID == pgid {
					hasProtected = true
					break
				}
				confirmedNotInPGID[key] = true
				continue
			}
			if live, ok := ops.inspectPID(entry.PID); ok {
				if (live.StartToken == "" || live.StartToken == entry.StartToken) && live.PGID == pgid {
					hasProtected = true
					break
				}
				confirmedNotInPGID[key] = true
				continue
			}
			if ops.probe(entry.PID, entry.StartToken) != ProbeExited {
				hasProtected = true
				break
			}
			confirmedNotInPGID[key] = true
		}
	}

	// Guard against a single-scan miss of any live provider resident process.
	confirmedResidentNotInPGID := make(map[int]bool)
	if !hasProtected && ops.liveResidentPIDs != nil {
		for _, resPID := range ops.liveResidentPIDs() {
			if resPID <= 1 {
				continue
			}
			if _, seen := byPID[resPID]; seen {
				continue
			}
			live, ok := ops.inspectPID(resPID)
			if !ok {
				hasProtected = true
				break
			}
			if isVerifiedRootProcess(live, rootPID, rootStartToken) {
				confirmedResidentNotInPGID[resPID] = true
				continue
			}
			if live.PGID == pgid {
				hasProtected = true
				break
			}
			confirmedResidentNotInPGID[resPID] = true
		}
	}

	// Atomic critical section for whole-group -pgid delivery: re-verify live
	// lineage registry entries + live active operations AND execute the
	// non-blocking killGroup(-pgid, sig) under the SAME lineageRegistry.mu hold
	// so no concurrent operation B can activate and claim a PGID member between
	// verification and signal delivery.
	if !hasProtected {
		var groupKillErr error
		groupKillSent := false
		ops.withRegistryLock(func(freshReg []TrackedLineageEntry, freshActive map[string]bool) {
			freshRegIndex := indexRegistryEntriesByIdentity(freshReg)
			finalProtected := !rootLiveVerifiedInPGID || len(pgidMembers) == 0
			for _, m := range pgidMembers {
				if !m.proc.envKnown() || isProcessProtectedFromGroupOwner(
					m.proc,
					m.ancInfos,
					m.ancPIDs,
					rootPID,
					rootStartToken,
					rootReused,
					rootNotLiveVerified,
					ops.selfPID,
					selfAncestors,
					ownerOpID,
					ownerLaunchID,
					targetInstance,
					targetPID,
					tracked,
					freshActive,
					freshRegIndex,
					ops.isProtectedResident,
				) {
					finalProtected = true
					break
				}
			}
			if !finalProtected && len(freshActive) > 0 {
				for _, entry := range freshReg {
					if entry.OperationID == "" || entry.OperationID == ownerOpID || !freshActive[entry.OperationID] {
						continue
					}
					if p, seen := byPID[entry.PID]; seen {
						if (p.StartToken == "" || p.StartToken == entry.StartToken) && p.PGID == pgid {
							finalProtected = true
							break
						}
						continue
					}
					key := lineageTargetKey{pid: entry.PID, startToken: entry.StartToken}
					if !confirmedNotInPGID[key] {
						// A new active sibling op entry appeared after our pre-lock scan.
						finalProtected = true
						break
					}
				}
			}
			if !finalProtected && ops.liveResidentPIDs != nil {
				for _, resPID := range ops.liveResidentPIDs() {
					if resPID <= 1 {
						continue
					}
					if _, seen := byPID[resPID]; seen {
						continue
					}
					if !confirmedResidentNotInPGID[resPID] {
						// A new live resident appeared after our pre-lock scan.
						finalProtected = true
						break
					}
				}
			}
			if !finalProtected {
				groupKillErr = ops.killGroup(pgid, sig)
				groupKillSent = true
			}
		})
		if groupKillSent {
			return groupKillErr
		}
	}

	// Shared or unverified PGID: strictly forbid -pgid group signaling and
	// deliver signals per-PID leaves-first (bottom-up, with rootPID strictly
	// last) with atomic pre-signal revalidation + parent freeze on SIGKILL.
	// On an incomplete snapshot (even with err == nil), complete missing
	// ancestor edges via inspectPID and refuse leaf SIGKILL if any live
	// same-group parent cannot be verified and frozen first.
	if snapResult.incomplete && sig == syscall.SIGKILL && ops.freezeParentsForSIGKILL {
		if completeAndVerifyParentTreeForSIGKILL(pgid, rootPID, eligible, byPID, ops) {
			return fmt.Errorf("%w: %w (unverifiable parent tree on incomplete snapshot)", ErrCleanupUnconfirmed, errParentFreezeFailed)
		}
	}
	return deliverPerPIDOrderedSignals(
		eligible,
		byPID,
		sig,
		rootPID,
		rootStartToken,
		ownerOpID,
		ownerLaunchID,
		targetInstance,
		targetPID,
		tracked,
		ops,
	)
}

// deliverPerPIDOrderedSignals delivers sig per-PID leaves-first (rootPID last)
// with atomic pre-signal revalidation. For SIGKILL with freezeParentsForSIGKILL
// enabled on a multi-process tree, it freezes actual parent nodes (derived from
// verified parent->child edges in byPID, never depth heuristics) top-down with
// SIGSTOP before killing leaves. If stopping a live or uncertain parent fails,
// it aborts before killing children and returns an explicit unconfirmed error;
// deferred SIGCONT rollback resumes any earlier stopped parent that did not
// receive confirmed SIGKILL and is not proven exited, surfacing any resume failure.
func deliverPerPIDOrderedSignals(
	eligible []lineageProcessInfo,
	byPID map[int]lineageProcessInfo,
	sig syscall.Signal,
	rootPID int,
	rootStartToken string,
	ownerOpID string,
	ownerLaunchID string,
	targetInstance string,
	targetPID int,
	tracked bool,
	ops groupSignalOps,
) (retErr error) {
	if len(eligible) == 0 {
		return nil
	}
	var depths map[int]int
	var isParent map[int]bool
	if len(eligible) > 1 {
		depths = make(map[int]int, len(eligible))
		eligibleSet := make(map[int]bool, len(eligible))
		for _, p := range eligible {
			eligibleSet[p.PID] = true
		}
		isParent = make(map[int]bool, len(eligible))
		for _, p := range eligible {
			ancInfos := collectAncestorInfos(p.PID, byPID)
			depths[p.PID] = len(ancInfos)
			// Mark actual parent nodes strictly from verified parent->child
			// edges in byPID so shallow leaves in asymmetric trees are never
			// mistaken for parents.
			for _, anc := range ancInfos {
				if anc.PID != p.PID && eligibleSet[anc.PID] {
					isParent[anc.PID] = true
				}
			}
		}
		slices.SortStableFunc(eligible, func(a, b lineageProcessInfo) int {
			if a.PID == rootPID && b.PID != rootPID {
				return 1
			}
			if b.PID == rootPID && a.PID != rootPID {
				return -1
			}
			if depths[a.PID] != depths[b.PID] {
				return depths[b.PID] - depths[a.PID]
			}
			return b.PID - a.PID
		})
	}
	var stoppedParents []lineageProcessInfo
	killed := make(map[int]bool, len(eligible))
	defer func() {
		if len(stoppedParents) == 0 {
			return
		}
		var resumeErrs []error
		for _, p := range stoppedParents {
			if killed[p.PID] {
				continue
			}
			if err := resumeStoppedOwnedPID(p.PID, p.StartToken, ops); err != nil {
				resumeErrs = append(resumeErrs, err)
			}
		}
		if len(resumeErrs) > 0 {
			retErr = errors.Join(retErr, errors.Join(resumeErrs...))
		}
	}()
	if sig == syscall.SIGKILL && len(eligible) > 1 && ops.freezeParentsForSIGKILL {
		for i := len(eligible) - 1; i >= 0; i-- {
			p := eligible[i]
			if p.StartToken == "" || !isParent[p.PID] {
				continue
			}
			sent, sendErr := signalOwnedPID(p.PID, p.StartToken, syscall.SIGSTOP, rootPID, rootStartToken, ownerOpID, ownerLaunchID, targetInstance, targetPID, tracked, ops)
			if sent && sendErr == nil {
				stoppedParents = append(stoppedParents, p)
				continue
			}
			// Stopping parent failed: distinguish a confirmed-exited birth
			// (which cannot wake and spawn replacements) from a live or
			// uncertain parent. Never kill children under a live/uncertain
			// unfrozen parent; abort so deferred rollback resumes earlier stops.
			parentExited := false
			if cur, curOK := ops.inspectPID(p.PID); curOK {
				if cur.StartToken != p.StartToken {
					parentExited = true
				}
			} else if ops.probe(p.PID, p.StartToken) == ProbeExited {
				parentExited = true
			}
			if !parentExited {
				if sent && sendErr != nil && !errors.Is(sendErr, syscall.ESRCH) && !errors.Is(sendErr, os.ErrProcessDone) {
					return fmt.Errorf("%w: %w (pid %d): %w", ErrCleanupUnconfirmed, errParentFreezeFailed, p.PID, sendErr)
				}
				return fmt.Errorf("%w: %w (pid %d)", ErrCleanupUnconfirmed, errParentFreezeFailed, p.PID)
			}
		}
	}
	for _, p := range eligible {
		if p.StartToken == "" {
			continue
		}
		sent, sendErr := signalOwnedPID(p.PID, p.StartToken, sig, rootPID, rootStartToken, ownerOpID, ownerLaunchID, targetInstance, targetPID, tracked, ops)
		if sent && sendErr == nil {
			killed[p.PID] = true
			continue
		}
		realSendErr := sent && sendErr != nil && !errors.Is(sendErr, syscall.ESRCH) && !errors.Is(sendErr, os.ErrProcessDone)
		if sig == syscall.SIGTERM {
			if realSendErr {
				retErr = errors.Join(retErr, sendErr)
			}
			continue
		}
		if sig == syscall.SIGKILL && isVerifiedRootProcess(p, rootPID, rootStartToken) {
			rootExited := false
			if cur, curOK := ops.inspectPID(p.PID); curOK {
				if cur.StartToken != p.StartToken {
					rootExited = true
				}
			} else if ops.probe(p.PID, p.StartToken) == ProbeExited {
				rootExited = true
			}
			if !rootExited {
				if realSendErr {
					retErr = errors.Join(retErr, fmt.Errorf("%w: %w (pid %d): %w", ErrCleanupUnconfirmed, errSignalDeliveryFailed, p.PID, sendErr))
				} else {
					retErr = errors.Join(retErr, fmt.Errorf("%w: %w (pid %d)", ErrCleanupUnconfirmed, errSignalDeliveryFailed, p.PID))
				}
			}
		} else if realSendErr {
			retErr = errors.Join(retErr, sendErr)
		}
	}
	return retErr
}

// completeAndVerifyParentTreeForSIGKILL completes missing ancestor chains for
// eligible targets via ops.inspectPID so deliverPerPIDOrderedSignals sees real
// parent->child edges even when the initial snapshot was incomplete or failed.
// It returns true if a live same-group parent is missing from eligible (and
// therefore would remain unfrozen) or cannot be inspected above a non-root
// descendant.
func completeAndVerifyParentTreeForSIGKILL(
	pgid int,
	rootPID int,
	eligible []lineageProcessInfo,
	byPID map[int]lineageProcessInfo,
	ops groupSignalOps,
) bool {
	eligibleSet := make(map[int]bool, len(eligible))
	for _, p := range eligible {
		eligibleSet[p.PID] = true
	}
	unverifiedTree := false
	for _, p := range eligible {
		seen := make(map[int]bool, 8)
		cur := p
		for steps := 0; steps < 128; steps++ {
			if cur.PPID <= 1 || cur.PPID == cur.PID || seen[cur.PPID] {
				break
			}
			seen[cur.PPID] = true
			anc, exists := byPID[cur.PPID]
			if !exists {
				inspected, ok := ops.inspectPID(cur.PPID)
				if !ok {
					// Cannot verify whether a live unfrozen parent exists in
					// this PGID above non-root candidate p.
					if p.PID != rootPID {
						unverifiedTree = true
					}
					break
				}
				anc = inspected
				byPID[anc.PID] = anc
			}
			if anc.PGID == pgid && !eligibleSet[anc.PID] {
				// Found a live parent in this PGID that is NOT in our
				// freezeable eligible set: killing p would wake anc unfrozen.
				unverifiedTree = true
			}
			cur = anc
		}
	}
	return unverifiedTree
}

func signalUnverifiedGroupPerPID(
	pgid int,
	sig syscall.Signal,
	rootPID int,
	rootStartToken string,
	ownerOpID string,
	ownerLaunchID string,
	targetInstance string,
	targetPID int,
	tracked bool,
	ops groupSignalOps,
) error {
	// Every fallback candidate MUST carry an immutable pinned StartToken.
	// Never read a fresh OS StartToken for rootPID or pgid as proof of identity.
	candidates := make(map[int]string)
	if rootPID > 1 && rootStartToken != "" {
		candidates[rootPID] = rootStartToken
	}
	if tracked && (ownerOpID != "" || ownerLaunchID != "") {
		for _, entry := range ops.snapshotRegistryEntries() {
			if entry.PID <= 1 || entry.StartToken == "" {
				continue
			}
			if ownerLaunchID != "" {
				if entry.LaunchID != ownerLaunchID || ownerOpID == "" || entry.OperationID != ownerOpID {
					continue
				}
			} else if ownerOpID != "" && entry.OperationID != ownerOpID {
				continue
			}
			if entry.DaemonPID <= 1 || entry.DaemonPID != targetPID {
				continue
			}
			if ownerLaunchID != "" {
				if targetInstance == "" || entry.DaemonInstance != targetInstance {
					continue
				}
			} else if targetInstance != "" && hasDifferentDaemonInstance(entry.DaemonInstance, targetInstance) {
				continue
			}
			if entry.PID == rootPID && (rootStartToken == "" || entry.StartToken != rootStartToken) {
				continue
			}
			candidates[entry.PID] = entry.StartToken
		}
	}
	if len(candidates) == 0 {
		return nil
	}
	eligible := make([]lineageProcessInfo, 0, len(candidates))
	byPID := make(map[int]lineageProcessInfo, len(candidates)*2)
	for pid, expectedStartToken := range candidates {
		if expectedStartToken == "" {
			continue
		}
		live, ok := ops.inspectPID(pid)
		if !ok || live.StartToken == "" || live.StartToken != expectedStartToken {
			continue
		}
		if live.PGID != pgid {
			continue
		}
		eligible = append(eligible, live)
		byPID[live.PID] = live
	}
	if len(eligible) == 0 {
		return nil
	}
	// Populate ancestor chains for all verified fallback candidates so
	// deliverPerPIDOrderedSignals computes real parent->child edges and ordering.
	unverifiedTree := completeAndVerifyParentTreeForSIGKILL(pgid, rootPID, eligible, byPID, ops)
	if sig == syscall.SIGKILL && ops.freezeParentsForSIGKILL && unverifiedTree {
		return fmt.Errorf("%w: %w (unverifiable parent tree on enumeration error)", ErrCleanupUnconfirmed, errParentFreezeFailed)
	}
	return deliverPerPIDOrderedSignals(
		eligible,
		byPID,
		sig,
		rootPID,
		rootStartToken,
		ownerOpID,
		ownerLaunchID,
		targetInstance,
		targetPID,
		tracked,
		ops,
	)
}

func isOwnedGroupEmptyWith(
	pgid int,
	rootPID int,
	rootStartToken string,
	tracked bool,
	tags LineageTags,
	ops groupSignalOps,
) (bool, error) {
	ops = normalizeGroupSignalOps(ops)
	err := ops.probeGroup(pgid)
	if errors.Is(err, syscall.ESRCH) {
		if ops.guard != nil {
			invalidateLaunchGuardPlatform(ops.guard)
		}
		return true, nil
	}
	if err != nil && !errors.Is(err, syscall.EPERM) {
		return false, err
	}

	// Group still has at least one process. Check whether every live member in
	// pgid belongs exclusively to another active operation or protected resident
	// (so cancelling owner in a shared PGID does not hang waiting on sibling ops).
	snapResult, snapErr := ops.snapshotWithStatus()
	if snapErr != nil || snapResult.incomplete {
		return false, nil //nolint:nilerr // Keep WaitEmpty polling conservatively when snapshot enumeration fails or is incomplete.
	}
	snapshot := snapResult.processes
	byPID := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPID[p.PID] = p
	}
	targetInstance := tags.DaemonInstance
	if targetInstance == "" {
		targetInstance = CurrentDaemonInstanceID()
	}
	targetPID := tags.DaemonPID
	if targetPID <= 1 {
		targetPID = ops.selfPID
	}
	ownerOpID := tags.OperationID
	ownerLaunchID := tags.LaunchID
	selfAncestors := buildAncestors(ops.selfPID, byPID)
	rootReused, rootNotLiveVerified := isRootStatusReusedOrUnverified(rootPID, rootStartToken, byPID)
	if rootReused && ops.guard != nil {
		invalidateLaunchGuardPlatform(ops.guard)
	}
	regEntries, activeOps := ops.snapshotRegistryAndActiveOps()
	regIndex := indexRegistryEntriesByIdentity(regEntries)

	sawMember := false
	for _, p := range snapshot {
		if p.PGID != pgid {
			continue
		}
		sawMember = true
		ancInfos := collectAncestorInfos(p.PID, byPID)
		ancPIDs := collectAncestorsSlice(p.PID, byPID)
		// If environment could not be read and this member is neither proven
		// owned by this launch nor explicitly vetoed as a reused root / foreign
		// owner / resident, fail closed so WaitEmpty never falsely confirms
		// cleanup while an identity-unknown process remains in pgid.
		if !p.envKnown() && !hasProvenOwnerIdentity(p, rootPID, rootStartToken, ownerOpID, ownerLaunchID, targetInstance, targetPID, tracked, regIndex) {
			if !rootReused && !isProcessProtectedFromGroupOwner(
				lineageProcessInfo{PID: p.PID, PPID: p.PPID, PGID: p.PGID, UID: p.UID, StartToken: p.StartToken, Name: p.Name, ExecPath: p.ExecPath, Args: p.Args, Env: p.Env, CWD: p.CWD},
				ancInfos,
				ancPIDs,
				rootPID,
				rootStartToken,
				false,
				false,
				ops.selfPID,
				selfAncestors,
				ownerOpID,
				"",
				targetInstance,
				targetPID,
				tracked,
				activeOps,
				regIndex,
				ops.isProtectedResident,
			) {
				return false, nil
			}
		}
		if !isProcessProtectedFromGroupOwner(
			p,
			ancInfos,
			ancPIDs,
			rootPID,
			rootStartToken,
			rootReused,
			rootNotLiveVerified,
			ops.selfPID,
			selfAncestors,
			ownerOpID,
			ownerLaunchID,
			targetInstance,
			targetPID,
			tracked,
			activeOps,
			regIndex,
			ops.isProtectedResident,
		) {
			return false, nil
		}
	}
	// If kernel reported the group non-empty but no live members appeared in the
	// snapshot (e.g. Darwin zombie/reap window), keep polling until ESRCH.
	if !sawMember {
		return false, nil
	}
	if rootPID > 1 {
		if rootProc, rootStillAlive := byPID[rootPID]; rootStillAlive {
			// Only wait on rootPID if it is still our birth-verified root and not protected.
			if isVerifiedRootProcess(rootProc, rootPID, rootStartToken) && !isProcessProtectedFromGroupOwner(
				rootProc,
				collectAncestorInfos(rootPID, byPID),
				collectAncestorsSlice(rootPID, byPID),
				rootPID,
				rootStartToken,
				rootReused,
				rootNotLiveVerified,
				ops.selfPID,
				selfAncestors,
				ownerOpID,
				ownerLaunchID,
				targetInstance,
				targetPID,
				tracked,
				activeOps,
				regIndex,
				ops.isProtectedResident,
			) {
				return false, nil
			}
		}
	}
	return true, nil
}
