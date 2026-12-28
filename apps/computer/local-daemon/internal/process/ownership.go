// Package process owns command lifetimes and managed child services. Unix
// commands use a dedicated process group; Windows commands join their
// configured job before resuming.
package process

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

type ownership struct {
	mu               sync.Mutex
	resource         platformResource
	started          bool
	rootExited       bool
	lineageTracked   bool
	lineageRootPID   int
	lineageRootToken string
	lineageTags      LineageTags
}

// Keys represent launches, not reusable operating-system process numbers.
var launches sync.Map // *exec.Cmd -> *ownership

// Prepare establishes process attributes before Start. It allocates no handles.
func Prepare(cmd *exec.Cmd) { prepareScriptLauncher(cmd); preparePlatform(cmd) }

// Start registers ownership before exec.Cmd can dispatch cancellation. The
// per-launch mutex keeps cancellation from racing Windows job assignment.
func Start(cmd *exec.Cmd) error { return start(cmd, runOptions{}) }

// StartDirectChild is Start with silent breakaway. A descendant that must
// outlive the direct child, such as a loaded inference server, is not killed
// when the Windows job closes. Unix process-group ownership is unchanged.
func StartDirectChild(cmd *exec.Cmd) error {
	return start(cmd, runOptions{directChildOnly: true})
}

type runOptions struct{ windowed, directChildOnly bool }

func start(cmd *exec.Cmd, options runOptions) error {
	lease := &ownership{}
	lease.mu.Lock()
	if _, exists := launches.LoadOrStore(cmd, lease); exists {
		lease.mu.Unlock()
		return errors.New("command already has process ownership")
	}
	Prepare(cmd)
	err := lease.resource.create(cmd, options)
	if err == nil {
		err = cmd.Start()
	}
	var trackedPID int
	var trackedPGID int
	var trackedToken string
	var trackedTags LineageTags
	if err == nil {
		err = lease.resource.attach(cmd)
		lease.started = err == nil
		if err == nil && cmd.Process != nil {
			lease.lineageRootPID = cmd.Process.Pid
			lease.lineageRootToken = lookupProcessStartTokenPlatform(cmd.Process.Pid)
			if tags, ok := extractLineageTagsFromEnv(cmd.Env); ok {
				lease.lineageTracked = true
				lease.lineageTags = tags
				trackedPID = cmd.Process.Pid
				trackedPGID = lease.resource.processGroupID()
				trackedToken = lease.lineageRootToken
				trackedTags = tags
			}
		}
	}
	lease.mu.Unlock()
	if trackedPID > 1 {
		trackLineageProcessPlatform(trackedPID, trackedToken, trackedTags)
		if trackedPGID > 1 && trackedToken != "" {
			registerLaunchWatcherPlatform(lease, trackedPGID, trackedPID, trackedToken, trackedTags)
		}
	}
	if err != nil {
		// Wait must run outside the lock: it may wait for a concurrent Cancel.
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
			_ = Wait(cmd)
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
		tracked            bool
		pgid               int
		rootPID            int
		immutableRootToken string
		tags               LineageTags
	)
	if v, ok := launches.Load(cmd); ok {
		lease := v.(*ownership)
		lease.mu.Lock()
		wasExited := lease.rootExited
		lease.rootExited = true
		if !wasExited && lease.started && lease.lineageTracked {
			tracked = true
			pgid = lease.resource.processGroupID()
			rootPID = lease.lineageRootPID
			immutableRootToken = lease.lineageRootToken
			tags = lease.lineageTags
		}
		lease.mu.Unlock()
	}
	if tracked && pgid > 1 && immutableRootToken != "" {
		snapshotLaunchDescendantsPlatform(pgid, rootPID, immutableRootToken, true, tags)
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
	lease.mu.Unlock()
	snapshotLaunchDescendantsPlatform(pgid, rootPID, immutableRootToken, rootExited, tags)
}

// Wait waits for an owned command started via Start or StartDirectChild and
// immediately invalidates its pinned root birth identity on exit so subsequent
// Signal or WaitEmpty calls never treat a recycled PID as the original root.
func Wait(cmd *exec.Cmd) error {
	if cmd == nil {
		return os.ErrProcessDone
	}
	err := cmd.Wait()
	MarkRootExited(cmd)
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
	lease.mu.Unlock()
	if tracked && (signal == syscall.SIGTERM || signal == syscall.SIGKILL) {
		snapshotLaunchDescendantsPlatform(pgid, rootPID, immutableRootToken, rootExited, tags)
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
	return lease.resource.signal(signal, rootPID, rootToken, tracked, tags)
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
		immutableRootToken := lease.lineageRootToken
		if lease.rootExited {
			rootToken = ""
		}
		pgid := lease.resource.processGroupID()
		tracked := lease.lineageTracked
		tags := lease.lineageTags
		empty, err := lease.resource.empty(lease.lineageRootPID, rootToken, tracked, tags)
		started := lease.started
		lease.mu.Unlock()
		if !started || err != nil {
			return false
		}
		if empty {
			if tracked && pgid > 1 {
				invalidateLaunchPGIDPlatform(pgid, immutableRootToken, tags)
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

// Release drops the launch record and OS handles after the caller has reaped
// the command. Callers requiring cleanup confirmation must use WaitEmpty first.
func Release(cmd *exec.Cmd) {
	if v, ok := launches.LoadAndDelete(cmd); ok {
		lease := v.(*ownership)
		unregisterLaunchWatcherPlatform(lease)
		lease.mu.Lock()
		defer lease.mu.Unlock()
		lease.resource.close()
	}
}

// Run handles a bounded helper operation, including descendants holding pipes.
// Longer-lived protocol clients use Start/Signal/WaitEmpty/Release directly.
func Run(ctx context.Context, cmd *exec.Cmd, pipeBudget time.Duration) error {
	return runOwned(ctx, cmd, pipeBudget, runOptions{})
}
func RunWindowed(ctx context.Context, cmd *exec.Cmd, pipeBudget time.Duration) error {
	return runOwned(ctx, cmd, pipeBudget, runOptions{windowed: true})
}
func RunDirectChild(ctx context.Context, cmd *exec.Cmd, pipeBudget time.Duration) error {
	return runOwned(ctx, cmd, pipeBudget, runOptions{directChildOnly: true})
}
func runOwned(ctx context.Context, cmd *exec.Cmd, pipeBudget time.Duration, options runOptions) error {
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	cmd.WaitDelay = pipeBudget
	if cmd.WaitDelay <= 0 {
		cmd.WaitDelay = time.Second
	}
	if cmd.Cancel != nil {
		cmd.Cancel = func() error { return Signal(cmd, syscall.SIGKILL) }
	}
	var lineageOpID string
	if tags, tracked := extractLineageTagsFromEnv(cmd.Env); tracked {
		lineageOpID = tags.OperationID
	}
	if err := start(cmd, options); err != nil {
		return err
	}
	finished := make(chan error, 1)
	go func() {
		finished <- Wait(cmd)
	}()
	var result error
	select {
	case result = <-finished:
	case <-ctx.Done():
		_ = Signal(cmd, syscall.SIGTERM)
		graceWait := time.Second
		if _, hasDeadline := ctx.Deadline(); hasDeadline && pipeBudget > 0 && pipeBudget < graceWait {
			graceWait = max(pipeBudget, 200*time.Millisecond)
		}
		grace := time.NewTimer(graceWait)
		select {
		case <-finished:
		case <-grace.C:
			_ = Signal(cmd, syscall.SIGKILL)
			<-finished
		}
		grace.Stop()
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
	cleanupDeadline := time.Now().Add(cleanupBudget)
	SnapshotLaunchDescendants(cmd)
	stopErr := Signal(cmd, syscall.SIGKILL)
	var lineageRemaining int
	if lineageOpID != "" {
		lineageRemaining = reapOperationLineageBoundedPlatform(lineageOpID, time.Until(cleanupDeadline)).Remaining
	}
	groupEmpty := WaitEmpty(cmd, max(time.Until(cleanupDeadline), 0))
	if groupEmpty && lineageOpID != "" && lineageRemaining > 0 {
		lineageRemaining = reapOperationLineageBoundedPlatform(lineageOpID, max(time.Until(cleanupDeadline), 0)).Remaining
	}
	if groupEmpty && lineageRemaining == 0 {
		Release(cmd)
		return result
	}
	// Retain OS ownership handles and continue verified reaping in the
	// background until BOTH the owned process group AND the launch-specific
	// verified lineage actually drain.
	go reapOwnedBackground(cmd, lineageOpID)
	return errors.Join(result, stopErr, errors.New("owned command cleanup could not be confirmed"))
}

func reapOwnedBackground(cmd *exec.Cmd, opID string) {
	for delay := 25 * time.Millisecond; ; delay = min(2*delay, time.Second) {
		SnapshotLaunchDescendants(cmd)
		groupEmpty := WaitEmpty(cmd, 0)
		if !groupEmpty {
			_ = Signal(cmd, syscall.SIGKILL)
		}
		lineageRemaining := 0
		if opID != "" {
			lineageRemaining = ReapOperationLineage(opID, "").Remaining
		}
		if (groupEmpty || WaitEmpty(cmd, 0)) && lineageRemaining == 0 {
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
	var output bytes.Buffer
	cmd.Stdout, cmd.Stderr = &output, &output
	err := Run(ctx, cmd, pipeBudget)
	return output.Bytes(), err
}
