package reminder

import (
	"errors"
	"strings"
	"testing"
)

func TestRoutinePrecheckPolicyOnCreateAndUpdate(t *testing.T) {
	t.Parallel()
	svc := New(nil)
	minutes := 10
	check := func(cmd string, wantErr bool) {
		t.Helper()
		ptr := &cmd
		_, createErr := svc.normalizeCreateInput(CreateInput{Name: "Check", Instruction: "Summarize", PrecheckCommand: &cmd, Cadence: Cadence{Kind: "every_n_minutes", IntervalMinutes: &minutes, Timezone: "UTC"}})
		_, updateErr := svc.normalizeUpdateInput(UpdateInput{PrecheckCommand: &ptr})
		for _, err := range []error{createErr, updateErr} {
			if wantErr && !errors.Is(err, ErrPrecheckInvalid) || !wantErr && err != nil {
				t.Errorf("%q unexpected validation: %v", cmd, err)
			}
		}
	}
	for _, cmd := range []string{
		"gh pr list --repo oldwinter/linger --json number --jq 'if length > 0 then length else halt_error(1) end'",
		"gh pr list --jq '.[] | .number'", "git status --porcelain && test -f README.md", "false || true", "ls 2>/dev/null", "git diff --quiet 2>&1", "[ ! -f marker ]", "teamhub automation list",
	} {
		check(cmd, false)
	}
	for _, cmd := range []string{`gh pr list --jq "length"`, "git status | jq .", "ls > out", "ls $(pwd)", "git status \n", "ls *", "ls file[0]", "ls $HOME", "ls \\foo", "ls \u201cfoo\u201d", "git push", "gh pr merge 42", "gh issue edit", "teamhub automation create", "echo ok", "test '$(pwd)'", "test 'bad", "true &&", "ls &", "git log 2>&1 foo", strings.Repeat("true;", 16) + "true"} {
		check(cmd, true)
	}
	enabled := false
	if _, err := svc.normalizeUpdateInput(UpdateInput{Enabled: &enabled}); err != nil {
		t.Fatalf("metadata-only update: %v", err)
	}
}

func TestRoutineRejectsRedactedEventRuleFields(t *testing.T) {
	t.Parallel()
	for _, rule := range []EventRule{
		{WebhookID: "[redacted]"}, {Subject: "token=[redacted]"}, {Contains: "prefix[redacted]suffix"},
		{In: []string{"[redacted]"}}, {From: []string{"[redacted]"}}, {Except: []string{"[redacted]"}},
		{Label: "[redacted]"}, {Project: "[redacted]"}, {On: "[redacted]"},
	} {
		rule.Source = "webhook"
		rule.Event = "call"
		if _, err := NormalizeEventRules([]EventRule{rule}); !errors.Is(err, ErrEventRuleInvalid) {
			t.Errorf("accepted redacted rule %+v: %v", rule, err)
		}
	}
}
