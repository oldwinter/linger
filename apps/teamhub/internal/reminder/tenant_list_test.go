package reminder

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestClampListLimit(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in   int32
		want int32
	}{
		{-5, defaultListLimit},
		{0, defaultListLimit},
		{1, 1},
		{50, 50},
		{maxListLimit, maxListLimit},
		{maxListLimit + 50, maxListLimit},
	}
	for _, tc := range cases {
		if got := clampListLimit(tc.in); got != tc.want {
			t.Fatalf("clampListLimit(%d) = %d, want %d", tc.in, got, tc.want)
		}
	}
}

func TestPageFromRecordsPaginationDeterminism(t *testing.T) {
	t.Parallel()
	base := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
	records := []store.RoomReminder{
		{ID: "routine_3", TenantID: "t1", RoomID: "r2", Name: "Third", Instruction: "Three", Enabled: true, Revision: 1, CreatedAt: pgtype.Timestamptz{Time: base.Add(2 * time.Minute), Valid: true}, UpdatedAt: pgtype.Timestamptz{Time: base.Add(2 * time.Minute), Valid: true}},
		{ID: "routine_2", TenantID: "t1", RoomID: "r1", Name: "Second", Instruction: "Two", Enabled: false, Revision: 2, CreatedAt: pgtype.Timestamptz{Time: base.Add(time.Minute), Valid: true}, UpdatedAt: pgtype.Timestamptz{Time: base.Add(time.Minute), Valid: true}},
		{ID: "routine_1", TenantID: "t1", RoomID: "r1", Name: "First", Instruction: "One", Enabled: true, Revision: 1, CreatedAt: pgtype.Timestamptz{Time: base, Valid: true}, UpdatedAt: pgtype.Timestamptz{Time: base, Valid: true}},
	}

	page := pageFromRecords(records, 2)
	if !page.HasMore {
		t.Fatal("expected HasMore=true when records exceed limit")
	}
	if len(page.Items) != 2 || page.Items[0].ID != "routine_3" || page.Items[1].ID != "routine_2" {
		t.Fatalf("unexpected page items: %+v", page.Items)
	}
	cursorTime, cursorID, err := decodeCursor(page.NextCursor)
	if err != nil {
		t.Fatalf("decodeCursor(%q): %v", page.NextCursor, err)
	}
	if !cursorTime.Equal(base.Add(time.Minute)) || cursorID != "routine_2" {
		t.Fatalf("cursor=(%v, %q), want (%v, routine_2)", cursorTime, cursorID, base.Add(time.Minute))
	}

	tail := pageFromRecords(records[2:], 2)
	if tail.HasMore || tail.NextCursor != "" || len(tail.Items) != 1 || tail.Items[0].ID != "routine_1" {
		t.Fatalf("unexpected tail page: %+v", tail)
	}
}

func TestListForTenantHumanRejectsInvalidFiltersBeforeQuery(t *testing.T) {
	t.Parallel()
	svc := New(nil)
	blankRoom := "   "
	if _, err := svc.ListForTenantHuman(context.Background(), "acct_1", "tenant_1", TenantListFilter{RoomID: &blankRoom}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("blank room_id err = %v, want ErrInvalid", err)
	}
	if _, err := svc.ListForTenantHuman(context.Background(), "acct_1", "tenant_1", TenantListFilter{Cursor: "not-a-valid-cursor"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad cursor err = %v, want ErrInvalid", err)
	}
}
