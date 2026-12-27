package opscanvas

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"testing"
	"time"
)

func TestHandoffWireActiveLineageHopCapBypassRegression(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 27, 11, 0, 0, 0, time.UTC)

	setup7AccountChain := func(t *testing.T, tenantID string) (*Service, *atomic.Int32) {
		t.Helper()
		reader := newFakeReader()
		rooms := make([]RoomRecord, 9)
		for i := 0; i < 8; i++ {
			rooms[i] = RoomRecord{ID: fmt.Sprintf("r%d", i), Name: fmt.Sprintf("Room %d", i), UpdatedAt: now}
		}
		rooms[8] = RoomRecord{ID: "rX", Name: "Attacker Source", UpdatedAt: now}
		reader.setRaw(tenantID, RawState{Rooms: rooms})

		var dispatches atomic.Int32
		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				n := dispatches.Add(1)
				return HandoffDispatchReceipt{
					MessageID:    fmt.Sprintf("msg_%d", n),
					TargetRoomID: ev.Target.ID,
				}, nil
			},
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})

		for i := 0; i < 7; i++ {
			scope := Scope{
				AccountID:    fmt.Sprintf("acc_%d", i+1),
				TenantID:     tenantID,
				HumanActorID: fmt.Sprintf("human_%d", i+1),
			}
			if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: fmt.Sprintf("r%d", i)},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: fmt.Sprintf("r%d", i+1)},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: fmt.Sprintf("Hop %d", i+1),
				RequireOwnerApproval:  boolPtr(false),
				MaxHops:               intPtr(MaxHandoffHops),
			}); err != nil {
				t.Fatalf("create chain wire %d: %v", i+1, err)
			}
		}

		// Run hops 1..5 cleanly so r5 holds a hop-5 lineage marker.
		for i := 0; i < MaxHandoffHops; i++ {
			recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      tenantID,
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: fmt.Sprintf("r%d", i)},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: fmt.Sprintf("chain-hop-%d", i+1),
			})
			if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusDispatched || recs[0].HopCount != i+1 {
				t.Fatalf("hop %d = (%+v, %v), want dispatched hopCount=%d", i+1, recs, err, i+1)
			}
		}
		return svc, &dispatches
	}

	t.Run("vector_a_blocked_max_hops_does_not_consume_lineage_for_retry_bypass", func(t *testing.T) {
		tenantID := "ten_bypass_vec_a"
		svc, dispatches := setup7AccountChain(t, tenantID)

		// First attempt at r5 -> blocked_max_hops (hop 6).
		first, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r5"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "vec-a-r5-attempt-1",
		})
		if err != nil || len(first) != 1 || first[0].Status != HandoffRunStatusBlockedMaxHops || first[0].HopCount != 6 {
			t.Fatalf("first r5 trigger = (%+v, %v), want blocked_max_hops hop 6", first, err)
		}

		// Vector A: subsequent event at r5 MUST STILL be blocked_max_hops (NEVER reset to hop 1 -> r6 -> r7!).
		second, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r5"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "vec-a-r5-attempt-2",
		})
		if err != nil || len(second) != 1 || second[0].Status != HandoffRunStatusBlockedMaxHops || second[0].HopCount != 6 {
			t.Fatalf("Vector A bypass: second r5 trigger = (%+v, %v), want blocked_max_hops hop 6", second, err)
		}
		if dispatches.Load() != MaxHandoffHops {
			t.Fatalf("Vector A total dispatches = %d, want strictly %d", dispatches.Load(), MaxHandoffHops)
		}
	})

	t.Run("vector_a_blocked_cycle_does_not_consume_lineage_for_retry_bypass", func(t *testing.T) {
		tenantID := "ten_bypass_vec_a_cyc"
		reader := newFakeReader()
		reader.setRaw(tenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "r0", Name: "R0", UpdatedAt: now},
				{ID: "r1", Name: "R1", UpdatedAt: now},
				{ID: "r2", Name: "R2", UpdatedAt: now},
			},
		})
		var dispatches atomic.Int32
		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatches.Add(1)
				return HandoffDispatchReceipt{TargetRoomID: ev.Target.ID}, nil
			},
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})

		s1 := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "h1"}
		s2 := Scope{AccountID: "acc_2", TenantID: tenantID, HumanActorID: "h2"}
		s3 := Scope{AccountID: "acc_3", TenantID: tenantID, HumanActorID: "h3"}
		if _, err := svc.CreateHandoffWire(ctx, s1, CreateHandoffWireInput{
			Source:  HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r0"},
			Target:  HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r1"},
			Trigger: HandoffTriggerOnComplete, HandoffPromptTemplate: "Hop 1", RequireOwnerApproval: boolPtr(false),
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.CreateHandoffWire(ctx, s2, CreateHandoffWireInput{
			Source:  HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r1"},
			Target:  HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r2"},
			Trigger: HandoffTriggerOnComplete, HandoffPromptTemplate: "Hop 2", RequireOwnerApproval: boolPtr(false),
		}); err != nil {
			t.Fatal(err)
		}
		w3, err := svc.CreateHandoffWire(ctx, s3, CreateHandoffWireInput{
			Source:  HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r2"},
			Target:  HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r0"},
			Trigger: HandoffTriggerOnComplete, HandoffPromptTemplate: "Close", RequireOwnerApproval: boolPtr(false), Enabled: boolPtr(false),
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := svc.store.withWireLock(tenantID, func() error {
			st, rErr := svc.store.readHandoffStateUnlocked(tenantID)
			if rErr != nil {
				return rErr
			}
			for i := range st.Wires {
				if st.Wires[i].WireID == w3.Wire.WireID {
					st.Wires[i].Enabled = true
				}
			}
			return svc.store.writeHandoffStateUnlocked(tenantID, st)
		}); err != nil {
			t.Fatal(err)
		}

		for i, src := range []string{"r0", "r1"} {
			if recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID: tenantID, Source: HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: src},
				Trigger: HandoffTriggerOnComplete, SourceEventID: fmt.Sprintf("cyc-setup-%d", i),
			}); err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusDispatched {
				t.Fatalf("setup hop %d = (%+v, %v)", i+1, recs, err)
			}
		}

		for attempt := 1; attempt <= 2; attempt++ {
			recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      tenantID,
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r2"},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: fmt.Sprintf("cyc-attempt-%d", attempt),
			})
			if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusBlockedCycle {
				t.Fatalf("cycle attempt %d = (%+v, %v), want blocked_cycle", attempt, recs, err)
			}
		}
		if dispatches.Load() != 2 {
			t.Fatalf("blocked_cycle retry dispatched %d total times, want strictly 2", dispatches.Load())
		}
	})

	t.Run("vector_b_fresh_hop1_dispatch_cannot_downgrade_or_evict_hop5_marker", func(t *testing.T) {
		tenantID := "ten_bypass_vec_b"
		svc, dispatches := setup7AccountChain(t, tenantID)

		// Add attacker wire rX -> r5 (MaxHops=5) under a separate account.
		attackerScope := Scope{AccountID: "acc_x", TenantID: tenantID, HumanActorID: "human_x"}
		if _, err := svc.CreateHandoffWire(ctx, attackerScope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rX"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r5"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Fresh hop-1 into r5",
			RequireOwnerApproval:  boolPtr(false),
			MaxHops:               intPtr(MaxHandoffHops),
		}); err != nil {
			t.Fatalf("create attacker wire rX->r5: %v", err)
		}

		// Fire fresh hop-1 dispatches rX -> r5 repeatedly (exceeding MaxActiveLineagePerNode)
		// to verify neither overwriting nor bounded pruning can evict the hop-5 marker on r5.
		for i := 0; i < MaxActiveLineagePerNode+8; i++ {
			recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      tenantID,
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rX"},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: fmt.Sprintf("vec-b-flood-%d", i),
			})
			if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusDispatched || recs[0].HopCount != 1 {
				t.Fatalf("rX->r5 flood %d = (%+v, %v), want dispatched hop 1", i, recs, err)
			}
		}

		dispatchesBeforeR5 := dispatches.Load()

		// Now trigger r5 -> r6: MUST STILL see hop-5 marker and halt with blocked_max_hops!
		blocked, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r5"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "vec-b-r5-after-hop1-overwrite",
		})
		if err != nil || len(blocked) != 1 || blocked[0].Status != HandoffRunStatusBlockedMaxHops || blocked[0].HopCount != 6 {
			t.Fatalf("Vector B bypass: r5 trigger after rX->r5 hop-1 = (%+v, %v), want blocked_max_hops hop 6", blocked, err)
		}
		if dispatches.Load() != dispatchesBeforeR5 {
			t.Fatalf("Vector B bypass dispatched r5->r6: before=%d after=%d", dispatchesBeforeR5, dispatches.Load())
		}
	})
}

func TestHandoffWireDeleteRevokedEndpointActivityOracle(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 27, 11, 30, 0, 0, time.UTC)

	for _, revokeCase := range []struct {
		name         string
		revokeSource bool
		revokeTarget bool
		wantCountHit int32
		wantUntouch  int
		wantReceipt  bool
	}{
		{name: "revoked_target_no_oracle", revokeTarget: true, wantCountHit: 0, wantUntouch: 0, wantReceipt: false},
		{name: "revoked_source_no_oracle", revokeSource: true, wantCountHit: 0, wantUntouch: 0, wantReceipt: false},
		{name: "authorized_reports_live_count", wantCountHit: 1, wantUntouch: 1, wantReceipt: true},
	} {
		t.Run(revokeCase.name, func(t *testing.T) {
			scope := Scope{AccountID: "acc_1", TenantID: "ten_del_oracle_" + revokeCase.name, HumanActorID: "human_1"}
			reader := newWindowedAuthorizerReader()
			reader.liveCount = 1
			reader.setRaw(scope.TenantID, RawState{
				Rooms: []RoomRecord{
					{ID: "room-src", Name: "Source", UpdatedAt: now},
					{ID: "room-dst", Name: "Target", ActiveRunCount: 1, UpdatedAt: now},
				},
			})
			reader.setAuthorized(scope, RoomNodeID("room-src"), true)
			reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

			svc := New(Config{
				Reader:   reader,
				DataRoot: t.TempDir(),
				HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
					return HandoffDispatchReceipt{MessageID: "msg_del_1", TargetRoomID: ev.Target.ID}, nil
				},
				HandoffRiskAssessor: &fakeRiskAssessor{},
				Now:                 func() time.Time { return now },
			})

			created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "Trigger target",
				RequireOwnerApproval:  boolPtr(false),
			})
			if err != nil {
				t.Fatalf("CreateHandoffWire: %v", err)
			}
			// Dispatch once so dispatchedCount=1 and LastRunReceipt is non-nil.
			if recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      scope.TenantID,
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: "evt-del-oracle-1",
			}); err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusDispatched {
				t.Fatalf("TriggerHandoff = (%+v, %v)", recs, err)
			}

			if revokeCase.revokeSource {
				reader.setAuthorized(scope, RoomNodeID("room-src"), false)
			}
			if revokeCase.revokeTarget {
				reader.setAuthorized(scope, RoomNodeID("room-dst"), false)
			}

			delRes, err := svc.DeleteHandoffWire(ctx, scope, created.Wire.WireID)
			if err != nil {
				t.Fatalf("DeleteHandoffWire: %v", err)
			}
			if !delRes.Deleted {
				t.Fatalf("expected Deleted=true, got %+v", delRes)
			}
			if got := reader.liveCountHit.Load(); got != revokeCase.wantCountHit {
				t.Fatalf("CountLiveRunningOnTarget calls = %d, want %d", got, revokeCase.wantCountHit)
			}
			if delRes.UntouchedRunningDownstreamCount != revokeCase.wantUntouch {
				t.Fatalf("UntouchedRunningDownstreamCount = %d, want %d", delRes.UntouchedRunningDownstreamCount, revokeCase.wantUntouch)
			}
			if revokeCase.wantReceipt {
				if delRes.LastRunReceipt == nil || delRes.LastRunReceipt.Status != HandoffRunStatusCancelled {
					t.Fatalf("expected cancelled LastRunReceipt, got %+v", delRes.LastRunReceipt)
				}
			} else {
				if delRes.LastRunReceipt != nil {
					t.Fatalf("revoked DeleteHandoffWire leaked LastRunReceipt: %+v", delRes.LastRunReceipt)
				}
				// Verify persisted tombstone also omits LastRunReceipt.
				if err := svc.store.withWireLock(scope.TenantID, func() error {
					st, rErr := svc.store.readHandoffStateUnlocked(scope.TenantID)
					if rErr != nil {
						return rErr
					}
					if len(st.DeletedTombstones) != 1 || st.DeletedTombstones[0].LastRunReceipt != nil {
						t.Fatalf("tombstone leaked LastRunReceipt: %+v", st.DeletedTombstones)
					}
					return nil
				}); err != nil {
					t.Fatalf("inspect tombstone: %v", err)
				}
			}
		})
	}
}

func TestHandoffWireRejectRunVisibilityAlignment(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)

	t.Run("revoked_source_or_target_fails_closed_without_leaking_wire_or_receipt", func(t *testing.T) {
		for _, revokeWhich := range []string{"source", "target"} {
			t.Run("revoke_"+revokeWhich, func(t *testing.T) {
				scope := Scope{AccountID: "acc_1", TenantID: "ten_rej_vis_" + revokeWhich, HumanActorID: "human_1"}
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

				created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
					Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
					Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
					Trigger:               HandoffTriggerOnComplete,
					HandoffPromptTemplate: "Sensitive prompt",
					RequireOwnerApproval:  boolPtr(true),
				})
				if err != nil {
					t.Fatalf("CreateHandoffWire: %v", err)
				}
				recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
					TenantID:      scope.TenantID,
					Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
					Trigger:       HandoffTriggerOnComplete,
					SourceEventID: "evt-rej-vis",
				})
				if err != nil || len(recs) != 1 {
					t.Fatalf("TriggerHandoff = (%+v, %v)", recs, err)
				}

				if revokeWhich == "source" {
					reader.setAuthorized(scope, RoomNodeID("room-src"), false)
				} else {
					reader.setAuthorized(scope, RoomNodeID("room-dst"), false)
				}

				res, rejErr := svc.RejectHandoffWireRun(ctx, scope, created.Wire.WireID, recs[0].OperationID, "nope")
				if !errors.Is(rejErr, ErrWakeUnauthorized) {
					t.Fatalf("RejectHandoffWireRun err = %v, want ErrWakeUnauthorized", rejErr)
				}
				if res.Wire.WireID != "" || res.Receipt.OperationID != "" {
					t.Fatalf("RejectHandoffWireRun leaked result on error: %+v", res)
				}

				// Unknown operationId on revoked wire must also return ErrWakeUnauthorized
				// instead of leaking run existence via ErrHandoffRunNotFound.
				_, probeErr := svc.RejectHandoffWireRun(ctx, scope, created.Wire.WireID, "hwop_nonexistent", "probe")
				if !errors.Is(probeErr, ErrWakeUnauthorized) {
					t.Fatalf("RejectHandoffWireRun unknown op on revoked wire err = %v, want ErrWakeUnauthorized", probeErr)
				}
			})
		}
	})

	t.Run("missing_verifier_and_loader_error_fail_closed", func(t *testing.T) {
		store := newSidecarStore(t.TempDir())
		engine := newHandoffWireEngine(store, nil, &fakeRiskAssessor{}, nil, nil, nil, nil)
		scope := Scope{AccountID: "acc_1", TenantID: "ten_rej_nover", HumanActorID: "human_1"}
		if _, err := engine.RejectRun(ctx, scope, "hwire_1", "hwop_1", "reason"); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("RejectRun without verifier err = %v, want ErrUnavailable", err)
		}
		if _, err := engine.Delete(ctx, scope, "hwire_1", nil); !errors.Is(err, ErrUnavailable) {
			t.Fatalf("Delete without verifier err = %v, want ErrUnavailable", err)
		}
	})
}
