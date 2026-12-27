package companionclient

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companioncrypto"
)

type failOnNetworkTransport struct {
	attempts atomic.Int64
}

func (f *failOnNetworkTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	f.attempts.Add(1)
	return nil, fmt.Errorf("unexpected outbound request to %s", req.URL.String())
}

// TestOfflineRecoveryPhraseGenerateLockUnlockRoundTrip verifies #1095:
// SetupRecoveryPhrase("generate") in ModeLocalOnly and AirGapped persists
// wrappedMaster locally, and SetupRecoveryPhrase("unlock") unwraps the exact
// original random master key (never substituting wrappingKey), rejects wrong
// mnemonics with ErrVerifyTagMismatch, and decrypts pre-lock XChaCha20 blobs.
func TestOfflineRecoveryPhraseGenerateLockUnlockRoundTrip(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	cases := []struct {
		name      string
		airGapped bool
	}{
		{name: "local_only_offline", airGapped: false},
		{name: "air_gapped_offline", airGapped: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			noNet := &failOnNetworkTransport{}
			repo := NewMemoryRepository()
			box := testBox(t)
			svc := NewService(repo, box, Options{
				HTTPTransport:            noNet,
				EnvAirGapped:             tc.airGapped,
				DeriveWrappingKeyForTest: fastTestDeriveWrappingKey,
			})

			generated, err := svc.SetupRecoveryPhrase(ctx, "ten_off", "acct_off", RecoveryPhraseInput{
				Action: "generate",
			})
			if err != nil {
				t.Fatalf("offline generate failed: %v", err)
			}
			if !generated.Unlocked || generated.Mnemonic == "" || generated.VerifyTag == "" {
				t.Fatalf("unexpected generate output: %+v", generated)
			}

			stateBeforeLock, found, err := repo.GetClientState(ctx, "ten_off", "acct_off")
			if err != nil || !found {
				t.Fatalf("GetClientState after generate: found=%v err=%v", found, err)
			}
			if len(stateBeforeLock.RecoverySalt) != companioncrypto.SaltBytes {
				t.Fatalf("RecoverySalt len = %d, want %d", len(stateBeforeLock.RecoverySalt), companioncrypto.SaltBytes)
			}
			if len(stateBeforeLock.RecoveryWrappedMasterKey) == 0 {
				t.Fatal("RecoveryWrappedMasterKey was not persisted locally on offline generate")
			}
			if stateBeforeLock.RecoveryVerifyTag != generated.VerifyTag {
				t.Fatalf("RecoveryVerifyTag = %q, want %q", stateBeforeLock.RecoveryVerifyTag, generated.VerifyTag)
			}

			keysBefore, err := svc.openKeySet(stateBeforeLock)
			if err != nil {
				t.Fatalf("openKeySet before lock: %v", err)
			}
			defer keysBefore.Zeroize()

			const secretPlaintext = "OFFLINE_VAULT_ROUNDTRIP_PAYLOAD_1095"
			aad := blobAAD(stateBeforeLock.VaultID, "blob_roundtrip_1095")
			sealedBlob, err := companioncrypto.SealXChaCha(keysBefore.BlobEnc, []byte(secretPlaintext), aad)
			if err != nil {
				t.Fatalf("SealXChaCha before lock: %v", err)
			}

			// Lock the local vault (drop MasterKeySealed while keeping local recovery envelope).
			stateBeforeLock.MasterKeySealed = nil
			if _, err := repo.UpsertClientState(ctx, stateBeforeLock); err != nil {
				t.Fatalf("lock local vault: %v", err)
			}

			// Wrong mnemonic must fail closed with ErrVerifyTagMismatch (never unlock).
			wrongMnemonic := "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art"
			if wrongMnemonic == generated.Mnemonic {
				wrongMnemonic = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote"
			}
			if res, err := svc.SetupRecoveryPhrase(ctx, "ten_off", "acct_off", RecoveryPhraseInput{
				Action:   "unlock",
				Mnemonic: wrongMnemonic,
			}); !errors.Is(err, ErrVerifyTagMismatch) || res.Unlocked {
				t.Fatalf("wrong mnemonic unlock = (%+v, %v), want ErrVerifyTagMismatch", res, err)
			}

			// Correct mnemonic must unwrap wrappedMaster and restore the exact masterKey.
			unlocked, err := svc.SetupRecoveryPhrase(ctx, "ten_off", "acct_off", RecoveryPhraseInput{
				Action:   "unlock",
				Mnemonic: generated.Mnemonic,
			})
			if err != nil || !unlocked.Unlocked || unlocked.VerifyTag != generated.VerifyTag || unlocked.VaultID != generated.VaultID {
				t.Fatalf("offline unlock = (%+v, %v), want unlocked vault=%s tag=%s", unlocked, err, generated.VaultID, generated.VerifyTag)
			}

			stateAfterUnlock, _, err := repo.GetClientState(ctx, "ten_off", "acct_off")
			if err != nil {
				t.Fatalf("GetClientState after unlock: %v", err)
			}
			keysAfter, err := svc.openKeySet(stateAfterUnlock)
			if err != nil {
				t.Fatalf("openKeySet after unlock: %v", err)
			}
			defer keysAfter.Zeroize()

			// Confirm the restored master key is NOT the raw wrapping key.
			wrapKey, err := fastTestDeriveWrappingKey(generated.Mnemonic, stateAfterUnlock.RecoverySalt)
			if err != nil {
				t.Fatalf("DeriveWrappingKey: %v", err)
			}
			wrapKeys, err := companioncrypto.DeriveKeySet(wrapKey)
			if err != nil {
				t.Fatalf("DeriveKeySet(wrapKey): %v", err)
			}
			defer wrapKeys.Zeroize()
			if bytes.Equal(keysAfter.BlobEnc[:], wrapKeys.BlobEnc[:]) {
				t.Fatal("unlocked key set erroneously derived directly from wrappingKey instead of unwrapped masterKey")
			}

			opened, err := companioncrypto.OpenXChaCha(keysAfter.BlobEnc, sealedBlob, aad)
			if err != nil {
				t.Fatalf("OpenXChaCha after offline unlock failed: %v", err)
			}
			if string(opened) != secretPlaintext {
				t.Fatalf("decrypted payload = %q, want %q", string(opened), secretPlaintext)
			}
			if noNet.attempts.Load() != 0 {
				t.Fatalf("offline generate/unlock made %d outbound requests, want 0", noNet.attempts.Load())
			}
		})
	}
}

// TestUnlockRejectsFreshUninitializedVault verifies #1095 & #1073 BP1:
// Calling unlock with a valid BIP-39 phrase when neither a cloud vault header
// nor a local wrapped master key exists MUST fail with ErrVaultNotFound instead
// of fabricating a key and returning Unlocked: true.
func TestUnlockRejectsFreshUninitializedVault(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	box := testBox(t)

	validPhrase, err := companioncrypto.GenerateMnemonic24()
	if err != nil {
		t.Fatalf("GenerateMnemonic24: %v", err)
	}

	// Case 1: Local-only fresh device with no generated vault.
	localSvc := NewService(NewMemoryRepository(), box, Options{})
	if res, err := localSvc.SetupRecoveryPhrase(ctx, "ten_fresh", "acct_local", RecoveryPhraseInput{
		Action:   "unlock",
		Mnemonic: validPhrase,
	}); !errors.Is(err, ErrVaultNotFound) || res.Unlocked {
		t.Fatalf("fresh local unlock = (%+v, %v), want ErrVaultNotFound", res, err)
	}

	// Case 2: Authenticated self-hosted device against cloud with 0 vaults.
	cloud := newMockCompanionCloud(t)
	onlineSvc := NewService(NewMemoryRepository(), box, Options{AllowPrivateEndpointsForTest: true})
	if _, err := onlineSvc.UpdateConfig(ctx, "ten_fresh", "acct_online", UpdateConfigInput{
		EndpointURL: strPtr(cloud.server.URL),
		Mode:        strPtr(ModeSelfHosted),
	}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	if _, err := onlineSvc.Authenticate(ctx, "ten_fresh", "acct_online", AuthInput{
		Action:   "login",
		Email:    "empty@example.com",
		Password: "password1234",
	}); err != nil {
		t.Fatalf("Authenticate: %v", err)
	}
	if res, err := onlineSvc.SetupRecoveryPhrase(ctx, "ten_fresh", "acct_online", RecoveryPhraseInput{
		Action:   "unlock",
		Mnemonic: validPhrase,
	}); !errors.Is(err, ErrVaultNotFound) || res.Unlocked {
		t.Fatalf("fresh cloud unlock (0 vaults) = (%+v, %v), want ErrVaultNotFound", res, err)
	}
}

// fakeRealAgentPackageBridge runs the real agentpackage.BuildBundleArchive and
// agentpackage.ParseAndValidateUpload so AgentPackageSyncAdapter tests exercise
// exact v2.0 bundle validation rules (catching ErrUnsafeArchivePath regressions).
type fakeRealAgentPackageBridge struct {
	mu           sync.Mutex
	clock        func() time.Time
	agents       map[string]agentpackage.ExportSource
	myRules      *agentpackage.WorkspaceMyRules
	importCalls  int
	lastImported *agentpackage.ParsedBundle
}

func newFakeRealAgentPackageBridge(clock func() time.Time) *fakeRealAgentPackageBridge {
	if clock == nil {
		clock = time.Now
	}
	return &fakeRealAgentPackageBridge{
		clock:  clock,
		agents: map[string]agentpackage.ExportSource{},
	}
}

func (b *fakeRealAgentPackageBridge) setAgent(slug string, src agentpackage.ExportSource) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.agents[slug] = src
}

func (b *fakeRealAgentPackageBridge) getAgent(slug string) (agentpackage.ExportSource, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	src, ok := b.agents[slug]
	return src, ok
}

func (b *fakeRealAgentPackageBridge) ExportBundleForSponsor(_ context.Context, _, _ string, _ agentpackage.BundleExportOptions) (agentpackage.ExportResult, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(b.agents) == 0 && b.myRules == nil {
		return agentpackage.ExportResult{}, fmt.Errorf("%w: bundle must include at least one Agent", agentpackage.ErrInvalidArchive)
	}
	slugs := make([]string, 0, len(b.agents))
	for s := range b.agents {
		slugs = append(slugs, s)
	}
	slices.Sort(slugs)
	agents := make([]agentpackage.ExportSource, 0, len(slugs))
	for _, s := range slugs {
		agents = append(agents, b.agents[s])
	}
	return agentpackage.BuildBundleArchive(agentpackage.BundleExportSource{
		ExportedAt: b.clock().UTC(),
		Agents:     agents,
		MyRules:    b.myRules,
	})
}

func (b *fakeRealAgentPackageBridge) ImportForSponsor(_ context.Context, _, _ string, archiveBytes []byte, _ agentpackage.ImportOptions) (agentpackage.ImportOutcome, error) {
	parsed, err := agentpackage.ParseAndValidateUpload(archiveBytes, "", agentpackage.DefaultLimits())
	if err != nil {
		return agentpackage.ImportOutcome{}, err
	}
	if parsed.Blocked {
		return agentpackage.ImportOutcome{}, fmt.Errorf("unexpected secret scan block: %+v", parsed.Findings)
	}
	if parsed.Bundle == nil {
		return agentpackage.ImportOutcome{}, fmt.Errorf("expected v2.0 bundle archive, got kind=%q", parsed.PackageKind)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.importCalls++
	b.lastImported = parsed.Bundle
	nextAgents := make(map[string]agentpackage.ExportSource, len(parsed.Bundle.Agents))
	for _, pkg := range parsed.Bundle.Agents {
		nextAgents[pkg.Slug] = agentpackage.ExportSource{
			Name:           pkg.Manifest.Agent.Name,
			Description:    pkg.Manifest.Agent.Description,
			AgentType:      pkg.Manifest.Agent.AgentType,
			SoulMarkdown:   pkg.SoulMarkdown,
			IncludeMemory:  pkg.Manifest.Includes.Memory,
			MemoryMarkdown: pkg.MemoryMarkdown,
		}
	}
	b.agents = nextAgents
	b.myRules = parsed.Bundle.MyRules
	return agentpackage.ImportOutcome{PackageKind: parsed.PackageKind}, nil
}

// TestAgentPackageSyncAdapterIncrementalDeltaAndCanonicalExport verifies #1073 BP2:
//   - Collect() strips non-deterministic exported_at timestamps so unchanged
//     exports hash identically across time.
//   - Apply() handles delta-only inputs (e.g. a single modified MEMORY.md without
//     bundle.json) by overlaying onto the local baseline bundle and passing
//     agentpackage.ParseAndValidateUpload cleanly without ErrUnsafeArchivePath.
//   - Deleting an agent manifest prunes orphan agent files and reconciles bundle.json.
func TestAgentPackageSyncAdapterIncrementalDeltaAndCanonicalExport(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	curTime := time.Date(2026, 12, 13, 9, 0, 0, 0, time.UTC)
	bridge := newFakeRealAgentPackageBridge(func() time.Time { return curTime })
	bridge.setAgent("coder", agentpackage.ExportSource{
		Name:           "Coder",
		Description:    "Local coding assistant",
		AgentType:      "general",
		SoulMarkdown:   "# Coder Soul\nWrite clean Go.\n",
		IncludeMemory:  true,
		MemoryMarkdown: "# Coder Memory v1\n",
	})
	bridge.setAgent("helper", agentpackage.ExportSource{
		Name:           "Helper",
		Description:    "Secondary agent",
		AgentType:      "general",
		SoulMarkdown:   "# Helper Soul\n",
		IncludeMemory:  true,
		MemoryMarkdown: "# Helper Memory v1\n",
	})
	bridge.myRules = &agentpackage.WorkspaceMyRules{
		Rules: json.RawMessage(`[{"id":"r1","text":"Always run go test -race"}]`),
	}

	adapter := NewAgentPackageSyncAdapter(bridge)

	// 1. Canonical exported_at keeps digests stable across wall-clock drift.
	firstExport, err := adapter.Collect(ctx, "ten_1", "acct_1")
	if err != nil {
		t.Fatalf("first Collect: %v", err)
	}
	curTime = curTime.Add(5 * time.Hour)
	secondExport, err := adapter.Collect(ctx, "ten_1", "acct_1")
	if err != nil {
		t.Fatalf("second Collect: %v", err)
	}
	if syncFilesDigest(firstExport) != syncFilesDigest(secondExport) {
		t.Fatal("Collect() output changed across wall-clock advance; exported_at was not canonicalized")
	}

	// 2. Apply ONLY a single incremental delta file (NO bundle.json, NO manifest.json!).
	delta := []SyncFile{
		{
			Path:      "agents-bundle/agents/coder/MEMORY.md",
			Content:   []byte("# Coder Memory v2 (incremental delta)\n"),
			UpdatedAt: curTime,
		},
	}
	if err := adapter.Apply(ctx, "ten_1", "acct_1", delta); err != nil {
		t.Fatalf("delta-only Apply failed (regression of #1073 BP2): %v", err)
	}

	coder, ok := bridge.getAgent("coder")
	if !ok || strings.TrimSpace(coder.MemoryMarkdown) != "# Coder Memory v2 (incremental delta)" || strings.TrimSpace(coder.SoulMarkdown) != "# Coder Soul\nWrite clean Go." {
		t.Fatalf("coder agent after delta Apply = %+v (ok=%v)", coder, ok)
	}
	if _, helperExists := bridge.getAgent("helper"); !helperExists {
		t.Fatal("untouched sibling agent helper was dropped by incremental delta Apply")
	}

	// 3. Apply agent deletion delta -> prunes orphan files & updates bundle.json cleanly.
	deleteDelta := []SyncFile{
		{
			Path:      "agents-bundle/agents/helper/manifest.json",
			Deleted:   true,
			UpdatedAt: curTime,
		},
	}
	if err := adapter.Apply(ctx, "ten_1", "acct_1", deleteDelta); err != nil {
		t.Fatalf("agent deletion delta Apply failed: %v", err)
	}
	if _, helperExists := bridge.getAgent("helper"); helperExists {
		t.Fatal("deleted agent helper still exists after deletion delta Apply")
	}
	if _, coderExists := bridge.getAgent("coder"); !coderExists {
		t.Fatal("coder agent disappeared when deleting helper")
	}
}

// TestAutoSyncSchedulerConvergesTwoDevicesWithoutPingPongAndRespectsAirGap
// verifies #1073 BP4: StartAutoSync pushes and pulls automatically across two
// devices, fast-forwards without creating infinite ping-pong commits, and
// immediately respects SyncEnabled=false and AirGapped=true.
func TestAutoSyncSchedulerConvergesTwoDevicesWithoutPingPongAndRespectsAirGap(t *testing.T) {
	t.Parallel()
	const (
		autoSyncInterval       = 40 * time.Millisecond
		syncConvergenceTimeout = 10 * time.Second
	)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	cloud := newMockCompanionCloud(t)
	box := testBox(t)

	adapterA := newMemorySyncAdapter("wiki", SyncFile{
		Path:      "wiki/notes/auto.md",
		Content:   []byte("# Auto Sync v1\n"),
		UpdatedAt: time.Now().UTC(),
	})
	svcA := NewService(NewMemoryRepository(), box, Options{
		Adapters:                     []SyncSourceAdapter{adapterA},
		ExtraEntitlementPubKey:       map[string][]byte{cloud.entitlementKid: cloud.entitlementPub},
		AutoSyncInterval:             autoSyncInterval,
		AllowPrivateEndpointsForTest: true,
		DeriveWrappingKeyForTest:     fastTestDeriveWrappingKey,
	})
	if _, err := svcA.UpdateConfig(ctx, "ten_auto", "acct_a", UpdateConfigInput{
		EndpointURL: strPtr(cloud.server.URL),
		Mode:        strPtr(ModeSelfHosted),
		SyncEnabled: boolPtr(true),
	}); err != nil {
		t.Fatalf("Device A UpdateConfig: %v", err)
	}
	if _, err := svcA.Authenticate(ctx, "ten_auto", "acct_a", AuthInput{
		Action:   "login",
		Email:    "autosync@example.com",
		Password: "password1234",
	}); err != nil {
		t.Fatalf("Device A Authenticate: %v", err)
	}
	recov, err := svcA.SetupRecoveryPhrase(ctx, "ten_auto", "acct_a", RecoveryPhraseInput{Action: "generate"})
	if err != nil {
		t.Fatalf("Device A generate: %v", err)
	}

	adapterB := newMemorySyncAdapter("wiki")
	svcB := NewService(NewMemoryRepository(), box, Options{
		Adapters:                     []SyncSourceAdapter{adapterB},
		ExtraEntitlementPubKey:       map[string][]byte{cloud.entitlementKid: cloud.entitlementPub},
		AutoSyncInterval:             autoSyncInterval,
		AllowPrivateEndpointsForTest: true,
		DeriveWrappingKeyForTest:     fastTestDeriveWrappingKey,
	})
	if _, err := svcB.UpdateConfig(ctx, "ten_auto", "acct_b", UpdateConfigInput{
		EndpointURL: strPtr(cloud.server.URL),
		Mode:        strPtr(ModeSelfHosted),
		SyncEnabled: boolPtr(true),
	}); err != nil {
		t.Fatalf("Device B UpdateConfig: %v", err)
	}
	if _, err := svcB.Authenticate(ctx, "ten_auto", "acct_b", AuthInput{
		Action:   "login",
		Email:    "autosync@example.com",
		Password: "password1234",
	}); err != nil {
		t.Fatalf("Device B Authenticate: %v", err)
	}
	// Device B unlocks WITHOUT passing VaultID (auto-discovery via GET /v1/sync/vaults).
	unlockedB, err := svcB.SetupRecoveryPhrase(ctx, "ten_auto", "acct_b", RecoveryPhraseInput{
		Action:   "unlock",
		Mnemonic: recov.Mnemonic,
	})
	if err != nil || !unlockedB.Unlocked || unlockedB.VaultID != recov.VaultID {
		t.Fatalf("Device B auto-discover unlock = (%+v, %v), want vault=%s", unlockedB, err, recov.VaultID)
	}

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		svcA.StartAutoSync(ctx, autoSyncInterval)
	}()
	go func() {
		defer wg.Done()
		svcB.StartAutoSync(ctx, autoSyncInterval)
	}()
	defer func() {
		cancel()
		wg.Wait()
	}()

	waitForCondition(t, syncConvergenceTimeout, "Device B receives Auto Sync v1", func() bool {
		return adapterB.snapshot()["wiki/notes/auto.md"] == "# Auto Sync v1\n"
	})

	// Wait several ticker intervals and assert commit count stays strictly constant (zero ping-pong).
	time.Sleep(4 * autoSyncInterval)
	cloud.mu.Lock()
	commitsAfterV1 := len(cloud.commits[recov.VaultID])
	cloud.mu.Unlock()
	if commitsAfterV1 != 1 {
		t.Fatalf("expected exactly 1 commit after steady-state auto-sync (fast-forward + no-op skip), got %d", commitsAfterV1)
	}

	// Device B edits file -> Device A converges automatically without manual Sync().
	adapterB.set("wiki/notes/auto.md", []byte("# Auto Sync v2 from B\n"))
	waitForCondition(t, syncConvergenceTimeout, "Device A receives Auto Sync v2", func() bool {
		return adapterA.snapshot()["wiki/notes/auto.md"] == "# Auto Sync v2 from B\n"
	})
	time.Sleep(4 * autoSyncInterval)
	cloud.mu.Lock()
	commitsAfterV2 := len(cloud.commits[recov.VaultID])
	cloud.mu.Unlock()
	if commitsAfterV2 != 2 {
		t.Fatalf("expected exactly 2 commits after v2 convergence, got %d", commitsAfterV2)
	}

	// Disabling SyncEnabled on Device A stops auto-syncing its local edits.
	if _, err := svcA.UpdateConfig(ctx, "ten_auto", "acct_a", UpdateConfigInput{SyncEnabled: boolPtr(false)}); err != nil {
		t.Fatalf("disable SyncEnabled on A: %v", err)
	}
	// Hold Device A's sync lock while writing the local edit so any auto-sync
	// tick that started before SyncEnabled=false took effect has finished first.
	lockA := svcA.syncLockFor("ten_auto", "acct_a")
	lockA.Lock()
	adapterA.set("wiki/notes/auto.md", []byte("# Unsynced Local Edit A\n"))
	lockA.Unlock()
	time.Sleep(4 * autoSyncInterval)
	if got := adapterB.snapshot()["wiki/notes/auto.md"]; got != "# Auto Sync v2 from B\n" {
		t.Fatalf("Device B saw edit while Device A SyncEnabled=false: %q", got)
	}

	// Enabling Air-Gapped on Device B stops RunAutoSyncOnce cleanly.
	if _, err := svcB.UpdateConfig(ctx, "ten_auto", "acct_b", UpdateConfigInput{AirGapped: boolPtr(true)}); err != nil {
		t.Fatalf("enable AirGapped on B: %v", err)
	}
	if n := svcB.RunAutoSyncOnce(ctx); n != 0 {
		t.Fatalf("RunAutoSyncOnce under AirGapped synced %d accounts, want 0", n)
	}
}

func waitForCondition(t *testing.T, timeout time.Duration, desc string, pred func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if pred() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out after %v waiting for %s", timeout, desc)
}
