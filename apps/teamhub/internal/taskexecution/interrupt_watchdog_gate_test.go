package taskexecution

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"
)

type gateTestWatchdogStore struct {
	now        time.Time
	candidates []InterruptedTaskCandidate
	decisions  map[string]InterruptResumeDecision
	processed  []string
}

func (s *gateTestWatchdogStore) DatabaseNow(_ context.Context) (time.Time, error) {
	return s.now, nil
}

func (s *gateTestWatchdogStore) ListInterruptedTasks(_ context.Context, _ string, _ int32) ([]InterruptedTaskCandidate, error) {
	return s.candidates, nil
}

func (s *gateTestWatchdogStore) ProcessInterruptedTask(_ context.Context, candidate InterruptedTaskCandidate, _ InterruptResumeOptions) (InterruptResumeDecision, error) {
	s.processed = append(s.processed, candidate.TaskID)
	if dec, ok := s.decisions[candidate.TaskID]; ok {
		return dec, nil
	}
	return InterruptResumeDecision{Outcome: InterruptResumeOutcomeResumed}, nil
}

type stubRecoveryGate struct {
	decision   InterruptRecoveryGateDecision
	err        error
	requests   []InterruptRecoveryGateRequest
	dispatched []InterruptTaskDispatchRecord
}

func (g *stubRecoveryGate) EvaluateTaskCandidate(_ context.Context, req InterruptRecoveryGateRequest) (InterruptRecoveryGateDecision, error) {
	g.requests = append(g.requests, req)
	return g.decision, g.err
}

func (g *stubRecoveryGate) NoteTaskDispatched(rec InterruptTaskDispatchRecord) {
	g.dispatched = append(g.dispatched, rec)
}

func TestInterruptedTaskWatchdogRespectsUnifiedRecoveryGate(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	factAt := now.Add(-2 * time.Minute)
	candidate := InterruptedTaskCandidate{
		TaskID:                       "task_1",
		TenantID:                     "tenant_1",
		Title:                        "Analyze logs",
		Generation:                   1,
		ExecutionRevision:            3,
		ExecutionUpdatedAt:           factAt,
		UpdatedAt:                    factAt,
		AgentActorID:                 "agent_1",
		ComputerID:                   "comp_1",
		ComputerStatus:               "online",
		LatestInterruptFactPayload:   []byte(`{"auto_resume_eligible":true,"interrupt_reason":"update_install"}`),
		LatestInterruptFactCreatedAt: &factAt,
	}

	t.Run("suppressed by staleness or disabled toggle skips task without processing", func(t *testing.T) {
		store := &gateTestWatchdogStore{
			now:        now,
			candidates: []InterruptedTaskCandidate{candidate},
		}
		gate := &stubRecoveryGate{
			decision: InterruptRecoveryGateDecision{Allow: false, Defer: false, Reason: "stale"},
		}
		watchdog := NewInterruptedTaskWatchdogWithStore(store, InterruptedTaskWatchdogOptions{
			GraceWindow:  -1,
			RecoveryGate: gate,
			Logger:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		})
		stats, err := watchdog.Sweep(t.Context())
		if err != nil {
			t.Fatalf("Sweep: %v", err)
		}
		if stats.Skipped != 1 || stats.Resumed != 0 || len(store.processed) != 0 {
			t.Fatalf("stats=%+v processed=%d, want Skipped=1 Resumed=0", stats, len(store.processed))
		}
		if len(gate.requests) != 1 || gate.requests[0].TenantID != "tenant_1" {
			t.Fatalf("gate requests = %+v", gate.requests)
		}
	})

	t.Run("deferred by concurrency cap leaves task as NotDue", func(t *testing.T) {
		store := &gateTestWatchdogStore{
			now:        now,
			candidates: []InterruptedTaskCandidate{candidate},
		}
		gate := &stubRecoveryGate{
			decision: InterruptRecoveryGateDecision{Allow: false, Defer: true, Reason: "concurrency_capped"},
		}
		watchdog := NewInterruptedTaskWatchdogWithStore(store, InterruptedTaskWatchdogOptions{
			GraceWindow:  -1,
			RecoveryGate: gate,
			Logger:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		})
		stats, err := watchdog.Sweep(t.Context())
		if err != nil {
			t.Fatalf("Sweep: %v", err)
		}
		if stats.NotDue != 1 || stats.Resumed != 0 || len(store.processed) != 0 {
			t.Fatalf("stats=%+v processed=%d, want NotDue=1 Resumed=0", stats, len(store.processed))
		}
	})

	t.Run("allowed candidate records NoteTaskDispatched on resume", func(t *testing.T) {
		store := &gateTestWatchdogStore{
			now:        now,
			candidates: []InterruptedTaskCandidate{candidate},
			decisions: map[string]InterruptResumeDecision{
				"task_1": {Outcome: InterruptResumeOutcomeResumed, ComputerID: "comp_1", AutoResumeCount: 1},
			},
		}
		gate := &stubRecoveryGate{
			decision: InterruptRecoveryGateDecision{Allow: true, IsLocalModel: true},
		}
		watchdog := NewInterruptedTaskWatchdogWithStore(store, InterruptedTaskWatchdogOptions{
			GraceWindow:  -1,
			RecoveryGate: gate,
			Logger:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		})
		stats, err := watchdog.Sweep(t.Context())
		if err != nil {
			t.Fatalf("Sweep: %v", err)
		}
		if stats.Resumed != 1 || len(gate.dispatched) != 1 || gate.dispatched[0].TaskID != "task_1" || gate.dispatched[0].AgentActorID != "agent_1" {
			t.Fatalf("stats=%+v dispatched=%+v, want Resumed=1 task_1/agent_1", stats, gate.dispatched)
		}
	})
}
