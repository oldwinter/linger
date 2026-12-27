package daemon

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type lockedTestStream struct {
	mu     sync.Mutex
	events []protocol.Event
}

func (s *lockedTestStream) Send(_ context.Context, event protocol.Event) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = append(s.events, event)
	return nil
}

func (s *lockedTestStream) Receive(ctx context.Context) (protocol.Command, error) {
	<-ctx.Done()
	return protocol.Command{}, ctx.Err()
}

func (s *lockedTestStream) Close() error { return nil }

func (s *lockedTestStream) snapshot() []protocol.Event {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]protocol.Event, len(s.events))
	copy(out, s.events)
	return out
}

func TestHandleAntigravityVaultCommandReadOnlyAuthAndOrcaStatus(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	orcaOutput := []byte(`{
		"ok": true,
		"result": {
			"antigravity": {
				"accounts": [
					{
						"id": "acct-1",
						"email": "alice@example.test",
						"subject": "sub-alice",
						"authMethod": "consumer",
						"createdAt": 1796060186941,
						"updatedAt": 1796843766513
					}
				],
				"activeAccountId": "acct-1",
				"selectedAccountId": "acct-1",
				"currentAccount": {
					"email": "alice@example.test",
					"subject": "sub-alice",
					"authMethod": "consumer"
				}
			},
			"rateLimits": {
				"antigravityAccounts": [
					{
						"accountId": "acct-1",
						"active": true,
						"rateLimits": {
							"buckets": [
								{"id": "gemini-5h", "usedPercent": 15, "windowMinutes": 300, "resetsAt": 1796858501000},
								{"id": "3p-5h", "usedPercent": 100, "windowMinutes": 300, "resetsAt": 1796859999000}
							]
						}
					}
				]
			}
		}
	}`)

	inspector := provider.NewAntigravityAccountInspector(provider.AntigravityAccountInspectorOptions{
		GOOS:        func() string { return "darwin" },
		ResolveOrca: func(string, map[string]string) string { return "/Applications/Orca.app/Contents/Resources/bin/orca" },
		RunOrcaList: func(context.Context, string, map[string]string) ([]byte, error) { return orcaOutput, nil },
		ProbeNative: func(map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool) {
			return localworkspace.AntigravityStorageKeychain, "", true
		},
	})

	d := &Daemon{
		computerID:           "comp-1",
		protocolVersion:      protocol.Version,
		owners:               []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		antigravityInspector: inspector,
		now:                  func() time.Time { return now },
	}

	stream := &lockedTestStream{}
	sendCmd := func(frame wire.CapabilityAntigravityVault) protocol.Event {
		t.Helper()
		before := len(stream.snapshot())
		payload, err := json.Marshal(frame)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		if err := d.handleAntigravityVaultCommand(context.Background(), stream, protocol.Command{
			Type:            protocol.CommandCapabilityAntigravityVault,
			ProtocolVersion: protocol.Version,
			CommandID:       frame.CommandID,
			RunnerID:        frame.RunnerID,
			TenantID:        frame.TenantID,
			OwnerActorID:    frame.OwnerActorID,
			ConnectionEpoch: frame.ConnectionEpoch,
			Payload:         payload,
		}); err != nil {
			t.Fatalf("handleAntigravityVaultCommand(%s): %v", frame.CommandID, err)
		}
		events := stream.snapshot()
		if len(events) != before+1 {
			t.Fatalf("expected 1 event for %s, got %d", frame.CommandID, len(events)-before)
		}
		return events[len(events)-1]
	}

	baseFrame := func(cmdID, action string) wire.CapabilityAntigravityVault {
		return wire.CapabilityAntigravityVault{
			ProtocolVersion: protocol.Version,
			CommandID:       cmdID,
			RunnerID:        "comp-1",
			TenantID:        "tenant-1",
			OwnerActorID:    "owner-1",
			ConnectionEpoch: 1,
			ExpiresAt:       now.Add(30 * time.Second).Format(time.RFC3339Nano),
			Type:            wire.TypeExecute,
			Kind:            wire.KindAntigravityVault,
			Action:          action,
		}
	}

	// Owner/tenant/runner mismatches are strictly rejected.
	for name, mutate := range map[string]func(*wire.CapabilityAntigravityVault){
		"wrong_owner":  func(f *wire.CapabilityAntigravityVault) { f.OwnerActorID = "intruder" },
		"wrong_tenant": func(f *wire.CapabilityAntigravityVault) { f.TenantID = "tenant-other" },
		"wrong_runner": func(f *wire.CapabilityAntigravityVault) { f.RunnerID = "comp-other" },
	} {
		f := baseFrame("cmd-auth-"+name, "list")
		mutate(&f)
		ev := sendCmd(f)
		if ev.Type != protocol.EventCapabilityAntigravityVaultFailed {
			t.Fatalf("%s: event type = %s, want failed", name, ev.Type)
		}
		var failed wire.CapabilityAntigravityVaultFailed
		if err := wire.Decode(ev.Payload, &failed); err != nil || failed.Error.Code != "ANTIGRAVITY_VAULT_FORBIDDEN" {
			t.Fatalf("%s: expected ANTIGRAVITY_VAULT_FORBIDDEN, got %+v err=%v", name, failed, err)
		}
	}

	// Expired command fails fast.
	expired := baseFrame("cmd-expired", "list")
	expired.ExpiresAt = now.Add(-time.Second).Format(time.RFC3339Nano)
	evExp := sendCmd(expired)
	var expFailed wire.CapabilityAntigravityVaultFailed
	if err := wire.Decode(evExp.Payload, &expFailed); err != nil || expFailed.Error.Code != "ANTIGRAVITY_VAULT_EXPIRED" {
		t.Fatalf("expected ANTIGRAVITY_VAULT_EXPIRED, got %+v err=%v", expFailed, err)
	}

	// Non-list mutating action is rejected as read-only.
	evMutate := sendCmd(baseFrame("cmd-mutate", "save_current"))
	if evMutate.Type != protocol.EventCapabilityAntigravityVaultFailed {
		t.Fatalf("mutating action event = %s, want failed", evMutate.Type)
	}

	// Read-only list returns Orca accounts and quota buckets.
	evList := sendCmd(baseFrame("cmd-list", "list"))
	if evList.Type != protocol.EventCapabilityAntigravityVaultSucceeded {
		t.Fatalf("list event = %s, want succeeded", evList.Type)
	}
	var resp wire.CapabilityAntigravityVaultSucceeded
	if err := wire.Decode(evList.Payload, &resp); err != nil {
		t.Fatalf("decode succeeded response: %v", err)
	}
	if resp.Snapshot.Source != "orca" || !resp.Snapshot.OrcaInstalled || resp.Snapshot.StorageMode != "orca" {
		t.Fatalf("unexpected snapshot source: %+v", resp.Snapshot)
	}
	if !resp.Snapshot.CurrentAccount.Present || resp.Snapshot.CurrentAccount.Email != "alice@example.test" {
		t.Fatalf("unexpected current account: %+v", resp.Snapshot.CurrentAccount)
	}
	if len(resp.Snapshot.Accounts) != 1 || len(resp.Snapshot.Accounts[0].QuotaBuckets) != 2 {
		t.Fatalf("unexpected accounts/buckets: %+v", resp.Snapshot.Accounts)
	}
}

func TestHandleAntigravityVaultCommandNudgesRefreshWhenAccountChanged(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 16, 14, 0, 0, 0, time.UTC)
	orcaOutput := []byte(`{
		"ok": true,
		"result": {
			"antigravity": {
				"accounts": [
					{
						"id": "acct-b",
						"email": "bob@example.test",
						"subject": "sub-bob",
						"authMethod": "consumer"
					}
				],
				"activeAccountId": "acct-b",
				"selectedAccountId": "acct-b",
				"currentAccount": {
					"email": "bob@example.test",
					"subject": "sub-bob",
					"authMethod": "consumer"
				}
			}
		}
	}`)
	inspector := provider.NewAntigravityAccountInspector(provider.AntigravityAccountInspectorOptions{
		GOOS:        func() string { return "darwin" },
		ResolveOrca: func(string, map[string]string) string { return "/Applications/Orca.app/Contents/Resources/bin/orca" },
		RunOrcaList: func(context.Context, string, map[string]string) ([]byte, error) { return orcaOutput, nil },
		ProbeNative: func(map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool) {
			return localworkspace.AntigravityStorageKeychain, "", true
		},
	})

	refreshCalls := 0
	d := &Daemon{
		computerID:           "comp-1",
		protocolVersion:      protocol.Version,
		owners:               []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		antigravityInspector: inspector,
		antigravityEnv: func() map[string]string {
			return map[string]string{"HOME": t.TempDir(), "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1"}
		},
		antigravityState: antigravityIdentityState{
			present:      true,
			status:       "ready",
			accountEmail: "alice@example.test",
		},
		antigravityRefresh: func() {
			refreshCalls++
		},
		now: func() time.Time { return now },
	}

	sendList := func(cmdID string) {
		t.Helper()
		frame := wire.CapabilityAntigravityVault{
			ProtocolVersion: protocol.Version,
			CommandID:       cmdID,
			RunnerID:        "comp-1",
			TenantID:        "tenant-1",
			OwnerActorID:    "owner-1",
			ConnectionEpoch: 1,
			ExpiresAt:       now.Add(30 * time.Second).Format(time.RFC3339Nano),
			Type:            wire.TypeExecute,
			Kind:            wire.KindAntigravityVault,
			Action:          "list",
		}
		payload, err := json.Marshal(frame)
		if err != nil {
			t.Fatal(err)
		}
		stream := &lockedTestStream{}
		if err := d.handleAntigravityVaultCommand(context.Background(), stream, protocol.Command{
			Type:            protocol.CommandCapabilityAntigravityVault,
			ProtocolVersion: protocol.Version,
			CommandID:       frame.CommandID,
			RunnerID:        frame.RunnerID,
			TenantID:        frame.TenantID,
			OwnerActorID:    frame.OwnerActorID,
			ConnectionEpoch: frame.ConnectionEpoch,
			Payload:         payload,
		}); err != nil {
			t.Fatalf("handleAntigravityVaultCommand: %v", err)
		}
	}

	// Snapshot email (bob) differs from daemon state (alice) -> triggers refresh nudge.
	sendList("cmd-diff")
	if refreshCalls != 1 {
		t.Fatalf("refreshCalls = %d after account mismatch, want 1", refreshCalls)
	}

	// Once daemon state matches bob@example.test, steady-state list does NOT nudge refresh.
	d.antigravityState.accountEmail = "bob@example.test"
	sendList("cmd-same")
	if refreshCalls != 1 {
		t.Fatalf("refreshCalls = %d after matching account, want 1", refreshCalls)
	}
}

func TestHandleAntigravityVaultListSameSourceAndInFlightCoalescing(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 16, 15, 0, 0, 0, time.UTC)
	orcaBob := []byte(`{
		"ok": true,
		"result": {
			"antigravity": {
				"accounts": [
					{"id": "acct-b", "email": "bob@example.test", "subject": "sub-bob", "authMethod": "consumer"}
				],
				"activeAccountId": "acct-b",
				"selectedAccountId": "acct-b",
				"currentAccount": {"email": "bob@example.test", "subject": "sub-bob", "authMethod": "consumer"}
			}
		}
	}`)
	orcaCharlie := []byte(`{
		"ok": true,
		"result": {
			"antigravity": {
				"accounts": [
					{"id": "acct-c", "email": "charlie@example.test", "subject": "sub-charlie", "authMethod": "consumer"}
				],
				"activeAccountId": "acct-c",
				"selectedAccountId": "acct-c",
				"currentAccount": {"email": "charlie@example.test", "subject": "sub-charlie", "authMethod": "consumer"}
			}
		}
	}`)

	var currentPayload = orcaBob
	inspector := provider.NewAntigravityAccountInspector(provider.AntigravityAccountInspectorOptions{
		GOOS:        func() string { return "darwin" },
		ResolveOrca: func(string, map[string]string) string { return "/Applications/Orca.app/Contents/Resources/bin/orca" },
		RunOrcaList: func(context.Context, string, map[string]string) ([]byte, error) { return currentPayload, nil },
		ProbeNative: func(map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool) {
			return localworkspace.AntigravityStorageKeychain, "", true
		},
	})

	refreshCalls := 0
	d := &Daemon{
		computerID:           "comp-1",
		protocolVersion:      protocol.Version,
		owners:               []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		antigravityInspector: inspector,
		antigravityEnv: func() map[string]string {
			return map[string]string{"HOME": t.TempDir(), "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1"}
		},
		antigravityState: antigravityIdentityState{
			present:            true,
			status:             "ready",
			accountEmail:       "wrapper@example.test",
			executableOverride: "~/.lingerx/tools/agy-locked",
		},
		antigravityRefresh: func() { refreshCalls++ },
		now:                func() time.Time { return now },
	}

	sendList := func(cmdID string) {
		t.Helper()
		frame := wire.CapabilityAntigravityVault{
			ProtocolVersion: protocol.Version,
			CommandID:       cmdID,
			RunnerID:        "comp-1",
			TenantID:        "tenant-1",
			OwnerActorID:    "owner-1",
			ConnectionEpoch: 1,
			ExpiresAt:       now.Add(30 * time.Second).Format(time.RFC3339Nano),
			Type:            wire.TypeExecute,
			Kind:            wire.KindAntigravityVault,
			Action:          "list",
		}
		payload, err := json.Marshal(frame)
		if err != nil {
			t.Fatal(err)
		}
		stream := &lockedTestStream{}
		if err := d.handleAntigravityVaultCommand(context.Background(), stream, protocol.Command{
			Type:            protocol.CommandCapabilityAntigravityVault,
			ProtocolVersion: protocol.Version,
			CommandID:       frame.CommandID,
			RunnerID:        frame.RunnerID,
			TenantID:        frame.TenantID,
			OwnerActorID:    frame.OwnerActorID,
			ConnectionEpoch: frame.ConnectionEpoch,
			Payload:         payload,
		}); err != nil {
			t.Fatalf("handleAntigravityVaultCommand: %v", err)
		}
	}

	// 1. Explicit executableOverride (locked wrapper) vs different host Orca account: 0 urgent refreshes.
	sendList("cmd-wrapper-1")
	sendList("cmd-wrapper-2")
	if refreshCalls != 0 {
		t.Fatalf("refreshCalls = %d with explicit wrapper override, want 0", refreshCalls)
	}

	// 2. Unlocked state mismatch triggers at most 1 refresh per list and coalesces concurrent/rapid list while in flight.
	d.antigravityState.executableOverride = ""
	sendList("cmd-unlocked-1")
	sendList("cmd-unlocked-2-coalesced")
	if refreshCalls != 1 {
		t.Fatalf("refreshCalls = %d for back-to-back mismatched list calls, want 1 (coalesced)", refreshCalls)
	}

	// 3. Reconciling a PATH-wrapper (runtime stays wrapper@example.test) settles the host target so repeated list calls stop probing.
	d.ReconcileAntigravityDiscoveryBeforeCatalog([]provider.RuntimeDiagnostic{{
		Type:         "antigravity",
		Status:       "ready",
		AccountEmail: "wrapper@example.test",
	}})
	sendList("cmd-path-wrapper-steady")
	if refreshCalls != 1 {
		t.Fatalf("refreshCalls = %d after settling same host target, want 1", refreshCalls)
	}

	// 4. When host Orca genuinely switches to charlie@example.test, a fresh single refresh fires.
	currentPayload = orcaCharlie
	sendList("cmd-host-switched")
	if refreshCalls != 2 {
		t.Fatalf("refreshCalls = %d after host switched to charlie, want 2", refreshCalls)
	}
}

func TestAntigravityVaultUsesDiscoveredLogin(t *testing.T) {
	path := filepath.Join(t.TempDir(), "agy")
	if err := os.WriteFile(path, []byte("#!/bin/sh\nexit 1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	snap := provider.AntigravityStatusSnapshot{CurrentAccount: provider.AntigravityCurrentAccountInfo{Present: true, Email: "other@example.com"}}
	file := provider.RuntimeDiagnostic{Type: "antigravity", Status: "ready", Version: "1", ExecutablePath: path,
		AccountKeyHash: "same-account", AntigravityLoginSource: localworkspace.AntigravityStorageFileStore}
	keychain := file
	keychain.ExecutableOverride = "agy-forward"
	keychain.AntigravityLoginSource = localworkspace.AntigravityStorageKeychain
	tracker := provider.NewQuotaCooldownTracker(time.Now)
	d := &Daemon{executor: provider.Executor{QuotaCooldown: tracker}, antigravityRefresh: func() {}}
	d.ReconcileAntigravityDiscoveryBeforeCatalog([]provider.RuntimeDiagnostic{file})
	payload, err := json.Marshal([]provider.RuntimeDiagnostic{file})
	if err != nil {
		t.Fatal(err)
	}
	if err := d.UpdateRuntimeInventoryWithAntigravityIdentity(t.Context(), []string{"antigravity"}, payload, nil, file.AccountKeyHash); err != nil {
		t.Fatal(err)
	}
	if d.maybeRequestAntigravityRefreshFromSnapshot(snap) {
		t.Error("a PATH file wrapper requested a host refresh")
	}
	before := tracker.Generation("antigravity")
	d.ReconcileAntigravityDiscoveryBeforeCatalog([]provider.RuntimeDiagnostic{keychain})
	if tracker.Generation("antigravity") != before+1 {
		t.Error("same-account store switch failed to invalidate the previous resident")
	}
	if !d.maybeRequestAntigravityRefreshFromSnapshot(snap) {
		t.Error("explicit Keychain forwarder suppressed a host account refresh")
	}
}

func TestReconcileAntigravityDiscoverySkipsInconclusiveEmptyIdentity(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 16, 15, 0, 0, 0, time.UTC)
	tracker := provider.NewQuotaCooldownTracker(func() time.Time { return now })
	tracker.Record("antigravity:auth:abc:acct:def:bucket:gemini", provider.QuotaLimitEvent{
		Runtime:      "antigravity",
		ModelBucket:  provider.AntigravityQuotaBucketGemini,
		AccountEmail: "alice@example.test",
		ResetsAt:     now.Add(time.Hour),
	})
	d := &Daemon{
		executor: provider.Executor{QuotaCooldown: tracker},
		antigravityState: antigravityIdentityState{
			present:        true,
			status:         "ready",
			version:        "1.5.26",
			accountEmail:   "alice@example.test",
			accountKeyHash: "hash-alice",
		},
		antigravityAccountKeyHash: "hash-alice",
	}

	// An inconclusive discovery carrying empty email/hash MUST NOT clear state
	// or invalidate existing cooldowns.
	d.ReconcileAntigravityDiscoveryBeforeCatalog([]provider.RuntimeDiagnostic{{
		Type:                        "antigravity",
		Status:                      "ready",
		Version:                     "1.5.26",
		AccountEmail:                "",
		AccountKeyHash:              "",
		AccountIdentityInconclusive: true,
	}})

	if d.antigravityState.accountEmail != "alice@example.test" || d.antigravityAccountKeyHash != "hash-alice" {
		t.Fatalf("inconclusive discovery wiped Daemon identity: state=%+v hash=%q", d.antigravityState, d.antigravityAccountKeyHash)
	}
	if _, active := tracker.Active("antigravity:auth:abc:acct:def:bucket:gemini"); !active {
		t.Fatal("inconclusive discovery wiped active Antigravity quota cooldown")
	}
}

func TestAntigravityVaultMatchedFileSourceDoesNotFallbackToOrcaSnapshotAndSettlesByGeneration(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 16, 15, 0, 0, 0, time.UTC)
	home := t.TempDir()
	env := map[string]string{
		"HOME":                             home,
		"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1",
	}
	appData := localworkspace.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(appData, 0o700); err != nil {
		t.Fatal(err)
	}
	fileA := []byte(`{"access_token":"tok-a","refresh_token":"ref-a","email":"alice@example.test","sub":"sub-a"}`)
	if err := os.WriteFile(filepath.Join(appData, "antigravity-oauth-token"), fileA, 0o600); err != nil {
		t.Fatal(err)
	}
	idA, ok := localworkspace.ParseAntigravityPublicIdentity(fileA)
	if !ok {
		t.Fatal("parse fileA failed")
	}

	orcaBob := []byte(`{
		"ok": true,
		"result": {
			"antigravity": {
				"accounts": [
					{"id": "acct-b", "email": "bob@example.test", "subject": "sub-bob", "authMethod": "consumer"}
				],
				"activeAccountId": "acct-b",
				"selectedAccountId": "acct-b",
				"currentAccount": {"email": "bob@example.test", "subject": "sub-bob", "authMethod": "consumer"}
			}
		}
	}`)
	inspector := provider.NewAntigravityAccountInspector(provider.AntigravityAccountInspectorOptions{
		GOOS:        func() string { return "linux" },
		ResolveOrca: func(string, map[string]string) string { return "/usr/local/bin/orca-ide" },
		RunOrcaList: func(context.Context, string, map[string]string) ([]byte, error) { return orcaBob, nil },
		ProbeNative: func(map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool) {
			return localworkspace.AntigravityStorageFileStore, "", true
		},
	})

	refreshCalls := 0
	d := &Daemon{
		computerID:           "comp-1",
		protocolVersion:      protocol.Version,
		owners:               []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		antigravityInspector: inspector,
		antigravityEnv:       func() map[string]string { return env },
		antigravityState: antigravityIdentityState{
			present:        true,
			status:         "ready",
			accountEmail:   "alice@example.test",
			accountKeyHash: idA.AccountKeyHash,
		},
		antigravityAccountKeyHash: idA.AccountKeyHash,
		antigravityRefresh:        func() { refreshCalls++ },
		now:                       func() time.Time { return now },
	}

	sendList := func(cmdID string) {
		t.Helper()
		frame := wire.CapabilityAntigravityVault{
			ProtocolVersion: protocol.Version,
			CommandID:       cmdID,
			RunnerID:        "comp-1",
			TenantID:        "tenant-1",
			OwnerActorID:    "owner-1",
			ConnectionEpoch: 1,
			ExpiresAt:       now.Add(30 * time.Second).Format(time.RFC3339Nano),
			Type:            wire.TypeExecute,
			Kind:            wire.KindAntigravityVault,
			Action:          "list",
		}
		payload, err := json.Marshal(frame)
		if err != nil {
			t.Fatal(err)
		}
		if err := d.handleAntigravityVaultCommand(context.Background(), &lockedTestStream{}, protocol.Command{
			Type:            protocol.CommandCapabilityAntigravityVault,
			ProtocolVersion: protocol.Version,
			CommandID:       frame.CommandID,
			RunnerID:        frame.RunnerID,
			TenantID:        frame.TenantID,
			OwnerActorID:    frame.OwnerActorID,
			ConnectionEpoch: frame.ConnectionEpoch,
			Payload:         payload,
		}); err != nil {
			t.Fatalf("handleAntigravityVaultCommand: %v", err)
		}
	}

	// 1. Authoritative host file A already matches Daemon state: MUST NOT fall
	// back to Orca snapshot B or fire an urgent refresh.
	sendList("cmd-matched-file-a")
	if refreshCalls != 0 {
		t.Fatalf("refreshCalls = %d when host file A already matched, want 0", refreshCalls)
	}

	// 2. When host file is absent (unknown pre-inspect) and Orca snapshot reports B,
	// an urgent refresh fires with monotonic seq=1. Settling seq=1 on an unchanged
	// monitor publish prevents post-TTL probe storms, and an older seq cannot settle
	// a newer in-flight seq=2.
	if err := os.Remove(filepath.Join(appData, "antigravity-oauth-token")); err != nil {
		t.Fatal(err)
	}
	sendList("cmd-unknown-triggers-seq1")
	if refreshCalls != 1 {
		t.Fatalf("refreshCalls = %d, want 1", refreshCalls)
	}
	seq1 := d.AntigravityUrgentRefreshSeq()
	if seq1 != 1 {
		t.Fatalf("AntigravityUrgentRefreshSeq() = %d, want 1", seq1)
	}
	d.SettleAntigravityUrgentRefresh(seq1, true)
	if got := d.AntigravityUrgentRefreshSeq(); got != 0 {
		t.Fatalf("AntigravityUrgentRefreshSeq() after settle = %d, want 0", got)
	}
	// Advance past the 15s coalesce TTL: settled target sub-bob MUST NOT re-trigger.
	now = now.Add(30 * time.Second)
	sendList("cmd-after-ttl-settled")
	if refreshCalls != 1 {
		t.Fatalf("refreshCalls = %d after TTL expiry on settled target, want 1 (no storm)", refreshCalls)
	}

	// Queue a newer urgent refresh seq=2 directly and verify stale seq=1 cannot settle it.
	if !d.requestAntigravityRefreshCoalesced("sub:sub-charlie") {
		t.Fatal("expected requestAntigravityRefreshCoalesced for seq2 to trigger")
	}
	seq2 := d.AntigravityUrgentRefreshSeq()
	if seq2 != 2 {
		t.Fatalf("seq2 = %d, want 2", seq2)
	}
	// A probe which captured seq1 publishes after seq2 was requested.
	d.ReconcileAntigravityDiscoveryBeforeCatalog([]provider.RuntimeDiagnostic{{Type: "antigravity", Status: "ready", AccountKeyHash: "b"}})
	d.SettleAntigravityUrgentRefresh(seq1, true)
	if got := d.AntigravityUrgentRefreshSeq(); got != seq2 {
		t.Fatalf("stale seq1 settled newer seq2: got %d, want %d", got, seq2)
	}
	d.SettleAntigravityUrgentRefresh(seq2, true)
	if got := d.AntigravityUrgentRefreshSeq(); got != 0 {
		t.Fatalf("seq2 remained unsettled: %d", got)
	}
}

func TestAntigravityVaultPropagatesContextToHostIdentityCheck(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell timeout test requires POSIX sh")
	}
	dir := t.TempDir()
	slowOrca := filepath.Join(dir, "orca")
	if err := os.WriteFile(slowOrca, []byte("#!/bin/sh\nsleep 10\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{
		"HOME":             dir,
		"PATH":             os.Getenv("PATH"),
		"ORCA_CLI_COMMAND": slowOrca,
	}
	// Pre-canceled parent context must short-circuit RefreshAndReadAntigravityHostActiveIdentity
	// without spawning or waiting on the slow Orca subprocess.
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	started := time.Now()
	d := &Daemon{
		antigravityRefresh: func() {},
		antigravityState: antigravityIdentityState{
			present: true,
			status:  "ready",
		},
	}
	outcome := d.maybeRequestAntigravityRefreshBeforeInspect(canceledCtx, env)
	if outcome != antigravityPreInspectUnknown {
		t.Fatalf("outcome with canceled ctx = %v, want antigravityPreInspectUnknown", outcome)
	}
	if elapsed := time.Since(started); elapsed > 500*time.Millisecond {
		t.Fatalf("maybeRequestAntigravityRefreshBeforeInspect ignored canceled ctx (took %v)", elapsed)
	}
}

type credentialScopedInvoker struct {
	*fakeModelInvoker
	closed string
}

func (i *credentialScopedInvoker) CloseAntigravitySessionsForCredential(previous string) {
	i.closed = previous
}
func (i *credentialScopedInvoker) CloseAntigravitySessions() { i.closed = "all" }

func TestAntigravityCredentialSwitchRetiresOnlyPreviousFingerprint(t *testing.T) {
	t.Parallel()
	invoker := &credentialScopedInvoker{fakeModelInvoker: newFakeModelInvoker()}
	d := &Daemon{modelInvoker: invoker, providerPrepares: map[string]*providerPrepare{}, sessionCompacts: map[string]*sessionCompact{}}
	for _, fp := range []string{"a", "b"} {
		d.providerPrepares[fp] = &providerPrepare{runtimeType: "antigravity", credential: fp, cancel: func() {}}
		done := make(chan struct{})
		d.sessionCompacts[fp] = &sessionCompact{runtimeType: "antigravity", credential: fp, cancel: func() { close(done) }, done: done}
	}
	d.InvalidateAntigravityResidentsForCredentialSwitch("credentials_changed", "a", "b")
	if invoker.closed != "a" || !d.providerPrepares["a"].canceled || d.providerPrepares["b"].canceled {
		t.Fatal("unscoped session or prepare cancellation")
	}
	select {
	case <-d.sessionCompacts["a"].done:
	default:
		t.Fatal("A compaction not canceled")
	}
	select {
	case <-d.sessionCompacts["b"].done:
		t.Fatal("B compaction canceled")
	default:
	}
}

func TestAntigravityVaultWireDoesNotConfirmInconclusiveNativeEmail(t *testing.T) {
	t.Parallel()
	snapshot := wireAntigravityStatusSnapshot(provider.AntigravityStatusSnapshot{
		Source: provider.AntigravityAccountSourceNativeSingle, OrcaInstalled: true, IdentityInconclusive: true, StorageMode: localworkspace.AntigravityStorageFileStore,
		CurrentAccount: provider.AntigravityCurrentAccountInfo{Present: true, Email: "a@example.com"},
	})
	if snapshot.CurrentAccount.Present || snapshot.CurrentAccount.Email != "" || !snapshot.OrcaInstalled {
		t.Fatal("unverified native identity escaped onto the wire")
	}
}

func TestAntigravityStoreAcrossTransientFailure(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name                      string
		switchStore, inconclusive bool
		want                      uint64
	}{
		{"same", false, false, 0}, {"switch", true, false, 1}, {"switch-with-unknown-account", true, true, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			q := provider.NewQuotaCooldownTracker(time.Now)
			d := &Daemon{executor: provider.Executor{QuotaCooldown: q}}
			ready := provider.RuntimeDiagnostic{Type: "antigravity", Status: "ready", Version: "1", AccountKeyHash: "same", AntigravityLoginSource: localworkspace.AntigravityStorageFileStore}
			send := func(diag provider.RuntimeDiagnostic) {
				d.ReconcileAntigravityDiscoveryBeforeCatalog([]provider.RuntimeDiagnostic{diag})
			}
			send(ready)
			before := q.Generation("antigravity")
			failure := provider.RuntimeDiagnostic{Type: "antigravity", Status: "error", Version: ready.Version}
			send(failure)
			send(failure)
			if q.Generation("antigravity") != before {
				t.Fatal("transient errors retired a healthy resident")
			}
			if tc.switchStore {
				ready.AntigravityLoginSource = localworkspace.AntigravityStorageKeychain
			}
			if tc.inconclusive {
				ready.AccountIdentityInconclusive, ready.AccountObservationCached = true, true
				ready.AccountKeyHash = ""
			}
			send(ready)
			send(ready)
			if got := q.Generation("antigravity") - before; got != tc.want {
				t.Fatalf("resident invalidations = %d, want %d", got, tc.want)
			}
		})
	}
}

func TestAntigravityStoreRecovery(t *testing.T) {
	t.Parallel()
	for _, status := range []string{"ready", "authentication_required"} {
		t.Run(status, func(t *testing.T) {
			calls := 0
			d := &Daemon{now: time.Now, antigravityRefresh: func() { calls++ }}
			diag := provider.RuntimeDiagnostic{Type: "antigravity", Status: "ready", Version: "1", ExecutableOverride: "~/.local/bin/forwarder", AntigravityLoginSource: localworkspace.AntigravityStorageKeychain, AccountIdentityInconclusive: true, AccountObservationCached: true}
			d.antigravityState = normalizeAntigravityIdentityState(true, status, "1", "", "", diag.ExecutableOverride)
			d.ReconcileAntigravityDiscoveryBeforeCatalog([]provider.RuntimeDiagnostic{diag})
			if d.antigravityState.login.source != diag.AntigravityLoginSource || d.antigravityState.usesFileWrapper() {
				t.Error("lost confirmed store")
			}
			snapshot := provider.AntigravityStatusSnapshot{CurrentAccount: provider.AntigravityCurrentAccountInfo{Present: true, Email: "recovered@example.com", Subject: "recovered"}}
			first := d.maybeRequestAntigravityRefreshFromSnapshot(snapshot)
			coalesced := d.maybeRequestAntigravityRefreshFromSnapshot(snapshot)
			if !first || !coalesced || calls != 1 {
				t.Errorf("refresh requests=%d, want 1", calls)
			}
		})
	}
}

func TestAntigravityFileRoutingChange(t *testing.T) {
	invoker := &credentialScopedInvoker{fakeModelInvoker: newFakeModelInvoker()}
	d := &Daemon{modelInvoker: invoker, executor: provider.Executor{QuotaCooldown: provider.NewQuotaCooldownTracker(time.Now)}}
	script := filepath.Join(t.TempDir(), "agy")
	if err := os.WriteFile(script, []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	ready := provider.RuntimeDiagnostic{
		Type: "antigravity", ExecutablePath: script, Status: "ready", Version: "1",
		AccountKeyHash: "file", AccountIdentityKnown: true, AntigravityLoginSource: localworkspace.AntigravityStorageFileStore,
		AntigravityFileLogin: localworkspace.AntigravityFileLogin{Wrapper: true, FollowsHost: true, AccountKeyHash: "file"}}
	send := func() { d.ReconcileAntigravityDiscoveryBeforeCatalog([]provider.RuntimeDiagnostic{ready}) }
	send()
	d.NotifyAntigravityCredentialSwitch("previous", "current")
	if invoker.closed != "previous" {
		t.Fatal("credential switch closed the wrong sessions")
	}
	generation := d.executor.QuotaCooldown.Generation("antigravity")
	ready.AntigravityFileLogin.FollowsHost = false
	send()
	if d.executor.QuotaCooldown.Generation("antigravity") != generation {
		t.Error("same credential invalidated twice")
	}
	if invoker.closed != "all" {
		t.Error("changed file routing retained a background session on the new credential")
	}
	invoker.closed = ""
	send()
	if invoker.closed != "" {
		t.Error("unchanged file routing retired the replacement")
	}
}
