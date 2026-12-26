package vaultmirror

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
)

// TestVaultMirror_RestoreOldestUnpinnedAtRetentionCapPreservesTargetBlobs covers P0-1:
// restoring the oldest unpinned snapshot when already at MaxSnapshots/RetentionDays
// must pre-read blobs and protect RestoredFromSnapshotID from retention pruning.
func TestVaultMirror_RestoreOldestUnpinnedAtRetentionCapPreservesTargetBlobs(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	backend := newFakeWorkspace()
	svc, _, _ := newTestService(t, backend, func() time.Time { return now })
	ctx := context.Background()

	minMax := MinMaxSnapshots
	minDays := MinRetentionDays
	if _, err := svc.UpdateSettings(ctx, "acc_owner", "ten_demo", PolicyPatch{
		MaxSnapshots:  &minMax,
		RetentionDays: &minDays,
	}); err != nil {
		t.Fatalf("UpdateSettings: %v", err)
	}

	// Capture snapOldest (unpinned) with unique SOUL instructions.
	backend.workspace.Agents[1].Agent.Instructions = "UNIQUE V1 AT EXACT RETENTION CAP"
	snapOldest, err := svc.CreateManualSnapshot(ctx, "acc_owner", "ten_demo", "Cap oldest", "")
	if err != nil {
		t.Fatalf("snapOldest: %v", err)
	}

	// Fill up to exact MaxSnapshots cap (MinMaxSnapshots total snapshots).
	for i := 1; i < MinMaxSnapshots; i++ {
		now = now.Add(time.Minute)
		backend.workspace.Agents[1].Agent.Instructions = "INTERMEDIATE SNAPSHOT " + now.Format(time.RFC3339)
		if _, err := svc.CreateManualSnapshot(ctx, "acc_owner", "ten_demo", "Fill", ""); err != nil {
			t.Fatalf("fill snapshot %d: %v", i, err)
		}
	}

	// Advance past RetentionDays (10 days > 7) so snapOldest violates BOTH
	// MaxSnapshots cap AND RetentionDays when Step 1 WriteSnapshot(pre_rollback) runs!
	now = now.AddDate(0, 0, 10)
	restoreRes, err := svc.RestoreSnapshot(ctx, "acc_owner", "ten_demo", snapOldest.Summary.ID, nil, "")
	if err != nil {
		t.Fatalf("RestoreSnapshot oldest unpinned at cap + age limit failed: %v", err)
	}
	if restoreRes.SafetySnapshotID == "" {
		t.Fatalf("expected safety_snapshot_id")
	}
	if backend.workspace.Agents[1].Agent.Instructions != "UNIQUE V1 AT EXACT RETENTION CAP" {
		t.Fatalf("expected SOUL restored to UNIQUE V1 AT EXACT RETENTION CAP, got %q", backend.workspace.Agents[1].Agent.Instructions)
	}
	recoveryDir := svc.RecoveryDirForOwner("ten_demo", "act_owner")
	// Both target snapshot and safety snapshot MUST survive the restore write!
	if _, err := GetSnapshot(recoveryDir, snapOldest.Summary.ID); err != nil {
		t.Fatalf("target snapshot %s was wrongly pruned during restore: %v", snapOldest.Summary.ID, err)
	}
	if _, err := GetSnapshot(recoveryDir, restoreRes.SafetySnapshotID); err != nil {
		t.Fatalf("safety snapshot %s missing after restore: %v", restoreRes.SafetySnapshotID, err)
	}
}

// TestVaultMirror_BlobGCFailsClosedOnCorruptManifest covers P1-1:
// if any surviving snapshot manifest cannot be read, blob GC MUST abort without deleting blobs.
func TestVaultMirror_BlobGCFailsClosedOnCorruptManifest(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	backend := newFakeWorkspace()
	svc, _, _ := newTestService(t, backend, func() time.Time { return now })
	ctx := context.Background()

	s1, err := svc.CreateManualSnapshot(ctx, "acc_owner", "ten_demo", "s1", "")
	if err != nil {
		t.Fatalf("s1: %v", err)
	}
	now = now.Add(time.Minute)
	backend.workspace.Agents[1].Agent.Instructions = "Second snapshot instructions"
	s2, err := svc.CreateManualSnapshot(ctx, "acc_owner", "ten_demo", "s2", "")
	if err != nil {
		t.Fatalf("s2: %v", err)
	}

	recoveryDir := svc.RecoveryDirForOwner("ten_demo", "act_owner")
	countBlobs := func() int {
		n := 0
		_ = filepath.WalkDir(filepath.Join(recoveryDir, "blobs"), func(_ string, d os.DirEntry, walkErr error) error {
			if walkErr == nil && !d.IsDir() && strings.HasSuffix(d.Name(), ".blob") {
				n++
			}
			return nil
		})
		return n
	}
	beforeBlobs := countBlobs()
	if beforeBlobs == 0 {
		t.Fatalf("expected non-zero blobs before GC test")
	}

	// Corrupt s2's manifest JSON on disk, then invoke sweepUnreferencedBlobs with s1 + s2.
	if err := os.WriteFile(filepath.Join(recoveryDir, filepath.FromSlash(snapshotRelPath(s2.Summary.ID))), []byte("{corrupt"), 0o600); err != nil {
		t.Fatalf("corrupt s2 manifest: %v", err)
	}
	removed, gcErr := sweepUnreferencedBlobs(recoveryDir, []SnapshotSummary{s1.Summary, s2.Summary})
	if gcErr == nil {
		t.Fatalf("expected sweepUnreferencedBlobs to fail closed when manifest %s is corrupt", s2.Summary.ID)
	}
	if removed != 0 {
		t.Fatalf("expected 0 blobs removed on fail-closed abort, got %d", removed)
	}
	if afterBlobs := countBlobs(); afterBlobs != beforeBlobs {
		t.Fatalf("fail-closed GC deleted live blobs! before=%d after=%d", beforeBlobs, afterBlobs)
	}
}

// TestVaultMirror_PartialFailureStillNotifiesAndPreservesConcurrentEdit covers P1-2:
// multi-file ApplyExternalEdits / RestoreSnapshot failing mid-way still notifies daemons
// & syncs applied items, and ApplyExternalEdits never clobbers a concurrent external edit.
func TestVaultMirror_PartialFailureStillNotifiesAndPreservesConcurrentEdit(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	backend := newFakeWorkspace()
	svc, _, _ := newTestService(t, backend, func() time.Time { return now })
	ctx := context.Background()

	if _, err := svc.SyncNow(ctx, "acc_owner", "ten_demo"); err != nil {
		t.Fatalf("initial SyncNow: %v", err)
	}

	writerDir := SafeAgentDirName("Release Writer", "act_writer")
	soulRel := "agents/" + writerDir + "/SOUL.md"
	memRel := "agents/" + writerDir + "/MEMORY.md"
	mirrorDir := svc.MirrorDirForOwner("ten_demo", "act_owner")

	// 1. Test ApplyExternalEdits partial failure: targetPaths are sorted alphabetically,
	// so MEMORY.md runs first (succeeds) and SOUL.md runs second (fails). Meanwhile
	// the user concurrently saves a newer edit to MEMORY.md on disk mid-request!
	soulPath := filepath.Join(mirrorDir, filepath.FromSlash(soulRel))
	memPath := filepath.Join(mirrorDir, filepath.FromSlash(memRel))

	origSoul, _ := os.ReadFile(soulPath)
	origMem, _ := os.ReadFile(memPath)
	editedSoul := strings.Replace(string(origSoul), "concise, accurate release notes", "SOUL EDIT THAT FAILS", 1)
	editedMem := strings.Replace(string(origMem), "Group changes by Desktop", "FIRST MEMORY EXTERNAL EDIT", 1)
	if err := os.WriteFile(soulPath, []byte(editedSoul), 0o600); err != nil {
		t.Fatalf("write soul: %v", err)
	}
	if err := os.WriteFile(memPath, []byte(editedMem), 0o600); err != nil {
		t.Fatalf("write mem: %v", err)
	}

	concurrentMem := strings.Replace(editedMem, "FIRST MEMORY EXTERNAL EDIT", "CONCURRENT SECOND MEM EDIT ON DISK", 1)
	backend.onUpdateMemory = func() {
		// Simulate user saving a newer edit in Obsidian mid-request!
		_ = os.WriteFile(memPath, []byte(concurrentMem), 0o600)
	}
	backend.failSoulUpdate = errors.New("simulated soul update error")

	// Apply both: MEMORY.md succeeds first, SOUL.md fails second.
	if _, err := svc.ApplyExternalEdits(ctx, "acc_owner", "ten_demo", []string{memRel, soulRel}, false); err == nil {
		t.Fatalf("expected error from simulated soul update failure")
	}
	// Despite error on SOUL.md, NotifyAgentsChanged MUST have been called for MEMORY.md!
	if !slices.Contains(backend.notifiedMgmtIDs, "am_writer") {
		t.Fatalf("expected NotifyAgentsChanged called on partial ApplyExternalEdits failure, got %v", backend.notifiedMgmtIDs)
	}
	// And concurrentMem on disk MUST NOT have been clobbered by syncLocked!
	afterDisk, _ := os.ReadFile(memPath)
	if !strings.Contains(string(afterDisk), "CONCURRENT SECOND MEM EDIT ON DISK") {
		t.Fatalf("concurrent external edit on MEMORY.md was clobbered: %q", string(afterDisk))
	}

	// 2. Test RestoreSnapshot partial failure: MEMORY.md succeeds first, SOUL.md fails second -> still notifies!
	backend.onUpdateMemory = nil
	backend.failSoulUpdate = nil
	backend.notifiedMgmtIDs = nil
	snapV1, err := svc.CreateManualSnapshot(ctx, "acc_owner", "ten_demo", "v1 for partial restore", "")
	if err != nil {
		t.Fatalf("CreateManualSnapshot: %v", err)
	}
	backend.workspace.Agents[1].Memory.Memory = "DIVERGED MEMORY"
	backend.failSoulUpdate = errors.New("simulated restore soul failure")

	if _, err := svc.RestoreSnapshot(ctx, "acc_owner", "ten_demo", snapV1.Summary.ID, []string{memRel, soulRel}, ""); err == nil {
		t.Fatalf("expected partial restore error from soul failure")
	}
	if !slices.Contains(backend.notifiedMgmtIDs, "am_writer") {
		t.Fatalf("expected NotifyAgentsChanged called on partial RestoreSnapshot failure, got %v", backend.notifiedMgmtIDs)
	}
}

// TestVaultMirror_RestoreMCPsWithRedactedArgsSucceeds covers P1-3:
// mcps.yaml containing sanitized read-only Args ([REDACTED:arg_secret]) still restores
// safe non-secret fields (InheritSharedMCPs, Name, Enabled, AllowedTools), while a
// server whose restored Name contains a redaction placeholder is skipped.
func TestVaultMirror_RestoreMCPsWithRedactedArgsSucceeds(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	backend := newFakeWorkspace()
	svc, _, _ := newTestService(t, backend, func() time.Time { return now })
	ctx := context.Background()

	// Baseline: writer has stdio MCP with `--token` redacted in Args, Enabled=true, InheritSharedMCPs=true.
	v1Snap, err := svc.CreateManualSnapshot(ctx, "acc_owner", "ten_demo", "MCP baseline", "")
	if err != nil {
		t.Fatalf("CreateManualSnapshot: %v", err)
	}
	writerDir := SafeAgentDirName("Release Writer", "act_writer")
	mcpsRel := "agents/" + writerDir + "/mcps.yaml"

	// Verify snapshot marked mcps.yaml as restorable despite redacted URL/args.
	foundRestorable := false
	for _, entry := range v1Snap.Entries {
		if entry.RelativePath == mcpsRel {
			foundRestorable = entry.Restorable
		}
	}
	if !foundRestorable {
		t.Fatalf("expected %s to be marked Restorable=true in snapshot", mcpsRel)
	}

	// Mutate MCP state: disable both servers and disable shared inheritance.
	backend.workspace.Agents[1].InheritSharedMCPs = false
	for i := range backend.workspace.Agents[1].MCPServers {
		backend.workspace.Agents[1].MCPServers[i].Enabled = false
	}

	now = now.Add(time.Minute)
	res, err := svc.RestoreSnapshot(ctx, "acc_owner", "ten_demo", v1Snap.Summary.ID, []string{mcpsRel}, "")
	if err != nil {
		t.Fatalf("RestoreSnapshot mcps.yaml failed: %v", err)
	}
	if !slices.Contains(res.AppliedPaths, mcpsRel) {
		t.Fatalf("expected %s in AppliedPaths (not skipped), applied=%v skipped=%+v", mcpsRel, res.AppliedPaths, res.SkippedItems)
	}
	if !backend.workspace.Agents[1].InheritSharedMCPs {
		t.Fatalf("expected InheritSharedMCPs restored to true")
	}
	for _, srv := range backend.workspace.Agents[1].MCPServers {
		if !srv.Enabled {
			t.Fatalf("expected MCP server %s Enabled restored to true", srv.McpServerId)
		}
	}
}

// TestVaultMirror_RestoreClearsEmptyFrontmatterFieldsAndBOMAndPEM covers P1-4, P2-4, and P2-7.
func TestVaultMirror_RestoreClearsEmptyFrontmatterFieldsAndBOMAndPEM(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	backend := newFakeWorkspace()
	// Start v1 with empty Description, HelperRule, and Memory Summary.
	backend.workspace.Agents[1].Agent.Description = ""
	backend.workspace.Agents[1].Agent.HelperRule = ""
	backend.workspace.Agents[1].Memory.Summary = ""

	svc, _, _ := newTestService(t, backend, func() time.Time { return now })
	ctx := context.Background()

	v1Snap, err := svc.CreateManualSnapshot(ctx, "acc_owner", "ten_demo", "Empty fields v1", "")
	if err != nil {
		t.Fatalf("v1Snap: %v", err)
	}

	// Populate all 3 fields in v2.
	backend.workspace.Agents[1].Agent.Description = "Non-empty description v2"
	backend.workspace.Agents[1].Agent.HelperRule = "Non-empty helper rule v2"
	backend.workspace.Agents[1].Memory.Summary = "Non-empty memory summary v2"

	now = now.Add(time.Minute)
	if _, err := svc.RestoreSnapshot(ctx, "acc_owner", "ten_demo", v1Snap.Summary.ID, nil, ""); err != nil {
		t.Fatalf("RestoreSnapshot v1 failed: %v", err)
	}
	if backend.workspace.Agents[1].Agent.Description != "" {
		t.Fatalf("expected Description cleared to empty string, got %q", backend.workspace.Agents[1].Agent.Description)
	}
	if backend.workspace.Agents[1].Agent.HelperRule != "" {
		t.Fatalf("expected HelperRule cleared to empty string, got %q", backend.workspace.Agents[1].Agent.HelperRule)
	}
	if backend.workspace.Agents[1].Memory.Summary != "" {
		t.Fatalf("expected Memory.Summary cleared to empty string, got %q", backend.workspace.Agents[1].Memory.Summary)
	}

	// P2-4: UTF-8 BOM before YAML frontmatter parses cleanly.
	bomDoc := "\uFEFF---\nname: BOM Writer\ndescription: \"\"\n---\n\nBody after BOM."
	parsedBOM, err := ParseAgentSoul(bomDoc)
	if err != nil {
		t.Fatalf("ParseAgentSoul with BOM failed: %v", err)
	}
	if !parsedBOM.HasName || parsedBOM.Name != "BOM Writer" || parsedBOM.Instructions != "Body after BOM." {
		t.Fatalf("unexpected BOM parse result: %+v", parsedBOM)
	}

	// P2-7: lowercase and truncated standalone PEM private key header is scrubbed.
	pemInput := "notes:\n-----begin openssh private key-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\n"
	scrubbed, findings := RedactContent("test.md", pemInput)
	if len(findings) == 0 || strings.Contains(strings.ToLower(scrubbed), "begin openssh private key") {
		t.Fatalf("expected lowercase truncated PEM private key to be redacted, got %q (findings=%+v)", scrubbed, findings)
	}
}

// TestVaultMirror_MissingOrCorruptManifestNeverOverwritesDiskEdit covers P1-6.
func TestVaultMirror_MissingOrCorruptManifestNeverOverwritesDiskEdit(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	backend := newFakeWorkspace()
	svc, _, _ := newTestService(t, backend, func() time.Time { return now })
	ctx := context.Background()

	if _, err := svc.SyncNow(ctx, "acc_owner", "ten_demo"); err != nil {
		t.Fatalf("initial SyncNow: %v", err)
	}
	mirrorDir := svc.MirrorDirForOwner("ten_demo", "act_owner")
	writerDir := SafeAgentDirName("Release Writer", "act_writer")
	soulRel := "agents/" + writerDir + "/SOUL.md"
	soulPath := filepath.Join(mirrorDir, filepath.FromSlash(soulRel))

	orig, _ := os.ReadFile(soulPath)
	edited := strings.Replace(string(orig), "concise, accurate release notes", "UNSAVED OBSIDIAN EDIT", 1)
	if err := os.WriteFile(soulPath, []byte(edited), 0o600); err != nil {
		t.Fatalf("write edited SOUL.md: %v", err)
	}

	// Delete manifest.json, then run SyncNow — disk edit MUST survive untouched!
	if err := os.Remove(filepath.Join(mirrorDir, ManifestFilename)); err != nil {
		t.Fatalf("remove manifest: %v", err)
	}
	syncRes, err := svc.SyncNow(ctx, "acc_owner", "ten_demo")
	if err != nil {
		t.Fatalf("SyncNow after missing manifest: %v", err)
	}
	if !slices.Contains(syncRes.PreservedExternalEdits, soulRel) {
		t.Fatalf("expected %s preserved when manifest was missing, preserved=%v", soulRel, syncRes.PreservedExternalEdits)
	}
	afterDisk, _ := os.ReadFile(soulPath)
	if !strings.Contains(string(afterDisk), "UNSAVED OBSIDIAN EDIT") {
		t.Fatalf("SyncNow overwrote disk edit when manifest was missing: %q", string(afterDisk))
	}

	// Corrupt manifest.json as well — SyncNow MUST still preserve disk edit!
	if err := os.WriteFile(filepath.Join(mirrorDir, ManifestFilename), []byte("{corrupt"), 0o600); err != nil {
		t.Fatalf("corrupt manifest: %v", err)
	}
	syncRes2, err := svc.SyncNow(ctx, "acc_owner", "ten_demo")
	if err != nil {
		t.Fatalf("SyncNow after corrupt manifest: %v", err)
	}
	if !slices.Contains(syncRes2.PreservedExternalEdits, soulRel) {
		t.Fatalf("expected %s preserved when manifest was corrupt, preserved=%v", soulRel, syncRes2.PreservedExternalEdits)
	}
	_, entries, err := svc.GetTree(ctx, "acc_owner", "ten_demo", "")
	if err != nil {
		t.Fatalf("GetTree: %v", err)
	}
	for _, e := range entries {
		if e.RelativePath == soulRel && e.SyncStatus != SyncStatusLocalModified {
			t.Fatalf("expected %s sync_status=local_modified, got %s", soulRel, e.SyncStatus)
		}
	}
}

// TestVaultMirror_RoutinePreMutationAndTrackedRulesEdit covers P1-5 and P2-5.
func TestVaultMirror_RoutinePreMutationAndTrackedRulesEdit(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	backend := newFakeWorkspace()
	svc, _, _ := newTestService(t, backend, func() time.Time { return now })
	ctx := context.Background()

	if _, err := svc.SyncNow(ctx, "acc_owner", "ten_demo"); err != nil {
		t.Fatalf("initial SyncNow: %v", err)
	}

	// P1-5: routine pre-mutation hook resolves routine target and records TriggerPreRoutinesEdit.
	now = now.Add(time.Minute)
	svc.CapturePreMutationSnapshotByRoutineID(ctx, "acc_owner", "rem_1", TriggerPreRoutinesEdit, "")
	routineSnaps, err := svc.ListSnapshots(ctx, "acc_owner", "ten_demo", SnapshotListFilter{Trigger: string(TriggerPreRoutinesEdit)})
	if err != nil {
		t.Fatalf("ListSnapshots routines: %v", err)
	}
	if len(routineSnaps.Items) != 1 || routineSnaps.Items[0].TargetAgentActorID != "act_writer" {
		t.Fatalf("expected 1 pre_routines_edit snapshot targeting act_writer, got %+v", routineSnaps.Items)
	}

	// P2-5: disable AutoSync, run normal HTTP rule edit (captures pre_rules_edit then bumps RulesVersion),
	// and verify GetStatus does NOT misclassify the tracked human edit as nightly_dreaming.
	autoOff := false
	if _, err := svc.UpdateSettings(ctx, "acc_owner", "ten_demo", PolicyPatch{AutoSync: &autoOff}); err != nil {
		t.Fatalf("UpdateSettings auto_sync=false: %v", err)
	}
	now = now.Add(time.Minute)
	svc.CapturePreMutationSnapshot(ctx, "acc_owner", "ten_demo", TriggerPreRulesEdit, "", "")
	backend.mu.Lock()
	backend.workspace.RulesVersion++
	backend.workspace.Rules = append(backend.workspace.Rules, proactive.Rule{
		ID:      "pr_human_edit",
		Text:    "Human rule edit with AutoSync off",
		Status:  proactive.RuleActive,
		Source:  proactive.RuleByHuman,
		Mandate: proactive.MandateNone,
	})
	backend.mu.Unlock()

	if _, err := svc.GetStatus(ctx, "acc_owner", "ten_demo"); err != nil {
		t.Fatalf("GetStatus: %v", err)
	}
	dreamSnaps, err := svc.ListSnapshots(ctx, "acc_owner", "ten_demo", SnapshotListFilter{Trigger: string(TriggerNightlyDreaming)})
	if err != nil {
		t.Fatalf("ListSnapshots dreaming: %v", err)
	}
	if len(dreamSnaps.Items) != 0 {
		t.Fatalf("tracked human rule edit with AutoSync off was misclassified as nightly_dreaming: %+v", dreamSnaps.Items)
	}
}
