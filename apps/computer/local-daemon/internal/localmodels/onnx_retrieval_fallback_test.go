package localmodels

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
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
		OwnerID:        "inst-lifecycle",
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

	// 2. Removing ONNX models cleans up the ONNX-owned descriptor and key file for the matching owner.
	written, err = SyncONNXRetrievalFallbackDescriptor(ONNXRetrievalFallbackOptions{
		StateDirectory: stateDir,
		OwnerID:        "inst-lifecycle",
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

func TestSyncONNXRetrievalFallbackNeverOverwritesConcurrentOMLXPublish(t *testing.T) {
	stateDir := t.TempDir()
	descPath := filepath.Join(stateDir, omlxRuntimeDescriptorFilename)
	keyPath := filepath.Join(stateDir, onnxRetrievalAPIKeyFilename)

	// Reproduce the opts.Now interleaving: while ONNX fallback sync is in flight,
	// oMLX publishes its v1 descriptor before ONNX writes to disk.
	omlxDesc := OMLXRuntimeDescriptor{
		Version:        1,
		BaseURL:        "http://127.0.0.1:8000",
		ChatModel:      "qwen3-8b",
		EmbeddingModel: "Qwen3-Embedding-0.6B",
		UpdatedAt:      "2026-12-22T00:00:00Z",
	}
	written, err := SyncONNXRetrievalFallbackDescriptor(ONNXRetrievalFallbackOptions{
		StateDirectory: stateDir,
		BaseURL:        "http://127.0.0.1:41234",
		APIKey:         "onnx-secret-race",
		EmbeddingModel: "qwen3-embedding-0.6b-onnx",
		OMLXActive:     false,
		Now: func() time.Time {
			if pubWrote, pubErr := publishOMLXRuntimeDescriptor(descPath, omlxDesc, true); pubErr != nil || !pubWrote {
				t.Errorf("interleaved publishOMLXRuntimeDescriptor failed: wrote=%v err=%v", pubWrote, pubErr)
			}
			return time.Date(2026, 12, 22, 0, 0, 1, 0, time.UTC)
		},
	})
	if err != nil {
		t.Fatalf("SyncONNXRetrievalFallbackDescriptor err=%v", err)
	}
	if written {
		t.Fatal("ONNX fallback MUST NOT overwrite an interleaved oMLX descriptor")
	}
	raw, err := os.ReadFile(descPath)
	if err != nil {
		t.Fatalf("read descriptor: %v", err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal descriptor: %v", err)
	}
	if doc["base_url"] != "http://127.0.0.1:8000" || doc["provider"] != nil {
		t.Fatalf("expected oMLX descriptor preserved on disk, got %+v", doc)
	}

	// RevokeONNXRetrievalFallbackDescriptor must NEVER delete an oMLX-owned descriptor.
	if err := RevokeONNXRetrievalFallbackDescriptor(stateDir, "inst-1"); err != nil {
		t.Fatalf("RevokeONNXRetrievalFallbackDescriptor: %v", err)
	}
	if _, err := os.Stat(descPath); err != nil {
		t.Fatalf("oMLX descriptor must survive ONNX revoke: %v", err)
	}

	// When oMLX stops, revokeOMLXRuntimeDescriptor removes oMLX's descriptor so ONNX can take over.
	if err := revokeOMLXRuntimeDescriptor(descPath); err != nil {
		t.Fatalf("revokeOMLXRuntimeDescriptor: %v", err)
	}
	if _, err := os.Stat(descPath); !os.IsNotExist(err) {
		t.Fatalf("expected oMLX descriptor removed on stop, err=%v", err)
	}

	// ONNX now publishes with OwnerID, then oMLX comes back online even with contentChanged=false
	// (simulating unchanged cached descriptor) and MUST reclaim disk & remove stale onnx key.
	written, err = SyncONNXRetrievalFallbackDescriptor(ONNXRetrievalFallbackOptions{
		StateDirectory: stateDir,
		BaseURL:        "http://127.0.0.1:41234",
		APIKey:         "onnx-secret-takeover",
		EmbeddingModel: "qwen3-embedding-0.6b-onnx",
		OwnerID:        "inst-1",
		OMLXActive:     false,
	})
	if err != nil || !written {
		t.Fatalf("ONNX takeover failed: written=%v err=%v", written, err)
	}
	reclaimed, err := publishOMLXRuntimeDescriptor(descPath, omlxDesc, false)
	if err != nil || !reclaimed {
		t.Fatalf("expected oMLX to reclaim ONNX-owned descriptor even when contentChanged=false: reclaimed=%v err=%v", reclaimed, err)
	}
	if _, err := os.Stat(keyPath); !os.IsNotExist(err) {
		t.Fatalf("expected stale onnx-retrieval-api-key removed when oMLX reclaimed descriptor, err=%v", err)
	}
	raw, _ = os.ReadFile(descPath)
	doc = nil
	_ = json.Unmarshal(raw, &doc)
	if doc["base_url"] != "http://127.0.0.1:8000" || doc["provider"] != nil {
		t.Fatalf("expected reclaimed oMLX descriptor on disk, got %+v", doc)
	}

	// Concurrent -race stress: parallel ONNX syncs + oMLX publishes must leave valid JSON and end with oMLX when oMLX wins last.
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				_, _ = SyncONNXRetrievalFallbackDescriptor(ONNXRetrievalFallbackOptions{
					StateDirectory: stateDir,
					BaseURL:        "http://127.0.0.1:41234",
					APIKey:         "onnx-race-token",
					EmbeddingModel: "qwen3-embedding-0.6b-onnx",
					OwnerID:        "inst-race",
				})
				_, _ = publishOMLXRuntimeDescriptor(descPath, omlxDesc, false)
			}
		}()
	}
	wg.Wait()
	if _, err := publishOMLXRuntimeDescriptor(descPath, omlxDesc, true); err != nil {
		t.Fatalf("final publishOMLXRuntimeDescriptor: %v", err)
	}
	raw, err = os.ReadFile(descPath)
	if err != nil {
		t.Fatalf("read final descriptor: %v", err)
	}
	doc = nil
	if err := json.Unmarshal(raw, &doc); err != nil || doc["base_url"] != "http://127.0.0.1:8000" {
		t.Fatalf("corrupted or wrong final descriptor: err=%v doc=%+v", err, doc)
	}
}

func TestRevokeONNXRetrievalFallbackRequiresExactNonEmptyOwnerID(t *testing.T) {
	stateDir := t.TempDir()
	descPath := filepath.Join(stateDir, omlxRuntimeDescriptorFilename)
	keyPath := filepath.Join(stateDir, onnxRetrievalAPIKeyFilename)

	// Legacy ONNX descriptor without owner_id MUST stay untouched when current instance closes or syncs empty.
	legacyDoc := `{"version":1,"provider":"onnx-runtime","base_url":"http://127.0.0.1:41234","api_key_file":"` + keyPath + `","embedding_model":"qwen3-embedding-0.6b-onnx"}`
	if err := os.WriteFile(descPath, []byte(legacyDoc), 0o600); err != nil {
		t.Fatalf("write legacy descriptor: %v", err)
	}
	if err := os.WriteFile(keyPath, []byte("legacy-token\n"), 0o600); err != nil {
		t.Fatalf("write legacy key: %v", err)
	}

	if err := RevokeONNXRetrievalFallbackDescriptor(stateDir, "inst-current"); err != nil {
		t.Fatalf("RevokeONNXRetrievalFallbackDescriptor: %v", err)
	}
	if _, err := os.Stat(descPath); err != nil {
		t.Fatalf("legacy ownerless descriptor MUST NOT be deleted by current instance revoke: %v", err)
	}
	if _, err := os.Stat(keyPath); err != nil {
		t.Fatalf("legacy key file MUST NOT be deleted by current instance revoke: %v", err)
	}

	// Empty caller ownerID MUST NOT revoke anything either.
	if err := RevokeONNXRetrievalFallbackDescriptor(stateDir, ""); err != nil {
		t.Fatalf("RevokeONNXRetrievalFallbackDescriptor empty owner: %v", err)
	}
	if _, err := os.Stat(descPath); err != nil {
		t.Fatalf("empty caller ownerID MUST NOT delete legacy descriptor: %v", err)
	}

	// Sync cleanup with non-matching / legacy owner MUST also leave legacy descriptor untouched.
	written, err := SyncONNXRetrievalFallbackDescriptor(ONNXRetrievalFallbackOptions{
		StateDirectory: stateDir,
		OwnerID:        "inst-current",
		OMLXActive:     false,
	})
	if err != nil || written {
		t.Fatalf("SyncONNXRetrievalFallbackDescriptor cleanup: written=%v err=%v", written, err)
	}
	if _, err := os.Stat(descPath); err != nil {
		t.Fatalf("legacy ownerless descriptor MUST NOT be deleted by current instance sync cleanup: %v", err)
	}
}
