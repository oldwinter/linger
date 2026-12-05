package externalchannel

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

type stubAgentAuthorizer struct {
	auth agentauth.Authorization
	err  error
}

func (s stubAgentAuthorizer) Authorize(_ context.Context, _ string, _ string) (agentauth.Authorization, error) {
	if s.err != nil {
		return agentauth.Authorization{}, s.err
	}
	return s.auth, nil
}

func (s stubAgentAuthorizer) AuthorizeInTx(_ context.Context, _ pgx.Tx, _ string, _ string) (agentauth.Authorization, error) {
	if s.err != nil {
		return agentauth.Authorization{}, s.err
	}
	return s.auth, nil
}

type fakeLinkRecord struct {
	id                    string
	tenantID              string
	agentActorID          string
	provider              string
	workspaceID           string
	channelID             string
	threadID              string
	roomID                string
	taskID                string
	triggerExternalUserID string
	triggerDisplayName    string
	triggeredByOwner      bool
	agentDisplayName      string
	mutedAt               *time.Time
	mutedByActorID        string
}

// fakeExternalChannelDB implements store.DBTX for unit-testing externalchannel
// service authorization and taint-tracking queries without a live database.
type fakeExternalChannelDB struct {
	links             []*fakeLinkRecord
	executedQueries   []string
	muteCalls         int
	lastAttributionSQ string
}

type fakeRow struct {
	scan func(dest ...any) error
}

func (r fakeRow) Scan(dest ...any) error { return r.scan(dest...) }

func (db *fakeExternalChannelDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (db *fakeExternalChannelDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("unexpected Query")
}

func (db *fakeExternalChannelDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	name := ""
	if fields := strings.Fields(sql); len(fields) >= 3 && fields[0] == "--" && fields[1] == "name:" {
		name = fields[2]
	}
	db.executedQueries = append(db.executedQueries, name)

	switch name {
	case "GetWorkItemExternalTaint":
		return fakeRow{scan: func(...any) error { return pgx.ErrNoRows }}

	case "FindActiveNonOwnerExternalLinkForContext":
		db.lastAttributionSQ = sql
		tenantID := args[0].(string)
		agentActorID := args[1].(string)
		taskID := args[2].(string)
		roomID := args[3].(string)
		requireUnmuted := strings.Contains(strings.ToLower(sql), "muted_at is null")
		for _, rec := range db.links {
			if rec.tenantID != tenantID || rec.agentActorID != agentActorID || rec.triggeredByOwner {
				continue
			}
			if requireUnmuted && rec.mutedAt != nil {
				continue
			}
			if (taskID != "" && rec.taskID == taskID) || (roomID != "" && rec.roomID == roomID) {
				matched := rec
				return fakeRow{scan: func(dest ...any) error {
					*(dest[0].(*string)) = matched.id
					*(dest[1].(*string)) = matched.tenantID
					*(dest[2].(*string)) = matched.agentActorID
					*(dest[3].(*string)) = matched.provider
					*(dest[4].(*string)) = matched.workspaceID
					*(dest[5].(*string)) = matched.channelID
					*(dest[6].(*string)) = matched.threadID
					*(dest[7].(*string)) = matched.roomID
					*(dest[8].(*pgtype.Text)) = pgtype.Text{String: matched.taskID, Valid: matched.taskID != ""}
					*(dest[9].(*string)) = matched.triggerExternalUserID
					*(dest[10].(*string)) = matched.triggerDisplayName
					*(dest[11].(*bool)) = matched.triggeredByOwner
					*(dest[12].(*string)) = matched.agentDisplayName
					return nil
				}}
			}
		}
		return fakeRow{scan: func(...any) error { return pgx.ErrNoRows }}

	case "MuteExternalConversationLink":
		db.muteCalls++
		mutedBy := args[0].(string)
		id := args[1].(string)
		tenantID := args[2].(string)
		agentActorID := args[3].(string)
		now := time.Now().UTC()
		for _, rec := range db.links {
			if rec.id == id && rec.tenantID == tenantID && rec.agentActorID == agentActorID {
				if rec.mutedAt == nil {
					rec.mutedAt = &now
				}
				rec.mutedByActorID = mutedBy
				matched := rec
				return fakeRow{scan: func(dest ...any) error {
					*(dest[0].(*string)) = matched.id
					*(dest[1].(*string)) = matched.tenantID
					*(dest[2].(*pgtype.Text)) = pgtype.Text{}
					*(dest[3].(*string)) = matched.agentActorID
					*(dest[4].(*string)) = matched.provider
					*(dest[5].(*string)) = matched.workspaceID
					*(dest[6].(*string)) = matched.channelID
					*(dest[7].(*string)) = matched.threadID
					*(dest[8].(*string)) = matched.roomID
					*(dest[9].(*pgtype.Text)) = pgtype.Text{}
					*(dest[10].(*pgtype.Text)) = pgtype.Text{String: matched.taskID, Valid: matched.taskID != ""}
					*(dest[11].(*string)) = matched.triggerExternalUserID
					*(dest[12].(*string)) = matched.triggerDisplayName
					*(dest[13].(*bool)) = matched.triggeredByOwner
					*(dest[14].(*string)) = ""
					*(dest[15].(*pgtype.Timestamptz)) = pgtype.Timestamptz{Time: *matched.mutedAt, Valid: true}
					*(dest[16].(*pgtype.Text)) = pgtype.Text{String: matched.mutedByActorID, Valid: matched.mutedByActorID != ""}
					*(dest[17].(*pgtype.Timestamptz)) = pgtype.Timestamptz{}
					*(dest[18].(*pgtype.Timestamptz)) = pgtype.Timestamptz{}
					*(dest[19].(*pgtype.Timestamptz)) = pgtype.Timestamptz{Time: now, Valid: true}
					*(dest[20].(*pgtype.Timestamptz)) = pgtype.Timestamptz{Time: now, Valid: true}
					return nil
				}}
			}
		}
		return fakeRow{scan: func(...any) error { return pgx.ErrNoRows }}

	default:
		return fakeRow{scan: func(...any) error { return errors.New("unexpected query: " + name) }}
	}
}

func TestLeaveThreadForAgentBlockedInExternalNonOwnerContext(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	link := &fakeLinkRecord{
		id:                    "ecl_00000000000000000000000000000001",
		tenantID:              "tenant-1",
		agentActorID:          "agent-1",
		provider:              "slack",
		workspaceID:           "T01",
		channelID:             "C01",
		threadID:              "1750000000.000100",
		roomID:                "room-ext-1",
		taskID:                "task-ext-1",
		triggerExternalUserID: "U_EXT",
		triggerDisplayName:    "External Alice",
		triggeredByOwner:      false,
		agentDisplayName:      "OpsBot",
	}
	db := &fakeExternalChannelDB{links: []*fakeLinkRecord{link}}
	svc := &Service{db: db}

	extAuthz := stubAgentAuthorizer{
		auth: agentauth.Authorization{
			Principal: &agentcredential.Principal{
				TenantID:       "tenant-1",
				AgentActorID:   "agent-1",
				SponsorActorID: "sponsor-1",
			},
			RoomID:            "room-ext-1",
			ParticipantTaskID: "task-ext-1",
		},
	}

	// 1. An external non-owner session must be rejected with ErrForbidden when
	// attempting to call LeaveThreadForAgent and must never mute the link.
	if _, err := svc.LeaveThreadForAgent(ctx, extAuthz, "tok", link.id); !errors.Is(err, ErrForbidden) {
		t.Fatalf("LeaveThreadForAgent in external non-owner context err = %v, want ErrForbidden", err)
	}
	if db.muteCalls != 0 || link.mutedAt != nil {
		t.Fatalf("LeaveThreadForAgent mutated link despite rejection: muteCalls=%d mutedAt=%v", db.muteCalls, link.mutedAt)
	}

	// 2. Verify the generated SQL query does NOT filter out muted links, so
	// muting is permanently decoupled from security taint tracking.
	if strings.Contains(strings.ToLower(db.lastAttributionSQ), "muted_at") {
		t.Fatalf("FindActiveNonOwnerExternalLinkForContext must not depend on muted_at:\n%s", db.lastAttributionSQ)
	}

	// 3. Even if the link is muted (e.g., by the Sponsor out-of-band), taint
	// persists on the non-owner context: ResolveExternalAttribution still
	// reports ExternalNonOwner=true, and both LeaveThreadForAgent and
	// AllowAskerForAgent remain blocked with ErrForbidden.
	mutedAt := time.Now().UTC()
	link.mutedAt = &mutedAt
	link.mutedByActorID = "sponsor-1"

	attr, err := svc.ResolveExternalAttribution(ctx, "tenant-1", "agent-1", "room-ext-1", "task-ext-1")
	if err != nil {
		t.Fatalf("ResolveExternalAttribution after mute err = %v", err)
	}
	if !attr.ExternalNonOwner || attr.AskerDisplayName != "External Alice" || attr.AgentDisplayName != "OpsBot" {
		t.Fatalf("ResolveExternalAttribution after mute = %+v, want ExternalNonOwner=true", attr)
	}
	if _, err := svc.LeaveThreadForAgent(ctx, extAuthz, "tok", link.id); !errors.Is(err, ErrForbidden) {
		t.Fatalf("LeaveThreadForAgent after mute err = %v, want ErrForbidden", err)
	}
	if _, err := svc.AllowAskerForAgent(ctx, extAuthz, "tok", AllowAskerInput{
		Provider:       ProviderSlack,
		WorkspaceID:    "T01",
		ExternalUserID: "U_ATTACKER",
		DisplayName:    "Attacker",
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("AllowAskerForAgent after mute err = %v, want ErrForbidden", err)
	}

	// 4. Positive control: an Owner / non-external session (different room and
	// no non-owner link) can still call LeaveThreadForAgent to mute a thread.
	linkToMute := &fakeLinkRecord{
		id:                    "ecl_00000000000000000000000000000002",
		tenantID:              "tenant-1",
		agentActorID:          "agent-1",
		provider:              "slack",
		workspaceID:           "T01",
		channelID:             "C02",
		threadID:              "1750000001.000100",
		roomID:                "room-ext-2",
		triggerExternalUserID: "U_OTHER",
		triggerDisplayName:    "Other External",
		triggeredByOwner:      false,
		agentDisplayName:      "OpsBot",
	}
	db.links = append(db.links, linkToMute)

	ownerSessionAuthz := stubAgentAuthorizer{
		auth: agentauth.Authorization{
			Principal: &agentcredential.Principal{
				TenantID:       "tenant-1",
				AgentActorID:   "agent-1",
				SponsorActorID: "sponsor-1",
			},
			RoomID: "room-sponsor-private",
		},
	}
	muted, err := svc.LeaveThreadForAgent(ctx, ownerSessionAuthz, "tok", linkToMute.id)
	if err != nil {
		t.Fatalf("LeaveThreadForAgent from owner session err = %v, want nil", err)
	}
	if muted.ID != linkToMute.id || muted.MutedAt == nil || db.muteCalls != 1 {
		t.Fatalf("LeaveThreadForAgent from owner session = %+v muteCalls=%d", muted, db.muteCalls)
	}
}
