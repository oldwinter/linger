package config

import (
	"errors"
	"path/filepath"
	"slices"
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
		writersWG     sync.WaitGroup
	)
	lockFreeAll.Store(true)
	waitRevAdvance := func(before uint64) {
		deadline := time.Now().Add(3 * time.Second)
		for {
			s.mu.RLock()
			cur := s.hostsRev
			s.mu.RUnlock()
			if cur > before {
				return
			}
			if time.Now().After(deadline) {
				t.Errorf("timed out waiting for hostsRev to advance past %d", before)
				return
			}
			time.Sleep(time.Millisecond)
		}
	}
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
			s.mu.RLock()
			before := s.hostsRev
			s.mu.RUnlock()
			writersWG.Add(1)
			go func(val int) {
				defer writersWG.Done()
				if _, err := s.UpdateHostRTT(h.ID, val); err != nil {
					t.Errorf("UpdateHostRTT write %d: %v", val-10, err)
				}
			}(int(10 + n))
			waitRevAdvance(before)
		case 4:
			s.mu.RLock()
			before := s.hostsRev
			s.mu.RUnlock()
			writersWG.Add(1)
			go func() {
				defer writersWG.Done()
				if err := s.RememberWorkspace(h, freshKey); err != nil {
					t.Errorf("RememberWorkspace(fresh) write 4: %v", err)
				}
			}()
			waitRevAdvance(before)
		}
	}
	prefs.mu.Unlock()

	armed.Store(true)
	if err := s.ForgetWorkspaceProofIfMatches(h.ID, oldProof); err != nil {
		t.Fatalf("ForgetWorkspaceProofIfMatches: %v", err)
	}
	writersWG.Wait()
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

type blockingSetPrefsBackend struct {
	inner    PreferencesBackend
	mu       sync.Mutex
	onSet    func(key string, v any, callInner func() error) error
	onDelete func(key string, callInner func() error) error
}

func (b *blockingSetPrefsBackend) Get(key string, v any) bool { return b.inner.Get(key, v) }
func (b *blockingSetPrefsBackend) Delete(key string) error {
	b.mu.Lock()
	fn := b.onDelete
	b.mu.Unlock()
	if fn != nil {
		return fn(key, func() error { return b.inner.Delete(key) })
	}
	return b.inner.Delete(key)
}
func (b *blockingSetPrefsBackend) Set(key string, v any) error {
	b.mu.Lock()
	fn := b.onSet
	b.mu.Unlock()
	if fn != nil {
		return fn(key, v, func() error { return b.inner.Set(key, v) })
	}
	return b.inner.Set(key, v)
}

func TestV2R6P1_3SavePairingDurabilityWhileUpdateHostRTTBlockedAndFails(t *testing.T) {
	t.Parallel()

	t.Run("replacement_persists_when_blocked_rtt_fails", func(t *testing.T) {
		t.Parallel()

		prefs := &blockingSetPrefsBackend{inner: NewMemoryPreferencesBackend()}
		secrets := NewMemorySecretsBackend()
		s := NewStore(prefs, secrets)

		orig := HostProfile{
			ID:         "host_r6p1_3a",
			Mode:       HostModeCompanion,
			PrimaryURL: "https://old.r6p1-3.invalid",
			AddedAt:    time.Unix(1700001000, 0).UTC(),
		}
		if err := s.UpsertHost(orig); err != nil {
			t.Fatalf("UpsertHost orig: %v", err)
		}

		rttEntered := make(chan struct{})
		releaseRTT := make(chan struct{})
		rttErr := errors.New("simulated rtt disk failure")
		var blockFirst atomic.Bool
		blockFirst.Store(true)
		var armed atomic.Bool
		prefs.mu.Lock()
		prefs.onSet = func(key string, v any, callInner func() error) error {
			if armed.Load() && key == prefsHostsKey && blockFirst.CompareAndSwap(true, false) {
				close(rttEntered)
				<-releaseRTT
				return rttErr
			}
			return callInner()
		}
		prefs.mu.Unlock()

		armed.Store(true)
		rttDone := make(chan error, 1)
		go func() {
			_, err := s.UpdateHostRTT(orig.ID, 42)
			rttDone <- err
		}()

		select {
		case <-rttEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for UpdateHostRTT to enter prefs.Set")
		}

		// Launch SavePairing concurrently while UpdateHostRTT is blocked in prefs.Set.
		// prefsIOMu serializes SavePairing strictly behind UpdateHostRTT without skipping.
		replacement := orig
		replacement.PrimaryURL = "https://new.r6p1-3.invalid"
		replacement.AddedAt = orig.AddedAt.Add(time.Minute)
		var credSaved atomic.Bool
		saveDone := make(chan error, 1)
		go func() {
			saveDone <- s.SavePairing(replacement, func() error {
				credSaved.Store(true)
				return s.SaveSecret(replacement.ID, "fresh-cred")
			})
		}()
		time.Sleep(15 * time.Millisecond)

		// Now fail the blocked UpdateHostRTT write: SavePairing acquires prefsIOMu
		// next and persists its replacement profile durably.
		close(releaseRTT)
		if gotErr := <-rttDone; !errors.Is(gotErr, rttErr) {
			t.Fatalf("UpdateHostRTT err = %v, want %v", gotErr, rttErr)
		}
		if err := <-saveDone; err != nil {
			t.Fatalf("SavePairing while UpdateHostRTT blocked: %v", err)
		}
		armed.Store(false)
		if !credSaved.Load() {
			t.Fatal("expected SavePairing credential callback to run")
		}

		live, ok := s.Host(orig.ID)
		if !ok || live.PrimaryURL != replacement.PrimaryURL {
			t.Fatalf("R6 P1 #3 regression: live host clobbered after RTT failure: %+v", live)
		}
		reloaded := NewStore(prefs.inner, secrets)
		disk, ok := reloaded.Host(orig.ID)
		if !ok || disk.PrimaryURL != replacement.PrimaryURL {
			t.Fatalf("R6 P1 #3 regression: reopened host lost SavePairing replacement: %+v", disk)
		}
	})

	t.Run("save_pairing_returns_error_and_skips_callback_when_own_write_fails", func(t *testing.T) {
		t.Parallel()

		prefs := &blockingSetPrefsBackend{inner: NewMemoryPreferencesBackend()}
		secrets := NewMemorySecretsBackend()
		s := NewStore(prefs, secrets)

		orig := HostProfile{
			ID:         "host_r6p1_3b",
			Mode:       HostModeCompanion,
			PrimaryURL: "https://old.r6p1-3b.invalid",
			AddedAt:    time.Unix(1700001100, 0).UTC(),
		}
		if err := s.UpsertHost(orig); err != nil {
			t.Fatalf("UpsertHost orig: %v", err)
		}

		rttEntered := make(chan struct{})
		releaseRTT := make(chan struct{})
		writeErr := errors.New("simulated hosts write failure")
		var blockFirst atomic.Bool
		blockFirst.Store(true)
		var armed atomic.Bool
		prefs.mu.Lock()
		prefs.onSet = func(key string, v any, callInner func() error) error {
			if armed.Load() && key == prefsHostsKey {
				if blockFirst.CompareAndSwap(true, false) {
					close(rttEntered)
					<-releaseRTT
					return writeErr
				}
				return writeErr
			}
			return callInner()
		}
		prefs.mu.Unlock()

		armed.Store(true)
		rttDone := make(chan error, 1)
		go func() {
			_, err := s.UpdateHostRTT(orig.ID, 55)
			rttDone <- err
		}()
		select {
		case <-rttEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for UpdateHostRTT")
		}

		replacement := orig
		replacement.PrimaryURL = "https://fail.r6p1-3b.invalid"
		var credCalled atomic.Bool
		saveDone := make(chan error, 1)
		go func() {
			saveDone <- s.SavePairing(replacement, func() error {
				credCalled.Store(true)
				return nil
			})
		}()
		time.Sleep(15 * time.Millisecond)
		close(releaseRTT)
		<-rttDone
		saveErr := <-saveDone
		armed.Store(false)

		if !errors.Is(saveErr, writeErr) {
			t.Fatalf("R6 P1 #3 regression: SavePairing err = %v, want %v", saveErr, writeErr)
		}
		if credCalled.Load() {
			t.Fatal("R6 P1 #3 regression: SavePairing invoked credential callback despite hosts write failure")
		}
	})
}

func TestV2R6P2_4PanicBeforeHostsSetDuringProofClearPreservesPendingDurability(t *testing.T) {
	t.Parallel()

	prefs := &blockingSetPrefsBackend{inner: NewMemoryPreferencesBackend()}
	secrets := NewMemorySecretsBackend()
	s := NewStore(prefs, secrets)

	h := HostProfile{
		ID:         "host_r6p2_4",
		Mode:       HostModeDirect,
		AccountID:  "acct_1",
		TenantID:   "ten_1",
		PrimaryURL: "https://r6p2-4.invalid",
		AddedAt:    time.Unix(1700001200, 0).UTC(),
	}
	if err := s.UpsertHost(h); err != nil {
		t.Fatal(err)
	}
	key := BindCredentials("tok-r6p2-4", nil)
	if err := s.RememberWorkspace(h, key); err != nil {
		t.Fatal(err)
	}
	proof, ok := s.WorkspaceProofFor(h.ID, h.AddedAt, key)
	if !ok || len(proof) == 0 {
		t.Fatal("expected initial workspace proof")
	}

	var panicOnce atomic.Bool
	panicOnce.Store(true)
	prefs.mu.Lock()
	prefs.onSet = func(k string, v any, callInner func() error) error {
		if k == prefsHostsKey && panicOnce.CompareAndSwap(true, false) {
			panic("simulated host bridge panic before hosts Set")
		}
		return callInner()
	}
	prefs.mu.Unlock()

	panicked := false
	func() {
		defer func() {
			if recover() != nil {
				panicked = true
			}
		}()
		_ = s.ForgetWorkspaceProofIfMatches(h.ID, proof)
	}()
	if !panicked {
		t.Fatal("expected simulated panic before hosts Set")
	}

	// Retry FlushPrefs() MUST persist the preserved dirty proof clear cleanly.
	if err := s.FlushPrefs(); err != nil {
		t.Fatalf("FlushPrefs retry after panic: %v", err)
	}
	if s.CanResumeWorkspace(h, key) {
		t.Fatal("R6 P2 #4 regression: live store still accepted revoked proof after retry FlushPrefs")
	}
	reloaded := NewStore(prefs.inner, secrets)
	if reloaded.CanResumeWorkspace(h, key) {
		t.Fatal("R6 P2 #4 regression: reopened store still accepted revoked proof after panic + retry FlushPrefs")
	}
}

func TestV2R6P2_10UpdateWorldRadioPreferencesPanicUnlocksStoreMu(t *testing.T) {
	t.Parallel()

	s := NewStore(NewMemoryPreferencesBackend(), NewMemorySecretsBackend())
	panicked := false
	func() {
		defer func() {
			if recover() != nil {
				panicked = true
			}
		}()
		_, _ = s.UpdateWorldRadioPreferences(func(*WorldRadioPreferences) error {
			panic("simulated mutate panic")
		})
	}()
	if !panicked {
		t.Fatal("expected mutate panic to propagate")
	}
	if !s.mu.TryLock() {
		t.Fatal("R6 P2 #10 regression: config.Store.mu remained locked after mutate panic")
	}
	s.mu.Unlock()

	updated, err := s.UpdateWorldRadioPreferences(func(p *WorldRadioPreferences) error {
		p.AutoRoamMinutes = 15
		return nil
	})
	if err != nil || updated.AutoRoamMinutes != 15 {
		t.Fatalf("expected subsequent UpdateWorldRadioPreferences to succeed, got updated=%+v err=%v", updated, err)
	}
}

func TestV2R7EUpsertHostAndUpdateHostRTTWithConcurrentSetActiveHostNeverDivergeRAMAndDisk(t *testing.T) {
	t.Parallel()

	t.Run("upsert_host_blocked_with_concurrent_set_active_host", func(t *testing.T) {
		t.Parallel()

		prefs := &blockingSetPrefsBackend{inner: NewMemoryPreferencesBackend()}
		secrets := NewMemorySecretsBackend()
		s := NewStore(prefs, secrets)

		orig := HostProfile{
			ID:         "host_r7e_upsert",
			Mode:       HostModeDirect,
			PrimaryURL: "https://old.r7e.invalid",
			AddedAt:    time.Unix(1700003000, 0).UTC(),
		}
		if err := s.UpsertHost(orig); err != nil {
			t.Fatalf("seed UpsertHost: %v", err)
		}

		setEntered := make(chan struct{})
		releaseSet := make(chan struct{})
		failErr := errors.New("simulated 1-shot hosts Set failure")
		var blockOnce atomic.Bool
		blockOnce.Store(true)
		var armed atomic.Bool
		prefs.mu.Lock()
		prefs.onSet = func(key string, v any, callInner func() error) error {
			if armed.Load() && key == prefsHostsKey && blockOnce.CompareAndSwap(true, false) {
				close(setEntered)
				<-releaseSet
				return failErr
			}
			return callInner()
		}
		prefs.mu.Unlock()

		replacement := orig
		replacement.PrimaryURL = "https://new.r7e.invalid"
		armed.Store(true)
		upsertDone := make(chan error, 1)
		go func() {
			upsertDone <- s.UpsertHost(replacement)
		}()
		select {
		case <-setEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for UpsertHost prefs.Set")
		}

		activeDone := make(chan error, 1)
		go func() {
			activeDone <- s.SetActiveHost(replacement.ID)
		}()
		deadline := time.Now().Add(3 * time.Second)
		for s.Preferences().ActiveHostID != replacement.ID {
			if time.Now().After(deadline) {
				t.Fatal("timed out waiting for SetActiveHost to stage RAM")
			}
			time.Sleep(time.Millisecond)
		}

		close(releaseSet)
		if gotErr := <-upsertDone; !errors.Is(gotErr, failErr) {
			t.Fatalf("UpsertHost err = %v, want %v", gotErr, failErr)
		}
		if err := <-activeDone; err != nil {
			t.Fatalf("SetActiveHost err = %v, want nil", err)
		}
		if err := s.FlushPrefs(); err != nil {
			t.Fatalf("FlushPrefs: %v", err)
		}
		armed.Store(false)

		s.mu.RLock()
		stillDirty := s.hostsDirty
		s.mu.RUnlock()
		if stillDirty {
			t.Fatal("R7 E regression: hostsDirty remained true after SetActiveHost + FlushPrefs")
		}
		ramHost, ok := s.Host(replacement.ID)
		if !ok || ramHost.PrimaryURL != replacement.PrimaryURL {
			t.Fatalf("R7 E regression: RAM host mismatch: ok=%v host=%+v", ok, ramHost)
		}
		reloaded := NewStore(prefs.inner, secrets)
		diskHost, ok := reloaded.Host(replacement.ID)
		if !ok || diskHost.PrimaryURL != replacement.PrimaryURL {
			t.Fatalf("R7 E regression: RAM/disk diverged: ram=%+v disk=%+v", ramHost, diskHost)
		}
		if reloaded.Preferences().ActiveHostID != replacement.ID {
			t.Fatalf("R7 E regression: ActiveHostID mismatch on disk: %q", reloaded.Preferences().ActiveHostID)
		}
	})

	t.Run("update_host_rtt_blocked_with_concurrent_set_active_host", func(t *testing.T) {
		t.Parallel()

		prefs := &blockingSetPrefsBackend{inner: NewMemoryPreferencesBackend()}
		secrets := NewMemorySecretsBackend()
		s := NewStore(prefs, secrets)

		orig := HostProfile{
			ID:         "host_r7e_rtt",
			Mode:       HostModeDirect,
			PrimaryURL: "https://rtt.r7e.invalid",
			LastRTTMs:  10,
			AddedAt:    time.Unix(1700003100, 0).UTC(),
		}
		if err := s.UpsertHost(orig); err != nil {
			t.Fatalf("seed UpsertHost: %v", err)
		}

		setEntered := make(chan struct{})
		releaseSet := make(chan struct{})
		failErr := errors.New("simulated 1-shot RTT Set failure")
		var blockOnce atomic.Bool
		blockOnce.Store(true)
		var armed atomic.Bool
		prefs.mu.Lock()
		prefs.onSet = func(key string, v any, callInner func() error) error {
			if armed.Load() && key == prefsHostsKey && blockOnce.CompareAndSwap(true, false) {
				close(setEntered)
				<-releaseSet
				return failErr
			}
			return callInner()
		}
		prefs.mu.Unlock()

		armed.Store(true)
		rttDone := make(chan error, 1)
		go func() {
			_, err := s.UpdateHostRTT(orig.ID, 77)
			rttDone <- err
		}()
		select {
		case <-setEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for UpdateHostRTT prefs.Set")
		}

		activeDone := make(chan error, 1)
		go func() {
			activeDone <- s.SetActiveHost(orig.ID)
		}()
		deadline := time.Now().Add(3 * time.Second)
		for s.Preferences().ActiveHostID != orig.ID {
			if time.Now().After(deadline) {
				t.Fatal("timed out waiting for SetActiveHost to stage RAM")
			}
			time.Sleep(time.Millisecond)
		}

		close(releaseSet)
		if gotErr := <-rttDone; !errors.Is(gotErr, failErr) {
			t.Fatalf("UpdateHostRTT err = %v, want %v", gotErr, failErr)
		}
		if err := <-activeDone; err != nil {
			t.Fatalf("SetActiveHost err = %v, want nil", err)
		}
		if err := s.FlushPrefs(); err != nil {
			t.Fatalf("FlushPrefs: %v", err)
		}
		armed.Store(false)

		s.mu.RLock()
		stillDirty := s.hostsDirty
		s.mu.RUnlock()
		if stillDirty {
			t.Fatal("R7 E regression: hostsDirty remained true after RTT + SetActiveHost")
		}
		ramHost, _ := s.Host(orig.ID)
		reloaded := NewStore(prefs.inner, secrets)
		diskHost, _ := reloaded.Host(orig.ID)
		if ramHost.LastRTTMs != 77 || diskHost.LastRTTMs != 77 {
			t.Fatalf("R7 E regression: RTT RAM/disk diverged: ram=%d disk=%d (want 77)", ramHost.LastRTTMs, diskHost.LastRTTMs)
		}
	})
}

func TestV2R7FLegacyRememberWorkspaceVsForgetWorkspaceProofNeverResurrectsOnDisk(t *testing.T) {
	t.Parallel()

	prefs := &blockingSetPrefsBackend{inner: NewMemoryPreferencesBackend()}
	secrets := NewMemorySecretsBackend()
	s := NewStore(prefs, secrets)

	h := HostProfile{
		ID:         "host_r7f_legacy",
		Mode:       HostModeDirect,
		AccountID:  "acct_r7f",
		TenantID:   "ten_r7f",
		PrimaryURL: "https://r7f.invalid",
		AddedAt:    time.Unix(1700003200, 0).UTC(),
	}
	oldKey := BindCredentials("old-token-r7f", nil)
	legacyKey := workspaceProofKey(h.ID)

	setEntered := make(chan struct{})
	releaseSet := make(chan struct{})
	var blockOnce atomic.Bool
	blockOnce.Store(true)
	prefs.mu.Lock()
	prefs.onSet = func(key string, v any, callInner func() error) error {
		if key == legacyKey && blockOnce.CompareAndSwap(true, false) {
			close(setEntered)
			<-releaseSet
		}
		return callInner()
	}
	prefs.mu.Unlock()

	remDone := make(chan error, 1)
	go func() {
		remDone <- s.RememberWorkspace(h, oldKey)
	}()
	select {
	case <-setEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for legacy RememberWorkspace prefs.Set")
	}

	forgetDone := make(chan error, 1)
	go func() {
		forgetDone <- s.ForgetWorkspaceProof(h.ID)
	}()
	deadline := time.Now().Add(3 * time.Second)
	for s.CanResumeWorkspace(h, oldKey) {
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for ForgetWorkspaceProof to revoke RAM proof")
		}
		time.Sleep(time.Millisecond)
	}

	close(releaseSet)
	if err := <-remDone; err != nil {
		t.Fatalf("RememberWorkspace: %v", err)
	}
	if err := <-forgetDone; err != nil {
		t.Fatalf("ForgetWorkspaceProof: %v", err)
	}
	if err := s.UpsertHost(h); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := s.FlushPrefs(); err != nil {
		t.Fatalf("FlushPrefs: %v", err)
	}

	if s.CanResumeWorkspace(h, oldKey) {
		t.Fatal("R7 F regression: live store allowed resume after ForgetWorkspaceProof raced with legacy RememberWorkspace")
	}
	reloaded := NewStore(prefs.inner, secrets)
	if reloaded.CanResumeWorkspace(h, oldKey) {
		t.Fatal("R7 F regression: reopened store resurrected revoked legacy proof on disk")
	}
}

func TestV2R8_4RemoveHostIfOpGenRollbackRestoresRoomOrgs(t *testing.T) {
	t.Parallel()

	t.Run("persisted_pinned_room_order_survives_failed_hosts_set", func(t *testing.T) {
		t.Parallel()

		prefs := &blockingSetPrefsBackend{inner: NewMemoryPreferencesBackend()}
		secrets := NewMemorySecretsBackend()
		s := NewStore(prefs, secrets)

		h := HostProfile{
			ID:         "host_r8_4",
			Mode:       HostModeDirect,
			AccountID:  "acct_r8_4",
			TenantID:   "ten_r8_4",
			PrimaryURL: "https://r8-4.invalid",
			AddedAt:    time.Unix(1700004000, 0).UTC(),
		}
		if err := s.UpsertHost(h); err != nil {
			t.Fatalf("UpsertHost: %v", err)
		}
		scopeKey := RoomOrganizationScopeKey(h.ID, h.AccountID)
		wantOrg := NormalizeRoomSidebarOrganization(RoomSidebarOrganization{
			PinnedOrder: []string{"room_alpha", "room_beta"},
		})
		if err := s.SetRoomSidebarOrganization(scopeKey, wantOrg); err != nil {
			t.Fatalf("SetRoomSidebarOrganization: %v", err)
		}

		failErr := errors.New("simulated 1-shot hosts Set failure in RemoveHostIfOpGen")
		var failOnce atomic.Bool
		failOnce.Store(true)
		prefs.mu.Lock()
		prefs.onSet = func(key string, v any, callInner func() error) error {
			if key == prefsHostsKey && failOnce.CompareAndSwap(true, false) {
				return failErr
			}
			return callInner()
		}
		prefs.mu.Unlock()

		opGen := s.BeginHostOp(h.ID)
		if err := s.RemoveHostIfOpGen(h.ID, opGen); !errors.Is(err, failErr) {
			t.Fatalf("RemoveHostIfOpGen err = %v, want %v", err, failErr)
		}
		if err := s.FlushPrefs(); err != nil {
			t.Fatalf("FlushPrefs after failed RemoveHostIfOpGen: %v", err)
		}

		if _, ok := s.Host(h.ID); !ok {
			t.Fatal("R8 #4 regression: live store lost host after failed RemoveHostIfOpGen")
		}
		liveOrg, ok := s.RoomSidebarOrganization(scopeKey)
		if !ok || !slices.Equal(liveOrg.PinnedOrder, wantOrg.PinnedOrder) {
			t.Fatalf("R8 #4 regression: live store lost roomOrgs after failed RemoveHostIfOpGen: ok=%v got=%+v want=%+v", ok, liveOrg, wantOrg)
		}

		reopened := NewStore(prefs.inner, secrets)
		if _, ok := reopened.Host(h.ID); !ok {
			t.Fatal("R8 #4 regression: reopened store lost host after failed RemoveHostIfOpGen")
		}
		diskOrg, ok := reopened.RoomSidebarOrganization(scopeKey)
		if !ok || !slices.Equal(diskOrg.PinnedOrder, wantOrg.PinnedOrder) {
			t.Fatalf("R8 #4 regression: reopened store lost roomOrgs after failed RemoveHostIfOpGen: ok=%v got=%+v want=%+v", ok, diskOrg, wantOrg)
		}
	})

	t.Run("staged_dirty_room_order_survives_failed_hosts_set_and_flushes", func(t *testing.T) {
		t.Parallel()

		prefs := &blockingSetPrefsBackend{inner: NewMemoryPreferencesBackend()}
		secrets := NewMemorySecretsBackend()
		s := NewStore(prefs, secrets)

		h := HostProfile{
			ID:         "host_r8_4_dirty",
			Mode:       HostModeDirect,
			AccountID:  "acct_r8_4_dirty",
			TenantID:   "ten_r8_4_dirty",
			PrimaryURL: "https://r8-4-dirty.invalid",
			AddedAt:    time.Unix(1700004050, 0).UTC(),
		}
		if err := s.UpsertHost(h); err != nil {
			t.Fatalf("UpsertHost: %v", err)
		}
		scopeKey := RoomOrganizationScopeKey(h.ID, h.AccountID)
		wantOrg := NormalizeRoomSidebarOrganization(RoomSidebarOrganization{
			PinnedOrder: []string{"room_gamma", "room_delta"},
		})
		if err := s.SetRoomSidebarOrganizationInMemory(scopeKey, wantOrg); err != nil {
			t.Fatalf("SetRoomSidebarOrganizationInMemory: %v", err)
		}

		failErr := errors.New("simulated 1-shot hosts Set failure")
		var failOnce atomic.Bool
		failOnce.Store(true)
		prefs.mu.Lock()
		prefs.onSet = func(key string, v any, callInner func() error) error {
			if key == prefsHostsKey && failOnce.CompareAndSwap(true, false) {
				return failErr
			}
			return callInner()
		}
		prefs.mu.Unlock()

		opGen := s.BeginHostOp(h.ID)
		if err := s.RemoveHostIfOpGen(h.ID, opGen); !errors.Is(err, failErr) {
			t.Fatalf("RemoveHostIfOpGen err = %v, want %v", err, failErr)
		}
		if err := s.FlushPrefs(); err != nil {
			t.Fatalf("FlushPrefs after rollback: %v", err)
		}

		reopened := NewStore(prefs.inner, secrets)
		if _, ok := reopened.Host(h.ID); !ok {
			t.Fatal("R8 #4 regression: reopened store lost host")
		}
		diskOrg, ok := reopened.RoomSidebarOrganization(scopeKey)
		if !ok || !slices.Equal(diskOrg.PinnedOrder, wantOrg.PinnedOrder) {
			t.Fatalf("R8 #4 regression: dirty roomOrgs not persisted after rollback + FlushPrefs: ok=%v got=%+v want=%+v", ok, diskOrg, wantOrg)
		}
	})
}

func TestV2R8_5LegacyDeleteFailureDoesNotRollBackPersistedActiveHostSelection(t *testing.T) {
	t.Parallel()

	prefs := &blockingSetPrefsBackend{inner: NewMemoryPreferencesBackend()}
	secrets := NewMemorySecretsBackend()
	s := NewStore(prefs, secrets)

	host1 := HostProfile{
		ID:         "host_r8_5_one",
		Mode:       HostModeDirect,
		AccountID:  "acct_r8_5",
		TenantID:   "ten_r8_5",
		PrimaryURL: "https://one.r8-5.invalid",
		AddedAt:    time.Unix(1700004100, 0).UTC(),
	}
	host2 := HostProfile{
		ID:         "host_r8_5_two",
		Mode:       HostModeDirect,
		AccountID:  "acct_r8_5",
		TenantID:   "ten_r8_5",
		PrimaryURL: "https://two.r8-5.invalid",
		AddedAt:    time.Unix(1700004101, 0).UTC(),
	}
	if err := s.UpsertHost(host1); err != nil {
		t.Fatalf("UpsertHost host1: %v", err)
	}
	if err := s.UpsertHost(host2); err != nil {
		t.Fatalf("UpsertHost host2: %v", err)
	}
	if err := s.SetActiveHost(host1.ID); err != nil {
		t.Fatalf("SetActiveHost host1: %v", err)
	}

	// Stage an embedded proof for host2 (dirtying hosts + queuing legacy delete for host2).
	s.RememberWorkspaceInMemory(host2, BindCredentials("tok-r8-5-host2", nil))

	var (
		appSetSucceeded atomic.Bool
		failDeleteOnce  atomic.Bool
	)
	failDeleteOnce.Store(true)
	delErr := errors.New("simulated 1-shot legacy Delete failure after linger.preferences.v1 Set")
	prefs.mu.Lock()
	prefs.onSet = func(key string, v any, callInner func() error) error {
		err := callInner()
		if err == nil && key == prefsAppKey {
			appSetSucceeded.Store(true)
		}
		return err
	}
	prefs.onDelete = func(key string, callInner func() error) error {
		if key == workspaceProofKey(host2.ID) && appSetSucceeded.Load() && failDeleteOnce.CompareAndSwap(true, false) {
			return delErr
		}
		return callInner()
	}
	prefs.mu.Unlock()

	if err := s.SetActiveHost(host2.ID); !errors.Is(err, delErr) {
		t.Fatalf("SetActiveHost(host2) err = %v, want %v", err, delErr)
	}
	if !appSetSucceeded.Load() {
		t.Fatal("precondition: expected linger.preferences.v1 Set to succeed before legacy Delete failed")
	}
	if got := s.Preferences().ActiveHostID; got != host2.ID {
		t.Fatalf("R8 #5 regression: live RAM rolled back ActiveHostID to %q after linger.preferences.v1 already persisted %q", got, host2.ID)
	}

	if err := s.FlushPrefs(); err != nil {
		t.Fatalf("retry FlushPrefs: %v", err)
	}
	if got := s.Preferences().ActiveHostID; got != host2.ID {
		t.Fatalf("R8 #5 regression: live RAM ActiveHostID = %q after FlushPrefs, want %q", got, host2.ID)
	}
	reopened := NewStore(prefs.inner, secrets)
	if got := reopened.Preferences().ActiveHostID; got != host2.ID {
		t.Fatalf("R8 #5 regression: reopened ActiveHostID = %q, want %q", got, host2.ID)
	}
}

func TestV2R9_2RemoveHostIfOpGenTargetedRollbackPreservesUnrelatedHostBMutations(t *testing.T) {
	t.Parallel()

	t.Run("concurrent_set_room_sidebar_organization_on_host_b", func(t *testing.T) {
		t.Parallel()

		prefs := &blockingSetPrefsBackend{inner: NewMemoryPreferencesBackend()}
		secrets := NewMemorySecretsBackend()
		s := NewStore(prefs, secrets)

		hostA := HostProfile{
			ID:         "host_r9_2a_a",
			Mode:       HostModeDirect,
			AccountID:  "acct_r9_2a",
			TenantID:   "ten_r9_2a",
			PrimaryURL: "https://a.r9-2a.invalid",
			AddedAt:    time.Unix(1700005000, 0).UTC(),
		}
		hostB := HostProfile{
			ID:         "host_r9_2a_b",
			Mode:       HostModeDirect,
			AccountID:  "acct_r9_2b",
			TenantID:   "ten_r9_2b",
			PrimaryURL: "https://b.r9-2a.invalid",
			AddedAt:    time.Unix(1700005001, 0).UTC(),
		}
		if err := s.UpsertHost(hostA); err != nil {
			t.Fatalf("UpsertHost A: %v", err)
		}
		if err := s.UpsertHost(hostB); err != nil {
			t.Fatalf("UpsertHost B: %v", err)
		}
		scopeA := RoomOrganizationScopeKey(hostA.ID, hostA.AccountID)
		scopeB := RoomOrganizationScopeKey(hostB.ID, hostB.AccountID)
		wantOrgA := NormalizeRoomSidebarOrganization(RoomSidebarOrganization{
			PinnedOrder: []string{"room_a1", "room_a2"},
		})
		wantOrgB := NormalizeRoomSidebarOrganization(RoomSidebarOrganization{
			PinnedOrder: []string{"room_b1", "room_b2"},
		})
		if err := s.SetRoomSidebarOrganization(scopeA, wantOrgA); err != nil {
			t.Fatalf("SetRoomSidebarOrganization A: %v", err)
		}
		if err := s.SetActiveHost(hostB.ID); err != nil {
			t.Fatalf("SetActiveHost B: %v", err)
		}

		setEntered := make(chan struct{})
		releaseSet := make(chan struct{})
		failErr := errors.New("simulated hosts Set failure during RemoveHostIfOpGen(A)")
		var blockOnce atomic.Bool
		blockOnce.Store(true)
		prefs.mu.Lock()
		prefs.onSet = func(key string, v any, callInner func() error) error {
			if key == prefsHostsKey && blockOnce.CompareAndSwap(true, false) {
				close(setEntered)
				<-releaseSet
				return failErr
			}
			return callInner()
		}
		prefs.mu.Unlock()

		opGenA := s.BeginHostOp(hostA.ID)
		remDone := make(chan error, 1)
		go func() {
			remDone <- s.RemoveHostIfOpGen(hostA.ID, opGenA)
		}()

		select {
		case <-setEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for RemoveHostIfOpGen(A) hosts Set")
		}

		// Stage unrelated host B sidebar organization while A's hosts Set is paused.
		if err := s.SetRoomSidebarOrganizationInMemory(scopeB, wantOrgB); err != nil {
			t.Fatalf("SetRoomSidebarOrganizationInMemory B: %v", err)
		}

		close(releaseSet)
		if err := <-remDone; !errors.Is(err, failErr) {
			t.Fatalf("RemoveHostIfOpGen(A) err = %v, want %v", err, failErr)
		}
		if err := s.FlushPrefs(); err != nil {
			t.Fatalf("FlushPrefs: %v", err)
		}

		if _, ok := s.Host(hostA.ID); !ok {
			t.Fatal("R9 #2 variant 1 regression: live store lost host A")
		}
		if _, ok := s.Host(hostB.ID); !ok {
			t.Fatal("R9 #2 variant 1 regression: live store lost host B")
		}
		if liveOrgA, ok := s.RoomSidebarOrganization(scopeA); !ok || !slices.Equal(liveOrgA.PinnedOrder, wantOrgA.PinnedOrder) {
			t.Fatalf("R9 #2 variant 1 regression: live store lost host A roomOrgs: ok=%v got=%+v want=%+v", ok, liveOrgA, wantOrgA)
		}
		if liveOrgB, ok := s.RoomSidebarOrganization(scopeB); !ok || !slices.Equal(liveOrgB.PinnedOrder, wantOrgB.PinnedOrder) {
			t.Fatalf("R9 #2 variant 1 regression: live store lost host B roomOrgs: ok=%v got=%+v want=%+v", ok, liveOrgB, wantOrgB)
		}

		reopened := NewStore(prefs.inner, secrets)
		if _, ok := reopened.Host(hostA.ID); !ok {
			t.Fatal("R9 #2 variant 1 regression: reopened store lost host A")
		}
		if _, ok := reopened.Host(hostB.ID); !ok {
			t.Fatal("R9 #2 variant 1 regression: reopened store lost host B")
		}
		if diskOrgA, ok := reopened.RoomSidebarOrganization(scopeA); !ok || !slices.Equal(diskOrgA.PinnedOrder, wantOrgA.PinnedOrder) {
			t.Fatalf("R9 #2 variant 1 regression: reopened store lost host A roomOrgs: ok=%v got=%+v want=%+v", ok, diskOrgA, wantOrgA)
		}
		if diskOrgB, ok := reopened.RoomSidebarOrganization(scopeB); !ok || !slices.Equal(diskOrgB.PinnedOrder, wantOrgB.PinnedOrder) {
			t.Fatalf("R9 #2 variant 1 regression: reopened store lost host B roomOrgs: ok=%v got=%+v want=%+v", ok, diskOrgB, wantOrgB)
		}
	})

	t.Run("concurrent_record_host_connection_on_host_b", func(t *testing.T) {
		t.Parallel()

		prefs := &blockingSetPrefsBackend{inner: NewMemoryPreferencesBackend()}
		secrets := NewMemorySecretsBackend()
		s := NewStore(prefs, secrets)

		hostA := HostProfile{
			ID:         "host_r9_2b_a",
			Mode:       HostModeDirect,
			AccountID:  "acct_r9_2b_a",
			TenantID:   "ten_r9_2b_a",
			PrimaryURL: "https://a.r9-2b.invalid",
			AddedAt:    time.Unix(1700005100, 0).UTC(),
		}
		hostB := HostProfile{
			ID:         "host_r9_2b_b",
			Mode:       HostModeDirect,
			AccountID:  "acct_r9_2b_b",
			TenantID:   "ten_r9_2b_b",
			PrimaryURL: "https://b.r9-2b.invalid",
			LastRTTMs:  12,
			AddedAt:    time.Unix(1700005101, 0).UTC(),
		}
		if err := s.UpsertHost(hostA); err != nil {
			t.Fatalf("UpsertHost A: %v", err)
		}
		if err := s.UpsertHost(hostB); err != nil {
			t.Fatalf("UpsertHost B: %v", err)
		}
		scopeA := RoomOrganizationScopeKey(hostA.ID, hostA.AccountID)
		wantOrgA := NormalizeRoomSidebarOrganization(RoomSidebarOrganization{
			PinnedOrder: []string{"room_a3", "room_a4"},
		})
		if err := s.SetRoomSidebarOrganization(scopeA, wantOrgA); err != nil {
			t.Fatalf("SetRoomSidebarOrganization A: %v", err)
		}
		if err := s.SetActiveHost(hostB.ID); err != nil {
			t.Fatalf("SetActiveHost B: %v", err)
		}

		setEntered := make(chan struct{})
		releaseSet := make(chan struct{})
		failErr := errors.New("simulated hosts Set failure during RemoveHostIfOpGen(A)")
		var blockOnce atomic.Bool
		blockOnce.Store(true)
		prefs.mu.Lock()
		prefs.onSet = func(key string, v any, callInner func() error) error {
			if key == prefsHostsKey && blockOnce.CompareAndSwap(true, false) {
				close(setEntered)
				<-releaseSet
				return failErr
			}
			return callInner()
		}
		prefs.mu.Unlock()

		opGenA := s.BeginHostOp(hostA.ID)
		remDone := make(chan error, 1)
		go func() {
			remDone <- s.RemoveHostIfOpGen(hostA.ID, opGenA)
		}()

		select {
		case <-setEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for RemoveHostIfOpGen(A) hosts Set")
		}

		// Stage unrelated host B connection metadata while A's hosts Set is paused.
		if !s.RecordHostConnectionInMemory(hostB.ID, 80) {
			t.Fatal("precondition: expected RecordHostConnectionInMemory(B, 80) to succeed")
		}

		close(releaseSet)
		if err := <-remDone; !errors.Is(err, failErr) {
			t.Fatalf("RemoveHostIfOpGen(A) err = %v, want %v", err, failErr)
		}
		if err := s.FlushPrefs(); err != nil {
			t.Fatalf("FlushPrefs: %v", err)
		}

		if _, ok := s.Host(hostA.ID); !ok {
			t.Fatal("R9 #2 variant 2 regression: live store lost host A")
		}
		if liveB, ok := s.Host(hostB.ID); !ok || liveB.LastRTTMs != 80 || liveB.LastConnectedAt.IsZero() {
			t.Fatalf("R9 #2 variant 2 regression: live store lost host B connection record: ok=%v host=%+v", ok, liveB)
		}
		if liveOrgA, ok := s.RoomSidebarOrganization(scopeA); !ok || !slices.Equal(liveOrgA.PinnedOrder, wantOrgA.PinnedOrder) {
			t.Fatalf("R9 #2 variant 2 regression: live store lost host A roomOrgs: ok=%v got=%+v want=%+v", ok, liveOrgA, wantOrgA)
		}

		reopened := NewStore(prefs.inner, secrets)
		if _, ok := reopened.Host(hostA.ID); !ok {
			t.Fatal("R9 #2 variant 2 regression: reopened store lost host A")
		}
		if diskB, ok := reopened.Host(hostB.ID); !ok || diskB.LastRTTMs != 80 || diskB.LastConnectedAt.IsZero() {
			t.Fatalf("R9 #2 variant 2 regression: reopened store lost host B connection record: ok=%v host=%+v", ok, diskB)
		}
		if diskOrgA, ok := reopened.RoomSidebarOrganization(scopeA); !ok || !slices.Equal(diskOrgA.PinnedOrder, wantOrgA.PinnedOrder) {
			t.Fatalf("R9 #2 variant 2 regression: reopened store lost host A roomOrgs: ok=%v got=%+v want=%+v", ok, diskOrgA, wantOrgA)
		}
	})
}

func TestV2R10_3RemoveHostIfOpGenRollbackNeverResurrectsExplicitlyResetDefaultScopeA(t *testing.T) {
	t.Parallel()

	for iter := range 3 {
		t.Run("iter_"+string(rune('1'+iter)), func(t *testing.T) {
			t.Parallel()

			prefs := &blockingSetPrefsBackend{inner: NewMemoryPreferencesBackend()}
			secrets := NewMemorySecretsBackend()
			s := NewStore(prefs, secrets)

			hostA := HostProfile{
				ID:         "host_r10_3_a",
				Mode:       HostModeDirect,
				AccountID:  "acct_r10_3_a",
				TenantID:   "ten_r10_3_a",
				PrimaryURL: "https://a.r10-3.invalid",
				AddedAt:    time.Unix(1700006000+int64(iter), 0).UTC(),
			}
			hostB := HostProfile{
				ID:         "host_r10_3_b",
				Mode:       HostModeDirect,
				AccountID:  "acct_r10_3_b",
				TenantID:   "ten_r10_3_b",
				PrimaryURL: "https://b.r10-3.invalid",
				LastRTTMs:  15,
				AddedAt:    time.Unix(1700006100+int64(iter), 0).UTC(),
			}
			if err := s.UpsertHost(hostA); err != nil {
				t.Fatalf("UpsertHost A: %v", err)
			}
			if err := s.UpsertHost(hostB); err != nil {
				t.Fatalf("UpsertHost B: %v", err)
			}
			scopeA := RoomOrganizationScopeKey(hostA.ID, hostA.AccountID)
			scopeB := RoomOrganizationScopeKey(hostB.ID, hostB.AccountID)
			seedOrgA := NormalizeRoomSidebarOrganization(RoomSidebarOrganization{
				PinnedOrder: []string{"room_a_pin1", "room_a_pin2"},
			})
			wantOrgB := NormalizeRoomSidebarOrganization(RoomSidebarOrganization{
				PinnedOrder: []string{"room_b_pin1"},
			})
			if err := s.SetRoomSidebarOrganization(scopeA, seedOrgA); err != nil {
				t.Fatalf("seed SetRoomSidebarOrganization A: %v", err)
			}
			if err := s.SetActiveHost(hostB.ID); err != nil {
				t.Fatalf("SetActiveHost B: %v", err)
			}

			setEntered := make(chan struct{})
			releaseSet := make(chan struct{})
			failErr := errors.New("simulated hosts Set failure during RemoveHostIfOpGen(A)")
			var blockOnce atomic.Bool
			blockOnce.Store(true)
			prefs.mu.Lock()
			prefs.onSet = func(key string, v any, callInner func() error) error {
				if key == prefsHostsKey && blockOnce.CompareAndSwap(true, false) {
					close(setEntered)
					<-releaseSet
					return failErr
				}
				return callInner()
			}
			prefs.mu.Unlock()

			opGenA := s.BeginHostOp(hostA.ID)
			remDone := make(chan error, 1)
			go func() {
				remDone <- s.RemoveHostIfOpGen(hostA.ID, opGenA)
			}()

			select {
			case <-setEntered:
			case <-time.After(3 * time.Second):
				t.Fatal("timed out waiting for RemoveHostIfOpGen(A) hosts Set")
			}

			s.mu.RLock()
			revAfterRemove := s.roomOrgsRev
			s.mu.RUnlock()

			// Call public SetRoomSidebarOrganization(scopeA, Default) while A's hosts Set is blocked.
			resetDone := make(chan error, 1)
			go func() {
				resetDone <- s.SetRoomSidebarOrganization(scopeA, DefaultRoomSidebarOrganization())
			}()

			deadline := time.Now().Add(3 * time.Second)
			for {
				s.mu.RLock()
				curRev := s.roomOrgsRev
				s.mu.RUnlock()
				if curRev > revAfterRemove {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("timed out waiting for SetRoomSidebarOrganization(scopeA, Default) to advance roomOrgsRev")
				}
				time.Sleep(time.Millisecond)
			}

			// Also mutate unrelated host B's roomOrgs and connection record.
			if err := s.SetRoomSidebarOrganizationInMemory(scopeB, wantOrgB); err != nil {
				t.Fatalf("SetRoomSidebarOrganizationInMemory B: %v", err)
			}
			if !s.RecordHostConnectionInMemory(hostB.ID, 88) {
				t.Fatal("expected RecordHostConnectionInMemory(B, 88) to succeed")
			}

			close(releaseSet)
			if err := <-remDone; !errors.Is(err, failErr) {
				t.Fatalf("RemoveHostIfOpGen(A) err = %v, want %v", err, failErr)
			}
			if err := <-resetDone; err != nil {
				t.Fatalf("SetRoomSidebarOrganization(scopeA, Default) err = %v, want nil", err)
			}
			if err := s.FlushPrefs(); err != nil {
				t.Fatalf("FlushPrefs: %v", err)
			}

			// Verify live RAM: A restored, B updated, and scopeA stayed reset to default (empty pins).
			if _, ok := s.Host(hostA.ID); !ok {
				t.Fatal("R10 #3 regression: live store lost host A")
			}
			if liveB, ok := s.Host(hostB.ID); !ok || liveB.LastRTTMs != 88 {
				t.Fatalf("R10 #3 regression: live store lost host B update: ok=%v host=%+v", ok, liveB)
			}
			if liveOrgB, ok := s.RoomSidebarOrganization(scopeB); !ok || !slices.Equal(liveOrgB.PinnedOrder, wantOrgB.PinnedOrder) {
				t.Fatalf("R10 #3 regression: live store lost host B roomOrgs: ok=%v got=%+v want=%+v", ok, liveOrgB, wantOrgB)
			}
			if liveOrgA, ok := s.RoomSidebarOrganization(scopeA); ok || len(liveOrgA.PinnedOrder) != 0 {
				t.Fatalf("R10 #3 regression: live store resurrected explicitly reset scopeA pins: ok=%v got=%+v", ok, liveOrgA)
			}

			// Verify reopened config.Store matches live RAM identically.
			reopened := NewStore(prefs.inner, secrets)
			if _, ok := reopened.Host(hostA.ID); !ok {
				t.Fatal("R10 #3 regression: reopened store lost host A")
			}
			if diskB, ok := reopened.Host(hostB.ID); !ok || diskB.LastRTTMs != 88 {
				t.Fatalf("R10 #3 regression: reopened store lost host B update: ok=%v host=%+v", ok, diskB)
			}
			if diskOrgB, ok := reopened.RoomSidebarOrganization(scopeB); !ok || !slices.Equal(diskOrgB.PinnedOrder, wantOrgB.PinnedOrder) {
				t.Fatalf("R10 #3 regression: reopened store lost host B roomOrgs: ok=%v got=%+v want=%+v", ok, diskOrgB, wantOrgB)
			}
			if diskOrgA, ok := reopened.RoomSidebarOrganization(scopeA); ok || len(diskOrgA.PinnedOrder) != 0 {
				t.Fatalf("R10 #3 regression: reopened store resurrected explicitly reset scopeA pins: ok=%v got=%+v", ok, diskOrgA)
			}
		})
	}
}

func TestV2R11_4RemoveHostIfOpGenRollbackKeepsRoomOrgsDirtyWhenOneScopeDeleted(t *testing.T) {
	t.Parallel()

	for iter := range 3 {
		t.Run("iter_"+string(rune('1'+iter)), func(t *testing.T) {
			t.Parallel()

			prefs := &blockingSetPrefsBackend{inner: NewMemoryPreferencesBackend()}
			secrets := NewMemorySecretsBackend()
			s := NewStore(prefs, secrets)

			hostA := HostProfile{
				ID:         "host_r11_4_a",
				Mode:       HostModeDirect,
				AccountID:  "acct_r11_4_1",
				TenantID:   "ten_r11_4",
				PrimaryURL: "https://a.r11-4.invalid",
				AddedAt:    time.Unix(1700007000+int64(iter), 0).UTC(),
			}
			if err := s.UpsertHost(hostA); err != nil {
				t.Fatalf("UpsertHost A: %v", err)
			}
			scope1 := RoomOrganizationScopeKey(hostA.ID, "acct_r11_4_1")
			scope2 := RoomOrganizationScopeKey(hostA.ID, "acct_r11_4_2")
			org1 := NormalizeRoomSidebarOrganization(RoomSidebarOrganization{
				PinnedOrder: []string{"room_s1_a", "room_s1_b"},
			})
			org2 := NormalizeRoomSidebarOrganization(RoomSidebarOrganization{
				PinnedOrder: []string{"room_s2_a", "room_s2_b"},
			})
			if err := s.SetRoomSidebarOrganization(scope1, org1); err != nil {
				t.Fatalf("SetRoomSidebarOrganization scope1: %v", err)
			}
			if err := s.SetRoomSidebarOrganization(scope2, org2); err != nil {
				t.Fatalf("SetRoomSidebarOrganization scope2: %v", err)
			}

			setEntered := make(chan struct{})
			releaseSet := make(chan struct{})
			failErr := errors.New("simulated hosts Set failure during RemoveHostIfOpGen(A)")
			var blockOnce atomic.Bool
			blockOnce.Store(true)
			prefs.mu.Lock()
			prefs.onSet = func(key string, v any, callInner func() error) error {
				if key == prefsHostsKey && blockOnce.CompareAndSwap(true, false) {
					close(setEntered)
					<-releaseSet
					return failErr
				}
				return callInner()
			}
			prefs.mu.Unlock()

			opGenA := s.BeginHostOp(hostA.ID)
			remDone := make(chan error, 1)
			go func() {
				remDone <- s.RemoveHostIfOpGen(hostA.ID, opGenA)
			}()

			select {
			case <-setEntered:
			case <-time.After(3 * time.Second):
				t.Fatal("timed out waiting for RemoveHostIfOpGen(A) hosts Set")
			}

			// Delete scope1 while RemoveHostIfOpGen(A) is blocked at hosts Set.
			if err := s.DeleteRoomSidebarOrganization(scope1); err != nil {
				t.Fatalf("DeleteRoomSidebarOrganization(scope1): %v", err)
			}

			close(releaseSet)
			if err := <-remDone; !errors.Is(err, failErr) {
				t.Fatalf("RemoveHostIfOpGen(A) err = %v, want %v", err, failErr)
			}
			if err := s.FlushPrefs(); err != nil {
				t.Fatalf("FlushPrefs after rollback: %v", err)
			}

			// Verify live RAM: host A restored, scope2 restored, scope1 stays deleted.
			if _, ok := s.Host(hostA.ID); !ok {
				t.Fatal("R11 #4 regression: live store lost host A")
			}
			if live1, ok := s.RoomSidebarOrganization(scope1); ok || len(live1.PinnedOrder) != 0 {
				t.Fatalf("R11 #4 regression: live store resurrected deleted scope1: ok=%v got=%+v", ok, live1)
			}
			if live2, ok := s.RoomSidebarOrganization(scope2); !ok || !slices.Equal(live2.PinnedOrder, org2.PinnedOrder) {
				t.Fatalf("R11 #4 regression: live store lost scope2: ok=%v got=%+v want=%+v", ok, live2, org2)
			}

			// Verify reopened config.Store: scope1 stays deleted on disk and scope2 survives.
			reopened := NewStore(prefs.inner, secrets)
			if _, ok := reopened.Host(hostA.ID); !ok {
				t.Fatal("R11 #4 regression: reopened store lost host A")
			}
			if disk1, ok := reopened.RoomSidebarOrganization(scope1); ok || len(disk1.PinnedOrder) != 0 {
				t.Fatalf("R11 #4 regression: reopened store resurrected deleted scope1 on disk: ok=%v got=%+v", ok, disk1)
			}
			if disk2, ok := reopened.RoomSidebarOrganization(scope2); !ok || !slices.Equal(disk2.PinnedOrder, org2.PinnedOrder) {
				t.Fatalf("R11 #4 regression: reopened store lost scope2 on disk: ok=%v got=%+v want=%+v", ok, disk2, org2)
			}
		})
	}
}
