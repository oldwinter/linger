package migrations_test

import (
	"os"
	"strings"
	"testing"
)

func TestSystemModelRoutesTemperatureMigration(t *testing.T) {
	raw, err := os.ReadFile("01034_system_model_routes_temperature.sql")
	if err != nil {
		t.Fatalf("read 01034_system_model_routes_temperature.sql: %v", err)
	}
	sql := string(raw)
	upPart, downPart, ok := strings.Cut(sql, "-- +goose Down")
	if !ok {
		t.Fatal("migration missing -- +goose Down section")
	}
	for _, needle := range []string{
		"ADD COLUMN IF NOT EXISTS runtime_temperature double precision",
		"system_model_routes_temperature_check",
		"runtime_temperature >= 0.0 AND runtime_temperature <= 2.0",
		"clear_system_model_route_temperature_on_follow",
		"BEFORE INSERT OR UPDATE ON public.system_model_routes",
		"NEW.runtime_temperature := NULL",
	} {
		if !strings.Contains(upPart, needle) {
			t.Errorf("Up migration missing %q", needle)
		}
	}
	// Mixed-version safety: rolling deploys where an older TeamHub updates
	// mode='follow_another_me' without clearing runtime_temperature must not
	// fail a tightened custom_fields CHECK constraint.
	if strings.Contains(upPart, "DROP CONSTRAINT IF EXISTS system_model_routes_custom_fields_check") {
		t.Errorf("Up migration must not tighten system_model_routes_custom_fields_check for mixed-version safety")
	}
	if !strings.Contains(downPart, "forward-only") {
		t.Errorf("Down migration missing forward-only guard")
	}
}
