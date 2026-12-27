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

	// Verify SnapshotContext populates live probe version & custom_kernels and sets OMLXRuntimeActive.
	rt := adapter.SnapshotContext()
	if !rt.Host.OMLXRuntimeActive || rt.Host.OMLXVersion != "0.8.5" || !rt.Host.OMLXCustomKernelsReported || rt.Host.OMLXCustomKernelsAvailable != 0 {
		t.Fatalf("unexpected SnapshotContext oMLX probe fields: %+v", rt.Host)
	}
	knobKey := lh.KnobOMLXKVCacheCompressionPrefix + "qwen3-8b:4bit"
	if got, ok := adapter.ReadKnob(knobKey); !ok || got != "" {
		t.Fatalf("initial ReadKnob(%s) = (%q, %v), want (\"\", true)", knobKey, got, ok)
	}

	// Apply affine8 via Saga knob applier -> persists to store & pushes to oMLX.
	if err := adapter.ApplyKnob(context.Background(), lh.MutationStep{
		KnobKey:     knobKey,
		Layer:       lh.LayerDaemon,
		TargetID:    "qwen3-8b:4bit",
		BeforeValue: "",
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

	// Roll back to "" (originally unset) -> clears preset entry on disk and pushes turboquant_kv_enabled=false.
	if err := adapter.RestoreKnob(context.Background(), knobKey, "qwen3-8b:4bit", ""); err != nil {
		t.Fatalf("RestoreKnob unset: %v", err)
	}
	if got, ok := adapter.ReadKnob(knobKey); !ok || got != "" {
		t.Fatalf("ReadKnob after restore to unset = (%q, %v), want (\"\", true)", got, ok)
	}
	if _, found, err := lib.PresetStore().Get("qwen3-8b:4bit"); err != nil || found {
		t.Fatalf("expected unset preset entry removed on rollback to \"\", found=%v err=%v", found, err)
	}

	// Roll back to explicit "off" -> preserves exact "off" on disk!
	if err := adapter.RestoreKnob(context.Background(), knobKey, "qwen3-8b:4bit", "off"); err != nil {
		t.Fatalf("RestoreKnob explicit off: %v", err)
	}
	if got, ok := adapter.ReadKnob(knobKey); !ok || got != "off" {
		t.Fatalf("ReadKnob after restore to explicit off = (%q, %v), want (off, true)", got, ok)
	}
	if savedOff, found, err := lib.PresetStore().Get("qwen3-8b:4bit"); err != nil || !found || savedOff.KVCacheCompression != "off" {
		t.Fatalf("expected explicit off persisted on disk, found=%v saved=%+v err=%v", found, savedOff, err)
	}

	// Factory Reset Defaults ("default") clears kv_cache_compression back to unset "".
	if err := adapter.RestoreKnob(context.Background(), knobKey, "qwen3-8b:4bit", "default"); err != nil {
		t.Fatalf("RestoreKnob default: %v", err)
	}
	if got, ok := adapter.ReadKnob(knobKey); !ok || got != "" {
		t.Fatalf("ReadKnob after factory default reset = (%q, %v), want (\"\", true)", got, ok)
	}

	// Older oMLX returning 422 extra_forbidden fails ApplyKnob and rolls back disk preset.
	mu.Lock()
	rejectKVWith422 = true
	mu.Unlock()
	if err := adapter.ApplyKnob(context.Background(), lh.MutationStep{
		KnobKey:     knobKey,
		Layer:       lh.LayerDaemon,
		TargetID:    "qwen3-8b:4bit",
		BeforeValue: "",
		AfterValue:  "affine8",
	}); err == nil {
		t.Fatal("expected ApplyKnob to fail closed when older oMLX rejects kv_cache_compression with 422")
	}
	if got, ok := adapter.ReadKnob(knobKey); !ok || got != "" {
		t.Fatalf("expected disk preset rolled back to \"\" after 422 failure, got (%q, %v)", got, ok)
	}
}

func TestDaemonHealthAdapterStaleProbeRefreshAndStopInvalidation(t *testing.T) {
	stateDir := t.TempDir()
	var (
		mu          sync.Mutex
		statusCalls int
		updateCalls int
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{
					{"id": "qwen3-8b:4bit", "loaded": true, "context_length": 32768},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/status":
			mu.Lock()
			statusCalls++
			mu.Unlock()
			_, _ = w.Write([]byte(`{"version":"0.8.5","custom_kernels":0}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/update-check":
			mu.Lock()
			updateCalls++
			mu.Unlock()
			_, _ = w.Write([]byte(`{"current_version":"0.8.5","latest_version":"0.8.9","release_url":"https://github.com/jundot/omlx/releases/tag/v0.8.9"}`))
		default:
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
	lib := localmodels.New(localmodels.Options{
		StateDirectory:    stateDir,
		Backends:          []localmodels.LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	// Reset counters after initial Library.Refresh so we measure only SnapshotContext probe traffic.
	mu.Lock()
	statusCalls = 0
	updateCalls = 0
	mu.Unlock()

	d := &Daemon{
		computerID:          "comp_om2_probe",
		displayName:         "Mac 24G",
		localModels:         lib,
		localModelsStateDir: stateDir,
		now:                 time.Now,
	}
	adapter := &daemonHealthAdapter{daemon: d}

	// 1. Live running/available backend refreshes absent/stale probe on SnapshotContext and emits security + kernel findings.
	rt := adapter.SnapshotContext()
	if !rt.Host.OMLXRuntimeActive || rt.Host.OMLXVersion != "0.8.5" || !rt.Host.OMLXCustomKernelsReported || rt.Host.OMLXCustomKernelsAvailable != 0 || !rt.Host.OMLXUpdateAvailable {
		t.Fatalf("expected live SnapshotContext refresh to populate probe fields, got %+v", rt.Host)
	}
	// A second SnapshotContext within TTL reuses the cached probe without extra loopback requests.
	rtCached := adapter.SnapshotContext()
	if !rtCached.Host.OMLXRuntimeActive || rtCached.Host.OMLXVersion != "0.8.5" {
		t.Fatalf("expected second SnapshotContext within TTL to preserve probe fields, got %+v", rtCached.Host)
	}
	mu.Lock()
	if statusCalls != 1 || updateCalls != 1 {
		mu.Unlock()
		t.Fatalf("expected exactly 1 /api/status and 1 /admin/api/update-check call across fresh TTL window, got status=%d update=%d", statusCalls, updateCalls)
	}
	mu.Unlock()

	evalIn := lh.EvalInput{
		ComputerID:          rt.ComputerID,
		HardwareFingerprint: "darwin-arm64-24",
		Now:                 time.Now().UTC(),
		TriggerMode:         lh.TriggerManual,
		Force:               true,
		EngineKind:          rt.EngineKind,
		ActiveModel:         rt.ActiveModel,
		Host:                rt.Host,
	}
	evalIn.Host.HostPlatform = "darwin"
	evalIn.Host.HostArch = "arm64"
	resLive := lh.EvaluateCheckup(evalIn)
	var sawSec, sawKernels bool
	for _, f := range resLive.Report.Findings {
		if f.RuleID == lh.RuleOMLXSecurityVersion {
			sawSec = true
		}
		if f.RuleID == lh.RuleOMLXMissingNativeKernels {
			sawKernels = true
		}
	}
	if !sawSec || !sawKernels {
		t.Fatalf("expected both security and missing-kernel findings on live backend, got %+v", resLive.Report.Findings)
	}

	// 2. Stopping the managed backend invalidates cached probe and produces 0 oMLX findings.
	if err := backend.Stop(context.Background()); err != nil {
		t.Fatalf("backend.Stop: %v", err)
	}
	if _, ok := backend.CachedOMLXRuntimeProbe(); ok {
		t.Fatal("expected CachedOMLXRuntimeProbe to be invalidated immediately after Stop")
	}
	rtStopped := adapter.SnapshotContext()
	if rtStopped.Host.OMLXRuntimeActive || rtStopped.Host.OMLXVersion != "" || rtStopped.Host.OMLXCustomKernelsReported {
		t.Fatalf("stopped backend leaked stale probe state: %+v", rtStopped.Host)
	}
	mu.Lock()
	if statusCalls != 1 || updateCalls != 1 {
		mu.Unlock()
		t.Fatalf("stopped backend must not issue loopback probe requests, got status=%d update=%d", statusCalls, updateCalls)
	}
	mu.Unlock()
	evalStopped := evalIn
	evalStopped.Host = rtStopped.Host
	evalStopped.Host.HostPlatform = "darwin"
	evalStopped.Host.HostArch = "arm64"
	evalStopped.Host.TotalMemoryGB = 24
	evalStopped.Host.MemoryPressure = "critical"
	resStopped := lh.EvaluateCheckup(evalStopped)
	for _, f := range resStopped.Report.Findings {
		if f.RuleID == lh.RuleOMLXSecurityVersion || f.RuleID == lh.RuleOMLXMissingNativeKernels || f.RuleID == lh.RuleOMLXRecommendKVAffine8 {
			t.Fatalf("stopped backend emitted stale oMLX health finding: %+v", f)
		}
	}
}

func TestDaemonHealthAdapterKVRollbackFailClosedAndModelIDValidation(t *testing.T) {
	for _, tc := range []struct {
		name       string
		statusCode int
		stopBefore bool
	}{
		{"rollback_422", http.StatusUnprocessableEntity, false},
		{"rollback_500", http.StatusInternalServerError, false},
		{"rollback_stopped_backend", http.StatusOK, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stateDir := t.TempDir()
			var (
				mu         sync.Mutex
				failStatus int
			)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/health":
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
					_ = json.NewEncoder(w).Encode(map[string]any{
						"models": []map[string]any{{"id": "qwen3-8b:4bit", "loaded": true, "context_length": 32768}},
					})
				case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
					mu.Lock()
					code := failStatus
					mu.Unlock()
					if code == http.StatusUnprocessableEntity {
						w.WriteHeader(http.StatusUnprocessableEntity)
						_ = json.NewEncoder(w).Encode(map[string]any{
							"detail": []map[string]any{{
								"type": "extra_forbidden",
								"loc":  []string{"body", "turboquant_kv_enabled"},
							}},
						})
						return
					}
					if code != 0 {
						w.WriteHeader(code)
						_, _ = w.Write([]byte(`{"error":"upstream failed"}`))
						return
					}
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				default:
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
				computerID:          "comp_om2_rb",
				displayName:         "Mac 24G",
				localModels:         lib,
				localModelsStateDir: stateDir,
				now:                 time.Now,
			}
			adapter := &daemonHealthAdapter{daemon: d}
			knobKey := lh.KnobOMLXKVCacheCompressionPrefix + "qwen3-8b:4bit"

			// Seed applied affine8 state.
			if err := adapter.ApplyKnob(context.Background(), lh.MutationStep{
				KnobKey:     knobKey,
				Layer:       lh.LayerDaemon,
				TargetID:    "qwen3-8b:4bit",
				BeforeValue: "",
				AfterValue:  "affine8",
			}); err != nil {
				t.Fatalf("seed ApplyKnob affine8: %v", err)
			}

			if tc.stopBefore {
				_ = backend.Stop(context.Background())
			} else {
				mu.Lock()
				failStatus = tc.statusCode
				mu.Unlock()
			}

			// Rollback MUST fail closed (non-nil error) AND restore disk preset back to affine8!
			if err := adapter.RestoreKnob(context.Background(), knobKey, "qwen3-8b:4bit", ""); err == nil {
				t.Fatalf("%s: expected RestoreKnob to fail closed, got nil", tc.name)
			}
			got, ok := adapter.ReadKnob(knobKey)
			if !ok || got != "affine8" {
				t.Fatalf("%s: expected disk preset rolled back to affine8 after failed restore, got (%q, %v)", tc.name, got, ok)
			}
		})
	}

	// P2-4: Invalid target model IDs MUST be rejected BEFORE touching store or issuing HTTP calls (including no-store path).
	var upstreamSettingsCalls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings") {
			upstreamSettingsCalls++
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{}`))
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
	libNoStore := localmodels.New(localmodels.Options{
		// Empty StateDirectory -> no-store path!
		Backends:          []localmodels.LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(libNoStore.Close)

	adapterNoStore := &daemonHealthAdapter{
		daemon: &Daemon{
			computerID:  "comp_om2_invalid_id",
			localModels: libNoStore,
			now:         time.Now,
		},
	}

	for _, badID := range []string{
		"",
		"../admin",
		"a/b",
		`a\b`,
		"a%2fb",
		"model..evil",
		"model?foo=1",
		"model#frag",
		" qwen3-8b ",
		"qwen3\n8b",
	} {
		knob := lh.KnobOMLXKVCacheCompressionPrefix + badID
		if err := adapterNoStore.ApplyKnob(context.Background(), lh.MutationStep{
			KnobKey:    knob,
			Layer:      lh.LayerDaemon,
			TargetID:   badID,
			AfterValue: "affine8",
		}); err == nil {
			t.Fatalf("expected ApplyKnob to reject invalid model ID %q", badID)
		}
		if err := adapterNoStore.RestoreKnob(context.Background(), knob, badID, ""); err == nil {
			t.Fatalf("expected RestoreKnob to reject invalid model ID %q", badID)
		}
	}
	if upstreamSettingsCalls != 0 {
		t.Fatalf("expected 0 upstream HTTP calls for invalid model IDs, got %d", upstreamSettingsCalls)
	}
}
