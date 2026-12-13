package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestRestartResumeRecoveryMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("00998_restart_resume_recovery.sql")
	if err != nil {
		t.Fatalf("read 00998_restart_resume_recovery.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("00998_restart_resume_recovery.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("00998_restart_resume_recovery.sql missing -- +goose Up header")
	}
	if strings.Contains(upPart, "ALTER TABLE public.agent_local_runs") {
		t.Fatal("up migration must remain sidecar-only and not alter agent_local_runs")
	}

	for _, needle := range []string{
		"CREATE TABLE public.agent_run_restart_recoveries",
		"CREATE TABLE public.restart_resume_settings",
		"CREATE TABLE public.restart_resume_shutdown_hints",
		"idx_restart_recoveries_due",
		"idx_restart_recoveries_room",
		"idx_restart_recoveries_resumed_run",
		"idx_restart_shutdown_hints_active",
		"CHECK (staleness_window_minutes BETWEEN 5 AND 120)",
		"CHECK (max_auto_attempts BETWEEN 1 AND 5)",
		"CHECK (max_concurrent_resumes BETWEEN 1 AND 4)",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DROP TABLE public.restart_resume_shutdown_hints",
		"DROP TABLE public.restart_resume_settings",
		"DROP TABLE public.agent_run_restart_recoveries",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}
}
