package native

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func checkACPEfforts(t *testing.T, got *EffortSupport, wantDefault string, want ...string) {
	t.Helper()
	var values []string
	var current string
	if got != nil {
		current = got.Default
		for _, choice := range got.Options {
			values = append(values, choice.Value)
		}
	}
	if !slices.Equal(values, want) || current != wantDefault || (got != nil && len(want) == 0) {
		t.Errorf("efforts = %q, default = %q, want %q, %q", values, current, want, wantDefault)
	}
}

func TestAntigravityCatalogEffortSources(t *testing.T) {
	t.Parallel()
	var session acpSession
	if err := json.Unmarshal([]byte(`{
		"models":{"currentModelId":"pro-high","availableModels":[{"modelId":"pro-high"},{"modelId":"pro-low"},{"modelId":"claude-sonnet-4"}]},
		"configOptions":[
			{"id":"model","currentValue":"pro","options":[
				{"group":"models","options":[{"value":"pro","name":"Pro"},{"value":"claude-sonnet-4","name":"Claude Sonnet 4"}]}
			]},
			{"id":"thought_level","currentValue":"medium","options":[
				{"group":"levels","options":[{"value":"medium"},{"value":"none"},{"value":"medium"},{"value":"bad!"}]}
			]}
		]
	}`), &session); err != nil {
		t.Fatal(err)
	}
	models := antigravityCatalog(session, map[string]int{"pro": 64000}).Models
	if len(models) != 2 || !models[0].Default || models[0].ID != "pro" || models[0].Label != "Pro" ||
		models[0].ContextWindow != 64000 || models[1].ID != "claude-sonnet-4" || models[1].Default {
		t.Fatalf("unexpected grouped families: %+v", models)
	}
	checkACPEfforts(t, models[0].Effort, "high", "low", "high")
	checkACPEfforts(t, models[1].Effort, "")
}

func TestAntigravityCatalogThoughtLevelFallback(t *testing.T) {
	t.Parallel()
	model := acpConfigOption{Category: "model", CurrentValue: "pro", Options: []acpConfigOptionEntry{{Value: "pro"}}}
	thought := acpConfigOption{ID: "level", Category: "thought_level", CurrentValue: "medium",
		Options: []acpConfigOptionEntry{{Value: "none"}, {Value: "medium"}}}
	for _, tc := range []struct {
		name    string
		options []acpConfigOption
		current string
		want    []string
	}{
		{"config only", []acpConfigOption{model, thought}, "medium", []string{"none", "medium"}},
		{"no thought level", []acpConfigOption{model}, "", nil},
		{"no choices", []acpConfigOption{model, {ID: "thought_level", CurrentValue: "low"}}, "", nil},
		{"declared thought level", []acpConfigOption{model, {ID: "thought_level", Category: "thought_level", CurrentValue: "medium", Options: []acpConfigOptionEntry{{Value: "none"}, {Value: "medium"}}}}, "medium", []string{"none", "medium"}},
		{"empty group", []acpConfigOption{model, {ID: "thought_level", CurrentValue: "low", Options: []acpConfigOptionEntry{{Group: "levels"}}}}, "", nil},
		{"unlisted current value", []acpConfigOption{model, {ID: "thought_level", CurrentValue: "ultra", Options: []acpConfigOptionEntry{{Value: "low"}, {Value: "high"}}}}, "", []string{"low", "high"}},
		{"all invalid choices", []acpConfigOption{model, {ID: "thought_level", CurrentValue: "low", Options: []acpConfigOptionEntry{{Value: "bad!"}}}}, "", nil},
		{"empty thought ID", []acpConfigOption{model, {Category: "thought_level", CurrentValue: "low", Options: []acpConfigOptionEntry{{Value: "low"}}}}, "", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			models := antigravityCatalog(acpSession{ConfigOptions: tc.options}, nil).Models
			if len(models) != 1 {
				t.Fatalf("models = %+v", models)
			}
			checkACPEfforts(t, models[0].Effort, tc.current, tc.want...)
		})
	}
}

func TestBYORDefaultModelEffort(t *testing.T) {
	t.Parallel()
	for _, spec := range BYORSpecs {
		t.Run(spec.Kind, func(t *testing.T) {
			session := acpSession{ConfigOptions: []acpConfigOption{{
				ID: "reasoning_effort", CurrentValue: "high",
				Options: []acpConfigOptionEntry{{Value: "low"}, {Value: "high"}},
			}}}
			models := byorCatalogFromSession(spec, session, 0).Models
			if len(models) != 1 || !models[0].Default || models[0].ID != spec.DefaultModelID || models[0].Provider != spec.Kind {
				t.Fatalf("fallback model = %+v", models)
			}
			checkACPEfforts(t, models[0].Effort, "high", "low", "high")
		})
	}
}

func TestBYOREffortRoundTrip(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, id, wire, requested, reply string
		wantErr                          bool
	}{
		{"OpenCode literal default", "effort", "default", "default", "effort", false},
		{"Hermes literal default", "reasoning_effort", "default", "default", "reasoning_effort", false},
		{"DSH empty default", "reasoning_effort", "", "default", "reasoning_effort", false},
		{"category with custom ID", "effort", "high", "high", "effort", false},
		{"different ID cannot confirm", "effort", "high", "high", "reasoning_effort", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			options := []acpConfigOption{{ID: tc.id, Category: "thought_level", CurrentValue: "low",
				Options: []acpConfigOptionEntry{{Group: "levels", Options: []acpConfigOptionEntry{
					{Value: "low"}, {Value: tc.wire}, {Value: "bad!"}, {Value: "low"},
				}}},
			}}
			checkACPEfforts(t, byorSessionEffortSupport(options), "low", "low", tc.requested)
			var conn *acpConn
			conn = newACPConn(agyWriteFunc(func(p []byte) (int, error) {
				var req struct {
					ID     json.RawMessage
					Method string
					Params map[string]string
				}
				if err := json.Unmarshal(p, &req); err != nil {
					return 0, err
				}
				value, ok := req.Params["value"]
				if req.Method != "session/set_config_option" || req.Params["sessionId"] != "session" ||
					req.Params["configId"] != tc.id || !ok || value != tc.wire {
					t.Fatalf("unexpected request: %s", p)
				}
				reply := options[0]
				reply.ID, reply.CurrentValue = tc.reply, value
				response, err := json.Marshal(map[string]any{"id": req.ID, "result": map[string]any{"configOptions": []acpConfigOption{reply}}})
				if err != nil {
					return 0, err
				}
				conn.serve(strings.NewReader(string(response)))
				return len(p), nil
			}), nil)
			turn := byorACPTurn{runCtx: t.Context(), proc: &byorACPProcess{conn: conn}}
			updated, wrote, err := turn.applyReasoningEffortOption("session", options, tc.requested)
			if !wrote || (err != nil) != tc.wantErr {
				t.Fatalf("wrote = %v, err = %v", wrote, err)
			}
			if !tc.wantErr {
				checkACPEfforts(t, byorSessionEffortSupport(updated), tc.requested, "low", tc.requested)
			}
		})
	}
}

func TestBYOREffortBoundaries(t *testing.T) {
	t.Parallel()
	high := []acpConfigOptionEntry{{Value: "high"}}
	for _, tc := range []struct {
		name      string
		option    acpConfigOption
		requested string
		wantErr   bool
		want      []string
	}{
		{"no effort", acpConfigOption{ID: "mode", Options: high}, "high", true, nil},
		{"provider default without effort", acpConfigOption{ID: "model", Options: high}, "default", false, nil},
		{"missing ID", acpConfigOption{Category: "thought_level", Options: high}, "high", true, nil},
		{"invalid token", acpConfigOption{ID: "reasoning_effort", Options: []acpConfigOptionEntry{{Value: "bad!"}}}, "bad!", true, nil},
		{"whitespace", acpConfigOption{ID: "reasoning_effort", Options: []acpConfigOptionEntry{{Value: " "}}}, "default", true, nil},
		{"empty choices", acpConfigOption{ID: "reasoning_effort"}, "high", true, nil},
		{"no request", acpConfigOption{ID: "reasoning_effort", Options: high}, "", false, []string{"high"}},
		{"unlisted default", acpConfigOption{ID: "reasoning_effort", Options: high, CurrentValue: "low"}, "default", true, []string{"high"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conn := newACPConn(agyWriteFunc(func(p []byte) (int, error) {
				t.Fatalf("unexpected write: %s", p)
				return 0, nil
			}), nil)
			turn := byorACPTurn{runCtx: t.Context(), proc: &byorACPProcess{conn: conn}}
			options := []acpConfigOption{tc.option}
			checkACPEfforts(t, byorSessionEffortSupport(options), "", tc.want...)
			_, wrote, err := turn.applyReasoningEffortOption("session", options, tc.requested)
			if wrote || (err != nil) != tc.wantErr {
				t.Fatalf("wrote = %v, err = %v", wrote, err)
			}
		})
	}
}
