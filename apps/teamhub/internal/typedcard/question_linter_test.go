package typedcard

import (
	"slices"
	"strings"
	"testing"
)

func tipRules(tips []AskLintTip) []string {
	rules := make([]string, 0, len(tips))
	for _, tip := range tips {
		rules = append(rules, tip.Rule)
	}
	return rules
}

func TestLintQuestionDecisionRules(t *testing.T) {
	t.Parallel()

	t.Run("clean crisp question returns zero tips", func(t *testing.T) {
		tips := LintQuestionDecision(
			"Should we roll out to canary first?",
			"Staging checks passed with zero regressions.",
			[]string{"Canary first", "Full rollout"},
		)
		if len(tips) != 0 {
			t.Fatalf("expected zero tips, got %+v", tips)
		}
	})

	t.Run("accepts CJK and Arabic question marks", func(t *testing.T) {
		for _, prompt := range []string{
			"Deploy to staging now？",
			"Ready to ship؟",
			`Should we proceed?`,
		} {
			tips := LintQuestionDecision(prompt, "", []string{"Yes", "No"})
			if slices.Contains(tipRules(tips), AskLintRuleNoQuestion) {
				t.Fatalf("prompt %q unexpectedly triggered no_question: %+v", prompt, tips)
			}
		}
	})

	t.Run("flags prose_choices patterns", func(t *testing.T) {
		cases := []struct {
			prompt  string
			context string
		}{
			{"Which deployment path? Reply A/B", ""},
			{"Choose one: Options: (a) Canary (b) Full?", ""},
			{"Deploy canary (recommended)?", ""},
			{"Ready to deploy?", "Pick with (a) canary or (b) full rollout"},
		}
		for _, tc := range cases {
			tips := LintQuestionDecision(tc.prompt, tc.context, []string{"Canary", "Full"})
			if !slices.Contains(tipRules(tips), AskLintRuleProseChoices) {
				t.Fatalf("expected prose_choices for (%q, %q), got %+v", tc.prompt, tc.context, tips)
			}
		}
	})

	t.Run("flags no_question when prompt lacks question mark", func(t *testing.T) {
		tips := LintQuestionDecision("Confirm staging deployment.", "", []string{"Yes", "Hold"})
		if !slices.Contains(tipRules(tips), AskLintRuleNoQuestion) {
			t.Fatalf("expected no_question tip, got %+v", tips)
		}
	})

	t.Run("flags long_question above 140 runes", func(t *testing.T) {
		longPrompt := strings.Repeat("a", 140) + "?"
		tips := LintQuestionDecision(longPrompt, "", []string{"Yes", "No"})
		if !slices.Contains(tipRules(tips), AskLintRuleLongQuestion) {
			t.Fatalf("expected long_question for 141-rune prompt, got %+v", tips)
		}

		exactPrompt := strings.Repeat("a", 139) + "?"
		okTips := LintQuestionDecision(exactPrompt, "", []string{"Yes", "No"})
		if slices.Contains(tipRules(okTips), AskLintRuleLongQuestion) {
			t.Fatalf("140-rune prompt should not trigger long_question: %+v", okTips)
		}
	})

	t.Run("flags long_context above 300 runes or 5 lines", func(t *testing.T) {
		overChars := strings.Repeat("b", 301)
		tipsChars := LintQuestionDecision("Proceed?", overChars, []string{"Yes", "No"})
		if !slices.Contains(tipRules(tipsChars), AskLintRuleLongContext) {
			t.Fatalf("expected long_context for 301-rune context, got %+v", tipsChars)
		}

		overLines := "line 1\nline 2\nline 3\nline 4\nline 5\nline 6"
		tipsLines := LintQuestionDecision("Proceed?", overLines, []string{"Yes", "No"})
		if !slices.Contains(tipRules(tipsLines), AskLintRuleLongContext) {
			t.Fatalf("expected long_context for 6-line context, got %+v", tipsLines)
		}

		fiveLines := "line 1\nline 2\nline 3\nline 4\nline 5"
		okTips := LintQuestionDecision("Proceed?", fiveLines, []string{"Yes", "No"})
		if slices.Contains(tipRules(okTips), AskLintRuleLongContext) {
			t.Fatalf("5-line context should not trigger long_context: %+v", okTips)
		}
	})

	t.Run("flags jargon hashes, UUIDs, and internal IDs", func(t *testing.T) {
		cases := []string{
			"Deploy commit 49d84e9a9c12f3?",
			"Retry run 550e8400-e29b-41d4-a716-446655440000?",
			"Cancel task_75f55eb9129a?",
			"Inspect ctx_7ccd440aa5cb now?",
			"Resend msg_abc123?",
			"Pause run_9981?",
			"Resume wf_nightly_1?",
		}
		for _, prompt := range cases {
			tips := LintQuestionDecision(prompt, "", []string{"Yes", "No"})
			if !slices.Contains(tipRules(tips), AskLintRuleJargon) {
				t.Fatalf("expected jargon tip for %q, got %+v", prompt, tips)
			}
		}
	})

	t.Run("strips fenced code blocks, markdown link targets, and URLs before linting", func(t *testing.T) {
		prompt := "Merge [release PR](https://github.com/org/repo/commit/49d84e9a9c12deadbeef)?"
		context := "Details at https://example.com/run/550e8400-e29b-41d4-a716-446655440000\n```sh\ngit checkout 49d84e9a9c12deadbeef\necho task_12345678\n# Reply A/B\n```"
		tips := LintQuestionDecision(prompt, context, []string{"Merge", "Hold"})
		if len(tips) != 0 {
			t.Fatalf("expected noise-stripped text to pass cleanly, got %+v", tips)
		}
	})

	t.Run("LintQuestionCard deduplicates tips across multiple questions", func(t *testing.T) {
		tips := LintQuestionCard("Deploy decision", []DecisionQuestion{
			{ID: "q1", Prompt: "Ship task_9999 without waiting", Input: "radio", Options: []DecisionQuestionOption{{ID: "o1", Label: "Yes"}}},
			{ID: "q2", Prompt: "Also cancel ctx_8888 right now", Input: "radio", Options: []DecisionQuestionOption{{ID: "o1", Label: "Yes"}}},
		})
		rules := tipRules(tips)
		if len(rules) != 2 || !slices.Contains(rules, AskLintRuleNoQuestion) || !slices.Contains(rules, AskLintRuleJargon) {
			t.Fatalf("expected deduplicated [no_question, jargon], got %+v", tips)
		}
	})
}
