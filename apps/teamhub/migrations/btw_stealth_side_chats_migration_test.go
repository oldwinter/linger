package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestBtwStealthSideChatsMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("00966_btw_stealth_side_chats.sql")
	if err != nil {
		t.Fatalf("read 00966_btw_stealth_side_chats.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("00966_btw_stealth_side_chats.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("00966_btw_stealth_side_chats.sql missing -- +goose Up header")
	}

	for _, col := range []string{
		"side_chat_kind",
		"owner_human_actor_id",
		"memory_excluded",
		"mute_notifications",
	} {
		if !strings.Contains(upPart, "ADD COLUMN IF NOT EXISTS "+col) {
			t.Errorf("up migration missing idempotent ADD COLUMN IF NOT EXISTS %s", col)
		}
		if !strings.Contains(downPart, "DROP COLUMN IF EXISTS "+col) {
			t.Errorf("down migration missing DROP COLUMN IF EXISTS %s", col)
		}
	}

	for _, constraint := range []string{
		"rooms_side_chat_kind_check",
		"rooms_owner_human_actor_fkey",
		"rooms_owner_human_side_chat_check",
		"rooms_side_chat_btw_shape",
	} {
		if !strings.Contains(upPart, "ADD CONSTRAINT "+constraint) ||
			!strings.Contains(downPart, "DROP CONSTRAINT IF EXISTS "+constraint) {
			t.Errorf("migration must add and drop %s symmetrically", constraint)
		}
	}

	if !strings.Contains(upPart, "CREATE INDEX IF NOT EXISTS rooms_side_chat_owner_idx") ||
		!strings.Contains(downPart, "DROP INDEX IF EXISTS public.rooms_side_chat_owner_idx") {
		t.Fatal("migration must create and drop rooms_side_chat_owner_idx symmetrically")
	}

	for _, required := range []string{
		"memory_source.subject_rooms",
		"memory_source.conversation_messages",
		"NOT room.memory_excluded",
		"r.mute_notifications",
		"agent_inbox_message_disposition",
	} {
		if !strings.Contains(upPart, required) {
			t.Errorf("up migration missing expected guard %q", required)
		}
	}
}
