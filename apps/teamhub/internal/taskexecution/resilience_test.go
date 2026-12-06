package taskexecution

import (
	"context"
	"errors"
	"math"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestServiceConcurrentSetQuotaWaitSchedulerIsRaceFree(t *testing.T) {
	t.Parallel()

	svc := New(nil)
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(2)
		go func() {
			defer wg.Done()
			for range 100 {
				svc.SetQuotaWaitScheduler(func(context.Context, pgx.Tx, QuotaWaitRequest) error {
					return nil
				})
			}
		}()
		go func() {
			defer wg.Done()
			for range 100 {
				_ = svc.getQuotaWaitScheduler()
			}
		}()
	}
	wg.Wait()
}

func TestInspectCurrentAttemptRunsDeterministicAcrossMultiRunFailures(t *testing.T) {
	t.Parallel()

	input := store.TaskInputRevision{MessageEffectIds: []byte(`["effect_current"]`)}
	effects := []store.TaskEffect{{
		ID:        "effect_current",
		Operation: "submit_agent_turn",
		Status:    "succeeded",
		Observation: []byte(`{
			"participant_runs":[
				{"actor_id":"actor_1","agent_management_id":"agent_1","agent_run_ref":"run_a"},
				{"actor_id":"actor_2","agent_management_id":"agent_2","agent_run_ref":"run_b"},
				{"actor_id":"actor_3","agent_management_id":"agent_3","agent_run_ref":"run_c"}
			],
			"participant_terminals":[
				{"agent_run_ref":"run_a","status":"failed","terminal_code":"rate_limited","runtime_type":"claude","terminal_message":"quota reached"},
				{"agent_run_ref":"run_b","status":"failed","terminal_code":"runtime_crash","runtime_type":"codex","terminal_message":"process crashed"},
				{"agent_run_ref":"run_c","status":"failed","terminal_code":"rate_limited","runtime_type":"gemini","terminal_message":"quota reached 2"}
			]
		}`),
	}}

	// Repeated runs must always produce the exact same classification regardless
	// of Go map iteration order, and a non-rate-limited failure must never be
	// masked as a rate-limit pause.
	for range 50 {
		result, err := inspectCurrentAttemptRuns(input, effects)
		if err != nil {
			t.Fatal(err)
		}
		if !result.failed || result.terminalCode != "runtime_crash" || result.failureMessage != "process crashed" || result.runtimeType != "codex" {
			t.Fatalf("non-deterministic or masked failure classification: %+v", result)
		}
	}
}

func TestClampClaimDelayPreventsOverflowAndNegativeValues(t *testing.T) {
	t.Parallel()

	if got := clampClaimDelay(-500); got != 0 {
		t.Fatalf("clampClaimDelay(-500)=%v, want 0", got)
	}
	if got := clampClaimDelay(0); got != 0 {
		t.Fatalf("clampClaimDelay(0)=%v, want 0", got)
	}
	if got := clampClaimDelay(2500); got != 2500*time.Millisecond {
		t.Fatalf("clampClaimDelay(2500)=%v, want 2.5s", got)
	}
	if got := clampClaimDelay(math.MaxInt64); got != time.Duration(math.MaxInt64) {
		t.Fatalf("clampClaimDelay(MaxInt64)=%v, want MaxInt64", got)
	}
}

func TestTruncateRunesSmallLimitDoesNotPanic(t *testing.T) {
	t.Parallel()

	text := strings.Repeat("a", 50)
	if got := truncateRunes(text, -1); got != "" {
		t.Fatalf("truncateRunes(-1)=%q, want empty", got)
	}
	if got := truncateRunes(text, 0); got != "" {
		t.Fatalf("truncateRunes(0)=%q, want empty", got)
	}
	if got := truncateRunes(text, 5); got != "aaaaa" {
		t.Fatalf("truncateRunes(5)=%q, want aaaaa", got)
	}
	if got := truncateRunes(text, len(taskReportTruncation)); got != strings.Repeat("a", len(taskReportTruncation)) {
		t.Fatalf("truncateRunes(truncLen)=%q", got)
	}
	if got := truncateRunes(text, 20); len(got) != 20 || !strings.HasSuffix(got, taskReportTruncation) {
		t.Fatalf("truncateRunes(20)=%q", got)
	}
}

func TestGetExecutionRejectsNilServiceAndEmptyTaskID(t *testing.T) {
	t.Parallel()

	var nilSvc *Service
	if _, err := nilSvc.GetExecution(context.Background(), "task_1"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("nil service GetExecution err=%v, want ErrInvalid", err)
	}
	if _, err := New(nil).GetExecution(context.Background(), "task_1"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("nil pool GetExecution err=%v, want ErrInvalid", err)
	}
	if _, err := New(nil).GetExecution(context.Background(), "  "); !errors.Is(err, ErrInvalid) {
		t.Fatalf("blank taskID GetExecution err=%v, want ErrInvalid", err)
	}
}
