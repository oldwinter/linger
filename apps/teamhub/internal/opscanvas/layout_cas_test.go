package opscanvas

import (
	"context"
	"errors"
	"math"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type casTestReader struct {
	mu    sync.RWMutex
	state RawState
}

func (r *casTestReader) LoadRawState(_ context.Context, _ Scope, now time.Time) (RawState, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	cutoff := now.Add(-30 * time.Minute)
	tasks := make([]TaskRecord, 0, len(r.state.Tasks))
	for _, tk := range r.state.Tasks {
		if tk.State == "resolved" && tk.UpdatedAt.Before(cutoff) {
			continue
		}
		tasks = append(tasks, tk)
	}
	out := r.state
	out.Tasks = tasks
	return out, nil
}

func (r *casTestReader) NodeSucceeded(_ context.Context, _, _ string) (bool, error) {
	return false, nil
}

func mustLayoutToken(t *testing.T, layout Layout) string {
	t.Helper()
	tok, err := ComputeLayoutConcurrencyToken(layout)
	if err != nil {
		t.Fatalf("ComputeLayoutConcurrencyToken: %v", err)
	}
	return tok
}

// osContentionProbeContext wraps a parent context and expires with
// context.DeadlineExceeded strictly AFTER withExclusiveFileLockCtx calls Done()
// following a real unsuccessful non-blocking OS lock attempt (EWOULDBLOCK /
// EAGAIN on POSIX or ERROR_LOCK_VIOLATION on Windows). Because
// withExclusiveFileLockCtx checks only ctx.Err() before the OS lock syscall and
// calls ctx.Done() only inside its post-contention poll select, armed Done()
// proves an actual unsuccessful OS lock attempt occurred on all platforms.
type osContentionProbeContext struct {
	context.Context
	armed              atomic.Bool
	contentionObserved atomic.Bool
	done               chan struct{}
	expireOnce         sync.Once
}

func newOSContentionProbeContext(parent context.Context) *osContentionProbeContext {
	return &osContentionProbeContext{
		Context: parent,
		done:    make(chan struct{}),
	}
}

func (c *osContentionProbeContext) arm() {
	c.armed.Store(true)
}

func (c *osContentionProbeContext) Done() <-chan struct{} {
	if c.armed.Load() {
		c.expireOnce.Do(func() {
			c.contentionObserved.Store(true)
			close(c.done)
		})
		return c.done
	}
	return c.Context.Done()
}

func (c *osContentionProbeContext) Err() error {
	if c.contentionObserved.Load() {
		return context.DeadlineExceeded
	}
	return c.Context.Err()
}

// TestSaveLayoutConditionalSharedStorageCrossInstanceAndTaskReentry proves
// [P2-2], [P2-3], [P3-1], [P3-2], [P3-4], and [R20 P2-02]:
//  1. Local layout lock acquisition honors ctx cancellation immediately ([P3-1]).
//  2. Two separate *Service instances sharing DataRoot serialize deterministically
//     (zero time.Sleep): A acquires the shared file lock first, B enters the
//     lock-acquisition path before A releases, A deterministically wins with
//     exact post-save token matching follow-up GetSnapshot, and B deterministically
//     receives LayoutConflictError carrying A's exact committed token ([P3-4]).
//  3. Mid-save task re-entry preserves saved (140, 90) geometry AND exact
//     grp_saved membership [task:t_reopened] atomically on disk ([P2-2]).
//  4. Unseen group frames absent from knownGroupIds survive regardless of
//     member count (empty 0-member frames & exclusively known-node frames),
//     partial knownNodeIds/knownGroupIds envelopes work independently, and
//     known omitted groups delete cleanly ([R20 P2-02]).
//  5. Empty-root storage preserves GET/PUT parity and ComputeLayoutConcurrencyToken
//     propagates encoding errors ([R20 P3-02]).
func TestSaveLayoutConditionalSharedStorageCrossInstanceAndTaskReentry(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 29, 14, 0, 0, 0, time.UTC)
	sharedRoot := t.TempDir()
	sharedReader := &casTestReader{
		state: RawState{
			Rooms: []RoomRecord{
				{ID: "room_1", Name: "Ops", UpdatedAt: now},
			},
			Tasks: []TaskRecord{
				{ID: "t_live", Title: "Live", OriginRoomID: "room_1", State: "in_progress", UpdatedAt: now},
				{ID: "t_reopened", Title: "Aged Out", OriginRoomID: "room_1", State: "resolved", UpdatedAt: now.Add(-45 * time.Minute)},
			},
		},
	}

	svcA := New(Config{
		Reader:   sharedReader,
		DataRoot: sharedRoot,
		Now:      func() time.Time { return now },
	})
	svcB := New(Config{
		Reader:   sharedReader,
		DataRoot: sharedRoot,
		Now:      func() time.Time { return now },
	})
	scope := Scope{TenantID: "ten_cas", AccountID: "acc_cas", HumanActorID: "human_cas"}
	ctx := context.Background()

	const waitLimit = 5 * time.Second

	// 0. [R22 P3-1] Verify context cancellation interrupts blocked local layout
	//    lock acquisition immediately, with bounded timeouts on every channel wait.
	lockHeld := make(chan struct{})
	releaseLock := make(chan struct{})
	holderDone := make(chan error, 1)
	var releasePreliminaryOnce sync.Once
	releasePreliminaryLock := func() { releasePreliminaryOnce.Do(func() { close(releaseLock) }) }
	defer releasePreliminaryLock()
	var preliminaryHoldTimedOut atomic.Bool
	go func() {
		holderDone <- svcA.store.withLayoutLockCtx(ctx, scope.TenantID, scope.AccountID, func() error {
			close(lockHeld)
			select {
			case <-releaseLock:
				return nil
			case <-time.After(waitLimit):
				preliminaryHoldTimedOut.Store(true)
				return context.DeadlineExceeded
			}
		})
	}()
	select {
	case <-lockHeld:
	case <-time.After(waitLimit):
		t.Fatalf("[P3-1] timed out waiting for preliminary holder to acquire local layout lock")
	}
	cancelCtx, cancel := context.WithTimeout(ctx, 25*time.Millisecond)
	defer cancel()
	if err := svcA.store.withLayoutLockCtx(cancelCtx, scope.TenantID, scope.AccountID, func() error {
		return nil
	}); !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
		t.Fatalf("[P3-1] expected context cancellation while local layout lock held, got %v", err)
	}
	releasePreliminaryLock()
	select {
	case err := <-holderDone:
		if err != nil {
			t.Fatalf("[P3-1] holder lock returned unexpected error: %v", err)
		}
	case <-time.After(waitLimit):
		t.Fatalf("[P3-1] timed out waiting for preliminary lock holder to exit")
	}
	if preliminaryHoldTimedOut.Load() {
		t.Fatalf("[P3-1] preliminary lock holder timed out waiting for release signal")
	}

	// Seed initial layout with saved t_reopened geometry and grp_saved member IDs.
	snap0, err := svcA.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("svcA.GetSnapshot(0): %v", err)
	}
	tok0 := mustLayoutToken(t, snap0.Layout)
	seedLayout := Layout{
		Version:  1,
		ViewMode: ViewModeTopology,
		Nodes: map[string]NodeGeometry{
			"task:t_live":     {X: 100, Y: 80, Width: 300, Height: 144},
			"task:t_reopened": {X: 140, Y: 90, Width: 300, Height: 144},
		},
		Groups: []GroupGeometry{
			{ID: "grp_zone", Label: "Zone", X: 40, Y: 40, Width: 440, Height: 260, NodeIDs: []string{"room:room_1"}},
			{ID: "grp_saved", Label: "Saved", X: 80, Y: 40, Width: 360, Height: 260, NodeIDs: []string{"task:t_reopened"}},
		},
	}
	_, tok1, err := svcA.SaveLayoutConditional(ctx, scope, seedLayout, SaveLayoutConditionalOptions{
		ExpectedToken: tok0,
	})
	if err != nil {
		t.Fatalf("seed SaveLayoutConditional: %v", err)
	}
	snap1B, err := svcB.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("svcB.GetSnapshot(1): %v", err)
	}
	if got := mustLayoutToken(t, snap1B.Layout); got != tok1 {
		t.Fatalf("post-save token mismatch against second instance GetSnapshot: put=%q get=%q", tok1, got)
	}

	// 1. [R22/R23 P3-1 / N1] Observed live OS file-lock contention between
	//    independent *Service instances sharing DataRoot, with bounded waits
	//    and explicit failure if any holder timeout fires:
	//    - svcA acquires the exclusive OS file lock and holds it until releaseA.
	//    - svcB enters withExclusiveFileLockCtx and blocks on the OS lock.
	//    - A direct non-blocking OS lock probe on layoutPath AND a 3rd
	//      independent *Service instance (svcProbe) both run with live
	//      osContentionProbeContext (armed ONLY before OS lock entry, expiring
	//      strictly after an actual unsuccessful OS lock syscall triggers
	//      post-contention Done()), proving real OS lock rejection while svcA
	//      holds the lock.
	//    - Releasing svcA lets svcB enter strictly afterward and fail cleanly
	//      with LayoutConflictError carrying svcA's exact post-save token,
	//      followed by an uncontended post-release OS lock probe succeeding
	//      immediately without observing contention.
	aAcquired := make(chan struct{})
	bEnteringFileLock := make(chan struct{})
	bAcquired := make(chan struct{})
	releaseA := make(chan struct{})
	var releaseOnce sync.Once
	releaseLockA := func() { releaseOnce.Do(func() { close(releaseA) }) }
	defer releaseLockA()
	var aHoldTimedOut atomic.Bool

	svcA.store.onLayoutLockAcquiredHook = func() {
		close(aAcquired)
		select {
		case <-releaseA:
		case <-time.After(waitLimit):
			aHoldTimedOut.Store(true)
		}
	}
	svcB.store.onLayoutLockBeforeFileLock = func() {
		close(bEnteringFileLock)
	}
	svcB.store.onLayoutLockAcquiredHook = func() {
		close(bAcquired)
	}

	var (
		tokA     string
		saveErrA error
		saveErrB error
		wg       sync.WaitGroup
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		candidate := cloneLayout(seedLayout)
		candidate.Groups[0].Width = 580
		_, tokA, saveErrA = svcA.SaveLayoutConditional(ctx, scope, candidate, SaveLayoutConditionalOptions{
			ExpectedToken: tok1,
		})
	}()

	select {
	case <-aAcquired:
	case <-time.After(waitLimit):
		t.Fatalf("[P3-1] timed out waiting for svcA to acquire layout lock")
	}
	go func() {
		defer wg.Done()
		candidate := cloneLayout(seedLayout)
		candidate.Groups[0].Width = 720
		_, _, saveErrB = svcB.SaveLayoutConditional(ctx, scope, candidate, SaveLayoutConditionalOptions{
			ExpectedToken: tok1,
		})
	}()
	select {
	case <-bEnteringFileLock:
	case <-time.After(waitLimit):
		t.Fatalf("[P3-1] timed out waiting for svcB to enter file-lock acquisition")
	}

	// [R23 N1 & R24 P3-1] Prove live OS file-lock contention while svcA holds
	// the lock using waitLimit-bounded goroutines:
	// (a) Direct OS lock probe on layoutPath observes an actual unsuccessful
	//     non-blocking OS lock attempt (contentionObserved == true) before
	//     returning DeadlineExceeded without acquiring the lock.
	layoutPath := svcA.store.layoutPath(scope.TenantID, scope.AccountID)
	directProbeCtx := newOSContentionProbeContext(ctx)
	directProbeCtx.arm()
	var directProbeAcquired atomic.Bool
	directProbeDone := make(chan error, 1)
	go func() {
		directProbeDone <- withExclusiveFileLockCtx(directProbeCtx, layoutPath, func() error {
			directProbeAcquired.Store(true)
			return nil
		})
	}()
	var directProbeErr error
	select {
	case directProbeErr = <-directProbeDone:
	case <-time.After(waitLimit):
		t.Fatalf("[P3-1] timed out waiting for direct OS lock contention probe")
	}
	if !errors.Is(directProbeErr, context.DeadlineExceeded) {
		t.Fatalf("[N1] expected direct OS lock contention probe to return DeadlineExceeded, got: %v", directProbeErr)
	}
	if !directProbeCtx.contentionObserved.Load() {
		t.Fatalf("[N1] direct OS lock probe exited without observing real OS lock contention")
	}
	if directProbeAcquired.Load() {
		t.Fatalf("[N1] direct OS lock probe unexpectedly acquired lock while svcA held it")
	}

	// (b) A 3rd independent *Service instance arms osContentionProbeContext
	//     strictly on OS lock entry (after its own semaphore) and observes real
	//     OS lock contention inside SaveLayoutConditional before returning
	//     DeadlineExceeded without acquiring the lock!
	svcProbe := New(Config{
		Reader:   sharedReader,
		DataRoot: sharedRoot,
		Now:      func() time.Time { return now },
	})
	probeEnteringFileLock := make(chan struct{})
	var probeAcquired atomic.Bool
	probeCtx := newOSContentionProbeContext(ctx)
	svcProbe.store.onLayoutLockBeforeFileLock = func() {
		probeCtx.arm()
		close(probeEnteringFileLock)
	}
	svcProbe.store.onLayoutLockAcquiredHook = func() {
		probeAcquired.Store(true)
	}
	probeDone := make(chan error, 1)
	go func() {
		_, _, err := svcProbe.SaveLayoutConditional(probeCtx, scope, cloneLayout(seedLayout), SaveLayoutConditionalOptions{
			ExpectedToken: tok1,
		})
		probeDone <- err
	}()
	select {
	case <-probeEnteringFileLock:
	case <-time.After(waitLimit):
		t.Fatalf("[P3-1] timed out waiting for svcProbe to enter OS file-lock acquisition")
	}
	var probeErr error
	select {
	case probeErr = <-probeDone:
	case <-time.After(waitLimit):
		t.Fatalf("[P3-1] timed out waiting for svcProbe to finish after entering OS file-lock acquisition")
	}
	if !errors.Is(probeErr, context.DeadlineExceeded) {
		t.Fatalf("[P3-1] expected live OS file-lock contention probe to time out with DeadlineExceeded, got: %v", probeErr)
	}
	if !probeCtx.contentionObserved.Load() {
		t.Fatalf("[N1] svcProbe returned DeadlineExceeded without observing real OS file-lock contention")
	}
	if probeAcquired.Load() {
		t.Fatalf("[P3-1] svcProbe unexpectedly acquired OS file lock while svcA held it")
	}
	select {
	case <-bAcquired:
		t.Fatalf("[P3-1] svcB acquired layout lock while svcA still held it")
	default:
	}

	releaseLockA()
	select {
	case <-bAcquired:
	case <-time.After(waitLimit):
		t.Fatalf("[P3-1] timed out waiting for svcB to acquire layout lock after svcA released it")
	}
	wgDone := make(chan struct{})
	go func() {
		wg.Wait()
		close(wgDone)
	}()
	select {
	case <-wgDone:
	case <-time.After(waitLimit):
		t.Fatalf("[P3-1] timed out waiting for concurrent svcA/svcB goroutines to finish")
	}
	if aHoldTimedOut.Load() {
		t.Fatalf("[P3-1] svcA lock holder timed out waiting for release signal")
	}
	svcA.store.onLayoutLockAcquiredHook = nil
	svcB.store.onLayoutLockBeforeFileLock = nil
	svcB.store.onLayoutLockAcquiredHook = nil

	// [R23 N1 & R24 P3-1] After svcA and svcB release the lock, an armed OS
	// lock probe on layoutPath acquires immediately on the first non-blocking
	// attempt without hitting post-contention Done(), bounded by waitLimit.
	postReleaseCtx := newOSContentionProbeContext(ctx)
	postReleaseCtx.arm()
	var postReleaseAcquired atomic.Bool
	postReleaseDone := make(chan error, 1)
	go func() {
		postReleaseDone <- withExclusiveFileLockCtx(postReleaseCtx, layoutPath, func() error {
			postReleaseAcquired.Store(true)
			return nil
		})
	}()
	var postErr error
	select {
	case postErr = <-postReleaseDone:
	case <-time.After(waitLimit):
		t.Fatalf("[P3-1] timed out waiting for post-release OS lock probe")
	}
	if postErr != nil {
		t.Fatalf("[N1] expected post-release OS lock probe to succeed, got: %v", postErr)
	}
	if !postReleaseAcquired.Load() || postReleaseCtx.contentionObserved.Load() {
		t.Fatalf("[N1] unexpected post-release OS lock probe state: acquired=%v contention=%v", postReleaseAcquired.Load(), postReleaseCtx.contentionObserved.Load())
	}

	if saveErrA != nil {
		t.Fatalf("[P3-04] expected svcA to win deterministically, got error: %v", saveErrA)
	}
	var conflictErrB *LayoutConflictError
	if !errors.As(saveErrB, &conflictErrB) {
		t.Fatalf("[P3-04] expected svcB to receive deterministic LayoutConflictError, got: %v", saveErrB)
	}
	snapAfterRace, err := svcA.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("GetSnapshot after cross-instance race: %v", err)
	}
	liveTokAfterRace := mustLayoutToken(t, snapAfterRace.Layout)
	if tokA != liveTokAfterRace {
		t.Fatalf("svcA winning post-save token != follow-up GetSnapshot token: win=%q live=%q", tokA, liveTokAfterRace)
	}
	if conflictErrB.CurrentToken != tokA {
		t.Fatalf("svcB conflict CurrentToken != svcA committed token: conflict=%q win=%q", conflictErrB.CurrentToken, tokA)
	}
	var gotZoneWidth float64
	for _, g := range snapAfterRace.Layout.Groups {
		if g.ID == "grp_zone" {
			gotZoneWidth = g.Width
		}
	}
	if gotZoneWidth != 580 {
		t.Fatalf("expected deterministic winner svcA width=580, got %v", gotZoneWidth)
	}

	// 2. [P2-2] Forced mid-save task re-entry:
	//    task:t_reopened reopens right before SaveLayoutConditional writes ->
	//    preserves (140, 90) AND grp_saved exact membership [task:t_reopened] on disk!
	if _, err := sharedReader.LoadRawState(ctx, scope, now); err != nil {
		t.Fatalf("pre-reentry LoadRawState: %v", err)
	}
	reentryHookFired := false
	svcB.store.onLayoutLockAcquiredHook = func() {
		reentryHookFired = true
		sharedReader.mu.Lock()
		sharedReader.state.Tasks[1].State = "in_progress"
		sharedReader.state.Tasks[1].UpdatedAt = now.Add(1 * time.Minute)
		sharedReader.mu.Unlock()
	}

	staleDropReopened := Layout{
		Version:  1,
		ViewMode: ViewModeTopology,
		Nodes: map[string]NodeGeometry{
			"task:t_live": {X: 950, Y: 80, Width: 300, Height: 144},
		},
		Groups: []GroupGeometry{
			{ID: "grp_zone", Label: "Zone", X: 40, Y: 40, Width: 580, Height: 260, NodeIDs: []string{"room:room_1"}},
			{ID: "grp_saved", Label: "Saved", X: 80, Y: 40, Width: 360, Height: 260, NodeIDs: []string{}},
		},
	}
	savedReentry, tokAfterReentry, err := svcB.SaveLayoutConditional(ctx, scope, staleDropReopened, SaveLayoutConditionalOptions{
		ExpectedToken:    liveTokAfterRace,
		HasKnownNodeIDs:  true,
		KnownNodeIDs:     []string{"room:room_1", "task:t_live"},
		HasKnownGroupIDs: true,
		KnownGroupIDs:    []string{"grp_zone", "grp_saved"},
	})
	svcB.store.onLayoutLockAcquiredHook = nil
	if err != nil {
		t.Fatalf("[P2-2] mid-save task re-entry non-destructive SaveLayoutConditional failed: %v", err)
	}
	if !reentryHookFired {
		t.Fatalf("[P2-2] expected mid-save re-entry synchronization hook to fire")
	}

	snapAfterReentry, err := svcA.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("GetSnapshot after re-entry save: %v", err)
	}
	if tokAfterReentry != mustLayoutToken(t, snapAfterReentry.Layout) {
		t.Fatalf("[P2-3] post-save token != follow-up GetSnapshot token: put=%q get=%q",
			tokAfterReentry, mustLayoutToken(t, snapAfterReentry.Layout))
	}
	if savedReentry.Nodes["task:t_live"].X != 950 {
		t.Fatalf("expected caller edit task:t_live x=950 to commit, got %+v", savedReentry.Nodes["task:t_live"])
	}
	savedGeom, ok := snapAfterReentry.Layout.Nodes["task:t_reopened"]
	if !ok || savedGeom.X != 140 || savedGeom.Y != 90 {
		t.Fatalf("[P2-2] expected preserved (140, 90) for mid-save reopened task:t_reopened, got %+v", savedGeom)
	}
	var savedGroup *GroupGeometry
	for i := range snapAfterReentry.Layout.Groups {
		if snapAfterReentry.Layout.Groups[i].ID == "grp_saved" {
			savedGroup = &snapAfterReentry.Layout.Groups[i]
		}
	}
	if savedGroup == nil || len(savedGroup.NodeIDs) != 1 || savedGroup.NodeIDs[0] != "task:t_reopened" {
		t.Fatalf("[P2-2] expected grp_saved with exact preserved member [task:t_reopened], got %+v", savedGroup)
	}

	// 3. [R20 P2-02] Unseen group frames (empty 0-member AND exclusively known-node frames)
	//    + partial knownNodeIds/knownGroupIds envelopes + known group deletion!
	richBase := Layout{
		Version:  1,
		ViewMode: ViewModeTopology,
		Nodes: map[string]NodeGeometry{
			"task:t_live":     {X: 950, Y: 80, Width: 300, Height: 144},
			"task:t_reopened": {X: 140, Y: 90, Width: 300, Height: 144},
		},
		Groups: []GroupGeometry{
			{ID: "grp_zone", Label: "Zone", X: 40, Y: 40, Width: 580, Height: 260, NodeIDs: []string{"room:room_1"}},
			{ID: "grp_empty_unseen", Label: "Empty Unseen", X: 620, Y: 40, Width: 260, Height: 200, NodeIDs: []string{}},
			{ID: "grp_known_only_unseen", Label: "Known Only Unseen", X: 620, Y: 280, Width: 260, Height: 200, NodeIDs: []string{"task:t_live"}},
			{ID: "grp_known_deletable", Label: "Known Deletable", X: 620, Y: 520, Width: 260, Height: 200, NodeIDs: []string{"task:t_live"}},
		},
	}
	_, tokRich, err := svcA.SaveLayoutConditional(ctx, scope, richBase, SaveLayoutConditionalOptions{
		ExpectedToken: tokAfterReentry,
	})
	if err != nil {
		t.Fatalf("seed richBase layout: %v", err)
	}

	// (a) Full envelope: omits grp_empty_unseen & grp_known_only_unseen (absent from knownGroupIds)
	//     AND omits grp_known_deletable (PRESENT in knownGroupIds) ->
	//     empty unseen & known-only unseen MUST survive (with ["task:t_live"]); known deletable MUST delete!
	clientDropKnown := Layout{
		Version:  1,
		ViewMode: ViewModeTopology,
		Nodes: map[string]NodeGeometry{
			"task:t_live": {X: 960, Y: 80, Width: 300, Height: 144},
		},
		Groups: []GroupGeometry{
			{ID: "grp_zone", Label: "Zone", X: 40, Y: 40, Width: 580, Height: 260, NodeIDs: []string{"room:room_1"}},
		},
	}
	savedUnseenGroups, tokUnseenGroups, err := svcA.SaveLayoutConditional(ctx, scope, clientDropKnown, SaveLayoutConditionalOptions{
		ExpectedToken:    tokRich,
		HasKnownNodeIDs:  true,
		KnownNodeIDs:     []string{"room:room_1", "task:t_live"},
		HasKnownGroupIDs: true,
		KnownGroupIDs:    []string{"grp_zone", "grp_known_deletable"},
	})
	if err != nil {
		t.Fatalf("[R20 P2-02] unseen group preservation save failed: %v", err)
	}
	groupByID := make(map[string]GroupGeometry, len(savedUnseenGroups.Groups))
	for _, g := range savedUnseenGroups.Groups {
		groupByID[g.ID] = g
	}
	if _, ok := groupByID["grp_empty_unseen"]; !ok {
		t.Fatalf("[R20 P2-02] empty unseen group frame grp_empty_unseen was deleted: %+v", savedUnseenGroups.Groups)
	}
	knownOnlyG, ok := groupByID["grp_known_only_unseen"]
	if !ok || len(knownOnlyG.NodeIDs) != 1 || knownOnlyG.NodeIDs[0] != "task:t_live" {
		t.Fatalf("[R20 P2-02] unseen group with known-only node was lost/stripped: %+v", knownOnlyG)
	}
	if _, stillThere := groupByID["grp_known_deletable"]; stillThere {
		t.Fatalf("[R20 P2-02] known omitted group grp_known_deletable should have been deleted")
	}
	if _, ok := savedUnseenGroups.Nodes["task:t_reopened"]; !ok {
		t.Fatalf("[R20 P2-02] unseen node task:t_reopened geometry should still be preserved")
	}

	// (b) Partial envelope: ONLY knownGroupIds (HasKnownNodeIDs == false) -> unseen groups MUST STILL survive!
	partialGroupsOnly := Layout{
		Version:  1,
		ViewMode: ViewModeTopology,
		Nodes:    savedUnseenGroups.Nodes,
		Groups: []GroupGeometry{
			{ID: "grp_zone", Label: "Zone", X: 40, Y: 40, Width: 590, Height: 260, NodeIDs: []string{"room:room_1"}},
		},
	}
	savedPartialGroups, tokPartialGroups, err := svcA.SaveLayoutConditional(ctx, scope, partialGroupsOnly, SaveLayoutConditionalOptions{
		ExpectedToken:    tokUnseenGroups,
		HasKnownGroupIDs: true,
		KnownGroupIDs:    []string{"grp_zone"},
	})
	if err != nil {
		t.Fatalf("[R20 P2-02] partial knownGroupIds-only save failed: %v", err)
	}
	partialGroupMap := make(map[string]GroupGeometry, len(savedPartialGroups.Groups))
	for _, g := range savedPartialGroups.Groups {
		partialGroupMap[g.ID] = g
	}
	if _, ok := partialGroupMap["grp_empty_unseen"]; !ok {
		t.Fatalf("[R20 P2-02] partial knownGroupIds-only save dropped grp_empty_unseen")
	}
	if _, ok := partialGroupMap["grp_known_only_unseen"]; !ok {
		t.Fatalf("[R20 P2-02] partial knownGroupIds-only save dropped grp_known_only_unseen")
	}

	// (c) Partial envelope: ONLY knownNodeIds (HasKnownGroupIDs == false) -> unseen node geometry survives!
	partialNodesOnly := Layout{
		Version:  1,
		ViewMode: ViewModeTopology,
		Nodes: map[string]NodeGeometry{
			"task:t_live": {X: 970, Y: 80, Width: 300, Height: 144},
		},
		Groups: savedPartialGroups.Groups,
	}
	savedPartialNodes, tokPartialNodes, err := svcA.SaveLayoutConditional(ctx, scope, partialNodesOnly, SaveLayoutConditionalOptions{
		ExpectedToken:   tokPartialGroups,
		HasKnownNodeIDs: true,
		KnownNodeIDs:    []string{"room:room_1", "task:t_live"},
	})
	if err != nil {
		t.Fatalf("[R20 P2-02] partial knownNodeIds-only save failed: %v", err)
	}
	if g, ok := savedPartialNodes.Nodes["task:t_reopened"]; !ok || g.X != 140 {
		t.Fatalf("[R20 P2-02] partial knownNodeIds-only save lost task:t_reopened: %+v", g)
	}

	// (d) Known visible nodes & groups omitted by caller ARE intentionally deleted!
	clearKnown := Layout{
		Version:  1,
		ViewMode: ViewModeTopology,
		Nodes:    map[string]NodeGeometry{},
		Groups: []GroupGeometry{
			{ID: "grp_zone", Label: "Zone", X: 40, Y: 40, Width: 590, Height: 260, NodeIDs: []string{"room:room_1"}},
		},
	}
	savedCleared, _, err := svcA.SaveLayoutConditional(ctx, scope, clearKnown, SaveLayoutConditionalOptions{
		ExpectedToken:    tokPartialNodes,
		HasKnownNodeIDs:  true,
		KnownNodeIDs:     []string{"room:room_1", "task:t_live", "task:t_reopened"},
		HasKnownGroupIDs: true,
		KnownGroupIDs:    []string{"grp_zone", "grp_empty_unseen", "grp_known_only_unseen"},
	})
	if err != nil {
		t.Fatalf("SaveLayoutConditional clearing known nodes/groups failed: %v", err)
	}
	if len(savedCleared.Nodes) != 0 {
		t.Fatalf("expected all known omitted nodes to be deleted, got %+v", savedCleared.Nodes)
	}
	if len(savedCleared.Groups) != 1 || savedCleared.Groups[0].ID != "grp_zone" {
		t.Fatalf("expected all known omitted groups to be deleted, got %+v", savedCleared.Groups)
	}

	// 4. [R20 P3-02] Empty-root storage GET/PUT parity + ComputeLayoutConcurrencyToken error propagation!
	if _, err := ComputeLayoutConcurrencyToken(Layout{
		Version:  1,
		ViewMode: ViewModeTopology,
		Nodes:    map[string]NodeGeometry{"task:nan": {X: math.NaN(), Y: 0, Width: 100, Height: 100}},
	}); err == nil {
		t.Fatalf("[R20 P3-02] expected ComputeLayoutConcurrencyToken to return error on NaN coordinate")
	}
	memSvc := New(Config{
		Reader:   sharedReader,
		DataRoot: "",
		Now:      func() time.Time { return now },
	})
	memSnap0, err := memSvc.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("memSvc.GetSnapshot(0): %v", err)
	}
	memTok0 := mustLayoutToken(t, memSnap0.Layout)
	_, memTok1, err := memSvc.SaveLayoutConditional(ctx, scope, Layout{
		Version:  1,
		ViewMode: ViewModeTopology,
		Nodes:    map[string]NodeGeometry{"task:t_live": {X: 333, Y: 77, Width: 300, Height: 144}},
	}, SaveLayoutConditionalOptions{ExpectedToken: memTok0})
	if err != nil {
		t.Fatalf("[R20 P3-02] empty-root SaveLayoutConditional failed: %v", err)
	}
	memSnap1, err := memSvc.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("memSvc.GetSnapshot(1): %v", err)
	}
	if got := mustLayoutToken(t, memSnap1.Layout); got != memTok1 {
		t.Fatalf("[R20 P3-02] empty-root GET/PUT token parity mismatch: put=%q get=%q", memTok1, got)
	}
	if memSnap1.Layout.Nodes["task:t_live"].X != 333 {
		t.Fatalf("[R20 P3-02] empty-root GET did not observe saved layout: %+v", memSnap1.Layout.Nodes)
	}

	// 5. [R21 P2-2] Distinguish pre-existing overlapping group membership from
	//    explicit reassignment across visible group V and unseen group U!
	overlapSeed := Layout{
		Version:  1,
		ViewMode: ViewModeTopology,
		Nodes: map[string]NodeGeometry{
			"task:t_shared": {X: 100, Y: 100, Width: 300, Height: 144},
			"task:t_move":   {X: 460, Y: 100, Width: 300, Height: 144},
		},
		Groups: []GroupGeometry{
			{ID: "grp_visible", Label: "Visible V", X: 20, Y: 20, Width: 400, Height: 260, NodeIDs: []string{"task:t_shared"}},
			{ID: "grp_unseen", Label: "Unseen U", X: 440, Y: 20, Width: 400, Height: 260, NodeIDs: []string{"task:t_shared", "task:t_move"}},
		},
	}
	_, overlapTok0, err := svcA.SaveLayoutConditional(ctx, scope, overlapSeed, SaveLayoutConditionalOptions{})
	if err != nil {
		t.Fatalf("[R21 P2-2] seed overlap layout failed: %v", err)
	}
	// (a) Unrelated save with unchanged visible V (still containing task:t_shared)
	//     and omitting unseen U -> U MUST keep task:t_shared (pre-existing overlap)!
	unrelatedSave := Layout{
		Version:  1,
		ViewMode: ViewModeTopology,
		Nodes: map[string]NodeGeometry{
			"task:t_shared": {X: 125, Y: 100, Width: 300, Height: 144},
			"task:t_move":   {X: 460, Y: 100, Width: 300, Height: 144},
		},
		Groups: []GroupGeometry{
			{ID: "grp_visible", Label: "Visible V", X: 20, Y: 20, Width: 400, Height: 260, NodeIDs: []string{"task:t_shared"}},
		},
	}
	savedOverlap, overlapTok1, err := svcA.SaveLayoutConditional(ctx, scope, unrelatedSave, SaveLayoutConditionalOptions{
		ExpectedToken:    overlapTok0,
		HasKnownNodeIDs:  true,
		KnownNodeIDs:     []string{"task:t_shared", "task:t_move"},
		HasKnownGroupIDs: true,
		KnownGroupIDs:    []string{"grp_visible"},
	})
	if err != nil {
		t.Fatalf("[R21 P2-2] unrelated overlap save failed: %v", err)
	}
	var gotUnseenOverlap *GroupGeometry
	for i := range savedOverlap.Groups {
		if savedOverlap.Groups[i].ID == "grp_unseen" {
			gotUnseenOverlap = &savedOverlap.Groups[i]
		}
	}
	if gotUnseenOverlap == nil || len(gotUnseenOverlap.NodeIDs) != 2 ||
		gotUnseenOverlap.NodeIDs[0] != "task:t_move" || gotUnseenOverlap.NodeIDs[1] != "task:t_shared" {
		t.Fatalf("[R21 P2-2] expected unseen group U to keep pre-existing overlapping member [task:t_move task:t_shared], got %+v", gotUnseenOverlap)
	}

	// (b) Genuine reassignment: client newly adds task:t_move into grp_visible
	//     while omitting grp_unseen -> task:t_move MUST be stripped from U,
	//     while pre-existing overlap task:t_shared stays in BOTH V and U!
	reassignSave := Layout{
		Version:  1,
		ViewMode: ViewModeTopology,
		Nodes:    unrelatedSave.Nodes,
		Groups: []GroupGeometry{
			{ID: "grp_visible", Label: "Visible V", X: 20, Y: 20, Width: 420, Height: 260, NodeIDs: []string{"task:t_shared", "task:t_move"}},
		},
	}
	savedReassign, _, err := svcA.SaveLayoutConditional(ctx, scope, reassignSave, SaveLayoutConditionalOptions{
		ExpectedToken:    overlapTok1,
		HasKnownNodeIDs:  true,
		KnownNodeIDs:     []string{"task:t_shared", "task:t_move"},
		HasKnownGroupIDs: true,
		KnownGroupIDs:    []string{"grp_visible"},
	})
	if err != nil {
		t.Fatalf("[R21 P2-2] genuine reassignment save failed: %v", err)
	}
	var gotUnseenAfterReassign *GroupGeometry
	for i := range savedReassign.Groups {
		if savedReassign.Groups[i].ID == "grp_unseen" {
			gotUnseenAfterReassign = &savedReassign.Groups[i]
		}
	}
	if gotUnseenAfterReassign == nil || len(gotUnseenAfterReassign.NodeIDs) != 1 || gotUnseenAfterReassign.NodeIDs[0] != "task:t_shared" {
		t.Fatalf("[R21 P2-2] expected genuine reassignment to strip task:t_move from U while keeping task:t_shared, got %+v", gotUnseenAfterReassign)
	}
}
