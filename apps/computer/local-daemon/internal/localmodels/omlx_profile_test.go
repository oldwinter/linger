package localmodels

import (
	"encoding/json"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestResolveOMLXProfile24GBSoftCaps(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name          string
		modelID       string
		family        string
		contextWindow uint64
		wantFamily    string
		wantMaxTokens uint64
		wantDefault   string
	}{
		{
			name:          "qwen 32k uses 4096 soft cap",
			modelID:       "mlx-community/Qwen3.5-9B-oQ4e",
			contextWindow: 32768,
			wantFamily:    "qwen",
			wantMaxTokens: 4096,
			wantDefault:   "medium",
		},
		{
			name:          "qwen 64k caps well below 16384",
			modelID:       "Qwen3.6-35B-A3B-oQ3e",
			contextWindow: 65536,
			wantFamily:    "qwen",
			wantMaxTokens: 8192,
			wantDefault:   "medium",
		},
		{
			name:          "gpt-oss 32k uses 6144 soft cap",
			modelID:       "gpt-oss-20b-MXFP4-Q8",
			contextWindow: 32768,
			wantFamily:    "openai",
			wantMaxTokens: 6144,
			wantDefault:   "medium",
		},
		{
			name:          "gpt-oss 128k caps at 8192",
			modelID:       "gpt-oss-20b-MXFP4-Q8",
			contextWindow: 131072,
			wantFamily:    "openai",
			wantMaxTokens: 8192,
			wantDefault:   "medium",
		},
		{
			name:          "gemma 32k defaults low with 4096 cap",
			modelID:       "Gemma-4-26B-A4B-it-4bit",
			contextWindow: 32768,
			wantFamily:    "gemma",
			wantMaxTokens: 4096,
			wantDefault:   "low",
		},
		{
			name:          "small context window clamps to quarter with floor",
			modelID:       "Qwen3.5-4B-oQ4e",
			contextWindow: 8192,
			wantFamily:    "qwen",
			wantMaxTokens: 2048,
			wantDefault:   "medium",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			profile := ResolveOMLXProfile(tc.modelID, tc.family, tc.contextWindow)
			if profile.Family != tc.wantFamily {
				t.Fatalf("Family = %q, want %q", profile.Family, tc.wantFamily)
			}
			if profile.MaxTokens != tc.wantMaxTokens {
				t.Fatalf("MaxTokens = %d, want %d", profile.MaxTokens, tc.wantMaxTokens)
			}
			if profile.DefaultEffort != tc.wantDefault {
				t.Fatalf("DefaultEffort = %q, want %q", profile.DefaultEffort, tc.wantDefault)
			}
			if !profile.SupportsProfileSuffix {
				t.Fatal("expected SupportsProfileSuffix=true")
			}
		})
	}
}

func TestOMLXThinkingLevelMapAlwaysIncludesOffNone(t *testing.T) {
	t.Parallel()
	// Even when the catalog omits "none", oMLX maps "off" -> "none".
	tmap := OMLXThinkingLevelMap([]string{"low", "medium", "high"})
	offPtr, ok := tmap["off"]
	if !ok || offPtr == nil || *offPtr != "none" {
		t.Fatalf("tmap[off] = %#v, want \"none\"", offPtr)
	}
	for _, supported := range []string{"low", "medium", "high"} {
		if ptr := tmap[supported]; ptr == nil || *ptr != supported {
			t.Fatalf("tmap[%s] = %#v, want %q", supported, ptr, supported)
		}
	}
	if ptr := tmap["minimal"]; ptr != nil {
		t.Fatalf("tmap[minimal] = %#v, want nil", ptr)
	}
}

func TestOMLXProfileModelIDMapping(t *testing.T) {
	t.Parallel()
	if got := ResolveOMLXProfileModelID("qwen3.5-9b-oq4e", "fast"); got != "qwen3.5-9b-oq4e:fast" {
		t.Fatalf("ResolveOMLXProfileModelID fast = %q", got)
	}
	if got := ResolveOMLXProfileModelID("qwen3.5-9b-oq4e:fast", "think"); got != "qwen3.5-9b-oq4e:think" {
		t.Fatalf("ResolveOMLXProfileModelID switch fast->think = %q", got)
	}
	if got := ResolveOMLXProfileModelID("qwen3.5-9b-oq4e:think", ""); got != "qwen3.5-9b-oq4e" {
		t.Fatalf("ResolveOMLXProfileModelID clear = %q", got)
	}
	// Preserve quantization colon tags that are not fast/think profiles.
	base, profile := ParseOMLXProfileModelID("qwen3.5-9b:oq4e")
	if base != "qwen3.5-9b:oq4e" || profile != "" {
		t.Fatalf("ParseOMLXProfileModelID quant tag = (%q, %q), want unchanged base", base, profile)
	}
	if got := OMLXProfileForThinkingLevel("off"); got != OMLXProfileFast {
		t.Fatalf("OMLXProfileForThinkingLevel(off) = %q, want fast", got)
	}
	if got := OMLXProfileForThinkingLevel("high"); got != OMLXProfileThink {
		t.Fatalf("OMLXProfileForThinkingLevel(high) = %q, want think", got)
	}
	if got := OMLXProfileForThinkingLevel("medium"); got != "" {
		t.Fatalf("OMLXProfileForThinkingLevel(medium) = %q, want empty", got)
	}
}

func TestLocalProviderHeadersOnlyWindowsSetsConnectionClose(t *testing.T) {
	t.Parallel()
	winHeaders := localProviderHeadersForOS("windows")
	if winHeaders["Connection"] != "close" {
		t.Fatalf("windows headers = %+v, want Connection: close", winHeaders)
	}
	if darwinHeaders := localProviderHeadersForOS("darwin"); len(darwinHeaders) != 0 {
		t.Fatalf("darwin headers = %+v, want empty", darwinHeaders)
	}
	if linuxHeaders := localProviderHeadersForOS("linux"); len(linuxHeaders) != 0 {
		t.Fatalf("linux headers = %+v, want empty", linuxHeaders)
	}
}

func TestOMLXCacheStoreOffHeaders(t *testing.T) {
	t.Parallel()
	h := make(http.Header)
	ApplyOMLXCacheStoreOffHeader(h)
	if got := h.Get(OMLXCacheStoreHeader); got != OMLXCacheStoreOff {
		t.Fatalf("header %s = %q, want %q", OMLXCacheStoreHeader, got, OMLXCacheStoreOff)
	}

	orig := map[string]string{"X-Test": "1"}
	copied := WithOMLXCacheStoreOff(orig)
	if copied[OMLXCacheStoreHeader] != OMLXCacheStoreOff || copied["X-Test"] != "1" {
		t.Fatalf("WithOMLXCacheStoreOff = %+v", copied)
	}
	if _, mutated := orig[OMLXCacheStoreHeader]; mutated {
		t.Fatalf("orig map was mutated: %+v", orig)
	}
}

func TestSyncLocalPiProfileAppliesOMLXSoftCapAndOffNone(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	specs := []DirectPiModelSpec{
		{
			Provider:      "localmodels-lib-omlx-qwen35-9b",
			Model:         "mlx-community/Qwen3.5-9B-oQ4e",
			PiModel:       "localmodels-lib-omlx-qwen35-9b/mlx-community/Qwen3.5-9B-oQ4e",
			Name:          "Qwen3.5-9B-oQ4e",
			API:           "openai-completions",
			BaseURL:       "http://127.0.0.1:8000/v1",
			ContextTokens: 65536,
			Efforts:       []string{"low", "medium", "high"},
			DefaultEffort: "medium",
			Engine:        EngineOMLX,
			Family:        "qwen",
		},
	}

	piDir, _, err := SyncLocalPiProfile(stateDir, specs, "")
	if err != nil {
		t.Fatalf("SyncLocalPiProfile: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(piDir, "models.json"))
	if err != nil {
		t.Fatalf("read models.json: %v", err)
	}
	var doc piModelsFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("decode models.json: %v", err)
	}
	entry := doc.Providers["localmodels-lib-omlx-qwen35-9b"]
	if runtime.GOOS == "windows" {
		if entry.Headers["Connection"] != "close" {
			t.Fatalf("windows entry headers = %+v, want Connection: close", entry.Headers)
		}
	} else if len(entry.Headers) != 0 {
		t.Fatalf("non-windows entry headers = %+v, want empty", entry.Headers)
	}
	if len(entry.Models) != 1 {
		t.Fatalf("models = %+v, want 1", entry.Models)
	}
	model := entry.Models[0]
	if model.MaxTokens != 8192 {
		t.Fatalf("MaxTokens = %d, want 8192 (omlx 24GB soft cap)", model.MaxTokens)
	}
	if off := model.ThinkingLevelMap["off"]; off == nil || *off != "none" {
		t.Fatalf("ThinkingLevelMap[off] = %#v, want \"none\"", off)
	}
	if !managedPiMatchesLocalSpec(stateDir, specs[0]) {
		t.Fatal("managedPiMatchesLocalSpec = false after SyncLocalPiProfile for oMLX spec")
	}
}

func TestOMLXProfileCD06CreateRequestsAndHybridGDNDetection(t *testing.T) {
	t.Parallel()
	if !IsQwen35Model("Qwen3.5-9B-MLX-4bit", "") || !IsQwen35Model("custom-model", "qwen3_5") {
		t.Fatal("expected IsQwen35Model=true for Qwen3.5 ID and config model_type")
	}
	if IsQwen35Model("Gemma-4-26B-A4B-it-4bit", "gemma4") {
		t.Fatal("expected IsQwen35Model=false for Gemma-4")
	}
	if !IsOMLXHybridGDNModel("Qwen3.5-9B-oQ4e") || !IsOMLXHybridGDNModel("Qwen3.6-35B-A3B") || !IsOMLXHybridGDNModel("experimental-gdn-7b") {
		t.Fatal("expected IsOMLXHybridGDNModel=true for Qwen3.5/Qwen3.6/GDN models")
	}
	if IsOMLXHybridGDNModel("Gemma-4-26B-4bit") {
		t.Fatal("expected IsOMLXHybridGDNModel=false for Gemma-4")
	}
	if OMLXFastPathReasoningEffort != "none" {
		t.Fatalf("OMLXFastPathReasoningEffort = %q, want none", OMLXFastPathReasoningEffort)
	}
	profile := ResolveOMLXProfile("Qwen3.5-9B-MLX-4bit", "qwen", 32768)
	fastReq := OMLXFastPathProfileRequest(profile)
	if fastReq.Name != OMLXProfileFast || fastReq.DisplayName == "" || !fastReq.ExposeAsModel {
		t.Fatalf("invalid fast profile create request (CD-06): %+v", fastReq)
	}
	raw, err := json.Marshal(fastReq)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["display_name"] == "" || decoded["expose_as_model"] != true {
		t.Fatalf("fast profile JSON missing required CD-06 fields: %s", raw)
	}
	thinkReq := OMLXThinkPathProfileRequest(profile)
	if thinkReq.Name != OMLXProfileThink || thinkReq.DisplayName == "" || !thinkReq.ExposeAsModel {
		t.Fatalf("invalid think profile create request (CD-06): %+v", thinkReq)
	}
}

func TestOMLXFamilyProfileSamplingPresetsAndModeSelection(t *testing.T) {
	t.Parallel()

	// Qwen3.5/Qwen3.6: non-thinking uses top_k=20, top_p=0.8, mild presence_penalty=0.5;
	// thinking uses temperature=0.6, top_p=0.95, top_k=20, presence_penalty=0.0.
	qwen36 := ResolveOMLXProfile("Qwen3.6-35B-A3B-oQ3e", "qwen", 131072)
	if qwen36.FastSampling.TopK == nil || *qwen36.FastSampling.TopK != 20 {
		t.Fatalf("qwen3.6 fast top_k = %v, want 20", qwen36.FastSampling.TopK)
	}
	if qwen36.FastSampling.MinP == nil || *qwen36.FastSampling.MinP != 0.0 {
		t.Fatalf("qwen3.6 fast min_p = %v, want 0.0", qwen36.FastSampling.MinP)
	}
	if qwen36.FastSampling.PresencePenalty == nil || *qwen36.FastSampling.PresencePenalty != 0.5 {
		t.Fatalf("qwen3.6 fast presence_penalty = %v, want 0.5", qwen36.FastSampling.PresencePenalty)
	}
	if qwen36.ThinkSampling.Temperature != 0.6 || qwen36.ThinkSampling.TopP != 0.95 ||
		qwen36.ThinkSampling.TopK == nil || *qwen36.ThinkSampling.TopK != 20 ||
		qwen36.ThinkSampling.PresencePenalty == nil || *qwen36.ThinkSampling.PresencePenalty != 0.0 {
		t.Fatalf("qwen3.6 think sampling = %+v", qwen36.ThinkSampling)
	}
	if got := qwen36.SamplingForThinkingLevel("off"); got.TopP != 0.8 || got.Temperature != 0.7 {
		t.Fatalf("qwen3.6 SamplingForThinkingLevel(off) = %+v, want FastSampling", got)
	}
	if got := qwen36.SamplingForThinkingLevel("none"); got.TopP != 0.8 || got.Temperature != 0.7 {
		t.Fatalf("qwen3.6 SamplingForThinkingLevel(none) = %+v, want FastSampling", got)
	}
	for _, activeLevel := range []string{"minimal", "low", "medium", "high", "xhigh", "max", ""} {
		if got := qwen36.SamplingForThinkingLevel(activeLevel); got.TopP != 0.95 || got.Temperature != 0.6 {
			t.Fatalf("qwen3.6 SamplingForThinkingLevel(%q) = %+v, want ThinkSampling", activeLevel, got)
		}
	}

	// Non-GDN Qwen3 keeps presence_penalty=0.0 in fast mode.
	qwen3 := ResolveOMLXProfile("Qwen3-8B-4bit", "qwen", 32768)
	if qwen3.FastSampling.PresencePenalty == nil || *qwen3.FastSampling.PresencePenalty != 0.0 {
		t.Fatalf("qwen3 fast presence_penalty = %v, want 0.0", qwen3.FastSampling.PresencePenalty)
	}

	// Gemma uses Google's official temperature=1.0, top_p=0.95, top_k=64.
	gemma := ResolveOMLXProfile("Gemma-4-26B-A4B-it-4bit", "", 65536)
	if gemma.Family != "gemma" || gemma.FastSampling.Temperature != 1.0 || gemma.FastSampling.TopP != 0.95 ||
		gemma.FastSampling.TopK == nil || *gemma.FastSampling.TopK != 64 {
		t.Fatalf("gemma sampling = %+v", gemma.FastSampling)
	}

	// DeepSeek, GLM, Llama, Mistral, and unknown families resolve dedicated profiles.
	glm := ResolveOMLXProfile("GLM-4.5-Air-4bit", "", 65536)
	if glm.Family != "glm" || glm.DefaultEffort != "medium" || glm.MaxTokens != 8192 ||
		glm.FastSampling.TopK == nil || *glm.FastSampling.TopK != 40 {
		t.Fatalf("glm profile = %+v", glm)
	}
	llama := ResolveOMLXProfile("Llama-4-Scout-4bit", "", 32768)
	if llama.Family != "llama" || llama.FastSampling.Temperature != 0.6 || llama.FastSampling.MinP == nil || *llama.FastSampling.MinP != 0.05 {
		t.Fatalf("llama profile = %+v", llama)
	}
	deepseek := ResolveOMLXProfile("DeepSeek-R1-Distill-14B-4bit", "", 65536)
	if deepseek.Family != "deepseek" || deepseek.ThinkSampling.RepetitionPenalty == nil || *deepseek.ThinkSampling.RepetitionPenalty != 1.0 {
		t.Fatalf("deepseek profile = %+v", deepseek)
	}
	unknown := ResolveOMLXProfile("custom-edge-model-7b", "", 32768)
	if unknown.Family != "other" || unknown.FastSampling.TopK == nil || *unknown.FastSampling.TopK != 40 {
		t.Fatalf("unknown profile = %+v", unknown)
	}

	// Fast/Think profile requests carry extended sampling settings.
	fastReq := OMLXFastPathProfileRequest(qwen36)
	if fastReq.Settings["enable_thinking"] != false ||
		fastReq.Settings["top_k"] != 20 ||
		fastReq.Settings["min_p"] != 0.0 ||
		fastReq.Settings["presence_penalty"] != 0.5 ||
		fastReq.Settings["repetition_penalty"] != 1.0 {
		t.Fatalf("fastReq.Settings = %+v", fastReq.Settings)
	}
	thinkReq := OMLXThinkPathProfileRequest(qwen36)
	if thinkReq.Settings["enable_thinking"] != true ||
		thinkReq.Settings["top_k"] != 20 ||
		thinkReq.Settings["presence_penalty"] != 0.0 ||
		thinkReq.Settings["repetition_penalty"] != 1.0 {
		t.Fatalf("thinkReq.Settings = %+v", thinkReq.Settings)
	}

	// OMLXMergeSamplingSettings preserves explicit user overrides (including 0.0)
	// without mutating caller input and skips invalid nil overrides.
	userOverrides := map[string]any{
		"temperature": 0.0,
		"top_k":       10,
		"ignored":     nil,
	}
	merged := OMLXMergeSamplingSettings(qwen36.FastSampling, userOverrides)
	if merged["temperature"] != 0.0 || merged["top_k"] != 10 || merged["top_p"] != 0.8 || merged["presence_penalty"] != 0.5 {
		t.Fatalf("merged = %+v", merged)
	}
	if _, hasIgnored := merged["ignored"]; hasIgnored {
		t.Fatalf("merged kept nil override: %+v", merged)
	}
	if len(userOverrides) != 3 {
		t.Fatalf("userOverrides was mutated: %+v", userOverrides)
	}
}

func TestOMLXSpecPiAdapterEnablesCanDisableForBufferedStructuredOutput(t *testing.T) {
	t.Parallel()
	spec := DirectPiModelSpec{
		Provider:      "localmodels-lib-omlx-qwen36",
		Model:         "Qwen3.6-35B-A3B",
		PiModel:       "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
		API:           "openai-completions",
		BaseURL:       "http://127.0.0.1:8000/v1",
		ContextTokens: 65536,
		Efforts:       []string{"none", "low", "medium", "high"},
		DefaultEffort: "medium",
		Engine:        EngineOMLX,
		Family:        "qwen",
	}
	caps := spec.PiCapabilities()
	if !caps.Adapter.CanDisable {
		t.Fatal("expected oMLX PiCapabilities Adapter.CanDisable=true")
	}
	if off := caps.Adapter.Levels["off"]; off == nil || *off != "none" {
		t.Fatalf("oMLX Adapter.Levels[off] = %#v, want \"none\"", off)
	}
	if got := caps.InvokeThinking("medium", false, true); got != "none" {
		t.Fatalf("buffered structured InvokeThinking = %q, want \"none\"", got)
	}
	if got := caps.InvokeThinking("medium", true, true); got != "medium" {
		t.Fatalf("streaming structured InvokeThinking = %q, want \"medium\"", got)
	}
}

func TestOMLXMergeSamplingSettingsRejectsInvalidBoundsAndNonFiniteFloats(t *testing.T) {
	t.Parallel()

	qwen36 := ResolveOMLXProfile("Qwen3.6-35B-A3B-oQ3e", "qwen", 131072)
	invalidOverrides := map[string]any{
		"temperature":        float32(math.NaN()),
		"top_p":              3.1,
		"top_k":              -0.5,
		"min_p":              float64(math.Inf(1)),
		"presence_penalty":   -2.5,
		"repetition_penalty": 0.0,
		"extra_nan32":        float32(math.NaN()),
		"extra_inf32":        float32(math.Inf(-1)),
		"extra_nan64":        math.NaN(),
		"extra_inf64":        math.Inf(1),
	}
	merged := OMLXMergeSamplingSettings(qwen36.FastSampling, invalidOverrides)

	// Every invalid override must be rejected so defaults remain intact and JSON marshaling succeeds.
	if merged["temperature"] != 0.7 {
		t.Fatalf("temperature = %v, want default 0.7", merged["temperature"])
	}
	if merged["top_p"] != 0.8 {
		t.Fatalf("top_p = %v, want default 0.8", merged["top_p"])
	}
	if merged["top_k"] != 20 {
		t.Fatalf("top_k = %v, want default 20", merged["top_k"])
	}
	if merged["min_p"] != 0.0 {
		t.Fatalf("min_p = %v, want default 0.0", merged["min_p"])
	}
	if merged["presence_penalty"] != 0.5 {
		t.Fatalf("presence_penalty = %v, want default 0.5", merged["presence_penalty"])
	}
	if merged["repetition_penalty"] != 1.0 {
		t.Fatalf("repetition_penalty = %v, want default 1.0", merged["repetition_penalty"])
	}
	for _, badKey := range []string{"extra_nan32", "extra_inf32", "extra_nan64", "extra_inf64"} {
		if _, exists := merged[badKey]; exists {
			t.Fatalf("non-finite key %q survived into merged map: %+v", badKey, merged)
		}
	}
	if _, err := json.Marshal(merged); err != nil {
		t.Fatalf("json.Marshal(merged) failed (non-finite float leaked): %v", err)
	}

	// Explicitly check top_k: -1, float32(-0.5), 1.5, and out-of-range temperature/top_p/repetition_penalty.
	for _, badTopK := range []any{-1, int64(-1), -0.5, float32(-0.5), 1.5, float32(math.NaN()), "20"} {
		out := OMLXMergeSamplingSettings(qwen36.FastSampling, map[string]any{"top_k": badTopK})
		if out["top_k"] != 20 {
			t.Fatalf("top_k=%#v produced %#v, want default 20", badTopK, out["top_k"])
		}
	}
	// Valid top_k=0 and float64(12) integer overrides are accepted and normalized to int.
	zeroOut := OMLXMergeSamplingSettings(qwen36.FastSampling, map[string]any{"top_k": 0})
	if zeroOut["top_k"] != 0 {
		t.Fatalf("top_k=0 produced %#v, want 0", zeroOut["top_k"])
	}
	floatIntOut := OMLXMergeSamplingSettings(qwen36.FastSampling, map[string]any{"top_k": float64(12)})
	if floatIntOut["top_k"] != 12 {
		t.Fatalf("top_k=12.0 produced %#v, want int(12)", floatIntOut["top_k"])
	}
}
