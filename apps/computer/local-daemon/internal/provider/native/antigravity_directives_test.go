package native

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestApplyAntigravityDirectives(t *testing.T) {
	t.Parallel()
	basePrompt := "<system-reminder>Inbox updates: 1 unread</system-reminder>\n\n<agent_profile_update>role=engineer</agent_profile_update>\n\nPrevious context: .linger/prev.md\n\nShip the feature."

	t.Run("single_goal_with_body_at_byte_0_and_trailing_note", func(t *testing.T) {
		got, goalActive, applied := applyAntigravityDirectives(basePrompt, &RuntimeDirectives{
			Runtime:    "antigravity",
			Commands:   []string{"/goal"},
			PromptBody: "  Finish all tests cleanly  ",
		})
		if !goalActive {
			t.Fatal("goalActive = false, want true")
		}
		if !reflect.DeepEqual(applied, []string{"goal"}) {
			t.Fatalf("applied = %v, want [goal]", applied)
		}
		wantPrefix := "/goal Finish all tests cleanly\n\n" + basePrompt
		if !strings.HasPrefix(got, wantPrefix) {
			t.Fatalf("finalPrompt prefix mismatch:\ngot:  %q\nwant prefix: %q", got, wantPrefix)
		}
		if got[0] != '/' {
			t.Fatalf("byte 0 = %q, want '/'", got[0])
		}
		if !strings.HasSuffix(got, "\n\n"+antigravityGoalModeNote) {
			t.Fatalf("expected trailing goal mode note, got %q", got)
		}
		if !strings.Contains(got, "--continuing") {
			t.Fatalf("goal mode note must mention --continuing: %q", got)
		}
	})

	t.Run("chained_plan_grill_me_without_goal_note", func(t *testing.T) {
		got, goalActive, applied := applyAntigravityDirectives(basePrompt, &RuntimeDirectives{
			Commands:   []string{"plan", "/Grill-Me", "plan"},
			PromptBody: "Line 1\nLine 2\n",
		})
		if goalActive {
			t.Fatal("goalActive = true, want false")
		}
		if !reflect.DeepEqual(applied, []string{"plan", "grill-me"}) {
			t.Fatalf("applied = %v, want [plan grill-me]", applied)
		}
		want := "/plan /grill-me Line 1\nLine 2\n\n" + basePrompt
		if got != want {
			t.Fatalf("finalPrompt = %q, want %q", got, want)
		}
	})

	t.Run("empty_prompt_body_formats_cleanly", func(t *testing.T) {
		got, goalActive, applied := applyAntigravityDirectives(basePrompt, &RuntimeDirectives{
			Runtime:  "ANTIGRAVITY",
			Commands: []string{"compact"},
		})
		if goalActive {
			t.Fatal("goalActive = true, want false")
		}
		if !reflect.DeepEqual(applied, []string{"compact"}) {
			t.Fatalf("applied = %v, want [compact]", applied)
		}
		want := "/compact\n\n" + basePrompt
		if got != want {
			t.Fatalf("finalPrompt = %q, want %q", got, want)
		}
	})

	t.Run("ignores_usage_and_invalid_slugs_safely", func(t *testing.T) {
		got, goalActive, applied := applyAntigravityDirectives(basePrompt, &RuntimeDirectives{
			Runtime:  "antigravity",
			Commands: []string{"/usage", "USAGE", "//goal", "bad cmd", "-dash", "plan"},
		})
		if goalActive {
			t.Fatal("goalActive = true, want false")
		}
		if !reflect.DeepEqual(applied, []string{"plan"}) {
			t.Fatalf("applied = %v, want [plan]", applied)
		}
		if !strings.HasPrefix(got, "/plan\n\n"+basePrompt) {
			t.Fatalf("unexpected finalPrompt: %q", got)
		}

		// When only usage / invalid commands are passed, prompt is untouched.
		unchanged, goalActive2, applied2 := applyAntigravityDirectives(basePrompt, &RuntimeDirectives{
			Runtime:  "antigravity",
			Commands: []string{"/usage", "bad slug!"},
		})
		if unchanged != basePrompt || goalActive2 || len(applied2) != 0 {
			t.Fatalf("expected prompt unchanged, got prompt=%q goalActive=%v applied=%v", unchanged, goalActive2, applied2)
		}
	})

	t.Run("ignores_non_antigravity_runtime_and_nil", func(t *testing.T) {
		for _, dir := range []*RuntimeDirectives{
			nil,
			{Runtime: "claude", Commands: []string{"goal"}},
			{Runtime: "codex", Commands: []string{"plan"}},
			{Runtime: "antigravity", Commands: nil},
		} {
			got, goalActive, applied := applyAntigravityDirectives(basePrompt, dir)
			if got != basePrompt || goalActive || len(applied) != 0 {
				t.Fatalf("dir=%+v: got (%q, %v, %v), want unchanged", dir, got, goalActive, applied)
			}
		}
	})

	t.Run("blocks_prompt_body_slash_command_smuggling_while_preserving_paths", func(t *testing.T) {
		cases := []struct {
			name           string
			body           string
			wantPrefix     string
			wantGoalActive bool
		}{
			{
				name:       "smuggled_usage_only",
				body:       "/usage",
				wantPrefix: "/plan\n\n" + basePrompt,
			},
			{
				name:       "smuggled_uppercase_usage_with_prose",
				body:       "  /USAGE check quota",
				wantPrefix: "/plan check quota\n\n" + basePrompt,
			},
			{
				name:       "smuggled_untracked_goal",
				body:       "/goal finish everything",
				wantPrefix: "/plan finish everything\n\n" + basePrompt,
			},
			{
				name:       "leading_newline_and_chained_smuggling",
				body:       "\n\t/usage\n/goal /plan real prompt",
				wantPrefix: "/plan real prompt\n\n" + basePrompt,
			},
			{
				name:       "preserves_unix_path_etc_hosts",
				body:       "/etc/hosts inspect DNS entries",
				wantPrefix: "/plan /etc/hosts inspect DNS entries\n\n" + basePrompt,
			},
			{
				name:       "preserves_absolute_file_path",
				body:       "/Users/alice/project/main.go fix bug",
				wantPrefix: "/plan /Users/alice/project/main.go fix bug\n\n" + basePrompt,
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				got, goalActive, applied := applyAntigravityDirectives(basePrompt, &RuntimeDirectives{
					Runtime:    "antigravity",
					Commands:   []string{"plan"},
					PromptBody: tc.body,
				})
				if goalActive != tc.wantGoalActive {
					t.Fatalf("goalActive = %v, want %v", goalActive, tc.wantGoalActive)
				}
				if !reflect.DeepEqual(applied, []string{"plan"}) {
					t.Fatalf("applied = %v, want [plan]", applied)
				}
				if got != tc.wantPrefix {
					t.Fatalf("finalPrompt = %q, want %q", got, tc.wantPrefix)
				}
			})
		}
	})

	t.Run("enforces_directive_count_cap_name_length_and_whitespace_only_prompt", func(t *testing.T) {
		many := make([]string, 0, MaxAntigravityDirectiveCommands+10)
		many = append(many, strings.Repeat("x", MaxACPCommandNameLen+1))
		for i := range MaxAntigravityDirectiveCommands + 10 {
			many = append(many, fmt.Sprintf("cmd-%d", i))
		}
		got, goalActive, applied := applyAntigravityDirectives("   \n\t  ", &RuntimeDirectives{
			Runtime:  "antigravity",
			Commands: many,
		})
		if goalActive {
			t.Fatal("goalActive = true, want false")
		}
		if len(applied) != MaxAntigravityDirectiveCommands {
			t.Fatalf("len(applied) = %d, want MaxAntigravityDirectiveCommands (%d)", len(applied), MaxAntigravityDirectiveCommands)
		}
		if applied[0] != "cmd-0" {
			t.Fatalf("applied[0] = %q, want cmd-0 (over-long slug must be dropped)", applied[0])
		}
		if strings.Contains(got, "\n\n") {
			t.Fatalf("whitespace-only prompt must not append blank lines: %q", got)
		}
	})
}

func TestAntigravityStopHookActiveCoordination(t *testing.T) {
	t.Parallel()
	t.Run("goal_active_ignores_execution_num_and_continuation_until_blocked_once", func(t *testing.T) {
		req := AntigravityHookRequest{ExecutionNum: 3, ContinuationActive: false}
		if antigravityStopHookActive(req, true, false) {
			t.Fatal("goalActive=true alreadyBlocked=false must yield stopHookActive=false even with ExecutionNum>0")
		}
		reqCont := AntigravityHookRequest{ExecutionNum: 5, ContinuationActive: true}
		if antigravityStopHookActive(reqCont, true, false) {
			t.Fatal("goalActive=true alreadyBlocked=false must yield stopHookActive=false even with ContinuationActive=true")
		}
		if !antigravityStopHookActive(req, true, true) {
			t.Fatal("goalActive=true alreadyBlocked=true must yield stopHookActive=true")
		}
	})

	t.Run("non_goal_retains_legacy_behavior", func(t *testing.T) {
		if antigravityStopHookActive(AntigravityHookRequest{ExecutionNum: 0, ContinuationActive: false}, false, false) {
			t.Fatal("first non-goal Stop must have stopHookActive=false")
		}
		if !antigravityStopHookActive(AntigravityHookRequest{ExecutionNum: 1, ContinuationActive: false}, false, false) {
			t.Fatal("non-goal Stop with ExecutionNum>0 must have stopHookActive=true")
		}
		if !antigravityStopHookActive(AntigravityHookRequest{ExecutionNum: 0, ContinuationActive: true}, false, false) {
			t.Fatal("non-goal Stop with ContinuationActive=true must have stopHookActive=true")
		}
		if !antigravityStopHookActive(AntigravityHookRequest{ExecutionNum: 0, ContinuationActive: false}, false, true) {
			t.Fatal("non-goal Stop with alreadyBlocked=true must have stopHookActive=true")
		}
	})

	t.Run("goal_mode_hard_max_1_block_invariant_on_turn", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var calls []StopHookRequest
		turn := newAntigravityTurn(ctx, cancel, Profile{}, RunSpec{
			Dir: t.TempDir(),
			StopHook: func(_ context.Context, req StopHookRequest) StopHookDecision {
				calls = append(calls, req)
				// Deliberately attempt to block every time to prove the hard
				// max-1-block invariant cannot be bypassed in Goal Mode.
				return StopHookDecision{Action: "block", Reason: "Send the final Room summary."}
			},
		}, &acpProcess{}, false, false, releaseFence{}, nil)
		turn.mu.Lock()
		turn.goalActive = true
		turn.mu.Unlock()

		fullyIdle := true
		resp1 := turn.onHook(t.Context(), AntigravityHookRequest{
			HookEventName:     "Stop",
			ConversationID:    "sess-goal",
			ExecutionNum:      3,
			TerminationReason: "NO_TOOL_CALL",
			FullyIdle:         &fullyIdle,
		})
		if resp1.Decision != "continue" || resp1.Reason != "Send the final Room summary." {
			t.Fatalf("first Goal Stop resp = %+v, want Decision=continue", resp1)
		}

		resp2 := turn.onHook(t.Context(), AntigravityHookRequest{
			HookEventName:     "Stop",
			ConversationID:    "sess-goal",
			ExecutionNum:      4,
			TerminationReason: "NO_TOOL_CALL",
			FullyIdle:         &fullyIdle,
		})
		if resp2.Decision != "" {
			t.Fatalf("second Goal Stop resp = %+v, want empty decision (hard max-1-block)", resp2)
		}

		if len(calls) != 2 {
			t.Fatalf("calls = %+v, want 2", calls)
		}
		if calls[0].StopHookActive {
			t.Fatalf("calls[0].StopHookActive = true, want false")
		}
		if !calls[1].StopHookActive {
			t.Fatalf("calls[1].StopHookActive = false, want true")
		}
	})
}

func TestAntigravityGoalDirectiveEndToEndHoistingAndStopHook(t *testing.T) {
	h := newAgyHarness(t, "goal-stop-hook", nil)
	var calls []StopHookRequest
	originalPrompt := "<system-reminder>Inbox updates</system-reminder>\n\nImplement X and verify."
	run, err := h.runtime.Start(t.Context(), originalPrompt, RunSpec{
		Dir: h.dir,
		RuntimeDirectives: &RuntimeDirectives{
			Runtime:    "antigravity",
			Commands:   []string{"/goal"},
			PromptBody: "Implement X and run all tests",
		},
		StopHook: func(_ context.Context, req StopHookRequest) StopHookDecision {
			calls = append(calls, req)
			if !req.StopHookActive {
				return StopHookDecision{Action: "block", Reason: "Send the final Room summary."}
			}
			return StopHookDecision{Action: "allow"}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, outcome := drainAgy(t, run)
	if outcome.Status != statusCompleted {
		t.Fatalf("outcome = %+v, want completed", outcome)
	}
	if outcome.Output != "FinalGoalReply:Send the final Room summary." {
		t.Fatalf("output = %q, want FinalGoalReply:Send the final Room summary.", outcome.Output)
	}
	if len(calls) != 2 || calls[0].StopHookActive || !calls[1].StopHookActive {
		t.Fatalf("stop hook calls = %+v, want [active=false, active=true]", calls)
	}

	// Verify the exact ACP session/prompt text started at byte 0 with /goal.
	prompts := h.requests(t)["session/prompt"]
	if len(prompts) != 1 {
		t.Fatalf("session/prompt count = %d, want 1", len(prompts))
	}
	encodedPrompt, err := json.Marshal(prompts[0])
	if err != nil {
		t.Fatalf("marshal recorded session/prompt: %v", err)
	}
	var params struct {
		Params struct {
			Prompt []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"prompt"`
		} `json:"params"`
	}
	if err := json.Unmarshal(encodedPrompt, &params); err != nil {
		t.Fatalf("unmarshal session/prompt params: %v", err)
	}
	if len(params.Params.Prompt) != 1 {
		t.Fatalf("prompt blocks = %+v, want 1", params.Params.Prompt)
	}
	sent := params.Params.Prompt[0].Text
	if !strings.HasPrefix(sent, "/goal Implement X and run all tests\n\n"+originalPrompt) {
		t.Fatalf("sent prompt did not hoist /goal at byte 0: %q", sent)
	}
	if !strings.HasSuffix(sent, "\n\n"+antigravityGoalModeNote) {
		t.Fatalf("sent prompt missing goal mode note: %q", sent)
	}
}

func TestAntigravityZeroTokenGuardAndAvailableCommandsUpdate(t *testing.T) {
	t.Parallel()
	t.Run("available_commands_update_updates_turn_without_setting_saw_activity", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		turn := newAntigravityTurn(ctx, cancel, Profile{}, RunSpec{Dir: t.TempDir()}, &acpProcess{}, false, false, releaseFence{}, nil)
		turn.mu.Lock()
		turn.sessionID = "sess-cmd"
		turn.prompting = true
		turn.mu.Unlock()

		params := json.RawMessage(`{
			"sessionId": "sess-cmd",
			"update": {
				"sessionUpdate": "available_commands_update",
				"availableCommands": [
					{"name": "goal", "description": "Run until done"},
					{"name": "/plan", "description": "Plan first"}
				]
			}
		}`)
		turn.update(params, time.Now())

		turn.mu.Lock()
		sawActivity := turn.sawActivity
		cmds := CloneRuntimeCommands(turn.availableCommands)
		turn.mu.Unlock()
		if sawActivity {
			t.Fatal("available_commands_update must not set sawActivity=true")
		}
		want := []RuntimeCommand{
			{Name: "goal", Description: "Run until done"},
			{Name: "plan", Description: "Plan first"},
		}
		if !reflect.DeepEqual(cmds, want) {
			t.Fatalf("turn.availableCommands = %#v, want %#v", cmds, want)
		}
	})

	t.Run("directive_zero_token_clean_end_turn_completes", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "directive-zero-token", nil)
		run, err := h.runtime.Start(t.Context(), "compact now", RunSpec{
			Dir: h.dir,
			RuntimeDirectives: &RuntimeDirectives{
				Runtime:  "antigravity",
				Commands: []string{"compact"},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted || outcome.Output != "Conversation compacted." {
			t.Fatalf("outcome = %+v, want completed with directive output", outcome)
		}
	})

	t.Run("non_directive_zero_token_still_fails_even_after_available_commands_update", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "directive-zero-token", nil)
		run, err := h.runtime.Start(t.Context(), "ordinary prompt", RunSpec{Dir: h.dir})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.Output != "" {
			t.Fatalf("outcome = %+v, want failed without directives", outcome)
		}
	})

	t.Run("directive_inline_error_still_fails", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "inline-error", nil)
		run, err := h.runtime.Start(t.Context(), "compact now", RunSpec{
			Dir: h.dir,
			RuntimeDirectives: &RuntimeDirectives{
				Runtime:  "antigravity",
				Commands: []string{"compact"},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.Output != "" ||
			!strings.Contains(outcome.Error, "FAILED_PRECONDITION") {
			t.Fatalf("directive inline-error outcome = %+v, want failed with FAILED_PRECONDITION", outcome)
		}
	})

	t.Run("directive_empty_end_turn_still_fails", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "empty-end-turn", nil)
		run, err := h.runtime.Start(t.Context(), "compact now", RunSpec{
			Dir: h.dir,
			RuntimeDirectives: &RuntimeDirectives{
				Runtime:  "antigravity",
				Commands: []string{"compact"},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.Error != "Antigravity ended the turn without a model response" {
			t.Fatalf("directive empty-end-turn outcome = %+v, want failed without model response", outcome)
		}
	})

	t.Run("helper_guard_rejects_acp_log_error_and_max_tokens", func(t *testing.T) {
		if allowDirectiveZeroTokenCompletion([]string{"compact"}, "max_tokens", "ok", "ok", "") {
			t.Fatal("max_tokens must not pass zero-token directive guard")
		}
		if allowDirectiveZeroTokenCompletion([]string{"compact"}, "end_turn", "ok", "ok", "agent executor error: HTTP 429") {
			t.Fatal("acpLogErr must not pass zero-token directive guard")
		}
		if !allowDirectiveZeroTokenCompletion([]string{"compact"}, "end_turn", "Conversation compacted.", "Conversation compacted.", "") {
			t.Fatal("clean directive end_turn with non-empty text should pass guard")
		}
	})
}
