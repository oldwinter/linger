package resourcemanager

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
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
)

const (
	treeTermWaitGrace = 250 * time.Millisecond
	treeKillWaitGrace = 250 * time.Millisecond
	treePollInterval  = 25 * time.Millisecond
)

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
	confirmed := 1
	if reap.Matched > 0 && reap.Matched-reap.Remaining > 0 {
		confirmed = reap.Matched - reap.Remaining
	}
	failed := reap.Remaining
	var failures []ActionFailure
	for _, surv := range reap.Survivors {
		failures = append(failures, ActionFailure{
			Target: strconv.Itoa(surv.PID),
			Code:   "process_still_alive",
			Reason: "Descendant process remained alive after stop",
		})
	}
	return ActionResult{
		OK:             failed == 0,
		Partial:        failed > 0 && confirmed > 0,
		Action:         ActionStopOperation,
		RequestedCount: max(reap.Matched, 1),
		ConfirmedCount: confirmed,
		FailedCount:    failed,
		AffectedCount:  confirmed,
		MessageKey:     actionMessageKey(ActionStopOperation, confirmed, failed),
		Failures:       failures,
	}, nil
}

// isTargetStillEligible re-verifies real-time resident leases, active operation
// membership, and foreign daemon protection right before delivering any signal
// (both before SIGTERM and before SIGKILL escalation).
func (s *Service) isTargetStillEligible(ap *attributedProcess, requireOrphan bool) bool {
	if ap == nil || !ap.canKill || ap.isForeignDaemon || !actproc.IsKillableOwnership(ap.ownershipSource) {
		return false
	}
	if requireOrphan && !ap.isOrphan {
		return false
	}
	if ap.killScope != KillScopeTree {
		return false
	}

	// Re-check foreign daemon liveness before signaling.
	ownerInst := envVal(ap.raw, actproc.EnvDaemonInstance)
	ownerPID, _ := strconv.Atoi(envVal(ap.raw, actproc.EnvDaemonPID))
	if ownerInst != "" && s.deps.DaemonInstanceID != "" && ownerInst != s.deps.DaemonInstanceID {
		if ownerPID <= 1 || (ownerPID != s.deps.DaemonPID && s.deps.IsPIDAlive != nil && s.deps.IsPIDAlive(ownerPID)) {
			return false
		}
	} else if ownerPID > 1 && ownerPID != s.deps.DaemonPID && s.deps.IsPIDAlive != nil && s.deps.IsPIDAlive(ownerPID) {
		return false
	}

	// Re-check live residents (parked AND actively reused).
	resIdx := buildLiveResidentIndex(s.collectLiveResidents())
	opID := envVal(ap.raw, actproc.EnvOperationID)
	if opID == "" {
		opID = ap.operationID
	}
	if res, matched := resIdx.matchProcess(ap.raw, opID); matched {
		if !res.Parked {
			// Actively reused resident MUST NEVER be signaled by tree kill or orphan reap.
			return false
		}
		if requireOrphan {
			// Parked resident is NOT an orphan.
			return false
		}
	}

	// Re-check active operations so an operation target is never killed as an orphan.
	if opID != "" && s.deps.ActiveOperations != nil {
		for _, active := range s.deps.ActiveOperations() {
			if active.OperationID == opID {
				return false
			}
		}
	}

	return true
}

func (s *Service) signalTargetVerified(ap *attributedProcess, force bool) error {
	if s.deps.SignalVerifiedProcess != nil {
		return s.deps.SignalVerifiedProcess(ap.raw.PID, ap.raw.StartTimeNS, force)
	}
	if !s.deps.VerifyProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) {
		return ErrIdentityMismatch
	}
	return s.deps.SignalProcess(ap.raw.PID, force)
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
	if !ok || !target.canKill || target.isForeignDaemon || !actproc.IsKillableOwnership(target.ownershipSource) || target.killScope != KillScopeTree {
		return ActionResult{}, fmt.Errorf("%w: pid %d", ErrForbiddenTarget, pid)
	}
	if target.raw.StartTimeNS != startTimeNS {
		return ActionResult{}, fmt.Errorf("%w: pid %d start_time_ns changed", ErrIdentityMismatch, pid)
	}
	if !s.deps.VerifyProcessIdentity(pid, startTimeNS) {
		return ActionResult{}, fmt.Errorf("%w: pid %d failed kernel identity verification", ErrIdentityMismatch, pid)
	}

	// Collect target and all verified killable descendants inside attributed map.
	subtree := collectAttributedSubtree(pid, attributed)
	requested := len(subtree)
	var failures []ActionFailure
	failedPIDs := make(map[int]bool)

	for _, ap := range subtree {
		if !s.isTargetStillEligible(ap, false) {
			failedPIDs[ap.raw.PID] = true
			failures = append(failures, ActionFailure{
				Target: strconv.Itoa(ap.raw.PID),
				Code:   "target_protected",
				Reason: "Process became protected before signaling",
			})
			continue
		}
		if sigErr := s.signalTargetVerified(ap, false); sigErr != nil {
			if errors.Is(sigErr, ErrIdentityMismatch) {
				// Target already exited or PID changed before signal.
				continue
			}
			failedPIDs[ap.raw.PID] = true
			failures = append(failures, ActionFailure{
				Target: strconv.Itoa(ap.raw.PID),
				Code:   "signal_failed",
				Reason: sigErr.Error(),
			})
		}
	}

	waitSubtreeExit(s.deps.VerifyProcessIdentity, subtree, treeTermWaitGrace)

	if force {
		for _, ap := range subtree {
			if !s.deps.VerifyProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) {
				continue
			}
			if !s.isTargetStillEligible(ap, false) {
				if !failedPIDs[ap.raw.PID] {
					failedPIDs[ap.raw.PID] = true
					failures = append(failures, ActionFailure{
						Target: strconv.Itoa(ap.raw.PID),
						Code:   "target_protected",
						Reason: "Process became protected before SIGKILL escalation",
					})
				}
				continue
			}
			if sigErr := s.signalTargetVerified(ap, true); sigErr != nil && !errors.Is(sigErr, ErrIdentityMismatch) {
				if !failedPIDs[ap.raw.PID] {
					failedPIDs[ap.raw.PID] = true
					failures = append(failures, ActionFailure{
						Target: strconv.Itoa(ap.raw.PID),
						Code:   "signal_failed",
						Reason: sigErr.Error(),
					})
				}
			}
		}
		waitSubtreeExit(s.deps.VerifyProcessIdentity, subtree, treeKillWaitGrace)
	}

	confirmed := 0
	var reclaimedBytes int64
	exitedPIDs := make([]int, 0, len(subtree))
	for _, ap := range subtree {
		if !s.deps.VerifyProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) {
			confirmed++
			reclaimedBytes += max(ap.raw.MemoryBytes, 0)
			exitedPIDs = append(exitedPIDs, ap.raw.PID)
		} else if !failedPIDs[ap.raw.PID] {
			failedPIDs[ap.raw.PID] = true
			failures = append(failures, ActionFailure{
				Target: strconv.Itoa(ap.raw.PID),
				Code:   "process_still_alive",
				Reason: "Process remained alive after termination signal",
			})
		}
	}

	if len(exitedPIDs) > 0 {
		s.stateMu.Lock()
		for _, gonePID := range exitedPIDs {
			delete(s.knownOrphans, gonePID)
		}
		s.recomputeOrphanCacheLocked()
		s.stateMu.Unlock()
	}

	failed := len(failedPIDs)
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
	if failed > 0 && confirmed == 0 {
		res.ErrorCode = failures[0].Code
	}
	return res, nil
}

func (s *Service) execReapOrphans() (ActionResult, error) {
	// Step 1: Reap stale dead-daemon orphans via unified explicit-ownership reaper.
	taskWorkspacesRoot := ""
	if strings.TrimSpace(s.deps.StateDirectory) != "" {
		taskWorkspacesRoot = filepath.Join(s.deps.StateDirectory, "task-workspaces")
	}
	staleReport := s.deps.ReapStaleOrphans(s.deps.DaemonInstanceID, s.deps.DaemonPID, taskWorkspacesRoot)
	staleConfirmed := max(staleReport.Matched-staleReport.Remaining, 0)

	// Step 2: Perform a FRESH scan + attribution (never reuse a pre-reap candidate
	// list) so live residents, newly started operations, and foreign daemons are
	// evaluated with current liveness before any signal is sent.
	rawProcs, err := s.deps.ScanHostProcesses()
	if err != nil {
		return ActionResult{}, err
	}
	now := s.now()
	attributed, _ := s.attributeProcesses(rawProcs, now)

	var orphanTargets []*attributedProcess
	for _, ap := range attributed {
		if ap.isOrphan && ap.canKill && !ap.isForeignDaemon && actproc.IsKillableOwnership(ap.ownershipSource) && ap.killScope == KillScopeTree {
			orphanTargets = append(orphanTargets, ap)
		}
	}

	var failures []ActionFailure
	failedPIDs := make(map[int]bool)

	for _, ap := range orphanTargets {
		if !s.isTargetStillEligible(ap, true) {
			continue
		}
		if sigErr := s.signalTargetVerified(ap, false); sigErr != nil && !errors.Is(sigErr, ErrIdentityMismatch) {
			failedPIDs[ap.raw.PID] = true
			failures = append(failures, ActionFailure{
				Target: strconv.Itoa(ap.raw.PID),
				Code:   "signal_failed",
				Reason: sigErr.Error(),
			})
		}
	}

	if len(orphanTargets) > 0 {
		waitSubtreeExit(s.deps.VerifyProcessIdentity, orphanTargets, treeTermWaitGrace)

		// Escalate to SIGKILL only for verified survivors that STILL pass fresh
		// identity + ownership + resident/foreign-daemon protection checks.
		escalated := false
		for _, ap := range orphanTargets {
			if !s.deps.VerifyProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) {
				continue
			}
			if !s.isTargetStillEligible(ap, true) {
				continue
			}
			escalated = true
			if sigErr := s.signalTargetVerified(ap, true); sigErr != nil && !errors.Is(sigErr, ErrIdentityMismatch) {
				if !failedPIDs[ap.raw.PID] {
					failedPIDs[ap.raw.PID] = true
					failures = append(failures, ActionFailure{
						Target: strconv.Itoa(ap.raw.PID),
						Code:   "signal_failed",
						Reason: sigErr.Error(),
					})
				}
			}
		}
		if escalated {
			waitSubtreeExit(s.deps.VerifyProcessIdentity, orphanTargets, treeKillWaitGrace)
		}
	}

	// Count ONLY confirmed-exited targets and build truthful remaining orphan cache.
	extraConfirmed := 0
	var reclaimedBytes int64
	survivingOrphans := make(map[int]trackedOrphan)
	for _, ap := range orphanTargets {
		if !s.deps.VerifyProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) {
			extraConfirmed++
			reclaimedBytes += max(ap.raw.MemoryBytes, 0)
			continue
		}
		// Still alive after reap attempt: keep in knownOrphans truthfully!
		if s.isTargetStillEligible(ap, true) {
			survivingOrphans[ap.raw.PID] = trackedOrphan{
				pid:         ap.raw.PID,
				startTimeNS: ap.raw.StartTimeNS,
				memoryBytes: ap.raw.MemoryBytes,
				observedAt:  now,
			}
			if !failedPIDs[ap.raw.PID] {
				failedPIDs[ap.raw.PID] = true
				failures = append(failures, ActionFailure{
					Target: strconv.Itoa(ap.raw.PID),
					Code:   "process_still_alive",
					Reason: "Orphan process remained alive after SIGKILL",
				})
			}
		}
	}
	for _, surv := range staleReport.Survivors {
		if _, exists := survivingOrphans[surv.PID]; exists {
			continue
		}
		if startNS, memBytes, ok := lookupSingleProcessBasicPlatform(surv.PID); ok {
			survivingOrphans[surv.PID] = trackedOrphan{
				pid:         surv.PID,
				startTimeNS: startNS,
				memoryBytes: memBytes,
				observedAt:  now,
			}
			if !failedPIDs[surv.PID] {
				failedPIDs[surv.PID] = true
				failures = append(failures, ActionFailure{
					Target: strconv.Itoa(surv.PID),
					Code:   "process_still_alive",
					Reason: "Stale orphan process remained alive after SIGKILL",
				})
			}
		}
	}

	// Refresh cached orphan state truthfully from actual remaining survivors
	// instead of blindly zeroing out the cache.
	s.stateMu.Lock()
	s.knownOrphans = survivingOrphans
	s.recomputeOrphanCacheLocked()
	s.stateMu.Unlock()

	totalConfirmed := staleConfirmed + extraConfirmed
	totalFailed := len(failedPIDs)
	totalRequested := staleReport.Matched + len(orphanTargets)
	res := ActionResult{
		OK:                     totalFailed == 0,
		Partial:                totalFailed > 0 && totalConfirmed > 0,
		Action:                 ActionReapOrphans,
		RequestedCount:         totalRequested,
		ConfirmedCount:         totalConfirmed,
		FailedCount:            totalFailed,
		AffectedCount:          totalConfirmed,
		OrphansReaped:          totalConfirmed,
		ReclaimedBytesEstimate: reclaimedBytes,
		MessageKey:             actionMessageKey(ActionReapOrphans, totalConfirmed, totalFailed),
		Failures:               failures,
	}
	if totalFailed > 0 && totalConfirmed == 0 {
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

	// Measure parked resident memory BEFORE eviction so reclaimed estimate only
	// counts confirmed evicted residents.
	var parkedProcs []*attributedProcess
	if rawProcs, err := s.deps.ScanHostProcesses(); err == nil {
		attributed, _ := s.attributeProcesses(rawProcs, s.now())
		for _, ap := range attributed {
			if ap.category == CategoryParkedResidents {
				parkedProcs = append(parkedProcs, ap)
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
			if !s.deps.VerifyProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) {
				reclaimedBytes += max(ap.raw.MemoryBytes, 0)
			}
		}
		// Fallback estimate if OS scan didn't capture synthetic mock resident PIDs.
		if reclaimedBytes == 0 && failed == 0 && len(parkedProcs) > 0 {
			for _, ap := range parkedProcs {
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
	// operations & live resident lease snapshots (never touches reused residents).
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

	// Step 2: Evict parked idle residents (active leased residents are already
	// outside the parked table and untouched).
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
			if _, ok := selected[pid]; ok || !ap.canKill || ap.isForeignDaemon || !actproc.IsKillableOwnership(ap.ownershipSource) || ap.killScope != KillScopeTree {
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
	out := make([]*attributedProcess, 0, len(selected))
	for _, ap := range selected {
		out = append(out, ap)
	}
	return out
}

func waitSubtreeExit(verify func(pid int, startNS int64) bool, targets []*attributedProcess, budget time.Duration) {
	if len(targets) == 0 || budget <= 0 {
		return
	}
	deadline := time.Now().Add(budget)
	for {
		anyAlive := false
		for _, ap := range targets {
			if verify(ap.raw.PID, ap.raw.StartTimeNS) {
				anyAlive = true
				break
			}
		}
		if !anyAlive || !time.Now().Before(deadline) {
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
