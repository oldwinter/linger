package ux

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// DefaultSubmitObserveDelay waits 1500ms after sending input to verify the
	// submission landed in the target agent TUI.
	DefaultSubmitObserveDelay = 1500 * time.Millisecond
	// MaxSubmitRetries bounds automatic retries when a submission has not landed.
	MaxSubmitRetries = 3
	// MaxCharByCharSlashRunes is the length ceiling for short slash commands typed
	// character-by-character to avoid <pasted_content> TUI wrapping.
	MaxCharByCharSlashRunes = 64
)

// SubmitObserver reads live terminal state between submission attempts.
type SubmitObserver struct {
	ReadScreen func(ctx context.Context) (screen string, turn uint64, err error)
	SendText   func(ctx context.Context, text string, submit bool) error
	SendKeys   func(ctx context.Context, keys []string) error
	Sleep      func(ctx context.Context, d time.Duration) error
}

// SubmitOptions controls EnsureSubmitted retry and observe behavior.
type SubmitOptions struct {
	ObserveDelay    time.Duration
	MaxRetries      int
	ClearStaleDraft bool
}

// SubmitResult reports whether a submission was confirmed landed and how many
// attempts were required.
type SubmitResult struct {
	Submitted      bool   `json:"submitted"`
	Attempts       int    `json:"attempts"`
	UsedCharByChar bool   `json:"used_char_by_char"`
	ClearedDraft   bool   `json:"cleared_draft"`
	Reason         string `json:"reason,omitempty"`
}

// ComposerDraft extracts the active composer input line from a terminal screen
// while ignoring known coding-agent placeholder hints so placeholders are never
// misidentified as user drafts.
func ComposerDraft(screen string) string {
	lines := strings.Split(strings.ReplaceAll(screen, "\r\n", "\n"), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		trimmed := strings.TrimSpace(lines[i])
		if trimmed == "" {
			continue
		}
		// Match common TUI prompt prefixes ("> ", "❯ ", "› ").
		var body string
		switch {
		case strings.HasPrefix(trimmed, "\u276f "):
			body = strings.TrimSpace(strings.TrimPrefix(trimmed, "\u276f "))
		case strings.HasPrefix(trimmed, "\u203a "):
			body = strings.TrimSpace(strings.TrimPrefix(trimmed, "\u203a "))
		case strings.HasPrefix(trimmed, "> "):
			body = strings.TrimSpace(strings.TrimPrefix(trimmed, "> "))
		default:
			continue
		}
		if body == "" || isComposerPlaceholder(body) {
			return ""
		}
		return body
	}
	return ""
}

func isComposerPlaceholder(body string) bool {
	lower := strings.ToLower(strings.TrimSpace(body))
	placeholders := []string{
		"ask anything",
		"message claude",
		"message codex",
		"type a message",
		"send a message",
		"enter a prompt",
		"try \"",
		"press enter to",
		"what would you like",
	}
	for _, p := range placeholders {
		if strings.HasPrefix(lower, p) {
			return true
		}
	}
	return false
}

// ShouldTypeCharByChar reports whether text is a short single-line slash
// command that should be sent character-by-character to avoid <pasted_content>
// bracketed-paste wrapping in interactive agent TUIs.
func ShouldTypeCharByChar(text string) bool {
	trimmed := strings.TrimSpace(text)
	if !strings.HasPrefix(trimmed, "/") {
		return false
	}
	if strings.ContainsAny(trimmed, "\r\n") {
		return false
	}
	return utf8.RuneCountInString(trimmed) <= MaxCharByCharSlashRunes
}

// EnsureSubmitted reliably submits text to a terminal, clearing non-placeholder
// stale drafts with Ctrl+U/Ctrl+K, typing short slash commands char-by-char,
// observing for 1500ms, and retrying up to 3 bounded times until submission lands.
func EnsureSubmitted(ctx context.Context, text string, obs SubmitObserver, opts SubmitOptions) (SubmitResult, error) {
	if obs.SendText == nil && obs.SendKeys == nil {
		return SubmitResult{}, errors.New("submit observer requires SendText or SendKeys")
	}
	delay := opts.ObserveDelay
	if delay <= 0 {
		delay = DefaultSubmitObserveDelay
	}
	maxRetries := opts.MaxRetries
	if maxRetries <= 0 {
		maxRetries = MaxSubmitRetries
	}
	sleepFn := obs.Sleep
	if sleepFn == nil {
		sleepFn = func(sCtx context.Context, d time.Duration) error {
			t := time.NewTimer(d)
			defer t.Stop()
			select {
			case <-sCtx.Done():
				return sCtx.Err()
			case <-t.C:
				return nil
			}
		}
	}

	var initialScreen string
	var initialTurn uint64
	if obs.ReadScreen != nil {
		if s, turn, err := obs.ReadScreen(ctx); err == nil {
			initialScreen = s
			initialTurn = turn
		}
	}

	clearedDraft := false
	if opts.ClearStaleDraft && obs.SendKeys != nil {
		if draft := ComposerDraft(initialScreen); draft != "" {
			if err := obs.SendKeys(ctx, []string{"ctrl+u", "ctrl+k"}); err != nil {
				return SubmitResult{}, err
			}
			clearedDraft = true
		}
	}

	charByChar := ShouldTypeCharByChar(text)
	trimmedText := strings.TrimSpace(text)

	if charByChar && obs.SendKeys != nil {
		keys := make([]string, 0, utf8.RuneCountInString(trimmedText)+1)
		for _, r := range trimmedText {
			if r == ' ' {
				keys = append(keys, "space")
			} else {
				keys = append(keys, string(r))
			}
		}
		keys = append(keys, "enter")
		if err := obs.SendKeys(ctx, keys); err != nil {
			return SubmitResult{}, err
		}
	} else if obs.SendText != nil {
		if err := obs.SendText(ctx, text, true); err != nil {
			return SubmitResult{}, err
		}
	}

	// If no screen observer is supplied, single dispatch is authoritative.
	if obs.ReadScreen == nil {
		return SubmitResult{
			Submitted:      true,
			Attempts:       1,
			UsedCharByChar: charByChar,
			ClearedDraft:   clearedDraft,
		}, nil
	}

	for attempt := 1; attempt <= maxRetries; attempt++ {
		if err := sleepFn(ctx, delay); err != nil {
			return SubmitResult{
				Submitted:      false,
				Attempts:       attempt,
				UsedCharByChar: charByChar,
				ClearedDraft:   clearedDraft,
				Reason:         "cancelled",
			}, err
		}
		screen, turn, err := obs.ReadScreen(ctx)
		if err != nil {
			return SubmitResult{
				Submitted:      false,
				Attempts:       attempt,
				UsedCharByChar: charByChar,
				ClearedDraft:   clearedDraft,
				Reason:         "observe_error",
			}, err
		}
		if submissionLanded(initialTurn, turn, screen, trimmedText) {
			return SubmitResult{
				Submitted:      true,
				Attempts:       attempt,
				UsedCharByChar: charByChar,
				ClearedDraft:   clearedDraft,
			}, nil
		}
		if attempt < maxRetries && obs.SendKeys != nil {
			// Bounded retry: press Enter to flush stuck composer input.
			if err := obs.SendKeys(ctx, []string{"enter"}); err != nil {
				return SubmitResult{
					Submitted:      false,
					Attempts:       attempt,
					UsedCharByChar: charByChar,
					ClearedDraft:   clearedDraft,
					Reason:         "retry_failed",
				}, err
			}
		}
	}

	return SubmitResult{
		Submitted:      false,
		Attempts:       maxRetries,
		UsedCharByChar: charByChar,
		ClearedDraft:   clearedDraft,
		Reason:         "submission_unconfirmed",
	}, nil
}

func submissionLanded(initialTurn, currentTurn uint64, screen, sentText string) bool {
	if currentTurn > initialTurn {
		return true
	}
	draft := ComposerDraft(screen)
	if draft == "" {
		return true
	}
	if sentText != "" && !strings.Contains(draft, sentText) {
		return true
	}
	return false
}
