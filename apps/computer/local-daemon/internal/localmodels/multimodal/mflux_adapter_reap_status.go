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
	maxTeardownLineageReserve           = 400 * time.Millisecond
	maxTeardownReleaseReserve           = 250 * time.Millisecond
	unconfirmedCleanupPollInterval      = 40 * time.Millisecond
	unconfirmedCleanupStepBudget        = 600 * time.Millisecond
	maxPostCloseDrainJoinBound          = 50 * time.Millisecond
	maxBoundedProcessReleaseWait        = 500 * time.Millisecond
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
	onPipeReap      func(rep procPipeReapReport)
}

type managedReapHooks struct {
	now             func() time.Time
	budget          time.Duration
	hasBudget       bool
	unconfirmedHold time.Duration
	reapPlatform    func(cmd *exec.Cmd, deadline time.Time, now func() time.Time) procPipeReapReport
	retryPlatform   func(ops procPipeReapOps, deadline time.Time) procPipeReapReport
	onPipeReap      func(rep procPipeReapReport)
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
	if hooks.onPipeReap == nil {
		hooks.onPipeReap = ov.onPipeReap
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
	releaseReserve := min(max(rem/4, min(minCleanProcessReleaseWait, rem/2)), maxTeardownReleaseReserve)
	workRem := rem - releaseReserve
	lineageReserve := min(workRem/3, maxTeardownLineageReserve)
	preReleaseDeadline := deadline.Add(-releaseReserve)
	pipeDeadline := preReleaseDeadline.Add(-lineageReserve)
	pipeRep := hooks.reapPlatform(cmd, pipeDeadline, nowFn)
	if hooks.onPipeReap != nil {
		hooks.onPipeReap(pipeRep)
	}

	empty := hooks.waitEmpty(cmd, 0)
	signalTimedOut := false
	if !empty {
		sigRem := preReleaseDeadline.Sub(nowFn())
		if sigRem > 0 {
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
	linRem := preReleaseDeadline.Sub(nowFn())
	if linRem > 0 {
		lineageRep = hooks.reapLineage(cmd, linRem)
	} else {
		lineageSkippedOnDeadline = true
	}

	if pipeRep.status != managedReapClean && pipeRep.ops.hasPipeSentinel() {
		if rem = preReleaseDeadline.Sub(nowFn()); rem > 0 {
			retryRep := hooks.retryPlatform(pipeRep.ops, preReleaseDeadline)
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
			if waitRem := preReleaseDeadline.Sub(nowFn()); waitRem > 0 {
				empty = hooks.waitEmpty(cmd, waitRem)
			}
		}
	}

	drainRem := preReleaseDeadline.Sub(nowFn())
	var graceDrain time.Duration
	if pipeRep.status == managedReapClean && !signalTimedOut && !lineageSkippedOnDeadline && lineageRep.Remaining == 0 && empty && drainRem > 0 {
		postCloseReserve := min(drainRem/2, maxPostCloseDrainJoinBound)
		graceDrain = min(defaultMultimodalPipeWaitDelay, max(time.Duration(0), drainRem-postCloseReserve))
	}
	drainJoinDeadline := preReleaseDeadline
	if minJoin := nowFn().Add(minCleanProcessReleaseWait); drainJoinDeadline.Before(minJoin) {
		if minJoin.Before(deadline) {
			drainJoinDeadline = minJoin
		} else {
			drainJoinDeadline = deadline
		}
	}
	drainTimedOut := drainAndDetachManagedCommandTracker(cmd, graceDrain, drainJoinDeadline, nowFn)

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
		relBudget := max(time.Duration(0), deadline.Sub(nowFn()))
		if rel.runBounded(cmd, hooks.releaseCmd, relBudget) {
			return res, nil
		}
		res.status = managedReapTimedOut
		res.reason = "process watcher release timed out"
		return res, &unconfirmedCommandCleanup{
			cmd:                cmd,
			result:             res,
			pipeOps:            pipeRep.ops,
			holdBudget:         hooks.unconfirmedHold,
			hooks:              hooks,
			releaser:           rel,
			releasePending:     true,
			releaseOnlyPending: true,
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

func checkOneShotLaunchAllowed(
	mu *sync.Mutex,
	closed *bool,
	cmd **exec.Cmd,
	closedMsg string,
	busySentinel error,
) error {
	mu.Lock()
	isClosed := *closed
	isBusy := *cmd != nil
	mu.Unlock()
	if isClosed {
		return errors.New(closedMsg)
	}
	if isBusy {
		return fmt.Errorf("%w: previous generation worker is still exiting", busySentinel)
	}
	return nil
}

func markManagedSlotDetached(
	mu *sync.Mutex,
	slot **exec.Cmd,
	detachedFlag *bool,
	cmd *exec.Cmd,
	detached bool,
) {
	if !detached {
		return
	}
	mu.Lock()
	if *slot == cmd {
		*detachedFlag = true
	}
	mu.Unlock()
}

func ensureAdapterCloseContextLocked(
	closeCtx *context.Context,
	closeCancel *context.CancelFunc,
	closed bool,
) (context.Context, context.CancelFunc) {
	if *closeCtx == nil {
		ctx, cancel := context.WithCancel(context.Background())
		*closeCtx, *closeCancel = ctx, cancel
		if closed {
			cancel()
		}
	}
	return *closeCtx, *closeCancel
}

func beginAdapterInFlight(
	mu *sync.Mutex,
	closed *bool,
	cmd **exec.Cmd,
	cmdDetached *bool,
	closeCtx *context.Context,
	closeCancel *context.CancelFunc,
	inFlight *int,
	activeModel *string,
	inFlightWg *sync.WaitGroup,
	modelID string,
	setActiveModel bool,
	closedMsg string,
	busySentinel error,
) (func(), context.Context, error) {
	mu.Lock()
	if *closed {
		mu.Unlock()
		return nil, nil, errors.New(closedMsg)
	}
	if !setActiveModel && *cmd != nil && *cmdDetached {
		mu.Unlock()
		return nil, nil, fmt.Errorf("%w: previous generation worker is still exiting", busySentinel)
	}
	cctx, _ := ensureAdapterCloseContextLocked(closeCtx, closeCancel, false)
	*inFlight++
	if setActiveModel {
		*activeModel = modelID
	}
	inFlightWg.Add(1)
	mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			mu.Lock()
			if *inFlight > 0 {
				*inFlight--
			}
			if *inFlight == 0 && *cmd == nil {
				*activeModel = ""
			}
			mu.Unlock()
			inFlightWg.Done()
		})
	}, cctx, nil
}

// oneShotAdmissionGate serializes managed one-shot generation admission before
// MemoryArbiter lease requests so queued callers never evict resident LLMs or
// claim leases while a prior worker is running or still exiting. Zero-value safe.
type oneShotAdmissionGate struct {
	initOnce sync.Once
	ch       chan struct{}
	waiters  atomic.Int32
}

func (g *oneShotAdmissionGate) slot() chan struct{} {
	g.initOnce.Do(func() {
		g.ch = make(chan struct{}, 1)
	})
	return g.ch
}

func (g *oneShotAdmissionGate) waiting() int32 {
	return g.waiters.Load()
}

func (g *oneShotAdmissionGate) acquire(
	ctx context.Context,
	closeCtx context.Context,
	mu *sync.Mutex,
	closed *bool,
	cmd **exec.Cmd,
	closedMsg string,
	busySentinel error,
) (func(), error) {
	if ctx == nil {
		ctx = context.Background()
	}
	mu.Lock()
	isClosed := *closed
	mu.Unlock()
	if isClosed {
		return nil, errors.New(closedMsg)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var closeDone <-chan struct{}
	if closeCtx != nil {
		closeDone = closeCtx.Done()
	}
	ch := g.slot()
	select {
	case ch <- struct{}{}:
	default:
		g.waiters.Add(1)
		select {
		case ch <- struct{}{}:
			g.waiters.Add(-1)
		case <-closeDone:
			g.waiters.Add(-1)
			return nil, errors.New(closedMsg)
		case <-ctx.Done():
			g.waiters.Add(-1)
			mu.Lock()
			closedNow := *closed
			mu.Unlock()
			if closedNow && ctx.Err() == nil {
				return nil, errors.New(closedMsg)
			}
			return nil, ctx.Err()
		}
	}

	if err := checkOneShotLaunchAllowed(mu, closed, cmd, closedMsg, busySentinel); err != nil {
		<-ch
		return nil, err
	}
	if closeDone != nil {
		select {
		case <-closeDone:
			<-ch
			return nil, errors.New(closedMsg)
		default:
		}
	}
	if err := ctx.Err(); err != nil {
		<-ch
		return nil, err
	}

	var releaseOnce sync.Once
	return func() {
		releaseOnce.Do(func() {
			<-ch
		})
	}, nil
}
