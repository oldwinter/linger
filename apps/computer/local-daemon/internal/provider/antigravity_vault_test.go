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
