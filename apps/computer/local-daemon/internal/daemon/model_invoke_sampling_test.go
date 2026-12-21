package daemon

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestInvalidModelInvokeRequestValidatesTemperatureAndMaxTokens(t *testing.T) {
	t.Parallel()

	base := modelInvokeRequest{
		InvokeID:        "inv-1",
		Mode:            provider.ModelInvokeText,
		ReasoningEffort: "none",
		Input:           "hello",
	}
	validTemp := 0.2
	req := base
	req.Temperature = &validTemp
	req.MaxTokens = 512
	if reason := invalidModelInvokeRequest(req); reason != "" {
		t.Fatalf("valid sampling request rejected: %q", reason)
	}

	for _, badTemp := range []float64{-0.1, 2.01, math.NaN(), math.Inf(1)} {
		tVal := badTemp
		bad := base
		bad.Temperature = &tVal
		if reason := invalidModelInvokeRequest(bad); reason == "" {
			t.Fatalf("invalid temperature %v was accepted", badTemp)
		}
	}

	for _, badMax := range []int{-1, 131073} {
		bad := base
		bad.MaxTokens = badMax
		if reason := invalidModelInvokeRequest(bad); reason == "" {
			t.Fatalf("invalid max_tokens %d was accepted", badMax)
		}
	}
}

func TestPiShouldDisableThinkingMatchesEnableThinkingLocalModels(t *testing.T) {
	t.Parallel()

	const sparkModel = "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M"
	d := &Daemon{
		localModels: &fakeLocalModelPiSpecProvider{
			piDir: "/tmp/managed-pi",
			specs: map[string]localmodels.DirectPiModelSpec{
				sparkModel: {
					Provider:      "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m",
					Model:         "Spark-X2.6-4B-Q4_K_M",
					PiModel:       sparkModel,
					Name:          "Spark-X2.6 4B (Q4_K_M)",
					Efforts:       []string{"low", "medium", "high"},
					DefaultEffort: "low",
				},
			},
		},
	}

	if !d.piShouldDisableThinking("pi", sparkModel, "none", "low") {
		t.Fatal("expected piShouldDisableThinking=true when requesting none on Spark-X2.6")
	}
	if d.piShouldDisableThinking("pi", sparkModel, "low", "low") {
		t.Fatal("expected piShouldDisableThinking=false when requesting low on Spark-X2.6")
	}
	if d.piShouldDisableThinking("pi", "localmodels-byok/gpt-5.4", "none", "none") {
		t.Fatal("expected piShouldDisableThinking=false for BYOK model")
	}
	if d.piShouldDisableThinking("codex", sparkModel, "none", "none") {
		t.Fatal("expected piShouldDisableThinking=false for non-Pi runtime")
	}
}

func TestWritePiRequestOptionsExtensionSerializesSamplingAndDisableThinking(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	temp := 0.2
	extPath, err := native.WritePiRequestOptionsExtension(dir, native.PiRequestOptions{
		Temperature:     &temp,
		MaxTokens:       512,
		DisableThinking: true,
	})
	if err != nil {
		t.Fatalf("WritePiRequestOptionsExtension: %v", err)
	}
	if _, err := os.Stat(extPath); err != nil {
		t.Fatalf("extension file missing: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "structured.json"))
	if err != nil {
		t.Fatalf("read structured.json: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal structured.json: %v", err)
	}
	if decoded["temperature"] != 0.2 || decoded["max_tokens"] != float64(512) || decoded["disable_thinking"] != true {
		t.Fatalf("unexpected structured.json payload: %+v", decoded)
	}
	if _, hasSchema := decoded["schema"]; hasSchema {
		t.Fatalf("text/options-only structured.json unexpectedly included schema: %+v", decoded)
	}
}
