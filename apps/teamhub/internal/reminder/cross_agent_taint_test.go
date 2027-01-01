package reminder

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

func TestCrossAgentRoutineWritesBlockedInExternalNonOwnerContext(t *testing.T) {
	t.Parallel()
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

	// Cross-Agent reads must also fail closed in external non-Owner contexts (#1296).
	if got, err := validateCrossAgentContext(taintedRoomAuth, "actor_specialist"); !errors.Is(err, ErrForbidden) || got != "" {
		t.Fatalf("validateCrossAgentContext(tainted read) = (%q, %v), want (\"\", ErrForbidden)", got, err)
	}

	svc := &Service{}
	if _, err := svc.ListForTargetAgent(t.Context(), taintedRoomAuth, "actor_specialist", "", 10); !errors.Is(err, ErrForbidden) {
		t.Fatalf("ListForTargetAgent(tainted) = %v, want ErrForbidden", err)
	}
	if _, err := svc.GetForTargetAgent(t.Context(), taintedRoomAuth, "actor_specialist", "rem_1"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("GetForTargetAgent(tainted) = %v, want ErrForbidden", err)
	}
}

func TestCrossAgentWatchPRValidationBoundaries(t *testing.T) {
	t.Parallel()

	svc := &Service{}
	baseAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_acme",
			AgentActorID:   "actor_general_caller",
			AgentID:        "agent_general_caller",
			AgentType:      "general",
			SponsorActorID: "actor_owner",
		},
		Target: agentauth.Target{Kind: "room", ID: "room_1"},
		RoomID: "room_1",
	}

	// Task Context is blocked for both upsert and stop.
	taskAuth := baseAuth
	taskAuth.ParticipantTaskID = "task_1"
	taskAuth.Target = agentauth.Target{Kind: "task", ID: "task_1"}
	if _, err := svc.UpsertWatchPRForTargetAgent(t.Context(), taskAuth, "actor_target", "k1", []byte{1}, WatchPRUpsertInput{PR: "oldwinter/linger#42"}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("UpsertWatchPRForTargetAgent(task) err=%v want ErrForbidden", err)
	}
	if _, err := svc.StopWatchPRForTargetAgent(t.Context(), taskAuth, "actor_target", "k1", []byte{1}, WatchPRStopInput{PR: "oldwinter/linger#42"}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("StopWatchPRForTargetAgent(task) err=%v want ErrForbidden", err)
	}

	// External non-Owner tainted context is blocked for both upsert and stop.
	taintedAuth := baseAuth
	taintedAuth.ExternalAttribution = agentauth.ExternalAttribution{ExternalNonOwner: true, AskerDisplayName: "External"}
	if _, err := svc.UpsertWatchPRForTargetAgent(t.Context(), taintedAuth, "actor_target", "k1", []byte{1}, WatchPRUpsertInput{PR: "oldwinter/linger#42"}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("UpsertWatchPRForTargetAgent(tainted) err=%v want ErrForbidden", err)
	}
	if _, err := svc.StopWatchPRForTargetAgent(t.Context(), taintedAuth, "actor_target", "k1", []byte{1}, WatchPRStopInput{PR: "oldwinter/linger#42"}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("StopWatchPRForTargetAgent(tainted) err=%v want ErrForbidden", err)
	}

	// Mentioning a third-party actor instead of targetAgentActorID or "self" is rejected.
	otherActor := "actor_unauthorized_other"
	if _, err := svc.UpsertWatchPRForTargetAgent(t.Context(), baseAuth, "actor_target", "k1", []byte{1}, WatchPRUpsertInput{
		PR:             "oldwinter/linger#42",
		MentionActorID: &otherActor,
	}); !errors.Is(err, ErrMentionInvalid) {
		t.Fatalf("UpsertWatchPRForTargetAgent(other mention) err=%v want ErrMentionInvalid", err)
	}

	// Invalid PR reference is rejected before touching the pool.
	if _, err := svc.UpsertWatchPRForTargetAgent(t.Context(), baseAuth, "actor_target", "k1", []byte{1}, WatchPRUpsertInput{PR: "not-a-pr"}); !errors.Is(err, ErrWatchPRInvalid) {
		t.Fatalf("UpsertWatchPRForTargetAgent(invalid pr) err=%v want ErrWatchPRInvalid", err)
	}
	if _, err := svc.StopWatchPRForTargetAgent(t.Context(), baseAuth, "actor_target", "k1", []byte{1}, WatchPRStopInput{PR: "not-a-pr"}); !errors.Is(err, ErrWatchPRInvalid) {
		t.Fatalf("StopWatchPRForTargetAgent(invalid pr) err=%v want ErrWatchPRInvalid", err)
	}
}

type stubCrossAgentDB struct {
	queryRowFn func(ctx context.Context, sql string, args ...any) pgx.Row
}

func (s stubCrossAgentDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, nil
}

func (s stubCrossAgentDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, nil
}

func (s stubCrossAgentDB) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	return s.queryRowFn(ctx, sql, args...)
}

type stubCrossAgentRow struct {
	scanFn func(dest ...any) error
}

func (r stubCrossAgentRow) Scan(dest ...any) error {
	return r.scanFn(dest...)
}

func TestResolveSponsorSpecialistAuthorizationMatrix(t *testing.T) {
	t.Parallel()

	makeQueries := func(sponsorInRoom bool, targetStatus, targetType, targetSponsor string) *store.Queries {
		return store.New(stubCrossAgentDB{
			queryRowFn: func(_ context.Context, sql string, args ...any) pgx.Row {
				switch {
				case strings.Contains(sql, "ResolveReminderAgentRoomAuthority"):
					return stubCrossAgentRow{scanFn: func(dest ...any) error {
						*(dest[0].(*string)) = "tenant_acme"
						*(dest[1].(*string)) = "actor_caller"
						*(dest[2].(*string)) = "member"
						*(dest[3].(*bool)) = false
						return nil
					}}
				case strings.Contains(sql, "IsActiveRoomMember"):
					return stubCrossAgentRow{scanFn: func(dest ...any) error {
						*(dest[0].(*bool)) = sponsorInRoom
						return nil
					}}
				case strings.Contains(sql, "GetAgentRegistrationByActor"):
					return stubCrossAgentRow{scanFn: func(dest ...any) error {
						*(dest[0].(*string)) = "actor_target"
						*(dest[1].(*string)) = "tenant_acme"
						*(dest[3].(*string)) = targetStatus
						*(dest[13].(*string)) = targetSponsor
						*(dest[15].(*string)) = targetType
						return nil
					}}
				case strings.Contains(sql, "GetActor"):
					actorID, _ := args[0].(string)
					return stubCrossAgentRow{scanFn: func(dest ...any) error {
						*(dest[0].(*string)) = actorID
						*(dest[1].(*string)) = "tenant_acme"
						if actorID == "actor_owner" {
							*(dest[2].(*string)) = "human"
							*(dest[3].(*string)) = "Alice"
							*(dest[4].(*pgtype.Text)) = pgtype.Text{String: "acct_alice", Valid: true}
						} else {
							*(dest[2].(*string)) = "agent"
							*(dest[3].(*string)) = "PR Watcher"
						}
						return nil
					}}
				default:
					return stubCrossAgentRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
				}
			},
		})
	}

	auth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_acme",
			AgentActorID:   "actor_caller",
			AgentID:        "agent_caller",
			AgentType:      "general",
			SponsorActorID: "actor_owner",
		},
		Target: agentauth.Target{Kind: "room", ID: "room_1"},
		RoomID: "room_1",
	}

	// Legitimate cross-Agent (same Sponsor, active general target, Sponsor in Room).
	resolved, err := resolveSponsorSpecialistInTx(t.Context(), makeQueries(true, "active", "general", "actor_owner"), auth, "actor_target")
	if err != nil {
		t.Fatalf("legitimate cross-agent failed: %v", err)
	}
	if resolved.sponsor.ID != "actor_owner" || resolved.targetActor.ID != "actor_target" {
		t.Fatalf("unexpected resolved actors: %+v", resolved)
	}

	// Unauthorized cross-Agent cases must all fail with ErrForbidden.
	forbiddenCases := []struct {
		name          string
		sponsorInRoom bool
		status        string
		agentType     string
		sponsor       string
	}{
		{"different sponsor", true, "active", "general", "actor_other_human"},
		{"target is anotherme", true, "active", "anotherme", "actor_owner"},
		{"target is inactive", true, "archived", "general", "actor_owner"},
		{"sponsor not in room", false, "active", "general", "actor_owner"},
	}
	for _, tc := range forbiddenCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := resolveSponsorSpecialistInTx(t.Context(), makeQueries(tc.sponsorInRoom, tc.status, tc.agentType, tc.sponsor), auth, "actor_target"); !errors.Is(err, ErrForbidden) {
				t.Fatalf("%s: err=%v want ErrForbidden", tc.name, err)
			}
		})
	}
}

func TestResolveSponsorSpecialistAnotherMeUsesUserArtifactOwnerNotCreator(t *testing.T) {
	t.Parallel()

	makeQueries := func(targetSponsor string, sponsorInRoom map[string]bool) *store.Queries {
		return store.New(stubCrossAgentDB{
			queryRowFn: func(_ context.Context, sql string, args ...any) pgx.Row {
				switch {
				case strings.Contains(sql, "ResolveReminderAgentRoomAuthority"):
					return stubCrossAgentRow{scanFn: func(dest ...any) error {
						*(dest[0].(*string)) = "tenant_acme"
						*(dest[1].(*string)) = "actor_bob_anotherme"
						*(dest[2].(*string)) = "member"
						*(dest[3].(*bool)) = false
						return nil
					}}
				case strings.Contains(sql, "IsActiveRoomMember"):
					actorID, _ := args[2].(string)
					return stubCrossAgentRow{scanFn: func(dest ...any) error {
						*(dest[0].(*bool)) = sponsorInRoom[actorID]
						return nil
					}}
				case strings.Contains(sql, "GetAgentRegistrationByActor"):
					return stubCrossAgentRow{scanFn: func(dest ...any) error {
						*(dest[0].(*string)) = "actor_target"
						*(dest[1].(*string)) = "tenant_acme"
						*(dest[3].(*string)) = "active"
						*(dest[13].(*string)) = targetSponsor
						*(dest[15].(*string)) = "general"
						return nil
					}}
				case strings.Contains(sql, "GetActor"):
					actorID, _ := args[0].(string)
					return stubCrossAgentRow{scanFn: func(dest ...any) error {
						*(dest[0].(*string)) = actorID
						*(dest[1].(*string)) = "tenant_acme"
						if actorID == "actor_bob" || actorID == "actor_admin" {
							*(dest[2].(*string)) = "human"
							*(dest[3].(*string)) = actorID
							*(dest[4].(*pgtype.Text)) = pgtype.Text{String: "acct_" + actorID, Valid: true}
						} else {
							*(dest[2].(*string)) = "agent"
							*(dest[3].(*string)) = "Specialist"
						}
						return nil
					}}
				default:
					return stubCrossAgentRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
				}
			},
		})
	}

	// Simulate an admin-provisioned AnotherMe for Bob even if a caller constructed
	// SponsorActorID=actor_admin: effectiveCrossAgentSponsorActorID MUST strictly
	// use UserArtifactOwnerActorID (actor_bob), never actor_admin (#1297).
	bobAnotherMe := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_acme",
			AgentActorID:             "actor_bob_anotherme",
			AgentID:                  "agent_bob_anotherme",
			AgentType:                "anotherme",
			UserArtifactOwnerActorID: "actor_bob",
			SponsorActorID:           "actor_admin",
		},
		Target: agentauth.Target{Kind: "room", ID: "room_shared"},
		RoomID: "room_shared",
	}

	// Must REJECT Admin's private specialist even when both Admin and Bob are in room_shared.
	bothInRoom := map[string]bool{"actor_admin": true, "actor_bob": true}
	if _, err := resolveSponsorSpecialistInTx(t.Context(), makeQueries("actor_admin", bothInRoom), bobAnotherMe, "actor_target"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("admin-provisioned AnotherMe accessing Admin specialist: err=%v want ErrForbidden", err)
	}

	// Must ALLOW Bob's own specialist when Bob is in room_shared.
	resolved, err := resolveSponsorSpecialistInTx(t.Context(), makeQueries("actor_bob", bothInRoom), bobAnotherMe, "actor_target")
	if err != nil {
		t.Fatalf("admin-provisioned AnotherMe accessing Bob's own specialist failed: %v", err)
	}
	if resolved.sponsor.ID != "actor_bob" {
		t.Fatalf("resolved sponsor = %q, want actor_bob", resolved.sponsor.ID)
	}

	// Must REJECT if UserArtifactOwnerActorID is empty (never fall back to SponsorActorID).
	noOwnerAnotherMe := bobAnotherMe
	noOwnerAnotherMe.Principal = &agentcredential.Principal{
		TenantID:       "tenant_acme",
		AgentActorID:   "actor_bob_anotherme",
		AgentID:        "agent_bob_anotherme",
		AgentType:      "anotherme",
		SponsorActorID: "actor_admin",
	}
	if _, err := resolveSponsorSpecialistInTx(t.Context(), makeQueries("actor_admin", bothInRoom), noOwnerAnotherMe, "actor_target"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("anotherme without UserArtifactOwnerActorID: err=%v want ErrForbidden", err)
	}
}

type stubCrossAgentTx struct {
	pgx.Tx
	queryRowFn func(ctx context.Context, sql string, args ...any) pgx.Row
}

func (s stubCrossAgentTx) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	return s.queryRowFn(ctx, sql, args...)
}

func TestCrossAgentReadRejectsActiveNonOwnerExternalLinkInTx(t *testing.T) {
	t.Parallel()

	tx := stubCrossAgentTx{
		queryRowFn: func(_ context.Context, sql string, _ ...any) pgx.Row {
			if strings.Contains(sql, "FROM agent_access_credentials") {
				return stubCrossAgentRow{scanFn: func(dest ...any) error {
					if len(dest) != 5 {
						return errors.New("unexpected agent_access_credentials scan column count")
					}
					*(dest[0].(*string)) = "general"
					*(dest[1].(*string)) = ""
					*(dest[2].(*string)) = ""
					*(dest[3].(*string)) = "actor_owner"
					*(dest[4].(*string)) = ""
					return nil
				}}
			}
			return stubCrossAgentRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
		},
	}
	queries := store.New(stubCrossAgentDB{
		queryRowFn: func(_ context.Context, sql string, _ ...any) pgx.Row {
			if strings.Contains(sql, "FindActiveNonOwnerExternalLinkForContext") {
				return stubCrossAgentRow{scanFn: func(dest ...any) error {
					*(dest[0].(*string)) = "ext_link_1"
					*(dest[1].(*string)) = "slack"
					*(dest[2].(*string)) = "External Guest"
					return nil
				}}
			}
			return stubCrossAgentRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
		},
	})
	cleanAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_acme",
			AgentActorID:   "actor_caller",
			AgentID:        "agent_caller",
			AgentType:      "general",
			SponsorActorID: "actor_owner",
		},
		Target: agentauth.Target{Kind: "room", ID: "room_ext"},
		RoomID: "room_ext",
	}
	if _, err := resolveCrossAgentTargetDirectRoomReadTx(t.Context(), tx, queries, cleanAuth, "actor_target"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("resolveCrossAgentTargetDirectRoomReadTx with active external link: err=%v want ErrForbidden", err)
	}
}
