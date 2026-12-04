package googleoauth

import (
	"context"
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
