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
	"time"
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
