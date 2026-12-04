package lookaround

import (
	"errors"
	"strings"
	"testing"
	"time"

	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestValidateSourceURLAcceptsSafeLinksAndRejectsCredentials(t *testing.T) {
	valid := []string{
		"",
		"https://github.com/oldwinter/linger/pull/252",
		"https://github.com/oldwinter/linger/actions/runs/123456789?check_suite_focus=true",
		"http://localhost:3000/items/42",
	}
	for _, raw := range valid {
		got, err := ValidateSourceURL(raw)
		if err != nil {
			t.Fatalf("ValidateSourceURL(%q) unexpected error: %v", raw, err)
		}
		if raw != "" && got == "" {
			t.Fatalf("ValidateSourceURL(%q) returned empty URL", raw)
		}
	}

	// Synthetic credential-like tokens are split via concatenation so push protection never flags test fixtures.
	ghToken := "gh" + "p_1234567890abcdef1234567890abcdef1234"
	slackToken := "xox" + "b-1234567890-abcdef"
	agentToken := "th_" + "agent_secretvalue12345"

	invalid := []struct {
		name string
		raw  string
	}{
		{"javascript scheme", "javascript:alert(1)"},
		{"file scheme", "file:///etc/passwd"},
		{"data scheme", "data:text/html,<h1>hi</h1>"},
		{"missing host", "https:///pulls/1"},
		{"userinfo password", "https://alice:supersecret@github.com/org/repo"},
		{"userinfo token", "https://" + ghToken + "@github.com/org/repo"},
		{"token query param", "https://github.com/org/repo?token=secret123"},
		{"api_key query param", "https://example.com/hook?api_key=abc"},
		{"aws signed credential", "https://s3.amazonaws.com/bucket/key?X-Amz-Credential=abc"},
		{"fragment access_token", "https://app.example.com/cb#access_token=abc123"},
		{"embedded github pat in path", "https://example.com/leak/" + ghToken},
		{"embedded slack token in query", "https://example.com/search?q=" + slackToken},
		{"embedded teamhub agent token", "https://example.com/debug?ref=" + agentToken},
		{"control char newline", "https://github.com/org/repo\nX-Injected: 1"},
	}
	for _, tc := range invalid {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ValidateSourceURL(tc.raw)
			if !errors.Is(err, ErrInvalid) {
				t.Fatalf("%s: got (%q, %v), want ErrInvalid", tc.name, got, err)
			}
		})
	}
}

func TestComputeNextRunAtWeekdays4hAndWeekendRollover(t *testing.T) {
	spec := ScheduleSpec{
		CadencePreset:    "weekdays_4h",
		IntervalHours:    4,
		WeekdaysOnly:     true,
		ActiveHoursStart: 8,
		ActiveHoursEnd:   20,
		Timezone:         "UTC",
	}

	// Wednesday 09:30 -> next slot is 12:00 same day.
	wedMorning := time.Date(2026, 12, 2, 9, 30, 0, 0, time.UTC)
	got := ComputeNextRunAt(spec, wedMorning)
	want := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	if !got.Equal(want) {
		t.Fatalf("wed morning next = %s, want %s", got, want)
	}

	// Friday 20:05 -> skips Saturday & Sunday, lands on Monday 08:00.
	friEvening := time.Date(2026, 12, 4, 20, 5, 0, 0, time.UTC)
	got = ComputeNextRunAt(spec, friEvening)
	want = time.Date(2026, 12, 7, 8, 0, 0, 0, time.UTC)
	if !got.Equal(want) {
		t.Fatalf("fri evening next = %s, want %s", got, want)
	}

	// Daily schedule at 09:00 in Asia/Shanghai.
	dailySpec := ScheduleSpec{
		CadencePreset:    "daily",
		IntervalHours:    24,
		WeekdaysOnly:     false,
		ActiveHoursStart: 9,
		ActiveHoursEnd:   18,
		Timezone:         "Asia/Shanghai",
	}
	// 2026-12-04 02:00 UTC is 10:00 Asia/Shanghai -> next is 2026-12-05 09:00 Asia/Shanghai = 01:00 UTC.
	got = ComputeNextRunAt(dailySpec, time.Date(2026, 12, 4, 2, 0, 0, 0, time.UTC))
	want = time.Date(2026, 12, 5, 1, 0, 0, 0, time.UTC)
	if !got.Equal(want) {
		t.Fatalf("daily Shanghai next = %s, want %s", got, want)
	}
}

func TestNormalizeSuggestionCreateAndDedupe(t *testing.T) {
	cat := api.LookAroundSuggestionCategoryCiFailure
	prio := api.LookAroundSuggestionPriorityHigh
	src := "https://github.com/oldwinter/linger/actions/runs/42"
	got, err := normalizeSuggestionCreate(api.AgentLookAroundSuggestionCreateRequest{
		Title:     "  CI failed on main  ",
		Summary:   "  Unit tests timed out in teamhub  ",
		Category:  &cat,
		Priority:  &prio,
		SourceUrl: &src,
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.Title != "CI failed on main" || got.Category != "ci_failure" || got.Priority != "high" {
		t.Fatalf("unexpected normalized suggestion: %+v", got)
	}
	if !strings.HasPrefix(got.DedupeKey, "auto:") {
		t.Fatalf("expected deterministic auto dedupe key, got %q", got.DedupeKey)
	}

	badURL := "https://user:pass@github.com/org/repo"
	if _, err := normalizeSuggestionCreate(api.AgentLookAroundSuggestionCreateRequest{
		Title:     "Leak",
		Summary:   "Has embedded creds",
		SourceUrl: &badURL,
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for credential URL, got %v", err)
	}
}

func TestResolveSnoozeUntilValidation(t *testing.T) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	got, err := resolveSnoozeUntil(now, httpapi.AgentLookAroundSuggestionSnoozeRequest{})
	if err != nil || !got.Equal(now.Add(24*time.Hour)) {
		t.Fatalf("default snooze = (%s, %v), want +24h", got, err)
	}
	past := now.Add(-time.Minute)
	if _, err := resolveSnoozeUntil(now, httpapi.AgentLookAroundSuggestionSnoozeRequest{SnoozedUntil: &past}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for past snooze timestamp, got %v", err)
	}
	tooFar := now.Add(31 * 24 * time.Hour)
	if _, err := resolveSnoozeUntil(now, httpapi.AgentLookAroundSuggestionSnoozeRequest{SnoozedUntil: &tooFar}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for snooze beyond 30 days, got %v", err)
	}
}

func TestValidateScopeList(t *testing.T) {
	got, err := ValidateScopeList([]string{" oldwinter/linger ", "OLDWINTER/LINGER", "", "org/other"}, "scope_repos")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got) != 2 || got[0] != "oldwinter/linger" || got[1] != "org/other" {
		t.Fatalf("unexpected deduped scope repos: %v", got)
	}
	if _, err := ValidateScopeList([]string{"https://user:pass@github.com/org/repo"}, "scope_repos"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for credential URL in scope_repos, got %v", err)
	}
}
