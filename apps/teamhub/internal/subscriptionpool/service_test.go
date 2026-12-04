package subscriptionpool

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestNormalizeRuntime(t *testing.T) {
	t.Parallel()

	for _, valid := range []string{"claude", "CODEX", " Antigravity ", "gemini", "cursor", "opencode", "hermes"} {
		got, err := NormalizeRuntime(valid)
		if err != nil {
			t.Fatalf("NormalizeRuntime(%q) error = %v", valid, err)
		}
		if got != strings.ToLower(strings.TrimSpace(valid)) {
			t.Fatalf("NormalizeRuntime(%q) = %q", valid, got)
		}
	}
	for _, invalid := range []string{"", "openai", "local", "pi", "../claude"} {
		if _, err := NormalizeRuntime(invalid); !errors.Is(err, ErrInvalid) {
			t.Fatalf("NormalizeRuntime(%q) err = %v, want ErrInvalid", invalid, err)
		}
	}
}

func TestNormalizeCreateInputValidation(t *testing.T) {
	t.Parallel()

	priority := 2
	enabled := false
	got, err := normalizeCreateInput(CreateInput{
		Runtime:   "Claude",
		Label:     "  Work Max  ",
		HomeDir:   "~/.claude-work",
		ConfigRef: "work-profile",
		Priority:  &priority,
		Enabled:   &enabled,
	})
	if err != nil {
		t.Fatalf("normalizeCreateInput valid input failed: %v", err)
	}
	if got.runtime != "claude" || got.label != "Work Max" || got.homeDir != "~/.claude-work" || got.priority != 2 || got.enabled {
		t.Fatalf("unexpected normalized create input: %+v", got)
	}

	badPriority := 0
	cases := []struct {
		name  string
		input CreateInput
	}{
		{name: "blank label", input: CreateInput{Runtime: "claude", Label: "   "}},
		{name: "multiline label", input: CreateInput{Runtime: "claude", Label: "Work\nProfile"}},
		{name: "root home_dir", input: CreateInput{Runtime: "claude", Label: "Work", HomeDir: "/"}},
		{name: "relative home_dir", input: CreateInput{Runtime: "claude", Label: "Work", HomeDir: "relative/dir"}},
		{name: "traversal home_dir", input: CreateInput{Runtime: "claude", Label: "Work", HomeDir: "/Users/test/../etc"}},
		{name: "windows root home_dir", input: CreateInput{Runtime: "claude", Label: "Work", HomeDir: `C:\`}},
		{name: "zero priority", input: CreateInput{Runtime: "claude", Label: "Work", Priority: &badPriority}},
		{name: "newline config_ref", input: CreateInput{Runtime: "claude", Label: "Work", ConfigRef: "bad\nref"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := normalizeCreateInput(tc.input); !errors.Is(err, ErrInvalid) {
				t.Fatalf("normalizeCreateInput(%+v) err = %v, want ErrInvalid", tc.input, err)
			}
		})
	}
}

func TestIsSafeAbsoluteOrHomePath(t *testing.T) {
	t.Parallel()

	good := []string{
		"/Users/alice/.claude-work",
		"~/.claude-backup",
		`C:\Users\alice\.codex-team`,
		"D:/profiles/claude",
	}
	for _, path := range good {
		if !isSafeAbsoluteOrHomePath(path) {
			t.Fatalf("isSafeAbsoluteOrHomePath(%q) = false, want true", path)
		}
	}
	bad := []string{
		"/",
		"///",
		"~/",
		"~",
		`C:\`,
		"C:/",
		"relative/path",
		"/Users/alice/../bob",
		`C:\Users\alice\..\bob`,
	}
	for _, path := range bad {
		if isSafeAbsoluteOrHomePath(path) {
			t.Fatalf("isSafeAbsoluteOrHomePath(%q) = true, want false", path)
		}
	}
}

func TestComputeSummary(t *testing.T) {
	t.Parallel()

	early := time.Date(2026, 12, 4, 19, 0, 0, 0, time.UTC)
	late := time.Date(2026, 12, 4, 21, 0, 0, 0, time.UTC)
	accounts := []Account{
		{
			ID: "a1", Status: StatusReady, Enabled: true,
			Usage: Usage{InputTokens: 100, OutputTokens: 50, CacheReadTokens: 20, Requests: 3},
		},
		{
			ID: "a2", Status: StatusRateLimited, Enabled: true, CooldownUntil: &late,
			Usage: Usage{InputTokens: 200, OutputTokens: 80, CacheReadTokens: 10, Requests: 4},
		},
		{
			ID: "a3", Status: StatusRateLimited, Enabled: true, CooldownUntil: &early,
			Usage: Usage{InputTokens: 50, OutputTokens: 25, Requests: 1},
		},
		{
			ID: "a4", Status: StatusAuthExpired, Enabled: true,
		},
		{
			ID: "a5", Status: StatusDisabled, Enabled: false,
		},
	}

	summary := ComputeSummary(accounts)
	if summary.TotalProfiles != 5 ||
		summary.ReadyProfiles != 1 ||
		summary.RateLimitedProfiles != 2 ||
		summary.AuthExpiredProfiles != 1 ||
		summary.DisabledProfiles != 1 {
		t.Fatalf("unexpected counts: %+v", summary)
	}
	if summary.EarliestResetAt == nil || !summary.EarliestResetAt.Equal(early) {
		t.Fatalf("EarliestResetAt = %v, want %v", summary.EarliestResetAt, early)
	}
	if summary.TotalInputTokens != 350 || summary.TotalOutputTokens != 155 || summary.TotalCacheReadTokens != 30 || summary.TotalRequests != 8 {
		t.Fatalf("unexpected usage totals: %+v", summary)
	}
}
