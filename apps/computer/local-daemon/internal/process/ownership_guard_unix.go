//go:build darwin || linux

package process

import (
	"errors"
	"os"
	"sync"
	"syscall"
)

type groupSignalOps struct {
	selfPID             int
	snapshot            func() ([]lineageProcessInfo, error)
	inspectPID          func(pid int) (lineageProcessInfo, bool)
	registry            func() []TrackedLineageEntry
	activeOps           func() map[string]bool
	isProtectedResident func(pid int, opID string, ancestorPIDs []int) bool
	killGroup           func(pgid int, sig syscall.Signal) error
	probeGroup          func(pgid int) error
	signalProc          verifiedProcessSignaler
}

var (
	groupSignalOpsMu       sync.RWMutex
	groupSignalOpsOverride func() groupSignalOps
)

func defaultGroupSignalOps() groupSignalOps {
	return groupSignalOps{
		selfPID:             os.Getpid(),
		snapshot:            snapshotLineageProcesses,
		inspectPID:          inspectLiveLineageProcess,
		registry:            snapshotTrackedLineageEntriesPlatform,
		activeOps:           currentActiveOperationIDs,
		isProtectedResident: isProtectedByLiveResident,
		killGroup:           killProcessGroup,
		probeGroup:          probeProcessGroup,
		signalProc:          signalVerifiedLineageProcess,
	}
}

func activeGroupSignalOps() groupSignalOps {
	groupSignalOpsMu.RLock()
	override := groupSignalOpsOverride
	groupSignalOpsMu.RUnlock()
	if override != nil {
		return override()
	}
	return defaultGroupSignalOps()
}

func normalizeGroupSignalOps(ops groupSignalOps) groupSignalOps {
	if ops.selfPID <= 0 {
		ops.selfPID = os.Getpid()
	}
	if ops.snapshot == nil {
		ops.snapshot = snapshotLineageProcesses
	}
	if ops.inspectPID == nil {
		ops.inspectPID = inspectLiveLineageProcess
	}
	if ops.registry == nil {
		ops.registry = snapshotTrackedLineageEntriesPlatform
	}
	if ops.activeOps == nil {
		ops.activeOps = currentActiveOperationIDs
	}
	if ops.isProtectedResident == nil {
		ops.isProtectedResident = isProtectedByLiveResident
	}
	if ops.killGroup == nil {
		ops.killGroup = killProcessGroup
	}
	if ops.probeGroup == nil {
		ops.probeGroup = probeProcessGroup
	}
	if ops.signalProc == nil {
		ops.signalProc = signalVerifiedLineageProcess
	}
	return ops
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

func signalOwnedGroupPlatform(pgid int, sig syscall.Signal, rootPID int, tracked bool, tags LineageTags) error {
	if pgid <= 0 {
		return os.ErrProcessDone
	}
	if sig == 0 {
		return killProcessGroup(pgid, sig)
	}
	return signalOwnedGroupWith(pgid, sig, rootPID, tracked, tags, activeGroupSignalOps())
}

func isOwnedGroupEmptyPlatform(pgid int, rootPID int, tracked bool, tags LineageTags) (bool, error) {
	if pgid <= 0 {
		return false, os.ErrProcessDone
	}
	return isOwnedGroupEmptyWith(pgid, rootPID, tracked, tags, activeGroupSignalOps())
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

func isProcessProtectedFromGroupOwner(
	p lineageProcessInfo,
	ancInfos []lineageProcessInfo,
	ancPIDs []int,
	rootPID int,
	selfPID int,
	selfAncestors map[int]bool,
	ownerOpID string,
	targetInstance string,
	targetPID int,
	tracked bool,
	activeOps map[string]bool,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
	isProtectedResident func(pid int, opID string, ancestorPIDs []int) bool,
) bool {
	if p.PID <= 1 || p.PID == selfPID || selfAncestors[p.PID] || p.isDaemonBinary() {
		return true
	}
	if tracked {
		if processOwnedByDifferentOrMissingDaemon(p, targetInstance, targetPID) ||
			hasForeignRegistryDaemon(p.PID, p.StartToken, targetInstance, targetPID, regIndex) {
			return true
		}
		for _, anc := range ancInfos {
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
	// Do not let cmd's own rootPID or ownerOpID's op-wide resident match veto
	// cmd's own explicit process.Signal(cmd, sig) (e.g. a resident stopping
	// itself or an operation cancelling one of its own tool subprocesses while
	// its provider resident is alive). Any OTHER live resident (PID != rootPID)
	// or descendant of another live resident in the PGID stays strictly protected.
	if p.PID != rootPID {
		otherAncPIDs := excludePIDFromSlice(ancPIDs, rootPID)
		residentOp := p.envValue(EnvOperationID)
		if residentOp == ownerOpID {
			residentOp = ""
		}
		if isProtectedResident(p.PID, residentOp, otherAncPIDs) {
			return true
		}
		for _, anc := range ancInfos {
			if anc.PID == rootPID {
				continue
			}
			if ancOp := anc.envValue(EnvOperationID); ancOp != "" && ancOp != ownerOpID && isProtectedResident(anc.PID, ancOp, nil) {
				return true
			}
		}
	}
	return false
}

func makeOwnedPIDRevalidator(
	pid int,
	startToken string,
	rootPID int,
	ownerOpID string,
	targetInstance string,
	targetPID int,
	tracked bool,
	ops groupSignalOps,
) func() bool {
	return func() bool {
		live, ok := ops.inspectPID(pid)
		if !liveProcessMatchesKillableIdentity(live, ok, pid, startToken) {
			return false
		}
		if live.PID <= 1 || live.PID == ops.selfPID {
			return false
		}
		selfAncestors := walkLiveSelfAncestors(ops.selfPID, ops.inspectPID)
		if selfAncestors[live.PID] {
			return false
		}
		liveAncInfos, liveAncPIDs := walkLiveLineageAncestors(live, ops.inspectPID)
		// Read registry BEFORE live activeOps to avoid TOCTOU when another
		// operation activates and registers this process concurrently.
		freshReg := ops.registry()
		freshActive := ops.activeOps()
		freshRegIndex := indexRegistryEntriesByIdentity(freshReg)
		return !isProcessProtectedFromGroupOwner(
			live,
			liveAncInfos,
			liveAncPIDs,
			rootPID,
			ops.selfPID,
			selfAncestors,
			ownerOpID,
			targetInstance,
			targetPID,
			tracked,
			freshActive,
			freshRegIndex,
			ops.isProtectedResident,
		)
	}
}

func signalOwnedGroupWith(
	pgid int,
	sig syscall.Signal,
	rootPID int,
	tracked bool,
	tags LineageTags,
	ops groupSignalOps,
) error {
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

	snapshot, err := ops.snapshot()
	if err != nil {
		// Enumeration failed: cannot prove pgid exclusivity, so NEVER send a
		// whole-group -pgid signal. Fall back to strict per-PID validated signals.
		signalUnverifiedGroupPerPID(pgid, sig, rootPID, ownerOpID, targetInstance, targetPID, tracked, ops)
		return nil //nolint:nilerr // Intentional conservative per-PID fallback when process-table enumeration fails.
	}

	byPID := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPID[p.PID] = p
	}
	selfAncestors := buildAncestors(ops.selfPID, byPID)
	// Read lineage registry strictly BEFORE activeOps.
	regEntries := ops.registry()
	activeOps := ops.activeOps()
	regIndex := indexRegistryEntriesByIdentity(regEntries)

	hasProtected := pgid == ops.selfPID || pgid == syscall.Getpgrp()
	var eligible []lineageProcessInfo
	for _, p := range snapshot {
		if p.PGID != pgid {
			continue
		}
		ancInfos := collectAncestorInfos(p.PID, byPID)
		ancPIDs := collectAncestorsSlice(p.PID, byPID)
		if isProcessProtectedFromGroupOwner(
			p,
			ancInfos,
			ancPIDs,
			rootPID,
			ops.selfPID,
			selfAncestors,
			ownerOpID,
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
		eligible = append(eligible, p)
	}

	// Guard against a single-scan miss of an active sibling op registered in pgid.
	if !hasProtected && len(activeOps) > 0 {
		for _, entry := range regEntries {
			if entry.OperationID == "" || entry.OperationID == ownerOpID || !activeOps[entry.OperationID] {
				continue
			}
			if _, seen := byPID[entry.PID]; seen {
				continue
			}
			if live, ok := ops.inspectPID(entry.PID); ok && live.StartToken == entry.StartToken && live.PGID == pgid {
				hasProtected = true
				break
			}
		}
	}

	if !hasProtected {
		return ops.killGroup(pgid, sig)
	}

	// Shared PGID detected: strictly forbid -pgid group signaling and deliver
	// signals per-PID with live pre-signal revalidation.
	for _, p := range eligible {
		if p.StartToken == "" {
			continue
		}
		revalidate := makeOwnedPIDRevalidator(p.PID, p.StartToken, rootPID, ownerOpID, targetInstance, targetPID, tracked, ops)
		ops.signalProc(p.PID, p.StartToken, sig, revalidate)
	}
	return nil
}

func signalUnverifiedGroupPerPID(
	pgid int,
	sig syscall.Signal,
	rootPID int,
	ownerOpID string,
	targetInstance string,
	targetPID int,
	tracked bool,
	ops groupSignalOps,
) {
	candidates := make(map[int]bool)
	if rootPID > 1 {
		candidates[rootPID] = true
	} else if pgid > 1 {
		candidates[pgid] = true
	}
	if tracked && ownerOpID != "" {
		for _, entry := range ops.registry() {
			if entry.OperationID != ownerOpID || entry.PID <= 1 {
				continue
			}
			if entry.DaemonPID <= 1 || entry.DaemonPID != targetPID {
				continue
			}
			if hasDifferentDaemonInstance(entry.DaemonInstance, targetInstance) {
				continue
			}
			candidates[entry.PID] = true
		}
	}
	for pid := range candidates {
		live, ok := ops.inspectPID(pid)
		if !ok || live.StartToken == "" {
			continue
		}
		if pid != rootPID && live.PGID != pgid {
			continue
		}
		revalidate := makeOwnedPIDRevalidator(live.PID, live.StartToken, rootPID, ownerOpID, targetInstance, targetPID, tracked, ops)
		ops.signalProc(live.PID, live.StartToken, sig, revalidate)
	}
}

func isOwnedGroupEmptyWith(
	pgid int,
	rootPID int,
	tracked bool,
	tags LineageTags,
	ops groupSignalOps,
) (bool, error) {
	ops = normalizeGroupSignalOps(ops)
	err := ops.probeGroup(pgid)
	if errors.Is(err, syscall.ESRCH) {
		return true, nil
	}
	if err != nil && !errors.Is(err, syscall.EPERM) {
		return false, err
	}

	// Group still has at least one process. Check whether every live member in
	// pgid belongs exclusively to another active operation or protected resident
	// (so cancelling owner in a shared PGID does not hang waiting on sibling ops).
	snapshot, snapErr := ops.snapshot()
	if snapErr != nil {
		return false, nil //nolint:nilerr // Keep WaitEmpty polling conservatively when snapshot enumeration fails.
	}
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
	selfAncestors := buildAncestors(ops.selfPID, byPID)
	regEntries := ops.registry()
	activeOps := ops.activeOps()
	regIndex := indexRegistryEntriesByIdentity(regEntries)

	sawMember := false
	for _, p := range snapshot {
		if p.PGID != pgid {
			continue
		}
		sawMember = true
		ancInfos := collectAncestorInfos(p.PID, byPID)
		ancPIDs := collectAncestorsSlice(p.PID, byPID)
		if !isProcessProtectedFromGroupOwner(
			p,
			ancInfos,
			ancPIDs,
			rootPID,
			ops.selfPID,
			selfAncestors,
			ownerOpID,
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
		if _, rootStillAlive := byPID[rootPID]; rootStillAlive {
			// Root PID itself is protected (unlikely unless handed off); wait if it's still owner.
			rootProc := byPID[rootPID]
			if !isProcessProtectedFromGroupOwner(
				rootProc,
				collectAncestorInfos(rootPID, byPID),
				collectAncestorsSlice(rootPID, byPID),
				rootPID,
				ops.selfPID,
				selfAncestors,
				ownerOpID,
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
