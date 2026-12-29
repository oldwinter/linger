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

// TestSaveLayoutConditionalSharedStorageCrossInstanceAndTaskReentry proves [P2-02]:
//  1. Two separate *Service instances sharing the same DataRoot serialize
//     atomically via the shared OS file lock (sequential and concurrent -race):
//     exactly 1 wins (200) and the competitor fails with LayoutConflictError
//     carrying the winner's exact post-save token (matching follow-up GetSnapshot).
//  2. A task re-entry between GetSnapshot and SaveLayoutConditional causes the
//     stale save to fail with LayoutConflictError while preserving saved
//     (140, 90) geometry and exact restored grp_saved member IDs.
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

	// Seed initial layout with saved t_reopened geometry and grp_saved member IDs.
	snap0, err := svcA.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("svcA.GetSnapshot(0): %v", err)
	}
	tok0 := ComputeConcurrencyToken(snap0)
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
	_, tok1, err := svcA.SaveLayoutConditional(ctx, scope, seedLayout, tok0)
	if err != nil {
		t.Fatalf("seed SaveLayoutConditional: %v", err)
	}
	snap1B, err := svcB.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("svcB.GetSnapshot(1): %v", err)
	}
	if got := ComputeConcurrencyToken(snap1B); got != tok1 {
		t.Fatalf("post-save token mismatch against second instance GetSnapshot: put=%q get=%q", tok1, got)
	}

	// 1. Concurrent cross-instance race between svcA and svcB using the exact same tok1!
	var wins atomic.Int32
	var conflicts atomic.Int32
	var winningToken atomic.Value
	var conflictToken atomic.Value

	var wg sync.WaitGroup
	runContender := func(svc *Service, width float64) {
		defer wg.Done()
		candidate := cloneLayout(seedLayout)
		candidate.Groups[0].Width = width
		_, nextTok, saveErr := svc.SaveLayoutConditional(ctx, scope, candidate, tok1)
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
		t.Errorf("unexpected error during cross-instance CAS: %v", saveErr)
	}
	wg.Add(2)
	go runContender(svcA, 580)
	go runContender(svcB, 720)
	wg.Wait()

	if wins.Load() != 1 || conflicts.Load() != 1 {
		t.Fatalf("two-instance CAS expected 1 win + 1 conflict, got wins=%d conflicts=%d", wins.Load(), conflicts.Load())
	}
	snapAfterRace, err := svcA.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("GetSnapshot after cross-instance race: %v", err)
	}
	liveTokAfterRace := ComputeConcurrencyToken(snapAfterRace)
	if winningToken.Load().(string) != liveTokAfterRace {
		t.Fatalf("winning post-save token != follow-up GetSnapshot token: win=%q live=%q",
			winningToken.Load(), liveTokAfterRace)
	}
	if conflictToken.Load().(string) != liveTokAfterRace {
		t.Fatalf("conflict CurrentToken != live token: conflict=%q live=%q",
			conflictToken.Load(), liveTokAfterRace)
	}

	// 2. Task re-entry between GetSnapshot and SaveLayoutConditional -> 409 preserving (140, 90) & exact grp_saved members!
	sharedReader.mu.Lock()
	sharedReader.state.Tasks[1].State = "in_progress"
	sharedReader.state.Tasks[1].UpdatedAt = now.Add(1 * time.Minute)
	sharedReader.mu.Unlock()

	staleDropReopened := Layout{
		Version:  1,
		ViewMode: ViewModeTopology,
		Nodes: map[string]NodeGeometry{
			"task:t_live": {X: 950, Y: 80, Width: 300, Height: 144},
		},
		Groups: []GroupGeometry{
			{ID: "grp_zone", Label: "Zone", X: 40, Y: 40, Width: 580, Height: 260, NodeIDs: []string{"room:room_1"}},
		},
	}
	_, _, err = svcB.SaveLayoutConditional(ctx, scope, staleDropReopened, liveTokAfterRace)
	var conflictErr *LayoutConflictError
	if !errors.As(err, &conflictErr) {
		t.Fatalf("expected LayoutConflictError on late task re-entry, got %v", err)
	}
	snapAfterReentry, err := svcA.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("GetSnapshot after re-entry conflict: %v", err)
	}
	if conflictErr.CurrentToken != ComputeConcurrencyToken(snapAfterReentry) {
		t.Fatalf("re-entry conflict token mismatch: got %q want %q",
			conflictErr.CurrentToken, ComputeConcurrencyToken(snapAfterReentry))
	}
	savedGeom, ok := snapAfterReentry.Layout.Nodes["task:t_reopened"]
	if !ok || savedGeom.X != 140 || savedGeom.Y != 90 {
		t.Fatalf("expected preserved (140, 90) for task:t_reopened, got %+v", savedGeom)
	}
	var savedGroup *GroupGeometry
	for i := range snapAfterReentry.Layout.Groups {
		if snapAfterReentry.Layout.Groups[i].ID == "grp_saved" {
			savedGroup = &snapAfterReentry.Layout.Groups[i]
		}
	}
	if savedGroup == nil || len(savedGroup.NodeIDs) != 1 || savedGroup.NodeIDs[0] != "task:t_reopened" {
		t.Fatalf("expected grp_saved with exact restored member [task:t_reopened], got %+v", savedGroup)
	}
}
