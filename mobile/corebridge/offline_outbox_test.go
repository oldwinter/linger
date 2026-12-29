package corebridge

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

// The child exits without Stop. A process-local registry cannot satisfy this test.
func TestOfflineOutboxColdStart(t *testing.T) {
	t.Parallel()
	if dir := os.Getenv("LINGER_TEST_OUTBOX_DIR"); dir != "" {
		cfg, _ := json.Marshal(StartConfig{DataDir: dir, Platform: "android"})
		rt, err := Start(cfg, newFakeHostBridge())
		if err != nil {
			t.Fatal(err)
		}
		if err := rt.store.ConfigurePreviewHost(t.Context(), os.Getenv("LINGER_TEST_HOST_URL"), "fixture", "", true); err != nil {
			t.Fatal(err)
		}
		dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", nil)
		rt.store.SetOnline(false)
		for _, text := range []string{"initial draft", "cold note"} {
			note := dispatchWorkTestAction[WorkPocketSaveResultDTO](t, rt, "work.pocket.save", map[string]string{"text": text})
			if !note.QueuedOffline || note.OutboxPending != 1 {
				t.Fatalf("note: %+v", note)
			}
		}
		ask := dispatchWorkTestAction[QuickTalkSubmitResultDTO](t, rt, "quicktalk.submit", map[string]string{"utterance": "cold ask"})
		if !ask.OfflineQueued || ask.PendingCount != 1 {
			t.Fatalf("ask: %+v", ask)
		}
		return
	}
	f, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	f.SeedAllFixtures()
	var offline atomic.Bool
	var puts, posts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if offline.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if r.Method == "PUT" && strings.HasSuffix(r.URL.Path, "/me/pocket-notes/today") {
			puts.Add(1)
		}
		if r.Method == "POST" && strings.HasSuffix(r.URL.Path, "/quick-ask") {
			posts.Add(1)
		}
		r.Header.Set("Authorization", "Bearer "+f.ValidToken)
		f.Server.Config.Handler.ServeHTTP(w, r)
	}))
	defer srv.Close()
	dir := t.TempDir()
	cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestOfflineOutboxColdStart$")
	cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0", "LINGER_TEST_OUTBOX_DIR="+dir, "LINGER_TEST_HOST_URL="+srv.URL)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("writer: %v: %s", err, out)
	}
	offline.Store(true)
	cfg, _ := json.Marshal(StartConfig{DataDir: dir, Platform: "android"})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	profile, ok := rt.cfgStore.ActiveHost()
	if !ok || profile.ID != "preview_host" || profile.TenantID != f.TenantID {
		t.Fatalf("missing saved host or tenant")
	}
	if err := rt.cfgStore.SaveSecret(profile.ID, "fixture"); err != nil {
		t.Fatal(err)
	}
	rt.store.SetOnline(false)
	if err := rt.store.ConnectHost(t.Context(), profile.ID); err == nil {
		t.Fatal("unexpected network access")
	}
	got := dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", nil)
	queue := dispatchWorkTestAction[QuickTalkPendingResultDTO](t, rt, "quicktalk.pending", nil)
	if rt.store.Snapshot().TenantID != f.TenantID || got.Today != "2026-11-24" || got.TodayText != "cold note" || got.OutboxPending != 1 || len(queue.Items) != 1 || queue.Items[0].Utterance != "cold ask" {
		t.Fatalf("cold tenant=%q note=%+v queue=%+v", rt.store.Snapshot().TenantID, got, queue)
	}
	offline.Store(false)
	// Multiple reachability callbacks may arrive together on reconnect.
	var reconnect sync.WaitGroup
	for range 6 {
		reconnect.Go(func() { rt.store.SetOnline(true) })
	}
	reconnect.Wait()
	// Poll only the local database until reconnect has drained both queues.
	deadline := time.Now().Add(10 * time.Second)
	for {
		remaining, err := rt.store.Cache().ListOutbox(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if len(remaining) == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("reconnect did not drain %d jobs", len(remaining))
		}
		time.Sleep(10 * time.Millisecond)
	}
	for range 2 {
		dispatchWorkTestAction[QuickTalkFlushResultDTO](t, rt, "quicktalk.flush", nil)
		result := dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", nil)
		if result.OutboxPending != 0 || result.TodayText != "cold note" {
			t.Fatalf("replay: %+v", result)
		}
	}
	asks := f.SnapshotQuickAskRequests()
	if len(asks) != 1 || asks[0].Utterance != "cold ask" {
		t.Fatalf("unexpected replay: %+v", asks)
	}
	keys := f.SnapshotQuickAskIdempotencyKeys()
	if puts.Load() != 1 || posts.Load() != 1 || len(keys) != 1 || keys[0] != queue.Items[0].IdempotencyKey {
		t.Fatalf("PUT=%d POST=%d keys=%v", puts.Load(), posts.Load(), keys)
	}
}

func TestOfflineOutboxOpenFailure(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	srv.SeedAllFixtures()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "cache"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, _ := json.Marshal(StartConfig{DataDir: dir, CacheDir: t.TempDir(), Platform: "android"})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	if err := rt.store.ConfigurePreviewHost(t.Context(), srv.URL, srv.ValidToken, "", true); err != nil {
		t.Fatal(err)
	}
	if rt.store.Cache() != nil || rt.store.Snapshot().TenantID != srv.TenantID {
		t.Fatal("expected an active tenant without storage")
	}
	rt.store.SetOnline(false)
	assertOfflineWriteRejected(t, rt)
}

func TestOfflineOutboxWriteFailure(t *testing.T) {
	t.Parallel()
	rt, _ := startConnectedWorkFakeRuntime(t)
	rt.store.SetOnline(false)
	if err := rt.store.Cache().Close(); err != nil {
		t.Fatal(err)
	}
	assertOfflineWriteRejected(t, rt)
}

func assertOfflineWriteRejected(t *testing.T, rt *Runtime) {
	t.Helper()
	for _, req := range []string{`{"type":"work.pocket.save","payload":{"text":"not saved"}}`, `{"type":"quicktalk.submit","payload":{"utterance":"not queued"}}`} {
		raw, _ := rt.Dispatch([]byte(req))
		var resp ActionResponse
		if json.Unmarshal(raw, &resp) != nil || resp.OK || resp.Code == "" {
			t.Errorf("expected write error, got %s", raw)
		}
	}
}

func TestPocketQueueCountsFollowOfflineReplacementAndReplay(t *testing.T) {
	rt, _ := startConnectedWorkFakeRuntime(t)
	dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", nil)
	checkCounts := func(want int64) {
		t.Helper()
		raw, err := rt.Snapshot([]byte(`{"scopes":["settings","diagnostics"]}`))
		var out struct {
			Data struct {
				Settings    SettingsScopeDTO
				Diagnostics DiagnosticsScopeDTO
			}
		}
		if err != nil || json.Unmarshal(raw, &out) != nil {
			t.Fatal("failed to read queue projections")
		}
		settings, diagnostics := out.Data.Settings.CacheStats.Outbox, out.Data.Diagnostics.CacheStats.Outbox
		stats, err := rt.store.Cache().Stats(t.Context())
		if err != nil || stats.Outbox != want || settings != want || diagnostics != want {
			t.Fatalf("outbox: want %d, cache=%d settings=%d diagnostics=%d err=%v", want, stats.Outbox, settings, diagnostics, err)
		}
	}
	rt.store.SetOnline(false)
	for _, text := range []string{"first", "replacement"} {
		note := dispatchWorkTestAction[WorkPocketSaveResultDTO](t, rt, "work.pocket.save", map[string]string{"text": text})
		if !note.QueuedOffline || note.OutboxPending != 1 {
			t.Fatal("expected one pending pocket note")
		}
		checkCounts(1)
	}
	rt.store.SetOnline(true)
	result := dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", nil)
	if result.OutboxPending != 0 || result.TodayText != "replacement" {
		t.Fatal("expected the replacement to be replayed")
	}
	checkCounts(0)
}

func TestPocketRepeatedConflictsPreserveDraft(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	baseline := dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", nil)
	rt.store.SetOnline(false)
	dispatchWorkTestAction[WorkPocketSaveResultDTO](t, rt, "work.pocket.save", map[string]any{"text": "keep draft", "expected_updated_at": baseline.ExpectedUpdatedAt})
	srv.C2State().ForceBumpTodayPocketNote("desktop edit")
	rt.store.SetOnline(true)
	for range 6 {
		got := dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", nil)
		if !got.Conflict || got.TodayText != "keep draft" || got.ServerText != "desktop edit" || got.OutboxPending != 1 {
			t.Fatalf("conflict: %+v", got)
		}
	}
}

func TestPocketMidnightKeepsPreviousDraft(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	today := dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", nil)
	rt.store.SetOnline(false)
	ws := rt.workState()
	ws.pocketMu.Lock()
	ws.pocketToday = "2026-11-23"
	ws.pocketMu.Unlock()
	dispatchWorkTestAction[WorkPocketSaveResultDTO](t, rt, "work.pocket.save", map[string]any{"text": "yesterday draft", "force_overwrite": true})
	rt.store.SetOnline(true)
	got := dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", nil)
	if got.TodayText != today.TodayText || srv.C2State().PocketNoteText(0) != today.TodayText {
		t.Fatalf("overwrote next day: %+v", got)
	}
	for _, note := range got.Items {
		if note.Date == "2026-11-23" && note.Text == "yesterday draft" {
			return
		}
	}
	t.Fatal("previous day's draft is not recoverable")
}

func TestPocketReplayRejectsDifferentDayReceipt(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/me/pocket-notes"):
			_, _ = w.Write([]byte(`{"today":"2026-11-24","items":[]}`))
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/me/pocket-notes/today"):
			// Both days were empty. The absence precondition alone cannot detect midnight.
			_, _ = w.Write([]byte(`{"date":"2026-11-25","text":"late draft","updated_at":"2026-11-25T00:00:00Z"}`))
		default:
			return false
		}
		return true
	})
	dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", nil)
	rt.store.SetOnline(false)
	dispatchWorkTestAction[WorkPocketSaveResultDTO](t, rt, "work.pocket.save", map[string]string{"text": "late draft"})
	rt.store.SetOnline(true)
	got := dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", nil)
	if got.SaveState != "error" || got.Error == "" || got.OutboxPending != 1 || got.TodayText != "late draft" {
		t.Fatalf("acknowledged a different day's note: %+v", got)
	}
	drafts, err := loadPocketDrafts(t.Context(), rt.store.OutboxSession())
	if err != nil || len(drafts) != 1 || drafts[0].Date != "2026-11-24" || drafts[0].Text != "late draft" {
		t.Fatalf("missing original draft: %+v %v", drafts, err)
	}
}

func TestOfflineOutboxSkipsOtherTenants(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	cs := rt.store.Cache()
	ctx := t.Context()
	if err := cs.EnqueueOutbox(ctx, "foreign_ask", state.OutboxKindQuickAsk, "other", map[string]string{"tenant_id": "other", "utterance": "other ask"}); err != nil {
		t.Fatal(err)
	}
	if err := cs.EnqueueOutbox(ctx, "foreign_note", workPocketOutboxKind, "other", workPocketOutboxPayload{TenantID: "other", Date: "2026-11-24", Text: "other note"}); err != nil {
		t.Fatal(err)
	}
	dispatchWorkTestAction[QuickTalkFlushResultDTO](t, rt, "quicktalk.flush", nil)
	got := dispatchWorkTestAction[WorkPocketListResultDTO](t, rt, "work.pocket.list", map[string]bool{"reload_latest": true})
	if stats, err := cs.Stats(ctx); err != nil || stats.Outbox != 0 {
		t.Fatal("diagnostics counted outbox items from another tenant")
	}
	items, err := cs.ListOutbox(ctx)
	if err != nil || len(items) != 2 || items[0].Attempts != 0 || items[1].Attempts != 0 || len(rt.store.PendingQuickAskItems(ctx)) != 0 || len(srv.SnapshotQuickAskRequests()) != 0 || got.TodayText == "other note" || got.OutboxPending != 0 {
		t.Fatalf("cross-tenant read or replay: %+v %+v %v", items, got, err)
	}
}

func TestQuickAskTransientFailuresKeepOriginalKey(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedWorkFakeRuntime(t)
	waitInitialOutboxDrainsSettled(t, rt)
	srv.ConfigureHandoff(func(st *testutil.HandoffServerState) { st.FailQuickAskStatus = http.StatusServiceUnavailable })
	queued := dispatchWorkTestAction[QuickTalkSubmitResultDTO](t, rt, "quicktalk.submit", map[string]any{"utterance": "keep asking", "include_audio": true, "timeout_ms": 12000})
	if !queued.OfflineQueued {
		t.Fatal("missing queued receipt")
	}
	initial := rt.store.PendingQuickAskItems(t.Context())
	if len(initial) != 1 {
		t.Fatal("missing queued prompt")
	}
	for range 6 {
		if _, err := rt.store.DrainQuickAskOutbox(t.Context()); err == nil {
			t.Fatal("expected transient failure")
		}
	}
	srv.ConfigureHandoff(func(st *testutil.HandoffServerState) { st.FailQuickAskStatus = 0 })
	if n, err := rt.store.DrainQuickAskOutbox(t.Context()); err != nil || n != 1 {
		t.Fatalf("retry: %d %v", n, err)
	}
	requests := srv.SnapshotQuickAskRequests()
	if len(requests) != 1 || !requests[0].IncludeAudio || requests[0].TimeoutMs != 12000 {
		t.Fatalf("changed replay options: %+v", requests)
	}
	keys := srv.SnapshotQuickAskIdempotencyKeys()
	if len(keys) != 1 || keys[0] != initial[0].IdempotencyKey {
		t.Fatalf("changed idempotency key: %v", keys)
	}
}
