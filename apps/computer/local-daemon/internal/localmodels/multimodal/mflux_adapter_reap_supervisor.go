package multimodal

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

type unconfirmedCommandCleanup struct {
	mu                 sync.Mutex
	cmd                *exec.Cmd
	result             managedReapResult
	pipeOps            procPipeReapOps
	holdBudget         time.Duration
	hooks              managedReapHooks
	releaser           *boundedProcessRelease
	releasePending     bool
	releaseOnlyPending bool
	detachedWaiter     *managedCommandWaiter
}

func (u *unconfirmedCommandCleanup) snapshotResult() managedReapResult {
	if u == nil {
		return managedReapResult{status: managedReapClean}
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.result
}

func (u *unconfirmedCommandCleanup) isClean() bool {
	return u.snapshotResult().clean()
}

func (u *unconfirmedCommandCleanup) markClean() {
	if u == nil {
		return
	}
	u.mu.Lock()
	u.result.status = managedReapClean
	u.result.liveHolders = 0
	u.result.unconfirmed = 0
	u.result.lineageRemain = 0
	u.result.reason = ""
	u.releasePending = false
	u.mu.Unlock()
}

func (u *unconfirmedCommandCleanup) markReleasePanicked() {
	if u == nil {
		return
	}
	u.mu.Lock()
	u.result.status = managedReapUnknown
	u.result.reason = "process watcher release panicked"
	u.mu.Unlock()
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
	if u.detachedWaiter != nil {
		u.mu.Unlock()
		return u.isClean()
	}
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
	dw := u.detachedWaiter
	relOnly := u.releaseOnlyPending
	clean := u.result.clean()
	alreadyStarted := u.releaser != nil
	rel := u.releaser
	u.mu.Unlock()

	if dw != nil {
		return clean
	}
	if relOnly {
		if clean {
			return true
		}
		if rel == nil {
			u.markClean()
			return true
		}
		if rel.runBounded(u.cmd, u.hooks.releaseCmd, 0) {
			u.markClean()
			return true
		}
		if rel.panicked.Load() {
			u.markReleasePanicked()
		}
		return false
	}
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
	if u == nil {
		return false
	}
	u.mu.Lock()
	relOnly := u.releaseOnlyPending
	rel := u.releaser
	dw := u.detachedWaiter
	ops := u.pipeOps
	relPending := u.releasePending
	u.mu.Unlock()

	if dw != nil {
		return u.isClean()
	}
	if relOnly {
		if rel == nil {
			u.markClean()
			return true
		}
		if rel.runBounded(u.cmd, u.hooks.releaseCmd, max(stepBudget, 0)) {
			u.markClean()
			return true
		}
		if rel.panicked.Load() {
			u.markReleasePanicked()
		}
		return false
	}
	if stepBudget <= 0 {
		return false
	}

	nowFn := u.hooks.now
	if nowFn == nil {
		nowFn = time.Now
	}
	stepDeadline := nowFn().Add(stepBudget)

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
	u.mu.Lock()
	relOnly := u.releaseOnlyPending
	rel := u.releaser
	dw := u.detachedWaiter
	u.mu.Unlock()

	if dw != nil {
		return u.runDetachedWaiterHold(dw)
	}
	if relOnly {
		return u.runReleaseOnlyHold(rel)
	}

	nowFn := u.hooks.now
	if nowFn == nil {
		nowFn = time.Now
	}
	hold := u.holdBudget
	if hold <= 0 {
		return u.tryConfirmClean(unconfirmedCleanupStepBudget)
	}
	stepBudget := min(unconfirmedCleanupStepBudget, hold)
	holdDeadline := nowFn().Add(hold)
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
			remHold := holdDeadline.Sub(nowFn())
			if remHold <= 0 {
				return u.tryConfirmClean(stepBudget)
			}
			if u.tryConfirmClean(min(stepBudget, remHold)) {
				return true
			}
		}
	}
}

func (u *unconfirmedCommandCleanup) runReleaseOnlyHold(rel *boundedProcessRelease) bool {
	if rel == nil {
		u.markClean()
		return true
	}
	select {
	case <-rel.done:
		if !rel.panicked.Load() {
			u.markClean()
			return true
		}
		u.markReleasePanicked()
		return false
	default:
	}
	hold := u.holdBudget
	if hold <= 0 {
		return u.tryConfirmClean(unconfirmedCleanupStepBudget)
	}
	holdTimer := time.NewTimer(hold)
	defer holdTimer.Stop()
	select {
	case <-rel.done:
		if !rel.panicked.Load() {
			u.markClean()
			return true
		}
		u.markReleasePanicked()
		return false
	case <-holdTimer.C:
		if rel.runBounded(u.cmd, u.hooks.releaseCmd, 0) {
			u.markClean()
			return true
		}
		if rel.panicked.Load() {
			u.markReleasePanicked()
		}
		return false
	}
}

func (u *unconfirmedCommandCleanup) runDetachedWaiterHold(dw *managedCommandWaiter) bool {
	nowFn := u.hooks.now
	if nowFn == nil {
		nowFn = time.Now
	}
	hold := u.holdBudget
	if hold <= 0 {
		hold = unconfirmedCleanupStepBudget
	}
	holdDeadline := nowFn().Add(hold)
	holdTimer := time.NewTimer(hold)
	defer holdTimer.Stop()

	select {
	case <-dw.exited:
		innerSup, ok := dw.claimDetachedSupervisor()
		if !ok {
			return false
		}
		if innerSup == nil {
			u.markClean()
			return true
		}
		innerSup.holdBudget = max(time.Duration(0), holdDeadline.Sub(nowFn()))
		cleanOK := innerSup.runBoundedHold()
		relOK := innerSup.finalizeAfterHold()
		if cleanOK && relOK {
			u.markClean()
			return true
		}
		u.mu.Lock()
		if cleanOK && !relOK {
			u.result = managedReapResult{
				status: managedReapTimedOut,
				reason: "process watcher release timed out",
			}
		} else {
			u.result = innerSup.snapshotResult()
		}
		u.mu.Unlock()
		return false
	case <-holdTimer.C:
		dw.markDetachedHoldExpired()
		return false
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

func signalManagedProcessCmd(cmd *exec.Cmd, sig syscall.Signal) error {
	if cmd == nil {
		return nil
	}
	var err error
	if ov := lookupManagedTrackerOverrides(cmd); ov.signalCmd != nil {
		err = ov.signalCmd(cmd, sig)
	} else {
		err = process.Signal(cmd, sig)
	}
	if errors.Is(err, os.ErrProcessDone) {
		return nil
	}
	return err
}

func stopManagedProcess(ctx context.Context, cmd *exec.Cmd, exited <-chan struct{}, gracefulStopTimeout time.Duration) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if cmd == nil {
		return nil
	}
	if exited != nil {
		select {
		case <-exited:
			return nil
		default:
		}
	}

	var killOnce sync.Once
	var killDone chan struct{}
	startKillAsync := func() <-chan struct{} {
		killOnce.Do(func() {
			killDone = make(chan struct{})
			signalManagedCommandGroup(cmd, syscall.SIGKILL)
			go func() {
				defer func() {
					_ = recover()
					close(killDone)
				}()
				_ = signalManagedProcessCmd(cmd, syscall.SIGKILL)
			}()
		})
		return killDone
	}

	if ctx.Err() != nil {
		_ = startKillAsync()
		if exited != nil {
			select {
			case <-exited:
				return nil
			default:
			}
		}
		return ctx.Err()
	}

	signalManagedCommandGroup(cmd, syscall.SIGTERM)
	termDone := make(chan struct{})
	go func() {
		defer func() {
			_ = recover()
			close(termDone)
		}()
		_ = signalManagedProcessCmd(cmd, syscall.SIGTERM)
	}()

	if exited == nil {
		select {
		case <-termDone:
		case <-ctx.Done():
			_ = startKillAsync()
			return ctx.Err()
		}
		kd := startKillAsync()
		select {
		case <-kd:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}

	grace := gracefulStopTimeout
	if grace <= 0 {
		grace = DefaultMFluxGracefulStopTimeout
	}
	timer := time.NewTimer(grace)
	defer timer.Stop()

	select {
	case <-exited:
		return nil
	case <-timer.C:
		_ = startKillAsync()
		select {
		case <-exited:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	case <-ctx.Done():
		_ = startKillAsync()
		select {
		case <-exited:
			return nil
		default:
			return ctx.Err()
		}
	}
}

type managedCommandWaiter struct {
	cmd          *exec.Cmd
	tmpDir       string
	initialHooks managedReapHooks
	exited       chan struct{}

	mu          sync.Mutex
	done        bool
	detached    bool
	holdExpired bool
	claimed     bool
	waitErr     error
	cleanupSup  *unconfirmedCommandCleanup
}

func newManagedCommandWaiter(cmd *exec.Cmd, tmpDir string) *managedCommandWaiter {
	return &managedCommandWaiter{
		cmd:          cmd,
		tmpDir:       tmpDir,
		initialHooks: fillManagedReapHooks(cmd, managedReapHooks{}),
		exited:       make(chan struct{}),
	}
}

func (w *managedCommandWaiter) start(onReaped func()) {
	go func() {
		waitErr := waitManagedCommand(w.cmd)
		_, sup := reapManagedCommandTreeSupervised(w.cmd)
		if onReaped != nil {
			onReaped()
		}
		w.mu.Lock()
		w.waitErr = waitErr
		w.cleanupSup = sup
		w.done = true
		detached := w.detached
		expired := w.holdExpired
		if expired {
			w.claimed = true
		}
		w.mu.Unlock()
		close(w.exited)

		if expired && sup != nil {
			sup.finalize()
		}
		if detached && w.tmpDir != "" {
			_ = os.RemoveAll(w.tmpDir)
		}
	}()
}

func (w *managedCommandWaiter) waitResult() (*unconfirmedCommandCleanup, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.cleanupSup, w.waitErr
}

func (w *managedCommandWaiter) detachSupervisor() (*unconfirmedCommandCleanup, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.done {
		return w.cleanupSup, false
	}
	w.detached = true
	res := managedReapResult{
		status: managedReapTimedOut,
		reason: "subprocess stop or wait barrier timed out",
	}
	return &unconfirmedCommandCleanup{
		cmd:            w.cmd,
		result:         res,
		holdBudget:     w.initialHooks.unconfirmedHold,
		hooks:          w.initialHooks,
		detachedWaiter: w,
	}, true
}

func (w *managedCommandWaiter) claimDetachedSupervisor() (*unconfirmedCommandCleanup, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.holdExpired || w.claimed {
		return nil, false
	}
	w.claimed = true
	return w.cleanupSup, true
}

func (w *managedCommandWaiter) markDetachedHoldExpired() {
	w.mu.Lock()
	shouldFinalize := w.done && !w.claimed
	if shouldFinalize {
		w.claimed = true
	}
	w.holdExpired = true
	sup := w.cleanupSup
	w.mu.Unlock()
	if shouldFinalize && sup != nil {
		sup.finalize()
	}
}

func (w *managedCommandWaiter) stopAndAwaitBounded(gracefulStopTimeout time.Duration) (*unconfirmedCommandCleanup, bool) {
	grace := gracefulStopTimeout
	if grace <= 0 {
		grace = DefaultMFluxGracefulStopTimeout
	}
	stopBudget := grace + max(w.initialHooks.budget, 0)*2
	stopCtx, stopCancel := context.WithTimeout(context.Background(), stopBudget)
	_ = stopManagedProcess(stopCtx, w.cmd, w.exited, grace)
	var sup *unconfirmedCommandCleanup
	var detached bool
	select {
	case <-w.exited:
		sup, _ = w.waitResult()
	case <-stopCtx.Done():
		sup, detached = w.detachSupervisor()
	}
	stopCancel()
	return sup, detached
}
