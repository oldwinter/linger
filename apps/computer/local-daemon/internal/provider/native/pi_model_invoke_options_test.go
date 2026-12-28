package native

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"testing"
)

func TestPiRequestOptionsNeedsExtensionAndSerialization(t *testing.T) {
	t.Parallel()

	if (PiRequestOptions{}).NeedsExtension() {
		t.Fatal("empty PiRequestOptions must not require extension")
	}

	topP := 0.8
	topK := 20
	minP := 0.0
	presencePenalty := 0.5
	repetitionPenalty := 1.0
	temp := 0.7

	for _, tc := range []struct {
		name string
		opts PiRequestOptions
	}{
		{name: "top_p", opts: PiRequestOptions{TopP: &topP}},
		{name: "top_k", opts: PiRequestOptions{TopK: &topK}},
		{name: "min_p", opts: PiRequestOptions{MinP: &minP}},
		{name: "presence_penalty", opts: PiRequestOptions{PresencePenalty: &presencePenalty}},
		{name: "repetition_penalty", opts: PiRequestOptions{RepetitionPenalty: &repetitionPenalty}},
		{name: "reasoning_budget", opts: PiRequestOptions{ReasoningBudgetTokens: 96, ReasoningBudgetField: "reasoning_budget"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if !tc.opts.NeedsExtension() {
				t.Fatalf("NeedsExtension() = false for %s", tc.name)
			}
		})
	}

	scratchDir := t.TempDir()
	extPath, err := WritePiRequestOptionsExtension(scratchDir, PiRequestOptions{
		ReasoningBudgetTokens: 256,
		ReasoningBudgetField:  "reasoning_budget",
		Temperature:           &temp,
		TopP:                  &topP,
		TopK:                  &topK,
		MinP:                  &minP,
		PresencePenalty:       &presencePenalty,
		RepetitionPenalty:     &repetitionPenalty,
		MaxTokens:             1024,
	})
	if err != nil {
		t.Fatalf("WritePiRequestOptionsExtension: %v", err)
	}
	if _, err := os.Stat(extPath); err != nil {
		t.Fatalf("extension missing at %s: %v", extPath, err)
	}
	raw, err := os.ReadFile(filepath.Join(scratchDir, "structured.json"))
	if err != nil {
		t.Fatalf("read structured.json: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal structured.json: %v", err)
	}
	if decoded["reasoning_budget_tokens"] != float64(256) ||
		decoded["reasoning_budget_field"] != "reasoning_budget" ||
		decoded["temperature"] != 0.7 ||
		decoded["top_p"] != 0.8 ||
		decoded["top_k"] != float64(20) ||
		decoded["min_p"] != 0.0 ||
		decoded["presence_penalty"] != 0.5 ||
		decoded["repetition_penalty"] != 1.0 ||
		decoded["max_tokens"] != float64(1024) {
		t.Fatalf("unexpected structured.json payload: %+v", decoded)
	}
}

func TestApplyLocalOMLXRequestOptionsWiringAndCloudGuard(t *testing.T) {
	t.Parallel()

	// 1. Local oMLX Qwen3.6 fast path (effort=none or DisableThinking=true).
	fast := ApplyLocalOMLXRequestOptions(
		PiRequestOptions{},
		"localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		"omlx",
		"none",
	)
	if !fast.LocalModel ||
		fast.Temperature == nil || *fast.Temperature != 0.7 ||
		fast.TopP == nil || *fast.TopP != 0.8 ||
		fast.TopK == nil || *fast.TopK != 20 ||
		fast.MinP == nil || *fast.MinP != 0.0 ||
		fast.PresencePenalty == nil || *fast.PresencePenalty != 0.5 ||
		fast.RepetitionPenalty == nil || *fast.RepetitionPenalty != 1.0 {
		t.Fatalf("unexpected Qwen3.6 fast oMLX options: %+v", fast)
	}

	// 2. Local oMLX Qwen3.6 think path (effort=medium) preserves caller overrides.
	callerTemp := 0.25
	callerTopK := 12
	think := ApplyLocalOMLXRequestOptions(
		PiRequestOptions{
			Temperature:           &callerTemp,
			TopK:                  &callerTopK,
			ReasoningBudgetTokens: 256,
			ReasoningBudgetField:  "reasoning_budget",
		},
		"localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		"omlx",
		"medium",
	)
	if !think.LocalModel ||
		think.Temperature == nil || *think.Temperature != 0.25 ||
		think.TopP == nil || *think.TopP != 0.95 ||
		think.TopK == nil || *think.TopK != 12 ||
		think.MinP == nil || *think.MinP != 0.0 ||
		think.PresencePenalty == nil || *think.PresencePenalty != 0.0 ||
		think.RepetitionPenalty == nil || *think.RepetitionPenalty != 1.0 ||
		think.ReasoningBudgetField != "reasoning_budget" {
		t.Fatalf("unexpected Qwen3.6 think oMLX options: %+v", think)
	}

	// 3. Invalid non-finite / out-of-range caller overrides fall back cleanly to profile defaults.
	badTemp := math.NaN()
	badTopP := 3.1
	badTopK := -1
	sanitized := ApplyLocalOMLXRequestOptions(
		PiRequestOptions{Temperature: &badTemp, TopP: &badTopP, TopK: &badTopK},
		"localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		"omlx",
		"none",
	)
	if sanitized.Temperature == nil || *sanitized.Temperature != 0.7 ||
		sanitized.TopP == nil || *sanitized.TopP != 0.8 ||
		sanitized.TopK == nil || *sanitized.TopK != 20 {
		t.Fatalf("invalid overrides were not sanitized back to defaults: %+v", sanitized)
	}

	// 4. Cloud, BYOK, and external gateway models NEVER receive local oMLX samplers.
	explicitTopK := 20
	explicitMinP := 0.05
	explicitPresence := 0.5
	explicitRep := 1.05
	for _, cloudModel := range []string{
		"localmodels-byok/gpt-4o",
		"localmodels-byok/claude-3-5-sonnet-20241022",
		"localmodels-library/localmodels-byok",
		"localmodels/localmodels-byok",
		"openai/gpt-4o",
		"anthropic/claude-sonnet-4-6",
		"extgw-magpie/omlx/qwen3.6-35b",
	} {
		if IsLocalOMLXModel(cloudModel, "omlx") {
			t.Fatalf("IsLocalOMLXModel(%q, omlx) = true, want false", cloudModel)
		}
		got := ApplyLocalOMLXRequestOptions(
			PiRequestOptions{
				TopK:              &explicitTopK,
				MinP:              &explicitMinP,
				PresencePenalty:   &explicitPresence,
				RepetitionPenalty: &explicitRep,
			},
			cloudModel,
			"omlx",
			"none",
		)
		if got.LocalModel || got.Temperature != nil || got.TopP != nil ||
			got.TopK != nil || got.MinP != nil ||
			got.PresencePenalty != nil || got.RepetitionPenalty != nil {
			t.Fatalf("cloud/BYOK model %q leaked local samplers: %+v", cloudModel, got)
		}
	}
}
