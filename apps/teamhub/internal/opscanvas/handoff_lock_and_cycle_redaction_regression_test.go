package opscanvas

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestHandoffWireInLockLookupBoundedDeadline(t *testing.T) {
	now := time.Date(2026, 12, 27, 13, 0, 0, 0, time.UTC)

	t.Run("background_ctx_gets_bounded_5s_deadline_across_operations", func(t *testing.T) {
		scope := Scope{AccountID: "acc_1", TenantID: "ten_deadline_bg", HumanActorID: "human_1"}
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
			mu         sync.Mutex
			callCount  int
			violations []string
		)
		reader.setAuthHook(func(ctx context.Context, _ Scope, endpoints []HandoffEndpoint) (map[string]bool, error) {
			deadline, ok := ctx.Deadline()
			mu.Lock()
			callCount++
			if !ok {
				violations = append(violations, "missing deadline")
			} else if rem := time.Until(deadline); rem <= 0 || rem > inLockEndpointLookupTimeout {
				violations = append(violations, "deadline out of bounds: "+rem.String())
			}
			mu.Unlock()
			out := make(map[string]bool, len(endpoints))
			for _, ep := range endpoints {
				out[ep.Normalize().CanonicalNodeID()] = true
			}
			return out, nil
		})

		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				return HandoffDispatchReceipt{MessageID: "msg_dl_1", TargetRoomID: ev.Target.ID}, nil
			},
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})

		bg := context.Background()
		created, err := svc.CreateHandoffWire(bg, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Check bounded deadline",
			RequireOwnerApproval:  boolPtr(true),
		})
		if err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}
		if _, err := svc.ListHandoffWires(bg, scope); err != nil {
			t.Fatalf("ListHandoffWires: %v", err)
		}
		prompt2 := "Updated prompt"
		if _, err := svc.UpdateHandoffWire(bg, scope, created.Wire.WireID, UpdateHandoffWireInput{
			HandoffPromptTemplate: &prompt2,
		}); err != nil {
			t.Fatalf("UpdateHandoffWire: %v", err)
		}
		recs, err := svc.TriggerHandoff(bg, HandoffTriggerEvent{
			TenantID:      scope.TenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-dl-1",
		})
		if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingApproval {
			t.Fatalf("TriggerHandoff = (%+v, %v)", recs, err)
		}
		if _, err := svc.ApproveHandoffWireRun(bg, scope, created.Wire.WireID, recs[0].OperationID); err != nil {
			t.Fatalf("ApproveHandoffWireRun: %v", err)
		}
		recs2, err := svc.TriggerHandoff(bg, HandoffTriggerEvent{
			TenantID:      scope.TenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-dl-2",
		})
		if err != nil || len(recs2) != 1 {
			t.Fatalf("TriggerHandoff 2 = (%+v, %v)", recs2, err)
		}
		if _, err := svc.RejectHandoffWireRun(bg, scope, created.Wire.WireID, recs2[0].OperationID, "stop"); err != nil {
			t.Fatalf("RejectHandoffWireRun: %v", err)
		}
		if _, err := svc.DeleteHandoffWire(bg, scope, created.Wire.WireID); err != nil {
			t.Fatalf("DeleteHandoffWire: %v", err)
		}

		mu.Lock()
		gotCalls := callCount
		gotViolations := append([]string(nil), violations...)
		mu.Unlock()
		if gotCalls < 7 {
			t.Fatalf("expected at least 7 authorizer calls across wire lifecycle, got %d", gotCalls)
		}
		if len(gotViolations) > 0 {
			t.Fatalf("in-lock lookup deadline violations: %v", gotViolations)
		}
	})

	t.Run("clamps_longer_deadline_and_respects_tighter_50ms_caller_deadline", func(t *testing.T) {
		scope := Scope{AccountID: "acc_1", TenantID: "ten_deadline_clamp", HumanActorID: "human_1"}
		reader := newWindowedAuthorizerReader()
		reader.setRaw(scope.TenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-src", Name: "Source", UpdatedAt: now},
				{ID: "room-dst", Name: "Target", UpdatedAt: now},
			},
		})
		reader.setAuthorized(scope, RoomNodeID("room-src"), true)
		reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

		svc := New(Config{
			Reader:              reader,
			DataRoot:            t.TempDir(),
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})

		if _, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Clamp test",
			RequireOwnerApproval:  boolPtr(true),
		}); err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		var observedDeadline time.Time
		var observedOK bool
		reader.setAuthHook(func(ctx context.Context, _ Scope, endpoints []HandoffEndpoint) (map[string]bool, error) {
			observedDeadline, observedOK = ctx.Deadline()
			out := make(map[string]bool, len(endpoints))
			for _, ep := range endpoints {
				out[ep.Normalize().CanonicalNodeID()] = true
			}
			return out, nil
		})

		// 30s caller deadline must be clamped to <= inLockEndpointLookupTimeout (5s).
		longCtx, longCancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer longCancel()
		if _, err := svc.ListHandoffWires(longCtx, scope); err != nil {
			t.Fatalf("ListHandoffWires(30s): %v", err)
		}
		if !observedOK {
			t.Fatalf("expected deadline on 30s caller context")
		}
		if rem := time.Until(observedDeadline); rem > inLockEndpointLookupTimeout {
			t.Fatalf("30s caller deadline was not clamped to %v, remaining=%v", inLockEndpointLookupTimeout, rem)
		}

		// Tighter 50ms caller deadline must be preserved exactly.
		tightCtx, tightCancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer tightCancel()
		wantTightDeadline, _ := tightCtx.Deadline()
		if _, err := svc.ListHandoffWires(tightCtx, scope); err != nil {
			t.Fatalf("ListHandoffWires(50ms): %v", err)
		}
		if !observedOK {
			t.Fatalf("expected deadline on 50ms caller context")
		}
		if !observedDeadline.Equal(wantTightDeadline) {
			t.Fatalf("tight 50ms deadline = %v, want exact caller deadline %v", observedDeadline, wantTightDeadline)
		}
	})
}

func TestHandoffWireLockWaiterHonorsContextCancellation(t *testing.T) {
	now := time.Date(2026, 12, 27, 13, 15, 0, 0, time.UTC)

	t.Run("waiter_returns_deadline_exceeded_promptly_while_holder_blocks", func(t *testing.T) {
		scope := Scope{AccountID: "acc_1", TenantID: "ten_lock_cancel", HumanActorID: "human_1"}
		reader := newWindowedAuthorizerReader()
		reader.setRaw(scope.TenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-src", Name: "Source", UpdatedAt: now},
				{ID: "room-dst", Name: "Target", UpdatedAt: now},
			},
		})
		reader.setAuthorized(scope, RoomNodeID("room-src"), true)
		reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

		svc := New(Config{
			Reader:              reader,
			DataRoot:            t.TempDir(),
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})

		if _, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Lock contention test",
			RequireOwnerApproval:  boolPtr(true),
		}); err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		enteredAuth := make(chan struct{})
		var holderCalls atomic.Int32
		reader.setAuthHook(func(ctx context.Context, _ Scope, endpoints []HandoffEndpoint) (map[string]bool, error) {
			if holderCalls.Add(1) == 1 {
				close(enteredAuth)
				select {
				case <-time.After(500 * time.Millisecond):
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			out := make(map[string]bool, len(endpoints))
			for _, ep := range endpoints {
				out[ep.Normalize().CanonicalNodeID()] = true
			}
			return out, nil
		})

		type listRes struct {
			wires []HandoffWire
			err   error
		}
		doneA := make(chan listRes, 1)
		go func() {
			wires, err := svc.ListHandoffWires(context.Background(), scope)
			doneA <- listRes{wires: wires, err: err}
		}()

		select {
		case <-enteredAuth:
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for goroutine A to enter authorizer inside wire lock")
		}

		ctxB, cancelB := context.WithTimeout(context.Background(), 60*time.Millisecond)
		defer cancelB()
		startB := time.Now()
		_, errB := svc.ListHandoffWires(ctxB, scope)
		elapsedB := time.Since(startB)

		if !errors.Is(errB, context.DeadlineExceeded) {
			t.Fatalf("waiter goroutine B err = %v, want context.DeadlineExceeded", errB)
		}
		if errors.Is(errB, ErrWakeUnauthorized) {
			t.Fatalf("waiter goroutine B must not map context.DeadlineExceeded to ErrWakeUnauthorized: %v", errB)
		}
		if elapsedB >= 180*time.Millisecond {
			t.Fatalf("waiter goroutine B took %v, expected prompt cancellation < 180ms before 500ms holder release", elapsedB)
		}

		resA := <-doneA
		if resA.err != nil {
			t.Fatalf("holder goroutine A failed: %v", resA.err)
		}
		if len(resA.wires) != 1 {
			t.Fatalf("holder goroutine A returned %d wires, want 1", len(resA.wires))
		}
	})

	t.Run("already_cancelled_context_fails_immediately_without_acquiring_lock", func(t *testing.T) {
		scope := Scope{AccountID: "acc_1", TenantID: "ten_lock_precancel", HumanActorID: "human_1"}
		reader := newWindowedAuthorizerReader()
		reader.setRaw(scope.TenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-src", Name: "Source", UpdatedAt: now},
				{ID: "room-dst", Name: "Target", UpdatedAt: now},
			},
		})
		reader.setAuthorized(scope, RoomNodeID("room-src"), true)
		reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

		var authHits atomic.Int32
		reader.setAuthHook(func(_ context.Context, _ Scope, endpoints []HandoffEndpoint) (map[string]bool, error) {
			authHits.Add(1)
			out := make(map[string]bool, len(endpoints))
			for _, ep := range endpoints {
				out[ep.Normalize().CanonicalNodeID()] = true
			}
			return out, nil
		})

		svc := New(Config{
			Reader:              reader,
			DataRoot:            t.TempDir(),
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})

		cancelledCtx, cancel := context.WithCancel(context.Background())
		cancel()

		if _, err := svc.ListHandoffWires(cancelledCtx, scope); !errors.Is(err, context.Canceled) {
			t.Fatalf("ListHandoffWires(cancelled) err = %v, want context.Canceled", err)
		}
		if _, err := svc.DeleteHandoffWire(cancelledCtx, scope, "hwire_1"); !errors.Is(err, context.Canceled) {
			t.Fatalf("DeleteHandoffWire(cancelled) err = %v, want context.Canceled", err)
		}
		if _, err := svc.ApproveHandoffWireRun(cancelledCtx, scope, "hwire_1", "hwop_1"); !errors.Is(err, context.Canceled) {
			t.Fatalf("ApproveHandoffWireRun(cancelled) err = %v, want context.Canceled", err)
		}
		if _, err := svc.RejectHandoffWireRun(cancelledCtx, scope, "hwire_1", "hwop_1", "no"); !errors.Is(err, context.Canceled) {
			t.Fatalf("RejectHandoffWireRun(cancelled) err = %v, want context.Canceled", err)
		}
		if _, err := svc.TriggerHandoff(cancelledCtx, HandoffTriggerEvent{
			TenantID:      scope.TenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-cancel-1",
		}); !errors.Is(err, context.Canceled) {
			t.Fatalf("TriggerHandoff(cancelled) err = %v, want context.Canceled", err)
		}
		if got := authHits.Load(); got != 0 {
			t.Fatalf("expected 0 authorizer calls for already-cancelled contexts, got %d", got)
		}
	})
}

func TestHandoffWireCycleRedactionAuthorizerErrorNotMasked(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 27, 13, 30, 0, 0, time.UTC)

	t.Run("create_propagates_secondary_authorizer_error_without_leaking_cycle_nodes_or_mutating", func(t *testing.T) {
		tenantID := "ten_cycle_redact_create"
		scopeA := Scope{AccountID: "acc_a", TenantID: tenantID, HumanActorID: "human_a"}
		scopeB := Scope{AccountID: "acc_b", TenantID: tenantID, HumanActorID: "human_b"}
		reader := newWindowedAuthorizerReader()
		reader.setRaw(tenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-a", Name: "Room A", UpdatedAt: now},
				{ID: "room-secret-mid", Name: "Private Mid", UpdatedAt: now},
				{ID: "room-b", Name: "Room B", UpdatedAt: now},
			},
		})
		reader.setAuthorized(scopeA, RoomNodeID("room-a"), true)
		reader.setAuthorized(scopeA, RoomNodeID("room-secret-mid"), true)
		reader.setAuthorized(scopeA, RoomNodeID("room-b"), true)
		reader.setAuthorized(scopeB, RoomNodeID("room-a"), true)
		reader.setAuthorized(scopeB, RoomNodeID("room-b"), true)

		svc := New(Config{
			Reader:              reader,
			DataRoot:            t.TempDir(),
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})

		if _, err := svc.CreateHandoffWire(ctx, scopeA, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-secret-mid"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Hop 1",
		}); err != nil {
			t.Fatalf("create wire 1: %v", err)
		}
		if _, err := svc.CreateHandoffWire(ctx, scopeA, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-secret-mid"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-b"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Hop 2",
		}); err != nil {
			t.Fatalf("create wire 2: %v", err)
		}

		dbErr := errors.New("postgres connection reset during cycle redaction")
		var calls atomic.Int32
		reader.setAuthHook(func(_ context.Context, _ Scope, endpoints []HandoffEndpoint) (map[string]bool, error) {
			if calls.Add(1) == 1 {
				out := make(map[string]bool, len(endpoints))
				for _, ep := range endpoints {
					out[ep.Normalize().CanonicalNodeID()] = true
				}
				return out, nil
			}
			return nil, dbErr
		})

		_, err := svc.CreateHandoffWire(ctx, scopeB, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-b"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Closing edge",
		})
		if !errors.Is(err, dbErr) {
			t.Fatalf("CreateHandoffWire err = %v, want errors.Is(err, dbErr)", err)
		}
		var cycleErr *WireCycleError
		if errors.As(err, &cycleErr) {
			t.Fatalf("CreateHandoffWire masked authorizer error as WireCycleError: %+v", cycleErr)
		}
		for _, secretNode := range []string{"room-secret-mid", "room-a", "room-b"} {
			if strings.Contains(err.Error(), secretNode) {
				t.Fatalf("CreateHandoffWire error leaked cycle node ID %q: %v", secretNode, err)
			}
		}

		// Verify zero mutation occurred for Account B.
		reader.setAuthHook(nil)
		wiresB, listErr := svc.ListHandoffWires(ctx, scopeB)
		if listErr != nil {
			t.Fatalf("ListHandoffWires(scopeB): %v", listErr)
		}
		if len(wiresB) != 0 {
			t.Fatalf("expected 0 wires mutated for scopeB, got %d", len(wiresB))
		}
	})

	t.Run("update_propagates_secondary_authorizer_error_without_leaking_cycle_nodes_or_mutating", func(t *testing.T) {
		tenantID := "ten_cycle_redact_update"
		scopeA := Scope{AccountID: "acc_a", TenantID: tenantID, HumanActorID: "human_a"}
		scopeB := Scope{AccountID: "acc_b", TenantID: tenantID, HumanActorID: "human_b"}
		reader := newWindowedAuthorizerReader()
		reader.setRaw(tenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-a", Name: "Room A", UpdatedAt: now},
				{ID: "room-secret-mid", Name: "Private Mid", UpdatedAt: now},
				{ID: "room-b", Name: "Room B", UpdatedAt: now},
			},
		})
		reader.setAuthorized(scopeA, RoomNodeID("room-a"), true)
		reader.setAuthorized(scopeA, RoomNodeID("room-secret-mid"), true)
		reader.setAuthorized(scopeA, RoomNodeID("room-b"), true)
		reader.setAuthorized(scopeB, RoomNodeID("room-a"), true)
		reader.setAuthorized(scopeB, RoomNodeID("room-b"), true)

		svc := New(Config{
			Reader:              reader,
			DataRoot:            t.TempDir(),
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})

		if _, err := svc.CreateHandoffWire(ctx, scopeA, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-secret-mid"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Hop 1",
		}); err != nil {
			t.Fatalf("create wire 1: %v", err)
		}
		if _, err := svc.CreateHandoffWire(ctx, scopeA, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-secret-mid"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-b"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Hop 2",
		}); err != nil {
			t.Fatalf("create wire 2: %v", err)
		}
		wireB, err := svc.CreateHandoffWire(ctx, scopeB, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-b"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Disabled closing edge",
			Enabled:               boolPtr(false),
		})
		if err != nil {
			t.Fatalf("create disabled wire B: %v", err)
		}

		dbErr := errors.New("postgres read timeout during update cycle redaction")
		var calls atomic.Int32
		reader.setAuthHook(func(_ context.Context, _ Scope, endpoints []HandoffEndpoint) (map[string]bool, error) {
			if calls.Add(1) == 1 {
				out := make(map[string]bool, len(endpoints))
				for _, ep := range endpoints {
					out[ep.Normalize().CanonicalNodeID()] = true
				}
				return out, nil
			}
			return nil, dbErr
		})

		_, err = svc.UpdateHandoffWire(ctx, scopeB, wireB.Wire.WireID, UpdateHandoffWireInput{
			Enabled: boolPtr(true),
		})
		if !errors.Is(err, dbErr) {
			t.Fatalf("UpdateHandoffWire err = %v, want errors.Is(err, dbErr)", err)
		}
		var cycleErr *WireCycleError
		if errors.As(err, &cycleErr) {
			t.Fatalf("UpdateHandoffWire masked authorizer error as WireCycleError: %+v", cycleErr)
		}
		for _, secretNode := range []string{"room-secret-mid", "room-a", "room-b"} {
			if strings.Contains(err.Error(), secretNode) {
				t.Fatalf("UpdateHandoffWire error leaked cycle node ID %q: %v", secretNode, err)
			}
		}

		// Verify wire remained disabled (no mutation).
		reader.setAuthHook(nil)
		wiresB, listErr := svc.ListHandoffWires(ctx, scopeB)
		if listErr != nil || len(wiresB) != 1 || wiresB[0].Enabled {
			t.Fatalf("expected wire B to remain disabled without mutation, got (%+v, %v)", wiresB, listErr)
		}
	})

	t.Run("approve_runtime_cycle_propagates_secondary_authorizer_error_without_leak_or_mutation", func(t *testing.T) {
		tenantID := "ten_cycle_redact_approve"
		scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}
		reader := newWindowedAuthorizerReader()
		reader.setRaw(tenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-a", Name: "Room A", UpdatedAt: now},
				{ID: "room-b", Name: "Room B", UpdatedAt: now},
			},
		})
		reader.setAuthorized(scope, RoomNodeID("room-a"), true)
		reader.setAuthorized(scope, RoomNodeID("room-b"), true)

		var dispatches atomic.Int32
		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatches.Add(1)
				return HandoffDispatchReceipt{MessageID: "msg_should_not_send", TargetRoomID: ev.Target.ID}, nil
			},
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})

		created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-b"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Approve cycle redaction",
			RequireOwnerApproval:  boolPtr(true),
		})
		if err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}
		recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-approve-cycle",
		})
		if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingApproval {
			t.Fatalf("TriggerHandoff = (%+v, %v)", recs, err)
		}

		// Inject target + private node into persisted VisitedNodeIDs to trigger ApproveRun's runtime cycle branch.
		if err := svc.store.withWireLock(tenantID, func() error {
			st, rErr := svc.store.readHandoffStateUnlocked(tenantID)
			if rErr != nil {
				return rErr
			}
			st.Wires[0].Runs[0].VisitedNodeIDs = []string{RoomNodeID("room-secret-mid"), RoomNodeID("room-b"), RoomNodeID("room-a")}
			return svc.store.writeHandoffStateUnlocked(tenantID, st)
		}); err != nil {
			t.Fatalf("seed visited cycle: %v", err)
		}

		dbErr := errors.New("postgres unavailable during approve cycle redaction")
		var calls atomic.Int32
		reader.setAuthHook(func(_ context.Context, _ Scope, endpoints []HandoffEndpoint) (map[string]bool, error) {
			if calls.Add(1) == 1 {
				out := make(map[string]bool, len(endpoints))
				for _, ep := range endpoints {
					out[ep.Normalize().CanonicalNodeID()] = true
				}
				return out, nil
			}
			return nil, dbErr
		})

		_, err = svc.ApproveHandoffWireRun(ctx, scope, created.Wire.WireID, recs[0].OperationID)
		if !errors.Is(err, dbErr) {
			t.Fatalf("ApproveHandoffWireRun err = %v, want errors.Is(err, dbErr)", err)
		}
		var cycleErr *WireCycleError
		if errors.As(err, &cycleErr) {
			t.Fatalf("ApproveHandoffWireRun masked authorizer error as WireCycleError: %+v", cycleErr)
		}
		for _, secretNode := range []string{"room-secret-mid", "room-a", "room-b"} {
			if strings.Contains(err.Error(), secretNode) {
				t.Fatalf("ApproveHandoffWireRun error leaked cycle node ID %q: %v", secretNode, err)
			}
		}
		if dispatches.Load() != 0 {
			t.Fatalf("expected 0 dispatches on approve cycle redaction error, got %d", dispatches.Load())
		}

		// Verify run stayed awaiting_approval (no mutation).
		if err := svc.store.withWireLock(tenantID, func() error {
			st, rErr := svc.store.readHandoffStateUnlocked(tenantID)
			if rErr != nil {
				return rErr
			}
			if got := st.Wires[0].Runs[0].Status; got != HandoffRunStatusAwaitingApproval {
				t.Fatalf("expected run status to remain awaiting_approval, got %s", got)
			}
			return nil
		}); err != nil {
			t.Fatalf("inspect state: %v", err)
		}
	})
}
