//go:build darwin || linux

package process

import (
	"errors"
	"os"
	"strconv"
	"syscall"
	"time"
)

const (
	lineageTermGrace    = 250 * time.Millisecond
	lineageKillGrace    = 300 * time.Millisecond
	lineagePollInterval = 20 * time.Millisecond
)

type matchedLineageTarget struct {
	info      lineageProcessInfo
	ownership OwnershipSource
}

type lineageTargetKey struct {
	pid        int
	startToken string
}

type lineageSelector func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int)

type verifiedProcessSignaler func(pid int, startToken string, sig syscall.Signal, revalidate func() bool) bool

type atomicProcessSignaler func(pid int, expectedStartToken string, sig syscall.Signal, runCritical func(send func() bool) bool) bool

type lineageReapOps struct {
	selfPID              int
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
	signalProc           verifiedProcessSignaler
	signalAtomic         atomicProcessSignaler
	killPID              func(pid int, sig syscall.Signal) error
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

func hasForeignOrMissingOwnerDaemonWith(
	p lineageProcessInfo,
	selfPID int,
	currentInstance string,
	byPID map[int]lineageProcessInfo,
	isAlive func(pid int, index map[int]lineageProcessInfo) bool,
) bool {
	if !p.isManaged() {
		return false
	}
	ownerInst := p.envValue(EnvDaemonInstance)
	ownerPID, pidErr := strconv.Atoi(p.envValue(EnvDaemonPID))
	// Unified conservative invariant: ANY managed process missing a valid
	// ownerPID (> 1) MUST be rejected from reaping, even with same/missing
	// daemon instance tag and PPID == 1.
	if pidErr != nil || ownerPID <= 1 {
		return true
	}
	if ownerInst != "" && currentInstance != "" && ownerInst != currentInstance {
		return ownerPID != selfPID && isAlive(ownerPID, byPID)
	}
	if ownerPID != selfPID {
		return isAlive(ownerPID, byPID)
	}
	return false
}

func collectAncestorsSlice(pid int, byPID map[int]lineageProcessInfo) []int {
	var out []int
	seen := make(map[int]bool)
	cur := pid
	for steps := 0; steps < 128; steps++ {
		info, ok := byPID[cur]
		if !ok || info.PPID <= 1 || info.PPID == cur || seen[info.PPID] {
			break
		}
		seen[info.PPID] = true
		out = append(out, info.PPID)
		cur = info.PPID
	}
	return out
}

func collectAncestorInfos(pid int, byPID map[int]lineageProcessInfo) []lineageProcessInfo {
	var out []lineageProcessInfo
	seen := make(map[int]bool)
	cur := pid
	for steps := 0; steps < 128; steps++ {
		info, ok := byPID[cur]
		if !ok || info.PPID <= 1 || info.PPID == cur || seen[info.PPID] {
			break
		}
		seen[info.PPID] = true
		anc, ancOK := byPID[info.PPID]
		if !ancOK {
			break
		}
		out = append(out, anc)
		cur = info.PPID
	}
	return out
}

func indexRegistryEntriesByIdentity(entries []TrackedLineageEntry) map[lineageTargetKey][]TrackedLineageEntry {
	if len(entries) == 0 {
		return nil
	}
	out := make(map[lineageTargetKey][]TrackedLineageEntry, len(entries))
	for _, entry := range entries {
		if entry.PID <= 1 || entry.StartToken == "" {
			continue
		}
		key := lineageTargetKey{pid: entry.PID, startToken: entry.StartToken}
		out[key] = append(out[key], entry)
	}
	return out
}

func hasOtherOpEnv(p lineageProcessInfo, targetOpID string) bool {
	liveOp := p.envValue(EnvOperationID)
	return liveOp != "" && liveOp != targetOpID
}

func hasOtherActiveOpEnv(p lineageProcessInfo, targetOpID string, activeOps map[string]bool) bool {
	if len(activeOps) == 0 {
		return false
	}
	liveOp := p.envValue(EnvOperationID)
	return liveOp != "" && liveOp != targetOpID && activeOps[liveOp]
}

func hasOtherActiveRegistryOp(
	pid int,
	startToken string,
	targetOpID string,
	activeOps map[string]bool,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
) bool {
	if len(activeOps) == 0 {
		return false
	}
	for _, entry := range trackedEntriesForTarget(regIndex, pid, startToken) {
		if entry.OperationID != "" && entry.OperationID != targetOpID && activeOps[entry.OperationID] {
			return true
		}
	}
	return false
}

// isVetoedByOtherOperation enforces the cross-operation veto invariant: any
// process whose live LINGERX_OP_ID is non-empty and differs from targetOpID,
// whose (PID, StartToken) is tracked under another currently active operation,
// or whose managed ancestor chain belongs to another currently active operation
// MUST be excluded from targetOpID reaping regardless of stale registry records
// or older ancestor derivation.
func isVetoedByOtherOperation(
	p lineageProcessInfo,
	targetOpID string,
	ancestorInfos []lineageProcessInfo,
	activeOps map[string]bool,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
) bool {
	if hasOtherOpEnv(p, targetOpID) {
		return true
	}
	if hasOtherActiveRegistryOp(p.PID, p.StartToken, targetOpID, activeOps, regIndex) {
		return true
	}
	for _, anc := range ancestorInfos {
		if hasOtherActiveOpEnv(anc, targetOpID, activeOps) {
			return true
		}
		if hasOtherActiveRegistryOp(anc.PID, anc.StartToken, targetOpID, activeOps, regIndex) {
			return true
		}
	}
	return false
}

type directMatchVerdict int

const (
	directMatchAbsent directMatchVerdict = iota
	directMatchAllowed
	directMatchVetoed
)

func hasRegistryEntryForOp(
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
	pid int,
	startToken string,
	opID string,
) bool {
	for _, entry := range trackedEntriesForTarget(regIndex, pid, startToken) {
		if entry.OperationID == opID {
			return true
		}
	}
	return false
}

func evaluateOperationDirectWith(
	p lineageProcessInfo,
	opID string,
	currentInstance string,
	selfPID int,
	activeOps map[string]bool,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
	byPID map[int]lineageProcessInfo,
	isAlive func(pid int, byPID map[int]lineageProcessInfo) bool,
) (directMatchVerdict, OwnershipSource) {
	if p.PID <= 1 || p.PID == selfPID || p.isDaemonBinary() {
		return directMatchVetoed, OwnershipNone
	}
	if isAlive == nil {
		isAlive = isProcessAliveInHost
	}
	// Live non-empty LINGERX_OP_ID != targetOpID unconditionally vetoes stale
	// registry entries or ancestor derivation (including partial/corrupted env
	// blocks that preserved LINGERX_OP_ID=B alongside EnvReadFailed=true).
	if hasOtherOpEnv(p, opID) {
		return directMatchVetoed, OwnershipNone
	}
	if hasOtherActiveRegistryOp(p.PID, p.StartToken, opID, activeOps, regIndex) {
		return directMatchVetoed, OwnershipNone
	}
	if hasForeignOrMissingOwnerDaemonWith(p, selfPID, currentInstance, byPID, isAlive) {
		return directMatchVetoed, OwnershipNone
	}
	if !p.isManaged() {
		if gotPID := p.envValue(EnvDaemonPID); gotPID != "" {
			if ownerPID, err := strconv.Atoi(gotPID); err != nil || ownerPID <= 1 || (ownerPID != selfPID && isAlive(ownerPID, byPID)) {
				return directMatchVetoed, OwnershipNone
			}
		}
	}

	hasAllowedRegistry := false
	for _, entry := range trackedEntriesForTarget(regIndex, p.PID, p.StartToken) {
		if entry.DaemonPID <= 1 {
			return directMatchVetoed, OwnershipNone
		}
		if entry.DaemonInstance != "" && currentInstance != "" && entry.DaemonInstance != currentInstance {
			if entry.DaemonPID != selfPID && isAlive(entry.DaemonPID, byPID) {
				return directMatchVetoed, OwnershipNone
			}
		} else if entry.DaemonPID != selfPID && isAlive(entry.DaemonPID, byPID) {
			return directMatchVetoed, OwnershipNone
		}
		if entry.OperationID == opID {
			hasAllowedRegistry = true
		}
	}

	if p.isManaged() && p.envValue(EnvOperationID) == opID {
		return directMatchAllowed, OwnershipManagedEnv
	}
	if hasAllowedRegistry {
		return directMatchAllowed, OwnershipNativeLease
	}
	return directMatchAbsent, OwnershipNone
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
				matched[p.PID] = matchedLineageTarget{info: p, ownership: ownership}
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
		allowChild := func(p lineageProcessInfo) bool {
			verdict, _ := evaluateOperationDirectWith(p, opID, currentInstance, selfPID, activeOps, regIndex, byPID, isAlive)
			if verdict == directMatchVetoed {
				return false
			}
			if verdict == directMatchAbsent && !p.envKnown() {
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

func runOperationLineageReap(opID, currentInstance string, ops lineageReapOps) ReapReport {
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
	return runLineageReapWith(func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		registryEntries, activeOps := ops.snapshotRegistryAndActiveOps()
		sel := selectOperationLineageTargetsWith(opID, currentInstance, selfPID, registryEntries, ops.isAlive, activeOps)
		return sel(snapshot, byPID, ancestors)
	}, ops)
}

func reapOperationLineagePlatform(opID, _ string) ReapReport {
	report := runOperationLineageReap(opID, CurrentDaemonInstanceID(), defaultLineageReapOps())
	pruneAfterReap(report.Survivors)
	return report
}

func evaluateDaemonDirectWith(
	p lineageProcessInfo,
	daemonInstance string,
	daemonPID, selfPID int,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
) (directMatchVerdict, OwnershipSource) {
	if p.PID <= 1 || p.PID == selfPID || p.isDaemonBinary() {
		return directMatchVetoed, OwnershipNone
	}
	wantPID := strconv.Itoa(daemonPID)

	// Check ALL registry entries for (p.PID, p.StartToken): ANY record owned by
	// another daemon instance/PID or missing a valid DaemonPID is an
	// unconditional hard veto so ancestor authorization can never override it.
	hasAllowedRegistry := false
	for _, entry := range trackedEntriesForTarget(regIndex, p.PID, p.StartToken) {
		if entry.DaemonPID <= 1 || entry.DaemonInstance != daemonInstance || (daemonPID > 1 && entry.DaemonPID != daemonPID) {
			return directMatchVetoed, OwnershipNone
		}
		hasAllowedRegistry = true
	}

	hasAllowedEnv := false
	if p.isManaged() {
		if p.envValue(EnvDaemonInstance) != daemonInstance {
			return directMatchVetoed, OwnershipNone
		}
		gotPID := p.envValue(EnvDaemonPID)
		if parsedPID, err := strconv.Atoi(gotPID); err != nil || parsedPID <= 1 || (daemonPID > 1 && gotPID != wantPID) {
			return directMatchVetoed, OwnershipNone
		}
		hasAllowedEnv = true
	} else {
		if ownerInst := p.envValue(EnvDaemonInstance); ownerInst != "" && ownerInst != daemonInstance {
			return directMatchVetoed, OwnershipNone
		}
		if gotPID := p.envValue(EnvDaemonPID); gotPID != "" {
			if parsedPID, err := strconv.Atoi(gotPID); err != nil || parsedPID <= 1 || (daemonPID > 1 && gotPID != wantPID) {
				return directMatchVetoed, OwnershipNone
			}
		}
	}

	if hasAllowedEnv {
		return directMatchAllowed, OwnershipManagedEnv
	}
	if hasAllowedRegistry {
		return directMatchAllowed, OwnershipNativeLease
	}
	return directMatchAbsent, OwnershipNone
}

func selectDaemonLineageTargets(
	daemonInstance string,
	daemonPID, selfPID int,
	registryEntries []TrackedLineageEntry,
) lineageSelector {
	return func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		matched := make(map[int]matchedLineageTarget)
		skipped := 0
		regIndex := indexRegistryEntriesByIdentity(registryEntries)
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			verdict, ownership := evaluateDaemonDirectWith(p, daemonInstance, daemonPID, selfPID, regIndex)
			switch verdict {
			case directMatchAllowed:
				matched[p.PID] = matchedLineageTarget{info: p, ownership: ownership}
			case directMatchVetoed:
				skipped++
			}
		}
		allowChild := func(p lineageProcessInfo) bool {
			verdict, _ := evaluateDaemonDirectWith(p, daemonInstance, daemonPID, selfPID, regIndex)
			if verdict == directMatchVetoed {
				return false
			}
			if verdict == directMatchAbsent && !p.envKnown() {
				return false
			}
			return true
		}
		expandDescendantsFiltered(snapshot, matched, selfPID, ancestors, allowChild)
		for pid, target := range matched {
			if !IsKillableOwnership(target.ownership) || isProtectedByLiveResident(pid, target.info.envValue(EnvOperationID), collectAncestorsSlice(pid, byPID)) {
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
) bool {
	regIndex := indexRegistryEntriesByIdentity(registryEntries)
	switch verdict, _ := evaluateDaemonDirectWith(live, daemonInstance, daemonPID, selfPID, regIndex); verdict {
	case directMatchAllowed:
		return true
	case directMatchVetoed:
		return false
	default: // directMatchAbsent
		if !live.envKnown() {
			return false
		}
		for _, anc := range liveAncestors {
			switch ancVerdict, _ := evaluateDaemonDirectWith(anc, daemonInstance, daemonPID, selfPID, regIndex); ancVerdict {
			case directMatchAllowed:
				return true
			case directMatchVetoed:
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

func runDaemonLineageReap(daemonInstance string, daemonPID int, ops lineageReapOps) ReapReport {
	if ops.selfPID <= 0 {
		ops.selfPID = os.Getpid()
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
			_ map[string]bool,
		) bool {
			return recheckDaemonLiveProcess(live, liveAncestors, daemonInstance, daemonPID, selfPID, registryEntries)
		}
	}
	return runLineageReapWith(func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		registryEntries, _ := ops.snapshotRegistryAndActiveOps()
		sel := selectDaemonLineageTargets(daemonInstance, daemonPID, selfPID, registryEntries)
		return sel(snapshot, byPID, ancestors)
	}, ops)
}

func reapDaemonLineagePlatform(daemonInstance string, daemonPID int) ReapReport {
	report := runDaemonLineageReap(daemonInstance, daemonPID, defaultLineageReapOps())
	pruneAfterReap(report.Survivors)
	return report
}

func evaluateStaleOrphanDirectWith(
	p lineageProcessInfo,
	currentInstance string,
	currentPID, selfPID int,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
	activeOps map[string]bool,
	byPID map[int]lineageProcessInfo,
	isAlive func(pid int, byPID map[int]lineageProcessInfo) bool,
) (directMatchVerdict, OwnershipSource) {
	if p.PID <= 1 || p.PID == selfPID || p.PID == currentPID || p.isDaemonBinary() {
		return directMatchVetoed, OwnershipNone
	}
	if isAlive == nil {
		isAlive = isProcessAliveInHost
	}

	// Check ALL registry entries for (p.PID, p.StartToken) first: ANY record
	// owned by the current daemon, an active operation, a still-alive daemon,
	// or missing an authoritative dead DaemonPID is an unconditional hard veto.
	hasAllowedRegistry := false
	for _, entry := range trackedEntriesForTarget(regIndex, p.PID, p.StartToken) {
		if entry.DaemonPID <= 1 || entry.DaemonPID == selfPID || entry.DaemonPID == currentPID {
			return directMatchVetoed, OwnershipNone
		}
		if entry.DaemonInstance != "" && currentInstance != "" && entry.DaemonInstance == currentInstance && entry.DaemonPID == currentPID {
			return directMatchVetoed, OwnershipNone
		}
		if entry.OperationID != "" && activeOps[entry.OperationID] {
			return directMatchVetoed, OwnershipNone
		}
		if isAlive(entry.DaemonPID, byPID) {
			return directMatchVetoed, OwnershipNone
		}
		hasAllowedRegistry = true
	}

	// Any process carrying an active operation ID (even in a partial/corrupted
	// env block without LINGERX_MANAGED=1) triggers an unconditional hard veto.
	if opID := p.envValue(EnvOperationID); opID != "" && activeOps[opID] {
		return directMatchVetoed, OwnershipNone
	}

	hasAllowedEnv := false
	if p.isManaged() {
		ownerInst := p.envValue(EnvDaemonInstance)
		ownerPID, err := strconv.Atoi(p.envValue(EnvDaemonPID))
		if err != nil || ownerPID <= 1 || ownerPID == selfPID || ownerPID == currentPID {
			return directMatchVetoed, OwnershipNone
		}
		if ownerInst != "" && currentInstance != "" && ownerInst == currentInstance && ownerPID == currentPID {
			return directMatchVetoed, OwnershipNone
		}
		if isAlive(ownerPID, byPID) {
			return directMatchVetoed, OwnershipNone
		}
		hasAllowedEnv = true
	} else if gotPID := p.envValue(EnvDaemonPID); gotPID != "" {
		if ownerPID, err := strconv.Atoi(gotPID); err != nil || ownerPID <= 1 || ownerPID == selfPID || ownerPID == currentPID || isAlive(ownerPID, byPID) {
			return directMatchVetoed, OwnershipNone
		}
	}

	if hasAllowedEnv {
		return directMatchAllowed, OwnershipManagedEnv
	}
	if hasAllowedRegistry {
		return directMatchAllowed, OwnershipNativeLease
	}
	return directMatchAbsent, OwnershipNone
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
			verdict, ownership := evaluateStaleOrphanDirectWith(p, currentInstance, currentPID, selfPID, regIndex, activeOps, byPID, isAlive)
			switch verdict {
			case directMatchAllowed:
				matched[p.PID] = matchedLineageTarget{info: p, ownership: ownership}
			case directMatchVetoed:
				skipped++
			}
		}
		allowChild := func(p lineageProcessInfo) bool {
			if p.PID == currentPID {
				return false
			}
			verdict, _ := evaluateStaleOrphanDirectWith(p, currentInstance, currentPID, selfPID, regIndex, activeOps, byPID, isAlive)
			if verdict == directMatchVetoed {
				return false
			}
			if verdict == directMatchAbsent && !p.envKnown() {
				return false
			}
			return true
		}
		expandDescendantsFiltered(snapshot, matched, selfPID, ancestors, allowChild)
		for pid, target := range matched {
			if !IsKillableOwnership(target.ownership) || isProtectedByLiveResident(pid, target.info.envValue(EnvOperationID), collectAncestorsSlice(pid, byPID)) {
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
	switch verdict, _ := evaluateStaleOrphanDirectWith(live, currentInstance, currentPID, selfPID, regIndex, activeOps, nil, isAlive); verdict {
	case directMatchAllowed:
		return true
	case directMatchVetoed:
		return false
	default: // directMatchAbsent
		if !live.envKnown() {
			return false
		}
		for _, anc := range liveAncestors {
			switch ancVerdict, _ := evaluateStaleOrphanDirectWith(anc, currentInstance, currentPID, selfPID, regIndex, activeOps, nil, isAlive); ancVerdict {
			case directMatchAllowed:
				return true
			case directMatchVetoed:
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

func runStaleOrphansReap(currentInstance string, currentPID int, ops lineageReapOps) ReapReport {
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
				continue
			}
		}
		return matched, skipped
	}, ops)
}

func reapStaleOrphansPlatform(currentInstance string, currentPID int, _ string) ReapReport {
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
		return matched, skipped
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
	allowChild func(lineageProcessInfo) bool,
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
			if allowChild != nil && !allowChild(p) {
				continue
			}
			matched[p.PID] = matchedLineageTarget{info: p, ownership: OwnershipDaemonDescendant}
			added = true
		}
		if !added {
			return
		}
	}
}

func runLineageReapWith(selector lineageSelector, ops lineageReapOps) ReapReport {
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
		}
	}
	if len(snapshot) == 0 {
		return ReapReport{}
	}
	byPID := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPID[p.PID] = p
	}
	ancestors := buildAncestors(ops.selfPID, byPID)
	targets, skipped := selector(snapshot, byPID, ancestors)
	if len(targets) == 0 {
		return ReapReport{Skipped: skipped}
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
		return ReapReport{Skipped: skipped}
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
		runCritical := func(send func() bool) bool {
			allow, ok := prepareTargetCheck(target)
			if !ok {
				return false
			}
			delivered := false
			_, _ = ExecuteAtomicVerifiedSignalWith(
				ops.registryLockProvider(),
				ops.activeOpsProvider(),
				allow,
				func() error {
					delivered = send()
					return nil
				},
			)
			return delivered
		}
		if ops.killPID != nil {
			return runCritical(func() bool {
				return ops.killPID(p.PID, sig) == nil
			})
		}
		signalAtomic := ops.signalAtomic
		if signalAtomic == nil {
			signalAtomic = signalVerifiedLineageProcessAtomic
		}
		return signalAtomic(p.PID, p.StartToken, sig, runCritical)
	}

	report := ReapReport{
		Matched: len(initialTargets),
		Skipped: skipped,
	}
	sigtermSent := signalVerifiedTargets(initialTargets, syscall.SIGTERM, ops.selfPID, ownPGID, probeFn, signalOne)
	report.Signaled = len(sigtermSent)

	waitForTargetsGone(initialTargets, ops.termGrace, probeFn)

	// Round 2 (SIGKILL): re-scan to re-verify eligibility, but ONLY escalate
	// targets from sigtermSent that ALREADY received SIGTERM in Round 1 and are
	// still alive & eligible. Newly discovered processes are NEVER escalated
	// straight to SIGKILL without first receiving SIGTERM.
	disqualified := make(map[lineageTargetKey]bool)
	rescan, rescanErr := ops.snapshot()
	if rescanErr == nil && len(rescan) > 0 {
		rescanByPID := make(map[int]lineageProcessInfo, len(rescan))
		for _, p := range rescan {
			rescanByPID[p.PID] = p
		}
		rescanAncestors := buildAncestors(ops.selfPID, rescanByPID)
		freshTargets, _ := selector(rescan, rescanByPID, rescanAncestors)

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
			killed := signalVerifiedTargets(escalate, syscall.SIGKILL, ops.selfPID, ownPGID, probeFn, signalOne)
			report.Killed = len(killed)
			waitForTargetsGone(escalate, ops.killGrace, probeFn)
		}
	}

	// Independent final per-target identity verification across ALL deduplicated
	// Round-1 targets: NEVER infer Remaining==0 from a failed or filtered rescan,
	// and NEVER treat ProbeUnknown read errors as exited.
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
	return report
}

func signalVerifiedTargets(
	targets map[lineageTargetKey]matchedLineageTarget,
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
	sent := make(map[lineageTargetKey]bool, len(targets))
	for key, target := range targets {
		p := target.info
		if !IsKillableOwnership(target.ownership) {
			continue
		}
		if p.PID <= 1 || p.PID == selfPID || p.PID == ownPGID || p.isDaemonBinary() {
			continue
		}
		if !checkIdentity(p.PID, p.StartToken) {
			continue
		}
		if signalOne(target, sig) {
			sent[key] = true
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
