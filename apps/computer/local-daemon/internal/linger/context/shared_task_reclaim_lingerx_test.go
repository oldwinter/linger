package lingercontext

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestUnlinkAndPruneSharedTaskLinksForTargetProtectsRealFilesAndRepointedLinks(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	dbPath := filepath.Join(root, "context-views.sqlite")
	viewsRoot := filepath.Join(root, "context-views")
	store, err := OpenViewStore(dbPath, viewsRoot, nil)
	if err != nil {
		t.Fatalf("OpenViewStore: %v", err)
	}
	t.Cleanup(func() {
		_ = store.Close()
		_ = removeGeneration(viewsRoot)
	})

	tasksRoot := filepath.Join(root, "task-workspaces", "tenants", "t1", "agents", "a1", "rooms", "r1", "tasks")
	removedTaskDir := filepath.Join(tasksRoot, "workitem_old")
	otherTaskDir := filepath.Join(tasksRoot, "workitem_other")
	if err := os.MkdirAll(otherTaskDir, 0o700); err != nil {
		t.Fatalf("mkdir otherTaskDir: %v", err)
	}

	assistantsDir := filepath.Join(root, "Assistants", "Researcher", "playground")
	if err := os.MkdirAll(assistantsDir, 0o700); err != nil {
		t.Fatalf("mkdir assistantsDir: %v", err)
	}

	// 1. Valid daemon-registered symlink pointing to removedTaskDir (already trashed/deleted).
	validLink := filepath.Join(assistantsDir, "workitem_old")
	if err := os.Symlink(removedTaskDir, validLink); err != nil {
		t.Fatalf("symlink validLink: %v", err)
	}

	// 2. Adversarial: registered link_path was replaced by a real user file in ~/LingerX/Assistants/.
	realFileLink := filepath.Join(assistantsDir, "workitem_old_real_file")
	if err := os.WriteFile(realFileLink, []byte("precious user notes"), 0o600); err != nil {
		t.Fatalf("write realFileLink: %v", err)
	}

	// 3. Adversarial: registered link_path was replaced by a real user directory.
	realDirLink := filepath.Join(assistantsDir, "workitem_old_real_dir")
	if err := os.MkdirAll(realDirLink, 0o700); err != nil {
		t.Fatalf("mkdir realDirLink: %v", err)
	}
	realDirChild := filepath.Join(realDirLink, "report.md")
	if err := os.WriteFile(realDirChild, []byte("precious report"), 0o600); err != nil {
		t.Fatalf("write realDirChild: %v", err)
	}

	// 4. Adversarial: symlink repointed to a different directory.
	repointedLink := filepath.Join(assistantsDir, "workitem_old_repointed")
	if err := os.Symlink(otherTaskDir, repointedLink); err != nil {
		t.Fatalf("symlink repointedLink: %v", err)
	}

	// 5. Active execution key link must be skipped and kept intact.
	activeLink := filepath.Join(assistantsDir, "workitem_old_active")
	if err := os.Symlink(removedTaskDir, activeLink); err != nil {
		t.Fatalf("symlink activeLink: %v", err)
	}

	insert := func(key, taskID, linkPath, targetPath string) {
		t.Helper()
		if _, err := store.db.Exec(
			`INSERT INTO shared_task_links(execution_context_key, task_id, link_path, target_path) VALUES(?, ?, ?, ?)`,
			key, taskID, linkPath, targetPath,
		); err != nil {
			t.Fatalf("insert shared_task_links(%s): %v", key, err)
		}
	}
	insert("ctx-valid", "workitem_old", validLink, removedTaskDir)
	insert("ctx-real-file", "workitem_old", realFileLink, removedTaskDir)
	insert("ctx-real-dir", "workitem_old", realDirLink, removedTaskDir)
	insert("ctx-repointed", "workitem_old", repointedLink, removedTaskDir)
	insert("ctx-active", "workitem_old", activeLink, removedTaskDir)

	// Mark ctx-active as in-flight Ensure.
	store.ensureMu.Lock()
	store.inFlightEnsure["ctx-active"] = 1
	store.ensureMu.Unlock()
	defer func() {
		store.ensureMu.Lock()
		delete(store.inFlightEnsure, "ctx-active")
		store.ensureMu.Unlock()
	}()

	// A task can be recreated between the move and the registry cleanup.
	if err := os.MkdirAll(removedTaskDir, 0o700); err != nil {
		t.Fatal(err)
	}
	restored, err := store.UnlinkAndPruneSharedTaskLinksForTarget(t.Context(), removedTaskDir)
	if err != nil || restored.UnlinkedSymlinks != 0 || restored.PrunedRows != 0 {
		t.Fatalf("lost restored task links: %+v (%v)", restored, err)
	}
	if err := os.Remove(removedTaskDir); err != nil {
		t.Fatal(err)
	}

	report, err := store.UnlinkAndPruneSharedTaskLinksForTarget(context.Background(), removedTaskDir)
	if err != nil {
		t.Fatalf("UnlinkAndPruneSharedTaskLinksForTarget: %v", err)
	}
	if report.UnlinkedSymlinks != 1 || report.PrunedRows != 1 {
		t.Fatalf("unexpected report: %+v (want unlinked=1 pruned=1)", report)
	}
	if report.SkippedActive != 1 {
		t.Fatalf("expected SkippedActive=1, got %+v", report)
	}
	if report.SkippedUnsafe != 3 {
		t.Fatalf("expected SkippedUnsafe=3, got %+v", report)
	}

	if _, err := os.Lstat(validLink); !os.IsNotExist(err) {
		t.Fatalf("validLink should have been unlinked, stat err=%v", err)
	}
	if data, err := os.ReadFile(realFileLink); err != nil || string(data) != "precious user notes" {
		t.Fatalf("realFileLink must stay intact: data=%q err=%v", string(data), err)
	}
	if data, err := os.ReadFile(realDirChild); err != nil || string(data) != "precious report" {
		t.Fatalf("realDirChild must stay intact: data=%q err=%v", string(data), err)
	}
	if _, err := os.Lstat(repointedLink); err != nil {
		t.Fatalf("repointedLink must stay intact: %v", err)
	}
	if _, err := os.Lstat(activeLink); err != nil {
		t.Fatalf("activeLink must stay intact: %v", err)
	}
}

func TestContextViewReclaimKeepsSQLiteRowsAndTransparentlyRematerializesProjectionsOnResume(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	dbPath := filepath.Join(root, "context-views.sqlite")
	viewsRoot := filepath.Join(root, "context-views")
	content := newTestContent(t)

	store, err := OpenViewStore(dbPath, viewsRoot, nil)
	if err != nil {
		t.Fatalf("OpenViewStore: %v", err)
	}
	t.Cleanup(func() {
		_ = store.Close()
		_ = removeGeneration(viewsRoot)
	})

	visibleDir := filepath.Join(root, "Assistants", "ResumeBot")
	if err := os.MkdirAll(visibleDir, 0o700); err != nil {
		t.Fatalf("mkdir visibleDir: %v", err)
	}
	store.SetAssistantWorkspaceResolver(func(string) (string, error) {
		return visibleDir, nil
	})

	skillFile := content.file("skill.md", []byte("# Skill instructions\n"))
	memoryFile := content.file("notes.md", []byte("# Remembered facts\n"))
	mappings := []Mapping{
		{Kind: "memory", TargetPath: ".agents/skills", Access: "read_only", Files: []FileInput{skillFile}},
		{Kind: "memory", TargetPath: "memory", Access: "read_only", Files: []FileInput{memoryFile}},
		{Kind: "playground", TargetPath: "playground", Access: "read_write"},
	}
	ref := content.publish(t, "ctx-resume-1", "runtime-1", mappings, nil, nil)
	source := ContentSource{ContentURL: content.url()}
	first, err := store.Ensure(t.Context(), testRequest("ctx-resume-1", ref), source)
	if err != nil {
		t.Fatalf("initial Ensure: %v", err)
	}

	// Simulate Tier 2 context_views_reclaimable removing re-materializable
	// read-only projections (.agents/skills, memory) and agent caches while
	// keeping SQLite rows (context_views_v3, assistant_visible_workspaces) intact.
	for _, rel := range []string{".agents/skills", "memory"} {
		target := filepath.Join(first.WorkspacePath, rel)
		_ = filepath.WalkDir(target, func(p string, d os.DirEntry, walkErr error) error {
			if walkErr == nil && d.IsDir() {
				_ = os.Chmod(p, 0o700)
			}
			return nil
		})
		if err := os.RemoveAll(target); err != nil {
			t.Fatalf("remove %s: %v", rel, err)
		}
	}

	// Verify SQLite metadata rows remain intact.
	var cvCount, avCount int
	if err := store.db.QueryRow(`SELECT COUNT(*) FROM context_views_v3 WHERE execution_context_key=?`, "ctx-resume-1").Scan(&cvCount); err != nil || cvCount != 1 {
		t.Fatalf("context_views_v3 row must stay intact: count=%d err=%v", cvCount, err)
	}
	if err := store.db.QueryRow(`SELECT COUNT(*) FROM assistant_visible_workspaces WHERE execution_context_key=?`, "ctx-resume-1").Scan(&avCount); err != nil || avCount != 1 {
		t.Fatalf("assistant_visible_workspaces row must stay intact: count=%d err=%v", avCount, err)
	}

	// validateReadyWorkspace should report projection_missing (safe rebuild, nil err).
	record, err := store.read(t.Context(), "ctx-resume-1")
	if err != nil {
		t.Fatalf("read record: %v", err)
	}
	rebuildReason, _, valErr := store.validateReadyWorkspace(record)
	if valErr != nil || rebuildReason != "projection_missing" {
		t.Fatalf("validateReadyWorkspace = (%q, %v), want (projection_missing, nil)", rebuildReason, valErr)
	}

	// Reopening / calling Ensure on the same View transparently re-materializes projections.
	resumed, err := store.Ensure(t.Context(), testRequest("ctx-resume-1", ref), source)
	if err != nil {
		t.Fatalf("resumed Ensure after reclaim: %v", err)
	}
	if resumed.VisibleWorkspacePath != visibleDir {
		t.Fatalf("VisibleWorkspacePath changed across resume: got %q want %q", resumed.VisibleWorkspacePath, visibleDir)
	}
	requireContent(t, filepath.Join(resumed.WorkspacePath, ".agents/skills/skill.md"), "# Skill instructions\n")
	requireContent(t, filepath.Join(resumed.WorkspacePath, "memory/notes.md"), "# Remembered facts\n")
}
