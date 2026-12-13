package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestAnotherMeCrewMigrationSQLShape(t *testing.T) {
	raw, err := os.ReadFile("00980_another_me_crew.sql")
	if err != nil {
		t.Fatalf("read 00980_another_me_crew.sql: %v", err)
	}
	sql := string(raw)
	if !strings.Contains(sql, "-- +goose Up") {
		t.Fatal("00980_another_me_crew.sql missing -- +goose Up header")
	}
	if !strings.Contains(sql, "-- +goose Down") {
		t.Fatal("00980_another_me_crew.sql missing -- +goose Down section")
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
	} {
		if !strings.Contains(sql, want) {
			t.Fatalf("00980_another_me_crew.sql missing %q", want)
		}
	}
}
