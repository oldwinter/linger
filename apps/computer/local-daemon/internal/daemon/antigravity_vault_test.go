package daemon

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type testKeychainStore struct {
	mu       sync.Mutex
	payload  []byte
	present  bool
	revision string
	seq      int
}

func (s *testKeychainStore) StorageMode() localworkspace.AntigravityCredentialStorageMode {
	return localworkspace.AntigravityStorageKeychain
}

func (s *testKeychainStore) Read(_ context.Context) ([]byte, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.present {
		return nil, false, nil
	}
	return append([]byte(nil), s.payload...), true, nil
}

func (s *testKeychainStore) Write(_ context.Context, payload []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.payload = append([]byte(nil), payload...)
	s.present = true
	s.seq++
	s.revision = "rev-write-" + string(rune('a'+s.seq))
	return nil
}

func (s *testKeychainStore) Delete(_ context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.payload = nil
	s.present = false
	s.revision = "rev-empty"
	return nil
}

func (s *testKeychainStore) Probe(_ map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return localworkspace.AntigravityStorageKeychain, s.revision, s.present
}

func (s *testKeychainStore) Revision(_ map[string]string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.revision
}

func makeDaemonTestJWT(t *testing.T, sub, email, name string) string {
	t.Helper()
	h := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256"}`))
	b, _ := json.Marshal(map[string]string{"sub": sub, "email": email, "name": name})
	return h + "." + base64.RawURLEncoding.EncodeToString(b) + ".sig-secret-daemon"
}

func TestHandleAntigravityVaultCommandAuthActionsAndZeroSecretWire(t *testing.T) {
	fixedNow := time.Date(2026, 12, 9, 4, 0, 0, 0, time.UTC)
	aliceTok := "ya29.daemon-wire-alice-secret-111"
	aliceRef := "1//daemon-wire-alice-refresh-222"
	aliceJWT := makeDaemonTestJWT(t, "sub-1", "alice@linger.test", "Alice")
	aliceCred, _ := json.Marshal(map[string]string{
		"access_token":  aliceTok,
		"refresh_token": aliceRef,
		"id_token":      aliceJWT,
	})

	bobTok := "ya29.daemon-wire-bob-secret-333"
	bobRef := "1//daemon-wire-bob-refresh-444"
	bobJWT := makeDaemonTestJWT(t, "sub-2", "bob@linger.test", "Bob")
	bobCred, _ := json.Marshal(map[string]string{
		"access_token":  bobTok,
		"refresh_token": bobRef,
		"id_token":      bobJWT,
	})

	store := &testKeychainStore{payload: aliceCred, present: true, revision: "rev-initial-alice"}
	switcher := provider.NewAntigravityAccountSwitcher(provider.AntigravityAccountSwitcherOptions{
		ResolveStore:   func(_ map[string]string) (localworkspace.AntigravityCredentialStore, error) { return store, nil },
		Revision:       store.Revision,
		EvictResidents: func() error { return nil },
	})
	vault, err := provider.NewAntigravityVault(provider.AntigravityVaultOptions{
		Dir:      t.TempDir(),
		Switcher: switcher,
		Probe:    store.Probe,
		Now:      func() time.Time { return fixedNow },
	})
	if err != nil {
		t.Fatalf("NewAntigravityVault: %v", err)
	}

	d := &Daemon{
		computerID:          "comp-1",
		protocolVersion:     protocol.Version,
		owners:              []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		antigravityVaultSvc: vault,
		now:                 func() time.Time { return fixedNow },
	}

	var allRawEvents []string
	stream := &lockedTestStream{}
	sendCmd := func(frame wire.CapabilityAntigravityVault) protocol.Event {
		t.Helper()
		raw, marshalErr := json.Marshal(frame)
		if marshalErr != nil {
			t.Fatalf("marshal command: %v", marshalErr)
		}
		before := len(stream.snapshot())
		if err := d.handleAntigravityVaultCommand(context.Background(), stream, protocol.Command{
			Type:            protocol.CommandCapabilityAntigravityVault,
			ProtocolVersion: protocol.Version,
			CommandID:       frame.CommandID,
			RunnerID:        frame.RunnerID,
			TenantID:        frame.TenantID,
			OwnerActorID:    frame.OwnerActorID,
			ConnectionEpoch: frame.ConnectionEpoch,
			Payload:         raw,
		}); err != nil {
			t.Fatalf("handleAntigravityVaultCommand(%s): %v", frame.CommandID, err)
		}
		events := stream.snapshot()
		if len(events) != before+1 {
			t.Fatalf("expected 1 event, got %d", len(events)-before)
		}
		ev := events[len(events)-1]
		allRawEvents = append(allRawEvents, string(ev.Payload))
		return ev
	}

	baseFrame := func(cmdID, action string) wire.CapabilityAntigravityVault {
		return wire.CapabilityAntigravityVault{
			ProtocolVersion: protocol.Version,
			CommandID:       cmdID,
			RunnerID:        "comp-1",
			TenantID:        "tenant-1",
			OwnerActorID:    "owner-1",
			ConnectionEpoch: 1,
			ExpiresAt:       fixedNow.Add(30 * time.Second).Format(time.RFC3339Nano),
			Type:            wire.TypeExecute,
			Kind:            wire.KindAntigravityVault,
			Action:          action,
		}
	}

	// Owner-only authorization enforcement.
	for name, mutate := range map[string]func(*wire.CapabilityAntigravityVault){
		"wrong_owner":  func(f *wire.CapabilityAntigravityVault) { f.OwnerActorID = "intruder" },
		"wrong_tenant": func(f *wire.CapabilityAntigravityVault) { f.TenantID = "tenant-other" },
		"wrong_runner": func(f *wire.CapabilityAntigravityVault) { f.RunnerID = "comp-other" },
	} {
		f := baseFrame("cmd-"+name, "list")
		mutate(&f)
		ev := sendCmd(f)
		if ev.Type != protocol.EventCapabilityAntigravityVaultFailed {
			t.Fatalf("%s: expected failed event, got %s", name, ev.Type)
		}
		var failed wire.CapabilityAntigravityVaultFailed
		if err := wire.Decode(ev.Payload, &failed); err != nil {
			t.Fatalf("%s: decode failed frame: %v", name, err)
		}
		if failed.Error.Code != "ANTIGRAVITY_VAULT_FORBIDDEN" {
			t.Fatalf("%s: expected ANTIGRAVITY_VAULT_FORBIDDEN, got %s", name, failed.Error.Code)
		}
	}

	// Expiry enforcement.
	expired := baseFrame("cmd-expired", "list")
	expired.ExpiresAt = fixedNow.Add(-1 * time.Second).Format(time.RFC3339Nano)
	expEv := sendCmd(expired)
	var expFailed wire.CapabilityAntigravityVaultFailed
	if err := wire.Decode(expEv.Payload, &expFailed); err != nil || expFailed.Error.Code != "ANTIGRAVITY_VAULT_EXPIRED" {
		t.Fatalf("expected ANTIGRAVITY_VAULT_EXPIRED, got %+v err=%v", expFailed, err)
	}

	// Save Alice.
	evAlice := sendCmd(baseFrame("cmd-save-alice", "save_current"))
	if evAlice.Type != protocol.EventCapabilityAntigravityVaultSucceeded {
		t.Fatalf("save_current Alice failed: %s", string(evAlice.Payload))
	}
	var respAlice wire.CapabilityAntigravityVaultSucceeded
	if err := wire.Decode(evAlice.Payload, &respAlice); err != nil {
		t.Fatalf("decode save_current Alice: %v", err)
	}
	aliceID := respAlice.Snapshot.TargetAccountID

	// Save Bob.
	store.mu.Lock()
	store.payload = bobCred
	store.revision = "rev-initial-bob"
	store.mu.Unlock()
	evBob := sendCmd(baseFrame("cmd-save-bob", "save_current"))
	var respBob wire.CapabilityAntigravityVaultSucceeded
	if err := wire.Decode(evBob.Payload, &respBob); err != nil {
		t.Fatalf("decode save_current Bob: %v", err)
	}
	bobID := respBob.Snapshot.TargetAccountID

	// Remove active Bob -> refused with ANTIGRAVITY_ACCOUNT_ACTIVE.
	rmBob := baseFrame("cmd-rm-active", "remove")
	rmBob.AccountID = bobID
	evRmActive := sendCmd(rmBob)
	if evRmActive.Type != protocol.EventCapabilityAntigravityVaultFailed {
		t.Fatalf("expected remove active to fail, got %s", evRmActive.Type)
	}
	var rmActiveFailed wire.CapabilityAntigravityVaultFailed
	if err := wire.Decode(evRmActive.Payload, &rmActiveFailed); err != nil || rmActiveFailed.Error.Code != "ANTIGRAVITY_ACCOUNT_ACTIVE" {
		t.Fatalf("expected ANTIGRAVITY_ACCOUNT_ACTIVE, got %+v err=%v", rmActiveFailed, err)
	}

	// Select Alice -> succeeds.
	selAlice := baseFrame("cmd-sel-alice", "select")
	selAlice.AccountID = aliceID
	evSel := sendCmd(selAlice)
	if evSel.Type != protocol.EventCapabilityAntigravityVaultSucceeded {
		t.Fatalf("select Alice failed: %s", string(evSel.Payload))
	}

	// Remove inactive Bob -> succeeds.
	rmBob2 := baseFrame("cmd-rm-bob", "remove")
	rmBob2.AccountID = bobID
	evRmBob := sendCmd(rmBob2)
	if evRmBob.Type != protocol.EventCapabilityAntigravityVaultSucceeded {
		t.Fatalf("remove Bob failed: %s", string(evRmBob.Payload))
	}

	// Wire secret leak assertion across ALL emitted frames!
	joined := strings.Join(allRawEvents, "\n")
	for _, secret := range []string{aliceTok, aliceRef, aliceJWT, bobTok, bobRef, bobJWT, "sig-secret-daemon"} {
		if strings.Contains(joined, secret) {
			t.Fatalf("WIRE SECRET LEAK DETECTED: %q appeared in Runner Gateway frames", secret)
		}
	}
}
