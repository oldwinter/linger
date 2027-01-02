package multimodal

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestManagerStatusAndModelDownloadRemoveRoundtrip(t *testing.T) {
	t.Parallel()

	weights := []byte("MOCK_MLX_WEIGHTS_DATA_1234567890")
	digest := sha256.Sum256(weights)
	digestHex := hex.EncodeToString(digest[:])
	repoID := "mlx-community/Qwen3-Embedding-0.6B-8bit"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/models/"+repoID+"/tree/main"):
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{
					"type": "file",
					"path": "model.safetensors",
					"size": len(weights),
					"lfs": map[string]any{
						"oid":  digestHex,
						"size": len(weights),
					},
				},
			})
		case strings.HasPrefix(r.URL.Path, "/"+repoID+"/resolve/main/model.safetensors"):
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(weights)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	homeDir := t.TempDir()
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           stateDir,
		HomeDirectory:            homeDir,
		PythonPath:               resolveArbiterTestPython3(t),
		HFEndpoint:               srv.URL,
		AllowUnsupportedPlatform: true,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	ctx := context.Background()
	initial, err := mgr.Status(ctx)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	wantEngines := []string{"omlx", "mflux", "mlx-video", ONNXEngineID, "sherpa-onnx", "mlx-audio"}
	wantModels := []string{
		"qwen3-embedding-0.6b",
		"qwen3-reranker-0.6b",
		"flux2-klein-4b",
		"z-image-turbo",
		"wan2.1-t2v-1.3b",
		ONNXModelEmbeddingID,
		ONNXModelRerankerID,
		ONNXModelOCRID,
		"lx-kokoro-v1.1-multi",
		"lx-funasr-nano-int8",
		"lx-qwen3-asr-1.7b-8bit",
		"lx-qwen3-tts-0.6b-customvoice",
	}
	if len(initial.Engines) != len(wantEngines) || len(initial.Models) != len(wantModels) {
		t.Fatalf("unexpected catalog counts: engines=%d (want %d) models=%d (want %d)", len(initial.Engines), len(wantEngines), len(initial.Models), len(wantModels))
	}
	gotEngines := make(map[string]bool, len(initial.Engines))
	for _, e := range initial.Engines {
		gotEngines[e.ID] = true
	}
	for _, id := range wantEngines {
		if !gotEngines[id] {
			t.Fatalf("missing expected engine %q in catalog", id)
		}
	}
	gotModels := make(map[string]bool, len(initial.Models))
	for _, m := range initial.Models {
		gotModels[m.ID] = true
	}
	for _, id := range wantModels {
		if !gotModels[id] {
			t.Fatalf("missing expected model %q in catalog", id)
		}
	}

	if _, err := mgr.Act(ctx, ManagerActionRequest{
		TargetType: "model",
		TargetID:   "qwen3-embedding-0.6b",
		Action:     "download",
	}); err != nil {
		t.Fatalf("download Act: %v", err)
	}

	deadline := time.Now().Add(10 * time.Second)
	var downloaded ManagedModelStatus
	for time.Now().Before(deadline) {
		st, stErr := mgr.Status(ctx)
		if stErr != nil {
			t.Fatalf("poll Status: %v", stErr)
		}
		for _, mdl := range st.Models {
			if mdl.ID == "qwen3-embedding-0.6b" {
				downloaded = mdl
			}
		}
		if downloaded.State == "installed" {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if downloaded.State != "installed" || downloaded.Origin != "managed" || !downloaded.CanRemove {
		t.Fatalf("expected installed managed model, got %+v", downloaded)
	}
	if _, statErr := os.Stat(filepath.Join(downloaded.LocalPath, "model.safetensors")); statErr != nil {
		t.Fatalf("expected downloaded weight file: %v", statErr)
	}

	afterRemove, err := mgr.Act(ctx, ManagerActionRequest{
		TargetType: "model",
		TargetID:   "qwen3-embedding-0.6b",
		Action:     "remove",
	})
	if err != nil {
		t.Fatalf("remove Act: %v", err)
	}
	for _, mdl := range afterRemove.Models {
		if mdl.ID == "qwen3-embedding-0.6b" && mdl.State != "absent" {
			t.Fatalf("expected model absent after remove, got %+v", mdl)
		}
	}
}

func TestManagerValidateActionRequestRejectsInvalidTargets(t *testing.T) {
	t.Parallel()

	cases := []ManagerActionRequest{
		{TargetType: "engine", TargetID: "unknown", Action: "install"},
		{TargetType: "engine", TargetID: "mflux", Action: "start"},
		{TargetType: "model", TargetID: "wan2.1-14b", Action: "download"},
		{TargetType: "other", TargetID: "mflux", Action: "install"},
	}
	for _, tc := range cases {
		if _, err := ValidateActionRequest(tc); err == nil {
			t.Fatalf("expected validation error for %+v", tc)
		} else {
			var mmErr *ManagerActionError
			if !errors.As(err, &mmErr) || mmErr.Code == "" {
				t.Fatalf("expected structured ManagerActionError for %+v, got %T (%v)", tc, err, err)
			}
		}
	}
}

func TestBuildMFluxCLIArgsUsesLocalPathWithoutDoubleQuantize(t *testing.T) {
	t.Parallel()

	preset, ok := LookupImagePreset(PresetFlux2Klein4BID)
	if !ok {
		t.Fatal("missing flux2 preset")
	}
	args := buildMFluxCLIArgsWithPath(preset, ImageGenerateRequest{
		Prompt: "red fox",
		Width:  1024,
		Height: 1024,
		Steps:  4,
	}, "/tmp/out.png", "", "/tmp/managed/flux2-klein-4b", nil)

	joined := strings.Join(args, " ")
	if !strings.Contains(joined, "--path /tmp/managed/flux2-klein-4b") {
		t.Fatalf("expected --path flag in %q", joined)
	}
	if strings.Contains(joined, " -q ") {
		t.Fatalf("did not expect -q when loading pre-quantized local --path: %q", joined)
	}
}

func TestManagerPrefersManagedLocalmodelsPython(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	toolsDir := t.TempDir()

	// 1. Resolver callback (Library.ManagedPythonPath) takes top priority.
	managedPy := filepath.Join(t.TempDir(), "managed-python3")
	if err := os.WriteFile(managedPy, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("write managed python: %v", err)
	}
	mgr, err := NewManager(ManagerConfig{
		StateDirectory: stateDir,
		ToolsDirectory: toolsDir,
		PythonResolver: func() string { return managedPy },
		PythonPath:     "/nonexistent/explicit/python3",
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	resolved, err := mgr.resolvePython()
	if err != nil {
		t.Fatalf("resolvePython with resolver: %v", err)
	}
	if resolved != managedPy {
		t.Fatalf("resolvePython = %q, want %q", resolved, managedPy)
	}

	// 2. Disk-located <toolsDir>/python/<rev>/bin/python3 beats system fallback.
	if runtime.GOOS != "windows" {
		diskPy := filepath.Join(toolsDir, "python", "rev-2026", "bin", "python3")
		if err := os.MkdirAll(filepath.Dir(diskPy), 0o700); err != nil {
			t.Fatalf("mkdir disk python: %v", err)
		}
		if err := os.WriteFile(diskPy, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatalf("write disk python: %v", err)
		}
		mgr2, err := NewManager(ManagerConfig{
			StateDirectory: stateDir,
			ToolsDirectory: toolsDir,
		})
		if err != nil {
			t.Fatalf("NewManager 2: %v", err)
		}
		resolved2, err := mgr2.resolvePython()
		if err != nil {
			t.Fatalf("resolvePython disk scan: %v", err)
		}
		if resolved2 != diskPy {
			t.Fatalf("resolvePython disk = %q, want %q", resolved2, diskPy)
		}
	}
}

func TestManagerAirgapBlocksOutboundDownloadWithZeroBytes(t *testing.T) {
	// Not parallel because airgap state is process-wide.
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		http.NotFound(w, r)
	}))
	defer srv.Close()

	ledger := &networkactivity.Ledger{}
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           t.TempDir(),
		HomeDirectory:            t.TempDir(),
		HFEndpoint:               srv.URL,
		AllowUnsupportedPlatform: true,
		ActivityLedger:           ledger,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	prevAirgap := airgap.Enabled()
	if _, err := airgap.SetEnabled(true, "test", false); err != nil {
		t.Fatalf("enable airgap: %v", err)
	}
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prevAirgap, "test-restore", false)
	})

	_, actErr := mgr.Act(context.Background(), ManagerActionRequest{
		TargetType: "model",
		TargetID:   "qwen3-embedding-0.6b",
		Action:     "download",
	})
	var mmErr *ManagerActionError
	if !errors.As(actErr, &mmErr) || mmErr.Code != airgap.ErrorCodeBlocked {
		t.Fatalf("expected AIRGAP_BLOCKED error, got %v", actErr)
	}
	if hits.Load() != 0 {
		t.Fatalf("expected 0 outbound HTTP requests under airgap, got %d", hits.Load())
	}
	events := ledger.Snapshot("")
	if len(events) != 1 || events[0].State != "blocked" || events[0].Reason != networkactivity.ReasonBlockedByAirgap || events[0].Sent != 0 || events[0].Received != 0 {
		t.Fatalf("expected 1 zero-byte airgap blocked event, got %+v", events)
	}

	_, engErr := mgr.Act(context.Background(), ManagerActionRequest{
		TargetType: "engine",
		TargetID:   "mflux",
		Action:     "install",
	})
	if !errors.As(engErr, &mmErr) || mmErr.Code != airgap.ErrorCodeBlocked {
		t.Fatalf("expected AIRGAP_BLOCKED for engine install, got %v", engErr)
	}
	if got := ledger.BlockedCount("", networkactivity.ReasonBlockedByAirgap); got != 2 {
		t.Fatalf("BlockedCount = %d, want 2", got)
	}
}

func TestManagerRecordsNetworkActivityOnDownloadCompletion(t *testing.T) {
	t.Parallel()

	weights := []byte("MOCK_ONNX_AND_MLX_WEIGHTS_BYTES_0123456789")
	digest := sha256.Sum256(weights)
	digestHex := hex.EncodeToString(digest[:])
	repoID := "mlx-community/Qwen3-Embedding-0.6B-8bit"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/models/"+repoID+"/tree/main"):
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{
					"type": "file",
					"path": "model.onnx",
					"size": len(weights),
					"lfs": map[string]any{
						"oid":  digestHex,
						"size": len(weights),
					},
				},
			})
		case strings.HasPrefix(r.URL.Path, "/"+repoID+"/resolve/main/model.onnx"):
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(weights)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	ledger := &networkactivity.Ledger{}
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           t.TempDir(),
		HomeDirectory:            t.TempDir(),
		PythonPath:               resolveArbiterTestPython3(t),
		HFEndpoint:               srv.URL,
		AllowUnsupportedPlatform: true,
		ActivityLedger:           ledger,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	ctx := context.Background()
	if _, err := mgr.Act(ctx, ManagerActionRequest{
		TargetType: "model",
		TargetID:   "qwen3-embedding-0.6b",
		Action:     "download",
	}); err != nil {
		t.Fatalf("download Act: %v", err)
	}

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		events := ledger.Snapshot("")
		if len(events) > 0 {
			ev := events[0]
			if ev.Source != networkactivity.SourceModel || ev.Kind != "model_download" || ev.State != "complete" || ev.Target != "127.0.0.1" || ev.Estimated || ev.Received < int64(len(weights)) {
				t.Fatalf("unexpected network activity event: %+v", ev)
			}
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("timed out waiting for networkactivity transfer record after download completion")
}

func TestManagerMidFlightAirgapCancelsDownloadAndStopsWeightFetch(t *testing.T) {
	// Not parallel because airgap state is process-wide.
	prevAirgap := airgap.Enabled()
	if _, err := airgap.SetEnabled(false, "test-init", false); err != nil {
		t.Fatalf("disable airgap: %v", err)
	}
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prevAirgap, "test-restore", false)
	})

	weights := []byte("SHOULD_NEVER_BE_FETCHED_UNDER_AIRGAP")
	digest := sha256.Sum256(weights)
	digestHex := hex.EncodeToString(digest[:])
	repoID := "mlx-community/Qwen3-Embedding-0.6B-8bit"

	treeArrived := make(chan struct{})
	releaseTree := make(chan struct{})
	var treeOnce atomic.Bool
	var resolveHits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/models/"+repoID+"/tree/main"):
			if treeOnce.CompareAndSwap(false, true) {
				close(treeArrived)
			}
			select {
			case <-releaseTree:
			case <-r.Context().Done():
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{
					"type": "file",
					"path": "model.safetensors",
					"size": len(weights),
					"lfs": map[string]any{
						"oid":  digestHex,
						"size": len(weights),
					},
				},
			})
		case strings.HasPrefix(r.URL.Path, "/"+repoID+"/resolve/"):
			resolveHits.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(weights)
		default:
			http.NotFound(w, r)
		}
	}))
	defer func() {
		select {
		case <-releaseTree:
		default:
			close(releaseTree)
		}
		srv.Close()
	}()

	ledger := &networkactivity.Ledger{}
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           t.TempDir(),
		HomeDirectory:            t.TempDir(),
		PythonPath:               resolveArbiterTestPython3(t),
		HFEndpoint:               srv.URL,
		AllowUnsupportedPlatform: true,
		ActivityLedger:           ledger,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	if _, err := mgr.Act(context.Background(), ManagerActionRequest{
		TargetType: "model",
		TargetID:   "qwen3-embedding-0.6b",
		Action:     "download",
	}); err != nil {
		t.Fatalf("start download Act: %v", err)
	}

	select {
	case <-treeArrived:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for repo tree request")
	}

	// Flip Air-Gapped Mode ON mid-flight while tree request is active.
	if _, err := airgap.SetEnabled(true, "mid-flight-test", false); err != nil {
		t.Fatalf("enable airgap mid-flight: %v", err)
	}
	time.Sleep(150 * time.Millisecond)
	close(releaseTree)

	// Wait for the in-flight worker process group to exit cleanly.
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		mgr.mu.Lock()
		active := len(mgr.activeJobs)
		mgr.mu.Unlock()
		if active == 0 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	mgr.mu.Lock()
	remaining := len(mgr.activeJobs)
	mgr.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected active child process group to terminate on airgap enable, remaining=%d", remaining)
	}
	if hits := resolveHits.Load(); hits != 0 {
		t.Fatalf("expected 0 weight /resolve/ requests after mid-flight airgap enable, got %d", hits)
	}
	if blocked := ledger.BlockedCount("", networkactivity.ReasonBlockedByAirgap); blocked < 1 {
		t.Fatalf("expected airgap blocked count >= 1, got %d (events=%+v)", blocked, ledger.Snapshot(""))
	}
}

func TestManagerRecordsFailedNetworkActivityOnTruncatedDownload(t *testing.T) {
	t.Parallel()

	const declaredSize = 4096
	partialChunk := []byte(strings.Repeat("P", 1024))
	repoID := "mlx-community/Qwen3-Embedding-0.6B-8bit"

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/models/"+repoID+"/tree/main"):
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{
					"type": "file",
					"path": "model.safetensors",
					"size": declaredSize,
				},
			})
		case strings.HasPrefix(r.URL.Path, "/"+repoID+"/resolve/main/model.safetensors"):
			hj, ok := w.(http.Hijacker)
			if !ok {
				http.Error(w, "hijack unsupported", http.StatusInternalServerError)
				return
			}
			conn, rw, err := hj.Hijack()
			if err != nil {
				return
			}
			_, _ = fmt.Fprintf(rw, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\nConnection: close\r\n\r\n", declaredSize)
			_, _ = rw.Write(partialChunk)
			_ = rw.Flush()
			_ = conn.Close()
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	ledger := &networkactivity.Ledger{}
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           t.TempDir(),
		HomeDirectory:            t.TempDir(),
		PythonPath:               resolveArbiterTestPython3(t),
		HFEndpoint:               srv.URL,
		AllowUnsupportedPlatform: true,
		ActivityLedger:           ledger,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	if _, err := mgr.Act(context.Background(), ManagerActionRequest{
		TargetType: "model",
		TargetID:   "qwen3-embedding-0.6b",
		Action:     "download",
	}); err != nil {
		t.Fatalf("start download Act: %v", err)
	}

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		events := ledger.Snapshot("")
		for _, ev := range events {
			if ev.Source == networkactivity.SourceModel && ev.Kind == "model_download" {
				if ev.State != "failed" || ev.Target != "127.0.0.1" || ev.Estimated || ev.Received < int64(len(partialChunk)) {
					t.Fatalf("unexpected truncated transfer record: %+v", ev)
				}
				return
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("timed out waiting for failed networkactivity record after truncated download")
}

func TestOfflineInferenceEnvAndAirgapRefusalOnAdapters(t *testing.T) {
	// Not parallel because airgap state is process-wide.
	env := appendOfflineInferenceEnv([]string{"PATH=/usr/bin", "HF_HUB_OFFLINE=0"})
	wantVars := map[string]string{
		"HF_HUB_OFFLINE":           "1",
		"TRANSFORMERS_OFFLINE":     "1",
		"DIFFUSERS_OFFLINE":        "1",
		"HF_HUB_DISABLE_TELEMETRY": "1",
	}
	seen := make(map[string]string, len(wantVars))
	for _, entry := range env {
		k, v, ok := strings.Cut(entry, "=")
		if ok {
			seen[k] = v
		}
	}
	for k, want := range wantVars {
		if seen[k] != want {
			t.Fatalf("offline env %s = %q, want %q", k, seen[k], want)
		}
	}

	prevAirgap := airgap.Enabled()
	if _, err := airgap.SetEnabled(true, "adapter-airgap-test", false); err != nil {
		t.Fatalf("enable airgap: %v", err)
	}
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prevAirgap, "adapter-airgap-restore", false)
	})

	marker := filepath.Join(t.TempDir(), "should-not-run")
	fakeBin := filepath.Join(t.TempDir(), "fake-cli")
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\ntouch "+marker+"\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("write fake bin: %v", err)
	}

	mfluxAdapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath:   fakeBin,
		ModelBaseDir: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	defer func() { _ = mfluxAdapter.Close(context.Background()) }()
	preset, _ := LookupImagePreset(PresetFlux2Klein4BID)
	if _, _, genErr := mfluxAdapter.runOneShotCLI(context.Background(), fakeBin, preset, ImageGenerateRequest{Prompt: "cat", Width: 512, Height: 512, Steps: 4}); genErr == nil || !strings.Contains(genErr.Error(), airgap.ErrorCodeBlocked) {
		t.Fatalf("expected AIRGAP_BLOCKED from mflux without local weights, got %v", genErr)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("mflux binary must not spawn when airgap blocks missing local weights")
	}

	wanAdapter, err := NewWanVideoAdapter(WanVideoConfig{
		BinaryPath:   fakeBin,
		ModelBaseDir: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}
	defer func() { _ = wanAdapter.Close(context.Background()) }()
	vPreset, _ := LookupVideoPreset(PresetWan21T2V13BID)
	if _, _, genErr := wanAdapter.runOneShotWorker(context.Background(), vPreset, VideoGenerateRequest{Prompt: "waves", Width: 832, Height: 480, NumFrames: 17, FPS: 16}); genErr == nil || !strings.Contains(genErr.Error(), airgap.ErrorCodeBlocked) {
		t.Fatalf("expected AIRGAP_BLOCKED from wan adapter without local weights, got %v", genErr)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("wan binary must not spawn when airgap blocks missing local weights")
	}
}

func TestManagerAirgapDuringPythonResolverBlocksWithoutSpawning(t *testing.T) {
	// Not parallel because airgap state is process-wide.
	prevAirgap := airgap.Enabled()
	if _, err := airgap.SetEnabled(false, "resolver-race-init", false); err != nil {
		t.Fatalf("disable airgap: %v", err)
	}
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prevAirgap, "resolver-race-restore", false)
	})

	var httpHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		httpHits.Add(1)
		http.NotFound(w, r)
	}))
	defer srv.Close()

	resolverEntered := make(chan struct{})
	releaseResolver := make(chan struct{})
	var enteredOnce sync.Once

	ledger := &networkactivity.Ledger{}
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           t.TempDir(),
		HomeDirectory:            t.TempDir(),
		PythonPath:               resolveArbiterTestPython3(t),
		HFEndpoint:               srv.URL,
		AllowUnsupportedPlatform: true,
		ActivityLedger:           ledger,
		PythonResolver: func() string {
			enteredOnce.Do(func() { close(resolverEntered) })
			<-releaseResolver
			return ""
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	errCh := make(chan error, 1)
	go func() {
		_, actErr := mgr.Act(context.Background(), ManagerActionRequest{
			TargetType: "model",
			TargetID:   "qwen3-embedding-0.6b",
			Action:     "download",
		})
		errCh <- actErr
	}()

	select {
	case <-resolverEntered:
	case <-time.After(5 * time.Second):
		close(releaseResolver)
		t.Fatal("timed out waiting for PythonResolver entry")
	}

	// Flip Air-Gapped Mode ON while PythonResolver is still blocked, then release.
	if _, err := airgap.SetEnabled(true, "resolver-race-enable", false); err != nil {
		close(releaseResolver)
		t.Fatalf("enable airgap: %v", err)
	}
	close(releaseResolver)

	actErr := <-errCh
	var mmErr *ManagerActionError
	if !errors.As(actErr, &mmErr) || mmErr.Code != airgap.ErrorCodeBlocked {
		t.Fatalf("expected AIRGAP_BLOCKED when airgap toggles during PythonResolver, got %v", actErr)
	}
	if hits := httpHits.Load(); hits != 0 {
		t.Fatalf("expected 0 HTTP requests after airgap toggle during PythonResolver, got %d", hits)
	}
	if blocked := ledger.BlockedCount("", networkactivity.ReasonBlockedByAirgap); blocked < 1 {
		t.Fatalf("expected airgap blocked count >= 1, got %d", blocked)
	}
}

func TestManagerMidFlightAirgapRecordsReceivedBytesAndCleansPartFiles(t *testing.T) {
	// Not parallel because airgap state is process-wide.
	prevAirgap := airgap.Enabled()
	if _, err := airgap.SetEnabled(false, "part-cleanup-init", false); err != nil {
		t.Fatalf("disable airgap: %v", err)
	}
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prevAirgap, "part-cleanup-restore", false)
	})

	const chunkBytes = 256 * 1024
	const totalBytes = 512 * 1024
	firstHalf := []byte(strings.Repeat("A", chunkBytes))
	secondHalf := []byte(strings.Repeat("B", chunkBytes))
	full := append(append([]byte(nil), firstHalf...), secondHalf...)
	digest := sha256.Sum256(full)
	digestHex := hex.EncodeToString(digest[:])
	repoID := "mlx-community/Qwen3-Embedding-0.6B-8bit"

	firstChunkSent := make(chan struct{})
	releaseSecond := make(chan struct{})
	var sentOnce sync.Once

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/models/"+repoID+"/tree/main"):
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{
					"type": "file",
					"path": "model.safetensors",
					"size": totalBytes,
					"lfs": map[string]any{
						"oid":  digestHex,
						"size": totalBytes,
					},
				},
			})
		case strings.HasPrefix(r.URL.Path, "/"+repoID+"/resolve/main/model.safetensors"):
			w.Header().Set("Content-Length", strconv.Itoa(totalBytes))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(firstHalf)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			sentOnce.Do(func() { close(firstChunkSent) })
			select {
			case <-releaseSecond:
				_, _ = w.Write(secondHalf)
			case <-r.Context().Done():
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer func() {
		select {
		case <-releaseSecond:
		default:
			close(releaseSecond)
		}
		srv.Close()
	}()

	stateDir := t.TempDir()
	ledger := &networkactivity.Ledger{}
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           stateDir,
		HomeDirectory:            t.TempDir(),
		PythonPath:               resolveArbiterTestPython3(t),
		HFEndpoint:               srv.URL,
		AllowUnsupportedPlatform: true,
		ActivityLedger:           ledger,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	if _, err := mgr.Act(context.Background(), ManagerActionRequest{
		TargetType: "model",
		TargetID:   "qwen3-embedding-0.6b",
		Action:     "download",
	}); err != nil {
		t.Fatalf("start download: %v", err)
	}

	select {
	case <-firstChunkSent:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for first 256KiB chunk")
	}
	// Wait deterministically until the Python worker has both flushed the 256KiB
	// chunk into the staging .part file and streamed the 256KiB progress update
	// to Go (required on Windows where TerminateJobObject kills without SIGTERM).
	readyDeadline := time.Now().Add(5 * time.Second)
	var readyPart string
	var observedDone int64
	for time.Now().Before(readyDeadline) {
		p, sz := findActivePartFile(mgr.OMLXModelDirectory())
		mgr.mu.Lock()
		for job := range mgr.activeJobs {
			if d := job.lastDoneBytes.Load(); d > observedDone {
				observedDone = d
			}
		}
		mgr.mu.Unlock()
		if p != "" && sz >= chunkBytes && observedDone >= chunkBytes {
			readyPart = p
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if readyPart == "" {
		t.Fatalf("timed out waiting for >=%dB .part and progress event before airgap trigger (observedDone=%d)", chunkBytes, observedDone)
	}

	if _, err := airgap.SetEnabled(true, "part-cleanup-trigger", false); err != nil {
		t.Fatalf("enable airgap: %v", err)
	}

	drainDeadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(drainDeadline) {
		mgr.mu.Lock()
		active := len(mgr.activeJobs)
		mgr.mu.Unlock()
		if active == 0 {
			break
		}
		time.Sleep(40 * time.Millisecond)
	}

	events := ledger.Snapshot("")
	var sawBlocked, sawCancelledBytes bool
	for _, ev := range events {
		if ev.State == "blocked" && ev.Reason == networkactivity.ReasonBlockedByAirgap {
			sawBlocked = true
		}
		if ev.Source == networkactivity.SourceModel && ev.State == "cancelled" && ev.Received >= chunkBytes {
			sawCancelledBytes = true
		}
	}
	if !sawBlocked {
		t.Fatalf("expected airgap blocked event, got %+v", events)
	}
	if !sawCancelledBytes {
		t.Fatalf("expected cancelled transfer event with Received >= %d bytes, got %+v", chunkBytes, events)
	}

	var leftoverParts []string
	if walkErr := filepath.WalkDir(stateDir, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		lower := strings.ToLower(d.Name())
		if strings.HasSuffix(lower, ".part") || strings.HasSuffix(lower, ".part.meta.json") {
			leftoverParts = append(leftoverParts, path)
		}
		return nil
	}); walkErr != nil {
		t.Fatalf("walk stateDir: %v", walkErr)
	}
	if len(leftoverParts) > 0 {
		t.Fatalf("expected 0 leftover .part files after airgap cancel, found %v", leftoverParts)
	}
}

func TestAdaptersRejectEmptyOrCompleteJsonOnlyDirsUnderAirgap(t *testing.T) {
	// Not parallel because airgap state is process-wide.
	prevAirgap := airgap.Enabled()
	if _, err := airgap.SetEnabled(true, "empty-dir-airgap-test", false); err != nil {
		t.Fatalf("enable airgap: %v", err)
	}
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prevAirgap, "empty-dir-airgap-restore", false)
	})

	marker := filepath.Join(t.TempDir(), "should-not-spawn")
	fakeBin := filepath.Join(t.TempDir(), "fake-cli")
	if err := os.WriteFile(fakeBin, []byte("#!/bin/sh\ntouch "+marker+"\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("write fake bin: %v", err)
	}

	modelBase := t.TempDir()
	// Seed fake dirs containing ONLY .complete.json and zero weight files.
	mfluxFakeDir := filepath.Join(modelBase, "multimodal", "mflux", PresetFlux2Klein4BID)
	if err := os.MkdirAll(mfluxFakeDir, 0o700); err != nil {
		t.Fatalf("mkdir mfluxFakeDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(mfluxFakeDir, ".complete.json"), []byte(`{"model_id":"flux2-klein-4b"}`), 0o600); err != nil {
		t.Fatalf("write fake mflux .complete.json: %v", err)
	}

	wanFakeDir := filepath.Join(modelBase, "multimodal", "mlx-video", "Wan2.1-T2V-1.3B")
	if err := os.MkdirAll(wanFakeDir, 0o700); err != nil {
		t.Fatalf("mkdir wanFakeDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wanFakeDir, ".complete.json"), []byte(`{"model_id":"wan2.1-t2v-1.3b"}`), 0o600); err != nil {
		t.Fatalf("write fake wan .complete.json: %v", err)
	}

	mfluxAdapter, err := NewMFluxAdapter(MFluxConfig{BinaryPath: fakeBin, ModelBaseDir: modelBase})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	defer func() { _ = mfluxAdapter.Close(context.Background()) }()
	preset, _ := LookupImagePreset(PresetFlux2Klein4BID)
	if _, _, genErr := mfluxAdapter.runOneShotCLI(context.Background(), fakeBin, preset, ImageGenerateRequest{Prompt: "cat", Width: 512, Height: 512, Steps: 4}); genErr == nil || !strings.Contains(genErr.Error(), airgap.ErrorCodeBlocked) {
		t.Fatalf("expected AIRGAP_BLOCKED for mflux dir without weight files, got %v", genErr)
	}

	wanAdapter, err := NewWanVideoAdapter(WanVideoConfig{BinaryPath: fakeBin, ModelBaseDir: modelBase})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}
	defer func() { _ = wanAdapter.Close(context.Background()) }()
	vPreset, _ := LookupVideoPreset(PresetWan21T2V13BID)
	if _, _, genErr := wanAdapter.runOneShotWorker(context.Background(), vPreset, VideoGenerateRequest{Prompt: "waves", Width: 832, Height: 480, NumFrames: 17, FPS: 16}); genErr == nil || !strings.Contains(genErr.Error(), airgap.ErrorCodeBlocked) {
		t.Fatalf("expected AIRGAP_BLOCKED for wan dir without weight files, got %v", genErr)
	}

	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("sidecar binary must not spawn when weight directory contains only .complete.json")
	}
}

func TestManagerConcurrentResolveModuleDirRaceFree(t *testing.T) {
	t.Parallel()

	mgr, err := NewManager(ManagerConfig{
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	const workers = 16
	results := make([]string, workers)
	errs := make([]error, workers)
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := range workers {
		go func(idx int) {
			defer wg.Done()
			results[idx], errs[idx] = mgr.resolveModuleDir()
		}(i)
	}
	wg.Wait()

	for i := range workers {
		if errs[i] != nil {
			t.Fatalf("worker %d resolveModuleDir error: %v", i, errs[i])
		}
		if results[i] == "" || results[i] != results[0] {
			t.Fatalf("worker %d moduleDir = %q, want %q", i, results[i], results[0])
		}
	}
}

func TestManagerConcurrentJobRunningDoesNotDeleteActiveDownloadPart(t *testing.T) {
	// Not parallel because airgap state is process-wide.
	prevAirgap := airgap.Enabled()
	if _, err := airgap.SetEnabled(false, "job-running-part-init", false); err != nil {
		t.Fatalf("disable airgap: %v", err)
	}
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prevAirgap, "job-running-part-restore", false)
	})

	const chunkBytes = 256 * 1024
	const totalBytes = 512 * 1024
	firstHalf := []byte(strings.Repeat("J", chunkBytes))
	secondHalf := []byte(strings.Repeat("K", chunkBytes))
	full := append(append([]byte(nil), firstHalf...), secondHalf...)
	digest := sha256.Sum256(full)
	digestHex := hex.EncodeToString(digest[:])
	repoID := "mlx-community/Qwen3-Embedding-0.6B-8bit"

	firstChunkSent := make(chan struct{})
	releaseSecond := make(chan struct{})
	var sentOnce sync.Once

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/models/"+repoID+"/tree/main"):
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{
					"type": "file",
					"path": "model.safetensors",
					"size": totalBytes,
					"lfs": map[string]any{
						"oid":  digestHex,
						"size": totalBytes,
					},
				},
			})
		case strings.HasPrefix(r.URL.Path, "/"+repoID+"/resolve/main/model.safetensors"):
			w.Header().Set("Content-Length", strconv.Itoa(totalBytes))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(firstHalf)
			if fl, ok := w.(http.Flusher); ok {
				fl.Flush()
			}
			sentOnce.Do(func() { close(firstChunkSent) })
			select {
			case <-releaseSecond:
				_, _ = w.Write(secondHalf)
			case <-r.Context().Done():
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer func() {
		select {
		case <-releaseSecond:
		default:
			close(releaseSecond)
		}
		srv.Close()
	}()

	stateDir := t.TempDir()
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           stateDir,
		HomeDirectory:            t.TempDir(),
		PythonPath:               resolveArbiterTestPython3(t),
		HFEndpoint:               srv.URL,
		AllowUnsupportedPlatform: true,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	// Start Job 1 and pause after first 256 KiB chunk is written into staging .part.
	if _, err := mgr.Act(context.Background(), ManagerActionRequest{
		TargetType: "model",
		TargetID:   "qwen3-embedding-0.6b",
		Action:     "download",
	}); err != nil {
		t.Fatalf("start Job 1 download: %v", err)
	}

	select {
	case <-firstChunkSent:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for Job 1 first 256KiB chunk")
	}

	var activePartPath string
	partDeadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(partDeadline) {
		p, sz := findActivePartFile(mgr.OMLXModelDirectory())
		if p != "" && sz >= chunkBytes {
			activePartPath = p
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	if activePartPath == "" {
		t.Fatal("expected Job 1 .part file >= 256KiB on disk before triggering concurrent Act")
	}

	// Trigger concurrent Job 2; it must return JOB_RUNNING and NEVER delete Job 1's .part.
	_, err2 := mgr.Act(context.Background(), ManagerActionRequest{
		TargetType: "model",
		TargetID:   "qwen3-embedding-0.6b",
		Action:     "download",
	})
	var mmErr *ManagerActionError
	if !errors.As(err2, &mmErr) || mmErr.Code != "JOB_RUNNING" {
		t.Fatalf("expected concurrent Act to return JOB_RUNNING, got %v", err2)
	}

	// Wait for Job 2's watcher goroutine to fully reap and run any cleanup path.
	reapDeadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(reapDeadline) {
		mgr.mu.Lock()
		activeCount := len(mgr.activeJobs)
		mgr.mu.Unlock()
		if activeCount == 1 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}

	// Job 1's .part file must still be intact on disk.
	partSize, statErr := liveFileSize(activePartPath)
	if statErr != nil || partSize < chunkBytes {
		t.Fatalf("JOB_RUNNING invocation deleted or truncated active Job 1 .part file (%q): err=%v size=%d", activePartPath, statErr, partSize)
	}

	// Release second half and verify Job 1 completes cleanly with intact full weights.
	close(releaseSecond)
	doneDeadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(doneDeadline) {
		mgr.mu.Lock()
		activeCount := len(mgr.activeJobs)
		mgr.mu.Unlock()
		if activeCount == 0 {
			break
		}
		time.Sleep(40 * time.Millisecond)
	}

	status, err := mgr.Status(context.Background())
	if err != nil {
		t.Fatalf("Status after Job 1 completion: %v", err)
	}
	var gotModel *ManagedModelStatus
	for i := range status.Models {
		if status.Models[i].ID == "qwen3-embedding-0.6b" {
			gotModel = &status.Models[i]
			break
		}
	}
	if gotModel == nil || !gotModel.Installed || gotModel.State != "installed" {
		t.Fatalf("expected Job 1 to complete as installed after concurrent JOB_RUNNING, got %+v", gotModel)
	}
	installedBytes, err := os.ReadFile(filepath.Join(gotModel.LocalPath, "model.safetensors"))
	if err != nil {
		t.Fatalf("read installed model.safetensors: %v", err)
	}
	if !bytes.Equal(installedBytes, full) {
		t.Fatalf("installed weights length=%d want %d (exact match)", len(installedBytes), len(full))
	}
}

// liveFileSize opens path read-only, queries File.Stat (GetFileInformationByHandle
// on Windows NTFS so open files being written report their live EndOfFile rather
// than stale parent-directory enumeration metadata), and closes immediately.
func liveFileSize(path string) (int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	info, statErr := f.Stat()
	_ = f.Close()
	if statErr != nil {
		return 0, statErr
	}
	return info.Size(), nil
}

func findActivePartFile(root string) (string, int64) {
	var foundPath string
	var foundSize int64
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		if strings.HasSuffix(d.Name(), ".part") {
			if sz, statErr := liveFileSize(p); statErr == nil {
				foundPath = p
				foundSize = sz
			}
		}
		return nil
	})
	return foundPath, foundSize
}

func TestLiveFileSizeReadsUnclosedWriterAndReleasesHandle(t *testing.T) {
	t.Parallel()
	partPath := filepath.Join(t.TempDir(), "weights.safetensors.part")
	writer, err := os.Create(partPath)
	if err != nil {
		t.Fatalf("create part file: %v", err)
	}
	const wantSize = 256 * 1024
	if _, err := writer.Write(bytes.Repeat([]byte("X"), wantSize)); err != nil {
		_ = writer.Close()
		t.Fatalf("write part file: %v", err)
	}

	gotSize, err := liveFileSize(partPath)
	if err != nil || gotSize != wantSize {
		_ = writer.Close()
		t.Fatalf("liveFileSize while writer open = (%d, %v), want (%d, nil)", gotSize, err, wantSize)
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("close writer: %v", err)
	}
	// Verify liveFileSize did not leak an open handle preventing removal.
	if err := os.Remove(partPath); err != nil {
		t.Fatalf("remove part file after close: %v", err)
	}
}

func TestRemoveAllWithRetryWindowsTransientSemantics(t *testing.T) {
	t.Parallel()

	accessDenied := &os.PathError{Op: "remove", Path: "stage", Err: winErrorAccessDenied}
	sharingViolation := &os.PathError{Op: "remove", Path: "stage", Err: winErrorSharingViolation}
	nonRetryable := &os.PathError{Op: "remove", Path: "stage", Err: syscall.Errno(2)}

	if !isTransientWindowsFSErrorForOS("windows", accessDenied) {
		t.Fatal("expected Windows ERROR_ACCESS_DENIED to be retryable")
	}
	if !isTransientWindowsFSErrorForOS("windows", sharingViolation) {
		t.Fatal("expected Windows ERROR_SHARING_VIOLATION to be retryable")
	}
	if isTransientWindowsFSErrorForOS("windows", nonRetryable) {
		t.Fatal("expected unrelated Windows errno not to be retryable")
	}
	if isTransientWindowsFSErrorForOS("linux", accessDenied) {
		t.Fatal("Unix errno 5 (EIO) must not be retried as Windows access denied")
	}

	attempts := 0
	var slept []time.Duration
	err := removeAllWithRetry(
		"stage",
		func(string) error {
			attempts++
			switch attempts {
			case 1:
				return accessDenied
			case 2:
				return sharingViolation
			default:
				return nil
			}
		},
		func(err error) bool { return isTransientWindowsFSErrorForOS("windows", err) },
		[]time.Duration{10 * time.Millisecond, 20 * time.Millisecond, 40 * time.Millisecond},
		func(d time.Duration) { slept = append(slept, d) },
	)
	if err != nil {
		t.Fatalf("removeAllWithRetry failed: %v", err)
	}
	if attempts != 3 || len(slept) != 2 {
		t.Fatalf("attempts=%d slept=%v, want 3 and 2 delays", attempts, slept)
	}

	// Exhausted retries fail closed.
	failAttempts := 0
	err = removeAllWithRetry(
		"stage",
		func(string) error {
			failAttempts++
			return accessDenied
		},
		func(err error) bool { return isTransientWindowsFSErrorForOS("windows", err) },
		[]time.Duration{time.Millisecond},
		func(time.Duration) {},
	)
	if !errors.Is(err, winErrorAccessDenied) || failAttempts != 2 {
		t.Fatalf("exhausted result = (%v, attempts=%d), want accessDenied and 2 attempts", err, failAttempts)
	}
}

func TestManagerHardKilledAirgapJobStillRecordsProgressBytesAndCleansPart(t *testing.T) {
	// Not parallel because airgap state is process-wide.
	prevAirgap := airgap.Enabled()
	if _, err := airgap.SetEnabled(false, "hard-kill-init", false); err != nil {
		t.Fatalf("disable airgap: %v", err)
	}
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prevAirgap, "hard-kill-restore", false)
	})

	const chunkBytes = 256 * 1024
	// Simulate Windows TerminateJobObject semantics: emit a 256 KiB progress
	// event, create a staging .part file, then ignore SIGTERM so the manager
	// must escalate to SIGKILL without receiving transfer_summary.
	script := `import json, os, pathlib, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
args = sys.argv[1:]
def flag(name):
    i = args.index(name)
    return args[i + 1]
if args[0] == "status":
    print(json.dumps({"schema": "localmodels-multimodal-status/v1", "version": "1", "observed_at": "2027-01-01T00:00:00Z", "platform": {"os": "linux", "arch": "amd64", "supported": True}, "engines": [], "models": []}), flush=True)
    sys.exit(0)
omlx_dir = pathlib.Path(flag("--omlx-model-dir"))
job_id = flag("--job-id")
stage = omlx_dir / (".Qwen3-Embedding-0.6B-8bit.tmp-" + job_id)
stage.mkdir(parents=True, exist_ok=True)
(stage / "model.safetensors.part").write_bytes(b"A" * 262144)
print(json.dumps({"event": "progress", "target_id": "qwen3-embedding-0.6b", "done_bytes": 262144, "total_bytes": 524288}), flush=True)
time.sleep(30)
`
	modDir := writeHardeningMultimodalModule(t, script)
	stateDir := t.TempDir()
	ledger := &networkactivity.Ledger{}
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           stateDir,
		HomeDirectory:            t.TempDir(),
		PythonPath:               resolveArbiterTestPython3(t),
		ModuleDirectory:          modDir,
		AllowUnsupportedPlatform: true,
		ActivityLedger:           ledger,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	if _, err := mgr.Act(context.Background(), ManagerActionRequest{
		TargetType: "model",
		TargetID:   "qwen3-embedding-0.6b",
		Action:     "download",
	}); err != nil {
		t.Fatalf("Act download: %v", err)
	}

	readyDeadline := time.Now().Add(5 * time.Second)
	ready := false
	for time.Now().Before(readyDeadline) {
		p, sz := findActivePartFile(mgr.OMLXModelDirectory())
		var observed int64
		mgr.mu.Lock()
		for job := range mgr.activeJobs {
			if d := job.lastDoneBytes.Load(); d > observed {
				observed = d
			}
		}
		mgr.mu.Unlock()
		if p != "" && sz >= chunkBytes && observed >= chunkBytes {
			ready = true
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !ready {
		t.Fatal("timed out waiting for hard-kill test worker .part and 256KiB progress")
	}

	if _, err := airgap.SetEnabled(true, "hard-kill-airgap", false); err != nil {
		t.Fatalf("enable airgap: %v", err)
	}
	drainDeadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(drainDeadline) {
		mgr.mu.Lock()
		active := len(mgr.activeJobs)
		mgr.mu.Unlock()
		if active == 0 {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}

	events := ledger.Snapshot("")
	sawCancelled := false
	for _, ev := range events {
		if ev.Source == networkactivity.SourceModel && ev.State == "cancelled" && ev.Received >= chunkBytes {
			sawCancelled = true
		}
	}
	if !sawCancelled {
		t.Fatalf("expected cancelled transfer with Received >= %d after hard kill without transfer_summary, got %+v", chunkBytes, events)
	}
	if leftover, _ := findActivePartFile(stateDir); leftover != "" {
		t.Fatalf("expected staging .part cleanup after hard kill, found %q", leftover)
	}
}
