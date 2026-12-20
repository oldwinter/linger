package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestGroupRoomSideChatsAndEveryoneMentionsMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01029_group_room_side_chats_and_everyone_mentions.sql")
	if err != nil {
		t.Fatalf("read 01029_group_room_side_chats_and_everyone_mentions.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01029 migration missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01029 migration missing -- +goose Up header")
	}
	if !strings.Contains(upPart, "ADD COLUMN IF NOT EXISTS mention_everyone boolean NOT NULL DEFAULT false") {
		t.Fatal("up migration missing messages.mention_everyone column")
	}
	if !strings.Contains(upPart, "parent.channel_kind IS NULL") {
		t.Fatal("up migration trigger must keep standard side chats disallowed on channel rooms")
	}
	if !strings.Contains(downPart, "DROP COLUMN IF EXISTS mention_everyone") {
		t.Fatal("down migration must drop messages.mention_everyone")
	}
	if !strings.Contains(downPart, "parent.direct_human_actor_id IS NOT NULL") {
		t.Fatal("down migration must restore direct-only standard side chat trigger constraint")
	}
}
