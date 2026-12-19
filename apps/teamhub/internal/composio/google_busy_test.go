package composio

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestGoogleCalendarBusyTimes(t *testing.T) {
	start := time.Date(2030, 4, 9, 9, 0, 0, 0, time.UTC)
	end := start.Add(8 * time.Hour)
	for _, tc := range []struct {
		name, data string
		want       int
	}{
		{"busy", `{"calendars":{"primary":{"busy":[{"start":"2030-04-09T08:00:00Z","end":"2030-04-09T10:00:00Z"}]}}}`, 1},
		{"free", `{"calendars":{"primary":{"busy":[]}}}`, 0},
		{"revoked", `{"calendars":{"primary":{"busy":[],"errors":[{"reason":"notFound"}]}}}`, -1},
		{"wrong calendar", `{"calendars":{"other":{"busy":[]}}}`, -1},
		{"missing availability", `{"calendars":{"primary":{}}}`, -1},
		{"invalid interval", `{"calendars":{"primary":{"busy":[{"start":"2030-04-09T11:00:00Z","end":"2030-04-09T10:00:00Z"}]}}}`, -1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var req proxyRequest
				if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
					t.Error(err)
				}
				if req.Method != http.MethodPost || req.Endpoint != "/freeBusy" || req.ConnectedAccountID != "connection" || string(req.Body) != `{"items":[{"id":"primary"}],"timeMax":"2030-04-09T17:00:00Z","timeMin":"2030-04-09T09:00:00Z"}` {
					t.Errorf("unexpected request %s %s %s", req.Method, req.Endpoint, req.Body)
				}
				_ = json.NewEncoder(w).Encode(proxyResponse{Status: http.StatusOK, Data: json.RawMessage(tc.data)})
			}))
			defer server.Close()
			client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
			if err != nil {
				t.Fatal(err)
			}
			intervals, err := client.GoogleCalendarBusyTimes(context.Background(), "connection", "primary", start, end)
			if tc.want < 0 {
				if err == nil {
					t.Fatal("accepted incomplete availability")
				}
				return
			}
			if err != nil || len(intervals) != tc.want || (tc.want == 1 && !intervals[0].Start.Equal(start)) {
				t.Fatalf("busy=%v err=%v", intervals, err)
			}
		})
	}
}
