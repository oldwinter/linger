package runcommunication

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
)

func runTokenFixture(url string) (clicredential.RunTokenRequest, clicredential.IssuedRunToken) {
	req := clicredential.RunTokenRequest{TenantID: "test_tenant", AgentID: "test_agent", RunID: "test_run", ContextKind: "room", ContextID: "test_room", PolicyMode: "default"}
	return req, clicredential.IssuedRunToken{
		CommunicationGrant: "synthetic-grant", AccessToken: "th_run_synthetic.fixture", RunID: req.RunID, ContextKind: req.ContextKind,
		ContextID: req.ContextID, PolicyMode: req.PolicyMode, ExpiresAt: time.Now().Add(time.Minute),
		Profile: clicredential.Profile{URL: url, TenantID: req.TenantID, AgentID: req.AgentID},
	}
}

func TestRunCommunicationRequiresMatchingCapability(t *testing.T) {
	req, issued := runTokenFixture("http://localhost")
	for _, mutate := range []func(*clicredential.IssuedRunToken){
		func(i *clicredential.IssuedRunToken) { i.CommunicationGrant = "" },
		func(i *clicredential.IssuedRunToken) { i.ContextKind = "task" },
		func(i *clicredential.IssuedRunToken) { i.ContextID = "elsewhere" },
		func(i *clicredential.IssuedRunToken) { i.Profile.TenantID = "other" },
		func(i *clicredential.IssuedRunToken) { i.Profile.AgentID = "other" },
		func(i *clicredential.IssuedRunToken) { i.RunID = "other" },
		func(i *clicredential.IssuedRunToken) { i.PolicyMode = "read_only_sweep" },
		func(i *clicredential.IssuedRunToken) { i.ExternalNonOwner = true },
		func(i *clicredential.IssuedRunToken) { i.ExpiresAt = time.Now().Add(-time.Minute) },
		func(i *clicredential.IssuedRunToken) { i.AccessToken = "unsigned" },
	} {
		invalid := issued
		mutate(&invalid)
		c := New(req, issued)
		if c == nil || New(req, invalid) != nil || c.Renew(invalid) || c.bearer != "" || c.grant != "" {
			t.Fatal("ineligible token retained a native communication capability")
		}
	}
}

func TestRunCommunicationNeverReplaysAmbiguousWrite(t *testing.T) {
	for _, tt := range []struct {
		name            string
		status          int
		response, query string
		want            State
		queries         int32
	}{
		{"confirmed", 200, `{"state":"confirmed"}`, "", Confirmed, 0},
		{"lost receipt", 503, "", `{"state":"confirmed"}`, Confirmed, 1},
		{"malformed", 200, "{", `{"state":"unknown"}`, Unknown, 1},
		{"unexpected", 200, `{"state":"ok"}`, "", Unknown, 1},
		{"forbidden", 403, "", "", Denied, 0},
		{"conflict", 409, "", "", Conflict, 0},
		{"redirect", 307, "", "", Unknown, 1},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var writes, queries atomic.Int32
			action := Request{Action: "reply", Text: "Explicit public result"}
			original, _ := json.Marshal(action)
			digest := sha256.Sum256(original)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("X-TeamHub-Run-Grant") != "synthetic-grant" || r.Method != http.MethodPost || r.URL.Path != "/api/agent/v1/run-communication" || r.Header.Get("X-TeamHub-Expected-Agent-Id") != "test_agent" || r.Header.Get("X-TeamHub-Expected-Tenant-Id") != "test_tenant" {
					t.Error("unexpected authority or transport")
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				var req Request
				if json.NewDecoder(r.Body).Decode(&req) != nil {
					t.Error("bad body")
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				if req.Action == "status" {
					queries.Add(1)
					if req.Receipt != "reply" || req.Text != "" || req.Options != nil || req.Digest != hex.EncodeToString(digest[:]) {
						t.Error("unsafe confirmation request")
					}
					_, _ = w.Write([]byte(tt.query))
					return
				}
				writes.Add(1)
				if req.Action != "reply" || req.Text != action.Text {
					t.Error("unexpected write")
				}
				if tt.status == 307 {
					w.Header().Set("Location", "/other")
				}
				w.WriteHeader(tt.status)
				_, _ = w.Write([]byte(tt.response))
			}))
			defer server.Close()
			client := New(runTokenFixture(server.URL))
			if got := client.Execute(t.Context(), action); got != tt.want || writes.Load() != 1 || queries.Load() != tt.queries {
				t.Fatalf("got %q, writes %d, queries %d", got, writes.Load(), queries.Load())
			}
		})
	}
}

func TestRunCommunicationStatusNeverWrites(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		var req Request
		if json.NewDecoder(r.Body).Decode(&req) != nil || req.Action != "status" || req.Text != "" {
			t.Error("unexpected write")
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer server.Close()
	client := New(runTokenFixture(server.URL))
	if client.Execute(t.Context(), Request{Action: "status", Receipt: "decision"}) != Unknown {
		t.Fatal("unknown reported as successful")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if client.Execute(ctx, Request{Action: "reply", Text: "Do not publish"}) != Denied || requests.Load() != 1 {
		t.Fatal("unexpected follow-up")
	}
}

func TestRunCommunicationLateCommitAfterResponseTimeout(t *testing.T) {
	var writes, reads atomic.Int32
	var committed atomic.Bool
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req Request
		if json.NewDecoder(r.Body).Decode(&req) != nil {
			t.Error("bad request")
			return
		}
		switch req.Action {
		case "reply":
			writes.Add(1)
			// Keep the response open until after the client's HTTP deadline.
			// A canceled connection does not determine the transaction outcome.
			<-release
		case "status":
			count := reads.Add(1)
			if req.Text != "" || req.Receipt != "reply" || (count == 1 && req.Digest == "") {
				t.Error("missing receipt binding or unexpected content")
			}
			if committed.Load() {
				_, _ = w.Write([]byte(`{"state":"confirmed"}`))
			} else {
				_, _ = w.Write([]byte(`{"state":"unknown"}`))
			}
		default:
			t.Error("unexpected action")
		}
	}))
	defer server.Close()
	defer close(release)
	client := New(runTokenFixture(server.URL))
	client.http.Timeout = time.Second
	if state := client.Execute(t.Context(), Request{Action: "reply", Text: "Result"}); state != Unknown || writes.Load() != 1 || reads.Load() != 1 {
		t.Fatalf("timeout state %q writes %d reads %d", state, writes.Load(), reads.Load())
	}
	committed.Store(true)
	if state := client.Execute(t.Context(), Request{Action: "status", Receipt: "reply"}); state != Confirmed || writes.Load() != 1 || reads.Load() != 2 {
		t.Fatalf("late state %q writes %d reads %d", state, writes.Load(), reads.Load())
	}
}

func TestRenewCannotChangeRunReviewPolicy(t *testing.T) {
	req, issued := runTokenFixture("http://localhost")
	c := New(req, issued)
	issued.CommunicationStandard = true
	if c.Standard() || c.Renew(issued) || c.bearer != "" || c.grant != "" {
		t.Fatal("renewal changed the review mode")
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type trackingReadCloser struct {
	io.Reader
	closed atomic.Bool
}

func (b *trackingReadCloser) Close() error {
	b.closed.Store(true)
	return nil
}

func TestExecuteGuardedPreHandoffCancelReturnsDeniedWithoutUncertain(t *testing.T) {
	t.Parallel()
	t.Run("pre_handoff_allowSend_false", func(t *testing.T) {
		t.Parallel()
		var calls atomic.Int32
		c := New(runTokenFixture("http://127.0.0.1:1"))
		c.http.Transport = roundTripFunc(func(*http.Request) (*http.Response, error) {
			calls.Add(1)
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"state":"confirmed"}`))}, nil
		})
		got := c.ExecuteGuarded(t.Context(), Request{Action: "reply", Text: "Blocked before transport"}, func() bool { return false })
		if got != Denied || calls.Load() != 0 {
			t.Fatalf("got %q calls=%d, want denied calls=0", got, calls.Load())
		}
	})

	t.Run("pre_handoff_ctx_canceled_before_transport", func(t *testing.T) {
		t.Parallel()
		var calls atomic.Int32
		c := New(runTokenFixture("http://127.0.0.1:1"))
		c.http.Transport = roundTripFunc(func(*http.Request) (*http.Response, error) {
			calls.Add(1)
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"state":"confirmed"}`))}, nil
		})
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		got := c.ExecuteGuarded(ctx, Request{Action: "reply", Text: "Canceled at handoff"}, func() bool {
			cancel()
			return false
		})
		if got != Denied || calls.Load() != 0 {
			t.Fatalf("got %q calls=%d, want denied calls=0", got, calls.Load())
		}
	})

	t.Run("pre_handoff_ctx_canceled_after_allowSend_true", func(t *testing.T) {
		t.Parallel()
		var calls atomic.Int32
		c := New(runTokenFixture("http://127.0.0.1:1"))
		c.http.Transport = roundTripFunc(func(*http.Request) (*http.Response, error) {
			calls.Add(1)
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"state":"confirmed"}`))}, nil
		})
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		got := c.ExecuteGuarded(ctx, Request{Action: "reply", Text: "Canceled after allowSend"}, func() bool {
			cancel()
			return true
		})
		if got != Denied || calls.Load() != 0 {
			t.Fatalf("got %q calls=%d, want denied calls=0", got, calls.Load())
		}
	})

	t.Run("post_handoff_inflight_ctx_cancel_returns_unknown", func(t *testing.T) {
		t.Parallel()
		var calls atomic.Int32
		arrived := make(chan struct{})
		c := New(runTokenFixture("http://127.0.0.1:1"))
		c.http.Transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
			calls.Add(1)
			close(arrived)
			<-r.Context().Done()
			return nil, r.Context().Err()
		})
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		done := make(chan State, 1)
		go func() {
			done <- c.ExecuteGuarded(ctx, Request{Action: "reply", Text: "In flight"}, func() bool { return true })
		}()
		joined := false
		defer func() {
			if joined {
				return
			}
			cancel()
			timer := time.NewTimer(5 * time.Second)
			defer timer.Stop()
			select {
			case <-done:
			case <-timer.C:
				t.Errorf("timed out joining ExecuteGuarded goroutine during cleanup")
			}
		}()
		select {
		case <-arrived:
		case <-time.After(10 * time.Second):
			t.Fatal("timed out waiting for RoundTrip handoff")
		}
		cancel()
		select {
		case got := <-done:
			joined = true
			if got != Unknown || calls.Load() != 1 {
				t.Fatalf("got %q calls=%d, want unknown calls=1", got, calls.Load())
			}
		case <-time.After(10 * time.Second):
			t.Fatal("timed out waiting for ExecuteGuarded to settle")
		}
	})

	t.Run("pre_handoff_client_timeout_during_allowSend_returns_denied", func(t *testing.T) {
		t.Parallel()
		synctest.Test(t, func(t *testing.T) {
			for _, allowResult := range []bool{false, true} {
				var calls atomic.Int32
				var allowCalls atomic.Int32
				c := New(runTokenFixture("http://127.0.0.1:1"))
				c.http.Timeout = 50 * time.Millisecond
				c.http.Transport = roundTripFunc(func(*http.Request) (*http.Response, error) {
					calls.Add(1)
					return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"state":"confirmed"}`))}, nil
				})
				got := c.ExecuteGuarded(t.Context(), Request{Action: "reply", Text: "Timeout during allowSend"}, func() bool {
					allowCalls.Add(1)
					timer := time.NewTimer(2 * c.http.Timeout)
					defer timer.Stop()
					<-timer.C
					return allowResult
				})
				if got != Denied || calls.Load() != 0 || allowCalls.Load() != 1 {
					t.Fatalf("allowResult=%v: got %q calls=%d allowCalls=%d, want denied calls=0 allowCalls=1",
						allowResult, got, calls.Load(), allowCalls.Load())
				}
			}
		})
	})

	t.Run("receipt_pre_handoff_refusal_preserves_unknown", func(t *testing.T) {
		t.Parallel()
		var calls atomic.Int32
		var allowCount atomic.Int32
		c := New(runTokenFixture("http://127.0.0.1:1"))
		c.http.Transport = roundTripFunc(func(*http.Request) (*http.Response, error) {
			calls.Add(1)
			return &http.Response{StatusCode: http.StatusServiceUnavailable, Body: io.NopCloser(strings.NewReader(""))}, nil
		})
		// Callback 1 is the write transport guard, callback 2 is ExecuteGuarded's
		// pre-receipt check, and callback 3 is the receipt's preHandoffRoundTripper guard.
		got := c.ExecuteGuarded(t.Context(), Request{Action: "reply", Text: "Uncertain write"}, func() bool {
			return allowCount.Add(1) <= 2
		})
		if got != Unknown || calls.Load() != 1 || allowCount.Load() != 3 {
			t.Fatalf("got %q calls=%d allowCount=%d, want unknown calls=1 allowCount=3", got, calls.Load(), allowCount.Load())
		}
	})

	t.Run("pre_handoff_round_tripper_closes_req_body_on_early_refusal", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name    string
			prepare func(context.Context) (context.Context, func() bool)
		}{
			{
				name: "ctx_canceled_before_allowSend",
				prepare: func(parent context.Context) (context.Context, func() bool) {
					ctx, cancel := context.WithCancel(parent)
					cancel()
					return ctx, func() bool { return true }
				},
			},
			{
				name: "allowSend_false",
				prepare: func(parent context.Context) (context.Context, func() bool) {
					return parent, func() bool { return false }
				},
			},
			{
				name: "ctx_canceled_after_allowSend_true",
				prepare: func(parent context.Context) (context.Context, func() bool) {
					ctx, cancel := context.WithCancel(parent)
					return ctx, func() bool {
						cancel()
						return true
					}
				},
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				var baseCalls atomic.Int32
				ctx, allowSend := tc.prepare(t.Context())
				body := &trackingReadCloser{Reader: strings.NewReader(`{"action":"reply","text":"hi"}`)}
				req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://127.0.0.1:1/api/agent/v1/run-communication", body)
				if err != nil {
					t.Fatalf("new request: %v", err)
				}
				rt := preHandoffRoundTripper{
					base: roundTripFunc(func(*http.Request) (*http.Response, error) {
						baseCalls.Add(1)
						return nil, nil
					}),
					allowSend: allowSend,
				}
				resp, err := rt.RoundTrip(req)
				if resp != nil || !errors.Is(err, errCanceledBeforeTransport) {
					t.Fatalf("RoundTrip = (%v, %v), want (nil, errCanceledBeforeTransport)", resp, err)
				}
				if baseCalls.Load() != 0 {
					t.Fatalf("base RoundTrip calls = %d, want 0", baseCalls.Load())
				}
				if !body.closed.Load() {
					t.Fatal("expected preHandoffRoundTripper to close req.Body on early refusal")
				}
			})
		}
	})
}
