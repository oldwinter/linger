package taskexecution

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeQuotaTask struct {
	TaskID                   string
	TenantID                 string
	Title                    string
	State                    string
	WakeSource               string
	WaitReason               string
	ExecutionStatus          string
	ReasonCode               string
	Archived                 bool
	Generation               int64
	ExecutionRevision        int64
	ExecutionUpdatedAt       time.Time
	UpdatedAt                time.Time
	LatestQuotaFactPayload   []byte
	LatestQuotaFactCreatedAt *time.Time
	ActiveRoutineNextRunAt   *time.Time
	Facts                    []QuotaFactRecord
}

type fakeQuotaWatchdogStore struct {
	mu               sync.Mutex
	now              time.Time
	nowErr           error
	listErr          error
	tasks            map[string]*fakeQuotaTask
	order            []string
	failOnTask       map[string]error
	onBeforeProcess  func(taskID string)
	processCallCount int
	listCallCount    int
}

func newFakeQuotaWatchdogStore(now time.Time) *fakeQuotaWatchdogStore {
	return &fakeQuotaWatchdogStore{
		now:        now.UTC(),
		tasks:      make(map[string]*fakeQuotaTask),
		failOnTask: make(map[string]error),
	}
}

func (s *fakeQuotaWatchdogStore) addTask(task *fakeQuotaTask) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if task.Generation == 0 {
		task.Generation = 1
	}
	if task.ExecutionRevision == 0 {
		task.ExecutionRevision = 2
	}
	if _, exists := s.tasks[task.TaskID]; !exists {
		s.order = append(s.order, task.TaskID)
	}
	s.tasks[task.TaskID] = task
}

func (s *fakeQuotaWatchdogStore) DatabaseNow(ctx context.Context) (time.Time, error) {
	if err := ctx.Err(); err != nil {
		return time.Time{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.nowErr != nil {
		return time.Time{}, s.nowErr
	}
	return s.now, nil
}

func (s *fakeQuotaWatchdogStore) ListQuotaWaitingTasks(ctx context.Context, limit int32) ([]QuotaWaitingTaskCandidate, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.listCallCount++
	if s.listErr != nil {
		return nil, s.listErr
	}
	out := make([]QuotaWaitingTaskCandidate, 0, len(s.order))
	for _, id := range s.order {
		if limit > 0 && int32(len(out)) >= limit {
			break
		}
		task := s.tasks[id]
		if task == nil || task.Archived || task.State != "waiting" || task.WakeSource != QuotaWakeSource || task.ExecutionStatus != "idle" {
			continue
		}
		candidate := QuotaWaitingTaskCandidate{
			TaskID:                 task.TaskID,
			TenantID:               task.TenantID,
			Title:                  task.Title,
			Generation:             task.Generation,
			ExecutionRevision:      task.ExecutionRevision,
			WaitReason:             task.WaitReason,
			ExecutionUpdatedAt:     task.ExecutionUpdatedAt,
			UpdatedAt:              task.UpdatedAt,
			LatestQuotaFactPayload: append([]byte(nil), task.LatestQuotaFactPayload...),
		}
		if task.LatestQuotaFactCreatedAt != nil {
			ts := *task.LatestQuotaFactCreatedAt
			candidate.LatestQuotaFactCreatedAt = &ts
		}
		if task.ActiveRoutineNextRunAt != nil {
			ts := *task.ActiveRoutineNextRunAt
			candidate.ActiveRoutineNextRunAt = &ts
		}
		out = append(out, candidate)
	}
	return out, nil
}

func (s *fakeQuotaWatchdogStore) ProcessDueQuotaTask(
	ctx context.Context,
	candidate QuotaWaitingTaskCandidate,
	_ string,
	opts QuotaResumeOptions,
) (QuotaResumeDecision, error) {
	if err := ctx.Err(); err != nil {
		return QuotaResumeDecision{}, err
	}
	if s.onBeforeProcess != nil {
		s.onBeforeProcess(candidate.TaskID)
	}
	if err := ctx.Err(); err != nil {
		return QuotaResumeDecision{}, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	s.processCallCount++
	if err := s.failOnTask[candidate.TaskID]; err != nil {
		return QuotaResumeDecision{}, err
	}
	task := s.tasks[candidate.TaskID]
	if task == nil || task.Archived || task.State != "waiting" || task.WakeSource != QuotaWakeSource || task.ExecutionStatus != "idle" {
		return QuotaResumeDecision{Outcome: QuotaResumeOutcomeSkipped, TaskID: candidate.TaskID}, nil
	}
	if opts.ExpectedGeneration > 0 && task.Generation != opts.ExpectedGeneration {
		return QuotaResumeDecision{
			Outcome:           QuotaResumeOutcomeSkipped,
			TaskID:            task.TaskID,
			TenantID:          task.TenantID,
			Generation:        task.Generation,
			ExecutionRevision: task.ExecutionRevision,
		}, nil
	}
	if opts.ExpectedExecutionRevision > 0 && task.ExecutionRevision != opts.ExpectedExecutionRevision {
		return QuotaResumeDecision{
			Outcome:           QuotaResumeOutcomeSkipped,
			TaskID:            task.TaskID,
			TenantID:          task.TenantID,
			Generation:        task.Generation,
			ExecutionRevision: task.ExecutionRevision,
		}, nil
	}

	runtime := LatestQuotaRuntime(task.Facts)
	if !quotaRuntimeMatchesFilter(runtime, opts.RuntimeFilter) {
		return QuotaResumeDecision{Outcome: QuotaResumeOutcomeSkipped, TaskID: task.TaskID, Runtime: runtime}, nil
	}
	maxResumes := opts.MaxAutoResumes
	if maxResumes == 0 {
		maxResumes = MaxAutoQuotaResumes
	}
	consecutive := CountConsecutiveAutoQuotaResumes(task.Facts)
	if maxResumes > 0 && consecutive >= maxResumes {
		waitReason := FormatQuotaEscalatedWaitReason(runtime, maxResumes)
		task.ExecutionRevision++
		task.State = "waiting"
		task.ExecutionStatus = "idle"
		task.WakeSource = QuotaEscalatedWakeSource
		task.WaitReason = waitReason
		task.ReasonCode = QuotaResumeLimitReasonCode
		task.ExecutionUpdatedAt = s.now
		task.Facts = append(task.Facts, QuotaFactRecord{
			ExecutionStatus: "idle",
			ReasonCode:      QuotaResumeLimitReasonCode,
			Payload:         []byte(fmt.Sprintf(`{"auto_resume_count":%d,"max_auto_resumes":%d,"wake_source":"manual"}`, consecutive, maxResumes)),
			CreatedAt:       s.now,
		})
		return QuotaResumeDecision{
			Outcome:           QuotaResumeOutcomeEscalated,
			TaskID:            task.TaskID,
			TenantID:          task.TenantID,
			Generation:        task.Generation,
			ExecutionRevision: task.ExecutionRevision,
			AutoResumeCount:   consecutive,
			Runtime:           runtime,
			WaitReason:        waitReason,
		}, nil
	}

	task.ExecutionRevision++
	task.State = "in_progress"
	task.ExecutionStatus = "running"
	task.WakeSource = ""
	task.WaitReason = ""
	task.ReasonCode = ""
	task.ExecutionUpdatedAt = s.now
	task.Facts = append(task.Facts, QuotaFactRecord{
		ExecutionStatus: "running",
		ReasonCode:      TaskInputSystem,
		Payload:         []byte(fmt.Sprintf(`{"quota_auto_resume":true,"quota_auto_resume_attempt":%d,"quota_auto_resume_source":%q}`, consecutive+1, opts.Source)),
		CreatedAt:       s.now,
	})
	return QuotaResumeDecision{
		Outcome:           QuotaResumeOutcomeResumed,
		TaskID:            task.TaskID,
		TenantID:          task.TenantID,
		Generation:        task.Generation,
		ExecutionRevision: task.ExecutionRevision,
		AutoResumeCount:   consecutive + 1,
		Runtime:           runtime,
	}, nil
}

func makeQuotaPausePayload(runtime string, resetsAt, resumeAt time.Time) []byte {
	payload := map[string]any{
		"wake_source": QuotaWakeSource,
	}
	if runtime != "" {
		payload["runtime"] = runtime
	}
	if !resetsAt.IsZero() {
		payload["quota_resets_at"] = resetsAt.UTC().Format(time.RFC3339)
	}
	if !resumeAt.IsZero() {
		payload["resume_at"] = resumeAt.UTC().Format(time.RFC3339)
	}
	raw, _ := json.Marshal(payload)
	return raw
}

func TestResolveQuotaWakeAt(t *testing.T) {
	base := time.Date(2026, 12, 5, 3, 0, 0, 0, time.UTC)
	routineTime := base.Add(45 * time.Minute)
	factResume := base.Add(15 * time.Minute)
	factReset := base.Add(10 * time.Minute)
	updatedAt := base.Add(-1 * time.Hour)

	t.Run("active once_wait routine takes precedence over fact resume_at", func(t *testing.T) {
		wakeAt, runtime, source := ResolveQuotaWakeAt(QuotaWaitingTaskCandidate{
			TaskID:                 "task_1",
			LatestQuotaFactPayload: makeQuotaPausePayload("Claude", factReset, factResume),
			ActiveRoutineNextRunAt: &routineTime,
			ExecutionUpdatedAt:     updatedAt,
		})
		if !wakeAt.Equal(routineTime) || runtime != "claude" || source != "active_routine" {
			t.Fatalf("got (%s, %q, %q), want (%s, claude, active_routine)", wakeAt, runtime, source, routineTime)
		}
	})

	t.Run("uses fact resume_at when no active routine exists", func(t *testing.T) {
		wakeAt, runtime, source := ResolveQuotaWakeAt(QuotaWaitingTaskCandidate{
			TaskID:                 "task_2",
			LatestQuotaFactPayload: makeQuotaPausePayload("antigravity", factReset, factResume),
			ExecutionUpdatedAt:     updatedAt,
		})
		if !wakeAt.Equal(factResume) || runtime != "antigravity" || source != "fact_resume_at" {
			t.Fatalf("got (%s, %q, %q), want (%s, antigravity, fact_resume_at)", wakeAt, runtime, source, factResume)
		}
	})

	t.Run("derives wake_at from past quota_resets_at without clamping forward", func(t *testing.T) {
		pastReset := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
		wakeAt, runtime, source := ResolveQuotaWakeAt(QuotaWaitingTaskCandidate{
			TaskID:                 "task_3",
			LatestQuotaFactPayload: makeQuotaPausePayload("codex", pastReset, time.Time{}),
		})
		want := pastReset.Add(QuotaResumeBaseJitter + quotaResumeSpread("task_3")).Truncate(time.Second)
		if !wakeAt.Equal(want) || runtime != "codex" || source != "fact_quota_resets_at" {
			t.Fatalf("got (%s, %q, %q), want (%s, codex, fact_quota_resets_at)", wakeAt, runtime, source, want)
		}
	})

	t.Run("falls back to execution_updated_at plus default backoff on malformed or empty fact", func(t *testing.T) {
		wakeAt, runtime, source := ResolveQuotaWakeAt(QuotaWaitingTaskCandidate{
			TaskID:                 "task_4",
			LatestQuotaFactPayload: []byte(`{invalid-json`),
			ExecutionUpdatedAt:     updatedAt,
		})
		want := updatedAt.Add(DefaultQuotaResumeBackoff)
		if !wakeAt.Equal(want) || runtime != "" || source != "updated_at_fallback" {
			t.Fatalf("got (%s, %q, %q), want (%s, empty, updated_at_fallback)", wakeAt, runtime, source, want)
		}
	})

	t.Run("all zero timestamps returns unknown zero wake_at", func(t *testing.T) {
		wakeAt, _, source := ResolveQuotaWakeAt(QuotaWaitingTaskCandidate{TaskID: "task_5"})
		if !wakeAt.IsZero() || source != "unknown" {
			t.Fatalf("got (%s, %q), want (zero, unknown)", wakeAt, source)
		}
	})
}

func TestIsQuotaWakeDue(t *testing.T) {
	now := time.Date(2026, 12, 5, 8, 0, 0, 0, time.UTC)
	grace := DefaultQuotaWatchdogGrace

	tests := []struct {
		name   string
		wakeAt time.Time
		want   bool
	}{
		{name: "future wake is not due", wakeAt: now.Add(10 * time.Minute), want: false},
		{name: "exact nominal wake still inside grace", wakeAt: now, want: false},
		{name: "one second shy of grace is not due", wakeAt: now.Add(-grace + time.Second), want: false},
		{name: "exact grace boundary is due", wakeAt: now.Add(-grace), want: true},
		{name: "overnight overdue wake is due", wakeAt: now.Add(-5 * time.Hour), want: true},
		{name: "zero wake falls back to due", wakeAt: time.Time{}, want: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := IsQuotaWakeDue(tc.wakeAt, now, grace); got != tc.want {
				t.Fatalf("IsQuotaWakeDue(%s, %s, %s) = %v, want %v", tc.wakeAt, now, grace, got, tc.want)
			}
		})
	}
}

func TestQuotaWatchdogSweepRecoversOverdueAndRespectsGraceWindow(t *testing.T) {
	now := time.Date(2026, 12, 5, 8, 0, 0, 0, time.UTC)
	st := newFakeQuotaWatchdogStore(now)

	missedRoutineAt := now.Add(-10 * time.Minute)
	postponedRoutineAt := now.Add(30 * time.Minute)

	st.addTask(&fakeQuotaTask{
		TaskID:                 "task_overnight_no_routine",
		TenantID:               "tenant_1",
		Title:                  "Overnight verification",
		State:                  "waiting",
		WakeSource:             QuotaWakeSource,
		ExecutionStatus:        "idle",
		ExecutionUpdatedAt:     now.Add(-6 * time.Hour),
		LatestQuotaFactPayload: makeQuotaPausePayload("antigravity", now.Add(-4*time.Hour), now.Add(-4*time.Hour+35*time.Second)),
		Facts: []QuotaFactRecord{
			{ExecutionStatus: "running"},
			{ExecutionStatus: "idle", ReasonCode: QuotaStopReasonCode, Payload: makeQuotaPausePayload("antigravity", now.Add(-4*time.Hour), now.Add(-4*time.Hour+35*time.Second))},
		},
	})
	st.addTask(&fakeQuotaTask{
		TaskID:                 "task_missed_routine",
		TenantID:               "tenant_1",
		Title:                  "Missed routine",
		State:                  "waiting",
		WakeSource:             QuotaWakeSource,
		ExecutionStatus:        "idle",
		ExecutionUpdatedAt:     now.Add(-2 * time.Hour),
		LatestQuotaFactPayload: makeQuotaPausePayload("claude", now.Add(-11*time.Minute), missedRoutineAt),
		ActiveRoutineNextRunAt: &missedRoutineAt,
		Facts: []QuotaFactRecord{
			{ExecutionStatus: "running"},
			{ExecutionStatus: "idle", ReasonCode: QuotaStopReasonCode, Payload: makeQuotaPausePayload("claude", now.Add(-11*time.Minute), missedRoutineAt)},
		},
	})
	st.addTask(&fakeQuotaTask{
		TaskID:                 "task_within_grace",
		TenantID:               "tenant_1",
		Title:                  "Within grace",
		State:                  "waiting",
		WakeSource:             QuotaWakeSource,
		ExecutionStatus:        "idle",
		ExecutionUpdatedAt:     now.Add(-30 * time.Minute),
		LatestQuotaFactPayload: makeQuotaPausePayload("claude", now.Add(-1*time.Minute), now.Add(-45*time.Second)),
		Facts: []QuotaFactRecord{
			{ExecutionStatus: "running"},
			{ExecutionStatus: "idle", ReasonCode: QuotaStopReasonCode, Payload: makeQuotaPausePayload("claude", now.Add(-1*time.Minute), now.Add(-45*time.Second))},
		},
	})
	st.addTask(&fakeQuotaTask{
		TaskID:                 "task_postponed_routine",
		TenantID:               "tenant_1",
		Title:                  "User postponed routine",
		State:                  "waiting",
		WakeSource:             QuotaWakeSource,
		ExecutionStatus:        "idle",
		ExecutionUpdatedAt:     now.Add(-2 * time.Hour),
		LatestQuotaFactPayload: makeQuotaPausePayload("codex", now.Add(-1*time.Hour), now.Add(-59*time.Minute)),
		ActiveRoutineNextRunAt: &postponedRoutineAt,
		Facts: []QuotaFactRecord{
			{ExecutionStatus: "running"},
			{ExecutionStatus: "idle", ReasonCode: QuotaStopReasonCode, Payload: makeQuotaPausePayload("codex", now.Add(-1*time.Hour), now.Add(-59*time.Minute))},
		},
	})
	st.addTask(&fakeQuotaTask{
		TaskID:             "task_fallback_updated_at",
		TenantID:           "tenant_1",
		Title:              "Manual quota wait without fact timestamp",
		State:              "waiting",
		WakeSource:         QuotaWakeSource,
		ExecutionStatus:    "idle",
		ExecutionUpdatedAt: now.Add(-45 * time.Minute),
		Facts:              []QuotaFactRecord{{ExecutionStatus: "running"}},
	})

	var logs bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logs, nil))
	watchdog := NewQuotaWatchdogWithStore(st, QuotaWatchdogOptions{Logger: logger})

	stats, err := watchdog.Sweep(context.Background())
	if err != nil {
		t.Fatalf("Sweep returned unexpected error: %v", err)
	}
	wantStats := QuotaWatchdogSweepStats{
		Scanned: 5,
		Due:     3,
		NotDue:  2,
		Resumed: 3,
	}
	if stats != wantStats {
		t.Fatalf("Sweep stats = %+v, want %+v", stats, wantStats)
	}
	for _, resumedID := range []string{"task_overnight_no_routine", "task_missed_routine", "task_fallback_updated_at"} {
		if got := st.tasks[resumedID].ExecutionStatus; got != "running" {
			t.Fatalf("%s status = %q, want running", resumedID, got)
		}
	}
	for _, waitingID := range []string{"task_within_grace", "task_postponed_routine"} {
		if got := st.tasks[waitingID].ExecutionStatus; got != "idle" {
			t.Fatalf("%s status = %q, want idle", waitingID, got)
		}
	}
	logOutput := logs.String()
	if !strings.Contains(logOutput, `"msg":"task_execution.quota_watchdog_resumed"`) ||
		!strings.Contains(logOutput, `"msg":"task_execution.quota_watchdog_sweep_completed"`) ||
		!strings.Contains(logOutput, `"wake_at_source":"fact_resume_at"`) ||
		!strings.Contains(logOutput, `"wake_at_source":"active_routine"`) ||
		!strings.Contains(logOutput, `"wake_at_source":"updated_at_fallback"`) {
		t.Fatalf("expected structured watchdog log events, got:\n%s", logOutput)
	}
}

func TestQuotaWatchdogEnforcesMaxAutoQuotaResumesDeadLetterCap(t *testing.T) {
	now := time.Date(2026, 12, 5, 8, 0, 0, 0, time.UTC)
	st := newFakeQuotaWatchdogStore(now)

	task := &fakeQuotaTask{
		TaskID:                 "task_chronic_quota",
		TenantID:               "tenant_1",
		Title:                  "Chronically exhausted account",
		State:                  "waiting",
		WakeSource:             QuotaWakeSource,
		ExecutionStatus:        "idle",
		ExecutionUpdatedAt:     now.Add(-1 * time.Hour),
		LatestQuotaFactPayload: makeQuotaPausePayload("claude", now.Add(-10*time.Minute), now.Add(-9*time.Minute)),
		Facts: []QuotaFactRecord{
			{ExecutionStatus: "running"},
			{ExecutionStatus: "idle", ReasonCode: QuotaStopReasonCode, Payload: makeQuotaPausePayload("claude", now.Add(-10*time.Minute), now.Add(-9*time.Minute))},
		},
	}
	st.addTask(task)

	var logs bytes.Buffer
	watchdog := NewQuotaWatchdogWithStore(st, QuotaWatchdogOptions{
		Logger: slog.New(slog.NewJSONHandler(&logs, nil)),
	})

	for attempt := 1; attempt <= MaxAutoQuotaResumes; attempt++ {
		stats, err := watchdog.Sweep(context.Background())
		if err != nil {
			t.Fatalf("attempt %d Sweep error: %v", attempt, err)
		}
		if stats.Resumed != 1 || stats.Escalated != 0 {
			t.Fatalf("attempt %d stats = %+v, want Resumed=1 Escalated=0", attempt, stats)
		}
		if task.ExecutionStatus != "running" {
			t.Fatalf("attempt %d status = %q, want running", attempt, task.ExecutionStatus)
		}

		// Simulate the resumed attempt hitting quota again and re-entering waiting.
		now = now.Add(time.Hour)
		st.now = now
		pausePayload := makeQuotaPausePayload("claude", now.Add(-10*time.Minute), now.Add(-9*time.Minute))
		task.ExecutionRevision++
		task.State = "waiting"
		task.WakeSource = QuotaWakeSource
		task.ExecutionStatus = "idle"
		task.ReasonCode = QuotaStopReasonCode
		task.LatestQuotaFactPayload = pausePayload
		task.Facts = append(task.Facts, QuotaFactRecord{
			ExecutionStatus: "idle",
			ReasonCode:      QuotaStopReasonCode,
			Payload:         pausePayload,
			CreatedAt:       now,
		})
	}

	// On the next sweep (6 consecutive auto-resumes already spent), escalate instead of looping.
	stats, err := watchdog.Sweep(context.Background())
	if err != nil {
		t.Fatalf("escalation Sweep error: %v", err)
	}
	if stats.Escalated != 1 || stats.Resumed != 0 {
		t.Fatalf("escalation stats = %+v, want Escalated=1 Resumed=0", stats)
	}
	if task.State != "waiting" || task.ExecutionStatus != "idle" ||
		task.WakeSource != QuotaEscalatedWakeSource || task.ReasonCode != QuotaResumeLimitReasonCode {
		t.Fatalf("unexpected escalated task state: state=%q status=%q wake=%q reason=%q",
			task.State, task.ExecutionStatus, task.WakeSource, task.ReasonCode)
	}
	if !strings.Contains(task.WaitReason, "6 consecutive attempts") || !strings.Contains(task.WaitReason, "manual intervention") {
		t.Fatalf("unexpected escalated wait_reason: %q", task.WaitReason)
	}
	if !strings.Contains(logs.String(), `"msg":"task_execution.quota_watchdog_escalated"`) {
		t.Fatalf("missing escalation log event:\n%s", logs.String())
	}

	// A follow-up sweep must see zero candidates and never loop.
	nextStats, err := watchdog.Sweep(context.Background())
	if err != nil {
		t.Fatalf("post-escalation Sweep error: %v", err)
	}
	if nextStats.Scanned != 0 || nextStats.Resumed != 0 || nextStats.Escalated != 0 {
		t.Fatalf("post-escalation Sweep stats = %+v, want all zero", nextStats)
	}

	// Human/Meta intervention resets the streak so auto-resume works again later.
	now = now.Add(time.Hour)
	st.now = now
	task.ExecutionRevision++
	task.Facts = append(task.Facts, QuotaFactRecord{
		ExecutionStatus: "running",
		ReasonCode:      TaskInputMetaMessage,
		CreatedAt:       now,
	})
	freshPause := makeQuotaPausePayload("claude", now.Add(-10*time.Minute), now.Add(-9*time.Minute))
	task.ExecutionRevision++
	task.State = "waiting"
	task.WakeSource = QuotaWakeSource
	task.ExecutionStatus = "idle"
	task.ReasonCode = QuotaStopReasonCode
	task.LatestQuotaFactPayload = freshPause
	task.Facts = append(task.Facts, QuotaFactRecord{
		ExecutionStatus: "idle",
		ReasonCode:      QuotaStopReasonCode,
		Payload:         freshPause,
		CreatedAt:       now,
	})

	recoveredStats, err := watchdog.Sweep(context.Background())
	if err != nil {
		t.Fatalf("post-human-intervention Sweep error: %v", err)
	}
	if recoveredStats.Resumed != 1 || task.ExecutionStatus != "running" {
		t.Fatalf("expected fresh auto-resume budget after human intervention, stats=%+v status=%q", recoveredStats, task.ExecutionStatus)
	}
}

func TestQuotaWatchdogHandlesConcurrentRacesIdempotently(t *testing.T) {
	now := time.Date(2026, 12, 5, 8, 0, 0, 0, time.UTC)

	t.Run("skips task resumed and re-paused at newer revision before lock", func(t *testing.T) {
		st := newFakeQuotaWatchdogStore(now)
		st.addTask(&fakeQuotaTask{
			TaskID:                 "task_rev_race",
			TenantID:               "tenant_1",
			State:                  "waiting",
			WakeSource:             QuotaWakeSource,
			ExecutionStatus:        "idle",
			ExecutionRevision:      4,
			LatestQuotaFactPayload: makeQuotaPausePayload("claude", now.Add(-30*time.Minute), now.Add(-29*time.Minute)),
		})
		st.onBeforeProcess = func(taskID string) {
			// Primary trigger fired, task ran and hit a brand-new 2-hour quota wait.
			st.mu.Lock()
			defer st.mu.Unlock()
			task := st.tasks[taskID]
			task.ExecutionRevision = 6
			task.LatestQuotaFactPayload = makeQuotaPausePayload("claude", now.Add(2*time.Hour), now.Add(2*time.Hour+35*time.Second))
		}

		watchdog := NewQuotaWatchdogWithStore(st, QuotaWatchdogOptions{})
		stats, err := watchdog.Sweep(context.Background())
		if err != nil {
			t.Fatalf("Sweep error: %v", err)
		}
		if stats.Skipped != 1 || stats.Resumed != 0 || st.tasks["task_rev_race"].ExecutionStatus != "idle" {
			t.Fatalf("revision fence failed: stats=%+v status=%q", stats, st.tasks["task_rev_race"].ExecutionStatus)
		}
	})

	t.Run("parallel sweeps resume each due task at most once", func(t *testing.T) {
		st := newFakeQuotaWatchdogStore(now)
		for i := 0; i < 5; i++ {
			id := fmt.Sprintf("task_race_%d", i)
			pausePayload := makeQuotaPausePayload("antigravity", now.Add(-1*time.Hour), now.Add(-59*time.Minute))
			st.addTask(&fakeQuotaTask{
				TaskID:                 id,
				TenantID:               "tenant_1",
				State:                  "waiting",
				WakeSource:             QuotaWakeSource,
				ExecutionStatus:        "idle",
				LatestQuotaFactPayload: pausePayload,
				Facts: []QuotaFactRecord{
					{ExecutionStatus: "running"},
					{ExecutionStatus: "idle", ReasonCode: QuotaStopReasonCode, Payload: pausePayload},
				},
			})
		}

		watchdog := NewQuotaWatchdogWithStore(st, QuotaWatchdogOptions{})
		const workers = 8
		var wg sync.WaitGroup
		var mu sync.Mutex
		totalResumed := 0
		var sweepErr error

		for i := 0; i < workers; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				stats, err := watchdog.Sweep(context.Background())
				mu.Lock()
				defer mu.Unlock()
				if err != nil && sweepErr == nil {
					sweepErr = err
				}
				totalResumed += stats.Resumed
			}()
		}
		wg.Wait()

		if sweepErr != nil {
			t.Fatalf("concurrent Sweep error: %v", sweepErr)
		}
		if totalResumed != 5 {
			t.Fatalf("totalResumed across %d concurrent sweeps = %d, want 5", workers, totalResumed)
		}
	})
}

func TestQuotaWatchdogHandlesTransientErrorsAndContinuesBatch(t *testing.T) {
	now := time.Date(2026, 12, 5, 8, 0, 0, 0, time.UTC)
	st := newFakeQuotaWatchdogStore(now)
	transientErr := errors.New("temporary db serialization failure")
	overduePayload := makeQuotaPausePayload("claude", now.Add(-30*time.Minute), now.Add(-29*time.Minute))

	st.addTask(&fakeQuotaTask{
		TaskID:                 "task_err",
		TenantID:               "tenant_1",
		State:                  "waiting",
		WakeSource:             QuotaWakeSource,
		ExecutionStatus:        "idle",
		LatestQuotaFactPayload: overduePayload,
	})
	st.failOnTask["task_err"] = transientErr

	st.addTask(&fakeQuotaTask{
		TaskID:                 "task_ok",
		TenantID:               "tenant_1",
		State:                  "waiting",
		WakeSource:             QuotaWakeSource,
		ExecutionStatus:        "idle",
		LatestQuotaFactPayload: overduePayload,
		Facts: []QuotaFactRecord{
			{ExecutionStatus: "running"},
			{ExecutionStatus: "idle", ReasonCode: QuotaStopReasonCode, Payload: overduePayload},
		},
	})

	var logs bytes.Buffer
	watchdog := NewQuotaWatchdogWithStore(st, QuotaWatchdogOptions{
		Logger: slog.New(slog.NewJSONHandler(&logs, nil)),
	})

	stats, err := watchdog.Sweep(context.Background())
	if !errors.Is(err, transientErr) {
		t.Fatalf("Sweep err = %v, want joined %v", err, transientErr)
	}
	if stats.Scanned != 2 || stats.Due != 2 || stats.Failed != 1 || stats.Resumed != 1 {
		t.Fatalf("stats = %+v, want Scanned=2 Due=2 Failed=1 Resumed=1", stats)
	}
	if st.tasks["task_ok"].ExecutionStatus != "running" {
		t.Fatalf("expected task_ok to be resumed despite task_err failure")
	}
	if !strings.Contains(logs.String(), `"msg":"task_execution.quota_watchdog_task_failed"`) {
		t.Fatalf("expected task_failed log event, got:\n%s", logs.String())
	}

	// DatabaseNow and ListQuotaWaitingTasks failures propagate cleanly.
	st.nowErr = errors.New("db unavailable")
	if _, err := watchdog.Sweep(context.Background()); err == nil {
		t.Fatal("expected error when DatabaseNow fails")
	}
	st.nowErr = nil
	st.listErr = errors.New("list failed")
	if _, err := watchdog.Sweep(context.Background()); err == nil {
		t.Fatal("expected error when ListQuotaWaitingTasks fails")
	}
}

func TestQuotaWatchdogHandlesContextCancellation(t *testing.T) {
	now := time.Date(2026, 12, 5, 8, 0, 0, 0, time.UTC)

	t.Run("pre-canceled context aborts before querying store", func(t *testing.T) {
		st := newFakeQuotaWatchdogStore(now)
		watchdog := NewQuotaWatchdogWithStore(st, QuotaWatchdogOptions{})
		ctx, cancel := context.WithCancel(context.Background())
		cancel()

		stats, err := watchdog.Sweep(ctx)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Sweep(canceled) err = %v, want context.Canceled", err)
		}
		if stats.Scanned != 0 || st.listCallCount != 0 {
			t.Fatalf("canceled sweep touched store: stats=%+v listCalls=%d", stats, st.listCallCount)
		}
	})

	t.Run("mid-batch cancellation stops remaining tasks immediately", func(t *testing.T) {
		st := newFakeQuotaWatchdogStore(now)
		overduePayload := makeQuotaPausePayload("claude", now.Add(-30*time.Minute), now.Add(-29*time.Minute))
		for _, id := range []string{"task_c1", "task_c2", "task_c3"} {
			st.addTask(&fakeQuotaTask{
				TaskID:                 id,
				TenantID:               "tenant_1",
				State:                  "waiting",
				WakeSource:             QuotaWakeSource,
				ExecutionStatus:        "idle",
				LatestQuotaFactPayload: overduePayload,
				Facts: []QuotaFactRecord{
					{ExecutionStatus: "running"},
					{ExecutionStatus: "idle", ReasonCode: QuotaStopReasonCode, Payload: overduePayload},
				},
			})
		}

		ctx, cancel := context.WithCancel(context.Background())
		st.onBeforeProcess = func(taskID string) {
			if taskID == "task_c2" {
				cancel()
			}
		}

		watchdog := NewQuotaWatchdogWithStore(st, QuotaWatchdogOptions{})
		stats, err := watchdog.Sweep(ctx)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("mid-batch Sweep err = %v, want context.Canceled", err)
		}
		if stats.Resumed != 1 || st.tasks["task_c1"].ExecutionStatus != "running" || st.tasks["task_c3"].ExecutionStatus != "idle" {
			t.Fatalf("unexpected mid-batch cancellation state: stats=%+v c1=%q c3=%q",
				stats, st.tasks["task_c1"].ExecutionStatus, st.tasks["task_c3"].ExecutionStatus)
		}
	})
}
