package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestPersonalPulseLocaleAndSynthesisMigration(t *testing.T) {
	raw, err := os.ReadFile("01031_personal_pulse_locale_and_synthesis.sql")
	if err != nil {
		t.Fatalf("read 01031_personal_pulse_locale_and_synthesis.sql: %v", err)
	}
	sql := string(raw)
	upPart, downPart, ok := strings.Cut(sql, "-- +goose Down")
	if !ok {
		t.Fatal("migration missing -- +goose Down section")
	}
	for _, needle := range []string{
		"ALTER TABLE public.personal_ideas",
		"ADD COLUMN locale text NOT NULL DEFAULT ''",
		"ALTER TABLE public.personal_pulse_state",
		"ADD COLUMN last_distilled_locale text NOT NULL DEFAULT ''",
		"ADD COLUMN last_moments_locale text NOT NULL DEFAULT ''",
		"ADD COLUMN moments_synthesis_json jsonb NOT NULL DEFAULT '{}'::jsonb",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("Up migration missing %q", needle)
		}
	}
	for _, needle := range []string{
		"DROP COLUMN IF EXISTS moments_synthesis_json",
		"DROP COLUMN IF EXISTS locale",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("Down migration missing %q", needle)
		}
	}
}
