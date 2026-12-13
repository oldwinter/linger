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
