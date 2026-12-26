package companionclient

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
)

type incrementalAgentBridge struct {
	mu      sync.Mutex
	agents  map[string]agentpackage.ExportSource
	myRules *agentpackage.WorkspaceMyRules
}

func newIncrementalAgentBridge() *incrementalAgentBridge {
	return &incrementalAgentBridge{
		agents: map[string]agentpackage.ExportSource{},
	}
}

func (b *incrementalAgentBridge) setAgent(slug string, src agentpackage.ExportSource) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.agents[slug] = src
}

func (b *incrementalAgentBridge) deleteAgent(slug string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.agents, slug)
}

func (b *incrementalAgentBridge) hasAgent(slug string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	_, ok := b.agents[slug]
	return ok
}

func (b *incrementalAgentBridge) ExportBundleForSponsor(_ context.Context, _, _ string, _ agentpackage.BundleExportOptions) (agentpackage.ExportResult, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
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

func (b *incrementalAgentBridge) ImportForSponsor(_ context.Context, _, _ string, archiveBytes []byte, opts agentpackage.ImportOptions) (agentpackage.ImportOutcome, error) {
	parsed, err := agentpackage.ParseAndValidateUpload(archiveBytes, "", agentpackage.DefaultLimits())
	if err != nil {
		return agentpackage.ImportOutcome{}, err
	}
	if parsed.Bundle == nil {
		return agentpackage.ImportOutcome{}, fmt.Errorf("expected v2.0 bundle, got kind=%q", parsed.PackageKind)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	present := make(map[string]bool, len(parsed.Bundle.Agents))
	for _, pkg := range parsed.Bundle.Agents {
		present[pkg.Slug] = true
		b.agents[pkg.Slug] = agentpackage.ExportSource{
			Name:           pkg.Manifest.Agent.Name,
			Description:    pkg.Manifest.Agent.Description,
			AgentType:      pkg.Manifest.Agent.AgentType,
			SoulMarkdown:   pkg.SoulMarkdown,
			IncludeMemory:  pkg.Manifest.Includes.Memory,
			MemoryMarkdown: pkg.MemoryMarkdown,
		}
	}
	if opts.PruneAbsentGeneralAgents {
		for slug, existing := range b.agents {
			if existing.AgentType == "anotherme" || present[slug] {
				continue
			}
			delete(b.agents, slug)
		}
	}
	b.myRules = parsed.Bundle.MyRules
	return agentpackage.ImportOutcome{PackageKind: parsed.PackageKind}, nil
}

type lowercaseWikiBridge struct {
	mu    sync.Mutex
	pages map[string][]byte
}

func newLowercaseWikiBridge() *lowercaseWikiBridge {
	return &lowercaseWikiBridge{pages: map[string][]byte{}}
}

func (w *lowercaseWikiBridge) setPage(key, content string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.pages[strings.ToLower(strings.TrimPrefix(key, "wiki/"))] = []byte(content)
}

func (w *lowercaseWikiBridge) ListWikiPages(_ context.Context, _, _ string) ([]SyncFile, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	keys := make([]string, 0, len(w.pages))
	for k := range w.pages {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	out := make([]SyncFile, 0, len(keys))
	for _, k := range keys {
		out = append(out, SyncFile{
			Path:      "wiki/" + k,
			Content:   slices.Clone(w.pages[k]),
			UpdatedAt: time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC),
		})
	}
	return out, nil
}

func (w *lowercaseWikiBridge) WriteWikiPages(_ context.Context, _, _ string, files []SyncFile) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, f := range files {
		key := strings.ToLower(strings.TrimPrefix(normalizeSyncPath(f.Path), "wiki/"))
		if key == "" {
			continue
		}
		if f.Deleted {
			delete(w.pages, key)
		} else {
			w.pages[key] = slices.Clone(f.Content)
		}
	}
	return nil
}

// TestCompanionSyncWave2Breakpoints verifies all 4 cross-device regressions in #1227:
//  1. Cross-device Agent deletion converges cleanly (no zombie resurrection on AutoSync)
//     and protected anotherme is never pruned.
//  2. Online device falls back to local recovery envelope when cloud is unreachable
//     (and returns ErrCloudUpstream instead of bare transport error when no envelope exists).
//  3. Unresolved agents-bundle/ .conflict- copies survive AutoSync on both devices.
//  4. Living Wiki ConflictFilePath uses lowercase slug+timestamp with zero ghost rewrites.
func TestCompanionSyncWave2Breakpoints(t *testing.T) {
	t.Parallel()
	ctx := context.Background()

	// BP4: ConflictFilePath must always lowercase device slug and timestamp.
	conflictPath := ConflictFilePath("wiki/notes.md", "cmpd_DeviceAlpha", time.Date(2026, 12, 14, 7, 7, 3, 0, time.UTC))
	wantLower := "wiki/notes.conflict-cmpd_devicealpha-20261214t070703z.md"
	if conflictPath != wantLower {
		t.Fatalf("ConflictFilePath = %q, want %q", conflictPath, wantLower)
	}

	// Shared mock Companion Cloud implementing the Wave 1-A wire protocol.
	cloud := newMockCompanionCloud(t)

	// Provision two devices sharing one vault via real AgentPackageSyncAdapter + lowercase WikiSyncAdapter.
	bridgeA := newIncrementalAgentBridge()
	bridgeB := newIncrementalAgentBridge()
	wikiA := newLowercaseWikiBridge()
	wikiB := newLowercaseWikiBridge()

	makeDevice := func(devName string, bridge *incrementalAgentBridge, wiki *lowercaseWikiBridge) (*Service, *MemoryRepository) {
		repo := NewMemoryRepository()
		box := testBox(t)
		svc := NewService(repo, box, Options{
			ExtraEntitlementPubKey:       map[string][]byte{cloud.entitlementKid: cloud.entitlementPub},
			AllowPrivateEndpointsForTest: true,
			DeriveWrappingKeyForTest:     fastTestDeriveWrappingKey,
			Adapters: []SyncSourceAdapter{
				NewAgentPackageSyncAdapter(bridge),
				NewWikiSyncAdapter(wiki),
			},
		})
		if _, err := svc.UpdateConfig(ctx, "ten_w2", devName, UpdateConfigInput{
			Mode:        strPtr(ModeSelfHosted),
			EndpointURL: strPtr(cloud.server.URL),
			SyncEnabled: boolPtr(true),
		}); err != nil {
			t.Fatalf("UpdateConfig %s: %v", devName, err)
		}
		if _, err := svc.Authenticate(ctx, "ten_w2", devName, AuthInput{
			Action:   "login",
			Email:    "user@linger.local",
			Password: "password1234",
		}); err != nil {
			t.Fatalf("Authenticate %s: %v", devName, err)
		}
		return svc, repo
	}

	svcA, repoA := makeDevice("DeviceA", bridgeA, wikiA)
	svcB, repoB := makeDevice("DeviceB", bridgeB, wikiB)

	gen, err := svcA.SetupRecoveryPhrase(ctx, "ten_w2", "DeviceA", RecoveryPhraseInput{Action: "generate"})
	if err != nil {
		t.Fatalf("generate recovery phrase: %v", err)
	}
	if _, err := svcB.SetupRecoveryPhrase(ctx, "ten_w2", "DeviceB", RecoveryPhraseInput{
		Action:   "unlock",
		Mnemonic: gen.Mnemonic,
		VaultID:  gen.VaultID,
	}); err != nil {
		t.Fatalf("DeviceB unlock: %v", err)
	}

	anotherMe := agentpackage.ExportSource{
		Name:           "Another Me",
		AgentType:      "anotherme",
		SoulMarkdown:   "# Another Me\n",
		IncludeMemory:  true,
		MemoryMarkdown: "# Core Memory\n",
	}
	coderV1 := agentpackage.ExportSource{
		Name:           "Coder",
		AgentType:      "general",
		SoulMarkdown:   "# Coder\n",
		IncludeMemory:  true,
		MemoryMarkdown: "# Coder v1\n",
	}
	bridgeA.setAgent("another-me", anotherMe)
	bridgeA.setAgent("coder", coderV1)
	wikiA.setPage("notes.md", "# Shared Notes v1\n")

	if _, err := svcA.Sync(ctx, "ten_w2", "DeviceA"); err != nil {
		t.Fatalf("DeviceA initial Sync: %v", err)
	}
	if _, err := svcB.Sync(ctx, "ten_w2", "DeviceB"); err != nil {
		t.Fatalf("DeviceB initial Sync: %v", err)
	}
	if !bridgeB.hasAgent("coder") || !bridgeB.hasAgent("another-me") {
		t.Fatalf("DeviceB missing synced agents")
	}

	// BP1: DeviceA deletes General Agent "coder" -> DeviceB pulls & prunes "coder" without zombie resurrection.
	bridgeA.deleteAgent("coder")
	if _, err := svcA.Sync(ctx, "ten_w2", "DeviceA"); err != nil {
		t.Fatalf("DeviceA delete Sync: %v", err)
	}
	if _, err := svcB.Sync(ctx, "ten_w2", "DeviceB"); err != nil {
		t.Fatalf("DeviceB pull delete Sync: %v", err)
	}
	if bridgeB.hasAgent("coder") {
		t.Fatal("BP1 regression: deleted agent 'coder' still exists on DeviceB")
	}
	if !bridgeB.hasAgent("another-me") {
		t.Fatal("BP1 regression: protected anotherme agent must never be pruned")
	}
	// Running AutoSync on DeviceB and DeviceA must NOT resurrect "coder" or push spurious commits.
	if _, pushed, err := svcB.autoSyncWithLockHeld(ctx, "ten_w2", "DeviceB"); err != nil || pushed {
		t.Fatalf("DeviceB autoSync after delete = (pushed=%v, err=%v), want (false, nil)", pushed, err)
	}
	if _, pushed, err := svcA.autoSyncWithLockHeld(ctx, "ten_w2", "DeviceA"); err != nil || pushed {
		t.Fatalf("DeviceA autoSync after delete = (pushed=%v, err=%v), want (false, nil)", pushed, err)
	}
	if bridgeA.hasAgent("coder") {
		t.Fatal("BP1 regression: deleted agent 'coder' resurrected on DeviceA")
	}

	// BP3 + BP4: Concurrent edit on both agents-bundle MEMORY.md and wiki/notes.md!
	bridgeA.setAgent("coder", agentpackage.ExportSource{
		Name:           "Coder",
		AgentType:      "general",
		SoulMarkdown:   "# Coder\n",
		IncludeMemory:  true,
		MemoryMarkdown: "# Coder Base\n",
	})
	if _, err := svcA.Sync(ctx, "ten_w2", "DeviceA"); err != nil {
		t.Fatalf("DeviceA re-add coder: %v", err)
	}
	if _, err := svcB.Sync(ctx, "ten_w2", "DeviceB"); err != nil {
		t.Fatalf("DeviceB sync coder base: %v", err)
	}

	// Divergent concurrent edits on DeviceA and DeviceB.
	bridgeA.setAgent("coder", agentpackage.ExportSource{
		Name:           "Coder",
		AgentType:      "general",
		SoulMarkdown:   "# Coder\n",
		IncludeMemory:  true,
		MemoryMarkdown: "# Coder edit from A\n",
	})
	wikiA.setPage("notes.md", "# Notes edit from A\n")
	if _, err := svcA.Sync(ctx, "ten_w2", "DeviceA"); err != nil {
		t.Fatalf("DeviceA divergent push: %v", err)
	}

	bridgeB.setAgent("coder", agentpackage.ExportSource{
		Name:           "Coder",
		AgentType:      "general",
		SoulMarkdown:   "# Coder\n",
		IncludeMemory:  true,
		MemoryMarkdown: "# Coder edit from B\n",
	})
	wikiB.setPage("notes.md", "# Notes edit from B\n")
	resConflict, err := svcB.Sync(ctx, "ten_w2", "DeviceB")
	if err != nil {
		t.Fatalf("DeviceB conflict Sync: %v", err)
	}
	if resConflict.ConflictsCreated < 2 {
		t.Fatalf("expected >= 2 conflicts (agent MEMORY.md + wiki notes.md), got %d", resConflict.ConflictsCreated)
	}
	seqAfterConflict := resConflict.ServerSeq

	// Zero-edit AutoSync on DeviceB must NOT push a ghost commit or wipe agents-bundle .conflict-!
	if _, pushed, err := svcB.autoSyncWithLockHeld(ctx, "ten_w2", "DeviceB"); err != nil || pushed {
		t.Fatalf("BP3/BP4 regression: DeviceB autoSync after conflict pushed=%v err=%v, want (false, nil)", pushed, err)
	}
	// Peer DeviceA pulls the conflict commit, then runs AutoSync — must ALSO preserve .conflict- with 0 extra commits!
	if _, err := svcA.Sync(ctx, "ten_w2", "DeviceA"); err != nil {
		t.Fatalf("DeviceA pull conflict commit: %v", err)
	}
	if _, pushed, err := svcA.autoSyncWithLockHeld(ctx, "ten_w2", "DeviceA"); err != nil || pushed {
		t.Fatalf("BP3/BP4 regression: DeviceA autoSync after pulling conflict pushed=%v err=%v, want (false, nil)", pushed, err)
	}
	cloud.mu.Lock()
	commits := cloud.commits[gen.VaultID]
	var latestSeq int64
	if len(commits) > 0 {
		latestSeq = commits[len(commits)-1].ServerSeq
	}
	cloud.mu.Unlock()
	if latestSeq != seqAfterConflict {
		t.Fatalf("BP3/BP4 regression: cloud seq drifted from %d to %d (ghost rewrite or conflict wipe)", seqAfterConflict, latestSeq)
	}

	// BP2: Online device disconnects / cloud unreachable -> 24-word unlock falls back to local recovery envelope!
	stA, found, err := repoA.GetClientState(ctx, "ten_w2", "DeviceA")
	if err != nil || !found {
		t.Fatalf("GetClientState DeviceA: found=%v err=%v", found, err)
	}
	stA.MasterKeySealed = nil
	stA.EndpointURL = "http://127.0.0.1:1"
	if _, err := repoA.UpsertClientState(ctx, stA); err != nil {
		t.Fatalf("lock DeviceA with unreachable cloud: %v", err)
	}
	if _, err := svcA.SetupRecoveryPhrase(ctx, "ten_w2", "DeviceA", RecoveryPhraseInput{
		Action:   "unlock",
		Mnemonic: gen.Mnemonic,
	}); err != nil {
		t.Fatalf("BP2 regression: offline fallback unlock failed when cloud unreachable: %v", err)
	}

	// When no local envelope exists and cloud is unreachable, error must wrap ErrCloudUpstream (not bare transport 500).
	stNoEnv, _, _ := repoB.GetClientState(ctx, "ten_w2", "DeviceB")
	stNoEnv.MasterKeySealed = nil
	stNoEnv.RecoverySalt = nil
	stNoEnv.RecoveryWrappedMasterKey = nil
	stNoEnv.RecoveryVerifyTag = ""
	stNoEnv.EndpointURL = "http://127.0.0.1:1"
	_, _ = repoB.UpsertClientState(ctx, stNoEnv)
	_, err = svcB.SetupRecoveryPhrase(ctx, "ten_w2", "DeviceB", RecoveryPhraseInput{
		Action:   "unlock",
		Mnemonic: gen.Mnemonic,
	})
	if !errors.Is(err, ErrCloudUpstream) {
		t.Fatalf("BP2 regression: expected ErrCloudUpstream when no local envelope and cloud unreachable, got %v", err)
	}
}
