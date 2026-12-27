package composio

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestGetToolLatestAndPinnedAlignAuthChecksOn429Retry(t *testing.T) {
	t.Run("allowed 429 retry performs 2 upstream requests and 2 auth checks for both latest and pinned", func(t *testing.T) {
		for _, tc := range []struct {
			name    string
			slug    string
			version string
		}{
			{name: "latest", slug: "ALIGN_RETRY_LATEST", version: "latest"},
			{name: "pinned", slug: "ALIGN_RETRY_PINNED", version: "20260911_00"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				var upstreamCalls atomic.Int32
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if upstreamCalls.Add(1) == 1 {
						w.Header().Set("Retry-After", "0")
						w.WriteHeader(http.StatusTooManyRequests)
						return
					}
					_, _ = w.Write([]byte(`{"slug":"` + tc.slug + `","name":"Aligned Tool","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
				}))
				t.Cleanup(server.Close)

				client, err := newTestClient(Config{
					BaseURL:       server.URL,
					APIKey:        "key",
					HTTPClient:    server.Client(),
					RetryLimit:    1,
					MaxRetryAfter: time.Millisecond,
				})
				if err != nil {
					t.Fatal(err)
				}

				var authChecks atomic.Int32
				ctx := WithRequestAuthorization(t.Context(), func(context.Context) error {
					authChecks.Add(1)
					return nil
				})
				got, err := client.GetTool(ctx, tc.slug, tc.version)
				if err != nil {
					t.Fatalf("GetTool(%s, %s) failed: %v", tc.slug, tc.version, err)
				}
				if got.Slug != tc.slug || got.Version != "20260911_00" {
					t.Fatalf("unexpected tool: %+v", got)
				}
				if upstreamCalls.Load() != 2 || authChecks.Load() != 2 {
					t.Fatalf("%s: got upstreamCalls=%d authChecks=%d, want 2 and 2", tc.name, upstreamCalls.Load(), authChecks.Load())
				}
			})
		}
	})

	t.Run("revoked 429 retry fails closed with 1 upstream request and 2 auth checks for both latest and pinned", func(t *testing.T) {
		for _, tc := range []struct {
			name    string
			slug    string
			version string
		}{
			{name: "latest", slug: "REVOKE_RETRY_LATEST", version: "latest"},
			{name: "pinned", slug: "REVOKE_RETRY_PINNED", version: "20260911_00"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				var upstreamCalls atomic.Int32
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if upstreamCalls.Add(1) == 1 {
						w.Header().Set("Retry-After", "0")
						w.WriteHeader(http.StatusTooManyRequests)
						return
					}
					_, _ = w.Write([]byte(`{"slug":"` + tc.slug + `","name":"Should Not Fetch","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
				}))
				t.Cleanup(server.Close)

				client, err := newTestClient(Config{
					BaseURL:       server.URL,
					APIKey:        "key",
					HTTPClient:    server.Client(),
					RetryLimit:    1,
					MaxRetryAfter: time.Millisecond,
				})
				if err != nil {
					t.Fatal(err)
				}

				revokedErr := errors.New("authorization revoked before retry")
				var authChecks atomic.Int32
				ctx := WithRequestAuthorization(t.Context(), func(context.Context) error {
					if authChecks.Add(1) > 1 {
						return revokedErr
					}
					return nil
				})
				got, err := client.GetTool(ctx, tc.slug, tc.version)
				if !errors.Is(err, revokedErr) {
					t.Fatalf("%s: err=%v want %v", tc.name, err, revokedErr)
				}
				if got.Slug != "" || upstreamCalls.Load() != 1 || authChecks.Load() != 2 {
					t.Fatalf("%s: got tool=%+v upstreamCalls=%d authChecks=%d, want empty tool, 1 request, 2 auth checks",
						tc.name, got, upstreamCalls.Load(), authChecks.Load())
				}
			})
		}
	})

	t.Run("cold latest miss uses 1 auth check and warm hit still enforces fail-closed admission", func(t *testing.T) {
		var upstreamCalls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			upstreamCalls.Add(1)
			_, _ = w.Write([]byte(`{"slug":"COLD_THEN_WARM","name":"Cached Tool","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
		}))
		t.Cleanup(server.Close)

		client, err := newTestClient(Config{
			BaseURL:    server.URL,
			APIKey:     "key",
			HTTPClient: server.Client(),
			RetryLimit: -1,
		})
		if err != nil {
			t.Fatal(err)
		}

		var coldChecks atomic.Int32
		coldCtx := WithRequestAuthorization(t.Context(), func(context.Context) error {
			coldChecks.Add(1)
			return nil
		})
		got, err := client.GetTool(coldCtx, "COLD_THEN_WARM", "latest")
		if err != nil || got.Slug != "COLD_THEN_WARM" {
			t.Fatalf("cold fetch: tool=%+v err=%v", got, err)
		}
		if upstreamCalls.Load() != 1 || coldChecks.Load() != 1 {
			t.Fatalf("cold latest fetch: upstreamCalls=%d authChecks=%d, want 1 and 1", upstreamCalls.Load(), coldChecks.Load())
		}

		deniedErr := errors.New("warm hit denied")
		var warmChecks atomic.Int32
		warmCtx := WithRequestAuthorization(t.Context(), func(context.Context) error {
			warmChecks.Add(1)
			return deniedErr
		})
		deniedTool, err := client.GetTool(warmCtx, "COLD_THEN_WARM", "latest")
		if !errors.Is(err, deniedErr) || deniedTool.Slug != "" {
			t.Fatalf("warm hit fail-closed check failed: tool=%+v err=%v", deniedTool, err)
		}
		if upstreamCalls.Load() != 1 || warmChecks.Load() != 1 {
			t.Fatalf("warm hit counts: upstreamCalls=%d warmChecks=%d, want 1 and 1", upstreamCalls.Load(), warmChecks.Load())
		}
	})
}
