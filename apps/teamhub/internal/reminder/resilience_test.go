package reminder

import (
	"context"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
)

func TestServiceConcurrentHooksAndClockAreRaceFree(t *testing.T) {
	t.Parallel()

	// Nil receiver guards must never panic.
	var nilSvc *Service
	nilSvc.SetPrecheckRunner(nil)
	nilSvc.SetClock(nil)
	nilSvc.SetFeishuMailFeed(nil)
	nilSvc.SetQuotaTaskResumer(nil)
	if nilSvc.getPrecheck() != nil || nilSvc.getFeishuMail() != nil || nilSvc.getQuotaTaskResumer() != nil {
		t.Fatal("nil service getters must return nil")
	}

	svc := New(nil)
	fixed := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(2)
		go func() {
			defer wg.Done()
			for range 100 {
				svc.SetClock(func() time.Time { return fixed })
				svc.SetPrecheckRunner(func(context.Context, Reminder) (PrecheckResult, error) {
					return PrecheckResult{Passed: true}, nil
				})
				svc.SetFeishuMailFeed(feishuFeed(func(time.Time, string) ([]FeishuInboxMessage, string, error) {
					return nil, "", nil
				}))
				svc.SetQuotaTaskResumer(func(context.Context, pgx.Tx, string, string) (bool, error) {
					return false, nil
				})
			}
		}()
		go func() {
			defer wg.Done()
			for range 100 {
				_ = svc.currentTime()
				_ = svc.getPrecheck()
				_ = svc.getFeishuMail()
				_ = svc.getQuotaTaskResumer()
			}
		}()
	}
	wg.Wait()
}

func TestPollFailureDelayCapsExtremeRetryAfter(t *testing.T) {
	t.Parallel()

	interval := 5 * time.Minute
	if got := pollFailureDelay(interval, &composio.RateLimitError{RetryAfter: 10 * time.Second}); got != time.Minute {
		t.Fatalf("short RetryAfter=%v, want 1m floor", got)
	}
	if got := pollFailureDelay(interval, &composio.RateLimitError{RetryAfter: 125 * time.Second}); got != 125*time.Second {
		t.Fatalf("normal RetryAfter=%v, want 125s", got)
	}
	if got := pollFailureDelay(interval, &composio.RateLimitError{RetryAfter: 365 * 24 * time.Hour}); got != maxRateLimitBackoff {
		t.Fatalf("extreme RetryAfter=%v, want capped %v", got, maxRateLimitBackoff)
	}
	if got := pollFailureDelay(interval, context.DeadlineExceeded); got != interval+listenerErrorBackoff*time.Second {
		t.Fatalf("non-rate-limit delay=%v, want %v", got, interval+listenerErrorBackoff*time.Second)
	}
}

func TestFetchersDoNotMutateCallerCursorOnSuccessOrFailure(t *testing.T) {
	t.Parallel()

	t.Run("slack clones channels and slack sub-cursor", func(t *testing.T) {
		t.Parallel()
		provider := pollTestProvider(t, func(endpoint string, _ map[string]string) (int, any) {
			switch endpoint {
			case "/auth.test":
				return http.StatusOK, map[string]any{"ok": true, "team_id": "T", "user_id": "U"}
			case "/conversations.list":
				return http.StatusOK, map[string]any{"ok": true, "channels": []any{
					map[string]string{"id": "A", "name": "alpha"},
				}}
			case "/conversations.history":
				return http.StatusOK, map[string]any{
					"ok":                true,
					"messages":          []any{map[string]string{"ts": "25", "user": "u2", "text": "<@U> hi"}},
					"has_more":          true,
					"response_metadata": map[string]string{"next_cursor": "page2"},
				}
			default:
				return http.StatusInternalServerError, nil
			}
		})
		origChannels := map[string]string{"A": "10"}
		origSlack := &slackPollCursor{ChannelID: "A", PageToken: "page1", Newest: "15"}
		input := pollCursor{Channels: origChannels, Slack: origSlack}

		read, err := fetchSlack(context.Background(), provider, "ca", ListenerSpec{Channel: "*"}, input)
		if err != nil {
			t.Fatal(err)
		}
		if read.cursor.Slack.PageToken != "page2" || read.cursor.Slack.Newest != "25" {
			t.Fatalf("unexpected returned slack cursor: %+v", read.cursor.Slack)
		}
		if origSlack.PageToken != "page1" || origSlack.Newest != "15" {
			t.Fatalf("fetchSlack mutated caller's Slack pointer: %+v", origSlack)
		}
		if origChannels["A"] != "10" {
			t.Fatalf("fetchSlack mutated caller's Channels map: %+v", origChannels)
		}
	})

	t.Run("feishu clones channels map", func(t *testing.T) {
		t.Parallel()
		orig := map[string]string{"since": "2026-12-06T00:00:00Z"}
		feed := feishuFeed(func(time.Time, string) ([]FeishuInboxMessage, string, error) {
			return []FeishuInboxMessage{{ID: "m1", Received: time.Date(2026, 12, 6, 1, 0, 0, 0, time.UTC)}}, "next_tok", nil
		})
		read, err := fetchFeishuMail(context.Background(), feed, "ca", pollCursor{Channels: orig})
		if err != nil {
			t.Fatal(err)
		}
		if read.cursor.Channels["backlog_page"] != "next_tok" {
			t.Fatalf("missing backlog_page: %+v", read.cursor.Channels)
		}
		if _, leaked := orig["backlog_page"]; leaked {
			t.Fatalf("fetchFeishuMail mutated caller's Channels map: %+v", orig)
		}
	})
}

func TestNextIntervalRunAtGuardsDurationOverflow(t *testing.T) {
	t.Parallel()

	dueAt := time.Date(1600, 1, 1, 0, 0, 0, 0, time.UTC)
	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	interval := 10 * time.Minute

	next, err := nextIntervalRunAt(dueAt, now, interval)
	if err != nil {
		t.Fatal(err)
	}
	if !next.After(now) {
		t.Fatalf("next=%s must be strictly after now=%s (overflowed to past)", next, now)
	}
	if !next.Equal(now.Add(interval)) {
		t.Fatalf("overflow fallback next=%s, want %s", next, now.Add(interval))
	}
}

func TestDeliverWaitAndWakeAuthorizedBoundaryCases(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	if wait := deliverWait(nil, now, -5*time.Second); wait != 0 {
		t.Fatalf("deliverWait(nil, -5s)=%v, want 0", wait)
	}
	if wait := deliverWait(nil, now, 30*time.Second); wait != 0 {
		t.Fatalf("deliverWait(nil, 30s)=%v, want 0", wait)
	}

	ok, err := WakeAuthorized(context.Background(), nil, SourceRoutine, "tenant_1", "human_1", "agent_1", nil, pgtype.Text{})
	if err != nil || !ok {
		t.Fatalf("non-event wake with empty connectionGrant bytes: ok=%v err=%v", ok, err)
	}
}

func TestWorkerRegistrationsAcceptNilLoggerSafely(t *testing.T) {
	t.Parallel()

	workers := river.NewWorkers()
	svc := New(nil)
	AddJobWorkers(workers, svc, nil, nil)
	AddListenerJobWorkers(workers, svc, nil, nil, nil, func() bool { return false })
	AddWorker(workers, nil, nil)

	fw := &fireWorker{service: svc}
	if fw.log() == nil {
		t.Fatal("fireWorker.log() returned nil")
	}
	pw := &pollWorker{service: svc}
	if pw.log() == nil {
		t.Fatal("pollWorker.log() returned nil")
	}
}
