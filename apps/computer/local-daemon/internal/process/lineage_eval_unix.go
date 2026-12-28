//go:build darwin || linux

package process

import "strconv"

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

func hasOtherLaunchEnv(p lineageProcessInfo, targetLaunchID string) bool {
	if targetLaunchID == "" {
		return false
	}
	liveLaunch := p.envValue(EnvLaunchID)
	return liveLaunch != "" && liveLaunch != targetLaunchID
}

func hasOtherRegistryLaunch(
	pid int,
	startToken string,
	targetLaunchID string,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
) bool {
	if targetLaunchID == "" || len(regIndex) == 0 {
		return false
	}
	for _, entry := range trackedEntriesForTarget(regIndex, pid, startToken) {
		if entry.LaunchID != "" && entry.LaunchID != targetLaunchID {
			return true
		}
	}
	return false
}

func hasRegistryEntryForLaunch(
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
	pid int,
	startToken string,
	launchID string,
	opID string,
	targetInstance string,
	targetPID int,
) bool {
	if launchID == "" || pid <= 1 || startToken == "" || len(regIndex) == 0 {
		return false
	}
	for _, entry := range trackedEntriesForTarget(regIndex, pid, startToken) {
		if entry.LaunchID != launchID {
			continue
		}
		if entry.DaemonPID <= 1 || (targetPID > 1 && entry.DaemonPID != targetPID) {
			continue
		}
		if targetInstance != "" && entry.DaemonInstance != targetInstance {
			continue
		}
		if opID != "" && entry.OperationID != opID {
			continue
		}
		return true
	}
	return false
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

func canInheritFromParentOps(child lineageProcessInfo, parentOps map[string]bool) bool {
	childOp := child.envValue(EnvOperationID)
	if childOp == "" {
		return true
	}
	return parentOps[childOp]
}

func hasActiveOpInAncestors(
	ancestorInfos []lineageProcessInfo,
	activeOps map[string]bool,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
) bool {
	if len(activeOps) == 0 {
		return false
	}
	for _, anc := range ancestorInfos {
		if ancOp := anc.envValue(EnvOperationID); ancOp != "" && activeOps[ancOp] {
			return true
		}
		if hasOtherActiveRegistryOp(anc.PID, anc.StartToken, "", activeOps, regIndex) {
			return true
		}
	}
	return false
}

func isProtectedByLiveResidentForTarget(
	pid int,
	info lineageProcessInfo,
	matchedOps map[string]bool,
	ancPIDs []int,
	checker func(pid int, opID string, ancestorPIDs []int) bool,
) bool {
	if checker == nil {
		return false
	}
	liveOp := info.envValue(EnvOperationID)
	if checker(pid, liveOp, ancPIDs) {
		return true
	}
	if liveOp == "" {
		for op := range matchedOps {
			if op != "" && checker(pid, op, ancPIDs) {
				return true
			}
		}
	}
	return false
}

// isVetoedByOtherOperation enforces the cross-operation veto invariant: any
// process whose live LINGERX_OP_ID is non-empty and differs from targetOpID,
// whose environment carries conflicting LINGERX_* tags, whose (PID, StartToken)
// is tracked under another currently active operation, or whose managed
// ancestor chain belongs to another currently active operation MUST be excluded
// from targetOpID reaping regardless of stale registry records or older
// ancestor derivation.
func isVetoedByOtherOperation(
	p lineageProcessInfo,
	targetOpID string,
	ancestorInfos []lineageProcessInfo,
	activeOps map[string]bool,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
) bool {
	if p.EnvTagConflict {
		return true
	}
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

func evaluateLaunchDirectWith(
	p lineageProcessInfo,
	launchID string,
	opID string,
	rootPID int,
	rootStartToken string,
	currentInstance string,
	selfPID int,
	activeOps map[string]bool,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
	byPID map[int]lineageProcessInfo,
	isAlive func(pid int, byPID map[int]lineageProcessInfo) bool,
) (directMatchVerdict, OwnershipSource) {
	if launchID == "" || p.PID <= 1 || p.PID == selfPID || p.isDaemonBinary() || p.EnvTagConflict {
		return directMatchVetoed, OwnershipNone
	}
	if isAlive == nil {
		isAlive = isProcessAliveInHost
	}
	if hasOtherLaunchEnv(p, launchID) {
		return directMatchVetoed, OwnershipNone
	}
	if hasOtherRegistryLaunch(p.PID, p.StartToken, launchID, regIndex) {
		return directMatchVetoed, OwnershipNone
	}
	if opID != "" && hasOtherOpEnv(p, opID) {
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
		} else if ownerInst := p.envValue(EnvDaemonInstance); ownerInst != "" && currentInstance != "" && ownerInst != currentInstance {
			return directMatchVetoed, OwnershipNone
		}
	}

	hasAllowedRegistry := false
	for _, entry := range trackedEntriesForTarget(regIndex, p.PID, p.StartToken) {
		if entry.DaemonPID <= 1 {
			return directMatchVetoed, OwnershipNone
		}
		// Launch-specific reaping belongs strictly to the current running
		// daemon instance and operation; persisted records from an older or
		// foreign daemon instance (even when its numeric PID matched after a
		// restart) must never be claimed here (stale-orphan cleanup handles
		// prior daemon instances separately).
		if currentInstance != "" && entry.DaemonInstance != "" && entry.DaemonInstance != currentInstance {
			return directMatchVetoed, OwnershipNone
		}
		if entry.DaemonPID != selfPID {
			if isAlive(entry.DaemonPID, byPID) {
				return directMatchVetoed, OwnershipNone
			}
			continue
		}
		if opID != "" && entry.OperationID != "" && entry.OperationID != opID {
			return directMatchVetoed, OwnershipNone
		}
		if entry.LaunchID == launchID &&
			(currentInstance == "" || entry.DaemonInstance == currentInstance) &&
			(opID == "" || entry.OperationID == opID) {
			hasAllowedRegistry = true
		}
	}

	if isVerifiedRootProcess(p, rootPID, rootStartToken) {
		return directMatchAllowed, OwnershipNativeLease
	}
	if hasAllowedRegistry {
		return directMatchAllowed, OwnershipNativeLease
	}
	if p.envKnown() && p.isManaged() &&
		p.envValue(EnvLaunchID) == launchID &&
		p.envValue(EnvDaemonPID) == strconv.Itoa(selfPID) &&
		(currentInstance == "" || p.envValue(EnvDaemonInstance) == currentInstance) &&
		(opID == "" || p.envValue(EnvOperationID) == opID) {
		return directMatchAllowed, OwnershipManagedEnv
	}
	return directMatchAbsent, OwnershipNone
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
	if p.PID <= 1 || p.PID == selfPID || p.isDaemonBinary() || p.EnvTagConflict {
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
		} else if ownerInst := p.envValue(EnvDaemonInstance); ownerInst != "" && currentInstance != "" && ownerInst != currentInstance {
			return directMatchVetoed, OwnershipNone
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

func evaluateDaemonDirectWith(
	p lineageProcessInfo,
	daemonInstance string,
	daemonPID, selfPID int,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
	activeOps map[string]bool,
) (directMatchVerdict, OwnershipSource, map[string]bool) {
	if p.PID <= 1 || p.PID == selfPID || p.isDaemonBinary() || p.EnvTagConflict {
		return directMatchVetoed, OwnershipNone, nil
	}
	liveOp := p.envValue(EnvOperationID)
	// Any process carrying a currently active operation ID (even unregistered or
	// in a partial env block without LINGERX_MANAGED=1) triggers an unconditional
	// hard veto during daemon shutdown cleanup.
	if liveOp != "" && activeOps[liveOp] {
		return directMatchVetoed, OwnershipNone, nil
	}
	wantPID := strconv.Itoa(daemonPID)

	// Check ALL registry entries for (p.PID, p.StartToken): ANY record owned by
	// another daemon instance/PID, any currently active operation (including on
	// this daemon instance), or missing a valid DaemonPID is an unconditional
	// hard veto so ancestor authorization can never override it.
	hasAllowedRegistry := false
	var directOps map[string]bool
	for _, entry := range trackedEntriesForTarget(regIndex, p.PID, p.StartToken) {
		if entry.DaemonPID <= 1 || entry.DaemonInstance != daemonInstance || (daemonPID > 1 && entry.DaemonPID != daemonPID) {
			return directMatchVetoed, OwnershipNone, nil
		}
		if entry.OperationID != "" && activeOps[entry.OperationID] {
			return directMatchVetoed, OwnershipNone, nil
		}
		// Never authorize via a stale registry entry for opA when live env
		// explicitly names a different operation opB.
		if liveOp != "" && entry.OperationID != liveOp {
			continue
		}
		hasAllowedRegistry = true
		if entry.OperationID != "" {
			if directOps == nil {
				directOps = make(map[string]bool, 1)
			}
			directOps[entry.OperationID] = true
		}
	}

	hasAllowedEnv := false
	if p.isManaged() {
		if p.envValue(EnvDaemonInstance) != daemonInstance {
			return directMatchVetoed, OwnershipNone, nil
		}
		gotPID := p.envValue(EnvDaemonPID)
		if parsedPID, err := strconv.Atoi(gotPID); err != nil || parsedPID <= 1 || (daemonPID > 1 && gotPID != wantPID) {
			return directMatchVetoed, OwnershipNone, nil
		}
		if !p.EnvReadFailed || liveOp != "" {
			hasAllowedEnv = true
			if liveOp != "" {
				if directOps == nil {
					directOps = make(map[string]bool, 1)
				}
				directOps[liveOp] = true
			}
		}
	} else {
		if ownerInst := p.envValue(EnvDaemonInstance); ownerInst != "" && ownerInst != daemonInstance {
			return directMatchVetoed, OwnershipNone, nil
		}
		if gotPID := p.envValue(EnvDaemonPID); gotPID != "" {
			if parsedPID, err := strconv.Atoi(gotPID); err != nil || parsedPID <= 1 || (daemonPID > 1 && gotPID != wantPID) {
				return directMatchVetoed, OwnershipNone, nil
			}
		}
	}

	if hasAllowedEnv {
		return directMatchAllowed, OwnershipManagedEnv, directOps
	}
	if hasAllowedRegistry {
		return directMatchAllowed, OwnershipNativeLease, directOps
	}
	return directMatchAbsent, OwnershipNone, nil
}

func evaluateStaleOrphanDirectWith(
	p lineageProcessInfo,
	currentInstance string,
	currentPID, selfPID int,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
	activeOps map[string]bool,
	byPID map[int]lineageProcessInfo,
	isAlive func(pid int, byPID map[int]lineageProcessInfo) bool,
) (directMatchVerdict, OwnershipSource, map[string]bool) {
	if p.PID <= 1 || p.PID == selfPID || p.PID == currentPID || p.isDaemonBinary() || p.EnvTagConflict {
		return directMatchVetoed, OwnershipNone, nil
	}
	if isAlive == nil {
		isAlive = isProcessAliveInHost
	}
	liveOp := p.envValue(EnvOperationID)

	// Check ALL registry entries for (p.PID, p.StartToken) first: ANY record
	// owned by the current daemon, an active operation, a still-alive daemon,
	// or missing an authoritative dead DaemonPID is an unconditional hard veto.
	hasAllowedRegistry := false
	var directOps map[string]bool
	for _, entry := range trackedEntriesForTarget(regIndex, p.PID, p.StartToken) {
		if entry.DaemonPID <= 1 || entry.DaemonPID == selfPID || entry.DaemonPID == currentPID {
			return directMatchVetoed, OwnershipNone, nil
		}
		if entry.DaemonInstance != "" && currentInstance != "" && entry.DaemonInstance == currentInstance && entry.DaemonPID == currentPID {
			return directMatchVetoed, OwnershipNone, nil
		}
		if entry.OperationID != "" && activeOps[entry.OperationID] {
			return directMatchVetoed, OwnershipNone, nil
		}
		if isAlive(entry.DaemonPID, byPID) {
			return directMatchVetoed, OwnershipNone, nil
		}
		// Never authorize via a stale dead-daemon registry entry for opA when
		// live env explicitly names a different operation opB.
		if liveOp != "" && entry.OperationID != liveOp {
			continue
		}
		hasAllowedRegistry = true
		if entry.OperationID != "" {
			if directOps == nil {
				directOps = make(map[string]bool, 1)
			}
			directOps[entry.OperationID] = true
		}
	}

	// Any process carrying an active operation ID (even in a partial/corrupted
	// env block without LINGERX_MANAGED=1) triggers an unconditional hard veto.
	if liveOp != "" && activeOps[liveOp] {
		return directMatchVetoed, OwnershipNone, nil
	}

	hasAllowedEnv := false
	if p.isManaged() {
		ownerInst := p.envValue(EnvDaemonInstance)
		ownerPID, err := strconv.Atoi(p.envValue(EnvDaemonPID))
		if err != nil || ownerPID <= 1 || ownerPID == selfPID || ownerPID == currentPID {
			return directMatchVetoed, OwnershipNone, nil
		}
		if ownerInst != "" && currentInstance != "" && ownerInst == currentInstance && ownerPID == currentPID {
			return directMatchVetoed, OwnershipNone, nil
		}
		if isAlive(ownerPID, byPID) {
			return directMatchVetoed, OwnershipNone, nil
		}
		if !p.EnvReadFailed || liveOp != "" {
			hasAllowedEnv = true
			if liveOp != "" {
				if directOps == nil {
					directOps = make(map[string]bool, 1)
				}
				directOps[liveOp] = true
			}
		}
	} else if gotPID := p.envValue(EnvDaemonPID); gotPID != "" {
		if ownerPID, err := strconv.Atoi(gotPID); err != nil || ownerPID <= 1 || ownerPID == selfPID || ownerPID == currentPID || isAlive(ownerPID, byPID) {
			return directMatchVetoed, OwnershipNone, nil
		}
	} else if ownerInst := p.envValue(EnvDaemonInstance); ownerInst != "" && currentInstance != "" && ownerInst == currentInstance {
		return directMatchVetoed, OwnershipNone, nil
	}

	if hasAllowedEnv {
		return directMatchAllowed, OwnershipManagedEnv, directOps
	}
	if hasAllowedRegistry {
		return directMatchAllowed, OwnershipNativeLease, directOps
	}
	return directMatchAbsent, OwnershipNone, nil
}
