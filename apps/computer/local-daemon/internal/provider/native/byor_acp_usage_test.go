package native

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestBYORACPUsageParsingSizeDiscoveryAndUnavailableFallback(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	t.Run("probe_captures_usage_update_context_window", func(t *testing.T) {
		res, err := ProbeBYORACP(ctx, "gemini", byorHelperInvocation(t, map[string]string{
			"BYOR_ACP_MODE":       "usage_and_size",
			"BYOR_ACP_EXPECT_ARG": "--acp",
		}))
		if err != nil {
			t.Fatalf("ProbeBYORACP: %v", err)
		}
		if len(res.Models.Models) != 2 || res.Models.Models[0].ContextWindow != 1048576 {
			t.Fatalf("expected discovered context_window=1048576 on default model, got %+v", res.Models.Models)
		}
	})

	t.Run("turn_parses_prompt_usage_and_emits_model_response", func(t *testing.T) {
		inv := byorHelperInvocation(t, map[string]string{
			"BYOR_ACP_MODE":       "usage_and_size",
			"BYOR_ACP_EXPECT_ARG": "--acp",
		})
		byor, _ := LookupBYORSpec("gemini")
		workDir := t.TempDir()
		runCtx, runCancel := context.WithCancel(ctx)
		turn := &byorACPTurn{
			spec:     byor,
			profile:  Profile{Env: invocationEnvMap(inv.Env)},
			runSpec:  RunSpec{Dir: workDir, Model: "model-pro"},
			runCtx:   runCtx,
			cancel:   runCancel,
			events:   make(chan Event, 32),
			outcome:  make(chan Outcome, 1),
			tools:    map[string]BackgroundTool{},
			requests: newModelRequestClock(GranularityDelta),
		}
		proc, err := startBYORACPProcess(inv, byor, workDir, turn.handleFrame, nil)
		if err != nil {
			runCancel()
			t.Fatalf("startBYORACPProcess: %v", err)
		}
		turn.proc = proc
		go turn.drive("measure usage", []any{})

		var modelResp *ModelResponse
		for ev := range turn.events {
			if ev.Kind == EventModelResponse && ev.Response != nil {
				copied := *ev.Response
				modelResp = &copied
			}
		}
		outcome := <-turn.outcome
		want := TokenCount{Input: 1200, Output: 500, CacheRead: 12500, CacheWrite: 500, Reasoning: 150}
		if outcome.Status != statusCompleted {
			t.Fatalf("status=%q want completed", outcome.Status)
		}
		if outcome.Usage["model-pro"] != want || outcome.LastUsage["model-pro"] != want {
			t.Fatalf("usage=%+v last=%+v want %+v", outcome.Usage, outcome.LastUsage, want)
		}
		if modelResp == nil || modelResp.Usage != want || modelResp.Model != "model-pro" {
			t.Fatalf("modelResp=%+v want usage %+v", modelResp, want)
		}
		if got := LookupBYORContextWindow("gemini", "model-pro"); got != 1048576 {
			t.Fatalf("LookupBYORContextWindow = %d, want 1048576", got)
		}
	})

	t.Run("turn_uses_usage_update_used_when_prompt_omits_usage", func(t *testing.T) {
		inv := byorHelperInvocation(t, map[string]string{
			"BYOR_ACP_MODE":       "usage_update_only",
			"BYOR_ACP_EXPECT_ARG": "acp",
		})
		byor, _ := LookupBYORSpec("cursor")
		workDir := t.TempDir()
		runCtx, runCancel := context.WithCancel(ctx)
		turn := &byorACPTurn{
			spec:     byor,
			profile:  Profile{Env: invocationEnvMap(inv.Env)},
			runSpec:  RunSpec{Dir: workDir, Model: "model-fast"},
			runCtx:   runCtx,
			cancel:   runCancel,
			events:   make(chan Event, 32),
			outcome:  make(chan Outcome, 1),
			tools:    map[string]BackgroundTool{},
			requests: newModelRequestClock(GranularityDelta),
		}
		proc, err := startBYORACPProcess(inv, byor, workDir, turn.handleFrame, nil)
		if err != nil {
			runCancel()
			t.Fatalf("startBYORACPProcess: %v", err)
		}
		turn.proc = proc
		go turn.drive("cursor update only", []any{})
		for range turn.events {
		}
		outcome := <-turn.outcome
		want := TokenCount{Input: 8400}
		if outcome.Usage["model-fast"] != want || outcome.LastUsage["model-fast"] != want {
			t.Fatalf("usage=%+v last=%+v want %+v", outcome.Usage, outcome.LastUsage, want)
		}
	})

	t.Run("multistep_turn_uses_usage_update_for_last_usage_not_cumulative_prompt_usage", func(t *testing.T) {
		inv := byorHelperInvocation(t, map[string]string{
			"BYOR_ACP_MODE":       "multistep_usage_and_size",
			"BYOR_ACP_EXPECT_ARG": "--acp",
		})
		byor, _ := LookupBYORSpec("gemini")
		workDir := t.TempDir()
		runCtx, runCancel := context.WithCancel(ctx)
		turn := &byorACPTurn{
			spec:     byor,
			profile:  Profile{Env: invocationEnvMap(inv.Env)},
			runSpec:  RunSpec{Dir: workDir, Model: "model-pro"},
			runCtx:   runCtx,
			cancel:   runCancel,
			events:   make(chan Event, 32),
			outcome:  make(chan Outcome, 1),
			tools:    map[string]BackgroundTool{},
			requests: newModelRequestClock(GranularityDelta),
		}
		proc, err := startBYORACPProcess(inv, byor, workDir, turn.handleFrame, nil)
		if err != nil {
			runCancel()
			t.Fatalf("startBYORACPProcess: %v", err)
		}
		turn.proc = proc
		go turn.drive("multi-step task", []any{})

		var modelResp *ModelResponse
		for ev := range turn.events {
			if ev.Kind == EventModelResponse && ev.Response != nil {
				copied := *ev.Response
				modelResp = &copied
			}
		}
		outcome := <-turn.outcome
		wantTotal := TokenCount{Input: 200_000, Output: 15_000, CacheRead: 4_500_000}
		wantLast := TokenCount{Input: 180_000}
		if outcome.Usage["model-pro"] != wantTotal {
			t.Fatalf("usage=%+v want %+v", outcome.Usage, wantTotal)
		}
		if outcome.LastUsage["model-pro"] != wantLast {
			t.Fatalf("last=%+v want %+v", outcome.LastUsage, wantLast)
		}
		if modelResp == nil || modelResp.Usage != wantLast {
			t.Fatalf("modelResp=%+v want usage %+v", modelResp, wantLast)
		}
	})

	t.Run("multistep_turn_without_usage_update_omits_last_usage", func(t *testing.T) {
		inv := byorHelperInvocation(t, map[string]string{
			"BYOR_ACP_MODE":       "multistep_usage_no_update",
			"BYOR_ACP_EXPECT_ARG": "--acp",
		})
		byor, _ := LookupBYORSpec("gemini")
		workDir := t.TempDir()
		runCtx, runCancel := context.WithCancel(ctx)
		turn := &byorACPTurn{
			spec:     byor,
			profile:  Profile{Env: invocationEnvMap(inv.Env)},
			runSpec:  RunSpec{Dir: workDir, Model: "model-pro"},
			runCtx:   runCtx,
			cancel:   runCancel,
			events:   make(chan Event, 32),
			outcome:  make(chan Outcome, 1),
			tools:    map[string]BackgroundTool{},
			requests: newModelRequestClock(GranularityDelta),
		}
		proc, err := startBYORACPProcess(inv, byor, workDir, turn.handleFrame, nil)
		if err != nil {
			runCancel()
			t.Fatalf("startBYORACPProcess: %v", err)
		}
		turn.proc = proc
		go turn.drive("multi-step no update", []any{})

		for ev := range turn.events {
			if ev.Kind == EventModelResponse {
				t.Fatalf("unexpected EventModelResponse for multi-step cumulative BYOR usage without usage_update: %+v", ev)
			}
		}
		outcome := <-turn.outcome
		wantTotal := TokenCount{Input: 200_000, Output: 15_000, CacheRead: 4_500_000}
		if outcome.Usage["model-pro"] != wantTotal {
			t.Fatalf("usage=%+v want %+v", outcome.Usage, wantTotal)
		}
		if outcome.LastUsage != nil {
			t.Fatalf("expected nil LastUsage for multi-step BYOR without usage_update, got %+v", outcome.LastUsage)
		}
	})

	t.Run("silent_byor_keeps_usage_nil_and_context_window_zero", func(t *testing.T) {
		inv := byorHelperInvocation(t, map[string]string{
			"BYOR_ACP_MODE":       "no_models",
			"BYOR_ACP_EXPECT_ARG": "acp",
		})
		byor, _ := LookupBYORSpec("hermes")
		workDir := t.TempDir()
		runCtx, runCancel := context.WithCancel(ctx)
		turn := &byorACPTurn{
			spec:     byor,
			profile:  Profile{Env: invocationEnvMap(inv.Env)},
			runSpec:  RunSpec{Dir: workDir},
			runCtx:   runCtx,
			cancel:   runCancel,
			events:   make(chan Event, 32),
			outcome:  make(chan Outcome, 1),
			tools:    map[string]BackgroundTool{},
			requests: newModelRequestClock(GranularityDelta),
		}
		proc, err := startBYORACPProcess(inv, byor, workDir, turn.handleFrame, nil)
		if err != nil {
			runCancel()
			t.Fatalf("startBYORACPProcess: %v", err)
		}
		turn.proc = proc
		go turn.drive("silent hermes", []any{})
		for range turn.events {
		}
		outcome := <-turn.outcome
		if outcome.Usage != nil || outcome.LastUsage != nil {
			t.Fatalf("expected nil usage for silent BYOR runtime, got usage=%+v last=%+v", outcome.Usage, outcome.LastUsage)
		}
		if got := LookupBYORContextWindow("hermes", "hermes-default"); got != 0 {
			t.Fatalf("expected zero context window for silent BYOR runtime, got %d", got)
		}
	})

	t.Run("session_load_replay_does_not_leak_tool_calls_or_used_tokens_into_new_turn", func(t *testing.T) {
		inv := byorHelperInvocation(t, map[string]string{
			"BYOR_ACP_MODE":       "replay_before_prompt",
			"BYOR_ACP_EXPECT_ARG": "--acp",
		})
		byor, _ := LookupBYORSpec("gemini")
		workDir := t.TempDir()
		runCtx, runCancel := context.WithCancel(ctx)
		turn := &byorACPTurn{
			spec:     byor,
			profile:  Profile{Env: invocationEnvMap(inv.Env)},
			runSpec:  RunSpec{Dir: workDir, Model: "model-pro", ResumeID: "sess-byor-replayed"},
			runCtx:   runCtx,
			cancel:   runCancel,
			events:   make(chan Event, 32),
			outcome:  make(chan Outcome, 1),
			tools:    map[string]BackgroundTool{},
			requests: newModelRequestClock(GranularityDelta),
		}
		proc, err := startBYORACPProcess(inv, byor, workDir, turn.handleFrame, nil)
		if err != nil {
			runCancel()
			t.Fatalf("startBYORACPProcess: %v", err)
		}
		turn.proc = proc
		go turn.drive("single step after replay", []any{})

		for ev := range turn.events {
			if ev.Kind == EventToolCall {
				t.Fatalf("unexpected replayed EventToolCall leaked from session/load: %+v", ev)
			}
		}
		outcome := <-turn.outcome
		if strings.Contains(outcome.Output, "stale replayed text") || !strings.Contains(outcome.Output, "fresh reply") {
			t.Fatalf("output = %q, want fresh reply without replayed text", outcome.Output)
		}
		want := TokenCount{Input: 12_000, Output: 600, CacheRead: 30_000}
		if outcome.LastUsage["model-pro"] != want {
			t.Fatalf("LastUsage = %+v, want single-step %+v (replayed tool_call or used=900000 leaked)", outcome.LastUsage, want)
		}
	})

	t.Run("usage_update_used_zero_clears_stale_used_tokens", func(t *testing.T) {
		inv := byorHelperInvocation(t, map[string]string{
			"BYOR_ACP_MODE":       "usage_reset_to_zero",
			"BYOR_ACP_EXPECT_ARG": "--acp",
		})
		byor, _ := LookupBYORSpec("gemini")
		workDir := t.TempDir()
		runCtx, runCancel := context.WithCancel(ctx)
		turn := &byorACPTurn{
			spec:     byor,
			profile:  Profile{Env: invocationEnvMap(inv.Env)},
			runSpec:  RunSpec{Dir: workDir, Model: "model-pro"},
			runCtx:   runCtx,
			cancel:   runCancel,
			events:   make(chan Event, 32),
			outcome:  make(chan Outcome, 1),
			tools:    map[string]BackgroundTool{},
			requests: newModelRequestClock(GranularityDelta),
		}
		proc, err := startBYORACPProcess(inv, byor, workDir, turn.handleFrame, nil)
		if err != nil {
			runCancel()
			t.Fatalf("startBYORACPProcess: %v", err)
		}
		turn.proc = proc
		go turn.drive("reset used to zero", []any{})

		for ev := range turn.events {
			if ev.Kind == EventModelResponse {
				t.Fatalf("unexpected EventModelResponse after usage_update used=0 reset: %+v", ev)
			}
		}
		outcome := <-turn.outcome
		if outcome.LastUsage != nil {
			t.Fatalf("expected nil LastUsage after usage_update used=0 cleared stale 180000, got %+v", outcome.LastUsage)
		}
	})
}
