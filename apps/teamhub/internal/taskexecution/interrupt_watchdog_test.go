package taskexecution

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestClassifyAttemptInterruptDistinguishesInfraAndPermanentErrors(t *testing.T) {
	recoverable := []struct {
		name       string
		runs       currentAttemptRuns
		wantReason string
	}{
		{
			name:       "epoch interrupted terminal code",
			runs:       currentAttemptRuns{failed: true, terminalCode: "interrupted", failureMessage: "process_interrupted"},
			wantReason: "process_interrupted",
		},
		{
			name:       "process_interrupted message fallback",
			runs:       currentAttemptRuns{failed: true, failureMessage: "process_interrupted"},
			wantReason: "process_interrupted",
		},
		{
			name:       "agent_moved during upgrade reconnect",
			runs:       currentAttemptRuns{failed: true, terminalCode: "agent_moved", failureMessage: "The Agent no longer runs on this Computer"},
			wantReason: "agent_moved",
		},
		{
			name:       "agent_moved message sentinel without code",
			runs:       currentAttemptRuns{failed: true, failureMessage: "The Agent no longer runs on this Computer"},
			wantReason: "agent_moved",
		},
		{
			name:       "computer_disconnected code",
			runs:       currentAttemptRuns{failed: true, terminalCode: "computer_disconnected", failureMessage: "stream closed"},
			wantReason: "computer_disconnected",
		},
		{
			name:       "computer_unavailable code",
			runs:       currentAttemptRuns{failed: true, terminalCode: "computer_unavailable", failureMessage: "computer unreachable"},
			wantReason: "computer_unavailable",
		},
		{
			name:       "local computer offline sentinel",
			runs:       currentAttemptRuns{failed: true, failureMessage: "Local Computer is offline or not yet reconciled"},
			wantReason: "local_computer_offline",
		},
		{
			name:       "server_restarted code",
			runs:       currentAttemptRuns{failed: true, terminalCode: "server_restarted", failureMessage: "restarting"},
			wantReason: "server_restarted",
		},
		{
			name:       "update_restart code",
			runs:       currentAttemptRuns{failed: true, terminalCode: "update_restart", failureMessage: "updating"},
			wantReason: "update_restart",
		},
	}
	for _, tc := range recoverable {
		t.Run("recoverable/"+tc.name, func(t *testing.T) {
			info, ok := ClassifyAttemptInterrupt(tc.runs)
			if !ok {
				t.Fatalf("expected %+v to classify as recoverable interrupt", tc.runs)
			}
			if info.Reason != tc.wantReason {
				t.Fatalf("reason=%q want %q", info.Reason, tc.wantReason)
			}
		})
	}

	nonRecoverable := []struct {
		name string
		runs currentAttemptRuns
	}{
		{
			name: "rate_limited belongs to quota wait",
			runs: currentAttemptRuns{failed: true, terminalCode: "rate_limited", failureMessage: "quota exceeded"},
		},
		{
			name: "permanent invalid parameter error",
			runs: currentAttemptRuns{failed: true, terminalCode: "invalid_argument", failureMessage: "invalid parameter"},
		},
		{
			name: "authentication_required",
			runs: currentAttemptRuns{failed: true, terminalCode: "authentication_required", failureMessage: "please sign in"},
		},
		{
			name: "model_not_offered",
			runs: currentAttemptRuns{failed: true, terminalCode: "model_not_offered", failureMessage: "unknown model"},
		},
		{
			name: "context activation failure",
			runs: currentAttemptRuns{failed: true, failureMessage: "the AlterEgo could not start: CONTEXT_ACTIVATION_RUNTIME_FAILED"},
		},
		{
			name: "ordinary provider failure",
			runs: currentAttemptRuns{failed: true, failureMessage: "provider quota exceeded"},
		},
		{
			name: "explicitly canceled run (quit and stop tasks / stop all computer use / manual cancel)",
			runs: currentAttemptRuns{canceled: true},
		},
		{
			name: "canceled run paired with process_interrupted failure",
			runs: currentAttemptRuns{canceled: true, failed: true, terminalCode: "interrupted", failureMessage: "process_interrupted"},
		},
		{
			name: "canceled run paired with agent_moved failure",
			runs: currentAttemptRuns{canceled: true, failed: true, terminalCode: "agent_moved", failureMessage: "The Agent no longer runs on this Computer"},
		},
		{
			name: "succeeded turn",
			runs: currentAttemptRuns{allTerminal: true, allSucceeded: true},
		},
	}
	for _, tc := range nonRecoverable {
		t.Run("non-recoverable/"+tc.name, func(t *testing.T) {
			if info, ok := ClassifyAttemptInterrupt(tc.runs); ok {
				t.Fatalf("expected non-recoverable for %+v, got %+v", tc.runs, info)
			}
		})
	}
}

func TestCountConsecutiveAutoInterruptResumesAndEligibilityGuards(t *testing.T) {
	eligiblePayload, _ := json.Marshal(map[string]any{
		"auto_resume_eligible": true,
		"interrupt_reason":     "agent_moved",
		"resume_after":         "2026-12-08T00:01:00Z",
	})
	autoResumePayload, _ := json.Marshal(map[string]any{
		"interrupt_auto_resume":         true,
		"interrupt_auto_resume_attempt": 1,
	})
	explicitStopFacts := []InterruptFactRecord{
		{ExecutionStatus: "running"},
		{ExecutionStatus: "idle", ReasonCode: InterruptStopReasonCode, Payload: eligiblePayload},
		{ExecutionStatus: "canceled", ReasonCode: "stopped", CausedByActorID: "actor_human_1"},
	}
	if _, ok := IsLatestFactAutoResumeEligible(explicitStopFacts); ok {
		t.Fatal("explicitly stopped task must never be eligible for interrupt auto-resume")
	}

	userCausedInterruptFacts := []InterruptFactRecord{
		{ExecutionStatus: "running"},
		{ExecutionStatus: "idle", ReasonCode: InterruptStopReasonCode, CausedByActorID: "actor_human_1", Payload: eligiblePayload},
	}
	if _, ok := IsLatestFactAutoResumeEligible(userCausedInterruptFacts); ok {
		t.Fatal("actor-caused pause must not be auto-resumed")
	}

	canceledReasonPayload, _ := json.Marshal(map[string]any{
		"auto_resume_eligible": true,
		"interrupt_reason":     "agent_run_canceled",
		"resume_after":         "2026-12-08T00:01:00Z",
	})
	if _, ok := IsLatestFactAutoResumeEligible([]InterruptFactRecord{
		{ExecutionStatus: "running"},
		{ExecutionStatus: "idle", ReasonCode: InterruptStopReasonCode, Payload: canceledReasonPayload},
	}); ok {
		t.Fatal("agent_run_canceled interrupt payload must never be eligible for auto-resume")
	}
	canceledCodePayload, _ := json.Marshal(map[string]any{
		"auto_resume_eligible":    true,
		"interrupt_reason":        "process_interrupted",
		"interrupt_terminal_code": "agent_run_canceled",
		"resume_after":            "2026-12-08T00:01:00Z",
	})
	if _, ok := IsLatestFactAutoResumeEligible([]InterruptFactRecord{
		{ExecutionStatus: "running"},
		{ExecutionStatus: "idle", ReasonCode: InterruptStopReasonCode, Payload: canceledCodePayload},
	}); ok {
		t.Fatal("interrupt payload with agent_run_canceled terminal code must never be eligible for auto-resume")
	}
	if _, _, ok := ResolveInterruptResumeAfter(InterruptedTaskCandidate{
		TaskID:                     "task_legacy_canceled",
		LatestInterruptFactPayload: canceledReasonPayload,
	}, DefaultInterruptRecoveryGrace); ok {
		t.Fatal("watchdog must treat legacy agent_run_canceled payloads as ineligible")
	}

	streakFacts := []InterruptFactRecord{
		{ExecutionStatus: "running"},
		{ExecutionStatus: "idle", ReasonCode: InterruptStopReasonCode, Payload: eligiblePayload},
		{ExecutionStatus: "running", ReasonCode: TaskInputSystem, Payload: autoResumePayload},
		{ExecutionStatus: "idle", ReasonCode: InterruptStopReasonCode, Payload: eligiblePayload},
		{ExecutionStatus: "running", ReasonCode: TaskInputSystem, Payload: autoResumePayload},
		{ExecutionStatus: "idle", ReasonCode: InterruptStopReasonCode, Payload: eligiblePayload},
		{ExecutionStatus: "running", ReasonCode: TaskInputSystem, Payload: autoResumePayload},
		{ExecutionStatus: "idle", ReasonCode: InterruptStopReasonCode, Payload: eligiblePayload},
	}
	if got := CountConsecutiveAutoInterruptResumes(streakFacts); got != 3 {
		t.Fatalf("consecutive auto interrupt resumes = %d, want 3", got)
	}
	if _, ok := IsLatestFactAutoResumeEligible(streakFacts); !ok {
		t.Fatal("expected latest interrupt pause fact to be structured-eligible")
	}

	// A clean Meta wake or completed turn resets the consecutive streak.
	resetFacts := append(append([]InterruptFactRecord(nil), streakFacts...),
		InterruptFactRecord{ExecutionStatus: "running", ReasonCode: TaskInputMetaMessage},
		InterruptFactRecord{ExecutionStatus: "idle", ReasonCode: InterruptStopReasonCode, Payload: eligiblePayload},
	)
	if got := CountConsecutiveAutoInterruptResumes(resetFacts); got != 0 {
		t.Fatalf("streak after Meta wake = %d, want 0", got)
	}

	if got := InterruptRecoveryBackoff(0, 20*time.Second); got != 20*time.Second {
		t.Fatalf("attempt 0 backoff = %s, want 20s", got)
	}
	if got := InterruptRecoveryBackoff(1, 20*time.Second); got != 40*time.Second {
		t.Fatalf("attempt 1 backoff = %s, want 40s", got)
	}
	if got := InterruptRecoveryBackoff(2, 20*time.Second); got != 80*time.Second {
		t.Fatalf("attempt 2 backoff = %s, want 80s", got)
	}
}

type fakeInterruptedTaskState struct {
	candidate      InterruptedTaskCandidate
	explicitlyStop bool
	resumesDone    int
	revision       int64
	status         string // "waiting", "running", "canceled", "escalated"
	lastMessage    string
}

type fakeInterruptWatchdogStore struct {
	mu          sync.Mutex
	now         time.Time
	tasks       map[string]*fakeInterruptedTaskState
	resumeCalls atomic.Int64
	failNext    error
}

func (s *fakeInterruptWatchdogStore) DatabaseNow(_ context.Context) (time.Time, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.now, nil
}

func (s *fakeInterruptWatchdogStore) ListInterruptedTasks(_ context.Context, computerID string, limit int32) ([]InterruptedTaskCandidate, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []InterruptedTaskCandidate
	for _, st := range s.tasks {
		if st.status != "waiting" || st.explicitlyStop {
			continue
		}
		if computerID != "" && st.candidate.ComputerID != computerID {
			continue
		}
		c := st.candidate
		c.ExecutionRevision = st.revision
		out = append(out, c)
		if int32(len(out)) >= limit {
			break
		}
	}
	return out, nil
}

func (s *fakeInterruptWatchdogStore) ProcessInterruptedTask(
	_ context.Context,
	candidate InterruptedTaskCandidate,
	opts InterruptResumeOptions,
) (InterruptResumeDecision, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failNext != nil {
		err := s.failNext
		s.failNext = nil
		return InterruptResumeDecision{}, err
	}
	st, ok := s.tasks[candidate.TaskID]
	if !ok || st.status != "waiting" || st.explicitlyStop {
		return InterruptResumeDecision{Outcome: InterruptResumeOutcomeSkipped, TaskID: candidate.TaskID}, nil
	}
	if opts.ExpectedExecutionRevision > 0 && st.revision != opts.ExpectedExecutionRevision {
		return InterruptResumeDecision{Outcome: InterruptResumeOutcomeSkipped, TaskID: candidate.TaskID, ExecutionRevision: st.revision}, nil
	}
	if st.candidate.ComputerID != "" && st.candidate.ComputerStatus != "online" {
		return InterruptResumeDecision{Outcome: InterruptResumeOutcomeSkipped, TaskID: candidate.TaskID}, nil
	}
	maxResumes := opts.MaxAutoResumes
	if maxResumes == 0 {
		maxResumes = MaxAutoInterruptResumes
	}
	if maxResumes > 0 && st.resumesDone >= maxResumes {
		st.status = "escalated"
		st.revision++
		return InterruptResumeDecision{
			Outcome:           InterruptResumeOutcomeEscalated,
			TaskID:            candidate.TaskID,
			TenantID:          candidate.TenantID,
			Generation:        candidate.Generation,
			ExecutionRevision: st.revision,
			AutoResumeCount:   st.resumesDone,
			ComputerID:        candidate.ComputerID,
			WaitReason:        FormatInterruptEscalatedWaitReason("agent_moved", maxResumes),
		}, nil
	}
	st.status = "running"
	st.resumesDone++
	st.revision++
	st.lastMessage = FormatInterruptAutoResumeInstruction("agent_moved", st.resumesDone, maxResumes)
	s.resumeCalls.Add(1)
	return InterruptResumeDecision{
		Outcome:           InterruptResumeOutcomeResumed,
		TaskID:            candidate.TaskID,
		TenantID:          candidate.TenantID,
		Generation:        candidate.Generation,
		ExecutionRevision: st.revision,
		AutoResumeCount:   st.resumesDone,
		InterruptReason:   "agent_moved",
		ComputerID:        candidate.ComputerID,
	}, nil
}

func makeInterruptFactPayload(t *testing.T, reason string, eligible bool, resumeAfter time.Time) []byte {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"auto_resume_eligible": eligible,
		"interrupt_reason":     reason,
		"resume_after":         resumeAfter.UTC().Format(time.RFC3339),
	})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestInterruptedTaskWatchdogResumesWhenComputerOnlineAndHonorsGrace(t *testing.T) {
	base := time.Date(2026, 12, 8, 2, 0, 0, 0, time.UTC)
	st := &fakeInterruptWatchdogStore{
		now: base,
		tasks: map[string]*fakeInterruptedTaskState{
			"task_offline": {
				status:   "waiting",
				revision: 4,
				candidate: InterruptedTaskCandidate{
					TaskID:                     "task_offline",
					TenantID:                   "tenant_1",
					Title:                      "Upgrade Interrupted Task",
					Generation:                 1,
					ComputerID:                 "comp_1",
					ComputerStatus:             "offline",
					LatestInterruptFactPayload: makeInterruptFactPayload(t, "agent_moved", true, base.Add(20*time.Second)),
				},
			},
			"task_stopped": {
				status:         "waiting",
				explicitlyStop: true,
				revision:       2,
				candidate: InterruptedTaskCandidate{
					TaskID:                     "task_stopped",
					TenantID:                   "tenant_1",
					Title:                      "User Stopped Task",
					Generation:                 1,
					ComputerID:                 "comp_1",
					ComputerStatus:             "online",
					LatestInterruptFactPayload: makeInterruptFactPayload(t, "process_interrupted", true, base),
				},
			},
			"task_legacy_canceled": {
				status:   "waiting",
				revision: 3,
				candidate: InterruptedTaskCandidate{
					TaskID:                     "task_legacy_canceled",
					TenantID:                   "tenant_1",
					Title:                      "Legacy Canceled Task",
					Generation:                 1,
					ComputerID:                 "comp_1",
					ComputerStatus:             "online",
					LatestInterruptFactPayload: makeInterruptFactPayload(t, "agent_run_canceled", true, base),
				},
			},
		},
	}

	wd := NewInterruptedTaskWatchdogWithStore(st, InterruptedTaskWatchdogOptions{
		Logger: slog.New(slog.DiscardHandler),
	})

	// Computer offline -> must wait, not resume.
	stats, err := wd.Sweep(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if stats.WaitingComputer != 1 || stats.Resumed != 0 {
		t.Fatalf("offline sweep stats=%+v, want WaitingComputer=1 Resumed=0", stats)
	}

	// Computer comes online, but stability grace (20s) has not elapsed yet.
	st.mu.Lock()
	st.tasks["task_offline"].candidate.ComputerStatus = "online"
	st.now = base.Add(10 * time.Second)
	st.mu.Unlock()

	stats, err = wd.SweepForComputer(context.Background(), "comp_1")
	if err != nil {
		t.Fatal(err)
	}
	if stats.NotDue != 1 || stats.Resumed != 0 {
		t.Fatalf("before-grace sweep stats=%+v, want NotDue=1 Resumed=0", stats)
	}

	// Past stability grace -> automatically resumes with clear recovery instructions,
	// while the explicitly stopped task is untouched.
	st.mu.Lock()
	st.now = base.Add(25 * time.Second)
	st.mu.Unlock()

	stats, err = wd.SweepForComputer(context.Background(), "comp_1")
	if err != nil {
		t.Fatal(err)
	}
	if stats.Resumed != 1 || stats.Escalated != 0 || stats.Failed != 0 {
		t.Fatalf("due sweep stats=%+v, want Resumed=1", stats)
	}
	if st.tasks["task_offline"].status != "running" {
		t.Fatalf("task_offline status=%q, want running", st.tasks["task_offline"].status)
	}
	if !strings.Contains(st.tasks["task_offline"].lastMessage, "worktree") {
		t.Fatalf("resume instruction missing workspace/worktree guidance: %q", st.tasks["task_offline"].lastMessage)
	}
	if st.tasks["task_stopped"].status != "waiting" || st.tasks["task_stopped"].resumesDone != 0 {
		t.Fatalf("explicitly stopped task was modified: %+v", st.tasks["task_stopped"])
	}
	if st.tasks["task_legacy_canceled"].status != "waiting" || st.tasks["task_legacy_canceled"].resumesDone != 0 {
		t.Fatalf("legacy agent_run_canceled task must never be resumed: %+v", st.tasks["task_legacy_canceled"])
	}
	if stats.Skipped != 1 {
		t.Fatalf("due sweep stats=%+v, want Skipped=1 for legacy agent_run_canceled task", stats)
	}
}

func TestInterruptedTaskWatchdogCircuitBreakerAtMaxThreeResumes(t *testing.T) {
	base := time.Date(2026, 12, 8, 2, 0, 0, 0, time.UTC)
	st := &fakeInterruptWatchdogStore{
		now: base.Add(time.Minute),
		tasks: map[string]*fakeInterruptedTaskState{
			"task_cap": {
				status:      "waiting",
				revision:    10,
				resumesDone: MaxAutoInterruptResumes,
				candidate: InterruptedTaskCandidate{
					TaskID:                     "task_cap",
					TenantID:                   "tenant_1",
					Title:                      "Flapping Task",
					Generation:                 1,
					ComputerID:                 "comp_1",
					ComputerStatus:             "online",
					LatestInterruptFactPayload: makeInterruptFactPayload(t, "agent_moved", true, base),
				},
			},
		},
	}

	wd := NewInterruptedTaskWatchdogWithStore(st, InterruptedTaskWatchdogOptions{
		Logger: slog.New(slog.DiscardHandler),
	})
	stats, err := wd.Sweep(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if stats.Escalated != 1 || stats.Resumed != 0 {
		t.Fatalf("cap sweep stats=%+v, want Escalated=1 Resumed=0", stats)
	}
	if st.tasks["task_cap"].status != "escalated" {
		t.Fatalf("task_cap status=%q, want escalated", st.tasks["task_cap"].status)
	}
	if st.resumeCalls.Load() != 0 {
		t.Fatalf("expected 0 resume calls once cap reached, got %d", st.resumeCalls.Load())
	}
}

func TestInterruptedTaskWatchdogConcurrentSweepsAreIdempotent(t *testing.T) {
	base := time.Date(2026, 12, 8, 2, 0, 0, 0, time.UTC)
	st := &fakeInterruptWatchdogStore{
		now: base.Add(time.Minute),
		tasks: map[string]*fakeInterruptedTaskState{
			"task_race": {
				status:   "waiting",
				revision: 3,
				candidate: InterruptedTaskCandidate{
					TaskID:                     "task_race",
					TenantID:                   "tenant_1",
					Title:                      "Concurrent Race Task",
					Generation:                 1,
					ComputerID:                 "comp_1",
					ComputerStatus:             "online",
					LatestInterruptFactPayload: makeInterruptFactPayload(t, "agent_moved", true, base),
				},
			},
		},
	}

	wd := NewInterruptedTaskWatchdogWithStore(st, InterruptedTaskWatchdogOptions{
		Logger: slog.New(slog.DiscardHandler),
	})

	const workers = 12
	var wg sync.WaitGroup
	var totalResumed atomic.Int64
	wg.Add(workers)
	for i := 0; i < workers; i++ {
		go func(idx int) {
			defer wg.Done()
			var (
				stats InterruptedTaskWatchdogSweepStats
				err   error
			)
			if idx%2 == 0 {
				stats, err = wd.Sweep(context.Background())
			} else {
				stats, err = wd.SweepForComputer(context.Background(), "comp_1")
			}
			if err != nil {
				t.Errorf("sweep %d error: %v", idx, err)
				return
			}
			totalResumed.Add(int64(stats.Resumed))
		}(i)
	}
	wg.Wait()

	if totalResumed.Load() != 1 || st.resumeCalls.Load() != 1 {
		t.Fatalf("expected exactly 1 idempotent resume across %d concurrent sweeps, got totalResumed=%d calls=%d",
			workers, totalResumed.Load(), st.resumeCalls.Load())
	}
}

func TestInterruptedTaskWatchdogPropagatesTaskErrorWithoutStoppingBatch(t *testing.T) {
	base := time.Date(2026, 12, 8, 2, 0, 0, 0, time.UTC)
	st := &fakeInterruptWatchdogStore{
		now:      base.Add(time.Minute),
		failNext: errors.New("transient db error"),
		tasks: map[string]*fakeInterruptedTaskState{
			"task_a": {
				status:   "waiting",
				revision: 2,
				candidate: InterruptedTaskCandidate{
					TaskID:                     "task_a",
					TenantID:                   "tenant_1",
					Generation:                 1,
					ComputerID:                 "comp_1",
					ComputerStatus:             "online",
					LatestInterruptFactPayload: makeInterruptFactPayload(t, "update_restart", true, base),
				},
			},
			"task_b": {
				status:   "waiting",
				revision: 2,
				candidate: InterruptedTaskCandidate{
					TaskID:                     "task_b",
					TenantID:                   "tenant_1",
					Generation:                 1,
					ComputerID:                 "comp_1",
					ComputerStatus:             "online",
					LatestInterruptFactPayload: makeInterruptFactPayload(t, "update_restart", true, base),
				},
			},
		},
	}

	wd := NewInterruptedTaskWatchdogWithStore(st, InterruptedTaskWatchdogOptions{
		Logger: slog.New(slog.DiscardHandler),
	})
	stats, err := wd.Sweep(context.Background())
	if err == nil {
		t.Fatal("expected joined error from failed task")
	}
	if stats.Failed != 1 || stats.Resumed != 1 {
		t.Fatalf("stats=%+v, want Failed=1 Resumed=1", stats)
	}
}

func TestInterruptReconnectTriggerDeduplicatesAndClosesCleanly(t *testing.T) {
	var calls atomic.Int64
	done := make(chan string, 4)
	trigger := NewInterruptReconnectTrigger(
		context.Background(),
		func(_ context.Context, computerID string) (InterruptedTaskWatchdogSweepStats, error) {
			calls.Add(1)
			done <- computerID
			return InterruptedTaskWatchdogSweepStats{Resumed: 1}, nil
		},
		InterruptReconnectTriggerOptions{
			SettleDelay:  20 * time.Millisecond,
			MinInterval:  200 * time.Millisecond,
			SweepTimeout: time.Second,
			Logger:       slog.New(slog.DiscardHandler),
		},
	)
	defer trigger.Close()

	// Duplicate concurrent triggers for the same Computer collapse into one sweep.
	if !trigger.Trigger("tenant_1", "comp_1") {
		t.Fatal("first trigger for comp_1 should schedule")
	}
	if trigger.Trigger("tenant_1", "comp_1") {
		t.Fatal("duplicate pending trigger for comp_1 should deduplicate")
	}
	if !trigger.Trigger("tenant_1", "comp_2") {
		t.Fatal("trigger for distinct comp_2 should schedule independently")
	}

	got := map[string]bool{}
	for i := 0; i < 2; i++ {
		select {
		case cid := <-done:
			got[cid] = true
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for reconnect sweeps; got=%v", got)
		}
	}
	if !got["comp_1"] || !got["comp_2"] || calls.Load() != 2 {
		t.Fatalf("got=%v calls=%d, want comp_1 & comp_2 with 2 total calls", got, calls.Load())
	}

	// Immediate heartbeat right after sweep respects MinInterval throttle.
	if trigger.Trigger("tenant_1", "comp_1") {
		t.Fatal("expected MinInterval throttle right after completed sweep")
	}
}

func TestCandidateLastActivityAtPrefersPreInterruptActivityAt(t *testing.T) {
	t.Parallel()

	nightActivity := time.Date(2026, 12, 19, 23, 0, 0, 0, time.UTC)
	morningReconcile := time.Date(2026, 12, 20, 10, 0, 1, 0, time.UTC)

	withPreInterrupt := InterruptedTaskCandidate{
		ExecutionUpdatedAt:           morningReconcile,
		UpdatedAt:                    morningReconcile,
		LatestInterruptFactCreatedAt: &morningReconcile,
		LatestInterruptFactPayload: []byte(
			`{"auto_resume_eligible":true,"interrupt_reason":"process_interrupted","pre_interrupt_activity_at":"` +
				nightActivity.Format(time.RFC3339) + `"}`,
		),
	}
	if got := candidateLastActivityAt(withPreInterrupt); !got.Equal(nightActivity) {
		t.Fatalf("candidateLastActivityAt(with pre_interrupt_activity_at) = %s, want %s", got, nightActivity)
	}

	legacy := InterruptedTaskCandidate{
		ExecutionUpdatedAt:           morningReconcile,
		UpdatedAt:                    morningReconcile.Add(2 * time.Second),
		LatestInterruptFactCreatedAt: &nightActivity,
		LatestInterruptFactPayload:   []byte(`{"auto_resume_eligible":true,"interrupt_reason":"update_install"}`),
	}
	if got := candidateLastActivityAt(legacy); !got.Equal(nightActivity) {
		t.Fatalf("candidateLastActivityAt(legacy fallback) = %s, want %s", got, nightActivity)
	}
}

func TestResolvePreInterruptActivityAt(t *testing.T) {
	t.Parallel()

	attemptCreated := time.Date(2026, 12, 19, 22, 50, 0, 0, time.UTC)
	taskUpdated := time.Date(2026, 12, 19, 22, 55, 0, 0, time.UTC)
	morningNow := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)

	got := resolvePreInterruptActivityAt(
		store.LockTaskExecutionSnapshotRow{
			TaskExecutionUpdatedAt: pgtype.Timestamptz{Time: taskUpdated, Valid: true},
		},
		store.TaskAttempt{
			CreatedAt: pgtype.Timestamptz{Time: attemptCreated, Valid: true},
			UpdatedAt: pgtype.Timestamptz{Time: attemptCreated, Valid: true},
		},
		morningNow,
	)
	if !got.Equal(taskUpdated) {
		t.Fatalf("resolvePreInterruptActivityAt = %s, want %s", got, taskUpdated)
	}

	// Future clock skew is clamped to now.
	skewed := resolvePreInterruptActivityAt(
		store.LockTaskExecutionSnapshotRow{
			TaskExecutionUpdatedAt: pgtype.Timestamptz{Time: morningNow.Add(5 * time.Minute), Valid: true},
		},
		store.TaskAttempt{},
		morningNow,
	)
	if !skewed.Equal(morningNow) {
		t.Fatalf("resolvePreInterruptActivityAt(clock skew) = %s, want %s", skewed, morningNow)
	}
}
