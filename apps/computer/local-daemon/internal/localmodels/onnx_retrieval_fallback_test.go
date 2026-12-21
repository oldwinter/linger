package localmodels

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestSyncONNXRetrievalFallbackDescriptorLifecycleAndOMLXPrecedence(t *testing.T) {
	stateDir := t.TempDir()
	descPath := filepath.Join(stateDir, omlxRuntimeDescriptorFilename)
	keyPath := filepath.Join(stateDir, onnxRetrievalAPIKeyFilename)

	// 1. When oMLX is absent and ONNX models are installed, writes v1 descriptor with 0600 api_key_file and NO chat_model.
	written, err := SyncONNXRetrievalFallbackDescriptor(ONNXRetrievalFallbackOptions{
		StateDirectory: stateDir,
		BaseURL:        "http://127.0.0.1:41234",
		APIKey:         "onnx-secret-token-1",
		EmbeddingModel: "qwen3-embedding-0.6b-onnx",
		RerankModel:    "qwen3-reranker-0.6b-onnx",
		OMLXActive:     false,
	})
	if err != nil || !written {
		t.Fatalf("SyncONNXRetrievalFallbackDescriptor write: written=%v err=%v", written, err)
	}
	raw, err := os.ReadFile(descPath)
	if err != nil {
		t.Fatalf("read descriptor: %v", err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal descriptor: %v", err)
	}
	if doc["version"] != float64(1) || doc["provider"] != onnxRetrievalProviderTag || doc["base_url"] != "http://127.0.0.1:41234" {
		t.Fatalf("unexpected descriptor content: %+v", doc)
	}
	if doc["embedding_model"] != "qwen3-embedding-0.6b-onnx" || doc["rerank_model"] != "qwen3-reranker-0.6b-onnx" {
		t.Fatalf("unexpected model fields: %+v", doc)
	}
	if _, hasChat := doc["chat_model"]; hasChat {
		t.Fatalf("ONNX fallback descriptor must omit chat_model: %+v", doc)
	}
	if _, hasDecision := doc["decision_model"]; hasDecision {
		t.Fatalf("ONNX fallback descriptor must omit decision_model: %+v", doc)
	}
	if doc["api_key_file"] != keyPath {
		t.Fatalf("api_key_file = %v, want %q", doc["api_key_file"], keyPath)
	}
	keyRaw, err := os.ReadFile(keyPath)
	if err != nil || strings.TrimSpace(string(keyRaw)) != "onnx-secret-token-1" {
		t.Fatalf("unexpected api key file: content=%q err=%v", string(keyRaw), err)
	}
	if runtime.GOOS != "windows" {
		info, _ := os.Stat(descPath)
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("descriptor mode = %o, want 0600", info.Mode().Perm())
		}
	}

	// 2. Removing ONNX models cleans up the ONNX-owned descriptor and key file.
	written, err = SyncONNXRetrievalFallbackDescriptor(ONNXRetrievalFallbackOptions{
		StateDirectory: stateDir,
		OMLXActive:     false,
	})
	if err != nil || written {
		t.Fatalf("cleanup expected written=false err=nil, got written=%v err=%v", written, err)
	}
	if _, statErr := os.Stat(descPath); !os.IsNotExist(statErr) {
		t.Fatalf("expected ONNX descriptor removed on uninstall, statErr=%v", statErr)
	}

	// 3. When an oMLX-owned descriptor exists, ONNX fallback NEVER overwrites or deletes it.
	omlxDoc := `{"version":1,"base_url":"http://127.0.0.1:8000","chat_model":"qwen3-8b","embedding_model":"Qwen3-Embedding-0.6B"}`
	if err := os.WriteFile(descPath, []byte(omlxDoc), 0o600); err != nil {
		t.Fatalf("write omlx descriptor: %v", err)
	}
	written, err = SyncONNXRetrievalFallbackDescriptor(ONNXRetrievalFallbackOptions{
		StateDirectory: stateDir,
		BaseURL:        "http://127.0.0.1:41234",
		APIKey:         "onnx-secret-token-2",
		EmbeddingModel: "qwen3-embedding-0.6b-onnx",
		OMLXActive:     false,
	})
	if err != nil || written {
		t.Fatalf("must not overwrite oMLX descriptor: written=%v err=%v", written, err)
	}
	after, _ := os.ReadFile(descPath)
	if string(after) != omlxDoc {
		t.Fatalf("oMLX descriptor was modified: got %s", string(after))
	}
}
