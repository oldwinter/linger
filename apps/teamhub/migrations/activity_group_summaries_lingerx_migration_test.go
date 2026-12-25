package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestActivityGroupSummariesLingerXMigration(t *testing.T) {
	raw, err := os.ReadFile("01045_activity_group_summaries_lingerx.sql")
	if err != nil {
		t.Fatalf("read 01045_activity_group_summaries_lingerx.sql: %v", err)
	}
	sql := string(raw)
	upPart, downPart, ok := strings.Cut(sql, "-- +goose Down")
	if !ok {
		t.Fatal("migration missing -- +goose Down section")
	}
	for _, needle := range []string{
		"CREATE TABLE IF NOT EXISTS public.activity_group_summaries",
		"PRIMARY KEY (tenant_id, room_id, segment_key)",
		"FOREIGN KEY (room_id, tenant_id) REFERENCES public.rooms(id, tenant_id) ON DELETE CASCADE",
		"summary_zh text NOT NULL DEFAULT ''",
		"summary_en text NOT NULL DEFAULT ''",
		"idx_activity_group_summaries_room_updated",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("Up migration missing %q", needle)
		}
	}
	if !strings.Contains(downPart, "forward-only") {
		t.Errorf("Down migration missing forward-only guard")
	}
}
