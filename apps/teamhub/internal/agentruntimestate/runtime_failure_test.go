package agentruntimestate

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestTerminalRuntimeFailure(t *testing.T) {
	tooLongDetail := strings.Repeat("a", 501)
	for _, tc := range []struct {
		name, raw string
		valid     bool
	}{
		{"legacy", `{"type":"failed","error":"private error"}`, true},
		{"unknown execution outcome", `{"type":"failed","failure":{"code":"execution_outcome_unknown","runtime_type":"claude"}}`, true},
		{"reply never reached the Room", `{"type":"failed","error":"Agent reply was not delivered to the Room","failure":{"code":"reply_undelivered","runtime_type":"pi"}}`, true},
		{"no reply sent to a waiting Human", `{"type":"failed","error":"Agent ended its turn without sending a reply to the Room","failure":{"code":"reply_not_sent","runtime_type":"pi"}}`, true},
		{"model refused for the account", `{"type":"failed","failure":{"code":"model_unavailable","runtime_type":"codex","runtime_version":"0.153.4"}}`, true},
		{"Computer does not offer the model", `{"type":"failed","error":"Local Computer model is unavailable","failure":{"code":"model_not_offered","runtime_type":"codex"}}`, true},
		{"Computer could not load the local model", `{"type":"failed","failure":{"code":"local_model_unavailable","runtime_type":"pi"}}`, true},
		{"Computer could not start the local model gateway", `{"type":"failed","failure":{"code":"model_gateway_unavailable","runtime_type":"codex"}}`, true},
		{"BYOK endpoint rejected API key", `{"type":"failed","failure":{"code":"byok_authentication_failed","runtime_type":"pi","runtime_version":"1.5.2","detail":"401: {\"type\":\"authentication_error\",\"message\":\"missing or wrong API key\"}"}}`, true},
		{"redacted diagnostic detail", `{"type":"failed","failure":{"code":"execution_failed","runtime_type":"antigravity","runtime_version":"1.5.16","detail":"FAILED_PRECONDITION (code 400): User location is not supported for the API use."}}`, true},
		{"blank detail rejected", `{"type":"failed","failure":{"code":"execution_failed","runtime_type":"antigravity","detail":"   "}}`, false},
		{"control char detail rejected", `{"type":"failed","failure":{"code":"execution_failed","runtime_type":"antigravity","detail":"line1\nline2"}}`, false},
		{"oversized detail rejected", `{"type":"failed","failure":{"code":"execution_failed","runtime_type":"antigravity","detail":"` + tooLongDetail + `"}}`, false},
		{"canceled cannot claim unknown failure", `{"type":"canceled","failure":{"code":"execution_outcome_unknown","runtime_type":"codex"}}`, false},
		{"unknown outcome cannot carry native text", `{"type":"failed","failure":{"code":"execution_outcome_unknown","runtime_type":"codex","cause":"private"}}`, false},
		{"known", `{"type":"failed","failure":{"code":"session_not_found","runtime_type":"codex","runtime_version":"0.153.4"}}`, true},
		{"native text", `{"type":"failed","failure":{"code":"session_not_found","runtime_type":"codex","message":"secret"}}`, false},
		{"invalid version", `{"type":"failed","failure":{"code":"session_not_found","runtime_type":"codex","runtime_version":"/private/token"}}`, false},
		{"Service-observed failure names no Runtime", `{"type":"failed","error":"process_interrupted","failure":{"code":"interrupted"}}`, true},
		{"Computer deadline", `{"type":"failed","failure":{"code":"timeout","runtime_type":"codex"}}`, true},
		{"waiting_background idle timeout", `{"type":"failed","failure":{"code":"waiting_background_timeout","runtime_type":"antigravity","detail":"Background command timed out after 15m with no progress (activity_id=activity-1)"}}`, true},
		{"unknown Runtime", `{"type":"failed","failure":{"code":"timeout","runtime_type":"secret"}}`, false},
		{"unknown code", `{"type":"failed","failure":{"code":"secret","runtime_type":"codex"}}`, false},
		{"success", `{"type":"succeeded","failure":{"code":"execution_failed","runtime_type":"codex"}}`, false},
		{"rate limited with quota reset and profile", `{"type":"failed","failure":{"code":"rate_limited","runtime_type":"claude","quota_resets_at":"2026-12-04T20:00:00Z","profile_id":"subacct_work","detail":"Claude subscription quota resets at 2026-12-04T20:00:00Z"}}`, true},
		{"rate limited with account email and executable override", `{"type":"failed","failure":{"code":"rate_limited","runtime_type":"antigravity","quota_resets_at":"2026-12-20T01:10:23Z","account_email":"oldwinter9@gmail.com","executable_override":"~/.lingerx/tools/agy-locked","executable_override_source":"env"}}`, true},
		{"rate limited with config executable override", `{"type":"failed","failure":{"code":"rate_limited","runtime_type":"antigravity","account_email":"oldwinter9@gmail.com","executable_override":"~/.lingerx/tools/agy-locked","executable_override_source":"config"}}`, true},
		{"invalid account_email without at-sign rejected", `{"type":"failed","failure":{"code":"rate_limited","runtime_type":"antigravity","account_email":"not-an-email"}}`, false},
		{"invalid account_email with control char rejected", `{"type":"failed","failure":{"code":"rate_limited","runtime_type":"antigravity","account_email":"user@example.com\n"}}`, false},
		{"invalid executable_override with control char rejected", `{"type":"failed","failure":{"code":"rate_limited","runtime_type":"antigravity","executable_override":"~/.lingerx/tools/agy\nlocked"}}`, false},
		{"invalid executable_override_source rejected", `{"type":"failed","failure":{"code":"rate_limited","runtime_type":"antigravity","executable_override":"~/.lingerx/tools/agy-locked","executable_override_source":"unknown"}}`, false},
		{"invalid quota_resets_at timestamp rejected", `{"type":"failed","failure":{"code":"rate_limited","runtime_type":"claude","quota_resets_at":"not-a-timestamp"}}`, false},
		{"invalid profile_id control char rejected", `{"type":"failed","failure":{"code":"rate_limited","runtime_type":"claude","profile_id":"bad\nprofile"}}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			failure, err := terminalRuntimeFailure(json.RawMessage(tc.raw))
			if (err == nil) != tc.valid {
				t.Fatalf("error=%v, valid=%v", err, tc.valid)
			}
			if tc.name == "rate limited with account email and executable override" {
				model := PublicRuntimeFailureModel(failure)
				if model == nil ||
					model.AccountEmail == nil || *model.AccountEmail != "oldwinter9@gmail.com" ||
					model.ExecutableOverride == nil || *model.ExecutableOverride != "~/.lingerx/tools/agy-locked" ||
					model.ExecutableOverrideSource == nil || string(*model.ExecutableOverrideSource) != "env" {
					t.Fatalf("unexpected projected failure model: %+v", model)
				}
			}
		})
	}
}

func TestPublicRoutineRunErrorFromTerminalAndUTF8Truncation(t *testing.T) {
	t.Parallel()

	// P1-8: Raw internal terminal.error must NEVER leak into routine_runs.error_message.
	rawInternal := json.RawMessage(`{"type":"failed","error":"postgres://user:supersecret@db.internal:5432/prod panic stack trace"}`)
	pub := PublicRoutineRunErrorFromTerminal("failed", rawInternal)
	if strings.Contains(pub, "supersecret") || strings.Contains(pub, "db.internal") || strings.Contains(pub, "panic") {
		t.Fatalf("PublicRoutineRunErrorFromTerminal leaked internal error: %q", pub)
	}
	if pub == "" {
		t.Fatal("expected generic non-empty public failure fallback for failed run")
	}

	// Structured public failure detail must be preserved and truncated by Unicode runes (<= 500),
	// never corrupting multibyte UTF-8 characters (334 Chinese runes = 1002 bytes).
	chinese334 := strings.Repeat("\u754c", 334)
	if got := TruncateRoutineRunText(chinese334, MaxRoutineRunTextRunes); got != chinese334 || !utf8.ValidString(got) {
		t.Fatalf("334 Chinese runes must fit cleanly within 500 runes and stay valid UTF-8, got len=%d valid=%v", utf8.RuneCountInString(got), utf8.ValidString(got))
	}

	chinese600 := strings.Repeat("\u754c", 600)
	truncated := TruncateRoutineRunText(chinese600, MaxRoutineRunTextRunes)
	if !utf8.ValidString(truncated) {
		t.Fatal("TruncateRoutineRunText produced invalid UTF-8 on multibyte string")
	}
	if gotRunes := utf8.RuneCountInString(truncated); gotRunes > MaxRoutineRunTextRunes {
		t.Fatalf("TruncateRoutineRunText rune count = %d, want <= %d", gotRunes, MaxRoutineRunTextRunes)
	}

	// Structured public runtime failure with 500-rune Chinese detail returns valid UTF-8 <= 500 runes.
	structured := json.RawMessage(`{"type":"failed","error":"secret internal message","failure":{"code":"execution_failed","runtime_type":"codex","detail":"` + chinese334 + `"}}`)
	pubStructured := PublicRoutineRunErrorFromTerminal("failed", structured)
	if strings.Contains(pubStructured, "secret internal message") {
		t.Fatalf("structured failure leaked raw error: %q", pubStructured)
	}
	if !utf8.ValidString(pubStructured) || utf8.RuneCountInString(pubStructured) > MaxRoutineRunTextRunes {
		t.Fatalf("structured failure invalid UTF-8 or >500 runes: valid=%v runes=%d", utf8.ValidString(pubStructured), utf8.RuneCountInString(pubStructured))
	}

	// Non-failed statuses must return empty error message.
	if got := PublicRoutineRunErrorFromTerminal("succeeded", rawInternal); got != "" {
		t.Fatalf("succeeded run returned error message %q, want empty", got)
	}
}
