package multimodal

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func newTestCustomRepoServer(t *testing.T, repos map[string]map[string][]byte) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if strings.HasPrefix(p, "/api/models/") && strings.Contains(p, "/tree/") {
			rest := strings.TrimPrefix(p, "/api/models/")
			repo, _, _ := strings.Cut(rest, "/tree/")
			files, ok := repos[repo]
			if !ok {
				http.NotFound(w, r)
				return
			}
			out := make([]map[string]any, 0, len(files))
			for rel, data := range files {
				sum := sha256.Sum256(data)
				out = append(out, map[string]any{
					"type": "file",
					"path": rel,
					"size": len(data),
					"lfs": map[string]any{
						"size": len(data),
						"oid":  hex.EncodeToString(sum[:]),
					},
				})
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(out)
			return
		}
		if strings.Contains(p, "/resolve/") {
			trimmed := strings.TrimPrefix(p, "/")
			repo, rest, ok := strings.Cut(trimmed, "/resolve/")
			if !ok {
				http.NotFound(w, r)
				return
			}
			_, rel, ok := strings.Cut(rest, "/")
			if !ok {
				http.NotFound(w, r)
				return
			}
			files, ok := repos[repo]
			if !ok {
				http.NotFound(w, r)
				return
			}
			data, ok := files[rel]
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write(data)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestCustomModelsProbeRemoteLocalImportAndAirgap(t *testing.T) {
	_, _ = airgap.SetEnabled(false, "test-init", false)
	t.Cleanup(func() { _, _ = airgap.SetEnabled(false, "test-cleanup", false) })

	repoSrv := newTestCustomRepoServer(t, map[string]map[string][]byte{
		"BAAI/bge-m3-onnx": {
			"model.onnx":  []byte(strings.Repeat("ONNXWEIGHT", 64)),
			"config.json": []byte(`{"dim":1024}`),
		},
	})

	stateDir := t.TempDir()
	baseDir := filepath.Join(stateDir, "models")
	toolsDir := filepath.Join(stateDir, "tools")
	ledger := &networkactivity.Ledger{}

	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           stateDir,
		BaseDirectory:            baseDir,
		ToolsDirectory:           toolsDir,
		HFEndpoint:               repoSrv.URL,
		AllowUnsupportedPlatform: true,
		ActivityLedger:           ledger,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	// 1. Read-only list before anything is written must not create custom-models.json.
	initial, err := mgr.ListCustomModels(context.Background())
	if err != nil {
		t.Fatalf("ListCustomModels: %v", err)
	}
	if len(initial) != 0 {
		t.Fatalf("expected empty custom models, got %+v", initial)
	}
	if _, statErr := os.Stat(filepath.Join(stateDir, "multimodal", "custom-models.json")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("read-only list must not create custom-models.json, statErr=%v", statErr)
	}

	// 2. Built-in IDs are strictly protected.
	if _, err := ValidateCustomModelID("pp-ocrv6-medium"); err == nil {
		t.Fatal("expected built-in model ID to be rejected")
	}
	if _, _, err := mgr.RemoveCustomModel(context.Background(), CustomModelRemoveRequest{ModelID: "lx-kokoro-v1.1-multi"}); err == nil {
		t.Fatal("expected built-in audio model removal via custom API to be rejected")
	}

	// 3. Probe remote repository detects ONNX + embedding + onnx-runtime and records transfer bytes.
	probe, err := mgr.ProbeCustomModel(context.Background(), CustomModelProbeRequest{
		RepoID: "BAAI/bge-m3-onnx",
		Source: "huggingface",
	})
	if err != nil {
		t.Fatalf("ProbeCustomModel: %v", err)
	}
	if probe.DetectedFormat != "onnx" || probe.SuggestedCategory != "embedding" || probe.SuggestedEngine != "onnx-runtime" || !probe.HasWeights {
		t.Fatalf("unexpected probe result: %+v", probe)
	}

	// 4. Local directory import registers read-only reference and never deletes user's folder on remove.
	userDir := filepath.Join(t.TempDir(), "my-local-asr")
	if err := os.MkdirAll(userDir, 0o700); err != nil {
		t.Fatalf("mkdir userDir: %v", err)
	}
	weightFile := filepath.Join(userDir, "encoder.int8.onnx")
	if err := os.WriteFile(weightFile, []byte("USER_LOCAL_WEIGHTS"), 0o600); err != nil {
		t.Fatalf("write weightFile: %v", err)
	}
	if err := os.WriteFile(filepath.Join(userDir, "tokens.txt"), []byte("a\nb\n"), 0o600); err != nil {
		t.Fatalf("write tokens: %v", err)
	}

	imported, allAfterImport, err := mgr.InstallCustomModel(context.Background(), CustomModelInstallRequest{
		Mode:      "local_import",
		LocalPath: userDir,
		Category:  "asr",
		Name:      "User Sherpa ASR",
		ModelID:   "custom-user-asr",
	})
	if err != nil {
		t.Fatalf("InstallCustomModel(local_import): %v", err)
	}
	if imported == nil || imported.ID != "custom-user-asr" || imported.Origin != "local_import" || imported.DeletesFilesOnRemove {
		t.Fatalf("unexpected imported model: %+v", imported)
	}
	if len(allAfterImport) != 1 {
		t.Fatalf("expected 1 custom model, got %d", len(allAfterImport))
	}

	// Remove local_import: userDir & weights MUST survive intact!
	rmRes, allAfterRemove, err := mgr.RemoveCustomModel(context.Background(), CustomModelRemoveRequest{
		ModelID: "custom-user-asr",
	})
	if err != nil {
		t.Fatalf("RemoveCustomModel(local_import): %v", err)
	}
	if !rmRes.Removed || rmRes.DeletedFiles || len(allAfterRemove) != 0 {
		t.Fatalf("unexpected remove result: %+v remaining=%d", rmRes, len(allAfterRemove))
	}
	data, readErr := os.ReadFile(weightFile)
	if readErr != nil || string(data) != "USER_LOCAL_WEIGHTS" {
		t.Fatalf("user's original weight file was damaged or deleted: err=%v data=%q", readErr, string(data))
	}

	// 5. Air-Gapped Mode blocks BOTH remote probe and remote install at 0B before spawning Python.
	_, _ = airgap.SetEnabled(true, "test", false)
	if _, err := mgr.ProbeCustomModel(context.Background(), CustomModelProbeRequest{
		RepoID: "BAAI/bge-m3-onnx",
		Source: "huggingface",
	}); err == nil {
		t.Fatal("expected ProbeCustomModel to fail under airgap")
	} else {
		var mmErr *ManagerActionError
		if !errors.As(err, &mmErr) || mmErr.Code != airgap.ErrorCodeBlocked {
			t.Fatalf("expected AIRGAP_BLOCKED, got %v", err)
		}
	}
	if _, _, err := mgr.InstallCustomModel(context.Background(), CustomModelInstallRequest{
		Mode:   "remote",
		RepoID: "BAAI/bge-m3-onnx",
		Source: "huggingface",
	}); err == nil {
		t.Fatal("expected remote InstallCustomModel to fail under airgap")
	} else {
		var mmErr *ManagerActionError
		if !errors.As(err, &mmErr) || mmErr.Code != airgap.ErrorCodeBlocked {
			t.Fatalf("expected AIRGAP_BLOCKED, got %v", err)
		}
	}
	// Local import MUST still work while Air-Gapped Mode is enabled (zero network)!
	if _, _, err := mgr.InstallCustomModel(context.Background(), CustomModelInstallRequest{
		Mode:      "local_import",
		LocalPath: userDir,
		ModelID:   "custom-offline-ok",
	}); err != nil {
		t.Fatalf("expected local_import to succeed under airgap, got %v", err)
	}
}
