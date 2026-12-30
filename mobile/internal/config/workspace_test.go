package config

import (
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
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

type hookedConfigPrefsBackend struct {
	inner    PreferencesBackend
	mu       sync.Mutex
	onSet    func(key string)
	onDelete func(key string)
}

func (b *hookedConfigPrefsBackend) Get(key string, v any) bool {
	return b.inner.Get(key, v)
}

func (b *hookedConfigPrefsBackend) Set(key string, v any) error {
	err := b.inner.Set(key, v)
	b.mu.Lock()
	fn := b.onSet
	b.mu.Unlock()
	if fn != nil {
		fn(key)
	}
	return err
}

func (b *hookedConfigPrefsBackend) Delete(key string) error {
	b.mu.Lock()
	fn := b.onDelete
	b.mu.Unlock()
	if fn != nil {
		fn(key)
	}
	return b.inner.Delete(key)
}

func TestV2R5F6FlushPrefsUnlimitedConvergencePreservesFreshProofAfterFourInterleavedWrites(t *testing.T) {
	t.Parallel()
	prefs := &hookedConfigPrefsBackend{inner: NewMemoryPreferencesBackend()}
	secrets := NewMemorySecretsBackend()
	s := NewStore(prefs, secrets)

	h := HostProfile{
		ID:         "host_r5f6",
		Mode:       HostModeDirect,
		AccountID:  "acct_1",
		TenantID:   "ten_1",
		PrimaryURL: "https://r5f6.invalid",
		AddedAt:    time.Unix(1700000100, 0).UTC(),
	}
	if err := s.UpsertHost(h); err != nil {
		t.Fatal(err)
	}
	oldKey := BindCredentials("old-token-r5f6", nil)
	freshKey := BindCredentials("fresh-token-r5f6", nil)
	if err := s.RememberWorkspace(h, oldKey); err != nil {
		t.Fatal(err)
	}
	oldProof, shouldClear := s.WorkspaceProofFor(h.ID, h.AddedAt, oldKey)
	if !shouldClear || len(oldProof) == 0 {
		t.Fatal("expected initial workspace proof")
	}

	var (
		armed         atomic.Bool
		hostsSetCount atomic.Int32
		lockFreeAll   atomic.Bool
	)
	lockFreeAll.Store(true)
	prefs.mu.Lock()
	prefs.onSet = func(key string) {
		if !armed.Load() || key != prefsHostsKey {
			return
		}
		if s.mu.TryLock() {
			s.mu.Unlock()
		} else {
			lockFreeAll.Store(false)
		}
		n := hostsSetCount.Add(1)
		switch n {
		case 1, 2, 3:
			if _, err := s.UpdateHostRTT(h.ID, int(10+n)); err != nil {
				t.Errorf("UpdateHostRTT write %d: %v", n, err)
			}
		case 4:
			if err := s.RememberWorkspace(h, freshKey); err != nil {
				t.Errorf("RememberWorkspace(fresh) write 4: %v", err)
			}
		}
	}
	prefs.mu.Unlock()

	armed.Store(true)
	if err := s.ForgetWorkspaceProofIfMatches(h.ID, oldProof); err != nil {
		t.Fatalf("ForgetWorkspaceProofIfMatches: %v", err)
	}
	armed.Store(false)

	if !lockFreeAll.Load() {
		t.Fatal("R5 F6 regression: prefs.Set ran while holding config.Store.mu")
	}
	if got := hostsSetCount.Load(); got < 5 {
		t.Fatalf("R5 F6 regression: expected >= 5 converged linger.hosts.v1 writes (uncapped drainer), got %d", got)
	}
	if !s.CanResumeWorkspace(h, freshKey) {
		t.Fatal("R5 F6 regression: fresh proof missing in RAM after 4 interleaved writes")
	}
	reloaded := NewStore(prefs, secrets)
	if !reloaded.CanResumeWorkspace(h, freshKey) {
		t.Fatal("R5 F6 regression: fresh proof overwritten on disk after 4th prefs.Set write")
	}
	gotHost, ok := reloaded.Host(h.ID)
	if !ok || gotHost.LastRTTMs != 13 {
		t.Fatalf("expected converged LastRTTMs=13 on disk, got ok=%v host=%+v", ok, gotHost)
	}
}

func TestV2R5F7StoreLoadDuringPrefsDeleteHookNeverResurrectsRevokedProof(t *testing.T) {
	t.Parallel()
	prefs := &hookedConfigPrefsBackend{inner: NewMemoryPreferencesBackend()}
	secrets := NewMemorySecretsBackend()
	s := NewStore(prefs, secrets)

	h := HostProfile{
		ID:         "host_r5f7",
		Mode:       HostModeDirect,
		AccountID:  "acct_1",
		TenantID:   "ten_1",
		PrimaryURL: "https://r5f7.invalid",
		AddedAt:    time.Unix(1700000200, 0).UTC(),
	}
	if err := s.UpsertHost(h); err != nil {
		t.Fatal(err)
	}
	oldKey := BindCredentials("old-token-r5f7", nil)
	if err := s.RememberWorkspace(h, oldKey); err != nil {
		t.Fatal(err)
	}
	oldProof, shouldClear := s.WorkspaceProofFor(h.ID, h.AddedAt, oldKey)
	if !shouldClear || len(oldProof) == 0 {
		t.Fatal("expected initial workspace proof")
	}

	var (
		armed                atomic.Bool
		hostsSetBeforeDelete atomic.Bool
		deleteHookFired      atomic.Bool
		diskRevokedDuringDel atomic.Bool
		hostsWriteSeen       atomic.Bool
	)
	prefs.mu.Lock()
	prefs.onSet = func(key string) {
		if armed.Load() && key == prefsHostsKey {
			hostsWriteSeen.Store(true)
		}
	}
	prefs.onDelete = func(key string) {
		if !armed.Load() || !strings.HasPrefix(key, "linger.workspace.v1.") {
			return
		}
		deleteHookFired.Store(true)
		hostsSetBeforeDelete.Store(hostsWriteSeen.Load())
		// Call s.Load() synchronously inside prefs.Delete hook: must NOT resurrect
		// the revoked proof in RAM.
		s.Load()
		// A fresh Store opened over the same backend during prefs.Delete must also
		// see the already-persisted revoked state in linger.hosts.v1.
		freshView := NewStore(prefs.inner, secrets)
		if !freshView.CanResumeWorkspace(h, oldKey) {
			diskRevokedDuringDel.Store(true)
		}
	}
	prefs.mu.Unlock()

	armed.Store(true)
	if err := s.ForgetWorkspaceProofIfMatches(h.ID, oldProof); err != nil {
		t.Fatalf("ForgetWorkspaceProofIfMatches: %v", err)
	}
	armed.Store(false)

	if !deleteHookFired.Load() {
		t.Fatal("expected prefs.Delete hook to fire")
	}
	if !hostsSetBeforeDelete.Load() {
		t.Fatal("R5 F7 regression: prefs.Delete ran BEFORE linger.hosts.v1 was persisted")
	}
	if !diskRevokedDuringDel.Load() {
		t.Fatal("R5 F7 regression: disk still held revoked proof during prefs.Delete hook")
	}
	if s.CanResumeWorkspace(h, oldKey) {
		t.Fatal("R5 F7 regression: Store.Load() during prefs.Delete resurrected revoked proof in RAM")
	}
	s.Load()
	if s.CanResumeWorkspace(h, oldKey) {
		t.Fatal("R5 F7 regression: subsequent Store.Load() resurrected revoked proof in RAM")
	}
	reloaded := NewStore(prefs, secrets)
	if reloaded.CanResumeWorkspace(h, oldKey) {
		t.Fatal("R5 F7 regression: reopened config.Store resurrected revoked proof")
	}
}
