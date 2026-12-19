package composio

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"
)

// BusyInterval is a half-open period of unavailability without event details.
type BusyInterval struct {
	Start time.Time `json:"start"`
	End   time.Time `json:"end"`
}

// GoogleCalendarBusyTimes reads availability within the requested window.
// Google's freeBusy API uses POST for this read-only query.
func (c *Client) GoogleCalendarBusyTimes(ctx context.Context, connectedAccountID, calendarID string, start, end time.Time) ([]BusyInterval, error) {
	if calendarID == "" || !start.Before(end) || end.Sub(start) > 25*time.Hour {
		return nil, errors.New("invalid Google Calendar availability window")
	}
	body, err := json.Marshal(map[string]any{"timeMin": start.UTC(), "timeMax": end.UTC(), "items": []map[string]string{{"id": calendarID}}})
	if err != nil {
		return nil, err
	}
	var wire struct {
		Calendars map[string]struct {
			Errors []json.RawMessage `json:"errors"`
			Busy   []BusyInterval    `json:"busy"`
		} `json:"calendars"`
	}
	if err := c.proxy(ctx, proxyRequest{ConnectedAccountID: connectedAccountID, Endpoint: "/freeBusy", Method: http.MethodPost, Body: body}, &wire, "query Google Calendar availability"); err != nil {
		return nil, err
	}
	calendar := wire.Calendars[calendarID]
	if len(calendar.Errors) > 0 || calendar.Busy == nil {
		return nil, errors.New("incomplete Google Calendar availability")
	}
	for i, interval := range calendar.Busy {
		if interval.Start.IsZero() || !interval.Start.Before(interval.End) || !interval.Start.Before(end) || !interval.End.After(start) {
			return nil, errors.New("invalid Google Calendar busy interval")
		}
		if interval.Start.Before(start) {
			calendar.Busy[i].Start = start
		}
		if interval.End.After(end) {
			calendar.Busy[i].End = end
		}
	}
	return calendar.Busy, nil
}
