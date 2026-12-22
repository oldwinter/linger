package daemon

import (
	"encoding/json"
	"math"
	"os"
	"os/exec"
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

func TestFilterModelInvokeTemperatureBlocksNonPiAndFixedTempReasoningModels(t *testing.T) {
	t.Parallel()

	v := 0.27
	for _, allowed := range []struct {
		runtime         string
		model           string
		requestedEffort string
		resolvedEffort  string
		disableThinking bool
	}{
		{"pi", "localmodels-lib-spark/Spark-X2.6-4B", "low", "low", false},
		{"pi", "ollama/qwen3:4b", "low", "low", false},
		{"pi", "localmodels-byok/gpt-4o", "low", "low", false},
		{"pi", "localmodels-byok/claude-3-5-sonnet-20241022", "low", "low", false},
		{"pi", "localmodels-byok/claude-sonnet-4-6", "none", "off", false},
	} {
		if got := filterModelInvokeTemperature(allowed.runtime, allowed.model, allowed.requestedEffort, allowed.resolvedEffort, allowed.disableThinking, &v); got == nil || *got != 0.27 {
			t.Fatalf("filterModelInvokeTemperature(%+v) = %v, want 0.27", allowed, got)
		}
	}
	for _, blocked := range []struct {
		runtime         string
		model           string
		requestedEffort string
		resolvedEffort  string
		disableThinking bool
	}{
		{"pi", "localmodels-byok/o3", "none", "off", false},
		{"pi", "openai/o3-mini", "none", "off", false},
		{"pi", "o1-preview", "none", "off", false},
		{"pi", "openai/o4-mini", "none", "off", false},
		{"pi", "localmodels-byok/gpt-5-mini", "none", "off", false},
		{"pi", "localmodels-byok/gpt-5-nano", "none", "off", false},
		{"pi", "openai/gpt-5.4", "none", "off", false},
		{"pi", "localmodels-byok/claude-opus-4-7", "none", "off", true},
		{"pi", "anthropic/claude-opus-4.7", "low", "low", false},
		{"pi", "localmodels-byok/claude-sonnet-4-6", "low", "low", false},
		{"pi", "localmodels-byok/claude-sonnet-4-6", "", "", false},
		{"pi", "localmodels-byok/deepseek-reasoner", "none", "off", false},
		{"pi", "localmodels-byok/unknown-cloud-v1", "none", "off", false},
		{"claude", "claude-sonnet-4-6", "none", "off", false},
		{"codex", "gpt-5.4", "none", "off", false},
	} {
		if got := filterModelInvokeTemperature(blocked.runtime, blocked.model, blocked.requestedEffort, blocked.resolvedEffort, blocked.disableThinking, &v); got != nil {
			t.Fatalf("filterModelInvokeTemperature(%+v) = %v, want nil", blocked, *got)
		}
	}
}

func TestPiStructuredOutputExtensionEmitsSingleClampedTokenCapField(t *testing.T) {
	t.Parallel()

	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available in PATH")
	}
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
	thinkingDir := t.TempDir()
	thinkingExtPath, err := native.WritePiRequestOptionsExtension(thinkingDir, native.PiRequestOptions{
		Temperature:     &temp,
		MaxTokens:       512,
		DisableThinking: false,
	})
	if err != nil {
		t.Fatalf("WritePiRequestOptionsExtension (thinking): %v", err)
	}
	fileURLJSON, err := json.Marshal("file://" + filepath.ToSlash(extPath))
	if err != nil {
		t.Fatalf("marshal file url: %v", err)
	}
	thinkingFileURLJSON, err := json.Marshal("file://" + filepath.ToSlash(thinkingExtPath))
	if err != nil {
		t.Fatalf("marshal thinking file url: %v", err)
	}
	script := `
import register from ` + string(fileURLJSON) + `;
import registerThinking from ` + string(thinkingFileURLJSON) + `;
const handlers = {};
register({ on(name, fn) { handlers[name] = fn; } });
const thinkingHandlers = {};
registerThinking({ on(name, fn) { thinkingHandlers[name] = fn; } });
const withCompletionCap = handlers.before_provider_request({
  payload: { model: "spark", max_completion_tokens: 8192, reasoning_effort: "high" }
});
const withBothCapsLowerMax = handlers.before_provider_request({
  payload: { model: "spark", max_tokens: 128, max_completion_tokens: 8192 }
});
const withLowerExistingCap = handlers.before_provider_request({
  payload: { model: "spark", max_tokens: 256 }
});
const withNoExistingCap = handlers.before_provider_request({
  payload: { model: "spark" }
});
const withGpt5Mini = handlers.before_provider_request({
  payload: { model: "gpt-5-mini" }
});
const withClaudeOpus47 = handlers.before_provider_request({
  payload: { model: "claude-opus-4-7", temperature: 0.7 }
});
const withClaudeThinkingEnabled = thinkingHandlers.before_provider_request({
  payload: { model: "claude-sonnet-4-6", thinking: { type: "enabled" }, temperature: 0.7 }
});
const withClaudeDefaultThinking = thinkingHandlers.before_provider_request({
  payload: { model: "claude-sonnet-4-6" }
});
process.stdout.write(JSON.stringify({
  withCompletionCap,
  withBothCapsLowerMax,
  withLowerExistingCap,
  withNoExistingCap,
  withGpt5Mini,
  withClaudeOpus47,
  withClaudeThinkingEnabled,
  withClaudeDefaultThinking,
}));
`
	cmd := exec.Command(nodeBin, "--input-type=module", "-e", script)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("node execution failed: %v\n%s", err, string(out))
	}
	var res struct {
		WithCompletionCap         map[string]any `json:"withCompletionCap"`
		WithBothCapsLowerMax      map[string]any `json:"withBothCapsLowerMax"`
		WithLowerExistingCap      map[string]any `json:"withLowerExistingCap"`
		WithNoExistingCap         map[string]any `json:"withNoExistingCap"`
		WithGpt5Mini              map[string]any `json:"withGpt5Mini"`
		WithClaudeOpus47          map[string]any `json:"withClaudeOpus47"`
		WithClaudeThinkingEnabled map[string]any `json:"withClaudeThinkingEnabled"`
		WithClaudeDefaultThinking map[string]any `json:"withClaudeDefaultThinking"`
	}
	if err := json.Unmarshal(out, &res); err != nil {
		t.Fatalf("unmarshal node output: %v (%s)", err, string(out))
	}
	if res.WithCompletionCap["max_completion_tokens"] != float64(512) {
		t.Fatalf("max_completion_tokens = %v, want 512", res.WithCompletionCap["max_completion_tokens"])
	}
	if _, hasMaxTokens := res.WithCompletionCap["max_tokens"]; hasMaxTokens {
		t.Fatalf("payload must not contain both max_completion_tokens and max_tokens: %+v", res.WithCompletionCap)
	}
	if _, hasEffort := res.WithCompletionCap["reasoning_effort"]; hasEffort {
		t.Fatalf("disable_thinking must delete conflicting reasoning_effort: %+v", res.WithCompletionCap)
	}
	// P2-3: When payload carries both max_tokens=128 and max_completion_tokens=8192 with cap=512,
	// minimum across all three positive ceilings (128) must win without raising 128 to 512.
	if res.WithBothCapsLowerMax["max_completion_tokens"] != float64(128) {
		t.Fatalf("both-caps max_completion_tokens = %v, want 128", res.WithBothCapsLowerMax["max_completion_tokens"])
	}
	if _, hasMaxTokens := res.WithBothCapsLowerMax["max_tokens"]; hasMaxTokens {
		t.Fatalf("both-caps payload must emit single cap field: %+v", res.WithBothCapsLowerMax)
	}
	if res.WithLowerExistingCap["max_tokens"] != float64(256) {
		t.Fatalf("existing lower max_tokens=256 must not be raised: %+v", res.WithLowerExistingCap)
	}
	if _, hasCompletion := res.WithLowerExistingCap["max_completion_tokens"]; hasCompletion {
		t.Fatalf("unexpected max_completion_tokens when max_tokens used: %+v", res.WithLowerExistingCap)
	}
	if res.WithNoExistingCap["max_tokens"] != float64(512) {
		t.Fatalf("default max_tokens = %v, want 512", res.WithNoExistingCap["max_tokens"])
	}
	// P1-2: Fixed-temperature GPT-5, Claude Opus 4.7, and thinking-enabled Claude omit/strip temperature.
	for name, payload := range map[string]map[string]any{
		"gpt-5-mini":              res.WithGpt5Mini,
		"claude-opus-4-7":         res.WithClaudeOpus47,
		"claude-thinking-enabled": res.WithClaudeThinkingEnabled,
		"claude-default-thinking": res.WithClaudeDefaultThinking,
	} {
		if _, hasTemp := payload["temperature"]; hasTemp {
			t.Fatalf("%s payload must omit temperature: %+v", name, payload)
		}
	}
}
