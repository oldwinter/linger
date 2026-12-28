package config

import (
	"bytes"
	"errors"
	"slices"
	"sync"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

func TestStoreRelayProfileAndKeychainSecretLifecycle(t *testing.T) {
	prefs := NewMemoryPreferencesBackend()
	secrets := NewMemorySecretsBackend()
	store := NewStore(prefs, secrets)

	// Pure relay host without PrimaryURL is accepted when RelayURL + HostPublicKey are present.
	profile := HostProfile{
		ID:             "relay-host-1",
		Name:           "Studio Mac",
		Mode:           HostModeRelay,
		RelayURL:       "wss://custom.example/",
		HostPublicKey:  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
		RelayHostID:    "0123456789abcdef0123456789abcdef",
		PreferredRoute: RoutePreferenceAuto,
	}
	if err := store.UpsertHost(profile); err != nil {
		t.Fatalf("UpsertHost relay profile: %v", err)
	}
	saved, ok := store.Host(profile.ID)
	if !ok {
		t.Fatalf("expected saved relay host")
	}
	if saved.RelayURL != "wss://custom.example" || !saved.HasRelayConfig() {
		t.Fatalf("unexpected relay profile: %+v", saved)
	}
	if !saved.PushRepliesEnabled() || !saved.PushDecisionsEnabled() || saved.PushWhenActive {
		t.Fatalf("unexpected default push prefs: replies=%v decisions=%v when_active=%v",
			saved.PushRepliesEnabled(), saved.PushDecisionsEnabled(), saved.PushWhenActive)
	}

	// Update relay config & push settings atomically.
	ok, err := store.UpdateHostRelayConfig(profile.ID, HostRelayUpdate{
		RelayURL:       new("wss://relay2.example.com/"),
		HostPublicKey:  &saved.HostPublicKey,
		PreferredRoute: new(RoutePreferenceRelay),
	})
	if err != nil || !ok {
		t.Fatalf("UpdateHostRelayConfig: ok=%v err=%v", ok, err)
	}
	ok, err = store.UpdateHostPushSettings(profile.ID, true, true, false, true, "https://relay.heylinger.com/")
	if err != nil || !ok {
		t.Fatalf("UpdateHostPushSettings: ok=%v err=%v", ok, err)
	}
	saved, _ = store.Host(profile.ID)
	if saved.PreferredRoute != RoutePreferenceRelay || !saved.PushEnabled || saved.PushDecisionsEnabled() || !saved.PushWhenActive {
		t.Fatalf("updated host state mismatch: %+v", saved)
	}

	// Noise private key, push grant, and device push token stay strictly in SecretsBackend.
	privKey := bytes.Repeat([]byte{0x42}, 32)
	if err := store.SaveNoisePrivateKey(profile.ID, privKey); err != nil {
		t.Fatalf("SaveNoisePrivateKey: %v", err)
	}
	loadedKey, err := store.LoadNoisePrivateKey(profile.ID)
	if err != nil || !bytes.Equal(loadedKey, privKey) {
		t.Fatalf("LoadNoisePrivateKey mismatch: err=%v", err)
	}

	syntheticGrant := "sealed_" + "grant_payload_value"
	if err := store.SavePushGrant(profile.ID, syntheticGrant); err != nil {
		t.Fatalf("SavePushGrant: %v", err)
	}
	loadedGrant, err := store.LoadPushGrant(profile.ID)
	if err != nil || loadedGrant != syntheticGrant {
		t.Fatalf("LoadPushGrant mismatch: got=%q err=%v", loadedGrant, err)
	}

	syntheticToken := "ExpoPush" + "Token[unit_test_token_1234]"
	if err := store.SaveDevicePushToken(syntheticToken); err != nil {
		t.Fatalf("SaveDevicePushToken: %v", err)
	}
	loadedToken, err := store.LoadDevicePushToken()
	if err != nil || loadedToken != syntheticToken {
		t.Fatalf("LoadDevicePushToken mismatch: got=%q err=%v", loadedToken, err)
	}

	// RemoveHost must scrub credential, Noise private key, and push grant.
	if err := store.RemoveHost(profile.ID); err != nil {
		t.Fatalf("RemoveHost: %v", err)
	}
	if _, err := store.LoadNoisePrivateKey(profile.ID); !errors.Is(err, ErrSecretNotFound) {
		t.Fatalf("expected noise private key deleted on RemoveHost, got %v", err)
	}
	if _, err := store.LoadPushGrant(profile.ID); !errors.Is(err, ErrSecretNotFound) {
		t.Fatalf("expected push grant deleted on RemoveHost, got %v", err)
	}
}

func TestUpdateHostPushSettingsValidatesServiceURL(t *testing.T) {
	store := NewStore(NewMemoryPreferencesBackend(), NewMemorySecretsBackend())
	profile := HostProfile{
		ID:             "relay-host-url-check",
		Name:           "Studio Mac",
		Mode:           HostModeRelay,
		RelayURL:       "wss://custom.example",
		HostPublicKey:  "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
		RelayHostID:    "0123456789abcdef0123456789abcdef",
		PushServiceURL: "https://relay.heylinger.com",
	}
	if err := store.UpsertHost(profile); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}

	invalidURLs := []string{
		"http://push.example.invalid",
		"http://127.0.0.1:8080",
		"https://alice:secret@relay.example.com",
		"https://relay.example.com?token=abc",
		"https://relay.example.com#section",
		"https://relay.example.com\r\n",
		"https://relay.example.com/with space",
		"ftp://relay.example.com",
		"https://",
	}
	for _, raw := range invalidURLs {
		ok, err := store.UpdateHostPushSettings(profile.ID, true, true, true, false, raw)
		if err == nil || !errors.Is(err, ErrInvalidPushServiceURL) || ok {
			t.Fatalf("UpdateHostPushSettings(%q) = (ok=%v, err=%v), want ErrInvalidPushServiceURL", raw, ok, err)
		}
	}

	// Stored push settings must remain untouched after rejected updates.
	saved, _ := store.Host(profile.ID)
	if saved.PushServiceURL != "https://relay.heylinger.com" || saved.PushEnabled {
		t.Fatalf("host mutated after rejected PushServiceURL: %+v", saved)
	}

	// Empty serviceURL keeps existing PushServiceURL; valid HTTPS normalizes trailing slash.
	if ok, err := store.UpdateHostPushSettings(profile.ID, true, true, false, false, ""); err != nil || !ok {
		t.Fatalf("UpdateHostPushSettings(empty): ok=%v err=%v", ok, err)
	}
	if ok, err := store.UpdateHostPushSettings(profile.ID, true, true, true, true, "https://push.custom.example/v1/"); err != nil || !ok {
		t.Fatalf("UpdateHostPushSettings(valid https): ok=%v err=%v", ok, err)
	}
	saved, _ = store.Host(profile.ID)
	if saved.PushServiceURL != "https://push.custom.example/v1" {
		t.Fatalf("expected normalized PushServiceURL, got %q", saved.PushServiceURL)
	}
}

func TestRelayUpgradeAndDiscoveryChanges(t *testing.T) {
	prefs := NewMemoryPreferencesBackend()
	secrets := NewMemorySecretsBackend()
	legacy := HostProfile{ID: "paired", Mode: HostModeRelay, HostPublicKey: "host", PhoneID: "phone", PreferredRoute: RoutePreferenceTailscale,
		RelayURL: "ws://120.26.232.218:7787", RelayURLs: []string{"wss://120.26.232.218:7787/", "wss://RELAY.heylinger.com.", "wss://mine.example"}, LANNoiseURLs: []string{"ws://100.64.1.2:7787"}}
	if err := prefs.Set(prefsHostsKey, []HostProfile{legacy}); err != nil {
		t.Fatal(err)
	}
	s := NewStore(prefs, secrets)
	assertRoutes := func(expected ...string) {
		t.Helper()
		got, ok := s.Host("paired")
		if !ok || got.PhoneID != "phone" || got.HostPublicKey != "host" || !got.HasRelayConfig() || !slices.Equal(got.EffectiveRelayURLs(), expected) || !slices.Equal(got.LANNoiseURLs, legacy.LANNoiseURLs) {
			t.Fatalf("saved host %+v, expected routes %v", got, expected)
		}
	}
	assertRoutes("wss://mine.example")
	if ok, err := s.UpdateHostRoutePreference("paired", RoutePreferenceLAN); !ok || err != nil {
		t.Fatal(err)
	}
	assertRoutes("wss://mine.example")
	if saved, _ := s.Host("paired"); saved.RelayURL != legacy.RelayURL || saved.PreferredRoute != RoutePreferenceLAN {
		t.Fatal("upgrade rewrote profile or lost preference")
	}
	for _, url := range []string{"wss://first.example", "wss://second.example"} {
		if _, err := s.UpdateHostRelayDiscovery("paired", nil, []string{url}, "", ""); err != nil {
			t.Fatal(err)
		}
		assertRoutes(url)
	}
	if _, err := s.UpdateHostRelayDiscovery("paired", nil, nil, "", ""); err != nil {
		t.Fatal(err)
	}
	assertRoutes("wss://second.example")
	if _, err := s.UpdateHostRelayDiscovery("paired", nil, []string{}, "", ""); err != nil {
		t.Fatal(err)
	}
	assertRoutes()
	for _, manual := range []string{"wss://relay.heylinger.com", "wss://manual.example"} {
		if _, err := s.UpdateHostRelayConfig("paired", HostRelayUpdate{RelayURL: &manual}); err != nil {
			t.Fatal(err)
		}
		if _, err := s.UpdateHostRelayDiscovery("paired", nil, []string{}, "", ""); err != nil {
			t.Fatal(err)
		}
		s = NewStore(prefs, secrets)
		assertRoutes(manual)
	}
}

func TestRelayUpgradeFormKeepsFallbackDiscovered(t *testing.T) {
	const fallback = "wss://custom.example"
	store := NewStore(NewMemoryPreferencesBackend(), NewMemorySecretsBackend())
	h := HostProfile{ID: "host", HostPublicKey: "key", RelayURL: "wss://relay.heylinger.com", RelayURLs: []string{fallback}}
	if err := store.UpsertHost(h); err != nil {
		t.Fatal(err)
	}
	if _, err := store.UpdateHostRelayConfig(h.ID, HostRelayUpdate{RelayURL: new(fallback), PreferredRoute: new(RoutePreferenceLAN)}); err != nil {
		t.Fatal(err)
	}
	got, _ := store.Host(h.ID)
	if got.ManualRelayURL != "" || got.RelayURL != h.RelayURL || !slices.Equal(got.EffectiveRelayURLs(), []string{fallback}) {
		t.Fatal("form save changed discovery provenance")
	}
	got.SetAdvertisedRelays([]string{})
	if len(got.EffectiveRelayURLs()) != 0 {
		t.Fatal("discovered fallback persisted as a manual override")
	}
}

func TestRelayClearingManualPreservesDiscovery(t *testing.T) {
	const found = "wss://companion.example"
	for _, manual := range []string{"wss://mine.example", found} {
		prefs := NewMemoryPreferencesBackend()
		secrets := NewMemorySecretsBackend()
		store := NewStore(prefs, secrets)
		p := HostProfile{ID: "host", HostPublicKey: "key", PhoneID: "phone", PreferredRoute: RoutePreferenceTailscale}
		p.SetAdvertisedRelays([]string{found, "wss://backup.example"})
		if err := store.UpsertHost(p); err != nil {
			t.Fatal(err)
		}
		// Start with an explicit override, including when discovery later
		// advertises the same URL.
		if _, err := store.UpdateHostRelayConfig(p.ID, HostRelayUpdate{RelayURL: new("wss://temp.example")}); err != nil {
			t.Fatal(err)
		}
		for _, url := range []string{manual, ""} {
			if _, err := store.UpdateHostRelayConfig(p.ID, HostRelayUpdate{RelayURL: &url}); err != nil {
				t.Fatal(err)
			}
		}
		got, _ := NewStore(prefs, secrets).Host(p.ID)
		if got.ManualRelayURL != "" || got.RelayURL != found || !slices.Equal(got.RelayURLs, p.RelayURLs) || got.PreferredRoute != p.PreferredRoute || got.PhoneID != "phone" {
			t.Fatalf("clearing %q discarded discovered routes or pairing: %+v", manual, got)
		}
	}
}

func TestRelayFormPreservesInterveningUpdates(t *testing.T) {
	prefs := NewMemoryPreferencesBackend()
	secrets := NewMemorySecretsBackend()
	store := NewStore(prefs, secrets)
	h := HostProfile{ID: "paired", PrimaryURL: "https://desktop.invalid", ManualRelayURL: "wss://manual.invalid"}
	h.SetAdvertisedRelays([]string{"wss://old.invalid"})
	if err := store.UpsertHost(h); err != nil {
		t.Fatal(err)
	}
	clear := HostRelayUpdate{RelayURL: new("")}

	// A welcome and a separate route selection arrive after the form opened.
	latest := []string{"wss://latest.invalid"}
	if ok, err := store.UpdateHostRelayDiscovery(h.ID, nil, latest, "new-phone", "new-host"); !ok || err != nil {
		t.Fatalf("welcome: %v", err)
	}
	if ok, err := store.UpdateHostRoutePreference(h.ID, RoutePreferenceTailscale); !ok || err != nil {
		t.Fatalf("route: %v", err)
	}
	if ok, err := store.UpdateHostRelayConfig(h.ID, clear); !ok || err != nil {
		t.Fatalf("clear: %v", err)
	}
	got, _ := NewStore(prefs, secrets).Host(h.ID)
	if got.PhoneID != "new-phone" || got.RelayHostID != "new-host" || got.PreferredRoute != RoutePreferenceTailscale ||
		got.ManualRelayURL != "" || got.RelayURL != latest[0] || !slices.Equal(got.EffectiveRelayURLs(), latest) {
		t.Fatal("the form overwrote a more recent welcome or route selection")
	}
}

func TestUpdateHostVPNNoiseURLsDistinguishesOmittedFromExplicitEmpty(t *testing.T) {
	prefs := NewMemoryPreferencesBackend()
	secrets := NewMemorySecretsBackend()
	store := NewStore(prefs, secrets)
	h := HostProfile{
		ID:            "vpn_host",
		Mode:          HostModeRelay,
		HostPublicKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
		RelayURL:      "wss://relay.example.test",
		VPNNoiseURLs:  []string{"ws://10.126.126.2:39081"},
	}
	if err := store.UpsertHost(h); err != nil {
		t.Fatal(err)
	}

	// Legacy server omits vpn -> nil slice must keep existing VPNNoiseURLs.
	changed, err := store.UpdateHostVPNNoiseURLs(h.ID, nil)
	if err != nil || changed {
		t.Fatalf("nil update: changed=%v err=%v", changed, err)
	}
	got, _ := store.Host(h.ID)
	if !slices.Equal(got.VPNNoiseURLs, []string{"ws://10.126.126.2:39081"}) {
		t.Fatalf("nil update mutated VPNNoiseURLs: %v", got.VPNNoiseURLs)
	}

	// New server sends explicit empty slice -> clears stale VPNNoiseURLs.
	changed, err = store.UpdateHostVPNNoiseURLs(h.ID, []string{})
	if err != nil || !changed {
		t.Fatalf("empty slice update: changed=%v err=%v", changed, err)
	}
	reloaded, _ := NewStore(prefs, secrets).Host(h.ID)
	if len(reloaded.VPNNoiseURLs) != 0 {
		t.Fatalf("explicit empty slice did not clear VPNNoiseURLs: %v", reloaded.VPNNoiseURLs)
	}
}

func TestHostRelayPinAndKeyAliasNormalizationAndConflictSafety(t *testing.T) {
	pinA := relaytransport.ComputeSPKIPin([]byte("stored-relay-pin-a"))
	pinB := relaytransport.ComputeSPKIPin([]byte("stored-relay-pin-b"))
	kpA, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	kpB, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	keyA := relaytransport.EncodeKey(kpA.Public)
	keyB := relaytransport.EncodeKey(kpB.Public)

	t.Run("load deduplicates identical persisted alias entries", func(t *testing.T) {
		prefs := NewMemoryPreferencesBackend()
		secrets := NewMemorySecretsBackend()
		store := NewStore(prefs, secrets)
		h := HostProfile{
			ID:            "alias_dedupe",
			Mode:          HostModeRelay,
			HostPublicKey: keyA,
			RelayURL:      "wss://relay.example.test",
			RelaySPKIPins: map[string][]string{
				"wss://relay.example.test":     {pinA},
				"wss://relay.example.test:443": {"sha256//" + pinA},
			},
			RelayStaticPublicKeys: map[string]string{
				"wss://relay.example.test":   keyA,
				"https://relay.example.test": keyA,
			},
		}
		if err := store.UpsertHost(h); err != nil {
			t.Fatal(err)
		}

		reloaded, ok := NewStore(prefs, secrets).Host(h.ID)
		if !ok {
			t.Fatal("host not found after reload")
		}
		if len(reloaded.RelaySPKIPins) != 1 || len(reloaded.RelaySPKIPins["wss://relay.example.test"]) != 1 {
			t.Fatalf("expected deduplicated canonical SPKI pins, got %v", reloaded.RelaySPKIPins)
		}
		if len(reloaded.RelayStaticPublicKeys) != 1 || reloaded.RelayStaticPublicKeys["wss://relay.example.test"] != keyA {
			t.Fatalf("expected deduplicated canonical static key, got %v", reloaded.RelayStaticPublicKeys)
		}
	})

	t.Run("conflicting persisted aliases remain fail-closed and conflicting updates are rejected", func(t *testing.T) {
		prefs := NewMemoryPreferencesBackend()
		secrets := NewMemorySecretsBackend()
		store := NewStore(prefs, secrets)
		h := HostProfile{
			ID:            "alias_conflict",
			Mode:          HostModeRelay,
			HostPublicKey: keyA,
			RelayURL:      "wss://relay.example.test",
			RelaySPKIPins: map[string][]string{
				"wss://relay.example.test":     {pinA},
				"wss://relay.example.test:443": {pinB},
			},
			RelayStaticPublicKeys: map[string]string{
				"wss://relay.example.test":  keyA,
				"wss://relay.example.test.": keyB,
			},
		}
		if err := store.UpsertHost(h); err != nil {
			t.Fatal(err)
		}

		reloaded, ok := NewStore(prefs, secrets).Host(h.ID)
		if !ok {
			t.Fatal("host not found after reload")
		}
		// Conflicting persisted entries must never be silently collapsed to A or B.
		if _, err := relaytransport.NormalizeRelaySPKIPinsMap(reloaded.RelaySPKIPins); err == nil {
			t.Fatalf("expected conflicting persisted SPKI pins to fail closed, got %v", reloaded.RelaySPKIPins)
		}
		if _, err := relaytransport.NormalizeRelayStaticPublicKeysMap(reloaded.RelayStaticPublicKeys); err == nil {
			t.Fatalf("expected conflicting persisted static keys to fail closed, got %v", reloaded.RelayStaticPublicKeys)
		}

		// Conflicting updates must fail closed.
		if _, err := store.UpdateHostRelaySPKIPins(h.ID, map[string][]string{
			"wss://relay.example.test":     {pinA},
			"wss://relay.example.test:443": {pinB},
		}); err == nil {
			t.Fatal("expected UpdateHostRelaySPKIPins to reject conflicting aliases")
		}
		if _, err := store.UpdateHostRelayStaticPublicKeys(h.ID, map[string]string{
			"wss://relay.example.test":  keyA,
			"wss://relay.example.test.": keyB,
		}); err == nil {
			t.Fatal("expected UpdateHostRelayStaticPublicKeys to reject conflicting aliases")
		}

		// Authoritative rotation replaces stale alias keys cleanly with one canonical entry.
		if changed, err := store.UpdateHostRelaySPKIPins(h.ID, map[string][]string{
			"https://relay.example.test:443/": {pinB},
		}); err != nil || !changed {
			t.Fatalf("UpdateHostRelaySPKIPins rotation: changed=%v err=%v", changed, err)
		}
		if changed, err := store.UpdateHostRelayStaticPublicKeys(h.ID, map[string]string{
			"https://relay.example.test./": keyB,
		}); err != nil || !changed {
			t.Fatalf("UpdateHostRelayStaticPublicKeys rotation: changed=%v err=%v", changed, err)
		}
		rotated, _ := NewStore(prefs, secrets).Host(h.ID)
		if len(rotated.RelaySPKIPins) != 1 || !slices.Equal(rotated.RelaySPKIPins["wss://relay.example.test"], []string{pinB}) {
			t.Fatalf("expected rotated canonical SPKI pin only, got %v", rotated.RelaySPKIPins)
		}
		if len(rotated.RelayStaticPublicKeys) != 1 || rotated.RelayStaticPublicKeys["wss://relay.example.test"] != keyB {
			t.Fatalf("expected rotated canonical static key only, got %v", rotated.RelayStaticPublicKeys)
		}
	})
}

type faultyHostPrefsBackend struct {
	inner    *MemoryPreferencesBackend
	mu       sync.Mutex
	hostSets int
	failNext bool
	failErr  error
}

func (f *faultyHostPrefsBackend) Get(key string, v any) bool {
	return f.inner.Get(key, v)
}

func (f *faultyHostPrefsBackend) Set(key string, v any) error {
	f.mu.Lock()
	if key == prefsHostsKey {
		f.hostSets++
		if f.failNext {
			err := f.failErr
			f.mu.Unlock()
			return err
		}
	}
	f.mu.Unlock()
	return f.inner.Set(key, v)
}

func (f *faultyHostPrefsBackend) Delete(key string) error {
	return f.inner.Delete(key)
}

func (f *faultyHostPrefsBackend) hostSetCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.hostSets
}

func (f *faultyHostPrefsBackend) setFail(fail bool) {
	f.mu.Lock()
	f.failNext = fail
	f.mu.Unlock()
}

func TestApplyHostRelayWelcomeUpdateAtomicAndFailureRollback(t *testing.T) {
	makeKey := func(seed byte) string {
		b := make([]byte, 32)
		for i := range b {
			b[i] = seed + byte(i)
		}
		return relaytransport.EncodeKey(b)
	}
	oldKey := makeKey(1)
	newKey := makeKey(2)
	failedKey := makeKey(3)
	oldPin := relaytransport.ComputeSPKIPin([]byte("config-atomic-old-pin"))
	newPin := relaytransport.ComputeSPKIPin([]byte("config-atomic-new-pin"))
	failedPin := relaytransport.ComputeSPKIPin([]byte("config-atomic-failed-pin"))
	canonRelay := "wss://relay.example.test"

	diskErr := errors.New("simulated preferences write failure")
	prefs := &faultyHostPrefsBackend{
		inner:   NewMemoryPreferencesBackend(),
		failErr: diskErr,
	}
	secrets := NewMemorySecretsBackend()
	store := NewStore(prefs, secrets)

	initial := HostProfile{
		ID:                    "atomic_host",
		Mode:                  HostModeRelay,
		HostPublicKey:         makeKey(9),
		RelayURL:              canonRelay,
		RelayURLs:             []string{canonRelay},
		RelayListKnown:        true,
		RelaySPKIPins:         map[string][]string{canonRelay + ":443": {oldPin}},
		RelayStaticPublicKeys: map[string]string{canonRelay + ".": oldKey},
		LANNoiseURLs:          []string{"ws://192.168.1.10:39081"},
		VPNNoiseURLs:          []string{"ws://10.66.0.10:39081"},
		PhoneID:               "phone_v1",
	}
	if err := store.UpsertHost(initial); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	beforeSets := prefs.hostSetCount()

	// 1. Valid rotation writes ALL fields in exactly ONE PreferencesBackend.Set call.
	updated, err := store.ApplyHostRelayWelcomeUpdate(initial.ID, HostRelayWelcomeUpdate{
		LANNoiseURLs:          []string{"ws://192.168.1.20:39081"},
		RelayURLs:             []string{canonRelay},
		VPNNoiseURLs:          []string{"ws://10.66.0.20:39081"},
		PhoneID:               "phone_v2",
		RelaySPKIPins:         map[string][]string{canonRelay + ":443": {newPin}},
		RelayStaticPublicKeys: map[string]string{canonRelay + ".": newKey},
	})
	if err != nil || !updated {
		t.Fatalf("ApplyHostRelayWelcomeUpdate: updated=%v err=%v", updated, err)
	}
	if gotCalls := prefs.hostSetCount() - beforeSets; gotCalls != 1 {
		t.Fatalf("ApplyHostRelayWelcomeUpdate issued %d host Set calls, want 1", gotCalls)
	}

	assertConsistent := func(label string, wantPin, wantKey, wantLAN, wantVPN, wantPhone string) {
		t.Helper()
		for _, pair := range []struct {
			src string
			h   HostProfile
		}{
			{"in-memory", func() HostProfile { h, _ := store.Host(initial.ID); return h }()},
			{"reloaded", func() HostProfile { h, _ := NewStore(prefs, secrets).Host(initial.ID); return h }()},
		} {
			if len(pair.h.RelaySPKIPins) != 1 || !slices.Equal(pair.h.RelaySPKIPins[canonRelay], []string{wantPin}) {
				t.Fatalf("%s (%s): RelaySPKIPins = %v, want [%s]", label, pair.src, pair.h.RelaySPKIPins, wantPin)
			}
			if len(pair.h.RelayStaticPublicKeys) != 1 || pair.h.RelayStaticPublicKeys[canonRelay] != wantKey {
				t.Fatalf("%s (%s): RelayStaticPublicKeys = %v, want %s", label, pair.src, pair.h.RelayStaticPublicKeys, wantKey)
			}
			if !slices.Equal(pair.h.LANNoiseURLs, []string{wantLAN}) {
				t.Fatalf("%s (%s): LANNoiseURLs = %v, want [%s]", label, pair.src, pair.h.LANNoiseURLs, wantLAN)
			}
			if !slices.Equal(pair.h.VPNNoiseURLs, []string{wantVPN}) {
				t.Fatalf("%s (%s): VPNNoiseURLs = %v, want [%s]", label, pair.src, pair.h.VPNNoiseURLs, wantVPN)
			}
			if pair.h.PhoneID != wantPhone {
				t.Fatalf("%s (%s): PhoneID = %q, want %q", label, pair.src, pair.h.PhoneID, wantPhone)
			}
		}
	}
	assertConsistent("after valid rotation", newPin, newKey, "ws://192.168.1.20:39081", "ws://10.66.0.20:39081", "phone_v2")

	// 2. Failing PreferencesBackend.Set leaves BOTH in-memory and reloaded stores strictly unchanged.
	prefs.setFail(true)
	updated, err = store.ApplyHostRelayWelcomeUpdate(initial.ID, HostRelayWelcomeUpdate{
		LANNoiseURLs:          []string{"ws://192.168.1.99:39081"},
		RelayURLs:             []string{"wss://other.example.test"},
		VPNNoiseURLs:          []string{"ws://10.66.0.99:39081"},
		PhoneID:               "phone_failed",
		RelaySPKIPins:         map[string][]string{canonRelay: {failedPin}},
		RelayStaticPublicKeys: map[string]string{canonRelay: failedKey},
	})
	if !errors.Is(err, diskErr) || updated {
		t.Fatalf("failing ApplyHostRelayWelcomeUpdate = (updated=%v, err=%v), want (false, diskErr)", updated, err)
	}
	assertConsistent("after failed atomic rotation", newPin, newKey, "ws://192.168.1.20:39081", "ws://10.66.0.20:39081", "phone_v2")

	// 3. Individual UpdateHost* helpers must also avoid mutating in-memory state when Set fails.
	if ok, err := store.UpdateHostRelaySPKIPins(initial.ID, map[string][]string{canonRelay: {failedPin}}); !errors.Is(err, diskErr) || ok {
		t.Fatalf("UpdateHostRelaySPKIPins fail = (%v, %v)", ok, err)
	}
	if ok, err := store.UpdateHostRelayStaticPublicKeys(initial.ID, map[string]string{canonRelay: failedKey}); !errors.Is(err, diskErr) || ok {
		t.Fatalf("UpdateHostRelayStaticPublicKeys fail = (%v, %v)", ok, err)
	}
	if ok, err := store.UpdateHostRelayDiscovery(initial.ID, []string{"ws://192.168.1.88:39081"}, []string{"wss://other.example.test"}, "phone_bad", ""); !errors.Is(err, diskErr) || ok {
		t.Fatalf("UpdateHostRelayDiscovery fail = (%v, %v)", ok, err)
	}
	if ok, err := store.UpdateHostVPNNoiseURLs(initial.ID, []string{"ws://10.66.0.88:39081"}); !errors.Is(err, diskErr) || ok {
		t.Fatalf("UpdateHostVPNNoiseURLs fail = (%v, %v)", ok, err)
	}
	assertConsistent("after individual UpdateHost* failures", newPin, newKey, "ws://192.168.1.20:39081", "ws://10.66.0.20:39081", "phone_v2")

	// 4. Legacy workspace proof key is superseded atomically on PhoneID rotation and cleared by ForgetWorkspaceProof.
	prefs.setFail(false)
	curHost, _ := store.Host(initial.ID)
	curHost.AccountID = "acct_legacy"
	curHost.TenantID = "ten_legacy"
	if err := store.UpsertHost(curHost); err != nil {
		t.Fatalf("UpsertHost account: %v", err)
	}
	binding := BindCredentials("", []byte("noise-key-legacy"))
	if err := prefs.Set(workspaceProofKey(initial.ID), binding.proof(curHost)); err != nil {
		t.Fatalf("seed legacy proof: %v", err)
	}
	if !store.CanResumeWorkspace(curHost, binding) {
		t.Fatal("expected legacy workspace proof to validate before rotation")
	}
	beforeSets = prefs.hostSetCount()
	if ok, err := store.ApplyHostRelayWelcomeUpdate(initial.ID, HostRelayWelcomeUpdate{
		PhoneID:              "phone_v3",
		RebindWorkspaceProof: true,
		WorkspaceKey:         binding,
	}); err != nil || !ok {
		t.Fatalf("ApplyHostRelayWelcomeUpdate rebind: ok=%v err=%v", ok, err)
	}
	if got := prefs.hostSetCount() - beforeSets; got != 1 {
		t.Fatalf("expected 1 host Set on PhoneID+proof rotation, got %d", got)
	}
	reloadedStore := NewStore(prefs, secrets)
	rotatedHost, _ := reloadedStore.Host(initial.ID)
	if rotatedHost.PhoneID != "phone_v3" {
		t.Fatalf("rotated PhoneID = %q, want phone_v3", rotatedHost.PhoneID)
	}
	if !store.CanResumeWorkspace(rotatedHost, binding) || !reloadedStore.CanResumeWorkspace(rotatedHost, binding) {
		t.Fatal("expected rebound proof to validate on both live and reloaded stores")
	}
	if store.CanResumeWorkspace(curHost, binding) || reloadedStore.CanResumeWorkspace(curHost, binding) {
		t.Fatal("stale legacy proof unexpectedly validated old PhoneID after embedded rebind")
	}
	if err := store.ForgetWorkspaceProof(initial.ID); err != nil {
		t.Fatalf("ForgetWorkspaceProof: %v", err)
	}
	if store.CanResumeWorkspace(rotatedHost, binding) || NewStore(prefs, secrets).CanResumeWorkspace(rotatedHost, binding) {
		t.Fatal("ForgetWorkspaceProof failed to revoke embedded and legacy proofs")
	}
}
