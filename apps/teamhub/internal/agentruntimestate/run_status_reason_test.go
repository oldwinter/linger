package agentruntimestate

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestRuntimeStatusReasonBoundsProviderErrors(t *testing.T) {
	for _, reason := range []string{"", "process_interrupted", strings.Repeat("€✓", 700), strings.Repeat("x", 2000)} {
		got := boundedRuntimeStatusReason(reason)
		if !utf8.ValidString(got) || utf8.RuneCountInString(got) > 1000 || !strings.HasPrefix(reason, got) {
			t.Fatalf("invalid bounded reason")
		}
		if utf8.RuneCountInString(reason) <= 1000 && got != reason {
			t.Fatal("changed short reason")
		}
		if boundedRuntimeStatusReason(got) != got {
			t.Fatal("unstable replay")
		}
	}
}

func TestRunStopFromTerminalClassifiesUpdateAndHostRestartInterruptions(t *testing.T) {
	for _, reason := range []string{"process_interrupted", "update_install", "host_restart"} {
		raw, err := json.Marshal(map[string]any{
			"type":  "failed",
			"error": reason,
			"failure": map[string]any{
				"code":         "interrupted",
				"runtime_type": "codex",
				"detail":       "Interrupted (reason=" + reason + ")",
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		got, err := runStopFromTerminal(raw)
		if err != nil {
			t.Fatalf("runStopFromTerminal(%s): %v", reason, err)
		}
		if got.status != "failed" || got.intent != "process_interrupted" || got.reason != reason {
			t.Fatalf("runStopFromTerminal(%s) = %+v, want status=failed intent=process_interrupted reason=%s", reason, got, reason)
		}
		if got.failure == nil || got.failure.Code != "interrupted" {
			t.Fatalf("runStopFromTerminal(%s) failure = %+v, want interrupted", reason, got.failure)
		}
	}
}
