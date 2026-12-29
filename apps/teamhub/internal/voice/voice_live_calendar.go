package voice

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/mail"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicelive"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

type calendarScope struct {
	session, tenant, actor, agent string
}

func calendarOwner(session voicelive.Session) calendarScope {
	return calendarScope{session.ID, session.TenantID, session.HumanActorID, session.Agent.ID}
}

type calendarEvent struct {
	Title     string    `json:"title"`
	Start     time.Time `json:"start"`
	End       time.Time `json:"end"`
	Location  string    `json:"location"`
	Notes     string    `json:"notes"`
	Attendees []string  `json:"attendees"`
}

type calendarRef struct {
	ID       string `json:"draft_id"`
	Revision int    `json:"revision"`
}

type calendarApproval struct {
	calendarRef
	Token string `json:"confirmation_token"`
}

type calendarDraft struct {
	calendarApproval
	calendarEvent
	Account      string `json:"account"`
	Status       string `json:"status"`
	connectionID string
	turn         string
	expires      time.Time
	timer        *time.Timer
}

type calendarPatch struct {
	calendarRef
	Account   string     `json:"account"`
	Title     *string    `json:"title"`
	Start     *time.Time `json:"start"`
	End       *time.Time `json:"end"`
	Minutes   *int       `json:"duration_minutes"`
	Location  *string    `json:"location"`
	Notes     *string    `json:"notes"`
	Attendees []string   `json:"attendees"`
}

// Apply to a copy so rejected revisions cannot change the approved content.
func (e calendarEvent) apply(p calendarPatch) (calendarEvent, bool) {
	duration := e.End.Sub(e.Start)
	if e.Start.IsZero() {
		duration = time.Hour
	}
	if p.Title != nil {
		e.Title = strings.TrimSpace(*p.Title)
	}
	if p.Start != nil {
		e.Start = *p.Start
	}
	if p.Minutes != nil {
		if p.End != nil || *p.Minutes <= 0 || int64(*p.Minutes) > int64(math.MaxInt64/time.Minute) {
			return e, false
		}
		duration = time.Duration(*p.Minutes) * time.Minute
	}
	if p.End != nil {
		e.End = *p.End
	} else if p.Start != nil || p.Minutes != nil {
		e.End = e.Start.Add(duration)
	}
	if p.Location != nil {
		e.Location = strings.TrimSpace(*p.Location)
	}
	if p.Notes != nil {
		e.Notes = strings.TrimSpace(*p.Notes)
	}
	if p.Attendees != nil {
		e.Attendees = p.Attendees
		for _, address := range e.Attendees {
			parsed, err := mail.ParseAddress(address)
			if err != nil || parsed.Address != address || len(address) > 320 {
				return e, false
			}
		}
	}
	if e.Attendees == nil {
		e.Attendees = []string{}
	}
	return e, e.Title != "" && len(e.Title) <= 1024 && len(e.Location) <= 1024 &&
		!strings.ContainsAny(e.Title+e.Location, "\r\n\x00") && len(e.Notes) <= 8192 && !strings.ContainsRune(e.Notes, 0) &&
		!e.Start.IsZero() && e.End.After(e.Start) && e.End.Year() <= 9999 && e.Start.Add(e.End.Sub(e.Start)).Equal(e.End)
}

func (s *Service) removeCalendarDraftLocked(scope calendarScope) {
	if draft := s.calendarDrafts[scope]; draft != nil {
		draft.timer.Stop()
		delete(s.calendarDrafts, scope)
	}
}

// ClearLiveCalendarDraft forgets the session's pending approval or receipt.
func (s *Service) ClearLiveCalendarDraft(sessionID string) {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	for scope := range s.calendarDrafts {
		if scope.session == sessionID {
			s.removeCalendarDraftLocked(scope)
		}
	}
}

func (s *Service) calendarDraftLocked(scope calendarScope) *calendarDraft {
	draft := s.calendarDrafts[scope]
	if draft != nil && !time.Now().Before(draft.expires) {
		s.removeCalendarDraftLocked(scope)
		return nil
	}
	return draft
}

// Each random capability belongs to just one scope and immutable revision.
// Replacing the entry invalidates the old capability and its timer together.
func (s *Service) saveCalendarDraftLocked(scope calendarScope, draft calendarDraft, turn string) string {
	s.removeCalendarDraftLocked(scope)
	if s.calendarDrafts == nil {
		s.calendarDrafts = make(map[calendarScope]*calendarDraft)
	}
	draft.Revision++
	draft.Token = ids.New("approval")
	draft.turn = turn
	draft.Status = "needs_confirmation"
	draft.expires = time.Now().Add(voicelive.ConfirmationValidFor)
	draft.timer = time.AfterFunc(voicelive.ConfirmationValidFor, func() {
		s.lifecycleMu.Lock()
		defer s.lifecycleMu.Unlock()
		if s.calendarDrafts[scope] == &draft {
			delete(s.calendarDrafts, scope)
		}
	})
	s.calendarDrafts[scope] = &draft
	summary := fmt.Sprintf("Book %q on %s from %s to %s. Location %q, notes %q, invitees %v.",
		draft.Title, draft.Account, draft.Start.Format(time.RFC3339), draft.End.Format(time.RFC3339), draft.Location, draft.Notes, draft.Attendees)
	return voicelive.Output(struct {
		*calendarDraft
		Summary string `json:"summary"`
		Next    string `json:"next"`
	}{&draft, summary, "Read back the account, event details and invitees. Ask whether to book, then wait. Only after an explicit yes in a later turn call confirm_calendar_event with confirmed=true and this exact draft_id, revision and confirmation_token."})
}

func (s *Service) runVoiceLiveCalendar(ctx context.Context, session voicelive.Session, request teamhubinternal.VoiceLiveToolCall) (string, error) {
	scope := calendarOwner(session)
	if scope.session == "" || scope.actor == "" || scope.agent == "" || scope.tenant == "" || scope.session != request.VoiceSessionId || request.TurnId == "" {
		return "", voicelive.ErrInvalid
	}
	connector := s.calendarConnector
	if connector == nil {
		connector = &liveCalendarConnector{
			resolve: s.voiceLiveApp,
			active: func(ctx context.Context, id string) (voicelive.Session, error) {
				return voicelive.ActiveSession(ctx, s.queries, id)
			},
			apps: s.agentConnectedApps,
		}
	}
	if request.Name == voicelive.ToolConfirmCalendarEvent {
		return s.confirmCalendarEvent(ctx, session, request, connector)
	}
	var patch calendarPatch
	if voicelive.DecodeArguments(request.Arguments, &patch) != nil {
		return "", voicelive.ErrInvalid
	}
	var app voiceLiveAppSession
	if request.Name == voicelive.ToolDraftCalendarEvent {
		var output string
		var err error
		app, output, err = connector.resolve(ctx, session, []string{"google_calendar"}, patch.Account)
		if output != "" || err != nil {
			return output, err
		}
		if err := connector.checkSession(ctx, session); err != nil {
			return "", err
		}
	}
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	if s.closed {
		return "", voicelive.ErrNotFound
	}
	current := s.calendarDraftLocked(scope)
	if request.Name == voicelive.ToolDraftCalendarEvent {
		if current != nil && (current.Status == "needs_confirmation" || current.Status == "committing") {
			return voicelive.ErrorDetailOutput("calendar_draft_exists", "Use get_calendar_draft and revise_calendar_event."), nil
		}
		if current == nil && len(s.calendarDrafts) >= voiceCacheMaxEntries {
			return voicelive.ErrorOutput("calendar_draft_capacity"), nil
		}
		event, valid := (calendarEvent{}).apply(patch)
		if !valid {
			return voicelive.ErrorOutput("invalid_calendar_event"), nil
		}
		draft := calendarDraft{calendarEvent: event, Account: app.connection.Identity, connectionID: app.connection.ConnectionID}
		draft.ID = ids.New("draft")
		return s.saveCalendarDraftLocked(scope, draft, request.TurnId), nil
	}
	if current == nil || current.Status != "needs_confirmation" {
		return voicelive.ErrorOutput("calendar_draft_not_found"), nil
	}
	if request.Name == voicelive.ToolGetCalendarDraft {
		return voicelive.Output(current), nil
	}
	if patch.calendarRef != current.calendarRef {
		return voicelive.ErrorOutput("stale_calendar_draft"), nil
	}
	if request.Name == voicelive.ToolDiscardCalendarDraft {
		s.removeCalendarDraftLocked(scope)
		return voicelive.Output(map[string]string{"status": "discarded"}), nil
	}
	next := *current
	event, valid := next.calendarEvent.apply(patch)
	if !valid || patch.Account != "" {
		return voicelive.ErrorOutput("invalid_calendar_event"), nil
	}
	next.calendarEvent = event
	return s.saveCalendarDraftLocked(scope, next, request.TurnId), nil
}

func (s *Service) confirmCalendarEvent(ctx context.Context, session voicelive.Session, request teamhubinternal.VoiceLiveToolCall, connector *liveCalendarConnector) (string, error) {
	var args struct {
		calendarApproval
		Confirmed bool `json:"confirmed"`
	}
	// A confirmation cannot carry edits, even when its token is current.
	decoder := json.NewDecoder(strings.NewReader(request.Arguments))
	decoder.DisallowUnknownFields()
	if !json.Valid([]byte(request.Arguments)) || decoder.Decode(&args) != nil || !args.Confirmed {
		return voicelive.ErrorOutput("explicit_confirmation_required"), nil
	}
	scope := calendarOwner(session)
	stale := voicelive.ErrorOutput("stale_draft_confirmation")
	s.lifecycleMu.Lock()
	current := s.calendarDraftLocked(scope)
	if current == nil || current.calendarApproval != args.calendarApproval || current.turn == request.TurnId {
		s.lifecycleMu.Unlock()
		return stale, nil
	}
	draft := *current
	s.lifecycleMu.Unlock()
	if draft.Status != "needs_confirmation" {
		return voicelive.Output(map[string]string{"status": draft.Status}), nil
	}
	app, output, err := connector.resolve(ctx, session, []string{"google_calendar"}, draft.Account)
	if err != nil || output != "" {
		return output, err
	}
	if app.connection.ConnectionID != draft.connectionID || app.connection.Identity != draft.Account {
		return voicelive.ErrorOutput("calendar_account_changed"), nil
	}
	if err := connector.checkSession(ctx, session); err != nil {
		if errors.Is(err, voicelive.ErrNotFound) {
			s.ClearLiveCalendarDraft(session.ID)
			return stale, nil
		}
		return "", err
	}
	// Account lookup can race another turn or close. Claim the same snapshot
	// exactly once before Execute, which may run immediately under always_allow.
	s.lifecycleMu.Lock()
	if s.calendarDraftLocked(scope) != current || ctx.Err() != nil {
		s.lifecycleMu.Unlock()
		return stale, nil
	}
	if current.Status != "needs_confirmation" {
		status := current.Status
		s.lifecycleMu.Unlock()
		return voicelive.Output(map[string]string{"status": status}), nil
	}
	current.Status = "committing"
	current.calendarEvent = calendarEvent{}
	s.lifecycleMu.Unlock()

	run, cancel := context.WithTimeout(context.WithoutCancel(ctx), voiceLiveConfirmedWriteTimeout)
	defer cancel()
	status, err := connector.CreateEvent(run, session, request, app, draft.calendarEvent)
	if errors.Is(err, voicelive.ErrNotFound) {
		s.ClearLiveCalendarDraft(session.ID)
		return stale, nil
	}
	if err != nil || (status != "succeeded" && status != "failed") {
		status = "outcome_unknown"
	}
	s.lifecycleMu.Lock()
	current.Status = status
	s.lifecycleMu.Unlock()
	return voicelive.Output(map[string]string{"status": status}), nil
}

// Use the same connector admission and held actions as other Live app tools.
type calendarApps interface {
	Execute(context.Context, string, agentconnectedapps.ExecuteInput) (agentconnectedapps.Result, error)
	ExecuteConfirmed(context.Context, string, string, string, string, json.RawMessage) (string, string, any)
}

type liveCalendarConnector struct {
	resolve func(context.Context, voicelive.Session, []string, string) (voiceLiveAppSession, string, error)
	active  func(context.Context, string) (voicelive.Session, error)
	apps    calendarApps
}

func (c *liveCalendarConnector) checkSession(ctx context.Context, session voicelive.Session) error {
	active, err := c.active(ctx, session.ID)
	if err == nil && calendarOwner(active) != calendarOwner(session) {
		return voicelive.ErrNotFound
	}
	return err
}

// CreateEvent runs only after this revision's explicit approval was consumed.
func (c *liveCalendarConnector) CreateEvent(ctx context.Context, session voicelive.Session, request teamhubinternal.VoiceLiveToolCall, app voiceLiveAppSession, event calendarEvent) (string, error) {
	args := map[string]any{
		"calendar_id": "primary", "summary": event.Title, "description": event.Notes,
		"location": event.Location, "attendees": event.Attendees, "send_updates": "all",
	}
	start, end := event.Start.Format(time.RFC3339Nano), event.End.Format(time.RFC3339Nano)
	if app.connection.ConnectionID == agentconnectedapps.DirectGoogleCalendarConnectionID {
		args["start"], args["end"] = map[string]string{"dateTime": start}, map[string]string{"dateTime": end}
	} else {
		args["start_datetime"], args["end_datetime"] = start, end
		args["create_meeting_room"], args["exclude_organizer"] = false, false
	}
	op := voiceLiveInvocationID(session, request)
	result, err := c.apps.Execute(agentconnectedapps.WithOperationID(ctx, op), app.token, agentconnectedapps.ExecuteInput{
		ConnectionID: app.connection.ConnectionID, ToolSlug: "GOOGLECALENDAR_CREATE_EVENT",
		ToolVersion: voicelive.ConnectorVersions["google_calendar"], Arguments: args,
	})
	if err != nil {
		return "", err
	}
	if result.Confirmation == nil {
		return "succeeded", nil
	}
	held := result.Confirmation
	if held.Connection.ID != app.connection.ConnectionID {
		return "", fmt.Errorf("calendar confirmation connection changed")
	}
	if err := c.checkSession(ctx, session); err != nil {
		return "", err
	}
	status, _, _ := c.apps.ExecuteConfirmed(ctx, op, session.TenantID, session.Agent.ID, held.Connection.ID, held.Action)
	return status, nil
}
