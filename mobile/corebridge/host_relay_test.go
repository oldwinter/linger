package corebridge

import (
	"bytes"
	"encoding/json"
	"slices"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

func TestHostUpdateRelaySparseNativeForm(t *testing.T) {
	t.Parallel()
	// Match the native editor exactly. Its two fields do not include a key or route.
	for _, step := range []struct{ name, initial, payload, manual string }{
		{"edit", "wss://manual.invalid", `{"host_id":"paired","relay_url":"wss://other.invalid"}`, "wss://other.invalid"},
		{"clear", "wss://manual.invalid", `{"host_id":"paired","relay_url":""}`, ""},
		{"unchanged_manual", "wss://manual.invalid", `{"host_id":"paired","relay_url":"wss://manual.invalid"}`, "wss://manual.invalid"},
		{"unchanged_discovered", "", `{"host_id":"paired","relay_url":"wss://found.invalid"}`, ""},
	} {
		t.Run(step.name, func(t *testing.T) {
			cfg := StartConfig{DataDir: t.TempDir(), CacheDir: t.TempDir()}
			host := newFakeHostBridge()
			rt := startCompanionTestRuntime(t, cfg, host)
			defer func() { _ = rt.Stop() }()
			key, err := relaytransport.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			original := config.HostProfile{
				ID: "paired", Mode: config.HostModeRelay, PhoneID: "phone",
				HostPublicKey: relaytransport.EncodeKey(key.Public), RelayHostID: relaytransport.HostIDOf(key.Public),
				PreferredRoute: config.RoutePreferenceTailscale, ManualRelayURL: step.initial,
				LANNoiseURLs: []string{"ws://100.64.0.1:7787"},
			}
			original.SetAdvertisedRelays([]string{"wss://found.invalid", "wss://backup.invalid"})
			if err := rt.cfgStore.UpsertHost(original); err != nil {
				t.Fatal(err)
			}
			phoneKey := bytes.Repeat([]byte{0x28}, 32)
			if err := rt.cfgStore.SaveNoisePrivateKey(original.ID, phoneKey); err != nil {
				t.Fatal(err)
			}

			dispatchRelayUpdate(t, rt, step.payload)
			if err := rt.Stop(); err != nil {
				t.Fatal(err)
			}
			rt = startCompanionTestRuntime(t, cfg, host)
			h, ok := rt.cfgStore.Host(original.ID)
			if !ok || h.HostPublicKey != original.HostPublicKey || !h.HasRelayConfig() || h.PreferredRoute != original.PreferredRoute {
				t.Errorf("after reopen: key retained=%t, preferred_route=%q, HasRelayConfig=%t", h.HostPublicKey == original.HostPublicKey, h.PreferredRoute, h.HasRelayConfig())
			}
			if h.PhoneID != original.PhoneID || h.RelayHostID != original.RelayHostID || !slices.Equal(h.LANNoiseURLs, original.LANNoiseURLs) {
				t.Fatal("pairing or direct routes changed")
			}
			if got, err := rt.cfgStore.LoadNoisePrivateKey(h.ID); err != nil || !bytes.Equal(got, phoneKey) {
				t.Fatal("phone key changed")
			}
			want := original.RelayURLs
			if step.manual != "" {
				want = append([]string{step.manual}, want...)
			}
			if h.ManualRelayURL != step.manual || !h.RelayListKnown || !slices.Equal(h.RelayURLs, original.RelayURLs) ||
				!slices.Equal(h.EffectiveRelayURLs(), want) || h.RelayURL != want[0] {
				t.Fatal("manual and advertised routes diverged")
			}
		})
	}
}

func TestHostUpdateRelayExplicitFields(t *testing.T) {
	t.Parallel()
	rt := startCompanionTestRuntime(t, StartConfig{DataDir: t.TempDir()}, newFakeHostBridge())
	defer rt.Stop()
	host := config.HostProfile{ID: "paired", PrimaryURL: "https://desktop.invalid", Mode: config.HostModeCompanion}
	if err := rt.cfgStore.UpsertHost(host); err != nil {
		t.Fatal(err)
	}
	key, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	encoded := relaytransport.EncodeKey(key.Public)
	dispatchRelayUpdate(t, rt, `{"host_id":"paired","relay_url":"wss://own.invalid","host_public_key":"`+encoded+`","preferred_route":"relay"}`)
	got, _ := rt.cfgStore.Host(host.ID)
	if !got.HasRelayConfig() || got.HostPublicKey != encoded || got.RelayHostID != relaytransport.HostIDOf(key.Public) || got.PreferredRoute != config.RoutePreferenceRelay {
		t.Fatal("full update did not configure the Relay")
	}
	phoneKey, err := rt.cfgStore.LoadNoisePrivateKey(host.ID)
	if err != nil {
		t.Fatal("missing new phone key")
	}
	nextKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	encoded = relaytransport.EncodeKey(nextKey.Public)
	dispatchRelayUpdate(t, rt, `{"host_id":"paired","host_public_key":"`+encoded+`"}`)
	got, _ = rt.cfgStore.Host(host.ID)
	saved, err := rt.cfgStore.LoadNoisePrivateKey(host.ID)
	if err != nil || !bytes.Equal(saved, phoneKey) || got.RelayHostID != relaytransport.HostIDOf(nextKey.Public) ||
		got.HostPublicKey != encoded || got.ManualRelayURL != "wss://own.invalid" || got.PreferredRoute != "relay" {
		t.Fatal("key-only update failed or changed other fields")
	}
	// Android sets preference separately, without submitting any Relay fields.
	for _, route := range []string{"lan", "tailscale", "relay", "auto"} {
		resp, _, _, err := dispatchSettingsDepthJSON(t, rt, "host.setPreferredRoute", map[string]string{"host_id": host.ID, "route": route})
		if err != nil || !resp.OK {
			t.Fatalf("setPreferredRoute %q: %v", route, err)
		}
		dispatchRelayUpdate(t, rt, `{"host_id":"paired","relay_url":"wss://own.invalid"}`)
		h, _ := rt.cfgStore.Host(host.ID)
		if h.PreferredRoute != route || h.HostPublicKey != encoded {
			t.Fatalf("form overwrote %q or key", route)
		}
	}
	dispatchRelayUpdate(t, rt, `{"host_id":"paired","preferred_route":"lan"}`)
	got, _ = rt.cfgStore.Host(host.ID)
	if got.ManualRelayURL != "wss://own.invalid" || !got.HasRelayConfig() || got.PreferredRoute != "lan" {
		t.Fatal("route-only edit altered pairing")
	}
	for _, invalid := range []map[string]string{
		{"host_id": host.ID, "host_public_key": "bad", "relay_url": "", "preferred_route": "auto"},
		{"host_id": host.ID, "host_public_key": "", "relay_url": "wss://user@bad.invalid", "preferred_route": "auto"},
	} {
		resp, _, _, _ := dispatchSettingsDepthJSON(t, rt, "host.updateRelay", invalid)
		unchanged, _ := rt.cfgStore.Host(host.ID)
		if resp.OK || unchanged.HostPublicKey != encoded || unchanged.ManualRelayURL != got.ManualRelayURL || unchanged.PreferredRoute != "lan" {
			t.Fatal("invalid form partially applied")
		}
	}
	dispatchRelayUpdate(t, rt, `{"host_id":"paired","host_public_key":"","preferred_route":""}`)
	got, _ = rt.cfgStore.Host(host.ID)
	if got.HostPublicKey != "" || got.HasRelayConfig() || got.PreferredRoute != "auto" || got.ManualRelayURL != "wss://own.invalid" {
		t.Fatal("explicit clear lost its semantics")
	}
}

func TestHostUpdateRelayRetiredCache(t *testing.T) {
	t.Parallel()
	rt := startCompanionTestRuntime(t, StartConfig{DataDir: t.TempDir()}, newFakeHostBridge())
	defer rt.Stop()
	legacy := config.HostProfile{
		ID: "paired", Mode: config.HostModeRelay, HostPublicKey: relaytransport.EncodeKey(bytes.Repeat([]byte{4}, 32)),
		RelayURL: "ws://120.26.232.218:7787", RelayURLs: []string{"wss://120.26.232.218:7787", "wss://relay.heylinger.com"},
		LANNoiseURLs: []string{"ws://100.64.0.1:7787"}, PreferredRoute: config.RoutePreferenceLAN,
	}
	if err := rt.cfgStore.UpsertHost(legacy); err != nil {
		t.Fatal(err)
	}
	dispatchRelayUpdate(t, rt, `{"host_id":"paired","relay_url":""}`)
	h, _ := rt.cfgStore.Host(legacy.ID)
	if h.RelayURL != legacy.RelayURL || !slices.Equal(h.RelayURLs, legacy.RelayURLs) ||
		h.ManualRelayURL != "" || len(h.EffectiveRelayURLs()) != 0 || !h.HasRelayConfig() || h.PreferredRoute != "lan" {
		t.Fatal("native save changed suppressed cache or disabled direct Noise")
	}
}

func dispatchRelayUpdate(t *testing.T, rt *Runtime, payload string) {
	t.Helper()
	raw, err := rt.Dispatch([]byte(`{"id":"ios-1","type":"host.updateRelay","payload":` + payload + `}`))
	var response struct {
		OK   bool `json:"ok"`
		Data struct {
			Updated bool `json:"updated"`
		} `json:"data"`
	}
	if err != nil || json.Unmarshal(raw, &response) != nil || !response.OK || !response.Data.Updated {
		t.Fatalf("host.updateRelay: %s, %v", raw, err)
	}
}
