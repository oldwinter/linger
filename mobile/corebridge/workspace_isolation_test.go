package corebridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/helpers"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func workspaceCore(t *testing.T, rt *Runtime) CoreScopeDTO {
	t.Helper()
	raw, err := rt.Snapshot([]byte(`{"scopes":["core"]}`))
	var result struct {
		Data struct {
			Core CoreScopeDTO `json:"core"`
		} `json:"data"`
	}
	if err != nil || json.Unmarshal(raw, &result) != nil {
		t.Fatalf("read core snapshot: %v", err)
	}
	return result.Data.Core
}

func TestWorkspaceBridgeIsolation(t *testing.T) {
	t.Parallel()
	for _, platform := range []string{"android", "ios"} {
		t.Run(platform, func(t *testing.T) {
			t.Parallel()
			dir := t.TempDir()
			ctx := t.Context()
			srv, err := testutil.NewFakeServer(false)
			if err != nil {
				t.Fatal(err)
			}
			defer srv.Close()
			srv.SeedAllFixtures()
			var owner atomic.Value
			owner.Store("first")
			var fetches atomic.Int32
			srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
				account := owner.Load().(string)
				switch r.URL.Path {
				case "/v0/me":
					if account == "" {
						w.WriteHeader(http.StatusServiceUnavailable)
						return true
					}
					_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: account}})
				case "/asset":
					fetches.Add(1)
					w.Header().Set("Content-Type", "image/png")
					_, _ = w.Write([]byte(account))
				default:
					return false
				}
				return true
			})
			host := newFakeHostBridge()
			start := func(auto bool) *Runtime {
				cfg, _ := json.Marshal(StartConfig{Platform: platform, DataDir: dir, AutoConnect: auto})
				rt, err := Start(cfg, host)
				if err != nil {
					t.Fatal(err)
				}
				return rt
			}
			rt := start(false)
			defer func() { _ = rt.Stop() }()
			pair := func() {
				t.Helper()
				if _, err := rt.store.PairWithPIN(ctx, srv.URL, srv.PairPIN, "", true); err != nil {
					t.Fatal(err)
				}
				// Pair returns after a bounded wait. Slow SQLite builds can
				// legitimately complete the initial hydration asynchronously.
				if account := owner.Load().(string); account != "" {
					deadline := time.Now().Add(5 * time.Second)
					for {
						v := rt.store.OutboxSession()
						if v.Verified && v.Cache != nil {
							break
						}
						if time.Now().After(deadline) {
							t.Fatal("verified cache unavailable after pairing")
						}
						time.Sleep(5 * time.Millisecond)
					}
				}
			}
			asset := func(expected string, cached bool) string {
				t.Helper()
				data := dispatchWorkTestAction[MediaFetchResult](t, rt, "media.fetch", map[string]string{"url": "/asset"})
				body, err := os.ReadFile(data.Path)
				if err != nil || string(body) != expected || data.Cached != cached {
					t.Fatalf("wrong media owner or cache hit: %v", err)
				}
				return data.Path
			}
			search := func(n int) {
				t.Helper()
				got := dispatchWorkTestAction[SearchResultsDTO](t, rt, "search.query", map[string]string{"query": "kumquat"})
				if len(got.Results) != n {
					t.Fatalf("got %d search hits, want %d", len(got.Results), n)
				}
			}
			legacy := filepath.Join(dir, "cache", srv.HostID+".sqlite")
			old, err := cache.Open(ctx, legacy)
			if err != nil {
				t.Fatal(err)
			}
			if err := old.UpsertMessages(ctx, []api.Message{{ID: "old", RoomID: "room", RawMessage: "kumquat"}}); err != nil {
				t.Fatal(err)
			}
			if err := old.Close(); err != nil {
				t.Fatal(err)
			}
			prior, err := os.ReadFile(legacy)
			if err != nil {
				t.Fatal(err)
			}
			pair()
			first := workspaceCore(t, rt)
			if first.WorkspaceScope == "" || !first.WorkspaceVerified || first.WorkspaceGeneration == 0 {
				t.Fatal("missing verified bridge scope")
			}
			file := asset("first", false)
			rt.store.SetOnline(false)
			search(0)
			cs := rt.store.Cache()
			if err := cs.UpsertMessages(ctx, []api.Message{{ID: "new", RoomID: "room", RawMessage: "kumquat"}}); err != nil {
				t.Fatal(err)
			}
			rt.store.SetDraft("room", "unsent")
			if _, err := rt.store.QueueQuickAsk(ctx, "first ask", api.QuickAskSourceMobile); err != nil {
				t.Fatal(err)
			}
			note := dispatchWorkTestAction[WorkPocketSaveResultDTO](t, rt, "work.pocket.save", map[string]string{"text": "first note"})
			if !note.QueuedOffline {
				t.Fatal("offline note was not queued")
			}
			original, err := cs.ListOutbox(ctx)
			if err != nil || len(original) != 2 {
				t.Fatal("missing offline queue")
			}
			search(1)
			rt.store.SetBiometricLocked(true)
			locked := workspaceCore(t, rt)
			if locked.WorkspaceVerified || locked.WorkspaceScope != "" || locked.Identity != nil || rt.store.GetDraft("room") != "" || rt.store.Cache() != nil {
				t.Fatal("locked state exposed workspace")
			}
			if _, err := cs.ListOutbox(ctx); !errors.Is(err, context.Canceled) {
				t.Fatal("locked handle was readable")
			}
			if err := cs.AckOutbox(ctx, original[0].ID); !errors.Is(err, context.Canceled) {
				t.Fatal("locked handle acknowledged an item")
			}
			rt.store.SetBiometricLocked(false)
			if rt.store.GetDraft("room") != "unsent" {
				t.Fatal("lock lost draft")
			}
			previous := rt.store.OutboxSession()
			owner.Store("")
			pair()
			unknown := workspaceCore(t, rt)
			if unknown.WorkspaceVerified || unknown.WorkspaceScope != "" || unknown.Identity != nil || rt.store.Cache() != nil {
				t.Fatal("pairing reused a historical profile")
			}
			search(0)
			if _, _, err := dispatchCompanionAction(t, rt, "media.fetch", map[string]string{"url": "/asset"}); err == nil || fetches.Load() != 1 {
				t.Fatal("unverified media fetch")
			}
			owner.Store("second")
			pair()
			second := workspaceCore(t, rt)
			if !second.WorkspaceVerified || second.WorkspaceScope == first.WorkspaceScope || second.WorkspaceGeneration <= first.WorkspaceGeneration || second.Identity.Account.ID != "second" {
				t.Fatal("workspace did not switch")
			}
			rt.store.SetOnline(true)
			if asset("second", false) == file {
				t.Fatal("media path shared across accounts")
			}
			rt.store.SetOnline(false)
			if _, _, err := rt.resolveUpload(ctx, file); err == nil {
				t.Fatal("another account could upload an old cached file")
			}
			for _, stamp := range []map[string]any{
				{"workspace_scope": second.WorkspaceScope},
				{"workspace_generation": second.WorkspaceGeneration},
				{"workspace_scope": nil, "workspace_generation": 0},
			} {
				stamp["type"] = "rooms.setDraft"
				stamp["payload"] = map[string]string{"room_id": "room", "text": "partial"}
				raw, _ := json.Marshal(stamp)
				if _, err := rt.Dispatch(raw); !errors.Is(err, context.Canceled) {
					t.Fatal("partial workspace stamp accepted")
				}
			}
			search(0)
			if rt.store.GetDraft("room") != "" || rt.store.Snapshot().PendingQuickAsks != 0 || rt.store.Cache().Path() == cs.Path() {
				t.Fatal("unexpected restored user data")
			}
			if _, err := rt.store.QueueQuickAskRequest(ctx, previous, api.TenantQuickAskRequest{Utterance: "late", IdempotencyKey: "late"}); !errors.Is(err, context.Canceled) {
				t.Fatal("late request accepted")
			}
			stale, _ := json.Marshal(ActionRequest{Type: "rooms.setDraft", WorkspaceScope: first.WorkspaceScope, WorkspaceGeneration: first.WorkspaceGeneration, Payload: json.RawMessage(`{"room_id":"room","text":"late"}`)})
			if _, err := rt.Dispatch(stale); err == nil || rt.store.GetDraft("room") != "" {
				t.Fatal("stale native request accepted")
			}
			if items, err := rt.store.Cache().ListOutbox(ctx); err != nil || len(items) != 0 {
				t.Fatal("new workspace inherited pending work")
			}
			dispatchWorkTestAction[map[string]any](t, rt, "cache.clear", nil)
			owner.Store("first")
			pair()
			if got := workspaceCore(t, rt); got.WorkspaceScope != first.WorkspaceScope || rt.store.GetDraft("room") != "unsent" {
				t.Fatal("same owner failed to recover")
			}
			if got, err := rt.store.Cache().ListOutbox(ctx); err != nil || !slices.Equal(got, original) {
				t.Fatal("pending work changed")
			}
			search(1)
			if asset("first", true) != file || fetches.Load() != 2 {
				t.Fatal("original media missing")
			}
			after, err := os.ReadFile(legacy)
			if err != nil || !bytes.Equal(prior, after) {
				t.Fatal("legacy file changed")
			}
			// Unpair revokes the original fake host credential. A separately
			// selected host has independent credentials and a separate server.
			otherServer, err := testutil.NewFakeServer(false)
			if err != nil {
				t.Fatal(err)
			}
			defer otherServer.Close()
			other := config.HostProfile{ID: "other", PrimaryURL: otherServer.URL, AllowPlainHTTP: true}
			if err := rt.cfgStore.UpsertHost(other); err != nil {
				t.Fatal(err)
			}
			if err := rt.cfgStore.SaveSecret(other.ID, otherServer.ValidToken); err != nil {
				t.Fatal(err)
			}
			if err := rt.store.UnpairHost(ctx, srv.HostID); err != nil {
				t.Fatal(err)
			}
			if err := rt.Stop(); err != nil {
				t.Fatal(err)
			}
			rt = start(true)
			if workspaceCore(t, rt).ActiveHost != nil || rt.store.Cache() != nil {
				t.Fatal("removal automatically selected a different host")
			}
			if err := rt.store.ConnectHost(ctx, other.ID); err != nil {
				t.Fatal(err)
			}
			if h := workspaceCore(t, rt).ActiveHost; h == nil || h.ID != other.ID {
				t.Fatal("explicit selection failed")
			}
		})
	}
}

func TestWorkspaceLateMediaResult(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	started := make(chan struct{})
	release := make(chan struct{})
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/delayed" {
			return false
		}
		close(started)
		select {
		case <-release:
		case <-r.Context().Done():
		}
		_, _ = w.Write([]byte("old"))
		return true
	})
	done := make(chan error, 1)
	go func() {
		_, err := rt.Dispatch([]byte(`{"type":"media.fetch","payload":{"url":"/delayed"}}`))
		done <- err
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("media request not started")
	}
	rt.store.SetBiometricLocked(true)
	rt.store.SetBiometricLocked(false)
	close(release)
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("late response returned: %v", err)
	}
}

func TestWorkspaceOfflineCredentialAndRevocation(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	var status, downloads atomic.Int32
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		switch r.URL.Path {
		case "/asset", "/miss", "/v0/decisions/a/screenshot", "/v0/decisions/b/screenshot", "/v0/document-versions/a/content", "/v0/document-versions/b/content", "/v1/voice-companion/briefings/a/chapters/0/audio", "/v1/voice-companion/briefings/b/chapters/0/audio":
			downloads.Add(1)
			_, _ = w.Write([]byte("body"))
			return true
		}
		if code := status.Load(); r.URL.Path == "/v0/me" && code != 0 {
			w.WriteHeader(int(code))
			return true
		}
		return false
	})
	cfg, _ := json.Marshal(StartConfig{DataDir: dir, Platform: "ios"})
	host := newFakeHostBridge()
	start := func() *Runtime {
		rt, err := Start(cfg, host)
		if err != nil {
			t.Fatal(err)
		}
		rt.store.SetOnline(false)
		return rt
	}
	rt := start()
	defer func() { _ = rt.Stop() }()
	if err := rt.store.ConfigurePreviewHost(t.Context(), srv.URL, srv.ValidToken, "", true); err != nil {
		t.Fatal(err)
	}
	profile, ok := rt.cfgStore.ActiveHost()
	if !ok {
		t.Fatal("missing preview host")
	}
	scope := workspaceCore(t, rt).WorkspaceScope
	rt.store.SetOnline(true)
	assets := []struct{ action, field, id, missing string }{
		{"media.fetch", "url", "/asset", "/miss"},
		{"decisions.screenshot", "decision_id", "a", "b"},
		{"memory.capture.audio", "version_id", "a", "b"},
		{"briefing.chapterAudio", "briefing_id", "a", "b"},
	}
	paths := map[string]string{}
	for _, a := range assets {
		result := dispatchWorkTestAction[MediaFetchResult](t, rt, a.action, map[string]any{a.field: a.id})
		if result.Cached || result.Path == "" {
			t.Fatalf("missing initial %s download", a.action)
		}
		paths[a.action] = result.Path
	}
	rt.store.SetOnline(false)
	checkOffline := func() {
		t.Helper()
		for _, a := range assets {
			for _, force := range []bool{false, true} {
				got := dispatchWorkTestAction[MediaFetchResult](t, rt, a.action, map[string]any{a.field: a.id, "force_refresh": force})
				if !got.Cached || got.Path != paths[a.action] {
					t.Fatalf("trusted offline %s hit lost", a.action)
				}
			}
			if _, _, err := dispatchCompanionAction(t, rt, a.action, map[string]string{a.field: a.missing}); err == nil || downloads.Load() != int32(len(assets)) {
				t.Fatalf("offline %s issued a download", a.action)
			}
		}
	}
	checkOffline()
	if err := rt.store.RefreshActiveHost(t.Context()); err != nil {
		t.Fatal(err)
	}
	checkOffline()
	if _, err := rt.store.QueueQuickAsk(t.Context(), "retained", api.QuickAskSourceMobile); err != nil {
		t.Fatal(err)
	}
	reconnect := func(code int, key string, want bool) {
		t.Helper()
		if err := rt.Stop(); err != nil {
			t.Fatal(err)
		}
		status.Store(int32(code))
		rt = start()
		if err := rt.cfgStore.SaveSecret(profile.ID, key); err != nil {
			t.Fatal(err)
		}
		if err := rt.store.ConnectHost(t.Context(), profile.ID); err == nil {
			t.Fatal("unexpected live connection")
		}
		core := workspaceCore(t, rt)
		if core.WorkspaceVerified || core.Identity != nil || (rt.store.Cache() != nil) != want || (core.WorkspaceScope != "" && core.WorkspaceScope != scope) {
			t.Fatalf("incorrect offline scope with status %d", code)
		}
		if !want {
			for _, a := range assets {
				if _, _, err := dispatchCompanionAction(t, rt, a.action, map[string]string{a.field: a.id}); err == nil || downloads.Load() != int32(len(assets)) {
					t.Fatalf("unverified %s cache read", a.action)
				}
			}
		}
		got := rt.store.PendingQuickAskItems(t.Context())
		if want && (len(got) != 1 || got[0].Utterance != "retained") || !want && len(got) != 0 {
			t.Fatal("offline work did not follow the verified credential")
		}
	}
	reconnect(503, "replacement", false)
	reconnect(503, srv.ValidToken, true)
	checkOffline()
	reconnect(401, srv.ValidToken, false)
	reconnect(503, srv.ValidToken, false)
	status.Store(0)
	if err := rt.store.ConnectHost(t.Context(), profile.ID); err != nil {
		t.Fatal(err)
	}
	if got := rt.store.PendingQuickAskItems(t.Context()); len(got) != 1 || got[0].Utterance != "retained" {
		t.Fatal("verification failed to recover retained work")
	}
}

func TestStalePairingDoesNotReplaceSelection(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	original := workspaceCore(t, rt)
	pending := make(chan struct{})
	resume := make(chan struct{})
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/companion/v1/pair" {
			close(pending)
			select {
			case <-resume:
			case <-r.Context().Done():
			}
		}
		return false
	})
	done := make(chan error, 1)
	go func() {
		_, err := rt.store.PairWithPIN(t.Context(), srv.URL, srv.PairPIN, "", true)
		done <- err
	}()
	select {
	case <-pending:
	case <-time.After(4 * time.Second):
		close(resume)
		t.Fatal("missing pair request")
	}
	err := rt.store.ConnectHost(t.Context(), original.ActiveHost.ID)
	close(resume)
	if err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("late pair accepted: %v", err)
	}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if err := rt.store.UnpairHost(canceled, original.ActiveHost.ID); !errors.Is(err, context.Canceled) {
		t.Fatal("canceled removal succeeded")
	}
	if got := workspaceCore(t, rt); got.WorkspaceScope != original.WorkspaceScope || !got.WorkspaceVerified {
		t.Fatal("late pair or canceled removal changed selection")
	}
}

func TestWorkspaceRebindSameClient(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	ctx := t.Context()
	client := rt.store.Client()
	rt.store.SetOnline(false)
	first := rt.store.OutboxSession()
	if _, err := rt.store.SendMessage(ctx, "room", "queued", nil, nil); err != nil {
		t.Fatal(err)
	}
	before, err := first.Cache.ListOutbox(ctx)
	if err != nil || len(before) != 1 {
		t.Fatal("missing message")
	}
	rt.store.SetDraft("room", "first")
	status := workspaceCore(t, rt).StatusMessage
	if status == "" {
		t.Fatal("missing offline queue status")
	}
	bound, release := first.Bind(ctx)
	defer release()
	// A callback may deliberately survive cancellation. Its identity must not.
	late := context.WithoutCancel(bound)
	var account atomic.Value
	var tenantless atomic.Bool
	account.Store("second")
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		switch r.URL.Path {
		case "/v0/me":
			_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: account.Load().(string)}})
			return true
		case "/v0/tenants":
			if tenantless.Load() {
				_ = json.NewEncoder(w).Encode(api.TenantList{Items: []api.Tenant{}})
				return true
			}
		}
		return false
	})
	refresh := func() {
		t.Helper()
		if err := rt.store.RefreshActiveHost(ctx); err != nil {
			t.Fatal(err)
		}
		if rt.store.Client() != client {
			t.Fatal("expected an in-place identity refresh")
		}
	}
	refresh()
	second := rt.store.OutboxSession()
	if workspaceCore(t, rt).StatusMessage == status {
		t.Fatal("new account inherited the previous offline queue status")
	}
	if second.Scope == first.Scope || second.TenantID != first.TenantID || rt.store.GetDraft("room") != "" {
		t.Fatal("stale session survived account change")
	}
	rt.store.SetDraft("room", "second")
	rt.store.SetDraftFor(late, "room", "late")
	if rt.store.GetDraft("room") != "second" || rt.store.ReconcileWorkspaceReceipt(late, client, first.TenantID, helpers.Helper{ID: "late"}) {
		t.Fatal("accepted receipt from previous account")
	}
	if err := first.Cache.EnqueueOutbox(ctx, "late", "message.create", "room", map[string]string{"raw_message": "late"}); !errors.Is(err, context.Canceled) {
		t.Fatal("stale direct write allowed")
	}
	tenantless.Store(true)
	refresh()
	empty := rt.store.OutboxSession()
	if !empty.Verified || empty.Scope == "" || empty.TenantID != "" || empty.Scope == second.Scope {
		t.Fatal("missing independent tenantless workspace")
	}
	if _, err := rt.store.SendMessage(ctx, "room", "no tenant", nil, nil); err != nil {
		t.Fatal(err)
	}
	if got, err := empty.Cache.ListOutbox(ctx); err != nil || len(got) != 1 {
		t.Fatal("tenantless message not queued")
	}
	tenantless.Store(false)
	account.Store(srv.Identity.Account.ID)
	refresh()
	if rt.store.GetDraft("room") != "first" || rt.store.OutboxSession().Scope != first.Scope {
		t.Fatal("original account not recovered")
	}
	if err := first.Cache.AckOutbox(ctx, before[0].ID); !errors.Is(err, context.Canceled) {
		t.Fatal("stale handle regained access")
	}
	if err := rt.store.Cache().AckOutbox(late, before[0].ID); !errors.Is(err, context.Canceled) {
		t.Fatal("stale acknowledgement accepted")
	}
	if got, err := rt.store.Cache().ListOutbox(ctx); err != nil || !slices.Equal(got, before) {
		t.Fatal("original message changed")
	}
}

func TestWorkspaceConnectDeadlineAndCancellation(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	ctx := t.Context()
	rt.store.SetOnline(false)
	if _, err := rt.store.QueueQuickAsk(ctx, "pending", api.QuickAskSourceMobile); err != nil {
		t.Fatal(err)
	}
	host, ok := rt.cfgStore.ActiveHost()
	if !ok {
		t.Fatal("missing host")
	}
	host.TailscaleURL = srv.URL
	if err := rt.cfgStore.UpsertHost(host); err != nil {
		t.Fatal(err)
	}
	waiting := make(chan struct{}, 1)
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/v0/me" {
			return false
		}
		select {
		case waiting <- struct{}{}:
		default:
		}
		<-r.Context().Done()
		return true
	})
	timeout, stop := context.WithTimeout(ctx, 500*time.Millisecond)
	defer stop()
	if err := rt.store.ConnectHost(timeout, host.ID); err == nil || !errors.Is(timeout.Err(), context.DeadlineExceeded) {
		t.Fatalf("missing connection deadline: %v", err)
	}
	core := workspaceCore(t, rt)
	if core.WorkspaceVerified || core.WorkspaceScope == "" || len(rt.store.PendingQuickAskItems(ctx)) != 1 {
		t.Fatal("trusted data unavailable after a natural deadline")
	}
	select {
	case <-waiting:
	default:
		t.Fatal("identity request was not reached")
	}
	for _, lock := range []bool{false, true} {
		attempt, cancel := context.WithCancel(ctx)
		done := make(chan error, 1)
		go func() { done <- rt.store.ConnectHost(attempt, host.ID) }()
		select {
		case <-waiting:
		case <-time.After(3 * time.Second):
			cancel()
			t.Fatal("missing identity request")
		}
		if lock {
			rt.store.SetBiometricLocked(true)
		}
		cancel()
		if err := <-done; err == nil {
			t.Fatal("canceled connection succeeded")
		}
		if rt.store.Cache() != nil || workspaceCore(t, rt).WorkspaceScope != "" || len(rt.store.PendingQuickAskItems(ctx)) != 0 {
			t.Fatal("canceled connection restored old data")
		}
	}
}

func TestWorkspaceReconnectRechecksBeforeReplay(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"changed", "rejected", "same", "offline-refresh", "late-refresh"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			rt, srv := startConnectedWorkFakeRuntime(t)
			ctx := t.Context()
			owner := rt.store.OutboxSession()
			waitSSEState := func(want realtime.StreamState) {
				t.Helper()
				waitDeadline := time.Now().Add(4 * time.Second)
				for rt.store.Snapshot().SSEState != want {
					if time.Now().After(waitDeadline) {
						t.Fatalf("SSE did not reach %q (got %q)", want, rt.store.Snapshot().SSEState)
					}
					time.Sleep(5 * time.Millisecond)
				}
			}
			rt.store.SetOnline(false)
			waitSSEState(realtime.StatePaused)
			if _, err := rt.store.QueueQuickAsk(ctx, "queued", api.QuickAskSourceMobile); err != nil {
				t.Fatal(err)
			}
			if _, err := rt.store.SendMessage(ctx, "room_general", "pending", nil, nil); err != nil {
				t.Fatal(err)
			}
			rows, err := owner.Cache.ListOutbox(ctx)
			if err != nil || len(rows) != 2 {
				t.Fatal("missing offline work")
			}
			if mode == "offline-refresh" {
				if err := rt.store.RefreshActiveHost(ctx); err != nil {
					t.Fatal(err)
				}
			}
			var pending atomic.Bool
			pending.Store(true)
			var late atomic.Bool
			late.Store(mode == "late-refresh")
			held := make(chan struct{})
			finish := make(chan struct{})
			finishLate := sync.OnceFunc(func() { close(finish) })
			defer finishLate()
			oldResult := make(chan error, 1)
			started := make(chan struct{}, 1)
			release := make(chan struct{})
			free := sync.OnceFunc(func() { close(release) })
			defer free()
			keys := make(chan string, 12)
			srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
				if r.Method == http.MethodPost && r.Header.Get("Idempotency-Key") != "" {
					keys <- r.Header.Get("Idempotency-Key")
				}
				if r.URL.Path != "/v0/me" || !pending.Load() {
					return false
				}
				if late.Swap(false) {
					close(held)
					select {
					case <-finish:
					case <-r.Context().Done():
						return true
					}
					return false
				}
				select {
				case started <- struct{}{}:
				default:
				}
				select {
				case <-release:
				case <-r.Context().Done():
					return true
				}
				switch mode {
				case "rejected":
					w.WriteHeader(http.StatusUnauthorized)
					return true
				case "changed", "offline-refresh", "late-refresh":
					_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "different"}})
					return true
				}
				return false
			})
			if mode == "late-refresh" {
				go func() { oldResult <- rt.store.RefreshActiveHost(ctx) }()
				select {
				case <-held:
				case <-time.After(3 * time.Second):
					t.Fatal("no offline refresh")
				}
			}
			rt.store.SetOnline(true)
			rt.store.SetOnline(true)
			select {
			case <-started:
			case <-keys:
				t.Fatal("sent before checking identity")
			case <-time.After(3 * time.Second):
				t.Fatal("no identity check")
			}
			if mode == "late-refresh" {
				finishLate()
				select {
				case <-oldResult:
				case <-time.After(3 * time.Second):
					t.Fatal("old refresh did not finish")
				}
			}
			if v := rt.store.OutboxSession(); v.Verified || v.Client != nil || v.Scope != owner.Scope || v.Cache != owner.Cache {
				t.Fatal("reconnect exposed a client or lost the trusted offline cache")
			}
			retry, cancel := context.WithTimeout(ctx, 25*time.Millisecond)
			_, _ = rt.store.DrainQuickAskOutbox(retry)
			cancel()
			if len(keys) != 0 {
				t.Fatal("manual replay bypassed identity check")
			}
			free()
			deadline := time.Now().Add(4 * time.Second)
			for {
				v := rt.store.OutboxSession()
				if mode == "same" && len(keys) == 2 || mode != "same" && mode != "rejected" && v.Verified && v.Scope != owner.Scope || mode == "rejected" && v.Scope == "" {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("revalidation did not settle")
				}
				time.Sleep(5 * time.Millisecond)
			}
			if mode != "same" {
				if len(keys) != 0 {
					t.Fatal("sent original work after identity loss")
				}
				if mode != "rejected" {
					waitSSEState(realtime.StateConnected)
				}
				rt.store.SetOnline(false)
				if mode != "rejected" {
					waitSSEState(realtime.StatePaused)
				}
				pending.Store(false)
				if err := rt.store.RefreshActiveHost(ctx); err != nil {
					t.Fatal(err)
				}
				if rt.store.OutboxSession().Scope != owner.Scope {
					t.Fatal("original workspace not restored")
				}
				if got, err := rt.store.Cache().ListOutbox(ctx); err != nil || !slices.Equal(got, rows) {
					t.Fatal("stale retry changed pending work")
				}
				rt.store.SetOnline(true)
			} else {
				pending.Store(false)
			}
			_, _ = rt.store.DrainMessageOutbox(ctx)
			_, _ = rt.store.DrainQuickAskOutbox(ctx)
			if len(keys) != 2 {
				t.Fatalf("got %d posts, want 2", len(keys))
			}
			sent := []string{<-keys, <-keys}
			for _, row := range rows {
				if !slices.Contains(sent, row.IdempotencyKey) {
					t.Fatal("original idempotency key lost")
				}
			}
		})
	}
}

func TestWorkspaceStampedSnapshot(t *testing.T) {
	t.Parallel()
	rt, _ := startConnectedWorkFakeRuntime(t)
	owner := workspaceCore(t, rt)
	valid := map[string]any{"workspace_scope": owner.WorkspaceScope, "workspace_generation": owner.WorkspaceGeneration}
	read := func(stamp map[string]any, ok bool) {
		t.Helper()
		for _, rev := range []uint64{0, 1 << 54} {
			stamp["since_rev"] = rev
			stamp["scopes"] = []string{"core", "room:room_general"}
			raw, _ := json.Marshal(stamp)
			data, err := rt.Snapshot(raw)
			var result SnapshotResponse
			if json.Unmarshal(data, &result) != nil || result.OK != ok {
				t.Fatalf("unexpected stamped snapshot success=%v, error=%v", result.OK, err)
			}
			if ok {
				if err != nil || rev == 0 && result.Data["room:room_general"] == nil || rev != 0 && !result.Unchanged {
					t.Fatal("matching snapshot unavailable")
				}
			} else if !errors.Is(err, context.Canceled) || result.Unchanged || result.Data != nil || result.Code != "WORKSPACE_CHANGED" {
				t.Fatal("rejected snapshot returned data or an unchanged response")
			}
		}
	}
	read(map[string]any{}, true)
	read(valid, true)
	for _, stamp := range []map[string]any{
		{"workspace_scope": owner.WorkspaceScope},
		{"workspace_generation": owner.WorkspaceGeneration},
		{"workspace_scope": "", "workspace_generation": owner.WorkspaceGeneration},
		{"workspace_scope": nil, "workspace_generation": nil},
		{"workspace_scope": "other", "workspace_generation": owner.WorkspaceGeneration},
		{"workspace_scope": owner.WorkspaceScope, "workspace_generation": owner.WorkspaceGeneration + 1},
	} {
		read(stamp, false)
	}
	rt.store.SetBiometricLocked(true)
	read(valid, false)
	rt.store.SetBiometricLocked(false)
	read(valid, false)
}

func TestWorkspaceHostRefreshRejectsUnboundSupersession(t *testing.T) {
	t.Parallel()
	t.Run("during-rooms", func(t *testing.T) {
		t.Parallel()
		rt, srv := startConnectedWorkFakeRuntime(t)
		ctx := t.Context()
		rt.store.SetOnline(false)

		var switchOwner atomic.Bool
		var gateRooms atomic.Bool
		gateRooms.Store(true)
		var gateTenants atomic.Bool
		r1AtRooms := make(chan struct{})
		releaseR1 := make(chan struct{})
		r2AtTenants := make(chan struct{})
		releaseR2 := make(chan struct{})
		freeR1 := sync.OnceFunc(func() { close(releaseR1) })
		freeR2 := sync.OnceFunc(func() { close(releaseR2) })
		t.Cleanup(func() {
			freeR1()
			freeR2()
		})

		srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
			switch r.URL.Path {
			case "/v0/me":
				if switchOwner.Load() {
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "acc_host_refresh_b"}})
					return true
				}
			case "/v0/tenants":
				if gateTenants.Swap(false) {
					close(r2AtTenants)
					select {
					case <-releaseR2:
					case <-r.Context().Done():
						return true
					}
				}
			case "/v0/tenants/" + srv.TenantID + "/rooms":
				if gateRooms.Swap(false) {
					close(r1AtRooms)
					select {
					case <-releaseR1:
					case <-r.Context().Done():
						return true
					}
				}
			}
			return false
		})

		type refreshOut struct {
			resp ActionResponse
			err  error
		}
		r1Done := make(chan refreshOut, 1)
		go func() {
			resp, _, err := dispatchCompanionAction(t, rt, "host.refresh", nil)
			r1Done <- refreshOut{resp: resp, err: err}
		}()
		select {
		case <-r1AtRooms:
		case <-time.After(4 * time.Second):
			t.Fatal("timed out waiting for host.refresh at /rooms")
		}

		switchOwner.Store(true)
		gateTenants.Store(true)
		r2Done := make(chan error, 1)
		go func() { r2Done <- rt.store.RefreshActiveHost(ctx) }()
		select {
		case <-r2AtTenants:
		case <-time.After(4 * time.Second):
			t.Fatal("timed out waiting for R2 at /v0/tenants")
		}

		freeR1()
		out1 := <-r1Done
		if out1.err == nil || out1.resp.OK {
			t.Fatalf("host.refresh reported success while workspace was unbound: err=%v resp=%+v", out1.err, out1.resp)
		}

		freeR2()
		if err2 := <-r2Done; err2 != nil {
			t.Fatalf("R2 RefreshActiveHost failed: %v", err2)
		}
		if core := workspaceCore(t, rt); !core.WorkspaceVerified || core.WorkspaceScope == "" {
			t.Fatalf("expected verified workspace after R2, got %+v", core)
		}
	})

	t.Run("during-upsert-rooms", func(t *testing.T) {
		t.Parallel()
		rt, srv := startConnectedWorkFakeRuntime(t)
		ctx := t.Context()
		waitInitialOutboxDrainsSettled(t, rt)
		rt.store.SetOnline(false)

		var blockEmbed atomic.Bool
		embedStarted := make(chan struct{})
		releaseEmbed := make(chan struct{})
		freeEmbed := sync.OnceFunc(func() { close(releaseEmbed) })
		t.Cleanup(freeEmbed)

		rt.store.Cache().SetEmbedder("r3-corebridge-block", func(string) []float32 {
			if blockEmbed.Swap(false) {
				close(embedStarted)
				<-releaseEmbed
			}
			return []float32{1, 0}
		})

		var switchToB503 atomic.Bool
		srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
			if !switchToB503.Load() {
				return false
			}
			switch r.URL.Path {
			case "/v0/me":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "acc_host_refresh_upsert_b"}})
				return true
			case "/v0/tenants":
				w.WriteHeader(http.StatusServiceUnavailable)
				return true
			}
			return false
		})

		type refreshOut struct {
			resp ActionResponse
			err  error
		}
		blockEmbed.Store(true)
		r1Done := make(chan refreshOut, 1)
		go func() {
			resp, _, err := dispatchCompanionAction(t, rt, "host.refresh", nil)
			r1Done <- refreshOut{resp: resp, err: err}
		}()
		select {
		case <-embedStarted:
		case <-time.After(4 * time.Second):
			t.Fatal("timed out waiting for host.refresh inside UpsertRooms")
		}

		switchToB503.Store(true)
		if err2 := rt.store.RefreshActiveHost(ctx); err2 == nil {
			t.Fatal("expected R2 to fail on 503 /v0/tenants")
		}

		freeEmbed()
		out1 := <-r1Done
		if out1.err == nil || out1.resp.OK {
			t.Fatalf("host.refresh reported success after unbound supersession during UpsertRooms: err=%v resp=%+v", out1.err, out1.resp)
		}
		core := workspaceCore(t, rt)
		if core.WorkspaceVerified || core.WorkspaceScope != "" {
			t.Fatalf("expected unbound workspace after UpsertRooms supersession, got %+v", core)
		}
		if rooms := rt.store.Snapshot().Rooms; len(rooms) != 0 {
			t.Fatalf("expected 0 rooms after unbound supersession during UpsertRooms, got %+v", rooms)
		}
	})
}
