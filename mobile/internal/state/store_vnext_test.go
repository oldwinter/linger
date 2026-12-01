package state_test

import (
	"context"
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestStoreMultiHostProbeMetaEditHealthAndDeviceRevoke(t *testing.T) {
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
	defer store.Disconnect()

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
