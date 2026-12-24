package config

import (
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestWorkspaceBindingRequiresExactCredentials(t *testing.T) {
	prefs := NewMemoryPreferencesBackend()
	s := NewStore(prefs, NewMemorySecretsBackend())
	h := HostProfile{ID: "host", Mode: HostModeCompanion, AccountID: "alice", PrimaryURL: "https://example.invalid", AddedAt: time.Unix(1, 0)}
	key := BindCredentials("first", nil)
	if s.CanResumeWorkspace(h, key) || WorkspaceScope(h, "", "team") != "" {
		t.Fatal("historical profile treated as proof")
	}
	if err := s.RememberWorkspace(h, key); err != nil {
		t.Fatal(err)
	}
	if !s.CanResumeWorkspace(h, key) || s.CanResumeWorkspace(h, BindCredentials("second", nil)) || s.CanResumeWorkspace(h, CredentialBinding{}) {
		t.Fatal("credential binding mismatch")
	}
	for _, change := range []func(*HostProfile){
		func(h *HostProfile) { h.AccountID = "bob" },
		func(h *HostProfile) { h.TenantID = "team" },
		func(h *HostProfile) { h.ID = "other" },
		func(h *HostProfile) { h.DeviceID = "device" },
		func(h *HostProfile) { h.AddedAt = h.AddedAt.Add(time.Second) },
		func(h *HostProfile) { h.PrimaryURL = "https://other.invalid" },
	} {
		next := h
		change(&next)
		if s.CanResumeWorkspace(next, key) {
			t.Fatal("proof followed a different profile")
		}
	}
	h.Mode = HostModeRelay
	h.HostPublicKey = "one"
	scope := WorkspaceScope(h, h.AccountID, "")
	h.HostPublicKey = "two"
	if scope == "" || scope == WorkspaceScope(h, h.AccountID, "") {
		t.Fatal("relay scope ignored full public key")
	}
}

func TestSavePairingDoesNotInheritPreviousAccountIdentity(t *testing.T) {
	s := NewStore(NewMemoryPreferencesBackend(), NewMemorySecretsBackend())
	old := HostProfile{
		ID:         "host",
		Mode:       HostModeCompanion,
		AccountID:  "old-account",
		TenantID:   "old-tenant",
		PrimaryURL: "https://old.invalid",
		AddedAt:    time.Unix(1, 0),
	}
	if err := s.UpsertHost(old); err != nil {
		t.Fatal(err)
	}
	binding := BindCredentials("old-token", nil)
	if err := s.RememberWorkspace(old, binding); err != nil {
		t.Fatal(err)
	}
	next := old
	next.AccountID = ""
	next.TenantID = ""
	next.PrimaryURL = "https://new.invalid"
	if err := s.SavePairing(next, func() error { return s.SaveSecret(next.ID, "new-token") }); err != nil {
		t.Fatal(err)
	}
	got, ok := s.Host(next.ID)
	if !ok {
		t.Fatal("paired host was not saved")
	}
	if got.AccountID != "" || got.TenantID != "" {
		t.Fatalf("SavePairing inherited prior identity metadata: %+v", got)
	}
	if s.CanResumeWorkspace(got, binding) {
		t.Fatal("pairing replacement retained prior workspace proof")
	}
}

func TestSelectionAndInterruptedPairingAcrossRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "preferences.json")
	backend := NewFilePreferencesBackend(path)
	secrets := NewMemorySecretsBackend()
	a := HostProfile{ID: "a", PrimaryURL: "https://a.invalid"}
	b := HostProfile{ID: "b", PrimaryURL: "https://b.invalid"}
	if err := backend.Set(prefsHostsKey, []HostProfile{a, b}); err != nil {
		t.Fatal(err)
	}
	legacy := AppPreferences{ActiveHostID: a.ID}
	if err := backend.Set(prefsAppKey, legacy); err != nil {
		t.Fatal(err)
	}
	restart := func(want string) *Store {
		t.Helper()
		s := NewStore(NewFilePreferencesBackend(path), secrets)
		if got := s.Preferences().ActiveHostID; got != want {
			t.Fatalf("selected %q, want %q", got, want)
		}
		return s
	}
	s := restart("")
	if err := s.SetActiveHost(a.ID); err != nil {
		t.Fatal(err)
	}
	s = restart(a.ID)
	if err := s.RemoveHost(a.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.SetPreferences(legacy); err != nil {
		t.Fatal(err)
	}
	s = restart("")
	if err := s.SetActiveHost(b.ID); err != nil {
		t.Fatal(err)
	}
	s = restart(b.ID)
	fail := errors.New("interrupted")
	if err := s.SavePairing(b, func() error { return fail }); !errors.Is(err, fail) {
		t.Fatal("missing storage error")
	}
	s = restart("")
	if s.PairingComplete(b.ID) {
		t.Fatal("interrupted pairing recovered a mixed credential")
	}
	if err := s.SavePairing(b, func() error { return s.SaveSecret(b.ID, "fresh") }); err != nil {
		t.Fatal(err)
	}
	if !s.PairingComplete(b.ID) {
		t.Fatal("fresh explicit pairing blocked")
	}
}
