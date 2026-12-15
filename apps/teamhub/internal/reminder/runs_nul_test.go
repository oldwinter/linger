package reminder

import (
	"context"
	"errors"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

func TestRoutineRunsRejectNULBytes1376(t *testing.T) {
	t.Parallel()
	svc := &Service{}
	ctx := context.Background()
	auth := Authority{TenantID: "tenant_1", RoomID: "room_1", ActorID: "actor_1"}
	agentAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentActorID:   "agent_1",
			SponsorActorID: "human_1",
			AgentType:      "anotherme",
		},
		Target:           agentauth.Target{Kind: "room"},
		RoomID:           "room_1",
		SponsorAccountID: "acct_1",
	}

	if _, err := svc.ListRuns(ctx, auth, "routine\x00evil", "", 10); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ListRuns(nul routineID) err = %v, want ErrInvalid", err)
	}
	if _, err := svc.ListRuns(ctx, auth, "routine_1", "cursor\x00evil", 10); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ListRuns(nul cursor) err = %v, want ErrInvalid", err)
	}
	if _, err := svc.ListRunsForHuman(ctx, "acct_1", "routine\x00evil", "", 10); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ListRunsForHuman(nul routineID) err = %v, want ErrInvalid", err)
	}
	if _, err := svc.ListRunsForHuman(ctx, "acct_1", "routine_1", "cursor\x00evil", 10); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ListRunsForHuman(nul cursor) err = %v, want ErrInvalid", err)
	}
	if _, err := svc.ListRunsForTargetAgent(ctx, agentAuth, "agent_target", "routine\x00evil", "", 10); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ListRunsForTargetAgent(nul routineID) err = %v, want ErrInvalid", err)
	}
	if _, err := svc.ListRunsForTargetAgent(ctx, agentAuth, "agent_target", "routine_1", "cursor\x00evil", 10); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ListRunsForTargetAgent(nul cursor) err = %v, want ErrInvalid", err)
	}
	if _, err := svc.CancelRun(ctx, HumanCaller("acct_1"), "routine\x00evil", "run_1", "key_1", nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("CancelRun(nul routineID) err = %v, want ErrInvalid", err)
	}
	if _, err := svc.CancelRun(ctx, HumanCaller("acct_1"), "routine_1", "run\x00evil", "key_1", nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("CancelRun(nul runID) err = %v, want ErrInvalid", err)
	}
	if _, err := svc.CancelRunForTargetAgent(ctx, agentAuth, "agent_target", "routine\x00evil", "run_1", "key_1", nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("CancelRunForTargetAgent(nul routineID) err = %v, want ErrInvalid", err)
	}
	if _, err := svc.CancelRunForTargetAgent(ctx, agentAuth, "agent_target", "routine_1", "run\x00evil", "key_1", nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("CancelRunForTargetAgent(nul runID) err = %v, want ErrInvalid", err)
	}
}
