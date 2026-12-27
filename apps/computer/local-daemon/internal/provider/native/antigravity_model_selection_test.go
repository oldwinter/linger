package native

import (
	"bytes"
	"log/slog"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestAntigravityTransientModelSelectionAndEmptyCatalog(t *testing.T) {
	t.Run("empty_session_catalog_with_cached_neon_does_not_reject_or_contradict", func(t *testing.T) {
		shortenForTest(t, &antigravityConfigOptionWait, 40*time.Millisecond)
		var logMu sync.Mutex
		var logBuf bytes.Buffer
		logger := slog.New(slog.NewTextHandler(&lockedTestWriter{mu: &logMu, buf: &logBuf}, &slog.HandlerOptions{Level: slog.LevelDebug}))

		program, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		dir := t.TempDir()
		rt := newAntigravityRuntime(Profile{
			Program: program,
			Env: withFakeGoRace(map[string]string{
				agyFakeEnv:           "turn",
				agyFakeNoDefaultsEnv: "1",
				agyFakeFailModelEnv:  "gemini-4-neon",
				"HOME":               dir,
			}),
			Logger: logger,
		})
		run, err := rt.Start(t.Context(), "hi", RunSpec{
			Dir:           dir,
			Model:         "gemini-4-neon",
			OfferedModels: []string{"gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"},
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "model_service_error" || outcome.ModelRejected || !outcome.ExitConfirmed {
			t.Fatalf("outcome=%+v, want failed model_service_error with ModelRejected=false and ExitConfirmed", outcome)
		}
		for _, field := range []string{outcome.PublicDetail, outcome.Error} {
			if strings.Contains(field, "ACP error") || strings.Contains(field, "-32602") {
				t.Fatalf("leaked raw ACP -32602: %q", field)
			}
			if strings.Contains(field, "Available models:") || strings.Contains(field, "not available for this account") {
				t.Fatalf("contradictory or false unavailable message: %q", field)
			}
			if !strings.Contains(field, "gemini-4-neon") {
				t.Fatalf("expected requested model in transient detail: %q", field)
			}
		}
		logMu.Lock()
		gotLog := logBuf.String()
		logMu.Unlock()
		for _, want := range []string{
			"antigravity.model.selection_transient_failure",
			"requested_model=gemini-4-neon",
			"live_offered_models_count=0",
			"failure_code=model_service_error",
			"reason=empty_session_catalog",
		} {
			if !strings.Contains(gotLog, want) {
				t.Fatalf("expected structured transient failure log containing %q, got:\n%s", want, gotLog)
			}
		}
	})

	t.Run("acp_32602_sanitized_when_advertised_model_rejected", func(t *testing.T) {
		h := newAgyHarness(t, "turn", map[string]string{agyFakeFailModelEnv: "gemini-flash"})
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir, Model: "gemini-flash"})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "model_service_error" || outcome.ModelRejected || !outcome.ExitConfirmed {
			t.Fatalf("outcome=%+v, want failed model_service_error with ModelRejected=false and ExitConfirmed", outcome)
		}
		for _, field := range []string{outcome.PublicDetail, outcome.Error} {
			if strings.Contains(field, "ACP error") || strings.Contains(field, "-32602") {
				t.Fatalf("leaked raw ACP -32602: %q", field)
			}
			if strings.Contains(field, "Available models:") || strings.Contains(field, "not available for this account") {
				t.Fatalf("contradictory message when advertised model failed selection: %q", field)
			}
		}
		if !strings.Contains(outcome.PublicDetail, "gemini-flash") {
			t.Fatalf("PublicDetail=%q", outcome.PublicDetail)
		}
	})

	t.Run("empty_catalog_heals_via_delayed_config_option_update", func(t *testing.T) {
		shortenForTest(t, &antigravityConfigOptionWait, 2*time.Second)
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeEmptySessionsEnv:     "1",
			agyFakeConfigUpdateDelayEnv: "10",
			agyFakeFailUntilConfigEnv:   "1",
		})
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir, Model: "gemini-flash"})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusCompleted {
			t.Fatalf("expected delayed config_option_update to heal model selection, got outcome=%+v", outcome)
		}
		if got := len(h.requests(t)["session/set_config_option"]); got != 2 {
			t.Fatalf("set_config_option count = %d, want 2 (initial -32602 + single retry)", got)
		}
	})

	t.Run("empty_catalog_rejects_once_delayed_config_option_update_excludes_model", func(t *testing.T) {
		shortenForTest(t, &antigravityConfigOptionWait, 2*time.Second)
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeEmptySessionsEnv:     "1",
			agyFakeConfigUpdateDelayEnv: "10",
			agyFakeFailUntilConfigEnv:   "1",
			agyFakeFailModelEnv:         "gemini-4-neon",
		})
		run, err := h.runtime.Start(t.Context(), "hi", RunSpec{Dir: h.dir, Model: "gemini-4-neon"})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "model_not_offered" || !outcome.ModelRejected || !outcome.ExitConfirmed {
			t.Fatalf("outcome=%+v, want failed model_not_offered with ModelRejected=true", outcome)
		}
		if got := len(h.requests(t)["session/set_config_option"]); got != 1 {
			t.Fatalf("set_config_option count = %d, want 1 (no retry after live catalog excluded model)", got)
		}
		if !strings.Contains(outcome.PublicDetail, "gemini-pro, gemini-flash") {
			t.Fatalf("PublicDetail missing live offered models: %q", outcome.PublicDetail)
		}
	})

	t.Run("acp_model_option_failure_matrix_and_formatter_guard", func(t *testing.T) {
		err32602 := &acpError{Code: acpInvalidParams, Message: "Unknown model ID: gemini-4-neon"}

		// Live non-empty catalog excluding requested -> confirmed model_not_offered + ModelRejected=true.
		code, rejected, _ := acpModelOptionFailure(err32602, "gemini-4-neon", []string{"gemini-pro", "gemini-flash"}, nil)
		if code != "model_not_offered" || !rejected {
			t.Fatalf("excluded model: got (%q, %v), want (model_not_offered, true)", code, rejected)
		}

		// Empty live catalog -> transient model_service_error + ModelRejected=false.
		code, rejected, _ = acpModelOptionFailure(err32602, "gemini-4-neon", nil, nil)
		if code != "model_service_error" || rejected {
			t.Fatalf("empty catalog: got (%q, %v), want (model_service_error, false)", code, rejected)
		}

		// Live catalog includes requested -> transient model_service_error + ModelRejected=false.
		code, rejected, _ = acpModelOptionFailure(err32602, "gemini-4-neon", []string{"gemini-4-neon", "gemini-4-carbon"}, nil)
		if code != "model_service_error" || rejected {
			t.Fatalf("advertised model: got (%q, %v), want (model_service_error, false)", code, rejected)
		}

		// Live pairs include requested -> transient model_service_error + ModelRejected=false.
		code, rejected, _ = acpModelOptionFailure(err32602, "gemini-4-neon-high", []string{"gemini-4-neon"}, []string{"gemini-4-neon-high"})
		if code != "model_service_error" || rejected {
			t.Fatalf("advertised pair: got (%q, %v), want (model_service_error, false)", code, rejected)
		}

		// FormatAntigravityModelNotOffered never contradicts itself by listing requested in Available models.
		formatted := FormatAntigravityModelNotOffered("gemini-4-neon", []string{"gemini-4-neon", "gemini-4-carbon"})
		if _, after, ok := strings.Cut(formatted, "Available models:"); ok && strings.Contains(after, "gemini-4-neon") {
			t.Fatalf("FormatAntigravityModelNotOffered contradicted itself: %q", formatted)
		}
		if !strings.Contains(formatted, "gemini-4-carbon") {
			t.Fatalf("FormatAntigravityModelNotOffered dropped remaining models: %q", formatted)
		}
	})

	t.Run("session_resume_empty_catalog_does_not_reject_or_contradict", func(t *testing.T) {
		shortenForTest(t, &antigravityConfigOptionWait, 40*time.Millisecond)
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeCapabilitiesEnv: "full",
			agyFakeNoDefaultsEnv:   "1",
			agyFakeFailModelEnv:    "gemini-4-neon",
		})
		run, err := h.runtime.Start(t.Context(), "resume turn", RunSpec{
			Dir:           h.dir,
			ResumeID:      "conv-resume-empty-1224",
			Model:         "gemini-4-neon",
			OfferedModels: []string{"gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"},
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "model_service_error" || outcome.ModelRejected || !outcome.ExitConfirmed {
			t.Fatalf("outcome=%+v, want failed model_service_error with ModelRejected=false and ExitConfirmed", outcome)
		}
		if got := len(h.requests(t)["session/resume"]); got != 1 {
			t.Fatalf("session/resume count = %d, want 1", got)
		}
		for _, field := range []string{outcome.PublicDetail, outcome.Error} {
			if strings.Contains(field, "ACP error") || strings.Contains(field, "-32602") {
				t.Fatalf("leaked raw ACP -32602: %q", field)
			}
			if strings.Contains(field, "Available models:") || strings.Contains(field, "not available for this account") {
				t.Fatalf("contradictory or false unavailable message: %q", field)
			}
		}
	})

	t.Run("session_resume_advertised_model_transient_32602_does_not_reject", func(t *testing.T) {
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeCapabilitiesEnv: "full",
			agyFakeFailModelEnv:    "gemini-flash",
		})
		run, err := h.runtime.Start(t.Context(), "resume turn", RunSpec{
			Dir:      h.dir,
			ResumeID: "conv-resume-offered-1224",
			Model:    "gemini-flash",
		})
		if err != nil {
			t.Fatal(err)
		}
		_, outcome := drainAgy(t, run)
		if outcome.Status != statusFailed || outcome.FailureCode != "model_service_error" || outcome.ModelRejected || !outcome.ExitConfirmed {
			t.Fatalf("outcome=%+v, want failed model_service_error with ModelRejected=false and ExitConfirmed", outcome)
		}
		if got := len(h.requests(t)["session/resume"]); got != 1 {
			t.Fatalf("session/resume count = %d, want 1", got)
		}
		for _, field := range []string{outcome.PublicDetail, outcome.Error} {
			if strings.Contains(field, "Available models:") || strings.Contains(field, "not available for this account") {
				t.Fatalf("contradictory message when advertised model failed resume selection: %q", field)
			}
		}
	})
}
