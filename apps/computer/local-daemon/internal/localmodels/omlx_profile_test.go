package localmodels

import (
	"encoding/json"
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
