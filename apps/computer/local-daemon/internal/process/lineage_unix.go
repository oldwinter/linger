//go:build darwin || linux

package process

import (
	"errors"
	"os"
	"slices"
	"syscall"
	"time"
)

const (
	lineageTermGrace    = 250 * time.Millisecond
	lineageKillGrace    = 300 * time.Millisecond
	lineagePollInterval = 20 * time.Millisecond
)

var errLineageSnapshotDeadline = errors.New("lineage process scan deadline exceeded")

type matchedLineageTarget struct {
	info       lineageProcessInfo
	ownership  OwnershipSource
	matchedOps map[string]bool
}

type lineageTargetKey struct {
	pid        int
	startToken string
}

type lineageSelector func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int)

type verifiedProcessSignaler func(pid int, startToken string, sig syscall.Signal, revalidate func() bool) bool

type atomicProcessSignaler func(pid int, expectedStartToken string, sig syscall.Signal, runCritical func(send func() error) (bool, error)) (bool, error)

type lineageReapOps struct {
	selfPID              int
	deadline             time.Time
	termGrace            time.Duration
	killGrace            time.Duration
	snapshot             func() ([]lineageProcessInfo, error)
	verify               func(pid int, startToken string) bool
	probe                func(pid int, startToken string) ProcessProbeStatus
	inspectPID           func(pid int) (lineageProcessInfo, bool)
	revalidate           func(pid int, startToken string) bool
	recheckLive          func(live lineageProcessInfo, liveAncestors []lineageProcessInfo) bool
	recheckLiveLocked    func(live lineageProcessInfo, liveAncestors []lineageProcessInfo, entries []TrackedLineageEntry, activeOps map[string]bool) bool
	activeOps            func() map[string]bool
	registry             func() []TrackedLineageEntry
	snapshotRegistryWith func(fn func(entries []TrackedLineageEntry))
	isAlive              func(pid int, byPID map[int]lineageProcessInfo) bool
	isProtectedResident  func(pid int, opID string, ancestorPIDs []int) bool
	beforeRescan         func() bool
	signalProc           verifiedProcessSignaler
	signalAtomic         atomicProcessSignaler
	killPID              func(pid int, sig syscall.Signal) error
}

type reapRoundKeys struct {
	matched  map[lineageTargetKey]bool
	signaled map[lineageTargetKey]bool
	killed   map[lineageTargetKey]bool
}

func runMultiRoundReap(maxRounds int, runRound func(round int) (ReapReport, reapRoundKeys, bool)) ReapReport {
	if maxRounds <= 0 {
		return ReapReport{}
	}
	allMatched := make(map[lineageTargetKey]bool)
	allSignaled := make(map[lineageTargetKey]bool)
	allKilled := make(map[lineageTargetKey]bool)
	var finalReport ReapReport
	for round := 0; round < maxRounds; round++ {
		roundReport, keys, keepGoing := runRound(round)
		for k := range keys.matched {
			allMatched[k] = true
		}
		for k := range keys.signaled {
			allSignaled[k] = true
		}
		for k := range keys.killed {
			allKilled[k] = true
		}
		finalReport = roundReport
		if len(allMatched) > finalReport.Matched {
			finalReport.Matched = len(allMatched)
		}
		if len(allSignaled) > finalReport.Signaled {
			finalReport.Signaled = len(allSignaled)
		}
		if len(allKilled) > finalReport.Killed {
			finalReport.Killed = len(allKilled)
		}
		if !keepGoing || roundReport.Remaining == 0 || !hasNewTargetPendingSurvivor(roundReport.Survivors) {
			break
		}
	}
	return finalReport
}

func (ops lineageReapOps) registryLockProvider() func(func([]TrackedLineageEntry)) {
	if ops.snapshotRegistryWith != nil {
		return ops.snapshotRegistryWith
	}
	if ops.registry != nil {
		regFn := ops.registry
		return func(fn func([]TrackedLineageEntry)) {
			fn(regFn())
		}
	}
	return snapshotTrackedLineageWithPlatform
}

func (ops lineageReapOps) activeOpsProvider() func() map[string]bool {
	if ops.activeOps != nil {
		return ops.activeOps
	}
	return currentActiveOperationIDs
}

func (ops lineageReapOps) protectedResidentChecker() func(pid int, opID string, ancestorPIDs []int) bool {
	if ops.isProtectedResident != nil {
		return ops.isProtectedResident
	}
	return isProtectedByLiveResident
}

// snapshotRegistryAndActiveOps reads lineage registry entries and live active
// operations inside the same lineageRegistry.mu critical section whenever a
// synchronized snapshot provider is configured (always true in production).
func (ops lineageReapOps) snapshotRegistryAndActiveOps() ([]TrackedLineageEntry, map[string]bool) {
	var entries []TrackedLineageEntry
	var active map[string]bool
	activeFn := ops.activeOpsProvider()
	ops.registryLockProvider()(func(snap []TrackedLineageEntry) {
		entries = snap
		active = activeFn()
	})
	return entries, active
}

func liveProcessMatchesKillableIdentity(live lineageProcessInfo, ok bool, pid int, startToken string) bool {
	return ok && live.PID == pid && live.StartToken == startToken && !live.isDaemonBinary()
}

// IsProcessGoneErr reports whether err indicates a target PID no longer exists
// in procfs or the kernel process table.
func IsProcessGoneErr(err error) bool {
	return errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ESRCH)
}

func probeProcessIdentity(pid int, expectedStartToken string) ProcessProbeStatus {
	if pid <= 1 || expectedStartToken == "" {
		return ProbeUnknown
	}
	return probeProcessIdentityPlatform(pid, expectedStartToken)
}

func defaultLineageReapOps() lineageReapOps {
	return lineageReapOps{
		selfPID:              os.Getpid(),
		termGrace:            lineageTermGrace,
		killGrace:            lineageKillGrace,
		snapshot:             snapshotLineageProcesses,
		verify:               verifyProcessIdentity,
		probe:                probeProcessIdentity,
		inspectPID:           inspectLiveLineageProcess,
		activeOps:            currentActiveOperationIDs,
		snapshotRegistryWith: snapshotTrackedLineageWithPlatform,
		isAlive:              isProcessAliveInHost,
		isProtectedResident:  isProtectedByLiveResident,
		signalAtomic:         signalVerifiedLineageProcessAtomic,
	}
}

func selectOperationLineageTargets(
	opID string,
	currentInstance string,
	selfPID int,
	registryEntries []TrackedLineageEntry,
	isAlive func(pid int, byPID map[int]lineageProcessInfo) bool,
) lineageSelector {
	return selectOperationLineageTargetsWith(opID, currentInstance, selfPID, registryEntries, isAlive, currentActiveOperationIDs())
}

func selectOperationLineageTargetsWith(
	opID string,
	currentInstance string,
	selfPID int,
	registryEntries []TrackedLineageEntry,
	isAlive func(pid int, byPID map[int]lineageProcessInfo) bool,
	activeOps map[string]bool,
) lineageSelector {
	return func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		matched := make(map[int]matchedLineageTarget)
		skipped := 0
		regIndex := indexRegistryEntriesByIdentity(registryEntries)
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			verdict, ownership := evaluateOperationDirectWith(p, opID, currentInstance, selfPID, activeOps, regIndex, byPID, isAlive)
			switch verdict {
			case directMatchAllowed:
				if isVetoedByOtherOperation(p, opID, collectAncestorInfos(p.PID, byPID), activeOps, regIndex) {
					skipped++
					continue
				}
				matched[p.PID] = matchedLineageTarget{
					info:       p,
					ownership:  ownership,
					matchedOps: map[string]bool{opID: true},
				}
			case directMatchVetoed:
				if (p.isManaged() && p.envValue(EnvOperationID) == opID) || hasRegistryEntryForOp(regIndex, p.PID, p.StartToken, opID) {
					skipped++
				}
			}
		}
		// Never fall back to unmanaged worktree/path matching: only verifiable
		// explicit ownership (IsKillableOwnership) and its direct PPID descendants
		// with readable environment (EnvReadFailed==false) and no direct veto may
		// be reaped, protecting user editors, terminals, and other operations.
		allowChild := func(p lineageProcessInfo, parent matchedLineageTarget) bool {
			verdict, _ := evaluateOperationDirectWith(p, opID, currentInstance, selfPID, activeOps, regIndex, byPID, isAlive)
			if verdict == directMatchVetoed {
				return false
			}
			if verdict == directMatchAbsent && !p.envKnown() {
				return false
			}
			if !canInheritFromParentOps(p, parent.matchedOps) {
				return false
			}
			if isVetoedByOtherOperation(p, opID, collectAncestorInfos(p.PID, byPID), activeOps, regIndex) {
				return false
			}
			return true
		}
		expandDescendantsFiltered(snapshot, matched, selfPID, ancestors, allowChild)
		for pid, target := range matched {
			if !IsKillableOwnership(target.ownership) {
				delete(matched, pid)
				continue
			}
			if isVetoedByOtherOperation(target.info, opID, collectAncestorInfos(pid, byPID), activeOps, regIndex) {
				delete(matched, pid)
				skipped++
				continue
			}
			liveOp := target.info.envValue(EnvOperationID)
			if liveOp == "" {
				liveOp = opID
			}
			if isProtectedByLiveResident(pid, liveOp, collectAncestorsSlice(pid, byPID)) {
				delete(matched, pid)
				skipped++
			}
		}
		return matched, skipped
	}
}

func recheckOperationLiveProcess(
	live lineageProcessInfo,
	liveAncestors []lineageProcessInfo,
	opID string,
	currentInstance string,
	selfPID int,
	activeOps map[string]bool,
	registryEntries []TrackedLineageEntry,
	isAlive func(pid int, byPID map[int]lineageProcessInfo) bool,
) bool {
	regIndex := indexRegistryEntriesByIdentity(registryEntries)
	if isVetoedByOtherOperation(live, opID, liveAncestors, activeOps, regIndex) {
		return false
	}
	switch verdict, _ := evaluateOperationDirectWith(live, opID, currentInstance, selfPID, activeOps, regIndex, nil, isAlive); verdict {
	case directMatchAllowed:
		return true
	case directMatchVetoed:
		return false
	default: // directMatchAbsent
		// Fail closed: a candidate whose environment could not be read
		// completely (EnvReadFailed=true) and that lacks direct self-ownership
		// proof for opID MUST NEVER be signaled solely via an ancestor.
		if !live.envKnown() {
			return false
		}
		for _, anc := range liveAncestors {
			switch ancVerdict, _ := evaluateOperationDirectWith(anc, opID, currentInstance, selfPID, activeOps, regIndex, nil, isAlive); ancVerdict {
			case directMatchAllowed:
				return true
			case directMatchVetoed:
				// Never walk past a nearer vetoed/foreign/other-op ancestor to
				// reach an older targetOpID ancestor.
				return false
			default: // directMatchAbsent
				if !anc.envKnown() {
					return false
				}
			}
		}
		return false
	}
}

func runOperationLineageReapDetailed(opID, currentInstance string, ops lineageReapOps) (ReapReport, reapRoundKeys) {
	if ops.selfPID <= 0 {
		ops.selfPID = os.Getpid()
	}
	if ops.isAlive == nil {
		ops.isAlive = isProcessAliveInHost
	}
	if ops.activeOps == nil {
		ops.activeOps = currentActiveOperationIDs
	}
	if ops.snapshotRegistryWith == nil && ops.registry == nil {
		ops.snapshotRegistryWith = snapshotTrackedLineageWithPlatform
	}
	selfPID := ops.selfPID
	if ops.recheckLiveLocked == nil && ops.recheckLive == nil {
		ops.recheckLiveLocked = func(
			live lineageProcessInfo,
			liveAncestors []lineageProcessInfo,
			registryEntries []TrackedLineageEntry,
			activeOps map[string]bool,
		) bool {
			return recheckOperationLiveProcess(
				live,
				liveAncestors,
				opID,
				currentInstance,
				selfPID,
				activeOps,
				registryEntries,
				ops.isAlive,
			)
		}
	}
	return runLineageReapDetailed(func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		registryEntries, activeOps := ops.snapshotRegistryAndActiveOps()
		sel := selectOperationLineageTargetsWith(opID, currentInstance, selfPID, registryEntries, ops.isAlive, activeOps)
		return sel(snapshot, byPID, ancestors)
	}, ops)
}

func runOperationLineageReap(opID, currentInstance string, ops lineageReapOps) ReapReport {
	report, _ := runOperationLineageReapDetailed(opID, currentInstance, ops)
	return report
}

func runOperationLineageReapMultiRound(opID, currentInstance string, maxRounds int, ops lineageReapOps) ReapReport {
	return runMultiRoundReap(maxRounds, func(_ int) (ReapReport, reapRoundKeys, bool) {
		rep, keys := runOperationLineageReapDetailed(opID, currentInstance, ops)
		return rep, keys, true
	})
}

func selectLaunchLineageTargetsWith(
	launchID string,
	opID string,
	rootPID int,
	rootStartToken string,
	currentInstance string,
	selfPID int,
	registryEntries []TrackedLineageEntry,
	isAlive func(pid int, byPID map[int]lineageProcessInfo) bool,
	activeOps map[string]bool,
) lineageSelector {
	return func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		matched := make(map[int]matchedLineageTarget)
		skipped := 0
		if launchID == "" {
			return matched, skipped
		}
		regIndex := indexRegistryEntriesByIdentity(registryEntries)
		hasOtherLaunchInAncestors := func(ancInfos []lineageProcessInfo) bool {
			for _, anc := range ancInfos {
				if hasOtherLaunchEnv(anc, launchID) || hasOtherRegistryLaunch(anc.PID, anc.StartToken, launchID, regIndex) {
					return true
				}
			}
			return false
		}
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			verdict, ownership := evaluateLaunchDirectWith(p, launchID, opID, rootPID, rootStartToken, currentInstance, selfPID, activeOps, regIndex, byPID, isAlive)
			switch verdict {
			case directMatchAllowed:
				ancInfos := collectAncestorInfos(p.PID, byPID)
				if (opID != "" && isVetoedByOtherOperation(p, opID, ancInfos, activeOps, regIndex)) || hasOtherLaunchInAncestors(ancInfos) {
					skipped++
					continue
				}
				var matchedOps map[string]bool
				if opID != "" {
					matchedOps = map[string]bool{opID: true}
				}
				matched[p.PID] = matchedLineageTarget{
					info:       p,
					ownership:  ownership,
					matchedOps: matchedOps,
				}
			case directMatchVetoed:
				if hasRegistryEntryForLaunch(regIndex, p.PID, p.StartToken, launchID, opID, currentInstance, selfPID) {
					skipped++
				}
			}
		}
		allowChild := func(p lineageProcessInfo, parent matchedLineageTarget) bool {
			verdict, _ := evaluateLaunchDirectWith(p, launchID, opID, rootPID, rootStartToken, currentInstance, selfPID, activeOps, regIndex, byPID, isAlive)
			if verdict == directMatchVetoed {
				return false
			}
			if verdict == directMatchAbsent && !p.envKnown() {
				return false
			}
			if !canInheritFromParentOps(p, parent.matchedOps) {
				return false
			}
			ancInfos := collectAncestorInfos(p.PID, byPID)
			if (opID != "" && isVetoedByOtherOperation(p, opID, ancInfos, activeOps, regIndex)) || hasOtherLaunchInAncestors(ancInfos) {
				return false
			}
			return true
		}
		expandDescendantsFiltered(snapshot, matched, selfPID, ancestors, allowChild)
		for pid, target := range matched {
			if !IsKillableOwnership(target.ownership) {
				delete(matched, pid)
				continue
			}
			ancInfos := collectAncestorInfos(pid, byPID)
			if (opID != "" && isVetoedByOtherOperation(target.info, opID, ancInfos, activeOps, regIndex)) || hasOtherLaunchInAncestors(ancInfos) {
				delete(matched, pid)
				skipped++
				continue
			}
			liveOp := target.info.envValue(EnvOperationID)
			if liveOp == "" {
				liveOp = opID
			}
			if isProtectedByLiveResident(pid, liveOp, collectAncestorsSlice(pid, byPID)) {
				delete(matched, pid)
				skipped++
			}
		}
		return matched, skipped
	}
}

func recheckLaunchLiveProcess(
	live lineageProcessInfo,
	liveAncestors []lineageProcessInfo,
	launchID string,
	opID string,
	rootPID int,
	rootStartToken string,
	currentInstance string,
	selfPID int,
	activeOps map[string]bool,
	registryEntries []TrackedLineageEntry,
	isAlive func(pid int, byPID map[int]lineageProcessInfo) bool,
) bool {
	if launchID == "" {
		return false
	}
	regIndex := indexRegistryEntriesByIdentity(registryEntries)
	if opID != "" && isVetoedByOtherOperation(live, opID, liveAncestors, activeOps, regIndex) {
		return false
	}
	for _, anc := range liveAncestors {
		if hasOtherLaunchEnv(anc, launchID) || hasOtherRegistryLaunch(anc.PID, anc.StartToken, launchID, regIndex) {
			return false
		}
	}
	switch verdict, _ := evaluateLaunchDirectWith(live, launchID, opID, rootPID, rootStartToken, currentInstance, selfPID, activeOps, regIndex, nil, isAlive); verdict {
	case directMatchAllowed:
		return true
	case directMatchVetoed:
		return false
	default: // directMatchAbsent
		if !live.envKnown() {
			return false
		}
		for _, anc := range liveAncestors {
			switch ancVerdict, _ := evaluateLaunchDirectWith(anc, launchID, opID, rootPID, rootStartToken, currentInstance, selfPID, activeOps, regIndex, nil, isAlive); ancVerdict {
			case directMatchAllowed:
				return true
			case directMatchVetoed:
				return false
			default:
				if !anc.envKnown() {
					return false
				}
			}
		}
		return false
	}
}

func runLaunchLineageReapDetailed(
	launchID string,
	opID string,
	rootPID int,
	rootStartToken string,
	currentInstance string,
	ops lineageReapOps,
) (ReapReport, reapRoundKeys) {
	if ops.selfPID <= 0 {
		ops.selfPID = os.Getpid()
	}
	if ops.isAlive == nil {
		ops.isAlive = isProcessAliveInHost
	}
	if ops.activeOps == nil {
		ops.activeOps = currentActiveOperationIDs
	}
	if ops.snapshotRegistryWith == nil && ops.registry == nil {
		ops.snapshotRegistryWith = snapshotTrackedLineageWithPlatform
	}
	selfPID := ops.selfPID
	if ops.recheckLiveLocked == nil && ops.recheckLive == nil {
		ops.recheckLiveLocked = func(
			live lineageProcessInfo,
			liveAncestors []lineageProcessInfo,
			registryEntries []TrackedLineageEntry,
			activeOps map[string]bool,
		) bool {
			return recheckLaunchLiveProcess(
				live,
				liveAncestors,
				launchID,
				opID,
				rootPID,
				rootStartToken,
				currentInstance,
				selfPID,
				activeOps,
				registryEntries,
				ops.isAlive,
			)
		}
	}
	return runLineageReapDetailed(func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		registryEntries, activeOps := ops.snapshotRegistryAndActiveOps()
		sel := selectLaunchLineageTargetsWith(launchID, opID, rootPID, rootStartToken, currentInstance, selfPID, registryEntries, ops.isAlive, activeOps)
		return sel(snapshot, byPID, ancestors)
	}, ops)
}

func hasLiveLaunchLineageTargetsPlatform(lease *ownership) bool {
	launchID, opID, rootPID, rootToken, immutableRootToken, ok := extractLeaseReapIdentity(lease)
	if !ok {
		return false
	}
	snapshot, err := snapshotLaunchLineageProcessesPlatform(launchID, rootPID, immutableRootToken, time.Time{})
	if err != nil {
		return true
	}
	if len(snapshot) == 0 {
		return false
	}
	selfPID := os.Getpid()
	byPID := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPID[p.PID] = p
	}
	ancestors := buildAncestors(selfPID, byPID)
	registryEntries, activeOps := lineageRegistry.snapshotWithActiveOps(nil)
	sel := selectLaunchLineageTargetsWith(
		launchID,
		opID,
		rootPID,
		rootToken,
		CurrentDaemonInstanceID(),
		selfPID,
		registryEntries,
		isProcessAliveInHost,
		activeOps,
	)
	matched, _ := sel(snapshot, byPID, ancestors)
	return len(matched) > 0
}

func extractLeaseReapIdentity(lease *ownership) (launchID, opID string, rootPID int, rootToken, immutableRootToken string, ok bool) {
	if lease == nil {
		return "", "", 0, "", "", false
	}
	lease.mu.Lock()
	defer lease.mu.Unlock()
	if !lease.lineageTracked || lease.launchID == "" {
		return "", "", 0, "", "", false
	}
	immutableTok := lease.lineageRootToken
	tok := immutableTok
	if lease.rootExited {
		tok = ""
	}
	return lease.launchID, lease.lineageTags.OperationID, lease.lineageRootPID, tok, immutableTok, true
}

func reapLaunchLineagePlatform(lease *ownership) ReapReport {
	launchID, opID, rootPID, rootToken, immutableRootToken, ok := extractLeaseReapIdentity(lease)
	if !ok {
		return ReapReport{}
	}
	const maxRounds = 4
	report := runMultiRoundReap(maxRounds, func(_ int) (ReapReport, reapRoundKeys, bool) {
		syncLaunchWatcherBarrierPlatform(lease)
		ops := defaultLineageReapOps()
		ops.snapshot = func() ([]lineageProcessInfo, error) {
			return snapshotLaunchLineageProcessesPlatform(launchID, rootPID, immutableRootToken, time.Time{})
		}
		ops.beforeRescan = func() bool {
			syncLaunchWatcherBarrierPlatform(lease)
			return true
		}
		rep, keys := runLaunchLineageReapDetailed(launchID, opID, rootPID, rootToken, CurrentDaemonInstanceID(), ops)
		return rep, keys, true
	})
	if report.Remaining == 0 {
		lineageRegistry.pruneDeadForLaunch(launchID, probeProcessIdentity)
	}
	return report
}

func reapLaunchLineageBoundedPlatform(lease *ownership, budget time.Duration) ReapReport {
	launchID, opID, rootPID, rootToken, immutableRootToken, ok := extractLeaseReapIdentity(lease)
	if !ok {
		return ReapReport{}
	}
	deadline := time.Now().Add(max(budget, 0))
	const maxRounds = 6
	report := runMultiRoundReap(maxRounds, func(_ int) (ReapReport, reapRoundKeys, bool) {
		rem := time.Until(deadline)
		if !syncLaunchWatcherBarrierBoundedPlatform(lease, rem) {
			return ReapReport{
				Remaining: 1,
				Survivors: []ReapSurvivor{{
					Status: ProbeUnknown,
					Code:   "watcher_barrier_pending",
					Reason: "Watcher barrier timed out before lineage reap round",
				}},
			}, reapRoundKeys{}, false
		}
		rem = time.Until(deadline)
		ops := defaultLineageReapOps()
		ops.deadline = deadline
		ops.snapshot = func() ([]lineageProcessInfo, error) {
			return snapshotLaunchLineageProcessesPlatform(launchID, rootPID, immutableRootToken, deadline)
		}
		ops.beforeRescan = func() bool {
			return syncLaunchWatcherBarrierBoundedPlatform(lease, time.Until(deadline))
		}
		if rem <= 0 {
			ops.termGrace = 0
			ops.killGrace = 0
		} else {
			half := rem / 2
			ops.termGrace = min(lineageTermGrace, half)
			ops.killGrace = min(lineageKillGrace, rem-ops.termGrace)
		}
		rep, keys := runLaunchLineageReapDetailed(launchID, opID, rootPID, rootToken, CurrentDaemonInstanceID(), ops)
		return rep, keys, time.Now().Before(deadline)
	})
	if report.Remaining == 0 {
		lineageRegistry.pruneDeadForLaunch(launchID, probeProcessIdentity)
	}
	return report
}

func reapOperationLineagePlatform(opID, _ string) ReapReport {
	const maxRounds = 4
	report := runOperationLineageReapMultiRound(opID, CurrentDaemonInstanceID(), maxRounds, defaultLineageReapOps())
	pruneAfterReap(report.Survivors)
	return report
}

func selectDaemonLineageTargets(
	daemonInstance string,
	daemonPID, selfPID int,
	registryEntries []TrackedLineageEntry,
) lineageSelector {
	return selectDaemonLineageTargetsWith(daemonInstance, daemonPID, selfPID, registryEntries, currentActiveOperationIDs())
}

func selectDaemonLineageTargetsWith(
	daemonInstance string,
	daemonPID, selfPID int,
	registryEntries []TrackedLineageEntry,
	activeOps map[string]bool,
) lineageSelector {
	return func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		matched := make(map[int]matchedLineageTarget)
		skipped := 0
		regIndex := indexRegistryEntriesByIdentity(registryEntries)
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			verdict, ownership, directOps := evaluateDaemonDirectWith(p, daemonInstance, daemonPID, selfPID, regIndex, activeOps)
			switch verdict {
			case directMatchAllowed:
				if hasActiveOpInAncestors(collectAncestorInfos(p.PID, byPID), activeOps, regIndex) {
					skipped++
					continue
				}
				matched[p.PID] = matchedLineageTarget{info: p, ownership: ownership, matchedOps: directOps}
			case directMatchVetoed:
				skipped++
			}
		}
		allowChild := func(p lineageProcessInfo, parent matchedLineageTarget) bool {
			verdict, _, _ := evaluateDaemonDirectWith(p, daemonInstance, daemonPID, selfPID, regIndex, activeOps)
			if verdict == directMatchVetoed {
				return false
			}
			if verdict == directMatchAbsent && !p.envKnown() {
				return false
			}
			if !canInheritFromParentOps(p, parent.matchedOps) {
				return false
			}
			if hasActiveOpInAncestors(collectAncestorInfos(p.PID, byPID), activeOps, regIndex) {
				return false
			}
			return true
		}
		expandDescendantsFiltered(snapshot, matched, selfPID, ancestors, allowChild)
		for pid, target := range matched {
			if !IsKillableOwnership(target.ownership) || isProtectedByLiveResidentForTarget(pid, target.info, target.matchedOps, collectAncestorsSlice(pid, byPID), isProtectedByLiveResident) {
				delete(matched, pid)
				continue
			}
		}
		return matched, skipped
	}
}

func recheckDaemonLiveProcess(
	live lineageProcessInfo,
	liveAncestors []lineageProcessInfo,
	daemonInstance string,
	daemonPID, selfPID int,
	registryEntries []TrackedLineageEntry,
	activeOps map[string]bool,
) bool {
	regIndex := indexRegistryEntriesByIdentity(registryEntries)
	if hasActiveOpInAncestors(liveAncestors, activeOps, regIndex) {
		return false
	}
	switch verdict, _, _ := evaluateDaemonDirectWith(live, daemonInstance, daemonPID, selfPID, regIndex, activeOps); verdict {
	case directMatchAllowed:
		return true
	case directMatchVetoed:
		return false
	default: // directMatchAbsent
		if !live.envKnown() {
			return false
		}
		requiredOp := live.envValue(EnvOperationID)
		for _, anc := range liveAncestors {
			switch ancVerdict, _, ancOps := evaluateDaemonDirectWith(anc, daemonInstance, daemonPID, selfPID, regIndex, activeOps); ancVerdict {
			case directMatchAllowed:
				return requiredOp == "" || ancOps[requiredOp]
			case directMatchVetoed:
				return false
			default: // directMatchAbsent
				if !anc.envKnown() {
					return false
				}
				if ancOp := anc.envValue(EnvOperationID); ancOp != "" {
					if requiredOp != "" && ancOp != requiredOp {
						return false
					}
					requiredOp = ancOp
				}
			}
		}
		return false
	}
}

func runDaemonLineageReap(daemonInstance string, daemonPID int, ops lineageReapOps, scopes ...LineageScope) ReapReport {
	if ops.selfPID <= 0 {
		ops.selfPID = os.Getpid()
	}
	if ops.activeOps == nil {
		ops.activeOps = currentActiveOperationIDs
	}
	if ops.snapshotRegistryWith == nil && ops.registry == nil {
		ops.snapshotRegistryWith = snapshotTrackedLineageWithPlatform
	}
	selfPID := ops.selfPID
	if ops.recheckLiveLocked == nil && ops.recheckLive == nil {
		ops.recheckLiveLocked = func(
			live lineageProcessInfo,
			liveAncestors []lineageProcessInfo,
			registryEntries []TrackedLineageEntry,
			activeOps map[string]bool,
		) bool {
			return recheckDaemonLiveProcess(live, liveAncestors, daemonInstance, daemonPID, selfPID, registryEntries, activeOps)
		}
	}
	return runLineageReapWith(func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		registryEntries, activeOps := ops.snapshotRegistryAndActiveOps()
		sel := selectDaemonLineageTargetsWith(daemonInstance, daemonPID, selfPID, registryEntries, activeOps)
		matched, skipped := sel(snapshot, byPID, ancestors)
		return restrictReapTargets(matched, skipped, scopes)
	}, ops)
}

// Preserve the entire process table for ancestor and live-owner vetoes.
// Only narrow eligible targets, on both the initial scan and escalation.
func restrictReapTargets(matched map[int]matchedLineageTarget, skipped int, scopes []LineageScope) (map[int]matchedLineageTarget, int) {
	for _, allow := range scopes {
		for pid, target := range matched {
			if allow == nil || target.info.StartToken == "" || !allow(pid, target.info.StartToken) {
				delete(matched, pid)
				skipped++
			}
		}
	}
	return matched, skipped
}

func reapDaemonLineagePlatform(daemonInstance string, daemonPID int, scopes ...LineageScope) ReapReport {
	report := runDaemonLineageReap(daemonInstance, daemonPID, defaultLineageReapOps(), scopes...)
	pruneAfterReap(report.Survivors)
	return report
}

func selectStaleOrphans(
	currentInstance string,
	currentPID int,
	selfPID int,
	registryEntries []TrackedLineageEntry,
	isAlive func(pid int, byPID map[int]lineageProcessInfo) bool,
) lineageSelector {
	return selectStaleOrphansWith(currentInstance, currentPID, selfPID, registryEntries, currentActiveOperationIDs(), isAlive)
}

func selectStaleOrphansWith(
	currentInstance string,
	currentPID int,
	selfPID int,
	registryEntries []TrackedLineageEntry,
	activeOps map[string]bool,
	isAlive func(pid int, byPID map[int]lineageProcessInfo) bool,
) lineageSelector {
	return func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		matched := make(map[int]matchedLineageTarget)
		skipped := 0
		regIndex := indexRegistryEntriesByIdentity(registryEntries)
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || p.PID == currentPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			verdict, ownership, directOps := evaluateStaleOrphanDirectWith(p, currentInstance, currentPID, selfPID, regIndex, activeOps, byPID, isAlive)
			switch verdict {
			case directMatchAllowed:
				if hasActiveOpInAncestors(collectAncestorInfos(p.PID, byPID), activeOps, regIndex) {
					skipped++
					continue
				}
				matched[p.PID] = matchedLineageTarget{info: p, ownership: ownership, matchedOps: directOps}
			case directMatchVetoed:
				skipped++
			}
		}
		allowChild := func(p lineageProcessInfo, parent matchedLineageTarget) bool {
			if p.PID == currentPID {
				return false
			}
			verdict, _, _ := evaluateStaleOrphanDirectWith(p, currentInstance, currentPID, selfPID, regIndex, activeOps, byPID, isAlive)
			if verdict == directMatchVetoed {
				return false
			}
			if verdict == directMatchAbsent && !p.envKnown() {
				return false
			}
			if !canInheritFromParentOps(p, parent.matchedOps) {
				return false
			}
			if hasActiveOpInAncestors(collectAncestorInfos(p.PID, byPID), activeOps, regIndex) {
				return false
			}
			return true
		}
		expandDescendantsFiltered(snapshot, matched, selfPID, ancestors, allowChild)
		for pid, target := range matched {
			if !IsKillableOwnership(target.ownership) || isProtectedByLiveResidentForTarget(pid, target.info, target.matchedOps, collectAncestorsSlice(pid, byPID), isProtectedByLiveResident) {
				delete(matched, pid)
			}
		}
		return matched, skipped
	}
}

func recheckStaleOrphanLiveProcess(
	live lineageProcessInfo,
	liveAncestors []lineageProcessInfo,
	currentInstance string,
	currentPID, selfPID int,
	registryEntries []TrackedLineageEntry,
	activeOps map[string]bool,
	isAlive func(pid int, byPID map[int]lineageProcessInfo) bool,
) bool {
	regIndex := indexRegistryEntriesByIdentity(registryEntries)
	if hasActiveOpInAncestors(liveAncestors, activeOps, regIndex) {
		return false
	}
	switch verdict, _, _ := evaluateStaleOrphanDirectWith(live, currentInstance, currentPID, selfPID, regIndex, activeOps, nil, isAlive); verdict {
	case directMatchAllowed:
		return true
	case directMatchVetoed:
		return false
	default: // directMatchAbsent
		if !live.envKnown() {
			return false
		}
		requiredOp := live.envValue(EnvOperationID)
		for _, anc := range liveAncestors {
			switch ancVerdict, _, ancOps := evaluateStaleOrphanDirectWith(anc, currentInstance, currentPID, selfPID, regIndex, activeOps, nil, isAlive); ancVerdict {
			case directMatchAllowed:
				return requiredOp == "" || ancOps[requiredOp]
			case directMatchVetoed:
				return false
			default: // directMatchAbsent
				if !anc.envKnown() {
					return false
				}
				if ancOp := anc.envValue(EnvOperationID); ancOp != "" {
					if requiredOp != "" && ancOp != requiredOp {
						return false
					}
					requiredOp = ancOp
				}
			}
		}
		return false
	}
}

func runStaleOrphansReap(currentInstance string, currentPID int, ops lineageReapOps, scopes ...LineageScope) ReapReport {
	if ops.selfPID <= 0 {
		ops.selfPID = os.Getpid()
	}
	if ops.isAlive == nil {
		ops.isAlive = isProcessAliveInHost
	}
	if ops.activeOps == nil {
		ops.activeOps = currentActiveOperationIDs
	}
	if ops.snapshotRegistryWith == nil && ops.registry == nil {
		ops.snapshotRegistryWith = snapshotTrackedLineageWithPlatform
	}
	selfPID := ops.selfPID
	if ops.recheckLiveLocked == nil && ops.recheckLive == nil {
		ops.recheckLiveLocked = func(
			live lineageProcessInfo,
			liveAncestors []lineageProcessInfo,
			registryEntries []TrackedLineageEntry,
			activeOps map[string]bool,
		) bool {
			return recheckStaleOrphanLiveProcess(live, liveAncestors, currentInstance, currentPID, selfPID, registryEntries, activeOps, ops.isAlive)
		}
	}
	return runLineageReapWith(func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		// Record every other live daemon binary so processes belonging to a live
		// sibling or previous daemon (L1 Keep-Alive Hot Update) are strictly preserved.
		otherLiveDaemons := make(map[int]bool)
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || p.PID == currentPID || ancestors[p.PID] {
				continue
			}
			if p.isDaemonBinary() {
				otherLiveDaemons[p.PID] = true
			}
		}
		isOwnerAlive := func(pid int, index map[int]lineageProcessInfo) bool {
			return otherLiveDaemons[pid] || ops.isAlive(pid, index)
		}
		registryEntries, activeOps := ops.snapshotRegistryAndActiveOps()
		selector := selectStaleOrphansWith(currentInstance, currentPID, selfPID, registryEntries, activeOps, isOwnerAlive)
		matched, skipped := selector(snapshot, byPID, ancestors)
		for pid, target := range matched {
			p := target.info
			if p.PID <= 1 || p.PID == selfPID || p.PID == currentPID || ancestors[p.PID] || p.isDaemonBinary() || otherLiveDaemons[p.PID] {
				delete(matched, pid)
				skipped++
			}
		}
		return restrictReapTargets(matched, skipped, scopes)
	}, ops)
}

func reapStaleOrphansPlatform(currentInstance string, currentPID int, _ string, scopes ...LineageScope) ReapReport {
	selfPID := os.Getpid()
	ops := defaultLineageReapOps()
	ops.recheckLiveLocked = func(
		live lineageProcessInfo,
		liveAncestors []lineageProcessInfo,
		registryEntries []TrackedLineageEntry,
		activeOps map[string]bool,
	) bool {
		return recheckStaleOrphanLiveProcess(live, liveAncestors, currentInstance, currentPID, selfPID, registryEntries, activeOps, ops.isAlive)
	}
	report := runLineageReapWith(func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		// Record every other live daemon binary so processes belonging to a live
		// sibling or previous daemon (L1 Keep-Alive Hot Update) are strictly preserved.
		otherLiveDaemons := make(map[int]bool)
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || p.PID == currentPID || ancestors[p.PID] {
				continue
			}
			if p.isDaemonBinary() {
				otherLiveDaemons[p.PID] = true
			}
		}
		isOwnerAlive := func(pid int, index map[int]lineageProcessInfo) bool {
			return otherLiveDaemons[pid] || isProcessAliveInHost(pid, index)
		}
		registryEntries, activeOps := ops.snapshotRegistryAndActiveOps()
		selector := selectStaleOrphansWith(currentInstance, currentPID, selfPID, registryEntries, activeOps, isOwnerAlive)
		matched, skipped := selector(snapshot, byPID, ancestors)
		for pid, target := range matched {
			p := target.info
			if p.PID <= 1 || p.PID == selfPID || p.PID == currentPID || ancestors[p.PID] || p.isDaemonBinary() || otherLiveDaemons[p.PID] {
				delete(matched, pid)
				skipped++
				continue
			}
		}
		return restrictReapTargets(matched, skipped, scopes)
	}, ops)
	pruneAfterReap(report.Survivors)
	return report
}

func pruneDeadLineageEntriesPlatform(entries []TrackedLineageEntry) {
	if len(entries) == 0 {
		return
	}
	pruneAfterReap(nil)
}

func pruneAfterReap(survivors []ReapSurvivor) {
	snapshot, err := snapshotLineageProcesses()
	if err != nil {
		// Do not prune persisted lineage records when live process state cannot be read.
		return
	}
	liveByPID := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		liveByPID[p.PID] = p
	}
	protected := make(map[string]bool, len(survivors))
	for _, surv := range survivors {
		if surv.PID > 1 && surv.StartToken != "" {
			protected[lineageEntryKey(surv.PID, surv.StartToken)] = true
		}
	}
	lineageRegistry.pruneDead(liveByPID, protected, probeProcessIdentity)
}

func isProcessAliveInHost(pid int, byPID map[int]lineageProcessInfo) bool {
	if pid <= 1 {
		return false
	}
	if _, ok := byPID[pid]; ok {
		return true
	}
	err := syscall.Kill(pid, 0)
	return !errors.Is(err, syscall.ESRCH)
}

func buildAncestors(selfPID int, byPID map[int]lineageProcessInfo) map[int]bool {
	ancestors := make(map[int]bool)
	cur := selfPID
	for steps := 0; steps < 128; steps++ {
		info, ok := byPID[cur]
		if !ok || info.PPID <= 1 || info.PPID == cur || ancestors[info.PPID] {
			break
		}
		ancestors[info.PPID] = true
		cur = info.PPID
	}
	return ancestors
}

func walkLiveLineageAncestors(proc lineageProcessInfo, inspect func(int) (lineageProcessInfo, bool)) ([]lineageProcessInfo, []int) {
	var infos []lineageProcessInfo
	var pids []int
	seen := map[int]bool{proc.PID: true}
	curPPID := proc.PPID
	for steps := 0; steps < 128 && curPPID > 1; steps++ {
		if seen[curPPID] {
			break
		}
		seen[curPPID] = true
		pids = append(pids, curPPID)
		anc, ok := inspect(curPPID)
		if !ok {
			break
		}
		infos = append(infos, anc)
		curPPID = anc.PPID
	}
	return infos, pids
}

func walkLiveSelfAncestors(selfPID int, inspect func(int) (lineageProcessInfo, bool)) map[int]bool {
	ancestors := make(map[int]bool)
	cur := selfPID
	for steps := 0; steps < 128 && cur > 1; steps++ {
		info, ok := inspect(cur)
		if !ok || info.PPID <= 1 || info.PPID == cur || ancestors[info.PPID] {
			break
		}
		ancestors[info.PPID] = true
		cur = info.PPID
	}
	return ancestors
}

func expandDescendantsFiltered(
	snapshot []lineageProcessInfo,
	matched map[int]matchedLineageTarget,
	selfPID int,
	ancestors map[int]bool,
	allowChild func(child lineageProcessInfo, parent matchedLineageTarget) bool,
) {
	if len(matched) == 0 {
		return
	}
	for {
		added := false
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			if _, exists := matched[p.PID]; exists {
				continue
			}
			parent, parentMatched := matched[p.PPID]
			if !parentMatched || !IsKillableOwnership(parent.ownership) {
				continue
			}
			if allowChild != nil && !allowChild(p, parent) {
				continue
			}
			matched[p.PID] = matchedLineageTarget{
				info:       p,
				ownership:  OwnershipDaemonDescendant,
				matchedOps: parent.matchedOps,
			}
			added = true
		}
		if !added {
			return
		}
	}
}

func runLineageReapWith(selector lineageSelector, ops lineageReapOps) ReapReport {
	report, _ := runLineageReapDetailed(selector, ops)
	return report
}

func runLineageReapDetailed(selector lineageSelector, ops lineageReapOps) (ReapReport, reapRoundKeys) {
	if ops.selfPID <= 0 {
		ops.selfPID = os.Getpid()
	}
	if ops.signalProc == nil && ops.killPID == nil && ops.signalAtomic == nil {
		ops.signalAtomic = signalVerifiedLineageProcessAtomic
	}
	protectedResident := ops.protectedResidentChecker()
	probeFn := ops.probe
	if probeFn == nil {
		if ops.verify != nil {
			verify := ops.verify
			probeFn = func(pid int, startToken string) ProcessProbeStatus {
				if verify(pid, startToken) {
					return ProbeAlive
				}
				return ProbeExited
			}
		} else {
			probeFn = probeProcessIdentity
		}
	}

	snapshot, err := ops.snapshot()
	if err != nil {
		return ReapReport{
			Remaining: 1,
			Survivors: []ReapSurvivor{{
				Status: ProbeUnknown,
				Code:   "probe_error",
				Reason: "Failed to scan process table: " + err.Error(),
			}},
		}, reapRoundKeys{}
	}
	if len(snapshot) == 0 {
		return ReapReport{}, reapRoundKeys{}
	}
	byPID := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPID[p.PID] = p
	}
	ancestors := buildAncestors(ops.selfPID, byPID)
	targets, skipped := selector(snapshot, byPID, ancestors)
	if len(targets) == 0 {
		return ReapReport{Skipped: skipped}, reapRoundKeys{}
	}

	ownPGID := syscall.Getpgrp()
	initialTargets := make(map[lineageTargetKey]matchedLineageTarget, len(targets))
	for _, t := range targets {
		p := t.info
		if !IsKillableOwnership(t.ownership) || p.PID <= 1 || p.PID == ops.selfPID || p.PID == ownPGID || p.isDaemonBinary() {
			continue
		}
		key := lineageTargetKey{pid: p.PID, startToken: p.StartToken}
		initialTargets[key] = t
	}
	if len(initialTargets) == 0 {
		return ReapReport{Skipped: skipped}, reapRoundKeys{}
	}

	// prepareTargetCheck performs all slow OS inspection (procfs/sysctl/ancestor
	// walk) OUTSIDE lineageRegistry.mu and returns the fast allow closure to run
	// atomically inside the SAME lineageRegistry.mu hold as non-blocking signal
	// delivery.
	prepareTargetCheck := func(target matchedLineageTarget) (func(entries []TrackedLineageEntry, activeOps map[string]bool) bool, bool) {
		pid := target.info.PID
		startToken := target.info.StartToken
		if ops.revalidate != nil {
			if !ops.revalidate(pid, startToken) {
				return nil, false
			}
			return func(_ []TrackedLineageEntry, _ map[string]bool) bool { return true }, true
		}
		if ops.inspectPID != nil {
			live, ok := ops.inspectPID(pid)
			if !liveProcessMatchesKillableIdentity(live, ok, pid, startToken) {
				return nil, false
			}
			if live.PID <= 1 || live.PID == ops.selfPID || live.PID == ownPGID {
				return nil, false
			}
			if walkLiveSelfAncestors(ops.selfPID, ops.inspectPID)[pid] {
				return nil, false
			}
			liveAncInfos, liveAncPIDs := walkLiveLineageAncestors(live, ops.inspectPID)
			liveOpID := live.envValue(EnvOperationID)
			if liveOpID == "" {
				liveOpID = target.info.envValue(EnvOperationID)
			}
			if ops.recheckLive != nil && !ops.recheckLive(live, liveAncInfos) {
				return nil, false
			}
			return func(freshReg []TrackedLineageEntry, freshActive map[string]bool) bool {
				if protectedResident(pid, liveOpID, liveAncPIDs) {
					return false
				}
				if liveOpID == "" && isProtectedByLiveResidentForTarget(pid, live, target.matchedOps, liveAncPIDs, protectedResident) {
					return false
				}
				if ops.recheckLiveLocked != nil {
					return ops.recheckLiveLocked(live, liveAncInfos, freshReg, freshActive)
				}
				if ops.recheckLive != nil {
					return true
				}
				regIndex := indexRegistryEntriesByIdentity(freshReg)
				targetOp := target.info.envValue(EnvOperationID)
				if targetOp != "" && isVetoedByOtherOperation(live, targetOp, liveAncInfos, freshActive, regIndex) {
					return false
				}
				return true
			}, true
		}
		// Fallback when inspectPID is not configured (e.g. unit tests using
		// synthetic snapshot providers): re-run snapshot + selector outside the
		// lock, then run final locked ownership + resident verification inside
		// the same lineageRegistry.mu hold as signal delivery.
		freshSnap, snapErr := ops.snapshot()
		if snapErr != nil || len(freshSnap) == 0 {
			return nil, false
		}
		freshByPID := make(map[int]lineageProcessInfo, len(freshSnap))
		for _, fp := range freshSnap {
			freshByPID[fp.PID] = fp
		}
		freshAncs := buildAncestors(ops.selfPID, freshByPID)
		freshMatched, _ := selector(freshSnap, freshByPID, freshAncs)
		freshTarget, exists := freshMatched[pid]
		if !exists || freshTarget.info.StartToken != startToken || !IsKillableOwnership(freshTarget.ownership) {
			return nil, false
		}
		freshAncInfos := collectAncestorInfos(pid, freshByPID)
		freshAncPIDs := collectAncestorsSlice(pid, freshByPID)
		liveOpID := freshTarget.info.envValue(EnvOperationID)
		if liveOpID == "" {
			liveOpID = target.info.envValue(EnvOperationID)
		}
		if ops.recheckLive != nil && !ops.recheckLive(freshTarget.info, freshAncInfos) {
			return nil, false
		}
		return func(freshReg []TrackedLineageEntry, freshActive map[string]bool) bool {
			if protectedResident(pid, liveOpID, freshAncPIDs) {
				return false
			}
			if liveOpID == "" && isProtectedByLiveResidentForTarget(pid, freshTarget.info, target.matchedOps, freshAncPIDs, protectedResident) {
				return false
			}
			if ops.recheckLiveLocked != nil {
				return ops.recheckLiveLocked(freshTarget.info, freshAncInfos, freshReg, freshActive)
			}
			regIndex := indexRegistryEntriesByIdentity(freshReg)
			targetOp := target.info.envValue(EnvOperationID)
			if targetOp != "" && isVetoedByOtherOperation(freshTarget.info, targetOp, freshAncInfos, freshActive, regIndex) {
				return false
			}
			return true
		}, true
	}

	signalOne := func(target matchedLineageTarget, sig syscall.Signal) bool {
		p := target.info
		if ops.signalProc != nil {
			revalidate := func() bool {
				allow, ok := prepareTargetCheck(target)
				if !ok {
					return false
				}
				allowed := false
				activeFn := ops.activeOpsProvider()
				ops.registryLockProvider()(func(freshReg []TrackedLineageEntry) {
					allowed = allow(freshReg, activeFn())
				})
				return allowed
			}
			return ops.signalProc(p.PID, p.StartToken, sig, revalidate)
		}
		runCritical := func(send func() error) (bool, error) {
			allow, ok := prepareTargetCheck(target)
			if !ok {
				return false, nil
			}
			return ExecuteAtomicVerifiedSignalWith(
				ops.registryLockProvider(),
				ops.activeOpsProvider(),
				allow,
				send,
			)
		}
		if ops.killPID != nil {
			sent, err := runCritical(func() error {
				return ops.killPID(p.PID, sig)
			})
			return sent && err == nil
		}
		signalAtomic := ops.signalAtomic
		if signalAtomic == nil {
			signalAtomic = signalVerifiedLineageProcessAtomic
		}
		sent, err := signalAtomic(p.PID, p.StartToken, sig, runCritical)
		return sent && err == nil
	}

	keys := reapRoundKeys{
		matched:  make(map[lineageTargetKey]bool, len(initialTargets)),
		signaled: make(map[lineageTargetKey]bool, len(initialTargets)),
		killed:   make(map[lineageTargetKey]bool),
	}
	for key := range initialTargets {
		keys.matched[key] = true
	}
	report := ReapReport{
		Matched: len(initialTargets),
		Skipped: skipped,
	}
	sigtermSent := signalVerifiedTargets(initialTargets, byPID, syscall.SIGTERM, ops.selfPID, ownPGID, probeFn, signalOne)
	for key := range sigtermSent {
		keys.signaled[key] = true
	}
	report.Signaled = len(sigtermSent)

	termWait := ops.termGrace
	if !ops.deadline.IsZero() {
		termWait = min(termWait, max(time.Duration(0), time.Until(ops.deadline)))
	}
	waitForTargetsGone(initialTargets, termWait, probeFn)

	// Flush pending watcher commits BEFORE the Round-2 rescan so a replacement
	// child spawned on SIGTERM is visible even when commit is delayed.
	barrierPending := false
	if ops.beforeRescan != nil && !ops.beforeRescan() {
		barrierPending = true
	}

	// Round 2 (SIGKILL): re-scan to re-verify eligibility, but ONLY escalate
	// targets from sigtermSent that ALREADY received SIGTERM in Round 1 and are
	// still alive & eligible. Newly discovered processes are NEVER escalated
	// straight to SIGKILL without first receiving SIGTERM, AND are counted as
	// pending survivors (new_target_pending) so callers run another bounded
	// SIGTERM round instead of treating them as already reaped.
	disqualified := make(map[lineageTargetKey]bool)
	newlyDiscovered := make(map[lineageTargetKey]matchedLineageTarget)
	collectFreshTargets := func(freshTargets map[int]matchedLineageTarget) {
		for _, fresh := range freshTargets {
			p := fresh.info
			if !IsKillableOwnership(fresh.ownership) || p.PID <= 1 || p.PID == ops.selfPID || p.PID == ownPGID || p.isDaemonBinary() {
				continue
			}
			key := lineageTargetKey{pid: p.PID, startToken: p.StartToken}
			if _, existed := initialTargets[key]; existed {
				continue
			}
			if _, seen := newlyDiscovered[key]; !seen {
				newlyDiscovered[key] = fresh
				keys.matched[key] = true
			}
		}
	}
	rescan, rescanErr := ops.snapshot()
	var postKillErr error
	if rescanErr == nil && len(rescan) > 0 {
		rescanByPID := make(map[int]lineageProcessInfo, len(rescan))
		for _, p := range rescan {
			rescanByPID[p.PID] = p
		}
		rescanAncestors := buildAncestors(ops.selfPID, rescanByPID)
		freshTargets, _ := selector(rescan, rescanByPID, rescanAncestors)
		collectFreshTargets(freshTargets)

		escalate := make(map[lineageTargetKey]matchedLineageTarget)
		for key := range sigtermSent {
			fresh, stillEligible := freshTargets[key.pid]
			if !stillEligible || fresh.info.StartToken != key.startToken || !IsKillableOwnership(fresh.ownership) {
				disqualified[key] = true
				continue
			}
			if probeFn(key.pid, key.startToken) != ProbeAlive {
				continue
			}
			escalate[key] = fresh
		}
		if len(escalate) > 0 {
			killed := signalVerifiedTargets(escalate, rescanByPID, syscall.SIGKILL, ops.selfPID, ownPGID, probeFn, signalOne)
			for key := range killed {
				keys.killed[key] = true
			}
			report.Killed = len(killed)
			killWait := ops.killGrace
			if !ops.deadline.IsZero() {
				killWait = min(killWait, max(time.Duration(0), time.Until(ops.deadline)))
			}
			waitForTargetsGone(escalate, killWait, probeFn)
			if len(killed) > 0 {
				if ops.beforeRescan != nil && !ops.beforeRescan() {
					barrierPending = true
				}
				var postKillSnap []lineageProcessInfo
				postKillSnap, postKillErr = ops.snapshot()
				if postKillErr == nil && len(postKillSnap) > 0 {
					postByPID := make(map[int]lineageProcessInfo, len(postKillSnap))
					for _, p := range postKillSnap {
						postByPID[p.PID] = p
					}
					postAncestors := buildAncestors(ops.selfPID, postByPID)
					postFresh, _ := selector(postKillSnap, postByPID, postAncestors)
					collectFreshTargets(postFresh)
				}
			}
		}
	}
	report.Matched += len(newlyDiscovered)

	// Independent final per-target identity verification across ALL deduplicated
	// Round-1 targets AND any newly discovered Round-2 targets: NEVER infer
	// Remaining==0 from a failed or filtered rescan, NEVER drop newly spawned
	// replacement children, and NEVER treat ProbeUnknown read errors as exited.
	for key, target := range initialTargets {
		status := probeFn(target.info.PID, target.info.StartToken)
		switch status {
		case ProbeExited:
			// Confirmed gone.
		case ProbeAlive:
			code := "process_still_alive"
			reason := "Process remained alive after termination signals"
			if rescanErr != nil {
				code = "rescan_failed"
				reason = "Process remained alive after rescan error prevented escalation"
			} else if disqualified[key] || !sigtermSent[key] {
				code = "target_protected"
				reason = "Process remained alive after becoming ineligible for termination"
			}
			report.Remaining++
			report.Survivors = append(report.Survivors, ReapSurvivor{
				PID:        target.info.PID,
				StartToken: target.info.StartToken,
				Status:     ProbeAlive,
				Code:       code,
				Reason:     reason,
			})
		default:
			report.Remaining++
			report.Survivors = append(report.Survivors, ReapSurvivor{
				PID:        target.info.PID,
				StartToken: target.info.StartToken,
				Status:     ProbeUnknown,
				Code:       "probe_error",
				Reason:     "Unable to verify process exit due to probe error",
			})
		}
	}
	for _, target := range newlyDiscovered {
		status := probeFn(target.info.PID, target.info.StartToken)
		switch status {
		case ProbeExited:
			// Already exited before round end.
		case ProbeAlive:
			report.Remaining++
			report.Survivors = append(report.Survivors, ReapSurvivor{
				PID:        target.info.PID,
				StartToken: target.info.StartToken,
				Status:     ProbeAlive,
				Code:       "new_target_pending",
				Reason:     "Newly discovered descendant requires its own termination round",
			})
		default:
			report.Remaining++
			report.Survivors = append(report.Survivors, ReapSurvivor{
				PID:        target.info.PID,
				StartToken: target.info.StartToken,
				Status:     ProbeUnknown,
				Code:       "probe_error",
				Reason:     "Unable to verify newly discovered process exit due to probe error",
			})
		}
	}
	if barrierPending {
		report.Remaining++
		report.Survivors = append(report.Survivors, ReapSurvivor{
			Status: ProbeUnknown,
			Code:   "watcher_barrier_pending",
			Reason: "Watcher barrier timed out before descendant rescan completed",
		})
	} else if report.Remaining == 0 && (rescanErr != nil || postKillErr != nil) {
		scanErr := rescanErr
		if scanErr == nil {
			scanErr = postKillErr
		}
		report.Remaining++
		report.Survivors = append(report.Survivors, ReapSurvivor{
			Status: ProbeUnknown,
			Code:   "probe_error",
			Reason: "Failed to rescan process table for replacement descendants: " + scanErr.Error(),
		})
	}
	return report, keys
}

func signalVerifiedTargets(
	targets map[lineageTargetKey]matchedLineageTarget,
	byPID map[int]lineageProcessInfo,
	sig syscall.Signal,
	selfPID int,
	ownPGID int,
	probeFn func(pid int, startToken string) ProcessProbeStatus,
	signalOne func(target matchedLineageTarget, sig syscall.Signal) bool,
) map[lineageTargetKey]bool {
	checkIdentity := func(pid int, startToken string) bool {
		if probeFn != nil {
			return probeFn(pid, startToken) == ProbeAlive
		}
		return verifyProcessIdentity(pid, startToken)
	}
	// Signal leaves first (deepest ancestor depth first) so parent processes do
	// not exit and reparent live children to PID 1 before leaves are signaled.
	type orderedTarget struct {
		key    lineageTargetKey
		target matchedLineageTarget
		depth  int
	}
	ordered := make([]orderedTarget, 0, len(targets))
	for key, target := range targets {
		ordered = append(ordered, orderedTarget{
			key:    key,
			target: target,
			depth:  len(collectAncestorInfos(target.info.PID, byPID)),
		})
	}
	slices.SortStableFunc(ordered, func(a, b orderedTarget) int {
		if a.depth != b.depth {
			return b.depth - a.depth
		}
		return b.target.info.PID - a.target.info.PID
	})

	sent := make(map[lineageTargetKey]bool, len(targets))
	for _, item := range ordered {
		p := item.target.info
		if !IsKillableOwnership(item.target.ownership) {
			continue
		}
		if p.PID <= 1 || p.PID == selfPID || p.PID == ownPGID || p.isDaemonBinary() {
			continue
		}
		if !checkIdentity(p.PID, p.StartToken) {
			continue
		}
		if signalOne(item.target, sig) {
			sent[item.key] = true
		}
	}
	return sent
}

func waitForTargetsGone(targets map[lineageTargetKey]matchedLineageTarget, budget time.Duration, probeFn func(pid int, startToken string) ProcessProbeStatus) {
	if len(targets) == 0 || budget <= 0 {
		return
	}
	deadline := time.Now().Add(budget)
	for {
		anyNotExited := false
		for _, target := range targets {
			if probeFn(target.info.PID, target.info.StartToken) != ProbeExited {
				anyNotExited = true
				break
			}
		}
		if !anyNotExited || !time.Now().Before(deadline) {
			return
		}
		remaining := time.Until(deadline)
		sleep := lineagePollInterval
		if remaining < sleep {
			sleep = remaining
		}
		time.Sleep(sleep)
	}
}
