package reminder

import (
	"errors"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

func TestCrossAgentRoutineWritesBlockedInExternalNonOwnerContext(t *testing.T) {
	taintedRoomAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_acme",
			AgentActorID:   "actor_coord",
			AgentID:        "agent_coord",
			AgentType:      "general",
			SponsorActorID: "actor_owner",
		},
		Target: agentauth.Target{Kind: "room", ID: "room_ext"},
		RoomID: "room_ext",
		ExternalAttribution: agentauth.ExternalAttribution{
			ExternalNonOwner: true,
			AskerDisplayName: "External Bob",
			AgentDisplayName: "CoordBot",
		},
	}

	if _, err := validateCrossAgentWriteContext(taintedRoomAuth, "actor_specialist"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("validateCrossAgentWriteContext(tainted) = %v, want ErrForbidden", err)
	}

	cleanRoomAuth := taintedRoomAuth
	cleanRoomAuth.ExternalAttribution = agentauth.ExternalAttribution{}
	if got, err := validateCrossAgentWriteContext(cleanRoomAuth, "actor_specialist"); err != nil || got != "actor_specialist" {
		t.Fatalf("validateCrossAgentWriteContext(clean) = (%q, %v), want (actor_specialist, nil)", got, err)
	}

	// Read-only cross-Agent listing still validates Room Context independently.
	if got, err := validateCrossAgentContext(taintedRoomAuth, "actor_specialist"); err != nil || got != "actor_specialist" {
		t.Fatalf("validateCrossAgentContext(tainted read) = (%q, %v)", got, err)
	}
}
