package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestVoiceVocabularyAndLanguagesMigrationUpAndDown(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("01048_voice_vocabulary_and_languages_lingerx.sql")
	if err != nil {
		t.Fatalf("read 01048_voice_vocabulary_and_languages_lingerx.sql: %v", err)
	}
	content := string(raw)
	upPart, downPart, ok := strings.Cut(content, "-- +goose Down")
	if !ok {
		t.Fatal("01048_voice_vocabulary_and_languages_lingerx.sql missing -- +goose Down section")
	}
	if !strings.Contains(upPart, "-- +goose Up") {
		t.Fatal("01048_voice_vocabulary_and_languages_lingerx.sql missing -- +goose Up header")
	}

	for _, needle := range []string{
		"ALTER TABLE public.voice_settings",
		"ADD COLUMN custom_vocabulary jsonb NOT NULL DEFAULT '[]'::jsonb",
		"CHECK (jsonb_typeof(custom_vocabulary) = 'array' AND jsonb_array_length(custom_vocabulary) <= 200)",
		"ADD COLUMN spoken_languages jsonb NOT NULL DEFAULT '[]'::jsonb",
		"CHECK (jsonb_typeof(spoken_languages) = 'array' AND jsonb_array_length(spoken_languages) <= 8)",
		"ADD COLUMN summary_output_language text NULL",
		"summary_output_language IS NULL",
		"summary_output_language = 'auto_dominant'",
		"summary_output_language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'",
		"CREATE OR REPLACE VIEW memory_source.meeting_summary_inputs AS",
		"COALESCE(vs.custom_vocabulary, '[]'::jsonb) AS custom_vocabulary",
		"vs.summary_output_language AS summary_output_language",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("up migration missing %q", needle)
		}
	}

	for _, needle := range []string{
		"DROP VIEW memory_source.meeting_summary_inputs;",
		"CREATE VIEW memory_source.meeting_summary_inputs AS",
		"DROP COLUMN summary_output_language",
		"DROP COLUMN spoken_languages",
		"DROP COLUMN custom_vocabulary",
	} {
		if !strings.Contains(downPart, needle) {
			t.Errorf("down migration missing %q", needle)
		}
	}
}
