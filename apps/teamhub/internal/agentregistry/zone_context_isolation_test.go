package agentregistry

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestResolveZoneOwnerActorIDAndFailClosedOwnership(t *testing.T) {
	noOtherHuman := func(_ context.Context, _, _, _ string) (bool, error) {
		return false, nil
	}
	hasOtherHuman := func(_ context.Context, _, _, _ string) (bool, error) {
		return true, nil
	}

	t.Run("sponsor-scoped general agent uses bound user_artifact_owner_actor_id", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			AgentType:                "general",
			VisibilityScope:          "sponsor",
			CreatedByActorID:         "human_alice",
			UserArtifactOwnerActorID: pgtype.Text{String: "human_alice", Valid: true},
		}
		if got := resolveZoneOwnerActorID(reg); got != "human_alice" {
			t.Fatalf("resolveZoneOwnerActorID = %q, want human_alice", got)
		}
	})

	t.Run("workspace-shared general agent fails closed even with user_artifact_owner_actor_id set", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			TenantID:                 "ten_1",
			ActorID:                  "agent_shared",
			AgentType:                "general",
			VisibilityScope:          "workspace",
			CreatedByActorID:         "human_alice",
			UserArtifactOwnerActorID: pgtype.Text{String: "human_alice", Valid: true},
		}
		if got := resolveZoneOwnerActorID(reg); got != "" {
			t.Fatalf("resolveZoneOwnerActorID for workspace-shared agent = %q, want empty", got)
		}
		svc := &Service{agentSharedRoomCheck: noOtherHuman}
		accID, err := svc.resolveZoneOwnerAccountID(context.Background(), reg, store.Actor{
			ID:        "human_alice",
			Kind:      "human",
			AccountID: pgtype.Text{String: "acc_alice", Valid: true},
		})
		if err != nil || accID != "" {
			t.Fatalf("resolveZoneOwnerAccountID for workspace-shared agent = (%q, %v), want (\"\", nil)", accID, err)
		}
	})

	t.Run("blank visibility_scope fails closed with empty owner", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			AgentType:                "general",
			CreatedByActorID:         "human_alice",
			UserArtifactOwnerActorID: pgtype.Text{String: "human_alice", Valid: true},
		}
		if got := resolveZoneOwnerActorID(reg); got != "" {
			t.Fatalf("resolveZoneOwnerActorID with blank visibility_scope = %q, want empty", got)
		}
	})

	t.Run("detached ownerless sponsor agent fails closed with empty owner", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			AgentType:        "general",
			CreatedByActorID: "human_alice",
			VisibilityScope:  "sponsor",
		}
		if got := resolveZoneOwnerActorID(reg); got != "" {
			t.Fatalf("resolveZoneOwnerActorID for ownerless agent = %q, want empty", got)
		}
		svc := &Service{agentSharedRoomCheck: noOtherHuman}
		accID, err := svc.resolveZoneOwnerAccountID(context.Background(), reg, store.Actor{
			ID:        "human_alice",
			Kind:      "human",
			AccountID: pgtype.Text{String: "acc_alice", Valid: true},
		})
		if err != nil || accID != "" {
			t.Fatalf("resolveZoneOwnerAccountID for ownerless agent = (%q, %v), want (\"\", nil)", accID, err)
		}
	})

	t.Run("self-owned sponsor anotherme resolves represented human owner", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			AgentType:                "anotherme",
			VisibilityScope:          "sponsor",
			CreatedByActorID:         "human_bob",
			RepresentedHumanActorID:  pgtype.Text{String: "human_bob", Valid: true},
			UserArtifactOwnerActorID: pgtype.Text{String: "human_bob", Valid: true},
		}
		if got := resolveZoneOwnerActorID(reg); got != "human_bob" {
			t.Fatalf("resolveZoneOwnerActorID for self-owned sponsor anotherme = %q, want human_bob", got)
		}
	})

	t.Run("admin-provisioned anotherme with distinct sponsor fails closed", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			AgentType:                "anotherme",
			VisibilityScope:          "sponsor",
			CreatedByActorID:         "human_admin_alice",
			RepresentedHumanActorID:  pgtype.Text{String: "human_bob", Valid: true},
			UserArtifactOwnerActorID: pgtype.Text{String: "human_bob", Valid: true},
		}
		if got := resolveZoneOwnerActorID(reg); got != "" {
			t.Fatalf("resolveZoneOwnerActorID for admin-provisioned anotherme = %q, want empty", got)
		}
	})

	t.Run("workspace-scoped anotherme fails closed with empty owner", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			AgentType:                "anotherme",
			VisibilityScope:          "workspace",
			CreatedByActorID:         "human_bob",
			RepresentedHumanActorID:  pgtype.Text{String: "human_bob", Valid: true},
			UserArtifactOwnerActorID: pgtype.Text{String: "human_bob", Valid: true},
		}
		if got := resolveZoneOwnerActorID(reg); got != "" {
			t.Fatalf("resolveZoneOwnerActorID for workspace anotherme = %q, want empty", got)
		}
	})

	t.Run("exclusive sponsor agent returns sponsor account id", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			TenantID:                 "ten_1",
			ActorID:                  "agent_personal",
			AgentType:                "general",
			VisibilityScope:          "sponsor",
			CreatedByActorID:         "human_alice",
			UserArtifactOwnerActorID: pgtype.Text{String: "human_alice", Valid: true},
		}
		svc := &Service{agentSharedRoomCheck: noOtherHuman}
		accID, err := svc.resolveZoneOwnerAccountID(context.Background(), reg, store.Actor{
			ID:        "human_alice",
			Kind:      "human",
			AccountID: pgtype.Text{String: "acc_alice", Valid: true},
		})
		if err != nil || accID != "acc_alice" {
			t.Fatalf("resolveZoneOwnerAccountID = (%q, %v), want (acc_alice, nil)", accID, err)
		}
	})

	t.Run("sponsor agent sharing room with another human fails closed", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			TenantID:                 "ten_1",
			ActorID:                  "agent_room_shared",
			AgentType:                "general",
			VisibilityScope:          "sponsor",
			CreatedByActorID:         "human_alice",
			UserArtifactOwnerActorID: pgtype.Text{String: "human_alice", Valid: true},
		}
		svc := &Service{agentSharedRoomCheck: hasOtherHuman}
		accID, err := svc.resolveZoneOwnerAccountID(context.Background(), reg, store.Actor{
			ID:        "human_alice",
			Kind:      "human",
			AccountID: pgtype.Text{String: "acc_alice", Valid: true},
		})
		if err != nil || accID != "" {
			t.Fatalf("resolveZoneOwnerAccountID for room-shared sponsor agent = (%q, %v), want (\"\", nil)", accID, err)
		}
	})

	t.Run("room sharing check failure or nil pool fails closed", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			TenantID:                 "ten_1",
			ActorID:                  "agent_personal",
			AgentType:                "general",
			VisibilityScope:          "sponsor",
			CreatedByActorID:         "human_alice",
			UserArtifactOwnerActorID: pgtype.Text{String: "human_alice", Valid: true},
		}
		sponsor := store.Actor{
			ID:        "human_alice",
			Kind:      "human",
			AccountID: pgtype.Text{String: "acc_alice", Valid: true},
		}
		checkErr := errors.New("room check unavailable")
		svcErr := &Service{agentSharedRoomCheck: func(_ context.Context, _, _, _ string) (bool, error) {
			return true, checkErr
		}}
		if accID, err := svcErr.resolveZoneOwnerAccountID(context.Background(), reg, sponsor); !errors.Is(err, checkErr) || accID != "" {
			t.Fatalf("expected error and empty account on shared-room check error, got (%q, %v)", accID, err)
		}
		svcNoPool := &Service{}
		if accID, err := svcNoPool.resolveZoneOwnerAccountID(context.Background(), reg, sponsor); err != nil || accID != "" {
			t.Fatalf("expected fail-closed empty account when pool is nil, got (%q, %v)", accID, err)
		}
	})

	t.Run("non-human or missing-account sponsor fails closed", func(t *testing.T) {
		reg := store.GetAgentRegistrationForIdentityByExternalIDRow{
			AgentType:                "general",
			VisibilityScope:          "sponsor",
			CreatedByActorID:         "human_alice",
			UserArtifactOwnerActorID: pgtype.Text{String: "human_alice", Valid: true},
		}
		svc := &Service{agentSharedRoomCheck: noOtherHuman}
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
	svc := &Service{
		agentSharedRoomCheck: func(_ context.Context, _, _, _ string) (bool, error) {
			return false, nil
		},
	}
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

	// Strictly personal sponsor agent resolves owner account ID.
	regPersonal := store.GetAgentRegistrationForIdentityByExternalIDRow{
		TenantID:                 "ten_1",
		ActorID:                  "agent_personal",
		AgentType:                "general",
		VisibilityScope:          "sponsor",
		CreatedByActorID:         "human_alice",
		UserArtifactOwnerActorID: pgtype.Text{String: "human_alice", Valid: true},
	}
	ownerAcc, err := svc.resolveZoneOwnerAccountID(context.Background(), regPersonal, store.Actor{
		ID:        "human_alice",
		Kind:      "human",
		AccountID: pgtype.Text{String: "acc_alice", Valid: true},
	})
	if err != nil || ownerAcc != "acc_alice" {
		t.Fatalf("resolveZoneOwnerAccountID = (%q, %v), want (acc_alice, nil)", ownerAcc, err)
	}
	sources, err := provider(context.Background(), regPersonal.TenantID, ownerAcc, regPersonal.ActorID)
	if err != nil || seenAccountID != "acc_alice" || len(sources) != 1 || sources[0].DocumentID != "doc_alice" {
		t.Fatalf("unexpected Alice zone sources: seenAccount=%q sources=%+v err=%v", seenAccountID, sources, err)
	}
	merged := mergeZoneKnowledgeSources(nil, sources)
	if merged == nil || len(*merged) != 1 || (*merged)[0].Excerpt == nil || *(*merged)[0].Excerpt != "SECRET_SALARY_ALICE_999K" {
		t.Fatalf("unexpected merged KnowledgeSources: %+v", merged)
	}

	// Workspace-shared agent owned by Alice yields empty identity owner, while explicit
	// caller-scoped resolution for Bob still returns only Bob's own authorized sources.
	regShared := store.GetAgentRegistrationForIdentityByExternalIDRow{
		TenantID:                 "ten_1",
		ActorID:                  "agent_shared",
		AgentType:                "general",
		VisibilityScope:          "workspace",
		CreatedByActorID:         "human_alice",
		UserArtifactOwnerActorID: pgtype.Text{String: "human_alice", Valid: true},
	}
	sharedOwnerAcc, err := svc.resolveZoneOwnerAccountID(context.Background(), regShared, store.Actor{
		ID:        "human_alice",
		Kind:      "human",
		AccountID: pgtype.Text{String: "acc_alice", Valid: true},
	})
	if err != nil || sharedOwnerAcc != "" {
		t.Fatalf("expected empty owner account for workspace-shared agent, got (%q, %v)", sharedOwnerAcc, err)
	}
	bobSources, err := provider(context.Background(), regShared.TenantID, "acc_bob", regShared.ActorID)
	if err != nil || seenAccountID != "acc_bob" || len(bobSources) != 1 || bobSources[0].DocumentID != "doc_bob" {
		t.Fatalf("unexpected Bob caller-scoped zone sources: seenAccount=%q sources=%+v err=%v", seenAccountID, bobSources, err)
	}
}
