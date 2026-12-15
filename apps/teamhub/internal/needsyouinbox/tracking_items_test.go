package needsyouinbox

import (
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
