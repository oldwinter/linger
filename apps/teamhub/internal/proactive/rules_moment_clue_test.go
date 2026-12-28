package proactive

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func strPtr(s string) *string { return &s }

func TestRecordMomentClueRejectsInvalidInputsUpfront(t *testing.T) {
	t.Parallel()

	svc := &Service{}
	validOwner := Owner{TenantID: "ten_1", ActorID: "act_1"}
	validClue := Clue{
		Matter:  "Vendor invoice follow-up",
		Kind:    "work_failed",
		Leaning: "remind_directly",
	}

	cases := []struct {
		name  string
		svc   *Service
		owner Owner
		clue  Clue
		note  string
	}{
		{
			name:  "nil_service",
			svc:   nil,
			owner: validOwner,
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "empty_tenant_id",
			svc:   svc,
			owner: Owner{TenantID: "   ", ActorID: "act_1"},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "nul_tenant_id",
			svc:   svc,
			owner: Owner{TenantID: "ten_\x001", ActorID: "act_1"},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "invalid_utf8_tenant_id",
			svc:   svc,
			owner: Owner{TenantID: "ten_" + string([]byte{0xff, 0xfe}), ActorID: "act_1"},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "empty_actor_id",
			svc:   svc,
			owner: Owner{TenantID: "ten_1", ActorID: ""},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "nul_actor_id",
			svc:   svc,
			owner: Owner{TenantID: "ten_1", ActorID: "act_\x001"},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "invalid_utf8_actor_id",
			svc:   svc,
			owner: Owner{TenantID: "ten_1", ActorID: "act_" + string([]byte{0xff, 0xfe})},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "empty_matter",
			svc:   svc,
			owner: validOwner,
			clue:  Clue{Matter: "   ", Kind: "work_failed", Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "nul_matter",
			svc:   svc,
			owner: validOwner,
			clue:  Clue{Matter: "bad\x00matter", Kind: "work_failed", Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "invalid_utf8_matter",
			svc:   svc,
			owner: validOwner,
			clue:  Clue{Matter: "bad" + string([]byte{0xff, 0xfe}), Kind: "work_failed", Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "nul_kind",
			svc:   svc,
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: "work_failed\x00bad", Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "nul_only_kind",
			svc:   svc,
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: "\x00", Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "invalid_utf8_kind",
			svc:   svc,
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: string([]byte{0xff, 0xfe}), Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "nul_time",
			svc:   svc,
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: "work_failed", Time: strPtr("morning\x00"), Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "invalid_utf8_time",
			svc:   svc,
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: "work_failed", Time: strPtr("morning" + string([]byte{0xff, 0xfe})), Leaning: "remind_directly"},
			note:  "clean note",
		},
		{
			name:  "nul_last_seen",
			svc:   svc,
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: "work_failed", Leaning: "remind_directly", LastSeen: "2026-12-28\x00"},
			note:  "clean note",
		},
		{
			name:  "invalid_utf8_last_seen",
			svc:   svc,
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: "work_failed", Leaning: "remind_directly", LastSeen: string([]byte{0xff, 0xfe})},
			note:  "clean note",
		},
		{
			name:  "invalid_leaning",
			svc:   svc,
			owner: validOwner,
			clue:  Clue{Matter: "Vendor invoice", Kind: "work_failed", Leaning: "notify"},
			note:  "clean note",
		},
		{
			name:  "nul_change_note",
			svc:   svc,
			owner: validOwner,
			clue:  validClue,
			note:  "bad\x00note",
		},
		{
			name:  "invalid_utf8_change_note",
			svc:   svc,
			owner: validOwner,
			clue:  validClue,
			note:  "bad" + string([]byte{0xff, 0xfe}) + "note",
		},
		{
			name:  "overlong_ascii_change_note_4001",
			svc:   svc,
			owner: validOwner,
			clue:  validClue,
			note:  strings.Repeat("n", 4001),
		},
		{
			name:  "overlong_multibyte_change_note_4001",
			svc:   svc,
			owner: validOwner,
			clue:  validClue,
			note:  strings.Repeat("\u4e2d", 4001),
		},
		{
			name:  "overlong_emoji_change_note_4001",
			svc:   svc,
			owner: validOwner,
			clue:  validClue,
			note:  strings.Repeat("\U0001f680", 4001),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := tc.svc.RecordMomentClue(context.Background(), tc.owner, tc.clue, tc.note); !errors.Is(err, ErrInvalidRule) {
				t.Fatalf("RecordMomentClue(%s) err=%v, want ErrInvalidRule", tc.name, err)
			}
		})
	}
}
