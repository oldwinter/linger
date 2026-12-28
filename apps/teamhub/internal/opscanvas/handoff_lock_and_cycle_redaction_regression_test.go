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

func TestHandoffWirePhase2CancellationCleansQueuedRunAndAllowsRetry(t *testing.T) {
	now := time.Date(2026, 12, 27, 14, 15, 0, 0, time.UTC)

	t.Run("phase2_cancel_cleans_queued_run_and_same_event_retry_succeeds", func(t *testing.T) {
		for _, requireApproval := range []bool{true, false} {
			mode := "auto_dispatch"
			if requireApproval {
				mode = "awaiting_approval"
			}
			t.Run(mode, func(t *testing.T) {
				tenantID := "ten_p2_cancel_" + mode
				scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}
				reader := newWindowedAuthorizerReader()
				reader.setRaw(tenantID, RawState{
					Rooms: []RoomRecord{
						{ID: "room-src", Name: "Source", UpdatedAt: now},
						{ID: "room-dst", Name: "Target", UpdatedAt: now},
					},
				})
				reader.setAuthorized(scope, RoomNodeID("room-src"), true)
				reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

				var (
					dispatches  atomic.Int32
					cancelFirst context.CancelFunc
					phase2Calls atomic.Int32
				)
				assessor := &fakeRiskAssessor{
					fn: func(ctx context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
						if phase2Calls.Add(1) == 1 && cancelFirst != nil {
							cancelFirst()
							return HandoffRiskDecision{}, ctx.Err()
						}
						return HandoffRiskDecision{}, nil
					},
				}

				svc := New(Config{
					Reader:   reader,
					DataRoot: t.TempDir(),
					HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
						dispatches.Add(1)
						return HandoffDispatchReceipt{MessageID: "msg_retry_ok", TargetRoomID: ev.Target.ID}, nil
					},
					HandoffRiskAssessor: assessor,
					Now:                 func() time.Time { return now },
				})

				created, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
					Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
					Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
					Trigger:               HandoffTriggerOnComplete,
					HandoffPromptTemplate: "Phase 2 cancel retry test",
					RequireOwnerApproval:  boolPtr(requireApproval),
				})
				if err != nil {
					t.Fatalf("CreateHandoffWire: %v", err)
				}

				ctx1, cancel1 := context.WithCancel(context.Background())
				cancelFirst = cancel1
				defer cancel1()

				ev := HandoffTriggerEvent{
					TenantID:      tenantID,
					Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
					Trigger:       HandoffTriggerOnComplete,
					SourceEventID: "evt-phase2-cancel-retry",
				}
				recs1, err1 := svc.TriggerHandoff(ctx1, ev)
				if !errors.Is(err1, context.Canceled) {
					t.Fatalf("cancelled TriggerHandoff err = %v, want context.Canceled", err1)
				}
				if len(recs1) != 0 {
					t.Fatalf("expected 0 receipts on cancelled TriggerHandoff, got %+v", recs1)
				}
				if dispatches.Load() != 0 {
					t.Fatalf("expected 0 dispatches on cancelled TriggerHandoff, got %d", dispatches.Load())
				}

				// Confirm NO queued run was stranded on disk.
				if err := svc.store.withWireLock(tenantID, func() error {
					st, readErr := svc.store.readHandoffStateUnlocked(tenantID)
					if readErr != nil {
						return readErr
					}
					idx := findWireIndexByID(st.Wires, created.Wire.WireID)
					if idx < 0 {
						t.Fatalf("wire %s missing", created.Wire.WireID)
					}
					if len(st.Wires[idx].Runs) != 0 {
						t.Fatalf("expected 0 stranded runs after Phase 2 cancellation, got %+v", st.Wires[idx].Runs)
					}
					if st.Wires[idx].LastRunReceipt != nil {
						t.Fatalf("expected LastRunReceipt rolled back to nil, got %+v", st.Wires[idx].LastRunReceipt)
					}
					return nil
				}); err != nil {
					t.Fatalf("inspect sidecar after cancel: %v", err)
				}

				// Retry exact same SourceEventID with a fresh context -> MUST succeed!
				recs2, err2 := svc.TriggerHandoff(context.Background(), ev)
				if err2 != nil {
					t.Fatalf("retry TriggerHandoff err = %v, want nil", err2)
				}
				if len(recs2) != 1 {
					t.Fatalf("retry TriggerHandoff returned %d receipts, want 1", len(recs2))
				}
				if requireApproval {
					if recs2[0].Status != HandoffRunStatusAwaitingApproval {
						t.Fatalf("retry status = %s, want awaiting_approval", recs2[0].Status)
					}
					if dispatches.Load() != 0 {
						t.Fatalf("expected 0 dispatches while awaiting approval, got %d", dispatches.Load())
					}
				} else {
					if recs2[0].Status != HandoffRunStatusDispatched {
						t.Fatalf("retry status = %s, want dispatched", recs2[0].Status)
					}
					if dispatches.Load() != 1 {
						t.Fatalf("expected 1 dispatch on retry, got %d", dispatches.Load())
					}
				}
			})
		}
	})

	t.Run("phase2_cancel_preserves_concurrent_wire_cut_and_lineage_on_retry", func(t *testing.T) {
		tenantID := "ten_p2_cancel_cut_and_lineage"
		scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}
		reader := newWindowedAuthorizerReader()
		reader.setRaw(tenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-a", Name: "Room A", UpdatedAt: now},
				{ID: "room-b", Name: "Room B", UpdatedAt: now},
				{ID: "room-c", Name: "Room C", UpdatedAt: now},
			},
		})
		reader.setAuthorized(scope, RoomNodeID("room-a"), true)
		reader.setAuthorized(scope, RoomNodeID("room-b"), true)
		reader.setAuthorized(scope, RoomNodeID("room-c"), true)

		var (
			dispatches  atomic.Int32
			svc         *Service
			wireCutID   string
			cancelFirst context.CancelFunc
			phase2Calls atomic.Int32
		)
		assessor := &fakeRiskAssessor{
			fn: func(ctx context.Context, req HandoffRiskRequest) (HandoffRiskDecision, error) {
				if phase2Calls.Add(1) == 1 && cancelFirst != nil {
					// Cut wireCutID concurrently during Phase 2 before cancelling ctx!
					if _, cutErr := svc.UpdateHandoffWire(context.Background(), scope, wireCutID, UpdateHandoffWireInput{
						Enabled: boolPtr(false),
					}); cutErr != nil {
						t.Errorf("concurrent UpdateHandoffWire(disable): %v", cutErr)
					}
					cancelFirst()
					return HandoffRiskDecision{}, ctx.Err()
				}
				return HandoffRiskDecision{}, nil
			},
		}

		svc = New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatches.Add(1)
				return HandoffDispatchReceipt{MessageID: "msg_cut_test", TargetRoomID: ev.Target.ID}, nil
			},
			HandoffRiskAssessor: assessor,
			Now:                 func() time.Time { return now },
		})

		wireCut, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-b"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Wire to cut during Phase 2",
			RequireOwnerApproval:  boolPtr(false),
		})
		if err != nil {
			t.Fatalf("create wireCut: %v", err)
		}
		wireCutID = wireCut.Wire.WireID

		wireKeep, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-c"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Wire kept for lineage retry",
			RequireOwnerApproval:  boolPtr(true),
		})
		if err != nil {
			t.Fatalf("create wireKeep: %v", err)
		}

		// Seed hop-2 DispatchedMessages lineage so StrictMessageLineage resolves hop 2 -> next hop 3.
		if err := svc.store.withWireLock(tenantID, func() error {
			st, readErr := svc.store.readHandoffStateUnlocked(tenantID)
			if readErr != nil {
				return readErr
			}
			st.DispatchedMessages = append(st.DispatchedMessages, persistedDispatchedMessage{
				AccountID:      scope.AccountID,
				MessageID:      "msg_hop2_upstream",
				WireID:         "hwire_upstream",
				ChainID:        "hchain_preserve",
				HopCount:       2,
				VisitedNodeIDs: []string{RoomNodeID("room-origin"), RoomNodeID("room-a")},
				TargetRoomID:   "room-a",
				CreatedAt:      now,
			})
			return svc.store.writeHandoffStateUnlocked(tenantID, st)
		}); err != nil {
			t.Fatalf("seed lineage: %v", err)
		}

		ctx1, cancel1 := context.WithCancel(context.Background())
		cancelFirst = cancel1
		defer cancel1()

		ev := HandoffTriggerEvent{
			TenantID:             tenantID,
			Source:               HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a"},
			Trigger:              HandoffTriggerOnComplete,
			SourceEventID:        "evt-cut-and-lineage",
			SourceMessageIDs:     []string{"msg_hop2_upstream"},
			StrictMessageLineage: true,
		}
		recs1, err1 := svc.TriggerHandoff(ctx1, ev)
		if !errors.Is(err1, context.Canceled) {
			t.Fatalf("TriggerHandoff err1 = %v, want context.Canceled", err1)
		}
		if len(recs1) != 0 || dispatches.Load() != 0 {
			t.Fatalf("expected 0 receipts and 0 dispatches on cancel, got (%+v, dispatches=%d)", recs1, dispatches.Load())
		}

		// Inspect sidecar: wireCut's cancelled wire_cut run MUST be preserved; wireKeep's queued run MUST be cleaned!
		if err := svc.store.withWireLock(tenantID, func() error {
			st, readErr := svc.store.readHandoffStateUnlocked(tenantID)
			if readErr != nil {
				return readErr
			}
			cutIdx := findWireIndexByID(st.Wires, wireCutID)
			if cutIdx < 0 || len(st.Wires[cutIdx].Runs) != 1 || st.Wires[cutIdx].Runs[0].Status != HandoffRunStatusCancelled || st.Wires[cutIdx].Runs[0].ReasonCode != "wire_cut" {
				t.Fatalf("expected wireCut cancelled wire_cut run preserved, got %+v", st.Wires[cutIdx].Runs)
			}
			keepIdx := findWireIndexByID(st.Wires, wireKeep.Wire.WireID)
			if keepIdx < 0 || len(st.Wires[keepIdx].Runs) != 0 {
				t.Fatalf("expected wireKeep queued run cleaned up, got %+v", st.Wires[keepIdx].Runs)
			}
			return nil
		}); err != nil {
			t.Fatalf("inspect sidecar: %v", err)
		}

		// Retry same SourceEventID -> wireKeep succeeds AND preserves hopCount == 3 from restored lineage!
		recs2, err2 := svc.TriggerHandoff(context.Background(), ev)
		if err2 != nil {
			t.Fatalf("retry TriggerHandoff err2 = %v", err2)
		}
		if len(recs2) != 1 || recs2[0].Status != HandoffRunStatusAwaitingApproval {
			t.Fatalf("retry TriggerHandoff = %+v, want 1 awaiting_approval", recs2)
		}
		if recs2[0].HopCount != 3 || recs2[0].ChainID != "hchain_preserve" {
			t.Fatalf("retry lost restored lineage: got hop=%d chain=%q, want hop=3 chain=hchain_preserve", recs2[0].HopCount, recs2[0].ChainID)
		}
	})

	t.Run("phase3_lock_wait_deadline_cleans_queued_run_and_allows_retry", func(t *testing.T) {
		tenantID := "ten_p3_lock_wait_cancel"
		scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}
		reader := newWindowedAuthorizerReader()
		reader.setRaw(tenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-src", Name: "Source", UpdatedAt: now},
				{ID: "room-dst", Name: "Target", UpdatedAt: now},
			},
		})
		reader.setAuthorized(scope, RoomNodeID("room-src"), true)
		reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

		var (
			dispatches  atomic.Int32
			phase2Calls atomic.Int32
			enteredP2   = make(chan struct{})
			proceedP2   = make(chan struct{})
		)
		assessor := &fakeRiskAssessor{
			fn: func(_ context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
				if phase2Calls.Add(1) == 1 {
					close(enteredP2)
					<-proceedP2
				}
				return HandoffRiskDecision{}, nil
			},
		}

		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatches.Add(1)
				return HandoffDispatchReceipt{MessageID: "msg_p3_retry_ok", TargetRoomID: ev.Target.ID}, nil
			},
			HandoffRiskAssessor: assessor,
			Now:                 func() time.Time { return now },
		})

		if _, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Phase 3 lock wait cancel test",
			RequireOwnerApproval:  boolPtr(true),
		}); err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		ev := HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-phase3-lock-wait-cancel",
		}

		ctx1, cancel1 := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer cancel1()

		type trigRes struct {
			recs []HandoffRunReceipt
			err  error
		}
		done1 := make(chan trigRes, 1)
		go func() {
			recs, err := svc.TriggerHandoff(ctx1, ev)
			done1 <- trigRes{recs: recs, err: err}
		}()

		select {
		case <-enteredP2:
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for Phase 2")
		}

		// Hold wire lock across ctx1's deadline so Phase 3 aborts while waiting
		// on withWireLockCtx, then release lock so detached cleanup can run.
		lockHeld := make(chan struct{})
		releaseLock := make(chan struct{})
		lockDone := make(chan error, 1)
		go func() {
			lockDone <- svc.store.withWireLock(tenantID, func() error {
				close(lockHeld)
				<-releaseLock
				return nil
			})
		}()
		<-lockHeld
		close(proceedP2)
		time.Sleep(150 * time.Millisecond)
		close(releaseLock)
		if lockErr := <-lockDone; lockErr != nil {
			t.Fatalf("external lock holder err: %v", lockErr)
		}

		res1 := <-done1
		if !errors.Is(res1.err, context.DeadlineExceeded) {
			t.Fatalf("TriggerHandoff phase3 lock-wait err = %v, want context.DeadlineExceeded", res1.err)
		}
		if len(res1.recs) != 0 || dispatches.Load() != 0 {
			t.Fatalf("expected 0 receipts and 0 dispatches on phase3 lock-wait cancel, got (%+v, dispatches=%d)", res1.recs, dispatches.Load())
		}

		// Retry exact same SourceEventID with fresh context -> MUST succeed!
		recs2, err2 := svc.TriggerHandoff(context.Background(), ev)
		if err2 != nil {
			t.Fatalf("retry TriggerHandoff err2 = %v", err2)
		}
		if len(recs2) != 1 || recs2[0].Status != HandoffRunStatusAwaitingApproval {
			t.Fatalf("retry TriggerHandoff = %+v, want 1 awaiting_approval", recs2)
		}
	})
}

func TestHandoffWireInLockSharedLookupBudgetAcrossLoopIterations(t *testing.T) {
	now := time.Date(2026, 12, 27, 14, 30, 0, 0, time.UTC)

	t.Run("trigger_phase1_multiple_owners_share_single_lookup_budget", func(t *testing.T) {
		tenantID := "ten_shared_budget_owners"
		scopeA := Scope{AccountID: "acc_a", TenantID: tenantID, HumanActorID: "human_a"}
		scopeB := Scope{AccountID: "acc_b", TenantID: tenantID, HumanActorID: "human_b"}
		scopeC := Scope{AccountID: "acc_c", TenantID: tenantID, HumanActorID: "human_c"}

		reader := newWindowedAuthorizerReader()
		reader.setRaw(tenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-shared", Name: "Shared", UpdatedAt: now},
				{ID: "room-dst-a", Name: "Dst A", UpdatedAt: now},
				{ID: "room-dst-b", Name: "Dst B", UpdatedAt: now},
				{ID: "room-dst-c", Name: "Dst C", UpdatedAt: now},
			},
		})
		for _, pair := range []struct {
			sc  Scope
			dst string
		}{
			{scopeA, "room-dst-a"},
			{scopeB, "room-dst-b"},
			{scopeC, "room-dst-c"},
		} {
			reader.setAuthorized(pair.sc, RoomNodeID("room-shared"), true)
			reader.setAuthorized(pair.sc, RoomNodeID(pair.dst), true)
		}

		svc := New(Config{
			Reader:              reader,
			DataRoot:            t.TempDir(),
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})
		const budget = 80 * time.Millisecond
		svc.handoff.inLockLookupTimeout = budget

		for _, pair := range []struct {
			sc  Scope
			dst string
		}{
			{scopeA, "room-dst-a"},
			{scopeB, "room-dst-b"},
			{scopeC, "room-dst-c"},
		} {
			if _, err := svc.CreateHandoffWire(context.Background(), pair.sc, CreateHandoffWireInput{
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-shared"},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: pair.dst},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "Shared budget owner wire",
				RequireOwnerApproval:  boolPtr(true),
			}); err != nil {
				t.Fatalf("CreateHandoffWire(%s): %v", pair.sc.AccountID, err)
			}
		}

		// 1. Fast authorizer: all 3 owners in Phase 1 MUST receive the exact same Deadline().
		var (
			mu        sync.Mutex
			deadlines []time.Time
		)
		reader.setAuthHook(func(ctx context.Context, _ Scope, endpoints []HandoffEndpoint) (map[string]bool, error) {
			dl, ok := ctx.Deadline()
			if !ok {
				t.Errorf("expected deadline on in-lock owner lookup context")
			}
			mu.Lock()
			deadlines = append(deadlines, dl)
			mu.Unlock()
			out := make(map[string]bool, len(endpoints))
			for _, ep := range endpoints {
				out[ep.Normalize().CanonicalNodeID()] = true
			}
			return out, nil
		})

		recsFast, errFast := svc.TriggerHandoff(context.Background(), HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-shared"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-shared-budget-fast",
		})
		if errFast != nil || len(recsFast) != 3 {
			t.Fatalf("fast multi-owner TriggerHandoff = (%+v, %v), want 3 receipts", recsFast, errFast)
		}
		mu.Lock()
		phase1Deadlines := append([]time.Time(nil), deadlines[:3]...)
		mu.Unlock()
		if len(phase1Deadlines) != 3 {
			t.Fatalf("expected 3 Phase 1 owner lookups, got %d", len(phase1Deadlines))
		}
		for i := 1; i < len(phase1Deadlines); i++ {
			if !phase1Deadlines[i].Equal(phase1Deadlines[0]) {
				t.Fatalf("Phase 1 owner %d deadline %v != owner 0 deadline %v (must share 1 budget)", i, phase1Deadlines[i], phase1Deadlines[0])
			}
		}

		// 2. Slow authorizer blocking on <-ctx.Done(): total lock-held lookup
		// duration MUST stay bounded by 1x budget (never 2x or 3x) and MUST NOT
		// start lookups for subsequent owners after the shared deadline expires.
		var slowCalls atomic.Int32
		reader.setAuthHook(func(ctx context.Context, _ Scope, _ []HandoffEndpoint) (map[string]bool, error) {
			slowCalls.Add(1)
			<-ctx.Done()
			return nil, ctx.Err()
		})

		start := time.Now()
		recsSlow, errSlow := svc.TriggerHandoff(context.Background(), HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-shared"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-shared-budget-slow",
		})
		elapsed := time.Since(start)

		if !errors.Is(errSlow, context.DeadlineExceeded) {
			t.Fatalf("slow multi-owner TriggerHandoff err = %v, want context.DeadlineExceeded", errSlow)
		}
		if len(recsSlow) != 0 {
			t.Fatalf("expected 0 receipts when Phase 1 lookup budget expires, got %+v", recsSlow)
		}
		if got := slowCalls.Load(); got != 1 {
			t.Fatalf("expected exactly 1 authorizer lookup before failing fast on shared deadline, got %d", got)
		}
		if elapsed >= 2*budget {
			t.Fatalf("slow multi-owner TriggerHandoff took %v, expected < 2x budget (%v)", elapsed, 2*budget)
		}
	})

	t.Run("cancel_pending_for_zone_multiple_targets_share_single_lookup_budget", func(t *testing.T) {
		tenantID := "ten_shared_budget_zone"
		scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}
		reader := newWindowedAuthorizerReader()
		reader.setRaw(tenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-src", Name: "Source", UpdatedAt: now},
				{ID: "room-t1", Name: "Target 1", UpdatedAt: now},
				{ID: "room-t2", Name: "Target 2", UpdatedAt: now},
				{ID: "room-t3", Name: "Target 3", UpdatedAt: now},
			},
		})
		for _, id := range []string{"room-src", "room-t1", "room-t2", "room-t3"} {
			reader.setAuthorized(scope, RoomNodeID(id), true)
		}

		svc := New(Config{
			Reader:              reader,
			DataRoot:            t.TempDir(),
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})
		const budget = 80 * time.Millisecond
		svc.handoff.inLockLookupTimeout = budget

		for _, targetID := range []string{"room-t1", "room-t2", "room-t3"} {
			if _, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: targetID},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "Zone wire to " + targetID,
				RequireOwnerApproval:  boolPtr(true),
			}); err != nil {
				t.Fatalf("CreateHandoffWire(%s): %v", targetID, err)
			}
		}

		// 1. Fast refreshLiveRunning: all 3 distinct targets MUST observe exact same Deadline().
		var deadlines []time.Time
		matched, _, untouched, err := svc.handoff.CancelPendingForZone(
			context.Background(),
			scope,
			"zone_fast",
			[]string{"room-src"},
			nil,
			func(ctx context.Context, _ HandoffEndpoint) (int, error) {
				dl, ok := ctx.Deadline()
				if !ok {
					t.Errorf("expected deadline on zone refreshLiveRunning context")
				}
				deadlines = append(deadlines, dl)
				return 1, nil
			},
		)
		if err != nil || matched != 3 || untouched != 3 {
			t.Fatalf("fast CancelPendingForZone = (matched=%d, untouched=%d, err=%v), want (3, 3, nil)", matched, untouched, err)
		}
		if len(deadlines) != 3 {
			t.Fatalf("expected 3 target refreshes, got %d", len(deadlines))
		}
		for i := 1; i < len(deadlines); i++ {
			if !deadlines[i].Equal(deadlines[0]) {
				t.Fatalf("target %d deadline %v != target 0 deadline %v (must share 1 budget)", i, deadlines[i], deadlines[0])
			}
		}

		// 2. Slow refreshLiveRunning blocking on <-ctx.Done(): total duration
		// MUST be bounded by 1x budget (never 2x or 3x) and subsequent targets
		// MUST NOT start new lookups once the shared deadline expires.
		var slowTargetCalls atomic.Int32
		start := time.Now()
		matched2, _, untouched2, err2 := svc.handoff.CancelPendingForZone(
			context.Background(),
			scope,
			"zone_slow",
			[]string{"room-src"},
			nil,
			func(ctx context.Context, _ HandoffEndpoint) (int, error) {
				slowTargetCalls.Add(1)
				<-ctx.Done()
				return 0, ctx.Err()
			},
		)
		elapsed := time.Since(start)
		if err2 != nil || matched2 != 3 || untouched2 != 0 {
			t.Fatalf("slow CancelPendingForZone = (matched=%d, untouched=%d, err=%v), want (3, 0, nil)", matched2, untouched2, err2)
		}
		if got := slowTargetCalls.Load(); got != 1 {
			t.Fatalf("expected exactly 1 target lookup before skipping remaining expired targets, got %d", got)
		}
		if elapsed >= 2*budget {
			t.Fatalf("slow CancelPendingForZone took %v, expected < 2x budget (%v)", elapsed, 2*budget)
		}
	})

	t.Run("create_cycle_redaction_shares_single_lookup_budget_with_endpoint_auth", func(t *testing.T) {
		tenantID := "ten_shared_budget_cycle"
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

		svc := New(Config{
			Reader:              reader,
			DataRoot:            t.TempDir(),
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})
		svc.handoff.inLockLookupTimeout = 80 * time.Millisecond

		if _, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-b"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Forward edge",
		}); err != nil {
			t.Fatalf("create forward wire: %v", err)
		}

		var deadlines []time.Time
		reader.setAuthHook(func(ctx context.Context, _ Scope, endpoints []HandoffEndpoint) (map[string]bool, error) {
			dl, ok := ctx.Deadline()
			if !ok {
				t.Errorf("expected deadline on Create auth lookup")
			}
			deadlines = append(deadlines, dl)
			out := make(map[string]bool, len(endpoints))
			for _, ep := range endpoints {
				out[ep.Normalize().CanonicalNodeID()] = true
			}
			return out, nil
		})

		_, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-b"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Cycle edge",
		})
		var cycleErr *WireCycleError
		if !errors.As(err, &cycleErr) {
			t.Fatalf("expected WireCycleError, got %v", err)
		}
		if len(deadlines) != 2 {
			t.Fatalf("expected 2 in-lock auth calls (endpoint auth + cycle redaction), got %d", len(deadlines))
		}
		if !deadlines[1].Equal(deadlines[0]) {
			t.Fatalf("cycle redaction deadline %v != endpoint auth deadline %v (must share 1 budget)", deadlines[1], deadlines[0])
		}
	})
}
