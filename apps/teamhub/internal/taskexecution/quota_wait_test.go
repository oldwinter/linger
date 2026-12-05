package taskexecution

import (
	"strings"
	"testing"
	"time"
	"unicode/utf8"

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

func TestDetectSoftQuotaLimitReply(t *testing.T) {
	now := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)

	tests := []struct {
		name            string
		reply           string
		runtime         string
		wantMatch       bool
		wantRuntime     string
		wantParsedReset bool
		wantResetsAt    time.Time
	}{
		{
			name:            "exact antigravity soft quota warning with compound duration",
			reply:           "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h18m19s.",
			runtime:         "",
			wantMatch:       true,
			wantRuntime:     "antigravity",
			wantParsedReset: true,
			wantResetsAt:    now.Add(1*time.Hour + 18*time.Minute + 19*time.Second),
		},
		{
			name:            "variation emoji with spaced human duration",
			reply:           "⚠️ Individual quota reached. Please upgrade your subscription. Resets in 2 hours, 5 mins and 10 seconds.",
			runtime:         "antigravity",
			wantMatch:       true,
			wantRuntime:     "antigravity",
			wantParsedReset: true,
			wantResetsAt:    now.Add(2*time.Hour + 5*time.Minute + 10*time.Second),
		},
		{
			name:            "plain text without icon and no duration falls back to default backoff",
			reply:           "Individual quota reached. Please upgrade your subscription to increase your limits.",
			runtime:         "",
			wantMatch:       true,
			wantRuntime:     "antigravity",
			wantParsedReset: false,
			wantResetsAt:    now.Add(DefaultQuotaResumeBackoff),
		},
		{
			name:            "very short reset duration clamps to MinQuotaResumeLeadTime",
			reply:           "⚠ Individual quota reached. Resets in 15s.",
			runtime:         "gemini",
			wantMatch:       true,
			wantRuntime:     "gemini",
			wantParsedReset: true,
			wantResetsAt:    now.Add(MinQuotaResumeLeadTime),
		},
		{
			name:            "far-future reset duration clamps to MaxQuotaResumeHorizon",
			reply:           "⚠ Individual quota reached. Resets in 30d.",
			runtime:         "",
			wantMatch:       true,
			wantRuntime:     "antigravity",
			wantParsedReset: true,
			wantResetsAt:    now.Add(MaxQuotaResumeHorizon),
		},
		{
			name:            "trailing warning line after partial output still triggers guard",
			reply:           "Started running checks.\n\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 45m.",
			runtime:         "",
			wantMatch:       true,
			wantRuntime:     "antigravity",
			wantParsedReset: true,
			wantResetsAt:    now.Add(45 * time.Minute),
		},
		{
			name:      "normal completion reply does not match",
			reply:     "All checks passed and PR #320 is merged cleanly.",
			runtime:   "antigravity",
			wantMatch: false,
		},
		{
			name: "engineering report discussing the quota phrase in prose does not false positive",
			reply: "Implemented the soft-quota guard in quota_wait.go so replies containing " +
				"\"Individual quota reached\" with \"Resets in 1h18m19s\" enter waiting state instead of resolving.\n\n" +
				"Verified with go test -race ./internal/taskexecution/...",
			runtime:   "antigravity",
			wantMatch: false,
		},
		{
			name:      "empty reply does not match",
			reply:     "   ",
			runtime:   "",
			wantMatch: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := DetectSoftQuotaLimitReply(tc.reply, tc.runtime, now)
			if ok != tc.wantMatch {
				t.Fatalf("DetectSoftQuotaLimitReply(%q) matched=%v, want %v (got=%+v)", tc.reply, ok, tc.wantMatch, got)
			}
			if !tc.wantMatch {
				return
			}
			if got.Runtime != tc.wantRuntime {
				t.Fatalf("Runtime = %q, want %q", got.Runtime, tc.wantRuntime)
			}
			if got.ParsedResetTime != tc.wantParsedReset {
				t.Fatalf("ParsedResetTime = %v, want %v", got.ParsedResetTime, tc.wantParsedReset)
			}
			if !got.ResetsAt.Equal(tc.wantResetsAt) {
				t.Fatalf("ResetsAt = %s, want %s", got.ResetsAt, tc.wantResetsAt)
			}
			wantReason := FormatQuotaWaitReason(tc.wantRuntime, tc.wantResetsAt)
			if got.WaitReason != wantReason {
				t.Fatalf("WaitReason = %q, want %q", got.WaitReason, wantReason)
			}
		})
	}
}

func TestCountConsecutiveAutoQuotaResumes(t *testing.T) {
	pauseFact := QuotaFactRecord{
		ExecutionStatus: "idle",
		ReasonCode:      QuotaStopReasonCode,
		Payload:         []byte(`{"runtime":"claude","wake_source":"quota_reset"}`),
	}
	taggedResumeFact := QuotaFactRecord{
		ExecutionStatus: "running",
		ReasonCode:      TaskInputSystem,
		Payload:         []byte(`{"quota_auto_resume":true,"quota_auto_resume_source":"watchdog"}`),
	}
	legacyResumeFact := QuotaFactRecord{
		ExecutionStatus: "running",
		ReasonCode:      TaskInputSystem,
		Payload:         []byte(`{"delivery":"started"}`),
	}

	tests := []struct {
		name  string
		facts []QuotaFactRecord
		want  int
	}{
		{
			name:  "empty history",
			facts: nil,
			want:  0,
		},
		{
			name: "first quota pause has zero prior auto resumes",
			facts: []QuotaFactRecord{
				{ExecutionStatus: "running"},
				pauseFact,
			},
			want: 0,
		},
		{
			name: "counts six consecutive structured auto resumes",
			facts: []QuotaFactRecord{
				{ExecutionStatus: "running"},
				pauseFact, taggedResumeFact,
				pauseFact, taggedResumeFact,
				pauseFact, taggedResumeFact,
				pauseFact, taggedResumeFact,
				pauseFact, taggedResumeFact,
				pauseFact, taggedResumeFact,
				pauseFact,
			},
			want: MaxAutoQuotaResumes,
		},
		{
			name: "counts legacy untagged system wakes after quota pause",
			facts: []QuotaFactRecord{
				{ExecutionStatus: "running"},
				pauseFact, legacyResumeFact,
				pauseFact, legacyResumeFact,
				pauseFact,
			},
			want: 2,
		},
		{
			name: "non-quota approval system wake does not increment streak",
			facts: []QuotaFactRecord{
				{ExecutionStatus: "running"},
				{ExecutionStatus: "waiting_for_approval", ReasonCode: "pending_approval"},
				legacyResumeFact,
				pauseFact,
			},
			want: 0,
		},
		{
			name: "human or meta message resets consecutive streak",
			facts: []QuotaFactRecord{
				{ExecutionStatus: "running"},
				pauseFact, taggedResumeFact,
				pauseFact, taggedResumeFact,
				pauseFact,
				{ExecutionStatus: "running", ReasonCode: TaskInputMetaMessage},
				pauseFact, taggedResumeFact,
				pauseFact,
			},
			want: 1,
		},
		{
			name: "succeeded turn resets consecutive streak",
			facts: []QuotaFactRecord{
				{ExecutionStatus: "running"},
				pauseFact, taggedResumeFact,
				pauseFact, taggedResumeFact,
				{ExecutionStatus: "idle", ReasonCode: "run_succeeded"},
				{ExecutionStatus: "running", ReasonCode: TaskInputMetaMessage},
				pauseFact,
			},
			want: 0,
		},
		{
			name: "non-quota failure resets consecutive streak",
			facts: []QuotaFactRecord{
				{ExecutionStatus: "running"},
				pauseFact, taggedResumeFact,
				pauseFact, taggedResumeFact,
				{ExecutionStatus: "failed", ReasonCode: "agent_run_failed"},
				{ExecutionStatus: "running", ReasonCode: TaskInputMetaMessage},
				pauseFact,
			},
			want: 0,
		},
		{
			name: "escalation preserves count without incrementing",
			facts: []QuotaFactRecord{
				{ExecutionStatus: "running"},
				pauseFact, taggedResumeFact,
				pauseFact, taggedResumeFact,
				pauseFact,
				{ExecutionStatus: "idle", ReasonCode: QuotaResumeLimitReasonCode},
			},
			want: 2,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := CountConsecutiveAutoQuotaResumes(tc.facts); got != tc.want {
				t.Fatalf("CountConsecutiveAutoQuotaResumes() = %d, want %d", got, tc.want)
			}
		})
	}
}

func TestLatestQuotaRuntimeAndFilter(t *testing.T) {
	facts := []QuotaFactRecord{
		{ExecutionStatus: "idle", ReasonCode: QuotaStopReasonCode, Payload: []byte(`{"runtime":"claude"}`)},
		{ExecutionStatus: "running", ReasonCode: TaskInputSystem, Payload: []byte(`{"quota_auto_resume":true,"runtime":"ignored"}`)},
		{ExecutionStatus: "idle", ReasonCode: QuotaStopReasonCode, Payload: []byte(`{"runtime":"Antigravity"}`)},
		{ExecutionStatus: "idle", ReasonCode: "run_succeeded", Payload: []byte(`{"runtime":"codex"}`)},
	}
	if got := LatestQuotaRuntime(facts); got != "antigravity" {
		t.Fatalf("LatestQuotaRuntime = %q, want antigravity", got)
	}
	if got := LatestQuotaRuntime([]QuotaFactRecord{{ReasonCode: QuotaStopReasonCode, Payload: []byte(`not-json`)}}); got != "" {
		t.Fatalf("LatestQuotaRuntime(invalid json) = %q, want empty", got)
	}

	if !quotaRuntimeMatchesFilter("claude", "") || !quotaRuntimeMatchesFilter("", "claude") {
		t.Fatal("empty runtime or empty filter must match")
	}
	if !quotaRuntimeMatchesFilter("Claude", "claude") {
		t.Fatal("matching runtimes must match case-insensitively")
	}
	if quotaRuntimeMatchesFilter("claude", "codex") {
		t.Fatal("mismatched runtimes must not match")
	}
}

func TestFormatQuotaEscalatedWaitReason(t *testing.T) {
	named := FormatQuotaEscalatedWaitReason("claude", MaxAutoQuotaResumes)
	if !strings.Contains(named, "6 consecutive attempts") || !strings.Contains(named, "Claude") || !strings.Contains(named, "manual intervention") {
		t.Fatalf("FormatQuotaEscalatedWaitReason(claude) = %q", named)
	}
	if utf8.RuneCountInString(named) > maxQuotaWaitReasonRunes {
		t.Fatalf("reason exceeds %d runes", maxQuotaWaitReasonRunes)
	}

	generic := FormatQuotaEscalatedWaitReason("", 0)
	if !strings.Contains(generic, "6 consecutive attempts") || !strings.Contains(generic, "manual intervention") {
		t.Fatalf("FormatQuotaEscalatedWaitReason(empty, 0) = %q", generic)
	}
}
