package ux

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
)

func TestScheduledSendRechecksAfterLookup(t *testing.T) {
	for _, op := range []string{"delete", "replace", "cancel"} {
		t.Run(op, func(t *testing.T) {
			now := time.Date(2026, 12, 25, 14, 0, 0, 0, time.UTC)
			dir := t.TempDir()
			s := NewSchedulerStore(dir, func() time.Time { return now })
			if _, err := s.PutScheduledSend("id", "a", "first", now); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			dispatched := 0
			s.TickScheduledSends(ctx, func(context.Context, string) (string, bool) {
				switch op {
				case "delete":
					if _, err := s.DeleteScheduledSend("id", "a"); err != nil {
						t.Fatal(err)
					}
				case "replace":
					if _, err := s.PutScheduledSend("id", "b", "second", now.Add(time.Hour)); err != nil {
						t.Fatal(err)
					}
				case "cancel":
					cancel()
				}
				return "idle", true
			}, func(context.Context, string, string) error { dispatched++; return nil })
			if dispatched != 0 {
				t.Errorf("dispatched %d stale messages", dispatched)
			}
			items := NewSchedulerStore(dir, nil).ListScheduledSends("")
			if op == "delete" && len(items) != 0 || op != "delete" && (len(items) != 1 || items[0].Status != "pending") {
				t.Errorf("unexpected persisted state: %+v", items)
			}
		})
	}
}

func TestScheduleReplacementDuringDispatch(t *testing.T) {
	s := NewSchedulerStore(t.TempDir(), time.Now)
	if _, err := s.PutScheduledSend("id", "a", "one", time.Time{}); err != nil {
		t.Fatal(err)
	}
	s.TickScheduledSends(t.Context(), func(context.Context, string) (string, bool) { return "idle", true }, func(context.Context, string, string) error {
		_, err := s.PutScheduledSend("id", "b", "two", time.Now().Add(time.Hour))
		return err
	})
	if items := s.ListScheduledSends("b"); len(items) != 1 || items[0].Status != "pending" {
		t.Errorf("replacement marked sent: %+v", items)
	}
	if _, err := s.ScheduleResume("a", "first", time.Now().Add(-time.Hour).Format(time.RFC3339), "", 0); err != nil {
		t.Fatal(err)
	}
	s.TickScheduledResumes(t.Context(), func(context.Context, string, string) error {
		_, err := s.ScheduleResume("a", "later", "", "", 300)
		return err
	})
	if s.resumes["a"].Status != "snoozed" {
		t.Errorf("replacement marked resumed: %+v", s.resumes["a"])
	}
}

func TestArchiveRestartAndFailedWrites(t *testing.T) {
	home, dir := t.TempDir(), t.TempDir()
	source := filepath.Join(home, "s.jsonl")
	mustWriteFile(t, source, "{\"type\":\"user\",\"sessionId\":\"s\",\"message\":{\"role\":\"user\",\"content\":\"first turn\"}}\n")
	opts := ArchiveStoreOptions{StateDir: dir, Transcript: transcript.NewEngine(transcript.EngineOptions{HomeDir: home, StateDir: dir})}
	store := NewArchiveStore(opts)
	entry, err := store.Archive(ArchiveCreateInput{Address: "a", Agent: "claude", SessionID: "s", SourcePath: source, Preview: "fallback"})
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []*ArchiveStore{store, NewArchiveStore(opts)} {
		page, err := s.ReadConversation(t.Context(), entry.ID, nil, 60, "")
		if err != nil || len(page.Items) != 1 || page.Items[0].Text != "first turn" {
			t.Errorf("lost transcript: %+v %v", page, err)
		}
	}
	store.filePath = dir
	if _, err := store.Archive(ArchiveCreateInput{Address: "b"}); err == nil || len(store.List(t.Context())) != 1 {
		t.Error("failed write changed archive")
	}
	if err := store.Delete(entry.ID); err == nil {
		t.Fatal("expected write failure")
	}
	if _, ok := store.Get(t.Context(), entry.ID); !ok {
		t.Error("failed delete lost entry")
	}
}

func TestRewindValidatesTargetBeforeUndoAndHandlesUnicode(t *testing.T) {
	repo := initTestGitRepo(t)
	store := NewShadowCheckpointStore(t.TempDir(), nil)
	cp, err := store.CreateCheckpoint(t.Context(), repo, "a", "turn", "", false)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := store.RestoreToMessage(t.Context(), repo, "b", cp.ID); !errors.Is(err, ErrCheckpointNotFound) {
		t.Fatal(err)
	}
	if points, _ := store.ListPoints(repo, "b"); len(points) != 0 {
		t.Errorf("wrong pane created undo point: %+v", points)
	}
	file := filepath.Join(repo, "\u6d4b\u8bd5.txt")
	mustWriteFile(t, file, "extra")
	_, undo, _, err := store.RestoreToMessage(t.Context(), repo, "a", cp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(file); !errors.Is(err, os.ErrNotExist) {
		t.Error("new file survived rewind")
	}
	if _, _, _, err = store.RestoreToMessage(t.Context(), repo, "a", undo.ID); err != nil {
		t.Fatal(err)
	}
	if raw, err := os.ReadFile(file); err != nil || string(raw) != "extra" {
		t.Fatalf("undo failed: %v", err)
	}
}

func TestBranchRequiresAnchor(t *testing.T) {
	_, err := BuildBranchPlan(BranchRequest{Address: "a", MessageID: "stale", Mode: BranchModeBefore, Items: []transcript.Item{{ID: "current"}}}, time.Now())
	if !errors.Is(err, ErrBranchAnchorNotFound) {
		t.Errorf("expected ErrBranchAnchorNotFound for missing anchor, got %v", err)
	}
}

func TestRewindRejectsSymlinkEscapeFailClosed(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}

	repo := initTestGitRepo(t)
	outside := t.TempDir()
	outsideTarget := filepath.Join(outside, "target.txt")
	outsideVictim := filepath.Join(outside, "victim.txt")
	mustWriteFile(t, outsideTarget, "outside-original\n")
	mustWriteFile(t, outsideVictim, "outside-victim\n")

	subDir := filepath.Join(repo, "sub")
	if err := os.MkdirAll(subDir, 0700); err != nil {
		t.Fatal(err)
	}
	mustWriteFile(t, filepath.Join(subDir, "target.txt"), "repo-v1\n")

	store := NewShadowCheckpointStore(t.TempDir(), nil)
	cp, err := store.CreateCheckpoint(t.Context(), repo, "a", "turn-1", "", false)
	if err != nil {
		t.Fatal(err)
	}

	// Add a benign file in repo to confirm fail-closed abort does not delete anything before failing.
	keepFile := filepath.Join(repo, "keep.txt")
	mustWriteFile(t, keepFile, "still-here\n")

	// Replace intermediate directory sub/ with a symlink pointing outside the repo.
	if err := os.RemoveAll(subDir); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, subDir); err != nil {
		t.Fatal(err)
	}

	if _, _, _, err := store.RestoreToMessage(t.Context(), repo, "a", cp.ID); !errors.Is(err, ErrUnsafeCheckpointPath) {
		t.Fatalf("expected ErrUnsafeCheckpointPath for intermediate symlink, got %v", err)
	}
	if raw, err := os.ReadFile(outsideTarget); err != nil || string(raw) != "outside-original\n" {
		t.Fatalf("outside target file was modified or removed: content=%q err=%v", string(raw), err)
	}
	if raw, err := os.ReadFile(outsideVictim); err != nil || string(raw) != "outside-victim\n" {
		t.Fatalf("outside victim file was modified or removed: content=%q err=%v", string(raw), err)
	}
	if raw, err := os.ReadFile(keepFile); err != nil || string(raw) != "still-here\n" {
		t.Fatalf("benign repo file was mutated on rejected rewind: content=%q err=%v", string(raw), err)
	}

	// Verify per-component confinement helper also rejects deletion/traversal through symlinks and .git.
	canonicalRepo, err := filepath.EvalSymlinks(repo)
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"sub/victim.txt", "../escape.txt", ".git/config", ".GIT/config", "/etc/passwd"} {
		if _, err := resolveContainedRepoPath(canonicalRepo, bad); !errors.Is(err, ErrUnsafeCheckpointPath) {
			t.Errorf("resolveContainedRepoPath(%q) = %v, want ErrUnsafeCheckpointPath", bad, err)
		}
	}

	// Replace sub/ with a real dir containing a leaf symlink pointing outside the repo.
	if err := os.Remove(subDir); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(subDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideTarget, filepath.Join(subDir, "target.txt")); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := store.RestoreToMessage(t.Context(), repo, "a", cp.ID); !errors.Is(err, ErrUnsafeCheckpointPath) {
		t.Fatalf("expected ErrUnsafeCheckpointPath for leaf symlink, got %v", err)
	}
	if raw, err := os.ReadFile(outsideTarget); err != nil || string(raw) != "outside-original\n" {
		t.Fatalf("outside target file was modified via leaf symlink: content=%q err=%v", string(raw), err)
	}

	// Remove the leaf symlink and verify normal rewind succeeds cleanly (including through a symlinked repo root).
	if err := os.Remove(filepath.Join(subDir, "target.txt")); err != nil {
		t.Fatal(err)
	}
	repoAlias := filepath.Join(t.TempDir(), "repo-link")
	if err := os.Symlink(repo, repoAlias); err != nil {
		t.Fatal(err)
	}
	cpAlias, err := store.CreateCheckpoint(t.Context(), repoAlias, "a", "turn-alias", "", false)
	if err != nil {
		t.Fatal(err)
	}
	mustWriteFile(t, filepath.Join(repo, "sub", "target.txt"), "repo-v2\n")
	if _, _, _, err := store.RestoreToMessage(t.Context(), repoAlias, "a", cpAlias.ID); err != nil {
		t.Fatalf("expected symlinked repo root rewind to succeed, got %v", err)
	}
	if _, _, _, err := store.RestoreToMessage(t.Context(), repo, "a", cp.ID); err != nil {
		t.Fatalf("expected clean rewind to succeed after removing symlink, got %v", err)
	}
	if raw, err := os.ReadFile(filepath.Join(subDir, "target.txt")); err != nil || string(raw) != "repo-v1\n" {
		t.Fatalf("expected target.txt restored to repo-v1, got %q err=%v", string(raw), err)
	}
}

func TestScheduleRestartDedup(t *testing.T) {
	now := time.Date(2026, 12, 25, 16, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	dir := t.TempDir()
	store := NewSchedulerStore(dir, clock)
	calls := 0
	dispatch := func(context.Context, string, string) error { calls++; return nil }
	idle := func(context.Context, string) (string, bool) { return "idle", true }
	if _, err := store.PutScheduledSend("job", "pane", "once", now); err != nil {
		t.Fatal(err)
	}
	store.TickScheduledSends(t.Context(), idle, dispatch)
	store = NewSchedulerStore(dir, clock)
	if _, err := store.PutScheduledSend("job", "pane", "once", now); err != nil {
		t.Fatal(err)
	}
	store.TickScheduledSends(t.Context(), idle, dispatch)
	if calls != 1 {
		t.Errorf("retried PUT sent %d times", calls)
	}
	calls = 0
	for i := 0; i < 2; i++ {
		store = NewSchedulerStore(dir, clock)
		if _, err := store.ScheduleResume("pane", "continue", now.Add(-time.Minute).Format(time.RFC3339), "", 0); err != nil {
			t.Fatal(err)
		}
		store.TickScheduledResumes(t.Context(), dispatch)
	}
	if calls != 1 {
		t.Errorf("restart bypassed cooldown, got %d resumes", calls)
	}
}
