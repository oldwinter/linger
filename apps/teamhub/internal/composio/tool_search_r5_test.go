package composio

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestGetToolLatestCoalesced429RetryUsesSurvivingWaiterAuth(t *testing.T) {
	t.Run("leader cancels before 429 retry while waiter 2 stays authorized (10/10 pass)", func(t *testing.T) {
		for iter := range 10 {
			slug := fmt.Sprintf("COALESCED_429_OK_%02d", iter)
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
				_, _ = w.Write([]byte(`{"slug":"` + slug + `","name":"Coalesced","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
			}))

			client, err := newTestClient(Config{
				BaseURL:       server.URL,
				APIKey:        "key",
				HTTPClient:    server.Client(),
				RetryLimit:    1,
				MaxRetryAfter: 10 * time.Millisecond,
			})
			if err != nil {
				server.Close()
				t.Fatal(err)
			}

			leaderBaseCtx, cancelLeader := context.WithCancel(t.Context())
			var leaderAuthChecks atomic.Int32
			leaderCtx := WithRequestAuthorization(leaderBaseCtx, func(callCtx context.Context) error {
				leaderAuthChecks.Add(1)
				if err := leaderBaseCtx.Err(); err != nil {
					return err
				}
				return callCtx.Err()
			})

			var waiter2AuthChecks atomic.Int32
			waiter2Admitted := make(chan struct{})
			waiter2Ctx := WithRequestAuthorization(t.Context(), func(callCtx context.Context) error {
				if waiter2AuthChecks.Add(1) == 1 {
					close(waiter2Admitted)
				}
				return callCtx.Err()
			})

			var wg sync.WaitGroup
			wg.Add(2)
			var leaderErr, waiter2Err error
			var waiter2Tool Tool

			go func() {
				defer wg.Done()
				_, leaderErr = client.GetTool(leaderCtx, slug, "latest")
			}()
			<-firstEntered

			go func() {
				defer wg.Done()
				waiter2Tool, waiter2Err = client.GetTool(waiter2Ctx, slug, "latest")
			}()
			<-waiter2Admitted
			// Allow waiter 2 to register on the shared flight before canceling the leader.
			time.Sleep(15 * time.Millisecond)

			cancelLeader()
			close(releaseFirst)
			wg.Wait()
			server.Close()

			if !errors.Is(leaderErr, context.Canceled) {
				t.Fatalf("iter %d: leaderErr=%v want context.Canceled", iter, leaderErr)
			}
			if waiter2Err != nil || waiter2Tool.Slug != slug || waiter2Tool.Version != "20260911_00" {
				t.Fatalf("iter %d: waiter 2 failed: tool=%+v err=%v", iter, waiter2Tool, waiter2Err)
			}
			if got := leaderAuthChecks.Load(); got != 1 {
				t.Fatalf("iter %d: canceled leader authorizer called %d times, want 1 (admission only)", iter, got)
			}
			if got := waiter2AuthChecks.Load(); got != 2 {
				t.Fatalf("iter %d: surviving waiter 2 authorizer called %d times, want 2 (admission + retry)", iter, got)
			}
			if got := upstreamCalls.Load(); got != 2 {
				t.Fatalf("iter %d: upstreamCalls=%d want 2", iter, got)
			}
		}
	})

	t.Run("leader cancels and surviving waiter 2 is revoked fails closed without upstream retry", func(t *testing.T) {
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
			_, _ = w.Write([]byte(`{"slug":"COALESCED_429_REVOKED","name":"ShouldNotRun","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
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
		var leaderAuthChecks atomic.Int32
		leaderCtx := WithRequestAuthorization(leaderBaseCtx, func(callCtx context.Context) error {
			leaderAuthChecks.Add(1)
			return callCtx.Err()
		})

		revokedErr := errors.New("waiter 2 revoked before 429 retry")
		var waiter2AuthChecks atomic.Int32
		waiter2Admitted := make(chan struct{})
		waiter2Ctx := WithRequestAuthorization(t.Context(), func(context.Context) error {
			n := waiter2AuthChecks.Add(1)
			if n == 1 {
				close(waiter2Admitted)
				return nil
			}
			return revokedErr
		})

		var wg sync.WaitGroup
		wg.Add(2)
		var leaderErr, waiter2Err error
		var waiter2Tool Tool

		go func() {
			defer wg.Done()
			_, leaderErr = client.GetTool(leaderCtx, "COALESCED_429_REVOKED", "latest")
		}()
		<-firstEntered

		go func() {
			defer wg.Done()
			waiter2Tool, waiter2Err = client.GetTool(waiter2Ctx, "COALESCED_429_REVOKED", "latest")
		}()
		<-waiter2Admitted
		time.Sleep(15 * time.Millisecond)

		cancelLeader()
		close(releaseFirst)
		wg.Wait()

		if !errors.Is(leaderErr, context.Canceled) {
			t.Fatalf("leaderErr=%v want context.Canceled", leaderErr)
		}
		if !errors.Is(waiter2Err, revokedErr) || waiter2Tool.Slug != "" {
			t.Fatalf("waiter 2 got tool=%+v err=%v, want empty tool and revokedErr", waiter2Tool, waiter2Err)
		}
		if got := leaderAuthChecks.Load(); got != 1 {
			t.Fatalf("leaderAuthChecks=%d want 1", got)
		}
		if got := waiter2AuthChecks.Load(); got != 2 {
			t.Fatalf("waiter2AuthChecks=%d want 2", got)
		}
		if got := upstreamCalls.Load(); got != 1 {
			t.Fatalf("upstream retry fired after surviving waiter 2 was revoked: upstreamCalls=%d want 1", got)
		}
	})

	t.Run("leader cancels and waiter 2 also cancels produces zero orphan upstream retry", func(t *testing.T) {
		var upstreamCalls atomic.Int32
		first429Sent := make(chan struct{})

		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if upstreamCalls.Add(1) == 1 {
				w.Header().Set("Retry-After", "1")
				w.WriteHeader(http.StatusTooManyRequests)
				close(first429Sent)
				return
			}
			_, _ = w.Write([]byte(`{"slug":"COALESCED_429_ORPHAN","name":"Orphan","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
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

		leaderBaseCtx, cancelLeader := context.WithCancel(t.Context())
		var leaderAuthChecks atomic.Int32
		leaderCtx := WithRequestAuthorization(leaderBaseCtx, func(callCtx context.Context) error {
			leaderAuthChecks.Add(1)
			return callCtx.Err()
		})

		waiter2BaseCtx, cancelWaiter2 := context.WithCancel(t.Context())
		var waiter2AuthChecks atomic.Int32
		waiter2Admitted := make(chan struct{})
		waiter2Ctx := WithRequestAuthorization(waiter2BaseCtx, func(callCtx context.Context) error {
			if waiter2AuthChecks.Add(1) == 1 {
				close(waiter2Admitted)
			}
			return callCtx.Err()
		})

		var wg sync.WaitGroup
		wg.Add(2)
		var leaderErr, waiter2Err error

		go func() {
			defer wg.Done()
			_, leaderErr = client.GetTool(leaderCtx, "COALESCED_429_ORPHAN", "latest")
		}()
		<-first429Sent

		go func() {
			defer wg.Done()
			_, waiter2Err = client.GetTool(waiter2Ctx, "COALESCED_429_ORPHAN", "latest")
		}()
		<-waiter2Admitted
		time.Sleep(15 * time.Millisecond)

		cancelLeader()
		cancelWaiter2()
		wg.Wait()

		if !errors.Is(leaderErr, context.Canceled) || !errors.Is(waiter2Err, context.Canceled) {
			t.Fatalf("expected both waiters canceled: leaderErr=%v waiter2Err=%v", leaderErr, waiter2Err)
		}

		// Wait past the retry backoff window to verify zero orphan retry fires.
		time.Sleep(220 * time.Millisecond)
		if got := upstreamCalls.Load(); got != 1 {
			t.Fatalf("orphan upstream retry fired after all waiters canceled: upstreamCalls=%d want 1", got)
		}
		if leaderAuthChecks.Load() != 1 || waiter2AuthChecks.Load() != 1 {
			t.Fatalf("unexpected retry auth checks after both canceled: leader=%d waiter2=%d",
				leaderAuthChecks.Load(), waiter2AuthChecks.Load())
		}
	})

	t.Run("waiter 2 canceling during retry auth falls over to active waiter 3", func(t *testing.T) {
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
			_, _ = w.Write([]byte(`{"slug":"COALESCED_429_W3","name":"Fallback","version":"20260911_00","toolkit":{"slug":"notion"},"input_parameters":{"type":"object"}}`))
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

		waiter2BaseCtx, cancelWaiter2 := context.WithCancel(t.Context())
		var waiter2Checks atomic.Int32
		waiter2Admitted := make(chan struct{})
		waiter2Ctx := WithRequestAuthorization(waiter2BaseCtx, func(callCtx context.Context) error {
			if waiter2Checks.Add(1) == 1 {
				close(waiter2Admitted)
				return nil
			}
			// Simulate waiter 2 canceling while its retry authorization is in progress.
			cancelWaiter2()
			<-callCtx.Done()
			return callCtx.Err()
		})

		var waiter3Checks atomic.Int32
		waiter3Admitted := make(chan struct{})
		waiter3Ctx := WithRequestAuthorization(t.Context(), func(callCtx context.Context) error {
			if waiter3Checks.Add(1) == 1 {
				close(waiter3Admitted)
			}
			return callCtx.Err()
		})

		var wg sync.WaitGroup
		wg.Add(3)
		var waiter3Tool Tool
		var waiter3Err error

		go func() {
			defer wg.Done()
			_, _ = client.GetTool(leaderCtx, "COALESCED_429_W3", "latest")
		}()
		<-firstEntered

		go func() {
			defer wg.Done()
			_, _ = client.GetTool(waiter2Ctx, "COALESCED_429_W3", "latest")
		}()
		<-waiter2Admitted

		go func() {
			defer wg.Done()
			waiter3Tool, waiter3Err = client.GetTool(waiter3Ctx, "COALESCED_429_W3", "latest")
		}()
		<-waiter3Admitted
		time.Sleep(15 * time.Millisecond)

		cancelLeader()
		close(releaseFirst)
		wg.Wait()

		if waiter3Err != nil || waiter3Tool.Slug != "COALESCED_429_W3" {
			t.Fatalf("waiter 3 failed after waiter 2 canceled during retry auth: tool=%+v err=%v", waiter3Tool, waiter3Err)
		}
		if waiter3Checks.Load() != 2 || upstreamCalls.Load() != 2 {
			t.Fatalf("waiter3Checks=%d upstreamCalls=%d want 2 and 2", waiter3Checks.Load(), upstreamCalls.Load())
		}
	})
}
