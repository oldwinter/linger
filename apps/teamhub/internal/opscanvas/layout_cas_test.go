package opscanvas

import (
	"context"
	"errors"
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

// TestSaveLayoutConditionalSharedStorageCrossInstanceAndTaskReentry proves
// [P2-2], [P2-3], [P3-1], and [P3-4]:
//  1. Local layout lock acquisition honors ctx cancellation immediately ([P3-1]).
//  2. Two separate *Service instances sharing DataRoot with forced deterministic
//     overlap serialize atomically via the shared OS file lock: exact 1 wins
//     and exact 1 fails with LayoutConflictError carrying the winner's exact
//     post-save persisted-layout token (matching follow-up GetSnapshot) ([P3-4]).
//  3. Mid-save task re-entry (task:t_reopened reopens AFTER LoadRawState returns
//     and BEFORE SaveLayoutConditional writes) preserves saved (140, 90)
//     geometry AND exact grp_saved membership [task:t_reopened] atomically on
//     disk while still honoring intentional deletion of known visible nodes ([P2-2]).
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

	// 0. [P3-1] Verify context cancellation interrupts blocked local layout lock acquisition immediately.
	lockHeld := make(chan struct{})
	releaseLock := make(chan struct{})
	holderDone := make(chan error, 1)
	go func() {
		holderDone <- svcA.store.withLayoutLockCtx(ctx, scope.TenantID, scope.AccountID, func() error {
			close(lockHeld)
			<-releaseLock
			return nil
		})
	}()
	<-lockHeld
	cancelCtx, cancel := context.WithTimeout(ctx, 25*time.Millisecond)
	defer cancel()
	if err := svcA.store.withLayoutLockCtx(cancelCtx, scope.TenantID, scope.AccountID, func() error {
		return nil
	}); !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
		t.Fatalf("[P3-1] expected context cancellation while local layout lock held, got %v", err)
	}
	close(releaseLock)
	if err := <-holderDone; err != nil {
		t.Fatalf("[P3-1] holder lock returned unexpected error: %v", err)
	}

	// Seed initial layout with saved t_reopened geometry and grp_saved member IDs.
	snap0, err := svcA.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("svcA.GetSnapshot(0): %v", err)
	}
	tok0 := ComputeLayoutConcurrencyToken(snap0.Layout)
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
	if got := ComputeLayoutConcurrencyToken(snap1B.Layout); got != tok1 {
		t.Fatalf("post-save token mismatch against second instance GetSnapshot: put=%q get=%q", tok1, got)
	}

	// 1. [P3-4] Deterministic forced-overlap concurrent cross-instance CAS between svcA and svcB!
	//    svcA acquires the shared lock first and waits on releaseFirstLock while svcB is actively
	//    blocked on the OS file lock, guaranteeing true overlapping execution!
	firstEntered := make(chan struct{})
	releaseFirst := make(chan struct{})
	svcA.store.onLayoutLockAcquiredHook = func() {
		close(firstEntered)
		<-releaseFirst
	}
	var wins atomic.Int32
	var conflicts atomic.Int32
	var winningToken atomic.Value
	var conflictToken atomic.Value

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		candidate := cloneLayout(seedLayout)
		candidate.Groups[0].Width = 580
		_, nextTok, saveErr := svcA.SaveLayoutConditional(ctx, scope, candidate, SaveLayoutConditionalOptions{
			ExpectedToken: tok1,
		})
		if saveErr == nil {
			wins.Add(1)
			winningToken.Store(nextTok)
			return
		}
		var conflictErr *LayoutConflictError
		if errors.As(saveErr, &conflictErr) {
			conflicts.Add(1)
			conflictToken.Store(conflictErr.CurrentToken)
			return
		}
		t.Errorf("unexpected error from svcA during forced overlap CAS: %v", saveErr)
	}()

	<-firstEntered
	go func() {
		defer wg.Done()
		candidate := cloneLayout(seedLayout)
		candidate.Groups[0].Width = 720
		_, nextTok, saveErr := svcB.SaveLayoutConditional(ctx, scope, candidate, SaveLayoutConditionalOptions{
			ExpectedToken: tok1,
		})
		if saveErr == nil {
			wins.Add(1)
			winningToken.Store(nextTok)
			return
		}
		var conflictErr *LayoutConflictError
		if errors.As(saveErr, &conflictErr) {
			conflicts.Add(1)
			conflictToken.Store(conflictErr.CurrentToken)
			return
		}
		t.Errorf("unexpected error from svcB during forced overlap CAS: %v", saveErr)
	}()
	// Yield briefly so svcB enters flock wait before releasing svcA.
	time.Sleep(15 * time.Millisecond)
	close(releaseFirst)
	wg.Wait()
	svcA.store.onLayoutLockAcquiredHook = nil

	if wins.Load() != 1 || conflicts.Load() != 1 {
		t.Fatalf("forced-overlap two-instance CAS expected 1 win + 1 conflict, got wins=%d conflicts=%d", wins.Load(), conflicts.Load())
	}
	snapAfterRace, err := svcA.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("GetSnapshot after cross-instance race: %v", err)
	}
	liveTokAfterRace := ComputeLayoutConcurrencyToken(snapAfterRace.Layout)
	if winningToken.Load().(string) != liveTokAfterRace {
		t.Fatalf("winning post-save token != follow-up GetSnapshot token: win=%q live=%q",
			winningToken.Load(), liveTokAfterRace)
	}
	if conflictToken.Load().(string) != liveTokAfterRace {
		t.Fatalf("conflict CurrentToken != live token: conflict=%q live=%q",
			conflictToken.Load(), liveTokAfterRace)
	}

	// 2. [P2-2] Forced mid-save task re-entry:
	//    Client took snapshot BEFORE task:t_reopened reopened (knownNodeIDs = [room:room_1, task:t_live]),
	//    then task:t_reopened reopens AFTER LoadRawState returns and right BEFORE SaveLayoutConditional writes!
	//    SaveLayoutConditional MUST non-destructively preserve task:t_reopened (140, 90) AND grp_saved
	//    exact membership [task:t_reopened] on disk, AND return exact postSaveToken == follow-up GetSnapshot!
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
	if tokAfterReentry != ComputeLayoutConcurrencyToken(snapAfterReentry.Layout) {
		t.Fatalf("[P2-3] post-save token != follow-up GetSnapshot token: put=%q get=%q",
			tokAfterReentry, ComputeLayoutConcurrencyToken(snapAfterReentry.Layout))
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

	// 3. Verify known visible nodes omitted by caller ARE intentionally deleted (no ghost resurrection!).
	clearKnown := Layout{
		Version:  1,
		ViewMode: ViewModeTopology,
		Nodes:    map[string]NodeGeometry{},
		Groups: []GroupGeometry{
			{ID: "grp_zone", Label: "Zone", X: 40, Y: 40, Width: 580, Height: 260, NodeIDs: []string{"room:room_1"}},
		},
	}
	savedCleared, _, err := svcA.SaveLayoutConditional(ctx, scope, clearKnown, SaveLayoutConditionalOptions{
		ExpectedToken:    tokAfterReentry,
		HasKnownNodeIDs:  true,
		KnownNodeIDs:     []string{"room:room_1", "task:t_live", "task:t_reopened"},
		HasKnownGroupIDs: true,
		KnownGroupIDs:    []string{"grp_zone", "grp_saved"},
	})
	if err != nil {
		t.Fatalf("SaveLayoutConditional clearing known nodes failed: %v", err)
	}
	if _, stillPresent := savedCleared.Nodes["task:t_live"]; stillPresent {
		t.Fatalf("expected known omitted node task:t_live to be deleted, still present: %+v", savedCleared.Nodes)
	}
	if _, stillPresent := savedCleared.Nodes["task:t_reopened"]; stillPresent {
		t.Fatalf("expected known omitted node task:t_reopened to be deleted, still present: %+v", savedCleared.Nodes)
	}
	if len(savedCleared.Groups) != 1 || savedCleared.Groups[0].ID != "grp_zone" {
		t.Fatalf("expected known omitted group grp_saved to be deleted, got %+v", savedCleared.Groups)
	}
}
