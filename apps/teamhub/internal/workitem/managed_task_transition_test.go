package workitem

import (
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestManagedTaskHumanTransitionAllowed(t *testing.T) {
	makeTask := func(state, execStatus string) store.WorkItem {
		return store.WorkItem{
			Kind:                    "task",
			State:                   state,
			TaskExecutionGeneration: pgtype.Int8{Int64: 1, Valid: true},
			TaskExecutionStatus:     pgtype.Text{String: execStatus, Valid: execStatus != ""},
		}
	}

	tests := []struct {
		name       string
		state      string
		execStatus string
		toState    string
		want       bool
	}{
		{"idle in_progress can resolve", "in_progress", "idle", "resolved", true},
		{"failed in_progress can resolve", "in_progress", "failed", "resolved", true},
		{"canceled in_progress can resolve", "in_progress", "canceled", "resolved", true},
		{"idle waiting can resolve", "waiting", "idle", "resolved", true},
		{"resolved idle can reopen to in_progress", "resolved", "idle", "in_progress", true},
		{"resolved canceled can reopen to in_progress", "resolved", "canceled", "in_progress", true},
		{"resolved failed can reopen to in_progress", "resolved", "failed", "in_progress", true},
		{"resolved managed task cannot move to open", "resolved", "idle", "open", false},
		{"in_progress managed task cannot move to open", "in_progress", "canceled", "open", false},
		{"in_progress managed task cannot move to waiting via human transition", "in_progress", "canceled", "waiting", false},
		{"running task cannot resolve", "in_progress", "running", "resolved", false},
		{"waiting_for_approval task cannot resolve", "in_progress", "waiting_for_approval", "resolved", false},
		{"missing execution status cannot transition", "in_progress", "", "resolved", false},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := managedTaskHumanTransitionAllowed(makeTask(tc.state, tc.execStatus), tc.toState)
			if got != tc.want {
				t.Fatalf("managedTaskHumanTransitionAllowed(%s/%s -> %s) = %v, want %v",
					tc.state, tc.execStatus, tc.toState, got, tc.want)
			}
		})
	}
}
