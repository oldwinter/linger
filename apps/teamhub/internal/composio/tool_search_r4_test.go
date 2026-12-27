package composio

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestGetToolLatestDoesNotCacheIncomplete200OrEmpty204(t *testing.T) {
	cases := []struct {
		name       string
		statusCode int
		body       string
	}{
		{name: "empty 204", statusCode: http.StatusNoContent, body: ""},
		{name: "empty JSON 200", statusCode: http.StatusOK, body: `{}`},
		{name: "missing slug 200", statusCode: http.StatusOK, body: `{"name":"Incomplete","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`},
		{name: "missing name 200", statusCode: http.StatusOK, body: `{"slug":"NOTION_RECOVER","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`},
		{name: "missing input_parameters 200", statusCode: http.StatusOK, body: `{"slug":"NOTION_RECOVER","name":"Recover","version":"20260911_00","toolkit":{"slug":"notion"}}`},
		{name: "missing toolkit 200", statusCode: http.StatusOK, body: `{"slug":"NOTION_RECOVER","name":"Recover","version":"20260911_00","input_parameters":{"type":"object"}}`},
		{name: "invalid version 200", statusCode: http.StatusOK, body: `{"slug":"NOTION_RECOVER","name":"Recover","version":"latest","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var toolCalls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v3/tool_router/session":
					_, _ = w.Write([]byte(`{"session_id":"s_poison"}`))
				case "/api/v3/tool_router/session/s_poison/execute_meta":
					_, _ = w.Write([]byte(`{"data":{"success":true,"results":[{"primary_tool_slugs":["NOTION_RECOVER"]}]}}`))
				case "/api/v3/tools/NOTION_RECOVER":
					if toolCalls.Add(1) == 1 {
						w.WriteHeader(tc.statusCode)
						if tc.body != "" {
							_, _ = w.Write([]byte(tc.body))
						}
						return
					}
					_, _ = w.Write([]byte(`{"slug":"NOTION_RECOVER","name":"Recover","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			t.Cleanup(server.Close)

			client, err := newTestClient(Config{BaseURL: server.URL, APIKey: "key", HTTPClient: server.Client(), RetryLimit: -1})
			if err != nil {
				t.Fatal(err)
			}

			// First direct GetTool sees the bad payload and must not poison latestTools.
			if _, err := client.GetTool(t.Context(), "NOTION_RECOVER", "latest"); err != nil {
				t.Fatalf("first GetTool returned unexpected error: %v", err)
			}
			if _, cached := client.latestTools.get("NOTION_RECOVER"); cached {
				t.Fatalf("%s poisoned latestTools cache", tc.name)
			}

			// Subsequent SearchTools succeeds immediately without manual cache clearing.
			tools, err := client.SearchTools(t.Context(), ToolSearchRequest{
				UserID:             "owner",
				ConnectedAccountID: "ca_1",
				ToolkitSlug:        "notion",
				Query:              "recover tool",
				Limit:              1,
			})
			if err != nil {
				t.Fatalf("SearchTools after %s failed: %v", tc.name, err)
			}
			if len(tools) != 1 || tools[0].Slug != "NOTION_RECOVER" || tools[0].Version != "20260911_00" {
				t.Fatalf("SearchTools after %s returned %+v, want NOTION_RECOVER", tc.name, tools)
			}
			if got := toolCalls.Load(); got != 2 {
				t.Fatalf("expected 2 GetTool requests (bad + recovered), got %d", got)
			}
		})
	}
}

func TestToolSearchBoundsSpeculativeGetToolFanOut(t *testing.T) {
	for _, tc := range []struct {
		name           string
		tailStatusCode int
	}{
		{name: "limit=1 with 100 valid candidates and slow candidate 0", tailStatusCode: http.StatusOK},
		{name: "limit=1 with 100 candidates where tail returns 404 and candidate 0 is slow", tailStatusCode: http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			candidates := make([]string, 100)
			for i := range candidates {
				candidates[i] = fmt.Sprintf("NOTION_CAND_%03d", i)
			}

			var totalGetToolCalls atomic.Int32
			cand0Entered := make(chan struct{})
			releaseCand0 := make(chan struct{})
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.URL.Path == "/api/v3/tool_router/session":
					_, _ = w.Write([]byte(`{"session_id":"s_fanout"}`))
				case r.URL.Path == "/api/v3/tool_router/session/s_fanout/execute_meta":
					_ = json.NewEncoder(w).Encode(map[string]any{
						"data": map[string]any{
							"success": true,
							"results": []map[string]any{{"primary_tool_slugs": candidates}},
						},
					})
				case strings.HasPrefix(r.URL.Path, "/api/v3/tools/"):
					totalGetToolCalls.Add(1)
					slug := strings.TrimPrefix(r.URL.Path, "/api/v3/tools/")
					if slug == candidates[0] {
						close(cand0Entered)
						select {
						case <-releaseCand0:
						case <-r.Context().Done():
							return
						}
					} else if tc.tailStatusCode != http.StatusOK {
						w.WriteHeader(tc.tailStatusCode)
						return
					}
					_ = json.NewEncoder(w).Encode(map[string]any{
						"slug":             slug,
						"name":             slug,
						"version":          "20260911_00",
						"toolkit":          map[string]string{"slug": "notion"},
						"input_parameters": map[string]any{"type": "object"},
					})
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			t.Cleanup(func() {
				select {
				case <-releaseCand0:
				default:
					close(releaseCand0)
				}
				server.Close()
			})

			client, err := newTestClient(Config{
				BaseURL:          server.URL,
				APIKey:           "key",
				HTTPClient:       server.Client(),
				RetryLimit:       -1,
				FetchConcurrency: 6,
			})
			if err != nil {
				t.Fatal(err)
			}

			done := make(chan []Tool, 1)
			errCh := make(chan error, 1)
			go func() {
				tools, searchErr := client.SearchTools(t.Context(), ToolSearchRequest{
					UserID:             "owner",
					ConnectedAccountID: "ca_1",
					ToolkitSlug:        "notion",
					Query:              "find one tool",
					Limit:              1,
				})
				done <- tools
				errCh <- searchErr
			}()

			select {
			case <-cand0Entered:
			case <-time.After(5 * time.Second):
				t.Fatal("candidate 0 did not start")
			}
			// Allow sibling workers time to finish speculative calls while candidate 0 blocks.
			time.Sleep(50 * time.Millisecond)
			inFlightCalls := totalGetToolCalls.Load()
			close(releaseCand0)

			if err := <-errCh; err != nil {
				t.Fatalf("SearchTools failed: %v", err)
			}
			tools := <-done
			if len(tools) != 1 || tools[0].Slug != candidates[0] {
				t.Fatalf("got tools=%+v, want [%s]", tools, candidates[0])
			}
			if got := totalGetToolCalls.Load(); got > 8 {
				t.Fatalf("unbounded speculative GetTool fan-out: totalCalls=%d (while blocked=%d), want <= 8", got, inFlightCalls)
			}
		})
	}
}

func TestGetToolLatestCancelsDetached429RetryWhenLastWaiterLeaves(t *testing.T) {
	t.Run("canceling the last waiter during 429 backoff prevents orphan retry", func(t *testing.T) {
		var upstreamCalls atomic.Int32
		first429Sent := make(chan struct{})
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if upstreamCalls.Add(1) == 1 {
				w.Header().Set("Retry-After", "1")
				w.WriteHeader(http.StatusTooManyRequests)
				close(first429Sent)
				return
			}
			_, _ = w.Write([]byte(`{"slug":"ORPHAN_429","name":"Orphan","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
		}))
		t.Cleanup(server.Close)

		client, err := newTestClient(Config{
			BaseURL:       server.URL,
			APIKey:        "key",
			HTTPClient:    server.Client(),
			RetryLimit:    1,
			MaxRetryAfter: 120 * time.Millisecond,
		})
		if err != nil {
			t.Fatal(err)
		}

		ctx, cancel := context.WithCancel(t.Context())
		errCh := make(chan error, 1)
		go func() {
			_, callErr := client.GetTool(ctx, "ORPHAN_429", "latest")
			errCh <- callErr
		}()

		select {
		case <-first429Sent:
		case <-time.After(5 * time.Second):
			t.Fatal("first 429 attempt did not reach upstream")
		}
		cancel()

		select {
		case err := <-errCh:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("got err=%v want context.Canceled", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("canceled waiter did not return promptly")
		}

		// Wait past the retry backoff window to verify no orphan retry fires.
		time.Sleep(220 * time.Millisecond)
		if got := upstreamCalls.Load(); got != 1 {
			t.Fatalf("orphan retry fired after last waiter canceled: upstreamCalls=%d want 1", got)
		}
	})

	t.Run("remaining coalesced waiter keeps 429 retry alive after leader cancels", func(t *testing.T) {
		var upstreamCalls atomic.Int32
		firstEntered := make(chan struct{})
		releaseFirst := make(chan struct{})
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if upstreamCalls.Add(1) == 1 {
				close(firstEntered)
				<-releaseFirst
				w.Header().Set("Retry-After", "0")
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
			_, _ = w.Write([]byte(`{"slug":"SHARED_429","name":"Shared","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
		}))
		t.Cleanup(func() {
			select {
			case <-releaseFirst:
			default:
				close(releaseFirst)
			}
			server.Close()
		})

		client, err := newTestClient(Config{
			BaseURL:       server.URL,
			APIKey:        "key",
			HTTPClient:    server.Client(),
			RetryLimit:    1,
			MaxRetryAfter: 10 * time.Millisecond,
		})
		if err != nil {
			t.Fatal(err)
		}

		leaderCtx, cancelLeader := context.WithCancel(t.Context())
		var wg sync.WaitGroup
		wg.Add(2)
		var leaderErr, waiterErr error
		var waiterTool Tool

		go func() {
			defer wg.Done()
			_, leaderErr = client.GetTool(leaderCtx, "SHARED_429", "latest")
		}()
		<-firstEntered

		go func() {
			defer wg.Done()
			waiterTool, waiterErr = client.GetTool(t.Context(), "SHARED_429", "latest")
		}()
		time.Sleep(25 * time.Millisecond)
		cancelLeader()
		close(releaseFirst)
		wg.Wait()

		if !errors.Is(leaderErr, context.Canceled) {
			t.Fatalf("leaderErr=%v want context.Canceled", leaderErr)
		}
		if waiterErr != nil || waiterTool.Slug != "SHARED_429" {
			t.Fatalf("remaining waiter failed: tool=%+v err=%v", waiterTool, waiterErr)
		}
		if got := upstreamCalls.Load(); got != 2 {
			t.Fatalf("expected 2 upstream calls (429 + retry for active waiter), got %d", got)
		}
	})
}

func TestClientRealHTTPClientTimeoutPreservesTypedTimeoutWithoutLeakingURL(t *testing.T) {
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	t.Cleanup(func() {
		close(release)
		server.Close()
	})

	httpClient := server.Client()
	httpClient.Timeout = 40 * time.Millisecond
	client, err := newTestClient(Config{
		BaseURL:    server.URL,
		APIKey:     "key",
		HTTPClient: httpClient,
		RetryLimit: -1,
	})
	if err != nil {
		t.Fatal(err)
	}

	t.Run("ExecuteTool requestJSONOnce", func(t *testing.T) {
		_, err := client.ExecuteTool(t.Context(), "ca_1", "user_1", "GMAIL_FETCH_EMAILS", "20260911_00", map[string]any{})
		if err == nil {
			t.Fatal("expected timeout error")
		}
		var netErr net.Error
		if !errors.Is(err, context.DeadlineExceeded) || !errors.As(err, &netErr) || !netErr.Timeout() {
			t.Fatalf("expected wrapped DeadlineExceeded + net.Error timeout, got %T (%v)", err, err)
		}
		if strings.Contains(err.Error(), server.URL) {
			t.Fatalf("sanitized error message leaked server URL: %q", err.Error())
		}
	})

	t.Run("GetTool requestJSONWithAPIKey", func(t *testing.T) {
		_, err := client.GetTool(t.Context(), "GMAIL_FETCH_EMAILS", "20260911_00")
		if err == nil {
			t.Fatal("expected timeout error")
		}
		var netErr net.Error
		if !errors.Is(err, context.DeadlineExceeded) || !errors.As(err, &netErr) || !netErr.Timeout() {
			t.Fatalf("expected wrapped DeadlineExceeded + net.Error timeout, got %T (%v)", err, err)
		}
		if strings.Contains(err.Error(), server.URL) {
			t.Fatalf("sanitized error message leaked server URL: %q", err.Error())
		}
	})
}
