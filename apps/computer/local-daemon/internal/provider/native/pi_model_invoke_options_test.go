package native

import (
	"encoding/json"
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
