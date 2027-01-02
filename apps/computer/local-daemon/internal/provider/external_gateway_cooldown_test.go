package provider

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestExecutorDirectCodexRateLimitedCooldownBlocksImmediateRetriesAndRecovers(t *testing.T) {
	t.Parallel()
	var clockMu sync.Mutex
	now := time.Date(2027, 1, 2, 6, 6, 8, 0, time.UTC)
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))
	tracker := NewQuotaCooldownTracker(clock)
	var backendCalls atomic.Int32
	root := t.TempDir()

	// Exact Codex usage limit message from #3745 with structured FailureCode="rate_limited"
	// and empty Diagnostics (verifies structured FailureCode classification too).
	const codexLimitErr = "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Jan 8th, 2027 9:12 AM."
	wantReset := time.Date(2027, 1, 8, 9, 12, 0, 0, time.UTC)

	executor := Executor{
		QuotaCooldown: tracker,
		Logger:        logger,
		Now:           clock,
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			return fakeFailoverRuntime{
				onStart: func(_ context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
					call := backendCalls.Add(1)
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					if call == 1 {
						outcome <- native.Outcome{
							Status:      "failed",
							FailureCode: "rate_limited",
							Error:       codexLimitErr,
						}
					} else {
						outcome <- native.Outcome{
							Status: "completed",
							Output: "codex recovered",
						}
					}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	exec1, err := executor.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		Model:            "gpt-5.4",
		ExecutablePath:   "/usr/bin/fake-codex",
		WorkingDirectory: root,
		Prompt:           "first attempt",
		TaskID:           "op_codex_direct_1",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("first Start: %v", err)
	}
	res1 := <-exec1.Result
	if res1.Status != "failed" || res1.FailureCode != "rate_limited" || res1.CooldownBlocked {
		t.Fatalf("first result = %+v, want failed rate_limited cooldown_blocked=false", res1)
	}
	if res1.QuotaLimit == nil || !res1.QuotaLimit.ResetsAt.Equal(wantReset) {
		t.Fatalf("first QuotaLimit = %+v, want ResetsAt=%s", res1.QuotaLimit, wantReset)
	}
	if !strings.Contains(logBuf.String(), "runner.quota_cooldown.entered") {
		t.Fatalf("expected runner.quota_cooldown.entered log, got %q", logBuf.String())
	}

	// Immediate retry must be blocked locally without calling the backend.
	exec2, err := executor.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		Model:            "gpt-5.4",
		ExecutablePath:   "/usr/bin/fake-codex",
		WorkingDirectory: root,
		Prompt:           "second attempt",
		TaskID:           "op_codex_direct_2",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("second Start: %v", err)
	}
	res2 := <-exec2.Result
	if res2.Status != "failed" || res2.FailureCode != "rate_limited" || !res2.CooldownBlocked {
		t.Fatalf("second result = %+v, want failed rate_limited cooldown_blocked=true", res2)
	}
	if res2.QuotaLimit == nil || !res2.QuotaLimit.ResetsAt.Equal(wantReset) {
		t.Fatalf("second QuotaLimit = %+v, want ResetsAt=%s", res2.QuotaLimit, wantReset)
	}
	if got := backendCalls.Load(); got != 1 {
		t.Fatalf("backendCalls = %d during direct cooldown, want 1", got)
	}

	// Advance past the explicit reset timestamp: direct mode recovers cleanly.
	advance(wantReset.Sub(now) + time.Minute)
	exec3, err := executor.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		Model:            "gpt-5.4",
		ExecutablePath:   "/usr/bin/fake-codex",
		WorkingDirectory: root,
		Prompt:           "after reset",
		TaskID:           "op_codex_direct_3",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("third Start: %v", err)
	}
	res3 := <-exec3.Result
	if res3.Status != "completed" || res3.Output != "codex recovered" {
		t.Fatalf("third result = %+v, want completed recovery", res3)
	}
	if got := backendCalls.Load(); got != 2 {
		t.Fatalf("backendCalls = %d after recovery, want 2", got)
	}
}

func TestExecutorExternalGatewayCodexBoundedScopedCooldownAndInvalidation(t *testing.T) {
	t.Parallel()
	var clockMu sync.Mutex
	now := time.Date(2027, 1, 2, 6, 6, 8, 0, time.UTC)
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))
	tracker := NewQuotaCooldownTracker(clock)
	var backendCalls atomic.Int32
	var shouldFail atomic.Bool
	shouldFail.Store(true)
	root := t.TempDir()

	const codexLimitErr = "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Jan 8th, 2027 9:12 AM."
	wantUpstreamReset := time.Date(2027, 1, 8, 9, 12, 0, 0, time.UTC)
	wantBoundedReset := now.Add(MaxExternalGatewayQuotaBackoff)
	status429 := 429

	executor := Executor{
		QuotaCooldown: tracker,
		Logger:        logger,
		Now:           clock,
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			return fakeFailoverRuntime{
				onStart: func(_ context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
					backendCalls.Add(1)
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					if shouldFail.Load() {
						outcome <- native.Outcome{
							Status:      "failed",
							FailureCode: "rate_limited",
							Error:       codexLimitErr,
							Diagnostics: native.RuntimeFailureDiagnostics{StatusCode: &status429, Code: "usage_limit_reached"},
						}
					} else {
						outcome <- native.Outcome{
							Status: "completed",
							Output: "magpie ok",
						}
					}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	newMagpieBinding := func(opToken string, released *atomic.Int32) *ExternalGatewayBinding {
		return &ExternalGatewayBinding{
			ProviderID:       "extgw-magpie",
			CodexProviderKey: "extgw_magpie",
			OpenAIBaseURL:    "http://127.0.0.1:43210/p/" + opToken + "/v1",
			AttributionKey:   "magpie-lingerx-agent1",
			CapabilityToken:  opToken,
			Release: func() {
				if released != nil {
					released.Add(1)
				}
			},
		}
	}

	// 1. First Magpie Codex call fails with +6.1d weekly reset: preserves full
	// upstream reset on Result.QuotaLimit while entering a bounded 15m cooldown.
	var rel1 atomic.Int32
	exec1, err := executor.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		Model:            "gpt-5.4",
		ExecutablePath:   "/usr/bin/fake-codex",
		WorkingDirectory: root,
		Prompt:           "look around",
		TaskID:           "op_magpie_1",
		ExternalGateway:  newMagpieBinding("tok-1", &rel1),
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("first Start: %v", err)
	}
	res1 := <-exec1.Result
	if res1.Status != "failed" || res1.FailureCode != "rate_limited" || res1.CooldownBlocked {
		t.Fatalf("first result = %+v, want failed rate_limited cooldown_blocked=false", res1)
	}
	if res1.QuotaLimit == nil || !res1.QuotaLimit.ResetsAt.Equal(wantUpstreamReset) {
		t.Fatalf("first QuotaLimit = %+v, want full upstream ResetsAt=%s", res1.QuotaLimit, wantUpstreamReset)
	}
	if got := rel1.Load(); got != 1 {
		t.Fatalf("first ExternalGateway.Release calls = %d, want 1", got)
	}
	logs := logBuf.String()
	if !strings.Contains(logs, "runner.quota_cooldown.entered") ||
		!strings.Contains(logs, "external_gateway=true") ||
		!strings.Contains(logs, "upstream_reset_at="+wantUpstreamReset.Format(time.RFC3339)) {
		t.Fatalf("missing expected bounded cooldown log attributes in %q", logs)
	}

	// 2. Immediate retry with a fresh per-operation token/URL on the same
	// (codex, extgw-magpie, gpt-5.4) route is blocked locally with cooldown_blocked=true
	// and releases its ExternalGateway lease cleanly.
	var rel2 atomic.Int32
	exec2, err := executor.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		Model:            "gpt-5.4",
		ExecutablePath:   "/usr/bin/fake-codex",
		WorkingDirectory: root,
		Prompt:           "proactive retry",
		TaskID:           "op_magpie_2",
		ExternalGateway:  newMagpieBinding("tok-2", &rel2),
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("second Start: %v", err)
	}
	res2 := <-exec2.Result
	if res2.Status != "failed" || res2.FailureCode != "rate_limited" || !res2.CooldownBlocked {
		t.Fatalf("second result = %+v, want failed rate_limited cooldown_blocked=true", res2)
	}
	if res2.QuotaLimit == nil || !res2.QuotaLimit.ResetsAt.Equal(wantBoundedReset) {
		t.Fatalf("second QuotaLimit = %+v, want bounded ResetsAt=%s", res2.QuotaLimit, wantBoundedReset)
	}
	if got := rel2.Load(); got != 1 {
		t.Fatalf("blocked ExternalGateway.Release calls = %d, want 1", got)
	}
	if got := backendCalls.Load(); got != 1 {
		t.Fatalf("backendCalls = %d during bounded cooldown, want 1", got)
	}

	// 3. Switching model, switching provider, or switching to direct mode
	// (ExternalGateway == nil) is NOT blocked by the (codex, extgw-magpie, gpt-5.4) cooldown.
	shouldFail.Store(false)
	for _, tc := range []struct {
		name string
		spec OperationSpec
	}{
		{
			name: "different model on same gateway",
			spec: OperationSpec{
				OperationKind:    "run.start",
				Provider:         "codex",
				Model:            "gpt-5.3-codex",
				ExecutablePath:   "/usr/bin/fake-codex",
				WorkingDirectory: root,
				Prompt:           "other model",
				TaskID:           "op_other_model",
				ExternalGateway:  newMagpieBinding("tok-3", nil),
			},
		},
		{
			name: "different provider on same gateway",
			spec: OperationSpec{
				OperationKind:    "run.start",
				Provider:         "claude",
				Model:            "claude-sonnet-4-6",
				ExecutablePath:   "/usr/bin/fake-claude",
				WorkingDirectory: root,
				Prompt:           "other provider",
				TaskID:           "op_other_provider",
				ExternalGateway:  newMagpieBinding("tok-4", nil),
			},
		},
		{
			name: "direct mode without external gateway",
			spec: OperationSpec{
				OperationKind:    "run.start",
				Provider:         "codex",
				Model:            "gpt-5.4",
				ExecutablePath:   "/usr/bin/fake-codex",
				WorkingDirectory: root,
				Prompt:           "direct codex",
				TaskID:           "op_direct_mode",
			},
		},
	} {
		exec, startErr := executor.Start(context.Background(), tc.spec, func(context.Context, protocol.Event) error { return nil })
		if startErr != nil {
			t.Fatalf("%s Start: %v", tc.name, startErr)
		}
		res := <-exec.Result
		if res.Status != "completed" {
			t.Fatalf("%s result = %+v, want completed", tc.name, res)
		}
	}
	if got := backendCalls.Load(); got != 4 {
		t.Fatalf("backendCalls = %d after 3 distinct-scope runs, want 4", got)
	}

	// 4. Advance past bounded 15m cap (still > 6 days before upstream reset!):
	// probe succeeds and clears the bounded cooldown cleanly.
	advance(MaxExternalGatewayQuotaBackoff + time.Second)
	execProbe, err := executor.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		Model:            "gpt-5.4",
		ExecutablePath:   "/usr/bin/fake-codex",
		WorkingDirectory: root,
		Prompt:           "probe after bounded cap",
		TaskID:           "op_magpie_probe",
		ExternalGateway:  newMagpieBinding("tok-5", nil),
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("probe Start: %v", err)
	}
	resProbe := <-execProbe.Result
	if resProbe.Status != "completed" {
		t.Fatalf("probe result = %+v, want completed after bounded cap expiry", resProbe)
	}

	// 5. Re-enter cooldown with a shorter reset (+3m < 15m) and verify both
	// non-extension AND ClearExternalGatewayCooldowns invalidation (without
	// touching unrelated Antigravity cooldowns).
	shouldFail.Store(true)
	shortReset := clock().Add(3 * time.Minute)
	tracker.Record("antigravity:login:acct:abc123:bucket:gemini", QuotaLimitEvent{
		Runtime:  "antigravity",
		ResetsAt: clock().Add(2 * time.Hour),
	})
	scopeKey := externalGatewayQuotaCooldownScopeKey(OperationSpec{
		Provider:        "codex",
		Model:           "gpt-5.4",
		ExternalGateway: newMagpieBinding("tok-6", nil),
	})
	boundedShort := clampExternalGatewayQuotaReset(shortReset, clock())
	if !boundedShort.Equal(shortReset) {
		t.Fatalf("clampExternalGatewayQuotaReset(3m) = %s, want %s", boundedShort, shortReset)
	}
	genBeforeClear := tracker.Generation("codex")
	tracker.Record(scopeKey, QuotaLimitEvent{Runtime: "codex", ResetsAt: boundedShort, ParsedResetTime: true})
	if cleared := tracker.ClearExternalGatewayCooldowns(); cleared != 1 {
		t.Fatalf("ClearExternalGatewayCooldowns() = %d, want 1", cleared)
	}
	if _, active := tracker.Active(scopeKey); active {
		t.Fatalf("expected external gateway cooldown cleared")
	}
	if _, active := tracker.Active("antigravity:login:acct:abc123:bucket:gemini"); !active {
		t.Fatalf("ClearExternalGatewayCooldowns must not clear antigravity cooldowns")
	}
	// Stale in-flight operation from before gateway config change is fenced.
	if _, _, applied := tracker.RecordIfGeneration(scopeKey, QuotaLimitEvent{Runtime: "codex", ResetsAt: boundedShort}, "codex", genBeforeClear); applied {
		t.Fatalf("expected stale pre-clear external gateway completion to be fenced by generation")
	}
}
