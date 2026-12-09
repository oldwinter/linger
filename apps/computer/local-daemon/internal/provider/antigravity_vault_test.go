package provider

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

type fakeAntigravityStore struct {
	mu                  sync.Mutex
	mode                localworkspace.AntigravityCredentialStorageMode
	payload             []byte
	present             bool
	revision            string
	readCalls           int
	writeCalls          int
	failWrite           error
	corruptAfterWrite   bool
	writeDoneForCorrupt bool
	revisionSeq         int
}

func newFakeAntigravityStore(mode localworkspace.AntigravityCredentialStorageMode, initial []byte) *fakeAntigravityStore {
	s := &fakeAntigravityStore{
		mode:        mode,
		revisionSeq: 1,
	}
	if len(initial) > 0 {
		s.payload = append([]byte(nil), initial...)
		s.present = true
		s.revision = "rev-1"
	} else {
		s.revision = "rev-empty"
	}
	return s
}

func (s *fakeAntigravityStore) StorageMode() localworkspace.AntigravityCredentialStorageMode {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.mode
}

func (s *fakeAntigravityStore) Read(_ context.Context) ([]byte, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.readCalls++
	if s.corruptAfterWrite && s.writeDoneForCorrupt {
		return []byte(`{"access_token":"wrong-readback"}`), true, nil
	}
	if !s.present {
		return nil, false, nil
	}
	return append([]byte(nil), s.payload...), true, nil
}

func (s *fakeAntigravityStore) Write(_ context.Context, payload []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.writeCalls++
	if s.failWrite != nil {
		return s.failWrite
	}
	if s.corruptAfterWrite {
		s.writeDoneForCorrupt = true
	}
	s.payload = append([]byte(nil), payload...)
	s.present = true
	s.revisionSeq++
	s.revision = "rev-" + string(rune('0'+s.revisionSeq))
	return nil
}

func (s *fakeAntigravityStore) Delete(_ context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.payload = nil
	s.present = false
	s.revision = "rev-empty"
	return nil
}

func (s *fakeAntigravityStore) Probe(_ map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.mode, s.revision, s.present
}

func (s *fakeAntigravityStore) Revision(_ map[string]string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.revision
}

func (s *fakeAntigravityStore) SetExternalPayload(payload []byte, rev string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.payload = append([]byte(nil), payload...)
	s.present = len(payload) > 0
	s.revision = rev
}

func (s *fakeAntigravityStore) ReadCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.readCalls
}

func makeFakeIDToken(t *testing.T, claims map[string]any) string {
	t.Helper()
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	bodyBytes, err := json.Marshal(claims)
	if err != nil {
		t.Fatalf("marshal jwt claims: %v", err)
	}
	body := base64.RawURLEncoding.EncodeToString(bodyBytes)
	return header + "." + body + ".fake-signature-secret-xyz"
}

func makeFakeAntigravityCredentialJSON(t *testing.T, accessTok, refreshTok, idTok string) []byte {
	t.Helper()
	payload := map[string]any{
		"access_token":  accessTok,
		"refresh_token": refreshTok,
	}
	if idTok != "" {
		payload["id_token"] = idTok
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal fake credential: %v", err)
	}
	return raw
}

func TestAntigravityVaultLifecycleZeroPromptSecurityAndCAS(t *testing.T) {
	vaultDir := filepath.Join(t.TempDir(), AntigravityVaultDirname)
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug}))

	aliceAccess := "ya29.secret-alice-access-token-9991"
	aliceRefresh := "1//secret-alice-refresh-token-8881"
	aliceID := makeFakeIDToken(t, map[string]any{
		"sub":   "sub-alice-001",
		"email": "alice@example.test",
		"name":  "Alice Primary",
	})
	aliceCred := makeFakeAntigravityCredentialJSON(t, aliceAccess, aliceRefresh, aliceID)

	bobAccess := "ya29.secret-bob-access-token-9992"
	bobRefresh := "1//secret-bob-refresh-token-8882"
	// Bob has no id_token so SaveCurrent exercises userinfo fallback.
	bobCred := makeFakeAntigravityCredentialJSON(t, bobAccess, bobRefresh, "")

	store := newFakeAntigravityStore(localworkspace.AntigravityStorageKeychain, aliceCred)
	cooldown := NewQuotaCooldownTracker(nil)
	var evictedCount atomic.Int32
	switcher := NewAntigravityAccountSwitcher(AntigravityAccountSwitcherOptions{
		Cooldown: cooldown,
		ResolveStore: func(_ map[string]string) (localworkspace.AntigravityCredentialStore, error) {
			return store, nil
		},
		Revision: store.Revision,
		EvictResidents: func() error {
			evictedCount.Add(1)
			return nil
		},
		Logger: logger,
	})

	now := time.Date(2026, 12, 9, 4, 0, 0, 0, time.UTC)
	vault, err := NewAntigravityVault(AntigravityVaultOptions{
		Dir:      vaultDir,
		Switcher: switcher,
		Cooldown: cooldown,
		Probe:    store.Probe,
		FetchUserInfo: func(_ context.Context, token string) (AntigravityUserInfo, error) {
			if token == bobAccess {
				return AntigravityUserInfo{
					Subject: "sub-bob-002",
					Email:   "bob@example.test",
					Name:    "Bob Backup",
				}, nil
			}
			return AntigravityUserInfo{}, errors.New("unexpected token")
		},
		Now:    func() time.Time { return now },
		Logger: logger,
	})
	if err != nil {
		t.Fatalf("NewAntigravityVault: %v", err)
	}

	// 1. Zero-prompt List before save_current must NOT read Keychain secrets.
	listSnap, err := vault.List(context.Background(), nil)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if store.ReadCount() != 0 {
		t.Fatalf("expected zero Keychain secret reads on List, got %d", store.ReadCount())
	}
	if !listSnap.CurrentAccount.Present || listSnap.CurrentAccount.Saved || listSnap.StorageMode != localworkspace.AntigravityStorageKeychain {
		t.Fatalf("unexpected initial List snapshot: %+v", listSnap)
	}

	// 2. SaveCurrent Alice (parses id_token).
	saveAlice, err := vault.SaveCurrent(context.Background(), nil, "")
	if err != nil {
		t.Fatalf("SaveCurrent(Alice): %v", err)
	}
	if saveAlice.Deduplicated == nil || *saveAlice.Deduplicated {
		t.Fatalf("expected initial save not deduplicated, got %+v", saveAlice.Deduplicated)
	}
	aliceAcctID := saveAlice.TargetAccountID
	if len(saveAlice.Accounts) != 1 || !saveAlice.Accounts[0].IsActive || saveAlice.Accounts[0].Email != "alice@example.test" {
		t.Fatalf("unexpected Alice saved snapshot: %+v", saveAlice)
	}

	// Verify 0700 dirs / 0600 files on Unix.
	if runtime.GOOS != "windows" {
		dirInfo, statErr := os.Stat(vaultDir)
		if statErr != nil || dirInfo.Mode().Perm() != 0o700 {
			t.Fatalf("expected vault dir 0700, got mode=%v err=%v", dirInfo.Mode().Perm(), statErr)
		}
		metaInfo, statErr := os.Stat(filepath.Join(vaultDir, antigravityVaultMetadataFilename))
		if statErr != nil || metaInfo.Mode().Perm() != 0o600 {
			t.Fatalf("expected accounts.json 0600, got mode=%v err=%v", metaInfo.Mode().Perm(), statErr)
		}
		credInfo, statErr := os.Stat(filepath.Join(vaultDir, antigravityVaultCredentialsDirname, aliceAcctID+".json"))
		if statErr != nil || credInfo.Mode().Perm() != 0o600 {
			t.Fatalf("expected credential file 0600, got mode=%v err=%v", credInfo.Mode().Perm(), statErr)
		}
	}

	// Saving Alice again deduplicates cleanly.
	saveAliceDup, err := vault.SaveCurrent(context.Background(), nil, "Alice Work")
	if err != nil {
		t.Fatalf("SaveCurrent(Alice dup): %v", err)
	}
	if saveAliceDup.Deduplicated == nil || !*saveAliceDup.Deduplicated || saveAliceDup.TargetAccountID != aliceAcctID {
		t.Fatalf("expected Alice deduplicated into %s, got %+v", aliceAcctID, saveAliceDup)
	}
	if saveAliceDup.Accounts[0].DisplayName != "Alice Work" {
		t.Fatalf("expected updated label Alice Work, got %q", saveAliceDup.Accounts[0].DisplayName)
	}

	// Zero-prompt List after save matches Alice active WITHOUT reading Keychain secrets.
	readsBeforeList := store.ReadCount()
	listAfterSave, err := vault.List(context.Background(), nil)
	if err != nil {
		t.Fatalf("List after save: %v", err)
	}
	if store.ReadCount() != readsBeforeList {
		t.Fatalf("expected zero Keychain reads on List after save, delta=%d", store.ReadCount()-readsBeforeList)
	}
	if !listAfterSave.CurrentAccount.Saved || listAfterSave.CurrentAccount.AccountID != aliceAcctID || !listAfterSave.Accounts[0].IsActive {
		t.Fatalf("expected zero-prompt active match for Alice, got %+v", listAfterSave)
	}

	// 3. External login switches Keychain to Bob; SaveCurrent uses userinfo fallback.
	store.SetExternalPayload(bobCred, "rev-external-bob")
	saveBob, err := vault.SaveCurrent(context.Background(), nil, "")
	if err != nil {
		t.Fatalf("SaveCurrent(Bob): %v", err)
	}
	bobAcctID := saveBob.TargetAccountID
	if bobAcctID == aliceAcctID || len(saveBob.Accounts) != 2 {
		t.Fatalf("expected distinct Bob account, got %+v", saveBob)
	}
	if saveBob.CurrentAccount.Email != "bob@example.test" || saveBob.CurrentAccount.Subject != "sub-bob-002" {
		t.Fatalf("expected Bob userinfo enrichment, got %+v", saveBob.CurrentAccount)
	}

	// 4. Deleting active account (Bob) is refused.
	if _, err := vault.Remove(context.Background(), nil, bobAcctID); !errors.Is(err, ErrAntigravityVaultAccountActive) {
		t.Fatalf("expected ErrAntigravityVaultAccountActive removing active Bob, got %v", err)
	}

	// 5. CAS conflict refuses Select when expected_revision is stale.
	if _, err := vault.Select(context.Background(), nil, aliceAcctID, "stale-revision"); !errors.Is(err, localworkspace.ErrAntigravityCredentialCASConflict) {
		t.Fatalf("expected CAS conflict on stale revision, got %v", err)
	}

	// 6. Select Alice succeeds, evicts parked residents, clears cooldowns, and writes Alice to store.
	cooldown.Record("antigravity:auth:old:bucket:gemini", QuotaLimitEvent{
		Runtime:     "antigravity",
		ModelBucket: AntigravityQuotaBucketGemini,
		ResetsAt:    now.Add(15 * time.Minute),
	})
	selectAlice, err := vault.Select(context.Background(), nil, aliceAcctID, "")
	if err != nil {
		t.Fatalf("Select(Alice): %v", err)
	}
	if evictedCount.Load() != 1 {
		t.Fatalf("expected 1 resident eviction on Select, got %d", evictedCount.Load())
	}
	if _, active := cooldown.Active("antigravity:auth:old:bucket:gemini"); active {
		t.Fatal("expected QuotaCooldownTracker cleared for antigravity on Select")
	}
	if selectAlice.Changed == nil || !*selectAlice.Changed || selectAlice.CurrentAccount.AccountID != aliceAcctID {
		t.Fatalf("unexpected Select(Alice) snapshot: %+v", selectAlice)
	}

	// 7. Reorder puts Bob ahead of Alice.
	reordered, err := vault.Reorder(context.Background(), nil, []string{bobAcctID, aliceAcctID})
	if err != nil {
		t.Fatalf("Reorder: %v", err)
	}
	if reordered.Accounts[0].ID != bobAcctID || reordered.Accounts[0].Priority != 1 || reordered.Accounts[1].ID != aliceAcctID || reordered.Accounts[1].Priority != 2 {
		t.Fatalf("unexpected reordered accounts: %+v", reordered.Accounts)
	}

	// 8. Update renames and disables Bob, then re-enables Bob.
	newName := "Bob Team"
	disabled := false
	updated, err := vault.Update(context.Background(), nil, bobAcctID, AntigravityVaultUpdateInput{
		DisplayName: &newName,
		Enabled:     &disabled,
	})
	if err != nil {
		t.Fatalf("Update(disable Bob): %v", err)
	}
	if updated.Accounts[0].DisplayName != "Bob Team" || updated.Accounts[0].Enabled || updated.Accounts[0].Status != SubscriptionProfileStatusDisabled {
		t.Fatalf("unexpected updated Bob state: %+v", updated.Accounts[0])
	}

	// 9. Remove non-active Bob succeeds and deletes credential file.
	afterRemove, err := vault.Remove(context.Background(), nil, bobAcctID)
	if err != nil {
		t.Fatalf("Remove(Bob): %v", err)
	}
	if len(afterRemove.Accounts) != 1 || afterRemove.Accounts[0].ID != aliceAcctID {
		t.Fatalf("unexpected accounts after removing Bob: %+v", afterRemove.Accounts)
	}
	if _, err := os.Stat(filepath.Join(vaultDir, antigravityVaultCredentialsDirname, bobAcctID+".json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected Bob credential file deleted, stat err=%v", err)
	}

	// 10. STRICT SECRET REDACTION: verify metadata file, JSON snapshots, and logs contain ZERO secrets.
	metaBytes, err := os.ReadFile(filepath.Join(vaultDir, antigravityVaultMetadataFilename))
	if err != nil {
		t.Fatalf("read accounts.json: %v", err)
	}
	snapBytes, err := json.Marshal([]AntigravityVaultSnapshot{listSnap, saveAlice, saveBob, selectAlice, reordered, updated, afterRemove})
	if err != nil {
		t.Fatalf("marshal snapshots: %v", err)
	}
	combined := string(metaBytes) + "\n" + string(snapBytes) + "\n" + logBuf.String()
	for _, secret := range []string{aliceAccess, aliceRefresh, aliceID, bobAccess, bobRefresh, "fake-signature-secret-xyz"} {
		if strings.Contains(combined, secret) {
			t.Fatalf("SECRET LEAK DETECTED: %q appeared in metadata, snapshots, or logs", secret)
		}
	}
}

func TestAntigravityVaultSelectRollbackPreservesActiveAccount(t *testing.T) {
	aliceCred := makeFakeAntigravityCredentialJSON(t, "ya29.alice-tok", "1//alice-ref", makeFakeIDToken(t, map[string]any{"sub": "sub-a", "email": "a@example.test"}))
	bobCred := makeFakeAntigravityCredentialJSON(t, "ya29.bob-tok", "1//bob-ref", makeFakeIDToken(t, map[string]any{"sub": "sub-b", "email": "b@example.test"}))
	store := newFakeAntigravityStore(localworkspace.AntigravityStorageKeychain, aliceCred)
	switcher := NewAntigravityAccountSwitcher(AntigravityAccountSwitcherOptions{
		ResolveStore:   func(_ map[string]string) (localworkspace.AntigravityCredentialStore, error) { return store, nil },
		Revision:       store.Revision,
		EvictResidents: func() error { return nil },
	})
	vault, err := NewAntigravityVault(AntigravityVaultOptions{
		Switcher: switcher,
		Probe:    store.Probe,
	})
	if err != nil {
		t.Fatalf("NewAntigravityVault: %v", err)
	}
	aliceSnap, err := vault.SaveCurrent(context.Background(), nil, "Alice")
	if err != nil {
		t.Fatalf("SaveCurrent(Alice): %v", err)
	}
	store.SetExternalPayload(bobCred, "rev-bob")
	bobSnap, err := vault.SaveCurrent(context.Background(), nil, "Bob")
	if err != nil {
		t.Fatalf("SaveCurrent(Bob): %v", err)
	}
	// Inject read-back verification failure AFTER Write when switching back to Alice.
	store.mu.Lock()
	store.corruptAfterWrite = true
	store.mu.Unlock()

	if _, err := vault.Select(context.Background(), nil, aliceSnap.TargetAccountID, ""); !errors.Is(err, localworkspace.ErrAntigravityCredentialVerifyFailed) {
		t.Fatalf("expected ErrAntigravityCredentialVerifyFailed, got %v", err)
	}

	// Verify rollback restored Bob's bytes in the underlying store.
	store.mu.Lock()
	store.corruptAfterWrite = false
	store.writeDoneForCorrupt = false
	gotPayload := append([]byte(nil), store.payload...)
	store.mu.Unlock()
	if !bytes.Equal(bytes.TrimSpace(gotPayload), bytes.TrimSpace(bobCred)) {
		t.Fatalf("expected rollback to restore Bob credentials, got %s", string(gotPayload))
	}
	// Active account in Vault remains Bob.
	if vault.active.AccountID != bobSnap.TargetAccountID {
		t.Fatalf("expected active account to stay Bob (%s), got %s", bobSnap.TargetAccountID, vault.active.AccountID)
	}
}

func TestAntigravityVaultBucketedAutoFailoverAndExecutorIntegration(t *testing.T) {
	now := time.Date(2026, 12, 9, 4, 30, 0, 0, time.UTC)
	aliceCred := makeFakeAntigravityCredentialJSON(t, "ya29.failover-a", "1//ref-a", makeFakeIDToken(t, map[string]any{"sub": "sub-a", "email": "a@example.test"}))
	bobCred := makeFakeAntigravityCredentialJSON(t, "ya29.failover-b", "1//ref-b", makeFakeIDToken(t, map[string]any{"sub": "sub-b", "email": "b@example.test"}))

	store := newFakeAntigravityStore(localworkspace.AntigravityStorageKeychain, aliceCred)
	var evictions atomic.Int32
	switcher := NewAntigravityAccountSwitcher(AntigravityAccountSwitcherOptions{
		ResolveStore: func(_ map[string]string) (localworkspace.AntigravityCredentialStore, error) { return store, nil },
		Revision:     store.Revision,
		EvictResidents: func() error {
			evictions.Add(1)
			return nil
		},
	})
	vault, err := NewAntigravityVault(AntigravityVaultOptions{
		Switcher: switcher,
		Probe:    store.Probe,
		Now:      func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewAntigravityVault: %v", err)
	}
	aliceSnap, err := vault.SaveCurrent(context.Background(), nil, "Alice")
	if err != nil {
		t.Fatalf("SaveCurrent(Alice): %v", err)
	}
	store.SetExternalPayload(bobCred, "rev-bob")
	bobSnap, err := vault.SaveCurrent(context.Background(), nil, "Bob")
	if err != nil {
		t.Fatalf("SaveCurrent(Bob): %v", err)
	}
	// Switch back to Alice as the active primary account.
	if _, err := vault.Select(context.Background(), nil, aliceSnap.TargetAccountID, ""); err != nil {
		t.Fatalf("Select(Alice): %v", err)
	}
	evictions.Store(0)

	// Run Executor with a Gemini model: first call on Alice hits quota,
	// Executor marks Alice's gemini bucket rate-limited, calls
	// SwitchAntigravityAfterLimit -> switches native store to Bob, evicts
	// parked residents, and immediately retries on Bob with success!
	var attempts atomic.Int32
	exec := Executor{
		AntigravityVault: vault,
		Now:              func() time.Time { return now },
		NewBackend: func(kind string, _ native.Profile) (native.Runtime, error) {
			if kind != "antigravity" {
				return nil, errors.New("unexpected runtime")
			}
			return fakeFailoverRuntime{
				onStart: func(_ context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
					n := attempts.Add(1)
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					if n == 1 {
						outcome <- native.Outcome{
							Status: "failed",
							Error:  "RESOURCE_EXHAUSTED: Gemini quota exhausted, try again in 30 minutes",
						}
					} else {
						outcome <- native.Outcome{
							Status: "completed",
							Output: "ok-from-bob",
							Usage:  map[string]native.TokenCount{"gemini-2.5-pro": {Input: 120, Output: 40}},
						}
					}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	workDir := t.TempDir()
	runExec, err := exec.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "antigravity",
		ExecutablePath:   "/usr/local/bin/agy",
		WorkingDirectory: workDir,
		Model:            "gemini-2.5-pro",
		Prompt:           "hello",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Executor.Start: %v", err)
	}
	res := <-runExec.Result
	if res.Status != "completed" || res.Output != "ok-from-bob" {
		t.Fatalf("expected failover retry to succeed on Bob, got %+v", res)
	}
	if res.SubscriptionProfileID != bobSnap.TargetAccountID {
		t.Fatalf("expected result served by Bob (%s), got %s", bobSnap.TargetAccountID, res.SubscriptionProfileID)
	}
	if attempts.Load() != 2 {
		t.Fatalf("expected 2 attempts (Alice quota -> Bob success), got %d", attempts.Load())
	}
	if evictions.Load() < 1 {
		t.Fatalf("expected resident eviction during failover switch, got %d", evictions.Load())
	}

	// Verify bucket isolation: Alice has ONLY `gemini` in cooldown, NOT `3p`,
	// so Alice's overall status remains `ready` and Alice can still serve `3p`!
	snap, err := vault.List(context.Background(), nil)
	if err != nil {
		t.Fatalf("List after failover: %v", err)
	}
	var aliceAcct, bobAcct AntigravityVaultAccount
	for _, a := range snap.Accounts {
		switch a.ID {
		case aliceSnap.TargetAccountID:
			aliceAcct = a
		case bobSnap.TargetAccountID:
			bobAcct = a
		}
	}
	if !bobAcct.IsActive || aliceAcct.IsActive {
		t.Fatalf("expected Bob active and Alice inactive after failover: alice=%+v bob=%+v", aliceAcct, bobAcct)
	}
	if _, hasGemini := aliceAcct.BucketCooldowns[AntigravityQuotaBucketGemini]; !hasGemini {
		t.Fatalf("expected Alice gemini bucket cooldown recorded, got %+v", aliceAcct.BucketCooldowns)
	}
	if _, has3P := aliceAcct.BucketCooldowns[AntigravityQuotaBucket3P]; has3P {
		t.Fatalf("expected Alice 3p bucket unaffected, got %+v", aliceAcct.BucketCooldowns)
	}
	if aliceAcct.Status != SubscriptionProfileStatusReady {
		t.Fatalf("expected Alice overall status ready while only gemini cools, got %s", aliceAcct.Status)
	}
	if bobAcct.Usage.Requests != 1 || bobAcct.Usage.InputTokens != 120 || bobAcct.Usage.OutputTokens != 40 {
		t.Fatalf("expected Bob usage recorded, got %+v", bobAcct.Usage)
	}

	// Now put Bob's 3p bucket into cooldown -> SwitchAntigravityAfterLimit for
	// `3p` must switch back to Alice (whose 3p bucket is healthy!).
	if _, _, err := vault.MarkRateLimitedForBucket(bobAcct.ID, AntigravityQuotaBucket3P, now.Add(20*time.Minute), "Claude 3p limit"); err != nil {
		t.Fatalf("MarkRateLimitedForBucket(Bob 3p): %v", err)
	}
	switchedTo, didSwitch, err := vault.SwitchAntigravityAfterLimit(context.Background(), nil, AntigravityQuotaBucket3P, bobAcct.ID)
	if err != nil || !didSwitch || switchedTo.ID != aliceAcct.ID {
		t.Fatalf("expected 3p failover to switch back to Alice (%s), got switched=%t acct=%+v err=%v", aliceAcct.ID, didSwitch, switchedTo, err)
	}
}

func TestAntigravityVaultKeychainRestartPreservesActiveAndBlocksRemove(t *testing.T) {
	vaultDir := filepath.Join(t.TempDir(), AntigravityVaultDirname)
	aliceCred := makeFakeAntigravityCredentialJSON(t, "ya29.restart-a", "1//ref-restart-a", makeFakeIDToken(t, map[string]any{
		"sub":   "sub-restart-a",
		"email": "alice@restart.test",
		"name":  "Alice",
	}))
	bobCred := makeFakeAntigravityCredentialJSON(t, "ya29.restart-b", "1//ref-restart-b", makeFakeIDToken(t, map[string]any{
		"sub":   "sub-restart-b",
		"email": "bob@restart.test",
		"name":  "Bob",
	}))

	// Simulate macOS Keychain with 1-second mdat resolution where multiple saves
	// and switches occur within the same second (same persistent metadata revision).
	store := newFakeAntigravityStore(localworkspace.AntigravityStorageKeychain, aliceCred)
	var fixedRevision atomic.Value
	fixedRevision.Store("rev-keychain-same-second-20261209120000Z")
	store.SetExternalPayload(aliceCred, fixedRevision.Load().(string))
	sameSecondProbe := func(_ map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool) {
		store.mu.Lock()
		defer store.mu.Unlock()
		return store.mode, fixedRevision.Load().(string), store.present
	}
	sameSecondRev := func(_ map[string]string) string {
		return fixedRevision.Load().(string)
	}
	writeCount := func() int {
		store.mu.Lock()
		defer store.mu.Unlock()
		return store.writeCalls
	}

	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	newVaultInstance := func() *AntigravityVault {
		t.Helper()
		switcher := NewAntigravityAccountSwitcher(AntigravityAccountSwitcherOptions{
			ResolveStore:   func(_ map[string]string) (localworkspace.AntigravityCredentialStore, error) { return store, nil },
			Revision:       sameSecondRev,
			EvictResidents: func() error { return nil },
		})
		v, err := NewAntigravityVault(AntigravityVaultOptions{
			Dir:      vaultDir,
			Switcher: switcher,
			Probe:    sameSecondProbe,
			Now:      func() time.Time { return now },
		})
		if err != nil {
			t.Fatalf("NewAntigravityVault: %v", err)
		}
		return v
	}

	vault1 := newVaultInstance()
	aliceSnap, err := vault1.SaveCurrent(context.Background(), nil, "Account A")
	if err != nil {
		t.Fatalf("SaveCurrent(A): %v", err)
	}
	aliceID := aliceSnap.TargetAccountID

	store.SetExternalPayload(bobCred, fixedRevision.Load().(string))
	bobSnap, err := vault1.SaveCurrent(context.Background(), nil, "Account B")
	if err != nil {
		t.Fatalf("SaveCurrent(B): %v", err)
	}
	bobID := bobSnap.TargetAccountID

	// Switch A -> B within the same second so both accounts have been switched.
	if _, err := vault1.Select(context.Background(), nil, aliceID, ""); err != nil {
		t.Fatalf("Select(A): %v", err)
	}
	if _, err := vault1.Select(context.Background(), nil, bobID, ""); err != nil {
		t.Fatalf("Select(B): %v", err)
	}

	// Simulate Daemon restart with a brand-new Vault instance loaded from disk.
	vault2 := newVaultInstance()
	readsBefore := store.ReadCount()
	writesBefore := writeCount()

	listAfterRestart, err := vault2.List(context.Background(), nil)
	if err != nil {
		t.Fatalf("vault2.List: %v", err)
	}
	if store.ReadCount() != readsBefore {
		t.Fatalf("expected zero Keychain reads on List after restart, delta=%d", store.ReadCount()-readsBefore)
	}
	if !listAfterRestart.CurrentAccount.Present || !listAfterRestart.CurrentAccount.Saved || listAfterRestart.CurrentAccount.AccountID != bobID {
		t.Fatalf("expected active account B (%s) after restart, got %+v", bobID, listAfterRestart.CurrentAccount)
	}
	for _, acct := range listAfterRestart.Accounts {
		wantActive := acct.ID == bobID
		if acct.IsActive != wantActive {
			t.Fatalf("account %s IsActive=%v, want %v", acct.ID, acct.IsActive, wantActive)
		}
	}

	// Removing active account B after restart must strictly fail with ErrAntigravityVaultAccountActive.
	if _, err := vault2.Remove(context.Background(), nil, bobID); !errors.Is(err, ErrAntigravityVaultAccountActive) {
		t.Fatalf("vault2.Remove(active B) err = %v, want ErrAntigravityVaultAccountActive", err)
	}

	// ActiveOrSelectHealthyForBucket must recognize healthy active B without switching.
	picked, switched, ok := vault2.ActiveOrSelectHealthyForBucket(context.Background(), nil, AntigravityQuotaBucketGemini)
	if !ok || switched || picked.ID != bobID {
		t.Fatalf("ActiveOrSelectHealthyForBucket after restart = (%s, switched=%v, ok=%v), want (%s, false, true)", picked.ID, switched, ok, bobID)
	}
	if gotWrites := writeCount(); gotWrites != writesBefore {
		t.Fatalf("unexpected Keychain write during ActiveOrSelectHealthyForBucket after restart: writes %d -> %d", writesBefore, gotWrites)
	}

	// Verify Executor preserves ResumeSessionID when running on healthy active B after restart.
	var seenResumeID string
	exec := Executor{
		AntigravityVault: vault2,
		Now:              func() time.Time { return now },
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			return fakeFailoverRuntime{
				onStart: func(_ context.Context, _ string, spec native.RunSpec) (*native.Run, error) {
					seenResumeID = spec.ResumeID
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					outcome <- native.Outcome{Status: "completed", Output: "resumed-ok"}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}
	runExec, err := exec.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "antigravity",
		ExecutablePath:   "/usr/local/bin/agy",
		WorkingDirectory: t.TempDir(),
		Model:            "gemini-2.5-pro",
		ResumeSessionID:  "sess-preserve-after-restart",
		Prompt:           "continue",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Executor.Start: %v", err)
	}
	res := <-runExec.Result
	if res.Status != "completed" || seenResumeID != "sess-preserve-after-restart" {
		t.Fatalf("res=%+v seenResumeID=%q, want completed with preserved ResumeSessionID", res, seenResumeID)
	}

	// External Keychain update changes revision -> List detects unsaved external login.
	fixedRevision.Store("rev-keychain-external-20261209120500Z")
	externalList, err := vault2.List(context.Background(), nil)
	if err != nil {
		t.Fatalf("vault2.List(external): %v", err)
	}
	if !externalList.CurrentAccount.Present || externalList.CurrentAccount.Saved {
		t.Fatalf("expected external login detected as Present=true Saved=false, got %+v", externalList.CurrentAccount)
	}
}

func TestAntigravityVaultOIDCEnrichedAccountFileStoreMatchingAndKeyHashPreservation(t *testing.T) {
	vaultDir := filepath.Join(t.TempDir(), AntigravityVaultDirname)
	bobAccess1 := "ya29.oidc-bob-access-v1"
	bobAccess2 := "ya29.oidc-bob-access-v2-refreshed"
	bobRefresh := "1//oidc-bob-refresh-stable"
	bobCredV1 := makeFakeAntigravityCredentialJSON(t, bobAccess1, bobRefresh, "")
	bobCredV2 := makeFakeAntigravityCredentialJSON(t, bobAccess2, bobRefresh, "")

	aliceCred := makeFakeAntigravityCredentialJSON(t, "ya29.oidc-alice", "1//oidc-alice-ref", makeFakeIDToken(t, map[string]any{
		"sub":   "sub-alice-file-store",
		"email": "alice@file-store.test",
		"name":  "Alice File",
	}))

	wantBobSubHash := localworkspace.ComputeAntigravityAccountKeyHash("sub-oidc-bob", "bob@oidc.test", bobCredV1)
	rawBobSummary, err := localworkspace.ParseAntigravityNativeCredential(bobCredV1)
	if err != nil {
		t.Fatalf("ParseAntigravityNativeCredential(bob): %v", err)
	}
	if rawBobSummary.AccountKeyHash == wantBobSubHash {
		t.Fatalf("expected raw refresh hash to differ from OIDC sub hash")
	}

	store := newFakeAntigravityStore(localworkspace.AntigravityStorageFileStore, bobCredV1)
	switcher := NewAntigravityAccountSwitcher(AntigravityAccountSwitcherOptions{
		ResolveStore:   func(_ map[string]string) (localworkspace.AntigravityCredentialStore, error) { return store, nil },
		Revision:       store.Revision,
		EvictResidents: func() error { return nil },
	})

	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	var allowOIDC atomic.Bool
	allowOIDC.Store(true)
	vault, err := NewAntigravityVault(AntigravityVaultOptions{
		Dir:      vaultDir,
		Switcher: switcher,
		Probe:    store.Probe,
		FetchUserInfo: func(_ context.Context, token string) (AntigravityUserInfo, error) {
			if !allowOIDC.Load() {
				return AntigravityUserInfo{}, errors.New("offline")
			}
			if token == bobAccess1 || token == bobAccess2 {
				return AntigravityUserInfo{
					Subject: "sub-oidc-bob",
					Email:   "bob@oidc.test",
					Name:    "Bob OIDC",
				}, nil
			}
			return AntigravityUserInfo{}, errors.New("unexpected token")
		},
		Now: func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewAntigravityVault: %v", err)
	}

	// 1. SaveCurrent enriches Bob via OIDC userinfo under file_store mode.
	saveBob, err := vault.SaveCurrent(context.Background(), nil, "")
	if err != nil {
		t.Fatalf("SaveCurrent(Bob): %v", err)
	}
	bobID := saveBob.TargetAccountID
	if saveBob.Accounts[0].AccountKeyHash != wantBobSubHash {
		t.Fatalf("saved Bob AccountKeyHash = %q, want OIDC sub hash %q", saveBob.Accounts[0].AccountKeyHash, wantBobSubHash)
	}

	// 2. Immediate List under file_store reads unenriched liveSummary and must still match Bob!
	listSnap, err := vault.List(context.Background(), nil)
	if err != nil {
		t.Fatalf("List after OIDC save: %v", err)
	}
	if !listSnap.CurrentAccount.Saved || listSnap.CurrentAccount.AccountID != bobID ||
		listSnap.CurrentAccount.Email != "bob@oidc.test" || listSnap.CurrentAccount.Subject != "sub-oidc-bob" ||
		listSnap.CurrentAccount.AccountKeyHash != wantBobSubHash {
		t.Fatalf("List CurrentAccount mismatch for OIDC file_store account: %+v", listSnap.CurrentAccount)
	}
	if len(listSnap.Accounts) != 1 || !listSnap.Accounts[0].IsActive {
		t.Fatalf("expected Bob IsActive=true, got %+v", listSnap.Accounts)
	}

	// 3. Immediate Remove(bobID) must strictly fail with ErrAntigravityVaultAccountActive.
	if _, err := vault.Remove(context.Background(), nil, bobID); !errors.Is(err, ErrAntigravityVaultAccountActive) {
		t.Fatalf("Remove(active OIDC Bob) err = %v, want ErrAntigravityVaultAccountActive", err)
	}

	// 4. Native OAuth access_token refresh changes PayloadDigest & revision while keeping refresh_token:
	// List and Remove must still match Bob via RawKeyHash.
	store.SetExternalPayload(bobCredV2, "rev-bob-refreshed-access")
	listRefreshed, err := vault.List(context.Background(), nil)
	if err != nil {
		t.Fatalf("List after access_token refresh: %v", err)
	}
	if !listRefreshed.CurrentAccount.Saved || listRefreshed.CurrentAccount.AccountID != bobID || !listRefreshed.Accounts[0].IsActive {
		t.Fatalf("expected Bob still matched after access_token refresh, got %+v", listRefreshed)
	}
	if _, err := vault.Remove(context.Background(), nil, bobID); !errors.Is(err, ErrAntigravityVaultAccountActive) {
		t.Fatalf("Remove(refreshed OIDC Bob) err = %v, want ErrAntigravityVaultAccountActive", err)
	}

	// 5. Offline re-save deduplicates into Bob and preserves OIDC Subject/Email/AccountKeyHash.
	allowOIDC.Store(false)
	offlineResave, err := vault.SaveCurrent(context.Background(), nil, "")
	if err != nil {
		t.Fatalf("offline SaveCurrent(Bob): %v", err)
	}
	if offlineResave.Deduplicated == nil || !*offlineResave.Deduplicated || offlineResave.TargetAccountID != bobID {
		t.Fatalf("expected offline re-save to deduplicate into %s, got %+v", bobID, offlineResave)
	}
	if offlineResave.Accounts[0].AccountKeyHash != wantBobSubHash || offlineResave.Accounts[0].Subject != "sub-oidc-bob" {
		t.Fatalf("offline re-save clobbered OIDC identity: %+v", offlineResave.Accounts[0])
	}

	// 6. Save Alice, select Alice, then select Bob back: selectUnderSwitchLock must NOT overwrite Bob's sub hash!
	store.SetExternalPayload(aliceCred, "rev-alice")
	aliceSnap, err := vault.SaveCurrent(context.Background(), nil, "")
	if err != nil {
		t.Fatalf("SaveCurrent(Alice): %v", err)
	}
	if _, err := vault.Select(context.Background(), nil, aliceSnap.TargetAccountID, ""); err != nil {
		t.Fatalf("Select(Alice): %v", err)
	}
	selBob, err := vault.Select(context.Background(), nil, bobID, "")
	if err != nil {
		t.Fatalf("Select(Bob): %v", err)
	}
	if selBob.CurrentAccount.AccountKeyHash != wantBobSubHash {
		t.Fatalf("Select(Bob) CurrentAccount.AccountKeyHash = %q, want %q", selBob.CurrentAccount.AccountKeyHash, wantBobSubHash)
	}
	var gotBob AntigravityVaultAccount
	for _, acct := range selBob.Accounts {
		if acct.ID == bobID {
			gotBob = acct
		}
	}
	if gotBob.AccountKeyHash != wantBobSubHash || !gotBob.IsActive {
		t.Fatalf("Select(Bob) clobbered AccountKeyHash or lost active state: %+v", gotBob)
	}

	// 7. Legacy accounts.json without raw_key_hash/payload_digest still matches active OIDC account via revision fallback.
	metaPath := filepath.Join(vaultDir, antigravityVaultMetadataFilename)
	rawMeta, err := os.ReadFile(metaPath)
	if err != nil {
		t.Fatalf("read accounts.json: %v", err)
	}
	var legacy persistedAntigravityVault
	if err := json.Unmarshal(rawMeta, &legacy); err != nil {
		t.Fatalf("unmarshal accounts.json: %v", err)
	}
	legacy.Active.RawKeyHash = ""
	legacy.Active.PayloadDigest = ""
	for i := range legacy.Accounts {
		legacy.Accounts[i].RawKeyHash = ""
		legacy.Accounts[i].PayloadDigest = ""
	}
	strippedBytes, err := json.MarshalIndent(legacy, "", "  ")
	if err != nil {
		t.Fatalf("marshal legacy accounts.json: %v", err)
	}
	if err := os.WriteFile(metaPath, strippedBytes, 0o600); err != nil {
		t.Fatalf("write legacy accounts.json: %v", err)
	}
	legacyVault, err := NewAntigravityVault(AntigravityVaultOptions{
		Dir:      vaultDir,
		Switcher: switcher,
		Probe:    store.Probe,
		Now:      func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewAntigravityVault(legacy): %v", err)
	}
	legacyList, err := legacyVault.List(context.Background(), nil)
	if err != nil {
		t.Fatalf("legacyVault.List: %v", err)
	}
	if !legacyList.CurrentAccount.Saved || legacyList.CurrentAccount.AccountID != bobID {
		t.Fatalf("expected legacy revision fallback to match Bob (%s), got %+v", bobID, legacyList.CurrentAccount)
	}
	if _, err := legacyVault.Remove(context.Background(), nil, bobID); !errors.Is(err, ErrAntigravityVaultAccountActive) {
		t.Fatalf("legacyVault.Remove(Bob) err = %v, want ErrAntigravityVaultAccountActive", err)
	}
}

func TestAntigravityVaultSaveCurrentRollbackOnMetadataWriteFailure(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink loop metadata injection is Unix-specific")
	}

	vaultDir := filepath.Join(t.TempDir(), AntigravityVaultDirname)
	if err := os.MkdirAll(vaultDir, 0o700); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}

	aliceCredV1 := makeFakeAntigravityCredentialJSON(t, "ya29.rollback-a-v1", "1//ref-rb-a", makeFakeIDToken(t, map[string]any{
		"sub":   "sub-rb-a",
		"email": "alice@rollback.test",
		"name":  "Alice V1",
	}))
	aliceCredV2 := makeFakeAntigravityCredentialJSON(t, "ya29.rollback-a-v2", "1//ref-rb-a", makeFakeIDToken(t, map[string]any{
		"sub":   "sub-rb-a",
		"email": "alice@rollback.test",
		"name":  "Alice V2",
	}))

	store := newFakeAntigravityStore(localworkspace.AntigravityStorageKeychain, aliceCredV1)
	switcher := NewAntigravityAccountSwitcher(AntigravityAccountSwitcherOptions{
		ResolveStore:   func(_ map[string]string) (localworkspace.AntigravityCredentialStore, error) { return store, nil },
		Revision:       store.Revision,
		EvictResidents: func() error { return nil },
	})
	vault, err := NewAntigravityVault(AntigravityVaultOptions{
		Dir:      vaultDir,
		Switcher: switcher,
		Probe:    store.Probe,
	})
	if err != nil {
		t.Fatalf("NewAntigravityVault: %v", err)
	}

	// 1. Inject metadata write failure on brand-new account save: must roll back both
	// v.accounts/v.active AND remove the newly written credential file.
	metaPath := filepath.Join(vaultDir, antigravityVaultMetadataFilename)
	if err := os.Symlink(metaPath, metaPath); err != nil {
		t.Fatalf("create symlink loop: %v", err)
	}
	if _, saveErr := vault.SaveCurrent(context.Background(), nil, "Phantom Account"); saveErr == nil {
		t.Fatal("expected SaveCurrent to fail when accounts.json is unwritable")
	}

	listAfterFail, err := vault.List(context.Background(), nil)
	if err != nil {
		t.Fatalf("List after failed SaveCurrent: %v", err)
	}
	if len(listAfterFail.Accounts) != 0 || listAfterFail.CurrentAccount.Saved || listAfterFail.CurrentAccount.AccountID != "" {
		t.Fatalf("phantom account leaked into memory after SaveCurrent failure: %+v", listAfterFail)
	}
	entries, err := os.ReadDir(filepath.Join(vaultDir, antigravityVaultCredentialsDirname))
	if err == nil && len(entries) != 0 {
		t.Fatalf("expected zero leftover credential files after failed SaveCurrent, got %d", len(entries))
	}

	// 2. Fix accounts.json and save Alice V1 cleanly.
	if err := os.Remove(metaPath); err != nil {
		t.Fatalf("remove broken symlink: %v", err)
	}
	savedV1, err := vault.SaveCurrent(context.Background(), nil, "Alice V1")
	if err != nil {
		t.Fatalf("SaveCurrent(Alice V1): %v", err)
	}
	aliceID := savedV1.TargetAccountID

	// 3. Inject metadata write failure on deduplicated overwrite (Alice V2):
	// must roll back in-memory metadata AND restore Alice V1 credential file!
	store.SetExternalPayload(aliceCredV2, "rev-alice-v2")
	if err := os.Remove(metaPath); err != nil {
		t.Fatalf("remove accounts.json before fault injection: %v", err)
	}
	if err := os.Symlink(metaPath, metaPath); err != nil {
		t.Fatalf("create symlink loop for overwrite test: %v", err)
	}
	if _, saveErr := vault.SaveCurrent(context.Background(), nil, "Alice V2 Broken"); saveErr == nil {
		t.Fatal("expected deduplicated SaveCurrent to fail when accounts.json is unwritable")
	}
	if err := os.Remove(metaPath); err != nil {
		t.Fatalf("remove broken symlink after overwrite test: %v", err)
	}

	listAfterOverwriteFail, err := vault.List(context.Background(), nil)
	if err != nil {
		t.Fatalf("List after failed overwrite: %v", err)
	}
	if len(listAfterOverwriteFail.Accounts) != 1 || listAfterOverwriteFail.Accounts[0].DisplayName != "Alice V1" {
		t.Fatalf("expected Alice V1 metadata rolled back after overwrite failure, got %+v", listAfterOverwriteFail.Accounts)
	}
	credOnDisk, err := os.ReadFile(filepath.Join(vaultDir, antigravityVaultCredentialsDirname, aliceID+".json"))
	if err != nil {
		t.Fatalf("existing Alice credential missing after failed overwrite: %v", err)
	}
	if !bytes.Equal(bytes.TrimSpace(credOnDisk), bytes.TrimSpace(aliceCredV1)) {
		t.Fatalf("existing Alice credential was not restored on rollback: got %q want %q", credOnDisk, aliceCredV1)
	}
	if _, err := vault.Select(context.Background(), nil, aliceID, ""); err != nil {
		t.Fatalf("Select(Alice) after rolled-back overwrite failed: %v", err)
	}
}
