package personalpulse

import (
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
)

func TestInferMomentKindFromKeySanitizesAndPreservesValidKinds(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name         string
		momentKey    string
		providedKind string
		want         string
	}{
		{
			name:         "valid_provided_kind",
			momentKey:    "work:wi_123",
			providedKind: "work_failed",
			want:         "work_failed",
		},
		{
			name:         "trimmed_provided_kind_with_outer_whitespace",
			momentKey:    "work:wi_123",
			providedKind: "  meeting_digest\r\n\t ",
			want:         "meeting_digest",
		},
		{
			name:         "valid_provided_kind_with_space",
			momentKey:    "work:wi_123",
			providedKind: "client communication",
			want:         "client communication",
		},
		{
			name:         "valid_multibyte_provided_kind",
			momentKey:    "work:wi_123",
			providedKind: "\u5de5\u4f5c\u5b8c\u6210",
			want:         "\u5de5\u4f5c\u5b8c\u6210",
		},
		{
			name:         "oversized_provided_kind_truncated_to_48_runes",
			momentKey:    "work:wi_123",
			providedKind: strings.Repeat("\u00e9", 60),
			want:         strings.Repeat("\u00e9", 48),
		},
		{
			name:         "empty_provided_kind_uses_key_prefix",
			momentKey:    "meeting_digest:cap_42",
			providedKind: "",
			want:         "meeting_digest",
		},
		{
			name:         "whitespace_provided_kind_uses_key_prefix",
			momentKey:    "goal_drift:goal_9",
			providedKind: "   \t  ",
			want:         "goal_drift",
		},
		{
			name:         "key_without_colon_defaults_to_moment",
			momentKey:    "plain_moment_key",
			providedKind: "",
			want:         "moment",
		},
		{
			name:         "nul_in_provided_kind_falls_back_to_clean_key_prefix",
			momentKey:    "work_failed:wi_123",
			providedKind: "work_failed\x00bad",
			want:         "work_failed",
		},
		{
			name:         "nul_only_provided_kind_falls_back_to_key_prefix",
			momentKey:    "work:wi_123",
			providedKind: "\x00",
			want:         "work",
		},
		{
			name:         "invalid_utf8_in_provided_kind_falls_back_to_key_prefix",
			momentKey:    "idea_spark:idea_7",
			providedKind: "bad_" + string([]byte{0xff, 0xfe}),
			want:         "idea_spark",
		},
		{
			name:         "control_chars_in_provided_kind_fall_back_to_key_prefix",
			momentKey:    "checkpoint_ready:cp_1",
			providedKind: "work\x07bell",
			want:         "checkpoint_ready",
		},
		{
			name:         "internal_newline_in_provided_kind_falls_back_to_key_prefix",
			momentKey:    "work_running:wi_8",
			providedKind: "work\nrunning",
			want:         "work_running",
		},
		{
			name:         "ansi_escape_in_provided_kind_falls_back_to_key_prefix",
			momentKey:    "undercurrent:u_1",
			providedKind: "kind\x1b[31mred",
			want:         "undercurrent",
		},
		{
			name:         "nul_in_key_prefix_falls_back_to_moment",
			momentKey:    "work\x00bad:wi_123",
			providedKind: "",
			want:         "moment",
		},
		{
			name:         "invalid_utf8_in_both_falls_back_to_moment",
			momentKey:    string([]byte{0xff, 0xfe}) + ":wi_123",
			providedKind: string([]byte{0xfe, 0xff}),
			want:         "moment",
		},
		{
			name:         "whitespace_only_key_prefix_falls_back_to_moment",
			momentKey:    "   :wi_123",
			providedKind: "",
			want:         "moment",
		},
		{
			name:         "oversized_key_prefix_truncated_to_48_runes",
			momentKey:    strings.Repeat("k", 60) + ":wi_123",
			providedKind: "",
			want:         strings.Repeat("k", 48),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := inferMomentKindFromKey(tc.momentKey, tc.providedKind)
			if got != tc.want {
				t.Fatalf("inferMomentKindFromKey(%q, %q) = %q, want %q", tc.momentKey, tc.providedKind, got, tc.want)
			}
			if got == "" || !utf8.ValidString(got) || strings.ContainsRune(got, 0) || utf8.RuneCountInString(got) > 48 {
				t.Fatalf("invariant violated for result %q", got)
			}
			for _, r := range got {
				if unicode.IsControl(r) {
					t.Fatalf("result %q contains control rune %U", got, r)
				}
			}
		})
	}
}

func TestRecordMomentFeedbackSanitizesMalformedMomentKindPostgres(t *testing.T) {
	pool := openPulseTestPool(t)
	now := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	tenantID := "ten_pulse_kind"
	actorID := "act_pulse_kind"
	seedPulseOwnerWithCurationPG(t, pool, tenantID, actorID, "acc_pulse_kind", "en", false, 8, "UTC", now)

	proactiveSvc := proactive.New(pool, nil, nil)
	proactiveSvc.SetClock(func() time.Time { return now })
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	pulseSvc := NewService(pool, proactiveSvc, nil, nil, logger)
	pulseSvc.nowFn = func() time.Time { return now }

	res, err := pulseSvc.RecordMomentFeedback(t.Context(), tenantID, actorID, RecordMomentFeedbackInput{
		MomentKey:    "work_failed:wi_123",
		Action:       "tell_sooner",
		SubjectTitle: "Quarterly billing sync",
		MomentKind:   "work_failed\x00bad",
	})
	if err != nil {
		t.Fatalf("RecordMomentFeedback failed: %v", err)
	}
	if !res.RecordedClue {
		t.Fatalf("expected RecordedClue=true after sanitizing NUL MomentKind")
	}

	book, err := proactiveSvc.Rules(t.Context(), proactive.Owner{TenantID: tenantID, ActorID: actorID})
	if err != nil {
		t.Fatalf("proactive.Rules: %v", err)
	}
	if len(book.Clues) != 1 || book.Clues[0].Kind != "work_failed" || book.Clues[0].Matter != "Quarterly billing sync" {
		t.Fatalf("unexpected persisted clues: %+v", book.Clues)
	}
}
