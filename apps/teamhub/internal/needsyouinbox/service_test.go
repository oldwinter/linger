package needsyouinbox

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
)

func TestEvaluateSnoozeAndHelpers(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

	if until, snoozed := evaluateSnooze(pgtype.Timestamptz{}, now); snoozed || until != nil {
		t.Fatalf("empty timestamptz = (%v, %v), want (nil, false)", until, snoozed)
	}
	past := pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true}
	if until, snoozed := evaluateSnooze(past, now); snoozed || until != nil {
		t.Fatalf("expired snooze = (%v, %v), want (nil, false)", until, snoozed)
	}
	future := pgtype.Timestamptz{Time: now.Add(time.Hour), Valid: true}
	until, snoozed := evaluateSnooze(future, now)
	if !snoozed || until == nil || !until.Equal(future.Time) {
		t.Fatalf("active snooze = (%v, %v), want (%v, true)", until, snoozed, future.Time)
	}

	if got := resolveRoomDisplayName("direct", "Direct Room", "  Codex Agent "); got != "Codex Agent" {
		t.Fatalf("resolveRoomDisplayName(direct) = %q, want Codex Agent", got)
	}
	if got := resolveRoomDisplayName("room", "  Release Room ", "Ignored"); got != "Release Room" {
		t.Fatalf("resolveRoomDisplayName(room) = %q, want Release Room", got)
	}
	if got := resolveRoomDisplayName("room", "   ", ""); got != "Room" {
		t.Fatalf("resolveRoomDisplayName(empty) = %q, want Room", got)
	}

	if !computerOnline("online", pgtype.Timestamptz{Time: now.Add(-30 * time.Second), Valid: true}, now) {
		t.Fatalf("expected recently seen online computer to be online")
	}
	if computerOnline("online", pgtype.Timestamptz{Time: now.Add(-2 * time.Minute), Valid: true}, now) {
		t.Fatalf("expected stale online computer to be offline")
	}
	if computerOnline("offline", pgtype.Timestamptz{Time: now, Valid: true}, now) {
		t.Fatalf("expected offline status computer to be offline")
	}
}

func TestServiceValidationWithoutPool(t *testing.T) {
	t.Parallel()

	svc := &Service{now: func() time.Time { return time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC) }}
	if _, err := svc.GetInbox(context.Background(), "acc_1", "ten_1", false, 50); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("GetInbox(nil pool) err = %v, want ErrUnavailable", err)
	}
	if _, err := svc.Snooze(context.Background(), "acc_1", "ten_1", ItemKindDecision, "dec_1", time.Now().Add(time.Hour)); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Snooze(nil pool) err = %v, want ErrUnavailable", err)
	}
	if _, err := svc.Unsnooze(context.Background(), "acc_1", "ten_1", ItemKindDecision, "dec_1"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Unsnooze(nil pool) err = %v, want ErrUnavailable", err)
	}
}

func TestParseHerdrTerminalItemID(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		raw      string
		wantComp string
		wantAddr string
		wantOK   bool
	}{
		{"comp_1/t1", "comp_1", "t1", true},
		{"comp_1/vps/t7", "comp_1", "vps/t7", true},
		{"", "", "", false},
		{"comp_1", "", "", false},
		{"/t1", "", "", false},
		{"comp_1/", "", "", false},
		{" comp_1/t1", "", "", false},
		{"comp_1/t1 ", "", "", false},
	} {
		comp, addr, ok := parseHerdrTerminalItemID(tc.raw)
		if ok != tc.wantOK || comp != tc.wantComp || addr != tc.wantAddr {
			t.Errorf("parseHerdrTerminalItemID(%q) = (%q, %q, %v), want (%q, %q, %v)",
				tc.raw, comp, addr, ok, tc.wantComp, tc.wantAddr, tc.wantOK)
		}
	}
}
