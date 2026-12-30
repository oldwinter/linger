package multimodal

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"slices"
	"sync"
	"sync/atomic"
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
	maxPostCloseDrainJoinBound          = 50 * time.Millisecond
	maxBoundedProcessReleaseWait        = 50 * time.Millisecond
	minCleanProcessReleaseWait          = 5 * time.Millisecond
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

type managedTrackerHookOverrides struct {
	reapBudget      time.Duration
	hasReapBudget   bool
	unconfirmedHold time.Duration
	signalCmd       func(cmd *exec.Cmd, sig syscall.Signal) error
	releaseCmd      func(cmd *exec.Cmd)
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

func callBoundedDuration(budget time.Duration, fn func()) bool {
	if fn == nil {
		return true
	}
	if budget <= 0 {
		return false
	}
	done := make(chan struct{})
	go func() {
		defer func() {
			_ = recover()
			close(done)
		}()
		fn()
	}()
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}

type boundedProcessRelease struct {
	once     sync.Once
	done     chan struct{}
	panicked atomic.Bool
}

func newBoundedProcessRelease() *boundedProcessRelease {
	return &boundedProcessRelease{done: make(chan struct{})}
}

func (r *boundedProcessRelease) runBounded(cmd *exec.Cmd, releaseFn func(*exec.Cmd), budget time.Duration) bool {
	if cmd == nil || releaseFn == nil {
		return true
	}
	r.once.Do(func() {
		go func() {
			defer func() {
				if rec := recover(); rec != nil {
					r.panicked.Store(true)
				}
				close(r.done)
			}()
			releaseFn(cmd)
		}()
	})
	select {
	case <-r.done:
		return !r.panicked.Load()
	default:
	}
	if budget <= 0 {
		return false
	}
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case <-r.done:
		return !r.panicked.Load()
	case <-timer.C:
		return false
	}
}

type unconfirmedCommandCleanup struct {
	mu             sync.Mutex
	cmd            *exec.Cmd
	result         managedReapResult
	pipeOps        procPipeReapOps
	holdBudget     time.Duration
	hooks          managedReapHooks
	releaser       *boundedProcessRelease
	releasePending bool
}

func (u *unconfirmedCommandCleanup) snapshotResult() managedReapResult {
	if u == nil {
		return managedReapResult{status: managedReapClean}
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.result
}

func (u *unconfirmedCommandCleanup) formattedErr(sentinel error) error {
	resErr := u.snapshotResult().err()
	if resErr == nil {
		resErr = errors.New("unconfirmed subprocess cleanup (unknown)")
	}
	if sentinel == nil {
		return resErr
	}
	return fmt.Errorf("%w: %w", sentinel, resErr)
}

func (u *unconfirmedCommandCleanup) releaseWaitBudget() time.Duration {
	if u == nil {
		return 0
	}
	if u.holdBudget > 0 {
		return min(maxBoundedProcessReleaseWait, max(u.holdBudget, minCleanProcessReleaseWait))
	}
	return maxBoundedProcessReleaseWait
}

func (u *unconfirmedCommandCleanup) finalizeBounded(budget time.Duration) bool {
	if u == nil {
		return true
	}
	u.mu.Lock()
	if u.releaser == nil {
		u.releaser = newBoundedProcessRelease()
	}
	rel := u.releaser
	cmd := u.cmd
	releaseFn := u.hooks.releaseCmd
	u.mu.Unlock()

	ok := rel.runBounded(cmd, releaseFn, budget)
	if ok {
		u.mu.Lock()
		u.releasePending = false
		u.mu.Unlock()
	}
	return ok
}

func (u *unconfirmedCommandCleanup) finalizeAfterHold() bool {
	if u == nil {
		return true
	}
	u.mu.Lock()
	alreadyStarted := u.releaser != nil
	u.mu.Unlock()
	if alreadyStarted && u.holdBudget > 0 {
		return u.finalizeBounded(0)
	}
	return u.finalizeBounded(u.releaseWaitBudget())
}

func (u *unconfirmedCommandCleanup) finalize() {
	if u == nil {
		return
	}
	_ = u.finalizeBounded(u.releaseWaitBudget())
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

	u.mu.Lock()
	ops := u.pipeOps
	relPending := u.releasePending
	rel := u.releaser
	u.mu.Unlock()

	if ops.active() {
		rep := u.hooks.retryPlatform(ops, stepDeadline)
		u.mu.Lock()
		u.pipeOps = rep.ops
		if rep.status != managedReapClean {
			u.result.status = rep.status
			u.result.liveHolders = rep.liveHolders
			u.result.unconfirmed = rep.unconfirmed
			if rep.reason != "" {
				u.result.reason = rep.reason
			}
			u.mu.Unlock()
			return false
		}
		u.mu.Unlock()
	}
	if u.cmd != nil {
		rem := stepDeadline.Sub(nowFn())
		if rem <= 0 {
			return false
		}
		linRep := u.hooks.reapLineage(u.cmd, rem)
		if linRep.Remaining > 0 {
			u.mu.Lock()
			u.result.lineageRemain = linRep.Remaining
			u.result.status = classifyLineageSurvivorStatus(linRep.Survivors)
			u.result.reason = fmt.Sprintf("launch lineage reported %d unconfirmed survivor(s)", linRep.Remaining)
			u.mu.Unlock()
			return false
		}
		if !u.hooks.waitEmpty(u.cmd, 0) {
			return false
		}
	}
	if relPending && rel != nil {
		rem := max(time.Duration(0), stepDeadline.Sub(nowFn()))
		if !rel.runBounded(u.cmd, u.hooks.releaseCmd, rem) {
			return false
		}
		u.mu.Lock()
		u.releasePending = false
		u.mu.Unlock()
	}
	return true
}

// runBoundedHold enforces the bounded quarantine hold independently of adapter
// Close cancellation so MemoryArbiter leases stay held during quarantine.
func (u *unconfirmedCommandCleanup) runBoundedHold() bool {
	if u == nil {
		return true
	}
	hold := u.holdBudget
	if hold <= 0 {
		return u.tryConfirmClean(unconfirmedCleanupStepBudget)
	}
	stepBudget := min(unconfirmedCleanupStepBudget, hold)
	holdTimer := time.NewTimer(hold)
	defer holdTimer.Stop()
	ticker := time.NewTicker(min(unconfirmedCleanupPollInterval, hold))
	defer ticker.Stop()

	for {
		select {
		case <-holdTimer.C:
			return u.tryConfirmClean(stepBudget)
		case <-ticker.C:
			select {
			case <-holdTimer.C:
				return u.tryConfirmClean(stepBudget)
			default:
			}
			if u.tryConfirmClean(stepBudget) {
				return true
			}
		}
	}
}

type supervisedCleanupTracker struct {
	mu            sync.Mutex
	active        int
	waitCh        chan struct{}
	activeErr     error
	unresolvedErr error
}

func (t *supervisedCleanupTracker) handOff(
	lease *Lease,
	sentinel error,
	sup *unconfirmedCommandCleanup,
	runErr error,
) (bool, error) {
	if sup == nil {
		return false, runErr
	}
	initialErr := sup.formattedErr(sentinel)
	t.mu.Lock()
	if t.active == 0 {
		t.waitCh = make(chan struct{})
		t.activeErr = nil
	}
	t.active++
	t.activeErr = errors.Join(t.activeErr, initialErr)
	t.mu.Unlock()

	go func() {
		unresolved := initialErr
		defer func() {
			t.finishOne(unresolved)
		}()
		if lease != nil {
			defer lease.Release()
		}
		defer func() {
			if rec := recover(); rec != nil && unresolved == nil {
				unresolved = fmt.Errorf("%w: unconfirmed cleanup supervisor panic: %v", sentinel, rec)
			}
		}()

		cleanConfirmed := sup.runBoundedHold()
		releaseOK := sup.finalizeAfterHold()
		if cleanConfirmed && releaseOK {
			unresolved = nil
		} else if cleanConfirmed && !releaseOK {
			unresolved = fmt.Errorf("%w: %w", sentinel, managedReapResult{
				status: managedReapTimedOut,
				reason: "process watcher release timed out",
			}.err())
		} else {
			unresolved = sup.formattedErr(sentinel)
		}
	}()

	if runErr == nil {
		return true, initialErr
	}
	return true, fmt.Errorf("%w (%w)", runErr, sup.snapshotResult().err())
}

func (t *supervisedCleanupTracker) finishOne(unresolved error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if unresolved != nil {
		t.unresolvedErr = errors.Join(t.unresolvedErr, unresolved)
	}
	if t.active > 0 {
		t.active--
	}
	if t.active == 0 && t.waitCh != nil {
		close(t.waitCh)
		t.waitCh, t.activeErr = nil, nil
	}
}

func (t *supervisedCleanupTracker) wait(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	t.mu.Lock()
	ch := t.waitCh
	activeErr := t.activeErr
	unresolved := t.unresolvedErr
	t.mu.Unlock()

	if ch == nil {
		return unresolved
	}
	select {
	case <-ch:
		t.mu.Lock()
		err := t.unresolvedErr
		t.mu.Unlock()
		return err
	case <-ctx.Done():
		if activeErr != nil {
			return fmt.Errorf("%w: quarantine hold still active (%w)", ctx.Err(), activeErr)
		}
		return fmt.Errorf("%w: quarantine hold still active", ctx.Err())
	}
}

func waitSupervisedAdapterClose(
	ctx context.Context,
	stopErr error,
	inFlightWg *sync.WaitGroup,
	cleanup *supervisedCleanupTracker,
) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if inFlightWg != nil {
		waitDone := make(chan struct{})
		go func() {
			inFlightWg.Wait()
			close(waitDone)
		}()
		select {
		case <-waitDone:
		case <-ctx.Done():
			if stopErr != nil && errors.Is(stopErr, ctx.Err()) {
				return stopErr
			}
			return errors.Join(stopErr, ctx.Err())
		}
	}
	var cleanupErr error
	if cleanup != nil {
		cleanupErr = cleanup.wait(ctx)
	}
	return errors.Join(stopErr, cleanupErr)
}

func reapManagedCommandTreeSupervised(cmd *exec.Cmd) (managedReapResult, *unconfirmedCommandCleanup) {
	return reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{})
}

func fillManagedReapHooks(cmd *exec.Cmd, hooks managedReapHooks) managedReapHooks {
	if hooks.now == nil {
		hooks.now = time.Now
	}
	ov := lookupManagedTrackerOverrides(cmd)
	if !hooks.hasBudget && hooks.budget == 0 {
		if ov.hasReapBudget {
			hooks.budget = ov.reapBudget
		} else {
			hooks.budget = defaultMultimodalLineageReapBudget
		}
	}
	if hooks.unconfirmedHold == 0 {
		if ov.unconfirmedHold != 0 {
			hooks.unconfirmedHold = ov.unconfirmedHold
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
		if ov.signalCmd != nil {
			hooks.signalCmd = ov.signalCmd
		} else {
			hooks.signalCmd = process.Signal
		}
	}
	if hooks.reapLineage == nil {
		hooks.reapLineage = process.ReapLaunchLineage
	}
	if hooks.releaseCmd == nil {
		if ov.releaseCmd != nil {
			hooks.releaseCmd = ov.releaseCmd
		} else {
			hooks.releaseCmd = process.Release
		}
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
		_ = drainAndDetachManagedCommandTracker(cmd, 0, deadline, nowFn)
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
	signalTimedOut := false
	if !empty {
		if sigRem := deadline.Sub(nowFn()); sigRem > 0 {
			if !callBoundedDuration(sigRem, func() {
				_ = hooks.signalCmd(cmd, syscall.SIGKILL)
			}) {
				signalTimedOut = true
			}
		} else {
			signalTimedOut = true
		}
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
			pipeRep.ops = retryRep.ops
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
			} else {
				pipeRep.status = retryRep.status
				pipeRep.liveHolders = retryRep.liveHolders
				pipeRep.unconfirmed = retryRep.unconfirmed
				if retryRep.reason != "" {
					pipeRep.reason = retryRep.reason
				}
			}
		}
	}

	if !empty {
		empty = hooks.waitEmpty(cmd, 0)
		if !empty && !signalTimedOut {
			if rem = deadline.Sub(nowFn()); rem > 0 {
				empty = hooks.waitEmpty(cmd, rem)
			}
		}
	}

	rem = deadline.Sub(nowFn())
	var graceDrain time.Duration
	if pipeRep.status == managedReapClean && !signalTimedOut && !lineageSkippedOnDeadline && lineageRep.Remaining == 0 && empty && rem > 0 {
		postCloseReserve := min(rem/2, maxPostCloseDrainJoinBound)
		graceDrain = min(defaultMultimodalPipeWaitDelay, max(time.Duration(0), rem-postCloseReserve))
	}
	drainTimedOut := drainAndDetachManagedCommandTracker(cmd, graceDrain, deadline, nowFn)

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
	if signalTimedOut && res.status == managedReapClean {
		res.status = managedReapTimedOut
		res.reason = "teardown deadline expired while signaling process group"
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
		rel := newBoundedProcessRelease()
		relBudget := deadline.Sub(nowFn())
		if relBudget < minCleanProcessReleaseWait {
			relBudget = min(maxBoundedProcessReleaseWait, max(hooks.budget, minCleanProcessReleaseWait))
		}
		if rel.runBounded(cmd, hooks.releaseCmd, relBudget) {
			return res, nil
		}
		res.status = managedReapTimedOut
		res.reason = "process watcher release timed out"
		return res, &unconfirmedCommandCleanup{
			cmd:            cmd,
			result:         res,
			pipeOps:        pipeRep.ops,
			holdBudget:     hooks.unconfirmedHold,
			hooks:          hooks,
			releaser:       rel,
			releasePending: true,
		}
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
