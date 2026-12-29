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

type calendarReceipt struct {
	Status string `json:"status"`
	Error  string `json:"error,omitempty"`
	Detail string `json:"detail,omitempty"`
	Next   string `json:"next,omitempty"`
}

type calendarDraft struct {
	calendarApproval
	calendarEvent
	Account string `json:"account"`
	calendarReceipt
	connectionID string
	turn         string
	expires      time.Time
	timer        *time.Timer
}

type calendarPatch struct {
	Title     *string    `json:"title"`
	Start     *time.Time `json:"start"`
	End       *time.Time `json:"end"`
	Minutes   *int       `json:"duration_minutes"`
	Location  *string    `json:"location"`
	Notes     *string    `json:"notes"`
	Attendees []string   `json:"attendees"`
}

const (
	// minVoiceCalendarYear and maxVoiceCalendarYear bound draft timestamps to
	// non-negative Unix-epoch 4-digit RFC 3339 years, rejecting year 0000
	// (which bypasses time.Time.IsZero) and out-of-range timezone offsets.
	minVoiceCalendarYear = voicelive.MinCalendarYear
	maxVoiceCalendarYear = voicelive.MaxCalendarYear

	// maxVoiceCalendarAttendees caps invitees per voice calendar draft,
	// matching the 50-attendee limit enforced by calendar CLI connectors so
	// send_updates="all" cannot blast hundreds of external invitations.
	maxVoiceCalendarAttendees = voicelive.MaxCalendarAttendees
)

func validVoiceCalendarTime(t time.Time) bool {
	if t.IsZero() {
		return false
	}
	year := t.Year()
	utcYear := t.UTC().Year()
	return year >= minVoiceCalendarYear && year <= maxVoiceCalendarYear &&
		utcYear >= minVoiceCalendarYear && utcYear <= maxVoiceCalendarYear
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
		if len(p.Attendees) > maxVoiceCalendarAttendees {
			return e, false
		}
		attendees := make([]string, 0, len(p.Attendees))
		seen := make(map[string]struct{}, len(p.Attendees))
		for _, address := range p.Attendees {
			parsed, err := mail.ParseAddress(address)
			if err != nil || parsed.Address != address || len(address) > 320 || strings.ContainsAny(address, " \r\n\x00") {
				return e, false
			}
			key := strings.ToLower(address)
			if _, duplicate := seen[key]; duplicate {
				continue
			}
			seen[key] = struct{}{}
			attendees = append(attendees, address)
		}
		e.Attendees = attendees
	}
	if e.Attendees == nil {
		e.Attendees = []string{}
	}
	return e, e.Title != "" && len(e.Title) <= 1024 && len(e.Location) <= 1024 &&
		!strings.ContainsAny(e.Title+e.Location, "\r\n\x00") && len(e.Notes) <= 8192 && !strings.ContainsRune(e.Notes, 0) &&
		len(e.Attendees) <= maxVoiceCalendarAttendees &&
		validVoiceCalendarTime(e.Start) && validVoiceCalendarTime(e.End) &&
		e.End.After(e.Start) && e.Start.Add(e.End.Sub(e.Start)).Equal(e.End)
}

func (s *Service) removeCalendarDraftLocked(scope calendarScope) {
	if draft := s.calendarDrafts[scope]; draft != nil {
		draft.stopExpiryLocked()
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
	if draft != nil && draft.Status != "committing" && !time.Now().Before(draft.expires) {
		s.removeCalendarDraftLocked(scope)
		return nil
	}
	return draft
}

func (d *calendarDraft) stopExpiryLocked() {
	if d.timer != nil {
		d.timer.Stop()
		d.timer = nil
	}
}

func (s *Service) armCalendarExpiryLocked(scope calendarScope, draft *calendarDraft) {
	draft.expires = time.Now().Add(voicelive.ConfirmationValidFor)
	var timer *time.Timer
	timer = time.AfterFunc(voicelive.ConfirmationValidFor, func() {
		s.lifecycleMu.Lock()
		defer s.lifecycleMu.Unlock()
		// A stopped callback may already be waiting for the lock. A receipt
		// on the same draft belongs to a different timer.
		if s.calendarDrafts[scope] == draft && draft.timer == timer {
			delete(s.calendarDrafts, scope)
			draft.timer = nil
		}
	})
	draft.timer = timer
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
	draft.Next = "Read back the account, event details and invitees. Ask whether to book, then wait. Only after an explicit yes in a later turn call confirm_calendar_event with confirmed=true and this exact draft_id, revision and confirmation_token."
	s.armCalendarExpiryLocked(scope, &draft)
	s.calendarDrafts[scope] = &draft
	summary := fmt.Sprintf("Book %q on %s from %s to %s. Location %q, notes %q, invitees %v.",
		draft.Title, draft.Account, draft.Start.Format(time.RFC3339), draft.End.Format(time.RFC3339), draft.Location, draft.Notes, draft.Attendees)
	return voicelive.Output(struct {
		*calendarDraft
		Summary string `json:"summary"`
	}{&draft, summary})
}

// Require exactly one object and the fields declared by this tool.
func decodeCalendarArguments(raw string, target any) bool {
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	return strings.HasPrefix(strings.TrimSpace(raw), "{") && json.Valid([]byte(raw)) && decoder.Decode(target) == nil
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
	var app voiceLiveAppSession
	var revision struct {
		calendarRef
		calendarPatch
	}
	invalid := voicelive.ErrorOutput("invalid_arguments")
	switch request.Name {
	case voicelive.ToolConfirmCalendarEvent:
		return s.confirmCalendarEvent(ctx, session, request, connector)
	case voicelive.ToolGetCalendarDraft:
		if !decodeCalendarArguments(request.Arguments, &struct{}{}) {
			return invalid, nil
		}
	case voicelive.ToolDiscardCalendarDraft:
		if !decodeCalendarArguments(request.Arguments, &revision.calendarRef) {
			return invalid, nil
		}
	case voicelive.ToolReviseCalendarEvent:
		if !decodeCalendarArguments(request.Arguments, &revision) {
			return invalid, nil
		}
		if revision.Title == nil && revision.Start == nil && revision.End == nil && revision.Minutes == nil &&
			revision.Location == nil && revision.Notes == nil && revision.Attendees == nil {
			return voicelive.ErrorDetailOutput("empty_calendar_revision", "Provide at least one event field to change."), nil
		}
	case voicelive.ToolDraftCalendarEvent:
		var draft struct {
			calendarPatch
			Account string `json:"account"`
		}
		if !decodeCalendarArguments(request.Arguments, &draft) {
			return invalid, nil
		}
		revision.calendarPatch = draft.calendarPatch
		var output string
		var err error
		app, output, err = connector.resolve(ctx, session, []string{"google_calendar"}, draft.Account)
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
		event, valid := (calendarEvent{}).apply(revision.calendarPatch)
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
	if revision.calendarRef != current.calendarRef {
		return voicelive.ErrorOutput("stale_calendar_draft"), nil
	}
	if request.Name == voicelive.ToolDiscardCalendarDraft {
		s.removeCalendarDraftLocked(scope)
		return voicelive.Output(map[string]string{"status": "discarded"}), nil
	}
	next := *current
	event, valid := next.calendarEvent.apply(revision.calendarPatch)
	if !valid {
		return voicelive.ErrorOutput("invalid_calendar_event"), nil
	}
	next.calendarEvent = event
	return s.saveCalendarDraftLocked(scope, next, request.TurnId), nil
}

func (s *Service) confirmCalendarEvent(ctx context.Context, session voicelive.Session, request teamhubinternal.VoiceLiveToolCall, connector *liveCalendarConnector) (string, error) {
	var args struct {
		calendarApproval
		Confirmed voicelive.LooseBool `json:"confirmed"`
	}
	// A confirmation cannot carry edits, even when its token is current.
	if !decodeCalendarArguments(request.Arguments, &args) || !bool(args.Confirmed) {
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
		return voicelive.Output(draft.calendarReceipt), nil
	}
	app, output, err := connector.resolve(ctx, session, []string{"google_calendar"}, draft.Account)
	if err != nil {
		var domain *agentconnectedapps.Error
		if errors.As(err, &domain) {
			return voicelive.Output(calendarFailure(domain.Code, domain.Message)), nil
		}
		return voicelive.Output(calendarFailure("calendar_account_unavailable", "The connected account could not be verified.")), nil
	}
	if output != "" {
		return output, nil
	}
	if app.connection.ConnectionID != draft.connectionID || app.connection.Identity != draft.Account {
		return voicelive.ErrorOutput("calendar_account_changed"), nil
	}
	if err := connector.checkSession(ctx, session); err != nil {
		if errors.Is(err, voicelive.ErrNotFound) {
			s.ClearLiveCalendarDraft(session.ID)
			return stale, nil
		}
		return voicelive.Output(calendarFailure("session_check_failed", "The live session could not be verified.")), nil
	}
	// Account lookup can race another turn or close. Claim the same snapshot
	// exactly once before Execute, which may run immediately under always_allow.
	s.lifecycleMu.Lock()
	if s.calendarDraftLocked(scope) != current || ctx.Err() != nil {
		s.lifecycleMu.Unlock()
		return stale, nil
	}
	if current.Status != "needs_confirmation" {
		receipt := current.calendarReceipt
		s.lifecycleMu.Unlock()
		return voicelive.Output(receipt), nil
	}
	current.stopExpiryLocked()
	current.calendarReceipt = calendarReceipt{Status: "committing"}
	current.calendarEvent = calendarEvent{}
	s.lifecycleMu.Unlock()

	run, cancel := context.WithTimeout(context.WithoutCancel(ctx), voiceLiveConfirmedWriteTimeout)
	defer cancel()
	receipt := connector.CreateEvent(run, session, request, app, draft.calendarEvent)
	s.lifecycleMu.Lock()
	current.calendarReceipt = receipt
	if !s.closed && s.calendarDrafts[scope] == current {
		if receipt.Error == "stale_draft_confirmation" {
			s.removeCalendarDraftLocked(scope)
		} else {
			s.armCalendarExpiryLocked(scope, current)
		}
	}
	s.lifecycleMu.Unlock()
	return voicelive.Output(receipt), nil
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
func (c *liveCalendarConnector) CreateEvent(ctx context.Context, session voicelive.Session, request teamhubinternal.VoiceLiveToolCall, app voiceLiveAppSession, event calendarEvent) calendarReceipt {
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
		var domain *agentconnectedapps.Error
		if errors.As(err, &domain) {
			if domain.Code != "tool_execution_failed" {
				return calendarFailure(domain.Code, domain.Message)
			}
			return calendarUnknown(domain.Message)
		}
		return calendarUnknown("The connector did not return a reliable result.")
	}
	if result.Confirmation == nil {
		return calendarReceipt{Status: "succeeded"}
	}
	held := result.Confirmation
	if held.Connection.ID != app.connection.ConnectionID {
		return calendarFailure("calendar_account_changed", "The held action belongs to a different account.")
	}
	if err := c.checkSession(ctx, session); err != nil {
		if errors.Is(err, voicelive.ErrNotFound) {
			return calendarFailure("stale_draft_confirmation", "The live session ended before the event could be created.")
		}
		return calendarFailure("session_check_failed", "The live session could not be verified.")
	}
	status, outcome, _ := c.apps.ExecuteConfirmed(ctx, op, session.TenantID, session.Agent.ID, held.Connection.ID, held.Action)
	switch status {
	case "succeeded":
		return calendarReceipt{Status: status, Detail: voicelive.Snippet(outcome)}
	case "failed":
		return calendarFailure("calendar_create_failed", outcome)
	default:
		return calendarUnknown(outcome)
	}
}

func calendarFailure(code, detail string) calendarReceipt {
	return calendarReceipt{Status: "failed", Error: voicelive.Snippet(code), Detail: voicelive.Snippet(detail),
		Next: "Tell the user the event was not created. Resolve the issue before asking for approval on a new draft."}
}

func calendarUnknown(detail string) calendarReceipt {
	return calendarReceipt{Status: "outcome_unknown", Detail: voicelive.Snippet(detail),
		Next: "Do not retry. Check the calendar and tell the user what you can verify."}
}
