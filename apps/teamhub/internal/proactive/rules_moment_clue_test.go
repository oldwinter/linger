package proactive

import (
	"context"
	"errors"
	"strings"
	"testing"
	"unicode/utf8"
)

func strPtr(s string) *string { return &s }

type momentClueInvalidCase struct {
	name  string
	owner Owner
	clue  Clue
	note  string
}

func momentClueInvalidCases() []momentClueInvalidCase {
	validOwner := Owner{TenantID: "ten_1", ActorID: "act_1"}
	validClue := Clue{
		Matter:  "Vendor invoice follow-up",
		Kind:    "work_failed",
		Leaning: "remind_directly",
	}
	return []momentClueInvalidCase{
		{
			name:  "empty_tenant_id",
			owner: Owner{TenantID: "   ", ActorID: "act_1"},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "nul_tenant_id",
			owner: Owner{TenantID: "ten_\x001", ActorID: "act_1"},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "invalid_utf8_tenant_id",
			owner: Owner{TenantID: "ten_" + string([]byte{0xff, 0xfe}), ActorID: "act_1"},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "empty_actor_id",
			owner: Owner{TenantID: "ten_1", ActorID: ""},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "nul_actor_id",
			owner: Owner{TenantID: "ten_1", ActorID: "act_\x001"},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "invalid_utf8_actor_id",
			owner: Owner{TenantID: "ten_1", ActorID: "act_" + string([]byte{0xff, 0xfe})},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "empty_matter",
			owner: validOwner,
			clue:  Clue{Matter: "   ", Kind: "work_failed", Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "nul_matter",
			owner: validOwner,
			clue:  Clue{Matter: "bad\x00matter", Kind: "work_failed", Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "invalid_utf8_matter",
			owner: validOwner,
			clue:  Clue{Matter: "bad" + string([]byte{0xff, 0xfe}), Kind: "work_failed", Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "nul_kind",
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: "work_failed\x00bad", Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "nul_only_kind",
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: "\x00", Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "invalid_utf8_kind",
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: string([]byte{0xff, 0xfe}), Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "nul_time",
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: "work_failed", Time: strPtr("morning\x00"), Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "invalid_utf8_time",
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: "work_failed", Time: strPtr("morning" + string([]byte{0xff, 0xfe})), Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "nul_last_seen",
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: "work_failed", Leaning: "remind_directly", LastSeen: "2026-12-28\x00"},
			note:  "clean note",
		},
		{
			name:  "invalid_utf8_last_seen",
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: "work_failed", Leaning: "remind_directly", LastSeen: string([]byte{0xff, 0xfe})},
			note:  "clean note",
		},
		{
			name:  "invalid_leaning",
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: "work_failed", Leaning: "notify"},
			note:  "clean note",
		},
		{
			name:  "nul_change_note",
			owner: validOwner,
			clue:  validClue,
			note:  "bad\x00note",
		},
		{
			name:  "invalid_utf8_change_note",
			owner: validOwner,
			clue:  validClue,
			note:  "bad" + string([]byte{0xff, 0xfe}) + "note",
		},
		{
			name:  "overlong_ascii_change_note_4001",
			owner: validOwner,
			clue:  validClue,
			note:  strings.Repeat("n", 4001),
		},
		{
			name:  "overlong_multibyte_change_note_4001",
			owner: validOwner,
			clue:  validClue,
			note:  strings.Repeat("\u4e2d", 4001),
		},
		{
			name:  "overlong_emoji_change_note_4001",
			owner: validOwner,
			clue:  validClue,
			note:  strings.Repeat("\U0001f680", 4001),
		},
	}
}

func TestValidateAndNormalizeMomentClueInput(t *testing.T) {
	t.Parallel()

	owner := Owner{TenantID: "ten_1", ActorID: "act_1"}
	ascii4000 := strings.Repeat("a", 4000)
	multibyte4000 := strings.Repeat("\u4e2d", 4000)
	emoji4000 := strings.Repeat("\U0001f680", 4000)
	rawTime := "  weekday mornings  "
	longTime := strings.Repeat("t", 60)

	validCases := []struct {
		name       string
		clue       Clue
		note       string
		wantMatter string
		wantKind   string
		wantTime   *string
		wantLean   string
		wantNote   string
	}{
		{
			name: "defaults_whitespace_kind_time_and_note",
			clue: Clue{
				Matter:  "  Vendor invoice  ",
				Kind:    "   \t\n  ",
				Time:    strPtr("   "),
				Leaning: "stay_silent",
			},
			note:       "   ",
			wantMatter: "Vendor invoice",
			wantKind:   "moments",
			wantTime:   nil,
			wantLean:   "stay_silent",
			wantNote:   "recorded clue from Moments feedback",
		},
		{
			name: "4000_rune_ascii_note_and_trimmed_time",
			clue: Clue{
				Matter:  "Invoice follow-up",
				Kind:    "  meeting_digest  ",
				Time:    &rawTime,
				Leaning: "remind_directly",
			},
			note:       " " + ascii4000 + " ",
			wantMatter: "Invoice follow-up",
			wantKind:   "meeting_digest",
			wantTime:   strPtr("weekday mornings"),
			wantLean:   "remind_directly",
			wantNote:   ascii4000,
		},
		{
			name: "4000_rune_3byte_utf8_note",
			clue: Clue{
				Matter:  "Multibyte note check",
				Kind:    "",
				Time:    nil,
				Leaning: "track_for_follow_up",
			},
			note:       multibyte4000,
			wantMatter: "Multibyte note check",
			wantKind:   "moments",
			wantTime:   nil,
			wantLean:   "track_for_follow_up",
			wantNote:   multibyte4000,
		},
		{
			name: "4000_rune_4byte_emoji_note_and_truncations",
			clue: Clue{
				Matter:  strings.Repeat("m", 140),
				Kind:    strings.Repeat("k", 80),
				Time:    &longTime,
				Leaning: "remind_directly",
			},
			note:       emoji4000,
			wantMatter: strings.Repeat("m", 120),
			wantKind:   strings.Repeat("k", 60),
			wantTime:   strPtr(strings.Repeat("t", 40)),
			wantLean:   "remind_directly",
			wantNote:   emoji4000,
		},
	}

	for _, tc := range validCases {
		t.Run("valid_"+tc.name, func(t *testing.T) {
			t.Parallel()
			gotClue, gotNote, err := validateAndNormalizeMomentClueInput(owner, tc.clue, tc.note)
			if err != nil {
				t.Fatalf("validateAndNormalizeMomentClueInput(%s) err=%v, want nil", tc.name, err)
			}
			if gotClue.Matter != tc.wantMatter || gotClue.Kind != tc.wantKind || gotClue.Leaning != tc.wantLean || gotNote != tc.wantNote {
				t.Fatalf("normalized=(%+v, len=%d runes), want matter=%q kind=%q leaning=%q note_len=%d",
					gotClue, utf8.RuneCountInString(gotNote), tc.wantMatter, tc.wantKind, tc.wantLean, utf8.RuneCountInString(tc.wantNote))
			}
			if tc.wantTime == nil {
				if gotClue.Time != nil {
					t.Fatalf("got Time=%q, want nil", *gotClue.Time)
				}
			} else {
				if gotClue.Time == nil || *gotClue.Time != *tc.wantTime {
					t.Fatalf("got Time=%v, want %q", gotClue.Time, *tc.wantTime)
				}
				if tc.clue.Time != nil && gotClue.Time == tc.clue.Time {
					t.Fatalf("normalized Time pointer aliases caller pointer")
				}
			}
		})
	}

	for _, tc := range momentClueInvalidCases() {
		t.Run("invalid_"+tc.name, func(t *testing.T) {
			t.Parallel()
			if _, _, err := validateAndNormalizeMomentClueInput(tc.owner, tc.clue, tc.note); !errors.Is(err, ErrInvalidRule) {
				t.Fatalf("validateAndNormalizeMomentClueInput(%s) err=%v, want ErrInvalidRule", tc.name, err)
			}
		})
	}
}

func TestRecordMomentClueDistinguishesValidationErrorsFromNilStore(t *testing.T) {
	t.Parallel()

	svc := &Service{}
	validOwner := Owner{TenantID: "ten_1", ActorID: "act_1"}
	validClue := Clue{
		Matter:  "Vendor invoice follow-up",
		Kind:    "work_failed",
		Leaning: "remind_directly",
	}

	// Valid input passes upfront validation and fails specifically on missing DB pool,
	// never returning ErrInvalidRule (prevents nil-pool false greens).
	for name, target := range map[string]*Service{"nil_pool": svc, "nil_service": nil} {
		t.Run("valid_reaches_store_check_"+name, func(t *testing.T) {
			t.Parallel()
			_, err := target.RecordMomentClue(context.Background(), validOwner, validClue, "clean note")
			if !errors.Is(err, errGuidelineStoreUnavailable) {
				t.Fatalf("RecordMomentClue(%s, valid) err=%v, want errGuidelineStoreUnavailable", name, err)
			}
			if errors.Is(err, ErrInvalidRule) {
				t.Fatalf("RecordMomentClue(%s, valid) unexpectedly matched ErrInvalidRule: %v", name, err)
			}
		})
	}

	// Every invalid input must fail upfront with ErrInvalidRule before reaching the store check.
	for _, tc := range momentClueInvalidCases() {
		t.Run("invalid_upfront_"+tc.name, func(t *testing.T) {
			t.Parallel()
			_, err := svc.RecordMomentClue(context.Background(), tc.owner, tc.clue, tc.note)
			if !errors.Is(err, ErrInvalidRule) {
				t.Fatalf("RecordMomentClue(%s) err=%v, want ErrInvalidRule", tc.name, err)
			}
			if errors.Is(err, errGuidelineStoreUnavailable) {
				t.Fatalf("RecordMomentClue(%s) reached nil store instead of failing upfront validation", tc.name)
			}
		})
	}
}
