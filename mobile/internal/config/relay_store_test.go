package config

import (
	"bytes"
	"errors"
	"testing"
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
		RelayURL:       "wss://relay.heylinger.com/",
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
	if saved.RelayURL != "wss://relay.heylinger.com" || !saved.HasRelayConfig() {
		t.Fatalf("unexpected relay profile: %+v", saved)
	}
	if !saved.PushRepliesEnabled() || !saved.PushDecisionsEnabled() || saved.PushWhenActive {
		t.Fatalf("unexpected default push prefs: replies=%v decisions=%v when_active=%v",
			saved.PushRepliesEnabled(), saved.PushDecisionsEnabled(), saved.PushWhenActive)
	}

	// Update relay config & push settings atomically.
	ok, err := store.UpdateHostRelayConfig(profile.ID, "wss://relay2.example.com/", saved.HostPublicKey, RoutePreferenceRelay)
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
