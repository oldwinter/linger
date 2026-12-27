package opscanvas

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLegacyPreUpgradePendingRunsCancelledFailClosed(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 27, 13, 0, 0, 0, time.UTC)

	writeLegacyAwaitingRun := func(t *testing.T, svc *Service, tenantID, accountID, humanID, wireID, opID string, createdAt time.Time) {
		t.Helper()
		rawState := map[string]any{
			"schemaVersion": 1,
			"tenantId":      tenantID,
			"wires": []map[string]any{
				{
					"wireId":                wireID,
					"accountId":             accountID,
					"humanActorId":          humanID,
					"source":                map[string]any{"kind": "agent", "id": "agent_a"},
					"target":                map[string]any{"kind": "room", "id": "room_out"},
					"trigger":               "on_complete",
					"handoffPromptTemplate": "Legacy pending handoff",
					"maxHops":               3,
					"requireOwnerApproval":  true,
					"enabled":               true,
					"createdAt":             createdAt,
					"updatedAt":             createdAt,
					"runs": []map[string]any{
						{
							"operationId":       opID,
							"sourceEventId":     "legacy-ev-1",
							"status":            "awaiting_approval",
							"chainId":           "hchain_legacy_1",
							"hopCount":          1,
							"visitedNodeIds":    []string{"agent:agent_a"},
							"approvalRequestId": "hwapr_legacy_1",
							"reasonCode":        "owner_approval_required",
							"message":           "Awaiting approval",
							"promptRendered":    "Legacy pending handoff",
							"createdAt":         createdAt,
							"updatedAt":         createdAt,
						},
					},
				},
			},
		}
		data, err := json.Marshal(rawState)
		if err != nil {
			t.Fatalf("marshal legacy handoff state: %v", err)
		}
		wirePath := svc.store.handoffWiresPath(tenantID)
		if err := os.MkdirAll(filepath.Dir(wirePath), 0o700); err != nil {
			t.Fatalf("mkdir tenant dir: %v", err)
		}
		if err := os.WriteFile(wirePath, data, 0o600); err != nil {
			t.Fatalf("write legacy handoff wire state: %v", err)
		}
	}

	mutations := []struct {
		name     string
		wantErr  error
		mutate   func(svc *Service, scope Scope, zoneID string) error
		wantCode string
	}{
		{
			name:     "DeleteZone",
			wantErr:  ErrWireCut,
			wantCode: "zone_deleted",
			mutate: func(svc *Service, scope Scope, zoneID string) error {
				_, err := svc.DeleteZone(ctx, scope, zoneID)
				return err
			},
		},
		{
			name:     "ArchiveZone",
			wantErr:  ErrWireCut,
			wantCode: "zone_archived",
			mutate: func(svc *Service, scope Scope, zoneID string) error {
				_, err := svc.ArchiveZone(ctx, scope, zoneID)
				return err
			},
		},
		{
			name:     "RemoveZoneMember",
			wantErr:  ErrWireCut,
			wantCode: "zone_member_removed",
			mutate: func(svc *Service, scope Scope, zoneID string) error {
				_, err := svc.RemoveZoneMember(ctx, scope, zoneID, ZoneMemberMutationInput{Kind: ZoneMemberKindAgent, ID: "agent_a"})
				return err
			},
		},
		{
			name:     "UpdateZone",
			wantErr:  ErrWireCut,
			wantCode: "zone_member_removed",
			mutate: func(svc *Service, scope Scope, zoneID string) error {
				empty := []string{}
				_, err := svc.UpdateZone(ctx, scope, zoneID, UpdateProjectZoneInput{MemberAgentIDs: &empty})
				return err
			},
		},
		{
			name:     "PauseZone",
			wantErr:  ErrZonePaused,
			wantCode: "zone_paused",
			mutate: func(svc *Service, scope Scope, zoneID string) error {
				_, err := svc.PauseZone(ctx, scope, zoneID)
				return err
			},
		},
	}

	for _, tc := range mutations {
		t.Run(tc.name, func(t *testing.T) {
			reader := &fakeZoneReader{
				raw: map[string]RawState{
					"ten_leg": {
						Rooms:  []RoomRecord{{ID: "room_out", Name: "Out", UpdatedAt: now}},
						Agents: []AgentRecord{{ActorID: "agent_a", DisplayName: "Agent A", UpdatedAt: now}},
					},
				},
			}
			dispatched := 0
			svc := New(Config{
				Reader:              reader,
				ZoneContextResolver: newFakeZoneContextResolver(),
				DataRoot:            t.TempDir(),
				HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
					dispatched++
					return HandoffDispatchReceipt{MessageID: "msg_" + ev.OperationID}, nil
				},
				Now: func() time.Time { return now },
			})
			scope := Scope{AccountID: "acc_1", TenantID: "ten_leg", HumanActorID: "human_1"}
			zRes, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
				Title:          "Zone Legacy",
				MemberAgentIDs: []string{"agent_a"},
			})
			if err != nil {
				t.Fatalf("CreateZone: %v", err)
			}
			writeLegacyAwaitingRun(t, svc, "ten_leg", scope.AccountID, scope.HumanActorID, "hw_legacy_1", "op_legacy_1", now)

			if err := tc.mutate(svc, scope, zRes.Zone.ZoneID); err != nil {
				t.Fatalf("%s failed: %v", tc.name, err)
			}
			wires, err := svc.ListHandoffWires(ctx, scope)
			if err != nil || len(wires) != 1 || len(wires[0].PendingRuns) != 0 {
				t.Fatalf("%s left legacy pending runs alive: wires=%+v err=%v", tc.name, wires, err)
			}
			if wires[0].LastRunReceipt == nil || wires[0].LastRunReceipt.ReasonCode != tc.wantCode {
				t.Fatalf("%s unexpected cancel reason: %+v", tc.name, wires[0].LastRunReceipt)
			}
			if _, err := svc.ApproveHandoffWireRun(ctx, scope, "hw_legacy_1", "op_legacy_1"); !errors.Is(err, tc.wantErr) {
				t.Fatalf("%s approve legacy run err=%v, want %v", tc.name, err, tc.wantErr)
			}
			if dispatched != 0 {
				t.Fatalf("%s dispatched legacy run %d times, want 0", tc.name, dispatched)
			}
		})
	}

	t.Run("LegacyRunNeverResurrectsAfterPauseAndResume", func(t *testing.T) {
		for _, mode := range []string{"approve_while_paused", "resume_sweep", "direct_unpause_bypass"} {
			t.Run(mode, func(t *testing.T) {
				clock := now
				reader := &fakeZoneReader{
					raw: map[string]RawState{
						"ten_leg_res": {
							Rooms:  []RoomRecord{{ID: "room_out", Name: "Out", UpdatedAt: now}},
							Agents: []AgentRecord{{ActorID: "agent_a", DisplayName: "Agent A", UpdatedAt: now}},
						},
					},
				}
				dispatched := 0
				svc := New(Config{
					Reader:              reader,
					ZoneContextResolver: newFakeZoneContextResolver(),
					DataRoot:            t.TempDir(),
					HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
						dispatched++
						return HandoffDispatchReceipt{MessageID: "msg_" + ev.OperationID}, nil
					},
					Now: func() time.Time { return clock },
				})
				scope := Scope{AccountID: "acc_1", TenantID: "ten_leg_res", HumanActorID: "human_1"}
				zRes, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
					Title:          "Zone Legacy Pause",
					MemberAgentIDs: []string{"agent_a"},
				})
				if err != nil {
					t.Fatalf("CreateZone: %v", err)
				}
				writeLegacyAwaitingRun(t, svc, "ten_leg_res", scope.AccountID, scope.HumanActorID, "hw_leg_res", "op_leg_res", clock)

				clock = clock.Add(time.Second)
				// Bypass pause sweep to simulate a post-pause sweep failure leaving the legacy run pending.
				if _, err := svc.zones.SetPaused(ctx, scope, zRes.Zone.ZoneID, true); err != nil {
					t.Fatalf("direct SetPaused(true): %v", err)
				}

				switch mode {
				case "approve_while_paused":
					if _, err := svc.ApproveHandoffWireRun(ctx, scope, "hw_leg_res", "op_leg_res"); !errors.Is(err, ErrZonePaused) {
						t.Fatalf("expected ErrZonePaused while paused, got %v", err)
					}
					if _, err := svc.ResumeZone(ctx, scope, zRes.Zone.ZoneID); err != nil {
						t.Fatalf("ResumeZone: %v", err)
					}
				case "resume_sweep":
					if _, err := svc.ResumeZone(ctx, scope, zRes.Zone.ZoneID); err != nil {
						t.Fatalf("ResumeZone: %v", err)
					}
				case "direct_unpause_bypass":
					if _, err := svc.zones.SetPaused(ctx, scope, zRes.Zone.ZoneID, false); err != nil {
						t.Fatalf("direct SetPaused(false): %v", err)
					}
				}

				if _, err := svc.ApproveHandoffWireRun(ctx, scope, "hw_leg_res", "op_leg_res"); !errors.Is(err, ErrWireCut) {
					t.Fatalf("%s: expected ErrWireCut after resume, got %v", mode, err)
				}
				if dispatched != 0 {
					t.Fatalf("%s: legacy run resurrected with dispatched=%d", mode, dispatched)
				}
				wires, err := svc.ListHandoffWires(ctx, scope)
				if err != nil || len(wires[0].PendingRuns) != 0 {
					t.Fatalf("%s: expected 0 pending runs, got %+v err=%v", mode, wires, err)
				}
			})
		}
	})
}

func TestPhase3AttributedRunSurvivesOverlappingZonePause(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 27, 14, 0, 0, 0, time.UTC)

	t.Run("AttributedToActiveZoneBSurvivesOverlappingZoneAPause", func(t *testing.T) {
		reader := &fakeZoneReader{
			raw: map[string]RawState{
				"ten_p3": {
					Rooms:  []RoomRecord{{ID: "room_out", Name: "Out", UpdatedAt: now}},
					Agents: []AgentRecord{{ActorID: "agent_shared", DisplayName: "Shared Agent", UpdatedAt: now}},
				},
			},
		}
		scope := Scope{AccountID: "acc_1", TenantID: "ten_p3", HumanActorID: "human_1"}
		var (
			svc        *Service
			dispatched int
			hookFired  bool
		)
		assessor := &hookRiskAssessor{
			onAssess: func() {
				if hookFired {
					return
				}
				hookFired = true
				zoneA, createErr := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
					Title:          "Overlapping Zone A",
					MemberAgentIDs: []string{"agent_shared"},
				})
				if createErr != nil {
					t.Errorf("Phase 2 CreateZone A: %v", createErr)
					return
				}
				if _, pauseErr := svc.PauseZone(ctx, scope, zoneA.Zone.ZoneID); pauseErr != nil {
					t.Errorf("Phase 2 PauseZone A: %v", pauseErr)
				}
			},
		}
		svc = New(Config{
			Reader:              reader,
			ZoneContextResolver: newFakeZoneContextResolver(),
			DataRoot:            t.TempDir(),
			HandoffRiskAssessor: assessor,
			HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatched++
				return HandoffDispatchReceipt{MessageID: "msg_" + ev.OperationID}, nil
			},
			Now: func() time.Time { return now },
		})

		if _, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
			Title:          "Active Zone B",
			MemberAgentIDs: []string{"agent_shared"},
		}); err != nil {
			t.Fatalf("CreateZone B: %v", err)
		}
		reqFalse := false
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_shared"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_out"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Zone B auto wire",
			RequireOwnerApproval:  &reqFalse,
		}); err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      "ten_p3",
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_shared"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "ev-zone-b-1",
		})
		if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusDispatched {
			t.Fatalf("Zone B attributed run should dispatch cleanly despite overlapping Zone A pause: recs=%+v err=%v", recs, err)
		}
		if dispatched != 1 {
			t.Fatalf("dispatched=%d, want 1", dispatched)
		}

		// Subsequent triggers while Zone A is paused must still be halted in Phase 1.
		pausedRecs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      "ten_p3",
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_shared"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "ev-after-zone-a-pause",
		})
		if err != nil || len(pausedRecs) != 1 || pausedRecs[0].Status != HandoffRunStatusCancelled || pausedRecs[0].ReasonCode != "zone_paused" {
			t.Fatalf("expected new trigger halted with zone_paused in Phase 1, got recs=%+v err=%v", pausedRecs, err)
		}
		if dispatched != 1 {
			t.Fatalf("dispatched=%d after paused trigger, want 1", dispatched)
		}
	})

	t.Run("ZeroBindingAttributedRunSurvivesOverlappingZoneAPause", func(t *testing.T) {
		reader := &fakeZoneReader{
			raw: map[string]RawState{
				"ten_p3_zero": {
					Rooms:  []RoomRecord{{ID: "room_out", Name: "Out", UpdatedAt: now}},
					Agents: []AgentRecord{{ActorID: "agent_shared", DisplayName: "Shared Agent", UpdatedAt: now}},
				},
			},
		}
		scope := Scope{AccountID: "acc_1", TenantID: "ten_p3_zero", HumanActorID: "human_1"}
		var (
			svc        *Service
			dispatched int
		)
		svc = New(Config{
			Reader:              reader,
			ZoneContextResolver: newFakeZoneContextResolver(),
			DataRoot:            t.TempDir(),
			HandoffRiskAssessor: &hookRiskAssessor{
				onAssess: func() {
					zA, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
						Title:          "Late Zone A",
						MemberAgentIDs: []string{"agent_shared"},
					})
					if err != nil {
						t.Errorf("Phase 2 CreateZone A: %v", err)
						return
					}
					if _, err := svc.PauseZone(ctx, scope, zA.Zone.ZoneID); err != nil {
						t.Errorf("Phase 2 PauseZone A: %v", err)
					}
				},
			},
			HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatched++
				return HandoffDispatchReceipt{MessageID: "msg_" + ev.OperationID}, nil
			},
			Now: func() time.Time { return now },
		})
		reqFalse := false
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_shared"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_out"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "No-zone auto wire",
			RequireOwnerApproval:  &reqFalse,
		}); err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      "ten_p3_zero",
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_shared"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "ev-zero-binding",
		})
		if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusDispatched || dispatched != 1 {
			t.Fatalf("0-binding attributed run should dispatch cleanly despite later overlapping Zone A pause: recs=%+v dispatched=%d err=%v", recs, dispatched, err)
		}
	})

	t.Run("ApprovalGatedZoneBRunSurvivesOverlappingZoneAPauseAndApproves", func(t *testing.T) {
		reader := &fakeZoneReader{
			raw: map[string]RawState{
				"ten_p3_apr": {
					Rooms:  []RoomRecord{{ID: "room_out", Name: "Out", UpdatedAt: now}},
					Agents: []AgentRecord{{ActorID: "agent_shared", DisplayName: "Shared Agent", UpdatedAt: now}},
				},
			},
		}
		scope := Scope{AccountID: "acc_1", TenantID: "ten_p3_apr", HumanActorID: "human_1"}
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
		if _, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
			Title:          "Zone B",
			MemberAgentIDs: []string{"agent_shared"},
		}); err != nil {
			t.Fatalf("CreateZone B: %v", err)
		}
		reqTrue := true
		wireRes, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_shared"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_out"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Zone B approval wire",
			RequireOwnerApproval:  &reqTrue,
		})
		if err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}
		recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      "ten_p3_apr",
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_shared"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "ev-apr-zone-b",
		})
		if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingApproval {
			t.Fatalf("TriggerHandoff: recs=%+v err=%v", recs, err)
		}

		zoneA, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
			Title:          "Overlapping Zone A",
			MemberAgentIDs: []string{"agent_shared"},
		})
		if err != nil {
			t.Fatalf("CreateZone A: %v", err)
		}
		pauseRes, err := svc.PauseZone(ctx, scope, zoneA.Zone.ZoneID)
		if err != nil || pauseRes.CancelledPendingHandoffCount != 0 {
			t.Fatalf("PauseZone A must not cancel Zone B run: res=%+v err=%v", pauseRes, err)
		}

		aprRes, err := svc.ApproveHandoffWireRun(ctx, scope, wireRes.Wire.WireID, recs[0].OperationID)
		if err != nil || aprRes.Receipt.Status != HandoffRunStatusDispatched || dispatched != 1 {
			t.Fatalf("ApproveHandoffWireRun on Zone B run should succeed: res=%+v dispatched=%d err=%v", aprRes, dispatched, err)
		}
	})
}

func TestMemberScopedRemovalPreservesRunBoundOnlyToRetainedMember(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 27, 15, 0, 0, 0, time.UTC)

	for _, mode := range []string{"RemoveZoneMember", "UpdateZone"} {
		t.Run(mode, func(t *testing.T) {
			reader := &fakeZoneReader{
				raw: map[string]RawState{
					"ten_mem": {
						Rooms:  []RoomRecord{{ID: "room_1", Name: "Room 1", UpdatedAt: now}},
						Agents: []AgentRecord{{ActorID: "agent_1", DisplayName: "Agent 1", UpdatedAt: now}},
					},
				},
			}
			var dispatchedOps []string
			svc := New(Config{
				Reader:              reader,
				ZoneContextResolver: newFakeZoneContextResolver(),
				DataRoot:            t.TempDir(),
				HandoffRiskAssessor: &safeTestRiskAssessor{},
				HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
					dispatchedOps = append(dispatchedOps, ev.OperationID)
					return HandoffDispatchReceipt{MessageID: "msg_" + ev.OperationID}, nil
				},
				Now: func() time.Time { return now },
			})
			scope := Scope{AccountID: "acc_1", TenantID: "ten_mem", HumanActorID: "human_1"}

			// Step 1: Zone Z initially contains ONLY room_1.
			zRes, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
				Title:         "Zone Retained Member",
				MemberRoomIDs: []string{"room_1"},
			})
			if err != nil {
				t.Fatalf("CreateZone: %v", err)
			}
			reqTrue := true
			wireRes, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_1"},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_1"},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "Forward room_1 to agent_1",
				RequireOwnerApproval:  &reqTrue,
			})
			if err != nil {
				t.Fatalf("CreateHandoffWire: %v", err)
			}

			// Step 2: run1 is queued while ONLY room_1 is in Zone Z.
			run1Recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      "ten_mem",
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_1"},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: "ev-room-only-1",
			})
			if err != nil || len(run1Recs) != 1 || run1Recs[0].Status != HandoffRunStatusAwaitingApproval {
				t.Fatalf("TriggerHandoff run1: recs=%+v err=%v", run1Recs, err)
			}

			// Step 3: Add agent_1 to Zone Z, then queue run2 (bound to BOTH room_1 and agent_1).
			if _, err := svc.AddZoneMember(ctx, scope, zRes.Zone.ZoneID, ZoneMemberMutationInput{
				Kind: ZoneMemberKindAgent,
				ID:   "agent_1",
			}); err != nil {
				t.Fatalf("AddZoneMember agent_1: %v", err)
			}
			run2Recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      "ten_mem",
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_1"},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: "ev-room-and-agent-2",
			})
			if err != nil || len(run2Recs) != 1 || run2Recs[0].Status != HandoffRunStatusAwaitingApproval {
				t.Fatalf("TriggerHandoff run2: recs=%+v err=%v", run2Recs, err)
			}

			// Step 4: Remove agent_1 from Zone Z while keeping room_1 retained.
			switch mode {
			case "RemoveZoneMember":
				if _, err := svc.RemoveZoneMember(ctx, scope, zRes.Zone.ZoneID, ZoneMemberMutationInput{
					Kind: ZoneMemberKindAgent,
					ID:   "agent_1",
				}); err != nil {
					t.Fatalf("RemoveZoneMember agent_1: %v", err)
				}
			case "UpdateZone":
				emptyAgents := []string{}
				if _, err := svc.UpdateZone(ctx, scope, zRes.Zone.ZoneID, UpdateProjectZoneInput{
					MemberAgentIDs: &emptyAgents,
				}); err != nil {
					t.Fatalf("UpdateZone clear agent_1: %v", err)
				}
			}

			// Step 5: run2 MUST be cancelled (zone_member_removed); run1 MUST survive and dispatch!
			wires, err := svc.ListHandoffWires(ctx, scope)
			if err != nil || len(wires) != 1 {
				t.Fatalf("ListHandoffWires: %+v err=%v", wires, err)
			}
			if len(wires[0].PendingRuns) != 1 || wires[0].PendingRuns[0].OperationID != run1Recs[0].OperationID {
				t.Fatalf("%s: expected ONLY run1 (%s) to survive, got pending=%+v", mode, run1Recs[0].OperationID, wires[0].PendingRuns)
			}
			if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireRes.Wire.WireID, run2Recs[0].OperationID); !errors.Is(err, ErrWireCut) {
				t.Fatalf("%s: expected ErrWireCut approving cancelled run2, got %v", mode, err)
			}
			apr1, err := svc.ApproveHandoffWireRun(ctx, scope, wireRes.Wire.WireID, run1Recs[0].OperationID)
			if err != nil || apr1.Receipt.Status != HandoffRunStatusDispatched {
				t.Fatalf("%s: expected surviving run1 to dispatch cleanly, got res=%+v err=%v", mode, apr1, err)
			}
			if len(dispatchedOps) != 1 || dispatchedOps[0] != run1Recs[0].OperationID {
				t.Fatalf("%s: dispatchedOps=%v, want [%s]", mode, dispatchedOps, run1Recs[0].OperationID)
			}
		})
	}
}

func TestPostPauseSweepFailureNeverResurrectsStalePrePauseApprovalAfterResume(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 27, 16, 0, 0, 0, time.UTC)

	newFixture := func(t *testing.T, tenantID string) (*Service, Scope, string, string, string, *int) {
		t.Helper()
		reader := &fakeZoneReader{
			raw: map[string]RawState{
				tenantID: {
					Rooms:  []RoomRecord{{ID: "room_out", Name: "Out", UpdatedAt: now}},
					Agents: []AgentRecord{{ActorID: "agent_a", DisplayName: "Agent A", UpdatedAt: now}},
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
		zRes, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
			Title:          "Zone Epoch",
			MemberAgentIDs: []string{"agent_a"},
		})
		if err != nil {
			t.Fatalf("CreateZone: %v", err)
		}
		reqTrue := true
		wireRes, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_a"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_out"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Epoch wire",
			RequireOwnerApproval:  &reqTrue,
		})
		if err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}
		recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_a"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "ev-pre-pause-1",
		})
		if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingApproval {
			t.Fatalf("TriggerHandoff: recs=%+v err=%v", recs, err)
		}
		// Simulate post-pause sweep failure: zone commits Paused=true & PauseEpoch=1 while run stays awaiting_approval.
		pausedZone, err := svc.zones.SetPaused(ctx, scope, zRes.Zone.ZoneID, true)
		if err != nil || !pausedZone.Paused || pausedZone.PauseEpoch != 1 {
			t.Fatalf("direct SetPaused(true): zone=%+v err=%v", pausedZone, err)
		}
		return svc, scope, zRes.Zone.ZoneID, wireRes.Wire.WireID, recs[0].OperationID, &dispatched
	}

	t.Run("ApproveWhilePausedCancelsStaleRunAndNeverResurrectsAfterResume", func(t *testing.T) {
		svc, scope, zoneID, wireID, opID, dispatched := newFixture(t, "ten_ep_1")

		if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireID, opID); !errors.Is(err, ErrZonePaused) {
			t.Fatalf("expected ErrZonePaused while paused, got %v", err)
		}
		if *dispatched != 0 {
			t.Fatalf("dispatched=%d while paused, want 0", *dispatched)
		}
		wires, err := svc.ListHandoffWires(ctx, scope)
		if err != nil || len(wires[0].PendingRuns) != 0 {
			t.Fatalf("expected ApproveRun while paused to cancel stale run on disk, got %+v err=%v", wires, err)
		}

		if _, err := svc.ResumeZone(ctx, scope, zoneID); err != nil {
			t.Fatalf("ResumeZone: %v", err)
		}
		if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireID, opID); !errors.Is(err, ErrWireCut) {
			t.Fatalf("stale pre-pause approval must fail with ErrWireCut after resume, got %v", err)
		}
		if *dispatched != 0 {
			t.Fatalf("STALE PRE-PAUSE RESURRECTION: dispatched=%d, want 0", *dispatched)
		}
	})

	t.Run("ResumeZoneSweepsStalePrePauseRunAndFailsClosedOnStoreError", func(t *testing.T) {
		svc, scope, zoneID, wireID, opID, dispatched := newFixture(t, "ten_ep_2")

		// Corrupt wire store: ResumeZone must return error and leave zone Paused=true.
		wirePath := svc.store.handoffWiresPath("ten_ep_2")
		backup, err := os.ReadFile(wirePath)
		if err != nil {
			t.Fatalf("read wire backup: %v", err)
		}
		if err := os.WriteFile(wirePath, []byte("{corrupt"), 0o600); err != nil {
			t.Fatalf("corrupt wire store: %v", err)
		}
		if _, err := svc.ResumeZone(ctx, scope, zoneID); err == nil {
			t.Fatal("ResumeZone must return error when stale-run sweep fails")
		}
		if z, err := svc.zones.GetOwnedZone(scope, zoneID); err != nil || !z.Paused {
			t.Fatalf("zone must stay Paused=true on failed ResumeZone: z=%+v err=%v", z, err)
		}

		// Restore wire store: ResumeZone sweeps & cancels stale run before unpausing!
		if err := os.WriteFile(wirePath, backup, 0o600); err != nil {
			t.Fatalf("restore wire store: %v", err)
		}
		if res, err := svc.ResumeZone(ctx, scope, zoneID); err != nil || res.Zone.Paused || res.Zone.PauseEpoch != 1 {
			t.Fatalf("ResumeZone after recovery: res=%+v err=%v", res, err)
		}
		wires, err := svc.ListHandoffWires(ctx, scope)
		if err != nil || len(wires[0].PendingRuns) != 0 {
			t.Fatalf("expected ResumeZone sweep to cancel stale run, got %+v err=%v", wires, err)
		}
		if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireID, opID); !errors.Is(err, ErrWireCut) {
			t.Fatalf("expected ErrWireCut on swept pre-pause run, got %v", err)
		}
		if *dispatched != 0 {
			t.Fatalf("dispatched=%d for swept stale run, want 0", *dispatched)
		}

		// New run queued after ResumeZone binds PauseEpoch=1 and approves cleanly!
		freshRecs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      "ten_ep_2",
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_a"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "ev-post-resume-2",
		})
		if err != nil || len(freshRecs) != 1 || freshRecs[0].Status != HandoffRunStatusAwaitingApproval {
			t.Fatalf("TriggerHandoff post-resume: recs=%+v err=%v", freshRecs, err)
		}
		aprRes, err := svc.ApproveHandoffWireRun(ctx, scope, wireID, freshRecs[0].OperationID)
		if err != nil || aprRes.Receipt.Status != HandoffRunStatusDispatched || *dispatched != 1 {
			t.Fatalf("fresh post-resume run should approve and dispatch: res=%+v dispatched=%d err=%v", aprRes, *dispatched, err)
		}
	})

	t.Run("DirectResumeBypassingSweepStillRejectsStalePauseEpochOnApprove", func(t *testing.T) {
		svc, scope, zoneID, wireID, opID, dispatched := newFixture(t, "ten_ep_3")

		if _, err := svc.zones.SetPaused(ctx, scope, zoneID, false); err != nil {
			t.Fatalf("direct SetPaused(false): %v", err)
		}
		if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireID, opID); !errors.Is(err, ErrWireCut) {
			t.Fatalf("expected ErrWireCut when PauseEpoch mismatches on approve, got %v", err)
		}
		if *dispatched != 0 {
			t.Fatalf("STALE PAUSE EPOCH DISPATCHED: dispatched=%d, want 0", *dispatched)
		}
		wires, err := svc.ListHandoffWires(ctx, scope)
		if err != nil || len(wires[0].PendingRuns) != 0 {
			t.Fatalf("expected stale epoch run cancelled on disk, got %+v err=%v", wires, err)
		}
	})

	t.Run("PreUpgradePausedZoneWithoutPauseEpochStillSweepsOnResume", func(t *testing.T) {
		reader := &fakeZoneReader{
			raw: map[string]RawState{
				"ten_ep_pre": {
					Rooms:  []RoomRecord{{ID: "room_out", Name: "Out", UpdatedAt: now}},
					Agents: []AgentRecord{{ActorID: "agent_a", DisplayName: "Agent A", UpdatedAt: now}},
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
		scope := Scope{AccountID: "acc_1", TenantID: "ten_ep_pre", HumanActorID: "human_1"}
		if err := svc.store.withZoneLock("ten_ep_pre", func() error {
			ts := now
			return svc.store.writeZonesStateUnlocked("ten_ep_pre", persistedProjectZonesState{
				SchemaVersion: 1,
				TenantID:      "ten_ep_pre",
				Zones: []persistedProjectZone{
					{
						ZoneID:         "pzone_pre_1",
						AccountID:      scope.AccountID,
						HumanActorID:   scope.HumanActorID,
						Title:          "Pre-Upgrade Paused Zone",
						MemberAgentIDs: []string{"agent_a"},
						Paused:         true,
						PausedAt:       &ts,
						CreatedAt:      ts,
						UpdatedAt:      ts,
					},
				},
			})
		}); err != nil {
			t.Fatalf("seed pre-upgrade paused zone: %v", err)
		}
		if err := svc.store.withWireLock("ten_ep_pre", func() error {
			return svc.store.writeHandoffStateUnlocked("ten_ep_pre", persistedHandoffWiresState{
				SchemaVersion: 1,
				TenantID:      "ten_ep_pre",
				Wires: []persistedHandoffWire{
					{
						WireID:                "hw_pre_1",
						AccountID:             scope.AccountID,
						HumanActorID:          scope.HumanActorID,
						Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_a"},
						Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_out"},
						Trigger:               HandoffTriggerOnComplete,
						HandoffPromptTemplate: "Pre-upgrade wire",
						MaxHops:               3,
						RequireOwnerApproval:  true,
						Enabled:               true,
						CreatedAt:             now,
						UpdatedAt:             now,
						Runs: []persistedHandoffRun{
							{
								OperationID:       "op_pre_1",
								Status:            HandoffRunStatusAwaitingApproval,
								ChainID:           "hchain_pre_1",
								HopCount:          1,
								VisitedNodeIDs:    []string{"agent:agent_a"},
								ApprovalRequestID: "hwapr_pre_1",
								CreatedAt:         now,
								UpdatedAt:         now,
							},
						},
					},
				},
			})
		}); err != nil {
			t.Fatalf("seed pre-upgrade pending run: %v", err)
		}

		res, err := svc.ResumeZone(ctx, scope, "pzone_pre_1")
		if err != nil || res.Zone.Paused || res.Zone.PauseEpoch < 1 {
			t.Fatalf("ResumeZone pre-upgrade paused zone: res=%+v err=%v", res, err)
		}
		if _, err := svc.ApproveHandoffWireRun(ctx, scope, "hw_pre_1", "op_pre_1"); !errors.Is(err, ErrWireCut) {
			t.Fatalf("expected ErrWireCut for swept pre-upgrade run, got %v", err)
		}
		if dispatched != 0 {
			t.Fatalf("dispatched=%d, want 0", dispatched)
		}
	})
}

func TestCancelledZonePausedApproveRetryScopedToBoundZones(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 27, 17, 0, 0, 0, time.UTC)

	reader := &fakeZoneReader{
		raw: map[string]RawState{
			"ten_retry": {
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
	scope := Scope{AccountID: "acc_1", TenantID: "ten_retry", HumanActorID: "human_1"}

	zoneB, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
		Title:          "Zone B",
		MemberAgentIDs: []string{"agent_shared"},
	})
	if err != nil {
		t.Fatalf("CreateZone B: %v", err)
	}
	reqTrue := true
	wireRes, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_shared"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_out"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Zone B approval wire",
		RequireOwnerApproval:  &reqTrue,
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire: %v", err)
	}
	recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      "ten_retry",
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_shared"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-zone-b-retry",
	})
	if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingApproval {
		t.Fatalf("TriggerHandoff: recs=%+v err=%v", recs, err)
	}
	opID := recs[0].OperationID

	// Pause Zone B -> cancels run; retrying Approve while Zone B is paused returns ErrZonePaused naming Zone B.
	if _, err := svc.PauseZone(ctx, scope, zoneB.Zone.ZoneID); err != nil {
		t.Fatalf("PauseZone B: %v", err)
	}
	if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireRes.Wire.WireID, opID); !errors.Is(err, ErrZonePaused) || !strings.Contains(err.Error(), zoneB.Zone.ZoneID) {
		t.Fatalf("expected ErrZonePaused naming Zone B (%s), got %v", zoneB.Zone.ZoneID, err)
	}

	// Resume Zone B -> retrying Approve returns ErrWireCut.
	if _, err := svc.ResumeZone(ctx, scope, zoneB.Zone.ZoneID); err != nil {
		t.Fatalf("ResumeZone B: %v", err)
	}
	if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireRes.Wire.WireID, opID); !errors.Is(err, ErrWireCut) {
		t.Fatalf("expected ErrWireCut after Zone B resume, got %v", err)
	}

	// Pause & resume an unrelated overlapping Zone A -> retry on cancelled Zone B run MUST stay ErrWireCut (never ErrZonePaused(Zone A)).
	zoneA, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
		Title:          "Overlapping Zone A",
		MemberAgentIDs: []string{"agent_shared"},
	})
	if err != nil {
		t.Fatalf("CreateZone A: %v", err)
	}
	if _, err := svc.PauseZone(ctx, scope, zoneA.Zone.ZoneID); err != nil {
		t.Fatalf("PauseZone A: %v", err)
	}
	if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireRes.Wire.WireID, opID); !errors.Is(err, ErrWireCut) {
		t.Fatalf("unrelated overlapping Zone A pause must not turn cancelled Zone B run retry into ErrZonePaused, got %v", err)
	}
	// Attributed 0-binding cancelled run also returns ErrWireCut while overlapping Zone A is paused.
	if err := svc.store.withWireLock("ten_retry", func() error {
		st, readErr := svc.store.readHandoffStateUnlocked("ten_retry")
		if readErr != nil {
			return readErr
		}
		st.Wires[0].Runs = append(st.Wires[0].Runs, persistedHandoffRun{
			OperationID: "op_zero_bind_cancelled", Status: HandoffRunStatusCancelled,
			ChainID: "hchain_zero", HopCount: 1, ZoneAttributionRecorded: true,
			ReasonCode: "zone_paused", CreatedAt: now, UpdatedAt: now,
		})
		return svc.store.writeHandoffStateUnlocked("ten_retry", st)
	}); err != nil {
		t.Fatalf("seed zero-binding cancelled run: %v", err)
	}
	if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireRes.Wire.WireID, "op_zero_bind_cancelled"); !errors.Is(err, ErrWireCut) {
		t.Fatalf("attributed 0-binding cancelled run must return ErrWireCut, got %v", err)
	}
	if _, err := svc.ResumeZone(ctx, scope, zoneA.Zone.ZoneID); err != nil {
		t.Fatalf("ResumeZone A: %v", err)
	}
	if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireRes.Wire.WireID, opID); !errors.Is(err, ErrWireCut) {
		t.Fatalf("expected ErrWireCut after Zone A resume, got %v", err)
	}
	if dispatched != 0 {
		t.Fatalf("dispatched=%d, want 0", dispatched)
	}
}
