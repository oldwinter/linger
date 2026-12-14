package provider

import (
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestClassifyQuotaLimitFormatsAndFallback(t *testing.T) {
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)
	intPtr := func(v int) *int { return &v }

	tests := []struct {
		name            string
		runtime         string
		profileID       string
		rawMessage      string
		diagnostics     native.RuntimeFailureDiagnostics
		wantMatch       bool
		wantParsed      bool
		wantResetsAt    time.Time
		wantWaitContain string
	}{
		{
			name:         "claude 5-hour limit with clock time UTC",
			runtime:      "claude",
			profileID:    "subacct_1",
			rawMessage:   "You've hit your 5-hour limit · resets at 5pm UTC",
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: time.Date(2026, 12, 4, 17, 0, 0, 0, time.UTC),
		},
		{
			name:         "claude limit with past clock time rolls to next day",
			runtime:      "claude",
			rawMessage:   "Claude AI usage limit reached. Your limit will reset at 9am UTC",
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC),
		},
		{
			name:         "claude limit with month day and IANA timezone",
			runtime:      "claude",
			rawMessage:   "Weekly limit reached. Resets Dec 5 at 2:30pm (America/Los_Angeles)",
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: time.Date(2026, 12, 5, 22, 30, 0, 0, time.UTC),
		},
		{
			name:         "claude relative duration hours and minutes",
			runtime:      "claude",
			rawMessage:   "Usage limit reached, resets in 2h 15m",
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: time.Date(2026, 12, 4, 17, 15, 0, 0, time.UTC),
		},
		{
			name:         "codex structured usageLimitExceeded with ISO-8601 UTC",
			runtime:      "codex",
			profileID:    "subacct_2",
			rawMessage:   "Codex usage resets at 2026-12-04T20:00:00Z",
			diagnostics:  native.RuntimeFailureDiagnostics{Code: "usageLimitExceeded"},
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: time.Date(2026, 12, 4, 20, 0, 0, 0, time.UTC),
		},
		{
			name:         "codex ISO-8601 with positive timezone offset",
			runtime:      "codex",
			rawMessage:   "Rate limit exceeded; retry after 2026-12-05T02:00:00+08:00",
			diagnostics:  native.RuntimeFailureDiagnostics{StatusCode: intPtr(429)},
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: time.Date(2026, 12, 4, 18, 0, 0, 0, time.UTC),
		},
		{
			name:         "http 429 retry-after numeric seconds",
			runtime:      "codex",
			rawMessage:   "HTTP 429 Too Many Requests; Retry-After: 1800",
			diagnostics:  native.RuntimeFailureDiagnostics{StatusCode: intPtr(429)},
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: time.Date(2026, 12, 4, 15, 30, 0, 0, time.UTC),
		},
		{
			name:         "http 429 retry-after HTTP date",
			runtime:      "gemini",
			rawMessage:   "Status 429: RESOURCE_EXHAUSTED (Retry-After: Fri, 04 Dec 2026 19:45:00 GMT)",
			diagnostics:  native.RuntimeFailureDiagnostics{StatusCode: intPtr(429)},
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: time.Date(2026, 12, 4, 19, 45, 0, 0, time.UTC),
		},
		{
			name:         "gemini resource exhausted relative minutes",
			runtime:      "gemini",
			rawMessage:   "RESOURCE_EXHAUSTED: Quota exceeded for model; try again in 45 minutes",
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: time.Date(2026, 12, 4, 15, 45, 0, 0, time.UTC),
		},
		{
			name:         "cursor fast requests limit with unix epoch",
			runtime:      "cursor",
			rawMessage:   `{"error":"fast requests limit","resets_at":1796414400}`,
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: time.Unix(1796414400, 0).UTC(),
		},
		{
			name:         "opencode ACP error with resets_in_seconds",
			runtime:      "opencode",
			rawMessage:   `ACP prompt failed: rate_limit_exceeded ("resets_in_seconds": 3600)`,
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: time.Date(2026, 12, 4, 16, 0, 0, 0, time.UTC),
		},
		{
			name:         "hermes quota limit with PST clock time",
			runtime:      "hermes",
			rawMessage:   "Monthly limit reached. Try again at 10:30 AM PST",
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: time.Date(2026, 12, 4, 18, 30, 0, 0, time.UTC),
		},
		{
			name:         "unparseable quota error uses conservative 30m default backoff",
			runtime:      "claude",
			rawMessage:   "Usage limit reached on your subscription plan. Please wait.",
			wantMatch:    true,
			wantParsed:   false,
			wantResetsAt: now.Add(DefaultQuotaBackoff),
		},
		{
			name:         "far-future reset timestamp is clamped to MaxQuotaBackoff",
			runtime:      "codex",
			rawMessage:   "Quota exceeded; resets at 2027-06-01T00:00:00Z",
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: now.Add(MaxQuotaBackoff),
		},
		{
			name:         "already-passed reset timestamp is clamped to MinQuotaBackoff",
			runtime:      "codex",
			rawMessage:   "Quota exceeded; resets at 2026-12-04T14:55:00Z",
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: now.Add(MinQuotaBackoff),
		},
		{
			name:        "zero false positive on Go syntax error mentioning line 429",
			runtime:     "claude",
			rawMessage:  "compiler error at main.go line 429: expected ';', found 'EOF'",
			diagnostics: native.RuntimeFailureDiagnostics{ExitCode: intPtr(1)},
			wantMatch:   false,
		},
		{
			name:        "zero false positive on TypeScript build error mentioning limit variable",
			runtime:     "codex",
			rawMessage:  "TS2322: Type 'string' is not assignable to type 'number' in const limit = 429",
			diagnostics: native.RuntimeFailureDiagnostics{ExitCode: intPtr(2)},
			wantMatch:   false,
		},
		{
			name:        "zero false positive on generic network error",
			runtime:     "claude",
			rawMessage:  "dial tcp 127.0.0.1:443: connect: connection refused",
			diagnostics: native.RuntimeFailureDiagnostics{Code: "httpConnectionFailed"},
			wantMatch:   false,
		},
		{
			name:        "zero false positive on normal test failure",
			runtime:     "gemini",
			rawMessage:  "FAIL TestParser (0.04s): expected 429 tokens, got 428",
			diagnostics: native.RuntimeFailureDiagnostics{ExitCode: intPtr(1)},
			wantMatch:   false,
		},
		{
			name:         "antigravity individual quota reached with compact hms duration",
			runtime:      "antigravity",
			rawMessage:   "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 122h48m56s.",
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: now.Add(122*time.Hour + 48*time.Minute + 56*time.Second),
		},
		{
			name:         "compact day-hour-minute-second quota duration",
			runtime:      "antigravity",
			rawMessage:   "Quota exhausted. Resets in 1d2h3m4s",
			wantMatch:    true,
			wantParsed:   true,
			wantResetsAt: now.Add(24*time.Hour + 2*time.Hour + 3*time.Minute + 4*time.Second),
		},
		{
			name:         "quota message with non-unit months falls back to default backoff",
			runtime:      "antigravity",
			rawMessage:   "Monthly quota reached. Resets in 5 months.",
			wantMatch:    true,
			wantParsed:   false,
			wantResetsAt: now.Add(DefaultQuotaBackoff),
		},
		{
			name:        "zero false positive on 503 server error",
			runtime:     "codex",
			rawMessage:  "HTTP 503 Service Unavailable",
			diagnostics: native.RuntimeFailureDiagnostics{StatusCode: intPtr(503)},
			wantMatch:   false,
		},
		{
			name:        "zero false positive on antigravity transient empty catalog error",
			runtime:     "antigravity",
			rawMessage:  native.FormatAntigravityModelCatalogUnavailable("gemini-4-neon"),
			diagnostics: native.RuntimeFailureDiagnostics{Code: "model_service_error"},
			wantMatch:   false,
		},
		{
			name:        "zero false positive on antigravity transient model selection error",
			runtime:     "antigravity",
			rawMessage:  native.FormatAntigravityModelSelectionUnavailable("gemini-4-neon"),
			diagnostics: native.RuntimeFailureDiagnostics{Code: "model_service_error"},
			wantMatch:   false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			event, matched := ClassifyQuotaLimit(tc.runtime, tc.profileID, tc.rawMessage, tc.diagnostics, now)
			if matched != tc.wantMatch {
				t.Fatalf("ClassifyQuotaLimit matched = %v, want %v (event=%+v)", matched, tc.wantMatch, event)
			}
			if !tc.wantMatch {
				return
			}
			if event.ParsedResetTime != tc.wantParsed {
				t.Fatalf("ParsedResetTime = %v, want %v (event=%+v)", event.ParsedResetTime, tc.wantParsed, event)
			}
			if !event.ResetsAt.Equal(tc.wantResetsAt) {
				t.Fatalf("ResetsAt = %s, want %s", event.ResetsAt.Format(time.RFC3339), tc.wantResetsAt.Format(time.RFC3339))
			}
			if event.Runtime != tc.runtime {
				t.Fatalf("Runtime = %q, want %q", event.Runtime, tc.runtime)
			}
			if event.ProfileID != tc.profileID {
				t.Fatalf("ProfileID = %q, want %q", event.ProfileID, tc.profileID)
			}
		})
	}
}

func TestClassifyQuotaLimitRedactsSensitiveTextAndPaths(t *testing.T) {
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)
	syntheticSecret := "sk-ant-" + "api03-" + "syntheticFixtureSecretValue1234567890"
	raw := "Usage limit reached for /Users/alice/.claude/config with Bearer " + syntheticSecret + "; resets in 1h"
	event, ok := ClassifyQuotaLimit("claude", "subacct_test", raw, native.RuntimeFailureDiagnostics{}, now)
	if !ok {
		t.Fatalf("expected quota limit classification")
	}
	if strings.Contains(event.RawMessage, syntheticSecret) {
		t.Fatalf("synthetic token leaked into QuotaLimitEvent.RawMessage: %q", event.RawMessage)
	}
	if strings.Contains(event.RawMessage, "/Users/alice/") {
		t.Fatalf("home path leaked into QuotaLimitEvent.RawMessage: %q", event.RawMessage)
	}
}

func TestFormatQuotaWaitReason(t *testing.T) {
	ts := time.Date(2026, 12, 4, 20, 0, 0, 0, time.UTC)
	got := FormatQuotaWaitReason("claude", ts)
	want := "Claude subscription quota resets at 2026-12-04T20:00:00Z"
	if got != want {
		t.Fatalf("FormatQuotaWaitReason = %q, want %q", got, want)
	}
}
