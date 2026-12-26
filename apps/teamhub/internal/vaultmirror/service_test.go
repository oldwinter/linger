package vaultmirror

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type fakeAuthorityBackend struct {
	mu               sync.Mutex
	owner            OwnerIdentity
	workspace        WorkspaceSnapshotData
	collectCalls     atomic.Int32
	notifiedMgmtIDs  []string
	failSoulUpdate   error
	failMemoryUpdate error
	onUpdateSoul     func()
	onUpdateMemory   func()
}

func newFakeWorkspace() *fakeAuthorityBackend {
	now := time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)
	hour := int32(9)
	minute := int32(30)
	urlStr := "https://alice:topsecretpass@mcp.example.com/sse?api_key=leaked_query_val&mode=read"
	cmdStr := "npx"
	return &fakeAuthorityBackend{
		owner: OwnerIdentity{
			TenantID:     "ten_demo",
			OwnerActorID: "act_owner",
			AccountID:    "acc_owner",
		},
		workspace: WorkspaceSnapshotData{
			Owner: OwnerIdentity{
				TenantID:     "ten_demo",
				OwnerActorID: "act_owner",
				AccountID:    "acc_owner",
			},
			HasProfile:        true,
			ProfileRevisionID: "ppr_v1",
			ProfileMarkdown:   "# Alex\n\nPrefers concise technical answers.",
			ProfileUpdatedAt:  now,
			RulesVersion:      2,
			Rules: []proactive.Rule{
				{
					ID:        "pr_1",
					Text:      "Always notify on production deploy failures",
					Status:    proactive.RuleActive,
					Pinned:    true,
					Source:    proactive.RuleByHuman,
					Mandate:   proactive.MandateNone,
					CreatedAt: now,
				},
				{
					ID:        "pr_2",
					Text:      "Summarize nightly CI digests",
					Status:    proactive.RuleShadow,
					Pinned:    false,
					Source:    proactive.RuleByHuman,
					Mandate:   proactive.MandateNone,
					CreatedAt: now,
				},
			},
			DeletedRules: []proactive.DeletedRule{},
			Agents: []AgentWorkspaceData{
				{
					Agent: AgentMirrorInput{
						ActorID:               "act_anotherme",
						AgentManagementID:     "am_anotherme",
						DisplayName:           "Another Me",
						Description:           "System representative",
						Instructions:          "System managed instructions.",
						AgentType:             "anotherme",
						Status:                "active",
						ConfigurationRevision: 1,
						InheritSharedMCPs:     true,
						UpdatedAt:             now,
					},
					HasMemory: true,
					Memory: httpapi.AgentMemoryState{
						AgentActorId: "act_anotherme",
						Revision:     1,
						Summary:      "Owner preferences",
						Memory:       "- Prefers TypeScript over plain JS",
						UpdatedAt:    &now,
					},
				},
				{
					Agent: AgentMirrorInput{
						ActorID:               "act_writer",
						AgentManagementID:     "am_writer",
						DisplayName:           "Release Writer",
						Description:           "Drafts release notes",
						Instructions:          "You draft concise, accurate release notes for LingerX.",
						AgentType:             "assistant",
						Status:                "active",
						HelperPurpose:         "ongoing_help",
						HelperRule:            "Check changelog every Friday",
						ConfigurationRevision: 3,
						InheritSharedMCPs:     true,
						UpdatedAt:             now,
					},
					HasMemory: true,
					Memory: httpapi.AgentMemoryState{
						AgentActorId: "act_writer",
						Revision:     4,
						Summary:      "Release notes conventions",
						Memory:       "- Group changes by Desktop, TeamHub, and Web.\n- Keep entries under two lines.",
						UpdatedAt:    &now,
						JournalMonths: []httpapi.AgentMemoryJournalMonth{
							{Month: "2026-12", EntryCount: 1, Markdown: "# 2026-12\n- Shipped v0.5.0\n"},
						},
					},
					HasLookAround: true,
					LookAround: LookAroundMirrorDoc{
						Enabled:                  true,
						CadencePreset:            "daily",
						IntervalHours:            24,
						WeekdaysOnly:             true,
						ActiveHoursStart:         9,
						ActiveHoursEnd:           18,
						Timezone:                 "Asia/Shanghai",
						MaxDurationSec:           120,
						MaxActiveSuggestions:     5,
						FeaturedSuggestionsLimit: 2,
						ScopeRepos:               []string{"oldwinter/linger"},
						ScopeChannels:            []string{"general"},
					},
					Routines: []RoutineMirrorItem{
						{
							ID:          "rem_1",
							RoomID:      "room_1",
							Name:        "Weekly Digest",
							CadenceKind: "weekly",
							Timezone:    "Asia/Shanghai",
							Hour:        &hour,
							Minute:      &minute,
							Weekdays:    []string{"friday"},
							Instruction: "Summarize merged PRs.",
							Enabled:     true,
							HasPrecheck: true,
						},
					},
					InheritSharedMCPs: true,
					MCPServers: []httpapi.AgentMcpServer{
						{
							McpServerId:    "mcp_1",
							Scope:          "agent",
							Name:           "GitHub MCP",
							Transport:      "http",
							Url:            &urlStr,
							Command:        &cmdStr,
							Args:           []string{"--token", "ghp_1234567890abcdefghijklmnopqrstuvwxyz", "--repo", "linger"},
							Enabled:        true,
							AuthConfigured: true,
							AllowedTools:   []string{"list_prs"},
							SecretPreviews: []httpapi.AgentMcpSecretPreview{
								{Key: "Authorization", Kind: "header", MaskedPreview: "Bear••••1234"},
								{Key: "GITHUB_TOKEN", Kind: "env", MaskedPreview: "ghp_••••wxyz"},
							},
						},
					},
					ConnectedApps: []string{"github", "slack"},
					Webhooks:      []string{"deploy-hook"},
					Skills: []SkillMirrorPackage{
						{
							SkillID:         "sk_1",
							Name:            "release-notes",
							ManifestVersion: "1.0.0",
							Enabled:         true,
							Files: map[string][]byte{
								"SKILL.md":         []byte("# Release Notes Skill\nUse clean bullet points."),
								".env":             []byte("SECRET_API_KEY=sk-ant-api03-should-never-mirror-1234567890"),
								"credentials.json": []byte(`{"client_secret":"topsecret"}`),
							},
						},
					},
				},
			},
		},
	}
}

func (f *fakeAuthorityBackend) ResolveOwner(_ context.Context, accountID, tenantID string) (OwnerIdentity, error) {
	if accountID != f.owner.AccountID || tenantID != f.owner.TenantID {
		return OwnerIdentity{}, ErrNotFound
	}
	return f.owner, nil
}

func (f *fakeAuthorityBackend) ResolveOwnerByActorID(_ context.Context, tenantID, ownerActorID string) (OwnerIdentity, error) {
	if tenantID != f.owner.TenantID || ownerActorID != f.owner.OwnerActorID {
		return OwnerIdentity{}, ErrNotFound
	}
	return f.owner, nil
}

func (f *fakeAuthorityBackend) ResolveOwnerByAgentManagementID(_ context.Context, agentManagementID string) (OwnerIdentity, string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, ag := range f.workspace.Agents {
		if ag.Agent.AgentManagementID == agentManagementID {
			return f.owner, ag.Agent.ActorID, nil
		}
	}
	return OwnerIdentity{}, "", ErrNotFound
}

func (f *fakeAuthorityBackend) ResolveRoutineTarget(_ context.Context, accountID, routineID string) (OwnerIdentity, string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if accountID != f.owner.AccountID {
		return OwnerIdentity{}, "", ErrNotFound
	}
	for _, ag := range f.workspace.Agents {
		for _, r := range ag.Routines {
			if r.ID == routineID {
				return f.owner, ag.Agent.ActorID, nil
			}
		}
	}
	return OwnerIdentity{}, "", ErrNotFound
}

func (f *fakeAuthorityBackend) CollectWorkspace(_ context.Context, _ OwnerIdentity) (WorkspaceSnapshotData, error) {
	f.collectCalls.Add(1)
	f.mu.Lock()
	defer f.mu.Unlock()
	ws := f.workspace
	ws.Rules = slices.Clone(f.workspace.Rules)
	ws.DeletedRules = slices.Clone(f.workspace.DeletedRules)
	ws.Agents = make([]AgentWorkspaceData, len(f.workspace.Agents))
	for i, ag := range f.workspace.Agents {
		cp := ag
		cp.Routines = slices.Clone(ag.Routines)
		cp.MCPServers = slices.Clone(ag.MCPServers)
		cp.ConnectedApps = slices.Clone(ag.ConnectedApps)
		cp.Webhooks = slices.Clone(ag.Webhooks)
		ws.Agents[i] = cp
	}
	return ws, nil
}

func (f *fakeAuthorityBackend) UpdateAgentSoul(_ context.Context, _ OwnerIdentity, agent AgentMirrorInput, parsed ParsedAgentSoul) error {
	if f.failSoulUpdate != nil {
		return f.failSoulUpdate
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.workspace.Agents {
		if f.workspace.Agents[i].Agent.ActorID == agent.ActorID {
			if f.workspace.Agents[i].Agent.AgentType == "anotherme" {
				return ErrReadOnly
			}
			f.workspace.Agents[i].Agent.Instructions = parsed.Instructions
			if parsed.HasName {
				f.workspace.Agents[i].Agent.DisplayName = parsed.Name
			}
			if parsed.HasDescription {
				f.workspace.Agents[i].Agent.Description = parsed.Description
			}
			if parsed.HasHelperPurpose {
				f.workspace.Agents[i].Agent.HelperPurpose = parsed.HelperPurpose
			}
			if parsed.HasHelperRule {
				f.workspace.Agents[i].Agent.HelperRule = parsed.HelperRule
			}
			f.workspace.Agents[i].Agent.ConfigurationRevision++
			if f.onUpdateSoul != nil {
				f.onUpdateSoul()
			}
			return nil
		}
	}
	return ErrNotFound
}

func (f *fakeAuthorityBackend) UpdateAgentMemory(_ context.Context, _ OwnerIdentity, agent AgentMirrorInput, expectedRevision int, memory string, summary *string, _ string) error {
	if f.failMemoryUpdate != nil {
		return f.failMemoryUpdate
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.workspace.Agents {
		if f.workspace.Agents[i].Agent.ActorID == agent.ActorID {
			if f.workspace.Agents[i].Memory.Revision != expectedRevision {
				return ErrConflict
			}
			f.workspace.Agents[i].Memory.Memory = memory
			if summary != nil {
				f.workspace.Agents[i].Memory.Summary = *summary
			}
			f.workspace.Agents[i].Memory.Revision++
			if f.onUpdateMemory != nil {
				f.onUpdateMemory()
			}
			return nil
		}
	}
	return ErrNotFound
}

func (f *fakeAuthorityBackend) UpdateUserProfile(_ context.Context, _ OwnerIdentity, baseRevisionID, markdown string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.workspace.ProfileRevisionID != baseRevisionID {
		return ErrConflict
	}
	f.workspace.ProfileMarkdown = markdown
	f.workspace.ProfileRevisionID = f.workspace.ProfileRevisionID + "_next"
	return nil
}

func (f *fakeAuthorityBackend) UpdateRules(_ context.Context, _ OwnerIdentity, rules []proactive.Rule, deleted []proactive.DeletedRule, _ string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.workspace.Rules = slices.Clone(rules)
	f.workspace.DeletedRules = slices.Clone(deleted)
	f.workspace.RulesVersion++
	return nil
}

func (f *fakeAuthorityBackend) UpdateLookAround(_ context.Context, _ OwnerIdentity, agentActorID string, doc LookAroundMirrorDoc) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.workspace.Agents {
		if f.workspace.Agents[i].Agent.ActorID == agentActorID {
			f.workspace.Agents[i].LookAround = doc
			return nil
		}
	}
	return ErrNotFound
}

func (f *fakeAuthorityBackend) RestoreRoutines(_ context.Context, _ OwnerIdentity, agentActorID string, desired []RoutineMirrorItem) []RestoreSkippedItem {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.workspace.Agents {
		if f.workspace.Agents[i].Agent.ActorID == agentActorID {
			f.workspace.Agents[i].Routines = slices.Clone(desired)
			return nil
		}
	}
	return []RestoreSkippedItem{{RelativePath: "routines.yaml", Reason: "agent_not_found"}}
}

func (f *fakeAuthorityBackend) RestoreMCPs(_ context.Context, _ OwnerIdentity, agentActorID string, doc MCPsMirrorDoc) []RestoreSkippedItem {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.workspace.Agents {
		if f.workspace.Agents[i].Agent.ActorID == agentActorID {
			f.workspace.Agents[i].InheritSharedMCPs = doc.InheritSharedMCPs
			for j := range f.workspace.Agents[i].MCPServers {
				for _, want := range doc.Servers {
					if f.workspace.Agents[i].MCPServers[j].McpServerId == want.ID {
						f.workspace.Agents[i].MCPServers[j].Name = want.Name
						f.workspace.Agents[i].MCPServers[j].Enabled = want.Enabled
					}
				}
			}
			return nil
		}
	}
	return nil
}

func (f *fakeAuthorityBackend) NotifyAgentsChanged(_ context.Context, agentManagementIDs []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.notifiedMgmtIDs = append(f.notifiedMgmtIDs, agentManagementIDs...)
}

func newTestService(t *testing.T, backend *fakeAuthorityBackend, nowFn func() time.Time) (*Service, string, string) {
	t.Helper()
	base := t.TempDir()
	mirrorRoot := filepath.Join(base, "vault-mirror")
	recoveryRoot := filepath.Join(base, "local-recovery")
	svc := newWithBackend(backend, slog.New(slog.NewTextHandler(io.Discard, nil)), true, mirrorRoot, recoveryRoot, nowFn)
	t.Cleanup(svc.Close)
	return svc, mirrorRoot, recoveryRoot
}

func TestMain(m *testing.M) {
	// Skip per-file fsync in unit tests so snapshot/retention loops do not pay
	// hundreds of ext4 disk barriers while still exercising full atomic writes.
	syncAtomicFile = func(*os.File) error { return nil }
	os.Exit(m.Run())
}

func TestVaultMirror_FourLayerSecretRedaction_ZeroLeakAcrossDiskZIPAndBlobs(t *testing.T) {
	t.Parallel()
	backend := newFakeWorkspace()
	anthropicKey := "sk-ant-api03-AAAABBBBCCCCDDDDEEEEFFFF1111222233334444"
	githubToken := "ghp_1234567890abcdefghijklmnopqrstuvwxyz"
	bearerToken := "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.secretSignature999"
	encodedSecret := base64.StdEncoding.EncodeToString([]byte("sk-ant-api03-BASE64ENCODEDSECRET9999999999999999"))

	// Inject secrets into helper memory to prove every layer catches and redacts them.
	backend.workspace.Agents[1].Memory.Memory = strings.Join([]string{
		"- Anthropic key: " + anthropicKey,
		"- GitHub PAT: " + githubToken,
		"- Auth header: " + bearerToken,
		"- Encoded blob: " + encodedSecret,
	}, "\n")

	svc, _, _ := newTestService(t, backend, nil)
	ctx := context.Background()

	syncRes, err := svc.SyncNow(ctx, "acc_owner", "ten_demo")
	if err != nil {
		t.Fatalf("SyncNow failed: %v", err)
	}
	if len(syncRes.Redactions) == 0 {
		t.Fatalf("expected redaction findings, got none")
	}

	// Create a snapshot as well so we can inspect CAS blobs.
	snap, err := svc.CreateManualSnapshot(ctx, "acc_owner", "ten_demo", "Redaction audit", "")
	if err != nil {
		t.Fatalf("CreateManualSnapshot failed: %v", err)
	}
	if snap.Summary.RedactionCount == 0 {
		t.Fatalf("expected snapshot redaction count > 0")
	}

	// Export Web-only ZIP archive.
	zipBytes, _, err := svc.ExportArchiveZIP(ctx, "acc_owner", "ten_demo")
	if err != nil {
		t.Fatalf("ExportArchiveZIP failed: %v", err)
	}

	forbiddenPlaintext := []string{
		anthropicKey,
		githubToken,
		"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
		encodedSecret,
		"topsecretpass",
		"leaked_query_val",
		"sk-ant-api03-should-never-mirror-1234567890",
		"Bear••••1234",
	}

	// 1. Assert zero plaintext leakage anywhere in vault-mirror on disk.
	mirrorDir := svc.MirrorDirForOwner("ten_demo", "act_owner")
	err = filepath.WalkDir(mirrorDir, func(p string, d os.DirEntry, walkErr error) error {
		if walkErr != nil || d.IsDir() {
			return walkErr
		}
		// Sensitive filenames from skills must never exist on disk.
		base := filepath.Base(p)
		if base == ".env" || base == "credentials.json" {
			t.Errorf("sensitive skill file %s must never be mirrored to disk", p)
		}
		raw, readErr := os.ReadFile(p)
		if readErr != nil {
			return readErr
		}
		text := string(raw)
		for _, secret := range forbiddenPlaintext {
			if strings.Contains(text, secret) {
				t.Errorf("plaintext secret %q leaked into mirrored file %s", secret, p)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk mirrorDir: %v", err)
	}

	// 2. Assert zero plaintext leakage inside exported ZIP archive.
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		t.Fatalf("open zip: %v", err)
	}
	for _, f := range zr.File {
		rc, openErr := f.Open()
		if openErr != nil {
			t.Fatalf("open zip entry %s: %v", f.Name, openErr)
		}
		data, _ := io.ReadAll(rc)
		_ = rc.Close()
		for _, secret := range forbiddenPlaintext {
			if strings.Contains(string(data), secret) {
				t.Errorf("plaintext secret %q leaked into ZIP entry %s", secret, f.Name)
			}
		}
	}

	// 3. Assert zero plaintext leakage anywhere inside local-recovery CAS blobs/manifests.
	recoveryDir := svc.RecoveryDirForOwner("ten_demo", "act_owner")
	err = filepath.WalkDir(recoveryDir, func(p string, d os.DirEntry, walkErr error) error {
		if walkErr != nil || d.IsDir() {
			return walkErr
		}
		raw, readErr := os.ReadFile(p)
		if readErr != nil {
			return readErr
		}
		for _, secret := range forbiddenPlaintext {
			if strings.Contains(string(raw), secret) {
				t.Errorf("plaintext secret %q leaked into recovery file %s", secret, p)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk recoveryDir: %v", err)
	}

	// 4. Verify redacted MEMORY.md has apply_back_blocked=true and cannot be applied back.
	_, entries, err := svc.GetTree(ctx, "acc_owner", "ten_demo", "")
	if err != nil {
		t.Fatalf("GetTree failed: %v", err)
	}
	var memPath string
	for _, e := range entries {
		if e.AssetKind == AssetKindAgentMemory && e.AgentActorID == "act_writer" {
			memPath = e.RelativePath
			if !e.ApplyBackBlocked {
				t.Errorf("expected redacted MEMORY.md to have apply_back_blocked=true")
			}
			if e.SyncStatus != SyncStatusRedactedReadOnly {
				t.Errorf("expected SyncStatusRedactedReadOnly, got %s", e.SyncStatus)
			}
		}
	}
	if memPath == "" {
		t.Fatalf("expected writer MEMORY.md entry")
	}
	if _, err := svc.ApplyExternalEdits(ctx, "acc_owner", "ten_demo", []string{memPath}, true); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("expected ErrReadOnly when applying redacted file, got %v", err)
	}

	// 5. Verify applying a clean file into which the user pasted a [REDACTED:...] placeholder or secret is blocked.
	writerSoulPath := "agents/" + SafeAgentDirName("Release Writer", "act_writer") + "/SOUL.md"
	fullSoul := filepath.Join(mirrorDir, filepath.FromSlash(writerSoulPath))
	origBytes, err := os.ReadFile(fullSoul)
	if err != nil {
		t.Fatalf("read SOUL.md: %v", err)
	}
	if err := os.WriteFile(fullSoul, append(origBytes, []byte("\nUse [REDACTED:anthropic_key] here\n")...), 0o600); err != nil {
		t.Fatalf("write SOUL.md: %v", err)
	}
	res, err := svc.ApplyExternalEdits(ctx, "acc_owner", "ten_demo", []string{writerSoulPath}, false)
	if !errors.Is(err, ErrSecretBlocked) {
		t.Fatalf("expected ErrSecretBlocked for placeholder apply-back, got %v", err)
	}
	if len(res.BlockedSecrets) == 0 {
		t.Fatalf("expected blocked_secrets findings")
	}
}

func TestVaultMirror_CoalescingDebouncerAntiStormAndMtimePreservation(t *testing.T) {
	t.Parallel()
	backend := newFakeWorkspace()
	svc, _, _ := newTestService(t, backend, nil)
	ctx := context.Background()

	// Configure fast debounce (250ms) for deterministic unit test speed.
	fastMS := MinDebounceMS
	if _, err := svc.UpdateSettings(ctx, "acc_owner", "ten_demo", PolicyPatch{DebounceMS: &fastMS}); err != nil {
		t.Fatalf("UpdateSettings failed: %v", err)
	}

	// Initial sync and capture mtimes.
	if _, err := svc.SyncNow(ctx, "acc_owner", "ten_demo"); err != nil {
		t.Fatalf("initial SyncNow failed: %v", err)
	}
	mirrorDir := svc.MirrorDirForOwner("ten_demo", "act_owner")
	soulPath := filepath.Join(mirrorDir, "agents", SafeAgentDirName("Release Writer", "act_writer"), "SOUL.md")
	pastTime := time.Now().Add(-10 * time.Minute).Truncate(time.Second)
	if err := os.Chtimes(soulPath, pastTime, pastTime); err != nil {
		t.Fatalf("chtimes: %v", err)
	}
	beforeInfo, err := os.Stat(soulPath)
	if err != nil {
		t.Fatalf("stat before: %v", err)
	}

	// Reset call counter and fire 100 concurrent mutation triggers.
	backend.collectCalls.Store(0)
	var wg sync.WaitGroup
	for i := 0; i < 100; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			svc.ScheduleSync(ctx, "acc_owner", "ten_demo")
		}()
	}
	wg.Wait()

	// Wait for coalesced flush to run once.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if backend.collectCalls.Load() >= 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	time.Sleep(80 * time.Millisecond)

	calls := backend.collectCalls.Load()
	if calls < 1 || calls > 3 {
		t.Fatalf("expected 100 bursts to coalesce into 1..3 syncs, got %d", calls)
	}

	// Unchanged file's mtime must remain untouched!
	afterInfo, err := os.Stat(soulPath)
	if err != nil {
		t.Fatalf("stat after: %v", err)
	}
	if !afterInfo.ModTime().Equal(beforeInfo.ModTime()) {
		t.Fatalf("unchanged file mtime changed: before=%v after=%v", beforeInfo.ModTime(), afterInfo.ModTime())
	}
}

func TestVaultMirror_ExternalEditZeroOverwriteConflictAndApplyBack(t *testing.T) {
	t.Parallel()
	backend := newFakeWorkspace()
	svc, _, _ := newTestService(t, backend, nil)
	ctx := context.Background()

	if _, err := svc.SyncNow(ctx, "acc_owner", "ten_demo"); err != nil {
		t.Fatalf("SyncNow failed: %v", err)
	}
	mirrorDir := svc.MirrorDirForOwner("ten_demo", "act_owner")
	writerSoulRel := "agents/" + SafeAgentDirName("Release Writer", "act_writer") + "/SOUL.md"
	anotherMeSoulRel := "agents/" + SafeAgentDirName("Another Me", "act_anotherme") + "/SOUL.md"
	rulesRel := "profile/RULES.md"
	profileRel := "profile/USER_PROFILE.md"

	// Simulate external edits in Obsidian / VS Code.
	writerSoulFull := filepath.Join(mirrorDir, filepath.FromSlash(writerSoulRel))
	origSoul, err := os.ReadFile(writerSoulFull)
	if err != nil {
		t.Fatalf("read writer SOUL.md: %v", err)
	}
	editedSoul := strings.Replace(string(origSoul), "concise, accurate release notes", "crisp changelog highlights with migration notes", 1)
	if err := os.WriteFile(writerSoulFull, []byte(editedSoul), 0o600); err != nil {
		t.Fatalf("write edited SOUL.md: %v", err)
	}

	// Edit RULES.md externally (check shadow rule -> active + add a new rule).
	rulesFull := filepath.Join(mirrorDir, filepath.FromSlash(rulesRel))
	origRules, _ := os.ReadFile(rulesFull)
	editedRules := strings.Replace(string(origRules), "- [ ] Summarize nightly CI digests", "- [x] Summarize nightly CI digests", 1) +
		"\n- [x] Always verify bundle size before PR\n"
	if err := os.WriteFile(rulesFull, []byte(editedRules), 0o600); err != nil {
		t.Fatalf("write edited RULES.md: %v", err)
	}

	// Edit USER_PROFILE.md externally.
	profileFull := filepath.Join(mirrorDir, filepath.FromSlash(profileRel))
	origProfile, _ := os.ReadFile(profileFull)
	editedProfile := strings.Replace(string(origProfile), "Prefers concise technical answers.", "Prefers concise technical answers and local-first tools.", 1)
	if err := os.WriteFile(profileFull, []byte(editedProfile), 0o600); err != nil {
		t.Fatalf("write edited USER_PROFILE.md: %v", err)
	}

	// Edit read-only anotherme SOUL.md externally.
	anotherMeFull := filepath.Join(mirrorDir, filepath.FromSlash(anotherMeSoulRel))
	origAM, _ := os.ReadFile(anotherMeFull)
	if err := os.WriteFile(anotherMeFull, append(origAM, []byte("\nAttempted edit\n")...), 0o600); err != nil {
		t.Fatalf("write anotherme SOUL.md: %v", err)
	}

	// SyncNow MUST NEVER overwrite external edits!
	syncRes, err := svc.SyncNow(ctx, "acc_owner", "ten_demo")
	if err != nil {
		t.Fatalf("SyncNow after edits failed: %v", err)
	}
	if !slices.Contains(syncRes.PreservedExternalEdits, writerSoulRel) {
		t.Fatalf("expected writer SOUL.md in PreservedExternalEdits, got %v", syncRes.PreservedExternalEdits)
	}
	diskNow, _ := os.ReadFile(writerSoulFull)
	if string(diskNow) != editedSoul {
		t.Fatalf("SyncNow silently overwrote external SOUL.md edit!")
	}

	// AnotherMe SOUL.md apply-back MUST be strictly rejected.
	if _, err := svc.ApplyExternalEdits(ctx, "acc_owner", "ten_demo", []string{anotherMeSoulRel}, true); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("expected ErrReadOnly for anotherme SOUL.md, got %v", err)
	}

	// Mutate writer SOUL.md in authority to trigger conflict state.
	backend.mu.Lock()
	backend.workspace.Agents[1].Agent.Instructions = "Authority changed remotely in web UI."
	backend.workspace.Agents[1].Agent.ConfigurationRevision++
	backend.mu.Unlock()

	_, entries, err := svc.GetTree(ctx, "acc_owner", "ten_demo", "")
	if err != nil {
		t.Fatalf("GetTree failed: %v", err)
	}
	statusMap := map[string]FileSyncStatus{}
	for _, e := range entries {
		statusMap[e.RelativePath] = e.SyncStatus
	}
	if statusMap[writerSoulRel] != SyncStatusConflict {
		t.Fatalf("expected conflict on writer SOUL.md, got %s", statusMap[writerSoulRel])
	}
	if statusMap[rulesRel] != SyncStatusLocalModified {
		t.Fatalf("expected local_modified on RULES.md, got %s", statusMap[rulesRel])
	}
	if statusMap[anotherMeSoulRel] != SyncStatusReadOnlyModified {
		t.Fatalf("expected read_only_modified on anotherme SOUL.md, got %s", statusMap[anotherMeSoulRel])
	}

	// Without force, conflict blocks apply.
	conflictRes, err := svc.ApplyExternalEdits(ctx, "acc_owner", "ten_demo", []string{writerSoulRel}, false)
	if !errors.Is(err, ErrConflict) || len(conflictRes.Conflicts) != 1 {
		t.Fatalf("expected ErrConflict with 1 conflict, got err=%v conflicts=%v", err, conflictRes.Conflicts)
	}

	// With force=true, apply succeeds, creates pre_mirror_apply safety snapshot, updates authority, and notifies daemon.
	applyRes, err := svc.ApplyExternalEdits(ctx, "acc_owner", "ten_demo", []string{writerSoulRel, rulesRel, profileRel}, true)
	if err != nil {
		t.Fatalf("ApplyExternalEdits force=true failed: %v", err)
	}
	if applyRes.SafetySnapshotID == "" {
		t.Fatalf("expected pre_mirror_apply safety_snapshot_id")
	}
	if !strings.Contains(backend.workspace.Agents[1].Agent.Instructions, "crisp changelog highlights") {
		t.Fatalf("expected authority SOUL.md updated, got %q", backend.workspace.Agents[1].Agent.Instructions)
	}
	if len(backend.workspace.Rules) != 3 {
		t.Fatalf("expected 3 rules after RULES.md apply, got %d", len(backend.workspace.Rules))
	}
	if !strings.Contains(backend.workspace.ProfileMarkdown, "local-first tools") {
		t.Fatalf("expected authority profile updated, got %q", backend.workspace.ProfileMarkdown)
	}
	if !slices.Contains(backend.notifiedMgmtIDs, "am_writer") {
		t.Fatalf("expected NotifyAgentsChanged called with am_writer, got %v", backend.notifiedMgmtIDs)
	}

	// Discard local edit on read-only anotherme SOUL.md restores synced state.
	discardRes, err := svc.DiscardLocalEdits(ctx, "acc_owner", "ten_demo", []string{anotherMeSoulRel})
	if err != nil {
		t.Fatalf("DiscardLocalEdits failed: %v", err)
	}
	if !slices.Contains(discardRes.RestoredPaths, anotherMeSoulRel) {
		t.Fatalf("expected anotherme SOUL.md restored")
	}
}

func TestRecovery_ReversibleRollbackSafetySnapshotUndoAndCASGC(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	backend := newFakeWorkspace()
	svc, _, _ := newTestService(t, backend, clock)
	ctx := context.Background()

	// Sync initial mirror + capture v1 baseline snapshot.
	if _, err := svc.SyncNow(ctx, "acc_owner", "ten_demo"); err != nil {
		t.Fatalf("SyncNow failed: %v", err)
	}
	v1Snap, err := svc.CreateManualSnapshot(ctx, "acc_owner", "ten_demo", "Baseline v1", "")
	if err != nil {
		t.Fatalf("CreateManualSnapshot v1 failed: %v", err)
	}

	// Mutate Helper SOUL, MEMORY, LookAround, and Rules to v2.
	now = now.Add(time.Minute)
	backend.mu.Lock()
	backend.workspace.Agents[1].Agent.Instructions = "V2 experimental instructions that broke formatting."
	backend.workspace.Agents[1].Agent.ConfigurationRevision++
	backend.workspace.Agents[1].Memory.Memory = "- V2 polluted memory line."
	backend.workspace.Agents[1].Memory.Revision++
	backend.workspace.Agents[1].LookAround.Enabled = false
	backend.workspace.Rules = []proactive.Rule{
		{ID: "pr_v2", Text: "Temporary v2 rule", Status: proactive.RuleActive, Source: proactive.RuleByHuman, Mandate: proactive.MandateNone},
	}
	backend.workspace.RulesVersion++
	backend.notifiedMgmtIDs = nil
	backend.mu.Unlock()

	// Verify DiffSnapshot(v1 vs current) shows exact file diffs.
	diffRes, err := svc.DiffSnapshot(ctx, "acc_owner", "ten_demo", v1Snap.Summary.ID, "current", "")
	if err != nil {
		t.Fatalf("DiffSnapshot failed: %v", err)
	}
	if len(diffRes.Files) < 4 {
		t.Fatalf("expected at least 4 changed files in diff, got %d", len(diffRes.Files))
	}
	if diffRes.AddedTotal == 0 || diffRes.RemovedTotal == 0 {
		t.Fatalf("expected non-zero added/removed diff lines, got +%d -%d", diffRes.AddedTotal, diffRes.RemovedTotal)
	}

	// One-click rollback to v1!
	now = now.Add(time.Minute)
	restoreRes, err := svc.RestoreSnapshot(ctx, "acc_owner", "ten_demo", v1Snap.Summary.ID, nil, "")
	if err != nil {
		t.Fatalf("RestoreSnapshot v1 failed: %v", err)
	}
	if restoreRes.SafetySnapshotID == "" {
		t.Fatalf("expected mandatory pre_rollback safety_snapshot_id")
	}
	if !strings.Contains(backend.workspace.Agents[1].Agent.Instructions, "concise, accurate release notes") {
		t.Fatalf("SOUL.md was not restored to v1: %q", backend.workspace.Agents[1].Agent.Instructions)
	}
	if !strings.Contains(backend.workspace.Agents[1].Memory.Memory, "Group changes by Desktop") {
		t.Fatalf("MEMORY.md was not restored to v1: %q", backend.workspace.Agents[1].Memory.Memory)
	}
	if !backend.workspace.Agents[1].LookAround.Enabled {
		t.Fatalf("LookAround.Enabled was not restored to true")
	}
	if len(backend.workspace.Rules) != 2 {
		t.Fatalf("Rules were not restored to v1 (expected 2, got %d)", len(backend.workspace.Rules))
	}
	if !slices.Contains(backend.notifiedMgmtIDs, "am_writer") {
		t.Fatalf("expected NotifyAgentsChanged called on rollback, got %v", backend.notifiedMgmtIDs)
	}
	// Verify disk mirror immediately reflects v1.
	mirrorDir := svc.MirrorDirForOwner("ten_demo", "act_owner")
	soulDisk, _ := os.ReadFile(filepath.Join(mirrorDir, "agents", SafeAgentDirName("Release Writer", "act_writer"), "SOUL.md"))
	if !strings.Contains(string(soulDisk), "concise, accurate release notes") {
		t.Fatalf("disk mirror did not refresh immediately after rollback")
	}

	// Verify safety snapshot has TriggerPreRollback and links to v1Snap.
	safetyDetail, err := svc.GetSnapshotDetail(ctx, "acc_owner", "ten_demo", restoreRes.SafetySnapshotID)
	if err != nil {
		t.Fatalf("GetSnapshotDetail safety failed: %v", err)
	}
	if safetyDetail.Summary.Trigger != TriggerPreRollback || safetyDetail.Summary.RestoredFromSnapshotID != v1Snap.Summary.ID {
		t.Fatalf("unexpected safety snapshot metadata: %+v", safetyDetail.Summary)
	}

	// Now click "Undo Rollback" -> restore SafetySnapshotID -> returns to v2!
	now = now.Add(time.Minute)
	undoRes, err := svc.RestoreSnapshot(ctx, "acc_owner", "ten_demo", restoreRes.SafetySnapshotID, nil, "")
	if err != nil {
		t.Fatalf("Undo Rollback failed: %v", err)
	}
	if undoRes.SafetySnapshotID == "" {
		t.Fatalf("undo rollback must also capture a safety snapshot")
	}
	if !strings.Contains(backend.workspace.Agents[1].Agent.Instructions, "V2 experimental instructions") {
		t.Fatalf("undo rollback did not restore v2 SOUL.md: %q", backend.workspace.Agents[1].Agent.Instructions)
	}
	if !strings.Contains(backend.workspace.Agents[1].Memory.Memory, "V2 polluted memory line") {
		t.Fatalf("undo rollback did not restore v2 MEMORY.md: %q", backend.workspace.Agents[1].Memory.Memory)
	}

	// Test CAS deduplication & retention GC.
	recoveryDir := svc.RecoveryDirForOwner("ten_demo", "act_owner")
	countBlobs := func() int {
		n := 0
		_ = filepath.WalkDir(filepath.Join(recoveryDir, "blobs"), func(_ string, d os.DirEntry, err error) error {
			if err == nil && !d.IsDir() && strings.HasSuffix(d.Name(), ".blob") {
				n++
			}
			return nil
		})
		return n
	}

	// Capture baseline manual snapshot of current state, then capture a second
	// identical manual snapshot and prove zero extra CAS blobs are created.
	now = now.Add(time.Minute)
	if _, err := svc.CreateManualSnapshot(ctx, "acc_owner", "ten_demo", "Baseline after undo", ""); err != nil {
		t.Fatalf("CreateManualSnapshot baseline failed: %v", err)
	}
	blobsBeforeDup := countBlobs()
	now = now.Add(time.Minute)
	dupManual, err := svc.CreateManualSnapshot(ctx, "acc_owner", "ten_demo", "Duplicate manual", "")
	if err != nil {
		t.Fatalf("CreateManualSnapshot dup failed: %v", err)
	}
	if countBlobs() != blobsBeforeDup {
		t.Fatalf("CAS deduplication failed: blobs grew from %d to %d on identical workspace", blobsBeforeDup, countBlobs())
	}

	// Pin v1Snap, add unique snapshots beyond MaxSnapshots (20), verify pinned survives and unreferenced blobs are GC'd.
	pinnedTrue := true
	if _, err := svc.UpdateSnapshot(ctx, "acc_owner", "ten_demo", v1Snap.Summary.ID, nil, &pinnedTrue); err != nil {
		t.Fatalf("pin v1Snap failed: %v", err)
	}
	minMax := MinMaxSnapshots
	if _, err := svc.UpdateSettings(ctx, "acc_owner", "ten_demo", PolicyPatch{MaxSnapshots: &minMax}); err != nil {
		t.Fatalf("UpdateSettings MaxSnapshots failed: %v", err)
	}
	for i := 0; i < MinMaxSnapshots+5; i++ {
		now = now.Add(time.Minute)
		backend.mu.Lock()
		backend.workspace.Agents[1].Agent.Instructions = "Unique iteration " + string(rune('A'+(i%26))) + " " + now.Format(time.RFC3339)
		backend.mu.Unlock()
		if _, err := svc.CreateManualSnapshot(ctx, "acc_owner", "ten_demo", "Iter", ""); err != nil {
			t.Fatalf("snapshot iter %d: %v", i, err)
		}
	}

	page, err := svc.ListSnapshots(ctx, "acc_owner", "ten_demo", SnapshotListFilter{Limit: 100})
	if err != nil {
		t.Fatalf("ListSnapshots failed: %v", err)
	}
	if page.TotalCount > MinMaxSnapshots {
		t.Fatalf("expected retention pruning to cap snapshots at %d, got %d", MinMaxSnapshots, page.TotalCount)
	}
	if _, err := svc.GetSnapshotDetail(ctx, "acc_owner", "ten_demo", v1Snap.Summary.ID); err != nil {
		t.Fatalf("pinned snapshot v1Snap was wrongly pruned: %v", err)
	}
	// Delete dupManual if still present and verify unreferenced blobs stay clean.
	_ = svc.DeleteSnapshot(ctx, "acc_owner", "ten_demo", dupManual.Summary.ID)
	referenced := map[string]struct{}{}
	allAfter, _ := readSnapshotIndex(recoveryDir)
	for _, s := range allAfter {
		m, mErr := GetSnapshot(recoveryDir, s.ID)
		if mErr != nil {
			continue
		}
		for _, e := range m.Entries {
			referenced[e.ContentSHA256] = struct{}{}
			if e.StructuredSHA256 != "" {
				referenced[e.StructuredSHA256] = struct{}{}
			}
		}
	}
	if countBlobs() != len(referenced) {
		t.Fatalf("blob GC left orphan blobs: disk=%d referenced=%d", countBlobs(), len(referenced))
	}
}

func TestVaultMirror_PathTraversalAndSymlinkContainment(t *testing.T) {
	t.Parallel()
	badPaths := []string{
		"",
		"../etc/passwd",
		"agents/../../secret",
		"/abs/path.md",
		`C:\Windows\win.ini`,
		"agents/writer/./SOUL.md",
		"agents/writer\x00/SOUL.md",
	}
	for _, p := range badPaths {
		if _, err := ValidateRelativePath(p); err == nil {
			t.Errorf("expected ValidateRelativePath(%q) to fail", p)
		}
	}

	dir := t.TempDir()
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
		t.Fatalf("write outside: %v", err)
	}
	mirrorDir := filepath.Join(dir, "mirror")
	if err := os.MkdirAll(mirrorDir, 0o700); err != nil {
		t.Fatalf("mkdir mirror: %v", err)
	}
	linkPath := filepath.Join(mirrorDir, "escape.md")
	if err := os.Symlink(outside, linkPath); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if _, err := readContainedFile(mirrorDir, "escape.md", MaxMirrorFileReadBytes); err == nil {
		t.Fatalf("expected os.OpenRoot to block reading symlink escaping mirrorDir")
	}
}

func TestVaultMirror_OutOfBandNightlyDreamingDetection(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 13, 3, 0, 0, 0, time.UTC)
	backend := newFakeWorkspace()
	svc, _, _ := newTestService(t, backend, func() time.Time { return now })
	ctx := context.Background()

	if _, err := svc.SyncNow(ctx, "acc_owner", "ten_demo"); err != nil {
		t.Fatalf("initial SyncNow: %v", err)
	}

	// Simulate Nightly Dreaming directly bumping proactive_guidelines in PG.
	now = now.Add(time.Hour)
	backend.mu.Lock()
	backend.workspace.RulesVersion = 5
	backend.workspace.Rules = append(backend.workspace.Rules, proactive.Rule{
		ID:      "pr_dream",
		Text:    "Learned from nightly dreaming",
		Status:  proactive.RuleShadow,
		Source:  proactive.RuleLearned,
		Mandate: proactive.MandateNone,
	})
	backend.mu.Unlock()

	if _, err := svc.GetStatus(ctx, "acc_owner", "ten_demo"); err != nil {
		t.Fatalf("GetStatus: %v", err)
	}
	page, err := svc.ListSnapshots(ctx, "acc_owner", "ten_demo", SnapshotListFilter{Trigger: string(TriggerNightlyDreaming)})
	if err != nil {
		t.Fatalf("ListSnapshots: %v", err)
	}
	if len(page.Items) != 1 {
		t.Fatalf("expected 1 nightly_dreaming snapshot captured on-demand, got %d", len(page.Items))
	}
}
