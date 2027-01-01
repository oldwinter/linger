// Package process owns command lifetimes and managed child services. Unix
// commands use a dedicated process group; Windows commands join their
// configured job before resuming.
package process

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"sync"
	"syscall"
	"time"
)

func hasNulByteString(s string) bool {
	return strings.IndexByte(s, 0) >= 0
}

func hasAnyNulByteStrings(values []string) bool {
	for _, v := range values {
		if hasNulByteString(v) {
			return true
		}
	}
	return false
}

func validateStartCmdNul(cmd *exec.Cmd) error {
	if cmd == nil || cmd.Path == "" {
		return nil
	}
	if hasNulByteString(cmd.Path) || hasAnyNulByteStrings(cmd.Args) || hasAnyNulByteStrings(cmd.Env) {
		return &os.PathError{
			Op:   "fork/exec",
			Path: cmd.Path,
			Err:  syscall.EINVAL,
		}
	}
	return nil
}

type deferredStdinCopy struct {
	writer    *os.File
	closeOnce sync.Once
	done      chan struct{}
	mu        sync.Mutex
	err       error
}

func (sc *deferredStdinCopy) closeWriter() {
	if sc == nil {
		return
	}
	sc.closeOnce.Do(func() {
		if sc.writer != nil {
			_ = sc.writer.Close()
		}
	})
}

func (sc *deferredStdinCopy) awaitErr(grace time.Duration) error {
	if sc == nil {
		return nil
	}
	select {
	case <-sc.done:
	default:
		if grace > 0 {
			timer := time.NewTimer(grace)
			select {
			case <-sc.done:
				timer.Stop()
			case <-timer.C:
				return nil
			}
		} else {
			return nil
		}
	}
	sc.mu.Lock()
	defer sc.mu.Unlock()
	return sc.err
}

type ownership struct {
	mu               sync.Mutex
	resource         platformResource
	started          bool
	released         bool
	rootExited       bool
	lineageTracked   bool
	launchID         string
	lineageRootPID   int
	lineageRootToken string
	lineageTags      LineageTags
	lineageGuard     *launchGuardState
	stdinCopy        *deferredStdinCopy
}

func (o *ownership) ensureLineageGuardLocked() *launchGuardState {
	if o == nil || !o.lineageTracked {
		return nil
	}
	if o.lineageGuard == nil {
		o.lineageGuard = newLaunchGuardState()
	}
	return o.lineageGuard
}

// Keys represent launches, not reusable operating-system process numbers.
var launches sync.Map // *exec.Cmd -> *ownership

var (
	errStoppedProcessResumeFailed = errors.New("failed to resume stopped process with SIGCONT")
	errParentFreezeFailed         = errors.New("failed to freeze parent process before per-PID SIGKILL")
	errSignalDeliveryFailed       = errors.New("failed to deliver SIGKILL to live owned process")
)

// lockedOutputBuffer is a concurrency-safe io.Writer for CombinedOutput. It
// deliberately does not embed bytes.Buffer so io.Copy cannot bypass mu via an
// unsynchronized ReadFrom while a timed-out background wait finishes draining.
type lockedOutputBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedOutputBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedOutputBuffer) bytesSnapshot() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.buf.Len() == 0 {
		return nil
	}
	out := make([]byte, b.buf.Len())
	copy(out, b.buf.Bytes())
	return out
}

// detachableWriter wraps a caller-supplied non-*os.File io.Writer so that if
// Run returns on post-kill timeout while os/exec's copy goroutine is still
// draining a live child pipe, detach() synchronizes with any in-flight Write
// and stops forwarding bytes to the caller's writer before Run returns.
type detachableWriter struct {
	mu       sync.Mutex
	dst      io.Writer
	detached bool
}

func (w *detachableWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.detached || w.dst == nil {
		return len(p), nil
	}
	return w.dst.Write(p)
}

func (w *detachableWriter) detach() {
	w.mu.Lock()
	w.detached = true
	w.dst = nil
	w.mu.Unlock()
}

func sameWriter(a, b io.Writer) bool {
	if a == nil || b == nil {
		return false
	}
	va, vb := reflect.ValueOf(a), reflect.ValueOf(b)
	if va.Type() != vb.Type() || !va.Comparable() || !vb.Comparable() {
		return false
	}
	return a == b
}

func wrapDetachableOutputWriters(cmd *exec.Cmd) (detach func(), restore func()) {
	if cmd == nil {
		return func() {}, func() {}
	}
	origStdout, origStderr := cmd.Stdout, cmd.Stderr
	var wrapped []*detachableWriter

	wrap := func(w io.Writer) io.Writer {
		if w == nil {
			return nil
		}
		if _, isFile := w.(*os.File); isFile {
			return w
		}
		dw := &detachableWriter{dst: w}
		wrapped = append(wrapped, dw)
		return dw
	}

	if sameWriter(origStdout, origStderr) {
		if shared := wrap(origStdout); shared != origStdout {
			cmd.Stdout = shared
			cmd.Stderr = shared
		}
	} else {
		cmd.Stdout = wrap(origStdout)
		cmd.Stderr = wrap(origStderr)
	}

	detach = func() {
		for _, dw := range wrapped {
			dw.detach()
		}
	}
	restore = func() {
		cmd.Stdout = origStdout
		cmd.Stderr = origStderr
	}
	return detach, restore
}

// Prepare establishes process attributes before Start. It allocates no handles.
func Prepare(cmd *exec.Cmd) { prepareScriptLauncher(cmd); preparePlatform(cmd) }

// Start registers ownership before exec.Cmd can dispatch cancellation. The
// per-launch mutex keeps cancellation from racing Windows job assignment.
func Start(cmd *exec.Cmd) error { return start(context.Background(), cmd, runOptions{}) }

// StartDirectChild is Start with silent breakaway. A descendant that must
// outlive the direct child, such as a loaded inference server, is not killed
// when the Windows job closes. Unix process-group ownership is unchanged.
func StartDirectChild(cmd *exec.Cmd) error {
	return start(context.Background(), cmd, runOptions{directChildOnly: true})
}

type runOptions struct{ windowed, directChildOnly bool }

func start(ctx context.Context, cmd *exec.Cmd, options runOptions) error {
	lease := &ownership{}
	lease.mu.Lock()
	if _, exists := launches.LoadOrStore(cmd, lease); exists {
		lease.mu.Unlock()
		return errors.New("command already has process ownership")
	}
	// Honor any existing cmd.Err first, then validate caller-supplied Path,
	// Args, and Env for NUL bytes BEFORE lineage env overrides (such as
	// replacing LINGERX_LAUNCH_ID). Delegate preflight failures through
	// cmd.Start() without spawning so os/exec closes pre-created pipe ends.
	if cmd != nil && cmd.Err != nil {
		err := cmd.Start()
		lease.mu.Unlock()
		Release(cmd)
		return fmt.Errorf("start owned command: %w", err)
	}
	if validationErr := validateStartCmdNul(cmd); validationErr != nil {
		cmd.Err = validationErr
		err := cmd.Start()
		cmd.Err = nil
		if err == nil {
			err = validationErr
		}
		lease.mu.Unlock()
		Release(cmd)
		return fmt.Errorf("start owned command: %w", err)
	}
	Prepare(cmd)
	var preTags LineageTags
	var preTracked bool
	var preGuard *launchGuardState
	if tags, ok := extractLineageTagsFromEnv(cmd.Env); ok {
		launchID := newLaunchID()
		tags.LaunchID = launchID
		cmd.Env = withEnvOverride(cmd.Env, EnvLaunchID, launchID)
		preTags = tags
		preTracked = true
		preGuard = newLaunchGuardState()
		lease.launchID = launchID
		lease.lineageTags = tags
		lease.lineageGuard = preGuard
	}
	err := lease.resource.create(cmd, options)
	var gate *startGate
	if err == nil {
		gate = prepareStartGatePlatform(cmd, preTracked)
	}
	if err == nil {
		err = cmd.Start()
		gate.afterStart(cmd, err)
	}
	var trackedPID int
	var trackedPGID int
	var trackedToken string
	var trackedTags LineageTags
	var trackedGuard *launchGuardState
	if err == nil {
		err = lease.resource.attach(cmd)
		lease.started = err == nil
		if err == nil && cmd.Process != nil {
			lease.lineageRootPID = cmd.Process.Pid
			lease.lineageRootToken = lookupOwnedRootStartTokenPlatform(cmd.Process.Pid)
			if preTracked {
				lease.lineageTracked = true
				trackedPID = cmd.Process.Pid
				trackedPGID = lease.resource.processGroupID()
				trackedToken = lease.lineageRootToken
				trackedTags = preTags
				trackedGuard = preGuard
			}
		} else {
			gate.abort()
		}
	}
	lease.mu.Unlock()
	if trackedPID > 1 && preTracked {
		// Register the kernel event watcher FIRST while the start gate keeps
		// the child alive prior to execve, eliminating ESRCH on fast-exiting
		// roots and ensuring observation begins from instruction 0.
		registerLaunchWatcherPlatform(lease, trackedPGID, trackedPID, trackedToken, trackedTags, trackedGuard)
		if trackedToken != "" {
			trackLineageProcessPlatform(trackedPID, trackedToken, trackedTags)
		}
	}
	var stdinCopy *deferredStdinCopy
	if err == nil {
		stdinCopy, err = gate.release(ctx, trackedPID)
	} else {
		gate.abort()
	}
	if err == nil && stdinCopy != nil {
		lease.mu.Lock()
		lease.stdinCopy = stdinCopy
		lease.mu.Unlock()
	}
	if err != nil {
		// Wait must run outside the lock: it may wait for a concurrent Cancel.
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
			_ = Wait(cmd)
			// Keep failed helper Process/ProcessState off the caller's cmd so
			// failed gated Start matches standard os/exec.Cmd.Start semantics.
			cmd.Process = nil
			cmd.ProcessState = nil
		}
		Release(cmd)
		return fmt.Errorf("start owned command: %w", err)
	}
	return nil
}

// MarkRootExited records that cmd's root process has been reaped so its
// numeric PID may now be reused by the OS and must never again be trusted as
// this launch's birth-verified root process.
func MarkRootExited(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	var (
		lease              *ownership
		tracked            bool
		pgid               int
		rootPID            int
		immutableRootToken string
		tags               LineageTags
		guard              *launchGuardState
	)
	if v, ok := launches.Load(cmd); ok {
		lease = v.(*ownership)
		lease.mu.Lock()
		wasExited := lease.rootExited
		lease.rootExited = true
		if !wasExited && lease.started && lease.lineageTracked {
			tracked = true
			pgid = lease.resource.processGroupID()
			rootPID = lease.lineageRootPID
			immutableRootToken = lease.lineageRootToken
			tags = lease.lineageTags
			guard = lease.ensureLineageGuardLocked()
		}
		lease.mu.Unlock()
	}
	if tracked {
		syncLaunchWatcherBarrierPlatform(lease)
		if pgid > 1 && immutableRootToken != "" {
			snapshotLaunchDescendantsPlatform(pgid, rootPID, immutableRootToken, true, tags, guard)
		}
	}
}

// SnapshotLaunchDescendants performs an immediate uncached descendant snapshot
// for an owned launch so verified cross-PGID children are pinned before reaping.
func SnapshotLaunchDescendants(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	v, ok := launches.Load(cmd)
	if !ok {
		return
	}
	lease := v.(*ownership)
	lease.mu.Lock()
	if !lease.started || !lease.lineageTracked {
		lease.mu.Unlock()
		return
	}
	pgid := lease.resource.processGroupID()
	rootPID := lease.lineageRootPID
	immutableRootToken := lease.lineageRootToken
	rootExited := lease.rootExited
	tags := lease.lineageTags
	guard := lease.ensureLineageGuardLocked()
	lease.mu.Unlock()
	syncLaunchWatcherBarrierPlatform(lease)
	if pgid > 1 && immutableRootToken != "" {
		snapshotLaunchDescendantsPlatform(pgid, rootPID, immutableRootToken, rootExited, tags, guard)
	}
}

// HasObservationGap reports whether process-lineage observation for cmd
// encountered a gap (for example a missed root watch registration or an
// unattributable fork+exit) such that detached descendant escape cannot be
// ruled out.
func HasObservationGap(cmd *exec.Cmd) bool {
	if cmd == nil {
		return false
	}
	v, ok := launches.Load(cmd)
	if !ok {
		return false
	}
	lease := v.(*ownership)
	lease.mu.Lock()
	tracked := lease.lineageTracked
	guard := lease.lineageGuard
	lease.mu.Unlock()
	if !tracked || guard == nil {
		return false
	}
	syncLaunchWatcherBarrierPlatform(lease)
	return guard.hasObservationGap()
}

// ReapLaunchLineage terminates verified descendants belonging strictly to cmd's
// own launch without touching live sibling launches sharing the same OperationID.
func ReapLaunchLineage(cmd *exec.Cmd, budget time.Duration) ReapReport {
	startAt := time.Now()
	if cmd == nil {
		return ReapReport{}
	}
	v, ok := launches.Load(cmd)
	if !ok {
		return ReapReport{}
	}
	lease := v.(*ownership)
	lease.mu.Lock()
	tracked := lease.started && lease.lineageTracked
	lease.mu.Unlock()
	if !tracked {
		return ReapReport{}
	}
	if budget <= 0 {
		return reapLaunchLineagePlatform(lease)
	}
	return reapLaunchLineageBoundedPlatform(lease, max(budget-time.Since(startAt), 0))
}

// Wait waits for an owned command started via Start or StartDirectChild and
// immediately invalidates its pinned root birth identity on exit so subsequent
// Signal or WaitEmpty calls never treat a recycled PID as the original root.
func Wait(cmd *exec.Cmd) error {
	if cmd == nil {
		return os.ErrProcessDone
	}
	// Pin stdinCopy under the lease lock at Wait entry so a concurrent Release
	// deleting the lease while Wait blocks in MarkRootExited's barrier never
	// drops a completed stdin reader error.
	var sc *deferredStdinCopy
	if v, ok := launches.Load(cmd); ok {
		lease := v.(*ownership)
		lease.mu.Lock()
		sc = lease.stdinCopy
		lease.mu.Unlock()
	}
	err := cmd.Wait()
	MarkRootExited(cmd)
	if sc != nil {
		sc.closeWriter()
		if stdinErr := sc.awaitErr(25 * time.Millisecond); err == nil && stdinErr != nil {
			err = stdinErr
		}
	}
	return err
}

func Signal(cmd *exec.Cmd, signal syscall.Signal) error {
	v, ok := launches.Load(cmd)
	if !ok {
		return os.ErrProcessDone
	}
	lease := v.(*ownership)
	lease.mu.Lock()
	if !lease.started {
		lease.mu.Unlock()
		return os.ErrProcessDone
	}
	tracked := lease.lineageTracked
	pgid := lease.resource.processGroupID()
	rootPID := lease.lineageRootPID
	immutableRootToken := lease.lineageRootToken
	rootExited := lease.rootExited
	tags := lease.lineageTags
	guard := lease.ensureLineageGuardLocked()
	lease.mu.Unlock()
	if tracked && (signal == syscall.SIGTERM || signal == syscall.SIGKILL) {
		syncLaunchWatcherBarrierPlatform(lease)
		if pgid > 1 && immutableRootToken != "" {
			snapshotLaunchDescendantsPlatform(pgid, rootPID, immutableRootToken, rootExited, tags, guard)
		}
	}
	lease.mu.Lock()
	defer lease.mu.Unlock()
	if !lease.started {
		return os.ErrProcessDone
	}
	rootToken := lease.lineageRootToken
	if lease.rootExited {
		rootToken = ""
	}
	return lease.resource.signal(signal, rootPID, rootToken, tracked, tags, guard)
}

// WaitEmpty verifies the owned OS container. It does not infer successful
// cleanup from the leader's exit. Missing ownership is not proof of cleanup.
func WaitEmpty(cmd *exec.Cmd, budget time.Duration) bool {
	deadline := time.NewTimer(max(budget, 0))
	defer deadline.Stop()
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		v, ok := launches.Load(cmd)
		if !ok {
			return false
		}
		lease := v.(*ownership)
		lease.mu.Lock()
		rootToken := lease.lineageRootToken
		if lease.rootExited {
			rootToken = ""
		}
		pgid := lease.resource.processGroupID()
		tracked := lease.lineageTracked
		tags := lease.lineageTags
		guard := lease.lineageGuard
		empty, err := lease.resource.empty(lease.lineageRootPID, rootToken, tracked, tags, guard)
		started := lease.started
		lease.mu.Unlock()
		if !started || err != nil {
			return false
		}
		if empty {
			if tracked && pgid > 1 {
				invalidateLaunchGuardPlatform(guard)
			}
			return true
		}
		select {
		case <-deadline.C:
			return false
		case <-tick.C:
		}
	}
}

func snapshotLaunchDescendantsBounded(lease *ownership, budget time.Duration) bool {
	if lease == nil {
		return true
	}
	lease.mu.Lock()
	if !lease.started || !lease.lineageTracked {
		lease.mu.Unlock()
		return true
	}
	pgid := lease.resource.processGroupID()
	rootPID := lease.lineageRootPID
	immutableRootToken := lease.lineageRootToken
	rootExited := lease.rootExited
	tags := lease.lineageTags
	guard := lease.ensureLineageGuardLocked()
	lease.mu.Unlock()
	if !syncLaunchWatcherBarrierBoundedPlatform(lease, budget) {
		return false
	}
	if pgid > 1 && immutableRootToken != "" {
		snapshotLaunchDescendantsPlatform(pgid, rootPID, immutableRootToken, rootExited, tags, guard)
	}
	return true
}

func signalWithoutBarrier(cmd *exec.Cmd, signal syscall.Signal) error {
	v, ok := launches.Load(cmd)
	if !ok {
		return os.ErrProcessDone
	}
	lease := v.(*ownership)
	lease.mu.Lock()
	defer lease.mu.Unlock()
	if !lease.started {
		return os.ErrProcessDone
	}
	rootToken := lease.lineageRootToken
	if lease.rootExited {
		rootToken = ""
	}
	return lease.resource.signal(signal, lease.lineageRootPID, rootToken, lease.lineageTracked, lease.lineageTags, lease.lineageGuard)
}

// Release drops the launch record and OS handles after the caller has reaped
// the command. Callers requiring cleanup confirmation must use WaitEmpty first.
func Release(cmd *exec.Cmd) {
	if v, ok := launches.LoadAndDelete(cmd); ok {
		lease := v.(*ownership)
		if lease.lineageTracked {
			unregisterLaunchWatcherPlatform(lease)
		}
		retireLaunchGuardPlatform(lease.lineageGuard)
		evictLaunchWatcherCachePlatform(lease.launchID, lease.lineageRootPID)
		if lease.lineageTracked && lease.launchID != "" {
			pruneDeadLaunchEntriesPlatform(lease.launchID)
		}
		lease.mu.Lock()
		sc := lease.stdinCopy
		lease.stdinCopy = nil
		lease.resource.close()
		lease.released = true
		lease.mu.Unlock()
		if sc != nil {
			sc.closeWriter()
		}
	}
}

// Run handles a bounded helper operation, including descendants holding pipes.
// Longer-lived protocol clients use Start/Signal/WaitEmpty/Release directly.
// When cleanup is confirmed with no stop error, Run returns the bare command
// or context error (preserving direct *exec.ExitError and context.Cause checks).
// If Run returns ErrCleanupUnconfirmed, cmd.Wait may still be running in the
// background while ownership is retained; callers must classify exit status via
// errors.As(err, &exitErr) and must not read cmd.ProcessState directly.
func Run(ctx context.Context, cmd *exec.Cmd, pipeBudget time.Duration) error {
	return runOwned(ctx, cmd, pipeBudget, runOptions{})
}
func RunWindowed(ctx context.Context, cmd *exec.Cmd, pipeBudget time.Duration) error {
	return runOwned(ctx, cmd, pipeBudget, runOptions{windowed: true})
}
func RunDirectChild(ctx context.Context, cmd *exec.Cmd, pipeBudget time.Duration) error {
	return runOwned(ctx, cmd, pipeBudget, runOptions{directChildOnly: true})
}

func hasNewTargetPendingSurvivor(survivors []ReapSurvivor) bool {
	for _, s := range survivors {
		if s.Code == "new_target_pending" {
			return true
		}
	}
	return false
}

func runOwned(ctx context.Context, cmd *exec.Cmd, pipeBudget time.Duration, options runOptions) error {
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	cmd.WaitDelay = pipeBudget
	if cmd.WaitDelay <= 0 {
		cmd.WaitDelay = time.Second
	}
	var cancelErrMu sync.Mutex
	var cancelErr error
	cancelDone := make(chan struct{}, 1)
	if cmd.Cancel != nil {
		cmd.Cancel = func() error {
			defer func() {
				select {
				case cancelDone <- struct{}{}:
				default:
				}
			}()
			err := Signal(cmd, syscall.SIGKILL)
			if err != nil && !errors.Is(err, os.ErrProcessDone) {
				cancelErrMu.Lock()
				cancelErr = errors.Join(cancelErr, err)
				cancelErrMu.Unlock()
			}
			return err
		}
	}
	detachWriters, restoreWriters := wrapDetachableOutputWriters(cmd)
	if err := start(ctx, cmd, options); err != nil {
		detachWriters()
		restoreWriters()
		return err
	}
	defer func() {
		detachWriters()
		restoreWriters()
	}()
	var lease *ownership
	var tracked bool
	if v, ok := launches.Load(cmd); ok {
		lease = v.(*ownership)
		lease.mu.Lock()
		tracked = lease.lineageTracked
		lease.mu.Unlock()
	}
	finished := make(chan error, 1)
	go func() {
		finished <- Wait(cmd)
	}()
	var (
		result           error
		stopErr          error
		rootWaitTimedOut bool
	)
	mergeCancelErr := func() {
		cancelErrMu.Lock()
		ce := cancelErr
		cancelErr = nil
		cancelErrMu.Unlock()
		if ce != nil {
			stopErr = errors.Join(stopErr, ce)
		}
	}
	select {
	case result = <-finished:
		mergeCancelErr()
	case <-ctx.Done():
		if err := Signal(cmd, syscall.SIGTERM); err != nil && !errors.Is(err, os.ErrProcessDone) {
			stopErr = errors.Join(stopErr, err)
		}
		graceWait := time.Second
		if _, hasDeadline := ctx.Deadline(); hasDeadline && pipeBudget > 0 && pipeBudget < graceWait {
			graceWait = max(pipeBudget, 200*time.Millisecond)
		}
		grace := time.NewTimer(graceWait)
		rootFinished := false
	graceLoop:
		for {
			select {
			case <-finished:
				mergeCancelErr()
				rootFinished = true
				break graceLoop
			case <-cancelDone:
				mergeCancelErr()
				if stopErr != nil {
					break graceLoop
				}
			case <-grace.C:
				break graceLoop
			}
		}
		grace.Stop()
		if !rootFinished {
			if err := Signal(cmd, syscall.SIGKILL); err != nil && !errors.Is(err, os.ErrProcessDone) {
				stopErr = errors.Join(stopErr, err)
			}
			mergeCancelErr()
			// Always arm a bounded post-SIGKILL timer so an unkillable or
			// permanently stopped root (even when per-PID signaling returned
			// nil or a concurrent cmd.Cancel error arrives later) can never
			// hang Run indefinitely.
			postWait := time.NewTimer(250 * time.Millisecond)
		waitLoop:
			for {
				select {
				case <-finished:
					mergeCancelErr()
					break waitLoop
				case <-cancelDone:
					mergeCancelErr()
				case <-postWait.C:
					mergeCancelErr()
					rootWaitTimedOut = true
					break waitLoop
				}
			}
			postWait.Stop()
		}
		result = context.Cause(ctx)
	}
	cleanupBudget := 5 * time.Second
	if deadline, hasDeadline := ctx.Deadline(); hasDeadline {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			cleanupBudget = 100 * time.Millisecond
		} else if remaining < cleanupBudget {
			cleanupBudget = remaining
		}
	}
	if errors.Is(result, exec.ErrWaitDelay) && pipeBudget > 0 {
		waitCap := max(pipeBudget*2, 500*time.Millisecond)
		if waitCap < cleanupBudget {
			cleanupBudget = waitCap
		}
	}
	if rootWaitTimedOut ||
		errors.Is(stopErr, errStoppedProcessResumeFailed) ||
		errors.Is(stopErr, errSignalDeliveryFailed) {
		if cleanupBudget > 250*time.Millisecond {
			cleanupBudget = 250 * time.Millisecond
		}
	}
	cleanupDeadline := time.Now().Add(cleanupBudget)
	var (
		lineageRemaining int
		groupEmpty       bool
		barrierTimedOut  bool
	)
	const maxSyncReapPasses = 6
	for pass := 0; pass < maxSyncReapPasses; pass++ {
		if tracked {
			if !snapshotLaunchDescendantsBounded(lease, time.Until(cleanupDeadline)) {
				barrierTimedOut = true
				break
			}
		}
		if err := signalWithoutBarrier(cmd, syscall.SIGKILL); err != nil && !errors.Is(err, os.ErrProcessDone) {
			stopErr = errors.Join(stopErr, err)
		}
		mergeCancelErr()
		var rep ReapReport
		if tracked {
			rep = reapLaunchLineageBoundedPlatform(lease, max(time.Until(cleanupDeadline), 0))
			lineageRemaining = rep.Remaining
		}
		if lineageRemaining > 0 {
			groupEmpty = WaitEmpty(cmd, 0)
		} else {
			groupEmpty = WaitEmpty(cmd, max(time.Until(cleanupDeadline), 0))
		}
		if groupEmpty && lineageRemaining == 0 {
			if tracked {
				// Final stability verification: flush pending watcher commits
				// and verify neither the process group nor this launch's
				// lineage acquired any late replacement before Release.
				if !snapshotLaunchDescendantsBounded(lease, time.Until(cleanupDeadline)) {
					barrierTimedOut = true
					break
				}
				if !WaitEmpty(cmd, 0) || hasLiveLaunchLineageTargetsPlatform(lease) {
					groupEmpty = false
					lineageRemaining = 1
					if !time.Now().Before(cleanupDeadline) {
						break
					}
					continue
				}
			}
			break
		}
		if !time.Now().Before(cleanupDeadline) {
			break
		}
		if groupEmpty && lineageRemaining > 0 && !hasNewTargetPendingSurvivor(rep.Survivors) {
			break
		}
	}
	mergeCancelErr()
	if rootWaitTimedOut {
		select {
		case <-finished:
			rootWaitTimedOut = false
		default:
		}
	}
	unresolvedStop := rootWaitTimedOut ||
		errors.Is(stopErr, errStoppedProcessResumeFailed) ||
		errors.Is(stopErr, errParentFreezeFailed) ||
		errors.Is(stopErr, errSignalDeliveryFailed)
	if !unresolvedStop && !barrierTimedOut && groupEmpty && lineageRemaining == 0 {
		hasGap := tracked && lease != nil && lease.lineageGuard.hasObservationGap()
		Release(cmd)
		if hasGap {
			return errors.Join(result, stopErr, ErrCleanupUnconfirmed)
		}
		if stopErr != nil {
			return errors.Join(result, stopErr)
		}
		return result
	}
	// Retain OS ownership handles and continue verified reaping in the
	// background until BOTH the owned process group AND this launch's verified
	// lineage actually drain (never touching sibling launches sharing opID).
	waitDone := finished
	if !rootWaitTimedOut {
		waitDone = nil
	}
	go reapOwnedBackground(cmd, lease, waitDone)
	return errors.Join(result, stopErr, ErrCleanupUnconfirmed)
}

func reapOwnedBackground(cmd *exec.Cmd, lease *ownership, waitDone <-chan error) {
	tracked := false
	if lease != nil {
		lease.mu.Lock()
		tracked = lease.lineageTracked
		lease.mu.Unlock()
	}
	reapedRoot := waitDone == nil
	for delay := 25 * time.Millisecond; ; delay = min(2*delay, time.Second) {
		if !reapedRoot {
			select {
			case <-waitDone:
				reapedRoot = true
			default:
			}
		}
		SnapshotLaunchDescendants(cmd)
		groupEmpty := WaitEmpty(cmd, 0)
		if !groupEmpty {
			_ = signalWithoutBarrier(cmd, syscall.SIGKILL)
		}
		lineageRemaining := 0
		if tracked {
			lineageRemaining = reapLaunchLineagePlatform(lease).Remaining
		}
		if reapedRoot && (groupEmpty || WaitEmpty(cmd, 0)) && lineageRemaining == 0 {
			if tracked {
				SnapshotLaunchDescendants(cmd)
				if !WaitEmpty(cmd, 0) || hasLiveLaunchLineageTargetsPlatform(lease) {
					time.Sleep(delay)
					continue
				}
			}
			Release(cmd)
			return
		}
		time.Sleep(delay)
	}
}

func CombinedOutput(ctx context.Context, cmd *exec.Cmd, pipeBudget time.Duration) ([]byte, error) {
	if cmd.Stdout != nil || cmd.Stderr != nil {
		return nil, errors.New("combined output requires unset stdout and stderr")
	}
	output := &lockedOutputBuffer{}
	cmd.Stdout, cmd.Stderr = output, output
	err := Run(ctx, cmd, pipeBudget)
	return output.bytesSnapshot(), err
}
