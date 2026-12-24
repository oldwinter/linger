package state_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

type fakePushProvider struct {
	mu      sync.Mutex
	onToken func(string)
	onMsg   func([]byte)
	onOpen  func([]byte)
}

func (f *fakePushProvider) Configure(context.Context, pushbridge.FirebaseConfig) error { return nil }
func (f *fakePushProvider) Register(context.Context) (string, error) {
	return "ExpoPushToken[synthetic_push_tok_123456]", nil
}
func (f *fakePushProvider) OnToken(fn func(string)) func() {
	f.mu.Lock()
	f.onToken = fn
	f.mu.Unlock()
	return func() {}
}
func (f *fakePushProvider) OnMessage(fn func([]byte)) func() {
	f.mu.Lock()
	f.onMsg = fn
	f.mu.Unlock()
	return func() {}
}
func (f *fakePushProvider) OnOpened(fn func([]byte)) func() {
	f.mu.Lock()
	f.onOpen = fn
	f.mu.Unlock()
	return func() {}
}
func (f *fakePushProvider) emitMessage(data []byte) {
	f.mu.Lock()
	cb := f.onMsg
	f.mu.Unlock()
	if cb != nil {
		cb(data)
	}
}

func TestStaleAsyncWritesCannotLeakAcrossWorkspaceSwitch(t *testing.T) {
	srvA, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer A: %v", err)
	}
	defer srvA.Close()
	srvA.HostID = "host_stale_a"
	srvA.HostName = "Host A"
	srvA.SeedAllFixtures()

	srvB, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer B: %v", err)
	}
	defer srvB.Close()
	srvB.HostID = "host_stale_b"
	srvB.HostName = "Host B"
	srvB.SeedAllFixtures()

	cloudEntered := make(chan struct{})
	sourceEntered := make(chan struct{})
	pushEntered := make(chan struct{})
	releaseA := make(chan struct{})
	var cloudOnce, sourceOnce, pushOnce sync.Once

	srvA.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		switch {
		case r.URL.Path == "/v0/tenants/"+srvA.TenantID+"/companion/status":
			cloudOnce.Do(func() { close(cloudEntered) })
			<-releaseA
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"available":true,"mode":"official","device_name":"HOST_A_SECRET_DEVICE","configured":true,"authenticated":true}`))
			return true
		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/"+srvA.TenantID+"/local-computers/comp_stale_a/model-source":
			sourceOnce.Do(func() { close(sourceEntered) })
			<-releaseA
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"computer_id":"comp_stale_a","online":true}`))
			return true
		}
		return false
	})

	srvB.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/v0/tenants/"+srvB.TenantID+"/companion/status" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"available":true,"mode":"official","device_name":"HOST_B_DEVICE","configured":true,"authenticated":true}`))
			return true
		}
		return false
	})

	var pushSrvHits atomic.Int32
	pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if pushSrvHits.Add(1) == 1 {
			pushOnce.Do(func() { close(pushEntered) })
			<-releaseA
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(api.PushGrantResponse{
			Grant:     "sealed_host_a_grant",
			ExpiresAt: "2030-01-01T00:00:00Z",
		})
	}))
	defer pushSrv.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	if err := cfgStore.SaveDevicePushToken("ExpoPushToken[synthetic_stale_push_tok_1234]"); err != nil {
		t.Fatal(err)
	}
	hostA := config.HostProfile{
		ID:             "host_stale_a",
		Name:           "Host A",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     srvA.URL,
		TLS:            true,
		TLSFingerprint: srvA.Fingerprint,
		RelayHostID:    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		PushEnabled:    true,
		PushServiceURL: pushSrv.URL,
		AddedAt:        time.Unix(10, 0).UTC(),
	}
	hostB := config.HostProfile{
		ID:             "host_stale_b",
		Name:           "Host B",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     srvB.URL,
		TLS:            true,
		TLSFingerprint: srvB.Fingerprint,
		RelayHostID:    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		PushEnabled:    false,
		PushServiceURL: pushSrv.URL,
		AddedAt:        time.Unix(20, 0).UTC(),
	}
	if err := cfgStore.UpsertHost(hostA); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.SaveSecret(hostA.ID, srvA.ValidToken); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.UpsertHost(hostB); err != nil {
		t.Fatal(err)
	}
	if err := cfgStore.SaveSecret(hostB.ID, srvB.ValidToken); err != nil {
		t.Fatal(err)
	}

	store := state.NewAppStore(state.Options{
		ConfigStore:    cfgStore,
		DataDir:        t.TempDir(),
		PushHTTPClient: pushSrv.Client(),
	})
	defer store.Close()

	if err := store.ConnectHost(context.Background(), hostA.ID); err != nil {
		t.Fatalf("ConnectHost A: %v", err)
	}

	var wg sync.WaitGroup
	var cloudErr, sourceErr, pushErr error
	wg.Add(3)
	go func() {
		defer wg.Done()
		_, cloudErr = store.FetchCompanionCloudStatus(context.Background())
	}()
	go func() {
		defer wg.Done()
		_, sourceErr = store.SwitchModelSource(context.Background(), "comp_stale_a", api.ModelSourceSwitchRequest{Mode: "byok"})
	}()
	go func() {
		defer wg.Done()
		_, pushErr = store.SyncPushGrant(context.Background())
	}()

	for name, ch := range map[string]chan struct{}{
		"companion status": cloudEntered,
		"model source":     sourceEntered,
		"push grant":       pushEntered,
	} {
		select {
		case <-ch:
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for Host A %s request", name)
		}
	}

	// Switch to Host B while all three Host A writes are blocked in flight.
	if err := store.ConnectHost(context.Background(), hostB.ID); err != nil {
		t.Fatalf("ConnectHost B: %v", err)
	}
	if _, err := store.FetchCompanionCloudStatus(context.Background()); err != nil {
		t.Fatalf("FetchCompanionCloudStatus B: %v", err)
	}

	close(releaseA)
	wg.Wait()

	if !errors.Is(cloudErr, context.Canceled) {
		t.Fatalf("stale FetchCompanionCloudStatus err=%v, want context.Canceled", cloudErr)
	}
	if !errors.Is(sourceErr, context.Canceled) {
		t.Fatalf("stale SwitchModelSource err=%v, want context.Canceled", sourceErr)
	}
	if !errors.Is(pushErr, context.Canceled) {
		t.Fatalf("stale SyncPushGrant err=%v, want context.Canceled", pushErr)
	}

	snap := store.Snapshot()
	if snap.CompanionCloudStatus == nil || snap.CompanionCloudStatus.DeviceName != "HOST_B_DEVICE" {
		t.Fatalf("Host B CompanionCloudStatus clobbered by stale Host A write: %+v", snap.CompanionCloudStatus)
	}
	if snap.ModelSource != nil && snap.ModelSource.ComputerID == "comp_stale_a" {
		t.Fatalf("Host B ModelSource clobbered by stale Host A write: %+v", snap.ModelSource)
	}
	if snap.PushStatus.GrantActive || snap.PushStatus.GrantExpiresAt != "" {
		t.Fatalf("Host B PushStatus polluted by stale Host A push grant: %+v", snap.PushStatus)
	}
}

func TestPushStatusAndLiveHandoffIsolatedAcrossWorkspaces(t *testing.T) {
	srvA, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer A: %v", err)
	}
	defer srvA.Close()
	srvA.HostID = "host_push_a"
	srvA.HostName = "Host Push A"
	srvA.SeedAllFixtures()

	srvA.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/v0/me/phone/push-grant" || r.URL.Path == "/v0/me/phone/push-preferences" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
			return true
		}
		return false
	})

	srvB, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer B: %v", err)
	}
	defer srvB.Close()
	srvB.HostID = "host_push_b"
	srvB.HostName = "Host Push B"
	srvB.SeedAllFixtures()

	pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(api.PushGrantResponse{
			Grant:     "sealed_grant_iso_12345",
			ExpiresAt: "2031-01-01T00:00:00Z",
		})
	}))
	defer pushSrv.Close()

	prov := &fakePushProvider{}
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	if err := cfgStore.SaveDevicePushToken("ExpoPushToken[synthetic_iso_push_tok_987654]"); err != nil {
		t.Fatal(err)
	}
	const relayHostIDA = "11111111111111111111111111111111"
	const relayHostIDB = "22222222222222222222222222222222"
	hostA := config.HostProfile{
		ID:             "host_push_a",
		Name:           "Host Push A",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     srvA.URL,
		TLS:            true,
		TLSFingerprint: srvA.Fingerprint,
		RelayHostID:    relayHostIDA,
		PushEnabled:    true,
		PushServiceURL: pushSrv.URL,
		AddedAt:        time.Unix(100, 0).UTC(),
	}
	hostB := config.HostProfile{
		ID:             "host_push_b",
		Name:           "Host Push B",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     srvB.URL,
		TLS:            true,
		TLSFingerprint: srvB.Fingerprint,
		RelayHostID:    relayHostIDB,
		PushEnabled:    false,
		PushServiceURL: pushSrv.URL,
		AddedAt:        time.Unix(200, 0).UTC(),
	}
	_ = cfgStore.UpsertHost(hostA)
	_ = cfgStore.SaveSecret(hostA.ID, srvA.ValidToken)
	_ = cfgStore.UpsertHost(hostB)
	_ = cfgStore.SaveSecret(hostB.ID, srvB.ValidToken)

	store := state.NewAppStore(state.Options{
		ConfigStore:    cfgStore,
		DataDir:        t.TempDir(),
		PushProvider:   prov,
		PushHTTPClient: pushSrv.Client(),
	})
	defer store.Close()
	store.StartPushBridge()

	if err := store.ConnectHost(context.Background(), hostA.ID); err != nil {
		t.Fatalf("ConnectHost A: %v", err)
	}
	if st, err := store.SyncPushGrant(context.Background()); err != nil || !st.GrantActive {
		t.Fatalf("SyncPushGrant A failed: st=%+v err=%v", st, err)
	}
	const apnsLAToken = "apns-la:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	if _, err := store.SyncLiveActivityGrant(context.Background(), api.LiveActivityTokenKindPushToStart, apnsLAToken, "", nil); err != nil {
		t.Fatalf("SyncLiveActivityGrant A: %v", err)
	}
	if !store.Snapshot().PushStatus.LiveActivityGrantActive {
		t.Fatalf("expected Host A LiveActivityGrantActive=true")
	}

	// Activate Host A live handoff.
	store.UpdateLiveHandoff(pushbridge.LiveActivityPushPayload{
		Kind:              pushbridge.KindLiveActivity,
		Event:             pushbridge.LiveActivityEventStart,
		Timestamp:         1000,
		HostID:            relayHostIDA,
		RoomID:            "room_a",
		ActiveCount:       1,
		PrimaryAgentLabel: "Agent A",
		State:             "working",
		RiskTier:          "none",
	})
	if lh := store.Snapshot().LiveHandoff; lh == nil || lh.Payload.PrimaryAgentLabel != "Agent A" {
		t.Fatalf("expected Host A LiveHandoff active, got %+v", lh)
	}

	// Switch to Host B: push grant status AND live handoff MUST reset immediately.
	if err := store.ConnectHost(context.Background(), hostB.ID); err != nil {
		t.Fatalf("ConnectHost B: %v", err)
	}
	snapB := store.Snapshot()
	if snapB.PushStatus.GrantActive || snapB.PushStatus.LiveActivityGrantActive || snapB.PushStatus.ServiceURL != "" {
		t.Fatalf("Host A push status leaked into Host B: %+v", snapB.PushStatus)
	}
	if snapB.LiveHandoff != nil {
		t.Fatalf("Host A LiveHandoff leaked into Host B: %+v", snapB.LiveHandoff)
	}

	// Late Live Activity push for Host A delivered through OS push provider must NOT appear in Host B.
	rawHostAPush, _ := json.Marshal(map[string]any{
		"kind":                pushbridge.KindLiveActivity,
		"event":               pushbridge.LiveActivityEventUpdate,
		"timestamp":           2000,
		"host_id":             relayHostIDA,
		"room_id":             "room_a",
		"active_count":        2,
		"primary_agent_label": "Secret Host A",
		"state":               "working",
		"risk_tier":           "none",
	})
	prov.emitMessage(rawHostAPush)
	if lh := store.Snapshot().LiveHandoff; lh != nil {
		t.Fatalf("cross-host push provider LiveHandoff leaked into Host B: %+v", lh)
	}

	// Direct UpdateLiveHandoff for Host A while on Host B must also be rejected.
	if got := store.UpdateLiveHandoff(pushbridge.LiveActivityPushPayload{
		Kind:              pushbridge.KindLiveActivity,
		Event:             pushbridge.LiveActivityEventStart,
		Timestamp:         2001,
		HostID:            relayHostIDA,
		RoomID:            "room_a",
		ActiveCount:       1,
		PrimaryAgentLabel: "Secret Host A Direct",
		State:             "working",
		RiskTier:          "none",
	}); got != nil || store.Snapshot().LiveHandoff != nil {
		t.Fatalf("direct UpdateLiveHandoff for Host A leaked into Host B: ret=%+v snap=%+v", got, store.Snapshot().LiveHandoff)
	}

	// Valid LiveHandoff for Host B succeeds, and ClearLiveHandoff(hostB) clears cleanly without falling back to Host A.
	store.UpdateLiveHandoff(pushbridge.LiveActivityPushPayload{
		Kind:              pushbridge.KindLiveActivity,
		Event:             pushbridge.LiveActivityEventStart,
		Timestamp:         2002,
		HostID:            relayHostIDB,
		RoomID:            "room_b",
		ActiveCount:       1,
		PrimaryAgentLabel: "Agent B",
		State:             "working",
		RiskTier:          "none",
	})
	if lh := store.Snapshot().LiveHandoff; lh == nil || lh.Payload.PrimaryAgentLabel != "Agent B" {
		t.Fatalf("expected Host B LiveHandoff active, got %+v", lh)
	}
	store.ClearLiveHandoff(relayHostIDB)
	if lh := store.Snapshot().LiveHandoff; lh != nil {
		t.Fatalf("ClearLiveHandoff(Host B) fell back to another host: %+v", lh)
	}
}

func TestRoomOrganizationBiometricLockAndNoHostDemoCompatibility(t *testing.T) {
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	prefs := config.NewMemoryPreferencesBackend()
	secrets := config.NewMemorySecretsBackend()
	cfgStore := config.NewStore(prefs, secrets)

	// 1. Connect and persist a verified host/account room organization.
	store1 := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	if err := store1.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	if _, err := store1.CreateRoomCustomSection("Private Section", "room_ops"); err != nil {
		t.Fatalf("CreateRoomCustomSection: %v", err)
	}
	if err := store1.SetBiometricPreference(true); err != nil {
		t.Fatalf("SetBiometricPreference: %v", err)
	}
	store1.Close()

	// 2. Cold-start with BiometricLock=true (workspaceGen == 0): must NOT leak or allow mutating locked org!
	lockedStore := state.NewAppStore(state.Options{
		ConfigStore: config.NewStore(prefs, secrets),
		DataDir:     t.TempDir(),
	})
	defer lockedStore.Close()
	if !lockedStore.IsBiometricLocked() {
		t.Fatal("expected cold-start store to be biometric locked")
	}
	if got := lockedStore.RoomOrganization(); !config.IsDefaultRoomSidebarOrganization(got) {
		t.Fatalf("cold-start biometric locked store leaked RoomOrganization: %+v", got)
	}
	if _, err := lockedStore.CreateRoomCustomSection("Injected", ""); err == nil {
		t.Fatal("expected cold-start biometric locked store to reject room-org mutation")
	}

	// Unlock and connect restores the persisted verified organization.
	lockedStore.SetBiometricLocked(false)
	if err := lockedStore.ConnectHost(context.Background(), "preview_host"); err != nil {
		t.Fatalf("ConnectHost after unlock: %v", err)
	}
	if got := lockedStore.RoomOrganization(); len(got.CustomSections) != 1 || got.CustomSections[0].Name != "Private Section" {
		t.Fatalf("expected persisted org after unlock+connect, got %+v", got)
	}

	// Locking while connected hides and blocks room-org mutations again.
	lockedStore.SetBiometricLocked(true)
	if got := lockedStore.RoomOrganization(); !config.IsDefaultRoomSidebarOrganization(got) {
		t.Fatalf("connected biometric locked store leaked RoomOrganization: %+v", got)
	}
	if _, err := lockedStore.CreateRoomCustomSection("Locked Connected Edit", ""); err == nil {
		t.Fatal("expected connected biometric locked store to reject room-org mutation")
	}
	lockedStore.SetBiometricLocked(false)

	// 3. Disconnecting while host remains active (workspaceGen > 0, Scope == "") hides and blocks host org mutations.
	lockedStore.Disconnect()
	if got := lockedStore.RoomOrganization(); !config.IsDefaultRoomSidebarOrganization(got) {
		t.Fatalf("disconnected host leaked RoomOrganization: %+v", got)
	}
	if _, err := lockedStore.CreateRoomCustomSection("Disconnected Edit", ""); err == nil {
		t.Fatal("expected disconnected host to reject room-org mutation")
	}

	// 4. Unpairing the only host leaves no active host (workspaceGen > 0, no ActiveHost):
	// unscoped demo / no-host room organization must continue working without touching the removed host's scope.
	if err := lockedStore.UnpairHost(context.Background(), "preview_host"); err != nil {
		t.Fatalf("UnpairHost: %v", err)
	}
	if _, err := lockedStore.CreateRoomCustomSection("Demo Group", "demo_room_1"); err != nil {
		t.Fatalf("no-host demo CreateRoomCustomSection failed after UnpairHost: %v", err)
	}
	if got := lockedStore.RoomOrganization(); len(got.CustomSections) != 1 || got.CustomSections[0].Name != "Demo Group" {
		t.Fatalf("expected unscoped demo org after UnpairHost, got %+v", got)
	}
}
