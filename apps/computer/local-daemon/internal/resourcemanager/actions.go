package resourcemanager

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"
)

var (
	// ErrInvalidAction reports a malformed action request (HTTP 400).
	ErrInvalidAction = errors.New("invalid resource action request")
	// ErrForbiddenTarget reports an attempt to signal a non-LingerX or protected PID (HTTP 403).
	ErrForbiddenTarget = errors.New("target process is not a killable LingerX-managed process")
	// ErrIdentityMismatch reports a stale PID/start_time_ns lock (HTTP 409).
	ErrIdentityMismatch = errors.New("process birth-time identity lock mismatch")
)

const (
	treeTermWaitGrace = 250 * time.Millisecond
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
	affected := reap.Matched
	if found && affected == 0 {
		affected = 1
	}
	return ActionResult{
		OK:            true,
		Action:        ActionStopOperation,
		AffectedCount: affected,
		Message:       "Operation stop requested",
	}, nil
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
	if !ok || !target.canKill || target.isForeignDaemon {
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
	var reclaimedEst int64
	for _, ap := range subtree {
		reclaimedEst += ap.raw.MemoryBytes
	}

	signaled := 0
	for _, ap := range subtree {
		if !s.deps.VerifyProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) {
			continue
		}
		if err := s.deps.SignalProcess(ap.raw.PID, false); err == nil {
			signaled++
		}
	}

	if force {
		waitSubtreeExit(s.deps.VerifyProcessIdentity, subtree, treeTermWaitGrace)
		for _, ap := range subtree {
			if !s.deps.VerifyProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) {
				continue
			}
			_ = s.deps.SignalProcess(ap.raw.PID, true)
		}
	}

	actionName := ActionTerminateTree
	if force {
		actionName = ActionKillTree
	}
	return ActionResult{
		OK:                     true,
		Action:                 actionName,
		AffectedCount:          signaled,
		ReclaimedBytesEstimate: reclaimedEst,
		Message:                "Process tree signaled safely",
	}, nil
}

func (s *Service) execReapOrphans() (ActionResult, error) {
	rawProcs, err := s.deps.ScanHostProcesses()
	if err != nil {
		return ActionResult{}, err
	}
	attributed, _ := s.attributeProcesses(rawProcs, s.now())

	var orphanTargets []*attributedProcess
	var reclaimedEst int64
	for _, ap := range attributed {
		if ap.isOrphan && ap.canKill && !ap.isForeignDaemon {
			orphanTargets = append(orphanTargets, ap)
			reclaimedEst += ap.raw.MemoryBytes
		}
	}

	taskWorkspacesRoot := ""
	if strings.TrimSpace(s.deps.StateDirectory) != "" {
		taskWorkspacesRoot = filepath.Join(s.deps.StateDirectory, "task-workspaces")
	}
	staleReport := s.deps.ReapStaleOrphans(s.deps.DaemonInstanceID, s.deps.DaemonPID, taskWorkspacesRoot)

	// Reap any remaining orphans (e.g. current-daemon finished ops past 5s grace).
	extraSignaled := 0
	for _, ap := range orphanTargets {
		if !s.deps.VerifyProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) {
			continue
		}
		if err := s.deps.SignalProcess(ap.raw.PID, false); err == nil {
			extraSignaled++
		}
	}
	if extraSignaled > 0 {
		waitSubtreeExit(s.deps.VerifyProcessIdentity, orphanTargets, treeTermWaitGrace)
		for _, ap := range orphanTargets {
			if !s.deps.VerifyProcessIdentity(ap.raw.PID, ap.raw.StartTimeNS) {
				continue
			}
			_ = s.deps.SignalProcess(ap.raw.PID, true)
		}
	}

	totalReaped := max(staleReport.Matched, len(orphanTargets))
	if totalReaped == 0 {
		totalReaped = staleReport.Signaled + extraSignaled
	}

	s.stateMu.Lock()
	s.lastOrphanCount = 0
	s.lastOrphanBytes = 0
	s.stateMu.Unlock()

	return ActionResult{
		OK:                     true,
		Action:                 ActionReapOrphans,
		AffectedCount:          totalReaped,
		OrphansReaped:          totalReaped,
		ReclaimedBytesEstimate: reclaimedEst,
		Message:                "Orphan cleanup completed",
	}, nil
}

func (s *Service) execEvictIdleResidents() (ActionResult, error) {
	if s.deps.EvictIdleResidents == nil {
		return ActionResult{
			OK:      true,
			Action:  ActionEvictIdleResidents,
			Message: "No resident pool configured",
		}, nil
	}
	var estBytes int64
	if rawProcs, err := s.deps.ScanHostProcesses(); err == nil {
		attributed, _ := s.attributeProcesses(rawProcs, s.now())
		for _, ap := range attributed {
			if ap.category == CategoryParkedResidents {
				estBytes += ap.raw.MemoryBytes
			}
		}
	}
	evicted, err := s.deps.EvictIdleResidents("resource_manager_evict")
	if err != nil {
		return ActionResult{}, err
	}
	return ActionResult{
		OK:                     true,
		Action:                 ActionEvictIdleResidents,
		AffectedCount:          evicted,
		ResidentsEvicted:       evicted,
		ReclaimedBytesEstimate: estBytes,
		Message:                "Idle residents evicted",
	}, nil
}

func (s *Service) execUnloadIdleModels(ctx context.Context, modelID string) (ActionResult, error) {
	if s.deps.UnloadIdleModels == nil {
		return ActionResult{
			OK:      true,
			Action:  ActionUnloadIdleModels,
			Message: "No local model engine configured",
		}, nil
	}
	unloaded, reclaimedEst, err := s.deps.UnloadIdleModels(ctx, strings.TrimSpace(modelID))
	if err != nil {
		return ActionResult{}, err
	}
	return ActionResult{
		OK:                     true,
		Action:                 ActionUnloadIdleModels,
		AffectedCount:          unloaded,
		ModelsUnloaded:         unloaded,
		ReclaimedBytesEstimate: reclaimedEst,
		Message:                "Idle local models unloaded",
	}, nil
}

func (s *Service) execOneClickRelief(ctx context.Context) (ActionResult, error) {
	var totalReclaimed int64
	var orphansReaped, residentsEvicted, modelsUnloaded int

	if res, err := s.execReapOrphans(); err == nil {
		orphansReaped = res.OrphansReaped
		totalReclaimed += res.ReclaimedBytesEstimate
	}
	if res, err := s.execEvictIdleResidents(); err == nil {
		residentsEvicted = res.ResidentsEvicted
		totalReclaimed += res.ReclaimedBytesEstimate
	}
	// Only unload idle local models automatically when no active operations are running,
	// so one-click relief never disrupts in-flight conversations.
	activeOps := 0
	if s.deps.ActiveOperations != nil {
		activeOps = len(s.deps.ActiveOperations())
	}
	if activeOps == 0 {
		if res, err := s.execUnloadIdleModels(ctx, ""); err == nil {
			modelsUnloaded = res.ModelsUnloaded
			totalReclaimed += res.ReclaimedBytesEstimate
		}
	}

	return ActionResult{
		OK:                     true,
		Action:                 ActionOneClickRelief,
		AffectedCount:          orphansReaped + residentsEvicted + modelsUnloaded,
		OrphansReaped:          orphansReaped,
		ResidentsEvicted:       residentsEvicted,
		ModelsUnloaded:         modelsUnloaded,
		ReclaimedBytesEstimate: totalReclaimed,
		Message:                "One-click memory relief completed",
	}, nil
}

func collectAttributedSubtree(rootPID int, attributed map[int]*attributedProcess) []*attributedProcess {
	selected := map[int]*attributedProcess{rootPID: attributed[rootPID]}
	for {
		added := false
		for pid, ap := range attributed {
			if _, ok := selected[pid]; ok || !ap.canKill || ap.isForeignDaemon {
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
	for time.Now().Before(deadline) {
		anyAlive := false
		for _, ap := range targets {
			if verify(ap.raw.PID, ap.raw.StartTimeNS) {
				anyAlive = true
				break
			}
		}
		if !anyAlive {
			return
		}
		time.Sleep(treePollInterval)
	}
}
