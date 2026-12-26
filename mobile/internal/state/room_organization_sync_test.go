package state_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func waitForCondition(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func TestRoomOrgCloudSyncHydratesServerStateAndPersistsLocally(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	srv.SeedSidebarOrganization("ten_1", api.RoomSidebarOrganization{
		SortMode:    "manual",
		PinnedOrder: []string{"room_general"},
		ManualOrder: []string{"room_ops", "room_dm_scout"},
		CustomSections: []api.RoomSidebarCustomSection{
			{ID: "sec_release", Name: "Release Ops", RoomIDs: []string{"room_ops"}},
		},
		CollapsedSections: map[string]bool{
			"custom:sec_release": true,
		},
	}, "2026-12-05T10:00:00Z")

	prefs := config.NewMemoryPreferencesBackend()
	secrets := config.NewMemorySecretsBackend()
	cfgStore := config.NewStore(prefs, secrets)

	var notifyCount atomic.Int32
	store := state.NewAppStore(state.Options{
		ConfigStore:         cfgStore,
		DataDir:             t.TempDir(),
		OnNotify:            func() { notifyCount.Add(1) },
		RoomOrgSyncDebounce: 30 * time.Millisecond,
	})
	defer store.Close()

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	waitForCondition(t, 2*time.Second, "cloud sidebar organization hydration", func() bool {
		org := store.RoomOrganization()
		return org.SortMode == config.RoomSortModeManual &&
			len(org.CustomSections) == 1 &&
			org.CustomSections[0].ID == "sec_release"
	})

	snap := store.Snapshot()
	if snap.TransientError != "" {
		t.Fatalf("unexpected transient error: %q", snap.TransientError)
	}
	got := snap.RoomOrganization
	if got.SortMode != config.RoomSortModeManual ||
		fmt.Sprint(got.PinnedOrder) != "[room_general]" ||
		fmt.Sprint(got.ManualOrder) != "[room_ops room_dm_scout]" ||
		len(got.CustomSections) != 1 || got.CustomSections[0].Name != "Release Ops" ||
		!got.CollapsedSections["custom:sec_release"] {
		t.Fatalf("hydrated RoomOrganization mismatch: %+v", got)
	}
	if notifyCount.Load() == 0 {
		t.Fatal("expected cloud hydration to trigger OnNotify")
	}

	// Verify cold-start hides host organization until a verified workspace lease is acquired,
	// and restores persisted local organization once reconnected.
	reloadedStore := state.NewAppStore(state.Options{
		ConfigStore: config.NewStore(prefs, secrets),
		DataDir:     t.TempDir(),
	})
	defer reloadedStore.Close()
	if cold := reloadedStore.RoomOrganization(); !config.IsDefaultRoomSidebarOrganization(cold) {
		t.Fatalf("cold-start before ConnectHost exposed host RoomOrganization: %+v", cold)
	}
	if err := reloadedStore.ConnectHost(context.Background(), "preview_host"); err != nil {
		t.Fatalf("reloadedStore.ConnectHost: %v", err)
	}
	reloaded := reloadedStore.RoomOrganization()
	if !config.RoomSidebarOrganizationsEqual(got, reloaded) {
		t.Fatalf("reloaded local RoomOrganization = %+v, want %+v", reloaded, got)
	}
}

func TestRoomOrgCloudSyncIgnoresLegacyHostOnlyOrganization(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	var putCount atomic.Int32
	srv.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPut && r.URL.Path == "/v0/tenants/ten_1/sidebar-organization" {
			putCount.Add(1)
		}
		return false
	})

	prefs := config.NewMemoryPreferencesBackend()
	secrets := config.NewMemorySecretsBackend()
	cfgStore := config.NewStore(prefs, secrets)

	// Pre-populate legacy local host-only organization before connecting (simulating pre-cloud-sync user).
	legacyOrg := config.RoomSidebarOrganization{
		SortMode:    config.RoomSortModeRunningFirst,
		PinnedOrder: []string{"room_general"},
		ManualOrder: []string{"room_dm_scout", "room_ops"},
		CustomSections: []config.RoomCustomSection{
			{ID: "sec_legacy", Name: "Legacy Group", RoomIDs: []string{"room_ops"}},
		},
		CollapsedSections: map[string]bool{
			"custom:sec_legacy": true,
		},
	}
	if err := cfgStore.SetRoomSidebarOrganization(config.RoomOrganizationScopeKey("preview_host", ""), legacyOrg); err != nil {
		t.Fatalf("seed legacy local org: %v", err)
	}

	store := state.NewAppStore(state.Options{
		ConfigStore:         cfgStore,
		DataDir:             t.TempDir(),
		RoomOrgSyncDebounce: 15 * time.Millisecond,
	})
	defer store.Close()

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	// A host-only key belongs to an unknown owner and must not hydrate or upload
	// into the verified account's workspace.
	time.Sleep(50 * time.Millisecond)
	if got := store.RoomOrganization(); !config.RoomSidebarOrganizationsEqual(got, config.DefaultRoomSidebarOrganization()) {
		t.Fatalf("legacy host-only organization was read into the account workspace: %+v", got)
	}
	if gotPuts := putCount.Load(); gotPuts != 0 {
		t.Fatalf("expected no upload for an unowned legacy host-only key, got %d", gotPuts)
	}

	// Subsequent refresh still cannot claim the unowned host-only key.
	if err := store.RefreshActiveHost(context.Background()); err != nil {
		t.Fatalf("second RefreshActiveHost: %v", err)
	}
	time.Sleep(45 * time.Millisecond)
	if gotPuts := putCount.Load(); gotPuts != 0 {
		t.Fatalf("expected no upload after refresh for an unowned legacy host-only key, got %d", gotPuts)
	}
}

func TestRoomOrgCloudSyncSkipsUploadWhenBothServerAndLocalAreDefault(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	var getCount, putCount atomic.Int32
	srv.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/v0/tenants/ten_1/sidebar-organization" {
			if r.Method == http.MethodGet {
				getCount.Add(1)
			} else if r.Method == http.MethodPut {
				putCount.Add(1)
			}
		}
		return false
	})

	store := state.NewAppStore(state.Options{
		ConfigStore:         config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend()),
		DataDir:             t.TempDir(),
		RoomOrgSyncDebounce: 30 * time.Millisecond,
	})
	defer store.Close()

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	waitForCondition(t, 2*time.Second, "initial GET sidebar-organization", func() bool {
		return getCount.Load() >= 1
	})
	time.Sleep(45 * time.Millisecond)
	if putCount.Load() != 0 {
		t.Fatalf("expected 0 PUTs when both cloud and local are default, got %d", putCount.Load())
	}
}

func TestRoomOrgCloudSyncDebouncesRapidEditsAndIncludesPinOrder(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	var getCount, putCount atomic.Int32
	srv.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/v0/tenants/ten_1/sidebar-organization" {
			switch r.Method {
			case http.MethodGet:
				getCount.Add(1)
			case http.MethodPut:
				putCount.Add(1)
			}
		}
		return false
	})

	store := state.NewAppStore(state.Options{
		ConfigStore:         config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend()),
		DataDir:             t.TempDir(),
		RoomOrgSyncDebounce: 50 * time.Millisecond,
	})
	defer store.Close()

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	waitForCondition(t, 2*time.Second, "initial GET", func() bool {
		return getCount.Load() >= 1
	})

	// Fire 6 rapid edits well within the 120ms debounce window.
	if err := store.SetRoomSortMode(config.RoomSortModeManual, []string{"room_dm_scout", "room_ops"}); err != nil {
		t.Fatalf("SetRoomSortMode: %v", err)
	}
	sec, err := store.CreateRoomCustomSection("Priority", "room_ops")
	if err != nil {
		t.Fatalf("CreateRoomCustomSection: %v", err)
	}
	if err := store.RenameRoomCustomSection(sec.ID, "Top Priority"); err != nil {
		t.Fatalf("RenameRoomCustomSection: %v", err)
	}
	if _, err := store.MoveRoomInSection(state.MoveRoomParams{
		RoomID:                "room_ops",
		SectionKind:           state.SectionKindAll,
		SectionRoomIDs:        []string{"room_dm_scout", "room_ops"},
		AllVisibleUnpinnedIDs: []string{"room_dm_scout", "room_ops"},
		Direction:             "up",
	}); err != nil {
		t.Fatalf("MoveRoomInSection: %v", err)
	}
	if err := store.AssignRoomToCustomSection("room_dm_scout", sec.ID); err != nil {
		t.Fatalf("AssignRoomToCustomSection: %v", err)
	}
	if err := store.ToggleRoomSectionCollapsed(config.CustomSectionKey(sec.ID)); err != nil {
		t.Fatalf("ToggleRoomSectionCollapsed: %v", err)
	}

	// Local state updates synchronously right away before any PUT hits the wire.
	localNow := store.RoomOrganization()
	if localNow.SortMode != config.RoomSortModeManual ||
		len(localNow.CustomSections) != 1 ||
		localNow.CustomSections[0].Name != "Top Priority" ||
		!localNow.CollapsedSections[config.CustomSectionKey(sec.ID)] {
		t.Fatalf("local optimistic state mismatch: %+v", localNow)
	}
	if putCount.Load() != 0 {
		t.Fatalf("expected debounced PUT to wait before firing, got %d immediate PUTs", putCount.Load())
	}

	waitForCondition(t, 2*time.Second, "coalesced debounced PUT", func() bool {
		return putCount.Load() >= 1 && srv.SidebarOrganization("ten_1").UpdatedAt != ""
	})
	time.Sleep(75 * time.Millisecond)

	if got := putCount.Load(); got != 1 {
		t.Fatalf("expected 6 rapid edits to coalesce into 1 PUT, got %d", got)
	}
	cloud := srv.SidebarOrganization("ten_1")
	if cloud.Organization.SortMode != "manual" ||
		fmt.Sprint(cloud.Organization.ManualOrder) != "[room_ops room_dm_scout]" ||
		len(cloud.Organization.CustomSections) != 1 ||
		cloud.Organization.CustomSections[0].Name != "Top Priority" ||
		fmt.Sprint(cloud.Organization.CustomSections[0].RoomIDs) != "[room_dm_scout]" ||
		!cloud.Organization.CollapsedSections[config.CustomSectionKey(sec.ID)] {
		t.Fatalf("coalesced cloud payload mismatch: %+v", cloud)
	}

	// Pinning with an existing PinnedOrder also syncs updated pinned_order via debounced PUT.
	cur := store.RoomOrganization()
	cur.PinnedOrder = []string{"room_ops"}
	if err := store.SetRoomOrganization(cur); err != nil {
		t.Fatalf("SetRoomOrganization pinned seed: %v", err)
	}
	waitForCondition(t, 2*time.Second, "second PUT for pinned seed", func() bool {
		return putCount.Load() >= 2
	})
	if err := store.ToggleRoomPin(context.Background(), "room_general", true); err != nil {
		t.Fatalf("ToggleRoomPin: %v", err)
	}
	waitForCondition(t, 2*time.Second, "third PUT after ToggleRoomPin", func() bool {
		return fmt.Sprint(srv.SidebarOrganization("ten_1").Organization.PinnedOrder) == "[room_general room_ops]"
	})
}

func TestRoomOrgCloudSyncStaleGetNeverRollsBackNewerLocalEdit(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	srv.SeedSidebarOrganization("ten_1", api.RoomSidebarOrganization{
		SortMode: "running-first",
	}, "2026-12-05T08:00:00Z")

	getStarted := make(chan struct{})
	releaseGet := make(chan struct{})
	var getOnce sync.Once
	var putCount atomic.Int32

	srv.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/v0/tenants/ten_1/sidebar-organization" {
			if r.Method == http.MethodGet {
				getOnce.Do(func() {
					close(getStarted)
					select {
					case <-releaseGet:
					case <-r.Context().Done():
					}
				})
			} else if r.Method == http.MethodPut {
				putCount.Add(1)
			}
		}
		return false
	})

	store := state.NewAppStore(state.Options{
		ConfigStore:         config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend()),
		DataDir:             t.TempDir(),
		RoomOrgSyncDebounce: 20 * time.Millisecond,
	})
	defer store.Close()

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	select {
	case <-getStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial GET to reach server")
	}

	// While initial GET is still in flight, user switches to manual mode locally.
	if err := store.SetRoomSortMode(config.RoomSortModeManual, []string{"room_ops", "room_dm_scout"}); err != nil {
		t.Fatalf("SetRoomSortMode: %v", err)
	}

	// Release slow GET (returning older "running-first"): must NOT clobber newer "manual"!
	close(releaseGet)

	waitForCondition(t, 2*time.Second, "debounced PUT after stale GET", func() bool {
		return putCount.Load() >= 1 && srv.SidebarOrganization("ten_1").Organization.SortMode == "manual"
	})
	time.Sleep(40 * time.Millisecond)

	if got := store.RoomOrganization().SortMode; got != config.RoomSortModeManual {
		t.Fatalf("stale GET overwrote newer local edit: got %q, want manual", got)
	}
	if gotCloud := srv.SidebarOrganization("ten_1").Organization.SortMode; gotCloud != "manual" {
		t.Fatalf("cloud state = %q, want manual", gotCloud)
	}
}

func TestRoomOrgCloudSyncInFlightPutNeverRollsBackNewerLocalEditAndConverges(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	firstPutStarted := make(chan struct{})
	releaseFirstPut := make(chan struct{})
	var (
		mu       sync.Mutex
		putModes []string
		getCount atomic.Int32
	)

	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/v0/tenants/ten_1/sidebar-organization" {
			return false
		}
		if r.Method == http.MethodGet {
			getCount.Add(1)
			return false
		}
		if r.Method != http.MethodPut {
			return false
		}
		var body api.UpdateRoomSidebarOrganizationRequest
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return true
		}
		mu.Lock()
		putNum := len(putModes) + 1
		putModes = append(putModes, body.Organization.SortMode)
		mu.Unlock()

		if putNum == 1 {
			close(firstPutStarted)
			select {
			case <-releaseFirstPut:
			case <-r.Context().Done():
				return true
			}
			// Return a deliberately server-modified payload for PUT #1 to prove
			// PUT #1's stale response cannot roll back Edit #2!
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.RoomSidebarOrganizationState{
				Organization: api.RoomSidebarOrganization{
					SortMode:          "running-first",
					PinnedOrder:       []string{"stale_from_put_1"},
					ManualOrder:       []string{},
					CustomSections:    []api.RoomSidebarCustomSection{},
					CollapsedSections: map[string]bool{},
				},
				UpdatedAt: "2026-12-05T10:01:00Z",
			})
			return true
		}

		// Second PUT writes through cleanly to FakeServer state.
		srv.SeedSidebarOrganization("ten_1", body.Organization, "2026-12-05T10:02:00Z")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(srv.SidebarOrganization("ten_1"))
		return true
	})

	store := state.NewAppStore(state.Options{
		ConfigStore:         config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend()),
		DataDir:             t.TempDir(),
		RoomOrgSyncDebounce: 15 * time.Millisecond,
	})
	defer store.Close()

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	waitForCondition(t, 2*time.Second, "initial GET", func() bool {
		return getCount.Load() >= 1
	})

	// Edit #1 -> triggers PUT #1 ("running-first"), which blocks on firstPutStarted.
	if err := store.SetRoomSortMode(config.RoomSortModeRunningFirst, nil); err != nil {
		t.Fatalf("Edit #1: %v", err)
	}
	select {
	case <-firstPutStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for PUT #1 to start")
	}

	// While PUT #1 is in flight, Edit #2 changes sort_mode to "manual" with custom order
	// and waits past the 15ms debounce window so rerun flag latches.
	if err := store.SetRoomSortMode(config.RoomSortModeManual, []string{"room_ops", "room_dm_scout"}); err != nil {
		t.Fatalf("Edit #2: %v", err)
	}
	time.Sleep(35 * time.Millisecond)

	// Release slow PUT #1: client MUST ignore PUT #1's stale response and immediately
	// dispatch PUT #2 with Edit #2 so both local and server converge to "manual"!
	close(releaseFirstPut)

	waitForCondition(t, 2*time.Second, "PUT #2 convergence to manual", func() bool {
		return srv.SidebarOrganization("ten_1").Organization.SortMode == "manual"
	})

	localFinal := store.RoomOrganization()
	if localFinal.SortMode != config.RoomSortModeManual ||
		len(localFinal.PinnedOrder) != 0 ||
		fmt.Sprint(localFinal.ManualOrder) != "[room_ops room_dm_scout]" {
		t.Fatalf("local state rolled back or diverged after slow PUT #1: %+v", localFinal)
	}
	mu.Lock()
	gotOrder := append([]string(nil), putModes...)
	mu.Unlock()
	if fmt.Sprint(gotOrder) != "[running-first manual]" {
		t.Fatalf("expected strictly ordered PUT sequence [running-first manual], got %v", gotOrder)
	}
}

func TestRoomOrgCloudSyncGracefulSilentDegradationOn404And501AndForbiddenPath(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name   string
		status int
		code   string
	}{
		{name: "legacy_server_404", status: http.StatusNotFound, code: "NOT_FOUND"},
		{name: "legacy_server_501", status: http.StatusNotImplemented, code: "NOT_IMPLEMENTED"},
		{name: "legacy_gateway_403_forbidden_path", status: http.StatusForbidden, code: "FORBIDDEN_PATH"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			srv, err := testutil.NewFakeServer(true)
			if err != nil {
				t.Fatalf("NewFakeServer: %v", err)
			}
			srv.SeedWaveC1Fixtures()
			defer srv.Close()

			var hits atomic.Int32
			srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
				if r.URL.Path == "/v0/tenants/ten_1/sidebar-organization" {
					hits.Add(1)
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(tc.status)
					_, _ = fmt.Fprintf(w, `{"error":{"code":%q,"message":"not supported"}}`, tc.code)
					return true
				}
				return false
			})

			prefs := config.NewMemoryPreferencesBackend()
			secrets := config.NewMemorySecretsBackend()
			store := state.NewAppStore(state.Options{
				ConfigStore:         config.NewStore(prefs, secrets),
				DataDir:             t.TempDir(),
				RoomOrgSyncDebounce: 30 * time.Millisecond,
			})
			defer store.Close()

			if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
				t.Fatalf("ConfigurePreviewHost: %v", err)
			}
			waitForCondition(t, 2*time.Second, "initial unsupported GET probe", func() bool {
				return hits.Load() >= 1
			})
			// Give GET handler a moment to mark cloud disabled.
			time.Sleep(25 * time.Millisecond)
			hitsAfterInit := hits.Load()

			// Subsequent local edits must succeed silently, persist locally, never set TransientError,
			// and stop spamming unsupported endpoints for the rest of the session.
			if err := store.SetRoomSortMode(config.RoomSortModeRunningFirst, nil); err != nil {
				t.Fatalf("SetRoomSortMode: %v", err)
			}
			if _, err := store.CreateRoomCustomSection("Offline Safe", "room_ops"); err != nil {
				t.Fatalf("CreateRoomCustomSection: %v", err)
			}
			time.Sleep(55 * time.Millisecond)

			snap := store.Snapshot()
			if snap.TransientError != "" {
				t.Fatalf("expected silent degradation with empty TransientError, got %q", snap.TransientError)
			}
			if snap.RoomOrganization.SortMode != config.RoomSortModeRunningFirst || len(snap.RoomOrganization.CustomSections) != 1 {
				t.Fatalf("expected local organization preserved, got %+v", snap.RoomOrganization)
			}
			if hits.Load() != hitsAfterInit {
				t.Fatalf("expected cloud sync to stop spamming after %d %s (hits grew from %d to %d)", tc.status, tc.code, hitsAfterInit, hits.Load())
			}

			// Local persistence remains gated on cold-start and restores once reconnected.
			reloaded := state.NewAppStore(state.Options{
				ConfigStore: config.NewStore(prefs, secrets),
				DataDir:     t.TempDir(),
			})
			defer reloaded.Close()
			if !config.IsDefaultRoomSidebarOrganization(reloaded.RoomOrganization()) {
				t.Fatalf("cold-start before ConnectHost exposed local layout: %+v", reloaded.RoomOrganization())
			}
			if err := reloaded.ConnectHost(context.Background(), "preview_host"); err != nil {
				t.Fatalf("reloaded.ConnectHost: %v", err)
			}
			if reloaded.RoomOrganization().SortMode != config.RoomSortModeRunningFirst {
				t.Fatalf("expected local layout persisted across reload+connect, got %+v", reloaded.RoomOrganization())
			}
		})
	}
}

func TestRoomOrgCloudSyncTransientErrorAndOfflineRecoveryAutoSync(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	var failPut atomic.Bool
	var getCount, putAttempts atomic.Int32
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/v0/tenants/ten_1/sidebar-organization" {
			return false
		}
		if r.Method == http.MethodGet {
			getCount.Add(1)
			return false
		}
		if r.Method == http.MethodPut {
			putAttempts.Add(1)
			if failPut.Load() {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"code":"SERVICE_UNAVAILABLE","message":"temporary network blip"}}`))
				return true
			}
		}
		return false
	})

	store := state.NewAppStore(state.Options{
		ConfigStore:         config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend()),
		DataDir:             t.TempDir(),
		RoomOrgSyncDebounce: 30 * time.Millisecond,
	})
	defer store.Close()

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	waitForCondition(t, 2*time.Second, "initial GET", func() bool {
		return getCount.Load() >= 1
	})

	// 1. Transient 503 failure on PUT: silent degradation, no UI error banner, local layout intact.
	failPut.Store(true)
	if err := store.SetRoomSortMode(config.RoomSortModeRunningFirst, nil); err != nil {
		t.Fatalf("SetRoomSortMode during outage: %v", err)
	}
	waitForCondition(t, 2*time.Second, "failed PUT attempt", func() bool {
		return putAttempts.Load() >= 1
	})
	time.Sleep(30 * time.Millisecond)

	if snap := store.Snapshot(); snap.TransientError != "" {
		t.Fatalf("expected zero TransientError on transient sync failure, got %q", snap.TransientError)
	}
	if store.RoomOrganization().SortMode != config.RoomSortModeRunningFirst {
		t.Fatalf("local organization lost after failed PUT: %+v", store.RoomOrganization())
	}

	// Server recovers; connectivity recovery (SetOnline(true)) automatically flushes pending edit!
	failPut.Store(false)
	store.SetOnline(true)
	waitForCondition(t, 2*time.Second, "auto-sync retry on recovery", func() bool {
		return srv.SidebarOrganization("ten_1").Organization.SortMode == "running-first"
	})

	// 2. Edit while explicitly offline (SetOnline(false)), then reconnect online -> auto-pushes!
	store.SetOnline(false)
	if _, err := store.CreateRoomCustomSection("Airplane Mode", "room_ops"); err != nil {
		t.Fatalf("CreateRoomCustomSection while offline: %v", err)
	}
	time.Sleep(55 * time.Millisecond)
	if len(srv.SidebarOrganization("ten_1").Organization.CustomSections) != 0 {
		t.Fatal("expected no PUT while offline")
	}

	store.SetOnline(true)
	waitForCondition(t, 2*time.Second, "offline edit auto-sync on SetOnline(true)", func() bool {
		secs := srv.SidebarOrganization("ten_1").Organization.CustomSections
		return len(secs) == 1 && secs[0].Name == "Airplane Mode"
	})

	// 3. Edit while online (arming debounce timer), go offline before timer fires,
	// let timer expire while offline, then return online -> pending edit still flushes!
	if err := store.ToggleRoomSectionCollapsed("pinned"); err != nil {
		t.Fatalf("ToggleRoomSectionCollapsed before offline drop: %v", err)
	}
	store.SetOnline(false)
	time.Sleep(50 * time.Millisecond) // allow 30ms debounce timer to fire while offline
	if srv.SidebarOrganization("ten_1").Organization.CollapsedSections["pinned"] {
		t.Fatal("expected fired debounce timer to skip PUT while offline")
	}
	store.SetOnline(true)
	waitForCondition(t, 2*time.Second, "deferred edit flush after timer fired offline", func() bool {
		return srv.SidebarOrganization("ten_1").Organization.CollapsedSections["pinned"]
	})
}

func TestRoomOrgCloudSyncMultiHostSwitchAndCloseZeroLeak(t *testing.T) {
	srvA, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer A: %v", err)
	}
	srvA.HostID = "host_a"
	srvA.HostName = "Mac A"
	srvA.TenantID = "ten_a"
	srvA.Identity.Account.ID = "acc_a"
	srvA.Identity.Actors[0].TenantID = "ten_a"
	srvA.SeedWaveC1Fixtures()
	defer srvA.Close()

	srvB, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer B: %v", err)
	}
	srvB.HostID = "host_b"
	srvB.HostName = "Mac B"
	srvB.TenantID = "ten_b"
	srvB.Identity.Account.ID = "acc_b"
	srvB.Identity.Actors[0].TenantID = "ten_b"
	srvB.SeedWaveC1Fixtures()
	defer srvB.Close()

	srvB.SeedSidebarOrganization("ten_b", api.RoomSidebarOrganization{
		SortMode:    "manual",
		ManualOrder: []string{"room_ops", "room_dm_scout"},
		CustomSections: []api.RoomSidebarCustomSection{
			{ID: "sec_b", Name: "Host B Cloud", RoomIDs: []string{"room_ops"}},
		},
		CollapsedSections: map[string]bool{"custom:sec_b": true},
	}, "2026-12-05T11:00:00Z")

	var hostAPuts atomic.Int32
	srvA.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/sidebar-organization") {
			hostAPuts.Add(1)
		}
		return false
	})

	prefs := config.NewMemoryPreferencesBackend()
	secrets := config.NewMemorySecretsBackend()
	cfgStore := config.NewStore(prefs, secrets)

	for _, entry := range []struct {
		srv       *testutil.FakeServer
		accountID string
	}{{srvA, ""}, {srvB, "acc_b"}} {
		if err := cfgStore.UpsertHost(config.HostProfile{
			ID:             entry.srv.HostID,
			Name:           entry.srv.HostName,
			Mode:           config.HostModeCompanion,
			PrimaryURL:     entry.srv.URL,
			TLS:            true,
			TLSFingerprint: entry.srv.Fingerprint,
			TenantID:       entry.srv.TenantID,
			AccountID:      entry.accountID,
		}); err != nil {
			t.Fatalf("UpsertHost %s: %v", entry.srv.HostID, err)
		}
		if err := cfgStore.SaveSecret(entry.srv.HostID, entry.srv.ValidToken); err != nil {
			t.Fatalf("SaveSecret %s: %v", entry.srv.HostID, err)
		}
	}

	// Pre-seed local Host B organization under host_b + acc_b
	// to verify instant local-first render on switch without Account A bleeding into Host B.
	if err := cfgStore.SetRoomSidebarOrganization(config.RoomOrganizationScopeKey("host_b", "acc_b"), config.RoomSidebarOrganization{
		SortMode: config.RoomSortModeRunningFirst,
	}); err != nil {
		t.Fatalf("seed local host_b org: %v", err)
	}

	baseGoroutines := runtime.NumGoroutine()

	store := state.NewAppStore(state.Options{
		ConfigStore:         cfgStore,
		DataDir:             t.TempDir(),
		RoomOrgSyncDebounce: 60 * time.Millisecond,
	})

	if err := store.ConnectHost(context.Background(), "host_a"); err != nil {
		t.Fatalf("ConnectHost host_a: %v", err)
	}

	// Edit Host A so a 60ms debounce timer is pending, then immediately switch to Host B!
	if err := store.SetRoomSortMode(config.RoomSortModeManual, []string{"room_dm_scout"}); err != nil {
		t.Fatalf("edit Host A: %v", err)
	}
	if err := store.ConnectHost(context.Background(), "host_b"); err != nil {
		t.Fatalf("ConnectHost host_b: %v", err)
	}

	// Wait past Host A's original 60ms debounce window: Host A's pending timer must have been canceled!
	waitForCondition(t, 2*time.Second, "Host B cloud hydration", func() bool {
		org := store.RoomOrganization()
		return org.SortMode == config.RoomSortModeManual &&
			len(org.CustomSections) == 1 &&
			org.CustomSections[0].ID == "sec_b"
	})
	time.Sleep(95 * time.Millisecond)

	if got := hostAPuts.Load(); got != 0 {
		t.Fatalf("expected Host A pending debounce PUT to be canceled on host switch, got %d PUTs", got)
	}

	// Schedule an edit on Host B and also hold a slow PUT on Host B, then Close() cleanly.
	putGate := make(chan struct{})
	putReached := make(chan struct{})
	var blockOnce sync.Once
	srvB.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/sidebar-organization") {
			blockOnce.Do(func() {
				close(putReached)
				select {
				case <-putGate:
				case <-r.Context().Done():
				}
			})
		}
		return false
	})

	// Use short debounce store for close-under-in-flight-PUT verification.
	store.Close()

	store2 := state.NewAppStore(state.Options{
		ConfigStore:         cfgStore,
		DataDir:             t.TempDir(),
		RoomOrgSyncDebounce: 25 * time.Millisecond,
	})
	if err := store2.ConnectHost(context.Background(), "host_b"); err != nil {
		t.Fatalf("ConnectHost host_b store2: %v", err)
	}
	if err := store2.ToggleRoomSectionCollapsed("pinned"); err != nil {
		t.Fatalf("ToggleRoomSectionCollapsed: %v", err)
	}
	select {
	case <-putReached:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for slow PUT on store2")
	}

	closeDone := make(chan struct{})
	go func() {
		store2.Close()
		close(closeDone)
	}()
	select {
	case <-closeDone:
	case <-time.After(2 * time.Second):
		close(putGate)
		t.Fatal("AppStore.Close() hung while canceling in-flight sidebar org PUT")
	}
	close(putGate)

	// Allow runtime scheduler and HTTP idle connections to settle, then ensure no runaway goroutine leak.
	waitForCondition(t, 2*time.Second, "goroutines settling after Close", func() bool {
		runtime.GC()
		return runtime.NumGoroutine() <= baseGoroutines+12
	})
}
