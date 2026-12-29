package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// TestOMLXWave2SelectiveDownloadEndToEndCLIAndKit verifies P1-1 end-to-end from
// POST /v1/local-models/omlx/download through Library.Act into BOTH CLI (--file)
// and Kit HTTP (POST /v1/library/actions selected_files) downloaders, plus
// symlink/traversal rejection and atomic file placement.
func TestOMLXWave2SelectiveDownloadEndToEndCLIAndKit(t *testing.T) {
	t.Run("cli_single_shard_download_and_symlink_safety", func(t *testing.T) {
		fake := newFakeTool(t)
		omlxRow := model("qwen3-8b:4bit", "absent")
		omlxRow["engine"] = EngineOMLX
		fake.write("status.json", status(omlxRow))
		// IgnoreFileFilter=true makes the fake CLI write ALL 3 shards into its
		// staged --base-dir so this test proves production Library selective
		// staging/commit (CommitStagedSelectedDownloadFilesForModel -> PlaceSelectedDownloadFileAtomic)
		// filters and places ONLY the selected shard into the model-owned directory
		// while keeping pre-existing weights intact!
		fake.script("download", fakeScript{
			AvailableFiles: []string{
				"config.json",
				"model-00001-of-00002.safetensors",
				"model-00002-of-00002.safetensors",
			},
			IgnoreFileFilter: true,
			Lines: []fakeLine{
				{Line: progressLine("qwen3-8b:4bit", "download", 1, 2)},
				{Line: resultLine("qwen3-8b:4bit")},
			},
		})
		lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
		presets := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
			StateDir:     t.TempDir(),
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})
		mux := NewUnifiedLocalModelsControlHandler(nil, nil, presets)

		// Pre-existing weight in modelsDir MUST remain completely untouched.
		modelsDir := lib.ModelsDir()
		if err := os.MkdirAll(modelsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		modelDestDir, _, err := ResolveSelectiveDownloadModelDir(modelsDir, "qwen3-8b:4bit", nil)
		if err != nil {
			t.Fatalf("ResolveSelectiveDownloadModelDir: %v", err)
		}
		preexistingPath := filepath.Join(modelsDir, "preexisting.safetensors")
		if err := os.WriteFile(preexistingPath, []byte("keep-me-intact"), 0o600); err != nil {
			t.Fatal(err)
		}

		// 1. Traversal filename fails closed before invoking tool.
		recBad := httptest.NewRecorder()
		mux.ServeHTTP(recBad, httptest.NewRequest(
			http.MethodPost,
			"/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"qwen3-8b:4bit","selected_files":["../escape.safetensors"]}`),
		))
		if recBad.Code != http.StatusBadRequest || !strings.Contains(recBad.Body.String(), "invalid_selected_files") {
			t.Fatalf("traversal download status=%d body=%s", recBad.Code, recBad.Body.String())
		}

		// 2. Symlink inside owning model weights directory fails closed before invoking tool.
		if runtime.GOOS != "windows" {
			outside := filepath.Join(t.TempDir(), "outside.bin")
			_ = os.WriteFile(outside, []byte("secret"), 0o600)
			if err := os.MkdirAll(modelDestDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(outside, filepath.Join(modelDestDir, "link.safetensors")); err != nil {
				t.Fatalf("symlink: %v", err)
			}
			recSym := httptest.NewRecorder()
			mux.ServeHTTP(recSym, httptest.NewRequest(
				http.MethodPost,
				"/v1/local-models/omlx/download",
				strings.NewReader(`{"model_id":"qwen3-8b:4bit","selected_files":["link.safetensors"]}`),
			))
			if recSym.Code != http.StatusBadRequest || !strings.Contains(recSym.Body.String(), "invalid_selected_files") {
				t.Fatalf("symlink download status=%d body=%s", recSym.Code, recSym.Body.String())
			}
		}

		// 3. Selecting 1 shard downloads ONLY that shard via production staging commit into modelDestDir.
		recOK := httptest.NewRecorder()
		mux.ServeHTTP(recOK, httptest.NewRequest(
			http.MethodPost,
			"/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"qwen3-8b:4bit","selected_files":["model-00001-of-00002.safetensors"]}`),
		))
		if recOK.Code != http.StatusOK {
			t.Fatalf("selective CLI download status=%d body=%s", recOK.Code, recOK.Body.String())
		}
		var env struct {
			OK   bool                        `json:"ok"`
			Data OMLXSelectiveDownloadResult `json:"data"`
		}
		if err := json.Unmarshal(recOK.Body.Bytes(), &env); err != nil {
			t.Fatalf("decode download response: %v", err)
		}
		if !env.OK || !env.Data.Supported || !env.Data.Accepted || env.Data.WeightsDir != modelDestDir ||
			!slices.Equal(env.Data.SelectedFiles, []string{"model-00001-of-00002.safetensors"}) {
			t.Fatalf("unexpected download envelope: %+v (want weightsDir=%s)", env, modelDestDir)
		}
		waitFor(t, "selected shard placed on disk by production Library commit", func() bool {
			_, err := os.Stat(filepath.Join(modelDestDir, "model-00001-of-00002.safetensors"))
			return err == nil
		})
		if got, err := os.ReadFile(filepath.Join(modelDestDir, "model-00001-of-00002.safetensors")); err != nil || string(got) != "shard:model-00001-of-00002.safetensors" {
			t.Fatalf("selected shard content=%q err=%v", string(got), err)
		}
		if got, err := os.ReadFile(preexistingPath); err != nil || string(got) != "keep-me-intact" {
			t.Fatalf("preexisting weight corrupted or deleted: content=%q err=%v", string(got), err)
		}
		if _, err := os.Stat(filepath.Join(modelDestDir, "model-00002-of-00002.safetensors")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("unselected shard 2 must not be committed, stat err=%v", err)
		}
		if _, err := os.Stat(filepath.Join(modelDestDir, "config.json")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("unselected config.json must not be committed, stat err=%v", err)
		}
		// Wait for job cleanup to remove the private staging directory.
		waitFor(t, "staging directory cleaned up", func() bool {
			matches, _ := filepath.Glob(filepath.Join(fake.tool.BaseDirectory, ".omlx-selective-stage-*"))
			return len(matches) == 0 && lib.ActiveJobCount() == 0
		})

		// 4. Symlink placed inside staged download output is rejected fail-closed by production commit.
		if runtime.GOOS != "windows" {
			outside := filepath.Join(t.TempDir(), "escaped.bin")
			_ = os.WriteFile(outside, []byte("secret-outside"), 0o600)
			fake.script("download", fakeScript{
				AvailableFiles:     []string{"staged-escape.safetensors"},
				StageSymlinkTarget: outside,
				Lines: []fakeLine{
					{Line: progressLine("qwen3-8b:4bit", "download", 1, 1)},
					{Line: resultLine("qwen3-8b:4bit")},
				},
			})
			recEsc := httptest.NewRecorder()
			mux.ServeHTTP(recEsc, httptest.NewRequest(
				http.MethodPost,
				"/v1/local-models/omlx/download",
				strings.NewReader(`{"model_id":"qwen3-8b:4bit","selected_files":["staged-escape.safetensors"]}`),
			))
			if recEsc.Code != http.StatusOK {
				t.Fatalf("staged symlink escape download start status=%d body=%s", recEsc.Code, recEsc.Body.String())
			}
			waitFor(t, "staging dir cleaned up after rejected symlink commit", func() bool {
				matches, _ := filepath.Glob(filepath.Join(fake.tool.BaseDirectory, ".omlx-selective-stage-*"))
				return len(matches) == 0 && lib.ActiveJobCount() == 0
			})
			if _, err := os.Stat(filepath.Join(modelDestDir, "staged-escape.safetensors")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("symlink escape must never be placed in modelDestDir, stat err=%v", err)
			}
		}

		// 5. Atomic file placement enforces permissions, size cap, and leaves no stray temp files.
		placed, err := PlaceSelectedDownloadFileAtomic(modelDestDir, "sub/piece.bin", strings.NewReader("payload-123"), 64)
		if err != nil {
			t.Fatalf("PlaceSelectedDownloadFileAtomic: %v", err)
		}
		raw, err := os.ReadFile(placed)
		if err != nil || string(raw) != "payload-123" {
			t.Fatalf("placed content=%q err=%v", string(raw), err)
		}
		if _, err := PlaceSelectedDownloadFileAtomic(modelDestDir, "sub/too-big.bin", strings.NewReader(strings.Repeat("z", 128)), 64); !errors.Is(err, ErrInvalidSelectedDownloadFiles) {
			t.Fatalf("oversize atomic write err=%v, want ErrInvalidSelectedDownloadFiles", err)
		}
	})

	t.Run("kit_http_single_shard_download", func(t *testing.T) {
		fake := newFakeTool(t)
		omlxRow := model("qwen3-8b:4bit", "absent")
		omlxRow["engine"] = EngineOMLX
		fake.write("status.json", status(omlxRow))
		// Enable Kit HTTP management path by creating model_server.py and model_management.py markers.
		pkgDir := filepath.Join(fake.tool.ModuleDirectory, "localmodels")
		if err := os.MkdirAll(pkgDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(pkgDir, "model_server.py"), []byte("# fake kit server\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(pkgDir, "model_management.py"), []byte("# fake kit management\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
		if err := os.MkdirAll(modelsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		preexistingPath := filepath.Join(modelsDir, "existing-kit-weight.safetensors")
		if err := os.WriteFile(preexistingPath, []byte("kit-keep"), 0o600); err != nil {
			t.Fatal(err)
		}
		var (
			mu          sync.Mutex
			gotActions  []Action
			kitAvail    = []string{"config.json", "shard-01.safetensors", "shard-02.safetensors"}
			mgmtSecret  = strings.Repeat("y", 40)
			serveSecret = strings.Repeat("x", 40)
		)
		kitSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v1/library/status":
				data, err := os.ReadFile(filepath.Join(fake.state, "status.json"))
				if err != nil {
					http.NotFound(w, r)
					return
				}
				_, _ = w.Write(data)
			case r.Method == http.MethodPost && r.URL.Path == libraryActions:
				if r.Header.Get("Authorization") != "Bearer "+mgmtSecret {
					w.WriteHeader(http.StatusUnauthorized)
					return
				}
				var act Action
				if err := json.NewDecoder(r.Body).Decode(&act); err != nil {
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				mu.Lock()
				gotActions = append(gotActions, act)
				mu.Unlock()
				// Write ALL available shards as plain files into act.StagingDir/models
				// (WITHOUT calling PlaceSelectedDownloadFileAtomic in the test stub) so
				// production Library.superviseJobWithMode -> CommitStagedSelectedDownloadFiles
				// performs the real filtering and atomic placement!
				if act.StagingDir == "" {
					w.WriteHeader(http.StatusInternalServerError)
					return
				}
				stageModels := filepath.Join(act.StagingDir, "models")
				if err := os.MkdirAll(stageModels, 0o700); err != nil {
					w.WriteHeader(http.StatusInternalServerError)
					return
				}
				for _, rel := range kitAvail {
					if err := os.WriteFile(filepath.Join(stageModels, rel), []byte("kit:"+rel), 0o600); err != nil {
						w.WriteHeader(http.StatusInternalServerError)
						return
					}
				}
				jobID := r.Header.Get("X-LocalModels-Request")
				w.WriteHeader(http.StatusAccepted)
				_, _ = fmt.Fprintf(w, `{"job_id":%q}`, jobID)
			case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/jobs/") && strings.HasSuffix(r.URL.Path, "/events"):
				_, _ = fmt.Fprintf(w, "{\"data\":%s}\n", string(progressLine("qwen3-8b:4bit", "download", 1, 1)))
				_, _ = fmt.Fprintf(w, "{\"data\":%s}\n", string(resultLine("qwen3-8b:4bit")))
				_, _ = fmt.Fprintln(w, `{"exit_code":0}`)
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(kitSrv.Close)

		fake.write("handshake.json", map[string]any{
			"schema":           "localmodels.model-server/v1",
			"token":            serveSecret,
			"management_token": mgmtSecret,
			"capacity":         true,
			"port":             kitSrv.Listener.Addr().(*net.TCPAddr).Port,
		})

		lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
		presets := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
			StateDir:     t.TempDir(),
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})
		mux := NewUnifiedLocalModelsControlHandler(nil, nil, presets)

		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPost,
			"/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"qwen3-8b:4bit","selected_files":["shard-01.safetensors"]}`),
		))
		if rec.Code != http.StatusOK {
			t.Fatalf("selective Kit download status=%d body=%s", rec.Code, rec.Body.String())
		}
		mu.Lock()
		actionsCopy := slices.Clone(gotActions)
		mu.Unlock()
		if len(actionsCopy) != 1 || actionsCopy[0].Name != ActionDownload || actionsCopy[0].StagingDir == "" ||
			!slices.Equal(actionsCopy[0].SelectedFiles, []string{"shard-01.safetensors"}) {
			t.Fatalf("unexpected Kit actions payload: %+v", actionsCopy)
		}
		kitModelDestDir, _, err := ResolveSelectiveDownloadModelDir(modelsDir, "qwen3-8b:4bit", nil)
		if err != nil {
			t.Fatalf("ResolveSelectiveDownloadModelDir: %v", err)
		}
		waitFor(t, "Kit selected shard placed by production Library commit", func() bool {
			_, err := os.Stat(filepath.Join(kitModelDestDir, "shard-01.safetensors"))
			return err == nil
		})
		if got, err := os.ReadFile(filepath.Join(kitModelDestDir, "shard-01.safetensors")); err != nil || string(got) != "kit:shard-01.safetensors" {
			t.Fatalf("selected Kit shard content=%q err=%v", string(got), err)
		}
		if got, err := os.ReadFile(preexistingPath); err != nil || string(got) != "kit-keep" {
			t.Fatalf("preexisting Kit weight modified: %q err=%v", string(got), err)
		}
		if _, err := os.Stat(filepath.Join(kitModelDestDir, "shard-02.safetensors")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("unselected Kit shard-02 must not be committed, stat err=%v", err)
		}
		if _, err := os.Stat(filepath.Join(kitModelDestDir, "config.json")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("unselected Kit config.json must not be committed, stat err=%v", err)
		}
		waitFor(t, "Kit staging dir cleaned up", func() bool {
			matches, _ := filepath.Glob(filepath.Join(fake.tool.BaseDirectory, ".omlx-selective-stage-*"))
			return len(matches) == 0 && lib.ActiveJobCount() == 0
		})
	})
}

// TestOMLXWave2BidirectionalLiveMutualExclusionAndUnknownState verifies P1-2:
// bidirectional live mutual exclusion (live-only DFlash/MTP vs LoRA/MoE-only
// save, live-only LoRA/MoE vs DFlash/MTP save) and explicit fail-closed
// unknown-state handling when live GET /settings fails or returns bad JSON.
func TestOMLXWave2BidirectionalLiveMutualExclusionAndUnknownState(t *testing.T) {
	var (
		mu              sync.Mutex
		liveSettingsGET = `{"turboquant_kv_enabled":false}`
		liveStatusCode  = http.StatusOK
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"qwen3-8b:4bit","loaded":false,"context_length":32768}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
			mu.Lock()
			code := liveStatusCode
			body := liveSettingsGET
			mu.Unlock()
			w.WriteHeader(code)
			_, _ = w.Write([]byte(body))
		case r.Method == http.MethodPut && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	stateDir := t.TempDir()
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})

	// 1. Live-only DFlash active on oMLX -> LoRA-only save MUST fail with 409 speculative_lora_conflict.
	mu.Lock()
	liveStatusCode = http.StatusOK
	liveSettingsGET = `{"speculative_decoding":"dflash","speculative_enabled":true}`
	mu.Unlock()

	recLoRAOnly := httptest.NewRecorder()
	handler.ServeHTTP(recLoRAOnly, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id":"qwen3-8b:4bit",
		"preset":{"lora_adapter":"adapter-v1"}
	}`)))
	if recLoRAOnly.Code != http.StatusConflict || !strings.Contains(recLoRAOnly.Body.String(), "speculative_lora_conflict") {
		t.Fatalf("live-only DFlash vs LoRA-only save: status=%d body=%s", recLoRAOnly.Code, recLoRAOnly.Body.String())
	}

	// 2. Live-only MTP active on oMLX -> MoE-only save MUST fail with 409 speculative_moe_offload_conflict.
	mu.Lock()
	liveSettingsGET = `{"speculative_decoding":"mtp","speculative_enabled":true}`
	mu.Unlock()

	recMoEOnly := httptest.NewRecorder()
	handler.ServeHTTP(recMoEOnly, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id":"qwen3-8b:4bit",
		"preset":{"moe_offload_enabled":true}
	}`)))
	if recMoEOnly.Code != http.StatusConflict || !strings.Contains(recMoEOnly.Body.String(), "speculative_moe_offload_conflict") {
		t.Fatalf("live-only MTP vs MoE-only save: status=%d body=%s", recMoEOnly.Code, recMoEOnly.Body.String())
	}

	// 3. Explicit simultaneous disable of speculative ("off") + LoRA succeeds cleanly.
	recCombo := httptest.NewRecorder()
	handler.ServeHTTP(recCombo, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id":"qwen3-8b:4bit",
		"preset":{"speculative_decoding":"off","lora_adapter":"adapter-v1"}
	}`)))
	if recCombo.Code != http.StatusOK {
		t.Fatalf("explicit speculative=off + lora_adapter should succeed, got %d %s", recCombo.Code, recCombo.Body.String())
	}
	// Reset saved preset back to clean.
	recDel := httptest.NewRecorder()
	handler.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?model_id=qwen3-8b:4bit", nil))
	if recDel.Code != http.StatusOK {
		t.Fatalf("delete preset failed: %d %s", recDel.Code, recDel.Body.String())
	}

	// 4. Failed / invalid live settings probe MUST fail closed with 503 speculative_conflict_check_unavailable
	// (NEVER collapse to false/false to bypass mutual exclusion!).
	for _, tc := range []struct {
		name   string
		status int
		body   string
	}{
		{"http_500", http.StatusInternalServerError, `{"detail":"boom"}`},
		{"http_401", http.StatusUnauthorized, `{"detail":"auth"}`},
		{"invalid_json", http.StatusOK, `not-json`},
	} {
		t.Run("unknown_live_"+tc.name, func(t *testing.T) {
			mu.Lock()
			liveStatusCode = tc.status
			liveSettingsGET = tc.body
			mu.Unlock()

			snap := backend.ProbeModelLiveConflicts(context.Background(), "qwen3-8b:4bit")
			if snap.Readable || snap.ActiveLoRA != OMLXConflictStatusUnknown || snap.MoEOffload != OMLXConflictStatusUnknown || snap.ActiveSpeculative != OMLXConflictStatusUnknown {
				t.Fatalf("expected tri-state Unknown snapshot, got %+v", snap)
			}

			for _, body := range []string{
				`{"model_id":"qwen3-8b:4bit","preset":{"speculative_decoding":"dflash"}}`,
				`{"model_id":"qwen3-8b:4bit","preset":{"lora_adapter":"adapter-v1"}}`,
				`{"model_id":"qwen3-8b:4bit","preset":{"moe_offload_enabled":true}}`,
			} {
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(body)))
				if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "speculative_conflict_check_unavailable") {
					t.Fatalf("%s (%s): expected 503 speculative_conflict_check_unavailable, got %d %s", tc.name, body, rec.Code, rec.Body.String())
				}
			}

			// Turning speculative OFF must still succeed even when live settings are unreadable.
			recOff := httptest.NewRecorder()
			handler.ServeHTTP(recOff, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
				"model_id":"qwen3-8b:4bit",
				"preset":{"speculative_decoding":"off"}
			}`)))
			if recOff.Code != http.StatusOK {
				t.Fatalf("%s: turning speculative off must succeed, got %d %s", tc.name, recOff.Code, recOff.Body.String())
			}
		})
	}

	// 5. Load-time bidirectional enforcement: saved LoRA preset fails closed if live model has DFlash.
	mu.Lock()
	liveStatusCode = http.StatusOK
	liveSettingsGET = `{"turboquant_kv_enabled":false}`
	mu.Unlock()
	caps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, "qwen3-8b:4bit")
	if _, _, err := lib.PresetStore().Set("qwen3-8b:4bit", ModelPreset{LoRAAdapter: "adapter-v1"}, caps); err != nil {
		t.Fatalf("seed LoRA preset: %v", err)
	}
	mu.Lock()
	liveSettingsGET = `{"speculative_decoding":"dflash","speculative_enabled":true}`
	mu.Unlock()
	if _, err := lib.applyModelPresetBeforeOMLXLoad(context.Background(), "qwen3-8b:4bit", backend, true); !errors.Is(err, ErrSpeculativeLoRAConflict) {
		t.Fatalf("load-time LoRA vs live DFlash err=%v, want ErrSpeculativeLoRAConflict", err)
	}

	// Load-time unknown live settings fails closed too.
	mu.Lock()
	liveStatusCode = http.StatusInternalServerError
	liveSettingsGET = `{"detail":"down"}`
	mu.Unlock()
	if _, err := lib.applyModelPresetBeforeOMLXLoad(context.Background(), "qwen3-8b:4bit", backend, true); !errors.Is(err, ErrSpeculativeConflictStateUnknown) {
		t.Fatalf("load-time unknown live settings err=%v, want ErrSpeculativeConflictStateUnknown", err)
	}
}

// TestOMLXWave2Late422DoesNotStripNewerDeferredPreset verifies P1-3: a late
// HTTP 422 from an older DFlash load MUST NOT strip a newer deferred MTP +
// drafter preset written to disk while the older load was in flight.
func TestOMLXWave2Late422DoesNotStripNewerDeferredPreset(t *testing.T) {
	putEntered := make(chan struct{}, 2)
	releasePut := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"qwen3-8b:4bit","loaded":false,"context_length":32768}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
			_, _ = w.Write([]byte(`{"turboquant_kv_enabled":false}`))
		case r.Method == http.MethodPut && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["speculative_decoding"] == "dflash" {
				select {
				case putEntered <- struct{}{}:
				default:
				}
				<-releasePut
				w.WriteHeader(http.StatusUnprocessableEntity)
				_, _ = w.Write([]byte(`{"detail":[{"type":"extra_forbidden","loc":["body","speculative_decoding"]}]}`))
				return
			}
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	stateDir := t.TempDir()
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	modelID := "qwen3-8b:4bit"
	caps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, modelID)
	store := lib.PresetStore()
	if _, _, err := store.Set(modelID, ModelPreset{
		KVCacheCompression:  "affine8",
		SpeculativeDecoding: "dflash",
	}, caps); err != nil {
		t.Fatalf("seed DFlash preset: %v", err)
	}

	// Start older DFlash preload; pause while PUT /settings is in flight.
	doneCh := make(chan error, 1)
	go func() {
		_, applyErr := lib.applyModelPresetBeforeOMLXLoad(context.Background(), modelID, backend, true)
		doneCh <- applyErr
	}()

	select {
	case <-putEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for DFlash PUT /settings to enter")
	}

	// Save a newer deferred MTP + drafter preset while DFlash PUT is in flight!
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{StateDir: stateDir, Library: lib})
	recSave := httptest.NewRecorder()
	handler.ServeHTTP(recSave, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id":"qwen3-8b:4bit",
		"apply_now":false,
		"preset":{"speculative_decoding":"mtp","speculative_drafter":"qwen3-mtp-head:4bit"}
	}`)))
	if recSave.Code != http.StatusOK {
		t.Fatalf("deferred MTP save failed: %d %s", recSave.Code, recSave.Body.String())
	}

	// Release older DFlash PUT to receive late 422.
	close(releasePut)
	if err := <-doneCh; err != nil {
		t.Fatalf("older DFlash preload returned unexpected error: %v", err)
	}

	// Newer MTP + drafter MUST remain completely intact on disk!
	persisted, found, err := store.Get(modelID)
	if err != nil || !found {
		t.Fatalf("persisted preset missing: found=%v err=%v", found, err)
	}
	if persisted.SpeculativeDecoding != "mtp" || persisted.SpeculativeDrafter != "qwen3-mtp-head:4bit" || persisted.KVCacheCompression != "affine8" {
		t.Fatalf("late 422 clobbered newer MTP+drafter preset on disk: %+v", persisted)
	}

	// Also verify explicit candidate path with late 422 does not strip newer MTP + drafter.
	oldCandidate := &ModelPreset{KVCacheCompression: "affine8", SpeculativeDecoding: "dflash"}
	if _, _, _, err := lib.applyExplicitPresetBeforeBackendLoad(context.Background(), modelID, backend, oldCandidate, true, false, 0); err != nil {
		t.Fatalf("explicit candidate preload error: %v", err)
	}
	persisted2, found2, err := store.Get(modelID)
	if err != nil || !found2 || persisted2.SpeculativeDecoding != "mtp" || persisted2.SpeculativeDrafter != "qwen3-mtp-head:4bit" {
		t.Fatalf("explicit candidate late 422 clobbered newer MTP+drafter preset: found=%v preset=%+v err=%v", found2, persisted2, err)
	}
}

// TestOMLXWave2UnexpectedExitRecoveryBeforeSettingsPutAndErrorPropagation
// verifies P1-4: after an unexpected oMLX process exit, process recovery and
// readiness complete FIRST, the preset is revalidated and applied to the
// recovered process generation, and PUT errors are propagated instead of dropped.
func TestOMLXWave2UnexpectedExitRecoveryBeforeSettingsPutAndErrorPropagation(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("managed fake oMLX subprocess recovery test uses POSIX signal/kill semantics")
	}

	t.Run("recovers_process_first_and_applies_to_recovered_generation", func(t *testing.T) {
		backend := startFakeManagedOMLXBackendEnv(t, map[string]string{
			"LINGER_FAKE_OMLX_MODEL_ID": "qwen3-8b:4bit",
		})
		stateDir := t.TempDir()
		lib := New(Options{
			StateDirectory:    stateDir,
			Backends:          []LocalModelBackend{backend},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(context.Background())

		snap := lib.Snapshot()
		if snap == nil || len(snap.Models) == 0 {
			t.Fatalf("expected fake oMLX model in snapshot, got %+v", snap)
		}
		modelID := snap.Models[0].ID
		caps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, modelID)
		if _, _, err := lib.PresetStore().Set(modelID, ModelPreset{
			KVCacheCompression:  "affine8",
			SpeculativeDecoding: "dflash",
			SpeculativeDrafter:  "draft-v1:4bit",
		}, caps); err != nil {
			t.Fatalf("seed preset: %v", err)
		}

		// Record gen1 PID and simulate an unexpected process crash!
		gen1 := backend.lifecycleSnapshot().processGeneration
		backend.mu.Lock()
		proc := backend.cmd.Process
		backend.mu.Unlock()
		if proc == nil {
			t.Fatal("expected running fake oMLX subprocess")
		}
		pid1 := proc.Pid
		if err := proc.Kill(); err != nil {
			t.Fatalf("kill fake oMLX: %v", err)
		}
		waitFor(t, "unexpected exit observed", func() bool {
			return backend.NeedsManagedRecovery()
		})

		// applyModelPresetBeforeOMLXLoad MUST recover first, then revalidate and PUT settings to gen2!
		applied, err := lib.applyModelPresetBeforeOMLXLoad(context.Background(), modelID, backend, true)
		if err != nil {
			t.Fatalf("applyModelPresetBeforeOMLXLoad after unexpected exit: %v", err)
		}
		if applied == nil || applied.SpeculativeDecoding != "dflash" || applied.KVCacheCompression != "affine8" {
			t.Fatalf("unexpected applied preset: %+v", applied)
		}
		lc := backend.lifecycleSnapshot()
		if !lc.running || lc.unexpectedExit || lc.processGeneration <= gen1 {
			t.Fatalf("expected recovered running process generation > %d, got %+v", gen1, lc)
		}

		// Inspect the recovered subprocess's /__control__/settings to prove GET + PUT hit the NEW PID!
		resp, err := http.Get(backend.BaseURL() + "/__control__/settings")
		if err != nil {
			t.Fatalf("GET /__control__/settings: %v", err)
		}
		defer resp.Body.Close()
		var ctrl struct {
			PID          int              `json:"pid"`
			SettingsGets int              `json:"settings_gets"`
			SettingsPuts []map[string]any `json:"settings_puts"`
		}
		if err := json.NewDecoder(resp.Body).Decode(&ctrl); err != nil {
			t.Fatalf("decode /__control__/settings: %v", err)
		}
		if ctrl.PID == pid1 || ctrl.PID == 0 {
			t.Fatalf("expected new recovered PID != %d, got %d", pid1, ctrl.PID)
		}
		if ctrl.SettingsGets < 1 {
			t.Fatalf("expected live conflict GET revalidation on recovered process, got %d", ctrl.SettingsGets)
		}
		if len(ctrl.SettingsPuts) < 1 || ctrl.SettingsPuts[0]["speculative_decoding"] != "dflash" || ctrl.SettingsPuts[0]["turboquant_kv_scheme"] != "affine8" {
			t.Fatalf("expected preset PUT on recovered process generation, got %+v", ctrl.SettingsPuts)
		}
	})

	t.Run("settings_put_errors_are_propagated_not_swallowed", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
				_, _ = w.Write([]byte(`{"models":[{"id":"qwen3-8b:4bit","loaded":false,"context_length":32768}]}`))
			case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
				_, _ = w.Write([]byte(`{"turboquant_kv_enabled":false}`))
			case r.Method == http.MethodPut && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"detail":"settings write failed"}`))
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(srv.Close)

		stateDir := t.TempDir()
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:       "/usr/local/bin/omlx",
			BaseURL:          srv.URL,
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{
			StateDirectory:    stateDir,
			Backends:          []LocalModelBackend{backend},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(context.Background())

		modelID := "qwen3-8b:4bit"
		caps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, modelID)
		preset := ModelPreset{SpeculativeDecoding: "dflash"}
		if _, _, err := lib.PresetStore().Set(modelID, preset, caps); err != nil {
			t.Fatalf("seed preset: %v", err)
		}
		if _, err := lib.applyModelPresetBeforeOMLXLoad(context.Background(), modelID, backend, true); err == nil {
			t.Fatal("applyModelPresetBeforeOMLXLoad must propagate PUT 500 error, got nil")
		}
		if _, _, _, err := lib.applyExplicitPresetBeforeBackendLoad(context.Background(), modelID, backend, &preset, true, false, 0); err == nil {
			t.Fatal("applyExplicitPresetBeforeBackendLoad must propagate PUT 500 error, got nil")
		}
	})
}

// TestOMLXWave2Unsupported422CacheClearAnd405SettingsImmediateApply verifies
// P2-2: hot/SSD cache clear HTTP 422 degrades cleanly to {supported:false}
// (200 OK instead of 502) and settings HTTP 405 degrades cleanly on immediate apply.
func TestOMLXWave2Unsupported422CacheClearAnd405SettingsImmediateApply(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"qwen3-8b:4bit","loaded":false,"context_length":32768}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
			_, _ = w.Write([]byte(`{"turboquant_kv_enabled":false}`))
		case r.Method == http.MethodPut && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
			w.WriteHeader(http.StatusMethodNotAllowed)
			_, _ = w.Write([]byte(`{"detail":"method not allowed"}`))
		case r.URL.Path == "/admin/api/hot-cache/clear" || r.URL.Path == "/admin/api/ssd-cache/clear":
			w.WriteHeader(http.StatusUnprocessableEntity)
			_, _ = w.Write([]byte(`{"detail":"unsupported schema"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	stateDir := t.TempDir()
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir:     stateDir,
		Library:      lib,
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})

	// 1. Hot & SSD cache clear 422 MUST return HTTP 200 {supported: false, reason: "endpoint_unsupported"}.
	for _, endpoint := range []string{"/v1/local-models/omlx/hot-cache/clear", "/v1/local-models/omlx/ssd-cache/clear"} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, endpoint, strings.NewReader(`{}`)))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s on upstream 422 returned %d, want 200: %s", endpoint, rec.Code, rec.Body.String())
		}
		var env struct {
			OK   bool                 `json:"ok"`
			Data OMLXCacheClearResult `json:"data"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
			t.Fatal(err)
		}
		if !env.OK || env.Data.Supported || env.Data.Cleared || env.Data.Reason != OMLXDegradeReasonEndpointUnsupported {
			t.Fatalf("%s unexpected 422 degrade envelope: %+v", endpoint, env)
		}
	}

	// 2. Immediate apply against settings HTTP 405 MUST degrade cleanly (200 OK with unsupported_fields).
	recPut := httptest.NewRecorder()
	handler.ServeHTTP(recPut, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id":"qwen3-8b:4bit",
		"apply_now":true,
		"preset":{"speculative_decoding":"dflash","speculative_drafter":"draft:4bit"}
	}`)))
	if recPut.Code != http.StatusOK {
		t.Fatalf("settings 405 immediate apply returned %d, want 200: %s", recPut.Code, recPut.Body.String())
	}
	var saveEnv struct {
		OK   bool                    `json:"ok"`
		Data ModelPresetSaveResponse `json:"data"`
	}
	if err := json.Unmarshal(recPut.Body.Bytes(), &saveEnv); err != nil {
		t.Fatal(err)
	}
	if !saveEnv.OK || !slices.Contains(saveEnv.Data.UnsupportedFields, "speculative_decoding") {
		t.Fatalf("expected speculative_decoding degraded on 405, got %+v", saveEnv.Data)
	}
}

// TestOMLXWave2ModelOwnerResolutionNoFallback verifies P2-3: model-scoped
// calls (moe-offload-fit and model-scoped cache/probe) resolve a unique oMLX
// owner and return explicit unavailable reasons for non-oMLX models and
// ambiguous multi-backend model IDs instead of falling through to backends[0].
func TestOMLXWave2ModelOwnerResolutionNoFallback(t *testing.T) {
	var hits1, hits2 atomic.Int32
	newSrv := func(hits *atomic.Int32, models []string, tag string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.URL.Path == "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case r.URL.Path == "/admin/api/models":
				rows := make([]map[string]any, 0, len(models))
				for _, id := range models {
					rows = append(rows, map[string]any{"id": id, "loaded": true, "context_length": 32768})
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"models": rows})
			case strings.HasSuffix(r.URL.Path, "/moe-offload-fit"):
				hits.Add(1)
				_, _ = fmt.Fprintf(w, `{"model_id":%q,"is_moe":true,"ssd_offload_feasible":true,"summary":%q}`, "target", tag)
			case r.URL.Path == "/admin/api/cache/probe":
				hits.Add(1)
				_, _ = w.Write([]byte(`{"total_tokens":10,"hot_ram_tokens":10,"hot_ram_blocks":1}`))
			default:
				http.NotFound(w, r)
			}
		}))
	}

	srv1 := newSrv(&hits1, []string{"shared-model:4bit", "only-one:4bit"}, "backend-1")
	t.Cleanup(srv1.Close)
	srv2 := newSrv(&hits2, []string{"shared-model:4bit", "only-two:4bit"}, "backend-2")
	t.Cleanup(srv2.Close)

	b1, err := NewOMLXBackend(OMLXConfig{BinaryPath: "/usr/local/bin/omlx", BaseURL: srv1.URL, TotalMemoryBytes: 24 << 30})
	if err != nil {
		t.Fatal(err)
	}
	b2, err := NewOMLXBackend(OMLXConfig{BaseURL: srv2.URL, TotalMemoryBytes: 24 << 30})
	if err != nil {
		t.Fatal(err)
	}

	fake := newFakeTool(t)
	llamaRow := model("llama-model:Q4_K_M", "loaded")
	llamaRow["engine"] = "llama.cpp"
	fake.write("status.json", status(llamaRow))
	lib := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		StateDirectory:    t.TempDir(),
		Backends:          []LocalModelBackend{b1, b2},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:      lib,
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})

	// 1. Non-oMLX model (llama.cpp) MUST return supported:false reason:model_not_omlx with 0 upstream hits.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/v1/local-models/omlx/moe-offload-fit?model_id=llama-model:Q4_K_M", ""},
		{http.MethodPost, "/v1/local-models/omlx/cache/probe", `{"model_id":"llama-model:Q4_K_M","prompt":"hello"}`},
	} {
		rec := httptest.NewRecorder()
		var body io.Reader
		if tc.body != "" {
			body = strings.NewReader(tc.body)
		}
		handler.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, body))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s %s status=%d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
		var env struct {
			OK   bool `json:"ok"`
			Data struct {
				Supported bool   `json:"supported"`
				Reason    string `json:"reason"`
			} `json:"data"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
			t.Fatal(err)
		}
		if !env.OK || env.Data.Supported || env.Data.Reason != OMLXDegradeReasonModelNotOMLX {
			t.Fatalf("non-oMLX %s %s got %+v, want reason=%q", tc.method, tc.path, env, OMLXDegradeReasonModelNotOMLX)
		}
	}

	// 2. Ambiguous model ID served by BOTH oMLX backends MUST return ambiguous_model_owner with 0 upstream hits.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/v1/local-models/omlx/moe-offload-fit?model_id=shared-model:4bit", ""},
		{http.MethodPost, "/v1/local-models/omlx/cache/probe", `{"model_id":"shared-model:4bit","prompt":"hello"}`},
	} {
		rec := httptest.NewRecorder()
		var body io.Reader
		if tc.body != "" {
			body = strings.NewReader(tc.body)
		}
		handler.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, body))
		var env struct {
			OK   bool `json:"ok"`
			Data struct {
				Supported bool   `json:"supported"`
				Reason    string `json:"reason"`
			} `json:"data"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
			t.Fatal(err)
		}
		if !env.OK || env.Data.Supported || env.Data.Reason != OMLXDegradeReasonAmbiguousModelOwner {
			t.Fatalf("ambiguous %s %s got %+v, want reason=%q", tc.method, tc.path, env, OMLXDegradeReasonAmbiguousModelOwner)
		}
	}
	if hits1.Load() != 0 || hits2.Load() != 0 {
		t.Fatalf("non-oMLX/ambiguous requests must hit 0 backends, got b1=%d b2=%d", hits1.Load(), hits2.Load())
	}

	// 3. Model uniquely owned by backend #2 routes ONLY to backend #2 (never backend #1).
	recUnique := httptest.NewRecorder()
	handler.ServeHTTP(recUnique, httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/moe-offload-fit?model_id=only-two:4bit", nil))
	if recUnique.Code != http.StatusOK || !strings.Contains(recUnique.Body.String(), `"backend-2"`) {
		t.Fatalf("unique backend #2 route failed: %d %s", recUnique.Code, recUnique.Body.String())
	}
	if hits1.Load() != 0 || hits2.Load() != 1 {
		t.Fatalf("expected hits b1=0 b2=1, got b1=%d b2=%d", hits1.Load(), hits2.Load())
	}
}

// TestOMLXWave2CacheClearGenerationBoundCancelsOnSamePortRestart verifies P2-4:
// a same-port restart / generation bump mid-flight cancels and rejects stale
// hot-cache/clear and ssd-cache/clear calls with errOMLXGenerationChanged (HTTP 409).
func TestOMLXWave2CacheClearGenerationBoundCancelsOnSamePortRestart(t *testing.T) {
	reqEntered := make(chan struct{}, 2)
	reqCanceled := make(chan struct{}, 2)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/admin/api/hot-cache/clear" || r.URL.Path == "/admin/api/ssd-cache/clear" {
			// Drain request body so net/http HTTP/1.1 backgroundRead observes client disconnect.
			_, _ = io.Copy(io.Discard, r.Body)
			select {
			case reqEntered <- struct{}{}:
			default:
			}
			select {
			case <-r.Context().Done():
				select {
				case reqCanceled <- struct{}{}:
				default:
				}
				return
			case <-time.After(3 * time.Second):
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"cleared":true}`))
			}
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		StandaloneBackend: backend,
		HostPlatform:      "darwin",
		HostArch:          "arm64",
	})

	// 1. Direct ClearHotCache cancelled and rejected when processGeneration bumps on the same port.
	errCh := make(chan error, 1)
	go func() {
		_, cErr := backend.ClearHotCache(context.Background())
		errCh <- cErr
	}()
	select {
	case <-reqEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for hot-cache/clear request to start")
	}

	// Simulate same-port restart: bump processGeneration and cancel inflight generation requests.
	backend.mu.Lock()
	oldGen := backend.processGeneration
	backend.processGeneration++
	for id, entry := range backend.inflightCancels {
		if entry.gen == oldGen {
			entry.cancel()
			delete(backend.inflightCancels, id)
		}
	}
	backend.mu.Unlock()

	if cErr := <-errCh; !errors.Is(cErr, errOMLXGenerationChanged) {
		t.Fatalf("ClearHotCache after same-port restart err=%v, want errOMLXGenerationChanged", cErr)
	}
	select {
	case <-reqCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("expected upstream HTTP request context to be cancelled on generation bump")
	}

	// 2. Control-socket POST /v1/local-models/omlx/ssd-cache/clear maps stale generation to HTTP 409.
	recCh := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/ssd-cache/clear", strings.NewReader(`{}`)))
		recCh <- rec
	}()
	select {
	case <-reqEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for ssd-cache/clear request to start")
	}
	backend.mu.Lock()
	oldGen = backend.processGeneration
	backend.processGeneration++
	for id, entry := range backend.inflightCancels {
		if entry.gen == oldGen {
			entry.cancel()
			delete(backend.inflightCancels, id)
		}
	}
	backend.mu.Unlock()

	rec := <-recCh
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "omlx_generation_changed") {
		t.Fatalf("expected 409 omlx_generation_changed on mid-flight restart, got %d %s", rec.Code, rec.Body.String())
	}
}

// TestOMLXWave2CacheProbeEscapeAwareEnvelopeAndNoDoubleCounting verifies P2-5
// and P2-6: 65,536-UTF-8-byte prompts whose JSON-escaped form exceeds 81,920
// bytes pass cleanly while 65,537 bytes and oversized envelopes fail closed
// with zero prompt logging, and mixed top-level + block tokens never double-count.
func TestOMLXWave2CacheProbeEscapeAwareEnvelopeAndNoDoubleCounting(t *testing.T) {
	var logBuf bytes.Buffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	var receivedLen atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		if p, ok := req["prompt"].(string); ok {
			receivedLen.Store(int64(len(p)))
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"hot_ram_tokens":50,"blocks":[{"state":"hot","tokens":50},{"state":"miss","tokens":50}]}`))
	}))
	t.Cleanup(srv.Close)

	backend, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, TotalMemoryBytes: 24 << 30})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		StandaloneBackend: backend,
		HostPlatform:      "darwin",
		HostArch:          "arm64",
	})

	// P2-5: strings.Repeat("foo\n", 16384) == 65,536 UTF-8 bytes == 81,933 JSON bytes MUST PASS!
	escapedPrompt := strings.Repeat("foo\n", 16384)
	if len(escapedPrompt) != MaxOMLXCacheProbePromptBytes {
		t.Fatalf("unexpected prompt byte len %d", len(escapedPrompt))
	}
	rawJSON, err := json.Marshal(OMLXCacheProbeRequest{Prompt: escapedPrompt})
	if err != nil {
		t.Fatal(err)
	}
	if len(rawJSON) <= 80<<10 {
		t.Fatalf("expected JSON escaped length > 80 KiB, got %d", len(rawJSON))
	}

	recOK := httptest.NewRecorder()
	handler.ServeHTTP(recOK, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/cache/probe", bytes.NewReader(rawJSON)))
	if recOK.Code != http.StatusOK {
		t.Fatalf("legal 65,536-byte escaped prompt failed: status=%d body=%s", recOK.Code, recOK.Body.String())
	}
	if receivedLen.Load() != MaxOMLXCacheProbePromptBytes {
		t.Fatalf("upstream received %d prompt bytes, want %d", receivedLen.Load(), MaxOMLXCacheProbePromptBytes)
	}

	// P2-6: hot=50 + blocks [hot:50, miss:50] MUST yield total=100 (NOT 150!).
	var env struct {
		OK   bool                 `json:"ok"`
		Data OMLXCacheProbeResult `json:"data"`
	}
	if err := json.Unmarshal(recOK.Body.Bytes(), &env); err != nil {
		t.Fatal(err)
	}
	if !env.OK || env.Data.TotalTokens != 100 || env.Data.HotRAMTokens != 50 || env.Data.MissTokens != 50 || env.Data.HotRAMRatio != 0.5 || env.Data.MissRatio != 0.5 {
		t.Fatalf("cache/probe double-counted tokens: %+v", env.Data)
	}

	// Explicit total_tokens takes precedence over partial block totals.
	explicitRes, err := ParseOMLXCacheProbe([]byte(`{
		"total_tokens": 120,
		"hot_ram_tokens": 50,
		"blocks": [
			{"state": "hot", "tokens": 50},
			{"state": "ssd", "tokens": 30},
			{"state": "miss", "tokens": 20}
		]
	}`), "qwen3-8b:4bit", time.Now().UTC())
	if err != nil {
		t.Fatalf("ParseOMLXCacheProbe explicit total: %v", err)
	}
	if explicitRes.TotalTokens != 120 || explicitRes.HotRAMTokens != 50 || explicitRes.ColdSSDTokens != 30 || explicitRes.MissTokens != 20 || explicitRes.TotalBlocks != 3 {
		t.Fatalf("unexpected explicit-total probe result: %+v", explicitRes)
	}

	// P2-5 negative: 65,537 UTF-8 bytes fails closed with 413 and zero canary leakage.
	const canary = "SECRET-ESCAPED-PROBE-CANARY-7731"
	overPrompt := canary + strings.Repeat("a", MaxOMLXCacheProbePromptBytes+1-len(canary))
	overJSON, _ := json.Marshal(OMLXCacheProbeRequest{Prompt: overPrompt})
	recOver := httptest.NewRecorder()
	handler.ServeHTTP(recOver, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/cache/probe", bytes.NewReader(overJSON)))
	if recOver.Code != http.StatusRequestEntityTooLarge || !strings.Contains(recOver.Body.String(), "prompt_too_large") {
		t.Fatalf("65537-byte prompt status=%d body=%s", recOver.Code, recOver.Body.String())
	}

	// P2-5 negative: raw HTTP envelope exceeding maxOMLXCacheProbeHTTPBodyBytes fails closed with 413.
	hugeBody := `{"prompt":"` + canary + strings.Repeat("b", maxOMLXCacheProbeHTTPBodyBytes+1024) + `"}`
	recHuge := httptest.NewRecorder()
	handler.ServeHTTP(recHuge, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/cache/probe", strings.NewReader(hugeBody)))
	if recHuge.Code != http.StatusRequestEntityTooLarge || !strings.Contains(recHuge.Body.String(), "prompt_too_large") {
		t.Fatalf("oversize envelope status=%d body=%s", recHuge.Code, recHuge.Body.String())
	}
	if strings.Contains(logBuf.String(), canary) || strings.Contains(recOver.Body.String(), canary) || strings.Contains(recHuge.Body.String(), canary) {
		t.Fatal("privacy violation: raw prompt canary leaked into logs or error response")
	}
}

// TestOMLXWave2ImmediateSaveSingleLiveSettingsProbe verifies P3-1: an immediate
// PUT /v1/local-models/presets (apply_now=true) on a loaded model issues only
// ONE live GET /admin/api/models/{id}/settings conflict probe (no discarded
// pre-lock probe and no redundant reload-time probe).
func TestOMLXWave2ImmediateSaveSingleLiveSettingsProbe(t *testing.T) {
	var settingsGets atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"qwen3-8b:4bit","loaded":true,"context_length":32768}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
			settingsGets.Add(1)
			_, _ = w.Write([]byte(`{"turboquant_kv_enabled":false}`))
		case r.Method == http.MethodPut && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/load"):
			_, _ = w.Write([]byte(`{"status":"loaded"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	stateDir := t.TempDir()
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatal(err)
	}
	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id":"qwen3-8b:4bit",
		"apply_now":true,
		"preset":{"speculative_decoding":"dflash","speculative_drafter":"qwen3-draft:4bit"}
	}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("immediate speculative save failed: %d %s", rec.Code, rec.Body.String())
	}
	if got := settingsGets.Load(); got != 1 {
		t.Fatalf("immediate apply issued %d live GET /settings probes, want exactly 1", got)
	}
	_ = wire.LocalModel{}
}

// TestOMLXWave2DependentSettingsRetryAtomicity verifies R3 P1-2: with live MTP
// active, a preset turning speculative decoding "off" while enabling LoRA or
// MoE SSD offload MUST NEVER drop the "off" prerequisite and send the enable
// alone when upstream returns HTTP 422 on speculative_drafter, speculative_decoding,
// or an unparseable 422 (per-group fallback), including during preload persistence.
func TestOMLXWave2DependentSettingsRetryAtomicity(t *testing.T) {
	type putMode string
	const (
		modeRejectDrafterOnly   putMode = "reject_drafter_only"
		modeRejectSpecDecoding  putMode = "reject_spec_decoding"
		modeUnparseable422OnOff putMode = "unparseable_422_on_off"
	)

	trueVal := true
	for _, target := range []struct {
		name       string
		enableKey  string
		presetJSON string
		preset     ModelPreset
	}{
		{
			name:       "off_plus_lora",
			enableKey:  "lora_adapter",
			presetJSON: `{"speculative_decoding":"off","lora_adapter":"adapter-v1"}`,
			preset:     ModelPreset{SpeculativeDecoding: "off", LoRAAdapter: "adapter-v1"},
		},
		{
			name:       "off_plus_moe_offload",
			enableKey:  "moe_offload_enabled",
			presetJSON: `{"speculative_decoding":"off","moe_offload_enabled":true}`,
			preset:     ModelPreset{SpeculativeDecoding: "off", MoEOffloadEnabled: &trueVal},
		},
	} {
		for _, mode := range []putMode{modeRejectDrafterOnly, modeRejectSpecDecoding, modeUnparseable422OnOff} {
			t.Run(target.name+"_"+string(mode), func(t *testing.T) {
				var (
					mu          sync.Mutex
					seenPuts    []map[string]any
					mtpActive   = true
					unsafeAlone bool
				)
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					switch {
					case r.Method == http.MethodGet && r.URL.Path == "/health":
						_, _ = w.Write([]byte(`{"status":"ok"}`))
					case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
						_, _ = w.Write([]byte(`{"models":[{"id":"qwen3-8b:4bit","loaded":false,"context_length":32768}]}`))
					case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
						mu.Lock()
						active := mtpActive
						mu.Unlock()
						if active {
							_, _ = w.Write([]byte(`{"speculative_decoding":"mtp","speculative_enabled":true}`))
						} else {
							_, _ = w.Write([]byte(`{"speculative_decoding":"off","speculative_enabled":false}`))
						}
					case r.Method == http.MethodPut && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
						var body map[string]any
						_ = json.NewDecoder(r.Body).Decode(&body)
						mu.Lock()
						seenPuts = append(seenPuts, body)
						_, hasEnable := body[target.enableKey]
						_, hasSpecOff := body["speculative_decoding"]
						if hasEnable && !hasSpecOff && mtpActive {
							unsafeAlone = true
						}
						mu.Unlock()

						switch mode {
						case modeRejectDrafterOnly:
							if _, hasDrafter := body["speculative_drafter"]; hasDrafter {
								w.WriteHeader(http.StatusUnprocessableEntity)
								_, _ = w.Write([]byte(`{"detail":[{"type":"extra_forbidden","loc":["body","speculative_drafter"]}]}`))
								return
							}
							if body["speculative_decoding"] == "off" {
								mu.Lock()
								mtpActive = false
								mu.Unlock()
							}
							_, _ = w.Write([]byte(`{"ok":true}`))
						case modeRejectSpecDecoding:
							if _, hasSpec := body["speculative_decoding"]; hasSpec {
								w.WriteHeader(http.StatusUnprocessableEntity)
								_, _ = w.Write([]byte(`{"detail":[{"type":"extra_forbidden","loc":["body","speculative_decoding"]}]}`))
								return
							}
							_, _ = w.Write([]byte(`{"ok":true}`))
						case modeUnparseable422OnOff:
							if _, hasSpec := body["speculative_decoding"]; hasSpec {
								w.WriteHeader(http.StatusUnprocessableEntity)
								_, _ = w.Write([]byte(`{"detail":"unknown speculative field"}`))
								return
							}
							_, _ = w.Write([]byte(`{"ok":true}`))
						}
					default:
						http.NotFound(w, r)
					}
				}))
				t.Cleanup(srv.Close)

				stateDir := t.TempDir()
				backend, err := NewOMLXBackend(OMLXConfig{
					BinaryPath:       "/usr/local/bin/omlx",
					BaseURL:          srv.URL,
					TotalMemoryBytes: 24 << 30,
				})
				if err != nil {
					t.Fatal(err)
				}
				lib := New(Options{
					StateDirectory:    stateDir,
					Backends:          []LocalModelBackend{backend},
					JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
					ProgressInterval:  20 * time.Millisecond,
					IdleSweepInterval: time.Hour,
				})
				t.Cleanup(lib.Close)
				lib.Refresh(context.Background())

				handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
					StateDir: stateDir,
					Library:  lib,
				})

				// 1. Immediate HTTP apply_now=true path.
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(fmt.Sprintf(`{
					"model_id":"qwen3-8b:4bit",
					"apply_now":true,
					"preset":%s
				}`, target.presetJSON))))

				mu.Lock()
				gotUnsafe := unsafeAlone
				putsCount := len(seenPuts)
				mu.Unlock()
				if gotUnsafe {
					t.Fatalf("sent conflicting enable %q alone while live MTP was still active! puts=%+v", target.enableKey, seenPuts)
				}
				if mode == modeRejectDrafterOnly {
					if rec.Code != http.StatusOK {
						t.Fatalf("reject_drafter_only expected HTTP 200 after stripping optional drafter while keeping off, got %d %s", rec.Code, rec.Body.String())
					}
					if putsCount < 2 {
						t.Fatalf("expected initial PUT + retry without speculative_drafter, got %d puts", putsCount)
					}
				} else {
					if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "mutually_exclusive_prerequisite_rejected") {
						t.Fatalf("%s expected 409 mutually_exclusive_prerequisite_rejected, got %d %s", mode, rec.Code, rec.Body.String())
					}
				}

				// 2. Preload persistence path (applyModelPresetBeforeOMLXLoad) under live MTP.
				mu.Lock()
				mtpActive = true
				unsafeAlone = false
				seenPuts = nil
				mu.Unlock()
				caps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, "qwen3-8b:4bit")
				caps.HasActiveSpeculative = true
				if _, _, err := lib.PresetStore().Set("qwen3-8b:4bit", target.preset, caps); err != nil {
					t.Fatalf("seed preload preset: %v", err)
				}
				_, preloadErr := lib.applyModelPresetBeforeOMLXLoad(context.Background(), "qwen3-8b:4bit", backend, true)
				mu.Lock()
				gotUnsafePreload := unsafeAlone
				mu.Unlock()
				if gotUnsafePreload {
					t.Fatalf("preload sent conflicting enable %q alone while live MTP was still active!", target.enableKey)
				}
				if mode == modeRejectDrafterOnly {
					if preloadErr != nil {
						t.Fatalf("preload reject_drafter_only error: %v", preloadErr)
					}
				} else {
					if !errors.Is(preloadErr, ErrMutuallyExclusivePrerequisiteRejected) {
						t.Fatalf("preload %s err=%v, want ErrMutuallyExclusivePrerequisiteRejected", mode, preloadErr)
					}
					// Disk preset must NOT have speculative_decoding="off" stripped leaving conflicting enable alone.
					persisted, found, getErr := lib.PresetStore().Get("qwen3-8b:4bit")
					if getErr != nil || !found || persisted.SpeculativeDecoding != "off" {
						t.Fatalf("preload persistence corrupted off prerequisite on disk: found=%v preset=%+v err=%v", found, persisted, getErr)
					}
				}
			})
		}
	}
}

// TestOMLXWave2GenerationPinnedConflictRevalidationAcrossTuningRestart verifies
// R3 P1-3: when a memory/cache tuning restart advances the runtime process
// generation between the initial conflict GET (clean on gen-1) and settings PUT
// (LoRA active on gen-2), save MUST revalidate live conflicts on gen-2, return
// HTTP 409 speculative_lora_conflict, roll back disk preset, and issue ZERO
// conflicting PUT /settings calls on gen-2!
func TestOMLXWave2GenerationPinnedConflictRevalidationAcrossTuningRestart(t *testing.T) {
	var (
		mu              sync.Mutex
		restartedToGen2 bool
		gen2SettingsPut int
		settingsGets    int
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"qwen3-8b:4bit","loaded":true,"context_length":32768}]}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/load"):
			_, _ = w.Write([]byte(`{"status":"loaded"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
			mu.Lock()
			settingsGets++
			onGen2 := restartedToGen2
			mu.Unlock()
			if onGen2 {
				_, _ = w.Write([]byte(`{"lora_adapter":"gen2-active-lora"}`))
			} else {
				_, _ = w.Write([]byte(`{"turboquant_kv_enabled":false}`))
			}
		case r.Method == http.MethodPut && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
			mu.Lock()
			if restartedToGen2 {
				gen2SettingsPut++
			}
			mu.Unlock()
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	stateDir := t.TempDir()
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatal(err)
	}
	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
		OMLXRestartOptions: OMLXRestartTuningOptions{
			StopFn: func(context.Context) error { return nil },
			StartFn: func(context.Context, OMLXConfig, map[string]string) error {
				mu.Lock()
				restartedToGen2 = true
				mu.Unlock()
				return nil
			},
			HealthFn: func(context.Context) bool { return true },
		},
	})

	// Trigger BOTH a memory_guard_gb tuning restart AND speculative_decoding=dflash on apply_now=true.
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id":"qwen3-8b:4bit",
		"apply_now":true,
		"preset":{"memory_guard_gb":16,"speculative_decoding":"dflash","speculative_drafter":"draft:4bit"}
	}`)))
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "speculative_lora_conflict") {
		t.Fatalf("expected 409 speculative_lora_conflict after gen-2 revalidation, got %d %s", rec.Code, rec.Body.String())
	}
	mu.Lock()
	puts := gen2SettingsPut
	gets := settingsGets
	mu.Unlock()
	if puts != 0 {
		t.Fatalf("issued %d conflicting PUT /settings calls on gen-2, want 0", puts)
	}
	if gets < 2 {
		t.Fatalf("expected gen-1 initial GET + gen-2 revalidation GET, got %d", gets)
	}
	if _, found, err := lib.PresetStore().Get("qwen3-8b:4bit"); err != nil || found {
		t.Fatalf("failed gen-2 conflict must roll back persisted preset, found=%v err=%v", found, err)
	}
}

// TestOMLXWave2ConflictProbeStrictJSONTypeValidation verifies R3 P2-2: valid
// JSON containing unexpected/non-canonical types for conflict-relevant fields
// MUST propagate Unknown (Readable=false -> HTTP 503), NEVER silently false.
func TestOMLXWave2ConflictProbeStrictJSONTypeValidation(t *testing.T) {
	malformedPayloads := []struct {
		name string
		body string
	}{
		{"numeric_moe_offload_enabled", `{"moe_offload_enabled":1}`},
		{"string_moe_offload_enabled", `{"moe_offload_enabled":"true"}`},
		{"null_moe_offload_enabled", `{"moe_offload_enabled":null}`},
		{"null_ssd_offload_enabled", `{"ssd_offload_enabled":null}`},
		{"string_speculative_enabled", `{"speculative_enabled":"true"}`},
		{"numeric_speculative_enabled", `{"speculative_enabled":1}`},
		{"object_speculative_enabled", `{"speculative_enabled":{}}`},
		{"null_speculative_enabled", `{"speculative_enabled":null}`},
		{"null_lora_enabled", `{"lora_enabled":null}`},
		{"numeric_lora_enabled", `{"lora_enabled":1}`},
		{"numeric_lora_adapter", `{"lora_adapter":123}`},
		{"string_lora_adapters", `{"lora_adapters":"adapter-1"}`},
		{"non_string_element_in_lora_adapters", `{"lora_adapters":[123]}`},
		{"empty_object_in_lora_adapters", `{"lora_adapters":[{}]}`},
		{"unrecognized_object_in_lora_adapters", `{"lora_adapters":[{"foo":"bar"}]}`},
		{"empty_string_in_lora_adapters", `{"lora_adapters":[""]}`},
		{"non_bool_enabled_in_lora_adapters", `{"lora_adapters":[{"name":"a","enabled":null}]}`},
		{"numeric_speculative_decoding", `{"speculative_decoding":2}`},
		{"unrecognized_speculative_decoding_string", `{"speculative_decoding":"unknown_mode"}`},
		{"numeric_speculative_drafter", `{"speculative_drafter":42}`},
		{"unrecognized_moe_offload_string", `{"moe_offload":"maybe"}`},
	}

	var (
		mu       sync.Mutex
		currBody = `{}`
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.URL.Path == "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"qwen3-8b:4bit","loaded":false,"context_length":32768}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
			mu.Lock()
			b := currBody
			mu.Unlock()
			_, _ = w.Write([]byte(b))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	stateDir := t.TempDir()
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatal(err)
	}
	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{StateDir: stateDir, Library: lib})

	for _, tc := range malformedPayloads {
		t.Run(tc.name, func(t *testing.T) {
			var parsed map[string]any
			if err := json.Unmarshal([]byte(tc.body), &parsed); err != nil {
				t.Fatalf("unmarshal %s: %v", tc.body, err)
			}
			snap := DetectOMLXSettingsLiveConflicts(parsed)
			if snap.Readable || snap.ActiveLoRA != OMLXConflictStatusUnknown ||
				snap.MoEOffload != OMLXConflictStatusUnknown || snap.ActiveSpeculative != OMLXConflictStatusUnknown {
				t.Fatalf("DetectOMLXSettingsLiveConflicts(%s) = %+v, want unreadable Unknown", tc.body, snap)
			}
			mu.Lock()
			currBody = tc.body
			mu.Unlock()

			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
				"model_id":"qwen3-8b:4bit",
				"preset":{"speculative_decoding":"dflash"}
			}`)))
			if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "speculative_conflict_check_unavailable") {
				t.Fatalf("%s expected 503 speculative_conflict_check_unavailable, got %d %s", tc.name, rec.Code, rec.Body.String())
			}
		})
	}

	// Documented nullable clear fields (active_lora: null, speculative_drafter: null, etc.)
	// and recognized valid lora_adapters objects remain readable.
	t.Run("documented_nullable_clears_and_valid_adapter_objects", func(t *testing.T) {
		var clearDoc map[string]any
		_ = json.Unmarshal([]byte(`{"active_lora":null,"lora_adapter":null,"speculative_drafter":null,"speculative_decoding":null,"moe_offload_enabled":false,"speculative_enabled":false}`), &clearDoc)
		snapClear := DetectOMLXSettingsLiveConflicts(clearDoc)
		if !snapClear.Readable || snapClear.ActiveLoRA != OMLXConflictStatusFalse ||
			snapClear.MoEOffload != OMLXConflictStatusFalse || snapClear.ActiveSpeculative != OMLXConflictStatusFalse {
			t.Fatalf("documented nullable clears failed: %+v", snapClear)
		}

		var activeObj map[string]any
		_ = json.Unmarshal([]byte(`{"lora_adapters":[{"name":"adapter-v1","enabled":true}]}`), &activeObj)
		if snap := DetectOMLXSettingsLiveConflicts(activeObj); !snap.Readable || snap.ActiveLoRA != OMLXConflictStatusTrue {
			t.Fatalf("active lora_adapters object failed: %+v", snap)
		}

		var disabledObj map[string]any
		_ = json.Unmarshal([]byte(`{"lora_adapters":[{"name":"adapter-v1","enabled":false}]}`), &disabledObj)
		if snap := DetectOMLXSettingsLiveConflicts(disabledObj); !snap.Readable || snap.ActiveLoRA != OMLXConflictStatusFalse {
			t.Fatalf("disabled lora_adapters object failed: %+v", snap)
		}
	})
}

// TestOMLXWave2RecommendationToDownloadCatalogResolutionRoundTrip verifies
// R3 P2-3: GET /v1/local-models/omlx/hf-recommendations resolves canonical
// catalog_model_id (while keeping repo_id intact), passes catalog_model_id
// directly into POST /v1/local-models/omlx/download end-to-end, leaves unmapped
// items with empty catalog_model_id, and still rejects raw HF slugs with HTTP 400.
func TestOMLXWave2RecommendationToDownloadCatalogResolutionRoundTrip(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[]}`))
		case "/admin/api/hf/recommendations":
			_, _ = w.Write([]byte(`{
				"chip_generation": "M4 Pro",
				"total_memory_gb": 24,
				"recommendations": [
					{
						"id": "mlx-community/Qwen3-14B-oQe",
						"name": "Qwen3 14B",
						"quantization": "oQe",
						"estimated_tok_s": 38.4,
						"selected_files": ["config.json", "model-00001-of-00002.safetensors"]
					},
					{
						"id": "mlx-community/Unmapped-70B-oQe",
						"name": "Unmapped 70B",
						"quantization": "oQe"
					}
				]
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	fake := newFakeTool(t)
	mappedModel := model("qwen3-14b:oQe", "absent")
	mappedModel["engine"] = EngineOMLX
	mappedModel["quant"] = "oQe"
	mappedModel["source_url"] = "https://huggingface.co/mlx-community/Qwen3-14B-oQe"
	fake.write("status.json", status(mappedModel))
	fake.script("download", fakeScript{
		AvailableFiles: []string{"config.json", "model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors"},
		Lines: []fakeLine{
			{Line: progressLine("qwen3-14b:oQe", "download", 1, 2)},
			{Line: resultLine("qwen3-14b:oQe")},
		},
	})

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatal(err)
	}
	lib := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		StateDirectory:    t.TempDir(),
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:      lib,
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})

	// 1. Fetch recommendations and verify catalog_model_id resolution.
	recGet := httptest.NewRecorder()
	handler.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/hf-recommendations", nil))
	if recGet.Code != http.StatusOK {
		t.Fatalf("hf-recommendations status=%d body=%s", recGet.Code, recGet.Body.String())
	}
	var recEnv struct {
		OK   bool                        `json:"ok"`
		Data OMLXHFRecommendationsResult `json:"data"`
	}
	if err := json.Unmarshal(recGet.Body.Bytes(), &recEnv); err != nil {
		t.Fatalf("decode recommendations: %v", err)
	}
	if !recEnv.OK || !recEnv.Data.Supported || len(recEnv.Data.Recommendations) != 2 {
		t.Fatalf("unexpected recommendations response: %+v", recEnv)
	}
	mapped := recEnv.Data.Recommendations[0]
	unmapped := recEnv.Data.Recommendations[1]
	if mapped.RepoID != "mlx-community/Qwen3-14B-oQe" || mapped.CatalogModelID != "qwen3-14b:oQe" {
		t.Fatalf("unexpected mapped recommendation item: %+v", mapped)
	}
	if unmapped.RepoID != "mlx-community/Unmapped-70B-oQe" || unmapped.CatalogModelID != "" {
		t.Fatalf("unmapped recommendation must have empty catalog_model_id: %+v", unmapped)
	}

	// 2. Download using resolved catalog_model_id + selected_files succeeds end-to-end!
	dlBody, _ := json.Marshal(OMLXSelectiveDownloadRequest{
		ModelID:       mapped.CatalogModelID,
		SelectedFiles: mapped.SelectedFiles,
	})
	recDL := httptest.NewRecorder()
	handler.ServeHTTP(recDL, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download", bytes.NewReader(dlBody)))
	if recDL.Code != http.StatusOK {
		t.Fatalf("catalog_model_id download status=%d body=%s", recDL.Code, recDL.Body.String())
	}
	var dlEnv struct {
		OK   bool                        `json:"ok"`
		Data OMLXSelectiveDownloadResult `json:"data"`
	}
	if err := json.Unmarshal(recDL.Body.Bytes(), &dlEnv); err != nil {
		t.Fatal(err)
	}
	if !dlEnv.OK || !dlEnv.Data.Supported || !dlEnv.Data.Accepted || dlEnv.Data.ModelID != "qwen3-14b:oQe" {
		t.Fatalf("unexpected download result: %+v", dlEnv)
	}
	expectedModelDest, _, err := ResolveSelectiveDownloadModelDir(lib.ModelsDir(), "qwen3-14b:oQe", lib.catalogRowForModel("qwen3-14b:oQe"))
	if err != nil {
		t.Fatalf("ResolveSelectiveDownloadModelDir: %v", err)
	}
	waitFor(t, "recommended selected files placed in model-owned dir", func() bool {
		_, err1 := os.Stat(filepath.Join(expectedModelDest, "config.json"))
		_, err2 := os.Stat(filepath.Join(expectedModelDest, "model-00001-of-00002.safetensors"))
		return err1 == nil && err2 == nil
	})

	// 3. Raw HF slug (mlx-community/Qwen3-14B-oQe) MUST still be rejected with HTTP 400!
	rawSlugBody, _ := json.Marshal(OMLXSelectiveDownloadRequest{ModelID: mapped.ID})
	recRaw := httptest.NewRecorder()
	handler.ServeHTTP(recRaw, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download", bytes.NewReader(rawSlugBody)))
	if recRaw.Code != http.StatusBadRequest || !strings.Contains(recRaw.Body.String(), "invalid_model_id") {
		t.Fatalf("raw HF slug download must fail with 400 invalid_model_id, got %d %s", recRaw.Code, recRaw.Body.String())
	}
}

// TestOMLXWave2DownloadUnsupportedPlatformGate verifies R3 P2-4: on non-Apple
// Silicon hosts, POST /v1/local-models/omlx/download returns HTTP 200
// {supported:false, reason:"unsupported_platform", accepted:false} with ZERO Act calls.
func TestOMLXWave2DownloadUnsupportedPlatformGate(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("status.json", status(model("qwen3-8b:4bit", "absent")))
	lib := newLibrary(t, fake, &recorder{}, 10*time.Second)

	for _, host := range []struct {
		platform string
		arch     string
	}{
		{"linux", "amd64"},
		{"windows", "amd64"},
		{"darwin", "amd64"},
	} {
		t.Run(host.platform+"_"+host.arch, func(t *testing.T) {
			handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
				Library:      lib,
				HostPlatform: host.platform,
				HostArch:     host.arch,
			})
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(
				http.MethodPost,
				"/v1/local-models/omlx/download",
				strings.NewReader(`{"model_id":"qwen3-8b:4bit","selected_files":["config.json"]}`),
			))
			if rec.Code != http.StatusOK {
				t.Fatalf("expected 200 degraded download on %s/%s, got %d %s", host.platform, host.arch, rec.Code, rec.Body.String())
			}
			var env struct {
				OK   bool                        `json:"ok"`
				Data OMLXSelectiveDownloadResult `json:"data"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
				t.Fatal(err)
			}
			if !env.OK || env.Data.Supported || env.Data.Accepted || env.Data.Reason != OMLXDegradeReasonUnsupportedPlatform {
				t.Fatalf("unexpected unsupported platform download envelope: %+v", env)
			}
			if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "download") {
				t.Fatalf("unsupported platform download must perform 0 Act/tool calls, saw: %s", calls)
			}
		})
	}
}

// TestOMLXWave2CacheProbeTrailingWhitespacePastEnvelopeCap verifies R3 P3-1:
// trailing whitespace exhausting LimitedReader on the second Decode (io.EOF)
// MUST still be rejected with HTTP 413 prompt_too_large.
func TestOMLXWave2CacheProbeTrailingWhitespacePastEnvelopeCap(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"total_tokens":4,"hot_ram_tokens":4,"hot_ram_blocks":1}`))
	}))
	t.Cleanup(srv.Close)

	backend, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, TotalMemoryBytes: 24 << 30})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		StandaloneBackend: backend,
		HostPlatform:      "darwin",
		HostArch:          "arm64",
	})

	prefix := `{"prompt":"hello"}`

	// 1. Exactly maxOMLXCacheProbeHTTPBodyBytes (JSON + trailing spaces) MUST PASS.
	exactPad := maxOMLXCacheProbeHTTPBodyBytes - len(prefix)
	recExact := httptest.NewRecorder()
	handler.ServeHTTP(recExact, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/cache/probe",
		strings.NewReader(prefix+strings.Repeat(" ", exactPad)),
	))
	if recExact.Code != http.StatusOK {
		t.Fatalf("exact-cap trailing whitespace failed: status=%d body=%s", recExact.Code, recExact.Body.String())
	}

	// 2. maxOMLXCacheProbeHTTPBodyBytes + 1 (trailing spaces exhausting LimitedReader on 2nd Decode EOF) MUST return 413!
	recOverByOne := httptest.NewRecorder()
	handler.ServeHTTP(recOverByOne, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/cache/probe",
		strings.NewReader(prefix+strings.Repeat(" ", exactPad+1)),
	))
	if recOverByOne.Code != http.StatusRequestEntityTooLarge || !strings.Contains(recOverByOne.Body.String(), "prompt_too_large") {
		t.Fatalf("over-by-1 trailing whitespace must return 413 prompt_too_large, got %d %s", recOverByOne.Code, recOverByOne.Body.String())
	}

	// 3. Large trailing whitespace padding (1 MiB) MUST return 413 prompt_too_large!
	recHugeWS := httptest.NewRecorder()
	handler.ServeHTTP(recHugeWS, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/cache/probe",
		strings.NewReader(prefix+strings.Repeat(" ", 1<<20)),
	))
	if recHugeWS.Code != http.StatusRequestEntityTooLarge || !strings.Contains(recHugeWS.Body.String(), "prompt_too_large") {
		t.Fatalf("huge trailing whitespace must return 413 prompt_too_large, got %d %s", recHugeWS.Code, recHugeWS.Body.String())
	}
}

// TestOMLXWave2SelectiveDownloadModelIsolationAndForeignRootRejection verifies
// R4 P1-1: two distinct models selecting identically named files (config.json,
// shard-01.safetensors) place into isolated model-owned directories with zero
// cross-model overwrite, while foreign or ambiguous staged roots are strictly
// rejected without touching existing weights.
func TestOMLXWave2SelectiveDownloadModelIsolationAndForeignRootRejection(t *testing.T) {
	fake := newFakeTool(t)
	modelA := model("qwen3-8b:4bit", "absent")
	modelA["engine"] = EngineOMLX
	modelB := model("qwen3-14b:oQe", "absent")
	modelB["engine"] = EngineOMLX
	fake.write("status.json", status(modelA, modelB))

	lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:      lib,
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})
	modelsDir := lib.ModelsDir()

	// 1. Download Model A config.json + shard-01.safetensors.
	fake.script("download", fakeScript{
		AvailableFiles:    []string{"config.json", "shard-01.safetensors"},
		FileContentPrefix: "modelA:",
		Lines: []fakeLine{
			{Line: progressLine("qwen3-8b:4bit", "download", 1, 2)},
			{Line: resultLine("qwen3-8b:4bit")},
		},
	})
	recA := httptest.NewRecorder()
	handler.ServeHTTP(recA, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download",
		strings.NewReader(`{"model_id":"qwen3-8b:4bit","selected_files":["config.json","shard-01.safetensors"]}`)))
	if recA.Code != http.StatusOK {
		t.Fatalf("Model A download status=%d body=%s", recA.Code, recA.Body.String())
	}
	destA, _, err := ResolveSelectiveDownloadModelDir(modelsDir, "qwen3-8b:4bit", nil)
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "Model A files committed", func() bool {
		_, e := os.Stat(filepath.Join(destA, "shard-01.safetensors"))
		return e == nil && lib.ActiveJobCount() == 0
	})

	// 2. Download Model B config.json + shard-01.safetensors (identical filenames!).
	fake.script("download", fakeScript{
		AvailableFiles:    []string{"config.json", "shard-01.safetensors"},
		FileContentPrefix: "modelB:",
		Lines: []fakeLine{
			{Line: progressLine("qwen3-14b:oQe", "download", 1, 2)},
			{Line: resultLine("qwen3-14b:oQe")},
		},
	})
	recB := httptest.NewRecorder()
	handler.ServeHTTP(recB, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download",
		strings.NewReader(`{"model_id":"qwen3-14b:oQe","selected_files":["config.json","shard-01.safetensors"]}`)))
	if recB.Code != http.StatusOK {
		t.Fatalf("Model B download status=%d body=%s", recB.Code, recB.Body.String())
	}
	destB, _, err := ResolveSelectiveDownloadModelDir(modelsDir, "qwen3-14b:oQe", nil)
	if err != nil {
		t.Fatal(err)
	}
	if destA == destB {
		t.Fatalf("distinct models must never share destination directory: %s", destA)
	}
	waitFor(t, "Model B files committed", func() bool {
		_, e := os.Stat(filepath.Join(destB, "shard-01.safetensors"))
		return e == nil && lib.ActiveJobCount() == 0
	})

	// Both models MUST retain their own distinct config.json and shard-01.safetensors!
	if rawA, err := os.ReadFile(filepath.Join(destA, "config.json")); err != nil || string(rawA) != "modelA:config.json" {
		t.Fatalf("Model A config.json overwritten or missing: %q err=%v", string(rawA), err)
	}
	if rawB, err := os.ReadFile(filepath.Join(destB, "config.json")); err != nil || string(rawB) != "modelB:config.json" {
		t.Fatalf("Model B config.json wrong: %q err=%v", string(rawB), err)
	}

	// 3. Foreign staged subdirectory MUST be rejected without modifying Model A's existing files!
	stageForeign := t.TempDir()
	foreignDir := filepath.Join(stageForeign, "unrelated-other-model")
	if err := os.MkdirAll(foreignDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(foreignDir, "config.json"), []byte("foreign-overwrite"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := CommitStagedSelectedDownloadFilesForModel(stageForeign, modelsDir, "qwen3-8b:4bit", nil, []string{"config.json"}); !errors.Is(err, ErrInvalidSelectedDownloadFiles) {
		t.Fatalf("foreign staged subdir err=%v, want ErrInvalidSelectedDownloadFiles", err)
	}
	if rawA, err := os.ReadFile(filepath.Join(destA, "config.json")); err != nil || string(rawA) != "modelA:config.json" {
		t.Fatalf("foreign subdir attempt modified existing Model A weight: %q err=%v", string(rawA), err)
	}

	// 4. Ambiguous dual roots (flat + owning subdir both containing config.json) MUST be rejected!
	stageAmbig := t.TempDir()
	ownSubdir, err := CanonicalSelectiveDownloadModelSubdir("qwen3-8b:4bit")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(stageAmbig, ownSubdir), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stageAmbig, "config.json"), []byte("flat"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stageAmbig, ownSubdir, "config.json"), []byte("nested"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := CommitStagedSelectedDownloadFilesForModel(stageAmbig, modelsDir, "qwen3-8b:4bit", nil, []string{"config.json"}); !errors.Is(err, ErrInvalidSelectedDownloadFiles) {
		t.Fatalf("ambiguous staged roots err=%v, want ErrInvalidSelectedDownloadFiles", err)
	}
	if rawA, err := os.ReadFile(filepath.Join(destA, "config.json")); err != nil || string(rawA) != "modelA:config.json" {
		t.Fatalf("ambiguous attempt modified existing Model A weight: %q err=%v", string(rawA), err)
	}
}

// TestOMLXWave2SelectiveDownloadCompleteManifestFailClosed verifies R4 P1-2:
// partial staging (1 of 2 requested shards) and ignored staging_dir (0 matches)
// MUST both fail closed with DOWNLOAD_FAILED and ZERO partial publishes.
func TestOMLXWave2SelectiveDownloadCompleteManifestFailClosed(t *testing.T) {
	t.Run("partial_1_of_2_shards_fails_closed_with_zero_placement", func(t *testing.T) {
		fake := newFakeTool(t)
		omlxRow := model("qwen3-8b:4bit", "absent")
		omlxRow["engine"] = EngineOMLX
		fake.write("status.json", status(omlxRow))
		// Only stage 1 of 2 requested files!
		fake.script("download", fakeScript{
			AvailableFiles: []string{"config.json"},
			Lines: []fakeLine{
				{Line: progressLine("qwen3-8b:4bit", "download", 1, 2)},
				{Line: resultLine("qwen3-8b:4bit")},
			},
		})
		lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"qwen3-8b:4bit","selected_files":["config.json","shard-01.safetensors"]}`)))
		if rec.Code != http.StatusOK {
			t.Fatalf("download start status=%d body=%s", rec.Code, rec.Body.String())
		}
		waitFor(t, "partial download failed closed", func() bool {
			return lib.ActiveJobCount() == 0
		})
		// Published snapshot MUST explicitly surface State=failed and Error.Code=DOWNLOAD_FAILED
		// and place ZERO files (no partial publish, no silent success!).
		waitFor(t, "partial download snapshot surfaced DOWNLOAD_FAILED", func() bool {
			row := lib.catalogRowForModel("qwen3-8b:4bit")
			return row != nil && row.State == "failed" && row.Error != nil && row.Error.Code == "DOWNLOAD_FAILED"
		})
		destDir, _, _ := ResolveSelectiveDownloadModelDir(lib.ModelsDir(), "qwen3-8b:4bit", nil)
		if _, err := os.Stat(filepath.Join(destDir, "config.json")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("partial download must not publish partial file config.json, stat err=%v", err)
		}
	})

	t.Run("kit_ignoring_staging_dir_fails_closed", func(t *testing.T) {
		fake := newFakeTool(t)
		omlxRow := model("qwen3-8b:4bit", "absent")
		omlxRow["engine"] = EngineOMLX
		fake.write("status.json", status(omlxRow))
		pkgDir := filepath.Join(fake.tool.ModuleDirectory, "localmodels")
		if err := os.MkdirAll(pkgDir, 0o700); err != nil {
			t.Fatal(err)
		}
		_ = os.WriteFile(filepath.Join(pkgDir, "model_server.py"), []byte("# fake kit\n"), 0o600)
		_ = os.WriteFile(filepath.Join(pkgDir, "model_management.py"), []byte("# fake mgmt\n"), 0o600)

		mgmtSecret := strings.Repeat("y", 40)
		serveSecret := strings.Repeat("x", 40)
		kitSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v1/library/status":
				data, _ := os.ReadFile(filepath.Join(fake.state, "status.json"))
				_, _ = w.Write(data)
			case r.Method == http.MethodPost && r.URL.Path == libraryActions:
				// Deliberately ignore staging_dir and write 0 files!
				jobID := r.Header.Get("X-LocalModels-Request")
				w.WriteHeader(http.StatusAccepted)
				_, _ = fmt.Fprintf(w, `{"job_id":%q}`, jobID)
			case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/jobs/") && strings.HasSuffix(r.URL.Path, "/events"):
				_, _ = fmt.Fprintf(w, "{\"data\":%s}\n", string(resultLine("qwen3-8b:4bit")))
				_, _ = fmt.Fprintln(w, `{"exit_code":0}`)
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(kitSrv.Close)

		fake.write("handshake.json", map[string]any{
			"schema":           "localmodels.model-server/v1",
			"token":            serveSecret,
			"management_token": mgmtSecret,
			"capacity":         true,
			"port":             kitSrv.Listener.Addr().(*net.TCPAddr).Port,
		})

		lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"qwen3-8b:4bit","selected_files":["shard-01.safetensors"]}`)))
		if rec.Code != http.StatusOK {
			t.Fatalf("kit download start status=%d body=%s", rec.Code, rec.Body.String())
		}
		waitFor(t, "ignored staging_dir kit job surfaced DOWNLOAD_FAILED", func() bool {
			row := lib.catalogRowForModel("qwen3-8b:4bit")
			return lib.ActiveJobCount() == 0 && row != nil && row.State == "failed" && row.Error != nil && row.Error.Code == "DOWNLOAD_FAILED"
		})
	})
}

// TestOMLXWave2PreloadRevisionConvergenceNoSplitBrain verifies R4 P2-2: when a
// tuning restart for revision A is in flight and a concurrent deferred revision
// B (with different memory_guard_gb, context_length, and speculative decoding)
// is saved, applyModelPresetBeforeOMLXLoadWithOptions converges atomically on
// revision B so process tuning, settings PUT, and returned preset all match B.
func TestOMLXWave2PreloadRevisionConvergenceNoSplitBrain(t *testing.T) {
	var (
		mu       sync.Mutex
		putCalls []map[string]any
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"qwen3-8b:4bit","loaded":false,"context_length":32768}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
			_, _ = w.Write([]byte(`{"turboquant_kv_enabled":false}`))
		case r.Method == http.MethodPut && r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			putCalls = append(putCalls, body)
			mu.Unlock()
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	stateDir := t.TempDir()
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatal(err)
	}
	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	modelID := "qwen3-8b:4bit"
	caps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, modelID)
	guardA := 14
	ctxA := uint64(16384)
	if _, _, err := lib.PresetStore().Set(modelID, ModelPreset{
		MemoryGuardGB:       &guardA,
		ContextLength:       &ctxA,
		SpeculativeDecoding: "dflash",
	}, caps); err != nil {
		t.Fatalf("seed revision A: %v", err)
	}

	var wroteRevB atomic.Bool
	var observedRestartGuards []int
	restartOpts := OMLXRestartTuningOptions{
		StopFn: func(context.Context) error { return nil },
		StartFn: func(_ context.Context, cfg OMLXConfig, _ map[string]string) error {
			mu.Lock()
			observedRestartGuards = append(observedRestartGuards, cfg.MemoryGuardGB)
			mu.Unlock()
			// While revision A's restart is running, save concurrent deferred revision B!
			if wroteRevB.CompareAndSwap(false, true) {
				guardB := 18
				ctxB := uint64(32768)
				if _, _, sErr := lib.PresetStore().Set(modelID, ModelPreset{
					MemoryGuardGB:       &guardB,
					ContextLength:       &ctxB,
					SpeculativeDecoding: "mtp",
					SpeculativeDrafter:  "mtp-head:4bit",
				}, caps); sErr != nil {
					return sErr
				}
			}
			return nil
		},
		HealthFn: func(context.Context) bool { return true },
	}

	applied, err := lib.applyModelPresetBeforeOMLXLoadWithOptions(context.Background(), modelID, backend, true, restartOpts)
	if err != nil {
		t.Fatalf("applyModelPresetBeforeOMLXLoadWithOptions: %v", err)
	}
	// Process tuning, applied settings PUT, and returned preset MUST ALL match revision B!
	if gotGuard := backend.Config().MemoryGuardGB; gotGuard != 18 {
		t.Fatalf("process MemoryGuardGB=%d, want 18 (revision B); split-brain detected! restarts=%v", gotGuard, observedRestartGuards)
	}
	if applied == nil || applied.MemoryGuardGB == nil || *applied.MemoryGuardGB != 18 ||
		applied.ContextLength == nil || *applied.ContextLength != 32768 ||
		applied.SpeculativeDecoding != "mtp" || applied.SpeculativeDrafter != "mtp-head:4bit" {
		t.Fatalf("returned preset does not match revision B: %+v", applied)
	}
	mu.Lock()
	puts := slices.Clone(putCalls)
	mu.Unlock()
	if len(puts) != 1 || puts[0]["speculative_decoding"] != "mtp" || puts[0]["speculative_drafter"] != "mtp-head:4bit" {
		t.Fatalf("expected single PUT for converged revision B, got %+v", puts)
	}
}

// TestOMLXWave2DownloadPreDispatchCatalogValidation verifies R4 P2-5:
// POST /v1/local-models/omlx/download returns pre-dispatch HTTP 400 with ZERO
// Act calls for raw slash slugs, unknown/stale IDs, non-oMLX-owned IDs, and
// ambiguous catalog IDs.
func TestOMLXWave2DownloadPreDispatchCatalogValidation(t *testing.T) {
	newMockOMLX := func(modelID string) *OMLXBackend {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/admin/api/models":
				_, _ = fmt.Fprintf(w, `{"models":[{"id":%q,"loaded":false,"context_length":32768}]}`, modelID)
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(srv.Close)
		b, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, TotalMemoryBytes: 24 << 30})
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	b1 := newMockOMLX("dup-model:4bit")
	b2 := newMockOMLX("dup-model:4bit")

	fake := newFakeTool(t)
	llamaRow := model("llama-model:Q4_K_M", "absent")
	llamaRow["engine"] = "llama.cpp"
	mlxRow := model("mlx-generic:4bit", "absent")
	mlxRow["engine"] = EngineMLX
	validRow := model("valid-omlx:4bit", "absent")
	validRow["engine"] = EngineOMLX
	fake.write("status.json", status(llamaRow, mlxRow, validRow))

	lib := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		StateDirectory:    t.TempDir(),
		Backends:          []LocalModelBackend{b1, b2},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:      lib,
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})

	for _, tc := range []struct {
		name     string
		modelID  string
		wantCode string
	}{
		{"raw_hf_slash_slug", "mlx-community/Qwen3-14B-oQe", "invalid_model_id"},
		{"syntactically_valid_unknown_id", "nonexistent-model:4bit", "invalid_model_id"},
		{"non_omlx_llamacpp_id", "llama-model:Q4_K_M", "model_not_omlx"},
		{"non_omlx_generic_mlx_id", "mlx-generic:4bit", "model_not_omlx"},
		{"ambiguous_multi_backend_catalog_id", "dup-model:4bit", "ambiguous_model_id"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body, _ := json.Marshal(OMLXSelectiveDownloadRequest{
				ModelID:       tc.modelID,
				SelectedFiles: []string{"config.json"},
			})
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download", bytes.NewReader(body)))
			if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), tc.wantCode) {
				t.Fatalf("%s expected 400 %s, got %d %s", tc.name, tc.wantCode, rec.Code, rec.Body.String())
			}
		})
	}
	if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "download") {
		t.Fatalf("pre-dispatch rejected downloads must perform 0 Act/tool calls, saw: %s", calls)
	}
}

func testNonAbsentStorageRow(id, engine, dir, fileName string, dedicated bool) map[string]any {
	row := model(id, "idle")
	row["engine"] = engine
	primaryPath := filepath.Join(dir, fileName)
	row["storage"] = map[string]any{
		"dir":           dir,
		"primary_path":  primaryPath,
		"dedicated_dir": dedicated,
		"disk_bytes":    128,
		"files_present": true,
		"files": []map[string]any{
			{
				"path":       primaryPath,
				"role":       "other",
				"size_bytes": 128,
				"present":    true,
			},
		},
	}
	return row
}

// TestOMLXWave2R5UniqueTargetDirectoryOwnershipNonAbsentRows verifies R5 P1-1:
// unique target directory ownership is proved across all catalog rows BOTH
// before starting download AND right before atomic publish using real
// non-absent catalog rows with populated storage.
func TestOMLXWave2R5UniqueTargetDirectoryOwnershipNonAbsentRows(t *testing.T) {
	t.Run("shared_dedicated_dir_between_two_non_absent_rows_fails_closed", func(t *testing.T) {
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
		sharedDir := filepath.Join(modelsDir, "shared-dedicated")
		if err := os.MkdirAll(sharedDir, 0o700); err != nil {
			t.Fatal(err)
		}
		origPath := filepath.Join(sharedDir, "config.json")
		if err := os.WriteFile(origPath, []byte("modelA-original"), 0o600); err != nil {
			t.Fatal(err)
		}

		rowA := testNonAbsentStorageRow("model-a:4bit", EngineOMLX, sharedDir, "config.json", true)
		rowB := testNonAbsentStorageRow("model-b:4bit", EngineOMLX, sharedDir, "config.json", true)
		fake.write("status.json", status(rowA, rowB))

		lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})

		// Pre-download gate MUST fail closed with 400 and 0 tool download calls.
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPost,
			"/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"model-b:4bit","selected_files":["config.json"]}`),
		))
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "invalid_selected_files") {
			t.Fatalf("shared dedicated dir download expected 400 invalid_selected_files, got %d %s", rec.Code, rec.Body.String())
		}
		if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "download") {
			t.Fatalf("shared dedicated dir collision must perform 0 download calls, saw: %s", calls)
		}

		// Publish-time gate MUST ALSO fail closed right before atomic rename!
		stageDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(stageDir, "config.json"), []byte("modelB-overwrite"), 0o600); err != nil {
			t.Fatal(err)
		}
		snap := lib.Snapshot()
		if _, _, err := CommitStagedSelectedDownloadFilesForModelWithSnapshot(stageDir, modelsDir, "model-b:4bit", catalogRowInSnapshot(snap, "model-b:4bit"), snap, []string{"config.json"}); !errors.Is(err, ErrInvalidSelectedDownloadFiles) {
			t.Fatalf("publish-time shared dedicated dir err=%v, want ErrInvalidSelectedDownloadFiles", err)
		}
		if got, err := os.ReadFile(origPath); err != nil || string(got) != "modelA-original" {
			t.Fatalf("existing config.json was modified: %q err=%v", string(got), err)
		}
	})

	t.Run("row_b_claiming_row_a_canonical_dir_fails_closed", func(t *testing.T) {
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
		canonA, err := CanonicalSelectiveDownloadModelSubdir("model-a:4bit")
		if err != nil {
			t.Fatal(err)
		}
		canonADir := filepath.Join(modelsDir, canonA)
		if err := os.MkdirAll(canonADir, 0o700); err != nil {
			t.Fatal(err)
		}
		origPath := filepath.Join(canonADir, "config.json")
		if err := os.WriteFile(origPath, []byte("rowA-canonical-original"), 0o600); err != nil {
			t.Fatal(err)
		}

		// Row A uses canonical destination (non-dedicated storage); Row B explicitly claims Row A's canonical dir!
		rowA := testNonAbsentStorageRow("model-a:4bit", EngineOMLX, modelsDir, "rowA-base.bin", false)
		rowB := testNonAbsentStorageRow("model-b:4bit", EngineOMLX, canonADir, "config.json", true)
		fake.write("status.json", status(rowA, rowB))

		lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})

		// Both Row B (claiming Row A's canonical dir) and Row A (colliding with Row B's storage dir) MUST fail closed!
		for _, targetID := range []string{"model-b:4bit", "model-a:4bit"} {
			rec := httptest.NewRecorder()
			body := fmt.Sprintf(`{"model_id":%q,"selected_files":["config.json"]}`, targetID)
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download", strings.NewReader(body)))
			if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "invalid_selected_files") {
				t.Fatalf("canonical dir collision for %s expected 400 invalid_selected_files, got %d %s", targetID, rec.Code, rec.Body.String())
			}
		}
		if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "download") {
			t.Fatalf("canonical dir collision must perform 0 download calls, saw: %s", calls)
		}
		if got, err := os.ReadFile(origPath); err != nil || string(got) != "rowA-canonical-original" {
			t.Fatalf("existing canonical config.json was modified: %q err=%v", string(got), err)
		}
	})

	t.Run("isolated_non_absent_models_succeed_without_touching_each_other", func(t *testing.T) {
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
		dirA := filepath.Join(modelsDir, "iso-model-a")
		dirB := filepath.Join(modelsDir, "iso-model-b")
		if err := os.MkdirAll(dirA, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(dirB, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dirA, "keep-a.bin"), []byte("keep-a"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dirB, "keep-b.bin"), []byte("keep-b"), 0o600); err != nil {
			t.Fatal(err)
		}

		rowA := testNonAbsentStorageRow("iso-a:4bit", EngineOMLX, dirA, "keep-a.bin", true)
		rowB := testNonAbsentStorageRow("iso-b:4bit", EngineOMLX, dirB, "keep-b.bin", true)
		fake.write("status.json", status(rowA, rowB))

		lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})

		fake.script("download", fakeScript{
			AvailableFiles:    []string{"config.json"},
			FileContentPrefix: "isoA:",
			Lines: []fakeLine{
				{Line: progressLine("iso-a:4bit", "download", 1, 1)},
				{Line: resultLine("iso-a:4bit")},
			},
		})
		recA := httptest.NewRecorder()
		handler.ServeHTTP(recA, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"iso-a:4bit","selected_files":["config.json"]}`)))
		if recA.Code != http.StatusOK {
			t.Fatalf("isolated model A download status=%d body=%s", recA.Code, recA.Body.String())
		}
		waitFor(t, "iso-a config.json placed", func() bool {
			_, err := os.Stat(filepath.Join(dirA, "config.json"))
			return err == nil && lib.ActiveJobCount() == 0
		})

		fake.script("download", fakeScript{
			AvailableFiles:    []string{"config.json"},
			FileContentPrefix: "isoB:",
			Lines: []fakeLine{
				{Line: progressLine("iso-b:4bit", "download", 1, 1)},
				{Line: resultLine("iso-b:4bit")},
			},
		})
		recB := httptest.NewRecorder()
		handler.ServeHTTP(recB, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"iso-b:4bit","selected_files":["config.json"]}`)))
		if recB.Code != http.StatusOK {
			t.Fatalf("isolated model B download status=%d body=%s", recB.Code, recB.Body.String())
		}
		waitFor(t, "iso-b config.json placed", func() bool {
			_, err := os.Stat(filepath.Join(dirB, "config.json"))
			return err == nil && lib.ActiveJobCount() == 0
		})

		if rawA, err := os.ReadFile(filepath.Join(dirA, "config.json")); err != nil || string(rawA) != "isoA:config.json" {
			t.Fatalf("iso-a config.json = %q err=%v", string(rawA), err)
		}
		if rawB, err := os.ReadFile(filepath.Join(dirB, "config.json")); err != nil || string(rawB) != "isoB:config.json" {
			t.Fatalf("iso-b config.json = %q err=%v", string(rawB), err)
		}
		if keepA, err := os.ReadFile(filepath.Join(dirA, "keep-a.bin")); err != nil || string(keepA) != "keep-a" {
			t.Fatalf("iso-a keep-a.bin modified: %q err=%v", string(keepA), err)
		}
		if keepB, err := os.ReadFile(filepath.Join(dirB, "keep-b.bin")); err != nil || string(keepB) != "keep-b" {
			t.Fatalf("iso-b keep-b.bin modified: %q err=%v", string(keepB), err)
		}
	})
}

// TestOMLXWave2R5StageRootExactCatalogValidationNoAliasesOrForeignSiblings
// verifies R5 P1-2: cross-row sanitized aliases (qwen3-8b:4bit vs qwen3-8b-4bit)
// and foreign siblings under the same HF owner namespace (mlx-community/other-model
// alongside mlx-community/wanted-model) MUST both fail closed before any rename.
func TestOMLXWave2R5StageRootExactCatalogValidationNoAliasesOrForeignSiblings(t *testing.T) {
	t.Run("cross_row_colon_dash_alias_stage_rejected_without_overwrite", func(t *testing.T) {
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
		dirColon := filepath.Join(modelsDir, "dir-colon-model")
		dirDash := filepath.Join(modelsDir, "dir-dash-model")
		if err := os.MkdirAll(dirColon, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(dirDash, 0o700); err != nil {
			t.Fatal(err)
		}
		colonConfig := filepath.Join(dirColon, "config.json")
		if err := os.WriteFile(colonConfig, []byte("original-colon-model"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dirDash, "config.json"), []byte("original-dash-model"), 0o600); err != nil {
			t.Fatal(err)
		}

		rowColon := testNonAbsentStorageRow("qwen3-8b:4bit", EngineOMLX, dirColon, "config.json", true)
		rowDash := testNonAbsentStorageRow("qwen3-8b-4bit", EngineOMLX, dirDash, "config.json", true)
		fake.write("status.json", status(rowColon, rowDash))
		// Fake CLI stages under sibling ID qwen3-8b-4bit/ instead of qwen3-8b:4bit/!
		fake.script("download", fakeScript{
			AvailableFiles:    []string{"config.json"},
			StageSubdir:       "qwen3-8b-4bit",
			FileContentPrefix: "wrong-sibling:",
			Lines: []fakeLine{
				{Line: progressLine("qwen3-8b:4bit", "download", 1, 1)},
				{Line: resultLine("qwen3-8b:4bit")},
			},
		})

		lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
		snap := lib.Snapshot()

		// 1. Direct commit check MUST fail closed.
		stageDir := t.TempDir()
		if err := os.MkdirAll(filepath.Join(stageDir, "qwen3-8b-4bit"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(stageDir, "qwen3-8b-4bit", "config.json"), []byte("poison"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, _, err := CommitStagedSelectedDownloadFilesForModelWithSnapshot(
			stageDir, modelsDir, "qwen3-8b:4bit", catalogRowInSnapshot(snap, "qwen3-8b:4bit"), snap, []string{"config.json"},
		); !errors.Is(err, ErrInvalidSelectedDownloadFiles) {
			t.Fatalf("cross-row alias stage err=%v, want ErrInvalidSelectedDownloadFiles", err)
		}

		// 2. End-to-end production download MUST fail closed with DOWNLOAD_FAILED and preserve original file!
		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"qwen3-8b:4bit","selected_files":["config.json"]}`)))
		if rec.Code != http.StatusOK {
			t.Fatalf("download start status=%d body=%s", rec.Code, rec.Body.String())
		}
		waitFor(t, "alias-staged download failed closed", func() bool {
			row := lib.catalogRowForModel("qwen3-8b:4bit")
			return lib.ActiveJobCount() == 0 && row != nil && row.State == "failed" && row.Error != nil && row.Error.Code == "DOWNLOAD_FAILED"
		})
		if got, err := os.ReadFile(colonConfig); err != nil || string(got) != "original-colon-model" {
			t.Fatalf("qwen3-8b:4bit config.json was overwritten by alias stage: %q err=%v", string(got), err)
		}
	})

	t.Run("foreign_sibling_under_same_hf_owner_rejected_before_any_rename", func(t *testing.T) {
		modelsDir := filepath.Join(t.TempDir(), "models")
		wantedDir := filepath.Join(modelsDir, "wanted-dest")
		if err := os.MkdirAll(wantedDir, 0o700); err != nil {
			t.Fatal(err)
		}
		wantedConfig := filepath.Join(wantedDir, "config.json")
		if err := os.WriteFile(wantedConfig, []byte("original-wanted"), 0o600); err != nil {
			t.Fatal(err)
		}

		wantedRow := &wire.LocalModel{
			ID:        "wanted-model:4bit",
			Engine:    EngineOMLX,
			State:     "idle",
			SourceURL: "https://huggingface.co/mlx-community/wanted-model",
			Storage: &wire.LocalModelStorage{
				Dir:          wantedDir,
				PrimaryPath:  wantedConfig,
				DedicatedDir: true,
			},
		}
		snap := &wire.LocalModelsSnapshot{
			Available: true,
			Models:    []wire.LocalModel{*wantedRow},
		}

		// Stage contains BOTH mlx-community/wanted-model/config.json AND
		// foreign sibling mlx-community/other-model/config.json under the same HF owner!
		stageWithForeignSibling := t.TempDir()
		if err := os.MkdirAll(filepath.Join(stageWithForeignSibling, "mlx-community", "wanted-model"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(stageWithForeignSibling, "mlx-community", "other-model"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(stageWithForeignSibling, "mlx-community", "wanted-model", "config.json"), []byte("new-wanted"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(stageWithForeignSibling, "mlx-community", "other-model", "config.json"), []byte("foreign-sibling"), 0o600); err != nil {
			t.Fatal(err)
		}

		if _, _, err := CommitStagedSelectedDownloadFilesForModelWithSnapshot(
			stageWithForeignSibling, modelsDir, wantedRow.ID, wantedRow, snap, []string{"config.json"},
		); !errors.Is(err, ErrInvalidSelectedDownloadFiles) {
			t.Fatalf("foreign sibling under same HF owner err=%v, want ErrInvalidSelectedDownloadFiles", err)
		}
		if got, err := os.ReadFile(wantedConfig); err != nil || string(got) != "original-wanted" {
			t.Fatalf("foreign sibling stage modified existing config.json before failing: %q err=%v", string(got), err)
		}

		// Clean stage containing ONLY mlx-community/wanted-model/config.json MUST succeed!
		stageClean := t.TempDir()
		if err := os.MkdirAll(filepath.Join(stageClean, "mlx-community", "wanted-model"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(stageClean, "mlx-community", "wanted-model", "config.json"), []byte("clean-wanted"), 0o600); err != nil {
			t.Fatal(err)
		}
		placed, _, err := CommitStagedSelectedDownloadFilesForModelWithSnapshot(
			stageClean, modelsDir, wantedRow.ID, wantedRow, snap, []string{"config.json"},
		)
		if err != nil || placed != 1 {
			t.Fatalf("clean HF repo stage placed=%d err=%v, want placed=1 err=nil", placed, err)
		}
		if got, err := os.ReadFile(wantedConfig); err != nil || string(got) != "clean-wanted" {
			t.Fatalf("clean HF repo stage content=%q err=%v", string(got), err)
		}
	})
}

// TestOMLXWave2R5CoherentPostRefreshEligibilityAndColdRequests verifies R5 P2-1:
// WITHOUT pre-refreshing, cold ambiguous duplicate oMLX producers, carried rows
// after backend read failures, and mixed-owner catalogs (non-oMLX base row +
// identically named oMLX backend row) are ALL rejected pre-dispatch with HTTP
// 400 and ZERO Act/tool calls.
func TestOMLXWave2R5CoherentPostRefreshEligibilityAndColdRequests(t *testing.T) {
	newMockOMLX := func(modelID string, failRead *atomic.Bool) *OMLXBackend {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if failRead != nil && failRead.Load() {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":"backend read failed"}`))
				return
			}
			switch r.URL.Path {
			case "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/admin/api/models":
				_, _ = fmt.Fprintf(w, `{"models":[{"id":%q,"loaded":false,"context_length":32768}]}`, modelID)
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(srv.Close)
		b, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, TotalMemoryBytes: 24 << 30})
		if err != nil {
			t.Fatal(err)
		}
		return b
	}

	t.Run("cold_ambiguous_duplicate_omlx_producers_rejected_without_prerefresh", func(t *testing.T) {
		b1 := newMockOMLX("cold-dup:4bit", nil)
		b2 := newMockOMLX("cold-dup:4bit", nil)
		fake := newFakeTool(t)
		otherRow := model("other-base:4bit", "absent")
		otherRow["engine"] = "llama.cpp"
		fake.write("status.json", status(otherRow))

		// Deliberately DO NOT call lib.Refresh before serving the HTTP request!
		lib := New(Options{
			Tool:              &fake.tool,
			Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
			StateDirectory:    t.TempDir(),
			Backends:          []LocalModelBackend{b1, b2},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(lib.Close)
		if lib.Snapshot() != nil {
			t.Fatal("expected cold library snapshot == nil before first request")
		}

		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPost,
			"/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"cold-dup:4bit","selected_files":["config.json"]}`),
		))
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "ambiguous_model_id") {
			t.Fatalf("cold ambiguous oMLX request expected 400 ambiguous_model_id, got %d %s", rec.Code, rec.Body.String())
		}
		if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "download") {
			t.Fatalf("cold ambiguous oMLX request must perform 0 download calls, saw: %s", calls)
		}
	})

	t.Run("carried_row_after_backend_read_failure_rejected_predispatch", func(t *testing.T) {
		var failRead atomic.Bool
		b := newMockOMLX("carried-omlx:4bit", &failRead)
		fake := newFakeTool(t)
		baseRow := model("healthy-base:4bit", "absent")
		baseRow["engine"] = "llama.cpp"
		fake.write("status.json", status(baseRow))

		lib := New(Options{
			Tool:              &fake.tool,
			Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
			StateDirectory:    t.TempDir(),
			Backends:          []LocalModelBackend{b},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(lib.Close)

		// First refresh populates carried-omlx:4bit from healthy backend.
		lib.Refresh(context.Background())
		// Now fail backend read so Refresh preserves carried-omlx:4bit in carriedRows.
		failRead.Store(true)
		lib.Refresh(context.Background())
		lib.mu.Lock()
		isCarried := lib.carriedRows["carried-omlx:4bit"]
		lib.mu.Unlock()
		if !isCarried {
			t.Fatal("expected carried-omlx:4bit to be marked carried after backend read failure")
		}

		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPost,
			"/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"carried-omlx:4bit","selected_files":["config.json"]}`),
		))
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "model_stale_unavailable") {
			t.Fatalf("carried row download expected 400 model_stale_unavailable, got %d %s", rec.Code, rec.Body.String())
		}
		if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "download") {
			t.Fatalf("carried row download must perform 0 download calls, saw: %s", calls)
		}
	})

	t.Run("cold_mixed_owner_non_omlx_base_and_omlx_backend_rejected_predispatch", func(t *testing.T) {
		b := newMockOMLX("mixed-owner:4bit", nil)
		fake := newFakeTool(t)
		nonOMLXBase := model("mixed-owner:4bit", "absent")
		nonOMLXBase["engine"] = "llama.cpp"
		fake.write("status.json", status(nonOMLXBase))

		// Cold request WITHOUT pre-refreshing!
		lib := New(Options{
			Tool:              &fake.tool,
			Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
			StateDirectory:    t.TempDir(),
			Backends:          []LocalModelBackend{b},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(lib.Close)

		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPost,
			"/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"mixed-owner:4bit","selected_files":["config.json"]}`),
		))
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "ambiguous_model_id") {
			t.Fatalf("cold mixed-owner download expected 400 ambiguous_model_id, got %d %s", rec.Code, rec.Body.String())
		}
		if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "download") {
			t.Fatalf("mixed-owner download must perform 0 download calls, saw: %s", calls)
		}
	})
}

// TestOMLXWave2R5RecommendationCatalogIDMatchesFreshUniqueOMLXEligibility
// verifies R5 P2-2: recommendations omit catalog_model_id whenever the only
// matching row is generic MLX, llama.cpp, carried, ambiguous, or mixed-owner,
// while populating catalog_model_id for a fresh unique oMLX row that succeeds
// end-to-end on download.
func TestOMLXWave2R5RecommendationCatalogIDMatchesFreshUniqueOMLXEligibility(t *testing.T) {
	recPayload := `{
		"chip": "Apple M4 Max",
		"memory_gb": 64,
		"recommendations": [
			{"id": "mlx-community/MLX-Generic-8B", "name": "Generic MLX", "quantization": "4bit"},
			{"id": "mlx-community/Llama-Only-8B", "name": "Llama Only", "quantization": "Q4_K_M"},
			{"id": "llama-only:Q4_K_M", "name": "Exact Llama ID", "quantization": "Q4_K_M"},
			{"id": "carried-rec:4bit", "name": "Carried Row", "quantization": "4bit"},
			{"id": "ambig-rec:4bit", "name": "Ambiguous Row", "quantization": "4bit"},
			{"id": "mixed-rec:4bit", "name": "Mixed Owner Row", "quantization": "4bit"},
			{"id": "mlx-community/Fresh-OMLX-14B", "name": "Fresh oMLX", "quantization": "oQe", "selected_files": ["config.json"]}
		]
	}`

	var failCarriedBackend atomic.Bool
	// Primary oMLX backend serves /admin/api/hf/recommendations + ambig-rec:4bit + mixed-rec:4bit.
	srvPrimary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"ambig-rec:4bit","loaded":false,"context_length":32768},{"id":"mixed-rec:4bit","loaded":false,"context_length":32768}]}`))
		case "/admin/api/hf/recommendations":
			_, _ = w.Write([]byte(recPayload))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srvPrimary.Close)

	// Secondary oMLX backend also serves ambig-rec:4bit (creating ambiguity!).
	srvSecond := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"ambig-rec:4bit","loaded":false,"context_length":32768}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srvSecond.Close)

	// Third oMLX backend serves carried-rec:4bit initially, then fails read so it becomes carried.
	srvCarried := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if failCarriedBackend.Load() {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"read failed"}`))
			return
		}
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"carried-rec:4bit","loaded":false,"context_length":32768}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srvCarried.Close)

	bPrimary, err := NewOMLXBackend(OMLXConfig{BaseURL: srvPrimary.URL, TotalMemoryBytes: 64 << 30})
	if err != nil {
		t.Fatal(err)
	}
	bSecond, err := NewOMLXBackend(OMLXConfig{BaseURL: srvSecond.URL, TotalMemoryBytes: 64 << 30})
	if err != nil {
		t.Fatal(err)
	}
	bCarried, err := NewOMLXBackend(OMLXConfig{BaseURL: srvCarried.URL, TotalMemoryBytes: 64 << 30})
	if err != nil {
		t.Fatal(err)
	}

	fake := newFakeTool(t)
	mlxRow := model("mlx-generic:4bit", "absent")
	mlxRow["engine"] = EngineMLX
	mlxRow["source_url"] = "https://huggingface.co/mlx-community/MLX-Generic-8B"

	llamaRow := model("llama-only:Q4_K_M", "absent")
	llamaRow["engine"] = "llama.cpp"
	llamaRow["source_url"] = "https://huggingface.co/mlx-community/Llama-Only-8B"

	mixedBase := model("mixed-rec:4bit", "absent")
	mixedBase["engine"] = "llama.cpp"

	freshOMLX := model("fresh-omlx:oQe", "absent")
	freshOMLX["engine"] = EngineOMLX
	freshOMLX["quant"] = "oQe"
	freshOMLX["source_url"] = "https://huggingface.co/mlx-community/Fresh-OMLX-14B"

	fake.write("status.json", status(mlxRow, llamaRow, mixedBase, freshOMLX))
	fake.script("download", fakeScript{
		AvailableFiles: []string{"config.json"},
		Lines: []fakeLine{
			{Line: progressLine("fresh-omlx:oQe", "download", 1, 1)},
			{Line: resultLine("fresh-omlx:oQe")},
		},
	})

	lib := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		StateDirectory:    t.TempDir(),
		Backends:          []LocalModelBackend{bPrimary, bSecond, bCarried},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)

	lib.Refresh(context.Background())
	failCarriedBackend.Store(true)
	lib.Refresh(context.Background())

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:      lib,
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})

	recGet := httptest.NewRecorder()
	handler.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/hf-recommendations", nil))
	if recGet.Code != http.StatusOK {
		t.Fatalf("hf-recommendations status=%d body=%s", recGet.Code, recGet.Body.String())
	}
	var recEnv struct {
		OK   bool                        `json:"ok"`
		Data OMLXHFRecommendationsResult `json:"data"`
	}
	if err := json.Unmarshal(recGet.Body.Bytes(), &recEnv); err != nil {
		t.Fatal(err)
	}
	if !recEnv.OK || !recEnv.Data.Supported || len(recEnv.Data.Recommendations) != 7 {
		t.Fatalf("unexpected recommendations envelope: %+v", recEnv)
	}

	wantCatalogID := map[string]string{
		"mlx-community/MLX-Generic-8B": "",
		"mlx-community/Llama-Only-8B":  "",
		"llama-only:Q4_K_M":            "",
		"carried-rec:4bit":             "",
		"ambig-rec:4bit":               "",
		"mixed-rec:4bit":               "",
		"mlx-community/Fresh-OMLX-14B": "fresh-omlx:oQe",
	}
	for _, item := range recEnv.Data.Recommendations {
		want, ok := wantCatalogID[item.ID]
		if !ok {
			t.Fatalf("unexpected recommendation item ID %q", item.ID)
		}
		if item.CatalogModelID != want {
			t.Fatalf("recommendation %q catalog_model_id=%q, want %q", item.ID, item.CatalogModelID, want)
		}
	}

	// End-to-end download with the one eligible recommendation's catalog_model_id succeeds!
	freshItem := recEnv.Data.Recommendations[6]
	dlBody, _ := json.Marshal(OMLXSelectiveDownloadRequest{
		ModelID:       freshItem.CatalogModelID,
		SelectedFiles: freshItem.SelectedFiles,
	})
	recDL := httptest.NewRecorder()
	handler.ServeHTTP(recDL, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download", bytes.NewReader(dlBody)))
	if recDL.Code != http.StatusOK {
		t.Fatalf("fresh eligible catalog_model_id download status=%d body=%s", recDL.Code, recDL.Body.String())
	}
	destDir, _, err := ResolveSelectiveDownloadModelDir(lib.ModelsDir(), freshItem.CatalogModelID, lib.catalogRowForModel(freshItem.CatalogModelID))
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "fresh eligible recommendation config.json placed", func() bool {
		_, err := os.Stat(filepath.Join(destDir, "config.json"))
		return err == nil && lib.ActiveJobCount() == 0
	})
}

// TestOMLXWave2R5WireFilename256ByteBudgetNotPenalizedByModelPrefix verifies R5
// P2-4: the public 256-byte filename limit is enforced ONCE on the normalized
// wire relative filename, NOT on internal modelSubdir + "/" + filename.
func TestOMLXWave2R5WireFilename256ByteBudgetNotPenalizedByModelPrefix(t *testing.T) {
	fake := newFakeTool(t)
	omlxRow := model("qwen3-8b:4bit", "absent")
	omlxRow["engine"] = EngineOMLX
	fake.write("status.json", status(omlxRow))

	longValidName := strings.Repeat("x", 228) + ".safetensors" // 240 bytes (<= 256)
	if len(longValidName) != 240 {
		t.Fatalf("expected 240-byte filename, got %d", len(longValidName))
	}
	canonSubdir, err := CanonicalSelectiveDownloadModelSubdir("qwen3-8b:4bit")
	if err != nil {
		t.Fatal(err)
	}
	if len(canonSubdir)+1+len(longValidName) <= maxSelectedDownloadFileLen {
		t.Fatalf("expected prefixed path length > %d to exercise R5 P2-4, got %d", maxSelectedDownloadFileLen, len(canonSubdir)+1+len(longValidName))
	}

	fake.script("download", fakeScript{
		AvailableFiles: []string{longValidName},
		Lines: []fakeLine{
			{Line: progressLine("qwen3-8b:4bit", "download", 1, 1)},
			{Line: resultLine("qwen3-8b:4bit")},
		},
	})

	lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:      lib,
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})

	// 1. Valid 240-byte basename MUST succeed with HTTP 200 and place file cleanly!
	okBody, _ := json.Marshal(OMLXSelectiveDownloadRequest{
		ModelID:       "qwen3-8b:4bit",
		SelectedFiles: []string{longValidName},
	})
	recOK := httptest.NewRecorder()
	handler.ServeHTTP(recOK, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download", bytes.NewReader(okBody)))
	if recOK.Code != http.StatusOK {
		t.Fatalf("240-byte wire filename expected 200 OK, got %d %s", recOK.Code, recOK.Body.String())
	}
	destDir, _, err := ResolveSelectiveDownloadModelDir(lib.ModelsDir(), "qwen3-8b:4bit", lib.catalogRowForModel("qwen3-8b:4bit"))
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "240-byte selected file committed", func() bool {
		_, err := os.Stat(filepath.Join(destDir, longValidName))
		return err == nil && lib.ActiveJobCount() == 0
	})

	// 2. 257-byte relative wire filename MUST still be rejected with HTTP 400!
	tooLongName := strings.Repeat("a", 120) + "/" + strings.Repeat("b", 136) // 257 bytes
	if len(tooLongName) != maxSelectedDownloadFileLen+1 {
		t.Fatalf("expected 257-byte filename, got %d", len(tooLongName))
	}
	badBody, _ := json.Marshal(OMLXSelectiveDownloadRequest{
		ModelID:       "qwen3-8b:4bit",
		SelectedFiles: []string{tooLongName},
	})
	recBad := httptest.NewRecorder()
	handler.ServeHTTP(recBad, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download", bytes.NewReader(badBody)))
	if recBad.Code != http.StatusBadRequest || !strings.Contains(recBad.Body.String(), "invalid_selected_files") {
		t.Fatalf("257-byte wire filename expected 400 invalid_selected_files, got %d %s", recBad.Code, recBad.Body.String())
	}
}

// TestOMLXWave2R6CaseInsensitiveAndPhysicalAncestorContainment verifies R6 P1-1:
// case-variant weights-root / directory claims (/models/shared vs /Models/shared)
// are detected via both physical os.SameFile ancestor walks and volume
// case-sensitivity semantics at BOTH preflight and commit without overwriting
// existing files.
func TestOMLXWave2R6CaseInsensitiveAndPhysicalAncestorContainment(t *testing.T) {
	t.Run("volume_case_insensitive_models_vs_Models_preflight_and_commit", func(t *testing.T) {
		origFn := selectiveVolumeCaseInsensitiveFn
		selectiveVolumeCaseInsensitiveFn = func(string) bool { return true }
		t.Cleanup(func() { selectiveVolumeCaseInsensitiveFn = origFn })

		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
		sharedDir := filepath.Join(modelsDir, "shared")
		if err := os.MkdirAll(sharedDir, 0o700); err != nil {
			t.Fatal(err)
		}
		origPath := filepath.Join(sharedDir, "config.json")
		if err := os.WriteFile(origPath, []byte("case-original"), 0o600); err != nil {
			t.Fatal(err)
		}

		// Second row uses case-variant "/Models/shared" (and non-existing nested path
		// "/Models/shared/sub/weights.safetensors") pointing at the same physical root
		// on default case-insensitive macOS/Windows volumes.
		caseVariantDir := filepath.Join(fake.tool.BaseDirectory, "Models", "shared")
		rowA := testNonAbsentStorageRow("case-a:4bit", EngineOMLX, sharedDir, "config.json", true)
		rowB := testNonAbsentStorageRow("case-b:4bit", EngineOMLX, caseVariantDir, "config.json", true)
		fake.write("status.json", status(rowA, rowB))

		lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})

		// 1. Preflight MUST reject fail-closed with HTTP 400 and 0 tool download calls.
		for _, targetID := range []string{"case-a:4bit", "case-b:4bit"} {
			rec := httptest.NewRecorder()
			body := fmt.Sprintf(`{"model_id":%q,"selected_files":["config.json"]}`, targetID)
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download", strings.NewReader(body)))
			if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "invalid_selected_files") {
				t.Fatalf("case-variant preflight for %s expected 400 invalid_selected_files, got %d %s", targetID, rec.Code, rec.Body.String())
			}
		}
		if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "download") {
			t.Fatalf("case-variant collision must perform 0 download calls, saw: %s", calls)
		}

		// 2. Commit MUST ALSO reject fail-closed without modifying config.json.
		stageDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(stageDir, "config.json"), []byte("case-overwrite"), 0o600); err != nil {
			t.Fatal(err)
		}
		snap := lib.Snapshot()
		if _, _, err := CommitStagedSelectedDownloadFilesForModelWithSnapshot(
			stageDir, modelsDir, "case-a:4bit", catalogRowInSnapshot(snap, "case-a:4bit"), snap, []string{"config.json"},
		); !errors.Is(err, ErrInvalidSelectedDownloadFiles) {
			t.Fatalf("case-variant commit err=%v, want ErrInvalidSelectedDownloadFiles", err)
		}
		if got, err := os.ReadFile(origPath); err != nil || string(got) != "case-original" {
			t.Fatalf("config.json modified by case-variant collision: %q err=%v", string(got), err)
		}

		// 3. Non-existing nested case-variant primary/file path under /Models/SHARED/sub also collides!
		nestedCaseVariantDir := filepath.Join(fake.tool.BaseDirectory, "Models", "SHARED", "sub")
		rowB2 := testNonAbsentStorageRow("case-b:4bit", EngineOMLX, nestedCaseVariantDir, "weights.safetensors", false)
		fake.write("status.json", status(rowA, rowB2))
		lib.Refresh(context.Background())
		snap2 := lib.Snapshot()
		if _, _, err := ValidateUniqueModelDestinationInSnapshot(modelsDir, "case-a:4bit", catalogRowInSnapshot(snap2, "case-a:4bit"), snap2); !errors.Is(err, ErrInvalidSelectedDownloadFiles) {
			t.Fatalf("nested case-variant subpath err=%v, want ErrInvalidSelectedDownloadFiles", err)
		}
	})

	t.Run("native_os_samefile_ancestor_without_hook_preflight_and_commit", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("POSIX directory symlink alias test")
		}
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
		sharedDir := filepath.Join(modelsDir, "shared")
		if err := os.MkdirAll(sharedDir, 0o700); err != nil {
			t.Fatal(err)
		}
		origPath := filepath.Join(sharedDir, "config.json")
		if err := os.WriteFile(origPath, []byte("samefile-original"), 0o600); err != nil {
			t.Fatal(err)
		}
		// Create a real physical ancestor alias "<base>/Models" -> "<base>/models"
		// where os.SameFile(stat(models), stat(Models)) is true natively on Linux
		// (skip if already same physical directory on a case-insensitive host).
		aliasRoot := filepath.Join(fake.tool.BaseDirectory, "Models")
		if infoA, errA := os.Stat(modelsDir); errA == nil {
			if infoB, errB := os.Stat(aliasRoot); errB != nil || !os.SameFile(infoA, infoB) {
				if err := os.Symlink(modelsDir, aliasRoot); err != nil {
					t.Fatalf("symlink alias root: %v", err)
				}
			}
		}

		rowA := testNonAbsentStorageRow("same-a:4bit", EngineOMLX, sharedDir, "config.json", true)
		rowB := testNonAbsentStorageRow("same-b:4bit", EngineOMLX, filepath.Join(aliasRoot, "shared"), "config.json", true)
		fake.write("status.json", status(rowA, rowB))

		lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})

		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPost,
			"/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"same-a:4bit","selected_files":["config.json"]}`),
		))
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "invalid_selected_files") {
			t.Fatalf("native os.SameFile preflight expected 400 invalid_selected_files, got %d %s", rec.Code, rec.Body.String())
		}
		stageDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(stageDir, "config.json"), []byte("samefile-overwrite"), 0o600); err != nil {
			t.Fatal(err)
		}
		snap := lib.Snapshot()
		if _, _, err := CommitStagedSelectedDownloadFilesForModelWithSnapshot(
			stageDir, modelsDir, "same-a:4bit", catalogRowInSnapshot(snap, "same-a:4bit"), snap, []string{"config.json"},
		); !errors.Is(err, ErrInvalidSelectedDownloadFiles) {
			t.Fatalf("native os.SameFile commit err=%v, want ErrInvalidSelectedDownloadFiles", err)
		}
		if got, err := os.ReadFile(origPath); err != nil || string(got) != "samefile-original" {
			t.Fatalf("config.json modified during native os.SameFile collision: %q err=%v", string(got), err)
		}
	})
}

// TestOMLXWave2R6LockFencedSelectiveCommitAgainstConcurrentRefresh verifies R6
// P1-2: heavy copy + fsync run off-lock, while final ownership re-verification
// and atomic os.Rename are fenced under l.mu so a concurrent refresh adding a
// second claim, removing the owning model, or making the snapshot unavailable
// mid-copy fails closed without touching destination bytes or leaving temp files.
func TestOMLXWave2R6LockFencedSelectiveCommitAgainstConcurrentRefresh(t *testing.T) {
	assertNoTempFiles := func(t *testing.T, dir string) {
		t.Helper()
		matches, _ := filepath.Glob(filepath.Join(dir, ".omlx-selected-*.tmp"))
		if len(matches) != 0 {
			t.Fatalf("expected 0 leftover temp files in %s, found %v", dir, matches)
		}
	}

	t.Run("concurrent_refresh_introduces_second_claim_mid_copy_fails_closed", func(t *testing.T) {
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
		dirA := filepath.Join(modelsDir, "fenced-a")
		if err := os.MkdirAll(dirA, 0o700); err != nil {
			t.Fatal(err)
		}
		origPath := filepath.Join(dirA, "config.json")
		if err := os.WriteFile(origPath, []byte("fenced-original-a"), 0o600); err != nil {
			t.Fatal(err)
		}

		rowA := testNonAbsentStorageRow("fenced-a:4bit", EngineOMLX, dirA, "config.json", true)
		fake.write("status.json", status(rowA))
		fake.script("download", fakeScript{
			AvailableFiles:    []string{"config.json"},
			FileContentPrefix: "new-a:",
			Lines: []fakeLine{
				{Line: progressLine("fenced-a:4bit", "download", 1, 1)},
				{Line: resultLine("fenced-a:4bit")},
			},
		})

		lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
		reachedMidCopy := make(chan struct{})
		releaseCommit := make(chan struct{})
		lib.mu.Lock()
		lib.testBeforeSelectiveCommitRename = func() {
			close(reachedMidCopy)
			<-releaseCommit
		}
		lib.mu.Unlock()

		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPost,
			"/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"fenced-a:4bit","selected_files":["config.json"]}`),
		))
		if rec.Code != http.StatusOK {
			t.Fatalf("download start status=%d body=%s", rec.Code, rec.Body.String())
		}

		select {
		case <-reachedMidCopy:
		case <-time.After(10 * time.Second):
			t.Fatal("timed out waiting for selective commit mid-copy hook")
		}
		// While copy+fsync finished and right before fenced rename, publish a
		// new snapshot where Model B ALSO claims dirA!
		rowB := testNonAbsentStorageRow("fenced-b:4bit", EngineOMLX, dirA, "config.json", true)
		fake.write("status.json", status(rowA, rowB))
		lib.Refresh(context.Background())
		close(releaseCommit)

		waitFor(t, "fenced commit failed closed on mid-copy collision", func() bool {
			row := lib.catalogRowForModel("fenced-a:4bit")
			return lib.ActiveJobCount() == 0 && row != nil && row.State == "failed" && row.Error != nil && row.Error.Code == "DOWNLOAD_FAILED"
		})
		if got, err := os.ReadFile(origPath); err != nil || string(got) != "fenced-original-a" {
			t.Fatalf("destination bytes modified despite mid-copy collision: %q err=%v", string(got), err)
		}
		assertNoTempFiles(t, dirA)
	})

	t.Run("owning_model_disappears_mid_copy_fails_closed", func(t *testing.T) {
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
		dirA := filepath.Join(modelsDir, "vanish-a")
		if err := os.MkdirAll(dirA, 0o700); err != nil {
			t.Fatal(err)
		}
		origPath := filepath.Join(dirA, "config.json")
		if err := os.WriteFile(origPath, []byte("vanish-original"), 0o600); err != nil {
			t.Fatal(err)
		}

		rowA := testNonAbsentStorageRow("vanish-a:4bit", EngineOMLX, dirA, "config.json", true)
		otherRow := model("other-model:4bit", "absent")
		otherRow["engine"] = EngineOMLX
		fake.write("status.json", status(rowA, otherRow))
		fake.script("download", fakeScript{
			AvailableFiles:    []string{"config.json"},
			FileContentPrefix: "new-vanish:",
			Lines: []fakeLine{
				{Line: progressLine("vanish-a:4bit", "download", 1, 1)},
				{Line: resultLine("vanish-a:4bit")},
			},
		})

		lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
		reachedMidCopy := make(chan struct{})
		releaseCommit := make(chan struct{})
		lib.mu.Lock()
		lib.testBeforeSelectiveCommitRename = func() {
			close(reachedMidCopy)
			<-releaseCommit
		}
		lib.mu.Unlock()

		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPost,
			"/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"vanish-a:4bit","selected_files":["config.json"]}`),
		))
		if rec.Code != http.StatusOK {
			t.Fatalf("download start status=%d body=%s", rec.Code, rec.Body.String())
		}

		select {
		case <-reachedMidCopy:
		case <-time.After(10 * time.Second):
			t.Fatal("timed out waiting for selective commit mid-copy hook")
		}
		// Remove owning model vanish-a:4bit from catalog mid-copy!
		fake.write("status.json", status(otherRow))
		lib.Refresh(context.Background())
		close(releaseCommit)

		waitFor(t, "vanish-a job settled", func() bool { return lib.ActiveJobCount() == 0 })
		if got, err := os.ReadFile(origPath); err != nil || string(got) != "vanish-original" {
			t.Fatalf("destination bytes modified despite owning model vanishing mid-copy: %q err=%v", string(got), err)
		}
		assertNoTempFiles(t, dirA)
	})

	t.Run("snapshot_becomes_unavailable_mid_copy_fails_closed", func(t *testing.T) {
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
		dirA := filepath.Join(modelsDir, "unavail-a")
		if err := os.MkdirAll(dirA, 0o700); err != nil {
			t.Fatal(err)
		}
		origPath := filepath.Join(dirA, "config.json")
		if err := os.WriteFile(origPath, []byte("unavail-original"), 0o600); err != nil {
			t.Fatal(err)
		}

		rowA := testNonAbsentStorageRow("unavail-a:4bit", EngineOMLX, dirA, "config.json", true)
		fake.write("status.json", status(rowA))
		fake.script("download", fakeScript{
			AvailableFiles:    []string{"config.json"},
			FileContentPrefix: "new-unavail:",
			Lines: []fakeLine{
				{Line: progressLine("unavail-a:4bit", "download", 1, 1)},
				{Line: resultLine("unavail-a:4bit")},
			},
		})

		lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
		reachedMidCopy := make(chan struct{})
		releaseCommit := make(chan struct{})
		lib.mu.Lock()
		lib.testBeforeSelectiveCommitRename = func() {
			close(reachedMidCopy)
			<-releaseCommit
		}
		lib.mu.Unlock()

		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPost,
			"/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"unavail-a:4bit","selected_files":["config.json"]}`),
		))
		if rec.Code != http.StatusOK {
			t.Fatalf("download start status=%d body=%s", rec.Code, rec.Body.String())
		}

		select {
		case <-reachedMidCopy:
		case <-time.After(10 * time.Second):
			t.Fatal("timed out waiting for selective commit mid-copy hook")
		}
		// Make catalog snapshot unavailable mid-copy!
		if err := os.WriteFile(filepath.Join(fake.state, "status-exit"), []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		lib.Refresh(context.Background())
		if snap := lib.Snapshot(); snap == nil || snap.Available {
			t.Fatalf("expected unavailable snapshot mid-copy, got %+v", snap)
		}
		close(releaseCommit)

		waitFor(t, "unavail-a job settled", func() bool { return lib.ActiveJobCount() == 0 })
		if got, err := os.ReadFile(origPath); err != nil || string(got) != "unavail-original" {
			t.Fatalf("destination bytes modified despite snapshot becoming unavailable mid-copy: %q err=%v", string(got), err)
		}
		assertNoTempFiles(t, dirA)
	})

	t.Run("unavailable_snapshot_and_missing_row_rejected_by_validator", func(t *testing.T) {
		modelsDir := filepath.Join(t.TempDir(), "models")
		unavailSnap := &wire.LocalModelsSnapshot{Available: false}
		if _, _, err := ValidateUniqueModelDestinationInSnapshot(modelsDir, "missing:4bit", nil, unavailSnap); !errors.Is(err, ErrInvalidSelectedDownloadFiles) {
			t.Fatalf("unavailable snapshot err=%v, want ErrInvalidSelectedDownloadFiles", err)
		}
		missingRowSnap := &wire.LocalModelsSnapshot{
			Available: true,
			Models:    []wire.LocalModel{{ID: "other:4bit", Engine: EngineOMLX, State: "absent"}},
		}
		if _, _, err := ValidateUniqueModelDestinationInSnapshot(modelsDir, "missing:4bit", nil, missingRowSnap); !errors.Is(err, ErrInvalidSelectedDownloadFiles) {
			t.Fatalf("missing row snapshot err=%v, want ErrInvalidSelectedDownloadFiles", err)
		}
	})
}

// TestOMLXWave2R6AtomicCoPublicationPreservesMetadataOnCanceledOrUnavailableRead
// verifies R6 P2-1: canceled refreshes and unavailable phaseStarted reads
// discard pending producer/ambiguity/carried maps so the previously committed
// snapshot and its ambiguity markers remain 100% intact.
func TestOMLXWave2R6AtomicCoPublicationPreservesMetadataOnCanceledOrUnavailableRead(t *testing.T) {
	recBody := `{
		"chip": "Apple M4 Max",
		"memory_gb": 64,
		"recommendations": [
			{"id": "dup-atomic:4bit", "name": "Dup Atomic", "quantization": "4bit"}
		]
	}`

	var (
		blockBackend2 atomic.Bool
		failAll       atomic.Bool
	)
	backend2Entered := make(chan struct{}, 4)

	srv1 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if failAll.Load() && r.URL.Path != "/admin/api/hf/recommendations" {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"dup-atomic:4bit","loaded":false,"context_length":32768}]}`))
		case "/admin/api/hf/recommendations":
			_, _ = w.Write([]byte(recBody))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv1.Close)

	srv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if failAll.Load() {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		if blockBackend2.Load() && r.URL.Path == "/health" {
			select {
			case backend2Entered <- struct{}{}:
			default:
			}
			<-r.Context().Done()
			return
		}
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"dup-atomic:4bit","loaded":false,"context_length":32768}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv2.Close)

	b1, err := NewOMLXBackend(OMLXConfig{BaseURL: srv1.URL, TotalMemoryBytes: 64 << 30})
	if err != nil {
		t.Fatal(err)
	}
	b2, err := NewOMLXBackend(OMLXConfig{BaseURL: srv2.URL, TotalMemoryBytes: 64 << 30})
	if err != nil {
		t.Fatal(err)
	}

	fake := newFakeTool(t)
	baseRow := model("base-only:4bit", "absent")
	baseRow["engine"] = "llama.cpp"
	fake.write("status.json", status(baseRow))

	lib := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		StateDirectory:    t.TempDir(),
		Backends:          []LocalModelBackend{b1, b2},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)

	// 1. Seed initial healthy snapshot with ambiguous "dup-atomic:4bit".
	lib.Refresh(context.Background())
	if !lib.IsAmbiguousModelID("dup-atomic:4bit") {
		t.Fatal("expected initial snapshot to mark dup-atomic:4bit ambiguous")
	}

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:      lib,
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})

	assertAmbiguityIntact := func(t *testing.T, label string) {
		t.Helper()
		if !lib.IsAmbiguousModelID("dup-atomic:4bit") {
			t.Fatalf("%s: ambiguity marker was wiped!", label)
		}
		recGet := httptest.NewRecorder()
		handler.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/hf-recommendations", nil))
		if recGet.Code != http.StatusOK {
			t.Fatalf("%s: hf-recommendations status=%d body=%s", label, recGet.Code, recGet.Body.String())
		}
		var recEnv struct {
			OK   bool                        `json:"ok"`
			Data OMLXHFRecommendationsResult `json:"data"`
		}
		if err := json.Unmarshal(recGet.Body.Bytes(), &recEnv); err != nil {
			t.Fatal(err)
		}
		if len(recEnv.Data.Recommendations) != 1 || recEnv.Data.Recommendations[0].CatalogModelID != "" {
			t.Fatalf("%s: recommendation must still omit catalog_model_id for ambiguous row, got %+v", label, recEnv.Data.Recommendations)
		}
		recDL := httptest.NewRecorder()
		handler.ServeHTTP(recDL, httptest.NewRequest(
			http.MethodPost,
			"/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"dup-atomic:4bit","selected_files":["config.json"]}`),
		))
		if recDL.Code != http.StatusBadRequest || !strings.Contains(recDL.Body.String(), "ambiguous_model_id") {
			t.Fatalf("%s: download must still reject 400 ambiguous_model_id, got %d %s", label, recDL.Code, recDL.Body.String())
		}
	}

	// 2. Trigger mid-read canceled Refresh (backend 1 succeeded alone, backend 2
	// canceled mid-flight so a naive non-atomic write would wipe ambiguity!).
	blockBackend2.Store(true)
	cancelCtx, cancel := context.WithCancel(context.Background())
	refreshDone := make(chan struct{})
	go func() {
		defer close(refreshDone)
		lib.Refresh(cancelCtx)
	}()
	select {
	case <-backend2Entered:
	case <-time.After(5 * time.Second):
		cancel()
		t.Fatal("timed out waiting for backend2 to enter mid-read")
	}
	cancel()
	<-refreshDone
	blockBackend2.Store(false)

	assertAmbiguityIntact(t, "after_canceled_refresh")

	// 3. Trigger an unavailable phaseStarted read (all sources fail during read,
	// so phaseStarted returns early without committing l.current).
	failAll.Store(true)
	if err := os.WriteFile(filepath.Join(fake.state, "status-exit"), []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	lib.phaseStarted(libraryEvent{
		Event: "progress",
		Model: json.RawMessage(`"dup-atomic:4bit"`),
		Phase: "download",
		Done:  1,
		Total: 2,
	})
	failAll.Store(false)
	_ = os.Remove(filepath.Join(fake.state, "status-exit"))

	assertAmbiguityIntact(t, "after_unavailable_phaseStarted_read")

	if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "download") {
		t.Fatalf("ambiguous model must have 0 download calls, saw: %s", calls)
	}
}

// TestOMLXWave2R6PreDeduplicationDuplicateIDsFromBaseAndOMLXBackend verifies R6
// P2-2: pre-deduplication duplicate IDs from BOTH status.go (oMLX row followed
// by same-ID llama.cpp row) AND omlx_backend.go (single backend serving both
// org/model and org--model) are preserved in Library ambiguity so BOTH
// recommendations and download fail closed.
func TestOMLXWave2R6PreDeduplicationDuplicateIDsFromBaseAndOMLXBackend(t *testing.T) {
	t.Run("base_status_omlx_followed_by_same_id_llamacpp_marked_ambiguous", func(t *testing.T) {
		recSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/admin/api/models":
				_, _ = w.Write([]byte(`{"models":[]}`))
			case "/admin/api/hf/recommendations":
				_, _ = w.Write([]byte(`{
					"chip": "Apple M4 Max",
					"memory_gb": 64,
					"recommendations": [
						{"id": "mlx-community/Base-Dup-4bit", "name": "Base Dup", "quantization": "4bit"},
						{"id": "base-dup:4bit", "name": "Base Dup Exact", "quantization": "4bit"},
						{"id": "mlx-community/Clean-Base-4bit", "name": "Clean Base", "quantization": "4bit"}
					]
				}`))
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(recSrv.Close)

		b, err := NewOMLXBackend(OMLXConfig{BaseURL: recSrv.URL, TotalMemoryBytes: 64 << 30})
		if err != nil {
			t.Fatal(err)
		}

		fake := newFakeTool(t)
		// Valid oMLX row FOLLOWED BY a valid llama.cpp row with the EXACT same ID!
		omlxFirst := model("base-dup:4bit", "absent")
		omlxFirst["engine"] = EngineOMLX
		omlxFirst["source_url"] = "https://huggingface.co/mlx-community/Base-Dup-4bit"

		llamaSecond := model("base-dup:4bit", "absent")
		llamaSecond["engine"] = "llama.cpp"

		cleanOMLX := model("clean-base:4bit", "absent")
		cleanOMLX["engine"] = EngineOMLX
		cleanOMLX["source_url"] = "https://huggingface.co/mlx-community/Clean-Base-4bit"

		fake.write("status.json", status(omlxFirst, llamaSecond, cleanOMLX))

		lib := New(Options{
			Tool:              &fake.tool,
			Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
			StateDirectory:    t.TempDir(),
			Backends:          []LocalModelBackend{b},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(context.Background())

		if !lib.IsAmbiguousModelID("base-dup:4bit") {
			t.Fatal("expected pre-dedup duplicate base-dup:4bit to be marked ambiguous")
		}
		if lib.IsAmbiguousModelID("clean-base:4bit") {
			t.Fatal("clean-base:4bit must not be marked ambiguous")
		}

		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})
		recGet := httptest.NewRecorder()
		handler.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/hf-recommendations", nil))
		if recGet.Code != http.StatusOK {
			t.Fatalf("hf-recommendations status=%d body=%s", recGet.Code, recGet.Body.String())
		}
		var recEnv struct {
			OK   bool                        `json:"ok"`
			Data OMLXHFRecommendationsResult `json:"data"`
		}
		if err := json.Unmarshal(recGet.Body.Bytes(), &recEnv); err != nil {
			t.Fatal(err)
		}
		if len(recEnv.Data.Recommendations) != 3 {
			t.Fatalf("expected 3 recommendations, got %+v", recEnv.Data.Recommendations)
		}
		if recEnv.Data.Recommendations[0].CatalogModelID != "" || recEnv.Data.Recommendations[1].CatalogModelID != "" {
			t.Fatalf("duplicate base-dup:4bit must omit catalog_model_id, got %+v", recEnv.Data.Recommendations[:2])
		}
		if recEnv.Data.Recommendations[2].CatalogModelID != "clean-base:4bit" {
			t.Fatalf("clean-base:4bit must resolve catalog_model_id, got %+v", recEnv.Data.Recommendations[2])
		}

		recDL := httptest.NewRecorder()
		handler.ServeHTTP(recDL, httptest.NewRequest(
			http.MethodPost,
			"/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"base-dup:4bit","selected_files":["config.json"]}`),
		))
		if recDL.Code != http.StatusBadRequest || !strings.Contains(recDL.Body.String(), "ambiguous_model_id") {
			t.Fatalf("base-dup:4bit download expected 400 ambiguous_model_id, got %d %s", recDL.Code, recDL.Body.String())
		}
		if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "download") {
			t.Fatalf("base-dup:4bit must perform 0 download calls, saw: %s", calls)
		}
	})

	t.Run("single_omlx_backend_serving_org_slash_and_org_dashdash_marked_ambiguous", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/admin/api/models":
				// Both "org/model" and "org--model" normalize to wire ID "org--model"!
				_, _ = w.Write([]byte(`{"models":[
					{"id":"org/model","loaded":false,"context_length":32768},
					{"id":"org--model","loaded":false,"context_length":32768},
					{"id":"mlx-community/Unique-8B","loaded":false,"context_length":32768}
				]}`))
			case "/admin/api/hf/recommendations":
				_, _ = w.Write([]byte(`{
					"chip": "Apple M4 Max",
					"memory_gb": 64,
					"recommendations": [
						{"id": "org--model", "name": "Collided Wire ID", "quantization": "4bit"},
						{"id": "mlx-community--Unique-8B", "name": "Unique Wire ID", "quantization": "4bit"}
					]
				}`))
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(srv.Close)

		b, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, TotalMemoryBytes: 64 << 30})
		if err != nil {
			t.Fatal(err)
		}

		fake := newFakeTool(t)
		fake.write("status.json", status())
		lib := New(Options{
			Tool:              &fake.tool,
			Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
			StateDirectory:    t.TempDir(),
			Backends:          []LocalModelBackend{b},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(context.Background())

		if !lib.IsAmbiguousModelID("org--model") {
			t.Fatal("expected normalized collision org/model + org--model -> org--model to be marked ambiguous")
		}
		if lib.IsAmbiguousModelID("mlx-community--Unique-8B") {
			t.Fatal("mlx-community--Unique-8B must not be marked ambiguous")
		}

		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})
		recGet := httptest.NewRecorder()
		handler.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/hf-recommendations", nil))
		if recGet.Code != http.StatusOK {
			t.Fatalf("hf-recommendations status=%d body=%s", recGet.Code, recGet.Body.String())
		}
		var recEnv struct {
			OK   bool                        `json:"ok"`
			Data OMLXHFRecommendationsResult `json:"data"`
		}
		if err := json.Unmarshal(recGet.Body.Bytes(), &recEnv); err != nil {
			t.Fatal(err)
		}
		if len(recEnv.Data.Recommendations) != 2 {
			t.Fatalf("expected 2 recommendations, got %+v", recEnv.Data.Recommendations)
		}
		if recEnv.Data.Recommendations[0].CatalogModelID != "" {
			t.Fatalf("collided org--model must omit catalog_model_id, got %+v", recEnv.Data.Recommendations[0])
		}
		if recEnv.Data.Recommendations[1].CatalogModelID != "mlx-community--Unique-8B" {
			t.Fatalf("unique model must resolve catalog_model_id, got %+v", recEnv.Data.Recommendations[1])
		}

		recDL := httptest.NewRecorder()
		handler.ServeHTTP(recDL, httptest.NewRequest(
			http.MethodPost,
			"/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"org--model","selected_files":["config.json"]}`),
		))
		if recDL.Code != http.StatusBadRequest || !strings.Contains(recDL.Body.String(), "ambiguous_model_id") {
			t.Fatalf("collided org--model download expected 400 ambiguous_model_id, got %d %s", recDL.Code, recDL.Body.String())
		}
		if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "download") {
			t.Fatalf("collided org--model must perform 0 download calls, saw: %s", calls)
		}
	})
}

// TestOMLXWave2R7SymlinkedPeerAndTrueVolumeCaseSensitivity verifies R7 P1-1:
// (a) symlinked peer models/alias -> models/shared (including primary/file
// paths under alias and dangling symlinks) collides fail-closed at both
// preflight and commit; (b) case-variant /models/shared vs /Models/shared on
// case-insensitive volumes fails closed; (c) distinct models/Shared and
// models/shared on a case-sensitive volume are allowed independently.
func TestOMLXWave2R7SymlinkedPeerAndTrueVolumeCaseSensitivity(t *testing.T) {
	t.Run("symlinked_peer_models_alias_to_models_shared_rejected_preflight_and_commit", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("POSIX directory symlink test")
		}
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
		sharedDir := filepath.Join(modelsDir, "shared")
		if err := os.MkdirAll(sharedDir, 0o700); err != nil {
			t.Fatal(err)
		}
		origPath := filepath.Join(sharedDir, "config.json")
		if err := os.WriteFile(origPath, []byte("peer-shared-original"), 0o600); err != nil {
			t.Fatal(err)
		}
		aliasDir := filepath.Join(modelsDir, "alias")
		if err := os.Symlink(sharedDir, aliasDir); err != nil {
			t.Fatalf("symlink models/alias -> models/shared: %v", err)
		}

		rowA := testNonAbsentStorageRow("sym-a:4bit", EngineOMLX, sharedDir, "config.json", true)
		rowB := testNonAbsentStorageRow("sym-b:4bit", EngineOMLX, aliasDir, "config.json", true)
		fake.write("status.json", status(rowA, rowB))

		lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})

		// 1. Preflight MUST reject BOTH sym-a:4bit (whose dir is targeted by peer's
		// symlink models/alias) AND sym-b:4bit (whose own dir is a symlink)!
		for _, targetID := range []string{"sym-a:4bit", "sym-b:4bit"} {
			rec := httptest.NewRecorder()
			body := fmt.Sprintf(`{"model_id":%q,"selected_files":["config.json"]}`, targetID)
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download", strings.NewReader(body)))
			if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "invalid_selected_files") {
				t.Fatalf("symlink peer preflight for %s expected 400 invalid_selected_files, got %d %s", targetID, rec.Code, rec.Body.String())
			}
		}
		if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "download") {
			t.Fatalf("symlink peer collision must perform 0 download calls, saw: %s", calls)
		}

		// 2. Commit MUST ALSO reject fail-closed without touching config.json!
		stageDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(stageDir, "config.json"), []byte("symlink-overwrite"), 0o600); err != nil {
			t.Fatal(err)
		}
		snap := lib.Snapshot()
		if _, _, err := CommitStagedSelectedDownloadFilesForModelWithSnapshot(
			stageDir, modelsDir, "sym-a:4bit", catalogRowInSnapshot(snap, "sym-a:4bit"), snap, []string{"config.json"},
		); !errors.Is(err, ErrInvalidSelectedDownloadFiles) {
			t.Fatalf("symlink peer commit err=%v, want ErrInvalidSelectedDownloadFiles", err)
		}
		if got, err := os.ReadFile(origPath); err != nil || string(got) != "peer-shared-original" {
			t.Fatalf("config.json modified during symlink peer collision: %q err=%v", string(got), err)
		}

		// 3. Peer with non-dedicated Storage.Dir=modelsDir and PrimaryPath=models/alias/config.json ALSO collides!
		rowBFileOnly := model("sym-b:4bit", "idle")
		rowBFileOnly["engine"] = EngineOMLX
		aliasFile := filepath.Join(aliasDir, "config.json")
		rowBFileOnly["storage"] = map[string]any{
			"dir":           modelsDir,
			"primary_path":  aliasFile,
			"dedicated_dir": false,
			"disk_bytes":    128,
			"files_present": true,
			"files": []map[string]any{
				{"path": aliasFile, "role": "other", "size_bytes": 128, "present": true},
			},
		}
		fake.write("status.json", status(rowA, rowBFileOnly))
		lib.Refresh(context.Background())
		snap2 := lib.Snapshot()
		if _, _, err := ValidateUniqueModelDestinationInSnapshot(modelsDir, "sym-a:4bit", catalogRowInSnapshot(snap2, "sym-a:4bit"), snap2); !errors.Is(err, ErrInvalidSelectedDownloadFiles) {
			t.Fatalf("symlink peer primary/file path collision err=%v, want ErrInvalidSelectedDownloadFiles", err)
		}
	})

	t.Run("distinct_Shared_and_shared_allowed_on_case_sensitive_volume", func(t *testing.T) {
		fake := newFakeTool(t)
		modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
		if err := os.MkdirAll(modelsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if detectVolumeCaseInsensitive(modelsDir) {
			t.Skip("host filesystem is case-insensitive")
		}
		upperDir := filepath.Join(modelsDir, "Shared")
		lowerDir := filepath.Join(modelsDir, "shared")
		if err := os.MkdirAll(upperDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(lowerDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(upperDir, "keep-upper.bin"), []byte("upper"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(lowerDir, "keep-lower.bin"), []byte("lower"), 0o600); err != nil {
			t.Fatal(err)
		}

		rowUpper := testNonAbsentStorageRow("cs-upper:4bit", EngineOMLX, upperDir, "keep-upper.bin", true)
		rowLower := testNonAbsentStorageRow("cs-lower:4bit", EngineOMLX, lowerDir, "keep-lower.bin", true)
		fake.write("status.json", status(rowUpper, rowLower))

		lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			Library:      lib,
			HostPlatform: "darwin",
			HostArch:     "arm64",
		})

		fake.script("download", fakeScript{
			AvailableFiles:    []string{"config.json"},
			FileContentPrefix: "upper:",
			Lines: []fakeLine{
				{Line: progressLine("cs-upper:4bit", "download", 1, 1)},
				{Line: resultLine("cs-upper:4bit")},
			},
		})
		recUpper := httptest.NewRecorder()
		handler.ServeHTTP(recUpper, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"cs-upper:4bit","selected_files":["config.json"]}`)))
		if recUpper.Code != http.StatusOK {
			t.Fatalf("case-sensitive Shared download status=%d body=%s", recUpper.Code, recUpper.Body.String())
		}
		waitFor(t, "Shared config.json placed", func() bool {
			_, err := os.Stat(filepath.Join(upperDir, "config.json"))
			return err == nil && lib.ActiveJobCount() == 0
		})

		fake.script("download", fakeScript{
			AvailableFiles:    []string{"config.json"},
			FileContentPrefix: "lower:",
			Lines: []fakeLine{
				{Line: progressLine("cs-lower:4bit", "download", 1, 1)},
				{Line: resultLine("cs-lower:4bit")},
			},
		})
		recLower := httptest.NewRecorder()
		handler.ServeHTTP(recLower, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"cs-lower:4bit","selected_files":["config.json"]}`)))
		if recLower.Code != http.StatusOK {
			t.Fatalf("case-sensitive shared download status=%d body=%s", recLower.Code, recLower.Body.String())
		}
		waitFor(t, "shared config.json placed", func() bool {
			_, err := os.Stat(filepath.Join(lowerDir, "config.json"))
			return err == nil && lib.ActiveJobCount() == 0
		})

		if rawU, err := os.ReadFile(filepath.Join(upperDir, "config.json")); err != nil || string(rawU) != "upper:config.json" {
			t.Fatalf("Shared/config.json = %q err=%v", string(rawU), err)
		}
		if rawL, err := os.ReadFile(filepath.Join(lowerDir, "config.json")); err != nil || string(rawL) != "lower:config.json" {
			t.Fatalf("shared/config.json = %q err=%v", string(rawL), err)
		}
	})
}

// TestOMLXWave2R7WeightsRootSwitchMidCopyFailsClosed verifies R7 P1-2: if a
// concurrent refresh switches host.models_dir from rootA to rootB mid-copy for
// a non-dedicated model, the l.mu-fenced final check derives liveWeightsRoot
// directly from liveView.snap and rejects BEFORE any rename, preserving rootA
// and writing zero files to rootA or rootB.
func TestOMLXWave2R7WeightsRootSwitchMidCopyFailsClosed(t *testing.T) {
	fake := newFakeTool(t)
	rootA := filepath.Join(t.TempDir(), "rootA-models")
	rootB := filepath.Join(t.TempDir(), "rootB-models")
	canonSubdir, err := CanonicalSelectiveDownloadModelSubdir("reloc-model:4bit")
	if err != nil {
		t.Fatal(err)
	}
	destA := filepath.Join(rootA, canonSubdir)
	destB := filepath.Join(rootB, canonSubdir)
	if err := os.MkdirAll(destA, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(rootB, 0o700); err != nil {
		t.Fatal(err)
	}
	origAPath := filepath.Join(destA, "config.json")
	if err := os.WriteFile(origAPath, []byte("rootA-original"), 0o600); err != nil {
		t.Fatal(err)
	}

	writeStatusWithModelsDir := func(modelsDir string) {
		row := model("reloc-model:4bit", "absent")
		row["engine"] = EngineOMLX
		doc := status(row)
		host := doc["host"].(map[string]any)
		host["models_dir"] = modelsDir
		fake.write("status.json", doc)
	}
	writeStatusWithModelsDir(rootA)
	fake.script("download", fakeScript{
		AvailableFiles:    []string{"config.json"},
		FileContentPrefix: "reloc-new:",
		Lines: []fakeLine{
			{Line: progressLine("reloc-model:4bit", "download", 1, 1)},
			{Line: resultLine("reloc-model:4bit")},
		},
	})

	lib := newLibrary(t, fake, &recorder{}, 10*time.Second)
	reachedMidCopy := make(chan struct{})
	releaseCommit := make(chan struct{})
	lib.mu.Lock()
	lib.testBeforeSelectiveCommitRename = func() {
		close(reachedMidCopy)
		<-releaseCommit
	}
	lib.mu.Unlock()

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:      lib,
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/download",
		strings.NewReader(`{"model_id":"reloc-model:4bit","selected_files":["config.json"]}`),
	))
	if rec.Code != http.StatusOK {
		t.Fatalf("download start status=%d body=%s", rec.Code, rec.Body.String())
	}

	select {
	case <-reachedMidCopy:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for mid-copy hook")
	}

	// Switch host.models_dir from rootA -> rootB while copy+fsync finished and
	// right before fenced final verification + rename!
	writeStatusWithModelsDir(rootB)
	lib.Refresh(context.Background())
	if got := lib.ModelsDir(); got != rootB {
		t.Fatalf("expected live ModelsDir=%s after refresh, got %s", rootB, got)
	}
	close(releaseCommit)

	waitFor(t, "root-switched download failed closed", func() bool {
		row := lib.catalogRowForModel("reloc-model:4bit")
		return lib.ActiveJobCount() == 0 && row != nil && row.State == "failed" && row.Error != nil && row.Error.Code == "DOWNLOAD_FAILED"
	})

	// rootA original bytes MUST remain untouched, ZERO temp files in rootA, and ZERO files in rootB!
	if got, err := os.ReadFile(origAPath); err != nil || string(got) != "rootA-original" {
		t.Fatalf("rootA config.json modified despite mid-copy models_dir switch: %q err=%v", string(got), err)
	}
	if matches, _ := filepath.Glob(filepath.Join(destA, ".omlx-selected-*.tmp")); len(matches) != 0 {
		t.Fatalf("leftover temp files in rootA: %v", matches)
	}
	if _, err := os.Stat(filepath.Join(destB, "config.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rootB must have zero files written, stat err=%v", err)
	}
}

// TestOMLXWave2R7KeepRowsForJobsChangedDuringReadMarksRestoredRowStale verifies
// R7 P2-1: when a download starts while a base-only status read changing X from
// oMLX to llama.cpp is in flight, keepRowsForJobsChangedDuringReadLocked marks
// the restored old oMLX row stale so BOTH recommendations and download reject
// it until a subsequent fresh read confirms its identity.
func TestOMLXWave2R7KeepRowsForJobsChangedDuringReadMarksRestoredRowStale(t *testing.T) {
	recSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[]}`))
		case "/admin/api/hf/recommendations":
			_, _ = w.Write([]byte(`{
				"chip": "Apple M4 Max",
				"memory_gb": 64,
				"recommendations": [
					{"id": "mlx-community/Window-Flip-8B", "name": "Window Flip", "quantization": "4bit"}
				]
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(recSrv.Close)

	b, err := NewOMLXBackend(OMLXConfig{BaseURL: recSrv.URL, TotalMemoryBytes: 64 << 30})
	if err != nil {
		t.Fatal(err)
	}

	fake := newFakeTool(t)
	rowOMLX := model("window-flip:4bit", "absent")
	rowOMLX["engine"] = EngineOMLX
	rowOMLX["source_url"] = "https://huggingface.co/mlx-community/Window-Flip-8B"
	fake.write("status.json", status(rowOMLX))

	lib := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		StateDirectory:    t.TempDir(),
		Backends:          []LocalModelBackend{b},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	// Capture startedJobs BEFORE a download job starts for window-flip:4bit.
	lib.mu.Lock()
	startedBeforeJob := lib.jobsAtReadStartLocked()
	// Simulate a download starting while the status read changing engine -> llama.cpp was in flight.
	lib.jobs["window-flip:4bit"] = &job{action: Action{Name: ActionDownload, Model: "window-flip:4bit"}}
	lib.mu.Unlock()

	// Base status now reports window-flip:4bit as llama.cpp!
	rowLlama := model("window-flip:4bit", "absent")
	rowLlama["engine"] = "llama.cpp"
	rowLlama["source_url"] = "https://huggingface.co/mlx-community/Window-Flip-8B"
	fake.write("status.json", status(rowLlama))

	tool, gen := lib.toolHandle.Snapshot()
	snap, _, pendingMeta := lib.read(context.Background(), tool, gen)
	// Commit with startedBeforeJob so keepRowsForJobsChangedDuringReadLocked
	// restores the old oMLX row while marking it stale in co-published metadata!
	lib.commitWithUnloadFenceMetaAndPriorHook(snap, &pendingMeta, true, startedBeforeJob, unloadFenceSnapshot{}, nil, nil)

	// Confirm the restored public row still shows EngineOMLX, yet is marked stale!
	restoredRow := lib.catalogRowForModel("window-flip:4bit")
	if restoredRow == nil || restoredRow.Engine != EngineOMLX {
		t.Fatalf("expected keepRowsForJobsChangedDuringReadLocked to restore old oMLX row, got %+v", restoredRow)
	}

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:      lib,
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})

	// 1. GET recommendations MUST omit catalog_model_id while restored row is stale!
	recGet := httptest.NewRecorder()
	handler.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/hf-recommendations", nil))
	if recGet.Code != http.StatusOK {
		t.Fatalf("hf-recommendations status=%d body=%s", recGet.Code, recGet.Body.String())
	}
	var recEnv struct {
		OK   bool                        `json:"ok"`
		Data OMLXHFRecommendationsResult `json:"data"`
	}
	if err := json.Unmarshal(recGet.Body.Bytes(), &recEnv); err != nil {
		t.Fatal(err)
	}
	if len(recEnv.Data.Recommendations) != 1 || recEnv.Data.Recommendations[0].CatalogModelID != "" {
		t.Fatalf("restored stale row must omit catalog_model_id, got %+v", recEnv.Data.Recommendations)
	}

	// 2. POST download MUST reject pre-dispatch with HTTP 400 model_stale_unavailable!
	recDL := httptest.NewRecorder()
	handler.ServeHTTP(recDL, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/download",
		strings.NewReader(`{"model_id":"window-flip:4bit","selected_files":["config.json"]}`),
	))
	if recDL.Code != http.StatusBadRequest || !strings.Contains(recDL.Body.String(), "model_stale_unavailable") {
		t.Fatalf("restored stale row download expected 400 model_stale_unavailable, got %d %s", recDL.Code, recDL.Body.String())
	}

	// 3. Once job ends and a fresh read lands, llama.cpp identity takes effect (still rejected as model_not_omlx!).
	lib.mu.Lock()
	delete(lib.jobs, "window-flip:4bit")
	lib.mu.Unlock()
	lib.Refresh(context.Background())

	recDL2 := httptest.NewRecorder()
	handler.ServeHTTP(recDL2, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/download",
		strings.NewReader(`{"model_id":"window-flip:4bit","selected_files":["config.json"]}`),
	))
	if recDL2.Code != http.StatusBadRequest || !strings.Contains(recDL2.Body.String(), "model_not_omlx") {
		t.Fatalf("post-fresh-read llama.cpp row download expected 400 model_not_omlx, got %d %s", recDL2.Code, recDL2.Body.String())
	}
}

// TestOMLXWave2R7DuplicateDetectionPast1024DisplayCap verifies R7 P2-2:
// row #1 (oMLX X), 1,023 distinct valid rows, and row #1025 (llama.cpp X)
// keeps emitted snapshot.Models capped at 1,024 while recording X in
// duplicateIDs so recommendations omit catalog_model_id and download rejects X.
func TestOMLXWave2R7DuplicateDetectionPast1024DisplayCap(t *testing.T) {
	recSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[]}`))
		case "/admin/api/hf/recommendations":
			_, _ = w.Write([]byte(`{
				"chip": "Apple M4 Max",
				"memory_gb": 64,
				"recommendations": [
					{"id": "mlx-community/Cap-Dup-8B", "name": "Cap Dup", "quantization": "4bit"},
					{"id": "cap-dup:4bit", "name": "Cap Dup Exact", "quantization": "4bit"}
				]
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(recSrv.Close)

	b, err := NewOMLXBackend(OMLXConfig{BaseURL: recSrv.URL, TotalMemoryBytes: 64 << 30})
	if err != nil {
		t.Fatal(err)
	}

	models := make([]map[string]any, 0, maxLocalModelsSnapshotModels+1)
	rowFirst := model("cap-dup:4bit", "absent")
	rowFirst["engine"] = EngineOMLX
	rowFirst["source_url"] = "https://huggingface.co/mlx-community/Cap-Dup-8B"
	models = append(models, rowFirst)

	for i := 1; i < maxLocalModelsSnapshotModels; i++ {
		filler := model(fmt.Sprintf("filler-%04d:4bit", i), "absent")
		filler["engine"] = "llama.cpp"
		models = append(models, filler)
	}
	// Row #1025 duplicates row #1 with llama.cpp!
	row1025 := model("cap-dup:4bit", "absent")
	row1025["engine"] = "llama.cpp"
	models = append(models, row1025)

	fake := newFakeTool(t)
	fake.write("status.json", status(models...))

	lib := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		StateDirectory:    t.TempDir(),
		Backends:          []LocalModelBackend{b},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	snap := lib.Snapshot()
	if snap == nil || len(snap.Models) != maxLocalModelsSnapshotModels {
		t.Fatalf("expected snapshot.Models capped at %d, got %d", maxLocalModelsSnapshotModels, len(snap.Models))
	}
	if !lib.IsAmbiguousModelID("cap-dup:4bit") {
		t.Fatal("expected row #1025 duplicate cap-dup:4bit to be marked ambiguous")
	}

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:      lib,
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})
	recGet := httptest.NewRecorder()
	handler.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/hf-recommendations", nil))
	if recGet.Code != http.StatusOK {
		t.Fatalf("hf-recommendations status=%d body=%s", recGet.Code, recGet.Body.String())
	}
	var recEnv struct {
		OK   bool                        `json:"ok"`
		Data OMLXHFRecommendationsResult `json:"data"`
	}
	if err := json.Unmarshal(recGet.Body.Bytes(), &recEnv); err != nil {
		t.Fatal(err)
	}
	for _, item := range recEnv.Data.Recommendations {
		if item.CatalogModelID != "" {
			t.Fatalf("row #1025 duplicate must omit catalog_model_id, got %+v", item)
		}
	}

	recDL := httptest.NewRecorder()
	handler.ServeHTTP(recDL, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/download",
		strings.NewReader(`{"model_id":"cap-dup:4bit","selected_files":["config.json"]}`),
	))
	if recDL.Code != http.StatusBadRequest || !strings.Contains(recDL.Body.String(), "ambiguous_model_id") {
		t.Fatalf("row #1025 duplicate download expected 400 ambiguous_model_id, got %d %s", recDL.Code, recDL.Body.String())
	}
	if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "download") {
		t.Fatalf("row #1025 duplicate must perform 0 download calls, saw: %s", calls)
	}
}

// TestOMLXWave2R7PersistentLastKnownProducerOwnershipAcrossAllDownRefresh
// verifies R7 P2-5 across the exact 4-refresh sequence:
//  1. Refresh 1 (healthy): Producer 1 & Producer 2 both claim X -> ambiguous.
//  2. Refresh 2 (all-down normal Refresh): base + both backends fail -> empty unavailable snapshot.
//  3. Refresh 3 (partial recovery): ONLY Producer 1 recovers claiming X, Producer 2 still down -> X MUST REMAIN blocked!
//  4. Refresh 4 (full recovery): Producer 2 recovers WITHOUT X -> X cleanly becomes eligible!
func TestOMLXWave2R7PersistentLastKnownProducerOwnershipAcrossAllDownRefresh(t *testing.T) {
	var (
		failB1       atomic.Bool
		failB2       atomic.Bool
		b2HasOverlap atomic.Bool
	)
	b2HasOverlap.Store(true)

	srv1 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if failB1.Load() && r.URL.Path != "/admin/api/hf/recommendations" {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"survive-all-down:4bit","loaded":false,"context_length":32768}]}`))
		case "/admin/api/hf/recommendations":
			_, _ = w.Write([]byte(`{
				"chip": "Apple M4 Max",
				"memory_gb": 64,
				"recommendations": [
					{"id": "survive-all-down:4bit", "name": "Survive All Down", "quantization": "4bit"}
				]
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv1.Close)

	srv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if failB2.Load() {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/models":
			if b2HasOverlap.Load() {
				_, _ = w.Write([]byte(`{"models":[{"id":"survive-all-down:4bit","loaded":false,"context_length":32768}]}`))
			} else {
				_, _ = w.Write([]byte(`{"models":[]}`))
			}
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv2.Close)

	b1, err := NewOMLXBackend(OMLXConfig{BaseURL: srv1.URL, TotalMemoryBytes: 64 << 30})
	if err != nil {
		t.Fatal(err)
	}
	b2, err := NewOMLXBackend(OMLXConfig{BaseURL: srv2.URL, TotalMemoryBytes: 64 << 30})
	if err != nil {
		t.Fatal(err)
	}

	fake := newFakeTool(t)
	baseOther := model("unrelated-base:4bit", "absent")
	baseOther["engine"] = "llama.cpp"
	fake.write("status.json", status(baseOther))

	lib := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		StateDirectory:    t.TempDir(),
		Backends:          []LocalModelBackend{b1, b2},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:      lib,
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})

	checkBlocked := func(stage string) {
		t.Helper()
		if !lib.IsAmbiguousModelID("survive-all-down:4bit") {
			t.Fatalf("%s: expected survive-all-down:4bit to remain ambiguous", stage)
		}
		recGet := httptest.NewRecorder()
		handler.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/hf-recommendations", nil))
		if recGet.Code != http.StatusOK {
			t.Fatalf("%s: hf-recommendations status=%d body=%s", stage, recGet.Code, recGet.Body.String())
		}
		var recEnv struct {
			OK   bool                        `json:"ok"`
			Data OMLXHFRecommendationsResult `json:"data"`
		}
		if err := json.Unmarshal(recGet.Body.Bytes(), &recEnv); err != nil {
			t.Fatal(err)
		}
		if len(recEnv.Data.Recommendations) != 1 || recEnv.Data.Recommendations[0].CatalogModelID != "" {
			t.Fatalf("%s: recommendation must omit catalog_model_id, got %+v", stage, recEnv.Data.Recommendations)
		}
		recDL := httptest.NewRecorder()
		handler.ServeHTTP(recDL, httptest.NewRequest(
			http.MethodPost,
			"/v1/local-models/omlx/download",
			strings.NewReader(`{"model_id":"survive-all-down:4bit","selected_files":["config.json"]}`),
		))
		if recDL.Code != http.StatusBadRequest || !strings.Contains(recDL.Body.String(), "ambiguous_model_id") {
			t.Fatalf("%s: download expected 400 ambiguous_model_id, got %d %s", stage, recDL.Code, recDL.Body.String())
		}
	}

	// Refresh 1 (healthy): both b1 and b2 claim survive-all-down:4bit -> blocked.
	lib.Refresh(context.Background())
	checkBlocked("refresh1_both_healthy_competing")

	// Refresh 2 (all-down normal Refresh): base + b1 + b2 ALL fail -> empty unavailable snapshot!
	failB1.Store(true)
	failB2.Store(true)
	if err := os.WriteFile(filepath.Join(fake.state, "status-exit"), []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	lib.Refresh(context.Background())
	if snap := lib.Snapshot(); snap == nil || snap.Available || len(snap.Models) != 0 {
		t.Fatalf("refresh2 expected empty unavailable snapshot, got %+v", snap)
	}

	// Refresh 3 (partial recovery): ONLY b1 recovers claiming survive-all-down:4bit,
	// while b2 (and base) remain down -> MUST REMAIN BLOCKED!
	failB1.Store(false)
	lib.Refresh(context.Background())
	checkBlocked("refresh3_partial_recovery_b2_still_down")
	if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "download") {
		t.Fatalf("blocked partial recovery must perform 0 download calls, saw: %s", calls)
	}

	// Refresh 4 (full recovery): b2 recovers cleanly WITHOUT survive-all-down:4bit -> NOW ELIGIBLE!
	b2HasOverlap.Store(false)
	failB2.Store(false)
	_ = os.Remove(filepath.Join(fake.state, "status-exit"))
	lib.Refresh(context.Background())
	if lib.IsAmbiguousModelID("survive-all-down:4bit") {
		t.Fatal("refresh4: survive-all-down:4bit should no longer be ambiguous after b2 recovered without it")
	}

	recGet4 := httptest.NewRecorder()
	handler.ServeHTTP(recGet4, httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/hf-recommendations", nil))
	var recEnv4 struct {
		OK   bool                        `json:"ok"`
		Data OMLXHFRecommendationsResult `json:"data"`
	}
	if err := json.Unmarshal(recGet4.Body.Bytes(), &recEnv4); err != nil {
		t.Fatal(err)
	}
	if len(recEnv4.Data.Recommendations) != 1 || recEnv4.Data.Recommendations[0].CatalogModelID != "survive-all-down:4bit" {
		t.Fatalf("refresh4: expected catalog_model_id=survive-all-down:4bit after full recovery, got %+v", recEnv4.Data.Recommendations)
	}

	fake.script("download", fakeScript{
		AvailableFiles: []string{"config.json"},
		Lines: []fakeLine{
			{Line: progressLine("survive-all-down:4bit", "download", 1, 1)},
			{Line: resultLine("survive-all-down:4bit")},
		},
	})
	recDL4 := httptest.NewRecorder()
	handler.ServeHTTP(recDL4, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/download",
		strings.NewReader(`{"model_id":"survive-all-down:4bit","selected_files":["config.json"]}`),
	))
	if recDL4.Code != http.StatusOK {
		t.Fatalf("refresh4: expected download 200 OK after full recovery, got %d %s", recDL4.Code, recDL4.Body.String())
	}
	dest4, _, err := ResolveSelectiveDownloadModelDir(lib.ModelsDir(), "survive-all-down:4bit", lib.catalogRowForModel("survive-all-down:4bit"))
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "refresh4 download committed cleanly", func() bool {
		_, err := os.Stat(filepath.Join(dest4, "config.json"))
		return err == nil && lib.ActiveJobCount() == 0
	})

	// Refresh 5 (R8 P2-3): take b2 down a SECOND time after b2 already
	// recovered cleanly without survive-all-down:4bit in Refresh 4. Because b2's
	// authoritative lastKnownProducerClaims entry is empty, carry-forward MUST
	// NOT consult cumulative HandlesModel state and MUST NOT resurrect false
	// ambiguity while b1 still serves survive-all-down:4bit.
	failB2.Store(true)
	lib.Refresh(context.Background())
	if lib.IsAmbiguousModelID("survive-all-down:4bit") {
		t.Fatal("refresh5: b2 re-outage after authoritative empty refresh must NOT resurrect false ambiguity")
	}
	recGet5 := httptest.NewRecorder()
	handler.ServeHTTP(recGet5, httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/hf-recommendations", nil))
	if recGet5.Code != http.StatusOK {
		t.Fatalf("refresh5: hf-recommendations status=%d body=%s", recGet5.Code, recGet5.Body.String())
	}
	var recEnv5 struct {
		OK   bool                        `json:"ok"`
		Data OMLXHFRecommendationsResult `json:"data"`
	}
	if err := json.Unmarshal(recGet5.Body.Bytes(), &recEnv5); err != nil {
		t.Fatal(err)
	}
	if len(recEnv5.Data.Recommendations) != 1 || recEnv5.Data.Recommendations[0].CatalogModelID != "survive-all-down:4bit" {
		t.Fatalf("refresh5: expected catalog_model_id=survive-all-down:4bit to remain eligible, got %+v", recEnv5.Data.Recommendations)
	}
	recDL5 := httptest.NewRecorder()
	handler.ServeHTTP(recDL5, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/download",
		strings.NewReader(`{"model_id":"survive-all-down:4bit","selected_files":["config.json"]}`),
	))
	if recDL5.Code != http.StatusOK {
		t.Fatalf("refresh5: expected download 200 OK while b2 is down after clean release, got %d %s", recDL5.Code, recDL5.Body.String())
	}
	waitFor(t, "refresh5 download completes cleanly", func() bool {
		return lib.ActiveJobCount() == 0
	})
}

// TestOMLXWave2R8RawPeerClaimsCatchRestoredPeerSymlinkOverlap verifies Codex R7
// finding #1a: when peer Y gets a new symlink storage claim (alias -> shared)
// in a fresh status read while Y's supervised job changes during that read (so
// keepRowsForJobsChangedDuringReadLocked restores Y's old row and old storage
// path in the public snapshot), rawPeerClaims retains Y's fresh alias claim so
// X targeting shared fails closed at BOTH preflight and final fenced commit,
// leaving Y's existing config.json untouched.
func TestOMLXWave2R8RawPeerClaimsCatchRestoredPeerSymlinkOverlap(t *testing.T) {
	fake := newFakeTool(t)
	modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
	sharedDir := filepath.Join(modelsDir, "shared")
	oldPeerDir := filepath.Join(modelsDir, "old-peer-y")
	aliasDir := filepath.Join(modelsDir, "alias-y")
	if err := os.MkdirAll(sharedDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(oldPeerDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(sharedDir, aliasDir); err != nil {
		t.Fatalf("symlink alias-y -> shared: %v", err)
	}
	origConfig := []byte(`{"owner":"peer-y-original"}`)
	if err := os.WriteFile(filepath.Join(sharedDir, "config.json"), origConfig, 0o600); err != nil {
		t.Fatal(err)
	}

	makeRow := func(id, state, engine, dir string) map[string]any {
		row := model(id, state)
		row["engine"] = engine
		primaryPath := filepath.Join(dir, "config.json")
		row["storage"] = map[string]any{
			"dir":           dir,
			"dedicated_dir": true,
			"primary_path":  primaryPath,
			"disk_bytes":    128,
			"files_present": true,
			"files": []map[string]any{
				{"path": primaryPath, "role": "other", "size_bytes": 128, "present": true},
			},
		}
		return row
	}

	writeStatus := func(peerDir string) {
		t.Helper()
		rowX := makeRow("r8-target-x:4bit", "idle", "omlx", sharedDir)
		rowY := makeRow("r8-peer-y:4bit", "idle", "llama.cpp", peerDir)
		st := status(rowX, rowY)
		st["host"].(map[string]any)["models_dir"] = modelsDir
		fake.write("status.json", st)
	}

	// Initial healthy snapshot: X owns shared, peer Y owns unrelated old-peer-y.
	writeStatus(oldPeerDir)
	lib := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		StateDirectory:    t.TempDir(),
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	// Helper simulating a fresh status read where peer Y now claims alias-y -> shared,
	// while Y's supervised job changed during the read so keepRowsForJobsChangedDuringReadLocked
	// restores Y's old row (old-peer-y) in l.current while rawPeerClaims retains alias-y.
	publishRestoredPeerRefresh := func() {
		t.Helper()
		writeStatus(aliasDir)
		tool, gen := lib.toolHandle.Snapshot()
		lib.mu.Lock()
		startedBeforeJob := lib.jobsAtReadStartLocked()
		lib.jobs["r8-peer-y:4bit"] = &job{action: Action{Name: ActionDownload, Model: "r8-peer-y:4bit"}}
		lib.mu.Unlock()
		freshSnap, _, freshMeta := lib.read(context.Background(), tool, gen)
		lib.commitWithUnloadFenceMetaAndPriorHook(freshSnap, &freshMeta, true, startedBeforeJob, unloadFenceSnapshot{}, nil, nil)
		lib.mu.Lock()
		delete(lib.jobs, "r8-peer-y:4bit")
		lib.mu.Unlock()
	}

	// Case A: Mid-copy commit test. Start X's download while Y still owns old-peer-y;
	// mid-copy right before rename, publish the restored-row refresh where Y claims alias-y -> shared.
	fake.script("download", fakeScript{
		AvailableFiles: []string{"config.json"},
		Lines: []fakeLine{
			{Line: progressLine("r8-target-x:4bit", "download", 1, 1)},
			{Line: resultLine("r8-target-x:4bit")},
		},
	})
	var (
		hookFired          atomic.Bool
		sawOldPeerAtCommit atomic.Bool
		sawTargetFresh     atomic.Bool
	)
	lib.mu.Lock()
	lib.testBeforeSelectiveCommitRename = func() {
		hookFired.Store(true)
		publishRestoredPeerRefresh()
		if peerRow := lib.catalogRowForModel("r8-peer-y:4bit"); peerRow != nil && peerRow.Storage != nil && peerRow.Storage.Dir == oldPeerDir {
			sawOldPeerAtCommit.Store(true)
		}
		if xView := lib.currentEligibilityView(); !xView.carried["r8-target-x:4bit"] {
			sawTargetFresh.Store(true)
		}
	}
	lib.mu.Unlock()

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:      lib,
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})
	recStart := httptest.NewRecorder()
	handler.ServeHTTP(recStart, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/download",
		strings.NewReader(`{"model_id":"r8-target-x:4bit","selected_files":["config.json"]}`),
	))
	if recStart.Code != http.StatusOK {
		t.Fatalf("initial download before peer collision expected 200 OK, got %d %s", recStart.Code, recStart.Body.String())
	}
	waitFor(t, "mid-copy restored peer collision rejected", func() bool {
		return hookFired.Load() && lib.ActiveJobCount() == 0
	})
	lib.mu.Lock()
	lib.testBeforeSelectiveCommitRename = nil
	commitErr := lib.selectiveCommitErrors["r8-target-x:4bit"]
	lib.mu.Unlock()
	if commitErr == nil || commitErr.Code != "DOWNLOAD_FAILED" {
		t.Fatalf("expected DOWNLOAD_FAILED on mid-copy restored-peer symlink collision, got %+v", commitErr)
	}
	if !sawOldPeerAtCommit.Load() {
		t.Fatalf("expected public snapshot right before fenced rename to hold restored old peer dir %q", oldPeerDir)
	}
	if !sawTargetFresh.Load() {
		t.Fatal("expected target r8-target-x:4bit to stay fresh right before fenced rename so rejection came strictly from rawPeerClaims")
	}
	if got, err := os.ReadFile(filepath.Join(sharedDir, "config.json")); err != nil || string(got) != string(origConfig) {
		t.Fatalf("shared/config.json was modified on mid-copy restored-peer collision: got=%q err=%v", string(got), err)
	}

	// Case B: Preflight test against a freshly published restored-row state
	// (no active job / no background refresh racing): reset to oldPeerDir,
	// then publish the restored-row refresh where public snapshot keeps
	// oldPeerDir while rawPeerClaims records aliasDir -> sharedDir.
	writeStatus(oldPeerDir)
	lib.Refresh(context.Background())
	publishRestoredPeerRefresh()
	if peerRow := lib.catalogRowForModel("r8-peer-y:4bit"); peerRow == nil || peerRow.Storage == nil || peerRow.Storage.Dir != oldPeerDir {
		t.Fatalf("preflight setup expected public snapshot to hold restored old peer dir %q, got %+v", oldPeerDir, peerRow)
	}
	if xView := lib.currentEligibilityView(); xView.carried["r8-target-x:4bit"] || !xView.carried["r8-peer-y:4bit"] {
		t.Fatalf("preflight setup expected target fresh and peer carried, got target=%v peer=%v",
			xView.carried["r8-target-x:4bit"], xView.carried["r8-peer-y:4bit"])
	}
	beforeDownloadCalls := countFakeToolCallsContaining(fake.calls(), "download")
	recPre := httptest.NewRecorder()
	handler.ServeHTTP(recPre, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/download",
		strings.NewReader(`{"model_id":"r8-target-x:4bit","selected_files":["config.json"]}`),
	))
	if recPre.Code != http.StatusBadRequest || !strings.Contains(recPre.Body.String(), "invalid_selected_files") {
		t.Fatalf("preflight against restored-peer symlink claim expected 400 invalid_selected_files, got %d %s", recPre.Code, recPre.Body.String())
	}
	if afterDownloadCalls := countFakeToolCallsContaining(fake.calls(), "download"); afterDownloadCalls != beforeDownloadCalls {
		t.Fatalf("blocked preflight must not spawn any download tool call, download calls grew %d -> %d", beforeDownloadCalls, afterDownloadCalls)
	}
	if got, err := os.ReadFile(filepath.Join(sharedDir, "config.json")); err != nil || string(got) != string(origConfig) {
		t.Fatalf("shared/config.json was modified after preflight rejection: got=%q err=%v", string(got), err)
	}
}

// TestOMLXWave2R8RawPeerClaimsPast1024CapBlocksOverlap verifies Codex R7
// finding #1b: a peer Y located past the 1,024-row display cap in status.json
// claiming alias -> shared is captured in rawPeerClaims and blocks X targeting
// shared at BOTH preflight and final fenced commit with original bytes intact.
func TestOMLXWave2R8RawPeerClaimsPast1024CapBlocksOverlap(t *testing.T) {
	fake := newFakeTool(t)
	modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
	sharedDir := filepath.Join(modelsDir, "shared-1025")
	aliasDir := filepath.Join(modelsDir, "alias-1025")
	if err := os.MkdirAll(sharedDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(sharedDir, aliasDir); err != nil {
		t.Fatalf("symlink alias-1025 -> shared-1025: %v", err)
	}
	origConfig := []byte(`{"owner":"peer-1025-original"}`)
	if err := os.WriteFile(filepath.Join(sharedDir, "config.json"), origConfig, 0o600); err != nil {
		t.Fatal(err)
	}

	buildStatus := func(includeOverflowPeer bool) map[string]any {
		rows := make([]map[string]any, 0, maxLocalModelsSnapshotModels+1)
		rowX := model("r8-cap-target-x:4bit", "idle")
		rowX["engine"] = "omlx"
		xPrimary := filepath.Join(sharedDir, "config.json")
		rowX["storage"] = map[string]any{
			"dir":           sharedDir,
			"dedicated_dir": true,
			"primary_path":  xPrimary,
			"disk_bytes":    128,
			"files_present": true,
			"files": []map[string]any{
				{"path": xPrimary, "role": "other", "size_bytes": 128, "present": true},
			},
		}
		rows = append(rows, rowX)
		for i := 1; i < maxLocalModelsSnapshotModels; i++ {
			filler := model(fmt.Sprintf("r8-cap-filler-%04d:4bit", i), "absent")
			filler["engine"] = "llama.cpp"
			rows = append(rows, filler)
		}
		if includeOverflowPeer {
			peerY := model("r8-cap-peer-y:4bit", "idle")
			peerY["engine"] = "llama.cpp"
			yPrimary := filepath.Join(aliasDir, "config.json")
			peerY["storage"] = map[string]any{
				"dir":           aliasDir,
				"dedicated_dir": true,
				"primary_path":  yPrimary,
				"disk_bytes":    128,
				"files_present": true,
				"files": []map[string]any{
					{"path": yPrimary, "role": "other", "size_bytes": 128, "present": true},
				},
			}
			rows = append(rows, peerY)
		}
		st := status(rows...)
		st["host"].(map[string]any)["models_dir"] = modelsDir
		return st
	}

	// Start without the row-#1025 peer so we can exercise mid-copy commit rejection too.
	fake.write("status.json", buildStatus(false))
	lib := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		StateDirectory:    t.TempDir(),
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	fake.script("download", fakeScript{
		AvailableFiles: []string{"config.json"},
		Lines: []fakeLine{
			{Line: progressLine("r8-cap-target-x:4bit", "download", 1, 1)},
			{Line: resultLine("r8-cap-target-x:4bit")},
		},
	})
	var hookFired atomic.Bool
	lib.mu.Lock()
	lib.testBeforeSelectiveCommitRename = func() {
		hookFired.Store(true)
		fake.write("status.json", buildStatus(true))
		lib.Refresh(context.Background())
	}
	lib.mu.Unlock()

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:      lib,
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})
	recStart := httptest.NewRecorder()
	handler.ServeHTTP(recStart, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/download",
		strings.NewReader(`{"model_id":"r8-cap-target-x:4bit","selected_files":["config.json"]}`),
	))
	if recStart.Code != http.StatusOK {
		t.Fatalf("mid-copy setup download expected 200 OK, got %d %s", recStart.Code, recStart.Body.String())
	}
	waitFor(t, "mid-copy row-1025 peer collision rejected", func() bool {
		return hookFired.Load() && lib.ActiveJobCount() == 0
	})
	lib.mu.Lock()
	lib.testBeforeSelectiveCommitRename = nil
	commitErr := lib.selectiveCommitErrors["r8-cap-target-x:4bit"]
	lib.mu.Unlock()
	if commitErr == nil || commitErr.Code != "DOWNLOAD_FAILED" {
		t.Fatalf("expected DOWNLOAD_FAILED when row-#1025 peer claims alias->shared mid-copy, got %+v", commitErr)
	}
	snap := lib.Snapshot()
	if snap == nil || len(snap.Models) != maxLocalModelsSnapshotModels {
		t.Fatalf("expected snapshot.Models capped at %d, got %d", maxLocalModelsSnapshotModels, len(snap.Models))
	}
	if lib.catalogRowForModel("r8-cap-peer-y:4bit") != nil {
		t.Fatal("expected row-#1025 peer to remain excluded from 1024-row public snapshot")
	}
	if got, err := os.ReadFile(filepath.Join(sharedDir, "config.json")); err != nil || string(got) != string(origConfig) {
		t.Fatalf("shared-1025/config.json was modified on mid-copy row-#1025 collision: got=%q err=%v", string(got), err)
	}

	// Preflight against the exact same 1025-row status.json must ALSO reject with HTTP 400 and 0 new download calls.
	// Count specifically download invocations so an asynchronous post-job supervisor status Refresh never flakes the check.
	beforeDownloadCalls := countFakeToolCallsContaining(fake.calls(), "download")
	recPre := httptest.NewRecorder()
	handler.ServeHTTP(recPre, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/download",
		strings.NewReader(`{"model_id":"r8-cap-target-x:4bit","selected_files":["config.json"]}`),
	))
	if recPre.Code != http.StatusBadRequest || !strings.Contains(recPre.Body.String(), "invalid_selected_files") {
		t.Fatalf("preflight against row-#1025 peer expected 400 invalid_selected_files, got %d %s", recPre.Code, recPre.Body.String())
	}
	if afterDownloadCalls := countFakeToolCallsContaining(fake.calls(), "download"); afterDownloadCalls != beforeDownloadCalls {
		t.Fatalf("blocked preflight must not spawn any download tool call, download calls grew %d -> %d", beforeDownloadCalls, afterDownloadCalls)
	}
}

// TestOMLXWave2R8TruncatedBaseRowPast1024BlocksOMLXBackendMixedOwner verifies
// Codex R7 finding #2: when status.json contains 1,024 absent fillers followed
// by a llama.cpp row X at position #1025, and an oMLX backend inserts X by
// evicting a filler during mergeBackendSnapshots, X MUST still be marked
// mixed-owner/ambiguous, omitted from recommendations, and rejected
// pre-dispatch on download with 0 tool calls.
func TestOMLXWave2R8TruncatedBaseRowPast1024BlocksOMLXBackendMixedOwner(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"evict-mixed:4bit","loaded":false,"context_length":32768}]}`))
		case "/admin/api/hf/recommendations":
			_, _ = w.Write([]byte(`{
				"chip": "Apple M4 Max",
				"memory_gb": 64,
				"recommendations": [
					{"id": "evict-mixed:4bit", "name": "Evict Mixed", "quantization": "4bit"}
				]
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	backend, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, TotalMemoryBytes: 64 << 30})
	if err != nil {
		t.Fatal(err)
	}

	fake := newFakeTool(t)
	rows := make([]map[string]any, 0, maxLocalModelsSnapshotModels+1)
	for i := 0; i < maxLocalModelsSnapshotModels; i++ {
		filler := model(fmt.Sprintf("evict-filler-%04d:4bit", i), "absent")
		filler["engine"] = "llama.cpp"
		rows = append(rows, filler)
	}
	baseX := model("evict-mixed:4bit", "absent")
	baseX["engine"] = "llama.cpp"
	rows = append(rows, baseX)
	fake.write("status.json", status(rows...))

	lib := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		StateDirectory:    t.TempDir(),
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	snap := lib.Snapshot()
	if snap == nil || len(snap.Models) != maxLocalModelsSnapshotModels {
		t.Fatalf("expected merged snapshot capped at %d rows, got %d", maxLocalModelsSnapshotModels, len(snap.Models))
	}
	if lib.catalogRowForModel("evict-mixed:4bit") == nil {
		t.Fatal("expected oMLX backend to evict a filler and insert evict-mixed:4bit into merged snapshot")
	}
	if !lib.IsMixedOwnerModelID("evict-mixed:4bit") || !lib.IsAmbiguousModelID("evict-mixed:4bit") {
		t.Fatalf("expected evict-mixed:4bit marked mixed-owner & ambiguous, got mixed=%v amb=%v",
			lib.IsMixedOwnerModelID("evict-mixed:4bit"), lib.IsAmbiguousModelID("evict-mixed:4bit"))
	}

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:      lib,
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})
	recGet := httptest.NewRecorder()
	handler.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/hf-recommendations", nil))
	if recGet.Code != http.StatusOK {
		t.Fatalf("hf-recommendations status=%d body=%s", recGet.Code, recGet.Body.String())
	}
	var recEnv struct {
		OK   bool                        `json:"ok"`
		Data OMLXHFRecommendationsResult `json:"data"`
	}
	if err := json.Unmarshal(recGet.Body.Bytes(), &recEnv); err != nil {
		t.Fatal(err)
	}
	if len(recEnv.Data.Recommendations) != 1 || recEnv.Data.Recommendations[0].CatalogModelID != "" {
		t.Fatalf("truncated base llama.cpp row #1025 must suppress recommendation catalog_model_id, got %+v", recEnv.Data.Recommendations)
	}

	recDL := httptest.NewRecorder()
	handler.ServeHTTP(recDL, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/download",
		strings.NewReader(`{"model_id":"evict-mixed:4bit","selected_files":["config.json"]}`),
	))
	if recDL.Code != http.StatusBadRequest || !strings.Contains(recDL.Body.String(), "ambiguous_model_id") {
		t.Fatalf("download expected 400 ambiguous_model_id, got %d %s", recDL.Code, recDL.Body.String())
	}
	if calls := strings.Join(fake.calls(), "\n"); strings.Contains(calls, "download") {
		t.Fatalf("blocked download must perform 0 download tool calls, saw: %s", calls)
	}
}

func countFakeToolCallsContaining(calls []string, token string) int {
	n := 0
	for _, line := range calls {
		if strings.Contains(line, token) {
			n++
		}
	}
	return n
}

// TestOMLXWave2R9RawStorageClaimsCapturedBeforeSanitizeStorage verifies Codex
// R8 finding #1: when sanitizeStorage drops an idle peer's storage to nil
// (due to a benign /./ companion file path, >256 file entries, or unparseable
// storage payload), public model.Storage remains nil while raw peer claims
// captured before sanitizeStorage still block selective download overlap at
// BOTH preflight and final fenced commit, preserving existing bytes.
func TestOMLXWave2R9RawStorageClaimsCapturedBeforeSanitizeStorage(t *testing.T) {
	runCase := func(t *testing.T, name string, buildPeerStorage func(aliasDir string) any) {
		t.Helper()
		t.Run(name, func(t *testing.T) {
			fake := newFakeTool(t)
			modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
			sharedDir := filepath.Join(modelsDir, "shared-r9")
			otherDir := filepath.Join(modelsDir, "other-r9")
			aliasDir := filepath.Join(modelsDir, "alias-r9")
			if err := os.MkdirAll(sharedDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(otherDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(sharedDir, aliasDir); err != nil {
				t.Fatalf("symlink alias-r9 -> shared-r9: %v", err)
			}
			origConfig := []byte(`{"owner":"r9-peer-original"}`)
			if err := os.WriteFile(filepath.Join(sharedDir, "config.json"), origConfig, 0o600); err != nil {
				t.Fatal(err)
			}

			makeValidRow := func(id, engine, dir string) map[string]any {
				row := model(id, "idle")
				row["engine"] = engine
				primary := filepath.Join(dir, "config.json")
				row["storage"] = map[string]any{
					"dir":           dir,
					"dedicated_dir": true,
					"primary_path":  primary,
					"disk_bytes":    128,
					"files_present": true,
					"files": []map[string]any{
						{"path": primary, "role": "other", "size_bytes": 128, "present": true},
					},
				}
				return row
			}

			writeStatus := func(malformedPeer bool) {
				rowX := makeValidRow("r9-target-x:4bit", "omlx", sharedDir)
				var rowY map[string]any
				if malformedPeer {
					rowY = model("r9-peer-y:4bit", "idle")
					rowY["engine"] = "llama.cpp"
					rowY["storage"] = buildPeerStorage(aliasDir)
				} else {
					rowY = makeValidRow("r9-peer-y:4bit", "llama.cpp", otherDir)
				}
				st := status(rowX, rowY)
				st["host"].(map[string]any)["models_dir"] = modelsDir
				fake.write("status.json", st)
			}

			// Start with isolated peer Y so we can verify mid-copy fenced commit rejection first.
			writeStatus(false)
			lib := New(Options{
				Tool:              &fake.tool,
				Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
				StateDirectory:    t.TempDir(),
				JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
				ProgressInterval:  20 * time.Millisecond,
				IdleSweepInterval: time.Hour,
			})
			t.Cleanup(lib.Close)
			lib.Refresh(context.Background())

			fake.script("download", fakeScript{
				AvailableFiles: []string{"config.json"},
				Lines: []fakeLine{
					{Line: progressLine("r9-target-x:4bit", "download", 1, 1)},
					{Line: resultLine("r9-target-x:4bit")},
				},
			})
			var hookFired atomic.Bool
			lib.mu.Lock()
			lib.testBeforeSelectiveCommitRename = func() {
				hookFired.Store(true)
				writeStatus(true)
				lib.Refresh(context.Background())
			}
			lib.mu.Unlock()

			handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
				Library:      lib,
				HostPlatform: "darwin",
				HostArch:     "arm64",
			})
			recStart := httptest.NewRecorder()
			handler.ServeHTTP(recStart, httptest.NewRequest(
				http.MethodPost,
				"/v1/local-models/omlx/download",
				strings.NewReader(`{"model_id":"r9-target-x:4bit","selected_files":["config.json"]}`),
			))
			if recStart.Code != http.StatusOK {
				t.Fatalf("mid-copy setup download expected 200 OK, got %d %s", recStart.Code, recStart.Body.String())
			}
			waitFor(t, "mid-copy sanitized-peer overlap rejected", func() bool {
				return hookFired.Load() && lib.ActiveJobCount() == 0
			})
			lib.mu.Lock()
			lib.testBeforeSelectiveCommitRename = nil
			commitErr := lib.selectiveCommitErrors["r9-target-x:4bit"]
			lib.mu.Unlock()
			if commitErr == nil || commitErr.Code != "DOWNLOAD_FAILED" {
				t.Fatalf("expected DOWNLOAD_FAILED on mid-copy sanitized-peer overlap, got %+v", commitErr)
			}
			// Public row MUST still have nil storage (sanitizeStorage behavior preserved!).
			if peerRow := lib.catalogRowForModel("r9-peer-y:4bit"); peerRow == nil || peerRow.Storage != nil {
				t.Fatalf("expected sanitizeStorage to keep public peer storage nil, got %+v", peerRow)
			}
			if got, err := os.ReadFile(filepath.Join(sharedDir, "config.json")); err != nil || string(got) != string(origConfig) {
				t.Fatalf("shared-r9/config.json was modified on mid-copy commit: got=%q err=%v", string(got), err)
			}

			// Preflight against the exact same status.json must ALSO fail closed with HTTP 400 and 0 new download calls.
			beforeDownloadCalls := countFakeToolCallsContaining(fake.calls(), "download")
			recPre := httptest.NewRecorder()
			handler.ServeHTTP(recPre, httptest.NewRequest(
				http.MethodPost,
				"/v1/local-models/omlx/download",
				strings.NewReader(`{"model_id":"r9-target-x:4bit","selected_files":["config.json"]}`),
			))
			if recPre.Code != http.StatusBadRequest || !strings.Contains(recPre.Body.String(), "invalid_selected_files") {
				t.Fatalf("preflight against sanitized-peer storage expected 400 invalid_selected_files, got %d %s", recPre.Code, recPre.Body.String())
			}
			if afterDownloadCalls := countFakeToolCallsContaining(fake.calls(), "download"); afterDownloadCalls != beforeDownloadCalls {
				t.Fatalf("blocked preflight must not spawn any download tool call, download calls grew %d -> %d", beforeDownloadCalls, afterDownloadCalls)
			}
			if got, err := os.ReadFile(filepath.Join(sharedDir, "config.json")); err != nil || string(got) != string(origConfig) {
				t.Fatalf("shared-r9/config.json was modified after preflight rejection: got=%q err=%v", string(got), err)
			}
		})
	}

	runCase(t, "companion_file_with_dot_segment", func(aliasDir string) any {
		primary := filepath.Join(aliasDir, "config.json")
		return map[string]any{
			"dir":           aliasDir,
			"dedicated_dir": true,
			"primary_path":  primary,
			"disk_bytes":    256,
			"files_present": true,
			"files": []map[string]any{
				{"path": primary, "role": "other", "size_bytes": 128, "present": true},
				{"path": aliasDir + "/./extra.bin", "role": "other", "size_bytes": 128, "present": true},
			},
		}
	})

	runCase(t, "overflow_257_file_entries", func(aliasDir string) any {
		primary := filepath.Join(aliasDir, "config.json")
		files := make([]map[string]any, 0, 257)
		files = append(files, map[string]any{
			"path": primary, "role": "other", "size_bytes": 128, "present": true,
		})
		for i := 1; i < 257; i++ {
			files = append(files, map[string]any{
				"path":       filepath.Join(aliasDir, fmt.Sprintf("shard-%04d.safetensors", i)),
				"role":       "weights",
				"size_bytes": 64,
				"present":    true,
			})
		}
		return map[string]any{
			"dir":           aliasDir,
			"dedicated_dir": true,
			"primary_path":  primary,
			"disk_bytes":    257 * 64,
			"files_present": true,
			"files":         files,
		}
	})

	runCase(t, "unparseable_indeterminate_storage_fails_closed", func(_ string) any {
		return "corrupt-non-object-storage"
	})
}

// TestOMLXWave2R9CanceledBackendReadNeverPoisonsCarryForwardViaHandlesModel
// verifies Codex R8 finding #2: when Producer B has never committed a
// snapshot yet, a canceled refresh where B returns X (populating cumulative
// B.servedModels so B.HandlesModel(X) == true) MUST NOT cause a later refresh
// where base removes X, A serves X, and B fails to falsely attribute X to B.
func TestOMLXWave2R9CanceledBackendReadNeverPoisonsCarryForwardViaHandlesModel(t *testing.T) {
	var (
		aHasModel atomic.Bool
		bOnline   atomic.Bool
		blockA    atomic.Bool
	)
	aEntered := make(chan struct{}, 4)
	bAnswered := make(chan struct{}, 4)

	srvA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/models":
			if blockA.Load() {
				select {
				case aEntered <- struct{}{}:
				default:
				}
				<-r.Context().Done()
				return
			}
			if aHasModel.Load() {
				_, _ = w.Write([]byte(`{"models":[{"id":"r9-cancel-x:4bit","loaded":false,"context_length":32768}]}`))
			} else {
				_, _ = w.Write([]byte(`{"models":[]}`))
			}
		case "/admin/api/hf/recommendations":
			_, _ = w.Write([]byte(`{
				"chip": "Apple M4 Max",
				"memory_gb": 64,
				"recommendations": [
					{"id": "r9-cancel-x:4bit", "name": "R9 Cancel X", "quantization": "4bit"}
				]
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srvA.Close)

	srvB := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if !bOnline.Load() {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/models":
			_, _ = w.Write([]byte(`{"models":[{"id":"r9-cancel-x:4bit","loaded":false,"context_length":32768}]}`))
			select {
			case bAnswered <- struct{}{}:
			default:
			}
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srvB.Close)

	bA, err := NewOMLXBackend(OMLXConfig{BaseURL: srvA.URL, TotalMemoryBytes: 64 << 30})
	if err != nil {
		t.Fatal(err)
	}
	bB, err := NewOMLXBackend(OMLXConfig{BaseURL: srvB.URL, TotalMemoryBytes: 64 << 30})
	if err != nil {
		t.Fatal(err)
	}

	fake := newFakeTool(t)
	baseX := model("r9-cancel-x:4bit", "idle")
	baseX["engine"] = "omlx"
	baseOther := model("r9-other-base:4bit", "absent")
	baseOther["engine"] = "llama.cpp"
	fake.write("status.json", status(baseX, baseOther))

	// Put B BEFORE A in Backends so during the canceled refresh B succeeds
	// first (populating B.servedModels[r9-cancel-x:4bit]) and then A blocks
	// until cancelCtx is canceled before library commits!
	lib := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
		StateDirectory:    t.TempDir(),
		Backends:          []LocalModelBackend{bB, bA},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)

	// Step 1: Refresh 1 with base-only oMLX X, B offline (never committed), A empty.
	lib.Refresh(context.Background())
	if view1 := lib.currentEligibilityView(); view1.backends["r9-cancel-x:4bit"] != nil {
		t.Fatalf("step 1: expected base-owned row (backends[X]==nil), got %v", view1.backends["r9-cancel-x:4bit"])
	}

	// Step 2: Canceled refresh where B comes online and answers X (populating
	// cumulative B.servedModels), then A blocks until we cancel the refresh.
	bOnline.Store(true)
	blockA.Store(true)
	cancelCtx, cancel := context.WithCancel(context.Background())
	doneCancel := make(chan struct{})
	go func() {
		defer close(doneCancel)
		lib.Refresh(cancelCtx)
	}()
	select {
	case <-bAnswered:
	case <-time.After(5 * time.Second):
		cancel()
		t.Fatal("timed out waiting for B to answer during canceled refresh")
	}
	select {
	case <-aEntered:
	case <-time.After(5 * time.Second):
		cancel()
		t.Fatal("timed out waiting for A to block during canceled refresh")
	}
	cancel()
	select {
	case <-doneCancel:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for canceled Refresh to return")
	}
	blockA.Store(false)

	// Prove cumulative B.HandlesModel(X) IS now true even though B never committed!
	if !bB.HandlesModel(wire.LocalModel{ID: "r9-cancel-x:4bit"}) {
		t.Fatal("expected cumulative bB.HandlesModel to report true after canceled read")
	}

	// Step 3: Base removes X, A serves X, and B fails again.
	// Carry-forward MUST NOT consult cumulative B.HandlesModel!
	fake.write("status.json", status(baseOther))
	aHasModel.Store(true)
	bOnline.Store(false)
	lib.Refresh(context.Background())

	if lib.IsAmbiguousModelID("r9-cancel-x:4bit") || lib.IsMixedOwnerModelID("r9-cancel-x:4bit") {
		t.Fatalf("step 3: canceled B read must NOT poison A's model with ambiguity, got amb=%v mixed=%v",
			lib.IsAmbiguousModelID("r9-cancel-x:4bit"), lib.IsMixedOwnerModelID("r9-cancel-x:4bit"))
	}

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		Library:           lib,
		StandaloneBackend: bA,
		HostPlatform:      "darwin",
		HostArch:          "arm64",
	})
	recGet := httptest.NewRecorder()
	handler.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/hf-recommendations", nil))
	if recGet.Code != http.StatusOK {
		t.Fatalf("step 3: hf-recommendations status=%d body=%s", recGet.Code, recGet.Body.String())
	}
	var recEnv struct {
		OK   bool                        `json:"ok"`
		Data OMLXHFRecommendationsResult `json:"data"`
	}
	if err := json.Unmarshal(recGet.Body.Bytes(), &recEnv); err != nil {
		t.Fatal(err)
	}
	if len(recEnv.Data.Recommendations) != 1 || recEnv.Data.Recommendations[0].CatalogModelID != "r9-cancel-x:4bit" {
		t.Fatalf("step 3: expected catalog_model_id=r9-cancel-x:4bit cleanly eligible, got %+v", recEnv.Data.Recommendations)
	}

	fake.script("download", fakeScript{
		AvailableFiles: []string{"config.json"},
		Lines: []fakeLine{
			{Line: progressLine("r9-cancel-x:4bit", "download", 1, 1)},
			{Line: resultLine("r9-cancel-x:4bit")},
		},
	})
	recDL := httptest.NewRecorder()
	handler.ServeHTTP(recDL, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/download",
		strings.NewReader(`{"model_id":"r9-cancel-x:4bit","selected_files":["config.json"]}`),
	))
	if recDL.Code != http.StatusOK {
		t.Fatalf("step 3: expected download 200 OK for A's uniquely owned model, got %d %s", recDL.Code, recDL.Body.String())
	}
	destDir, _, err := ResolveSelectiveDownloadModelDir(lib.ModelsDir(), "r9-cancel-x:4bit", lib.catalogRowForModel("r9-cancel-x:4bit"))
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "step 3 download committed cleanly", func() bool {
		_, err := os.Stat(filepath.Join(destDir, "config.json"))
		return err == nil && lib.ActiveJobCount() == 0
	})
}

// TestOMLXWave2R10FilesPresentTrueWithMissingOrEmptyFilesFailsClosed verifies
// Codex R9 finding #1: when a non-dedicated idle peer Y (directory = weights
// root, primary = y.bin) reports files_present: true (or malformed non-boolean
// files_present) with files missing, null, or [], public sanitizeStorage still
// yields nil storage while rawModelClaimFromModelAndRawStorage marks
// IndeterminateInventory = true so X targeting shared fails closed at BOTH
// preflight (HTTP 400, 0 download calls) AND mid-copy fenced commit
// (DOWNLOAD_FAILED, Y's existing bytes in shared/config.json untouched).
func TestOMLXWave2R10FilesPresentTrueWithMissingOrEmptyFilesFailsClosed(t *testing.T) {
	runCase := func(t *testing.T, name string, buildPeerStorage func(modelsDir, primaryPath string) map[string]any) {
		t.Helper()
		t.Run(name, func(t *testing.T) {
			fake := newFakeTool(t)
			modelsDir := filepath.Join(fake.tool.BaseDirectory, "models")
			sharedDir := filepath.Join(modelsDir, "shared-r10")
			if err := os.MkdirAll(sharedDir, 0o700); err != nil {
				t.Fatal(err)
			}
			origConfig := []byte(`{"owner":"r10-peer-companion-original"}`)
			if err := os.WriteFile(filepath.Join(sharedDir, "config.json"), origConfig, 0o600); err != nil {
				t.Fatal(err)
			}
			yPrimary := filepath.Join(modelsDir, "y.bin")
			if err := os.WriteFile(yPrimary, []byte("peer-y-primary"), 0o600); err != nil {
				t.Fatal(err)
			}

			writeStatus := func(degradedPeer bool) {
				rowX := model("r10-target-x:4bit", "idle")
				rowX["engine"] = "omlx"
				xPrimary := filepath.Join(sharedDir, "config.json")
				rowX["storage"] = map[string]any{
					"dir":           sharedDir,
					"dedicated_dir": true,
					"primary_path":  xPrimary,
					"disk_bytes":    128,
					"files_present": true,
					"files": []map[string]any{
						{"path": xPrimary, "role": "other", "size_bytes": 128, "present": true},
					},
				}

				rowY := model("r10-peer-y:4bit", "idle")
				rowY["engine"] = "llama.cpp"
				if degradedPeer {
					rowY["storage"] = buildPeerStorage(modelsDir, yPrimary)
				} else {
					rowY["storage"] = map[string]any{
						"dir":           modelsDir,
						"dedicated_dir": false,
						"primary_path":  yPrimary,
						"disk_bytes":    128,
						"files_present": true,
						"files": []map[string]any{
							{"path": yPrimary, "role": "weights", "size_bytes": 128, "present": true},
						},
					}
				}
				st := status(rowX, rowY)
				st["host"].(map[string]any)["models_dir"] = modelsDir
				fake.write("status.json", st)
			}

			// Start with a valid disjoint peer Y so mid-copy fenced commit rejection is exercised first.
			writeStatus(false)
			lib := New(Options{
				Tool:              &fake.tool,
				Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1"},
				StateDirectory:    t.TempDir(),
				JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
				ProgressInterval:  20 * time.Millisecond,
				IdleSweepInterval: time.Hour,
			})
			t.Cleanup(lib.Close)
			lib.Refresh(context.Background())

			fake.script("download", fakeScript{
				AvailableFiles: []string{"config.json"},
				Lines: []fakeLine{
					{Line: progressLine("r10-target-x:4bit", "download", 1, 1)},
					{Line: resultLine("r10-target-x:4bit")},
				},
			})
			var hookFired atomic.Bool
			lib.mu.Lock()
			lib.testBeforeSelectiveCommitRename = func() {
				hookFired.Store(true)
				writeStatus(true)
				lib.Refresh(context.Background())
			}
			lib.mu.Unlock()

			handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
				Library:      lib,
				HostPlatform: "darwin",
				HostArch:     "arm64",
			})
			recStart := httptest.NewRecorder()
			handler.ServeHTTP(recStart, httptest.NewRequest(
				http.MethodPost,
				"/v1/local-models/omlx/download",
				strings.NewReader(`{"model_id":"r10-target-x:4bit","selected_files":["config.json"]}`),
			))
			if recStart.Code != http.StatusOK {
				t.Fatalf("mid-copy setup download expected 200 OK, got %d %s", recStart.Code, recStart.Body.String())
			}
			waitFor(t, "mid-copy files_present indeterminate inventory rejected", func() bool {
				return hookFired.Load() && lib.ActiveJobCount() == 0
			})
			lib.mu.Lock()
			lib.testBeforeSelectiveCommitRename = nil
			commitErr := lib.selectiveCommitErrors["r10-target-x:4bit"]
			lib.mu.Unlock()
			if commitErr == nil || commitErr.Code != "DOWNLOAD_FAILED" {
				t.Fatalf("expected DOWNLOAD_FAILED on mid-copy files_present indeterminate peer, got %+v", commitErr)
			}
			if peerRow := lib.catalogRowForModel("r10-peer-y:4bit"); peerRow == nil || peerRow.Storage != nil {
				t.Fatalf("expected sanitizeStorage to keep public peer storage nil, got %+v", peerRow)
			}
			if got, err := os.ReadFile(filepath.Join(sharedDir, "config.json")); err != nil || string(got) != string(origConfig) {
				t.Fatalf("shared-r10/config.json was modified on mid-copy commit: got=%q err=%v", string(got), err)
			}

			// Preflight against the exact same status.json must ALSO fail closed with HTTP 400 and 0 new download calls.
			beforeDownloadCalls := countFakeToolCallsContaining(fake.calls(), "download")
			recPre := httptest.NewRecorder()
			handler.ServeHTTP(recPre, httptest.NewRequest(
				http.MethodPost,
				"/v1/local-models/omlx/download",
				strings.NewReader(`{"model_id":"r10-target-x:4bit","selected_files":["config.json"]}`),
			))
			if recPre.Code != http.StatusBadRequest || !strings.Contains(recPre.Body.String(), "invalid_selected_files") {
				t.Fatalf("preflight expected 400 invalid_selected_files, got %d %s", recPre.Code, recPre.Body.String())
			}
			if afterDownloadCalls := countFakeToolCallsContaining(fake.calls(), "download"); afterDownloadCalls != beforeDownloadCalls {
				t.Fatalf("blocked preflight must not spawn any download call, grew %d -> %d", beforeDownloadCalls, afterDownloadCalls)
			}
			if got, err := os.ReadFile(filepath.Join(sharedDir, "config.json")); err != nil || string(got) != string(origConfig) {
				t.Fatalf("shared-r10/config.json was modified after preflight rejection: got=%q err=%v", string(got), err)
			}
		})
	}

	runCase(t, "files_null", func(modelsDir, primaryPath string) map[string]any {
		return map[string]any{
			"dir":           modelsDir,
			"dedicated_dir": false,
			"primary_path":  primaryPath,
			"disk_bytes":    0,
			"files_present": true,
			"files":         nil,
		}
	})

	runCase(t, "files_omitted", func(modelsDir, primaryPath string) map[string]any {
		return map[string]any{
			"dir":           modelsDir,
			"dedicated_dir": false,
			"primary_path":  primaryPath,
			"disk_bytes":    0,
			"files_present": true,
		}
	})

	runCase(t, "files_empty_array", func(modelsDir, primaryPath string) map[string]any {
		return map[string]any{
			"dir":           modelsDir,
			"dedicated_dir": false,
			"primary_path":  primaryPath,
			"disk_bytes":    0,
			"files_present": true,
			"files":         []map[string]any{},
		}
	})

	runCase(t, "files_present_malformed_non_bool", func(modelsDir, primaryPath string) map[string]any {
		return map[string]any{
			"dir":           modelsDir,
			"dedicated_dir": false,
			"primary_path":  primaryPath,
			"disk_bytes":    0,
			"files_present": "yes",
			"files":         []map[string]any{},
		}
	})
}

// TestOMLXWave2MountedV1RootPreservedPost2967 verifies that backends and
// telemetry clients mounted under a root path ending in "/v1" (such as
// "/custom/v1", per #2967) do not lose their mount suffix when calling Wave 2
// admin helpers or live conflict probes.
func TestOMLXWave2MountedV1RootPreservedPost2967(t *testing.T) {
	t.Parallel()

	var (
		mu    sync.Mutex
		paths []string
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		paths = append(paths, r.Method+" "+r.URL.Path)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/custom/v1/admin/api/hf/recommendations":
			_, _ = w.Write([]byte(`{"chip":"Apple M4","memory_gb":64,"recommendations":[{"id":"mlx-community/Qwen3-8B","name":"Qwen3 8B","quantization":"4bit"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/custom/v1/admin/api/models/qwen3-8b:4bit/moe-offload-fit":
			_, _ = w.Write([]byte(`{"model_id":"qwen3-8b:4bit","is_moe":true,"fits_in_memory":false,"ssd_offload_feasible":true,"expert_resident_ratio":0.6}`))
		case r.Method == http.MethodPost && r.URL.Path == "/custom/v1/admin/api/hot-cache/clear":
			_, _ = w.Write([]byte(`{"cleared":true,"freed_bytes":4096,"cleared_entries":2}`))
		case r.Method == http.MethodPost && r.URL.Path == "/custom/v1/admin/api/cache/probe":
			_, _ = w.Write([]byte(`{"model_id":"qwen3-8b:4bit","total_tokens":100,"hot_ram_tokens":60,"cold_ssd_tokens":20,"miss_tokens":20}`))
		case r.Method == http.MethodGet && r.URL.Path == "/custom/v1/admin/api/models/qwen3-8b:4bit/settings":
			_, _ = w.Write([]byte(`{"lora_adapter":"","moe_offload_enabled":false,"speculative_decoding":"off"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	ctx := context.Background()
	mountedRoot := srv.URL + "/custom/v1"
	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:          mountedRoot + "/v1",
		AllowAdminWrite:  true,
		TotalMemoryBytes: 64 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	recs, err := backend.FetchHFRecommendations(ctx)
	if err != nil || !recs.Supported || len(recs.Recommendations) != 1 {
		t.Fatalf("backend.FetchHFRecommendations = (%+v, %v), want supported 1 item", recs, err)
	}
	fit, err := backend.FetchMoEOffloadFit(ctx, "qwen3-8b:4bit")
	if err != nil || !fit.Supported || !fit.IsMoE {
		t.Fatalf("backend.FetchMoEOffloadFit = (%+v, %v), want supported MoE", fit, err)
	}
	cleared, err := backend.ClearHotCache(ctx)
	if err != nil || !cleared.Supported || !cleared.Cleared {
		t.Fatalf("backend.ClearHotCache = (%+v, %v), want supported cleared", cleared, err)
	}
	probe, err := backend.ProbeCache(ctx, OMLXCacheProbeRequest{ModelID: "qwen3-8b:4bit", Prompt: "hello"})
	if err != nil || !probe.Supported || probe.HotRAMTokens != 60 {
		t.Fatalf("backend.ProbeCache = (%+v, %v), want supported 60 hot tokens", probe, err)
	}
	live := backend.ProbeModelLiveConflicts(ctx, "qwen3-8b:4bit")
	if !live.Readable || live.ActiveLoRA != OMLXConflictStatusFalse || live.MoEOffload != OMLXConflictStatusFalse {
		t.Fatalf("backend.ProbeModelLiveConflicts = %+v, want readable false conflicts", live)
	}

	telemetry, err := NewOMLXTelemetryClient(OMLXTelemetryOptions{BaseURL: mountedRoot + "/v1"})
	if err != nil {
		t.Fatalf("NewOMLXTelemetryClient: %v", err)
	}
	tRecs, err := telemetry.FetchHFRecommendations(ctx)
	if err != nil || !tRecs.Supported {
		t.Fatalf("telemetry.FetchHFRecommendations = (%+v, %v), want supported", tRecs, err)
	}
	tFit, err := telemetry.FetchMoEOffloadFit(ctx, "qwen3-8b:4bit")
	if err != nil || !tFit.Supported {
		t.Fatalf("telemetry.FetchMoEOffloadFit = (%+v, %v), want supported", tFit, err)
	}
	tProbe, err := telemetry.ProbeCache(ctx, OMLXCacheProbeRequest{ModelID: "qwen3-8b:4bit", Prompt: "hello"})
	if err != nil || !tProbe.Supported {
		t.Fatalf("telemetry.ProbeCache = (%+v, %v), want supported", tProbe, err)
	}

	mu.Lock()
	defer mu.Unlock()
	for _, p := range paths {
		if !strings.Contains(p, "/custom/v1/admin/api/") {
			t.Fatalf("unexpected non-mounted request path %q (all: %v)", p, paths)
		}
	}
}
