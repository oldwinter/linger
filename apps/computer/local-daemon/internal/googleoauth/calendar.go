package googleoauth

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// CalendarClient calls Google's official Calendar v3 REST API directly using
// OAuth tokens managed by Manager.
type CalendarClient struct {
	api apiClient
}

// NewCalendarClient constructs a direct Google Calendar REST API adapter.
func NewCalendarClient(manager *Manager) *CalendarClient {
	base := DefaultCalendarAPIBase
	if manager != nil {
		base = manager.endpoints.CalendarBase
	}
	return &CalendarClient{api: newAPIClient(manager, "calendar", base, defaultMaxJSONBytes)}
}

// CalendarListEntry describes one Google Calendar visible to the account.
type CalendarListEntry struct {
	ID          string `json:"id"`
	Summary     string `json:"summary"`
	Description string `json:"description,omitempty"`
	TimeZone    string `json:"timeZone,omitempty"`
	AccessRole  string `json:"accessRole,omitempty"`
	Primary     bool   `json:"primary,omitempty"`
}

// CalendarListResponse is one page of Google Calendar entries.
type CalendarListResponse struct {
	Items         []CalendarListEntry `json:"items"`
	NextPageToken string              `json:"nextPageToken,omitempty"`
}

// ListCalendarsOptions controls calendar list pagination.
type ListCalendarsOptions struct {
	MaxResults int
	PageToken  string
}

// EventDateTime represents the start or end timestamp of a calendar event.
type EventDateTime struct {
	Date     string `json:"date,omitempty"`
	DateTime string `json:"dateTime,omitempty"`
	TimeZone string `json:"timeZone,omitempty"`
}

// EventAttendee describes an attendee on a calendar event.
type EventAttendee struct {
	Email          string `json:"email,omitempty"`
	DisplayName    string `json:"displayName,omitempty"`
	ResponseStatus string `json:"responseStatus,omitempty"`
}

// CalendarEvent is a Google Calendar event resource.
type CalendarEvent struct {
	ID          string          `json:"id"`
	Status      string          `json:"status,omitempty"`
	Summary     string          `json:"summary,omitempty"`
	Description string          `json:"description,omitempty"`
	Location    string          `json:"location,omitempty"`
	HTMLLink    string          `json:"htmlLink,omitempty"`
	Start       EventDateTime   `json:"start"`
	End         EventDateTime   `json:"end"`
	Attendees   []EventAttendee `json:"attendees,omitempty"`
}

// CalendarEventsResponse is one page of Google Calendar events.
type CalendarEventsResponse struct {
	Summary       string          `json:"summary,omitempty"`
	TimeZone      string          `json:"timeZone,omitempty"`
	Items         []CalendarEvent `json:"items"`
	NextPageToken string          `json:"nextPageToken,omitempty"`
}

// ListEventsOptions filters Google Calendar event list and search calls.
type ListEventsOptions struct {
	Query        string
	TimeMin      time.Time
	TimeMax      time.Time
	SingleEvents bool
	OrderBy      string
	MaxResults   int
	PageToken    string
}

// ListCalendars retrieves the user's Google Calendar list.
func (c *CalendarClient) ListCalendars(ctx context.Context, opts ListCalendarsOptions) (CalendarListResponse, error) {
	q := url.Values{}
	if opts.MaxResults > 0 {
		q.Set("maxResults", strconv.Itoa(min(opts.MaxResults, 250)))
	}
	if strings.TrimSpace(opts.PageToken) != "" {
		q.Set("pageToken", strings.TrimSpace(opts.PageToken))
	}
	var out CalendarListResponse
	if err := c.api.doJSON(ctx, http.MethodGet, "/calendar/v3/users/me/calendarList", q, nil, &out); err != nil {
		return CalendarListResponse{}, err
	}
	if out.Items == nil {
		out.Items = []CalendarListEntry{}
	}
	return out, nil
}

// ListEvents lists or searches events in calendarID (defaulting to "primary").
func (c *CalendarClient) ListEvents(ctx context.Context, calendarID string, opts ListEventsOptions) (CalendarEventsResponse, error) {
	if strings.TrimSpace(calendarID) == "" {
		calendarID = "primary"
	}
	escapedCalendarID, err := validatePathSegment("calendar_id", calendarID)
	if err != nil {
		return CalendarEventsResponse{}, err
	}
	q := url.Values{}
	if strings.TrimSpace(opts.Query) != "" {
		q.Set("q", strings.TrimSpace(opts.Query))
	}
	if !opts.TimeMin.IsZero() {
		q.Set("timeMin", opts.TimeMin.UTC().Format(time.RFC3339))
	}
	if !opts.TimeMax.IsZero() {
		q.Set("timeMax", opts.TimeMax.UTC().Format(time.RFC3339))
	}
	if opts.SingleEvents {
		q.Set("singleEvents", "true")
	}
	if strings.TrimSpace(opts.OrderBy) != "" {
		q.Set("orderBy", strings.TrimSpace(opts.OrderBy))
	}
	if opts.MaxResults > 0 {
		q.Set("maxResults", strconv.Itoa(min(opts.MaxResults, 250)))
	}
	if strings.TrimSpace(opts.PageToken) != "" {
		q.Set("pageToken", strings.TrimSpace(opts.PageToken))
	}
	var out CalendarEventsResponse
	if err := c.api.doJSON(ctx, http.MethodGet, "/calendar/v3/calendars/"+escapedCalendarID+"/events", q, nil, &out); err != nil {
		return CalendarEventsResponse{}, err
	}
	if out.Items == nil {
		out.Items = []CalendarEvent{}
	}
	return out, nil
}

// GetEvent reads a single event by calendar ID and event ID.
func (c *CalendarClient) GetEvent(ctx context.Context, calendarID, eventID string) (CalendarEvent, error) {
	if strings.TrimSpace(calendarID) == "" {
		calendarID = "primary"
	}
	escapedCalendarID, err := validatePathSegment("calendar_id", calendarID)
	if err != nil {
		return CalendarEvent{}, err
	}
	escapedEventID, err := validatePathSegment("event_id", eventID)
	if err != nil {
		return CalendarEvent{}, err
	}
	var out CalendarEvent
	if err := c.api.doJSON(ctx, http.MethodGet, "/calendar/v3/calendars/"+escapedCalendarID+"/events/"+escapedEventID, nil, nil, &out); err != nil {
		return CalendarEvent{}, err
	}
	return out, nil
}

// CalendarEventInput specifies mutable fields for creating or patching a Google
// Calendar event. Server-side callers must enforce TierConfirmStrict Sponsor
// confirmation before invoking calendar mutation methods.
type CalendarEventInput struct {
	Summary     string          `json:"summary,omitempty"`
	Description string          `json:"description,omitempty"`
	Location    string          `json:"location,omitempty"`
	Start       *EventDateTime  `json:"start,omitempty"`
	End         *EventDateTime  `json:"end,omitempty"`
	Attendees   []EventAttendee `json:"attendees,omitempty"`
	SendUpdates string          `json:"-"`
}

// CreateEvent creates a new event in calendarID (defaulting to "primary").
// Callers must enforce server-side TierConfirmStrict confirmation first.
func (c *CalendarClient) CreateEvent(ctx context.Context, calendarID string, input CalendarEventInput) (CalendarEvent, error) {
	if strings.TrimSpace(calendarID) == "" {
		calendarID = "primary"
	}
	escapedCalendarID, err := validatePathSegment("calendar_id", calendarID)
	if err != nil {
		return CalendarEvent{}, err
	}
	body, q, err := buildCalendarEventPayload(input, true)
	if err != nil {
		return CalendarEvent{}, err
	}
	var out CalendarEvent
	if err := c.api.doJSON(ctx, http.MethodPost, "/calendar/v3/calendars/"+escapedCalendarID+"/events", q, body, &out); err != nil {
		return CalendarEvent{}, err
	}
	return out, nil
}

// UpdateEvent patches an existing event in calendarID (defaulting to "primary").
// Callers must enforce server-side TierConfirmStrict confirmation first.
func (c *CalendarClient) UpdateEvent(ctx context.Context, calendarID, eventID string, input CalendarEventInput) (CalendarEvent, error) {
	if strings.TrimSpace(calendarID) == "" {
		calendarID = "primary"
	}
	escapedCalendarID, err := validatePathSegment("calendar_id", calendarID)
	if err != nil {
		return CalendarEvent{}, err
	}
	escapedEventID, err := validatePathSegment("event_id", eventID)
	if err != nil {
		return CalendarEvent{}, err
	}
	body, q, err := buildCalendarEventPayload(input, false)
	if err != nil {
		return CalendarEvent{}, err
	}
	var out CalendarEvent
	if err := c.api.doJSON(ctx, http.MethodPatch, "/calendar/v3/calendars/"+escapedCalendarID+"/events/"+escapedEventID, q, body, &out); err != nil {
		return CalendarEvent{}, err
	}
	return out, nil
}

// DeleteEvent deletes an event from calendarID (defaulting to "primary").
// Callers must enforce server-side TierConfirmStrict confirmation first.
func (c *CalendarClient) DeleteEvent(ctx context.Context, calendarID, eventID, sendUpdates string) error {
	if strings.TrimSpace(calendarID) == "" {
		calendarID = "primary"
	}
	escapedCalendarID, err := validatePathSegment("calendar_id", calendarID)
	if err != nil {
		return err
	}
	escapedEventID, err := validatePathSegment("event_id", eventID)
	if err != nil {
		return err
	}
	q, err := calendarSendUpdatesQuery(sendUpdates)
	if err != nil {
		return err
	}
	return c.api.doJSON(ctx, http.MethodDelete, "/calendar/v3/calendars/"+escapedCalendarID+"/events/"+escapedEventID, q, nil, nil)
}

func buildCalendarEventPayload(input CalendarEventInput, requireCore bool) (map[string]any, url.Values, error) {
	q, err := calendarSendUpdatesQuery(input.SendUpdates)
	if err != nil {
		return nil, nil, err
	}
	body := map[string]any{}
	if summary := strings.TrimSpace(input.Summary); summary != "" {
		if strings.ContainsAny(summary, "\r\n\x00") || len(summary) > 1024 {
			return nil, nil, fmt.Errorf("%w: invalid calendar event summary", ErrInvalidInput)
		}
		body["summary"] = summary
	} else if requireCore {
		return nil, nil, fmt.Errorf("%w: calendar event summary is required", ErrInvalidInput)
	}
	if desc := strings.TrimSpace(input.Description); desc != "" {
		if strings.ContainsRune(desc, '\x00') || len(desc) > 8192 {
			return nil, nil, fmt.Errorf("%w: invalid calendar event description", ErrInvalidInput)
		}
		body["description"] = desc
	}
	if loc := strings.TrimSpace(input.Location); loc != "" {
		if strings.ContainsAny(loc, "\r\n\x00") || len(loc) > 1024 {
			return nil, nil, fmt.Errorf("%w: invalid calendar event location", ErrInvalidInput)
		}
		body["location"] = loc
	}
	if input.Start != nil {
		if err := validateEventDateTime("start", *input.Start); err != nil {
			return nil, nil, err
		}
		body["start"] = *input.Start
	} else if requireCore {
		return nil, nil, fmt.Errorf("%w: calendar event start is required", ErrInvalidInput)
	}
	if input.End != nil {
		if err := validateEventDateTime("end", *input.End); err != nil {
			return nil, nil, err
		}
		body["end"] = *input.End
	} else if requireCore {
		return nil, nil, fmt.Errorf("%w: calendar event end is required", ErrInvalidInput)
	}
	if len(input.Attendees) > 0 {
		attendees := make([]EventAttendee, 0, len(input.Attendees))
		for _, att := range input.Attendees {
			email := strings.TrimSpace(att.Email)
			if email == "" || len(email) > 320 || strings.ContainsAny(email, "\r\n\x00 ") {
				return nil, nil, fmt.Errorf("%w: invalid calendar attendee email", ErrInvalidInput)
			}
			displayName := strings.TrimSpace(att.DisplayName)
			if len(displayName) > 256 || strings.ContainsAny(displayName, "\r\n\x00") {
				return nil, nil, fmt.Errorf("%w: invalid calendar attendee display name", ErrInvalidInput)
			}
			attendees = append(attendees, EventAttendee{
				Email:       email,
				DisplayName: displayName,
			})
		}
		body["attendees"] = attendees
	}
	if len(body) == 0 {
		return nil, nil, fmt.Errorf("%w: calendar event update requires at least one field", ErrInvalidInput)
	}
	return body, q, nil
}

func validateEventDateTime(field string, dt EventDateTime) error {
	date := strings.TrimSpace(dt.Date)
	dateTime := strings.TrimSpace(dt.DateTime)
	if date == "" && dateTime == "" {
		return fmt.Errorf("%w: calendar event %s must specify date or dateTime", ErrInvalidInput, field)
	}
	if strings.ContainsAny(date+dateTime+dt.TimeZone, "\r\n\x00") {
		return fmt.Errorf("%w: calendar event %s contains invalid characters", ErrInvalidInput, field)
	}
	return nil
}

func calendarSendUpdatesQuery(sendUpdates string) (url.Values, error) {
	trimmed := strings.TrimSpace(sendUpdates)
	if trimmed == "" {
		return nil, nil
	}
	switch trimmed {
	case "all", "externalOnly", "none":
		return url.Values{"sendUpdates": {trimmed}}, nil
	default:
		return nil, fmt.Errorf("%w: unsupported sendUpdates value %q", ErrInvalidInput, trimmed)
	}
}
