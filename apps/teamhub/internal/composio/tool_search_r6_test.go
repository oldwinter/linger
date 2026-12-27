package composio

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestGetToolLatestCoalesced429RetryPerWaiterAuthorization(t *testing.T) {
	waitForWaiterCount := func(t *testing.T, client *Client, slug string, want int) {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			client.latestTools.flightsMu.Lock()
			var count int
			for _, flight := range client.latestTools.flights {
				if flight != nil && len(flight.waiters) >= want {
					count = len(flight.waiters)
				}
			}
			client.latestTools.flightsMu.Unlock()
			if count >= want {
				return
			}
			time.Sleep(2 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for %d waiters on %s", want, slug)
	}

	t.Run("order 1: authorized waiter first and revoked waiter second isolates denial without bypass", func(t *testing.T) {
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
			_, _ = w.Write([]byte(`{"slug":"COALESCED_ORDER_1","name":"Order1","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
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

		leaderBaseCtx, cancelLeader := context.WithCancel(t.Context())
		leaderCtx := WithRequestAuthorization(leaderBaseCtx, func(callCtx context.Context) error {
			return callCtx.Err()
		})

		var waiterAChecks atomic.Int32
		waiterACtx := WithRequestAuthorization(t.Context(), func(callCtx context.Context) error {
			waiterAChecks.Add(1)
			return callCtx.Err()
		})

		revokedErr := errors.New("waiter B revoked before retry")
		var waiterBChecks atomic.Int32
		waiterBCtx := WithRequestAuthorization(t.Context(), func(context.Context) error {
			if waiterBChecks.Add(1) == 1 {
				return nil
			}
			return revokedErr
		})

		var wg sync.WaitGroup
		wg.Add(3)
		var leaderErr, waiterAErr, waiterBErr error
		var waiterATool, waiterBTool Tool

		go func() {
			defer wg.Done()
			_, leaderErr = client.GetTool(leaderCtx, "COALESCED_ORDER_1", "latest")
		}()
		<-firstEntered

		go func() {
			defer wg.Done()
			waiterATool, waiterAErr = client.GetTool(waiterACtx, "COALESCED_ORDER_1", "latest")
		}()
		waitForWaiterCount(t, client, "COALESCED_ORDER_1", 2)

		go func() {
			defer wg.Done()
			waiterBTool, waiterBErr = client.GetTool(waiterBCtx, "COALESCED_ORDER_1", "latest")
		}()
		waitForWaiterCount(t, client, "COALESCED_ORDER_1", 3)

		cancelLeader()
		close(releaseFirst)
		wg.Wait()

		if !errors.Is(leaderErr, context.Canceled) {
			t.Fatalf("leaderErr=%v want context.Canceled", leaderErr)
		}
		if waiterAErr != nil || waiterATool.Slug != "COALESCED_ORDER_1" || waiterATool.Version != "20260911_00" {
			t.Fatalf("authorized waiter A failed: tool=%+v err=%v", waiterATool, waiterAErr)
		}
		if !errors.Is(waiterBErr, revokedErr) || waiterBTool.Slug != "" {
			t.Fatalf("revoked waiter B bypassed auth: tool=%+v err=%v", waiterBTool, waiterBErr)
		}
		if waiterAChecks.Load() != 2 || waiterBChecks.Load() != 2 || upstreamCalls.Load() != 2 {
			t.Fatalf("counts: waiterA=%d waiterB=%d upstreamCalls=%d want 2, 2, 2",
				waiterAChecks.Load(), waiterBChecks.Load(), upstreamCalls.Load())
		}
	})

	t.Run("order 2: revoked waiter first and authorized waiter second avoids cross-denial", func(t *testing.T) {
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
			_, _ = w.Write([]byte(`{"slug":"COALESCED_ORDER_2","name":"Order2","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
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

		leaderBaseCtx, cancelLeader := context.WithCancel(t.Context())
		leaderCtx := WithRequestAuthorization(leaderBaseCtx, func(callCtx context.Context) error {
			return callCtx.Err()
		})

		revokedErr := errors.New("waiter B revoked before retry")
		var waiterBChecks atomic.Int32
		waiterBCtx := WithRequestAuthorization(t.Context(), func(context.Context) error {
			if waiterBChecks.Add(1) == 1 {
				return nil
			}
			return revokedErr
		})

		var waiterAChecks atomic.Int32
		waiterACtx := WithRequestAuthorization(t.Context(), func(callCtx context.Context) error {
			waiterAChecks.Add(1)
			return callCtx.Err()
		})

		var wg sync.WaitGroup
		wg.Add(3)
		var leaderErr, waiterAErr, waiterBErr error
		var waiterATool, waiterBTool Tool

		go func() {
			defer wg.Done()
			_, leaderErr = client.GetTool(leaderCtx, "COALESCED_ORDER_2", "latest")
		}()
		<-firstEntered

		go func() {
			defer wg.Done()
			waiterBTool, waiterBErr = client.GetTool(waiterBCtx, "COALESCED_ORDER_2", "latest")
		}()
		waitForWaiterCount(t, client, "COALESCED_ORDER_2", 2)

		go func() {
			defer wg.Done()
			waiterATool, waiterAErr = client.GetTool(waiterACtx, "COALESCED_ORDER_2", "latest")
		}()
		waitForWaiterCount(t, client, "COALESCED_ORDER_2", 3)

		cancelLeader()
		close(releaseFirst)
		wg.Wait()

		if !errors.Is(leaderErr, context.Canceled) {
			t.Fatalf("leaderErr=%v want context.Canceled", leaderErr)
		}
		if !errors.Is(waiterBErr, revokedErr) || waiterBTool.Slug != "" {
			t.Fatalf("revoked waiter B got tool=%+v err=%v want empty tool and revokedErr", waiterBTool, waiterBErr)
		}
		if waiterAErr != nil || waiterATool.Slug != "COALESCED_ORDER_2" || waiterATool.Version != "20260911_00" {
			t.Fatalf("authorized waiter A suffered cross-denial: tool=%+v err=%v", waiterATool, waiterAErr)
		}
		if waiterBChecks.Load() != 2 || waiterAChecks.Load() != 2 || upstreamCalls.Load() != 2 {
			t.Fatalf("counts: waiterB=%d waiterA=%d upstreamCalls=%d want 2, 2, 2",
				waiterBChecks.Load(), waiterAChecks.Load(), upstreamCalls.Load())
		}
	})

	t.Run("both surviving waiters revoked produces zero upstream retry and fails both closed", func(t *testing.T) {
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
			_, _ = w.Write([]byte(`{"slug":"COALESCED_BOTH_REVOKED","name":"ShouldNotRun","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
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

		leaderBaseCtx, cancelLeader := context.WithCancel(t.Context())
		leaderCtx := WithRequestAuthorization(leaderBaseCtx, func(callCtx context.Context) error {
			return callCtx.Err()
		})

		revokedErrA := errors.New("waiter A revoked")
		var waiterAChecks atomic.Int32
		waiterACtx := WithRequestAuthorization(t.Context(), func(context.Context) error {
			if waiterAChecks.Add(1) == 1 {
				return nil
			}
			return revokedErrA
		})

		revokedErrB := errors.New("waiter B revoked")
		var waiterBChecks atomic.Int32
		waiterBCtx := WithRequestAuthorization(t.Context(), func(context.Context) error {
			if waiterBChecks.Add(1) == 1 {
				return nil
			}
			return revokedErrB
		})

		var wg sync.WaitGroup
		wg.Add(3)
		var leaderErr, waiterAErr, waiterBErr error
		var waiterATool, waiterBTool Tool

		go func() {
			defer wg.Done()
			_, leaderErr = client.GetTool(leaderCtx, "COALESCED_BOTH_REVOKED", "latest")
		}()
		<-firstEntered

		go func() {
			defer wg.Done()
			waiterATool, waiterAErr = client.GetTool(waiterACtx, "COALESCED_BOTH_REVOKED", "latest")
		}()
		waitForWaiterCount(t, client, "COALESCED_BOTH_REVOKED", 2)

		go func() {
			defer wg.Done()
			waiterBTool, waiterBErr = client.GetTool(waiterBCtx, "COALESCED_BOTH_REVOKED", "latest")
		}()
		waitForWaiterCount(t, client, "COALESCED_BOTH_REVOKED", 3)

		cancelLeader()
		close(releaseFirst)
		wg.Wait()

		if !errors.Is(leaderErr, context.Canceled) {
			t.Fatalf("leaderErr=%v want context.Canceled", leaderErr)
		}
		if !errors.Is(waiterAErr, revokedErrA) || waiterATool.Slug != "" {
			t.Fatalf("waiter A got tool=%+v err=%v want empty tool and revokedErrA", waiterATool, waiterAErr)
		}
		if !errors.Is(waiterBErr, revokedErrB) || waiterBTool.Slug != "" {
			t.Fatalf("waiter B got tool=%+v err=%v want empty tool and revokedErrB", waiterBTool, waiterBErr)
		}
		if got := upstreamCalls.Load(); got != 1 {
			t.Fatalf("upstream retry fired when both surviving waiters were revoked: upstreamCalls=%d want 1", got)
		}
	})
}

func TestGetToolLatestFlightDeadlineDuringRetryAuthPreservesDeadlineExceeded(t *testing.T) {
	var upstreamCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if upstreamCalls.Add(1) == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		_, _ = w.Write([]byte(`{"slug":"DEADLINE_RETRY_AUTH","name":"ShouldNotRun","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
	}))
	t.Cleanup(server.Close)

	httpClient := server.Client()
	httpClient.Timeout = 75 * time.Millisecond
	client, err := newTestClient(Config{
		BaseURL:       server.URL,
		APIKey:        "key",
		HTTPClient:    httpClient,
		RetryLimit:    1,
		MaxRetryAfter: time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}

	var authChecks atomic.Int32
	callerCtx := WithRequestAuthorization(t.Context(), func(callCtx context.Context) error {
		if authChecks.Add(1) == 1 {
			return nil
		}
		<-callCtx.Done()
		return callCtx.Err()
	})

	_, err = client.GetTool(callerCtx, "DEADLINE_RETRY_AUTH", "latest")
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("flight deadline during retry auth returned err=%v, want context.DeadlineExceeded", err)
	}
	if errors.Is(err, context.Canceled) {
		t.Fatalf("flight deadline during retry auth must not convert to context.Canceled: err=%v", err)
	}
	if got := upstreamCalls.Load(); got != 1 {
		t.Fatalf("upstreamCalls=%d want 1", got)
	}
}

func TestGetToolLatestCallerAttemptAuthorityNeverPiggybacksOnLeaderRetry(t *testing.T) {
	t.Run("leader cancels and surviving caller with zero attempt budget sends zero second request", func(t *testing.T) {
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
			_, _ = w.Write([]byte(`{"slug":"ZERO_BUDGET_ISOLATED","name":"ShouldNotRetry","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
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
		budgetCtx, budgetUsed := WithProviderAttemptBudget(t.Context(), 0)

		var wg sync.WaitGroup
		wg.Add(2)
		var leaderErr, budgetErr error
		var budgetTool Tool

		go func() {
			defer wg.Done()
			_, leaderErr = client.GetTool(leaderCtx, "ZERO_BUDGET_ISOLATED", "latest")
		}()
		<-firstEntered

		go func() {
			defer wg.Done()
			budgetTool, budgetErr = client.GetTool(budgetCtx, "ZERO_BUDGET_ISOLATED", "latest")
		}()

		time.Sleep(20 * time.Millisecond)
		cancelLeader()
		close(releaseFirst)
		wg.Wait()

		if !errors.Is(leaderErr, context.Canceled) {
			t.Fatalf("leaderErr=%v want context.Canceled", leaderErr)
		}
		if !errors.Is(budgetErr, ErrProviderCallBudgetExhausted) || budgetTool.Slug != "" {
			t.Fatalf("zero-budget caller got tool=%+v err=%v want ErrProviderCallBudgetExhausted", budgetTool, budgetErr)
		}
		if got := budgetUsed(); got != 0 {
			t.Fatalf("budgetUsed=%d want 0", got)
		}
		if got := upstreamCalls.Load(); got != 1 {
			t.Fatalf("upstreamCalls=%d want 1", got)
		}
	})

	t.Run("leader cancels and surviving caller with denied reservation sends zero second request", func(t *testing.T) {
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
			_, _ = w.Write([]byte(`{"slug":"DENIED_RESERVATION_ISOLATED","name":"ShouldNotRetry","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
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
		deniedErr := errors.New("outbound reservation denied")
		var reservationsDenied atomic.Int32
		reservedCtx := WithProviderAttemptReservation(t.Context(), func(context.Context) error {
			reservationsDenied.Add(1)
			return deniedErr
		})

		var wg sync.WaitGroup
		wg.Add(2)
		var leaderErr, reservedErr error
		var reservedTool Tool

		go func() {
			defer wg.Done()
			_, leaderErr = client.GetTool(leaderCtx, "DENIED_RESERVATION_ISOLATED", "latest")
		}()
		<-firstEntered

		go func() {
			defer wg.Done()
			reservedTool, reservedErr = client.GetTool(reservedCtx, "DENIED_RESERVATION_ISOLATED", "latest")
		}()

		time.Sleep(20 * time.Millisecond)
		cancelLeader()
		close(releaseFirst)
		wg.Wait()

		if !errors.Is(leaderErr, context.Canceled) {
			t.Fatalf("leaderErr=%v want context.Canceled", leaderErr)
		}
		if !errors.Is(reservedErr, deniedErr) || reservedTool.Slug != "" {
			t.Fatalf("denied reservation caller got tool=%+v err=%v want deniedErr", reservedTool, reservedErr)
		}
		if got := reservationsDenied.Load(); got != 1 {
			t.Fatalf("reservationsDenied=%d want 1", got)
		}
		if got := upstreamCalls.Load(); got != 1 {
			t.Fatalf("upstreamCalls=%d want 1", got)
		}
	})

	t.Run("caller with RetryLimit=0 via attempt budget never retries on 429 and still reads warm cache", func(t *testing.T) {
		var upstreamCalls atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			call := upstreamCalls.Add(1)
			if r.URL.Path == "/api/v3/tools/WARM_BUDGET_TOOL" {
				_, _ = w.Write([]byte(`{"slug":"WARM_BUDGET_TOOL","name":"Warm","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
				return
			}
			if call == 1 {
				w.Header().Set("Retry-After", "0")
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
			_, _ = w.Write([]byte(`{"slug":"NO_RETRY_BUDGET","name":"ShouldNotRetry","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
		}))
		t.Cleanup(server.Close)

		client, err := newTestClient(Config{
			BaseURL:       server.URL,
			APIKey:        "key",
			HTTPClient:    server.Client(),
			RetryLimit:    2,
			MaxRetryAfter: time.Millisecond,
		})
		if err != nil {
			t.Fatal(err)
		}

		var authChecks atomic.Int32
		budgetCtx, used := WithProviderAttemptBudget(t.Context(), 1)
		budgetCtx = WithRequestAuthorization(budgetCtx, func(context.Context) error {
			authChecks.Add(1)
			return nil
		})
		_, err = client.GetTool(budgetCtx, "NO_RETRY_BUDGET", "latest")
		var rateLimit *RateLimitError
		if !errors.As(err, &rateLimit) {
			t.Fatalf("expected *RateLimitError without internal retry, got %v", err)
		}
		if got := used(); got != 1 {
			t.Fatalf("budget used=%d want 1", got)
		}
		if got := authChecks.Load(); got != 1 {
			t.Fatalf("authChecks=%d want 1 (no duplicate attempt-0 check)", got)
		}
		if got := upstreamCalls.Load(); got != 1 {
			t.Fatalf("upstreamCalls=%d want 1", got)
		}

		// Warm cache hit still works for callers with attempt authority without spending reservations.
		if _, err := client.GetTool(t.Context(), "WARM_BUDGET_TOOL", "latest"); err != nil {
			t.Fatalf("warm populate failed: %v", err)
		}
		var warmReservations atomic.Int32
		warmCtx := WithProviderAttemptReservation(t.Context(), func(context.Context) error {
			warmReservations.Add(1)
			return errors.New("must not reserve on warm cache hit")
		})
		gotTool, err := client.GetTool(warmCtx, "WARM_BUDGET_TOOL", "latest")
		if err != nil || gotTool.Slug != "WARM_BUDGET_TOOL" {
			t.Fatalf("warm cache hit failed: tool=%+v err=%v", gotTool, err)
		}
		if warmReservations.Load() != 0 {
			t.Fatalf("warm cache hit invoked reservation %d times, want 0", warmReservations.Load())
		}
	})
}
