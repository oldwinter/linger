package multimodal

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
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
		PythonPath:               resolveArbiterTestPython3(t),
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

	// 6. Owner length cap unified at 96 chars across all layers.
	if _, err := ValidateCustomRepoID(strings.Repeat("a", 96) + "/repo"); err != nil {
		t.Fatalf("expected 96-char owner to be valid, got %v", err)
	}
	if _, err := ValidateCustomRepoID(strings.Repeat("a", 97) + "/repo"); err == nil {
		t.Fatal("expected 97-char owner to be rejected")
	}
}

func TestCustomModelCancelAfterInstallPreservesWeightsAndRejectsInvalidMode(t *testing.T) {
	_, _ = airgap.SetEnabled(false, "test-init", false)
	t.Cleanup(func() { _, _ = airgap.SetEnabled(false, "test-cleanup", false) })

	weightsPayload := []byte(strings.Repeat("FINISHED_CUSTOM_ONNX", 64))
	repoSrv := newTestCustomRepoServer(t, map[string]map[string][]byte{
		"org/completed-onnx": {
			"weights.onnx": weightsPayload,
		},
	})

	stateDir := t.TempDir()
	baseDir := filepath.Join(stateDir, "models")
	toolsDir := filepath.Join(stateDir, "tools")

	settled := make(chan error, 1)
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           stateDir,
		BaseDirectory:            baseDir,
		ToolsDirectory:           toolsDir,
		PythonPath:               resolveArbiterTestPython3(t),
		HFEndpoint:               repoSrv.URL,
		AllowUnsupportedPlatform: true,
		OnAsyncActionSettled: func(_ ManagerActionRequest, err error) {
			select {
			case settled <- err:
			default:
			}
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	if _, _, err := mgr.InstallCustomModel(context.Background(), CustomModelInstallRequest{
		Mode:    "remote",
		RepoID:  "org/completed-onnx",
		Source:  "huggingface",
		ModelID: "custom-completed-onnx",
	}); err != nil {
		t.Fatalf("InstallCustomModel(remote): %v", err)
	}
	select {
	case setErr := <-settled:
		if setErr != nil {
			t.Fatalf("remote install settled with error: %v", setErr)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for remote custom install to finish")
	}

	weightsPath := filepath.Join(baseDir, "multimodal", "custom", "custom-completed-onnx", "weights.onnx")
	if got, err := os.ReadFile(weightsPath); err != nil || string(got) != string(weightsPayload) {
		t.Fatalf("expected installed weights.onnx before cancel, err=%v", err)
	}

	// Cancel arriving AFTER completion MUST keep weights.onnx and registry entry intact!
	cancelRes, modelsAfterCancel, err := mgr.RemoveCustomModel(context.Background(), CustomModelRemoveRequest{
		ModelID:    "custom-completed-onnx",
		Mode:       "cancel",
		CancelOnly: true,
	})
	if err != nil {
		t.Fatalf("RemoveCustomModel(cancel): %v", err)
	}
	if cancelRes.Removed || cancelRes.DeletedFiles || cancelRes.Cancelled || !cancelRes.AlreadyInstalled {
		t.Fatalf("expected removed=false deleted_files=false cancelled=false already_installed=true, got %+v", cancelRes)
	}
	if len(modelsAfterCancel) != 1 || !modelsAfterCancel[0].Installed {
		t.Fatalf("expected custom model to remain registered & installed after cancel, got %+v", modelsAfterCancel)
	}
	if got, err := os.ReadFile(weightsPath); err != nil || string(got) != string(weightsPayload) {
		t.Fatalf("cancel must not delete installed weights.onnx: err=%v", err)
	}

	// Unknown mode or conflicting mode=remove + cancel_only=true MUST fail closed and never delete.
	if _, _, err := mgr.RemoveCustomModel(context.Background(), CustomModelRemoveRequest{
		ModelID: "custom-completed-onnx",
		Mode:    "unknown_mode",
	}); err == nil {
		t.Fatal("expected unknown mode to fail closed")
	}
	if _, _, err := mgr.RemoveCustomModel(context.Background(), CustomModelRemoveRequest{
		ModelID:    "custom-completed-onnx",
		Mode:       "remove",
		CancelOnly: true,
	}); err == nil {
		t.Fatal("expected conflicting mode=remove + cancel_only=true to fail closed")
	}
	if _, err := os.Stat(weightsPath); err != nil {
		t.Fatalf("failed closed validation must preserve weights.onnx: %v", err)
	}
}

func TestProbeCustomModelMidFlightAirgapRecordsReceivedBytes(t *testing.T) {
	_, _ = airgap.SetEnabled(false, "test-init", false)
	t.Cleanup(func() { _, _ = airgap.SetEnabled(false, "test-cleanup", false) })

	firstChunkSent := make(chan struct{})
	clientClosed := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", fmt.Sprintf("%d", 32768))
		w.WriteHeader(http.StatusOK)
		// Send 16,384 bytes valid JSON prefix then hold connection open until airgap cuts it off.
		chunk := "[" + strings.Repeat(" ", 16383)
		_, _ = w.Write([]byte(chunk))
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		select {
		case <-firstChunkSent:
		default:
			close(firstChunkSent)
		}
		select {
		case <-r.Context().Done():
			select {
			case <-clientClosed:
			default:
				close(clientClosed)
			}
		case <-time.After(10 * time.Second):
		}
	}))
	t.Cleanup(srv.Close)

	stateDir := t.TempDir()
	ledger := &networkactivity.Ledger{}
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           stateDir,
		BaseDirectory:            filepath.Join(stateDir, "models"),
		ToolsDirectory:           filepath.Join(stateDir, "tools"),
		PythonPath:               resolveArbiterTestPython3(t),
		HFEndpoint:               srv.URL,
		AllowUnsupportedPlatform: true,
		ActivityLedger:           ledger,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	// Prewarm extraction so the airgap timer measures pure probe streaming.
	if err := mgr.PrewarmExtracted(); err != nil {
		t.Fatalf("PrewarmExtracted: %v", err)
	}

	probeErrCh := make(chan error, 1)
	go func() {
		_, pErr := mgr.ProbeCustomModel(context.Background(), CustomModelProbeRequest{
			RepoID: "org/slow-tree",
			Source: "huggingface",
		})
		probeErrCh <- pErr
	}()

	select {
	case <-firstChunkSent:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for server to flush initial 16 KiB")
	}
	// Give Python's read1(16KiB) + stdout flush a brief moment to deliver the progress event.
	time.Sleep(150 * time.Millisecond)

	_, _ = airgap.SetEnabled(true, "test-midflight-probe", false)

	select {
	case probeErr := <-probeErrCh:
		var mmErr *ManagerActionError
		if !errors.As(probeErr, &mmErr) || mmErr.Code != airgap.ErrorCodeBlocked {
			t.Fatalf("expected AIRGAP_BLOCKED on mid-flight cutoff, got %v", probeErr)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("ProbeCustomModel did not abort promptly when Air-Gapped Mode was enabled")
	}

	select {
	case <-clientClosed:
	case <-time.After(3 * time.Second):
		t.Fatal("loopback server did not observe client disconnect after airgap cutoff")
	}

	entries := ledger.Snapshot("")
	var sawReceivedBytes int64
	var sawExact bool
	var sawBlocked bool
	for _, entry := range entries {
		if entry.Kind != "custom_model_probe" {
			continue
		}
		if entry.State == "blocked" {
			sawBlocked = true
		}
		if entry.Received >= 16384 {
			sawReceivedBytes = entry.Received
			if !entry.Estimated {
				sawExact = true
			}
		}
	}
	if !sawBlocked {
		t.Fatalf("expected blocked airgap record in networkactivity, got %+v", entries)
	}
	if sawReceivedBytes < 16384 || !sawExact {
		t.Fatalf("expected exact >=16384 received bytes (estimated=false) in networkactivity, got %+v", entries)
	}
}

func TestResidentMemoryZeroWhenWorkersEmptyAndArbiterActiveModality(t *testing.T) {
	t.Parallel()
	// 1. Alive ONNXAdapter with zero loaded models MUST report 0 B (not 256 MiB).
	onnx := &ONNXAdapter{
		cmd:          &exec.Cmd{},
		serverURL:    "http://127.0.0.1:19999",
		loadedModels: map[string]bool{},
	}
	if b, models := onnx.ResidentMemory(); b != 0 || len(models) != 0 {
		t.Fatalf("expected empty ONNX worker to report 0 B, got %d (%v)", b, models)
	}

	// 2. Alive AudioProvider MLX Audio worker with zero loaded/in-flight models MUST report 0 B.
	ap := &AudioProvider{
		workers: map[string]*managedAudioWorker{
			EngineMLXAudio: {
				cmd:             &exec.Cmd{},
				baseURL:         "http://127.0.0.1:19998",
				loadedModels:    map[string]bool{},
				inFlightByModel: map[string]int{},
			},
		},
	}
	if b, models := ap.ResidentMemory(); b != 0 || len(models) != 0 {
		t.Fatalf("expected empty MLX Audio worker to report 0 B, got %d (%v)", b, models)
	}

	// 3. Loading lx-qwen3-asr-1.7b-8bit reports its catalog footprint once, and ArbiterStatus exposes ActiveModality="audio".
	ap.workers[EngineMLXAudio].loadedModels[ModelIDQwen3ASR8Bit] = true
	audioBytes, audioModels := ap.ResidentMemory()
	if audioBytes == 0 || len(audioModels) != 1 || audioModels[0] != ModelIDQwen3ASR8Bit {
		t.Fatalf("expected lx-qwen3-asr-1.7b-8bit resident footprint, got %d (%v)", audioBytes, audioModels)
	}

	arb := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      16 << 30,
		PinnedBytes:          1 << 30,
	})
	lease, err := arb.Acquire(context.Background(), LeaseRequest{
		Modality:           ModalityAudio,
		ModelID:            ModelIDQwen3ASR8Bit,
		EstimatedPeakBytes: audioBytes,
	})
	if err != nil {
		t.Fatalf("Acquire audio lease: %v", err)
	}
	defer lease.Release()

	st := arb.Status()
	if st.ActiveModality != string(ModalityAudio) || st.ActiveMultimodalBytes != audioBytes {
		t.Fatalf("expected ActiveModality=audio and ActiveMultimodalBytes=%d, got %+v", audioBytes, st)
	}
}

func TestProbeCustomModelValidChunkedMetadataInvariance(t *testing.T) {
	t.Parallel()
	pyBin := resolveArbiterTestPython3(t)

	buildManifest := func(jsonFileCount int, padLen int) []byte {
		type entry struct {
			Type string `json:"type"`
			Path string `json:"path"`
			Size int64  `json:"size"`
		}
		items := make([]entry, 0, jsonFileCount+1)
		items = append(items, entry{Type: "file", Path: "weights.onnx", Size: 4096})
		pad := strings.Repeat("a", padLen)
		for i := 0; i < jsonFileCount; i++ {
			items = append(items, entry{
				Type: "file",
				Path: fmt.Sprintf("shards/%s_%05d.json", pad, i),
				Size: 128,
			})
		}
		raw, err := json.Marshal(items)
		if err != nil {
			t.Fatalf("marshal manifest: %v", err)
		}
		return raw
	}

	manifests := []struct {
		name       string
		raw        []byte
		chunkSizes []int
	}{
		{
			name:       "335KiB_62B_flushes",
			raw:        buildManifest(5500, 4),
			chunkSizes: []int{0, 62, 512},
		},
		{
			name:       "2.7MiB_512B_flushes",
			raw:        buildManifest(12000, 180),
			chunkSizes: []int{0, 512},
		},
	}

	for _, tc := range manifests {
		t.Run(tc.name, func(t *testing.T) {
			var expectedProbe CustomModelProbeResult
			var expectedBytes int64
			for idx, chunkSize := range tc.chunkSizes {
				cs := chunkSize
				raw := tc.raw
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("Content-Length", fmt.Sprintf("%d", len(raw)))
					w.WriteHeader(http.StatusOK)
					flusher, canFlush := w.(http.Flusher)
					if cs <= 0 {
						_, _ = w.Write(raw)
						if canFlush {
							flusher.Flush()
						}
						return
					}
					for off := 0; off < len(raw); off += cs {
						end := off + cs
						if end > len(raw) {
							end = len(raw)
						}
						_, _ = w.Write(raw[off:end])
						if canFlush {
							flusher.Flush()
						}
					}
				}))
				stateDir := t.TempDir()
				ledger := &networkactivity.Ledger{}
				mgr, err := NewManager(ManagerConfig{
					StateDirectory:           stateDir,
					BaseDirectory:            filepath.Join(stateDir, "models"),
					ToolsDirectory:           filepath.Join(stateDir, "tools"),
					PythonPath:               pyBin,
					HFEndpoint:               srv.URL,
					AllowUnsupportedPlatform: true,
					ActivityLedger:           ledger,
				})
				if err != nil {
					srv.Close()
					t.Fatalf("NewManager: %v", err)
				}
				res, err := mgr.ProbeCustomModel(context.Background(), CustomModelProbeRequest{
					RepoID: "org/chunked-onnx",
					Source: "huggingface",
				})
				_ = mgr.Close(context.Background())
				srv.Close()
				if err != nil {
					t.Fatalf("chunkSize=%d ProbeCustomModel failed: %v", cs, err)
				}
				var gotBytes int64
				for _, e := range ledger.Snapshot("") {
					if e.Kind == "custom_model_probe" && e.State == "complete" && !e.Estimated {
						gotBytes += e.Received
					}
				}
				if gotBytes != int64(len(raw)) {
					t.Fatalf("chunkSize=%d recorded bytes=%d, want exact manifest len=%d", cs, gotBytes, len(raw))
				}
				if idx == 0 {
					expectedProbe = res
					expectedBytes = gotBytes
					if res.DetectedFormat != "onnx" || !res.HasWeights || res.WeightFileCount != 1 {
						t.Fatalf("unexpected probe profile: %+v", res)
					}
				} else {
					if res.DetectedFormat != expectedProbe.DetectedFormat ||
						res.FileCount != expectedProbe.FileCount ||
						res.WeightFileCount != expectedProbe.WeightFileCount ||
						res.HasWeights != expectedProbe.HasWeights ||
						gotBytes != expectedBytes {
						t.Fatalf("chunkSize=%d diverged from single-write: got=(%+v, bytes=%d) want=(%+v, bytes=%d)",
							cs, res, gotBytes, expectedProbe, expectedBytes)
					}
				}
			}
		})
	}
}

func TestAudioProviderMergeSpeechSnapshotSetsHonestVadDetector(t *testing.T) {
	t.Parallel()
	ap := &AudioProvider{
		now: time.Now,
		cfg: AudioVoiceConfig{
			SpeechModelID:        ModelIDFunASRNano,
			SpeechLanguage:       "auto",
			SpeechKeepLoadedSecs: 900,
		},
		workers: map[string]*managedAudioWorker{},
	}

	// 1. Without a base live detector, lx-* snapshot MUST explicitly set "unknown" (never fabricate "silero").
	mergedUnknown := ap.MergeSpeechSnapshot(context.Background(), wire.LocalSpeechSnapshot{
		Available: true,
	})
	if mergedUnknown.Runtime == nil || mergedUnknown.Runtime.VadDetector != "unknown" {
		t.Fatalf("expected honest VadDetector=unknown when base has no detector, got %+v", mergedUnknown.Runtime)
	}

	// 2. When base runtime reports a real detector ("silero" or "rms_fallback"), preserve it losslessly.
	for _, want := range []string{"silero", "rms_fallback"} {
		merged := ap.MergeSpeechSnapshot(context.Background(), wire.LocalSpeechSnapshot{
			Available: true,
			Runtime: &wire.LocalSpeechRuntime{
				Running:     true,
				State:       "loaded",
				VadDetector: want,
			},
		})
		if merged.Runtime == nil || merged.Runtime.VadDetector != want {
			t.Fatalf("expected preserved VadDetector=%q, got %+v", want, merged.Runtime)
		}
	}
}
