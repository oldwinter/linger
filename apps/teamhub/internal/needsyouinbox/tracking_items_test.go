package needsyouinbox

import (
	"fmt"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
)

func TestBuildTrackingItemEntriesPreservesRevision1524(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	overdueAt := now.Add(-1 * time.Hour)
	rows := []dueTrackingItemRow{
		{
			ID:        "trk_rev3",
			Kind:      "todo",
			Content:   "Overdue item at revision 3",
			DueAt:     pgtype.Timestamptz{Time: overdueAt, Valid: true},
			Revision:  3,
			CreatedAt: pgtype.Timestamptz{Time: overdueAt.Add(-24 * time.Hour), Valid: true},
			UpdatedAt: pgtype.Timestamptz{Time: overdueAt, Valid: true},
		},
		{
			ID:        "trk_zero_defaults_to_1",
			Kind:      "todo",
			Content:   "Zero rev fallback",
			DueAt:     pgtype.Timestamptz{Time: overdueAt, Valid: true},
			Revision:  0,
			CreatedAt: pgtype.Timestamptz{Time: overdueAt.Add(-24 * time.Hour), Valid: true},
			UpdatedAt: pgtype.Timestamptz{Time: overdueAt, Valid: true},
		},
	}

	entries := buildTrackingItemEntries(rows, now, false)
	if len(entries) != 2 {
		t.Fatalf("len(entries) = %d, want 2", len(entries))
	}
	if entries[0].Revision != 3 || !entries[0].Overdue {
		t.Fatalf("entries[0] = %+v, want Revision=3 Overdue=true", entries[0])
	}
	if entries[1].Revision != 1 {
		t.Fatalf("entries[1].Revision = %d, want 1", entries[1].Revision)
	}
}

func TestBuildTrackingItemEntriesPreservesAll100RevisionsIncluding51To100(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	rows := make([]dueTrackingItemRow, 0, 100)
	for i := 1; i <= 100; i++ {
		dueAt := now.Add(-time.Duration(101-i) * time.Minute)
		var snoozedUntil pgtype.Timestamptz
		if i == 75 {
			snoozedUntil = pgtype.Timestamptz{Time: now.Add(4 * time.Hour), Valid: true}
		}
		rows = append(rows, dueTrackingItemRow{
			ID:           fmt.Sprintf("trk_%03d", i),
			Kind:         "todo",
			Content:      fmt.Sprintf("Due follow-up #%d", i),
			DueAt:        pgtype.Timestamptz{Time: dueAt, Valid: true},
			SourceRef:    "/library/wiki",
			Revision:     int64(i + 1),
			CreatedAt:    pgtype.Timestamptz{Time: dueAt.Add(-time.Hour), Valid: true},
			UpdatedAt:    pgtype.Timestamptz{Time: dueAt, Valid: true},
			SnoozedUntil: snoozedUntil,
		})
	}

	entries := buildTrackingItemEntries(rows, now, true)
	if len(entries) != 100 {
		t.Fatalf("len(entries) = %d, want 100", len(entries))
	}
	for i := 50; i < 100; i++ {
		wantID := fmt.Sprintf("trk_%03d", i+1)
		wantRev := int64(i + 2)
		if entries[i].ID != wantID || entries[i].Revision != wantRev {
			t.Fatalf("entries[%d] = (ID=%q Revision=%d), want (%q, %d)", i, entries[i].ID, entries[i].Revision, wantID, wantRev)
		}
	}
	if !entries[74].Snoozed || entries[74].Revision != 76 {
		t.Fatalf("snoozed item #75 = %+v, want Snoozed=true Revision=76", entries[74])
	}
}
