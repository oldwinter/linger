package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestHumanDismissedFailedRunsMigration(t *testing.T) {
	raw, err := os.ReadFile("01030_human_dismissed_failed_runs.sql")
	if err != nil {
		t.Fatalf("read 01030_human_dismissed_failed_runs.sql: %v", err)
	}
	sql := string(raw)
	upPart, downPart, ok := strings.Cut(sql, "-- +goose Down")
	if !ok {
		t.Fatal("migration missing -- +goose Down section")
	}
	for _, needle := range []string{
		"CREATE TABLE public.human_dismissed_failed_runs",
		"PRIMARY KEY (tenant_id, actor_id, run_id)",
		"REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE",
		"REFERENCES public.rooms(id, tenant_id) ON DELETE CASCADE",
		"REFERENCES public.agent_local_runs(run_id) ON DELETE CASCADE",
		"CREATE INDEX human_dismissed_failed_runs_run_idx",
		"CREATE INDEX human_dismissed_failed_runs_tenant_actor_room_idx",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("Up migration missing %q", needle)
		}
	}
	if !strings.Contains(downPart, "DROP TABLE public.human_dismissed_failed_runs;") {
		t.Errorf("Down migration missing DROP TABLE statement")
	}
}
