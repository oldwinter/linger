package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestRoomMembershipEventFloorsMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01049_room_membership_event_floors.sql")
	if err != nil {
		t.Fatalf("read 01049_room_membership_event_floors.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01049_room_membership_event_floors.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01049_room_membership_event_floors.sql missing -- +goose Up header")
	}

	for _, needle := range []string{
		"CREATE TABLE IF NOT EXISTS public.room_membership_event_floors",
		"REFERENCES public.room_members(membership_epoch_id) ON DELETE CASCADE",
		"REFERENCES public.rooms(id) ON DELETE CASCADE",
		"PRIMARY KEY (membership_epoch_id, room_id)",
		"ORDER BY id",
		"FOR NO KEY UPDATE",
		"CREATE TRIGGER room_members_record_event_floors",
		"AFTER INSERT ON public.room_members",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DROP TRIGGER IF EXISTS room_members_record_event_floors ON public.room_members",
		"DROP FUNCTION IF EXISTS public.record_room_membership_event_floors()",
		"DROP TABLE IF EXISTS public.room_membership_event_floors",
		"CREATE OR REPLACE FUNCTION public.lock_room_member_write_scope()",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}
}
