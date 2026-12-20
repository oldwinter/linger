package agentregistry

import "testing"

func TestRuntimeTargetChangedDeduplication(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		from runtimeTargetSnapshot
		to   runtimeTargetSnapshot
		want bool
	}{
		{
			name: "identical runtime, model, and effort is no-op",
			from: runtimeTargetSnapshot{RuntimeType: "codex", Model: "gpt-5.4", ReasoningEffort: "medium"},
			to:   runtimeTargetSnapshot{RuntimeType: "codex", Model: "gpt-5.4", ReasoningEffort: "medium"},
			want: false,
		},
		{
			name: "normalized local Pi prefix is no-op",
			from: runtimeTargetSnapshot{RuntimeType: "pi", Model: "localmodels-library/localmodels-lib-qwen3/qwen3"},
			to:   runtimeTargetSnapshot{RuntimeType: "pi", Model: "localmodels-lib-qwen3/qwen3"},
			want: false,
		},
		{
			name: "blank initial state is not treated as switch",
			from: runtimeTargetSnapshot{},
			to:   runtimeTargetSnapshot{RuntimeType: "codex", Model: "gpt-5.4"},
			want: false,
		},
		{
			name: "runtime change triggers switch",
			from: runtimeTargetSnapshot{RuntimeType: "codex", Model: "gpt-5.4"},
			to:   runtimeTargetSnapshot{RuntimeType: "antigravity", Model: "gemini-4-neon"},
			want: true,
		},
		{
			name: "model change on same runtime triggers switch",
			from: runtimeTargetSnapshot{RuntimeType: "claude", Model: "claude-sonnet-4-6"},
			to:   runtimeTargetSnapshot{RuntimeType: "claude", Model: "claude-opus-4-6"},
			want: true,
		},
		{
			name: "reasoning effort change on same model triggers switch",
			from: runtimeTargetSnapshot{RuntimeType: "codex", Model: "gpt-5.4", ReasoningEffort: "medium"},
			to:   runtimeTargetSnapshot{RuntimeType: "codex", Model: "gpt-5.4", ReasoningEffort: "high"},
			want: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := runtimeTargetChanged(tc.from, tc.to); got != tc.want {
				t.Fatalf("runtimeTargetChanged(%+v, %+v) = %v, want %v", tc.from, tc.to, got, tc.want)
			}
		})
	}
}

func TestResolveDiagnosticModelLabel(t *testing.T) {
	t.Parallel()

	raw := []byte(`[
		{"type":"codex","status":"ready","models":[{"id":"gpt-5.4","label":"GPT-5.4"}]},
		{"type":"antigravity","status":"ready","models":[{"id":"gemini-4-neon","label":"Gemini 4 Neon"}]},
		{"type":"pi","status":"ready","models":[{"id":"localmodels-lib-qwen3/qwen3","label":"Qwen 3 32B"}]}
	]`)

	if got := resolveDiagnosticModelLabel(raw, "codex", "gpt-5.4"); got != "GPT-5.4" {
		t.Fatalf("codex label = %q, want GPT-5.4", got)
	}
	if got := resolveDiagnosticModelLabel(raw, "antigravity", "gemini-4-neon"); got != "Gemini 4 Neon" {
		t.Fatalf("antigravity label = %q, want Gemini 4 Neon", got)
	}
	if got := resolveDiagnosticModelLabel(raw, "pi", "localmodels-library/localmodels-lib-qwen3/qwen3"); got != "Qwen 3 32B" {
		t.Fatalf("pi normalized label = %q, want Qwen 3 32B", got)
	}
	if got := resolveDiagnosticModelLabel(raw, "claude", "unknown-model"); got != "" {
		t.Fatalf("unknown model label = %q, want empty", got)
	}
}
