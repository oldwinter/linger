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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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

type recordingAndroidProgressNotifier struct {
	mu      sync.Mutex
	shown   []pushbridge.AndroidProgressNotification
	cancels []string
}

func (r *recordingAndroidProgressNotifier) ShowOrUpdate(n pushbridge.AndroidProgressNotification) error {
	r.mu.Lock()
	r.shown = append(r.shown, n)
	r.mu.Unlock()
	return nil
}

func (r *recordingAndroidProgressNotifier) Cancel(hostID string) error {
	r.mu.Lock()
	r.cancels = append(r.cancels, hostID)
	r.mu.Unlock()
	return nil
}

func (r *recordingAndroidProgressNotifier) counts() (shown, cancels int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.shown), len(r.cancels)
}

func (r *recordingAndroidProgressNotifier) cancelIDs() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.cancels...)
}

func TestSetSuspendedBiometricLockResetsLiveActivityAndBlocksStaleBeforeReverify(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()
	srv.HostID = "host_la_suspend"
	srv.HostName = "Host LA Suspend"
	srv.SeedAllFixtures()

	var blockMe atomic.Bool
	meEntered := make(chan struct{})
	releaseMe := make(chan struct{})
	var meOnce sync.Once
	var releaseOnce sync.Once
	release := func() {
		releaseOnce.Do(func() { close(releaseMe) })
	}
	defer release()

	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if blockMe.Load() && r.URL.Path == "/v0/me" {
			meOnce.Do(func() { close(meEntered) })
			<-releaseMe
		}
		return false
	})

	const relayHostID = "cccccccccccccccccccccccccccccccc"

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	host := config.HostProfile{
		ID:             "host_la_suspend",
		Name:           "Host LA Suspend",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     srv.URL,
		TLS:            true,
		TLSFingerprint: srv.Fingerprint,
		RelayHostID:    relayHostID,
		AddedAt:        time.Unix(100, 0).UTC(),
	}
	_ = cfgStore.UpsertHost(host)
	_ = cfgStore.SaveSecret(host.ID, srv.ValidToken)

	prov := &fakePushProvider{}
	notifier := &recordingAndroidProgressNotifier{}
	store := state.NewAppStore(state.Options{
		ConfigStore:             cfgStore,
		DataDir:                 t.TempDir(),
		PushProvider:            prov,
		AndroidProgressNotifier: notifier,
	})
	defer store.Close()
	store.StartPushBridge()

	emitLiveActivity := func(ts int64, label string) {
		raw, _ := json.Marshal(map[string]any{
			"kind":                pushbridge.KindLiveActivity,
			"event":               pushbridge.LiveActivityEventStart,
			"timestamp":           ts,
			"host_id":             relayHostID,
			"room_id":             "room_ops",
			"active_count":        1,
			"primary_agent_label": label,
			"state":               "working",
			"risk_tier":           "low",
		})
		prov.emitMessage(raw)
	}

	waitCancels := func(want int) {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for {
			_, c := notifier.counts()
			if c >= want {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for %d AndroidProgressNotifier cancels, got %d", want, c)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}

	if err := store.ConnectHost(context.Background(), host.ID); err != nil {
		t.Fatalf("ConnectHost: %v", err)
	}
	if err := store.SetBiometricPreference(true); err != nil {
		t.Fatalf("SetBiometricPreference(true): %v", err)
	}

	emitLiveActivity(1001, "Pre-Suspend Agent")
	if shown, cancels := notifier.counts(); shown != 1 || cancels != 0 {
		t.Fatalf("expected 1 ShowOrUpdate and 0 cancels before suspend, got shown=%d cancels=%d", shown, cancels)
	}
	if lh := store.Snapshot().LiveHandoff; lh == nil || lh.Payload.PrimaryAgentLabel != "Pre-Suspend Agent" {
		t.Fatalf("expected active LiveHandoff before suspend, got %+v", lh)
	}
	genBeforeSuspend := store.Snapshot().WorkspaceGeneration

	// 1. OS suspend with BiometricLock enabled enters biometric lock, bumps workspaceGen once,
	// clears LiveHandoff, and cancels AndroidProgressNotifier state exactly once.
	store.SetSuspended(true)
	waitCancels(1)

	if !store.IsBiometricLocked() {
		t.Fatal("expected SetSuspended(true) with BiometricLock=true to lock store")
	}
	genLocked := store.Snapshot().WorkspaceGeneration
	if genLocked != genBeforeSuspend+1 {
		t.Fatalf("expected WorkspaceGeneration to advance by 1 on suspend lock (%d -> %d), got %d", genBeforeSuspend, genBeforeSuspend+1, genLocked)
	}
	if lh := store.Snapshot().LiveHandoff; lh != nil {
		t.Fatalf("expected nil LiveHandoff after SetSuspended(true), got %+v", lh)
	}
	if ids := notifier.cancelIDs(); len(ids) != 1 || ids[0] != relayHostID {
		t.Fatalf("expected single AndroidProgressNotifier cancel for %q, got %v", relayHostID, ids)
	}

	// Repeated SetSuspended(true) or SetBiometricLocked(true) while already locked must be idempotent.
	store.SetSuspended(true)
	store.SetBiometricLocked(true)
	if got := store.Snapshot().WorkspaceGeneration; got != genLocked {
		t.Fatalf("expected WorkspaceGeneration %d unchanged on redundant lock calls, got %d", genLocked, got)
	}
	emitLiveActivity(1002, "Locked While Suspended")
	if shown, cancels := notifier.counts(); shown != 1 || cancels != 1 {
		t.Fatalf("locked suspend push leaked or triggered extra cancel: shown=%d cancels=%d", shown, cancels)
	}

	// 2. Resuming from OS suspend while still biometric locked keeps LiveHandoff cleared and gated.
	store.SetSuspended(false)
	if !store.IsBiometricLocked() || store.Snapshot().LiveHandoff != nil {
		t.Fatalf("expected store to remain locked with nil LiveHandoff on foreground before unlock, locked=%v lh=%+v", store.IsBiometricLocked(), store.Snapshot().LiveHandoff)
	}
	emitLiveActivity(1003, "Foreground Still Locked")
	if shown, _ := notifier.counts(); shown != 1 || store.Snapshot().LiveHandoff != nil {
		t.Fatalf("locked foreground push leaked: shown=%d lh=%+v", shown, store.Snapshot().LiveHandoff)
	}

	// 3. Unlocking biometrics before /v0/me re-verification completes must advance workspaceGen,
	// keep stale LiveHandoff cleared, and reject incoming Live Activity payloads until verified.
	blockMe.Store(true)
	store.SetBiometricLocked(false)
	select {
	case <-meEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for unlock re-verification /v0/me request")
	}

	if store.IsBiometricLocked() {
		t.Fatal("expected store unlocked after SetBiometricLocked(false)")
	}
	if got := store.Snapshot().WorkspaceGeneration; got != genLocked+1 {
		t.Fatalf("expected WorkspaceGeneration to advance by 1 on unlock (%d -> %d), got %d", genLocked, genLocked+1, got)
	}
	if store.OutboxSession().Verified {
		t.Fatal("expected OutboxSession().Verified=false before /v0/me completes")
	}
	if lh := store.Snapshot().LiveHandoff; lh != nil {
		t.Fatalf("stale LiveHandoff returned on unlock before re-verification: %+v", lh)
	}

	emitLiveActivity(1004, "Unverified Post-Unlock")
	if got := store.UpdateLiveHandoff(pushbridge.LiveActivityPushPayload{
		Kind:              pushbridge.KindLiveActivity,
		Event:             pushbridge.LiveActivityEventStart,
		Timestamp:         1005,
		HostID:            relayHostID,
		RoomID:            "room_ops",
		ActiveCount:       1,
		PrimaryAgentLabel: "Direct Unverified Post-Unlock",
		State:             "working",
		RiskTier:          "low",
	}); got != nil {
		t.Fatalf("UpdateLiveHandoff unexpectedly succeeded before re-verification: %+v", got)
	}
	if shown, cancels := notifier.counts(); shown != 1 || cancels != 1 || store.Snapshot().LiveHandoff != nil {
		t.Fatalf("pre-reverify Live Activity leaked: shown=%d cancels=%d lh=%+v", shown, cancels, store.Snapshot().LiveHandoff)
	}

	// 4. Completing /v0/me re-verification keeps stale pre-suspend state cleared and accepts fresh payloads
	// (including one with a lower timestamp than pre-suspend, proving HandoffProgressTracker was reset).
	blockMe.Store(false)
	release()
	deadline := time.Now().Add(2 * time.Second)
	for !store.OutboxSession().Verified {
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for OutboxSession().Verified after /v0/me release")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if lh := store.Snapshot().LiveHandoff; lh != nil {
		t.Fatalf("stale LiveHandoff resurfaced after re-verification: %+v", lh)
	}

	emitLiveActivity(1000, "Fresh Post-Reverify Agent")
	if shown, cancels := notifier.counts(); shown != 2 || cancels != 1 {
		t.Fatalf("expected 2nd ShowOrUpdate after re-verification, got shown=%d cancels=%d", shown, cancels)
	}
	if lh := store.Snapshot().LiveHandoff; lh == nil || lh.Payload.PrimaryAgentLabel != "Fresh Post-Reverify Agent" {
		t.Fatalf("expected fresh LiveHandoff after re-verification, got %+v", lh)
	}

	// 5. With BiometricLock disabled, SetSuspended(true) must not lock or clear LiveHandoff.
	if err := store.SetBiometricPreference(false); err != nil {
		t.Fatalf("SetBiometricPreference(false): %v", err)
	}
	store.SetSuspended(true)
	if store.IsBiometricLocked() {
		t.Fatal("expected SetSuspended(true) not to lock when BiometricLock preference is disabled")
	}
	if lh := store.Snapshot().LiveHandoff; lh == nil || lh.Payload.PrimaryAgentLabel != "Fresh Post-Reverify Agent" {
		t.Fatalf("expected LiveHandoff preserved on suspend with BiometricLock disabled, got %+v", lh)
	}
	if _, cancels := notifier.counts(); cancels != 1 {
		t.Fatalf("expected no extra AndroidProgressNotifier cancel with BiometricLock disabled, got %d", cancels)
	}
}

func TestAndroidProgressNotifierLiveActivityGatesStaleLockedAndRevoked(t *testing.T) {
	t.Parallel()
	srvA, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer A: %v", err)
	}
	defer srvA.Close()
	srvA.HostID = "host_la_a"
	srvA.HostName = "Host LA A"
	srvA.SeedAllFixtures()

	srvB, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer B: %v", err)
	}
	defer srvB.Close()
	srvB.HostID = "host_la_b"
	srvB.HostName = "Host LA B"
	srvB.SeedAllFixtures()

	var revokeB atomic.Bool
	srvB.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if revokeB.Load() && r.URL.Path == "/v0/me" {
			w.WriteHeader(http.StatusUnauthorized)
			return true
		}
		return false
	})

	const relayHostIDA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	const relayHostIDB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	hostA := config.HostProfile{
		ID:             "host_la_a",
		Name:           "Host LA A",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     srvA.URL,
		TLS:            true,
		TLSFingerprint: srvA.Fingerprint,
		RelayHostID:    relayHostIDA,
		AddedAt:        time.Unix(100, 0).UTC(),
	}
	hostB := config.HostProfile{
		ID:             "host_la_b",
		Name:           "Host LA B",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     srvB.URL,
		TLS:            true,
		TLSFingerprint: srvB.Fingerprint,
		RelayHostID:    relayHostIDB,
		AddedAt:        time.Unix(200, 0).UTC(),
	}
	_ = cfgStore.UpsertHost(hostA)
	_ = cfgStore.SaveSecret(hostA.ID, srvA.ValidToken)
	_ = cfgStore.UpsertHost(hostB)
	_ = cfgStore.SaveSecret(hostB.ID, srvB.ValidToken)

	prov := &fakePushProvider{}
	notifier := &recordingAndroidProgressNotifier{}
	store := state.NewAppStore(state.Options{
		ConfigStore:             cfgStore,
		DataDir:                 t.TempDir(),
		PushProvider:            prov,
		AndroidProgressNotifier: notifier,
	})
	defer store.Close()
	store.StartPushBridge()

	emitLiveActivity := func(hostID string, ts int64, label string) {
		raw, _ := json.Marshal(map[string]any{
			"kind":                pushbridge.KindLiveActivity,
			"event":               pushbridge.LiveActivityEventStart,
			"timestamp":           ts,
			"host_id":             hostID,
			"room_id":             "room_ops",
			"active_count":        1,
			"primary_agent_label": label,
			"state":               "working",
			"risk_tier":           "low",
		})
		prov.emitMessage(raw)
	}

	waitCancels := func(want int) {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for {
			_, c := notifier.counts()
			if c >= want {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for %d AndroidProgressNotifier cancels, got %d", want, c)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}

	// 1. Cold-start before connecting must discard OnMessage liveactivity payloads.
	emitLiveActivity(relayHostIDA, 1000, "Cold Start Secret")
	if shown, _ := notifier.counts(); shown != 0 || store.Snapshot().LiveHandoff != nil {
		t.Fatalf("cold-start OnMessage reached notifier or state: shown=%d lh=%+v", shown, store.Snapshot().LiveHandoff)
	}

	// 2. Connect Host A -> authorized OnMessage delivers to AndroidProgressNotifier and LiveHandoff.
	if err := store.ConnectHost(context.Background(), hostA.ID); err != nil {
		t.Fatalf("ConnectHost A: %v", err)
	}
	emitLiveActivity(relayHostIDA, 1001, "Host A Agent")
	if shown, _ := notifier.counts(); shown != 1 {
		t.Fatalf("expected 1 ShowOrUpdate for Host A, got %d", shown)
	}
	if lh := store.Snapshot().LiveHandoff; lh == nil || lh.Payload.PrimaryAgentLabel != "Host A Agent" {
		t.Fatalf("expected Host A LiveHandoff active, got %+v", lh)
	}

	// 3. Biometric lock cancels active notification and blocks incoming locked OnMessage payloads.
	store.SetBiometricLocked(true)
	waitCancels(1)
	emitLiveActivity(relayHostIDA, 1002, "Locked Host A Secret")
	if shown, _ := notifier.counts(); shown != 1 || store.Snapshot().LiveHandoff != nil {
		t.Fatalf("locked OnMessage leaked to AndroidProgressNotifier: shown=%d lh=%+v", shown, store.Snapshot().LiveHandoff)
	}
	store.SetBiometricLocked(false)

	// 4. Switch to Host B -> stale cross-workspace Host A OnMessage must never reach AndroidProgressNotifier.
	if err := store.ConnectHost(context.Background(), hostB.ID); err != nil {
		t.Fatalf("ConnectHost B: %v", err)
	}
	emitLiveActivity(relayHostIDA, 1003, "Cross Workspace Host A")
	if shown, _ := notifier.counts(); shown != 1 || store.Snapshot().LiveHandoff != nil {
		t.Fatalf("stale Host A OnMessage reached AndroidProgressNotifier on Host B: shown=%d lh=%+v", shown, store.Snapshot().LiveHandoff)
	}

	// 5. Authorized Host B OnMessage succeeds, then revocation resets state and blocks further payloads.
	emitLiveActivity(relayHostIDB, 1004, "Host B Agent")
	if shown, _ := notifier.counts(); shown != 2 {
		t.Fatalf("expected 2nd ShowOrUpdate for Host B, got %d", shown)
	}
	revokeB.Store(true)
	if err := store.RefreshActiveHost(context.Background()); err == nil {
		t.Fatal("expected revoked RefreshActiveHost to fail")
	}
	waitCancels(2)
	if store.Snapshot().Phase != state.PhaseExpired || store.Snapshot().LiveHandoff != nil {
		t.Fatalf("expected PhaseExpired and nil LiveHandoff after revocation, got phase=%s lh=%+v", store.Snapshot().Phase, store.Snapshot().LiveHandoff)
	}
	emitLiveActivity(relayHostIDB, 1005, "Post Revocation Host B")
	if shown, _ := notifier.counts(); shown != 2 || store.Snapshot().LiveHandoff != nil {
		t.Fatalf("revoked OnMessage reached AndroidProgressNotifier: shown=%d lh=%+v", shown, store.Snapshot().LiveHandoff)
	}
}

func TestRoomOrganizationColdStartPostRevocationBlocked(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	var revoke atomic.Bool
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if revoke.Load() && r.URL.Path == "/v0/me" {
			w.WriteHeader(http.StatusUnauthorized)
			return true
		}
		return false
	})

	prefs := config.NewMemoryPreferencesBackend()
	secrets := config.NewMemorySecretsBackend()
	cfgStore := config.NewStore(prefs, secrets)

	// 1. Connect, create host room organization, and confirm biometric lock is OFF.
	store1 := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	if err := store1.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	if _, err := store1.CreateRoomCustomSection("Revoked Host Secret", "room_ops"); err != nil {
		t.Fatalf("CreateRoomCustomSection: %v", err)
	}
	if got := store1.RoomOrganization(); len(got.CustomSections) != 1 || got.CustomSections[0].Name != "Revoked Host Secret" {
		t.Fatalf("expected persisted section before revocation, got %+v", got)
	}

	// 2. Revoke the host (401 -> PhaseExpired + ForgetWorkspaceProof) and simulate app restart.
	revoke.Store(true)
	if err := store1.RefreshActiveHost(context.Background()); err == nil {
		t.Fatal("expected RefreshActiveHost to fail after revocation")
	}
	if store1.Snapshot().Phase != state.PhaseExpired {
		t.Fatalf("expected PhaseExpired after revocation, got %s", store1.Snapshot().Phase)
	}
	store1.Close()

	// 3. Cold-start over the same persisted config backend (BiometricLock=false, workspaceGen=0).
	restarted := state.NewAppStore(state.Options{
		ConfigStore: config.NewStore(prefs, secrets),
		DataDir:     t.TempDir(),
	})
	defer restarted.Close()
	if restarted.IsBiometricLocked() {
		t.Fatal("expected biometric lock false for cold-start revocation regression")
	}
	if got := restarted.RoomOrganization(); !config.IsDefaultRoomSidebarOrganization(got) {
		t.Fatalf("cold-start after revocation exposed host RoomOrganization: %+v", got)
	}
	if got := restarted.Snapshot().RoomOrganization; !config.IsDefaultRoomSidebarOrganization(got) {
		t.Fatalf("cold-start Snapshot after revocation exposed host RoomOrganization: %+v", got)
	}
	if _, err := restarted.CreateRoomCustomSection("Unauthorized Cold Edit", "room_ops"); err == nil {
		t.Fatal("cold-start after revocation allowed CreateRoomCustomSection")
	}
	if err := restarted.SetRoomSortMode(config.RoomSortModeRunningFirst, nil); err == nil {
		t.Fatal("cold-start after revocation allowed SetRoomSortMode")
	}
	if err := restarted.SetRoomOrganization(config.RoomSidebarOrganization{SortMode: config.RoomSortModeManual}); err == nil {
		t.Fatal("cold-start after revocation allowed SetRoomOrganization")
	}

	// 4. Attempting offline connect after revocation (workspace proof forgotten) must keep org blocked.
	srv.Close()
	if err := restarted.ConnectHost(context.Background(), "preview_host"); err == nil {
		t.Fatal("expected ConnectHost to fail against closed server after revocation")
	}
	if got := restarted.RoomOrganization(); !config.IsDefaultRoomSidebarOrganization(got) {
		t.Fatalf("offline ConnectHost after revocation exposed host RoomOrganization: %+v", got)
	}
	if _, err := restarted.CreateRoomCustomSection("Unauthorized Offline Edit", "room_ops"); err == nil {
		t.Fatal("offline ConnectHost after revocation allowed CreateRoomCustomSection")
	}

	// 5. Verify saved host with cleared active host does NOT fall back to no-host demo mode.
	cfgNoActive := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	_ = cfgNoActive.UpsertHost(config.HostProfile{
		ID:         "saved_host_only",
		Name:       "Saved Host",
		Mode:       config.HostModeDirect,
		PrimaryURL: "https://example.invalid",
	})
	storeWithSavedHost := state.NewAppStore(state.Options{
		ConfigStore: cfgNoActive,
		DataDir:     t.TempDir(),
	})
	defer storeWithSavedHost.Close()
	if _, err := storeWithSavedHost.CreateRoomCustomSection("Should Fail", ""); err == nil {
		t.Fatal("store with saved host and no active selection unexpectedly allowed no-host demo mutation")
	}

	// 6. Truly zero-host store preserves no-host demo behavior.
	demoStore := state.NewAppStore(state.Options{
		ConfigStore: config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend()),
		DataDir:     t.TempDir(),
	})
	defer demoStore.Close()
	if _, err := demoStore.CreateRoomCustomSection("Demo Only", "demo_room"); err != nil {
		t.Fatalf("no-host demo CreateRoomCustomSection failed: %v", err)
	}
	if got := demoStore.RoomOrganization(); len(got.CustomSections) != 1 || got.CustomSections[0].Name != "Demo Only" {
		t.Fatalf("expected no-host demo RoomOrganization, got %+v", got)
	}
}
