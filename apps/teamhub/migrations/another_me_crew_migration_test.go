package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestAnotherMeCrewMigrationSQLShape(t *testing.T) {
	raw, err := os.ReadFile("00992_another_me_crew.sql")
	if err != nil {
		t.Fatalf("read 00992_another_me_crew.sql: %v", err)
	}
	sql := string(raw)
	if !strings.Contains(sql, "-- +goose Up") {
		t.Fatal("00992_another_me_crew.sql missing -- +goose Up header")
	}
	if !strings.Contains(sql, "-- +goose Down") {
		t.Fatal("00992_another_me_crew.sql missing -- +goose Down section")
	}
	for _, want := range []string{
		"CREATE TABLE public.crew_owner_states",
		"CREATE TABLE public.crew_groups",
		"CREATE TABLE public.crew_group_members",
		"CREATE TABLE public.crew_scenarios",
		"CREATE TABLE public.crew_scenario_roles",
		"CREATE TABLE public.crew_suggestions",
		"CREATE TABLE public.crew_suppressions",
		"CREATE TABLE public.crew_revisions",
		"CREATE TABLE public.crew_feedback",
		"CREATE TABLE public.crew_task_observations",
		"focus_area text NOT NULL DEFAULT ''",
		"focus_areas text[] NOT NULL DEFAULT ARRAY[]::text[]",
	} {
		if !strings.Contains(sql, want) {
			t.Fatalf("00992_another_me_crew.sql missing %q", want)
		}
	}
	if got := strings.Count(sql, "'life_wheel'"); got != 5 {
		t.Fatalf("00992_another_me_crew.sql expected 5 life_wheel template CHECK constraints, got %d", got)
	}
}
