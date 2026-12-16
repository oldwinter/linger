package resourcemanager

import (
	"errors"
	"strconv"

	verifyproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func (s *Service) probeProcessIdentity(pid int, startTimeNS int64) verifyproc.ProcessProbeStatus {
	if s.deps.ProbeProcessIdentity != nil {
		return s.deps.ProbeProcessIdentity(pid, startTimeNS)
	}
	if s.deps.VerifyProcessIdentity != nil {
		if s.deps.VerifyProcessIdentity(pid, startTimeNS) {
			return verifyproc.ProbeAlive
		}
		return verifyproc.ProbeExited
	}
	return probeProcessIdentityPlatform(pid, startTimeNS)
}

func (s *Service) registryLockProvider() func(func([]verifyproc.TrackedLineageEntry)) {
	if s.deps.SnapshotTrackedLineageWith != nil {
		return s.deps.SnapshotTrackedLineageWith
	}
	if s.deps.TrackedLineageEntries != nil {
		entriesFn := s.deps.TrackedLineageEntries
		return func(fn func([]verifyproc.TrackedLineageEntry)) {
			fn(entriesFn())
		}
	}
	return func(fn func([]verifyproc.TrackedLineageEntry)) {
		fn(nil)
	}
}

func (s *Service) activeOpsMapProvider() func() map[string]bool {
	return func() map[string]bool {
		if s.deps.ActiveOperations == nil {
			return nil
		}
		activeList := s.deps.ActiveOperations()
		if len(activeList) == 0 {
			return nil
		}
		activeOps := make(map[string]bool, len(activeList))
		for _, active := range activeList {
			if active.OperationID != "" {
				activeOps[active.OperationID] = true
			}
		}
		return activeOps
	}
}

func (s *Service) snapshotTrackedLineageAndActiveOps() ([]verifyproc.TrackedLineageEntry, []ActiveOperation) {
	var tracked []verifyproc.TrackedLineageEntry
	var active []ActiveOperation
	readActive := func() {
		if s.deps.ActiveOperations != nil {
			active = s.deps.ActiveOperations()
		}
	}
	if s.deps.SnapshotTrackedLineageWith != nil {
		s.deps.SnapshotTrackedLineageWith(func(entries []verifyproc.TrackedLineageEntry) {
			tracked = entries
			readActive()
		})
		return tracked, active
	}
	if s.deps.TrackedLineageEntries != nil {
		tracked = s.deps.TrackedLineageEntries()
	}
	readActive()
	return tracked, active
}

func (s *Service) isTargetStillEligibleLocked(
	ap *attributedProcess,
	requireOrphan bool,
	tracked []verifyproc.TrackedLineageEntry,
	activeOps map[string]bool,
) bool {
	if ap == nil || !ap.canKill || ap.isForeignDaemon || ap.isResident || ap.category == CategoryParkedResidents || !verifyproc.IsKillableOwnership(ap.ownershipSource) {
		return false
	}
	if requireOrphan && !ap.isOrphan {
		return false
	}
	if ap.killScope != KillScopeTree {
		return false
	}
	if ap.raw.EnvTagConflict {
		return false
	}
	liveEnvOp := envVal(ap.raw, verifyproc.EnvOperationID)
	if liveEnvOp != "" && liveEnvOp != ap.operationID {
		return false
	}
	if ap.raw.EnvReadFailed {
		switch ap.ownershipSource {
		case verifyproc.OwnershipDaemonDescendant:
			return false
		case verifyproc.OwnershipManagedEnv:
			if liveEnvOp == "" {
				return false
			}
		}
	}

	// Re-check foreign daemon liveness, partial-env foreign LINGERX_DAEMON_PID,
	// missing/invalid ownerPID, and tag conflicts before signaling.
	if s.hasProtectedForeignOrInvalidDaemonEnv(ap.raw, nil) {
		return false
	}

	// Re-check ALL live residents (parked AND actively reused). Resident
	// eviction must go exclusively through residentTable lock-held retiring so a
	// parked -> take() reuse race can never kill an actively serving resident.
	resIdx := buildLiveResidentIndex(s.collectLiveResidents())
	opID := envVal(ap.raw, verifyproc.EnvOperationID)
	if opID == "" {
		opID = ap.operationID
	}
	if _, matched := resIdx.matchProcess(ap.raw, opID); matched {
		return false
	}
	if ap.raw.PPID > 1 {
		if _, parentResident := resIdx.byPID[ap.raw.PPID]; parentResident {
			return false
		}
	}
	for _, ancPID := range ap.ancestorPIDs {
		if _, ancResident := resIdx.byPID[ancPID]; ancResident {
			return false
		}
	}

	now := s.now()
	checkOpProtected := func(candidateOpID string) bool {
		if candidateOpID == "" {
			return false
		}
		if activeOps[candidateOpID] {
			return true
		}
		return requireOrphan && s.deps.IsRecentlyFinishedOp != nil && s.deps.IsRecentlyFinishedOp(candidateOpID, now, orphanSettlementGrace)
	}
	if checkOpProtected(opID) {
		return false
	}
	if len(tracked) > 0 {
		if ap.raw.StartToken != "" {
			if prot, _ := s.matchesLiveTrackedRegistry(ap.raw, nil, tracked, checkOpProtected); prot {
				return false
			}
		}
		for _, anc := range ap.ancestorIdentities {
			if anc.startToken == "" {
				continue
			}
			if prot, _ := s.matchesLiveTrackedRegistry(rawOSProcess{PID: anc.pid, StartToken: anc.startToken}, nil, tracked, checkOpProtected); prot {
				return false
			}
		}
	}

	return true
}

// isTargetStillEligible verifies ownership, resident leases (parked AND actively
// reused), active operation membership, and foreign daemon protection for a
// freshly attributed process record.
func (s *Service) isTargetStillEligible(ap *attributedProcess, requireOrphan bool) bool {
	if ap == nil {
		return false
	}
	eligible := false
	activeFn := s.activeOpsMapProvider()
	s.registryLockProvider()(func(tracked []verifyproc.TrackedLineageEntry) {
		eligible = s.isTargetStillEligibleLocked(ap, requireOrphan, tracked, activeFn())
	})
	return eligible
}

func (s *Service) walkLiveAncestors(proc rawOSProcess) ([]rawOSProcess, []int, map[int]rawOSProcess) {
	byPID := map[int]rawOSProcess{proc.PID: proc}
	var infos []rawOSProcess
	var pids []int
	seen := map[int]bool{proc.PID: true}
	curPPID := proc.PPID
	for steps := 0; steps < 128 && curPPID > 1; steps++ {
		if seen[curPPID] {
			break
		}
		seen[curPPID] = true
		pids = append(pids, curPPID)
		anc, ok := s.deps.InspectLiveProcess(curPPID)
		if !ok {
			break
		}
		infos = append(infos, anc)
		byPID[anc.PID] = anc
		curPPID = anc.PPID
	}
	return infos, pids, byPID
}

func (s *Service) isSelfOrSelfAncestorLive(pid int) bool {
	if pid <= 1 || pid == s.deps.DaemonPID {
		return true
	}
	seen := map[int]bool{s.deps.DaemonPID: true}
	cur := s.deps.DaemonPID
	for steps := 0; steps < 128 && cur > 1; steps++ {
		info, ok := s.deps.InspectLiveProcess(cur)
		if !ok || info.PPID <= 1 || seen[info.PPID] {
			break
		}
		if info.PPID == pid {
			return true
		}
		seen[info.PPID] = true
		cur = info.PPID
	}
	return false
}

// hasProtectedForeignOrInvalidDaemonEnv reports whether p carries conflicting
// lineage tags, an invalid/missing owner PID, or a foreign LINGERX_DAEMON_PID /
// LINGERX_DAEMON_INSTANCE whose owner daemon is live (checked via live
// IsPIDAlive / fail-closed when unknown). It runs BEFORE registry matching and
// does NOT depend on LINGERX_MANAGED=1 being present so partial/corrupted env
// blocks (e.g. LINGERX_DAEMON_PID=900\x00BROKEN\x00) still trigger an
// unconditional hard veto.
func (s *Service) hasProtectedForeignOrInvalidDaemonEnv(p rawOSProcess, byPID map[int]rawOSProcess) bool {
	if p.EnvTagConflict {
		return true
	}
	ownerInst := envVal(p, verifyproc.EnvDaemonInstance)
	rawOwnerPID := envVal(p, verifyproc.EnvDaemonPID)
	if isEnvManaged(p) {
		ownerPID, err := strconv.Atoi(rawOwnerPID)
		if err != nil || ownerPID <= 1 {
			return true
		}
		if ownerInst != "" && s.deps.DaemonInstanceID != "" && ownerInst != s.deps.DaemonInstanceID {
			return ownerPID != s.deps.DaemonPID && s.isForeignDaemonAlive(ownerPID, byPID)
		}
		if ownerPID != s.deps.DaemonPID && s.isForeignDaemonAlive(ownerPID, byPID) {
			return true
		}
		return false
	}
	if rawOwnerPID != "" {
		ownerPID, err := strconv.Atoi(rawOwnerPID)
		if err != nil || ownerPID <= 1 {
			return true
		}
		if ownerPID != s.deps.DaemonPID && s.isForeignDaemonAlive(ownerPID, byPID) {
			return true
		}
	}
	if ownerInst != "" && s.deps.DaemonInstanceID != "" && ownerInst != s.deps.DaemonInstanceID {
		if rawOwnerPID == "" {
			return true
		}
	}
	return false
}

func (s *Service) isLiveManagedOwnedAndProtected(p rawOSProcess, byPID map[int]rawOSProcess) (protected bool, okManaged bool) {
	if s.hasProtectedForeignOrInvalidDaemonEnv(p, byPID) {
		return true, false
	}
	if !isEnvManaged(p) {
		return false, false
	}
	return false, true
}

func (s *Service) matchesLiveTrackedRegistry(
	p rawOSProcess,
	byPID map[int]rawOSProcess,
	tracked []verifyproc.TrackedLineageEntry,
	checkOpProtected func(string) bool,
) (protected bool, matched bool) {
	if len(tracked) == 0 || p.StartToken == "" {
		return false, false
	}
	if p.EnvTagConflict {
		return true, false
	}
	liveEnvOp := envVal(p, verifyproc.EnvOperationID)
	if liveEnvOp != "" && checkOpProtected != nil && checkOpProtected(liveEnvOp) {
		return true, false
	}
	for _, entry := range tracked {
		if entry.PID != p.PID || entry.StartToken != p.StartToken {
			continue
		}
		if entry.DaemonPID <= 1 {
			return true, false
		}
		if entry.DaemonInstance != "" && s.deps.DaemonInstanceID != "" && entry.DaemonInstance != s.deps.DaemonInstanceID {
			if entry.DaemonPID != s.deps.DaemonPID && s.isForeignDaemonAlive(entry.DaemonPID, byPID) {
				return true, false
			}
			if liveEnvOp != "" && liveEnvOp != entry.OperationID {
				continue
			}
			matched = true
			continue
		}
		if entry.DaemonPID != s.deps.DaemonPID && s.isForeignDaemonAlive(entry.DaemonPID, byPID) {
			return true, false
		}
		if checkOpProtected != nil && checkOpProtected(entry.OperationID) {
			return true, false
		}
		if liveEnvOp != "" && liveEnvOp != entry.OperationID {
			continue
		}
		matched = true
	}
	return false, matched
}

type preparedLiveTarget struct {
	hasLiveInspect bool
	liveProc       rawOSProcess
	liveAncInfos   []rawOSProcess
	liveAncPIDs    []int
	liveByPID      map[int]rawOSProcess
	effectiveAP    *attributedProcess
}

// prepareTargetLiveSignal performs all slow OS inspection (procfs/sysctl reads,
// ancestor walks, or synthetic process-table rescans) OUTSIDE lineageRegistry.mu.
// The returned preparedLiveTarget is then validated atomically alongside
// non-blocking signal delivery inside lineageRegistry.mu.
func (s *Service) prepareTargetLiveSignal(ap *attributedProcess, requireOrphan bool) (preparedLiveTarget, revalidationOutcome) {
	if ap == nil || !ap.canKill || ap.isForeignDaemon || ap.isResident || ap.category == CategoryParkedResidents || !verifyproc.IsKillableOwnership(ap.ownershipSource) {
		return preparedLiveTarget{}, revalidateProtected
	}
	if requireOrphan && !ap.isOrphan {
		return preparedLiveTarget{}, revalidateProtected
	}
	if ap.killScope != KillScopeTree {
		return preparedLiveTarget{}, revalidateProtected
	}
	if s.deps.InspectLiveProcess != nil {
		liveProc, ok := s.deps.InspectLiveProcess(ap.raw.PID)
		if !ok {
			if s.probeProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) == verifyproc.ProbeExited {
				return preparedLiveTarget{}, revalidateExited
			}
			return preparedLiveTarget{}, revalidateUnverified
		}
		if liveProc.PID != ap.raw.PID || liveProc.StartTimeNS != ap.raw.StartTimeNS {
			return preparedLiveTarget{}, revalidateExited
		}
		if liveProc.StartToken == "" && ap.raw.StartToken != "" {
			liveProc.StartToken = ap.raw.StartToken
		}
		if isDaemonProcess(liveProc) || s.isSelfOrSelfAncestorLive(liveProc.PID) {
			return preparedLiveTarget{}, revalidateProtected
		}
		liveAncInfos, liveAncPIDs, liveByPID := s.walkLiveAncestors(liveProc)
		return preparedLiveTarget{
			hasLiveInspect: true,
			liveProc:       liveProc,
			liveAncInfos:   liveAncInfos,
			liveAncPIDs:    liveAncPIDs,
			liveByPID:      liveByPID,
			effectiveAP:    ap,
		}, revalidateEligible
	}
	// Synthetic scanner path (tests without InspectLiveProcess): re-scan and
	// re-attribute outside the registry lock so stale env/ancestors are never reused.
	if s.deps.ScanHostProcesses != nil {
		freshRaw, err := s.deps.ScanHostProcesses()
		if err != nil {
			return preparedLiveTarget{}, revalidateUnverified
		}
		freshAttr, _ := s.attributeProcesses(freshRaw, s.now())
		freshAP, ok := freshAttr[ap.raw.PID]
		if !ok {
			if s.probeProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) == verifyproc.ProbeExited {
				return preparedLiveTarget{}, revalidateExited
			}
			return preparedLiveTarget{}, revalidateUnverified
		}
		if freshAP.raw.StartTimeNS != ap.raw.StartTimeNS {
			return preparedLiveTarget{}, revalidateExited
		}
		return preparedLiveTarget{effectiveAP: freshAP}, revalidateEligible
	}
	return preparedLiveTarget{effectiveAP: ap}, revalidateEligible
}

// isPreparedTargetAllowedLocked runs all fast final ownership, active-operation,
// settlement-grace, foreign-daemon, and live-resident checks inside the SAME
// lineageRegistry.mu critical section as non-blocking signal delivery.
func (s *Service) isPreparedTargetAllowedLocked(
	prep preparedLiveTarget,
	ap *attributedProcess,
	requireOrphan bool,
	trackedEntries []verifyproc.TrackedLineageEntry,
	activeOps map[string]bool,
) bool {
	if !s.isTargetStillEligibleLocked(ap, requireOrphan, trackedEntries, activeOps) {
		return false
	}
	if prep.effectiveAP != nil && prep.effectiveAP != ap {
		if !s.isTargetStillEligibleLocked(prep.effectiveAP, requireOrphan, trackedEntries, activeOps) {
			return false
		}
	}
	if !prep.hasLiveInspect {
		return true
	}

	liveProc := prep.liveProc
	liveAncInfos := prep.liveAncInfos
	liveAncPIDs := prep.liveAncPIDs
	liveByPID := prep.liveByPID

	// Live resident lease check (target itself AND every live ancestor).
	resIdx := buildLiveResidentIndex(s.collectLiveResidents())
	liveOpID := envVal(liveProc, verifyproc.EnvOperationID)
	if liveOpID == "" && !isEnvManaged(liveProc) {
		liveOpID = ap.operationID
	}
	if _, matched := resIdx.matchProcess(liveProc, liveOpID); matched {
		return false
	}
	if liveProc.PPID > 1 {
		if _, parentRes := resIdx.byPID[liveProc.PPID]; parentRes {
			return false
		}
	}
	for _, ancPID := range liveAncPIDs {
		if _, ancRes := resIdx.byPID[ancPID]; ancRes {
			return false
		}
	}
	for _, anc := range liveAncInfos {
		if _, ancRes := resIdx.matchProcess(anc, envVal(anc, verifyproc.EnvOperationID)); ancRes {
			return false
		}
	}

	now := s.now()
	checkOpProtected := func(opID string) bool {
		if opID == "" {
			return false
		}
		if activeOps[opID] {
			return true
		}
		return requireOrphan && s.deps.IsRecentlyFinishedOp != nil && s.deps.IsRecentlyFinishedOp(opID, now, orphanSettlementGrace)
	}
	if checkOpProtected(liveOpID) {
		return false
	}
	for _, anc := range liveAncInfos {
		if checkOpProtected(envVal(anc, verifyproc.EnvOperationID)) {
			return false
		}
	}

	if liveProc.EnvTagConflict {
		return false
	}
	liveEnvOp := envVal(liveProc, verifyproc.EnvOperationID)
	if liveEnvOp != "" && liveEnvOp != ap.operationID {
		return false
	}

	// Re-verify live env (including partial/non-MANAGED foreign LINGERX_DAEMON_PID
	// liveness and EnvTagConflict), lineage registry, & ancestor ownership BEFORE
	// regMatched can authorize SIGTERM/SIGKILL.
	selfProtected, selfManagedOK := s.isLiveManagedOwnedAndProtected(liveProc, liveByPID)
	if selfProtected {
		return false
	}
	if liveProc.EnvReadFailed && (liveEnvOp == "" || liveEnvOp != ap.operationID) {
		selfManagedOK = false
	}
	regProtected, regMatched := s.matchesLiveTrackedRegistry(liveProc, liveByPID, trackedEntries, checkOpProtected)
	if regProtected {
		return false
	}
	ancestorKillable := false
	ancestorChainBlocked := false
	for _, anc := range liveAncInfos {
		ancProt, ancManagedOK := s.isLiveManagedOwnedAndProtected(anc, liveByPID)
		if ancProt {
			return false
		}
		ancEnvOp := envVal(anc, verifyproc.EnvOperationID)
		if anc.EnvReadFailed && (ancEnvOp == "" || ancEnvOp != ap.operationID) {
			ancManagedOK = false
		}
		ancRegProt, ancRegOK := s.matchesLiveTrackedRegistry(anc, liveByPID, trackedEntries, checkOpProtected)
		if ancRegProt {
			return false
		}
		if ancEnvOp != "" && ancEnvOp != ap.operationID {
			ancestorChainBlocked = true
		}
		if !ancestorChainBlocked {
			if ancManagedOK || ancRegOK {
				ancestorKillable = true
			} else if anc.EnvReadFailed {
				// Never walk past an unknown-environment intermediate ancestor
				// to authorize signaling via an older ancestor.
				ancestorChainBlocked = true
			}
		}
	}
	switch ap.ownershipSource {
	case verifyproc.OwnershipManagedEnv:
		return selfManagedOK
	case verifyproc.OwnershipNativeLease:
		return regMatched || selfManagedOK
	case verifyproc.OwnershipDaemonDescendant:
		// Fail closed: an unknown-environment (EnvReadFailed=true) candidate
		// lacking direct self-ownership proof MUST NEVER be signaled solely via
		// ancestor authorization.
		if liveProc.EnvReadFailed {
			return selfManagedOK || regMatched
		}
		return selfManagedOK || regMatched || ancestorKillable
	default:
		return false
	}
}

// revalidateTargetLive re-reads live OS identity, live environment, live parent
// ancestor chain, live resident leases, live foreign-daemon liveness, and live
// active operations right before delivering SIGTERM or SIGKILL (inside the
// pidfd critical section on Linux). Never reuses stale env or stale ancestors.
func (s *Service) revalidateTargetLive(ap *attributedProcess, requireOrphan bool) bool {
	return s.revalidateTargetLiveStatus(ap, requireOrphan) == revalidateEligible
}

func (s *Service) revalidateTargetLiveStatus(ap *attributedProcess, requireOrphan bool) revalidationOutcome {
	prep, outcome := s.prepareTargetLiveSignal(ap, requireOrphan)
	if outcome != revalidateEligible {
		return outcome
	}
	allowed := false
	activeFn := s.activeOpsMapProvider()
	s.registryLockProvider()(func(tracked []verifyproc.TrackedLineageEntry) {
		allowed = s.isPreparedTargetAllowedLocked(prep, ap, requireOrphan, tracked, activeFn())
	})
	if !allowed {
		return revalidateProtected
	}
	return revalidateEligible
}

func (s *Service) signalTargetVerified(ap *attributedProcess, force bool, requireOrphan bool) error {
	runCritical := func(send func() error) error {
		prep, outcome := s.prepareTargetLiveSignal(ap, requireOrphan)
		switch outcome {
		case revalidateExited:
			return ErrIdentityMismatch
		case revalidateUnverified:
			return errTargetUnverified
		case revalidateProtected:
			return ErrForbiddenTarget
		}
		sent, err := verifyproc.ExecuteAtomicVerifiedSignalWith(
			s.registryLockProvider(),
			s.activeOpsMapProvider(),
			func(entries []verifyproc.TrackedLineageEntry, activeOps map[string]bool) bool {
				return s.isPreparedTargetAllowedLocked(prep, ap, requireOrphan, entries, activeOps)
			},
			send,
		)
		if !sent {
			return ErrForbiddenTarget
		}
		return err
	}
	if s.deps.SignalVerifiedProcessAtomic != nil {
		return s.deps.SignalVerifiedProcessAtomic(ap.raw.PID, ap.raw.StartTimeNS, force, runCritical)
	}
	if s.deps.SignalVerifiedProcess != nil {
		lastStatus := revalidateEligible
		revalidate := func() bool {
			lastStatus = s.revalidateTargetLiveStatus(ap, requireOrphan)
			return lastStatus == revalidateEligible
		}
		err := s.deps.SignalVerifiedProcess(ap.raw.PID, ap.raw.StartTimeNS, force, revalidate)
		if errors.Is(err, ErrForbiddenTarget) {
			switch lastStatus {
			case revalidateExited:
				return ErrIdentityMismatch
			case revalidateUnverified:
				return errTargetUnverified
			}
		}
		return err
	}
	switch s.probeProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) {
	case verifyproc.ProbeExited:
		return ErrIdentityMismatch
	case verifyproc.ProbeUnknown:
		return errTargetUnverified
	}
	return runCritical(func() error {
		return s.deps.SignalProcess(ap.raw.PID, force)
	})
}
