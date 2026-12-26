package state_test

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestStoreMultiHostProbeMetaEditHealthAndDeviceRevoke(t *testing.T) {
	t.Parallel()
	srv1, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer 1: %v", err)
	}
	defer srv1.Close()

	srv2, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer 2: %v", err)
	}
	defer srv2.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Close()

	// Seed two saved hosts (host_1 paired to srv1, host_2 saved for srv2).
	if err := store.ConfigurePreviewHost(context.Background(), srv1.URL, srv1.ValidToken, srv1.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost srv1: %v", err)
	}
	h1 := store.Snapshot().ActiveHost
	if h1 == nil {
		t.Fatal("expected active host 1")
	}
	if err := cfgStore.UpsertHost(config.HostProfile{
		ID:             "host_second",
		Name:           "Office Mac",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     srv2.URL,
		TLS:            true,
		TLSFingerprint: srv2.Fingerprint,
	}); err != nil {
		t.Fatalf("UpsertHost second: %v", err)
	}
	_ = cfgStore.SaveSecret("host_second", srv2.ValidToken)

	// 1. Parallel probe of all saved hosts records reachability + RTT.
	probes := store.ProbeAllSavedHosts(context.Background())
	if len(probes) != 2 {
		t.Fatalf("expected 2 probe results, got %d", len(probes))
	}
	for id, pr := range probes {
		if !pr.Reachable || pr.RTTMs <= 0 {
			t.Fatalf("expected host %s reachable with RTT>0, got %+v", id, pr)
		}
	}

	// 2. Edit saved host metadata (rename + set HTTPS Tailscale fallback URL; reject plain http when TLS host).
	if err := store.UpdateSavedHostMeta(h1.ID, "Studio Mac Pro", "http://100.64.0.9:39443"); err == nil {
		t.Fatal("expected http fallback URL rejected when AllowPlainHTTP=false")
	}
	if err := store.UpdateSavedHostMeta(h1.ID, "Studio Mac Pro", "https://100.64.0.9:39443/"); err != nil {
		t.Fatalf("UpdateSavedHostMeta: %v", err)
	}
	updated, ok := cfgStore.Host(h1.ID)
	if !ok || updated.Name != "Studio Mac Pro" || updated.TailscaleURL != "https://100.64.0.9:39443" {
		t.Fatalf("unexpected updated host profile: %+v", updated)
	}

	// 3. Companion Health & Paired Devices list + remote peer revocation.
	health, err := store.FetchCompanionHealth(context.Background())
	if err != nil || !health.OK || health.WorkspacesAvailable != 2 {
		t.Fatalf("FetchCompanionHealth: %+v (%v)", health, err)
	}
	if !strings.Contains(store.DiagnosticsText(), "SSE") {
		t.Fatalf("expected DiagnosticsText to include gateway health summary")
	}

	devices, err := store.FetchCompanionDevices(context.Background())
	if err != nil || len(devices) != 2 {
		t.Fatalf("FetchCompanionDevices: len=%d err=%v", len(devices), err)
	}
	if err := store.RevokeCompanionDevice(context.Background(), "dev_tablet_02"); err != nil {
		t.Fatalf("RevokeCompanionDevice: %v", err)
	}
	after := store.Snapshot().CompanionDevices
	if len(after) != 1 || !after[0].IsCurrent {
		t.Fatalf("expected only current device remaining after revoking peer, got %+v", after)
	}

	// 4. Reconnect active host cleanly.
	if err := store.ReconnectActiveHost(context.Background()); err != nil {
		t.Fatalf("ReconnectActiveHost: %v", err)
	}
	if store.Snapshot().Phase != state.PhaseConnected {
		t.Fatalf("expected PhaseConnected after ReconnectActiveHost, got %s", store.Snapshot().Phase)
	}
}

func TestAdversarialMultiHostSlowFetchDoesNotOverwriteActiveHost(t *testing.T) {
	t.Parallel()
	srvA, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer A: %v", err)
	}
	defer srvA.Close()
	srvA.HostID = "host_A"
	srvA.HostName = "Studio A"
	srvA.VNextState().Health.HostID = "host_A"
	srvA.VNextState().Health.HostName = "Studio A"
	srvA.VNextState().Devices = []api.CompanionDevice{
		{DeviceID: "dev_A_peer", DeviceName: "Host A iPad", Platform: "ios", IsCurrent: false},
	}

	srvB, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer B: %v", err)
	}
	defer srvB.Close()
	srvB.HostID = "host_B"
	srvB.HostName = "Studio B"
	srvB.VNextState().Health.HostID = "host_B"
	srvB.VNextState().Health.HostName = "Studio B"
	srvB.VNextState().Devices = []api.CompanionDevice{
		{DeviceID: "dev_B_current", DeviceName: "Host B iPhone", Platform: "ios", IsCurrent: true},
	}

	healthEntered := make(chan struct{})
	devicesEntered := make(chan struct{})
	releaseSlow := make(chan struct{})
	var healthOnce, devOnce sync.Once
	srvA.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/companion/v1/health" {
			healthOnce.Do(func() { close(healthEntered) })
			<-releaseSlow
		}
		if r.URL.Path == "/companion/v1/devices" {
			devOnce.Do(func() { close(devicesEntered) })
			<-releaseSlow
		}
		return false
	})

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Close()

	_ = cfgStore.UpsertHost(config.HostProfile{
		ID: "host_A", Name: "Studio A", Mode: config.HostModeCompanion,
		PrimaryURL: srvA.URL, TLS: true, TLSFingerprint: srvA.Fingerprint,
	})
	_ = cfgStore.SaveSecret("host_A", srvA.ValidToken)
	_ = cfgStore.UpsertHost(config.HostProfile{
		ID: "host_B", Name: "Studio B", Mode: config.HostModeCompanion,
		PrimaryURL: srvB.URL, TLS: true, TLSFingerprint: srvB.Fingerprint,
	})
	_ = cfgStore.SaveSecret("host_B", srvB.ValidToken)

	if err := store.ConnectHost(context.Background(), "host_A"); err != nil {
		t.Fatalf("ConnectHost A: %v", err)
	}

	// Launch slow health and device fetches on Host A.
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = store.FetchCompanionHealth(context.Background())
	}()
	go func() {
		defer wg.Done()
		_, _ = store.FetchCompanionDevices(context.Background())
	}()

	select {
	case <-healthEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for slow Host A health request")
	}
	select {
	case <-devicesEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for slow Host A devices request")
	}

	// Switch to Host B and fetch Host B health & devices while Host A is still in flight.
	if err := store.ConnectHost(context.Background(), "host_B"); err != nil {
		t.Fatalf("ConnectHost B: %v", err)
	}
	if _, err := store.FetchCompanionHealth(context.Background()); err != nil {
		t.Fatalf("FetchCompanionHealth B: %v", err)
	}
	if _, err := store.FetchCompanionDevices(context.Background()); err != nil {
		t.Fatalf("FetchCompanionDevices B: %v", err)
	}

	// Unblock Host A's slow responses and wait for both goroutines to finish.
	close(releaseSlow)
	wg.Wait()

	snap := store.Snapshot()
	if snap.ActiveHost == nil || snap.ActiveHost.ID != "host_B" {
		t.Fatalf("expected active host_B, got %+v", snap.ActiveHost)
	}
	if snap.CompanionHealth == nil || snap.CompanionHealth.HostID != "host_B" {
		t.Fatalf("stale Host A health overwrote Host B: %+v", snap.CompanionHealth)
	}
	if len(snap.CompanionDevices) != 1 || snap.CompanionDevices[0].DeviceID != "dev_B_current" {
		t.Fatalf("stale Host A devices overwrote Host B: %+v", snap.CompanionDevices)
	}
}

func TestAdversarialProbeSavedHostPreservesMetaEditsAndDeletedHosts(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Close()

	_ = cfgStore.UpsertHost(config.HostProfile{
		ID: "host_edit", Name: "Old Name", Mode: config.HostModeCompanion,
		PrimaryURL: srv.URL, TLS: true, TLSFingerprint: srv.Fingerprint,
	})
	_ = cfgStore.SaveSecret("host_edit", srv.ValidToken)

	// Case A: Slow probe must NOT overwrite concurrent UpdateSavedHostMeta edits.
	enteredA := make(chan struct{})
	releaseA := make(chan struct{})
	var onceA sync.Once
	srv.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/companion/v1/info" {
			onceA.Do(func() { close(enteredA) })
			<-releaseA
		}
		return false
	})

	doneA := make(chan state.HostProbeResult, 1)
	go func() {
		doneA <- store.ProbeSavedHost(context.Background(), "host_edit")
	}()
	select {
	case <-enteredA:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for probe A")
	}

	if err := store.UpdateSavedHostMeta("host_edit", "New Shiny Name", "https://100.64.0.55:48210"); err != nil {
		t.Fatalf("UpdateSavedHostMeta: %v", err)
	}
	close(releaseA)
	resA := <-doneA
	if !resA.Reachable {
		t.Fatalf("expected reachable probe A, got %+v", resA)
	}
	profA, ok := cfgStore.Host("host_edit")
	if !ok || profA.Name != "New Shiny Name" || profA.TailscaleURL != "https://100.64.0.55:48210" || profA.LastRTTMs <= 0 {
		t.Fatalf("probe clobbered concurrent meta edit or failed to save RTT: ok=%v prof=%+v", ok, profA)
	}

	// Case B: Slow probe must NOT resurrect a host deleted by UnpairHost, nor leave stale HostProbes entry.
	// Reset TailscaleURL to empty so probe hits /companion/v1/info cleanly.
	if err := store.UpdateSavedHostMeta("host_edit", "New Shiny Name", ""); err != nil {
		t.Fatalf("clear TailscaleURL: %v", err)
	}
	enteredB := make(chan struct{})
	releaseB := make(chan struct{})
	var onceB sync.Once
	srv.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/companion/v1/info" {
			onceB.Do(func() { close(enteredB) })
			<-releaseB
		}
		return false
	})

	doneB := make(chan state.HostProbeResult, 1)
	go func() {
		doneB <- store.ProbeSavedHost(context.Background(), "host_edit")
	}()
	select {
	case <-enteredB:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for probe B")
	}

	if err := store.UnpairHost(context.Background(), "host_edit"); err != nil {
		t.Fatalf("UnpairHost: %v", err)
	}
	close(releaseB)
	<-doneB

	if _, resurrected := cfgStore.Host("host_edit"); resurrected {
		t.Fatal("ProbeSavedHost resurrected deleted host_edit")
	}
	if _, hasStaleProbe := store.Snapshot().HostProbes["host_edit"]; hasStaleProbe {
		t.Fatal("expected deleted host_edit removed from Snapshot.HostProbes")
	}
}
