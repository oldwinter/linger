package companion_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companionclient"
)

type e2eRealAgentPackageBridge struct {
	mu      sync.Mutex
	agents  map[string]agentpackage.ExportSource
	myRules *agentpackage.WorkspaceMyRules
}

func newE2ERealAgentPackageBridge() *e2eRealAgentPackageBridge {
	return &e2eRealAgentPackageBridge{
		agents: map[string]agentpackage.ExportSource{},
	}
}

func (b *e2eRealAgentPackageBridge) setAgent(slug string, src agentpackage.ExportSource) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.agents[slug] = src
}

func (b *e2eRealAgentPackageBridge) getAgent(slug string) (agentpackage.ExportSource, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	src, ok := b.agents[slug]
	return src, ok
}

func (b *e2eRealAgentPackageBridge) ExportBundleForSponsor(_ context.Context, _, _ string, _ agentpackage.BundleExportOptions) (agentpackage.ExportResult, error) {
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
		ExportedAt: time.Now().UTC(),
		Agents:     agents,
		MyRules:    b.myRules,
	})
}

func (b *e2eRealAgentPackageBridge) ImportForSponsor(_ context.Context, _, _ string, archiveBytes []byte, opts agentpackage.ImportOptions) (agentpackage.ImportOutcome, error) {
	parsed, err := agentpackage.ParseAndValidateUpload(archiveBytes, "", agentpackage.DefaultLimits())
	if err != nil {
		return agentpackage.ImportOutcome{}, err
	}
	if parsed.Blocked {
		return agentpackage.ImportOutcome{}, fmt.Errorf("unexpected secret block: %+v", parsed.Findings)
	}
	if parsed.Bundle == nil {
		return agentpackage.ImportOutcome{}, fmt.Errorf("expected v2.0 bundle, got kind=%q", parsed.PackageKind)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	incomingSlugs := make(map[string]bool, len(parsed.Bundle.Agents))
	for _, pkg := range parsed.Bundle.Agents {
		incomingSlugs[pkg.Slug] = true
		b.agents[pkg.Slug] = agentpackage.ExportSource{
			Name:           pkg.Manifest.Agent.Name,
			Description:    pkg.Manifest.Agent.Description,
			AgentType:      pkg.Manifest.Agent.AgentType,
			SoulMarkdown:   pkg.SoulMarkdown,
			IncludeMemory:  pkg.Manifest.Includes.Memory,
			MemoryMarkdown: pkg.MemoryMarkdown,
		}
	}
	// Mirror production agentpackage.Service.ImportForSponsor: only prune absent
	// General Agents when opts.PruneAbsentGeneralAgents is set (never prune anotherme).
	if opts.PruneAbsentGeneralAgents {
		for slug, existing := range b.agents {
			if existing.AgentType == "anotherme" || incomingSlugs[slug] {
				continue
			}
			delete(b.agents, slug)
		}
	}
	b.myRules = parsed.Bundle.MyRules
	return agentpackage.ImportOutcome{PackageKind: parsed.PackageKind}, nil
}

// TestE2E_7_CrossDeviceAutoDiscoverVaultWithoutVaultIDAndRealAgentBundleDeltaSync
// verifies #1095 and #1073 end-to-end against a real companion-cloud process:
//   - Device A generates its 24-word recovery phrase offline (ModeLocalOnly),
//     locks & unlocks offline verifying real wrappedMaster unwrap (#1095), then
//     authenticates to companion-cloud which backfills its vault header.
//   - Device A syncs a real AgentPackageSyncAdapter v2.0 bundle.
//   - Device B logs in WITHOUT passing VaultID: wrong mnemonic is rejected with
//     ErrVerifyTagMismatch, and right mnemonic auto-discovers Device A's vault
//     via GET /v1/sync/vaults (#1073 BP1).
//   - Device A edits ONLY agents/coder/MEMORY.md and Device B pulls the single-file
//     delta through real AgentPackageSyncAdapter + agentpackage.ParseAndValidateUpload
//     without triggering ErrUnsafeArchivePath (#1073 BP2).
//   - Both devices run StartAutoSync in the background and automatically converge
//     subsequent edits without manual Sync() calls (#1073 BP4).
func TestE2E_7_CrossDeviceAutoDiscoverVaultWithoutVaultIDAndRealAgentBundleDeltaSync(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	cloudProc := startCompanionCloud(t, companionCloudOptions{Mode: "self-hosted"})
	kid, pubB64 := cloudProc.fetchEntitlementKeys(t)

	bridgeA := newE2ERealAgentPackageBridge()
	bridgeA.setAgent("coder", agentpackage.ExportSource{
		Name:           "Coder",
		Description:    "Local-first Go engineer",
		AgentType:      "general",
		SoulMarkdown:   "# Coder Soul\nZero plaintext leaks.\n",
		IncludeMemory:  true,
		MemoryMarkdown: "# Coder Memory v1\nInitial knowledge.\n",
	})
	bridgeA.myRules = &agentpackage.WorkspaceMyRules{
		Rules: json.RawMessage(`[{"id":"r1","text":"Prefer local models first"}]`),
	}
	repoA := companionclient.NewMemoryRepository()
	svcA := companionclient.NewService(repoA, newTestSecretBox(t, 0x71), companionclient.Options{
		DefaultDeviceName:            "MacBook-A",
		Adapters:                     []companionclient.SyncSourceAdapter{companionclient.NewAgentPackageSyncAdapter(bridgeA)},
		AutoSyncInterval:             40 * time.Millisecond,
		AllowPrivateEndpointsForTest: true,
	})

	// 1. Offline-first generate -> lock -> unlock round-trip (#1095) BEFORE cloud login.
	recovA, err := svcA.SetupRecoveryPhrase(ctx, "ten_e2e7", "acct_a", companionclient.RecoveryPhraseInput{Action: "generate"})
	if err != nil || !recovA.Unlocked || recovA.VaultID == "" {
		t.Fatalf("Device A offline generate = (%+v, %v)", recovA, err)
	}
	stA, _, _ := repoA.GetClientState(ctx, "ten_e2e7", "acct_a")
	stA.MasterKeySealed = nil
	_, _ = repoA.UpsertClientState(ctx, stA)
	unlockedLocalA, err := svcA.SetupRecoveryPhrase(ctx, "ten_e2e7", "acct_a", companionclient.RecoveryPhraseInput{
		Action:   "unlock",
		Mnemonic: recovA.Mnemonic,
	})
	if err != nil || !unlockedLocalA.Unlocked || unlockedLocalA.VerifyTag != recovA.VerifyTag {
		t.Fatalf("Device A offline unlock = (%+v, %v)", unlockedLocalA, err)
	}

	// 2. Device A connects to real companion-cloud (auto-backfills local vault header) and syncs v1 Agent bundle.
	if _, err := svcA.UpdateConfig(ctx, "ten_e2e7", "acct_a", companionclient.UpdateConfigInput{
		EndpointURL:                strPtr(cloudProc.baseURL),
		Mode:                       strPtr(companionclient.ModeSelfHosted),
		SyncEnabled:                boolPtr(true),
		CustomEntitlementPublicKey: strPtr(kid + ":" + pubB64),
	}); err != nil {
		t.Fatalf("Device A UpdateConfig: %v", err)
	}
	if _, err := svcA.Authenticate(ctx, "ten_e2e7", "acct_a", companionclient.AuthInput{
		Action:   "register",
		Email:    "multidevice-1073@example.com",
		Password: "shared-password-1073",
	}); err != nil {
		t.Fatalf("Device A register: %v", err)
	}
	if _, err := svcA.Sync(ctx, "ten_e2e7", "acct_a"); err != nil {
		t.Fatalf("Device A v1 Agent bundle Sync: %v", err)
	}

	// 3. Device B starts empty, logs in, and unlocks WITHOUT providing VaultID!
	bridgeB := newE2ERealAgentPackageBridge()
	svcB := companionclient.NewService(companionclient.NewMemoryRepository(), newTestSecretBox(t, 0x72), companionclient.Options{
		DefaultDeviceName:            "MacBook-B",
		Adapters:                     []companionclient.SyncSourceAdapter{companionclient.NewAgentPackageSyncAdapter(bridgeB)},
		AutoSyncInterval:             40 * time.Millisecond,
		AllowPrivateEndpointsForTest: true,
	})
	if _, err := svcB.UpdateConfig(ctx, "ten_e2e7", "acct_b", companionclient.UpdateConfigInput{
		EndpointURL:                strPtr(cloudProc.baseURL),
		Mode:                       strPtr(companionclient.ModeSelfHosted),
		SyncEnabled:                boolPtr(true),
		CustomEntitlementPublicKey: strPtr(kid + ":" + pubB64),
	}); err != nil {
		t.Fatalf("Device B UpdateConfig: %v", err)
	}
	if _, err := svcB.Authenticate(ctx, "ten_e2e7", "acct_b", companionclient.AuthInput{
		Action:   "login",
		Email:    "multidevice-1073@example.com",
		Password: "shared-password-1073",
	}); err != nil {
		t.Fatalf("Device B login: %v", err)
	}

	// Wrong 24-word mnemonic without VaultID must fail closed with ErrVerifyTagMismatch.
	wrongMnemonic := "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art"
	if wrongMnemonic == recovA.Mnemonic {
		wrongMnemonic = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote"
	}
	if res, err := svcB.SetupRecoveryPhrase(ctx, "ten_e2e7", "acct_b", companionclient.RecoveryPhraseInput{
		Action:   "unlock",
		Mnemonic: wrongMnemonic,
	}); !errors.Is(err, companionclient.ErrVerifyTagMismatch) || res.Unlocked {
		t.Fatalf("Device B wrong mnemonic without VaultID = (%+v, %v), want ErrVerifyTagMismatch", res, err)
	}

	// Correct mnemonic WITHOUT VaultID auto-discovers Device A's vault via GET /v1/sync/vaults.
	unlockedB, err := svcB.SetupRecoveryPhrase(ctx, "ten_e2e7", "acct_b", companionclient.RecoveryPhraseInput{
		Action:   "unlock",
		Mnemonic: recovA.Mnemonic,
	})
	if err != nil || !unlockedB.Unlocked || unlockedB.VaultID != recovA.VaultID || unlockedB.VerifyTag != recovA.VerifyTag {
		t.Fatalf("Device B auto-discover unlock = (%+v, %v), want vault=%s tag=%s", unlockedB, err, recovA.VaultID, recovA.VerifyTag)
	}

	// Device B pulls full v1 Agent v2.0 bundle cleanly.
	if _, err := svcB.Sync(ctx, "ten_e2e7", "acct_b"); err != nil {
		t.Fatalf("Device B v1 Agent bundle pull: %v", err)
	}
	coderB, ok := bridgeB.getAgent("coder")
	if !ok || strings.TrimSpace(coderB.MemoryMarkdown) != "# Coder Memory v1\nInitial knowledge." {
		t.Fatalf("Device B coder after v1 pull = %+v (ok=%v)", coderB, ok)
	}

	// 4. Device A edits ONLY MEMORY.md -> Device B pulls incremental single-file delta via real AgentPackageSyncAdapter!
	bridgeA.setAgent("coder", agentpackage.ExportSource{
		Name:           "Coder",
		Description:    "Local-first Go engineer",
		AgentType:      "general",
		SoulMarkdown:   "# Coder Soul\nZero plaintext leaks.\n",
		IncludeMemory:  true,
		MemoryMarkdown: "# Coder Memory v2\nIncremental delta synced cleanly.\n",
	})
	deltaPush, err := svcA.Sync(ctx, "ten_e2e7", "acct_a")
	if err != nil {
		t.Fatalf("Device A v2 delta Sync: %v", err)
	}
	if deltaPush.UploadedBlobs != 1 {
		t.Fatalf("Device A v2 delta UploadedBlobs = %d, want 1 (unchanged bundle.json/manifest.json/SOUL.md deduped)", deltaPush.UploadedBlobs)
	}
	if _, err := svcB.Sync(ctx, "ten_e2e7", "acct_b"); err != nil {
		t.Fatalf("Device B v2 incremental delta Sync failed (#1073 BP2): %v", err)
	}
	coderB, ok = bridgeB.getAgent("coder")
	if !ok || strings.TrimSpace(coderB.MemoryMarkdown) != "# Coder Memory v2\nIncremental delta synced cleanly." {
		t.Fatalf("Device B coder after incremental delta = %+v (ok=%v)", coderB, ok)
	}

	// 5. Real background StartAutoSync converges Device B -> Device A automatically (#1073 BP4).
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		svcA.StartAutoSync(ctx, 40*time.Millisecond)
	}()
	go func() {
		defer wg.Done()
		svcB.StartAutoSync(ctx, 40*time.Millisecond)
	}()
	defer func() {
		cancel()
		wg.Wait()
	}()

	bridgeB.setAgent("coder", agentpackage.ExportSource{
		Name:           "Coder",
		Description:    "Local-first Go engineer",
		AgentType:      "general",
		SoulMarkdown:   "# Coder Soul\nZero plaintext leaks.\n",
		IncludeMemory:  true,
		MemoryMarkdown: "# Coder Memory v3\nAuto-synced without manual Sync().\n",
	})
	waitUntil(t, 5*time.Second, "Device A auto-sync converges to Memory v3", func() bool {
		coderA, exists := bridgeA.getAgent("coder")
		return exists && strings.TrimSpace(coderA.MemoryMarkdown) == "# Coder Memory v3\nAuto-synced without manual Sync()."
	})
}
