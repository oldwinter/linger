package localmodels

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestOMLXSnapshotModelsStatusFilteringClampingPinningAndRuntimeJSON(t *testing.T) {
	const apiKey = "sk-omlx-contract-secret-123"
	var (
		mu              sync.Mutex
		settingsPatches = map[string][]map[string]any{}
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.URL.Path == "/v1/models/status":
			_, _ = w.Write([]byte(`{
				"models": [
					{
						"id": "Qwen3.5-9B-MLX-4bit",
						"owned_by": "Qwen",
						"model_type": "llm",
						"config_model_type": "qwen3_5",
						"loaded": true,
						"is_loading": false,
						"is_pinned": true,
						"max_model_len": 262144,
						"actual_size": 5800000000,
						"estimated_size": 5600000000,
						"quantization": "4bit"
					},
					{
						"id": "Qwen3.5-4B-MLX-4bit",
						"owned_by": "Qwen",
						"model_type": "vlm",
						"loaded": false,
						"is_loading": false,
						"max_model_len": 262144,
						"estimated_size": 2500000000,
						"quantization": "4bit"
					},
					{
						"id": "Loading-Model-8B",
						"model_type": "llm",
						"loaded": false,
						"is_loading": true,
						"max_model_len": 32768,
						"resident_estimated_size": 4800000000
					},
					{
						"id": "Qwen3-Embedding-0.6B-8bit",
						"model_type": "embedding",
						"loaded": true,
						"is_pinned": false,
						"actual_size": 680000000
					},
					{
						"id": "Qwen3-Reranker-0.6B-4bit",
						"model_type": "reranker",
						"loaded": false,
						"pinned": false,
						"estimated_size": 420000000
					},
					{
						"id": "Huge-Embedding-7B",
						"model_type": "embedding",
						"loaded": false,
						"estimated_size": 4500000000
					},
					{"id": "Kokoro-TTS", "model_type": "audio_tts", "loaded": false},
					{"id": "Whisper-Large", "model_type": "audio_stt", "loaded": false},
					{"id": "Speech2Speech", "model_type": "audio_sts", "loaded": false},
					{"id": "DeepSeek-OCR", "model_type": "ocr", "loaded": false},
					{"id": "MarkItDown-Doc", "model_type": "markitdown", "loaded": false}
				]
			}`))
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/settings"):
			var patch map[string]any
			_ = json.NewDecoder(r.Body).Decode(&patch)
			modelID := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/admin/api/models/"), "/settings")
			mu.Lock()
			settingsPatches[modelID] = append(settingsPatches[modelID], patch)
			mu.Unlock()
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	descPath := filepath.Join(stateDir, "local-models", "omlx-runtime.json")
	keyFile := filepath.Join(stateDir, "local-models", "omlx-api-key")
	clock := newTestClock(time.Date(2026, 12, 7, 16, 10, 0, 0, time.UTC))

	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:               srv.URL,
		APIKey:                apiKey,
		APIKeyFile:            keyFile,
		TotalMemoryBytes:      24 << 30,
		RuntimeDescriptorPath: descPath,
		Now:                   clock.Now,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	snap, specs, err := backend.Snapshot(context.Background(), clock.Now())
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	if len(snap.Models) != 3 {
		t.Fatalf("expected only 3 llm/vlm models (non-LLM filtered out), got %d: %+v", len(snap.Models), snap.Models)
	}
	if len(specs) != 1 {
		t.Fatalf("expected only 1 DirectPiModelSpec for loaded model, got %d: %+v", len(specs), specs)
	}

	// Verify 9B loaded model: clamped 262144 -> 32768, actual_size, pinned, endpoint set.
	m9b := modelState(snap, "Qwen3.5-9B-MLX-4bit")
	if m9b == nil || m9b.State != "loaded" || m9b.ContextTokens != 32768 || m9b.MemoryBytes != 5800000000 || m9b.Endpoint == nil {
		t.Fatalf("unexpected 9B model row: %+v", m9b)
	}
	if !backend.IsModelPinned("Qwen3.5-9B-MLX-4bit") {
		t.Fatal("expected IsModelPinned=true for Qwen3.5-9B-MLX-4bit")
	}

	// Verify 4B idle VLM model: Vision=true, state=idle, clamped 262144 -> 65536, endpoint nil.
	m4b := modelState(snap, "Qwen3.5-4B-MLX-4bit")
	if m4b == nil || m4b.State != "idle" || !m4b.Vision || m4b.ContextTokens != 65536 || m4b.MemoryBytes != 2500000000 || m4b.Endpoint != nil {
		t.Fatalf("unexpected 4B VLM row: %+v", m4b)
	}

	// Verify loading model state.
	mLoad := modelState(snap, "Loading-Model-8B")
	if mLoad == nil || mLoad.State != "loading" || mLoad.Endpoint != nil {
		t.Fatalf("unexpected loading row: %+v", mLoad)
	}

	// Pool.UsedBytes includes loaded LLM (5.8GB) + loaded embedding (0.68GB) = 6.48GB, NOT idle 4B.
	if len(snap.Pools) != 1 || snap.Pools[0].UsedBytes != 6480000000 {
		t.Fatalf("unexpected Pool.UsedBytes: %+v", snap.Pools)
	}

	// DirectPiModelSpec carries in-memory APIKey (json:"-"), never serialized.
	if specs[0].APIKey != apiKey {
		t.Fatal("expected DirectPiModelSpec.APIKey populated")
	}
	rawSpec, _ := json.Marshal(specs[0])
	if strings.Contains(string(rawSpec), apiKey) {
		t.Fatalf("DirectPiModelSpec leaked APIKey into JSON: %s", rawSpec)
	}
	piDir, _, err := SyncLocalPiProfile(stateDir, specs, "")
	if err != nil {
		t.Fatalf("SyncLocalPiProfile: %v", err)
	}
	modelsRaw, err := os.ReadFile(filepath.Join(piDir, "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(modelsRaw), apiKey) {
		t.Fatal("SyncLocalPiProfile did not write in-memory DirectPiModelSpec.APIKey")
	}
	if !managedPiMatchesLocalSpec(stateDir, specs[0]) {
		t.Fatal("managedPiMatchesLocalSpec returned false for matching in-memory APIKey")
	}

	// CD-09: lightweight <= 2 GiB embedding & reranker auto-pinned; 4.5 GiB embedding skipped.
	mu.Lock()
	embPatches := settingsPatches["Qwen3-Embedding-0.6B-8bit"]
	rerankPatches := settingsPatches["Qwen3-Reranker-0.6B-4bit"]
	hugePatches := settingsPatches["Huge-Embedding-7B"]
	mu.Unlock()
	if len(embPatches) != 1 || embPatches[0]["is_pinned"] != true {
		t.Fatalf("expected auto-pin for 0.6B embedding, got %+v", embPatches)
	}
	if len(rerankPatches) != 1 || rerankPatches[0]["is_pinned"] != true {
		t.Fatalf("expected auto-pin for 0.6B reranker, got %+v", rerankPatches)
	}
	if len(hugePatches) != 0 {
		t.Fatalf("expected > 2 GiB embedding NOT to be auto-pinned, got %+v", hugePatches)
	}

	// Verify atomic 0600 omlx-runtime.json exact v1 schema & decision_model fallback to chat_model.
	descBytes, err := os.ReadFile(descPath)
	if err != nil {
		t.Fatalf("read omlx-runtime.json: %v", err)
	}
	if runtime.GOOS != "windows" {
		info, statErr := os.Stat(descPath)
		if statErr != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("omlx-runtime.json mode = %v (err=%v), want 0600", info.Mode().Perm(), statErr)
		}
	}
	var descMap map[string]any
	if err := json.Unmarshal(descBytes, &descMap); err != nil {
		t.Fatalf("decode omlx-runtime.json: %v", err)
	}
	for _, key := range []string{"version", "base_url", "api_key", "api_key_file", "chat_model", "embedding_model", "rerank_model", "decision_model", "updated_at"} {
		if _, ok := descMap[key]; !ok {
			t.Fatalf("omlx-runtime.json missing key %q: %s", key, descBytes)
		}
	}
	if descMap["version"] != float64(1) ||
		descMap["base_url"] != srv.URL ||
		descMap["api_key"] != apiKey ||
		descMap["api_key_file"] != keyFile ||
		descMap["chat_model"] != "Qwen3.5-9B-MLX-4bit" ||
		descMap["embedding_model"] != "Qwen3-Embedding-0.6B-8bit" ||
		descMap["rerank_model"] != "Qwen3-Reranker-0.6B-4bit" ||
		descMap["decision_model"] != "Qwen3.5-9B-MLX-4bit" ||
		descMap["updated_at"] != "2026-12-07T16:10:00Z" {
		t.Fatalf("unexpected omlx-runtime.json content: %+v", descMap)
	}

	// Second Snapshot with identical catalog does NOT rewrite updated_at or re-pin.
	clock.Advance(2 * time.Minute)
	if _, _, err := backend.Snapshot(context.Background(), clock.Now()); err != nil {
		t.Fatalf("second Snapshot: %v", err)
	}
	secondBytes, err := os.ReadFile(descPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(secondBytes) != string(descBytes) {
		t.Fatalf("omlx-runtime.json unexpectedly rewritten on unchanged snapshot:\nbefore=%s\nafter=%s", descBytes, secondBytes)
	}
	mu.Lock()
	embCount := len(settingsPatches["Qwen3-Embedding-0.6B-8bit"])
	mu.Unlock()
	if embCount != 1 {
		t.Fatalf("expected auto-pin attempted once per model, got %d", embCount)
	}

	// Explicit MaxContextTokens override & 64 GiB host bypass clamping.
	if got := clampOMLXContextTokens(262144, 24<<30, 5800000000, "Qwen3.5-9B-MLX-4bit", "", 131072); got != 131072 {
		t.Fatalf("override clamp = %d, want 131072", got)
	}
	if got := clampOMLXContextTokens(262144, 64<<30, 5800000000, "Qwen3.5-9B-MLX-4bit", "", 0); got != 262144 {
		t.Fatalf("64GB clamp = %d, want 262144", got)
	}
}

func TestOMLXLoadableBackendUnload202And400AndModelSourceWithoutKit(t *testing.T) {
	var (
		mu              sync.Mutex
		loaded          = map[string]bool{"Qwen3.5-9B-MLX-4bit": false, "Gemma-4-9B-4bit": false}
		adminLoad401    = false
		v1LoadHits      atomic.Int32
		unloadMode      = "200"
		statusPollsLeft = 0
		a8PatchHits     atomic.Int32
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.URL.Path == "/v1/models/status":
			mu.Lock()
			if statusPollsLeft > 0 {
				statusPollsLeft--
				if statusPollsLeft == 0 {
					loaded["Qwen3.5-9B-MLX-4bit"] = false
				}
			}
			qLoaded := loaded["Qwen3.5-9B-MLX-4bit"]
			gLoaded := loaded["Gemma-4-9B-4bit"]
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{
					{"id": "Qwen3.5-9B-MLX-4bit", "model_type": "llm", "loaded": qLoaded, "max_model_len": 262144, "actual_size": 5800000000, "estimated_size": 5800000000},
					{"id": "Gemma-4-9B-4bit", "model_type": "llm", "loaded": gLoaded, "max_model_len": 32768, "actual_size": 5200000000, "estimated_size": 5200000000},
				},
			})
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/settings"):
			_, _ = w.Write([]byte(`{"qwen35_ane_prefill_enabled":false}`))
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
			var patch map[string]any
			_ = json.NewDecoder(r.Body).Decode(&patch)
			if patch["a8_prefill_enabled"] == true {
				a8PatchHits.Add(1)
				// Return 422 on older mock builds to prove graceful skip never blocks load.
				http.Error(w, `{"detail":"unsupported"}`, http.StatusUnprocessableEntity)
				return
			}
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/load"):
			modelID := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/admin/api/models/"), "/load")
			mu.Lock()
			reject := adminLoad401
			if !reject {
				loaded[modelID] = true
			}
			mu.Unlock()
			if reject {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`{"status":"loaded"}`))
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/v1/models/") && strings.HasSuffix(r.URL.Path, "/load"):
			modelID := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/v1/models/"), "/load")
			v1LoadHits.Add(1)
			mu.Lock()
			loaded[modelID] = true
			mu.Unlock()
			_, _ = w.Write([]byte(`{"status":"loaded"}`))
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/unload"):
			modelID := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/admin/api/models/"), "/unload")
			mu.Lock()
			mode := unloadMode
			switch mode {
			case "400-not-loaded":
				mu.Unlock()
				http.Error(w, `{"detail":"Model is not loaded"}`, http.StatusBadRequest)
				return
			case "400-bad":
				mu.Unlock()
				http.Error(w, `{"detail":"SECRET_INTERNAL_ERROR"}`, http.StatusBadRequest)
				return
			case "404":
				mu.Unlock()
				http.NotFound(w, r)
				return
			case "202-drain":
				statusPollsLeft = 2
				mu.Unlock()
				w.WriteHeader(http.StatusAccepted)
				_, _ = w.Write([]byte(`{"status":"draining"}`))
				return
			case "202-stuck":
				loaded[modelID] = true
				statusPollsLeft = 0
				mu.Unlock()
				w.WriteHeader(http.StatusAccepted)
				_, _ = w.Write([]byte(`{"status":"draining"}`))
				return
			default:
				loaded[modelID] = false
				mu.Unlock()
				_, _ = w.Write([]byte(`{"status":"unloaded"}`))
				return
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:            srv.URL,
		APIKey:             "test-token",
		TotalMemoryBytes:   24 << 30,
		UnloadPollInterval: 10 * time.Millisecond,
		UnloadDrainTimeout: 120 * time.Millisecond,
		HostCPUBrandString: "Apple M5 Max",
	})
	if err != nil {
		t.Fatal(err)
	}

	stateDir := t.TempDir()
	lib := New(Options{
		Tool:           nil,
		StateDirectory: stateDir,
		Backends:       []LocalModelBackend{backend},
	})
	t.Cleanup(lib.Close)

	if !lib.HasAnySource() {
		t.Fatal("expected Library.HasAnySource() == true with OMLXBackend and nil Tool")
	}

	snap := lib.Refresh(context.Background())
	qwen := modelState(snap, "Qwen3.5-9B-MLX-4bit")
	gemma := modelState(snap, "Gemma-4-9B-4bit")
	if qwen == nil || qwen.State != "idle" || gemma == nil || gemma.State != "idle" {
		t.Fatalf("expected idle models initially, got qwen=%+v gemma=%+v", qwen, gemma)
	}

	// WillLoad returns true for idle standby oMLX model without legacy Tool.
	if !lib.WillLoad(qwen.PiModel) {
		t.Fatal("expected WillLoad(idle oMLX) == true")
	}

	// EnsureLoaded wakes standby Qwen3.5 via LoadableBackend (even when a8_prefill returns 422).
	if err := lib.EnsureLoaded(context.Background(), qwen.PiModel); err != nil {
		t.Fatalf("EnsureLoaded(idle oMLX): %v", err)
	}
	if runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" && a8PatchHits.Load() != 1 {
		t.Fatalf("expected 1 a8_prefill_enabled attempt on darwin/arm64, got %d", a8PatchHits.Load())
	}
	if lib.WillLoad(qwen.PiModel) {
		t.Fatal("expected WillLoad(loaded oMLX) == false")
	}

	// Ensure platform helper skips non-darwin/arm64 and non-Qwen3.5 cleanly.
	beforeA8 := a8PatchHits.Load()
	if err := backend.ensureQwen35A8PrefillForPlatform(context.Background(), "Qwen3.5-9B-MLX-4bit", "", "linux", "amd64"); err != nil {
		t.Fatalf("non-darwin EnsureQwen35A8Prefill err: %v", err)
	}
	if err := backend.ensureQwen35A8PrefillForPlatform(context.Background(), "Gemma-4-9B-4bit", "", "darwin", "arm64"); err != nil {
		t.Fatalf("non-qwen EnsureQwen35A8Prefill err: %v", err)
	}
	if a8PatchHits.Load() != beforeA8 {
		t.Fatal("EnsureQwen35A8Prefill should not send PUT for linux/amd64 or non-Qwen3.5")
	}

	// Admin 401 on /admin/api/models/{id}/load falls back cleanly to /v1/models/{id}/load.
	mu.Lock()
	adminLoad401 = true
	mu.Unlock()
	if err := lib.EnsureLoadedByID(context.Background(), gemma.ID); err != nil {
		t.Fatalf("EnsureLoadedByID fallback /v1/models/{id}/load: %v", err)
	}
	if v1LoadHits.Load() != 1 {
		t.Fatalf("v1LoadHits = %d, want 1", v1LoadHits.Load())
	}

	// P0-2: ModelSource switches to local mode cleanly without closed-source localmodels kit.
	ms := NewModelSource(ModelSourceOptions{
		StateDirectory: stateDir,
		Library:        lib,
	})
	t.Cleanup(ms.Close)
	status, err := ms.Apply(context.Background(), ModelSourceApply{
		Mode:         "local",
		LocalModelID: qwen.ID,
	})
	if err != nil {
		t.Fatalf("ModelSource.Apply(local) without legacy Tool: %v", err)
	}
	if status.Mode != "local" || status.Runtime != "pi" || status.RuntimeModel != qwen.PiModel {
		t.Fatalf("unexpected ModelSource status: %+v", status)
	}

	// CD-13: UnloadModel 404 and 400 ("not loaded") are idempotent nil; unrelated 400 errors without leaking body.
	mu.Lock()
	unloadMode = "404"
	mu.Unlock()
	if err := backend.UnloadModel(context.Background(), qwen.ID); err != nil {
		t.Fatalf("UnloadModel 404 = %v, want nil", err)
	}
	mu.Lock()
	unloadMode = "400-not-loaded"
	mu.Unlock()
	if err := backend.UnloadModel(context.Background(), qwen.ID); err != nil {
		t.Fatalf("UnloadModel 400 not loaded = %v, want nil", err)
	}
	mu.Lock()
	unloadMode = "400-bad"
	mu.Unlock()
	if err := backend.UnloadModel(context.Background(), qwen.ID); err == nil || strings.Contains(err.Error(), "SECRET_INTERNAL_ERROR") {
		t.Fatalf("UnloadModel 400 bad = %v, want sanitized error", err)
	}

	// CD-13: HTTP 202 async draining polls /v1/models/status until loaded == false.
	mu.Lock()
	unloadMode = "202-drain"
	mu.Unlock()
	if err := backend.UnloadModel(context.Background(), qwen.ID); err != nil {
		t.Fatalf("UnloadModel 202 drain = %v, want nil", err)
	}
	mu.Lock()
	stillLoaded := loaded["Qwen3.5-9B-MLX-4bit"]
	unloadMode = "202-stuck"
	mu.Unlock()
	if stillLoaded {
		t.Fatal("UnloadModel returned before async 202 drain reached loaded == false")
	}
	if err := backend.UnloadModel(context.Background(), qwen.ID); err == nil {
		t.Fatal("expected UnloadModel 202 drain timeout error when model stays loaded")
	}

	// ServeArgs blocks --base-path, --api-key, --no-hf-cache in ExtraArgs.
	for _, bad := range []string{"--base-path=/tmp/x", "--api-key=leak", "--no-hf-cache"} {
		if err := (OMLXConfig{ExtraArgs: []string{bad}}).Validate(); err == nil {
			t.Fatalf("expected ExtraArgs %q to be rejected", bad)
		}
	}
}

func TestOMLXWarmupPrefixForkedForHybridGDN(t *testing.T) {
	var prompts []string
	var cacheHeaders []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			MaxTokens int `json:"max_tokens"`
			Messages  []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.MaxTokens != 1 || len(body.Messages) != 2 {
			t.Errorf("unexpected warmup payload: %+v", body)
		}
		prompts = append(prompts, body.Messages[1].Content)
		cacheHeaders = append(cacheHeaders, r.Header.Get(OMLXCacheStoreHeader))
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"1","choices":[{"message":{"role":"assistant","content":"ok"}}]}`))
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	if err := backend.WarmupPrefixForked(context.Background(), "Qwen3.5-9B-MLX-4bit", "STATIC-SYS"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(prompts, []string{"a", "b"}) {
		t.Fatalf("GDN forked prompts = %v, want [a b]", prompts)
	}
	if !slices.Equal(cacheHeaders, []string{"", ""}) {
		t.Fatalf("expected empty X-oMLX-Cache-Store headers during warmup, got %v", cacheHeaders)
	}

	prompts = nil
	if err := backend.WarmupPrefixForked(context.Background(), "Gemma-4-26B-4bit", "STATIC-SYS"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(prompts, []string{"."}) {
		t.Fatalf("non-GDN prompts = %v, want [.]", prompts)
	}
}
