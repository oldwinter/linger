package reminder

import (
	"errors"
	"testing"
	"time"
)

func TestParseCronAndNext(t *testing.T) {
	t.Parallel()
	t.Run("weekday business hours every 15 minutes", func(t *testing.T) {
		expr, err := ParseCron("*/15 9-17 * * MON-FRI")
		if err != nil {
			t.Fatalf("ParseCron failed: %v", err)
		}
		loc, err := time.LoadLocation("Asia/Shanghai")
		if err != nil {
			t.Fatalf("LoadLocation: %v", err)
		}
		// Friday 17:45 -> next is Monday 09:00.
		after := time.Date(2026, 12, 4, 17, 45, 0, 0, loc)
		next, err := expr.Next(after, loc)
		if err != nil {
			t.Fatalf("expected next occurrence, got %v", err)
		}
		want := time.Date(2026, 12, 7, 9, 0, 0, 0, loc).UTC()
		if !next.Equal(want) {
			t.Fatalf("expected %s, got %s", want, next)
		}
	})

	t.Run("sunday accepts both 0 and 7", func(t *testing.T) {
		expr, err := ParseCron("30 8 * * 7")
		if err != nil {
			t.Fatalf("ParseCron sunday 7 failed: %v", err)
		}
		after := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC) // Saturday
		next, err := expr.Next(after, time.UTC)
		if err != nil {
			t.Fatalf("expected sunday occurrence, got %v", err)
		}
		want := time.Date(2026, 12, 6, 8, 30, 0, 0, time.UTC)
		if !next.Equal(want) {
			t.Fatalf("expected %s, got %s", want, next)
		}
	})

	t.Run("DST spring-forward skips non-existent local wall time", func(t *testing.T) {
		// America/New_York springs forward on 2026-03-08 at 02:00 -> 03:00.
		loc, err := time.LoadLocation("America/New_York")
		if err != nil {
			t.Fatalf("LoadLocation: %v", err)
		}
		expr, err := ParseCron("30 2 * * *")
		if err != nil {
			t.Fatalf("ParseCron: %v", err)
		}
		after := time.Date(2026, 3, 8, 1, 0, 0, 0, loc)
		next, err := expr.Next(after, loc)
		if err != nil {
			t.Fatalf("expected next occurrence after DST gap, got %v", err)
		}
		// 02:30 local does not exist on March 8, so next valid 02:30 is March 9 EDT.
		want := time.Date(2026, 3, 9, 2, 30, 0, 0, loc).UTC()
		if !next.Equal(want) {
			t.Fatalf("expected %s, got %s", want, next)
		}
	})

	t.Run("rejects malformed and impossible expressions", func(t *testing.T) {
		invalid := []string{
			"",
			"* * * *",        // 4 fields
			"* * * * * *",    // 6 fields
			"60 * * * *",     // minute out of range
			"* 24 * * *",     // hour out of range
			"*/0 * * * *",    // zero step
			"5-2 * * * *",    // reversed range
			"0 0 30 2 *",     // Feb 30 impossible
			"0 0 31 4 *",     // Apr 31 impossible
			"0 0 * 13 *",     // month out of range
			"0 0 * * FUNDAY", // unknown weekday
		}
		for _, raw := range invalid {
			if _, err := ParseCron(raw); !errors.Is(err, ErrCronInvalid) {
				t.Errorf("expected ErrCronInvalid for %q, got %v", raw, err)
			}
		}
	})
}

func TestValidateCadenceCronAndOnceWaitAndOptions(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)

	t.Run("cron cadence validation and next run", func(t *testing.T) {
		cadence, err := validateCadence(Cadence{
			Kind:           "cron",
			Timezone:       "UTC",
			CronExpression: "0 12 * * *",
		})
		if err != nil {
			t.Fatalf("validateCadence cron failed: %v", err)
		}
		if cadence.CronExpression != "0 12 * * *" {
			t.Fatalf("unexpected cron_expression: %q", cadence.CronExpression)
		}
		nextRun, err := nextRunAt(cadence, now)
		if err != nil {
			t.Fatalf("nextRunAt cron failed: %v", err)
		}
		want := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
		if !nextRun.Equal(want) {
			t.Fatalf("expected nextRun %s, got %s", want, nextRun)
		}
	})

	t.Run("once_wait cadence validation and next run", func(t *testing.T) {
		deadline := now.Add(2 * time.Hour)
		cadence, err := validateCadence(Cadence{
			Kind:            "once_wait",
			Timezone:        "UTC",
			RunAt:           &deadline,
			WaitEventSource: "github",
			WaitEventKey:    "OldWinter/Linger#42",
			WaitEventKinds:  []string{"check_run", "Check_Run", "pull_request_review"},
		})
		if err != nil {
			t.Fatalf("validateCadence once_wait failed: %v", err)
		}
		if cadence.WaitEventKey != "oldwinter/linger#42" {
			t.Fatalf("expected lowercased wait_event_key, got %q", cadence.WaitEventKey)
		}
		if len(cadence.WaitEventKinds) != 2 {
			t.Fatalf("expected deduplicated event kinds, got %v", cadence.WaitEventKinds)
		}
		nextRun, err := nextRunAt(cadence, now)
		if err != nil {
			t.Fatalf("nextRunAt once_wait failed: %v", err)
		}
		if !nextRun.Equal(deadline) {
			t.Fatalf("expected nextRun %s, got %s", deadline, nextRun)
		}

		// Past deadline must fail when computing next run.
		past := now.Add(-1 * time.Minute)
		pastCadence, err := validateCadence(Cadence{
			Kind:            "once_wait",
			Timezone:        "UTC",
			RunAt:           &past,
			WaitEventSource: "github",
			WaitEventKey:    "oldwinter/linger#42",
		})
		if err != nil {
			t.Fatalf("validateCadence past once_wait failed unexpectedly: %v", err)
		}
		if _, err := nextRunAt(pastCadence, now); !errors.Is(err, ErrInvalid) {
			t.Fatalf("expected ErrInvalid for past deadline, got %v", err)
		}

		// Invalid source must fail.
		if _, err := validateCadence(Cadence{
			Kind:            "once_wait",
			Timezone:        "UTC",
			RunAt:           &deadline,
			WaitEventSource: "jira",
			WaitEventKey:    "JIRA-1",
		}); !errors.Is(err, ErrWaitEventInvalid) {
			t.Fatalf("expected ErrWaitEventInvalid for unsupported source, got %v", err)
		}

		// Internal-only quota_reset must be rejected on user create/update validation,
		// while persisted internal records remain readable and schedulable.
		if _, err := validateCadence(Cadence{
			Kind:            "once_wait",
			Timezone:        "UTC",
			RunAt:           &deadline,
			WaitEventSource: QuotaWaitEventSource,
			WaitEventKey:    "task_123",
		}); !errors.Is(err, ErrWaitEventInvalid) {
			t.Fatalf("expected ErrWaitEventInvalid for user quota_reset cadence, got %v", err)
		}
		if _, err := ParseSchedule(Schedule{
			Kind:            "once_wait",
			Timezone:        "UTC",
			RunAt:           &deadline,
			WaitEventSource: QuotaWaitEventSource,
			WaitEventKey:    "claude:acct_1",
		}); !errors.Is(err, ErrWaitEventInvalid) {
			t.Fatalf("expected ErrWaitEventInvalid for ParseSchedule quota_reset, got %v", err)
		}
		persistedQuota := Cadence{
			Kind:            "once_wait",
			Timezone:        "UTC",
			RunAt:           &deadline,
			WaitEventSource: QuotaWaitEventSource,
			WaitEventKey:    "task_123",
		}
		projected := ScheduleFromCadence(persistedQuota)
		if projected.WaitEventSource != QuotaWaitEventSource || projected.WaitEventKey != "task_123" {
			t.Fatalf("ScheduleFromCadence failed read-only compatibility: %+v", projected)
		}
		if nextQuota, err := nextRunAt(persistedQuota, now); err != nil || !nextQuota.Equal(deadline) {
			t.Fatalf("nextRunAt persisted quota_reset = (%v, %v), want %v", nextQuota, err, deadline)
		}
	})

	t.Run("model_override and precheck_command validation", func(t *testing.T) {
		goodModel := "claude-sonnet-4"
		if got, err := normalizeModelOverride(&goodModel); err != nil || got == nil || *got != goodModel {
			t.Fatalf("expected valid model_override, got %v %v", got, err)
		}
		badModel := "has spaces"
		if _, err := normalizeModelOverride(&badModel); !errors.Is(err, ErrModelOverrideInvalid) {
			t.Fatalf("expected ErrModelOverrideInvalid, got %v", err)
		}

		goodCmd := "gh pr checks --failed"
		if got, err := normalizePrecheckCommand(&goodCmd); err != nil || got == nil || *got != goodCmd {
			t.Fatalf("expected valid precheck_command, got %v %v", got, err)
		}
		badCmd := "line1\nline2"
		if _, err := normalizePrecheckCommand(&badCmd); !errors.Is(err, ErrPrecheckInvalid) {
			t.Fatalf("expected ErrPrecheckInvalid for multiline command, got %v", err)
		}
	})
}
