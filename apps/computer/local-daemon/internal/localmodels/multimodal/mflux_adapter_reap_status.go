package multimodal

import (
	"context"
	"fmt"
	"os/exec"
	"slices"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	// defaultUnconfirmedSurvivorLeaseHold bounds how long an adapter retains its
	// MemoryArbiter lease under background supervision when subprocess teardown
	// ends with unconfirmed survivors (such as EPERM, ENOSYS, or reap timeout).
	defaultUnconfirmedSurvivorLeaseHold = 5 * time.Second
	maxTeardownLineageReserve           = 350 * time.Millisecond
	unconfirmedCleanupPollInterval      = 40 * time.Millisecond
	unconfirmedCleanupStepBudget        = 30 * time.Millisecond
	minPostCloseDrainJoinBound          = 15 * time.Millisecond
	maxPostCloseDrainJoinBound          = 50 * time.Millisecond
)

type managedReapStatus uint8

const (
	managedReapClean managedReapStatus = iota
	managedReapUnknown
	managedReapTimedOut
)

func (s managedReapStatus) String() string {
	switch s {
	case managedReapClean:
		return "clean"
	case managedReapUnknown:
		return "unknown"
	case managedReapTimedOut:
		return "timed_out"
	default:
		return "unknown"
	}
}

type managedReapResult struct {
	status        managedReapStatus
	signaledPIDs  []int
	liveHolders   int
	unconfirmed   int
	lineageRemain int
	reason        string
}

func (r managedReapResult) clean() bool {
	return r.status == managedReapClean
}

func (r managedReapResult) err() error {
	if r.clean() {
		return nil
	}
	if r.reason != "" {
		return fmt.Errorf("unconfirmed subprocess cleanup (%s): %s", r.status, r.reason)
	}
	return fmt.Errorf("unconfirmed subprocess cleanup (%s)", r.status)
}

type procPipeReapReport struct {
	status       managedReapStatus
	signaledPIDs []int
	liveHolders  int
	unconfirmed  int
	reason       string
	ops          procPipeReapOps
}

type managedReapHooks struct {
	now             func() time.Time
	budget          time.Duration
	hasBudget       bool
	unconfirmedHold time.Duration
	reapPlatform    func(cmd *exec.Cmd, deadline time.Time, now func() time.Time) procPipeReapReport
	retryPlatform   func(ops procPipeReapOps, deadline time.Time) procPipeReapReport
	waitEmpty       func(cmd *exec.Cmd, budget time.Duration) bool
	signalCmd       func(cmd *exec.Cmd, sig syscall.Signal) error
	reapLineage     func(cmd *exec.Cmd, budget time.Duration) process.ReapReport
	releaseCmd      func(cmd *exec.Cmd)
}

type unconfirmedCommandCleanup struct {
	cmd          *exec.Cmd
	result       managedReapResult
	pipeOps      procPipeReapOps
	holdBudget   time.Duration
	hooks        managedReapHooks
	finalizeOnce sync.Once
}

func (u *unconfirmedCommandCleanup) finalize() {
	if u == nil {
		return
	}
	u.finalizeOnce.Do(func() {
		if u.cmd != nil && u.hooks.releaseCmd != nil {
			u.hooks.releaseCmd(u.cmd)
		}
	})
}

func (u *unconfirmedCommandCleanup) tryConfirmClean(stepBudget time.Duration) bool {
	if u == nil || stepBudget <= 0 {
		return false
	}
	nowFn := u.hooks.now
	if nowFn == nil {
		nowFn = time.Now
	}
	stepDeadline := nowFn().Add(stepBudget)
	if u.pipeOps.active() {
		rep := u.hooks.retryPlatform(u.pipeOps, stepDeadline)
		if rep.status != managedReapClean {
			return false
		}
	}
	if u.cmd != nil {
		if rem := stepDeadline.Sub(nowFn()); rem > 0 {
			linRep := u.hooks.reapLineage(u.cmd, rem)
			if linRep.Remaining > 0 {
				return false
			}
		} else {
			return false
		}
		if !u.hooks.waitEmpty(u.cmd, 0) {
			return false
		}
	}
	return true
}

func (u *unconfirmedCommandCleanup) runBoundedHold(closeCtx context.Context) {
	if u == nil {
		return
	}
	hold := u.holdBudget
	if hold <= 0 {
		return
	}
	if closeCtx == nil {
		closeCtx = context.Background()
	}
	holdTimer := time.NewTimer(hold)
	defer holdTimer.Stop()
	ticker := time.NewTicker(min(unconfirmedCleanupPollInterval, hold))
	defer ticker.Stop()

	for {
		select {
		case <-closeCtx.Done():
			_ = u.tryConfirmClean(min(unconfirmedCleanupStepBudget, hold))
			return
		case <-holdTimer.C:
			_ = u.tryConfirmClean(min(unconfirmedCleanupStepBudget, hold))
			return
		case <-ticker.C:
			if u.tryConfirmClean(unconfirmedCleanupStepBudget) {
				return
			}
		}
	}
}

func superviseUnconfirmedCleanup(
	closeCtx context.Context,
	mu *sync.Mutex,
	closed *bool,
	inFlightWg *sync.WaitGroup,
	lease *Lease,
	sup *unconfirmedCommandCleanup,
) bool {
	if sup == nil {
		return false
	}
	mu.Lock()
	if *closed || (closeCtx != nil && closeCtx.Err() != nil) {
		mu.Unlock()
		sup.finalize()
		return false
	}
	inFlightWg.Add(1)
	mu.Unlock()

	go func() {
		defer inFlightWg.Done()
		defer func() {
			sup.finalize()
			if lease != nil {
				lease.Release()
			}
		}()
		sup.runBoundedHold(closeCtx)
	}()
	return true
}

func applySupervisedCleanupOutcome(
	closeCtx context.Context,
	mu *sync.Mutex,
	closed *bool,
	inFlightWg *sync.WaitGroup,
	lease *Lease,
	sentinel error,
	sup *unconfirmedCommandCleanup,
	err error,
) (bool, error) {
	if sup == nil {
		return false, err
	}
	transferred := superviseUnconfirmedCleanup(closeCtx, mu, closed, inFlightWg, lease, sup)
	if err == nil {
		return transferred, fmt.Errorf("%w: %w", sentinel, sup.result.err())
	}
	return transferred, fmt.Errorf("%w (%w)", err, sup.result.err())
}

func finalizeDirectOneShotCleanup(sentinel error, sup *unconfirmedCommandCleanup, err error) error {
	if sup == nil {
		return err
	}
	sup.finalize()
	if err == nil {
		return fmt.Errorf("%w: %w", sentinel, sup.result.err())
	}
	return fmt.Errorf("%w (%w)", err, sup.result.err())
}

func reapManagedCommandTreeSupervised(cmd *exec.Cmd) (managedReapResult, *unconfirmedCommandCleanup) {
	return reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{})
}

func fillManagedReapHooks(cmd *exec.Cmd, hooks managedReapHooks) managedReapHooks {
	if hooks.now == nil {
		hooks.now = time.Now
	}
	trBudget, hasTrBudget, trHold := lookupManagedTrackerBudgets(cmd)
	if !hooks.hasBudget && hooks.budget == 0 {
		if hasTrBudget {
			hooks.budget = trBudget
		} else {
			hooks.budget = defaultMultimodalLineageReapBudget
		}
	}
	if hooks.unconfirmedHold == 0 {
		if trHold != 0 {
			hooks.unconfirmedHold = trHold
		} else {
			hooks.unconfirmedHold = defaultUnconfirmedSurvivorLeaseHold
		}
	}
	if hooks.reapPlatform == nil {
		hooks.reapPlatform = reapManagedCommandPlatform
	}
	if hooks.retryPlatform == nil {
		hooks.retryPlatform = retryProcPipeReapOps
	}
	if hooks.waitEmpty == nil {
		hooks.waitEmpty = process.WaitEmpty
	}
	if hooks.signalCmd == nil {
		hooks.signalCmd = process.Signal
	}
	if hooks.reapLineage == nil {
		hooks.reapLineage = process.ReapLaunchLineage
	}
	if hooks.releaseCmd == nil {
		hooks.releaseCmd = process.Release
	}
	return hooks
}

func reapManagedCommandTreeSupervisedWith(cmd *exec.Cmd, rawHooks managedReapHooks) (managedReapResult, *unconfirmedCommandCleanup) {
	if cmd == nil {
		return managedReapResult{status: managedReapClean}, nil
	}
	hooks := fillManagedReapHooks(cmd, rawHooks)
	nowFn := hooks.now
	deadline := nowFn().Add(hooks.budget)

	if !nowFn().Before(deadline) {
		pipeOps := snapshotManagedTrackerPipeOps(cmd, nowFn)
		_ = drainAndDetachManagedCommandTracker(cmd, 0, minPostCloseDrainJoinBound)
		res := managedReapResult{
			status: managedReapTimedOut,
			reason: "teardown deadline exhausted before reap",
		}
		return res, &unconfirmedCommandCleanup{
			cmd:        cmd,
			result:     res,
			pipeOps:    pipeOps,
			holdBudget: hooks.unconfirmedHold,
			hooks:      hooks,
		}
	}

	rem := deadline.Sub(nowFn())
	lineageReserve := min(rem/3, maxTeardownLineageReserve)
	pipeDeadline := deadline.Add(-lineageReserve)
	pipeRep := hooks.reapPlatform(cmd, pipeDeadline, nowFn)

	empty := hooks.waitEmpty(cmd, 0)
	if !empty {
		_ = hooks.signalCmd(cmd, syscall.SIGKILL)
	}

	var lineageRep process.ReapReport
	lineageSkippedOnDeadline := false
	if rem = deadline.Sub(nowFn()); rem > 0 {
		lineageRep = hooks.reapLineage(cmd, rem)
	} else {
		lineageSkippedOnDeadline = true
	}

	if pipeRep.status != managedReapClean && pipeRep.ops.hasPipeSentinel() {
		if rem = deadline.Sub(nowFn()); rem > 0 {
			retryRep := hooks.retryPlatform(pipeRep.ops, deadline)
			for _, pid := range retryRep.signaledPIDs {
				if !slices.Contains(pipeRep.signaledPIDs, pid) {
					pipeRep.signaledPIDs = append(pipeRep.signaledPIDs, pid)
				}
			}
			if retryRep.status == managedReapClean {
				pipeRep.status = managedReapClean
				pipeRep.liveHolders = 0
				pipeRep.unconfirmed = 0
				pipeRep.reason = ""
			}
		}
	}

	if !empty {
		empty = hooks.waitEmpty(cmd, 0)
		if !empty {
			if rem = deadline.Sub(nowFn()); rem > 0 {
				empty = hooks.waitEmpty(cmd, rem)
			}
		}
	}

	rem = deadline.Sub(nowFn())
	var graceDrain time.Duration
	if pipeRep.status == managedReapClean && !lineageSkippedOnDeadline && lineageRep.Remaining == 0 && empty && rem > 0 {
		graceDrain = min(defaultMultimodalPipeWaitDelay, rem)
	}
	joinBound := min(max(deadline.Sub(nowFn()), minPostCloseDrainJoinBound), maxPostCloseDrainJoinBound)
	drainTimedOut := drainAndDetachManagedCommandTracker(cmd, graceDrain, joinBound)

	res := managedReapResult{
		status:       managedReapClean,
		signaledPIDs: pipeRep.signaledPIDs,
	}
	if pipeRep.status != managedReapClean {
		res.status = pipeRep.status
		res.liveHolders = pipeRep.liveHolders
		res.unconfirmed = pipeRep.unconfirmed
		res.reason = pipeRep.reason
	}
	if lineageSkippedOnDeadline && res.status == managedReapClean {
		res.status = managedReapTimedOut
		res.reason = "teardown deadline expired before launch lineage reap"
	}
	if lineageRep.Remaining > 0 {
		res.lineageRemain = lineageRep.Remaining
		if res.status == managedReapClean {
			res.status = classifyLineageSurvivorStatus(lineageRep.Survivors)
			res.reason = fmt.Sprintf("launch lineage reported %d unconfirmed survivor(s)", lineageRep.Remaining)
		}
	}
	if !empty && res.status == managedReapClean {
		res.status = managedReapTimedOut
		res.reason = "owned process group or job container remained non-empty"
	}
	if drainTimedOut && res.status == managedReapClean {
		res.status = managedReapTimedOut
		res.reason = "pipe reader drain timed out"
	}

	if res.clean() {
		hooks.releaseCmd(cmd)
		return res, nil
	}
	return res, &unconfirmedCommandCleanup{
		cmd:        cmd,
		result:     res,
		pipeOps:    pipeRep.ops,
		holdBudget: hooks.unconfirmedHold,
		hooks:      hooks,
	}
}

func classifyLineageSurvivorStatus(survivors []process.ReapSurvivor) managedReapStatus {
	for _, s := range survivors {
		if s.Status == process.ProbeUnknown {
			return managedReapUnknown
		}
	}
	return managedReapTimedOut
}
