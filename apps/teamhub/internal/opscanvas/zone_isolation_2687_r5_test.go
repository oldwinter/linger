package opscanvas

import (
	"bytes"
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

func TestMultiZoneValidationDeterministicPrecedenceAcrossZoneIDOrders(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 27, 18, 0, 0, 0, time.UTC)

	type orderCase struct {
		name  string
		aLess bool
	}
	orders := []orderCase{
		{name: "A_lt_B", aLess: true},
		{name: "B_lt_A", aLess: false},
	}

	setupDualBoundCancelledRun := func(t *testing.T, tenantID string, aLess bool) (*Service, Scope, string, string, string, string, *int) {
		t.Helper()
		reader := &fakeZoneReader{
			raw: map[string]RawState{
				tenantID: {
					Rooms:  []RoomRecord{{ID: "room_out", Name: "Out", UpdatedAt: now}},
					Agents: []AgentRecord{{ActorID: "agent_shared", DisplayName: "Shared Agent", UpdatedAt: now}},
				},
			},
		}
		dispatched := 0
		svc := New(Config{
			Reader:              reader,
			ZoneContextResolver: newFakeZoneContextResolver(),
			DataRoot:            t.TempDir(),
			HandoffRiskAssessor: &safeTestRiskAssessor{},
			HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatched++
				return HandoffDispatchReceipt{MessageID: "msg_" + ev.OperationID}, nil
			},
			Now: func() time.Time { return now },
		})
		scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}

		z1, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
			Title:          "Zone One",
			MemberAgentIDs: []string{"agent_shared"},
		})
		if err != nil {
			t.Fatalf("CreateZone 1: %v", err)
		}
		z2, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
			Title:          "Zone Two",
			MemberAgentIDs: []string{"agent_shared"},
		})
		if err != nil {
			t.Fatalf("CreateZone 2: %v", err)
		}
		lo, hi := z1.Zone.ZoneID, z2.Zone.ZoneID
		if lo > hi {
			lo, hi = hi, lo
		}
		zoneA, zoneB := hi, lo
		if aLess {
			zoneA, zoneB = lo, hi
		}
		if aLess && !(zoneA < zoneB) {
			t.Fatalf("expected zoneA (%s) < zoneB (%s)", zoneA, zoneB)
		}
		if !aLess && !(zoneB < zoneA) {
			t.Fatalf("expected zoneB (%s) < zoneA (%s)", zoneB, zoneA)
		}

		reqTrue := true
		wireRes, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_shared"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_out"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Dual-bound approval wire",
			RequireOwnerApproval:  &reqTrue,
		})
		if err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_shared"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "ev-dual-bound-1",
		})
		if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingApproval {
			t.Fatalf("TriggerHandoff: recs=%+v err=%v", recs, err)
		}
		opID := recs[0].OperationID

		// Pause Zone B to cancel the dual-bound run with reason_code="zone_paused".
		pauseRes, err := svc.PauseZone(ctx, scope, zoneB)
		if err != nil || pauseRes.CancelledPendingHandoffCount != 1 {
			t.Fatalf("PauseZone B (%s): res=%+v err=%v", zoneB, pauseRes, err)
		}
		return svc, scope, zoneA, zoneB, wireRes.Wire.WireID, opID, &dispatched
	}

	assertWireFileUnchanged := func(t *testing.T, svc *Service, tenantID string, fn func()) {
		t.Helper()
		wirePath := svc.store.handoffWiresPath(tenantID)
		before, err := os.ReadFile(wirePath)
		if err != nil {
			t.Fatalf("read wire state before retry: %v", err)
		}
		fn()
		after, err := os.ReadFile(wirePath)
		if err != nil {
			t.Fatalf("read wire state after retry: %v", err)
		}
		if !bytes.Equal(before, after) {
			t.Fatalf("expected rejected ApproveRun retry to leave wire state unchanged")
		}
	}

	t.Run("ActivePauseTakesPrecedenceOverStaleEpochInBothOrders", func(t *testing.T) {
		for _, tc := range orders {
			t.Run(tc.name, func(t *testing.T) {
				tenantID := "ten_r5_p2_" + tc.name
				svc, scope, zoneA, zoneB, wireID, opID, dispatched := setupDualBoundCancelledRun(t, tenantID, tc.aLess)

				// Pause and then resume Zone A while Zone B remains paused so Zone A has a stale PauseEpoch.
				if _, err := svc.PauseZone(ctx, scope, zoneA); err != nil {
					t.Fatalf("PauseZone A: %v", err)
				}
				if _, err := svc.ResumeZone(ctx, scope, zoneA); err != nil {
					t.Fatalf("ResumeZone A: %v", err)
				}

				assertWireFileUnchanged(t, svc, tenantID, func() {
					_, err := svc.ApproveHandoffWireRun(ctx, scope, wireID, opID)
					if !errors.Is(err, ErrZonePaused) || !strings.Contains(err.Error(), zoneB) {
						t.Fatalf("%s: expected ErrZonePaused referencing Zone B (%s), got %v", tc.name, zoneB, err)
					}
				})
				if *dispatched != 0 {
					t.Fatalf("%s: dispatched=%d, want 0", tc.name, *dispatched)
				}

				// Resume Zone B so neither bound zone is actively paused -> deterministic ErrWireCut.
				if _, err := svc.ResumeZone(ctx, scope, zoneB); err != nil {
					t.Fatalf("ResumeZone B: %v", err)
				}
				assertWireFileUnchanged(t, svc, tenantID, func() {
					_, err := svc.ApproveHandoffWireRun(ctx, scope, wireID, opID)
					if !errors.Is(err, ErrWireCut) {
						t.Fatalf("%s: expected ErrWireCut after Zone B resume, got %v", tc.name, err)
					}
				})
				if *dispatched != 0 {
					t.Fatalf("%s: dispatched=%d after resume, want 0", tc.name, *dispatched)
				}
			})
		}
	})

	t.Run("PermanentInvalidationTakesPrecedenceOverActivePauseInBothOrders", func(t *testing.T) {
		for _, mutation := range []string{"DeleteZone", "ArchiveZone"} {
			t.Run(mutation, func(t *testing.T) {
				for _, tc := range orders {
					t.Run(tc.name, func(t *testing.T) {
						tenantID := "ten_r5_p1_" + mutation + "_" + tc.name
						svc, scope, zoneA, _, wireID, opID, dispatched := setupDualBoundCancelledRun(t, tenantID, tc.aLess)

						switch mutation {
						case "DeleteZone":
							if _, err := svc.DeleteZone(ctx, scope, zoneA); err != nil {
								t.Fatalf("DeleteZone A: %v", err)
							}
						case "ArchiveZone":
							if _, err := svc.ArchiveZone(ctx, scope, zoneA); err != nil {
								t.Fatalf("ArchiveZone A: %v", err)
							}
						}

						assertWireFileUnchanged(t, svc, tenantID, func() {
							_, err := svc.ApproveHandoffWireRun(ctx, scope, wireID, opID)
							if !errors.Is(err, ErrWireCut) {
								t.Fatalf("%s/%s: expected ErrWireCut when Zone A is structurally invalidated while Zone B is paused, got %v", mutation, tc.name, err)
							}
						})
						if *dispatched != 0 {
							t.Fatalf("%s/%s: dispatched=%d, want 0", mutation, tc.name, *dispatched)
						}
					})
				}
			})
		}
	})

	t.Run("ActivePauseTakesPrecedenceOverMemberRemovalInBothOrders", func(t *testing.T) {
		for _, tc := range orders {
			t.Run(tc.name, func(t *testing.T) {
				tenantID := "ten_r5_mem_" + tc.name
				svc, scope, zoneA, zoneB, wireID, opID, dispatched := setupDualBoundCancelledRun(t, tenantID, tc.aLess)

				if _, err := svc.RemoveZoneMember(ctx, scope, zoneA, ZoneMemberMutationInput{
					Kind: ZoneMemberKindAgent,
					ID:   "agent_shared",
				}); err != nil {
					t.Fatalf("RemoveZoneMember A: %v", err)
				}

				assertWireFileUnchanged(t, svc, tenantID, func() {
					_, err := svc.ApproveHandoffWireRun(ctx, scope, wireID, opID)
					if !errors.Is(err, ErrZonePaused) || !strings.Contains(err.Error(), zoneB) {
						t.Fatalf("%s: expected ErrZonePaused referencing Zone B (%s) over Zone A member removal, got %v", tc.name, zoneB, err)
					}
				})
				if *dispatched != 0 {
					t.Fatalf("%s: dispatched=%d, want 0", tc.name, *dispatched)
				}
			})
		}
	})
}
