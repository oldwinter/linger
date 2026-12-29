package voice

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicelive"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

// fakeCalendar records the actual create payload at the connector boundary.
// Direct Google holds an action. An always-allow provider can write in Execute.
type fakeCalendar struct {
	mu              sync.Mutex
	connection      agentconnectedapps.ConnectedApp
	expired         bool
	fail            bool
	deny            error
	confirmedStatus string
	outcome         string
	block           <-chan struct{}
	prepared        []agentconnectedapps.ExecuteInput
	events          []map[string]any
}

func (f *fakeCalendar) Execute(_ context.Context, _ string, input agentconnectedapps.ExecuteInput) (agentconnectedapps.Result, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.prepared = append(f.prepared, input)
	if f.deny != nil {
		return agentconnectedapps.Result{}, f.deny
	}
	if input.ConnectionID == agentconnectedapps.DirectGoogleCalendarConnectionID {
		held := &agentconnectedapps.PreparedConfirmation{Action: json.RawMessage(`{"held":true}`)}
		held.Connection.ID = input.ConnectionID
		return agentconnectedapps.Result{Confirmation: held}, nil
	}
	f.events = append(f.events, input.Arguments)
	if f.fail {
		return agentconnectedapps.Result{}, errors.New("response lost after dispatch")
	}
	return agentconnectedapps.Result{}, nil
}

func (f *fakeCalendar) ExecuteConfirmed(_ context.Context, _, tenant, agent, connection string, action json.RawMessage) (string, string, any) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if tenant != "tenant" || agent != "agent" || connection != f.connection.ConnectionID || string(action) != `{"held":true}` {
		return "failed", "wrong held action", nil
	}
	if f.block != nil {
		<-f.block
	}
	f.events = append(f.events, f.prepared[len(f.prepared)-1].Arguments)
	if f.confirmedStatus != "" {
		return f.confirmedStatus, f.outcome, nil
	}
	return "succeeded", "", nil
}

func newTestCalendar(t *testing.T) (*Service, voicelive.Session, *fakeCalendar) {
	t.Helper()
	session := voicelive.Session{ID: "call", TenantID: "tenant", HumanActorID: "human"}
	session.Agent.ID = "agent"
	f := &fakeCalendar{connection: agentconnectedapps.ConnectedApp{AppKey: "google_calendar", ConnectionID: agentconnectedapps.DirectGoogleCalendarConnectionID, Identity: "owner@example.test"}}
	s := &Service{calendarConnector: &liveCalendarConnector{
		apps: f,
		active: func(_ context.Context, id string) (voicelive.Session, error) {
			if f.expired || id != session.ID {
				return voicelive.Session{}, voicelive.ErrNotFound
			}
			return session, nil
		},
		resolve: func(_ context.Context, _ voicelive.Session, keys []string, account string) (voiceLiveAppSession, string, error) {
			app, output := selectVoiceLiveConnectedApp([]agentconnectedapps.ConnectedApp{f.connection}, keys, account)
			return voiceLiveAppSession{connection: app}, output, nil
		},
	}}
	t.Cleanup(s.Close)
	return s, session, f
}

type calendarResult = calendarDraft

func calendarCall(t *testing.T, s *Service, session voicelive.Session, turn, tool string, args any) calendarResult {
	t.Helper()
	output, err := s.executeVoiceLiveToolInTurn(t.Context(), session, teamhubinternal.VoiceLiveToolCall{
		VoiceSessionId: session.ID, TurnId: turn, Name: tool, CallId: turn + "-" + tool, Arguments: voicelive.Output(args),
	})
	var result calendarResult
	if err != nil || json.Unmarshal([]byte(output), &result) != nil {
		t.Errorf("%s returned %q, err=%v", tool, output, err)
	}
	return result
}

func firstCalendarDraft(t *testing.T, s *Service, session voicelive.Session) calendarResult {
	t.Helper()
	got := calendarCall(t, s, session, "one", voicelive.ToolDraftCalendarEvent, map[string]any{
		"title": "Team Sync", "start": "2027-01-02T15:00:00+08:00", "attendees": []string{"guest@example.test"}, "location": "Room A", "notes": "Roadmap",
	})
	if got.ID == "" || got.Token == "" || got.Revision != 1 || got.Status != "needs_confirmation" || got.End.Format(time.RFC3339) != "2027-01-02T16:00:00+08:00" {
		t.Fatalf("turn one = %+v", got)
	}
	return got
}

func rescheduleCalendar(t *testing.T, s *Service, session voicelive.Session, first calendarResult) calendarResult {
	t.Helper()
	got := calendarCall(t, s, session, "two", voicelive.ToolReviseCalendarEvent, map[string]any{
		"draft_id": first.ID, "revision": first.Revision, "start": "2027-01-02T16:00:00+08:00", "duration_minutes": 30,
	})
	if got.ID != first.ID || got.Revision != 2 || got.Token == "" || got.Token == first.Token || got.Status != "needs_confirmation" ||
		got.Start.Format(time.RFC3339) != "2027-01-02T16:00:00+08:00" || got.End.Format(time.RFC3339) != "2027-01-02T16:30:00+08:00" ||
		got.Title != "Team Sync" || got.Location != "Room A" || got.Notes != "Roadmap" || !slices.Equal(got.Attendees, first.Attendees) {
		t.Fatalf("turn two = %+v", got)
	}
	return got
}

func approveCalendar(d calendarResult) map[string]any {
	return map[string]any{"draft_id": d.ID, "revision": d.Revision, "confirmation_token": d.Token, "confirmed": true}
}

func TestVoiceLiveCalendarB20(t *testing.T) {
	s, session, f := newTestCalendar(t)
	first := firstCalendarDraft(t, s, session)
	if len(f.prepared) != 0 || len(f.events) != 0 {
		t.Fatal("first turn dispatched a write")
	}
	second := rescheduleCalendar(t, s, session, first)
	get := calendarCall(t, s, session, "read", voicelive.ToolGetCalendarDraft, struct{}{})
	if !reflect.DeepEqual(get, second) || len(s.calendarDrafts) != 1 || len(f.prepared) != 0 || len(f.events) != 0 {
		t.Fatalf("drafts=%d calls=%d get=%+v", len(s.calendarDrafts), len(f.events), get)
	}
	t.Logf("draft_count=%d revision=%d start=%s end=%s pre_confirm_writes=%d", len(s.calendarDrafts), second.Revision, second.Start.Format("15:04"), second.End.Format("15:04"), len(f.events))
	oldToken, oldRevision, wrongDraft := approveCalendar(second), approveCalendar(second), approveCalendar(second)
	oldToken["confirmation_token"] = first.Token
	oldRevision["revision"] = 1
	wrongDraft["draft_id"] = "another"
	for _, bad := range []map[string]any{approveCalendar(first), oldToken, oldRevision, wrongDraft} {
		if got := calendarCall(t, s, session, "three", voicelive.ToolConfirmCalendarEvent, bad); got.Error != "stale_draft_confirmation" {
			t.Fatalf("stale: %+v", got)
		}
	}
	for _, field := range []string{"confirmed", "start"} {
		bad := approveCalendar(second)
		bad[field] = false
		if got := calendarCall(t, s, session, "three", voicelive.ToolConfirmCalendarEvent, bad); got.Error != "explicit_confirmation_required" {
			t.Fatalf("invalid confirmation: %+v", got)
		}
	}
	if got := calendarCall(t, s, session, "two", voicelive.ToolConfirmCalendarEvent, approveCalendar(second)); got.Error != "stale_draft_confirmation" || len(f.prepared) != 0 || len(f.events) != 0 {
		t.Fatalf("same turn: %+v writes=%d", got, len(f.events))
	}
	t.Logf("stale_confirm_writes=%d", len(f.events))
	if got := calendarCall(t, s, session, "three", voicelive.ToolConfirmCalendarEvent, approveCalendar(second)); got.Status != "succeeded" || len(f.events) != 1 || len(f.prepared) != 1 {
		t.Fatalf("confirm: %+v writes=%d", got, len(f.events))
	}
	want := map[string]any{
		"summary": "Team Sync", "location": "Room A", "description": "Roadmap", "attendees": []string{"guest@example.test"}, "calendar_id": "primary", "send_updates": "all",
		"start": map[string]string{"dateTime": "2027-01-02T16:00:00+08:00"}, "end": map[string]string{"dateTime": "2027-01-02T16:30:00+08:00"},
	}
	if f.prepared[0].ToolSlug != "GOOGLECALENDAR_CREATE_EVENT" || !reflect.DeepEqual(f.events[0], want) {
		t.Fatalf("wrong create: %+v", f.prepared)
	}
	t.Logf("confirmed_writes=%d event=%v", len(f.events), f.events[0])
	if got := calendarCall(t, s, session, "four", voicelive.ToolConfirmCalendarEvent, approveCalendar(second)); got.Status != "succeeded" || len(f.events) != 1 || len(f.prepared) != 1 {
		t.Fatalf("retry: %+v writes=%d", got, len(f.events))
	}
	t.Logf("duplicate_confirm_writes=%d", len(f.events))
	if got := calendarCall(t, s, session, "read", voicelive.ToolGetCalendarDraft, struct{}{}); got.Error != "calendar_draft_not_found" {
		t.Fatalf("consumed draft: %+v", got)
	}
}

func TestVoiceLiveCalendarConcurrentConfirm(t *testing.T) {
	s, session, f := newTestCalendar(t)
	f.connection.ConnectionID = "external"
	d := rescheduleCalendar(t, s, session, firstCalendarDraft(t, s, session))
	var wg sync.WaitGroup
	for i := range 32 {
		wg.Go(func() {
			got := calendarCall(t, s, session, fmt.Sprint(i), voicelive.ToolConfirmCalendarEvent, approveCalendar(d))
			if got.Status != "succeeded" && got.Status != "committing" {
				t.Errorf("unexpected result: %+v", got)
			}
		})
	}
	wg.Wait()
	if len(f.prepared) != 1 || len(f.events) != 1 {
		t.Fatalf("creates=%v", f.events)
	}
	want := map[string]any{
		"calendar_id": "primary", "summary": "Team Sync", "start_datetime": "2027-01-02T16:00:00+08:00", "end_datetime": "2027-01-02T16:30:00+08:00",
		"attendees": []string{"guest@example.test"}, "location": "Room A", "description": "Roadmap",
		"send_updates": "all", "create_meeting_room": false, "exclude_organizer": false,
	}
	if !reflect.DeepEqual(f.events[0], want) {
		t.Fatalf("unexpected Composio keys or values: %+v", f.events[0])
	}
	t.Logf("concurrent_confirmations=32 calendar_create_calls=%d", len(f.events))
}

func TestVoiceLiveCalendarDiscardCloseAndExpiry(t *testing.T) {
	for _, action := range []string{"discard", "session close", "service close", "lease expiry", "draft expiry"} {
		t.Run(action, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s, session, f := newTestCalendar(t)
				d := rescheduleCalendar(t, s, session, firstCalendarDraft(t, s, session))
				switch action {
				case "discard":
					if got := calendarCall(t, s, session, "cancel", voicelive.ToolDiscardCalendarDraft, d.calendarRef); got.Status != "discarded" {
						t.Fatal(got)
					}
				case "session close":
					s.ClearLiveCalendarDraft(session.ID)
				case "service close":
					s.Close()
				case "lease expiry":
					f.expired = true
				case "draft expiry":
					time.Sleep(voicelive.ConfirmationValidFor + time.Second)
					synctest.Wait()
				}
				got := calendarCall(t, s, session, "approve", voicelive.ToolConfirmCalendarEvent, approveCalendar(d))
				if got.Error != "stale_draft_confirmation" || len(s.calendarDrafts) != 0 || len(f.prepared) != 0 || len(f.events) != 0 {
					t.Fatalf("result=%+v drafts=%d calls=%d", got, len(s.calendarDrafts), len(f.events))
				}
				switch action {
				case "discard":
					t.Logf("cancelled_writes=%d", len(f.events))
				case "session close":
					t.Logf("closed_session_writes=%d", len(f.events))
				case "draft expiry", "lease expiry":
					t.Logf("expired_writes=%d", len(f.events))
				}
			})
		})
	}
}

func TestVoiceLiveCalendarIsolation(t *testing.T) {
	s, session, f := newTestCalendar(t)
	d := firstCalendarDraft(t, s, session)
	for _, field := range []string{"session", "actor", "tenant", "agent"} {
		other := session
		switch field {
		case "session":
			other.ID = "other"
		case "actor":
			other.HumanActorID = "other"
		case "tenant":
			other.TenantID = "other"
		case "agent":
			other.Agent.ID = "other"
		}
		for _, tool := range []string{voicelive.ToolGetCalendarDraft, voicelive.ToolReviseCalendarEvent, voicelive.ToolDiscardCalendarDraft, voicelive.ToolConfirmCalendarEvent} {
			args := map[string]any{"draft_id": d.ID, "revision": d.Revision}
			switch tool {
			case voicelive.ToolGetCalendarDraft:
				args = map[string]any{}
			case voicelive.ToolReviseCalendarEvent:
				args["title"] = "Changed"
			case voicelive.ToolConfirmCalendarEvent:
				args = approveCalendar(d)
			}
			if got := calendarCall(t, s, other, "other", tool, args); got.Error == "" || got.ID != "" || got.Token != "" {
				t.Fatalf("%s %s: %+v", field, tool, got)
			}
		}
	}
	if got := calendarCall(t, s, session, "read", voicelive.ToolGetCalendarDraft, struct{}{}); !reflect.DeepEqual(got, d) || len(f.prepared) != 0 {
		t.Fatalf("original changed: %+v", got)
	}
}

func TestVoiceLiveCalendarValidationAndUnknownOutcome(t *testing.T) {
	s, session, f := newTestCalendar(t)
	f.connection.ConnectionID = "external"
	d := firstCalendarDraft(t, s, session)
	for key, value := range map[string]any{"end": "2027-01-02T15:00:00+08:00", "duration_minutes": -1, "title": " ", "attendees": []string{"invalid"}} {
		args := map[string]any{"draft_id": d.ID, "revision": 1, key: value}
		if got := calendarCall(t, s, session, "invalid", voicelive.ToolReviseCalendarEvent, args); got.Error != "invalid_calendar_event" {
			t.Fatalf("%s: %+v", key, got)
		}
	}
	if got := calendarCall(t, s, session, "read", voicelive.ToolGetCalendarDraft, struct{}{}); !reflect.DeepEqual(got, d) || len(f.events) != 0 {
		t.Fatalf("changed: %+v", got)
	}
	changed := calendarCall(t, s, session, "edit", voicelive.ToolReviseCalendarEvent, map[string]any{"draft_id": d.ID, "revision": 1, "title": "New", "location": "", "notes": "", "attendees": []string{}, "end": "2027-01-02T15:45:00+08:00"})
	moved := calendarCall(t, s, session, "move", voicelive.ToolReviseCalendarEvent, map[string]any{"draft_id": d.ID, "revision": 2, "start": "2027-01-02T17:00:00+08:00"})
	if changed.Revision != 2 || moved.Revision != 3 || moved.Title != "New" || moved.Location != "" || moved.Notes != "" || len(moved.Attendees) != 0 || moved.End.Format("15:04") != "17:45" {
		t.Fatalf("patch: %+v", moved)
	}
	f.connection.ConnectionID = "replacement"
	if got := calendarCall(t, s, session, "switch", voicelive.ToolConfirmCalendarEvent, approveCalendar(moved)); got.Error != "calendar_account_changed" || len(f.prepared) != 0 {
		t.Fatalf("switch: %+v", got)
	}
	f.connection.ConnectionID = "external"
	f.fail = true
	for i := range 2 {
		if got := calendarCall(t, s, session, fmt.Sprint(i), voicelive.ToolConfirmCalendarEvent, approveCalendar(moved)); got.Status != "outcome_unknown" || len(f.events) != 1 {
			t.Fatalf("lost response: %+v calls=%d", got, len(f.events))
		}
	}
}

func TestVoiceLiveCalendarRevisionDuringAccountLookup(t *testing.T) {
	s, session, f := newTestCalendar(t)
	d := firstCalendarDraft(t, s, session)
	resolve := s.calendarConnector.resolve
	s.calendarConnector.resolve = func(ctx context.Context, session voicelive.Session, keys []string, account string) (voiceLiveAppSession, string, error) {
		rescheduleCalendar(t, s, session, d)
		return resolve(ctx, session, keys, account)
	}
	if got := calendarCall(t, s, session, "approve", voicelive.ToolConfirmCalendarEvent, approveCalendar(d)); got.Error != "stale_draft_confirmation" || len(f.prepared) != 0 {
		t.Fatalf("late confirmation: %+v", got)
	}
}

func TestVoiceLiveCalendarBoundedAndSingleDraft(t *testing.T) {
	s, session, f := newTestCalendar(t)
	draft := firstCalendarDraft(t, s, session)
	args := map[string]any{"title": "Replacement", "start": "2027-01-03T10:00:00Z"}
	if got := calendarCall(t, s, session, "repeat", voicelive.ToolDraftCalendarEvent, args); got.Error != "calendar_draft_exists" {
		t.Fatalf("second draft admitted: %+v", got)
	}
	s.calendarConnector.active = func(_ context.Context, id string) (voicelive.Session, error) {
		other := session
		other.ID = id
		return other, nil
	}
	other := session
	for i := 1; i < voiceCacheMaxEntries; i++ {
		other.ID = fmt.Sprint(i)
		firstCalendarDraft(t, s, other)
	}
	other.ID = "overflow"
	if got := calendarCall(t, s, other, "new", voicelive.ToolDraftCalendarEvent, args); got.Error != "calendar_draft_capacity" || len(s.calendarDrafts) != voiceCacheMaxEntries {
		t.Fatalf("capacity: %+v size=%d", got, len(s.calendarDrafts))
	}
	if got := calendarCall(t, s, session, "read", voicelive.ToolGetCalendarDraft, struct{}{}); !reflect.DeepEqual(got, draft) || len(f.prepared) != 0 {
		t.Fatalf("first draft changed: %+v", got)
	}
	s.ClearLiveCalendarDraft(session.ID)
	firstCalendarDraft(t, s, other)
	s.Close()
	if len(s.calendarDrafts) != 0 {
		t.Fatal("drafts leaked after shutdown")
	}
}

func TestVoiceLiveCalendarToolRegistration(t *testing.T) {
	task := voicelive.CascadedDescription(voicelive.Tool{Name: voicelive.ToolStartTask})
	if !strings.Contains(task, voicelive.ToolDraftCalendarEvent) {
		t.Fatalf("start_task omitted the tool for new calendar events: %s", task)
	}
	for _, connected := range []bool{false, true} {
		tools := voiceLiveTools(false, connected)
		for _, name := range []string{"draft_calendar_event", "revise_calendar_event", "get_calendar_draft", "discard_calendar_draft", "confirm_calendar_event"} {
			if slices.ContainsFunc(tools, func(tool voicelive.Tool) bool { return tool.Name == name }) != connected {
				t.Fatalf("tool %s connected=%t", name, connected)
			}
		}
	}
}

func TestVoiceLiveCalendarSessionExpiresWhileHeld(t *testing.T) {
	s, session, f := newTestCalendar(t)
	d := firstCalendarDraft(t, s, session)
	active := s.calendarConnector.active
	s.calendarConnector.active = func(ctx context.Context, id string) (voicelive.Session, error) {
		if len(f.prepared) != 0 {
			return voicelive.Session{}, voicelive.ErrNotFound
		}
		return active(ctx, id)
	}
	got := calendarCall(t, s, session, "approve", voicelive.ToolConfirmCalendarEvent, approveCalendar(d))
	if got.Error != "stale_draft_confirmation" || len(f.prepared) != 1 || len(f.events) != 0 || len(s.calendarDrafts) != 0 {
		t.Fatalf("expired while held: %+v prepares=%d writes=%d drafts=%d", got, len(f.prepared), len(f.events), len(s.calendarDrafts))
	}
}

func TestVoiceLiveCalendarExpiryDuringCommit(t *testing.T) {
	for _, action := range []string{"receipt", "clear", "close"} {
		t.Run(action, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s, session, f := newTestCalendar(t)
				d := firstCalendarDraft(t, s, session)
				current := s.calendarDrafts[calendarOwner(session)]
				time.Sleep(voicelive.ConfirmationValidFor - time.Second)
				release := make(chan struct{})
				f.block = release
				done := make(chan calendarResult, 1)
				go func() {
					done <- calendarCall(t, s, session, "approve", voicelive.ToolConfirmCalendarEvent, approveCalendar(d))
				}()
				synctest.Wait()
				time.Sleep(2 * time.Second)
				synctest.Wait()
				retry := calendarCall(t, s, session, "retry", voicelive.ToolConfirmCalendarEvent, approveCalendar(d))
				second := calendarCall(t, s, session, "replace", voicelive.ToolDraftCalendarEvent, map[string]any{"title": "Other", "start": "2027-01-02T18:00:00Z"})
				if current.timer != nil || retry.Status != "committing" || second.Error != "calendar_draft_exists" {
					t.Errorf("during commit: timer=%v retry=%+v replace=%+v", current.timer, retry, second)
				}
				switch action {
				case "clear":
					s.ClearLiveCalendarDraft(session.ID)
				case "close":
					s.Close()
				}
				close(release)
				receipt := <-done
				if receipt.Status != "succeeded" || len(f.events) != 1 {
					t.Fatalf("receipt=%+v writes=%d", receipt, len(f.events))
				}
				if action == "receipt" {
					if current.timer == nil || !current.expires.Equal(time.Now().Add(voicelive.ConfirmationValidFor)) {
						t.Fatal("receipt did not get its own lifetime")
					}
					time.Sleep(voicelive.ConfirmationValidFor - time.Second)
					if got := calendarCall(t, s, session, "retry2", voicelive.ToolConfirmCalendarEvent, approveCalendar(d)); !reflect.DeepEqual(got, receipt) || len(f.events) != 1 {
						t.Fatalf("late retry=%+v", got)
					}
					time.Sleep(2 * time.Second)
					synctest.Wait()
				}
				if current.timer != nil || len(s.calendarDrafts) != 0 {
					t.Fatalf("timer or draft leaked after %s", action)
				}
				t.Logf("during=%s replacement=%s settled=%s writes=%d retained_timers=0", retry.Status, second.Error, receipt.Status, len(f.events))
			})
		})
	}
}

func TestVoiceLiveCalendarPreflightDenied(t *testing.T) {
	s, session, f := newTestCalendar(t)
	d := firstCalendarDraft(t, s, session)
	resolve := s.calendarConnector.resolve
	s.calendarConnector.resolve = func(context.Context, voicelive.Session, []string, string) (voiceLiveAppSession, string, error) {
		return voiceLiveAppSession{}, "", &agentconnectedapps.Error{Code: "provider_auth_failed", Message: "Reconnect the account."}
	}
	got := calendarCall(t, s, session, "approve", voicelive.ToolConfirmCalendarEvent, approveCalendar(d))
	if got.Status != "failed" || got.Error != "provider_auth_failed" || got.Detail != "Reconnect the account." || len(f.prepared) != 0 {
		t.Fatalf("account lookup: %+v", got)
	}
	s.calendarConnector.resolve = resolve
	s.calendarConnector.active = func(context.Context, string) (voicelive.Session, error) {
		return voicelive.Session{}, errors.New("internal database error")
	}
	got = calendarCall(t, s, session, "approve2", voicelive.ToolConfirmCalendarEvent, approveCalendar(d))
	if got.Status != "failed" || got.Error != "session_check_failed" || got.Detail == "" || len(f.prepared) != 0 {
		t.Fatalf("session lookup: %+v", got)
	}
}

func TestVoiceLiveCalendarFailureReceipts(t *testing.T) {
	message := strings.Repeat("example detail ", 30)
	for _, tc := range []struct {
		name, code, status, wantStatus, wantError string
	}{
		{"unavailable", "provider_unavailable", "", "failed", "provider_unavailable"},
		{"auth", "provider_auth_failed", "", "failed", "provider_auth_failed"},
		{"after dispatch", "tool_execution_failed", "", "outcome_unknown", ""},
		{"confirmed failure", "", "failed", "failed", "calendar_create_failed"},
		{"unknown", "", "unknown", "outcome_unknown", ""},
		{"success", "", "succeeded", "succeeded", ""},
		{"session lookup", "", "", "failed", "session_check_failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, session, f := newTestCalendar(t)
			d := firstCalendarDraft(t, s, session)
			detail := voicelive.Snippet(message)
			wantCalls := 1
			switch {
			case tc.code != "":
				f.deny = &agentconnectedapps.Error{Code: tc.code, Message: message}
				wantCalls = 0
			case tc.status != "":
				f.confirmedStatus, f.outcome = tc.status, message
			default:
				active := s.calendarConnector.active
				s.calendarConnector.active = func(ctx context.Context, id string) (voicelive.Session, error) {
					if len(f.prepared) > 0 {
						return voicelive.Session{}, errors.New("internal database failure")
					}
					return active(ctx, id)
				}
				detail = "The live session could not be verified."
				wantCalls = 0
			}
			first := calendarCall(t, s, session, "approve", voicelive.ToolConfirmCalendarEvent, approveCalendar(d))
			retry := calendarCall(t, s, session, "retry", voicelive.ToolConfirmCalendarEvent, approveCalendar(d))
			if first.Status != tc.wantStatus || first.Error != tc.wantError || first.Detail != detail ||
				(first.Status != "succeeded" && first.Next == "") || !reflect.DeepEqual(first, retry) || len(f.prepared) != 1 || len(f.events) != wantCalls {
				t.Fatalf("first=%+v retry=%+v executions=%d calls=%d", first, retry, len(f.prepared), len(f.events))
			}
		})
	}
}

func TestVoiceLiveCalendarStrictArguments(t *testing.T) {
	s, session, f := newTestCalendar(t)
	badEmail := []string{`"a b"@example.com`}
	if got := calendarCall(t, s, session, "bad", voicelive.ToolDraftCalendarEvent, map[string]any{"title": "Test", "start": "2027-01-02T15:00:00Z", "attendees": badEmail}); got.Error != "invalid_calendar_event" || len(s.calendarDrafts) != 0 {
		t.Fatalf("bad draft: %+v", got)
	}
	d := firstCalendarDraft(t, s, session)
	for _, tc := range []struct {
		key   string
		value any
		want  string
	}{
		{"start_time", "2027-01-02T17:00:00Z", "invalid_arguments"},
		{"summary", "Changed", "invalid_arguments"},
		{"account", "", "invalid_arguments"},
		{"", nil, "empty_calendar_revision"},
		{"notes", nil, "empty_calendar_revision"},
		{"attendees", badEmail, "invalid_calendar_event"},
	} {
		args := map[string]any{"draft_id": d.ID, "revision": d.Revision}
		if tc.key != "" {
			args[tc.key] = tc.value
		}
		if tc.key == "summary" {
			args["location"] = "Partial edit"
		}
		if got := calendarCall(t, s, session, "bad", voicelive.ToolReviseCalendarEvent, args); got.Error != tc.want {
			t.Fatalf("%q: %+v", tc.key, got)
		}
	}
	approval := approveCalendar(d)
	approval["title"] = "Unreviewed change"
	if got := calendarCall(t, s, session, "approve", voicelive.ToolConfirmCalendarEvent, approval); got.Error != "explicit_confirmation_required" {
		t.Fatalf("confirmation with an edit: %+v", got)
	}
	for _, tool := range []string{voicelive.ToolDraftCalendarEvent, voicelive.ToolReviseCalendarEvent, voicelive.ToolGetCalendarDraft, voicelive.ToolDiscardCalendarDraft, voicelive.ToolConfirmCalendarEvent} {
		for _, raw := range []string{`{"invites":[]}`, `{} {}`, `null`, `{} trailing`} {
			out, err := s.executeVoiceLiveToolInTurn(t.Context(), session, teamhubinternal.VoiceLiveToolCall{VoiceSessionId: session.ID, TurnId: "bad", Name: tool, Arguments: raw})
			want := "invalid_arguments"
			if tool == voicelive.ToolConfirmCalendarEvent {
				want = "explicit_confirmation_required"
			}
			if err != nil || out != voicelive.ErrorOutput(want) {
				t.Fatalf("%s %q: %s err=%v", tool, raw, out, err)
			}
		}
	}
	if got := calendarCall(t, s, session, "get", voicelive.ToolGetCalendarDraft, struct{}{}); !reflect.DeepEqual(got, d) || len(f.prepared) != 0 {
		t.Fatalf("draft changed: %+v", got)
	}
}

func TestVoiceLiveCalendarExplicitLooseBool(t *testing.T) {
	for _, value := range []any{true, "true", false, "false", "yes", 1, nil, "omitted"} {
		t.Run(fmt.Sprintf("%T-%v", value, value), func(t *testing.T) {
			s, session, f := newTestCalendar(t)
			d := firstCalendarDraft(t, s, session)
			args := approveCalendar(d)
			args["confirmed"] = value
			if value == "omitted" {
				delete(args, "confirmed")
			}
			got := calendarCall(t, s, session, "approve", voicelive.ToolConfirmCalendarEvent, args)
			if value == true || value == "true" {
				if got.Status != "succeeded" || len(f.events) != 1 {
					t.Fatalf("approval=%+v", got)
				}
			} else if got.Error != "explicit_confirmation_required" || len(f.prepared) != 0 {
				t.Fatalf("unexpected approval=%+v", got)
			}
		})
	}
}
