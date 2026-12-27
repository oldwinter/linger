package agentregistry

import (
	"context"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestResolveZoneOwnerActorIDAndFailClosedOwnership(t *testing.T) {
	t.Run("general agent uses bound user_artifact_owner_actor_id", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			AgentType:                "general",
			CreatedByActorID:         "human_alice",
			UserArtifactOwnerActorID: pgtype.Text{String: "human_alice", Valid: true},
		}
		if got := resolveZoneOwnerActorID(reg); got != "human_alice" {
			t.Fatalf("resolveZoneOwnerActorID = %q, want human_alice", got)
		}
	})

	t.Run("detached ownerless general agent fails closed with empty owner", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			AgentType:        "general",
			CreatedByActorID: "human_alice",
			VisibilityScope:  "workspace",
		}
		if got := resolveZoneOwnerActorID(reg); got != "" {
			t.Fatalf("resolveZoneOwnerActorID for ownerless shared agent = %q, want empty", got)
		}
		svc := &Service{}
		accID, err := svc.resolveZoneOwnerAccountID(context.Background(), reg, store.Actor{
			ID:        "human_alice",
			Kind:      "human",
			AccountID: pgtype.Text{String: "acc_alice", Valid: true},
		})
		if err != nil || accID != "" {
			t.Fatalf("resolveZoneOwnerAccountID for ownerless shared agent = (%q, %v), want (\"\", nil)", accID, err)
		}
	})

	t.Run("admin-provisioned anotherme resolves represented human owner instead of admin sponsor", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			AgentType:                "anotherme",
			CreatedByActorID:         "human_admin_alice",
			RepresentedHumanActorID:  pgtype.Text{String: "human_bob", Valid: true},
			UserArtifactOwnerActorID: pgtype.Text{String: "human_bob", Valid: true},
		}
		if got := resolveZoneOwnerActorID(reg); got != "human_bob" {
			t.Fatalf("resolveZoneOwnerActorID for admin-provisioned anotherme = %q, want human_bob", got)
		}
	})

	t.Run("matching sponsor returns sponsor account id without extra query", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			AgentType:                "general",
			CreatedByActorID:         "human_alice",
			UserArtifactOwnerActorID: pgtype.Text{String: "human_alice", Valid: true},
		}
		svc := &Service{}
		accID, err := svc.resolveZoneOwnerAccountID(context.Background(), reg, store.Actor{
			ID:        "human_alice",
			Kind:      "human",
			AccountID: pgtype.Text{String: "acc_alice", Valid: true},
		})
		if err != nil || accID != "acc_alice" {
			t.Fatalf("resolveZoneOwnerAccountID = (%q, %v), want (acc_alice, nil)", accID, err)
		}
	})

	t.Run("non-human or missing-account sponsor fails closed", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			AgentType:                "general",
			CreatedByActorID:         "human_alice",
			UserArtifactOwnerActorID: pgtype.Text{String: "human_alice", Valid: true},
		}
		svc := &Service{}
		accID, err := svc.resolveZoneOwnerAccountID(context.Background(), reg, store.Actor{
			ID:   "human_alice",
			Kind: "human",
		})
		if err != nil || accID != "" {
			t.Fatalf("resolveZoneOwnerAccountID with null AccountID = (%q, %v), want (\"\", nil)", accID, err)
		}
	})
}

func TestZoneContextProviderThreadsCallerAccountID(t *testing.T) {
	svc := &Service{}
	var seenAccountID string
	svc.SetZoneContextProvider(func(_ context.Context, tenantID, accountID, agentActorID string) ([]ZoneKnowledgeSource, error) {
		seenAccountID = accountID
		if strings.TrimSpace(accountID) == "" {
			return nil, nil
		}
		if accountID == "acc_alice" {
			return []ZoneKnowledgeSource{{
				ID:         "pzone_ctx_alice",
				SourceKind: "document",
				Title:      "Alice Private",
				DocumentID: "doc_alice",
				Excerpt:    "SECRET_SALARY_ALICE_999K",
			}}, nil
		}
		return []ZoneKnowledgeSource{{
			ID:         "pzone_ctx_bob",
			SourceKind: "document",
			Title:      "Bob Note",
			DocumentID: "doc_bob",
			Excerpt:    "BOB_CONTEXT",
		}}, nil
	})

	provider := svc.getZoneContextProvider()
	if provider == nil {
		t.Fatal("expected configured ZoneContextProvider")
	}

	regAlice := store.GetAgentRegistrationForIdentityByExternalIDRow{
		TenantID:                 "ten_1",
		ActorID:                  "agent_shared",
		AgentType:                "general",
		CreatedByActorID:         "human_alice",
		UserArtifactOwnerActorID: pgtype.Text{String: "human_alice", Valid: true},
	}
	ownerAcc, err := svc.resolveZoneOwnerAccountID(context.Background(), regAlice, store.Actor{
		ID:        "human_alice",
		Kind:      "human",
		AccountID: pgtype.Text{String: "acc_alice", Valid: true},
	})
	if err != nil || ownerAcc != "acc_alice" {
		t.Fatalf("resolveZoneOwnerAccountID = (%q, %v), want (acc_alice, nil)", ownerAcc, err)
	}
	sources, err := provider(context.Background(), regAlice.TenantID, ownerAcc, regAlice.ActorID)
	if err != nil || seenAccountID != "acc_alice" || len(sources) != 1 || sources[0].DocumentID != "doc_alice" {
		t.Fatalf("unexpected Alice zone sources: seenAccount=%q sources=%+v err=%v", seenAccountID, sources, err)
	}
	merged := mergeZoneKnowledgeSources(nil, sources)
	if merged == nil || len(*merged) != 1 || (*merged)[0].Excerpt == nil || *(*merged)[0].Excerpt != "SECRET_SALARY_ALICE_999K" {
		t.Fatalf("unexpected merged KnowledgeSources: %+v", merged)
	}
}
