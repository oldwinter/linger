package taskexecution

import (
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestClassifyAttemptStopRateLimitedEntersWaiting(t *testing.T) {
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)
	resetsAt := time.Date(2026, 12, 4, 20, 0, 0, 0, time.UTC)

	input := store.TaskInputRevision{MessageEffectIds: []byte(`["effect_current"]`)}
	effects := []store.TaskEffect{{
		ID: "effect_current", Operation: "submit_agent_turn", Status: "succeeded",
		Observation: []byte(`{
			"participant_runs":[{"actor_id":"actor_1","agent_management_id":"agent_1","agent_run_ref":"run_1"}],
			"participant_terminals":[{
				"agent_run_ref":"run_1",
				"status":"failed",
				"terminal_code":"rate_limited",
				"terminal_message":"Claude subscription quota resets at 2026-12-04T20:00:00Z",
				"runtime_type":"claude",
				"quota_resets_at":"2026-12-04T20:00:00Z",
				"profile_id":"subacct_01"
			}]
		}`),
	}}
	runs, err := inspectCurrentAttemptRuns(input, effects)
	if err != nil {
		t.Fatalf("inspectCurrentAttemptRuns: %v", err)
	}
	if runs.terminalCode != "rate_limited" || runs.runtimeType != "claude" || runs.quotaResetsAt != "2026-12-04T20:00:00Z" || runs.profileID != "subacct_01" {
		t.Fatalf("unexpected inspected quota run fields: %+v", runs)
	}

	outcome, stopped := classifyAttemptStopAt(false, runs, now)
	if !stopped {
		t.Fatalf("expected stopped=true")
	}
	if outcome.workItemState != "waiting" || outcome.status != "idle" || outcome.stopReason != QuotaStopReasonCode || outcome.wakeSource != QuotaWakeSource {
		t.Fatalf("unexpected quota wait outcome: %+v", outcome)
	}
	if outcome.notifyMeta {
		t.Fatalf("expected quota wait to suppress immediate failed Meta wake")
	}
	if outcome.waitReason != "Claude subscription quota resets at 2026-12-04T20:00:00Z" {
		t.Fatalf("waitReason = %q", outcome.waitReason)
	}
	if !outcome.quotaResetsAt.Equal(resetsAt) {
		t.Fatalf("quotaResetsAt = %s, want %s", outcome.quotaResetsAt, resetsAt)
	}
}

func TestDeterministicQuotaResumeAtAddsDeterministicJitterAndBounds(t *testing.T) {
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)
	resetsAt := time.Date(2026, 12, 4, 18, 0, 0, 0, time.UTC)

	first := DeterministicQuotaResumeAt("workitem_abc", resetsAt, now)
	second := DeterministicQuotaResumeAt("workitem_abc", resetsAt, now)
	if !first.Equal(second) {
		t.Fatalf("DeterministicQuotaResumeAt not deterministic: %s vs %s", first, second)
	}
	delta := first.Sub(resetsAt)
	if delta < QuotaResumeBaseJitter || delta >= QuotaResumeBaseJitter+time.Duration(QuotaResumeSpreadSeconds)*time.Second {
		t.Fatalf("unexpected jitter delta %s", delta)
	}

	fallback := DeterministicQuotaResumeAt("workitem_abc", time.Time{}, now)
	if fallback.Before(now.Add(DefaultQuotaResumeBackoff + QuotaResumeBaseJitter)) {
		t.Fatalf("expected fallback to honor DefaultQuotaResumeBackoff, got %s", fallback)
	}

	clampedFar := DeterministicQuotaResumeAt("workitem_abc", now.Add(365*24*time.Hour), now)
	if clampedFar.After(now.Add(MaxQuotaResumeHorizon + QuotaResumeBaseJitter + time.Duration(QuotaResumeSpreadSeconds)*time.Second)) {
		t.Fatalf("expected far-future reset clamped, got %s", clampedFar)
	}
}
