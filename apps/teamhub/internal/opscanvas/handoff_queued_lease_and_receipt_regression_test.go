package opscanvas

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestHandoffWireActivePhase2AndZombiePhase3AtMostOnce(t *testing.T) {
	t.Run("active_in_flight_phase2_not_reclaimed_even_past_lease_ttl", func(t *testing.T) {
		const leaseTTL = 60 * time.Millisecond
		tenantID := "ten_r6_active_p2"
		scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}
		now := time.Now().UTC()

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
			dispatches atomic.Int32
			enteredP2  = make(chan struct{})
			releaseP2  = make(chan struct{})
			p2Calls    atomic.Int32
		)

		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatches.Add(1)
				return HandoffDispatchReceipt{MessageID: "msg_active_1", TargetRoomID: ev.Target.ID}, nil
			},
			HandoffRiskAssessor: &fakeRiskAssessor{
				fn: func(_ context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
					if p2Calls.Add(1) == 1 {
						close(enteredP2)
						<-releaseP2
					}
					return HandoffRiskDecision{}, nil
				},
			},
		})
		svc.handoff.queuedRunLeaseTimeout = leaseTTL

		if _, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Active Phase 2 guard",
			RequireOwnerApproval:  boolPtr(false),
		}); err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		ev := HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-active-p2",
		}

		type trigRes struct {
			recs []HandoffRunReceipt
			err  error
		}
		done1 := make(chan trigRes, 1)
		go func() {
			recs, tErr := svc.TriggerHandoff(context.Background(), ev)
			done1 <- trigRes{recs: recs, err: tErr}
		}()

		<-enteredP2
		// Wait past leaseTTL while Event A is still genuinely active in Phase 2.
		time.Sleep(leaseTTL + 40*time.Millisecond)

		// Duplicate Event A arriving on the same engine MUST NOT steal or duplicate it.
		dupRecs, dupErr := svc.TriggerHandoff(context.Background(), ev)
		if dupErr != nil {
			t.Fatalf("duplicate TriggerHandoff err = %v", dupErr)
		}
		if len(dupRecs) != 0 {
			t.Fatalf("duplicate TriggerHandoff stole active Phase 2 run: got %+v", dupRecs)
		}
		if dispatches.Load() != 0 {
			t.Fatalf("expected 0 dispatches while original Phase 2 is paused, got %d", dispatches.Load())
		}

		// Unblock original Phase 2 -> completes and dispatches exactly once.
		close(releaseP2)
		res1 := <-done1
		if res1.err != nil || len(res1.recs) != 1 || res1.recs[0].Status != HandoffRunStatusDispatched {
			t.Fatalf("original TriggerHandoff = (%+v, %v), want 1 dispatched", res1.recs, res1.err)
		}
		if dispatches.Load() != 1 {
			t.Fatalf("total dispatches = %d, want 1", dispatches.Load())
		}
	})

	t.Run("cross_process_zombie_phase3_aborts_cleanly_after_reclaim", func(t *testing.T) {
		for _, zombieArrivesBeforeRetryPhase3 := range []bool{true, false} {
			name := "zombie_after_retry_dispatched"
			if zombieArrivesBeforeRetryPhase3 {
				name = "zombie_while_retry_in_phase2"
			}
			t.Run(name, func(t *testing.T) {
				const leaseTTL = 60 * time.Millisecond
				tenantID := "ten_r6_zombie_" + name
				scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}
				dataRoot := t.TempDir()
				now := time.Now().UTC()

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
					totalDispatches atomic.Int32
					zombieEnteredP2 = make(chan struct{})
					zombieReleaseP2 = make(chan struct{})
					retryEnteredP2  = make(chan struct{})
					retryReleaseP2  = make(chan struct{})
				)

				dispatchCB := func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
					totalDispatches.Add(1)
					return HandoffDispatchReceipt{MessageID: "msg_once", TargetRoomID: ev.Target.ID}, nil
				}

				svc1 := New(Config{
					Reader:                  reader,
					DataRoot:                dataRoot,
					HandoffDispatchCallback: dispatchCB,
					HandoffRiskAssessor: &fakeRiskAssessor{
						fn: func(_ context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
							close(zombieEnteredP2)
							<-zombieReleaseP2
							return HandoffRiskDecision{}, nil
						},
					},
				})
				svc1.handoff.queuedRunLeaseTimeout = leaseTTL

				svc2 := New(Config{
					Reader:                  reader,
					DataRoot:                dataRoot,
					HandoffDispatchCallback: dispatchCB,
					HandoffRiskAssessor: &fakeRiskAssessor{
						fn: func(_ context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
							if zombieArrivesBeforeRetryPhase3 {
								close(retryEnteredP2)
								<-retryReleaseP2
							}
							return HandoffRiskDecision{}, nil
						},
					},
				})
				svc2.handoff.queuedRunLeaseTimeout = leaseTTL

				if _, err := svc1.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
					Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
					Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
					Trigger:               HandoffTriggerOnComplete,
					HandoffPromptTemplate: "Zombie Phase 3 guard",
					RequireOwnerApproval:  boolPtr(false),
				}); err != nil {
					t.Fatalf("CreateHandoffWire: %v", err)
				}

				ev := HandoffTriggerEvent{
					TenantID:      tenantID,
					Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
					Trigger:       HandoffTriggerOnComplete,
					SourceEventID: "evt-zombie-p3",
				}

				type trigRes struct {
					recs []HandoffRunReceipt
					err  error
				}
				doneZombie := make(chan trigRes, 1)
				go func() {
					recs, tErr := svc1.TriggerHandoff(context.Background(), ev)
					doneZombie <- trigRes{recs: recs, err: tErr}
				}()

				<-zombieEnteredP2
				// Let Engine 1's persisted lease expire to simulate a cross-process stall.
				time.Sleep(leaseTTL + 30*time.Millisecond)

				doneRetry := make(chan trigRes, 1)
				go func() {
					recs, tErr := svc2.TriggerHandoff(context.Background(), ev)
					doneRetry <- trigRes{recs: recs, err: tErr}
				}()

				if zombieArrivesBeforeRetryPhase3 {
					// Engine 2 has reclaimed and inserted its fresh queued run (same
					// OperationID, new QueuedAttemptID) and is paused in Phase 2.
					<-retryEnteredP2

					// Release zombie Engine 1 FIRST: Phase 3 MUST detect the mismatched
					// QueuedAttemptID and abort with 0 dispatches and 0 state mutation!
					close(zombieReleaseP2)
					zRes := <-doneZombie
					if zRes.err != nil || len(zRes.recs) != 0 {
						t.Fatalf("zombie Engine 1 should abort cleanly with 0 receipts, got (%+v, %v)", zRes.recs, zRes.err)
					}
					if totalDispatches.Load() != 0 {
						t.Fatalf("zombie Engine 1 dispatched after reclaim! dispatches=%d", totalDispatches.Load())
					}

					// Now release Engine 2 -> dispatches exactly once.
					close(retryReleaseP2)
					rRes := <-doneRetry
					if rRes.err != nil || len(rRes.recs) != 1 || rRes.recs[0].Status != HandoffRunStatusDispatched {
						t.Fatalf("Engine 2 retry = (%+v, %v), want 1 dispatched", rRes.recs, rRes.err)
					}
				} else {
					// Engine 2 reclaims and dispatches first.
					rRes := <-doneRetry
					if rRes.err != nil || len(rRes.recs) != 1 || rRes.recs[0].Status != HandoffRunStatusDispatched {
						t.Fatalf("Engine 2 retry = (%+v, %v), want 1 dispatched", rRes.recs, rRes.err)
					}
					// Now zombie Engine 1 wakes up and enters Phase 3 -> MUST abort cleanly.
					close(zombieReleaseP2)
					zRes := <-doneZombie
					if zRes.err != nil || len(zRes.recs) != 0 {
						t.Fatalf("zombie Engine 1 should abort cleanly with 0 receipts, got (%+v, %v)", zRes.recs, zRes.err)
					}
				}

				if got := totalDispatches.Load(); got != 1 {
					t.Fatalf("totalDispatches = %d, want 1 (at-most-once invariant violated)", got)
				}
			})
		}
	})
}

func TestHandoffWireOverlappingPhase2CancellationsRecomputeLastRunReceipt(t *testing.T) {
	t.Run("cancel_a_then_b_leaves_nil_last_run_receipt_and_zero_runs", func(t *testing.T) {
		now := time.Date(2026, 12, 27, 16, 0, 0, 0, time.UTC)
		tenantID := "ten_r6_overlap_receipt_nil"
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
			enteredA = make(chan struct{})
			enteredB = make(chan struct{})
			p2Calls  atomic.Int32
		)
		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffRiskAssessor: &fakeRiskAssessor{
				fn: func(ctx context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
					switch p2Calls.Add(1) {
					case 1:
						close(enteredA)
					case 2:
						close(enteredB)
					}
					<-ctx.Done()
					return HandoffRiskDecision{}, ctx.Err()
				},
			},
			Now: func() time.Time { return now },
		})

		wire, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Overlapping cancel receipt test",
			RequireOwnerApproval:  boolPtr(true),
		})
		if err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		ctxA, cancelA := context.WithCancel(context.Background())
		defer cancelA()
		ctxB, cancelB := context.WithCancel(context.Background())
		defer cancelB()

		doneA := make(chan error, 1)
		go func() {
			_, tErr := svc.TriggerHandoff(ctxA, HandoffTriggerEvent{
				TenantID:      tenantID,
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: "evt-overlap-a",
			})
			doneA <- tErr
		}()
		<-enteredA

		// Event B queues while Event A is paused in Phase 2.
		doneB := make(chan error, 1)
		go func() {
			_, tErr := svc.TriggerHandoff(ctxB, HandoffTriggerEvent{
				TenantID:      tenantID,
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: "evt-overlap-b",
			})
			doneB <- tErr
		}()
		<-enteredB

		// Cancel A first and wait for A's rollback to complete, then cancel B.
		cancelA()
		if errA := <-doneA; !errors.Is(errA, context.Canceled) {
			t.Fatalf("event A err = %v, want context.Canceled", errA)
		}
		cancelB()
		if errB := <-doneB; !errors.Is(errB, context.Canceled) {
			t.Fatalf("event B err = %v, want context.Canceled", errB)
		}

		wires, err := svc.ListHandoffWires(context.Background(), scope)
		if err != nil || len(wires) != 1 {
			t.Fatalf("ListHandoffWires = (%+v, %v), want 1 wire", wires, err)
		}
		if wires[0].LastRunReceipt != nil {
			t.Fatalf("expected LastRunReceipt == nil after cancelling A then B, got stale %+v", wires[0].LastRunReceipt)
		}
		if len(wires[0].PendingRuns) != 0 {
			t.Fatalf("expected 0 pending runs, got %+v", wires[0].PendingRuns)
		}

		if err := svc.store.withWireLock(tenantID, func() error {
			st, rErr := svc.store.readHandoffStateUnlocked(tenantID)
			if rErr != nil {
				return rErr
			}
			idx := findWireIndexByID(st.Wires, wire.Wire.WireID)
			if idx < 0 || len(st.Wires[idx].Runs) != 0 {
				t.Fatalf("expected 0 persisted runs on disk, got %+v", st.Wires[idx].Runs)
			}
			return nil
		}); err != nil {
			t.Fatalf("inspect persisted runs: %v", err)
		}
	})

	t.Run("cancel_a_then_b_preserves_prior_terminal_receipt", func(t *testing.T) {
		var (
			clockMu sync.Mutex
			now     = time.Date(2026, 12, 27, 16, 15, 0, 0, time.UTC)
		)
		getNow := func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return now
		}

		tenantID := "ten_r6_overlap_receipt_prior"
		scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}

		reader := newWindowedAuthorizerReader()
		reader.setRaw(tenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-src", Name: "Source", UpdatedAt: getNow()},
				{ID: "room-dst", Name: "Target", UpdatedAt: getNow()},
			},
		})
		reader.setAuthorized(scope, RoomNodeID("room-src"), true)
		reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

		var (
			enteredA = make(chan struct{})
			enteredB = make(chan struct{})
			p2Calls  atomic.Int32
		)
		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				return HandoffDispatchReceipt{MessageID: "msg_prior_x", TargetRoomID: ev.Target.ID}, nil
			},
			HandoffRiskAssessor: &fakeRiskAssessor{
				fn: func(ctx context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
					switch p2Calls.Add(1) {
					case 1:
						return HandoffRiskDecision{}, nil
					case 2:
						close(enteredA)
					case 3:
						close(enteredB)
					}
					<-ctx.Done()
					return HandoffRiskDecision{}, ctx.Err()
				},
			},
			Now: getNow,
		})

		if _, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Prior terminal receipt test",
			RequireOwnerApproval:  boolPtr(false),
		}); err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		priorRecs, err := svc.TriggerHandoff(context.Background(), HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-prior-dispatched",
		})
		if err != nil || len(priorRecs) != 1 || priorRecs[0].Status != HandoffRunStatusDispatched {
			t.Fatalf("prior trigger = (%+v, %v), want 1 dispatched", priorRecs, err)
		}

		ctxA, cancelA := context.WithCancel(context.Background())
		defer cancelA()
		ctxB, cancelB := context.WithCancel(context.Background())
		defer cancelB()

		doneA := make(chan error, 1)
		go func() {
			_, tErr := svc.TriggerHandoff(ctxA, HandoffTriggerEvent{
				TenantID:      tenantID,
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: "evt-overlap-after-x-a",
			})
			doneA <- tErr
		}()
		<-enteredA

		doneB := make(chan error, 1)
		go func() {
			_, tErr := svc.TriggerHandoff(ctxB, HandoffTriggerEvent{
				TenantID:      tenantID,
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: "evt-overlap-after-x-b",
			})
			doneB <- tErr
		}()
		<-enteredB

		cancelA()
		if errA := <-doneA; !errors.Is(errA, context.Canceled) {
			t.Fatalf("event A err = %v, want context.Canceled", errA)
		}
		cancelB()
		if errB := <-doneB; !errors.Is(errB, context.Canceled) {
			t.Fatalf("event B err = %v, want context.Canceled", errB)
		}

		wires, err := svc.ListHandoffWires(context.Background(), scope)
		if err != nil || len(wires) != 1 {
			t.Fatalf("ListHandoffWires = (%+v, %v), want 1 wire", wires, err)
		}
		if wires[0].LastRunReceipt == nil ||
			wires[0].LastRunReceipt.OperationID != priorRecs[0].OperationID ||
			wires[0].LastRunReceipt.Status != HandoffRunStatusDispatched {
			t.Fatalf("expected LastRunReceipt restored to prior dispatched %s, got %+v", priorRecs[0].OperationID, wires[0].LastRunReceipt)
		}
		if len(wires[0].PendingRuns) != 0 {
			t.Fatalf("expected 0 pending runs, got %+v", wires[0].PendingRuns)
		}
	})
}
