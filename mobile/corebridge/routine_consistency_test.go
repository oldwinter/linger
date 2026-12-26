package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestRoutineOfflineConsistency(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name          string
		status        int
		memory, local bool
		want          int
	}{
		{"empty", 200, false, false, 0},
		{"revoked", 403, false, false, 0},
		{"local-sqlite", 200, false, true, 0},
		{"local-memory", 200, true, true, 0},
		{"rate-limited", 429, false, false, 1},
		{"unavailable", 503, false, false, 1},
		{"timeout", 408, true, false, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			srv, err := testutil.NewFakeServer(false)
			if err != nil {
				t.Fatal(err)
			}
			defer srv.Close()
			var changed atomic.Bool
			srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
				switch r.URL.Path {
				case "/v0/events":
					w.Header().Set("Content-Type", "text/event-stream")
					w.WriteHeader(http.StatusOK)
					w.(http.Flusher).Flush()
					<-r.Context().Done()
				case "/v0/routines/demo":
					w.WriteHeader(http.StatusNoContent)
				case "/v0/rooms/room_general/routines":
					if changed.Load() {
						w.WriteHeader(tc.status)
						_ = json.NewEncoder(w).Encode(api.RoutineList{Items: []api.Routine{}})
					} else {
						_ = json.NewEncoder(w).Encode(api.RoutineList{Items: []api.Routine{{ID: "demo", RoomID: "room_general", Name: "evergreen", Revision: 1}}})
					}
				default:
					return false
				}
				return true
			})
			dir := ""
			if !tc.memory {
				dir = t.TempDir()
			}
			cfg, _ := json.Marshal(StartConfig{DataDir: dir})
			rt, err := Start(cfg, newFakeHostBridge())
			if err != nil {
				t.Fatal(err)
			}
			defer rt.Stop()
			ctx := t.Context()
			if err := rt.store.ConfigurePreviewHost(ctx, srv.URL, srv.ValidToken, "", true); err != nil {
				t.Fatal(err)
			}
			cs := rt.store.Cache()
			if cs == nil || len(rt.store.Snapshot().Routines) != 1 {
				t.Fatal("missing initial routine")
			}
			if tc.local {
				dispatchWorkTestAction[map[string]any](t, rt, "work.routine.delete", map[string]string{"routine_id": "demo"})
			} else {
				changed.Store(true)
				if err := rt.store.RefreshActiveHost(ctx); err != nil {
					t.Fatal(err)
				}
			}
			online := rt.store.Snapshot().Routines
			cached, err := cs.ListRoutines(ctx)
			if err != nil {
				t.Fatal(err)
			}
			hits, err := cs.Search(ctx, "evergreen", 10)
			if err != nil {
				t.Fatal(err)
			}
			rt.store.SetOnline(false)
			offline := dispatchWorkTestAction[WorkRoutineListResultDTO](t, rt, "work.routine.list", nil)
			t.Logf("online=%d cached=%d offline=%d search=%d", len(online), len(cached), len(offline.Items), len(hits))
			if !offline.Offline || len(online) != tc.want || len(cached) != tc.want || len(offline.Items) != tc.want || len(hits) != tc.want {
				t.Errorf("expected %d visible routines in every view", tc.want)
			}
		})
	}
}

// The writer exits without Stop. Restore only still-authorized sources in a
// fresh process with the server offline, even for a shared canonical RoomID.
func TestRoutineColdStart(t *testing.T) {
	t.Parallel()
	if dir := os.Getenv("LINGER_TEST_ROUTINE_DIR"); dir != "" {
		cfg, _ := json.Marshal(StartConfig{DataDir: dir})
		rt, err := Start(cfg, newFakeHostBridge())
		if err != nil {
			t.Fatal(err)
		}
		if err := rt.store.ConfigurePreviewHost(t.Context(), os.Getenv("LINGER_TEST_HOST_URL"), "fixture", "", true); err != nil {
			t.Fatal(err)
		}
		if len(rt.store.Snapshot().Routines) != 3 {
			t.Fatal("missing initial routines")
		}
		_, _, err = rt.handleWorkRoutineList(t.Context(), json.RawMessage(`{"room_id":"room_general"}`))
		var forbidden *api.APIError
		if !errors.As(err, &forbidden) || forbidden.StatusCode != 403 {
			t.Fatalf("expected revoked room, got %v", err)
		}
		dispatchWorkTestAction[map[string]any](t, rt, "work.routine.delete", map[string]string{"routine_id": "removed"})
		return
	}
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	srv.Rooms = append(srv.Rooms, api.RoomListItem{ID: "room_2", TenantID: srv.TenantID})
	var firstCalls atomic.Int32
	var offline atomic.Bool
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if offline.Load() {
			w.WriteHeader(503)
			return
		}
		switch r.URL.Path {
		case "/v0/rooms/room_general/routines":
			if firstCalls.Add(1) > 1 {
				w.WriteHeader(403)
				return
			}
			fmt.Fprint(w, `{"items":[{"id":"shared","room_id":"room_general"},{"id":"revoked","room_id":"room_general","name":"revoked"}]}`)
		case "/v0/rooms/room_2/routines":
			fmt.Fprint(w, `{"items":[{"id":"shared","room_id":"room_general"},{"id":"removed","room_id":"room_2","name":"removed"}]}`)
		case "/v0/routines/removed":
			w.WriteHeader(204)
		default:
			r.Header.Set("Authorization", "Bearer "+srv.ValidToken)
			srv.Server.Config.Handler.ServeHTTP(w, r)
		}
	}))
	defer proxy.Close()
	dir := t.TempDir()
	cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestRoutineColdStart$")
	cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0", "LINGER_TEST_ROUTINE_DIR="+dir, "LINGER_TEST_HOST_URL="+proxy.URL)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("writer: %v %s", err, out)
	}
	offline.Store(true)
	cfg, _ := json.Marshal(StartConfig{DataDir: dir})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	profile, ok := rt.cfgStore.ActiveHost()
	if !ok || profile.TenantID != srv.TenantID {
		t.Fatal("missing persisted tenant")
	}
	if err := rt.cfgStore.SaveSecret(profile.ID, "fixture"); err != nil {
		t.Fatal(err)
	}
	rt.store.SetOnline(false)
	if err := rt.store.ConnectHost(t.Context(), profile.ID); err == nil {
		t.Fatal("expected offline connection")
	}
	for _, room := range []string{"", "room_general", "room_2"} {
		got := dispatchWorkTestAction[WorkRoutineListResultDTO](t, rt, "work.routine.list", map[string]string{"room_id": room})
		if !got.Offline || room == "room_general" && len(got.Items) != 0 || room != "room_general" && (len(got.Items) != 1 || got.Items[0].ID != "shared") {
			t.Fatalf("room %q restored %+v", room, got)
		}
	}
	for _, q := range []string{"removed", "revoked"} {
		if hits, err := rt.store.Cache().Search(t.Context(), q, 10); err != nil || len(hits) != 0 {
			t.Fatalf("stale hit for %q: %v %v", q, hits, err)
		}
	}
}

func TestRoutineFilteredReadCannotCrossHosts(t *testing.T) {
	t.Parallel()
	a, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	started, release := make(chan struct{}), make(chan struct{})
	var held atomic.Bool
	a.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/v0/rooms/room_general/routines" {
			return false
		}
		if held.Swap(false) {
			close(started)
			select {
			case <-release:
			case <-r.Context().Done():
				return true
			}
		}
		fmt.Fprint(w, `{"items":[{"id":"first","room_id":"room_general"}]}`)
		return true
	})
	b.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/v0/rooms/room_general/routines" {
			return false
		}
		fmt.Fprint(w, `{"items":[{"id":"second","room_id":"room_general"}]}`)
		return true
	})
	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir()})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Stop()
	ctx := t.Context()
	if err := rt.store.ConfigurePreviewHost(ctx, a.URL, a.ValidToken, "", true); err != nil {
		t.Fatal(err)
	}
	old := rt.store.Client()
	profile := config.HostProfile{ID: "other", Name: "other", Mode: config.HostModeCompanion, PrimaryURL: b.URL, AllowPlainHTTP: true, SessionMode: "dedicated", AddedAt: time.Now().UTC()}
	if err := rt.cfgStore.UpsertHost(profile); err != nil {
		t.Fatal(err)
	}
	if err := rt.cfgStore.SaveSecret(profile.ID, b.ValidToken); err != nil {
		t.Fatal(err)
	}
	held.Store(true)
	done := make(chan error, 1)
	go func() {
		_, _, err := rt.handleWorkRoutineList(ctx, json.RawMessage(`{"room_id":"room_general"}`))
		done <- err
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("missing filtered request")
	}
	err = rt.store.ConnectHost(ctx, profile.ID)
	close(release)
	if err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatalf("stale request returned %v", err)
	}
	rt.store.ApplyRoutineChange(ctx, old, "late", &api.Routine{ID: "late", RoomID: "room_general"})
	cached, err := rt.store.Cache().ListRoutines(ctx)
	if err != nil || len(cached) != 1 || cached[0].ID != "second" {
		t.Fatalf("wrong host cache %v: %v", cached, err)
	}
}

// An initial /me failure skips connectHost's success path. SSE recovery must
// persist the tenant before the next launch, without an explicit refresh.
func TestRoutineRecoveredColdStart(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dir := os.Getenv("LINGER_TEST_RECOVERY_DIR")
	writer := dir != ""
	if !writer {
		dir = t.TempDir()
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestRoutineRecoveredColdStart$")
		cmd.Env = append(os.Environ(), "GORACE=atexit_sleep_ms=0", "LINGER_TEST_RECOVERY_DIR="+dir)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("writer: %v %s", err, out)
		}
	}
	cfg, _ := json.Marshal(StartConfig{DataDir: dir})
	rt, err := Start(cfg, newFakeHostBridge())
	if err != nil {
		t.Fatal(err)
	}
	if writer {
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatal(err)
		}
		defer srv.Close()
		defer rt.Stop()
		srv.ValidToken = "fixture"
		var me atomic.Int32
		srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
			switch r.URL.Path {
			case "/v0/me":
				if me.Add(1) == 1 {
					w.WriteHeader(http.StatusServiceUnavailable)
					return true
				}
			case "/v0/rooms/room_general/routines":
				fmt.Fprint(w, `{"items":[{"id":"saved","room_id":"room_general","name":"apricots"}]}`)
				return true
			}
			return false
		})
		err = rt.store.ConfigurePreviewHost(ctx, srv.URL, srv.ValidToken, "", true)
		var initial *api.APIError
		if !errors.As(err, &initial) || initial.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("expected initial 503, got %v", err)
		}
		for deadline := time.Now().Add(4 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
			snap := rt.store.Snapshot()
			if snap.TenantID == srv.TenantID && len(snap.Routines) == 1 && me.Load() >= 2 {
				// The snapshot can precede the SQLite transaction. Stop only
				// after the source page used by offline hydration is durable.
				cs := rt.store.Cache()
				if cs == nil {
					t.Fatal("recovered without a workspace cache")
				}
				pages, err := cs.RoutinePages(ctx, srv.TenantID)
				if err != nil {
					t.Fatal(err)
				}
				if items := pages["room_general"]; len(items) == 1 && items[0].ID == "saved" {
					return
				}
			}
		}
		t.Fatal("SSE did not recover and persist the authorized routine")
	}
	defer rt.Stop()
	profile, ok := rt.cfgStore.ActiveHost()
	if !ok {
		t.Fatal("missing saved host")
	}
	if err := rt.cfgStore.SaveSecret(profile.ID, "fixture"); err != nil {
		t.Fatal(err)
	}
	rt.store.SetOnline(false)
	if err := rt.store.ConnectHost(ctx, profile.ID); err == nil {
		t.Fatal("expected offline launch")
	}
	list := dispatchWorkTestAction[WorkRoutineListResultDTO](t, rt, "work.routine.list", nil)
	hits := dispatchWorkTestAction[SearchResultsDTO](t, rt, "search.query", map[string]string{"query": "apricots"})
	if profile.TenantID != "ten_1" || !list.Offline || len(list.Items) != 1 || list.Items[0].ID != "saved" || len(hits.Results) != 1 {
		t.Fatalf("saved tenant=%q, offline=%t routines=%v hits=%d", profile.TenantID, list.Offline, list.Items, len(hits.Results))
	}
}
