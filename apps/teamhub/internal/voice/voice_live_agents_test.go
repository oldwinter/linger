package voice

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicelive"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

func TestEffectiveAgentRegistrationOwner(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		reg  store.GetAgentRegistrationRow
		want string
	}{
		{
			name: "admin-provisioned AnotherMe resolves to user_artifact_owner_actor_id",
			reg: store.GetAgentRegistrationRow{
				AgentType:                "anotherme",
				CreatedByActorID:         "actor_alice",
				RepresentedHumanActorID:  pgtype.Text{String: "actor_bob", Valid: true},
				UserArtifactOwnerActorID: pgtype.Text{String: "actor_bob", Valid: true},
			},
			want: "actor_bob",
		},
		{
			name: "fallback AnotherMe with null user_artifact_owner resolves to represented_human_actor_id",
			reg: store.GetAgentRegistrationRow{
				AgentType:                "anotherme",
				CreatedByActorID:         "actor_alice",
				RepresentedHumanActorID:  pgtype.Text{String: "actor_bob", Valid: true},
				UserArtifactOwnerActorID: pgtype.Text{},
			},
			want: "actor_bob",
		},
		{
			name: "normal general agent with null owner fields falls back to created_by_actor_id",
			reg: store.GetAgentRegistrationRow{
				AgentType:                "general",
				CreatedByActorID:         "actor_owner",
				RepresentedHumanActorID:  pgtype.Text{},
				UserArtifactOwnerActorID: pgtype.Text{},
			},
			want: "actor_owner",
		},
		{
			name: "reassigned general agent prefers user_artifact_owner_actor_id over created_by_actor_id",
			reg: store.GetAgentRegistrationRow{
				AgentType:                "general",
				CreatedByActorID:         "actor_alice",
				RepresentedHumanActorID:  pgtype.Text{},
				UserArtifactOwnerActorID: pgtype.Text{String: "actor_bob", Valid: true},
			},
			want: "actor_bob",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := effectiveAgentRegistrationOwner(tc.reg); got != tc.want {
				t.Fatalf("effectiveAgentRegistrationOwner() = %q, want %q", got, tc.want)
			}
		})
	}
}

type fakeVoiceEffectiveOwnerRow struct {
	scan func(dest ...any) error
}

func (r fakeVoiceEffectiveOwnerRow) Scan(dest ...any) error { return r.scan(dest...) }

type fakeVoiceEffectiveOwnerDB struct {
	reg            *store.GetAgentRegistrationRow
	directRoomErr  error
	directRoomHit  bool
	computerTarget *store.GetVoiceLiveComputerTargetRow
	lastTargetArgs []any
}

func (db *fakeVoiceEffectiveOwnerDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (db *fakeVoiceEffectiveOwnerDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("unexpected Query")
}

func (db *fakeVoiceEffectiveOwnerDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	name := ""
	if fields := strings.Fields(sql); len(fields) >= 3 && fields[0] == "--" && fields[1] == "name:" {
		name = fields[2]
	}

	switch name {
	case "GetAgentRegistration":
		if db.reg == nil {
			return fakeVoiceEffectiveOwnerRow{scan: func(...any) error { return pgx.ErrNoRows }}
		}
		reg := *db.reg
		return fakeVoiceEffectiveOwnerRow{scan: func(dest ...any) error {
			*(dest[0].(*string)) = reg.ActorID
			*(dest[1].(*string)) = reg.TenantID
			*(dest[2].(*pgtype.Text)) = reg.AgentManagementID
			*(dest[3].(*string)) = reg.Status
			*(dest[4].(*string)) = reg.Instructions
			*(dest[5].(*string)) = reg.RuntimeModel
			*(dest[6].(*string)) = reg.CreatedByActorID
			*(dest[7].(*pgtype.Timestamptz)) = reg.CreatedAt
			*(dest[8].(*pgtype.Timestamptz)) = reg.UpdatedAt
			*(dest[9].(*pgtype.Text)) = reg.ComputerID
			*(dest[10].(*pgtype.Text)) = reg.LocalRuntimeType
			*(dest[11].(*pgtype.Text)) = reg.WorkspaceGrantID
			*(dest[12].(*string)) = reg.VisibilityScope
			*(dest[13].(*string)) = reg.Description
			*(dest[14].(*int64)) = reg.ConfigurationRevision
			*(dest[15].(*string)) = reg.AgentType
			*(dest[16].(*pgtype.Text)) = reg.RepresentedHumanActorID
			*(dest[17].(*pgtype.Text)) = reg.UserArtifactOwnerActorID
			*(dest[18].(*pgtype.Text)) = reg.RuntimeReasoningEffort
			*(dest[19].(*pgtype.Text)) = reg.AvatarKey
			*(dest[20].(*int64)) = reg.RuntimeConfigurationRevision
			*(dest[21].(*int64)) = reg.AssignmentRevision
			*(dest[22].(*bool)) = reg.FollowsAnotherMeRuntime
			*(dest[23].(*pgtype.Timestamptz)) = reg.ArchivedAt
			*(dest[24].(*pgtype.Text)) = reg.ArchivedByActorID
			*(dest[25].(*pgtype.Text)) = reg.HelperPurpose
			*(dest[26].(*string)) = reg.HelperRule
			return nil
		}}

	case "IsTenantDirectRoom":
		db.directRoomHit = true
		return fakeVoiceEffectiveOwnerRow{scan: func(dest ...any) error {
			if db.directRoomErr != nil {
				return db.directRoomErr
			}
			*(dest[0].(*bool)) = true
			return nil
		}}

	case "GetVoiceLiveComputerTarget":
		db.lastTargetArgs = append([]any(nil), args...)
		if db.computerTarget == nil {
			return fakeVoiceEffectiveOwnerRow{scan: func(...any) error { return pgx.ErrNoRows }}
		}
		target := *db.computerTarget
		return fakeVoiceEffectiveOwnerRow{scan: func(dest ...any) error {
			*(dest[0].(*string)) = target.AgentManagementID
			*(dest[1].(*string)) = target.ComputerID
			return nil
		}}

	default:
		return fakeVoiceEffectiveOwnerRow{scan: func(...any) error { return errors.New("unexpected query: " + name) }}
	}
}

type fakeVoiceLocalComputers struct {
	roomagent.LocalComputerManagement
}

func (*fakeVoiceLocalComputers) CallLocalBrowserTool(context.Context, roomagent.LocalBrowserToolCall) (roomagent.LocalBrowserToolResult, error) {
	return roomagent.LocalBrowserToolResult{}, nil
}

func TestCreateVoiceLiveAgentEnforcesEffectiveOwner(t *testing.T) {
	t.Parallel()

	sentinelProceed := errors.New("passed ownership guard")
	validArgs := `{"name":"Release Helper","description":"Helps with releases","prompt":"Summarize release status cleanly."}`

	cases := []struct {
		name           string
		reg            store.GetAgentRegistrationRow
		humanActorID   string
		wantDenied     bool
		wantReachCheck bool
	}{
		{
			name: "admin Alice denied on Bob AnotherMe",
			reg: store.GetAgentRegistrationRow{
				ActorID:                  "actor_bob_am",
				TenantID:                 "tenant_acme",
				Status:                   "active",
				AgentType:                "anotherme",
				CreatedByActorID:         "actor_alice",
				RepresentedHumanActorID:  pgtype.Text{String: "actor_bob", Valid: true},
				UserArtifactOwnerActorID: pgtype.Text{String: "actor_bob", Valid: true},
			},
			humanActorID:   "actor_alice",
			wantDenied:     true,
			wantReachCheck: false,
		},
		{
			name: "employee Bob allowed on admin-provisioned AnotherMe",
			reg: store.GetAgentRegistrationRow{
				ActorID:                  "actor_bob_am",
				TenantID:                 "tenant_acme",
				Status:                   "active",
				AgentType:                "anotherme",
				CreatedByActorID:         "actor_alice",
				RepresentedHumanActorID:  pgtype.Text{String: "actor_bob", Valid: true},
				UserArtifactOwnerActorID: pgtype.Text{String: "actor_bob", Valid: true},
			},
			humanActorID:   "actor_bob",
			wantDenied:     false,
			wantReachCheck: true,
		},
		{
			name: "fallback AnotherMe denies Alice and allows Bob",
			reg: store.GetAgentRegistrationRow{
				ActorID:                  "actor_bob_am",
				TenantID:                 "tenant_acme",
				Status:                   "active",
				AgentType:                "anotherme",
				CreatedByActorID:         "actor_alice",
				RepresentedHumanActorID:  pgtype.Text{String: "actor_bob", Valid: true},
				UserArtifactOwnerActorID: pgtype.Text{},
			},
			humanActorID:   "actor_bob",
			wantDenied:     false,
			wantReachCheck: true,
		},
		{
			name: "fallback AnotherMe denies provisioning Admin Alice",
			reg: store.GetAgentRegistrationRow{
				ActorID:                  "actor_bob_am",
				TenantID:                 "tenant_acme",
				Status:                   "active",
				AgentType:                "anotherme",
				CreatedByActorID:         "actor_alice",
				RepresentedHumanActorID:  pgtype.Text{String: "actor_bob", Valid: true},
				UserArtifactOwnerActorID: pgtype.Text{},
			},
			humanActorID:   "actor_alice",
			wantDenied:     true,
			wantReachCheck: false,
		},
		{
			name: "normal general agent allows creator when owner columns are null",
			reg: store.GetAgentRegistrationRow{
				ActorID:          "actor_owner_gen",
				TenantID:         "tenant_acme",
				Status:           "active",
				AgentType:        "general",
				CreatedByActorID: "actor_owner",
			},
			humanActorID:   "actor_owner",
			wantDenied:     false,
			wantReachCheck: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db := &fakeVoiceEffectiveOwnerDB{
				reg:           &tc.reg,
				directRoomErr: sentinelProceed,
			}
			svc := &Service{queries: store.New(db)}
			session := voicelive.Session{
				ID:           "voice_session_test",
				TenantID:     "tenant_acme",
				RoomID:       "room_1",
				HumanActorID: tc.humanActorID,
				Agent:        store.Actor{ID: tc.reg.ActorID},
			}
			out, err := svc.createVoiceLiveAgent(t.Context(), session, teamhubinternal.VoiceLiveToolCall{
				CallId:    "call_1",
				TurnId:    "turn_1",
				Name:      "create_agent",
				Arguments: validArgs,
			})
			if tc.wantDenied {
				if err != nil {
					t.Fatalf("createVoiceLiveAgent err = %v, want nil", err)
				}
				var payload map[string]any
				if uerr := json.Unmarshal([]byte(out), &payload); uerr != nil {
					t.Fatalf("unmarshal output %q: %v", out, uerr)
				}
				if payload["error"] != "agent_unavailable" {
					t.Fatalf("createVoiceLiveAgent output = %q, want error=agent_unavailable", out)
				}
				if db.directRoomHit {
					t.Fatal("denied caller should not proceed past ownership guard")
				}
				return
			}
			if !errors.Is(err, sentinelProceed) || !db.directRoomHit {
				t.Fatalf("createVoiceLiveAgent = (%q, %v) directRoomHit=%v, want sentinelProceed", out, err, db.directRoomHit)
			}
		})
	}
}

func TestVoiceLiveBrowserTargetRespectsQueryAuthorization(t *testing.T) {
	t.Parallel()

	session := voicelive.Session{
		ID:           "voice_session_browser",
		TenantID:     "tenant_acme",
		HumanActorID: "actor_bob",
		Agent:        store.Actor{ID: "actor_bob_am"},
	}

	// Authorized effective owner receives the computer target.
	allowDB := &fakeVoiceEffectiveOwnerDB{
		computerTarget: &store.GetVoiceLiveComputerTargetRow{
			AgentManagementID: "agent_mgmt_bob_am",
			ComputerID:        "computer_bob_1",
		},
	}
	allowSvc := &Service{
		queries:        store.New(allowDB),
		localComputers: &fakeVoiceLocalComputers{},
	}
	target, browser, ok, err := allowSvc.voiceLiveBrowserTarget(t.Context(), session)
	if err != nil || !ok || browser == nil {
		t.Fatalf("authorized voiceLiveBrowserTarget = (%+v, %v, %v), want ok=true", target, ok, err)
	}
	if target.AgentManagementID != "agent_mgmt_bob_am" || target.ComputerID != "computer_bob_1" {
		t.Fatalf("unexpected target: %+v", target)
	}
	if len(allowDB.lastTargetArgs) != 3 || allowDB.lastTargetArgs[2] != "actor_bob" {
		t.Fatalf("unexpected query args: %#v", allowDB.lastTargetArgs)
	}

	// Denied caller (pgx.ErrNoRows) gets ok=false with nil error.
	denyDB := &fakeVoiceEffectiveOwnerDB{computerTarget: nil}
	denySvc := &Service{
		queries:        store.New(denyDB),
		localComputers: &fakeVoiceLocalComputers{},
	}
	_, _, ok, err = denySvc.voiceLiveBrowserTarget(t.Context(), voicelive.Session{
		ID:           "voice_session_browser_denied",
		TenantID:     "tenant_acme",
		HumanActorID: "actor_alice",
		Agent:        store.Actor{ID: "actor_bob_am"},
	})
	if err != nil || ok {
		t.Fatalf("denied voiceLiveBrowserTarget = (ok=%v, err=%v), want ok=false err=nil", ok, err)
	}
}
