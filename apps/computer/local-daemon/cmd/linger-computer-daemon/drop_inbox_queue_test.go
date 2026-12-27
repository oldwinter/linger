package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/storagemanager"
)

func isCommittedDropInboxQueueEntry(entry os.DirEntry) bool {
	if entry == nil || entry.IsDir() || !entry.Type().IsRegular() {
		return false
	}
	name := entry.Name()
	return !strings.HasPrefix(name, ".") && strings.HasSuffix(name, ".json")
}

func listDropInboxQueueEntriesInRoot(queueRoot *os.Root) ([]os.DirEntry, error) {
	dir, err := queueRoot.Open(".")
	if err != nil {
		return nil, err
	}
	entries, readErr := dir.ReadDir(-1)
	closeErr := dir.Close()
	if readErr != nil {
		return nil, errors.Join(readErr, closeErr)
	}
	if closeErr != nil {
		return nil, closeErr
	}
	return entries, nil
}

func listCommittedDropInboxQueueEntriesInRoot(queueRoot *os.Root) ([]os.DirEntry, error) {
	entries, err := listDropInboxQueueEntriesInRoot(queueRoot)
	if err != nil {
		return nil, err
	}
	committed := make([]os.DirEntry, 0, len(entries))
	for _, entry := range entries {
		if isCommittedDropInboxQueueEntry(entry) {
			committed = append(committed, entry)
		}
	}
	return committed, nil
}

// readCommittedDropInboxQueueFiles opens queueDir via os.OpenRoot and reads
// committed regular non-dotfile *.json entries via queueRoot.ReadFile, which
// uses Windows Openat with FILE_SHARE_DELETE to avoid sharing-violation races
// with atomic rename handles.
func readCommittedDropInboxQueueFiles(queueDir string) ([]os.DirEntry, map[string][]byte, error) {
	queueRoot, err := os.OpenRoot(queueDir)
	if err != nil {
		return nil, nil, err
	}
	defer queueRoot.Close()

	committed, err := listCommittedDropInboxQueueEntriesInRoot(queueRoot)
	if err != nil {
		return nil, nil, err
	}
	payloads := make(map[string][]byte, len(committed))
	for _, entry := range committed {
		raw, err := queueRoot.ReadFile(entry.Name())
		if err != nil {
			return nil, nil, fmt.Errorf("read committed drop queue trigger %q: %w", entry.Name(), err)
		}
		payloads[entry.Name()] = raw
	}
	return committed, payloads, nil
}

func newTestValidDropBatch(t *testing.T, agentID, seed string) storagemanager.DropBatchEvent {
	t.Helper()
	sum := sha256.Sum256([]byte(seed))
	hexSHA := hex.EncodeToString(sum[:])
	wsDir := filepath.Join(t.TempDir(), "ws")
	return storagemanager.DropBatchEvent{
		AgentID:      agentID,
		WorkspaceDir: wsDir,
		InboxDir:     filepath.Join(wsDir, "Inbox"),
		OutboxDir:    filepath.Join(wsDir, "Outbox"),
		Rules:        storagemanager.DefaultDropRules(),
		PolicyGuard: storagemanager.DropPolicyGuard{
			TrustClassification:   storagemanager.TrustClassificationExternalUntrustedFile,
			RequireTierCForWrites: true,
			ForbidConfigMutation:  true,
			ForbidBypassApproval:  true,
		},
		Files: []storagemanager.DroppedFileItem{{
			Name:                "file-" + seed + ".txt",
			RelativeInboxPath:   "Inbox/file-" + seed + ".txt",
			SizeBytes:           int64(len(seed)),
			SHA256:              hexSHA,
			TrustClassification: storagemanager.TrustClassificationExternalUntrustedFile,
		}},
		BatchSHA256:  hexSHA,
		DispatchedAt: time.Now().UTC(),
	}
}

func TestListCommittedDropInboxQueueEntriesIgnoresDotfilesTempFilesAndDirs(t *testing.T) {
	queueDir := t.TempDir()
	for _, dirName := range []string{"subdir", "tricky.json"} {
		if err := os.Mkdir(filepath.Join(queueDir, dirName), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, fileName := range []string{
		".drop-batch.2855602b93dffc5c.tmp",
		".hidden.json",
		"notes.txt",
		"partial.json.tmp",
		"agent-1-0123456789abcdef.json",
	} {
		if err := os.WriteFile(filepath.Join(queueDir, fileName), []byte(`{"ok":true}`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(
		filepath.Join(queueDir, "agent-1-0123456789abcdef.json"),
		filepath.Join(queueDir, "symlink-trigger.json"),
	); err != nil && runtime.GOOS != "windows" {
		t.Fatalf("create symlink fixture: %v", err)
	}

	committed, payloads, err := readCommittedDropInboxQueueFiles(queueDir)
	if err != nil {
		t.Fatalf("readCommittedDropInboxQueueFiles: %v", err)
	}
	if len(committed) != 1 || committed[0].Name() != "agent-1-0123456789abcdef.json" {
		names := make([]string, 0, len(committed))
		for _, e := range committed {
			names = append(names, e.Name())
		}
		t.Fatalf("expected only committed regular json trigger, got %v", names)
	}
	if string(payloads["agent-1-0123456789abcdef.json"]) != `{"ok":true}` {
		t.Fatalf("unexpected payload: %q", string(payloads["agent-1-0123456789abcdef.json"]))
	}
}

func TestDaemonDropBatchDispatcherAtomicCommitCleanupAndPinnedIdentity(t *testing.T) {
	t.Run("success leaves zero temp files and cleans temp on cancel or rename failure", func(t *testing.T) {
		stateDir := t.TempDir()
		cfg := computerconfig.Config{
			StateDirectory:                stateDir,
			AssistantWorkspacesInstanceID: "inst-atomic-check",
		}
		dispatch := newDaemonDropBatchDispatcher(cfg, func() *daemon.Daemon { return nil }, slog.New(slog.NewTextHandler(io.Discard, nil)))
		batch := newTestValidDropBatch(t, "agent-atomic", "seed-1")
		if err := dispatch(context.Background(), batch); err != nil {
			t.Fatalf("dispatch: %v", err)
		}

		queueDir, err := daemonDropInboxQueueDir(stateDir, cfg.AssistantWorkspacesInstanceID)
		if err != nil {
			t.Fatal(err)
		}
		queueRoot, err := openValidatedDropInboxQueueRoot(queueDir)
		if err != nil {
			t.Fatal(err)
		}
		defer queueRoot.Close()

		wantTarget := fmt.Sprintf("%s-%s.json", batch.AgentID, batch.BatchSHA256[:16])
		entries, err := listDropInboxQueueEntriesInRoot(queueRoot)
		if err != nil {
			t.Fatal(err)
		}
		if len(entries) != 1 || entries[0].Name() != wantTarget {
			t.Fatalf("unexpected queue entries after commit: len=%d", len(entries))
		}

		// Context cancellation immediately before Rename removes temp file and
		// preserves context.Canceled for errors.Is.
		cancelledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		if err := writeDropInboxTriggerAtomically(
			cancelledCtx,
			queueRoot,
			"agent-cancelled-0123456789abcdef.json",
			[]byte(`{"cancelled":true}`+"\n"),
			nil,
		); !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
		entries, err = listDropInboxQueueEntriesInRoot(queueRoot)
		if err != nil || len(entries) != 1 {
			t.Fatalf("expected zero leaked temp files after cancel, got len=%d err=%v", len(entries), err)
		}

		// Failed Rename (destination is a directory) removes temp file.
		blockingDir := "agent-rename-fail-0123456789abcdef.json"
		if err := queueRoot.Mkdir(blockingDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := writeDropInboxTriggerAtomically(
			context.Background(),
			queueRoot,
			blockingDir,
			[]byte(`{"blocked":true}`+"\n"),
			nil,
		); err == nil {
			t.Fatal("expected rename onto directory to fail")
		}
		entries, err = listDropInboxQueueEntriesInRoot(queueRoot)
		if err != nil {
			t.Fatal(err)
		}
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), ".drop-batch.") || strings.HasSuffix(entry.Name(), ".tmp") {
				t.Fatalf("leaked temp file %q after rename failure", entry.Name())
			}
		}

		// Cleanup failure (other than ErrNotExist) is joined while preserving primary error identity.
		cancelCtx2, cancel2 := context.WithCancel(context.Background())
		var blockedTmp string
		err = writeDropInboxTriggerAtomically(
			cancelCtx2,
			queueRoot,
			"agent-cleanup-join-0123456789abcdef.json",
			[]byte(`{"join":true}`+"\n"),
			func(tmpName string) {
				blockedTmp = tmpName
				if rmErr := queueRoot.Remove(tmpName); rmErr != nil {
					t.Fatalf("remove staged temp in hook: %v", rmErr)
				}
				if mkErr := queueRoot.Mkdir(tmpName, 0o700); mkErr != nil {
					t.Fatalf("mkdir blocking cleanup dir: %v", mkErr)
				}
				if wrErr := queueRoot.WriteFile(filepath.Join(tmpName, "keep"), []byte("x"), 0o600); wrErr != nil {
					t.Fatalf("populate blocking cleanup dir: %v", wrErr)
				}
				cancel2()
			},
		)
		t.Cleanup(func() {
			if blockedTmp != "" {
				_ = os.RemoveAll(filepath.Join(queueDir, blockedTmp))
			}
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected primary context.Canceled preserved via errors.Is, got %v", err)
		}
		if !strings.Contains(err.Error(), "remove staged drop batch temp file") {
			t.Fatalf("expected joined cleanup failure diagnostic, got %v", err)
		}
	})

	t.Run("directory replacement after pinning does not redirect publication", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("Windows refuses renaming a directory with an open handle")
		}
		stateDir := t.TempDir()
		cfg := computerconfig.Config{StateDirectory: stateDir}
		queueDir, err := daemonDropInboxQueueDir(stateDir, "")
		if err != nil {
			t.Fatal(err)
		}
		movedOriginal := filepath.Join(stateDir, "drop-inbox-queue-original")
		swapped := false
		dispatch := newDaemonDropBatchDispatcherWithHook(
			cfg,
			func() *daemon.Daemon { return nil },
			slog.New(slog.NewTextHandler(io.Discard, nil)),
			func(string) {
				if err := os.Rename(queueDir, movedOriginal); err != nil {
					t.Fatalf("rename pinned queue dir: %v", err)
				}
				if err := os.Mkdir(queueDir, 0o700); err != nil {
					t.Fatalf("create replacement decoy dir: %v", err)
				}
				swapped = true
			},
		)
		batch := newTestValidDropBatch(t, "agent-pinned", "pinned-seed")
		if err := dispatch(context.Background(), batch); err != nil {
			t.Fatalf("dispatch: %v", err)
		}
		if !swapped {
			t.Fatal("expected staging hook to execute")
		}
		targetName := fmt.Sprintf("%s-%s.json", batch.AgentID, batch.BatchSHA256[:16])
		if _, err := os.Stat(filepath.Join(movedOriginal, targetName)); err != nil {
			t.Fatalf("expected trigger published inside originally pinned directory: %v", err)
		}
		if entries, err := os.ReadDir(queueDir); err != nil || len(entries) != 0 {
			t.Fatalf("replacement decoy directory must stay empty, got len=%d err=%v", len(entries), err)
		}
	})
}

func TestDaemonDropBatchDispatcherRejectsSymlinkedQueueAndLeavesInboxEligible(t *testing.T) {
	outsideDir := t.TempDir()
	batch := newTestValidDropBatch(t, "agent-symlink", "symlink-seed")

	t.Run("external symlinked drop-inbox-queue fails closed", func(t *testing.T) {
		stateDir := t.TempDir()
		queueLink := filepath.Join(stateDir, dropInboxQueueDirName)
		if err := os.Symlink(outsideDir, queueLink); err != nil {
			t.Skipf("symlink creation unavailable: %v", err)
		}
		dispatch := newDaemonDropBatchDispatcher(computerconfig.Config{StateDirectory: stateDir}, func() *daemon.Daemon { return nil }, nil)
		if err := dispatch(context.Background(), batch); err == nil {
			t.Fatal("expected symlinked drop-inbox-queue to fail closed")
		}
		if entries, err := os.ReadDir(outsideDir); err != nil || len(entries) != 0 {
			t.Fatalf("expected zero files written outside root, got len=%d err=%v", len(entries), err)
		}
	})

	t.Run("intra-root symlinked drop-inbox-queue fails closed", func(t *testing.T) {
		stateDir := t.TempDir()
		decoyDir := filepath.Join(stateDir, "decoy-queue")
		if err := os.Mkdir(decoyDir, 0o700); err != nil {
			t.Fatal(err)
		}
		queueLink := filepath.Join(stateDir, dropInboxQueueDirName)
		if err := os.Symlink("decoy-queue", queueLink); err != nil {
			t.Skipf("symlink creation unavailable: %v", err)
		}
		dispatch := newDaemonDropBatchDispatcher(computerconfig.Config{StateDirectory: stateDir}, func() *daemon.Daemon { return nil }, nil)
		if err := dispatch(context.Background(), batch); err == nil {
			t.Fatal("expected intra-root symlinked drop-inbox-queue to fail closed")
		}
		if entries, err := os.ReadDir(decoyDir); err != nil || len(entries) != 0 {
			t.Fatalf("expected zero files written into decoy dir, got len=%d err=%v", len(entries), err)
		}
	})

	t.Run("failed dispatch leaves dropped file eligible for later retry", func(t *testing.T) {
		stateDir := t.TempDir()
		wsDir := filepath.Join(t.TempDir(), "ws")
		rules := storagemanager.DefaultDropRules()
		rules.Enabled = true
		rules.MoveToProcessed = true
		if _, err := storagemanager.EnsureDropInboxScaffold(wsDir, rules); err != nil {
			t.Fatal(err)
		}
		inboxDir := filepath.Join(wsDir, storagemanager.DropInboxDirName)
		dropPath := filepath.Join(inboxDir, "invoice.txt")
		if err := os.WriteFile(dropPath, []byte("amount=99.00"), 0o600); err != nil {
			t.Fatal(err)
		}

		// Force dispatch failure by placing a regular file where drop-inbox-queue belongs.
		queueDir, err := daemonDropInboxQueueDir(stateDir, "")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(queueDir, []byte("not-a-dir"), 0o600); err != nil {
			t.Fatal(err)
		}

		now := time.Unix(100, 0)
		quietLogger := slog.New(slog.NewTextHandler(io.Discard, nil))
		baseDispatch := newDaemonDropBatchDispatcher(computerconfig.Config{StateDirectory: stateDir}, func() *daemon.Daemon { return nil }, quietLogger)
		var attempts int
		var lastDispatchErr error
		watcher := storagemanager.NewWorkspaceDropWatcher(storagemanager.DropWatcherOptions{
			PollInterval: time.Hour,
			Now:          func() time.Time { return now },
			Logger:       quietLogger,
			OnBatch: func(ctx context.Context, batch storagemanager.DropBatchEvent) error {
				attempts++
				lastDispatchErr = baseDispatch(ctx, batch)
				return lastDispatchErr
			},
		})
		t.Cleanup(watcher.Stop)
		target := storagemanager.DropTarget{
			AgentID:      "agent-retry",
			WorkspaceDir: wsDir,
		}
		if err := watcher.Register(target); err != nil {
			t.Fatal(err)
		}
		scan := func() {
			watcher.ScanOnce(context.Background())
			now = now.Add(4 * time.Second)
		}

		// First scan observes file; second advances beyond debounce and attempts dispatch.
		scan()
		scan()

		if attempts != 1 || lastDispatchErr == nil {
			t.Fatalf("expected 1 failed dispatch attempt, got attempts=%d err=%v", attempts, lastDispatchErr)
		}
		if _, err := os.Stat(dropPath); err != nil {
			t.Fatalf("failed dispatch must leave dropped file in Inbox: %v", err)
		}
		if _, err := os.Stat(filepath.Join(inboxDir, storagemanager.DropProcessedDirName, "invoice.txt")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("failed dispatch must not archive file to _processed/: stat err=%v", err)
		}

		// Remove the blocker and rescan: file must remain eligible, queue cleanly, and archive.
		if err := os.Remove(queueDir); err != nil {
			t.Fatal(err)
		}
		scan()
		scan()

		if attempts != 2 || lastDispatchErr != nil {
			t.Fatalf("expected 2nd dispatch attempt to succeed, got attempts=%d err=%v", attempts, lastDispatchErr)
		}

		committed, payloads, err := readCommittedDropInboxQueueFiles(queueDir)
		if err != nil {
			t.Fatalf("readCommittedDropInboxQueueFiles: %v", err)
		}
		if len(committed) != 1 {
			t.Fatalf("expected 1 committed trigger after retry, got %d", len(committed))
		}
		var trigger dropInboxQueuedTrigger
		if err := json.Unmarshal(payloads[committed[0].Name()], &trigger); err != nil {
			t.Fatal(err)
		}
		if trigger.AgentID != "agent-retry" || len(trigger.Files) != 1 || trigger.Files[0].Name != "invoice.txt" {
			t.Fatalf("unexpected retried trigger: %+v", trigger)
		}
		if _, err := os.Stat(filepath.Join(inboxDir, storagemanager.DropProcessedDirName, "invoice.txt")); err != nil {
			t.Fatalf("expected invoice.txt archived into _processed/ after retry: %v", err)
		}
	})
}

func TestDaemonDropBatchDispatcherConcurrentReaderDeterministicOverlapAndFullDecode(t *testing.T) {
	stateDir := t.TempDir()
	cfg := computerconfig.Config{
		StateDirectory:                stateDir,
		AssistantWorkspacesInstanceID: "inst-concurrent",
	}
	queueDir, err := daemonDropInboxQueueDir(stateDir, cfg.AssistantWorkspacesInstanceID)
	if err != nil {
		t.Fatal(err)
	}

	const totalBatches = 32
	batches := make([]storagemanager.DropBatchEvent, totalBatches)
	expectedBatches := make(map[string]string, totalBatches)
	for i := range totalBatches {
		b := newTestValidDropBatch(t, "agent-concurrent", fmt.Sprintf("rapid-%03d", i))
		batches[i] = b
		targetName := fmt.Sprintf("%s-%s.json", b.AgentID, b.BatchSHA256[:16])
		expectedBatches[targetName] = b.BatchSHA256
	}

	// Deterministic synchronization on batch 0: hold publication after staging
	// the .tmp file until the concurrent reader observes that exact staged
	// .tmp file in queueDir and confirms it is skipped without error.
	stagedTmpCh := make(chan string, 1)
	observedTmpCh := make(chan struct{})
	var stageOnce sync.Once
	dispatch := newDaemonDropBatchDispatcherWithHook(
		cfg,
		func() *daemon.Daemon { return nil },
		slog.New(slog.NewTextHandler(io.Discard, nil)),
		func(tmpName string) {
			stageOnce.Do(func() {
				stagedTmpCh <- tmpName
				<-observedTmpCh
			})
		},
	)

	stopReader := make(chan struct{})
	readerErrCh := make(chan error, 1)
	var readerWG sync.WaitGroup
	readerWG.Add(1)
	go func() {
		defer readerWG.Done()
		reportErr := func(err error) {
			select {
			case readerErrCh <- err:
			default:
			}
		}

		var expectedStagedTmp string
		select {
		case expectedStagedTmp = <-stagedTmpCh:
		case <-stopReader:
			return
		}
		queueRoot, err := os.OpenRoot(queueDir)
		if err != nil {
			close(observedTmpCh)
			reportErr(fmt.Errorf("os.OpenRoot(%q): %w", queueDir, err))
			return
		}
		defer queueRoot.Close()

		// Confirm the in-flight staged temp file is visible in raw listing yet
		// strictly filtered out by committed queue entry filtering.
		rawEntries, err := listDropInboxQueueEntriesInRoot(queueRoot)
		if err != nil {
			close(observedTmpCh)
			reportErr(fmt.Errorf("list raw queue entries while staged: %w", err))
			return
		}
		sawStagedTmp := false
		for _, entry := range rawEntries {
			if entry.Name() == expectedStagedTmp {
				sawStagedTmp = true
				if isCommittedDropInboxQueueEntry(entry) {
					close(observedTmpCh)
					reportErr(fmt.Errorf("staged temp file %q was misclassified as committed", entry.Name()))
					return
				}
			}
		}
		if !sawStagedTmp {
			close(observedTmpCh)
			reportErr(fmt.Errorf("expected to observe staged temp file %q in queueDir", expectedStagedTmp))
			return
		}
		close(observedTmpCh)

		// Continuously poll and decode committed entries via queueRoot.ReadFile
		// (Windows Openat FILE_SHARE_DELETE) while all 32 dispatches run.
		for {
			committed, readErr := listCommittedDropInboxQueueEntriesInRoot(queueRoot)
			if readErr != nil {
				reportErr(fmt.Errorf("listCommittedDropInboxQueueEntriesInRoot: %w", readErr))
				return
			}
			for _, entry := range committed {
				raw, err := queueRoot.ReadFile(entry.Name())
				if err != nil {
					reportErr(fmt.Errorf("queueRoot.ReadFile(%q) failed: %w", entry.Name(), err))
					return
				}
				var trigger dropInboxQueuedTrigger
				if err := json.Unmarshal(raw, &trigger); err != nil {
					reportErr(fmt.Errorf("Unmarshal(%q) failed (partial read?): %w", entry.Name(), err))
					return
				}
				if trigger.SchemaVersion != dropInboxQueueSchemaVersion || trigger.AgentID != "agent-concurrent" || len(trigger.Files) != 1 {
					reportErr(fmt.Errorf("unexpected trigger contents in %q: %+v", entry.Name(), trigger))
					return
				}
			}
			select {
			case <-stopReader:
				return
			default:
			}
		}
	}()

	for _, batch := range batches {
		if err := dispatch(context.Background(), batch); err != nil {
			close(stopReader)
			readerWG.Wait()
			t.Fatalf("dispatch batch %s: %v", batch.BatchSHA256[:16], err)
		}
	}
	close(stopReader)
	readerWG.Wait()

	select {
	case err := <-readerErrCh:
		t.Fatal(err)
	default:
	}

	// Verify final directory has zero leftover temp files and every single
	// expected trigger file decodes cleanly with matching BatchSHA256.
	queueRoot, err := os.OpenRoot(queueDir)
	if err != nil {
		t.Fatal(err)
	}
	defer queueRoot.Close()
	allEntries, err := listDropInboxQueueEntriesInRoot(queueRoot)
	if err != nil {
		t.Fatal(err)
	}
	if len(allEntries) != totalBatches {
		t.Fatalf("expected %d total entries (zero temp files), got %d", totalBatches, len(allEntries))
	}
	seen := make(map[string]string, totalBatches)
	for _, entry := range allEntries {
		if !isCommittedDropInboxQueueEntry(entry) {
			t.Fatalf("unexpected non-committed entry left in queueDir: %q", entry.Name())
		}
		raw, err := queueRoot.ReadFile(entry.Name())
		if err != nil {
			t.Fatalf("final ReadFile(%q): %v", entry.Name(), err)
		}
		var trigger dropInboxQueuedTrigger
		if err := json.Unmarshal(raw, &trigger); err != nil {
			t.Fatalf("final Unmarshal(%q): %v", entry.Name(), err)
		}
		if trigger.TriggerID != trigger.BatchSHA256 {
			t.Fatalf("trigger %q mismatch: trigger_id=%q batch_sha256=%q", entry.Name(), trigger.TriggerID, trigger.BatchSHA256)
		}
		seen[entry.Name()] = trigger.BatchSHA256
	}
	for name, wantSHA := range expectedBatches {
		if gotSHA, ok := seen[name]; !ok || gotSHA != wantSHA {
			t.Fatalf("trigger %q: got (%q, ok=%v), want %q", name, gotSHA, ok, wantSHA)
		}
	}
}
