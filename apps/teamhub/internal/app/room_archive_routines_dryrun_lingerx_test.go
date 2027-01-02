package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type roomLifecycleWithRoutinesFake struct {
	*fakeAgentRoomLifecycleService
	listRoutinesFn func(ctx context.Context, authority reminder.Authority, cursor string, limit int32) (reminder.Page, error)
}

func (f *roomLifecycleWithRoutinesFake) List(
	ctx context.Context,
	authority reminder.Authority,
	cursor string,
	limit int32,
) (reminder.Page, error) {
	return f.listRoutinesFn(ctx, authority, cursor, limit)
}

func TestAppendRoomRoutineDryRunChangesCoversDeleteArchiveAndRestore(t *testing.T) {
	t.Parallel()
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	future := now.Add(2 * time.Hour)
	past := now.Add(-1 * time.Hour)

	routines := []reminder.Reminder{
		{ID: "routine_1", Name: "Daily Standup", Enabled: true, Cadence: reminder.Cadence{Kind: "daily"}, NextRunAt: &future},
		{ID: "routine_2", Name: "Launch Check", Enabled: true, Cadence: reminder.Cadence{Kind: "once", RunAt: &future}, NextRunAt: &future},
		{ID: "routine_3", Name: "Expired Ping", Enabled: true, Cadence: reminder.Cadence{Kind: "once", RunAt: &past}, NextRunAt: &past},
		{ID: "routine_4", Name: "Manual Off", Enabled: false, Cadence: reminder.Cadence{Kind: "daily"}},
	}

	delChanges := appendRoomRoutineDryRunChanges(nil, routines, "delete", nil, false, now)
	if len(delChanges) != 7 {
		t.Fatalf("expected 3 counts + 4 routines for delete, got %d", len(delChanges))
	}
	if delChanges[0].Field != "active_routine_count" || derefString(delChanges[0].Before) != "3" || derefString(delChanges[0].After) != "0" {
		t.Fatalf("unexpected active_routine_count for delete: %+v", delChanges[0])
	}
	if delChanges[2].Field != "one_time_routine_count" || derefString(delChanges[2].Before) != "2" {
		t.Fatalf("unexpected one_time_routine_count for delete: %+v", delChanges[2])
	}

	unarchChanges := appendRoomRoutineDryRunChanges(nil, routines, "unarchive", []string{"routine_2"}, false, now)
	if derefString(unarchChanges[0].After) != "1" || derefString(unarchChanges[1].After) != "3" {
		t.Fatalf("expected 1 resumed + 3 paused/expired after selective unarchive, got %+v %+v", unarchChanges[0], unarchChanges[1])
	}
	if derefString(unarchChanges[3].After) != "resumed" ||
		derefString(unarchChanges[4].After) != "kept_paused" ||
		derefString(unarchChanges[5].After) != "expired_skipped" ||
		derefString(unarchChanges[6].After) != "remains_paused" {
		t.Fatalf("unexpected per-routine restore transitions: %+v", unarchChanges[3:])
	}
}

func TestAgentRoomArchivePauseValidationAndForwarding(t *testing.T) {
	t.Parallel()
	auth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	archivedAt := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	room := sampleRoom("room_ctx", "tenant_1", "Platform Ops")
	room.ArchivedAt = &archivedAt
	roomSvc := &fakeAgentRoomLifecycleService{
		rooms: map[string]httpapi.Room{"room_ctx": room},
	}
	roomApp, _ := newInboxRoomPinsTestApp(auth, nil, roomSvc, nil)

	// Reject pause_routine_ids on archived=true.
	badArchive := invokeAgentJSON(roomApp.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
		"room_id":           "room_ctx",
		"archived":          true,
		"pause_routine_ids": []string{"routine_1"},
	})
	if badArchive.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 when archiving with pause_routine_ids, got %d body=%s", badArchive.Code, badArchive.Body.String())
	}

	// Reject conflicting keep_routines_paused + pause_routine_ids.
	conflict := invokeAgentJSON(roomApp.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
		"room_id":              "room_ctx",
		"archived":             false,
		"keep_routines_paused": true,
		"pause_routine_ids":    []string{"routine_1"},
	})
	if conflict.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on conflicting restore routine flags, got %d body=%s", conflict.Code, conflict.Body.String())
	}

	// Accept valid selective unarchive.
	okRes := invokeAgentJSON(roomApp.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
		"room_id":           "room_ctx",
		"archived":          false,
		"pause_routine_ids": []string{"routine_1", "routine_1"},
	})
	if okRes.Code != http.StatusOK {
		t.Fatalf("expected 200 on valid selective unarchive, got %d body=%s", okRes.Code, okRes.Body.String())
	}
}

func TestAgentRoomDryRunFailsClosedWhenRoutineLookupFails(t *testing.T) {
	t.Parallel()
	auth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	baseSvc := &fakeAgentRoomLifecycleService{
		rooms: map[string]httpapi.Room{
			"room_ctx": sampleRoom("room_ctx", "tenant_1", "Platform Ops"),
		},
	}
	failingSvc := &roomLifecycleWithRoutinesFake{
		fakeAgentRoomLifecycleService: baseSvc,
		listRoutinesFn: func(context.Context, reminder.Authority, string, int32) (reminder.Page, error) {
			return reminder.Page{}, errors.New("routines store unavailable")
		},
	}
	roomApp, cards := newInboxRoomPinsTestApp(auth, nil, failingSvc, nil)

	cases := []struct {
		name    string
		handler func(*App) (int, string)
	}{
		{
			name: "archive_dry_run",
			handler: func(a *App) (int, string) {
				rec := invokeAgentJSON(a.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
					"room_id":  "room_ctx",
					"archived": true,
					"dry_run":  true,
				})
				return rec.Code, rec.Body.String()
			},
		},
		{
			name: "unarchive_dry_run",
			handler: func(a *App) (int, string) {
				rec := invokeAgentJSON(a.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
					"room_id":  "room_ctx",
					"archived": false,
					"dry_run":  true,
				})
				return rec.Code, rec.Body.String()
			},
		},
		{
			name: "delete_dry_run",
			handler: func(a *App) (int, string) {
				rec := invokeAgentJSON(a.deleteAgentRoom, http.MethodPost, "/api/agent/v1/rooms/delete", map[string]any{
					"room_id": "room_ctx",
					"dry_run": true,
				})
				return rec.Code, rec.Body.String()
			},
		},
	}

	for _, tc := range cases {
		code, body := tc.handler(roomApp)
		if code != http.StatusInternalServerError {
			t.Fatalf("%s: expected 500 fail-closed on routine lookup error, got %d body=%s", tc.name, code, body)
		}
		var env teamhubagentapi.AgentApiErrorEnvelope
		if err := json.Unmarshal([]byte(body), &env); err != nil {
			t.Fatalf("%s: decode error envelope: %v body=%s", tc.name, err, body)
		}
		if env.Error.Code != teamhubagentapi.AgentApiErrorCodeInternalError {
			t.Fatalf("%s: error.code=%q want %q", tc.name, env.Error.Code, teamhubagentapi.AgentApiErrorCodeInternalError)
		}
	}
	if len(*cards) != 0 {
		t.Fatalf("dry-run failure must not create confirmation cards, got %d", len(*cards))
	}
}
