package native

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestParseACPAvailableCommands(t *testing.T) {
	t.Parallel()
	t.Run("keeps_valid_commands_beside_a_malformed_record", func(t *testing.T) {
		raw := json.RawMessage(`[{"name":"plan"},{"name":"broken","input":42},{"name":"goal"}]`)
		want := []RuntimeCommand{{Name: "plan"}, {Name: "goal"}}
		if got := parseACPAvailableCommands(raw); !reflect.DeepEqual(got, want) {
			t.Fatalf("commands = %+v, want %+v", got, want)
		}
	})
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

	t.Run("rejects_nested_object_envelopes_without_recursion_dos", func(t *testing.T) {
		depth2 := json.RawMessage(`{"availableCommands":{"availableCommands":[{"name":"goal","description":"nested"}]}}`)
		if got := parseACPAvailableCommands(depth2); got != nil {
			t.Fatalf("parseACPAvailableCommands(depth2) = %#v, want nil", got)
		}

		const depth = 5000
		var b strings.Builder
		b.Grow(depth*24 + 32)
		for range depth {
			b.WriteString(`{"availableCommands":`)
		}
		b.WriteString(`[{"name":"goal"}]`)
		for range depth {
			b.WriteByte('}')
		}
		payload := json.RawMessage(b.String())

		started := time.Now()
		got := parseACPAvailableCommands(payload)
		elapsed := time.Since(started)
		if got != nil {
			t.Fatalf("parseACPAvailableCommands(depth=5000) = %#v, want nil", got)
		}
		if elapsed > 200*time.Millisecond {
			t.Fatalf("parseACPAvailableCommands(depth=5000) took %v, expected non-recursive linear rejection", elapsed)
		}
	})

	t.Run("enforces_command_count_name_description_and_hint_bounds", func(t *testing.T) {
		entries := make([]map[string]any, 0, MaxACPAvailableCommands+50)
		// Rejected 65-char name and accepted 64-char name.
		tooLongName := strings.Repeat("a", MaxACPCommandNameLen+1)
		exactMaxName := strings.Repeat("b", MaxACPCommandNameLen)
		entries = append(entries,
			map[string]any{"name": tooLongName, "description": "too long"},
			map[string]any{
				"name":        exactMaxName,
				"description": strings.Repeat("d", MaxACPCommandDescriptionRunes+100),
				"input":       map[string]any{"hint": strings.Repeat("h", MaxACPCommandHintRunes+80)},
			},
		)
		for i := range MaxACPAvailableCommands + 20 {
			entries = append(entries, map[string]any{
				"name":        fmt.Sprintf("cmd-%d", i),
				"description": "ok",
			})
		}
		raw, err := json.Marshal(entries)
		if err != nil {
			t.Fatal(err)
		}
		got := parseACPAvailableCommands(raw)
		if len(got) != MaxACPAvailableCommands {
			t.Fatalf("len(got) = %d, want MaxACPAvailableCommands (%d)", len(got), MaxACPAvailableCommands)
		}
		if got[0].Name != exactMaxName {
			t.Fatalf("got[0].Name = %q (len %d), want exact max-len name", got[0].Name, len(got[0].Name))
		}
		if utf8.RuneCountInString(got[0].Description) != MaxACPCommandDescriptionRunes {
			t.Fatalf("description runes = %d, want %d", utf8.RuneCountInString(got[0].Description), MaxACPCommandDescriptionRunes)
		}
		if got[0].Input == nil || utf8.RuneCountInString(got[0].Input.Hint) != MaxACPCommandHintRunes {
			t.Fatalf("hint = %+v, want %d runes", got[0].Input, MaxACPCommandHintRunes)
		}
	})

	t.Run("strips_control_chars_ansi_escapes_and_collapses_newlines", func(t *testing.T) {
		raw, err := json.Marshal([]map[string]any{
			{
				"name":        "goal",
				"description": "\x1b[31mRun\x1b[0m\x00\r\n\t\x1b]0;window-title\x07until\x7f   done\nnow",
				"input":       map[string]any{"hint": " \x00\x1b[1mobjective\x1b[0m\r\n\tline2\x7f "},
			},
			{
				"name":        "clean-hint-only-ctrl",
				"description": "\x00\x1b[31m\x1b[0m\x7f",
				"input":       map[string]any{"hint": "\x00\x1b[32m\r\n\t"},
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		got := parseACPAvailableCommands(raw)
		want := []RuntimeCommand{
			{Name: "goal", Description: "Run until done now", Input: &RuntimeCommandInput{Hint: "objective line2"}},
			{Name: "clean-hint-only-ctrl", Description: ""},
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("parseACPAvailableCommands(ctrl/ansi) = %#v, want %#v", got, want)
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
	t.Parallel()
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
		t.Parallel()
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
		t.Parallel()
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

	t.Run("skip_model_catalog_captures_async_delayed_commands", func(t *testing.T) {
		t.Parallel()
		h := newAgyHarness(t, "turn", map[string]string{
			agyFakeAvailableCommandsEnv:      rawCommands,
			agyFakeAvailableCommandsDelayEnv: "10",
		})
		probe, err := ProbeAntigravityWithOptions(t.Context(), h.inv, AntigravityProbeOptions{
			SkipModelCatalog: true,
		})
		if err != nil {
			t.Fatalf("ProbeAntigravityWithOptions(SkipModelCatalog): %v", err)
		}
		if !reflect.DeepEqual(probe.AvailableCommands, want) {
			t.Fatalf("probe.AvailableCommands = %#v, want %#v", probe.AvailableCommands, want)
		}
	})
}

func TestBYORACPProbeWaitsForSessionCommandsAfterUsage(t *testing.T) {
	t.Parallel()
	res, err := ProbeBYORACP(t.Context(), "gemini", byorHelperInvocation(t, map[string]string{
		"BYOR_ACP_MODE": "commands_after_usage",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if len(res.AvailableCommands) != 2 || res.AvailableCommands[0].Name != "plan" {
		t.Fatalf("usage settled before session commands: %+v", res.AvailableCommands)
	}
}

func TestBYORACPProbePopulatesAvailableCommands(t *testing.T) {
	t.Parallel()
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
