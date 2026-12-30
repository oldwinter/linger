package localmodels

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestOMLXAuxPinR7RoleCollisionUnloadLeaseAndPrefixRegressions(t *testing.T) {
	t.Parallel()

	t.Run("p2_1a_prefixed_and_raw_unload_both_refuse_leased_embedding_without_post", func(t *testing.T) {
		t.Parallel()

		var (
			mu          sync.Mutex
			unloadPaths []string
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
				mu.Unlock()
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				_, _ = io.WriteString(w, `{"models":[{"id":"alpha","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":3000000000}]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		backend, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, APIKey: "sk-r7-p2-1a", TotalMemoryBytes: 24 << 30})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{Backends: []LocalModelBackend{backend}, StateDirectory: t.TempDir()})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		lib.Refresh(ctx)
		rel, err := lib.AcquireAuxiliaryUseCheckedWithError("omlx-embed:alpha")
		if err != nil {
			t.Fatalf("AcquireAuxiliaryUseCheckedWithError: %v", err)
		}
		defer rel()

		deadline := time.Now().Add(5 * time.Second)
		for _, unloadID := range []string{"alpha", "omlx-embed:alpha"} {
			refusal, answered := lib.Act(ctx, Action{Name: ActionUnload, Model: unloadID}, deadline)
			if !answered || refusal == nil || refusal.Code != CodeModelBusy {
				t.Fatalf("Act(ActionUnload, %q) = (%+v, %v), want (%s, true)", unloadID, refusal, answered, CodeModelBusy)
			}
		}
		mu.Lock()
		gotPaths := slices.Clone(unloadPaths)
		mu.Unlock()
		if len(gotPaths) != 0 {
			t.Fatalf("unload POSTs issued while leased = %v, want none", gotPaths)
		}
	})

	t.Run("p2_1b_ambiguous_wire_unload_never_targets_leased_disambiguated_embedding", func(t *testing.T) {
		t.Parallel()

		var (
			mu          sync.Mutex
			unloadPaths []string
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
				mu.Unlock()
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				_, _ = io.WriteString(w, `{"models":[`+
					`{"id":"team/alpha","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":3000000000},`+
					`{"id":"team--alpha","model_type":"reranker","loaded":true,"is_pinned":false,"actual_size":2500000000}`+
					`]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		backend, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, APIKey: "sk-r7-p2-1b", TotalMemoryBytes: 24 << 30})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{Backends: []LocalModelBackend{backend}, StateDirectory: t.TempDir()})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		lib.Refresh(ctx)
		embs := backend.EmbeddingModels()
		if len(embs) != 1 || embs[0].ID != "omlx-aux--team--alpha" {
			t.Fatalf("EmbeddingModels() = %+v, want [omlx-aux--team--alpha]", embs)
		}
		rel, err := lib.AcquireAuxiliaryUseCheckedWithError(embs[0].ID)
		if err != nil {
			t.Fatalf("AcquireAuxiliaryUseCheckedWithError(%q): %v", embs[0].ID, err)
		}
		defer rel()

		deadline := time.Now().Add(5 * time.Second)
		refusal, answered := lib.Act(ctx, Action{Name: ActionUnload, Model: "team--alpha"}, deadline)
		if !answered || refusal == nil {
			t.Fatalf("Act(ActionUnload, ambiguous team--alpha) = (%+v, %v), want refusal", refusal, answered)
		}
		for _, leasedForm := range []string{embs[0].ID, "omlx-embed:" + embs[0].ID, "team/alpha", "omlx-embed:team/alpha"} {
			ref2, ans2 := lib.Act(ctx, Action{Name: ActionUnload, Model: leasedForm}, deadline)
			if !ans2 || ref2 == nil || ref2.Code != CodeModelBusy {
				t.Fatalf("Act(ActionUnload, %q) = (%+v, %v), want (%s, true)", leasedForm, ref2, ans2, CodeModelBusy)
			}
		}
		mu.Lock()
		gotPaths := slices.Clone(unloadPaths)
		mu.Unlock()
		if len(gotPaths) != 0 {
			t.Fatalf("unload POSTs issued = %v, want none", gotPaths)
		}
	})

	t.Run("p2_1b_two_colliding_embeddings_reject_ambiguous_alias_and_isolate_published_ids", func(t *testing.T) {
		t.Parallel()

		var (
			mu          sync.Mutex
			unloadPaths []string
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
				mu.Unlock()
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				_, _ = io.WriteString(w, `{"models":[`+
					`{"id":"team/alpha","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":3000000000},`+
					`{"id":"team--alpha","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":3000000000}`+
					`]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		backend, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, APIKey: "sk-r7-p2-1b2", TotalMemoryBytes: 24 << 30})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{Backends: []LocalModelBackend{backend}, StateDirectory: t.TempDir()})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		lib.Refresh(ctx)
		embs := backend.EmbeddingModels()
		if len(embs) != 2 {
			t.Fatalf("EmbeddingModels() = %+v, want 2 disambiguated entries", embs)
		}
		relFirst, err := lib.AcquireAuxiliaryUseCheckedWithError(embs[0].ID)
		if err != nil {
			t.Fatalf("AcquireAuxiliaryUseCheckedWithError(%q): %v", embs[0].ID, err)
		}
		defer relFirst()

		deadline := time.Now().Add(5 * time.Second)
		if ref, ans := lib.Act(ctx, Action{Name: ActionUnload, Model: "team--alpha"}, deadline); !ans || ref == nil {
			t.Fatalf("Act(ActionUnload, ambiguous team--alpha) = (%+v, %v), want refusal", ref, ans)
		}
		if ref, ans := lib.Act(ctx, Action{Name: ActionUnload, Model: embs[1].ID}, deadline); !ans || ref != nil {
			t.Fatalf("Act(ActionUnload, second=%q) = (%+v, %v), want (nil, true)", embs[1].ID, ref, ans)
		}
		mu.Lock()
		gotPaths := slices.Clone(unloadPaths)
		mu.Unlock()
		wantPath := "/admin/api/models/team--alpha/unload"
		if !slices.Equal(gotPaths, []string{wantPath}) {
			t.Fatalf("unload POSTs = %v, want [%s]", gotPaths, wantPath)
		}
	})

	t.Run("p2_1c_literal_omlx_embed_published_id_unloads_literal_second_model_not_leased_first", func(t *testing.T) {
		t.Parallel()

		var (
			mu          sync.Mutex
			unloadPaths []string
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
				mu.Unlock()
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				_, _ = io.WriteString(w, `{"models":[`+
					`{"id":"alpha","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":3000000000},`+
					`{"id":"omlx-embed:alpha","model_type":"embedding","loaded":true,"is_pinned":false,"actual_size":3000000000}`+
					`]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		backend, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, APIKey: "sk-r7-p2-1c", TotalMemoryBytes: 24 << 30})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{Backends: []LocalModelBackend{backend}, StateDirectory: t.TempDir()})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		ctx := context.Background()
		lib.Refresh(ctx)
		_, relFirst, err := lib.AcquireUseCheckedWithError("omlx-embed:alpha")
		if err != nil {
			t.Fatalf("AcquireUseCheckedWithError(omlx-embed:alpha): %v", err)
		}
		defer relFirst()

		deadline := time.Now().Add(5 * time.Second)
		if ref, ans := lib.Act(ctx, Action{Name: ActionUnload, Model: "alpha"}, deadline); !ans || ref == nil || ref.Code != CodeModelBusy {
			t.Fatalf("Act(ActionUnload, alpha) = (%+v, %v), want (%s, true)", ref, ans, CodeModelBusy)
		}
		refusal, answered := lib.Act(ctx, Action{Name: ActionUnload, Model: "omlx-embed:alpha"}, deadline)
		if !answered || refusal != nil {
			t.Fatalf("Act(ActionUnload, literal omlx-embed:alpha) = (%+v, %v), want (nil, true)", refusal, answered)
		}
		mu.Lock()
		gotPaths := slices.Clone(unloadPaths)
		mu.Unlock()
		wantPath := "/admin/api/models/" + url.PathEscape("omlx-embed:alpha") + "/unload"
		if !slices.Equal(gotPaths, []string{wantPath}) {
			t.Fatalf("unload POSTs = %v, want [%s]", gotPaths, wantPath)
		}
	})

	t.Run("p2_6_single_boundary_selector_never_strips_prefix_twice", func(t *testing.T) {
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

		backend, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, APIKey: "sk-r7-p2-6-local", TotalMemoryBytes: 24 << 30})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{Backends: []LocalModelBackend{backend}, StateDirectory: t.TempDir()})
		t.Cleanup(func() {
			lib.Close()
			_ = backend.Close(context.Background())
		})

		lib.Refresh(context.Background())
		arb := newFakeArbiterGuard()
		arb.setExclusive(true)
		lib.SetMemoryArbiter(arb)

		// Single-prefixed "omlx-embed:alpha" selects pinned "alpha" and succeeds.
		_, relPinned, err := lib.AcquireUseCheckedWithError("omlx-embed:alpha")
		if err != nil {
			t.Fatalf("AcquireUseCheckedWithError(omlx-embed:alpha) for pinned alpha failed: %v", err)
		}
		relPinned()

		// Double-prefixed "omlx-embed:omlx-embed:alpha" selects literal unpinned
		// "omlx-embed:alpha" and MUST refuse under active exclusive lease.
		if _, rel, err := lib.AcquireUseCheckedWithError("omlx-embed:omlx-embed:alpha"); err == nil {
			rel()
			t.Fatal("AcquireUseCheckedWithError(omlx-embed:omlx-embed:alpha) succeeded under exclusive lease")
		}
		if rel, err := lib.AcquireAuxiliaryUseCheckedWithError("omlx-embed:omlx-embed:alpha"); err == nil {
			rel()
			t.Fatal("AcquireAuxiliaryUseCheckedWithError(omlx-embed:omlx-embed:alpha) succeeded under exclusive lease")
		}
	})

	t.Run("p3_2_auxiliary_pending_and_binding_visibility_http200_and_http202", func(t *testing.T) {
		t.Parallel()

		loadEntered := make(chan struct{})
		releaseLoad := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodPost && r.URL.EscapedPath() == "/admin/api/models/alpha/load":
				_, _ = io.Copy(io.Discard, r.Body)
				close(loadEntered)
				<-releaseLoad
				_, _ = io.WriteString(w, `{"status":"loaded"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				_, _ = io.WriteString(w, `{"models":[{"id":"alpha","model_type":"embedding","loaded":false,"is_pinned":false,"estimated_size":3000000000}]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		backend, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, APIKey: "sk-r7-p3-2", TotalMemoryBytes: 24 << 30})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		ctx := context.Background()
		if _, _, err := backend.Snapshot(ctx, time.Now()); err != nil {
			t.Fatalf("Snapshot: %v", err)
		}

		errCh := make(chan error, 1)
		go func() {
			errCh <- backend.LoadAuxiliaryModel(ctx, "alpha")
		}()

		select {
		case <-loadEntered:
		case <-time.After(5 * time.Second):
			close(releaseLoad)
			t.Fatal("timed out waiting for embedding load POST")
		}

		pendingDuring := backend.PendingAsyncLoad("alpha")
		_, _, bindingDuring := backend.AsyncLoadBinding("alpha")
		close(releaseLoad)
		if err := <-errCh; err != nil {
			t.Fatalf("LoadAuxiliaryModel(alpha): %v", err)
		}
		pendingAfter := backend.PendingAsyncLoad("alpha")
		_, _, bindingAfter := backend.AsyncLoadBinding("alpha")

		if !pendingDuring || !bindingDuring || pendingAfter || !bindingAfter {
			t.Fatalf("auxiliary load visibility: pendingDuring=%v bindingDuring=%v pendingAfter=%v bindingAfter=%v, want true/true/false/true",
				pendingDuring, bindingDuring, pendingAfter, bindingAfter)
		}
	})
}

func TestOMLXAuxPinR7AsyncJoinRoleKeyIsolation(t *testing.T) {
	t.Parallel()

	t.Run("p2_3_chat_id_omlx_aux_op_prefix_never_joins_embedding_load", func(t *testing.T) {
		t.Parallel()

		chatEntered := make(chan struct{})
		releaseChat := make(chan struct{})
		embEntered := make(chan struct{})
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
				path := r.URL.EscapedPath()
				mu.Lock()
				loadPaths = append(loadPaths, path)
				mu.Unlock()
				switch path {
				case "/admin/api/models/" + url.PathEscape("omlx-aux-op:alpha") + "/load":
					close(chatEntered)
					<-releaseChat
					mu.Lock()
					chatLoaded = true
					mu.Unlock()
				case "/admin/api/models/alpha/load":
					mu.Lock()
					embLoaded = true
					mu.Unlock()
					close(embEntered)
				}
				_, _ = io.WriteString(w, `{"status":"loaded"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				mu.Lock()
				cl, el := chatLoaded, embLoaded
				mu.Unlock()
				_, _ = fmt.Fprintf(w,
					`{"models":[{"id":"omlx-aux-op:alpha","model_type":"llm","loaded":%t,"is_pinned":false,"max_model_len":32768,"estimated_size":5800000000},{"id":"alpha","model_type":"embedding","loaded":%t,"is_pinned":false,"estimated_size":3000000000}]}`,
					cl, el,
				)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		backend, err := NewOMLXBackend(OMLXConfig{BaseURL: srv.URL, APIKey: "sk-r7-p2-3", TotalMemoryBytes: 24 << 30})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		ctx := context.Background()
		if _, _, err := backend.Snapshot(ctx, time.Now()); err != nil {
			t.Fatalf("Snapshot: %v", err)
		}

		chatErrCh := make(chan error, 1)
		go func() {
			chatErrCh <- backend.LoadModel(ctx, "omlx-aux-op:alpha")
		}()

		select {
		case <-chatEntered:
		case <-time.After(5 * time.Second):
			close(releaseChat)
			t.Fatal("timed out waiting for chat load POST")
		}

		if backend.PendingAsyncLoad("alpha") {
			close(releaseChat)
			t.Fatal("PendingAsyncLoad(alpha) = true while only chat omlx-aux-op:alpha is loading")
		}

		embErrCh := make(chan error, 1)
		go func() {
			embErrCh <- backend.LoadAuxiliaryModel(ctx, "alpha")
		}()

		// Embedding load MUST dispatch its own POST even while chat POST is still blocked!
		select {
		case <-embEntered:
		case <-time.After(5 * time.Second):
			close(releaseChat)
			t.Fatal("LoadAuxiliaryModel(alpha) did not dispatch independent POST while chat omlx-aux-op:alpha was in flight")
		}
		close(releaseChat)

		if err := <-chatErrCh; err != nil {
			t.Fatalf("LoadModel(omlx-aux-op:alpha): %v", err)
		}
		if err := <-embErrCh; err != nil {
			t.Fatalf("LoadAuxiliaryModel(alpha): %v", err)
		}

		mu.Lock()
		gotPaths := slices.Clone(loadPaths)
		mu.Unlock()
		wantChat := "/admin/api/models/" + url.PathEscape("omlx-aux-op:alpha") + "/load"
		wantEmb := "/admin/api/models/alpha/load"
		if !slices.Contains(gotPaths, wantChat) || !slices.Contains(gotPaths, wantEmb) || len(gotPaths) != 2 {
			t.Fatalf("load POST paths = %v, want both %q and %q", gotPaths, wantChat, wantEmb)
		}
	})

	t.Run("p2_3_unconfirmed_async_timeout_for_chat_omlx_aux_op_never_blocks_auxiliary_alpha", func(t *testing.T) {
		t.Parallel()

		var (
			mu        sync.Mutex
			loadPaths []string
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.EscapedPath(), "/load"):
				_, _ = io.Copy(io.Discard, r.Body)
				path := r.URL.EscapedPath()
				mu.Lock()
				loadPaths = append(loadPaths, path)
				mu.Unlock()
				if path == "/admin/api/models/"+url.PathEscape("omlx-aux-op:alpha")+"/load" {
					w.WriteHeader(http.StatusAccepted)
					_, _ = io.WriteString(w, `{"status":"loading"}`)
					return
				}
				_, _ = io.WriteString(w, `{"status":"loaded"}`)
			case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
				_, _ = io.WriteString(w, `{"models":[`+
					`{"id":"omlx-aux-op:alpha","model_type":"llm","loaded":false,"is_loading":true,"is_pinned":false,"max_model_len":32768,"estimated_size":5800000000},`+
					`{"id":"alpha","model_type":"embedding","loaded":false,"is_pinned":false,"estimated_size":3000000000}`+
					`]}`)
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(srv.Close)

		backend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srv.URL,
			APIKey:           "sk-r7-p2-3-timeout",
			TotalMemoryBytes: 24 << 30,
			AsyncLoadTimeout: 40 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		backend.loadPollInterval = 10 * time.Millisecond
		t.Cleanup(func() { _ = backend.Close(context.Background()) })

		ctx := context.Background()
		if _, _, err := backend.Snapshot(ctx, time.Now()); err != nil {
			t.Fatalf("Snapshot: %v", err)
		}

		if err := backend.LoadModel(ctx, "omlx-aux-op:alpha"); !errors.Is(err, ErrOMLXAsyncLoadTimeout) {
			t.Fatalf("LoadModel(omlx-aux-op:alpha) err = %v, want ErrOMLXAsyncLoadTimeout", err)
		}
		if err := backend.LoadAuxiliaryModel(ctx, "alpha"); err != nil {
			t.Fatalf("LoadAuxiliaryModel(alpha) blocked by unrelated chat unconfirmed timeout: %v", err)
		}
	})
}
