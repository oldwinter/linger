package api

import (
	"encoding/json"
	"testing"
)

func TestWorkItemDelegatedSpecialist(t *testing.T) {
	coord := ActorRef{ID: "actor_coord", Kind: "agent", DisplayName: "Command Center"}
	spec := ActorRef{ID: "actor_spec", Kind: "agent", DisplayName: "Security Auditor"}
	human := ActorRef{ID: "actor_human", Kind: "human", DisplayName: "Alex"}

	delegated := WorkItem{
		Kind:      "task",
		CreatedBy: coord,
		Assignees: []WorkItemAssignment{{Actor: spec, AssignedBy: &coord}},
	}
	got := delegated.DelegatedSpecialist()
	if got == nil || got.ID != spec.ID || got.DisplayName != spec.DisplayName {
		t.Fatalf("DelegatedSpecialist() = %+v, want %+v", got, spec)
	}

	selfTask := WorkItem{
		Kind:      "task",
		CreatedBy: coord,
		Assignees: []WorkItemAssignment{{Actor: coord, AssignedBy: &coord}},
	}
	if sp := selfTask.DelegatedSpecialist(); sp != nil {
		t.Fatalf("self-delegated task returned %+v, want nil", sp)
	}

	humanTask := WorkItem{
		Kind:      "task",
		CreatedBy: human,
		Assignees: []WorkItemAssignment{{Actor: spec, AssignedBy: &human}},
	}
	if sp := humanTask.DelegatedSpecialist(); sp != nil {
		t.Fatalf("human-created task returned %+v, want nil", sp)
	}

	issue := WorkItem{
		Kind:      "issue",
		CreatedBy: coord,
		Assignees: []WorkItemAssignment{{Actor: spec, AssignedBy: &coord}},
	}
	if sp := issue.DelegatedSpecialist(); sp != nil {
		t.Fatalf("issue returned %+v, want nil", sp)
	}
}

func TestNeedsYouInboxResponseDecodesWaitingWorkItems(t *testing.T) {
	payload := `{
		"generated_at": "2026-12-04T12:00:00Z",
		"counts": {"needs_you": 0, "waiting": 1, "snoozed": 0},
		"decisions": [],
		"waiting_work_items": [{
			"work_item": {
				"id": "wi_delegated_1",
				"tenant_id": "ten_1",
				"number": 88,
				"kind": "task",
				"title": "Audit release pipeline",
				"description": "Verify signatures",
				"state": "waiting",
				"priority": "high",
				"version": 1,
				"created_by": {"id": "actor_coord", "kind": "agent", "display_name": "Command Center"},
				"updated_by": {"id": "actor_coord", "kind": "agent", "display_name": "Command Center"},
				"assignees": [{
					"actor": {"id": "actor_spec", "kind": "agent", "display_name": "Security Auditor"},
					"assigned_by": {"id": "actor_coord", "kind": "agent", "display_name": "Command Center"},
					"assigned_at": "2026-12-04T11:55:00Z"
				}],
				"created_at": "2026-12-04T11:55:00Z",
				"updated_at": "2026-12-04T11:56:00Z"
			},
			"origin_room_name": "Ops Room",
			"needs_approval": true,
			"pending_decision_ids": ["dec_1"],
			"snoozed": false
		}],
		"herdr_terminals": []
	}`
	var out NeedsYouInboxResponse
	if err := json.Unmarshal([]byte(payload), &out); err != nil {
		t.Fatalf("unmarshal NeedsYouInboxResponse: %v", err)
	}
	if len(out.WaitingWorkItems) != 1 || !out.WaitingWorkItems[0].NeedsApproval {
		t.Fatalf("unexpected waiting work items: %+v", out.WaitingWorkItems)
	}
	sp := out.WaitingWorkItems[0].WorkItem.DelegatedSpecialist()
	if sp == nil || sp.ID != "actor_spec" {
		t.Fatalf("expected delegated specialist actor_spec, got %+v", sp)
	}
}
