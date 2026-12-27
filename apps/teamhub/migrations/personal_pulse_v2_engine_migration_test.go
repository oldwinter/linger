package migrations_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPersonalPulseV2EngineMigration(t *testing.T) {
	t.Parallel()

	matches, err := filepath.Glob("*_personal_pulse_v2_engine.sql")
	if err != nil {
		t.Fatalf("glob personal_pulse_v2_engine migration: %v", err)
	}
	if len(matches) != 1 {
		t.Fatalf("expected exactly 1 *_personal_pulse_v2_engine.sql migration, got %v", matches)
	}
	raw, err := os.ReadFile(matches[0])
	if err != nil {
		t.Fatalf("read %s: %v", matches[0], err)
	}
	sql := string(raw)
	upPart, downPart, ok := strings.Cut(sql, "-- +goose Down")
	if !ok {
		t.Fatal("migration missing -- +goose Down section")
	}
	for _, needle := range []string{
		"CREATE TABLE public.personal_pulse_editions",
		"PRIMARY KEY (tenant_id, owner_actor_id, edition_day, locale)",
		"overflow_cards_json jsonb NOT NULL DEFAULT '[]'::jsonb",
		"CREATE TABLE public.personal_pulse_curation",
		"local_morning_hour smallint NOT NULL DEFAULT 7",
		"CHECK (local_morning_hour BETWEEN 0 AND 23)",
		"CREATE TABLE public.personal_pulse_suppressions",
		"'curation_mute'",
		"personal_pulse_suppressions_owner_until_idx",
		"ADD COLUMN suggestion_category text NOT NULL DEFAULT 'manual'",
		"ADD COLUMN run_prompt text NOT NULL DEFAULT ''",
		"ADD COLUMN topic_signature text NOT NULL DEFAULT ''",
		"CHECK (suggestion_category IN ('errand', 'connection', 'unblock', 'wiki_gap', 'manual'))",
		"ADD COLUMN synthesis_requested_at timestamp with time zone",
		"'personal_pulse'::text",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("Up migration missing %q", needle)
		}
	}
	for _, needle := range []string{
		"DROP TABLE IF EXISTS public.personal_pulse_suppressions",
		"DROP TABLE IF EXISTS public.personal_pulse_curation",
		"DROP TABLE IF EXISTS public.personal_pulse_editions",
		"DROP COLUMN IF EXISTS suggestion_category",
		"DROP COLUMN IF EXISTS run_prompt",
		"DROP COLUMN IF EXISTS topic_signature",
		"DROP COLUMN IF EXISTS synthesis_requested_at",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("Down migration missing %q", needle)
		}
	}
}
