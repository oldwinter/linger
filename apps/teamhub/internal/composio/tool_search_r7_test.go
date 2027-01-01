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

func TestGetToolLatestIsolatedColdMissRespectsClientTimeoutAndFallback(t *testing.T) {
	t.Run("blocking reservation aborts at 100ms client timeout instead of 400ms caller deadline", func(t *testing.T) {
		var upstreamCalls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			upstreamCalls.Add(1)
			_, _ = w.Write([]byte(`{"slug":"ISOLATED_RESERVE_TIMEOUT","name":"ShouldNotRun","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
		}))
		t.Cleanup(server.Close)

		httpClient := server.Client()
		httpClient.Timeout = 100 * time.Millisecond
		client, err := newTestClient(Config{
			BaseURL:    server.URL,
			APIKey:     "key",
			HTTPClient: httpClient,
		})
		if err != nil {
			t.Fatal(err)
		}

		callerCtx, cancelCaller := context.WithTimeout(t.Context(), 400*time.Millisecond)
		defer cancelCaller()

		var reservationEntered atomic.Int32
		reservedCtx := WithProviderAttemptReservation(callerCtx, func(reqCtx context.Context) error {
			reservationEntered.Add(1)
			<-reqCtx.Done()
			return reqCtx.Err()
		})

		started := time.Now()
		_, err = client.GetTool(reservedCtx, "ISOLATED_RESERVE_TIMEOUT", "latest")
		elapsed := time.Since(started)

		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("err=%v want context.DeadlineExceeded", err)
		}
		if errors.Is(err, context.Canceled) {
			t.Fatalf("err=%v must not report context.Canceled", err)
		}
		if elapsed >= 250*time.Millisecond {
			t.Fatalf("isolated reservation took %v, want abort near 100ms client timeout (<250ms)", elapsed)
		}
		if callerErr := callerCtx.Err(); callerErr != nil {
			t.Fatalf("external 400ms caller context already expired (%v); expected client 100ms timeout to fire first", callerErr)
		}
		if got := reservationEntered.Load(); got != 1 {
			t.Fatalf("reservationEntered=%d want 1", got)
		}
		if got := upstreamCalls.Load(); got != 0 {
			t.Fatalf("upstreamCalls=%d want 0", got)
		}
	})

	t.Run("blocking upstream with attempt budget aborts at 100ms client timeout instead of 400ms caller deadline", func(t *testing.T) {
		var upstreamCalls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			upstreamCalls.Add(1)
			<-r.Context().Done()
		}))
		t.Cleanup(server.Close)

		httpClient := server.Client()
		httpClient.Timeout = 100 * time.Millisecond
		client, err := newTestClient(Config{
			BaseURL:    server.URL,
			APIKey:     "key",
			HTTPClient: httpClient,
		})
		if err != nil {
			t.Fatal(err)
		}

		callerCtx, cancelCaller := context.WithTimeout(t.Context(), 400*time.Millisecond)
		defer cancelCaller()
		budgetCtx, used := WithProviderAttemptBudget(callerCtx, 1)

		started := time.Now()
		_, err = client.GetTool(budgetCtx, "ISOLATED_UPSTREAM_TIMEOUT", "latest")
		elapsed := time.Since(started)

		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("err=%v want context.DeadlineExceeded", err)
		}
		if elapsed >= 250*time.Millisecond {
			t.Fatalf("isolated upstream took %v, want abort near 100ms client timeout (<250ms)", elapsed)
		}
		if callerErr := callerCtx.Err(); callerErr != nil {
			t.Fatalf("external 400ms caller context already expired (%v); expected client 100ms timeout to fire first", callerErr)
		}
		if got := used(); got != 1 {
			t.Fatalf("budget used=%d want 1", got)
		}
		if got := upstreamCalls.Load(); got != 1 {
			t.Fatalf("upstreamCalls=%d want 1", got)
		}
	})

	t.Run("zero client timeout with context.Background installs 20s fallback deadline before reservation", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"slug":"ISOLATED_FALLBACK_20S","name":"Fallback","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
		}))
		t.Cleanup(server.Close)

		httpClient := server.Client()
		httpClient.Timeout = 0
		client, err := newTestClient(Config{
			BaseURL:    server.URL,
			APIKey:     "key",
			HTTPClient: httpClient,
		})
		if err != nil {
			t.Fatal(err)
		}

		var hasDeadline bool
		var remaining time.Duration
		reservedCtx := WithProviderAttemptReservation(context.Background(), func(reqCtx context.Context) error {
			var deadline time.Time
			deadline, hasDeadline = reqCtx.Deadline()
			if hasDeadline {
				remaining = time.Until(deadline)
			}
			return nil
		})

		tool, err := client.GetTool(reservedCtx, "ISOLATED_FALLBACK_20S", "latest")
		if err != nil || tool.Slug != "ISOLATED_FALLBACK_20S" {
			t.Fatalf("GetTool failed: tool=%+v err=%v", tool, err)
		}
		if !hasDeadline {
			t.Fatal("expected 20s fallback deadline on isolated cold-miss context before reservation, got none")
		}
		if remaining < defaultSingleflightTimeout-2*time.Second || remaining > defaultSingleflightTimeout+time.Second {
			t.Fatalf("fallback deadline remaining=%v, want near %v", remaining, defaultSingleflightTimeout)
		}
	})

	t.Run("tighter caller deadline is preserved over larger client timeout", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"slug":"ISOLATED_TIGHTER_CALLER","name":"ShouldNotRun","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
		}))
		t.Cleanup(server.Close)

		httpClient := server.Client()
		httpClient.Timeout = 500 * time.Millisecond
		client, err := newTestClient(Config{
			BaseURL:    server.URL,
			APIKey:     "key",
			HTTPClient: httpClient,
		})
		if err != nil {
			t.Fatal(err)
		}

		callerCtx, cancelCaller := context.WithTimeout(t.Context(), 60*time.Millisecond)
		defer cancelCaller()
		reservedCtx := WithProviderAttemptReservation(callerCtx, func(reqCtx context.Context) error {
			<-reqCtx.Done()
			return reqCtx.Err()
		})

		started := time.Now()
		_, err = client.GetTool(reservedCtx, "ISOLATED_TIGHTER_CALLER", "latest")
		elapsed := time.Since(started)

		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("err=%v want context.DeadlineExceeded", err)
		}
		if elapsed >= 250*time.Millisecond {
			t.Fatalf("tighter caller deadline took %v, want <250ms", elapsed)
		}
	})
}
