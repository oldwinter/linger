package subscriptionpool

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

func TestServiceConcurrentHookMutationsAreRaceFreeAndNonReentrantDeadlockFree(t *testing.T) {
	t.Parallel()

	svc := New(nil)
	var callbacks atomic.Int64
	var wg sync.WaitGroup

	// Re-entering SetOnAccountReady inside the callback proves the lock is not
	// held across callback execution.
	svc.SetOnAccountReady(func(_ context.Context, _, _ string) {
		callbacks.Add(1)
		svc.SetLogger(slog.Default())
	})
	svc.notifyAccountReady(context.Background(), "tenant_1", "claude")
	if callbacks.Load() != 1 {
		t.Fatalf("callbacks=%d, want 1", callbacks.Load())
	}

	for range 8 {
		wg.Add(2)
		go func() {
			defer wg.Done()
			for range 100 {
				svc.SetOnAccountReady(func(_ context.Context, _, _ string) {
					callbacks.Add(1)
				})
				svc.SetSyncPusher(func(_ context.Context, _ ConfigSyncEvent) ([]ProfileRuntimeTelemetry, error) {
					return nil, nil
				})
				svc.SetLogger(slog.New(slog.NewTextHandler(io.Discard, nil)))
			}
		}()
		go func() {
			defer wg.Done()
			for range 100 {
				_ = svc.getSyncPusher()
				_ = svc.log()
				_ = svc.currentTime()
				svc.notifyAccountReady(context.Background(), "tenant_1", "codex")
			}
		}()
	}
	wg.Wait()
}

func TestDedupeAndSortTelemetryMergesDuplicatesAndCanonicalizesOrder(t *testing.T) {
	t.Parallel()

	t1 := time.Date(2026, 12, 6, 10, 0, 0, 0, time.UTC)
	t2 := t1.Add(2 * time.Minute)
	reset := t2.Add(time.Hour)

	inputA := []ProfileRuntimeTelemetry{
		{ID: "  ", Runtime: "claude", Status: StatusReady},
		{ID: "sub_b", Runtime: "claude", Status: StatusRateLimited, InputTokens: 500, Requests: 5, ObservedAt: &t2, UsageUpdatedAt: &t2},
		{ID: "sub_a", Runtime: "codex", Status: StatusReady, InputTokens: 100, Requests: 1, ObservedAt: &t1},
		// Stale duplicate for sub_b carries higher counter but older observation time.
		{ID: " sub_b ", Runtime: "claude", Status: StatusReady, InputTokens: 700, OutputTokens: 80, Requests: 4, WindowResetAt: &reset, ObservedAt: &t1, UsageUpdatedAt: &t1},
	}
	inputB := []ProfileRuntimeTelemetry{
		inputA[2],
		inputA[3],
		inputA[1],
	}

	gotA := dedupeAndSortTelemetry(inputA)
	gotB := dedupeAndSortTelemetry(inputB)
	if len(gotA) != 2 || len(gotB) != 2 {
		t.Fatalf("len(gotA)=%d len(gotB)=%d, want 2", len(gotA), len(gotB))
	}
	if gotA[0].ID != "sub_a" || gotA[1].ID != "sub_b" {
		t.Fatalf("unexpected sort order: %+v", gotA)
	}
	if gotB[0].ID != "sub_a" || gotB[1].ID != "sub_b" {
		t.Fatalf("reverse input produced different order: %+v", gotB)
	}
	// Newer ObservedAt (t2 -> rate_limited) wins status, while counters fold monotonically.
	if gotA[1].Status != StatusRateLimited || gotA[1].InputTokens != 700 || gotA[1].OutputTokens != 80 || gotA[1].Requests != 5 {
		t.Fatalf("unexpected merged sub_b: %+v", gotA[1])
	}
	if gotA[1].WindowResetAt == nil || !gotA[1].WindowResetAt.Equal(reset) {
		t.Fatalf("expected WindowResetAt preserved from duplicate: %+v", gotA[1])
	}
	if gotB[1].Status != gotA[1].Status || gotB[1].InputTokens != gotA[1].InputTokens || gotB[1].Requests != gotA[1].Requests {
		t.Fatalf("duplicate merge is order-dependent: A=%+v B=%+v", gotA[1], gotB[1])
	}
}

func TestTruncateLastErrorMatchesPostgresCheckLimit(t *testing.T) {
	t.Parallel()

	longASCII := strings.Repeat("x", 900)
	got := truncateLastError(longASCII)
	if utf8.RuneCountInString(got) != 500 {
		t.Fatalf("rune count=%d, want 500 (PostgreSQL CHECK limit)", utf8.RuneCountInString(got))
	}
	if truncateLastError("  short error  ") != "short error" {
		t.Fatalf("short error trimmed unexpectedly")
	}
}

func TestHTTPPusherRejectsOversizedSuccessResponseAndHandlesOversizedError(t *testing.T) {
	t.Parallel()

	var status int
	var body string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(server.Close)

	pusher := NewHTTPPusher(server.URL, "secret-token", server.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	event := ConfigSyncEvent{
		TenantID:     "tenant_1",
		OwnerActorID: "actor_1",
		ComputerID:   "comp_1",
	}

	status = http.StatusOK
	body = `{"profiles":[{"id":"` + strings.Repeat("a", maxSyncBodyBytes+1024) + `"}]}`
	if _, err := pusher(context.Background(), event); err == nil || !strings.Contains(err.Error(), "exceeded") {
		t.Fatalf("oversized 2xx response err=%v, want exceeded error", err)
	}

	status = http.StatusBadGateway
	body = strings.Repeat("e", maxSyncBodyBytes+1024)
	if _, err := pusher(context.Background(), event); err == nil || !strings.Contains(err.Error(), "HTTP 502") {
		t.Fatalf("oversized 502 response err=%v, want HTTP 502 error", err)
	}
}
