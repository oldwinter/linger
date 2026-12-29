package externalchannel

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestEffectiveAgentOwnerActorIDPrefersArtifactOwnerOverSponsor(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		auth agentauth.Authorization
		want string
	}{
		{
			name: "admin-provisioned AnotherMe uses UserArtifactOwnerActorID",
			auth: agentauth.Authorization{
				Principal: &agentcredential.Principal{
					UserArtifactOwnerActorID: "actor_bob",
					SponsorActorID:           "actor_alice",
				},
			},
			want: "actor_bob",
		},
		{
			name: "unbound general agent falls back to SponsorActorID",
			auth: agentauth.Authorization{
				Principal: &agentcredential.Principal{
					UserArtifactOwnerActorID: "",
					SponsorActorID:           "actor_owner",
				},
			},
			want: "actor_owner",
		},
		{
			name: "missing both returns empty string",
			auth: agentauth.Authorization{
				Principal: &agentcredential.Principal{},
			},
			want: "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := effectiveAgentOwnerActorID(tc.auth); got != tc.want {
				t.Fatalf("effectiveAgentOwnerActorID() = %q, want %q", got, tc.want)
			}
		})
	}
}

type fakeEffectiveOwnerAgent struct {
	actorID              string
	tenantID             string
	agentManagementID    string
	agentType            string
	visibilityScope      string
	createdByActorID     string
	representedHumanID   string
	userArtifactOwnerID  string
	displayName          string
	allowedTargetRoomsBy map[string]map[string]bool
}

func (a fakeEffectiveOwnerAgent) effectiveOwner() string {
	if a.userArtifactOwnerID != "" {
		return a.userArtifactOwnerID
	}
	if a.representedHumanID != "" {
		return a.representedHumanID
	}
	return a.createdByActorID
}

type fakeEffectiveOwnerDB struct {
	accountsToActors map[string]string
	agents           map[string]fakeEffectiveOwnerAgent
	lastRoomOwner    string
}

func (db *fakeEffectiveOwnerDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (db *fakeEffectiveOwnerDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("unexpected Query")
}

func (db *fakeEffectiveOwnerDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	name := ""
	if fields := strings.Fields(sql); len(fields) >= 3 && fields[0] == "--" && fields[1] == "name:" {
		name = fields[2]
	}

	switch name {
	case "AuthorizeExternalChannelWrite":
		agentActorID := args[0].(string)
		tenantID := args[1].(string)
		accountID := args[2].(string)
		callerID := db.accountsToActors[accountID]
		agent, ok := db.agents[agentActorID]
		if !ok || agent.tenantID != tenantID || callerID == "" || agent.effectiveOwner() != callerID {
			return fakeRow{scan: func(...any) error { return pgx.ErrNoRows }}
		}
		return fakeRow{scan: func(dest ...any) error {
			*(dest[0].(*string)) = agent.actorID
			*(dest[1].(*string)) = agent.tenantID
			*(dest[2].(*pgtype.Text)) = pgtype.Text{String: agent.agentManagementID, Valid: true}
			*(dest[3].(*string)) = agent.effectiveOwner()
			*(dest[4].(*string)) = agent.displayName
			*(dest[5].(*string)) = callerID
			return nil
		}}

	case "AuthorizeExternalChannelRead":
		agentActorID := args[0].(string)
		tenantID := args[1].(string)
		accountID := args[2].(string)
		callerID := db.accountsToActors[accountID]
		agent, ok := db.agents[agentActorID]
		if !ok || agent.tenantID != tenantID || callerID == "" {
			return fakeRow{scan: func(...any) error { return pgx.ErrNoRows }}
		}
		canRead := agent.effectiveOwner() == callerID ||
			(agent.agentType == "general" && agent.visibilityScope == "workspace")
		if !canRead {
			return fakeRow{scan: func(...any) error { return pgx.ErrNoRows }}
		}
		return fakeRow{scan: func(dest ...any) error {
			*(dest[0].(*string)) = agent.actorID
			*(dest[1].(*string)) = agent.tenantID
			*(dest[2].(*pgtype.Text)) = pgtype.Text{String: agent.agentManagementID, Valid: true}
			*(dest[3].(*string)) = agent.effectiveOwner()
			*(dest[4].(*string)) = agent.displayName
			*(dest[5].(*string)) = callerID
			return nil
		}}

	case "GetExternalChannelAgentInfo":
		agentActorID := args[0].(string)
		tenantID := args[1].(string)
		agent, ok := db.agents[agentActorID]
		if !ok || agent.tenantID != tenantID {
			return fakeRow{scan: func(...any) error { return pgx.ErrNoRows }}
		}
		return fakeRow{scan: func(dest ...any) error {
			*(dest[0].(*string)) = agent.actorID
			*(dest[1].(*string)) = agent.tenantID
			*(dest[2].(*pgtype.Text)) = pgtype.Text{String: agent.agentManagementID, Valid: true}
			*(dest[3].(*string)) = agent.effectiveOwner()
			*(dest[4].(*string)) = agent.displayName
			return nil
		}}

	case "ValidateWebhookTargetRoom":
		ownerActorID := args[0].(string)
		roomID := args[1].(string)
		db.lastRoomOwner = ownerActorID
		for _, agent := range db.agents {
			if agent.allowedTargetRoomsBy[ownerActorID][roomID] {
				return fakeRow{scan: func(dest ...any) error {
					*(dest[0].(*string)) = roomID
					return nil
				}}
			}
		}
		return fakeRow{scan: func(...any) error { return pgx.ErrNoRows }}

	default:
		return fakeRow{scan: func(...any) error { return errors.New("unexpected query: " + name) }}
	}
}

func TestAuthorizeHumanWriteAndDefaultRoomUseEffectiveOwner(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	db := &fakeEffectiveOwnerDB{
		accountsToActors: map[string]string{
			"acct_alice":   "actor_alice",
			"acct_bob":     "actor_bob",
			"acct_charlie": "actor_charlie",
		},
		agents: map[string]fakeEffectiveOwnerAgent{
			"agent_bob_anotherme": {
				actorID:             "agent_bob_anotherme",
				tenantID:            "tenant_acme",
				agentManagementID:   "mgmt_bob_am",
				agentType:           "anotherme",
				visibilityScope:     "sponsor",
				createdByActorID:    "actor_alice",
				representedHumanID:  "actor_bob",
				userArtifactOwnerID: "actor_bob",
				displayName:         "Bob AnotherMe",
				allowedTargetRoomsBy: map[string]map[string]bool{
					"actor_bob": {"room_bob_private": true},
				},
			},
			"agent_bob_anotherme_fallback": {
				actorID:             "agent_bob_anotherme_fallback",
				tenantID:            "tenant_acme",
				agentManagementID:   "mgmt_bob_am_fb",
				agentType:           "anotherme",
				visibilityScope:     "sponsor",
				createdByActorID:    "actor_alice",
				representedHumanID:  "actor_bob",
				userArtifactOwnerID: "",
				displayName:         "Bob Fallback AnotherMe",
			},
			"agent_ws_general": {
				actorID:             "agent_ws_general",
				tenantID:            "tenant_acme",
				agentManagementID:   "mgmt_ws_gen",
				agentType:           "general",
				visibilityScope:     "workspace",
				createdByActorID:    "actor_alice",
				representedHumanID:  "",
				userArtifactOwnerID: "",
				displayName:         "Shared Bot",
			},
		},
	}
	queries := store.New(db)

	// 1. Admin-provisioned AnotherMe: Bob succeeds, provisioning Admin Alice gets ErrNotFound.
	row, err := authorizeHumanWrite(ctx, queries, "acct_bob", "tenant_acme", "agent_bob_anotherme")
	if err != nil {
		t.Fatalf("Bob authorizeHumanWrite err = %v, want nil", err)
	}
	if row.SponsorActorID != "actor_bob" || row.CallerActorID != "actor_bob" {
		t.Fatalf("Bob authorizeHumanWrite row = %+v, want SponsorActorID=actor_bob CallerActorID=actor_bob", row)
	}
	if _, err := authorizeHumanWrite(ctx, queries, "acct_alice", "tenant_acme", "agent_bob_anotherme"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Admin Alice authorizeHumanWrite err = %v, want ErrNotFound", err)
	}

	// 2. Fallback case (user_artifact_owner NULL, represented_human=Bob, created_by=Alice): Bob succeeds, Alice gets ErrNotFound.
	fbRow, err := authorizeHumanWrite(ctx, queries, "acct_bob", "tenant_acme", "agent_bob_anotherme_fallback")
	if err != nil || fbRow.SponsorActorID != "actor_bob" {
		t.Fatalf("Bob fallback authorizeHumanWrite = (%+v, %v), want actor_bob nil", fbRow, err)
	}
	if _, err := authorizeHumanWrite(ctx, queries, "acct_alice", "tenant_acme", "agent_bob_anotherme_fallback"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Admin Alice fallback authorizeHumanWrite err = %v, want ErrNotFound", err)
	}

	// 3. Workspace-scoped General Agent: creator Alice writes, peer Bob gets ErrForbidden (can read, cannot write).
	if _, err := authorizeHumanWrite(ctx, queries, "acct_alice", "tenant_acme", "agent_ws_general"); err != nil {
		t.Fatalf("Alice workspace general authorizeHumanWrite err = %v, want nil", err)
	}
	if _, err := authorizeHumanWrite(ctx, queries, "acct_bob", "tenant_acme", "agent_ws_general"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("Bob workspace general authorizeHumanWrite err = %v, want ErrForbidden", err)
	}

	// 4. validateBindingDefaultRoom checks Bob's room membership (effective owner), never Alice's.
	if err := validateBindingDefaultRoom(ctx, queries, "tenant_acme", "agent_bob_anotherme", "room_bob_private"); err != nil {
		t.Fatalf("validateBindingDefaultRoom for Bob room err = %v, want nil", err)
	}
	if db.lastRoomOwner != "actor_bob" {
		t.Fatalf("validateBindingDefaultRoom checked owner %q, want actor_bob", db.lastRoomOwner)
	}
	if err := validateBindingDefaultRoom(ctx, queries, "tenant_acme", "agent_bob_anotherme", "room_alice_only"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("validateBindingDefaultRoom for Alice-only room err = %v, want ErrForbidden", err)
	}
}
