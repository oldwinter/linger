package daemon

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	lh "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localhealth"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

func TestDaemonHealthAdapterOMLXProbeAndKVCacheCompressionSaga(t *testing.T) {
	stateDir := t.TempDir()
	var (
		mu              sync.Mutex
		rejectKVWith422 bool
		patches         []map[string]any
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{
					{"id": "qwen3-8b:4bit", "loaded": true, "context_length": 32768},
				},
			})
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
			raw, _ := io.ReadAll(r.Body)
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			mu.Lock()
			reject := rejectKVWith422
			patches = append(patches, body)
			mu.Unlock()
			if reject {
				w.WriteHeader(http.StatusUnprocessableEntity)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"detail": []map[string]any{{
						"type": "extra_forbidden",
						"loc":  []string{"body", "turboquant_kv_enabled"},
						"msg":  "Extra inputs are not permitted",
					}},
				})
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer srv.Close()

	backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	backend.RecordOMLXRuntimeProbe(localmodels.OMLXRuntimeProbeSnapshot{
		Version:                "0.8.5",
		CustomKernelsReported:  true,
		CustomKernelsAvailable: 0,
		LatestVersion:          "0.8.9",
		UpdateAvailable:        true,
		ObservedAt:             time.Now().UTC(),
	})

	lib := localmodels.New(localmodels.Options{
		StateDirectory:    stateDir,
		Backends:          []localmodels.LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	d := &Daemon{
		computerID:          "comp_om2_test",
		displayName:         "Mac 24G",
		localModels:         lib,
		localModelsStateDir: stateDir,
		now:                 time.Now,
	}
	adapter := &daemonHealthAdapter{daemon: d}

	// Verify SnapshotContext populates probe version & custom_kernels without network I/O.
	rt := adapter.SnapshotContext()
	if rt.Host.OMLXVersion != "0.8.5" || !rt.Host.OMLXCustomKernelsReported || rt.Host.OMLXCustomKernelsAvailable != 0 {
		t.Fatalf("unexpected SnapshotContext oMLX probe fields: %+v", rt.Host)
	}
	knobKey := lh.KnobOMLXKVCacheCompressionPrefix + "qwen3-8b:4bit"
	if got, ok := adapter.ReadKnob(knobKey); !ok || got != "off" {
		t.Fatalf("initial ReadKnob(%s) = (%q, %v), want (off, true)", knobKey, got, ok)
	}

	// Apply affine8 via Saga knob applier -> persists to store & pushes to oMLX.
	if err := adapter.ApplyKnob(context.Background(), lh.MutationStep{
		KnobKey:     knobKey,
		Layer:       lh.LayerDaemon,
		TargetID:    "qwen3-8b:4bit",
		BeforeValue: "off",
		AfterValue:  "affine8",
	}); err != nil {
		t.Fatalf("ApplyKnob affine8: %v", err)
	}
	if got, ok := adapter.ReadKnob(knobKey); !ok || got != "affine8" {
		t.Fatalf("ReadKnob after apply = (%q, %v), want (affine8, true)", got, ok)
	}
	rtAfter := adapter.SnapshotContext()
	if rtAfter.Host.OMLXKVCacheCompression != "affine8" {
		t.Fatalf("SnapshotContext OMLXKVCacheCompression = %q, want affine8", rtAfter.Host.OMLXKVCacheCompression)
	}

	// Roll back to "off" -> clears preset and pushes turboquant_kv_enabled=false.
	if err := adapter.RestoreKnob(context.Background(), knobKey, "qwen3-8b:4bit", "off"); err != nil {
		t.Fatalf("RestoreKnob off: %v", err)
	}
	if got, ok := adapter.ReadKnob(knobKey); !ok || got != "off" {
		t.Fatalf("ReadKnob after restore = (%q, %v), want (off, true)", got, ok)
	}

	// Older oMLX returning 422 extra_forbidden fails ApplyKnob and rolls back disk preset.
	mu.Lock()
	rejectKVWith422 = true
	mu.Unlock()
	if err := adapter.ApplyKnob(context.Background(), lh.MutationStep{
		KnobKey:     knobKey,
		Layer:       lh.LayerDaemon,
		TargetID:    "qwen3-8b:4bit",
		BeforeValue: "off",
		AfterValue:  "affine8",
	}); err == nil {
		t.Fatal("expected ApplyKnob to fail closed when older oMLX rejects kv_cache_compression with 422")
	}
	if got, ok := adapter.ReadKnob(knobKey); !ok || got != "off" {
		t.Fatalf("expected disk preset rolled back to off after 422 failure, got (%q, %v)", got, ok)
	}
}
