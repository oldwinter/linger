package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/unifiedgateway"
)

func TestUnifiedGatewayAuxPinR7RoleRegressions(t *testing.T) {
	t.Parallel()

	t.Run("p2_2_chat_cold_load_takes_precedence_over_colliding_embedding_served_name", func(t *testing.T) {
		t.Parallel()

		var (
			mu         sync.Mutex
			loadPaths  []string
			chatLoaded bool
			embLoaded  bool
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.EscapedPath(), "/load"):
				_, _ = io.Copy(io.Discard, r.Body)
				mu.Lock()
				loadPaths = append(loadPaths, r.URL.EscapedPath())
				switch r.URL.EscapedPath() {
				case "/admin/api/models/" + url.PathEscape("team/alpha") + "/load":
					chatLoaded = true
				case "/admin/api/models/team--alpha/load":
					embLoaded = true
				}
				mu.Unlock()
				_, _ = io.WriteString(w, `{"status":"loaded"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				mu.Lock()
				cl, el := chatLoaded, embLoaded
				mu.Unlock()
				_, _ = fmt.Fprintf(w,
					`{"models":[{"id":"team/alpha","model_type":"llm","loaded":%t,"is_pinned":false,"max_model_len":32768,"estimated_size":5800000000},{"id":"team--alpha","model_type":"embedding","loaded":%t,"is_pinned":false,"estimated_size":3000000000}]}`,
					cl, el,
				)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		modelsDir := t.TempDir()
		backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
			BaseURL:               srv.URL,
			APIKey:                "sk-r7-p2-2",
			TotalMemoryBytes:      24 << 30,
			RuntimeDescriptorPath: filepath.Join(modelsDir, "omlx-runtime.json"),
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := localmodels.New(localmodels.Options{
			Backends:       []localmodels.LocalModelBackend{backend},
			StateDirectory: t.TempDir(),
		})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		lib.Refresh(ctx)
		adapter := &localModelsCatalogAdapter{
			library:        lib,
			omlxBackend:    func() *localmodels.OMLXBackend { return backend },
			localModelsDir: modelsDir,
		}

		models := adapter.ListModels(ctx)
		if len(models) != 2 || models[0].ID != "team--alpha" || models[1].ID != "omlx-aux--team--alpha" {
			t.Fatalf("ListModels() = %+v, want [team--alpha, omlx-aux--team--alpha]", models)
		}

		if err := adapter.EnsureLoaded(ctx, "team--alpha"); err != nil {
			t.Fatalf("EnsureLoaded(team--alpha): %v", err)
		}
		mu.Lock()
		gotPaths := slices.Clone(loadPaths)
		mu.Unlock()
		wantChatLoad := "/admin/api/models/" + url.PathEscape("team/alpha") + "/load"
		if !slices.Equal(gotPaths, []string{wantChatLoad}) {
			t.Fatalf("load POST paths = %v, want [%s]", gotPaths, wantChatLoad)
		}

		// Explicit auxiliary alias still cold-loads the embedding cleanly.
		if err := adapter.EnsureLoaded(ctx, "omlx-aux--team--alpha"); err != nil {
			t.Fatalf("EnsureLoaded(omlx-aux--team--alpha): %v", err)
		}
		mu.Lock()
		gotPaths = slices.Clone(loadPaths)
		mu.Unlock()
		if !slices.Equal(gotPaths, []string{wantChatLoad, "/admin/api/models/team--alpha/load"}) {
			t.Fatalf("load POST paths after embedding load = %v", gotPaths)
		}
	})

	t.Run("p2_4_standalone_gateway_unload_targets_embedding_and_preserves_leased_pinned_chat", func(t *testing.T) {
		t.Parallel()

		var (
			mu          sync.Mutex
			unloadPaths []string
			chatLoaded  = true
			embLoaded   = true
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.EscapedPath(), "/unload"):
				_, _ = io.Copy(io.Discard, r.Body)
				mu.Lock()
				unloadPaths = append(unloadPaths, r.URL.EscapedPath())
				switch r.URL.EscapedPath() {
				case "/admin/api/models/" + url.PathEscape("team/alpha") + "/unload":
					chatLoaded = false
				case "/admin/api/models/team--alpha/unload":
					embLoaded = false
				}
				mu.Unlock()
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				mu.Lock()
				cl, el := chatLoaded, embLoaded
				mu.Unlock()
				_, _ = fmt.Fprintf(w,
					`{"models":[{"id":"team/alpha","model_type":"llm","loaded":%t,"is_pinned":true,"max_model_len":32768,"actual_size":5800000000},{"id":"team--alpha","model_type":"embedding","loaded":%t,"is_pinned":false,"actual_size":3000000000}]}`,
					cl, el,
				)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		modelsDir := t.TempDir()
		backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
			BaseURL:               srv.URL,
			APIKey:                "sk-r7-p2-4",
			TotalMemoryBytes:      24 << 30,
			RuntimeDescriptorPath: filepath.Join(modelsDir, "omlx-runtime.json"),
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := localmodels.New(localmodels.Options{
			Backends:       []localmodels.LocalModelBackend{backend},
			StateDirectory: t.TempDir(),
		})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		snap := lib.Refresh(ctx)
		if len(snap.Models) != 1 {
			t.Fatalf("Refresh models = %+v, want 1 chat model", snap.Models)
		}
		_, relChat, err := lib.AcquireUseCheckedWithError(snap.Models[0].PiModel)
		if err != nil {
			t.Fatalf("AcquireUseCheckedWithError: %v", err)
		}
		defer relChat()

		standalone := &localModelsCatalogAdapter{
			omlxBackend:    func() *localmodels.OMLXBackend { return backend },
			localModelsDir: modelsDir,
		}
		if err := standalone.UnloadModel(ctx, "omlx-aux--team--alpha"); err != nil {
			t.Fatalf("standalone.UnloadModel(omlx-aux--team--alpha): %v", err)
		}
		mu.Lock()
		gotPaths := slices.Clone(unloadPaths)
		stillChatLoaded := chatLoaded
		mu.Unlock()
		wantEmbUnload := "/admin/api/models/team--alpha/unload"
		if !slices.Equal(gotPaths, []string{wantEmbUnload}) || !stillChatLoaded {
			t.Fatalf("standalone unload POST paths = %v chatLoaded = %v, want [%s] and chatLoaded=true",
				gotPaths, stillChatLoaded, wantEmbUnload)
		}
	})

	t.Run("p2_5_embedding_admission_uses_scoped_embedding_footprint_and_disk_metadata", func(t *testing.T) {
		t.Parallel()

		var (
			mu        sync.Mutex
			loadPaths []string
			embLoaded bool
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.EscapedPath(), "/load"):
				_, _ = io.Copy(io.Discard, r.Body)
				mu.Lock()
				loadPaths = append(loadPaths, r.URL.EscapedPath())
				if r.URL.EscapedPath() == "/admin/api/models/team--alpha/load" {
					embLoaded = true
				}
				mu.Unlock()
				_, _ = io.WriteString(w, `{"status":"loaded"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				mu.Lock()
				el := embLoaded
				mu.Unlock()
				_, _ = fmt.Fprintf(w,
					`{"models":[{"id":"team/alpha","model_type":"llm","loaded":true,"is_pinned":true,"max_model_len":32768,"actual_size":5800000000},{"id":"team--alpha","model_type":"embedding","loaded":%t,"is_pinned":false,"estimated_size":3000000000}]}`,
					el,
				)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		modelsDir := t.TempDir()
		// Create a 6 GB manifest under team/alpha on disk to prove disk fallback
		// also stays scoped to team--alpha rather than expanding "--" to "team/alpha".
		chatDiskDir := filepath.Join(modelsDir, "team", "alpha")
		embDiskDir := filepath.Join(modelsDir, "team--alpha")
		if err := os.MkdirAll(chatDiskDir, 0o755); err != nil {
			t.Fatalf("MkdirAll chatDiskDir: %v", err)
		}
		if err := os.MkdirAll(embDiskDir, 0o755); err != nil {
			t.Fatalf("MkdirAll embDiskDir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(chatDiskDir, ".complete.json"), []byte(`{"bytes_total":6000000000}`), 0o600); err != nil {
			t.Fatalf("WriteFile chat manifest: %v", err)
		}
		if err := os.WriteFile(filepath.Join(embDiskDir, ".complete.json"), []byte(`{"bytes_total":3000000000}`), 0o600); err != nil {
			t.Fatalf("WriteFile emb manifest: %v", err)
		}

		backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
			BaseURL:               srv.URL,
			APIKey:                "sk-r7-p2-5",
			ModelDir:              modelsDir,
			TotalMemoryBytes:      24 << 30,
			RuntimeDescriptorPath: filepath.Join(modelsDir, "omlx-runtime.json"),
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := localmodels.New(localmodels.Options{
			Backends:       []localmodels.LocalModelBackend{backend},
			StateDirectory: t.TempDir(),
		})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		lib.Refresh(ctx)

		ctrl := multimodal.NewOMLXLLMController(backend, nil)
		arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
			HostTotalMemoryBytes: 24 << 30,
			SafeBudgetBytes:      14_000_000_000,
			LLM:                  ctrl,
		})
		t.Cleanup(arbiter.Close)
		lib.SetMemoryArbiter(arbiter)

		localMedia, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
			Arbiter:        arbiter,
			StateDirectory: t.TempDir(),
		})
		if err != nil {
			t.Fatalf("NewLocalMediaService: %v", err)
		}
		t.Cleanup(func() { _ = localMedia.Close(context.Background()) })

		imgLease, err := arbiter.Acquire(ctx, multimodal.LeaseRequest{
			Modality:           multimodal.ModalityImage,
			ModelID:            "flux-schnell-test",
			EstimatedPeakBytes: 4_000_000_000,
		})
		if err != nil {
			t.Fatalf("Acquire image lease: %v", err)
		}
		defer imgLease.Release()

		directGrant, err := arbiter.AdmitModelLoad(ctx, localmodels.MemoryAdmissionRequest{
			ModelID:        "omlx-aux--team--alpha",
			EstimatedBytes: 3_000_000_000,
			Pinned:         false,
		})
		if err != nil {
			t.Fatalf("direct AdmitModelLoad(3GB) failed: %v", err)
		}
		directGrant.Release()

		adapter := &localModelsCatalogAdapter{
			library:        lib,
			omlxBackend:    func() *localmodels.OMLXBackend { return backend },
			localMedia:     localMedia,
			localModelsDir: modelsDir,
		}
		if err := adapter.EnsureLoaded(ctx, "omlx-aux--team--alpha"); err != nil {
			t.Fatalf("adapter.EnsureLoaded(omlx-aux--team--alpha) failed: %v", err)
		}
		mu.Lock()
		gotPaths := slices.Clone(loadPaths)
		mu.Unlock()
		if !slices.Equal(gotPaths, []string{"/admin/api/models/team--alpha/load"}) {
			t.Fatalf("load POST paths = %v, want [/admin/api/models/team--alpha/load]", gotPaths)
		}
	})

	t.Run("p2_6_double_prefix_never_authorizes_unpinned_literal_embedding_under_exclusive_lease", func(t *testing.T) {
		t.Parallel()

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				_, _ = io.WriteString(w, `{"models":[`+
					`{"id":"alpha","model_type":"embedding","loaded":true,"is_pinned":true,"actual_size":500000000},`+
					`{"id":"omlx-embed:alpha","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":3000000000}`+
					`]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		modelsDir := t.TempDir()
		backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
			BaseURL:               srv.URL,
			APIKey:                "sk-r7-p2-6",
			TotalMemoryBytes:      24 << 30,
			RuntimeDescriptorPath: filepath.Join(modelsDir, "omlx-runtime.json"),
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := localmodels.New(localmodels.Options{
			Backends:       []localmodels.LocalModelBackend{backend},
			StateDirectory: t.TempDir(),
		})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		lib.Refresh(ctx)

		arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
			HostTotalMemoryBytes: 24 << 30,
			SafeBudgetBytes:      14_000_000_000,
		})
		t.Cleanup(arbiter.Close)
		lib.SetMemoryArbiter(arbiter)

		localMedia, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
			Arbiter:        arbiter,
			StateDirectory: t.TempDir(),
		})
		if err != nil {
			t.Fatalf("NewLocalMediaService: %v", err)
		}
		t.Cleanup(func() { _ = localMedia.Close(context.Background()) })

		exLease, err := arbiter.AcquireExclusive(ctx, multimodal.LeaseRequest{
			Modality:           multimodal.ModalityVideo,
			ModelID:            multimodal.PresetWan21T2V13BID,
			EstimatedPeakBytes: 9_000_000_000,
		})
		if err != nil {
			t.Fatalf("AcquireExclusive: %v", err)
		}
		defer exLease.Release()

		if _, rel, leaseErr := lib.AcquireUseCheckedWithError("omlx-embed:omlx-embed:alpha"); leaseErr == nil {
			rel()
			t.Fatal("lib.AcquireUseCheckedWithError(omlx-embed:omlx-embed:alpha) succeeded for unpinned literal embedding under exclusive lease")
		} else if code, _, ok := localmodels.IsMemoryArbiterError(leaseErr); !ok || code != localmodels.CodeMemoryArbiterExclusiveLeaseActive {
			t.Fatalf("lib.AcquireUseCheckedWithError err = %v, want %s", leaseErr, localmodels.CodeMemoryArbiterExclusiveLeaseActive)
		}

		adapter := &localModelsCatalogAdapter{
			library:        lib,
			omlxBackend:    func() *localmodels.OMLXBackend { return backend },
			localMedia:     localMedia,
			localModelsDir: modelsDir,
		}
		if rel, leaseErr := adapter.AcquireLeaseWithError("omlx-embed:omlx-embed:alpha"); leaseErr == nil {
			rel()
			t.Fatal("adapter.AcquireLeaseWithError(omlx-embed:omlx-embed:alpha) succeeded for unpinned literal embedding under exclusive lease")
		}

		// Positive control: single-prefixed pinned "alpha" still executes cleanly.
		relPinned, err := adapter.AcquireLeaseWithError("omlx-embed:alpha")
		if err != nil {
			t.Fatalf("adapter.AcquireLeaseWithError(omlx-embed:alpha) for pinned alpha failed: %v", err)
		}
		relPinned()
	})

	t.Run("p3_1_gateway_embedding_lease_never_blocks_unrelated_chat_eviction", func(t *testing.T) {
		t.Parallel()

		var (
			mu          sync.Mutex
			unloadPaths []string
			chatLoaded  = true
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodPut:
				_, _ = io.Copy(io.Discard, r.Body)
				w.WriteHeader(http.StatusNoContent)
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.EscapedPath(), "/unload"):
				_, _ = io.Copy(io.Discard, r.Body)
				mu.Lock()
				unloadPaths = append(unloadPaths, r.URL.EscapedPath())
				if r.URL.EscapedPath() == "/admin/api/models/"+url.PathEscape("team/alpha")+"/unload" {
					chatLoaded = false
				}
				mu.Unlock()
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				mu.Lock()
				cl := chatLoaded
				mu.Unlock()
				_, _ = fmt.Fprintf(w,
					`{"models":[{"id":"team/alpha","model_type":"llm","loaded":%t,"is_pinned":false,"max_model_len":32768,"actual_size":5800000000},{"id":"team--alpha","model_type":"embedding","loaded":true,"is_pinned":true,"actual_size":500000000}]}`,
					cl,
				)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		modelsDir := t.TempDir()
		backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
			BaseURL:               srv.URL,
			APIKey:                "sk-r7-p3-1",
			TotalMemoryBytes:      24 << 30,
			RuntimeDescriptorPath: filepath.Join(modelsDir, "omlx-runtime.json"),
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := localmodels.New(localmodels.Options{
			Backends:       []localmodels.LocalModelBackend{backend},
			StateDirectory: t.TempDir(),
		})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		lib.Refresh(ctx)

		arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
			HostTotalMemoryBytes: 24 << 30,
			SafeBudgetBytes:      14_000_000_000,
		})
		t.Cleanup(arbiter.Close)
		lib.SetMemoryArbiter(arbiter)

		localMedia, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
			Arbiter:        arbiter,
			StateDirectory: t.TempDir(),
		})
		if err != nil {
			t.Fatalf("NewLocalMediaService: %v", err)
		}
		t.Cleanup(func() { _ = localMedia.Close(context.Background()) })

		adapter := &localModelsCatalogAdapter{
			library:        lib,
			omlxBackend:    func() *localmodels.OMLXBackend { return backend },
			localMedia:     localMedia,
			localModelsDir: modelsDir,
		}

		relEmb, err := adapter.AcquireLeaseWithError("omlx-embed:omlx-aux--team--alpha")
		if err != nil {
			t.Fatalf("adapter.AcquireLeaseWithError(omlx-embed:omlx-aux--team--alpha): %v", err)
		}
		defer relEmb()

		if arbiter.HasActiveModelUseLease("team--alpha") {
			t.Fatal("arbiter.HasActiveModelUseLease(team--alpha) = true while only embedding lease is held")
		}
		if !lib.CanUnloadIdle("team--alpha") {
			t.Fatal("CanUnloadIdle(team--alpha) = false while only colliding embedding lease is held, want true")
		}

		// Embedding itself remains protected against explicit unload.
		var gErr *unifiedgateway.GatewayError
		if uErr := adapter.UnloadModel(ctx, "omlx-aux--team--alpha"); !errors.As(uErr, &gErr) || gErr.Code != localmodels.CodeModelBusy {
			t.Fatalf("adapter.UnloadModel(omlx-aux--team--alpha) = %v, want %s", uErr, localmodels.CodeModelBusy)
		}

		// Unrelated unpinned chat evicts cleanly while embedding lease stays held.
		rep := lib.UnloadIdleModels(ctx, "team--alpha")
		if rep.Confirmed != 1 || rep.Failed != 0 {
			t.Fatalf("UnloadIdleModels(team--alpha) = %+v, want Confirmed=1 Failed=0", rep)
		}
		mu.Lock()
		gotPaths := slices.Clone(unloadPaths)
		mu.Unlock()
		wantChatUnload := "/admin/api/models/" + url.PathEscape("team/alpha") + "/unload"
		if !slices.Equal(gotPaths, []string{wantChatUnload}) {
			t.Fatalf("unload POST paths = %v, want [%s]", gotPaths, wantChatUnload)
		}
	})
}
