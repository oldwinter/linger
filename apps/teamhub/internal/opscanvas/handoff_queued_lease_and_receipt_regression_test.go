package opscanvas

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestHandoffWireAbandonedQueuedRunRecovery(t *testing.T) {
	t.Run("same_engine_and_cross_engine_recover_after_cleanup_timeout_behind_wire_b", func(t *testing.T) {
		for _, tc := range []struct {
			name            string
			crossEngine     bool
			requireApproval bool
		}{
			{name: "same_engine_auto_dispatch", crossEngine: false, requireApproval: false},
			{name: "same_engine_awaiting_approval", crossEngine: false, requireApproval: true},
			{name: "cross_engine_auto_dispatch", crossEngine: true, requireApproval: false},
			{name: "cross_engine_awaiting_approval", crossEngine: true, requireApproval: true},
		} {
			t.Run(tc.name, func(t *testing.T) {
				const (
					leaseTTL = 80 * time.Millisecond
					holdDur  = 160 * time.Millisecond
				)
				tenantID := "ten_r6_abandoned_" + tc.name
				scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}
				dataRoot := t.TempDir()

				reader := newWindowedAuthorizerReader()
				now := time.Now().UTC()
				reader.setRaw(tenantID, RawState{
					Rooms: []RoomRecord{
						{ID: "room-a-src", Name: "Room A Src", UpdatedAt: now},
						{ID: "room-a-dst", Name: "Room A Dst", UpdatedAt: now},
						{ID: "room-b-src", Name: "Room B Src", UpdatedAt: now},
						{ID: "room-b-dst", Name: "Room B Dst", UpdatedAt: now},
					},
				})
				for _, rid := range []string{"room-a-src", "room-a-dst", "room-b-src", "room-b-dst"} {
					reader.setAuthorized(scope, RoomNodeID(rid), true)
				}

				var (
					dispatchesA atomic.Int32
					dispatchesB atomic.Int32
					enteredP2A  = make(chan struct{})
					wireBLocked = make(chan struct{})
					cancelEvent context.CancelFunc
					p2CallsA    atomic.Int32
				)

				assessor1 := &fakeRiskAssessor{
					fn: func(ctx context.Context, req HandoffRiskRequest) (HandoffRiskDecision, error) {
						if req.Wire.Source.ID == "room-a-src" && p2CallsA.Add(1) == 1 {
							close(enteredP2A)
							<-wireBLocked
							if cancelEvent != nil {
								cancelEvent()
							}
							return HandoffRiskDecision{}, ctx.Err()
						}
						return HandoffRiskDecision{}, nil
					},
				}

				dispatchCB := func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
					if ev.Source.ID == "room-b-src" {
						dispatchesB.Add(1)
						close(wireBLocked)
						time.Sleep(holdDur)
						return HandoffDispatchReceipt{MessageID: "msg_b_1", TargetRoomID: ev.Target.ID}, nil
					}
					dispatchesA.Add(1)
					return HandoffDispatchReceipt{MessageID: "msg_a_1", TargetRoomID: ev.Target.ID}, nil
				}

				svc1 := New(Config{
					Reader:                  reader,
					DataRoot:                dataRoot,
					HandoffDispatchCallback: dispatchCB,
					HandoffRiskAssessor:     assessor1,
				})
				svc1.handoff.queuedRunLeaseTimeout = leaseTTL

				wireA, err := svc1.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
					Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a-src"},
					Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a-dst"},
					Trigger:               HandoffTriggerOnComplete,
					HandoffPromptTemplate: "Wire A handoff",
					RequireOwnerApproval:  boolPtr(tc.requireApproval),
				})
				if err != nil {
					t.Fatalf("create wireA: %v", err)
				}
				if _, err := svc1.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
					Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-b-src"},
					Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-b-dst"},
					Trigger:               HandoffTriggerOnComplete,
					HandoffPromptTemplate: "Wire B slow dispatch",
					RequireOwnerApproval:  boolPtr(false),
				}); err != nil {
					t.Fatalf("create wireB: %v", err)
				}

				eventA := HandoffTriggerEvent{
					TenantID:      tenantID,
					Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a-src"},
					Trigger:       HandoffTriggerOnComplete,
					SourceEventID: "evt-a-stranded",
				}
				eventB := HandoffTriggerEvent{
					TenantID:      tenantID,
					Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-b-src"},
					Trigger:       HandoffTriggerOnComplete,
					SourceEventID: "evt-b-blocker",
				}

				ctxA, cancelA := context.WithCancel(context.Background())
				cancelEvent = cancelA
				defer cancelA()

				type trigRes struct {
					recs []HandoffRunReceipt
					err  error
				}
				doneA := make(chan trigRes, 1)
				go func() {
					recs, tErr := svc1.TriggerHandoff(ctxA, eventA)
					doneA <- trigRes{recs: recs, err: tErr}
				}()

				select {
				case <-enteredP2A:
				case <-time.After(2 * time.Second):
					t.Fatalf("timed out waiting for event A to enter Phase 2")
				}

				// Wire B now acquires the tenant lock in Phase 3 and holds it
				// for holdDur > leaseTTL while event A cancels and its detached
				// cleanup times out waiting for the lock.
				doneB := make(chan trigRes, 1)
				go func() {
					recs, tErr := svc1.TriggerHandoff(context.Background(), eventB)
					doneB <- trigRes{recs: recs, err: tErr}
				}()

				resA := <-doneA
				if !errors.Is(resA.err, context.Canceled) {
					t.Fatalf("event A err = %v, want context.Canceled", resA.err)
				}
				if !errors.Is(resA.err, context.DeadlineExceeded) {
					t.Fatalf("event A err = %v, want detached cleanup context.DeadlineExceeded", resA.err)
				}
				if len(resA.recs) != 0 || dispatchesA.Load() != 0 {
					t.Fatalf("event A expected 0 receipts and 0 dispatches, got (%+v, dispatches=%d)", resA.recs, dispatchesA.Load())
				}

				resB := <-doneB
				if resB.err != nil || len(resB.recs) != 1 || resB.recs[0].Status != HandoffRunStatusDispatched {
					t.Fatalf("event B = (%+v, %v), want 1 dispatched", resB.recs, resB.err)
				}

				// Verify event A's queued run really was stranded on disk after
				// detached cleanup timed out.
				if err := svc1.store.withWireLock(tenantID, func() error {
					st, rErr := svc1.store.readHandoffStateUnlocked(tenantID)
					if rErr != nil {
						return rErr
					}
					idx := findWireIndexByID(st.Wires, wireA.Wire.WireID)
					if idx < 0 || len(st.Wires[idx].Runs) != 1 || st.Wires[idx].Runs[0].Status != HandoffRunStatusQueued {
						t.Fatalf("expected 1 stranded queued run on wireA before retry, got %+v", st.Wires[idx].Runs)
					}
					if st.Wires[idx].Runs[0].QueuedLeaseExpiresAt == nil {
						t.Fatalf("expected QueuedLeaseExpiresAt persisted on queued run")
					}
					return nil
				}); err != nil {
					t.Fatalf("inspect stranded queued run: %v", err)
				}

				retrySvc := svc1
				if tc.crossEngine {
					// Fresh engine sharing the same sidecar store (empty in-process
					// active/abandoned maps) proves cross-process persisted lease recovery.
					retrySvc = New(Config{
						Reader:                  reader,
						DataRoot:                dataRoot,
						HandoffDispatchCallback: dispatchCB,
						HandoffRiskAssessor:     &fakeRiskAssessor{},
					})
					retrySvc.handoff.queuedRunLeaseTimeout = leaseTTL
				}

				// First immediate fresh retry of event A MUST reclaim the stranded
				// queued run and succeed once (NEVER 0 receipts).
				retry1, err1 := retrySvc.TriggerHandoff(context.Background(), eventA)
				if err1 != nil {
					t.Fatalf("retry1 TriggerHandoff err = %v", err1)
				}
				if len(retry1) != 1 {
					t.Fatalf("retry1 returned %d receipts (%+v), want 1", len(retry1), retry1)
				}
				if tc.requireApproval {
					if retry1[0].Status != HandoffRunStatusAwaitingApproval {
						t.Fatalf("retry1 status = %s, want awaiting_approval", retry1[0].Status)
					}
					if dispatchesA.Load() != 0 {
						t.Fatalf("expected 0 dispatches while awaiting approval, got %d", dispatchesA.Load())
					}
				} else {
					if retry1[0].Status != HandoffRunStatusDispatched {
						t.Fatalf("retry1 status = %s, want dispatched", retry1[0].Status)
					}
					if dispatchesA.Load() != 1 {
						t.Fatalf("expected exactly 1 dispatch for wireA, got %d", dispatchesA.Load())
					}
				}

				// Second fresh retry MUST hit idempotency and produce 0 duplicate dispatches.
				retry2, err2 := retrySvc.TriggerHandoff(context.Background(), eventA)
				if err2 != nil {
					t.Fatalf("retry2 TriggerHandoff err = %v", err2)
				}
				if len(retry2) != 0 {
					t.Fatalf("retry2 expected 0 receipts (idempotent), got %+v", retry2)
				}
				wantDispatchesA := int32(1)
				if tc.requireApproval {
					wantDispatchesA = 0
				}
				if got := dispatchesA.Load(); got != wantDispatchesA {
					t.Fatalf("wireA dispatch count = %d, want %d", got, wantDispatchesA)
				}
			})
		}
	})

	t.Run("same_engine_abandoned_set_recovers_immediately_before_lease_expiry", func(t *testing.T) {
		fixedNow := time.Date(2026, 12, 27, 15, 0, 0, 0, time.UTC)
		tenantID := "ten_r6_instant_abandoned"
		scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}
		reader := newWindowedAuthorizerReader()
		reader.setRaw(tenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-src", Name: "Source", UpdatedAt: fixedNow},
				{ID: "room-dst", Name: "Target", UpdatedAt: fixedNow},
			},
		})
		reader.setAuthorized(scope, RoomNodeID("room-src"), true)
		reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

		var (
			dispatches  atomic.Int32
			enteredP2   = make(chan struct{})
			lockHeld    = make(chan struct{})
			releaseLock = make(chan struct{})
			cancelFirst context.CancelFunc
			p2Calls     atomic.Int32
		)
		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatches.Add(1)
				return HandoffDispatchReceipt{MessageID: "msg_instant", TargetRoomID: ev.Target.ID}, nil
			},
			HandoffRiskAssessor: &fakeRiskAssessor{
				fn: func(ctx context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
					if p2Calls.Add(1) == 1 {
						close(enteredP2)
						<-lockHeld
						cancelFirst()
						return HandoffRiskDecision{}, ctx.Err()
					}
					return HandoffRiskDecision{}, nil
				},
			},
			// Frozen clock guarantees persisted QueuedLeaseExpiresAt (fixedNow+60ms)
			// has NOT expired; recovery MUST come from abandonedQueuedRuns.
			Now: func() time.Time { return fixedNow },
		})
		svc.handoff.queuedRunLeaseTimeout = 60 * time.Millisecond

		if _, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Instant abandoned recovery",
			RequireOwnerApproval:  boolPtr(false),
		}); err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		ctx1, cancel1 := context.WithCancel(context.Background())
		cancelFirst = cancel1
		defer cancel1()

		ev := HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-instant-abandoned",
		}
		done1 := make(chan error, 1)
		go func() {
			_, tErr := svc.TriggerHandoff(ctx1, ev)
			done1 <- tErr
		}()

		<-enteredP2
		lockDone := make(chan error, 1)
		go func() {
			lockDone <- svc.store.withWireLock(tenantID, func() error {
				close(lockHeld)
				<-releaseLock
				return nil
			})
		}()

		// Wait until detached cleanup times out while lock is still held.
		err1 := <-done1
		if !errors.Is(err1, context.Canceled) || !errors.Is(err1, context.DeadlineExceeded) {
			t.Fatalf("first trigger err = %v, want Canceled+DeadlineExceeded", err1)
		}
		close(releaseLock)
		if lockErr := <-lockDone; lockErr != nil {
			t.Fatalf("lock holder err: %v", lockErr)
		}

		// Retry immediately at the exact same frozen timestamp -> MUST reclaim via
		// abandonedQueuedRuns and dispatch once!
		recs2, err2 := svc.TriggerHandoff(context.Background(), ev)
		if err2 != nil || len(recs2) != 1 || recs2[0].Status != HandoffRunStatusDispatched {
			t.Fatalf("retry with frozen clock = (%+v, %v), want 1 dispatched", recs2, err2)
		}
		if dispatches.Load() != 1 {
			t.Fatalf("dispatches = %d, want 1", dispatches.Load())
		}
	})

	t.Run("legacy_queued_run_fallback_and_non_queued_statuses_never_reclaimed", func(t *testing.T) {
		var (
			clockMu sync.Mutex
			now     = time.Date(2026, 12, 27, 15, 30, 0, 0, time.UTC)
		)
		getNow := func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return now
		}
		advance := func(d time.Duration) {
			clockMu.Lock()
			now = now.Add(d)
			clockMu.Unlock()
		}

		tenantID := "ten_r6_legacy_fallback"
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

		var dispatches atomic.Int32
		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatches.Add(1)
				return HandoffDispatchReceipt{MessageID: "msg_legacy_ok", TargetRoomID: ev.Target.ID}, nil
			},
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 getNow,
		})
		svc.handoff.queuedRunLeaseTimeout = 5 * time.Second

		wire, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Legacy fallback check",
			RequireOwnerApproval:  boolPtr(false),
		})
		if err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		evLegacy := HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-legacy-queued",
		}
		evAwaiting := HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-non-queued-awaiting",
		}
		evCancelled := HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-non-queued-cancelled",
		}

		// Seed a legacy queued run (nil QueuedLeaseExpiresAt, empty QueuedAttemptID)
		// plus non-queued runs (awaiting_approval and cancelled) that MUST NEVER be reclaimed.
		if err := svc.store.withWireLock(tenantID, func() error {
			st, rErr := svc.store.readHandoffStateUnlocked(tenantID)
			if rErr != nil {
				return rErr
			}
			ts := getNow()
			st.Wires[0].Runs = append(st.Wires[0].Runs,
				persistedHandoffRun{
					OperationID:   deriveTriggerOperationID(wire.Wire.WireID, HandoffTriggerOnComplete, evLegacy.SourceEventID, ""),
					SourceEventID: evLegacy.SourceEventID,
					Status:        HandoffRunStatusQueued,
					ChainID:       "hchain_legacy",
					HopCount:      1,
					CreatedAt:     ts,
					UpdatedAt:     ts,
				},
				persistedHandoffRun{
					OperationID:   deriveTriggerOperationID(wire.Wire.WireID, HandoffTriggerOnComplete, evAwaiting.SourceEventID, ""),
					SourceEventID: evAwaiting.SourceEventID,
					Status:        HandoffRunStatusAwaitingApproval,
					ChainID:       "hchain_awaiting",
					HopCount:      1,
					CreatedAt:     ts,
					UpdatedAt:     ts,
				},
				persistedHandoffRun{
					OperationID:   deriveTriggerOperationID(wire.Wire.WireID, HandoffTriggerOnComplete, evCancelled.SourceEventID, ""),
					SourceEventID: evCancelled.SourceEventID,
					Status:        HandoffRunStatusCancelled,
					ChainID:       "hchain_cancelled",
					HopCount:      1,
					CreatedAt:     ts,
					UpdatedAt:     ts,
				},
			)
			return svc.store.writeHandoffStateUnlocked(tenantID, st)
		}); err != nil {
			t.Fatalf("seed legacy runs: %v", err)
		}

		// Before TTL (t + 4s): legacy queued run is NOT expired -> idempotent no-op.
		advance(4 * time.Second)
		recsEarly, errEarly := svc.TriggerHandoff(context.Background(), evLegacy)
		if errEarly != nil || len(recsEarly) != 0 || dispatches.Load() != 0 {
			t.Fatalf("before TTL expected (0 receipts, 0 dispatches), got (%+v, %v, dispatches=%d)", recsEarly, errEarly, dispatches.Load())
		}

		// At/after TTL (t + 5s): legacy queued run IS reclaimed and dispatches once.
		advance(1 * time.Second)
		recsAfter, errAfter := svc.TriggerHandoff(context.Background(), evLegacy)
		if errAfter != nil || len(recsAfter) != 1 || recsAfter[0].Status != HandoffRunStatusDispatched {
			t.Fatalf("after TTL expected 1 dispatched, got (%+v, %v)", recsAfter, errAfter)
		}
		if dispatches.Load() != 1 {
			t.Fatalf("dispatches = %d, want 1", dispatches.Load())
		}

		// Non-queued statuses MUST NEVER be reclaimed even long after TTL.
		advance(10 * time.Minute)
		for _, ev := range []HandoffTriggerEvent{evAwaiting, evCancelled} {
			recs, tErr := svc.TriggerHandoff(context.Background(), ev)
			if tErr != nil || len(recs) != 0 {
				t.Fatalf("non-queued event %s unexpectedly reclaimed: (%+v, %v)", ev.SourceEventID, recs, tErr)
			}
		}
		if dispatches.Load() != 1 {
			t.Fatalf("non-queued retries caused duplicate dispatches: got %d, want 1", dispatches.Load())
		}
	})

	t.Run("cross_engine_reclaim_preserves_consumed_lineage", func(t *testing.T) {
		const (
			leaseTTL = 70 * time.Millisecond
			holdDur  = 140 * time.Millisecond
		)
		tenantID := "ten_r6_reclaim_lineage"
		scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}
		dataRoot := t.TempDir()
		now := time.Now().UTC()

		reader := newWindowedAuthorizerReader()
		reader.setRaw(tenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-a", Name: "Room A", UpdatedAt: now},
				{ID: "room-b", Name: "Room B", UpdatedAt: now},
			},
		})
		reader.setAuthorized(scope, RoomNodeID("room-a"), true)
		reader.setAuthorized(scope, RoomNodeID("room-b"), true)

		var (
			enteredP2   = make(chan struct{})
			lockHeld    = make(chan struct{})
			releaseLock = make(chan struct{})
			cancelFirst context.CancelFunc
		)

		svc1 := New(Config{
			Reader:   reader,
			DataRoot: dataRoot,
			HandoffRiskAssessor: &fakeRiskAssessor{
				fn: func(ctx context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
					close(enteredP2)
					<-lockHeld
					cancelFirst()
					return HandoffRiskDecision{}, ctx.Err()
				},
			},
		})
		svc1.handoff.queuedRunLeaseTimeout = leaseTTL

		if _, err := svc1.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-b"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Preserve lineage across reclaim",
			RequireOwnerApproval:  boolPtr(true),
		}); err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		// Seed hop-2 lineage message so retry must advance to hop 3.
		if err := svc1.store.withWireLock(tenantID, func() error {
			st, rErr := svc1.store.readHandoffStateUnlocked(tenantID)
			if rErr != nil {
				return rErr
			}
			st.DispatchedMessages = append(st.DispatchedMessages, persistedDispatchedMessage{
				AccountID:      scope.AccountID,
				MessageID:      "msg_hop2_reclaim",
				WireID:         "hwire_upstream",
				ChainID:        "hchain_reclaim",
				HopCount:       2,
				VisitedNodeIDs: []string{RoomNodeID("room-origin"), RoomNodeID("room-a")},
				TargetRoomID:   "room-a",
				CreatedAt:      time.Now().UTC(),
			})
			return svc1.store.writeHandoffStateUnlocked(tenantID, st)
		}); err != nil {
			t.Fatalf("seed lineage: %v", err)
		}

		ev := HandoffTriggerEvent{
			TenantID:             tenantID,
			Source:               HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a"},
			Trigger:              HandoffTriggerOnComplete,
			SourceEventID:        "evt-reclaim-lineage",
			SourceMessageIDs:     []string{"msg_hop2_reclaim"},
			StrictMessageLineage: true,
		}

		ctx1, cancel1 := context.WithCancel(context.Background())
		cancelFirst = cancel1
		defer cancel1()

		done1 := make(chan error, 1)
		go func() {
			_, tErr := svc1.TriggerHandoff(ctx1, ev)
			done1 <- tErr
		}()

		<-enteredP2
		lockDone := make(chan error, 1)
		go func() {
			lockDone <- svc1.store.withWireLock(tenantID, func() error {
				close(lockHeld)
				time.Sleep(holdDur)
				close(releaseLock)
				return nil
			})
		}()

		err1 := <-done1
		if !errors.Is(err1, context.Canceled) || !errors.Is(err1, context.DeadlineExceeded) {
			t.Fatalf("first trigger err = %v, want Canceled+DeadlineExceeded", err1)
		}
		<-releaseLock
		if lockErr := <-lockDone; lockErr != nil {
			t.Fatalf("lock err: %v", lockErr)
		}

		// Second engine reclaims expired queued run and must preserve hop 3 lineage!
		svc2 := New(Config{
			Reader:              reader,
			DataRoot:            dataRoot,
			HandoffRiskAssessor: &fakeRiskAssessor{},
		})
		svc2.handoff.queuedRunLeaseTimeout = leaseTTL

		recs2, err2 := svc2.TriggerHandoff(context.Background(), ev)
		if err2 != nil || len(recs2) != 1 || recs2[0].Status != HandoffRunStatusAwaitingApproval {
			t.Fatalf("cross-engine retry = (%+v, %v), want 1 awaiting_approval", recs2, err2)
		}
		if recs2[0].HopCount != 3 || recs2[0].ChainID != "hchain_reclaim" {
			t.Fatalf("reclaim lost lineage: got hop=%d chain=%q, want hop=3 chain=hchain_reclaim", recs2[0].HopCount, recs2[0].ChainID)
		}
	})
}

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
