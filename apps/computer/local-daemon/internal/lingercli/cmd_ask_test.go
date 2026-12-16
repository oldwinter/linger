package lingercli

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestAskWaitForRun(t *testing.T) {
	const failed = `{"room_id":"room_1","agent":{"id":"agent_1"},"run_id":"run_1","status":"aborted","replied":false,"failure":{"code":"model_not_offered","detail":"Choose a different model","account_email":"private@example.com"}}`
	const cancelled = `{"room_id":"room_1","agent":{"id":"agent_1"},"run_id":"run_1","status":"aborted","replied":false,"stop_reason":"user_cancelled"}`
	const aborted = `{"room_id":"room_1","agent":{"id":"agent_1"},"run_id":"run_1","status":"aborted","replied":false,"event_ordinal":7}`
	const active = `{"room_id":"room_1","agent":{"id":"agent_1"},"run_id":"run_1","status":"active","replied":false}`
	const unrelated = `{"room_id":"room_2","agent":{"id":"agent_1"},"run_id":"run_2","status":"aborted"},
		{"room_id":"room_1","agent":{"id":"agent_2"},"run_id":"run_3","status":"aborted"},
		{"room_id":"room_1","agent":{"id":"agent_1"},"run_id":"run_4","status":"aborted","replied":true}`

	for _, tc := range []struct {
		name       string
		runs       string
		event      string
		replyPoll  int32
		wantError  string
		wantReason string
		timeout    bool
		plain      bool
		noWait     bool
	}{
		{name: "immediate failure", runs: failed, wantError: "AGENT_RUN_FAILED", wantReason: "Choose a different model"},
		{name: "cancelled", runs: cancelled, wantError: "AGENT_RUN_CANCELLED", wantReason: "user_cancelled"},
		{name: "cancellation from stopped event", runs: aborted, event: `"outcome":"canceled"`, wantError: "AGENT_RUN_CANCELLED", wantReason: "cancelled"},
		{name: "quota from stopped event", runs: aborted, event: `"outcome":"failed","failure":{"code":"rate_limited","quota_resets_at":"2026-12-17T00:00:00Z"}`, wantError: "AGENT_RUN_FAILED", wantReason: "2026-12-17T00:00:00Z"},
		{name: "terminal output", runs: failed, wantError: "AGENT_RUN_FAILED", wantReason: "model_not_offered", plain: true},
		{name: "already posted reply takes precedence", runs: failed, replyPoll: 1},
		{name: "active until reply", runs: active, replyPoll: 2},
		{name: "ignore unrelated or replied runs", runs: unrelated, replyPoll: 2},
		{name: "older server without run lookup", replyPoll: 2},
		{name: "actual timeout", runs: active, timeout: true},
		{name: "no wait skips both polls", runs: failed, noWait: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var runPolls, messagePolls atomic.Int32
			mux := http.NewServeMux()
			mux.HandleFunc("GET /v0/tenants/tenant_1/agents", func(w http.ResponseWriter, r *http.Request) {
				_, _ = fmt.Fprint(w, `{"items":[{"actor":{"id":"agent_1","display_name":"Notes"},"direct_room_id":"room_1"}]}`)
			})
			mux.HandleFunc("POST /v0/rooms/room_1/messages", func(w http.ResponseWriter, r *http.Request) {
				_, _ = fmt.Fprint(w, `{"id":"msg_1","room_seq":10}`)
			})
			mux.HandleFunc("GET /v0/rooms/room_1/runtime-presentation-runs", func(w http.ResponseWriter, r *http.Request) {
				runPolls.Add(1)
				if r.URL.RawQuery != "message_id=msg_1" {
					t.Errorf("expected only the posted message, got %q", r.URL.RawQuery)
				}
				if tc.runs == "" {
					http.NotFound(w, r)
					return
				}
				_, _ = fmt.Fprintf(w, `{"items":[%s]}`, tc.runs)
			})
			mux.HandleFunc("GET /v0/rooms/room_1/runs/run_1/runtime-presentation-events", func(w http.ResponseWriter, r *http.Request) {
				if tc.event == "" || r.URL.RawQuery != "after=6&limit=1" {
					t.Errorf("unexpected presentation lookup: %s", r.URL)
				}
				_, _ = fmt.Fprintf(w, `{"items":[{"event":{"type":"status.changed","status":"stopped",%s}}]}`, tc.event)
			})
			mux.HandleFunc("GET /v0/rooms/room_1/messages", func(w http.ResponseWriter, r *http.Request) {
				if messagePolls.Add(1) == tc.replyPoll {
					_, _ = fmt.Fprint(w, `{"items":[{"id":"reply","author":{"id":"agent_1"},"message_kind":"conversation","room_seq":12,"raw_message":"Answer"}]}`)
					return
				}
				_, _ = fmt.Fprint(w, `{"items":[{"id":"other","author":{"id":"agent_1"},"room_seq":11,"reply_to_message_id":"older"}]}`)
			})
			server := httptest.NewServer(mux)
			defer server.Close()
			var stdout, stderr bytes.Buffer
			rt := &Runtime{
				HTTPClient: server.Client(), Stdout: &stdout, Stderr: &stderr,
				Env: map[string]string{
					"LINGER_SERVER_URL": server.URL, "LINGER_TENANT_ID": "tenant_1",
					"LINGER_SESSION_COOKIE": "test", "LINGER_HOME": t.TempDir(),
				},
			}
			args := []string{"ask", "Notes", "Hello", "--timeout", "1"}
			if !tc.plain {
				args = append(args, "--json")
			}
			if tc.noWait {
				args = append(args, "--no-wait")
			}
			exit := Run(context.Background(), args, rt)
			wantOK := tc.wantError == "" && !tc.timeout
			if (exit == 0) != wantOK {
				t.Fatalf("exit %d, stdout=%s stderr=%s", exit, &stdout, &stderr)
			}
			if tc.wantError != "" && (messagePolls.Load() != 1 || runPolls.Load() != 1) {
				t.Fatalf("expected first-poll exit, got %d messages and %d runs", messagePolls.Load(), runPolls.Load())
			}
			if tc.plain {
				if stdout.Len() != 0 || !strings.Contains(stderr.String(), tc.wantError) || !strings.Contains(stderr.String(), tc.wantReason) {
					t.Fatalf("unexpected terminal output: %s %s", &stdout, &stderr)
				}
				return
			}
			var out struct {
				OK       bool         `json:"ok"`
				TimedOut bool         `json:"timed_out"`
				Reply    string       `json:"reply"`
				Error    *askRunError `json:"error"`
			}
			if err := json.Unmarshal(stdout.Bytes(), &out); err != nil || out.OK != wantOK || out.TimedOut != tc.timeout || stderr.Len() != 0 {
				t.Fatalf("unexpected output: %s %s", &stdout, &stderr)
			}
			if tc.wantError != "" {
				if out.Error == nil || out.Error.Code != tc.wantError || out.Error.RunID != "run_1" ||
					!strings.Contains(out.Error.Message, tc.wantReason) || strings.Contains(stdout.String(), "private@example.com") {
					t.Fatalf("unexpected run error: %s", &stdout)
				}
				if tc.runs == failed && (out.Error.Failure == nil || out.Error.Failure.Code != "model_not_offered" || out.Error.Failure.Detail != tc.wantReason) {
					t.Fatalf("missing structured failure: %s", &stdout)
				}
			} else if out.Error != nil {
				t.Fatalf("unexpected error: %s", &stdout)
			}
			if tc.replyPoll > 0 && (out.Reply != "Answer" || messagePolls.Load() != tc.replyPoll) {
				t.Fatalf("reply after %d polls: %s", messagePolls.Load(), &stdout)
			}
			if tc.noWait && (messagePolls.Load() != 0 || runPolls.Load() != 0) {
				t.Fatal("--no-wait must skip polling")
			}
			if tc.runs == "" && runPolls.Load() != 1 {
				t.Fatal("unsupported lookup should only be attempted once")
			}
			if tc.timeout && messagePolls.Load() < 2 {
				t.Fatal("returned timeout without waiting")
			}
		})
	}
}
