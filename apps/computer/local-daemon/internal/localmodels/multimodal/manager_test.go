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
	"runtime"
	"strings"
	"sync/atomic"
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
	if len(initial.Engines) != 3 || len(initial.Models) != 5 {
		t.Fatalf("unexpected catalog counts: engines=%d models=%d", len(initial.Engines), len(initial.Models))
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
			if ev.Source != networkactivity.SourceModel || ev.Kind != "model_download" || ev.State != "complete" || ev.Received != int64(len(weights)) {
				t.Fatalf("unexpected network activity event: %+v", ev)
			}
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("timed out waiting for networkactivity transfer record after download completion")
}
