package native

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"
	"time"
)

func TestParseACPAvailableCommands(t *testing.T) {
	t.Run("valid_agy_payload_with_hints_normalization_and_dedup", func(t *testing.T) {
		raw := json.RawMessage(`[
			{"name": " goal ", "description": "  Run until done.  ", "input": {"hint": "  objective  "}},
			{"name": "/Plan", "description": "Plan carefully."},
			{"name": "grill-me", "description": "Interview me.", "input": {"hint": "   "}},
			{"name": "GOAL", "description": "Duplicate uppercase should be ignored"},
			{"name": "/plan", "description": "Duplicate slash should be ignored"},
			{"name": "team_work-2", "description": "Valid underscore and digit"}
		]`)
		got := parseACPAvailableCommands(raw)
		want := []RuntimeCommand{
			{Name: "goal", Description: "Run until done.", Input: &RuntimeCommandInput{Hint: "objective"}},
			{Name: "plan", Description: "Plan carefully."},
			{Name: "grill-me", Description: "Interview me."},
			{Name: "team_work-2", Description: "Valid underscore and digit"},
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("parseACPAvailableCommands() = %#v, want %#v", got, want)
		}
	})

	t.Run("update_object_envelope_form", func(t *testing.T) {
		raw := json.RawMessage(`{
			"sessionUpdate": "available_commands_update",
			"availableCommands": [
				{"name": "compact", "description": "Compact history"}
			]
		}`)
		got := parseACPAvailableCommands(raw)
		want := []RuntimeCommand{
			{Name: "compact", Description: "Compact history"},
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("parseACPAvailableCommands(object) = %#v, want %#v", got, want)
		}
	})

	t.Run("rejects_invalid_slugs_safely", func(t *testing.T) {
		raw := json.RawMessage(`[
			{"name": "", "description": "empty"},
			{"name": "   ", "description": "whitespace"},
			{"name": "/", "description": "slash only"},
			{"name": "//goal", "description": "double slash"},
			{"name": "-leading-dash", "description": "leading dash"},
			{"name": "_leading_underscore", "description": "leading underscore"},
			{"name": "has space", "description": "space"},
			{"name": "has.dot", "description": "dot"},
			{"name": "cmd\ninjected", "description": "newline"},
			{"name": "valid-ok", "description": "kept"}
		]`)
		got := parseACPAvailableCommands(raw)
		want := []RuntimeCommand{{Name: "valid-ok", Description: "kept"}}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("parseACPAvailableCommands(invalid slugs) = %#v, want %#v", got, want)
		}
	})

	t.Run("empty_null_and_malformed_json_resilience", func(t *testing.T) {
		cases := []json.RawMessage{
			nil,
			json.RawMessage(``),
			json.RawMessage(`   `),
			json.RawMessage(`null`),
			json.RawMessage(`[]`),
			json.RawMessage(`{}`),
			json.RawMessage(`{"availableCommands": null}`),
			json.RawMessage(`{"availableCommands": "not-an-array"}`),
			json.RawMessage(`"just a string"`),
			json.RawMessage(`123`),
			json.RawMessage(`[{broken json`),
		}
		for _, tc := range cases {
			if got := parseACPAvailableCommands(tc); got != nil {
				t.Fatalf("parseACPAvailableCommands(%q) = %#v, want nil", string(tc), got)
			}
		}
	})
}

func TestAntigravityCatalogProbePopulatesAvailableCommands(t *testing.T) {
	rawCommands := `[
		{"name": "goal", "description": "Run until complete.", "input": {"hint": "goal description"}},
		{"name": "/plan", "description": "Plan before executing."},
		{"name": "grill-me", "description": "Interview to align on a plan."},
		{"name": "bad slug!", "description": "dropped"},
		{"name": "goal", "description": "duplicate"}
	]`
	want := []RuntimeCommand{
		{Name: "goal", Description: "Run until complete.", Input: &RuntimeCommandInput{Hint: "goal description"}},
		{Name: "plan", Description: "Plan before executing."},
		{Name: "grill-me", Description: "Interview to align on a plan."},
	}

	t.Run("full_catalog_probe", func(t *testing.T) {
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeAvailableCommandsEnv: rawCommands,
			agyFakeUsageWindowsEnv:      `{"gemini-pro":1048576,"gemini-flash":1048576}`,
		})
		probe, err := ProbeAntigravity(t.Context(), h.inv, "")
		if err != nil {
			t.Fatalf("ProbeAntigravity: %v", err)
		}
		if !reflect.DeepEqual(probe.AvailableCommands, want) {
			t.Fatalf("probe.AvailableCommands = %#v, want %#v", probe.AvailableCommands, want)
		}
	})

	t.Run("skip_context_windows_refresh_still_captures_commands", func(t *testing.T) {
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeAvailableCommandsEnv: rawCommands,
		})
		probe, err := ProbeAntigravityWithOptions(t.Context(), h.inv, AntigravityProbeOptions{
			SkipContextWindows: true,
		})
		if err != nil {
			t.Fatalf("ProbeAntigravityWithOptions: %v", err)
		}
		if !reflect.DeepEqual(probe.AvailableCommands, want) {
			t.Fatalf("probe.AvailableCommands = %#v, want %#v", probe.AvailableCommands, want)
		}
	})
}

func TestBYORACPProbePopulatesAvailableCommands(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	res, err := ProbeBYORACP(ctx, "gemini", byorHelperInvocation(t, map[string]string{
		"BYOR_ACP_MODE":       "available_commands",
		"BYOR_ACP_EXPECT_ARG": "--acp",
	}))
	if err != nil {
		t.Fatalf("ProbeBYORACP: %v", err)
	}
	want := []RuntimeCommand{
		{Name: "plan", Description: "Plan before acting", Input: &RuntimeCommandInput{Hint: "topic"}},
		{Name: "review", Description: "Review changes"},
	}
	if !reflect.DeepEqual(res.AvailableCommands, want) {
		t.Fatalf("BYORProbeResult.AvailableCommands = %#v, want %#v", res.AvailableCommands, want)
	}
}
