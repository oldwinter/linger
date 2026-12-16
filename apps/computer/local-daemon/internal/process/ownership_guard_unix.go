//go:build darwin || linux

package process

import (
	"errors"
	"os"
	"sync"
	"syscall"
)

type groupSignalOps struct {
	selfPID              int
	snapshot             func() ([]lineageProcessInfo, error)
	snapshotStatus       func() (lineageSnapshotResult, error)
	inspectPID           func(pid int) (lineageProcessInfo, bool)
	probe                func(pid int, startToken string) ProcessProbeStatus
	registry             func() []TrackedLineageEntry
	snapshotRegistryWith func(fn func(entries []TrackedLineageEntry))
	activeOps            func() map[string]bool
	isProtectedResident  func(pid int, opID string, ancestorPIDs []int) bool
	liveResidentPIDs     func() []int
	killGroup            func(pgid int, sig syscall.Signal) error
	probeGroup           func(pgid int) error
	signalProc           verifiedProcessSignaler
}

var (
	groupSignalOpsMu       sync.RWMutex
	groupSignalOpsOverride func() groupSignalOps
)

func defaultGroupSignalOps() groupSignalOps {
	return groupSignalOps{
		selfPID:              os.Getpid(),
		snapshotStatus:       snapshotLineageProcessesWithStatus,
		inspectPID:           inspectLiveLineageProcess,
		probe:                probeProcessIdentity,
		snapshotRegistryWith: snapshotTrackedLineageWithPlatform,
		activeOps:            currentActiveOperationIDs,
		isProtectedResident:  isProtectedByLiveResident,
		liveResidentPIDs:     currentLiveResidentPIDs,
		killGroup:            killProcessGroup,
		probeGroup:           probeProcessGroup,
		signalProc:           signalVerifiedLineageProcess,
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
	if ops.signalProc == nil {
		ops.signalProc = signalVerifiedLineageProcess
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

func (ops groupSignalOps) snapshotRegistryAndActiveOps() ([]TrackedLineageEntry, map[string]bool) {
	activeFn := ops.activeOps
	if activeFn == nil {
		activeFn = currentActiveOperationIDs
	}
	if ops.snapshotRegistryWith != nil {
		var entries []TrackedLineageEntry
		var active map[string]bool
		ops.snapshotRegistryWith(func(snap []TrackedLineageEntry) {
			entries = snap
			active = activeFn()
		})
		return entries, active
	}
	if ops.registry != nil {
		return ops.registry(), activeFn()
	}
	var entries []TrackedLineageEntry
	var active map[string]bool
	snapshotTrackedLineageWithPlatform(func(snap []TrackedLineageEntry) {
		entries = snap
		active = activeFn()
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

func signalOwnedGroupPlatform(pgid int, sig syscall.Signal, rootPID int, rootStartToken string, tracked bool, tags LineageTags) error {
	if pgid <= 0 {
		return os.ErrProcessDone
	}
	if sig == 0 {
		return killProcessGroup(pgid, sig)
	}
	return signalOwnedGroupWith(pgid, sig, rootPID, rootStartToken, tracked, tags, activeGroupSignalOps())
}

func isOwnedGroupEmptyPlatform(pgid int, rootPID int, rootStartToken string, tracked bool, tags LineageTags) (bool, error) {
	if pgid <= 0 {
		return false, os.ErrProcessDone
	}
	return isOwnedGroupEmptyWith(pgid, rootPID, rootStartToken, tracked, tags, activeGroupSignalOps())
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

func isProcessProtectedFromGroupOwner(
	p lineageProcessInfo,
	ancInfos []lineageProcessInfo,
	ancPIDs []int,
	rootPID int,
	rootStartToken string,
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
	// If this process holds the launch's rootPID, it MUST match the immutable
	// pinned birth StartToken captured at Start(); missing or mismatched token
	// means rootPID was reused (or exited) and MUST NEVER be signaled or exempt.
	if rootPID > 1 && p.PID == rootPID && !isVerifiedRootProcess(p, rootPID, rootStartToken) {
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
	return false
}

func makeOwnedPIDRevalidator(
	pid int,
	startToken string,
	rootPID int,
	rootStartToken string,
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
		if rootPID > 1 && live.PID == rootPID && !isVerifiedRootProcess(live, rootPID, rootStartToken) {
			return false
		}
		selfAncestors := walkLiveSelfAncestors(ops.selfPID, ops.inspectPID)
		if selfAncestors[live.PID] {
			return false
		}
		liveAncInfos, liveAncPIDs := walkLiveLineageAncestors(live, ops.inspectPID)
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
	rootStartToken string,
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

	snapResult, err := ops.snapshotWithStatus()
	if err != nil {
		// Enumeration failed: cannot prove pgid exclusivity, so NEVER send a
		// whole-group -pgid signal. Fall back to strict per-PID validated signals.
		signalUnverifiedGroupPerPID(pgid, sig, rootPID, rootStartToken, ownerOpID, targetInstance, targetPID, tracked, ops)
		return nil //nolint:nilerr // Intentional conservative per-PID fallback when process-table enumeration fails.
	}
	snapshot := snapResult.processes

	byPID := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPID[p.PID] = p
	}
	selfAncestors := buildAncestors(ops.selfPID, byPID)
	// Read lineage registry and live activeOps atomically inside lineageRegistry.mu.
	regEntries, activeOps := ops.snapshotRegistryAndActiveOps()
	regIndex := indexRegistryEntriesByIdentity(regEntries)

	// Fail closed: any incomplete process-table enumeration forbids -pgid
	// group signaling because an omitted process could belong to another active
	// operation or live resident in the same PGID.
	hasProtected := snapResult.incomplete || pgid == ops.selfPID || pgid == syscall.Getpgrp()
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
			rootStartToken,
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
	// Fail closed: if an active sibling entry is missing from snapshot and
	// inspectPID fails, ONLY an explicit ProbeExited proves it is not in pgid.
	if !hasProtected && len(activeOps) > 0 {
		for _, entry := range regEntries {
			if entry.OperationID == "" || entry.OperationID == ownerOpID || !activeOps[entry.OperationID] {
				continue
			}
			if p, seen := byPID[entry.PID]; seen {
				if p.StartToken == entry.StartToken && p.PGID == pgid {
					hasProtected = true
					break
				}
				continue
			}
			if live, ok := ops.inspectPID(entry.PID); ok {
				if live.StartToken == entry.StartToken && live.PGID == pgid {
					hasProtected = true
					break
				}
				continue
			}
			if ops.probe(entry.PID, entry.StartToken) != ProbeExited {
				hasProtected = true
				break
			}
		}
	}

	// Guard against a single-scan miss of any live provider resident process.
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
				continue
			}
			if live.PGID == pgid {
				hasProtected = true
				break
			}
		}
	}

	if !hasProtected {
		return ops.killGroup(pgid, sig)
	}

	// Shared or unverified PGID: strictly forbid -pgid group signaling and
	// deliver signals per-PID with live pre-signal revalidation.
	for _, p := range eligible {
		if p.StartToken == "" {
			continue
		}
		revalidate := makeOwnedPIDRevalidator(p.PID, p.StartToken, rootPID, rootStartToken, ownerOpID, targetInstance, targetPID, tracked, ops)
		ops.signalProc(p.PID, p.StartToken, sig, revalidate)
	}
	return nil
}

func signalUnverifiedGroupPerPID(
	pgid int,
	sig syscall.Signal,
	rootPID int,
	rootStartToken string,
	ownerOpID string,
	targetInstance string,
	targetPID int,
	tracked bool,
	ops groupSignalOps,
) {
	// Every fallback candidate MUST carry an immutable pinned StartToken.
	// Never read a fresh OS StartToken for rootPID or pgid as proof of identity.
	candidates := make(map[int]string)
	if rootPID > 1 && rootStartToken != "" {
		candidates[rootPID] = rootStartToken
	}
	if tracked && ownerOpID != "" {
		for _, entry := range ops.snapshotRegistryEntries() {
			if entry.OperationID != ownerOpID || entry.PID <= 1 || entry.StartToken == "" {
				continue
			}
			if entry.DaemonPID <= 1 || entry.DaemonPID != targetPID {
				continue
			}
			if hasDifferentDaemonInstance(entry.DaemonInstance, targetInstance) {
				continue
			}
			if entry.PID == rootPID && (rootStartToken == "" || entry.StartToken != rootStartToken) {
				continue
			}
			candidates[entry.PID] = entry.StartToken
		}
	}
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
		revalidate := makeOwnedPIDRevalidator(live.PID, expectedStartToken, rootPID, rootStartToken, ownerOpID, targetInstance, targetPID, tracked, ops)
		ops.signalProc(live.PID, expectedStartToken, sig, revalidate)
	}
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
	selfAncestors := buildAncestors(ops.selfPID, byPID)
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
		if !isProcessProtectedFromGroupOwner(
			p,
			ancInfos,
			ancPIDs,
			rootPID,
			rootStartToken,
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
		if rootProc, rootStillAlive := byPID[rootPID]; rootStillAlive {
			// Only wait on rootPID if it is still our birth-verified root and not protected.
			if isVerifiedRootProcess(rootProc, rootPID, rootStartToken) && !isProcessProtectedFromGroupOwner(
				rootProc,
				collectAncestorInfos(rootPID, byPID),
				collectAncestorsSlice(rootPID, byPID),
				rootPID,
				rootStartToken,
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
