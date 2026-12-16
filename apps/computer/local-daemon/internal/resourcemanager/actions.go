package resourcemanager

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	actproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

var (
	// ErrInvalidAction reports a malformed action request (HTTP 400).
	ErrInvalidAction = errors.New("invalid resource action request")
	// ErrForbiddenTarget reports an attempt to signal a non-LingerX or protected PID (HTTP 403).
	ErrForbiddenTarget = errors.New("target process is not a killable LingerX-managed process")
	// ErrOperationNotFound reports an expired or non-active operation_id (HTTP 404).
	ErrOperationNotFound = errors.New("operation is not active or has already finished")
	// ErrIdentityMismatch reports a stale PID/start_time_ns lock (HTTP 409).
	ErrIdentityMismatch = errors.New("process birth-time identity lock mismatch")

	// errTargetUnverified indicates live revalidation hit a transient lookup or
	// scan failure without proving the process is protected or exited.
	errTargetUnverified = errors.New("target process could not be verified live")
)

type revalidationOutcome int

const (
	revalidateProtected revalidationOutcome = iota
	revalidateEligible
	revalidateUnverified
	revalidateExited
)

const (
	treeTermWaitGrace = 250 * time.Millisecond
	treeKillWaitGrace = 250 * time.Millisecond
	treePollInterval  = 25 * time.Millisecond
)

type processIdentityKey struct {
	pid         int
	startTimeNS int64
}

func identityKeyOf(ap *attributedProcess) processIdentityKey {
	return processIdentityKey{pid: ap.raw.PID, startTimeNS: ap.raw.StartTimeNS}
}

// ExecuteAction runs one validated control action against LingerX resources.
func (s *Service) ExecuteAction(ctx context.Context, req ActionRequest) (ActionResult, error) {
	action := strings.TrimSpace(req.Action)
	switch action {
	case ActionStopOperation:
		return s.execStopOperation(req.OperationID)
	case ActionTerminateTree:
		return s.execSignalTree(req.PID, req.StartTimeNS, false)
	case ActionKillTree:
		return s.execSignalTree(req.PID, req.StartTimeNS, true)
	case ActionReapOrphans:
		return s.execReapOrphans()
	case ActionEvictIdleResidents:
		return s.execEvictIdleResidents()
	case ActionUnloadIdleModels:
		return s.execUnloadIdleModels(ctx, req.ModelID)
	case ActionOneClickRelief:
		return s.execOneClickRelief(ctx)
	default:
		return ActionResult{}, fmt.Errorf("%w: unknown action %q", ErrInvalidAction, req.Action)
	}
}

func (s *Service) execStopOperation(opID string) (ActionResult, error) {
	opID = strings.TrimSpace(opID)
	if opID == "" {
		return ActionResult{}, fmt.Errorf("%w: operation_id is required", ErrInvalidAction)
	}
	if s.deps.CancelOperation == nil {
		return ActionResult{}, errors.New("operation cancel bridge is unavailable")
	}
	found, reap, err := s.deps.CancelOperation(opID, "Stopped from Resource Manager")
	if err != nil {
		return ActionResult{}, err
	}
	if !found {
		return ActionResult{}, fmt.Errorf("%w: %s", ErrOperationNotFound, opID)
	}
	var (
		requested int
		confirmed int
		failed    int
	)
	if reap.Matched > 0 {
		requested = reap.Matched
		failed = max(reap.Remaining, 0)
		confirmed = max(reap.Matched-failed, 0)
	} else {
		requested = 1
		failed = max(reap.Remaining, 0)
		if failed == 0 {
			confirmed = 1
		}
	}
	var failures []ActionFailure
	for _, surv := range reap.Survivors {
		target := strconv.Itoa(surv.PID)
		if surv.PID <= 0 {
			target = opID
		}
		code := strings.TrimSpace(surv.Code)
		if code == "" {
			if surv.Status == actproc.ProbeUnknown {
				code = "probe_error"
			} else {
				code = "process_still_alive"
			}
		}
		reason := strings.TrimSpace(surv.Reason)
		if reason == "" {
			if code == "probe_error" {
				reason = "Unable to verify process exit due to probe error"
			} else {
				reason = "Descendant process remained alive after stop"
			}
		}
		failures = append(failures, ActionFailure{
			Target: target,
			Code:   code,
			Reason: reason,
		})
	}
	if failed > 0 && len(failures) == 0 {
		failures = append(failures, ActionFailure{
			Target: opID,
			Code:   "process_still_alive",
			Reason: "Descendant process remained alive after stop",
		})
	}
	res := ActionResult{
		OK:             failed == 0,
		Partial:        failed > 0 && confirmed > 0,
		Action:         ActionStopOperation,
		RequestedCount: requested,
		ConfirmedCount: confirmed,
		FailedCount:    failed,
		AffectedCount:  confirmed,
		MessageKey:     actionMessageKey(ActionStopOperation, confirmed, failed),
		Failures:       failures,
	}
	if failed > 0 && confirmed == 0 && len(failures) > 0 {
		res.ErrorCode = failures[0].Code
	}
	return res, nil
}

func (s *Service) probeProcessIdentity(pid int, startTimeNS int64) actproc.ProcessProbeStatus {
	if s.deps.ProbeProcessIdentity != nil {
		return s.deps.ProbeProcessIdentity(pid, startTimeNS)
	}
	if s.deps.VerifyProcessIdentity != nil {
		if s.deps.VerifyProcessIdentity(pid, startTimeNS) {
			return actproc.ProbeAlive
		}
		return actproc.ProbeExited
	}
	return probeProcessIdentityPlatform(pid, startTimeNS)
}

// isTargetStillEligible verifies ownership, resident leases (parked AND actively
// reused), active operation membership, and foreign daemon protection for a
// freshly attributed process record.
func (s *Service) isTargetStillEligible(ap *attributedProcess, requireOrphan bool) bool {
	if ap == nil || !ap.canKill || ap.isForeignDaemon || ap.isResident || ap.category == CategoryParkedResidents || !actproc.IsKillableOwnership(ap.ownershipSource) {
		return false
	}
	if requireOrphan && !ap.isOrphan {
		return false
	}
	if ap.killScope != KillScopeTree {
		return false
	}

	// Re-check foreign daemon liveness and missing-ownerPID safety before signaling.
	ownerInst := envVal(ap.raw, actproc.EnvDaemonInstance)
	ownerPID, ownerErr := strconv.Atoi(envVal(ap.raw, actproc.EnvDaemonPID))
	if isEnvManaged(ap.raw) && (ownerErr != nil || ownerPID <= 1) {
		return false
	}
	if ownerInst != "" && s.deps.DaemonInstanceID != "" && ownerInst != s.deps.DaemonInstanceID {
		if ownerPID <= 1 || (ownerPID != s.deps.DaemonPID && s.deps.IsPIDAlive != nil && s.deps.IsPIDAlive(ownerPID)) {
			return false
		}
	} else if ownerPID > 1 && ownerPID != s.deps.DaemonPID && s.deps.IsPIDAlive != nil && s.deps.IsPIDAlive(ownerPID) {
		return false
	}

	// Re-check ALL live residents (parked AND actively reused). Resident
	// eviction must go exclusively through residentTable lock-held retiring so a
	// parked -> take() reuse race can never kill an actively serving resident.
	resIdx := buildLiveResidentIndex(s.collectLiveResidents())
	opID := envVal(ap.raw, actproc.EnvOperationID)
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

	// Read tracked lineage entries BEFORE active operations so any newly
	// registered operation observed in the registry is guaranteed visible in
	// activeOps (operations register in activeOperations before writing lineage).
	var tracked []actproc.TrackedLineageEntry
	if s.deps.TrackedLineageEntries != nil {
		tracked = s.deps.TrackedLineageEntries()
	}

	// Re-check active operations (including lineage-registry entries for
	// untagged/SIP-stripped children of active operations and their ancestors)
	// so an active operation target is never killed via raw tree signals.
	activeOps := make(map[string]bool)
	if s.deps.ActiveOperations != nil {
		for _, active := range s.deps.ActiveOperations() {
			if active.OperationID != "" {
				activeOps[active.OperationID] = true
			}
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

func (s *Service) isLiveManagedOwnedAndProtected(p rawOSProcess, byPID map[int]rawOSProcess) (protected bool, okManaged bool) {
	if !isEnvManaged(p) {
		return false, false
	}
	ownerInst := envVal(p, actproc.EnvDaemonInstance)
	ownerPID, err := strconv.Atoi(envVal(p, actproc.EnvDaemonPID))
	if err != nil || ownerPID <= 1 {
		return true, false
	}
	if ownerInst != "" && s.deps.DaemonInstanceID != "" && ownerInst != s.deps.DaemonInstanceID {
		if ownerPID != s.deps.DaemonPID && s.isForeignDaemonAlive(ownerPID, byPID) {
			return true, false
		}
		return false, true
	}
	if ownerPID != s.deps.DaemonPID && s.isForeignDaemonAlive(ownerPID, byPID) {
		return true, false
	}
	return false, true
}

func (s *Service) matchesLiveTrackedRegistry(
	p rawOSProcess,
	byPID map[int]rawOSProcess,
	tracked []actproc.TrackedLineageEntry,
	checkOpProtected func(string) bool,
) (protected bool, matched bool) {
	if len(tracked) == 0 || p.StartToken == "" {
		return false, false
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
			matched = true
			continue
		}
		if entry.DaemonPID != s.deps.DaemonPID && s.isForeignDaemonAlive(entry.DaemonPID, byPID) {
			return true, false
		}
		if checkOpProtected != nil && checkOpProtected(entry.OperationID) {
			return true, false
		}
		matched = true
	}
	return false, matched
}

// revalidateTargetLive re-reads live OS identity, live environment, live parent
// ancestor chain, live resident leases, live foreign-daemon liveness, and live
// active operations right before delivering SIGTERM or SIGKILL (inside the
// pidfd critical section on Linux). Never reuses stale env or stale ancestors.
func (s *Service) revalidateTargetLive(ap *attributedProcess, requireOrphan bool) bool {
	return s.revalidateTargetLiveStatus(ap, requireOrphan) == revalidateEligible
}

func (s *Service) revalidateTargetLiveStatus(ap *attributedProcess, requireOrphan bool) revalidationOutcome {
	if ap == nil || !s.isTargetStillEligible(ap, requireOrphan) {
		return revalidateProtected
	}
	if s.deps.InspectLiveProcess != nil {
		liveProc, ok := s.deps.InspectLiveProcess(ap.raw.PID)
		if !ok {
			if s.probeProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) == actproc.ProbeExited {
				return revalidateExited
			}
			return revalidateUnverified
		}
		if liveProc.PID != ap.raw.PID || liveProc.StartTimeNS != ap.raw.StartTimeNS {
			return revalidateExited
		}
		if liveProc.StartToken == "" && ap.raw.StartToken != "" {
			liveProc.StartToken = ap.raw.StartToken
		}
		if isDaemonProcess(liveProc) || s.isSelfOrSelfAncestorLive(liveProc.PID) {
			return revalidateProtected
		}
		liveAncInfos, liveAncPIDs, liveByPID := s.walkLiveAncestors(liveProc)

		// Live resident lease check (target itself AND every live ancestor).
		resIdx := buildLiveResidentIndex(s.collectLiveResidents())
		liveOpID := envVal(liveProc, actproc.EnvOperationID)
		if liveOpID == "" && !isEnvManaged(liveProc) {
			liveOpID = ap.operationID
		}
		if _, matched := resIdx.matchProcess(liveProc, liveOpID); matched {
			return revalidateProtected
		}
		if liveProc.PPID > 1 {
			if _, parentRes := resIdx.byPID[liveProc.PPID]; parentRes {
				return revalidateProtected
			}
		}
		for _, ancPID := range liveAncPIDs {
			if _, ancRes := resIdx.byPID[ancPID]; ancRes {
				return revalidateProtected
			}
		}
		for _, anc := range liveAncInfos {
			if _, ancRes := resIdx.matchProcess(anc, envVal(anc, actproc.EnvOperationID)); ancRes {
				return revalidateProtected
			}
		}

		// Read lineage registry ownership BEFORE live active operations: an
		// operation registers in activeOperations before writing the lineage
		// registry, so reading registry first eliminates the TOCTOU window where
		// a newly started operation's registry entry is evaluated against a
		// stale activeOps snapshot.
		var trackedEntries []actproc.TrackedLineageEntry
		if s.deps.TrackedLineageEntries != nil {
			trackedEntries = s.deps.TrackedLineageEntries()
		}

		// Live active-operation & settlement-grace checks across target and
		// ancestors, including untagged processes tracked in the lineage registry.
		activeOps := make(map[string]bool)
		if s.deps.ActiveOperations != nil {
			for _, active := range s.deps.ActiveOperations() {
				if active.OperationID != "" {
					activeOps[active.OperationID] = true
				}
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
			return revalidateProtected
		}
		for _, anc := range liveAncInfos {
			if checkOpProtected(envVal(anc, actproc.EnvOperationID)) {
				return revalidateProtected
			}
		}

		// Re-verify live env, lineage registry, & ancestor ownership so post-exec
		// or cross-operation ownership changes immediately abort SIGTERM/SIGKILL.
		selfProtected, selfManagedOK := s.isLiveManagedOwnedAndProtected(liveProc, liveByPID)
		if selfProtected {
			return revalidateProtected
		}
		regProtected, regMatched := s.matchesLiveTrackedRegistry(liveProc, liveByPID, trackedEntries, checkOpProtected)
		if regProtected {
			return revalidateProtected
		}
		ancestorKillable := false
		for _, anc := range liveAncInfos {
			ancProt, ancManagedOK := s.isLiveManagedOwnedAndProtected(anc, liveByPID)
			if ancProt {
				return revalidateProtected
			}
			ancRegProt, ancRegOK := s.matchesLiveTrackedRegistry(anc, liveByPID, trackedEntries, checkOpProtected)
			if ancRegProt {
				return revalidateProtected
			}
			if ancManagedOK || ancRegOK {
				ancestorKillable = true
			}
		}
		switch ap.ownershipSource {
		case actproc.OwnershipManagedEnv:
			if selfManagedOK {
				return revalidateEligible
			}
			return revalidateProtected
		case actproc.OwnershipNativeLease:
			if regMatched || selfManagedOK {
				return revalidateEligible
			}
			return revalidateProtected
		case actproc.OwnershipDaemonDescendant:
			if selfManagedOK || regMatched || ancestorKillable {
				return revalidateEligible
			}
			return revalidateProtected
		default:
			return revalidateProtected
		}
	}

	// Synthetic scanner path (tests without InspectLiveProcess): re-scan and
	// re-attribute in real time so stale env/ancestors are never reused.
	if s.deps.ScanHostProcesses != nil {
		freshRaw, err := s.deps.ScanHostProcesses()
		if err != nil {
			return revalidateUnverified
		}
		freshAttr, _ := s.attributeProcesses(freshRaw, s.now())
		freshAP, ok := freshAttr[ap.raw.PID]
		if !ok {
			if s.probeProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) == actproc.ProbeExited {
				return revalidateExited
			}
			return revalidateUnverified
		}
		if freshAP.raw.StartTimeNS != ap.raw.StartTimeNS {
			return revalidateExited
		}
		if !s.isTargetStillEligible(freshAP, requireOrphan) {
			return revalidateProtected
		}
		return revalidateEligible
	}
	return revalidateEligible
}

func (s *Service) signalTargetVerified(ap *attributedProcess, force bool, requireOrphan bool) error {
	lastStatus := revalidateEligible
	revalidate := func() bool {
		lastStatus = s.revalidateTargetLiveStatus(ap, requireOrphan)
		return lastStatus == revalidateEligible
	}
	if s.deps.SignalVerifiedProcess != nil {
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
	case actproc.ProbeExited:
		return ErrIdentityMismatch
	case actproc.ProbeUnknown:
		return errTargetUnverified
	}
	switch s.revalidateTargetLiveStatus(ap, requireOrphan) {
	case revalidateEligible:
		return s.deps.SignalProcess(ap.raw.PID, force)
	case revalidateExited:
		return ErrIdentityMismatch
	case revalidateUnverified:
		return errTargetUnverified
	default:
		return ErrForbiddenTarget
	}
}

func (s *Service) execSignalTree(pid int, startTimeNS int64, force bool) (ActionResult, error) {
	if pid <= 1 || startTimeNS <= 0 {
		return ActionResult{}, fmt.Errorf("%w: pid (> 1) and start_time_ns (> 0) are required", ErrInvalidAction)
	}
	rawProcs, err := s.deps.ScanHostProcesses()
	if err != nil {
		return ActionResult{}, err
	}
	now := s.now()
	attributed, _ := s.attributeProcesses(rawProcs, now)

	target, ok := attributed[pid]
	if !ok || !s.isTargetStillEligible(target, false) {
		return ActionResult{}, fmt.Errorf("%w: pid %d", ErrForbiddenTarget, pid)
	}
	if target.raw.StartTimeNS != startTimeNS {
		return ActionResult{}, fmt.Errorf("%w: pid %d start_time_ns changed", ErrIdentityMismatch, pid)
	}
	if s.probeProcessIdentity(pid, startTimeNS) != actproc.ProbeAlive {
		return ActionResult{}, fmt.Errorf("%w: pid %d failed kernel identity verification", ErrIdentityMismatch, pid)
	}

	// Collect target and all verified killable descendants, deduplicated by (pid, start_time_ns).
	subtree := collectAttributedSubtree(pid, attributed)
	requested := len(subtree)
	var failures []ActionFailure
	failedKeys := make(map[processIdentityKey]bool)
	skippedProtected := make(map[processIdentityKey]bool)
	sigtermSent := make(map[processIdentityKey]bool)

	for _, ap := range subtree {
		key := identityKeyOf(ap)
		switch s.revalidateTargetLiveStatus(ap, false) {
		case revalidateProtected:
			skippedProtected[key] = true
			failedKeys[key] = true
			failures = append(failures, ActionFailure{
				Target: strconv.Itoa(ap.raw.PID),
				Code:   "target_protected",
				Reason: "Process became protected before signaling",
			})
			continue
		case revalidateExited:
			continue
		case revalidateUnverified:
			failedKeys[key] = true
			failures = append(failures, ActionFailure{
				Target: strconv.Itoa(ap.raw.PID),
				Code:   "probe_error",
				Reason: "Unable to verify target process before signaling",
			})
			continue
		}
		if sigErr := s.signalTargetVerified(ap, false, false); sigErr != nil {
			if errors.Is(sigErr, ErrIdentityMismatch) {
				// Target already exited or PID changed before signal.
				continue
			}
			if errors.Is(sigErr, ErrForbiddenTarget) {
				skippedProtected[key] = true
				failedKeys[key] = true
				failures = append(failures, ActionFailure{
					Target: strconv.Itoa(ap.raw.PID),
					Code:   "target_protected",
					Reason: "Process became protected before signaling",
				})
				continue
			}
			code := "signal_failed"
			if errors.Is(sigErr, errTargetUnverified) {
				code = "probe_error"
			}
			failedKeys[key] = true
			failures = append(failures, ActionFailure{
				Target: strconv.Itoa(ap.raw.PID),
				Code:   code,
				Reason: sigErr.Error(),
			})
			continue
		}
		sigtermSent[key] = true
	}

	waitSubtreeExit(s.probeProcessIdentity, subtree, treeTermWaitGrace)

	if force {
		var escalated []*attributedProcess
		for _, ap := range subtree {
			key := identityKeyOf(ap)
			if skippedProtected[key] || !sigtermSent[key] {
				continue
			}
			if s.probeProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) != actproc.ProbeAlive {
				continue
			}
			switch s.revalidateTargetLiveStatus(ap, false) {
			case revalidateProtected:
				skippedProtected[key] = true
				if !failedKeys[key] {
					failedKeys[key] = true
					failures = append(failures, ActionFailure{
						Target: strconv.Itoa(ap.raw.PID),
						Code:   "target_protected",
						Reason: "Process became protected before SIGKILL escalation",
					})
				}
				continue
			case revalidateExited:
				continue
			case revalidateUnverified:
				if !failedKeys[key] {
					failedKeys[key] = true
					failures = append(failures, ActionFailure{
						Target: strconv.Itoa(ap.raw.PID),
						Code:   "probe_error",
						Reason: "Unable to verify target process before SIGKILL escalation",
					})
				}
				continue
			}
			if sigErr := s.signalTargetVerified(ap, true, false); sigErr != nil && !errors.Is(sigErr, ErrIdentityMismatch) {
				code := "signal_failed"
				reason := sigErr.Error()
				if errors.Is(sigErr, ErrForbiddenTarget) {
					skippedProtected[key] = true
					code = "target_protected"
					reason = "Process became protected before SIGKILL escalation"
				} else if errors.Is(sigErr, errTargetUnverified) {
					code = "probe_error"
				}
				if !failedKeys[key] {
					failedKeys[key] = true
					failures = append(failures, ActionFailure{
						Target: strconv.Itoa(ap.raw.PID),
						Code:   code,
						Reason: reason,
					})
				}
				continue
			}
			escalated = append(escalated, ap)
		}
		if len(escalated) > 0 {
			waitSubtreeExit(s.probeProcessIdentity, escalated, treeKillWaitGrace)
		}
	}

	confirmed := 0
	var reclaimedBytes int64
	exitedKeys := make([]processIdentityKey, 0, len(subtree))
	var pruneEntries []actproc.TrackedLineageEntry
	for _, ap := range subtree {
		key := identityKeyOf(ap)
		if skippedProtected[key] {
			continue
		}
		switch s.probeProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) {
		case actproc.ProbeExited:
			confirmed++
			delete(failedKeys, key)
			reclaimedBytes += max(ap.raw.MemoryBytes, 0)
			exitedKeys = append(exitedKeys, key)
			if ap.raw.StartToken != "" {
				pruneEntries = append(pruneEntries, actproc.TrackedLineageEntry{
					PID:        ap.raw.PID,
					StartToken: ap.raw.StartToken,
				})
			}
		case actproc.ProbeAlive:
			if !failedKeys[key] {
				failedKeys[key] = true
				failures = append(failures, ActionFailure{
					Target: strconv.Itoa(ap.raw.PID),
					Code:   "process_still_alive",
					Reason: "Process remained alive after termination signal",
				})
			}
		default:
			if !failedKeys[key] {
				failedKeys[key] = true
				failures = append(failures, ActionFailure{
					Target: strconv.Itoa(ap.raw.PID),
					Code:   "probe_error",
					Reason: "Unable to verify process exit due to probe error",
				})
			}
		}
	}

	if len(exitedKeys) > 0 {
		s.stateMu.Lock()
		for _, gone := range exitedKeys {
			if prev, exists := s.knownOrphans[gone.pid]; exists && prev.startTimeNS == gone.startTimeNS {
				delete(s.knownOrphans, gone.pid)
			}
		}
		s.recomputeOrphanCacheLocked()
		s.stateMu.Unlock()
		if len(pruneEntries) > 0 && s.deps.PruneDeadLineage != nil {
			s.deps.PruneDeadLineage(pruneEntries)
		}
	}

	failed := len(failedKeys)
	actionName := ActionTerminateTree
	if force {
		actionName = ActionKillTree
	}
	res := ActionResult{
		OK:                     failed == 0,
		Partial:                failed > 0 && confirmed > 0,
		Action:                 actionName,
		RequestedCount:         requested,
		ConfirmedCount:         confirmed,
		FailedCount:            failed,
		AffectedCount:          confirmed,
		ReclaimedBytesEstimate: reclaimedBytes,
		MessageKey:             actionMessageKey(actionName, confirmed, failed),
		Failures:               failures,
	}
	if failed > 0 && confirmed == 0 && len(failures) > 0 {
		res.ErrorCode = failures[0].Code
	}
	return res, nil
}

func (s *Service) execReapOrphans() (ActionResult, error) {
	// Unified single attributed pass covering dead-daemon orphans, ended-op
	// orphans, and persisted lineage registry orphans through strict per-PID
	// identity verification and live resident / foreign-daemon guards.
	rawProcs, err := s.deps.ScanHostProcesses()
	if err != nil {
		return ActionResult{}, err
	}
	now := s.now()
	attributed, _ := s.attributeProcesses(rawProcs, now)

	tracked := make(map[processIdentityKey]*attributedProcess)
	var initialTargets []*attributedProcess
	for _, ap := range attributed {
		if !s.isTargetStillEligible(ap, true) {
			continue
		}
		key := identityKeyOf(ap)
		if _, exists := tracked[key]; exists {
			continue
		}
		tracked[key] = ap
		initialTargets = append(initialTargets, ap)
	}

	var failures []ActionFailure
	failedKeys := make(map[processIdentityKey]bool)
	skippedProtected := make(map[processIdentityKey]bool)
	confirmedProtected := make(map[processIdentityKey]bool)
	confirmedExited := make(map[processIdentityKey]bool)
	rescanMissed := make(map[processIdentityKey]bool)
	sigtermSent := make(map[processIdentityKey]bool)

	for _, ap := range initialTargets {
		key := identityKeyOf(ap)
		if sigErr := s.signalTargetVerified(ap, false, true); sigErr != nil {
			if errors.Is(sigErr, ErrIdentityMismatch) {
				continue
			}
			if errors.Is(sigErr, ErrForbiddenTarget) {
				skippedProtected[key] = true
				confirmedProtected[key] = true
				continue
			}
			code := "signal_failed"
			if errors.Is(sigErr, errTargetUnverified) {
				code = "probe_error"
			}
			failedKeys[key] = true
			failures = append(failures, ActionFailure{
				Target: strconv.Itoa(ap.raw.PID),
				Code:   code,
				Reason: sigErr.Error(),
			})
			continue
		}
		sigtermSent[key] = true
	}

	rescanFailed := false
	if len(initialTargets) > 0 {
		waitSubtreeExit(s.probeProcessIdentity, initialTargets, treeTermWaitGrace)

		// Re-scan and re-attribute before SIGKILL strictly for Round-1 targets
		// that ALREADY received SIGTERM. Newly discovered processes (e.g. a
		// process crossing the 5s settlement window during the 250ms wait) are
		// NEVER sent straight to SIGKILL without first receiving SIGTERM.
		escalateTargets := make(map[processIdentityKey]*attributedProcess)
		if rescanProcs, scanErr := s.deps.ScanHostProcesses(); scanErr == nil {
			rescanAttr, _ := s.attributeProcesses(rescanProcs, s.now())
			for key := range sigtermSent {
				if skippedProtected[key] {
					continue
				}
				if s.probeProcessIdentity(key.pid, key.startTimeNS) != actproc.ProbeAlive {
					continue
				}
				freshAP, ok := rescanAttr[key.pid]
				if !ok {
					// Single-scan miss on rescan: do NOT send SIGKILL without
					// fresh attribution, and do NOT mark protected or drop
					// from the orphan cache unless ProbeExited confirms exit.
					rescanMissed[key] = true
					continue
				}
				if freshAP.raw.StartTimeNS != key.startTimeNS {
					// PID was reused by a different process; never escalate SIGKILL.
					continue
				}
				if !s.isTargetStillEligible(freshAP, true) {
					skippedProtected[key] = true
					confirmedProtected[key] = true
					continue
				}
				tracked[key] = freshAP
				escalateTargets[key] = freshAP
			}
		} else {
			rescanFailed = true
		}

		var escalated []*attributedProcess
		for key, ap := range escalateTargets {
			if s.probeProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) != actproc.ProbeAlive {
				continue
			}
			if sigErr := s.signalTargetVerified(ap, true, true); sigErr != nil && !errors.Is(sigErr, ErrIdentityMismatch) {
				if errors.Is(sigErr, ErrForbiddenTarget) {
					skippedProtected[key] = true
					confirmedProtected[key] = true
					continue
				}
				if !failedKeys[key] {
					code := "signal_failed"
					if errors.Is(sigErr, errTargetUnverified) {
						code = "probe_error"
					}
					failedKeys[key] = true
					failures = append(failures, ActionFailure{
						Target: strconv.Itoa(ap.raw.PID),
						Code:   code,
						Reason: sigErr.Error(),
					})
				}
				continue
			}
			escalated = append(escalated, ap)
		}
		if len(escalated) > 0 {
			waitSubtreeExit(s.probeProcessIdentity, escalated, treeKillWaitGrace)
		}
	}

	// Independently verify EVERY deduplicated Round-1 (pid, start_time_ns)
	// target. ONLY ProbeExited increments confirmed & reclaimedBytes;
	// ProbeAlive, ProbeUnknown, rescan failures, rescan misses, and
	// disqualified live targets are NEVER reported as confirmed exited.
	requested := len(tracked)
	confirmed := 0
	var reclaimedBytes int64
	survivingOrphans := make(map[int]trackedOrphan)
	var pruneEntries []actproc.TrackedLineageEntry
	for key, ap := range tracked {
		status := s.probeProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS)
		if status == actproc.ProbeExited {
			confirmedExited[key] = true
		}
		if skippedProtected[key] {
			switch status {
			case actproc.ProbeExited:
				// Became protected and later exited; do not claim reclaimed by kill,
				// but also do not report as still alive.
				if !failedKeys[key] {
					failedKeys[key] = true
					failures = append(failures, ActionFailure{
						Target: strconv.Itoa(ap.raw.PID),
						Code:   "target_protected",
						Reason: "Process became protected before termination completed",
					})
				}
			case actproc.ProbeAlive:
				if !confirmedProtected[key] {
					survivingOrphans[ap.raw.PID] = trackedOrphan{
						pid:         ap.raw.PID,
						startTimeNS: ap.raw.StartTimeNS,
						startToken:  ap.raw.StartToken,
						operationID: ap.operationID,
						memoryBytes: ap.raw.MemoryBytes,
						observedAt:  now,
					}
				}
				if !failedKeys[key] {
					failedKeys[key] = true
					failures = append(failures, ActionFailure{
						Target: strconv.Itoa(ap.raw.PID),
						Code:   "target_protected",
						Reason: "Process remained alive after becoming protected from termination",
					})
				}
			default:
				if !confirmedProtected[key] {
					survivingOrphans[ap.raw.PID] = trackedOrphan{
						pid:         ap.raw.PID,
						startTimeNS: ap.raw.StartTimeNS,
						startToken:  ap.raw.StartToken,
						operationID: ap.operationID,
						memoryBytes: ap.raw.MemoryBytes,
						observedAt:  now,
					}
				}
				if !failedKeys[key] {
					failedKeys[key] = true
					failures = append(failures, ActionFailure{
						Target: strconv.Itoa(ap.raw.PID),
						Code:   "probe_error",
						Reason: "Unable to verify process exit due to probe error",
					})
				}
			}
			continue
		}

		switch status {
		case actproc.ProbeExited:
			confirmed++
			delete(failedKeys, key)
			reclaimedBytes += max(ap.raw.MemoryBytes, 0)
			if ap.raw.StartToken != "" {
				pruneEntries = append(pruneEntries, actproc.TrackedLineageEntry{
					PID:        ap.raw.PID,
					StartToken: ap.raw.StartToken,
				})
			}
		case actproc.ProbeAlive:
			if rescanFailed || rescanMissed[key] || s.isTargetStillEligible(ap, true) {
				survivingOrphans[ap.raw.PID] = trackedOrphan{
					pid:         ap.raw.PID,
					startTimeNS: ap.raw.StartTimeNS,
					startToken:  ap.raw.StartToken,
					operationID: ap.operationID,
					memoryBytes: ap.raw.MemoryBytes,
					observedAt:  now,
				}
			} else {
				confirmedProtected[key] = true
			}
			if !failedKeys[key] {
				failedKeys[key] = true
				code := "process_still_alive"
				reason := "Orphan process remained alive after SIGKILL"
				if rescanFailed {
					code = "rescan_failed"
					reason = "Orphan process remained alive after rescan error prevented SIGKILL"
				} else if rescanMissed[key] {
					code = "rescan_missed"
					reason = "Orphan process remained alive after rescan missed target before SIGKILL"
				}
				failures = append(failures, ActionFailure{
					Target: strconv.Itoa(ap.raw.PID),
					Code:   code,
					Reason: reason,
				})
			}
		default:
			survivingOrphans[ap.raw.PID] = trackedOrphan{
				pid:         ap.raw.PID,
				startTimeNS: ap.raw.StartTimeNS,
				startToken:  ap.raw.StartToken,
				operationID: ap.operationID,
				memoryBytes: ap.raw.MemoryBytes,
				observedAt:  now,
			}
			if !failedKeys[key] {
				failedKeys[key] = true
				failures = append(failures, ActionFailure{
					Target: strconv.Itoa(ap.raw.PID),
					Code:   "probe_error",
					Reason: "Unable to verify orphan process exit due to probe error",
				})
			}
		}
	}

	if len(pruneEntries) > 0 && s.deps.PruneDeadLineage != nil {
		s.deps.PruneDeadLineage(pruneEntries)
	}

	// Refresh cached orphan state truthfully from actual remaining survivors:
	// retain every previously cached orphan unless it became a live resident,
	// was positively confirmed protected/reclaimed, or ProbeExited confirmed it
	// exited (never drop on a single scan/rescan miss or ProbeUnknown).
	liveResPIDs := s.liveResidentPIDSet()
	s.stateMu.Lock()
	for pid, prev := range s.knownOrphans {
		if _, already := survivingOrphans[pid]; already || liveResPIDs[pid] {
			continue
		}
		prevKey := processIdentityKey{pid: prev.pid, startTimeNS: prev.startTimeNS}
		if confirmedExited[prevKey] || confirmedProtected[prevKey] {
			continue
		}
		if s.verifyTrackedOrphanAlive(prev) {
			survivingOrphans[pid] = prev
		}
	}
	s.knownOrphans = survivingOrphans
	s.recomputeOrphanCacheLocked()
	s.stateMu.Unlock()

	totalFailed := len(failedKeys)
	res := ActionResult{
		OK:                     totalFailed == 0,
		Partial:                totalFailed > 0 && confirmed > 0,
		Action:                 ActionReapOrphans,
		RequestedCount:         requested,
		ConfirmedCount:         confirmed,
		FailedCount:            totalFailed,
		AffectedCount:          confirmed,
		OrphansReaped:          confirmed,
		ReclaimedBytesEstimate: reclaimedBytes,
		MessageKey:             actionMessageKey(ActionReapOrphans, confirmed, totalFailed),
		Failures:               failures,
	}
	if totalFailed > 0 && confirmed == 0 && len(failures) > 0 {
		res.ErrorCode = failures[0].Code
	}
	return res, nil
}

func (s *Service) execEvictIdleResidents() (ActionResult, error) {
	if s.deps.EvictIdleResidentsDetailed == nil && s.deps.EvictIdleResidents == nil {
		return ActionResult{
			OK:         true,
			Action:     ActionEvictIdleResidents,
			MessageKey: "nothing_to_clean",
		}, nil
	}

	// Measure parked resident memory BEFORE eviction, deduplicated by
	// (pid, start_time_ns), so reclaimed estimate counts ONLY confirmed exits.
	parkedProcs := make(map[processIdentityKey]*attributedProcess)
	if rawProcs, err := s.deps.ScanHostProcesses(); err == nil {
		attributed, _ := s.attributeProcesses(rawProcs, s.now())
		for _, ap := range attributed {
			if ap.category == CategoryParkedResidents {
				parkedProcs[identityKeyOf(ap)] = ap
			}
		}
	}

	var (
		requested int
		confirmed int
		err       error
	)
	if s.deps.EvictIdleResidentsDetailed != nil {
		requested, confirmed, err = s.deps.EvictIdleResidentsDetailed("resource_manager_evict")
	} else {
		confirmed, err = s.deps.EvictIdleResidents("resource_manager_evict")
		requested = confirmed
		if err != nil && requested == 0 {
			requested = max(len(parkedProcs), 1)
		}
	}

	failed := max(requested-confirmed, 0)
	var failures []ActionFailure
	if err != nil {
		if failed == 0 {
			failed = 1
		}
		failures = append(failures, ActionFailure{
			Code:   "resident_evict_failed",
			Reason: err.Error(),
		})
	}

	var reclaimedBytes int64
	if confirmed > 0 {
		for _, ap := range parkedProcs {
			if s.probeProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) == actproc.ProbeExited {
				reclaimedBytes += max(ap.raw.MemoryBytes, 0)
			}
		}
	}

	res := ActionResult{
		OK:                     failed == 0,
		Partial:                failed > 0 && confirmed > 0,
		Action:                 ActionEvictIdleResidents,
		RequestedCount:         requested,
		ConfirmedCount:         confirmed,
		FailedCount:            failed,
		AffectedCount:          confirmed,
		ResidentsEvicted:       confirmed,
		ReclaimedBytesEstimate: reclaimedBytes,
		MessageKey:             actionMessageKey(ActionEvictIdleResidents, confirmed, failed),
		Failures:               failures,
	}
	if failed > 0 && confirmed == 0 && len(failures) > 0 {
		res.ErrorCode = failures[0].Code
	}
	return res, nil
}

func (s *Service) execUnloadIdleModels(ctx context.Context, modelID string) (ActionResult, error) {
	modelID = strings.TrimSpace(modelID)
	if s.deps.UnloadIdleModelsDetailed != nil {
		rep := s.deps.UnloadIdleModelsDetailed(ctx, modelID)
		res := ActionResult{
			OK:                     rep.Failed == 0,
			Partial:                rep.Failed > 0 && rep.Confirmed > 0,
			Action:                 ActionUnloadIdleModels,
			RequestedCount:         rep.Requested,
			ConfirmedCount:         rep.Confirmed,
			FailedCount:            rep.Failed,
			AffectedCount:          rep.Confirmed,
			ModelsUnloaded:         rep.Confirmed,
			ReclaimedBytesEstimate: rep.ReclaimedBytes,
			MessageKey:             actionMessageKey(ActionUnloadIdleModels, rep.Confirmed, rep.Failed),
			Failures:               rep.Failures,
		}
		if rep.Failed > 0 && rep.Confirmed == 0 && len(rep.Failures) > 0 {
			res.ErrorCode = rep.Failures[0].Code
		}
		return res, nil
	}

	if s.deps.UnloadIdleModels == nil {
		return ActionResult{
			OK:         true,
			Action:     ActionUnloadIdleModels,
			MessageKey: "nothing_to_clean",
		}, nil
	}
	unloaded, reclaimedEst, unloadErr := s.deps.UnloadIdleModels(ctx, modelID)
	if unloadErr != nil {
		// Return a structured failure ActionResult (with HTTP 200) rather than
		// discarding partial unload counts behind a raw transport error.
		//nolint:nilerr
		return ActionResult{
			OK:             false,
			Partial:        unloaded > 0,
			Action:         ActionUnloadIdleModels,
			RequestedCount: max(unloaded+1, 1),
			ConfirmedCount: unloaded,
			FailedCount:    1,
			AffectedCount:  unloaded,
			ModelsUnloaded: unloaded,
			ReclaimedBytesEstimate: func() int64 {
				if unloaded > 0 {
					return reclaimedEst
				}
				return 0
			}(),
			MessageKey: actionMessageKey(ActionUnloadIdleModels, unloaded, 1),
			ErrorCode:  "model_unload_failed",
			Failures: []ActionFailure{{
				Target: modelID,
				Code:   "model_unload_failed",
				Reason: unloadErr.Error(),
			}},
		}, nil
	}
	return ActionResult{
		OK:                     true,
		Action:                 ActionUnloadIdleModels,
		RequestedCount:         unloaded,
		ConfirmedCount:         unloaded,
		FailedCount:            0,
		AffectedCount:          unloaded,
		ModelsUnloaded:         unloaded,
		ReclaimedBytesEstimate: reclaimedEst,
		MessageKey:             actionMessageKey(ActionUnloadIdleModels, unloaded, 0),
	}, nil
}

func (s *Service) execOneClickRelief(ctx context.Context) (ActionResult, error) {
	var (
		totalRequested   int
		totalConfirmed   int
		totalFailed      int
		totalReclaimed   int64
		orphansReaped    int
		residentsEvicted int
		modelsUnloaded   int
		failures         []ActionFailure
	)

	// Step 1: Compute and reap ONLY verified orphans using fresh live active
	// operations & live resident lease snapshots (never touches residents).
	if res, err := s.execReapOrphans(); err != nil {
		totalRequested++
		totalFailed++
		failures = append(failures, ActionFailure{Code: "reap_orphans_failed", Reason: err.Error()})
	} else {
		totalRequested += res.RequestedCount
		totalConfirmed += res.ConfirmedCount
		totalFailed += res.FailedCount
		orphansReaped = res.OrphansReaped
		totalReclaimed += res.ReclaimedBytesEstimate
		failures = append(failures, res.Failures...)
	}

	// Step 2: Evict parked idle residents through residentTable lock-held retiring.
	if res, err := s.execEvictIdleResidents(); err != nil {
		totalRequested++
		totalFailed++
		failures = append(failures, ActionFailure{Code: "evict_residents_failed", Reason: err.Error()})
	} else {
		totalRequested += res.RequestedCount
		totalConfirmed += res.ConfirmedCount
		totalFailed += res.FailedCount
		residentsEvicted = res.ResidentsEvicted
		totalReclaimed += res.ReclaimedBytesEstimate
		failures = append(failures, res.Failures...)
	}

	// Step 3: Unload genuinely idle local models when no operations are active
	// (lock-checked inside localmodels so active model_invoke leases & pinned
	// models are always preserved even when activeOperations == 0).
	activeOps := 0
	if s.deps.ActiveOperations != nil {
		activeOps = len(s.deps.ActiveOperations())
	}
	if activeOps == 0 {
		if res, err := s.execUnloadIdleModels(ctx, ""); err != nil {
			totalRequested++
			totalFailed++
			failures = append(failures, ActionFailure{Code: "unload_models_failed", Reason: err.Error()})
		} else {
			totalRequested += res.RequestedCount
			totalConfirmed += res.ConfirmedCount
			totalFailed += res.FailedCount
			modelsUnloaded = res.ModelsUnloaded
			totalReclaimed += res.ReclaimedBytesEstimate
			failures = append(failures, res.Failures...)
		}
	}

	result := ActionResult{
		OK:                     totalFailed == 0,
		Partial:                totalFailed > 0 && totalConfirmed > 0,
		Action:                 ActionOneClickRelief,
		RequestedCount:         totalRequested,
		ConfirmedCount:         totalConfirmed,
		FailedCount:            totalFailed,
		AffectedCount:          totalConfirmed,
		OrphansReaped:          orphansReaped,
		ResidentsEvicted:       residentsEvicted,
		ModelsUnloaded:         modelsUnloaded,
		ReclaimedBytesEstimate: totalReclaimed,
		MessageKey:             actionMessageKey(ActionOneClickRelief, totalConfirmed, totalFailed),
		Failures:               failures,
	}
	if totalFailed > 0 && totalConfirmed == 0 && len(failures) > 0 {
		result.ErrorCode = failures[0].Code
	}
	return result, nil
}

func actionMessageKey(action string, confirmed, failed int) string {
	if failed > 0 && confirmed > 0 {
		return "action_partial"
	}
	if failed > 0 {
		return "action_failed"
	}
	if confirmed == 0 && (action == ActionReapOrphans || action == ActionEvictIdleResidents || action == ActionUnloadIdleModels || action == ActionOneClickRelief) {
		return "nothing_to_clean"
	}
	return action + "_ok"
}

func collectAttributedSubtree(rootPID int, attributed map[int]*attributedProcess) []*attributedProcess {
	root := attributed[rootPID]
	if root == nil {
		return nil
	}
	selected := map[int]*attributedProcess{rootPID: root}
	for {
		added := false
		for pid, ap := range attributed {
			if _, ok := selected[pid]; ok || !ap.canKill || ap.isForeignDaemon || ap.isResident || ap.category == CategoryParkedResidents || !actproc.IsKillableOwnership(ap.ownershipSource) || ap.killScope != KillScopeTree {
				continue
			}
			if _, parentSelected := selected[ap.raw.PPID]; parentSelected {
				selected[pid] = ap
				added = true
			}
		}
		if !added {
			break
		}
	}
	seenID := make(map[processIdentityKey]bool, len(selected))
	out := make([]*attributedProcess, 0, len(selected))
	for _, ap := range selected {
		key := identityKeyOf(ap)
		if seenID[key] {
			continue
		}
		seenID[key] = true
		out = append(out, ap)
	}
	return out
}

func waitSubtreeExit(probe func(pid int, startNS int64) actproc.ProcessProbeStatus, targets []*attributedProcess, budget time.Duration) {
	if len(targets) == 0 || budget <= 0 {
		return
	}
	deadline := time.Now().Add(budget)
	for {
		anyNotExited := false
		for _, ap := range targets {
			if probe(ap.raw.PID, ap.raw.StartTimeNS) != actproc.ProbeExited {
				anyNotExited = true
				break
			}
		}
		if !anyNotExited || !time.Now().Before(deadline) {
			return
		}
		remaining := time.Until(deadline)
		sleep := treePollInterval
		if remaining < sleep {
			sleep = remaining
		}
		time.Sleep(sleep)
	}
}
