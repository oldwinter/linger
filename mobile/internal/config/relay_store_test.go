package config

import (
	"bytes"
	"errors"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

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
	inner           *MemoryPreferencesBackend
	mu              sync.Mutex
	hostSets        int
	failNext        bool
	failErr         error
	failDeleteKey   string
	failDeleteError error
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
	f.mu.Lock()
	if f.failDeleteKey != "" && key == f.failDeleteKey {
		err := f.failDeleteError
		f.mu.Unlock()
		return err
	}
	f.mu.Unlock()
	return f.inner.Delete(key)
}

func (f *faultyHostPrefsBackend) setFailDelete(key string, err error) {
	f.mu.Lock()
	f.failDeleteKey = key
	f.failDeleteError = err
	f.mu.Unlock()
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

	// 4. Unmigrated legacy workspace proof is superseded atomically on PhoneID rotation and cleared by ForgetWorkspaceProof.
	legacyPrefs := &faultyHostPrefsBackend{
		inner:   NewMemoryPreferencesBackend(),
		failErr: diskErr,
	}
	legacyHost := HostProfile{
		ID:            "legacy_upgrade_host",
		Mode:          HostModeRelay,
		HostPublicKey: makeKey(12),
		RelayURL:      canonRelay,
		PhoneID:       "phone_v2",
		AccountID:     "acct_legacy",
		TenantID:      "ten_legacy",
		AddedAt:       time.Unix(1700000000, 0).UTC(),
	}
	binding := BindCredentials("", []byte("noise-key-legacy"))
	// Simulate pre-upgrade persisted state: plain HostProfile list + legacy workspace key.
	if err := legacyPrefs.Set(prefsHostsKey, []HostProfile{legacyHost}); err != nil {
		t.Fatalf("seed legacy hosts: %v", err)
	}
	if err := legacyPrefs.Set(workspaceProofKey(legacyHost.ID), binding.proof(legacyHost)); err != nil {
		t.Fatalf("seed legacy proof: %v", err)
	}
	legacyStore := NewStore(legacyPrefs, secrets)
	if !legacyStore.CanResumeWorkspace(legacyHost, binding) {
		t.Fatal("expected unmigrated legacy workspace proof to validate before rotation")
	}
	beforeSets = legacyPrefs.hostSetCount()
	if ok, err := legacyStore.ApplyHostRelayWelcomeUpdate(legacyHost.ID, HostRelayWelcomeUpdate{
		PhoneID:              "phone_v3",
		RebindWorkspaceProof: true,
		WorkspaceKey:         binding,
	}); err != nil || !ok {
		t.Fatalf("ApplyHostRelayWelcomeUpdate rebind: ok=%v err=%v", ok, err)
	}
	if got := legacyPrefs.hostSetCount() - beforeSets; got != 1 {
		t.Fatalf("expected 1 host Set on PhoneID+proof rotation, got %d", got)
	}
	reloadedStore := NewStore(legacyPrefs, secrets)
	rotatedHost, _ := reloadedStore.Host(legacyHost.ID)
	if rotatedHost.PhoneID != "phone_v3" {
		t.Fatalf("rotated PhoneID = %q, want phone_v3", rotatedHost.PhoneID)
	}
	if !legacyStore.CanResumeWorkspace(rotatedHost, binding) || !reloadedStore.CanResumeWorkspace(rotatedHost, binding) {
		t.Fatal("expected rebound proof to validate on both live and reloaded stores")
	}
	if legacyStore.CanResumeWorkspace(legacyHost, binding) || reloadedStore.CanResumeWorkspace(legacyHost, binding) {
		t.Fatal("stale legacy proof unexpectedly validated old PhoneID after embedded rebind")
	}
	if err := legacyStore.ForgetWorkspaceProof(legacyHost.ID); err != nil {
		t.Fatalf("ForgetWorkspaceProof: %v", err)
	}
	if legacyStore.CanResumeWorkspace(rotatedHost, binding) || NewStore(legacyPrefs, secrets).CanResumeWorkspace(rotatedHost, binding) {
		t.Fatal("ForgetWorkspaceProof failed to revoke embedded and legacy proofs")
	}
}

func TestWorkspaceProofMigratedBlocksLegacyFallbackAfterRoundTripToOldPhoneID(t *testing.T) {
	keyBytes := make([]byte, 32)
	for i := range keyBytes {
		keyBytes[i] = byte(i + 5)
	}
	hostKey := relaytransport.EncodeKey(keyBytes)
	binding := BindCredentials("", []byte("noise-key-roundtrip"))

	path := filepath.Join(t.TempDir(), "preferences.json")
	filePrefs := NewFilePreferencesBackend(path)
	secrets := NewMemorySecretsBackend()

	oldHost := HostProfile{
		ID:            "migrated_roundtrip",
		Mode:          HostModeRelay,
		HostPublicKey: hostKey,
		RelayURL:      "wss://relay.example.test",
		PhoneID:       "old",
		AccountID:     "acct_rt",
		TenantID:      "ten_rt",
		AddedAt:       time.Unix(1700000100, 0).UTC(),
	}
	// Seed pre-upgrade file state: unmigrated host + legacy workspace proof bound to "old".
	if err := filePrefs.Set(prefsHostsKey, []HostProfile{oldHost}); err != nil {
		t.Fatalf("seed hosts: %v", err)
	}
	if err := filePrefs.Set(workspaceProofKey(oldHost.ID), binding.proof(oldHost)); err != nil {
		t.Fatalf("seed legacy proof: %v", err)
	}

	store := NewStore(filePrefs, secrets)
	if !store.CanResumeWorkspace(oldHost, binding) {
		t.Fatal("precondition: unmigrated legacy proof should validate")
	}

	// Step 1: Verified Welcome rotates PhoneID old -> new (single write; legacy key still on disk).
	if ok, err := store.ApplyHostRelayWelcomeUpdate(oldHost.ID, HostRelayWelcomeUpdate{
		PhoneID:              "new",
		RebindWorkspaceProof: true,
		WorkspaceKey:         binding,
	}); err != nil || !ok {
		t.Fatalf("verified rotation old->new failed: ok=%v err=%v", ok, err)
	}
	newHost, _ := store.Host(oldHost.ID)
	if newHost.PhoneID != "new" || !store.CanResumeWorkspace(newHost, binding) {
		t.Fatalf("expected PhoneID=new with valid embedded proof, got %+v", newHost)
	}

	// Step 2: Unverified Welcome rotates PhoneID new -> old WITHOUT RebindWorkspaceProof.
	if ok, err := store.ApplyHostRelayWelcomeUpdate(oldHost.ID, HostRelayWelcomeUpdate{
		PhoneID:              "old",
		RebindWorkspaceProof: false,
	}); err != nil || !ok {
		t.Fatalf("non-rebind rotation new->old failed: ok=%v err=%v", ok, err)
	}

	// Both live store and freshly reloaded file-backed store must refuse legacy fallback!
	reloadedStore := NewStore(NewFilePreferencesBackend(path), secrets)
	reloadedHost, _ := reloadedStore.Host(oldHost.ID)
	if reloadedHost.PhoneID != "old" {
		t.Fatalf("reloaded PhoneID = %q, want old", reloadedHost.PhoneID)
	}
	if store.CanResumeWorkspace(oldHost, binding) || store.CanResumeWorkspace(reloadedHost, binding) {
		t.Fatal("live store fell back to stale legacy proof after PhoneID returned to old")
	}
	if reloadedStore.CanResumeWorkspace(oldHost, binding) || reloadedStore.CanResumeWorkspace(reloadedHost, binding) {
		t.Fatal("reloaded file-backed store fell back to stale legacy proof after PhoneID returned to old")
	}
}

func TestUpsertHostBindingFieldChangeClearsProofAndBlocksLegacyFallback(t *testing.T) {
	keyBytes := make([]byte, 32)
	for i := range keyBytes {
		keyBytes[i] = byte(i + 15)
	}
	hostKey := relaytransport.EncodeKey(keyBytes)
	binding := BindCredentials("tok_upsert", []byte("noise_upsert"))

	for _, proofMode := range []string{"embedded", "legacy"} {
		for _, field := range []string{"phone_id", "added_at"} {
			t.Run(proofMode+"_"+field, func(t *testing.T) {
				prefs := NewMemoryPreferencesBackend()
				secrets := NewMemorySecretsBackend()
				orig := HostProfile{
					ID:            "upsert_host",
					Name:          "Studio Mac",
					Mode:          HostModeRelay,
					HostPublicKey: hostKey,
					RelayURL:      "wss://relay.example.test",
					PhoneID:       "phone_1",
					AccountID:     "acct_1",
					TenantID:      "ten_1",
					AddedAt:       time.Unix(1700000200, 0).UTC(),
				}
				if proofMode == "legacy" {
					if err := prefs.Set(prefsHostsKey, []HostProfile{orig}); err != nil {
						t.Fatal(err)
					}
					if err := prefs.Set(workspaceProofKey(orig.ID), binding.proof(orig)); err != nil {
						t.Fatal(err)
					}
				}
				store := NewStore(prefs, secrets)
				if proofMode == "embedded" {
					if err := store.UpsertHost(orig); err != nil {
						t.Fatal(err)
					}
					if err := store.RememberWorkspace(orig, binding); err != nil {
						t.Fatal(err)
					}
				}
				if !store.CanResumeWorkspace(orig, binding) {
					t.Fatal("precondition: expected valid workspace proof")
				}

				// Non-binding metadata UpsertHost (Name change only) must preserve the valid proof.
				metaOnly := orig
				metaOnly.Name = "Renamed Studio Mac"
				if err := store.UpsertHost(metaOnly); err != nil {
					t.Fatalf("UpsertHost non-binding metadata: %v", err)
				}
				if !store.CanResumeWorkspace(metaOnly, binding) || !NewStore(prefs, secrets).CanResumeWorkspace(metaOnly, binding) {
					t.Fatal("non-binding metadata UpsertHost unexpectedly cleared workspace proof")
				}

				// Binding field change via direct UpsertHost must clear proof and block legacy fallback.
				changed := metaOnly
				if field == "phone_id" {
					changed.PhoneID = "phone_2"
				} else {
					changed.AddedAt = changed.AddedAt.Add(time.Minute)
				}
				if err := store.UpsertHost(changed); err != nil {
					t.Fatalf("UpsertHost binding change: %v", err)
				}
				reloaded := NewStore(prefs, secrets)
				if store.CanResumeWorkspace(orig, binding) || store.CanResumeWorkspace(changed, binding) {
					t.Fatalf("live store kept proof after UpsertHost changed %s", field)
				}
				if reloaded.CanResumeWorkspace(orig, binding) || reloaded.CanResumeWorkspace(changed, binding) {
					t.Fatalf("reloaded store kept proof after UpsertHost changed %s", field)
				}
			})
		}
	}
}

func TestUpsertHostPreservesZeroAddedAtAndProofOnMetadataRename(t *testing.T) {
	keyBytes := make([]byte, 32)
	for i := range keyBytes {
		keyBytes[i] = byte(i + 35)
	}
	hostKey := relaytransport.EncodeKey(keyBytes)
	binding := BindCredentials("tok_zero_added_at", []byte("noise_zero_added_at"))

	for _, proofMode := range []string{"legacy", "embedded"} {
		t.Run(proofMode, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "preferences.json")
			filePrefs := NewFilePreferencesBackend(path)
			secrets := NewMemorySecretsBackend()

			orig := HostProfile{
				ID:            "zero_added_at_" + proofMode,
				Name:          "Old Name",
				Mode:          HostModeRelay,
				HostPublicKey: hostKey,
				RelayURL:      "wss://relay.example.test",
				PhoneID:       "phone_zero",
				AccountID:     "acct_zero",
				TenantID:      "ten_zero",
			}
			if !orig.AddedAt.IsZero() {
				t.Fatal("precondition: expected zero AddedAt")
			}

			// Seed saved host record with zero AddedAt directly on disk, then attach legacy or embedded proof.
			if err := filePrefs.Set(prefsHostsKey, []HostProfile{orig}); err != nil {
				t.Fatalf("seed hosts: %v", err)
			}
			if proofMode == "legacy" {
				if err := filePrefs.Set(workspaceProofKey(orig.ID), binding.proof(orig)); err != nil {
					t.Fatalf("seed legacy proof: %v", err)
				}
			}
			store := NewStore(filePrefs, secrets)
			if proofMode == "embedded" {
				if err := store.RememberWorkspace(orig, binding); err != nil {
					t.Fatalf("RememberWorkspace: %v", err)
				}
			}
			if !store.CanResumeWorkspace(orig, binding) {
				t.Fatal("precondition: expected valid proof before rename")
			}

			// Read via Host(id), change ONLY Name (non-binding metadata), and call UpsertHost.
			loaded, ok := store.Host(orig.ID)
			if !ok || !loaded.AddedAt.IsZero() {
				t.Fatalf("loaded host = %+v (ok=%v), want zero AddedAt", loaded, ok)
			}
			loaded.Name = "Renamed Studio Mac"
			if err := store.UpsertHost(loaded); err != nil {
				t.Fatalf("UpsertHost rename: %v", err)
			}

			updated, ok := store.Host(orig.ID)
			if !ok || updated.Name != "Renamed Studio Mac" || !updated.AddedAt.IsZero() {
				t.Fatalf("updated host = %+v (ok=%v), want renamed host with zero AddedAt", updated, ok)
			}
			reopened := NewStore(NewFilePreferencesBackend(path), secrets)
			reloaded, ok := reopened.Host(orig.ID)
			if !ok || reloaded.Name != "Renamed Studio Mac" || !reloaded.AddedAt.IsZero() {
				t.Fatalf("reloaded host = %+v (ok=%v), want renamed host with zero AddedAt", reloaded, ok)
			}
			if !store.CanResumeWorkspace(updated, binding) || !store.CanResumeWorkspace(reloaded, binding) {
				t.Fatal("live store lost workspace proof on zero-AddedAt metadata rename")
			}
			if !reopened.CanResumeWorkspace(updated, binding) || !reopened.CanResumeWorkspace(reloaded, binding) {
				t.Fatal("reopened store lost workspace proof on zero-AddedAt metadata rename")
			}
		})
	}
}

func TestRemoveHostChecksLegacyDeleteErrorAndSupportsRetry(t *testing.T) {
	keyBytes := make([]byte, 32)
	for i := range keyBytes {
		keyBytes[i] = byte(i + 25)
	}
	hostKey := relaytransport.EncodeKey(keyBytes)
	binding := BindCredentials("", []byte("noise_remove"))
	delErr := errors.New("simulated legacy delete failure")

	prefs := &faultyHostPrefsBackend{inner: NewMemoryPreferencesBackend()}
	secrets := NewMemorySecretsBackend()
	host := HostProfile{
		ID:            "remove_retry_host",
		Name:          "Studio Mac",
		Mode:          HostModeRelay,
		HostPublicKey: hostKey,
		RelayURL:      "wss://relay.example.test",
		PhoneID:       "phone_rm",
		AccountID:     "acct_rm",
		TenantID:      "ten_rm",
		AddedAt:       time.Unix(1700000300, 0).UTC(),
	}
	if err := prefs.Set(prefsHostsKey, []HostProfile{host}); err != nil {
		t.Fatal(err)
	}
	if err := prefs.Set(workspaceProofKey(host.ID), binding.proof(host)); err != nil {
		t.Fatal(err)
	}
	store := NewStore(prefs, secrets)
	if err := store.SetActiveHost(host.ID); err != nil {
		t.Fatal(err)
	}
	if !store.CanResumeWorkspace(host, binding) {
		t.Fatal("precondition: expected legacy proof valid")
	}

	// Inject Delete failure on legacy workspace proof key -> RemoveHost MUST fail and keep host for retry.
	prefs.setFailDelete(workspaceProofKey(host.ID), delErr)
	if err := store.RemoveHost(host.ID); !errors.Is(err, delErr) {
		t.Fatalf("RemoveHost err = %v, want %v", err, delErr)
	}
	if _, ok := store.Host(host.ID); !ok {
		t.Fatal("failed RemoveHost removed host record despite legacy proof Delete error")
	}
	if _, ok := NewStore(prefs, secrets).Host(host.ID); !ok {
		t.Fatal("failed RemoveHost removed host record on disk despite legacy proof Delete error")
	}

	// Clear Delete failure and retry -> succeeds cleanly and deletes both host and legacy proof.
	prefs.setFailDelete("", nil)
	if err := store.RemoveHost(host.ID); err != nil {
		t.Fatalf("retry RemoveHost err = %v, want nil", err)
	}
	if _, ok := store.Host(host.ID); ok {
		t.Fatal("retried RemoveHost left host in memory")
	}
	reloaded := NewStore(prefs, secrets)
	if _, ok := reloaded.Host(host.ID); ok {
		t.Fatal("retried RemoveHost left host on disk")
	}
	if store.CanResumeWorkspace(host, binding) || reloaded.CanResumeWorkspace(host, binding) {
		t.Fatal("retried RemoveHost left legacy workspace proof resumable")
	}
}
