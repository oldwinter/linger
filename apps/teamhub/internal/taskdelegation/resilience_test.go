package taskdelegation

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

func TestIsCancelableRoomTaskStatus(t *testing.T) {
	t.Parallel()

	for _, status := range []string{"running", "waiting_for_approval"} {
		if !isCancelableRoomTaskStatus(status) {
			t.Fatalf("isCancelableRoomTaskStatus(%q) = false, want true", status)
		}
	}
	for _, status := range []string{"", "idle", "failed", "canceled", "completed"} {
		if isCancelableRoomTaskStatus(status) {
			t.Fatalf("isCancelableRoomTaskStatus(%q) = true, want false", status)
		}
	}
}

func TestSendSystemInputValidatesRequiredFieldsBeforeDatabaseAccess(t *testing.T) {
	t.Parallel()

	if _, err := New(nil, nil).SendSystemInput(context.Background(), "agent_1", "task_1", "hello"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("nil pool err=%v, want ErrUnavailable", err)
	}

	// pgxpool connects lazily, so input validation runs without touching PostgreSQL.
	pool, err := pgxpool.New(context.Background(), "postgres://localhost/unused")
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	svc := New(pool, nil)
	cases := []struct {
		name              string
		agentManagementID string
		taskID            string
		body              string
	}{
		{name: "blank agent management id", agentManagementID: "  ", taskID: "task_1", body: "approved"},
		{name: "blank task id", agentManagementID: "agent_1", taskID: " ", body: "approved"},
		{name: "blank body", agentManagementID: "agent_1", taskID: "task_1", body: " \n\t "},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := svc.SendSystemInput(context.Background(), tc.agentManagementID, tc.taskID, tc.body); !errors.Is(err, ErrInvalid) {
				t.Fatalf("SendSystemInput err=%v, want ErrInvalid", err)
			}
		})
	}
}
