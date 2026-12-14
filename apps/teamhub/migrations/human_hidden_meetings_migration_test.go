package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestHumanHiddenMeetingsMigration(t *testing.T) {
	raw, err := os.ReadFile("01004_human_hidden_meetings.sql")
	if err != nil {
		t.Fatalf("read 01004_human_hidden_meetings.sql: %v", err)
	}
	sql := string(raw)
	upPart, downPart, ok := strings.Cut(sql, "-- +goose Down")
	if !ok {
		t.Fatal("migration missing -- +goose Down section")
	}
	for _, needle := range []string{
		"CREATE TABLE public.hidden_meetings",
		"PRIMARY KEY (tenant_id, owner_actor_id, capture_session_id)",
		"CREATE OR REPLACE VIEW memory_source.hidden_meetings",
		"owner_actor_id",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("Up migration missing %q", needle)
		}
	}
	for _, needle := range []string{
		"DROP VIEW memory_source.hidden_meetings",
		"DROP TABLE public.hidden_meetings",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("Down migration missing %q", needle)
		}
	}
}
