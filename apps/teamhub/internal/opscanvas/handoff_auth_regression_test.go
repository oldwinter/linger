package opscanvas

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// windowedAuthorizerReader simulates postgresReader's display-window cutoff
// (LoadRawState drops resolved tasks older than recentDoneWindow = 30m) while
// implementing EndpointAuthorizer for by-ID authorization without display caps,
// plus optional LiveTargetRunCounter instrumentation and error injection.
type windowedAuthorizerReader struct {
	mu           sync.RWMutex
	rawByTenant  map[string]RawState
	authorized   map[string]map[string]bool // scopeKey -> canonicalEndpointID -> bool
	authErr      error
	authHook     func(ctx context.Context, scope Scope, endpoints []HandoffEndpoint) (map[string]bool, error)
	liveCount    int
	liveCountHit atomic.Int32
}

func newWindowedAuthorizerReader() *windowedAuthorizerReader {
	return &windowedAuthorizerReader{
		rawByTenant: make(map[string]RawState),
		authorized:  make(map[string]map[string]bool),
	}
}

func authScopeKey(scope Scope) string {
	return scope.TenantID + "\x00" + scope.AccountID + "\x00" + scope.HumanActorID
}

func (r *windowedAuthorizerReader) setRaw(tenantID string, raw RawState) {
	r.mu.Lock()
	r.rawByTenant[tenantID] = raw
	r.mu.Unlock()
}

func (r *windowedAuthorizerReader) setAuthorized(scope Scope, canonicalID string, ok bool) {
	r.mu.Lock()
	k := authScopeKey(scope)
	if r.authorized[k] == nil {
		r.authorized[k] = make(map[string]bool)
	}
	r.authorized[k][canonicalID] = ok
	r.mu.Unlock()
}

func (r *windowedAuthorizerReader) setAuthErr(err error) {
	r.mu.Lock()
	r.authErr = err
	r.mu.Unlock()
}

func (r *windowedAuthorizerReader) setAuthHook(fn func(ctx context.Context, scope Scope, endpoints []HandoffEndpoint) (map[string]bool, error)) {
	r.mu.Lock()
	r.authHook = fn
	r.mu.Unlock()
}

func (r *windowedAuthorizerReader) LoadRawState(_ context.Context, scope Scope, now time.Time) (RawState, error) {
	r.mu.RLock()
	raw := r.rawByTenant[scope.TenantID]
	r.mu.RUnlock()

	// Mirror postgresReader.loadTasks: drop resolved tasks older than recentDoneWindow.
	cutoff := now.Add(-recentDoneWindow)
	filteredTasks := make([]TaskRecord, 0, len(raw.Tasks))
	for _, tk := range raw.Tasks {
		if tk.State == "resolved" && tk.UpdatedAt.Before(cutoff) {
			continue
		}
		filteredTasks = append(filteredTasks, tk)
	}
	raw.Tasks = filteredTasks
	return raw, nil
}

func (r *windowedAuthorizerReader) NodeSucceeded(_ context.Context, _, _ string) (bool, error) {
	return false, nil
}

func (r *windowedAuthorizerReader) AuthorizeHandoffEndpoints(
	ctx context.Context,
	scope Scope,
	endpoints []HandoffEndpoint,
) (map[string]bool, error) {
	r.mu.RLock()
	hook := r.authHook
	injectedErr := r.authErr
	scopeAuth := r.authorized[authScopeKey(scope)]
	out := make(map[string]bool, len(endpoints))
	for _, ep := range endpoints {
		key := ep.Normalize().CanonicalNodeID()
		out[key] = scopeAuth[key]
	}
	r.mu.RUnlock()

	if hook != nil {
		return hook(ctx, scope, endpoints)
	}
	if injectedErr != nil {
		return nil, injectedErr
	}
	return out, nil
}

func (r *windowedAuthorizerReader) CountLiveRunningOnTarget(_ context.Context, _ string, _ HandoffEndpoint) (int, error) {
	r.liveCountHit.Add(1)
	r.mu.RLock()
	n := r.liveCount
	r.mu.RUnlock()
	return n, nil
}

func TestHandoffWireDelayedApprovalBeyondRecentDoneWindow(t *testing.T) {
	ctx := context.Background()
	t0 := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)

	t.Run("approve_31m_after_task_resolution_succeeds_when_authorized", func(t *testing.T) {
		var clockMu sync.RWMutex
		currentNow := t0
		nowFn := func() time.Time {
			clockMu.RLock()
			defer clockMu.RUnlock()
			return currentNow
		}

		scope := Scope{AccountID: "acc_1", TenantID: "ten_delay_ok", HumanActorID: "human_1"}
		reader := newWindowedAuthorizerReader()
		reader.setRaw(scope.TenantID, RawState{
			Rooms: []RoomRecord{{ID: "room-dst", Name: "Destination", UpdatedAt: t0}},
			Tasks: []TaskRecord{{ID: "task-1", Title: "Completed Task", State: "in_progress", UpdatedAt: t0}},
		})
		reader.setAuthorized(scope, TaskNodeID("task-1"), true)
		reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

		var dispatches atomic.Int32
		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatches.Add(1)
				return HandoffDispatchReceipt{MessageID: "msg_delayed_ok", TargetRoomID: ev.Target.ID}, nil
			},
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 nowFn,
		})

		created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "task-1"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Follow up after task completes",
			RequireOwnerApproval:  boolPtr(true),
		})
		if err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		// Task resolves at t0 and triggers pending awaiting_approval run.
		reader.setRaw(scope.TenantID, RawState{
			Rooms: []RoomRecord{{ID: "room-dst", Name: "Destination", UpdatedAt: t0}},
			Tasks: []TaskRecord{{ID: "task-1", Title: "Completed Task", State: "resolved", Resolution: "completed", UpdatedAt: t0}},
		})
		receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      scope.TenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "task-1"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "task-resolved:task-1:completed",
		})
		if err != nil || len(receipts) != 1 || receipts[0].Status != HandoffRunStatusAwaitingApproval {
			t.Fatalf("TriggerHandoff = (%+v, %v), want awaiting_approval", receipts, err)
		}

		// Advance clock 31 minutes (past recentDoneWindow = 30m).
		clockMu.Lock()
		currentNow = t0.Add(31 * time.Minute)
		clockMu.Unlock()

		// Confirm display snapshot drops task-1 after 31 minutes.
		snap, err := svc.GetSnapshot(ctx, scope)
		if err != nil {
			t.Fatalf("GetSnapshot at +31m: %v", err)
		}
		for _, n := range snap.Nodes {
			if n.ID == TaskNodeID("task-1") {
				t.Fatalf("expected display snapshot at +31m to omit resolved task outside recentDoneWindow")
			}
		}

		// ListHandoffWires and ApproveHandoffWireRun MUST still succeed via by-ID authorization!
		wires, err := svc.ListHandoffWires(ctx, scope)
		if err != nil || len(wires) != 1 {
			t.Fatalf("ListHandoffWires at +31m = (%d wires, %v), want 1 wire", len(wires), err)
		}

		approved, err := svc.ApproveHandoffWireRun(ctx, scope, created.Wire.WireID, receipts[0].OperationID)
		if err != nil {
			t.Fatalf("ApproveHandoffWireRun at +31m failed: %v", err)
		}
		if approved.Receipt.Status != HandoffRunStatusDispatched || dispatches.Load() != 1 {
			t.Fatalf("ApproveHandoffWireRun at +31m = (%+v, dispatches=%d), want dispatched with 1 dispatch", approved.Receipt, dispatches.Load())
		}
	})

	t.Run("approve_31m_after_task_resolution_fails_closed_when_revoked", func(t *testing.T) {
		var clockMu sync.RWMutex
		currentNow := t0
		nowFn := func() time.Time {
			clockMu.RLock()
			defer clockMu.RUnlock()
			return currentNow
		}

		scope := Scope{AccountID: "acc_1", TenantID: "ten_delay_rev", HumanActorID: "human_1"}
		reader := newWindowedAuthorizerReader()
		reader.setRaw(scope.TenantID, RawState{
			Rooms: []RoomRecord{{ID: "room-dst", Name: "Destination", UpdatedAt: t0}},
			Tasks: []TaskRecord{{ID: "task-1", Title: "Completed Task", State: "resolved", Resolution: "completed", UpdatedAt: t0}},
		})
		reader.setAuthorized(scope, TaskNodeID("task-1"), true)
		reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

		var dispatches atomic.Int32
		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatches.Add(1)
				return HandoffDispatchReceipt{}, nil
			},
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 nowFn,
		})

		created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "task-1"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Follow up after task completes",
			RequireOwnerApproval:  boolPtr(true),
		})
		if err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}
		receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      scope.TenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "task-1"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "task-resolved:task-1:revoked",
		})
		if err != nil || len(receipts) != 1 {
			t.Fatalf("TriggerHandoff = (%+v, %v)", receipts, err)
		}

		// Advance clock 31 minutes AND genuinely revoke access to task-1.
		clockMu.Lock()
		currentNow = t0.Add(31 * time.Minute)
		clockMu.Unlock()
		reader.setAuthorized(scope, TaskNodeID("task-1"), false)

		_, approveErr := svc.ApproveHandoffWireRun(ctx, scope, created.Wire.WireID, receipts[0].OperationID)
		if !errors.Is(approveErr, ErrWakeUnauthorized) {
			t.Fatalf("ApproveHandoffWireRun with genuinely revoked task err = %v, want ErrWakeUnauthorized", approveErr)
		}
		if dispatches.Load() != 0 {
			t.Fatalf("revoked delayed approval dispatched %d time(s), want 0", dispatches.Load())
		}
		if err := svc.store.withWireLock(scope.TenantID, func() error {
			state, rErr := svc.store.readHandoffStateUnlocked(scope.TenantID)
			if rErr != nil {
				return rErr
			}
			got := state.Wires[0].LastRunReceipt
			if got == nil || got.Status != HandoffRunStatusFailed || got.ReasonCode != "source_unauthorized" {
				t.Fatalf("persisted receipt = %+v, want failed/source_unauthorized", got)
			}
			return nil
		}); err != nil {
			t.Fatalf("verify persisted state: %v", err)
		}
	})
}

func TestHandoffWireInLockRevocationRaceFailClosed(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 27, 10, 30, 0, 0, time.UTC)

	t.Run("trigger_phase3_revocation_before_wire_lock_fails_closed", func(t *testing.T) {
		for _, revokeEndpoint := range []string{"source", "target"} {
			t.Run("revoke_"+revokeEndpoint, func(t *testing.T) {
				scope := Scope{AccountID: "acc_1", TenantID: "ten_race_p3_" + revokeEndpoint, HumanActorID: "human_1"}
				reader := newWindowedAuthorizerReader()
				reader.setRaw(scope.TenantID, RawState{
					Rooms: []RoomRecord{
						{ID: "room-src", Name: "Source", UpdatedAt: now},
						{ID: "room-dst", Name: "Target", UpdatedAt: now},
					},
				})
				reader.setAuthorized(scope, RoomNodeID("room-src"), true)
				reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

				enteredRisk := make(chan struct{})
				releaseRisk := make(chan struct{})
				var (
					phase3LockReleased atomic.Bool
					authCalls          atomic.Int32
					sawPostLockCheck   atomic.Bool
					dispatches         atomic.Int32
				)
				reader.setAuthHook(func(_ context.Context, s Scope, endpoints []HandoffEndpoint) (map[string]bool, error) {
					callNum := authCalls.Add(1)
					// Call 1: Create; Call 2: Phase 1; Call 3: Phase 3 inside withWireLock.
					if callNum >= 3 {
						if phase3LockReleased.Load() {
							sawPostLockCheck.Store(true)
						}
					}
					reader.mu.RLock()
					scopeAuth := reader.authorized[authScopeKey(s)]
					out := make(map[string]bool, len(endpoints))
					for _, ep := range endpoints {
						key := ep.Normalize().CanonicalNodeID()
						out[key] = scopeAuth[key]
					}
					reader.mu.RUnlock()
					return out, nil
				})

				svc := New(Config{
					Reader:   reader,
					DataRoot: t.TempDir(),
					HandoffDispatchCallback: func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
						dispatches.Add(1)
						return HandoffDispatchReceipt{}, nil
					},
					HandoffRiskAssessor: &fakeRiskAssessor{
						fn: func(_ context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
							close(enteredRisk)
							<-releaseRisk
							return HandoffRiskDecision{}, nil
						},
					},
					Now: func() time.Time { return now },
				})

				if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
					Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
					Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
					Trigger:               HandoffTriggerOnComplete,
					HandoffPromptTemplate: "Forward summary",
					RequireOwnerApproval:  boolPtr(false),
				}); err != nil {
					t.Fatalf("CreateHandoffWire: %v", err)
				}

				type trigRes struct {
					recs []HandoffRunReceipt
					err  error
				}
				resCh := make(chan trigRes, 1)
				go func() {
					recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
						TenantID:      scope.TenantID,
						Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
						Trigger:       HandoffTriggerOnComplete,
						SourceEventID: "evt-p3-race",
					})
					resCh <- trigRes{recs: recs, err: err}
				}()

				<-enteredRisk

				// Acquire withWireLock BEFORE releasing Phase 2 so Phase 3 MUST
				// block on withWireLock; revoke access while holding withWireLock
				// and release it so Phase 3's in-lock check observes the revocation.
				if err := svc.store.withWireLock(scope.TenantID, func() error {
					close(releaseRisk)
					time.Sleep(15 * time.Millisecond)
					if revokeEndpoint == "source" {
						reader.setAuthorized(scope, RoomNodeID("room-src"), false)
					} else {
						reader.setAuthorized(scope, RoomNodeID("room-dst"), false)
					}
					phase3LockReleased.Store(true)
					return nil
				}); err != nil {
					t.Fatalf("test withWireLock: %v", err)
				}

				res := <-resCh
				if dispatches.Load() != 0 {
					t.Fatalf("Phase 3 revocation race (%s) dispatched %d wake(s), want 0", revokeEndpoint, dispatches.Load())
				}
				if !sawPostLockCheck.Load() {
					t.Fatalf("expected Phase 3 authorization check to run strictly inside withWireLock")
				}
				if revokeEndpoint == "source" {
					if res.err != nil || len(res.recs) != 0 {
						t.Fatalf("revoked source in Phase 3 = (%+v, %v), want (empty, nil)", res.recs, res.err)
					}
				} else {
					if !errors.Is(res.err, ErrWakeUnauthorized) {
						t.Fatalf("revoked target in Phase 3 err = %v, want ErrWakeUnauthorized", res.err)
					}
				}
			})
		}
	})

	t.Run("approve_run_revocation_before_wire_lock_fails_closed", func(t *testing.T) {
		for _, revokeEndpoint := range []string{"source", "target"} {
			t.Run("revoke_"+revokeEndpoint, func(t *testing.T) {
				scope := Scope{AccountID: "acc_1", TenantID: "ten_race_apr_" + revokeEndpoint, HumanActorID: "human_1"}
				reader := newWindowedAuthorizerReader()
				reader.setRaw(scope.TenantID, RawState{
					Rooms: []RoomRecord{
						{ID: "room-src", Name: "Source", UpdatedAt: now},
						{ID: "room-dst", Name: "Target", UpdatedAt: now},
					},
				})
				reader.setAuthorized(scope, RoomNodeID("room-src"), true)
				reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

				var (
					approveLockReleased atomic.Bool
					approveChecking     atomic.Bool
					ranInsideLock       atomic.Bool
					dispatches          atomic.Int32
				)
				reader.setAuthHook(func(_ context.Context, s Scope, endpoints []HandoffEndpoint) (map[string]bool, error) {
					if approveChecking.Load() {
						if !approveLockReleased.Load() {
							t.Errorf("ApproveRun called AuthorizeHandoffEndpoints BEFORE acquiring withWireLock!")
						} else {
							ranInsideLock.Store(true)
						}
					}
					reader.mu.RLock()
					scopeAuth := reader.authorized[authScopeKey(s)]
					out := make(map[string]bool, len(endpoints))
					for _, ep := range endpoints {
						key := ep.Normalize().CanonicalNodeID()
						out[key] = scopeAuth[key]
					}
					reader.mu.RUnlock()
					return out, nil
				})

				svc := New(Config{
					Reader:   reader,
					DataRoot: t.TempDir(),
					HandoffDispatchCallback: func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
						dispatches.Add(1)
						return HandoffDispatchReceipt{}, nil
					},
					HandoffRiskAssessor: &fakeRiskAssessor{},
					Now:                 func() time.Time { return now },
				})

				created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
					Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
					Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
					Trigger:               HandoffTriggerOnComplete,
					HandoffPromptTemplate: "Approve me",
					RequireOwnerApproval:  boolPtr(true),
				})
				if err != nil {
					t.Fatalf("CreateHandoffWire: %v", err)
				}
				receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
					TenantID:      scope.TenantID,
					Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
					Trigger:       HandoffTriggerOnComplete,
					SourceEventID: "evt-apr-race",
				})
				if err != nil || len(receipts) != 1 {
					t.Fatalf("TriggerHandoff = (%+v, %v)", receipts, err)
				}

				approveChecking.Store(true)
				errCh := make(chan error, 1)
				if err := svc.store.withWireLock(scope.TenantID, func() error {
					go func() {
						_, aErr := svc.ApproveHandoffWireRun(ctx, scope, created.Wire.WireID, receipts[0].OperationID)
						errCh <- aErr
					}()
					// Let ApproveHandoffWireRun reach withWireLock while access is still granted,
					// then revoke access before releasing withWireLock.
					time.Sleep(15 * time.Millisecond)
					if revokeEndpoint == "source" {
						reader.setAuthorized(scope, RoomNodeID("room-src"), false)
					} else {
						reader.setAuthorized(scope, RoomNodeID("room-dst"), false)
					}
					approveLockReleased.Store(true)
					return nil
				}); err != nil {
					t.Fatalf("test withWireLock: %v", err)
				}

				approveErr := <-errCh
				if !errors.Is(approveErr, ErrWakeUnauthorized) {
					t.Fatalf("ApproveRun revocation race (%s) err = %v, want ErrWakeUnauthorized", revokeEndpoint, approveErr)
				}
				if dispatches.Load() != 0 {
					t.Fatalf("ApproveRun revocation race (%s) dispatched %d wake(s), want 0", revokeEndpoint, dispatches.Load())
				}
				if !ranInsideLock.Load() {
					t.Fatalf("expected ApproveRun authorization check to execute inside withWireLock")
				}
			})
		}
	})

	t.Run("create_and_update_verify_authorization_inside_wire_lock", func(t *testing.T) {
		scope := Scope{AccountID: "acc_1", TenantID: "ten_race_crud", HumanActorID: "human_1"}
		reader := newWindowedAuthorizerReader()
		reader.setRaw(scope.TenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-src", Name: "Source", UpdatedAt: now},
				{ID: "room-dst", Name: "Target", UpdatedAt: now},
			},
		})
		reader.setAuthorized(scope, RoomNodeID("room-src"), true)
		reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

		var (
			gateActive   atomic.Bool
			lockReleased atomic.Bool
		)
		reader.setAuthHook(func(_ context.Context, s Scope, endpoints []HandoffEndpoint) (map[string]bool, error) {
			if gateActive.Load() && !lockReleased.Load() {
				t.Errorf("Create/Update checked authorization BEFORE acquiring withWireLock!")
			}
			reader.mu.RLock()
			scopeAuth := reader.authorized[authScopeKey(s)]
			out := make(map[string]bool, len(endpoints))
			for _, ep := range endpoints {
				key := ep.Normalize().CanonicalNodeID()
				out[key] = scopeAuth[key]
			}
			reader.mu.RUnlock()
			return out, nil
		})

		svc := New(Config{
			Reader:              reader,
			DataRoot:            t.TempDir(),
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})

		// 1. Revoke room-dst while Create is waiting on withWireLock -> ErrNodeNotFound.
		gateActive.Store(true)
		createErrCh := make(chan error, 1)
		if err := svc.store.withWireLock(scope.TenantID, func() error {
			go func() {
				_, cErr := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
					Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
					Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
					Trigger:               HandoffTriggerOnComplete,
					HandoffPromptTemplate: "Create under race",
				})
				createErrCh <- cErr
			}()
			time.Sleep(15 * time.Millisecond)
			reader.setAuthorized(scope, RoomNodeID("room-dst"), false)
			lockReleased.Store(true)
			return nil
		}); err != nil {
			t.Fatalf("lock create: %v", err)
		}
		if err := <-createErrCh; !errors.Is(err, ErrNodeNotFound) {
			t.Fatalf("CreateHandoffWire after in-lock revocation err = %v, want ErrNodeNotFound", err)
		}

		// 2. Re-grant, create wire, then revoke room-dst while Update is waiting on withWireLock -> ErrNodeNotFound.
		gateActive.Store(false)
		reader.setAuthorized(scope, RoomNodeID("room-dst"), true)
		created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Initial",
			Enabled:               boolPtr(false),
		})
		if err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		lockReleased.Store(false)
		gateActive.Store(true)
		updErrCh := make(chan error, 1)
		if err := svc.store.withWireLock(scope.TenantID, func() error {
			go func() {
				_, uErr := svc.UpdateHandoffWire(ctx, scope, created.Wire.WireID, UpdateHandoffWireInput{
					Enabled: boolPtr(true),
				})
				updErrCh <- uErr
			}()
			time.Sleep(15 * time.Millisecond)
			reader.setAuthorized(scope, RoomNodeID("room-dst"), false)
			lockReleased.Store(true)
			return nil
		}); err != nil {
			t.Fatalf("lock update: %v", err)
		}
		if err := <-updErrCh; !errors.Is(err, ErrNodeNotFound) {
			t.Fatalf("UpdateHandoffWire after in-lock revocation err = %v, want ErrNodeNotFound", err)
		}
	})
}

func TestHandoffWireTriggerPropagatesVisibilityLoaderErrors(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 27, 12, 30, 0, 0, time.UTC)
	errAuthDB := errors.New("postgres authorization lookup unavailable")

	t.Run("phase1_loader_error_propagated_with_zero_dispatches", func(t *testing.T) {
		scope := Scope{AccountID: "acc_1", TenantID: "ten_err_p1", HumanActorID: "human_1"}
		reader := newWindowedAuthorizerReader()
		reader.setRaw(scope.TenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-src", Name: "Source", UpdatedAt: now},
				{ID: "room-dst", Name: "Target", UpdatedAt: now},
			},
		})
		reader.setAuthorized(scope, RoomNodeID("room-src"), true)
		reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

		var dispatches atomic.Int32
		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatches.Add(1)
				return HandoffDispatchReceipt{}, nil
			},
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})

		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Forward",
			RequireOwnerApproval:  boolPtr(false),
		}); err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		reader.setAuthErr(errAuthDB)

		recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      scope.TenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-p1-auth-err",
		})
		if !errors.Is(err, errAuthDB) {
			t.Fatalf("TriggerHandoff Phase 1 loader err = %v, want %v", err, errAuthDB)
		}
		if len(recs) != 0 || dispatches.Load() != 0 {
			t.Fatalf("Phase 1 loader err must fail closed: recs=%+v dispatches=%d", recs, dispatches.Load())
		}
	})

	t.Run("phase3_loader_error_propagated_with_zero_dispatches_and_cleanup", func(t *testing.T) {
		scope := Scope{AccountID: "acc_1", TenantID: "ten_err_p3", HumanActorID: "human_1"}
		reader := newWindowedAuthorizerReader()
		reader.setRaw(scope.TenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-src", Name: "Source", UpdatedAt: now},
				{ID: "room-dst", Name: "Target", UpdatedAt: now},
			},
		})
		reader.setAuthorized(scope, RoomNodeID("room-src"), true)
		reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

		var dispatches atomic.Int32
		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatches.Add(1)
				return HandoffDispatchReceipt{}, nil
			},
			HandoffRiskAssessor: &fakeRiskAssessor{
				fn: func(_ context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
					// Inject authorizer failure during Phase 2 so Phase 3 encounters it.
					reader.setAuthErr(errAuthDB)
					return HandoffRiskDecision{}, nil
				},
			},
			Now: func() time.Time { return now },
		})

		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Forward",
			RequireOwnerApproval:  boolPtr(false),
		}); err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      scope.TenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-p3-auth-err",
		})
		if !errors.Is(err, errAuthDB) {
			t.Fatalf("TriggerHandoff Phase 3 loader err = %v, want %v", err, errAuthDB)
		}
		if len(recs) != 0 || dispatches.Load() != 0 {
			t.Fatalf("Phase 3 loader err must fail closed: recs=%+v dispatches=%d", recs, dispatches.Load())
		}

		// Confirm transient queued run was cleaned up (no orphaned queued run left behind).
		reader.setAuthErr(nil)
		wires, err := svc.ListHandoffWires(ctx, scope)
		if err != nil || len(wires) != 1 {
			t.Fatalf("ListHandoffWires after Phase 3 err = (%+v, %v)", wires, err)
		}
		if len(wires[0].PendingRuns) != 0 || wires[0].LastRunReceipt != nil {
			t.Fatalf("expected transient queued run cleaned up, got pending=%+v last=%+v", wires[0].PendingRuns, wires[0].LastRunReceipt)
		}
	})
}
