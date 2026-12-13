package localhealth

import (
	"context"
	"errors"
	"strings"
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestWave3C_P0_3_FinalizeTimeoutConfirmsCommittedSnapshotWithoutBlindCompensate(t *testing.T) {
	owner := ViewerContext{AccountID: "acct_1", ActorID: "actor_owner", TenantID: "tenant_1"}
	comp := ComputerInfo{ComputerID: "comp_1", TenantID: "tenant_1", OwnerActorID: "actor_owner", Online: true}

	routeStore := &fakeRouteStore{
		routes: map[string]SystemRouteRecord{
			"memory": {WorkloadKind: "memory", Mode: "follow_another_me"},
		},
	}
	agentStore := &fakeAgentStore{
		agents: map[string]ComputerAgentRecord{
			"agent_1": {AgentID: "agent_1", RuntimeType: "pi", RuntimeModel: "qwen3-14b", RuntimeReasoningEffort: "high"},
		},
	}

	sawFailedCompensate := false
	sawInspect := false
	daemon := &fakeDaemonClient{
		handler: func(_ context.Context, _ ComputerInfo, action string, payload map[string]any) (map[string]any, error) {
			switch action {
			case "local_health_prepare_apply":
				return map[string]any{
					"already_applied": false,
					"snapshot":        map[string]any{"snapshot_id": "snap_timeout", "computer_id": "comp_1", "status": "pending_apply"},
					"teamhub_steps": []map[string]any{
						{
							"step_index":  0,
							"knob_key":    "teamhub.agent_reasoning_effort:agent_1",
							"target_id":   "agent_1",
							"after_value": "medium",
						},
					},
				}, nil
			case "local_health_apply_daemon":
				return map[string]any{"daemon_config_gen": 2}, nil
			case "local_health_finalize_snapshot":
				switch payload["outcome"] {
				case "succeeded":
					// Simulate HTTP response lost after Daemon already committed!
					return nil, context.DeadlineExceeded
				case "inspect":
					sawInspect = true
					return map[string]any{
						"snapshot": map[string]any{
							"snapshot_id": "snap_timeout",
							"computer_id": "comp_1",
							"status":      "applied",
						},
						"verification": map[string]any{
							"verification_id": "ver_1",
							"snapshot_id":     "snap_timeout",
							"computer_id":     "comp_1",
							"verdict":         "collecting",
						},
					}, nil
				case "failed_compensate":
					sawFailedCompensate = true
					return nil, errors.New("must not be called")
				}
			}
			return nil, errors.New("unexpected action")
		},
	}

	orch := NewOrchestrator(daemon, routeStore, agentStore, nil)
	resp, err := orch.Apply(context.Background(), owner, comp, httpapi.ApplyLocalHealthTuningRequest{
		ReportId: "rep_1", FindingIds: []string{"f_1"}, IdempotencyKey: "idem-timeout",
	})
	if err != nil {
		t.Fatalf("expected Apply to succeed via inspect after response timeout, got err=%v", err)
	}
	if !sawInspect {
		t.Fatal("expected TeamHub to inspect snapshot state before deciding compensation")
	}
	if sawFailedCompensate {
		t.Fatal("TeamHub MUST NOT blindly send failed_compensate when snapshot is already applied")
	}
	if resp.Snapshot.Status != httpapi.LocalHealthSnapshotStatusApplied || resp.Verification == nil {
		t.Fatalf("unexpected response: %+v", resp)
	}
	// TeamHub agent update MUST remain committed ("medium"), NOT rolled back!
	if agentStore.agents["agent_1"].RuntimeReasoningEffort != "medium" {
		t.Fatalf("agent_1 effort should remain medium, got %s", agentStore.agents["agent_1"].RuntimeReasoningEffort)
	}
}

func TestWave3C_P0_4_PerKnobRestorePreservesUntouchedAndDriftedAgentFields(t *testing.T) {
	owner := ViewerContext{AccountID: "acct_1", ActorID: "actor_owner", TenantID: "tenant_1"}
	comp := ComputerInfo{ComputerID: "comp_1", TenantID: "tenant_1", OwnerActorID: "actor_owner", Online: true}

	t.Run("single-knob reasoning_effort rollback preserves user cloud model switch", func(t *testing.T) {
		diffs := []map[string]any{
			{
				"layer":        "teamhub",
				"knob_key":     "teamhub.agent_reasoning_effort:agent_1",
				"target_id":    "agent_1",
				"before_value": "high",
				"after_value":  "low",
			},
		}
		// User manually switched agent_1 to cloud Claude after tuning effort high -> low.
		agentStore := &fakeAgentStore{
			agents: map[string]ComputerAgentRecord{
				"agent_1": {
					AgentID:                "agent_1",
					RuntimeType:            "claude",
					RuntimeModel:           "claude-sonnet-4",
					RuntimeReasoningEffort: "low",
				},
			},
		}
		daemon := &fakeDaemonClient{
			handler: func(_ context.Context, _ ComputerInfo, action string, payload map[string]any) (map[string]any, error) {
				if action == "local_health_rollback_daemon" {
					switch payload["phase"] {
					case "inspect":
						return map[string]any{
							"snapshot": map[string]any{"snapshot_id": "snap_eff", "status": "applied", "param_diffs": diffs},
						}, nil
					case "prepare_and_apply_daemon":
						return map[string]any{
							"snapshot": map[string]any{"snapshot_id": "snap_eff", "status": "rolling_back", "param_diffs": diffs},
							"teamhub_before_state": map[string]any{
								"agents": map[string]any{
									"agent_1": map[string]any{
										"agent_id":                 "agent_1",
										"runtime_type":             "pi",
										"runtime_model":            "localmodels-lib/qwen3-14b",
										"runtime_reasoning_effort": "high",
									},
								},
							},
						}, nil
					case "finalize":
						return map[string]any{
							"snapshot": map[string]any{"snapshot_id": "snap_eff", "status": "rolled_back"},
						}, nil
					}
				}
				return nil, errors.New("unexpected action")
			},
		}

		orch := NewOrchestrator(daemon, &fakeRouteStore{}, agentStore, nil)
		if _, err := orch.Rollback(context.Background(), owner, comp, httpapi.RollbackLocalHealthTuningRequest{
			SnapshotId: "snap_eff", IdempotencyKey: "rb-eff",
		}); err != nil {
			t.Fatalf("rollback failed: %v", err)
		}
		got := agentStore.agents["agent_1"]
		if got.RuntimeReasoningEffort != "high" {
			t.Fatalf("expected effort restored to high, got %q", got.RuntimeReasoningEffort)
		}
		if got.RuntimeType != "claude" || got.RuntimeModel != "claude-sonnet-4" {
			t.Fatalf("single-knob rollback clobbered user's cloud model! got type=%q model=%q", got.RuntimeType, got.RuntimeModel)
		}
	})

	t.Run("two-knob snapshot with skip_drifted_keys=true preserves drifted model while restoring effort", func(t *testing.T) {
		diffs := []map[string]any{
			{
				"layer":        "teamhub",
				"knob_key":     "teamhub.agent_model:agent_1",
				"target_id":    "agent_1",
				"before_value": "localmodels-lib/qwen3-32b",
				"after_value":  "localmodels-lib/qwen3-14b",
			},
			{
				"layer":        "teamhub",
				"knob_key":     "teamhub.agent_reasoning_effort:agent_1",
				"target_id":    "agent_1",
				"before_value": "high",
				"after_value":  "low",
			},
		}
		// User manually edited agent_model to custom cloud model -> agent_model drifted, effort did not!
		agentStore := &fakeAgentStore{
			agents: map[string]ComputerAgentRecord{
				"agent_1": {
					AgentID:                "agent_1",
					RuntimeType:            "claude",
					RuntimeModel:           "claude-opus-4",
					RuntimeReasoningEffort: "low",
				},
			},
		}
		daemon := &fakeDaemonClient{
			handler: func(_ context.Context, _ ComputerInfo, action string, payload map[string]any) (map[string]any, error) {
				if action == "local_health_rollback_daemon" {
					switch payload["phase"] {
					case "inspect":
						return map[string]any{
							"snapshot": map[string]any{"snapshot_id": "snap_2k", "status": "applied", "param_diffs": diffs},
						}, nil
					case "prepare_and_apply_daemon":
						return map[string]any{
							"snapshot": map[string]any{"snapshot_id": "snap_2k", "status": "rolling_back", "param_diffs": diffs},
							"teamhub_before_state": map[string]any{
								"agents": map[string]any{
									"agent_1": map[string]any{
										"agent_id":                 "agent_1",
										"runtime_type":             "pi",
										"runtime_model":            "localmodels-lib/qwen3-32b",
										"runtime_reasoning_effort": "high",
									},
								},
							},
						}, nil
					case "finalize":
						return map[string]any{
							"snapshot": map[string]any{"snapshot_id": "snap_2k", "status": "rolled_back"},
						}, nil
					}
				}
				return nil, errors.New("unexpected action")
			},
		}

		orch := NewOrchestrator(daemon, &fakeRouteStore{}, agentStore, nil)
		skip := true
		resp, err := orch.Rollback(context.Background(), owner, comp, httpapi.RollbackLocalHealthTuningRequest{
			SnapshotId: "snap_2k", IdempotencyKey: "rb-2k", SkipDriftedKeys: &skip,
		})
		if err != nil {
			t.Fatalf("selective rollback failed: %v", err)
		}
		got := agentStore.agents["agent_1"]
		if got.RuntimeReasoningEffort != "high" {
			t.Fatalf("expected effort restored to high, got %q", got.RuntimeReasoningEffort)
		}
		if got.RuntimeModel != "claude-opus-4" || got.RuntimeType != "claude" {
			t.Fatalf("skip_drifted_keys=true clobbered drifted agent model! got type=%q model=%q", got.RuntimeType, got.RuntimeModel)
		}
		foundSkipped := false
		for _, k := range resp.SkippedKeys {
			if k == "teamhub.agent_model:agent_1" {
				foundSkipped = true
			}
		}
		if !foundSkipped {
			t.Fatalf("expected teamhub.agent_model:agent_1 in skipped_keys, got %v", resp.SkippedKeys)
		}
	})
}

func TestWave3C_P1_4_RollbackNeverSilentlyBypassesDriftWhenSnapshotLookupFails(t *testing.T) {
	owner := ViewerContext{AccountID: "acct_1", ActorID: "actor_owner", TenantID: "tenant_1"}
	comp := ComputerInfo{ComputerID: "comp_1", TenantID: "tenant_1", OwnerActorID: "actor_owner", Online: true}

	mutatedDaemon := false
	daemon := &fakeDaemonClient{
		handler: func(_ context.Context, _ ComputerInfo, action string, payload map[string]any) (map[string]any, error) {
			if action == "local_health_rollback_daemon" && payload["phase"] == "inspect" {
				return nil, errors.New("transient daemon timeout")
			}
			if action == "local_health_rollback_daemon" && payload["phase"] == "prepare_and_apply_daemon" {
				mutatedDaemon = true
			}
			return nil, errors.New("unexpected")
		},
	}

	orch := NewOrchestrator(daemon, &fakeRouteStore{}, &fakeAgentStore{}, nil)
	if _, err := orch.Rollback(context.Background(), owner, comp, httpapi.RollbackLocalHealthTuningRequest{
		SnapshotId: "snap_old_20", IdempotencyKey: "rb-old-20",
	}); err == nil {
		t.Fatal("expected rollback to fail when snapshot inspect fails")
	}
	if mutatedDaemon {
		t.Fatal("Daemon prepare_and_apply_daemon MUST NOT be called when snapshot lookup fails!")
	}
}

func TestWave3C_P2_6_CompensationFailureReportsNeedsReconcileNotRolledBack(t *testing.T) {
	owner := ViewerContext{AccountID: "acct_1", ActorID: "actor_owner", TenantID: "tenant_1"}
	comp := ComputerInfo{ComputerID: "comp_1", TenantID: "tenant_1", OwnerActorID: "actor_owner", Online: true}

	agentStore := &fakeAgentStore{
		agents: map[string]ComputerAgentRecord{
			"agent_1": {AgentID: "agent_1", RuntimeType: "pi", RuntimeModel: "qwen3-14b", RuntimeReasoningEffort: "high"},
			"agent_2": {AgentID: "agent_2", RuntimeType: "pi", RuntimeModel: "qwen3-14b", RuntimeReasoningEffort: "high"},
		},
		failAgents: map[string]error{"agent_2": errors.New("write error")},
	}
	daemon := &fakeDaemonClient{
		handler: func(_ context.Context, _ ComputerInfo, action string, payload map[string]any) (map[string]any, error) {
			switch action {
			case "local_health_prepare_apply":
				return map[string]any{
					"already_applied": false,
					"snapshot":        map[string]any{"snapshot_id": "snap_nc", "computer_id": "comp_1"},
					"teamhub_steps": []map[string]any{
						{"step_index": 0, "knob_key": "teamhub.agent_reasoning_effort:agent_1", "target_id": "agent_1", "after_value": "low"},
						{"step_index": 1, "knob_key": "teamhub.agent_reasoning_effort:agent_2", "target_id": "agent_2", "after_value": "low"},
					},
				}, nil
			case "local_health_apply_daemon":
				return map[string]any{"daemon_config_gen": 2}, nil
			case "local_health_finalize_snapshot":
				// Daemon compensation ALSO fails!
				return nil, errors.New("daemon unreachable during compensation")
			}
			return nil, errors.New("unexpected")
		},
	}

	orch := NewOrchestrator(daemon, &fakeRouteStore{}, agentStore, nil)
	_, err := orch.Apply(context.Background(), owner, comp, httpapi.ApplyLocalHealthTuningRequest{
		ReportId: "rep_1", FindingIds: []string{"f_1"}, IdempotencyKey: "idem-nc",
	})
	if err == nil {
		t.Fatal("expected error")
	}
	if strings.Contains(err.Error(), "(rolled back)") {
		t.Fatalf("error falsely claimed '(rolled back)' when daemon compensation failed: %v", err)
	}
	if !strings.Contains(err.Error(), "needs_reconcile") || !strings.Contains(err.Error(), "daemon:snap_nc") {
		t.Fatalf("expected needs_reconcile with unrestored key daemon:snap_nc, got: %v", err)
	}
}
