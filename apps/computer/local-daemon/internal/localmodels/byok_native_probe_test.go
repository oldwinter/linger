package localmodels

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync/atomic"
	"testing"
)

func TestByokNativeProbeOllamaListAndTest(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models":
			_, _ = w.Write([]byte(`{"object":"list","data":[{"id":"qwen3:14b","object":"model"},{"id":"llama3.2:latest","object":"model"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/ps":
			_, _ = w.Write([]byte(`{
				"models": [{
					"name": "qwen3:14b",
					"model": "qwen3:14b",
					"size": 9663676416,
					"size_vram": 9126805504,
					"expires_at": "2026-12-12T20:00:00Z",
					"context_length": 32768,
					"details": {
						"family": "qwen3",
						"parameter_size": "14.8B",
						"quantization_level": "Q4_K_M"
					}
				}]
			}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/tags":
			_, _ = w.Write([]byte(`{
				"models": [
					{"name":"qwen3:14b","size":9663676416,"details":{"family":"qwen3","parameter_size":"14.8B","quantization_level":"Q4_K_M"}},
					{"name":"llama3.2:latest","size":2147483648,"details":{"family":"llama","parameter_size":"3.2B","quantization_level":"Q4_K_M"}}
				]
			}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/show":
			var req struct {
				Model string `json:"model"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			if req.Model == "qwen3:14b" {
				_, _ = w.Write([]byte(`{
					"capabilities": ["completion", "tools", "thinking"],
					"details": {"family": "qwen3", "parameter_size": "14.8B", "quantization_level": "Q4_K_M"},
					"model_info": {
						"general.architecture": "qwen3",
						"qwen3.context_length": 131072
					}
				}`))
				return
			}
			_, _ = w.Write([]byte(`{
				"capabilities": ["completion"],
				"details": {"family": "llama", "parameter_size": "3.2B", "quantization_level": "Q4_K_M"},
				"model_info": {
					"general.architecture": "llama",
					"llama.context_length": 131072
				}
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	ep := ByokEndpoint{
		Protocol: "openai-chat",
		BaseURL:  srv.URL,
		Path:     "/v1",
		Endpoint: "/chat/completions",
		Private:  true,
	}

	list, err := ListByokModels(context.Background(), srv.Client(), ep)
	if err != nil {
		t.Fatalf("ListByokModels failed: %v", err)
	}
	if list.DetectedBackend != "ollama" {
		t.Fatalf("expected detected_backend=ollama, got %q", list.DetectedBackend)
	}
	if len(list.Models) != 2 {
		t.Fatalf("expected 2 models, got %d", len(list.Models))
	}
	var qwen, llama *int
	for i := range list.Models {
		if list.Models[i].ID == "qwen3:14b" {
			idx := i
			qwen = &idx
		}
		if list.Models[i].ID == "llama3.2:latest" {
			idx := i
			llama = &idx
		}
	}
	if qwen == nil || llama == nil {
		t.Fatalf("expected both qwen3:14b and llama3.2:latest, got %+v", list.Models)
	}
	qm := list.Models[*qwen]
	if qm.State != "loaded" {
		t.Fatalf("expected qwen3:14b state=loaded, got %q", qm.State)
	}
	if qm.VramBytes == nil || *qm.VramBytes != 9126805504 {
		t.Fatalf("expected qwen3:14b vram_bytes=9126805504, got %v", qm.VramBytes)
	}
	if qm.LoadedContextWindow == nil || *qm.LoadedContextWindow != 32768 {
		t.Fatalf("expected loaded_context_window=32768, got %v", qm.LoadedContextWindow)
	}
	if qm.MaxContextWindow == nil || *qm.MaxContextWindow != 131072 {
		t.Fatalf("expected max_context_window=131072, got %v", qm.MaxContextWindow)
	}
	if qm.Quantization != "Q4_K_M" {
		t.Fatalf("expected quantization=Q4_K_M, got %q", qm.Quantization)
	}
	if qm.Architecture != "qwen3" {
		t.Fatalf("expected architecture=qwen3, got %q", qm.Architecture)
	}
	if !slices.Contains(qm.Capabilities, "tools") || !slices.Contains(qm.Capabilities, "thinking") {
		t.Fatalf("expected capabilities [tools, thinking], got %v", qm.Capabilities)
	}
	if qm.ExpiresAt != "2026-12-12T20:00:00Z" {
		t.Fatalf("expected expires_at, got %q", qm.ExpiresAt)
	}

	lm := list.Models[*llama]
	if lm.State != "not_loaded" {
		t.Fatalf("expected llama3.2:latest state=not_loaded, got %q", lm.State)
	}

	// Verify single-model probe used by TestByok.
	testEP := ep
	testEP.ModelID = "qwen3:14b"
	backend, modelInfo := probeByokNativeModelInfo(context.Background(), srv.Client(), testEP)
	if backend != "ollama" || modelInfo == nil || modelInfo.VramBytes == nil || *modelInfo.VramBytes != 9126805504 {
		t.Fatalf("unexpected probeByokNativeModelInfo: backend=%q info=%+v", backend, modelInfo)
	}
}

func TestByokNativeProbeLMStudio(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/models":
			_, _ = w.Write([]byte(`{"object":"list","data":[{"id":"qwen2.5-coder-14b-instruct","object":"model"}]}`))
		case "/api/v0/models":
			_, _ = w.Write([]byte(`{
				"data": [{
					"id": "qwen2.5-coder-14b-instruct",
					"object": "model",
					"type": "llm",
					"publisher": "lmstudio-community",
					"arch": "qwen2",
					"quantization": "Q4_K_M",
					"state": "loaded",
					"max_context_length": 131072,
					"loaded_context_length": 32768
				}]
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	ep := ByokEndpoint{
		Protocol: "openai-chat",
		BaseURL:  srv.URL,
		Path:     "/v1",
		Endpoint: "/chat/completions",
		Private:  true,
	}

	list, err := ListByokModels(context.Background(), srv.Client(), ep)
	if err != nil {
		t.Fatalf("ListByokModels failed: %v", err)
	}
	if list.DetectedBackend != "lmstudio" {
		t.Fatalf("expected detected_backend=lmstudio, got %q", list.DetectedBackend)
	}
	if len(list.Models) != 1 {
		t.Fatalf("expected 1 model, got %d", len(list.Models))
	}
	got := list.Models[0]
	if got.State != "loaded" {
		t.Fatalf("expected state=loaded, got %q", got.State)
	}
	if got.LoadedContextWindow == nil || *got.LoadedContextWindow != 32768 {
		t.Fatalf("expected loaded_context_window=32768, got %v", got.LoadedContextWindow)
	}
	if got.MaxContextWindow == nil || *got.MaxContextWindow != 131072 {
		t.Fatalf("expected max_context_window=131072, got %v", got.MaxContextWindow)
	}
	if got.Publisher != "lmstudio-community" {
		t.Fatalf("expected publisher=lmstudio-community, got %q", got.Publisher)
	}
	if got.Architecture != "qwen2" {
		t.Fatalf("expected arch=qwen2, got %q", got.Architecture)
	}
	if got.ModelType != "llm" {
		t.Fatalf("expected model_type=llm, got %q", got.ModelType)
	}
}

func TestByokNativeProbeLlamaPropsAndPublicHostSSRFGuard(t *testing.T) {
	var nativeHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/models":
			_, _ = w.Write([]byte(`{"object":"list","data":[{"id":"local-llama","object":"model"}]}`))
		case "/props":
			nativeHits.Add(1)
			_, _ = w.Write([]byte(`{
				"total_slots": 4,
				"build_info": "b5120-abcdef",
				"default_generation_settings": {"n_ctx": 65536},
				"modalities": {"vision": true, "audio": true}
			}`))
		case "/api/ps", "/api/tags", "/api/show", "/api/v0/models":
			nativeHits.Add(1)
			http.NotFound(w, r)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 1. Public host (Private: false) must NEVER fire any native probe!
	publicEP := ByokEndpoint{
		Protocol: "openai-chat",
		BaseURL:  srv.URL,
		Path:     "/v1",
		Endpoint: "/chat/completions",
		Private:  false,
	}
	pubList, err := ListByokModels(context.Background(), srv.Client(), publicEP)
	if err != nil {
		t.Fatalf("ListByokModels(public) failed: %v", err)
	}
	if nativeHits.Load() != 0 {
		t.Fatalf("expected ZERO native probes on public endpoint, got %d", nativeHits.Load())
	}
	if pubList.DetectedBackend != "" {
		t.Fatalf("expected empty detected_backend on public endpoint, got %q", pubList.DetectedBackend)
	}

	// 2. Private host harvests llama.cpp /props modalities, n_ctx, and build_info.
	privateEP := publicEP
	privateEP.Private = true
	privList, err := ListByokModels(context.Background(), srv.Client(), privateEP)
	if err != nil {
		t.Fatalf("ListByokModels(private) failed: %v", err)
	}
	if privList.DetectedBackend != "llamacpp" {
		t.Fatalf("expected detected_backend=llamacpp, got %q", privList.DetectedBackend)
	}
	if len(privList.Models) != 1 {
		t.Fatalf("expected 1 model, got %d", len(privList.Models))
	}
	m := privList.Models[0]
	if m.LoadedContextWindow == nil || *m.LoadedContextWindow != 65536 {
		t.Fatalf("expected loaded_context_window=65536 from /props, got %v", m.LoadedContextWindow)
	}
	if m.BuildInfo != "b5120-abcdef" {
		t.Fatalf("expected build_info=b5120-abcdef, got %q", m.BuildInfo)
	}
	if !slices.Contains(m.Capabilities, "vision") || !slices.Contains(m.Capabilities, "audio") {
		t.Fatalf("expected modalities [vision, audio], got %v", m.Capabilities)
	}
}
