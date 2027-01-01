package storage

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func inspectBlobStoreTree(t *testing.T, root string) (files int, dirs int, emptyDirs []string, tmpFiles []string) {
	t.Helper()
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			if errors.Is(walkErr, os.ErrNotExist) {
				return nil
			}
			return walkErr
		}
		if p == root {
			return nil
		}
		rel, _ := filepath.Rel(root, p)
		relSlash := filepath.ToSlash(rel)
		if d.IsDir() {
			dirs++
			entries, readErr := os.ReadDir(p)
			if readErr != nil {
				return readErr
			}
			if len(entries) == 0 {
				emptyDirs = append(emptyDirs, relSlash)
			}
		} else {
			files++
			if strings.HasPrefix(d.Name(), ".blob-") {
				tmpFiles = append(tmpFiles, relSlash)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", root, err)
	}
	return files, dirs, emptyDirs, tmpFiles
}

func TestLocalBlobStoreDeletePrunesDeepEmptyDirectories(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "blobs")
	store, err := NewLocalBlobStore(root)
	if err != nil {
		t.Fatalf("new local blob store: %v", err)
	}

	// 1. 500-level deep nested key deletes cleanly with 0 remaining directories.
	deepKey := strings.Repeat("a/", 500) + "x.txt"
	if err := store.Put(ctx, deepKey, []byte("deep-payload")); err != nil {
		t.Fatalf("put deep key: %v", err)
	}
	filesBefore, dirsBefore, _, _ := inspectBlobStoreTree(t, root)
	if filesBefore != 1 || dirsBefore != 500 {
		t.Fatalf("before delete: files=%d dirs=%d, want 1/500", filesBefore, dirsBefore)
	}
	if err := store.Delete(ctx, deepKey); err != nil {
		t.Fatalf("delete deep key: %v", err)
	}
	filesAfter, dirsAfter, emptyAfter, tmpAfter := inspectBlobStoreTree(t, root)
	if filesAfter != 0 || dirsAfter != 0 || len(emptyAfter) != 0 || len(tmpAfter) != 0 {
		t.Fatalf("after deep delete: files=%d dirs=%d empty=%d tmp=%d (want 0/0/0/0)",
			filesAfter, dirsAfter, len(emptyAfter), len(tmpAfter))
	}
	if st, err := os.Stat(root); err != nil || !st.IsDir() {
		t.Fatalf("blob store root must remain intact after pruning: err=%v", err)
	}

	// 2. Sibling retention: deleting one sibling stops at shared non-empty parent;
	// deleting the last sibling removes the entire chain.
	if err := store.Put(ctx, "shared/sub/one.txt", []byte("one")); err != nil {
		t.Fatalf("put one: %v", err)
	}
	if err := store.Put(ctx, "shared/sub/two.txt", []byte("two")); err != nil {
		t.Fatalf("put two: %v", err)
	}
	if err := store.Delete(ctx, "shared/sub/one.txt"); err != nil {
		t.Fatalf("delete one: %v", err)
	}
	gotTwo, err := store.Get(ctx, "shared/sub/two.txt")
	if err != nil || string(gotTwo) != "two" {
		t.Fatalf("sibling two damaged after deleting one: %q, %v", gotTwo, err)
	}
	if err := store.Delete(ctx, "shared/sub/two.txt"); err != nil {
		t.Fatalf("delete two: %v", err)
	}
	filesAfter, dirsAfter, emptyAfter, _ = inspectBlobStoreTree(t, root)
	if filesAfter != 0 || dirsAfter != 0 || len(emptyAfter) != 0 {
		t.Fatalf("after deleting both siblings: files=%d dirs=%d empty=%d (want 0/0/0)",
			filesAfter, dirsAfter, len(emptyAfter))
	}

	// 3. Root-level key delete succeeds and preserves root.
	if err := store.Put(ctx, "top.bin", []byte("top")); err != nil {
		t.Fatalf("put top: %v", err)
	}
	if err := store.Delete(ctx, "top.bin"); err != nil {
		t.Fatalf("delete top: %v", err)
	}
	if st, err := os.Stat(root); err != nil || !st.IsDir() {
		t.Fatalf("blob root vanished after top-level delete: %v", err)
	}

	// 4. Deleting a nonexistent key is a no-op and prunes any leftover empty dirs.
	if err := os.MkdirAll(filepath.Join(root, "orphan", "empty", "dir"), 0o750); err != nil {
		t.Fatalf("mkdir orphan: %v", err)
	}
	if err := store.Delete(ctx, "orphan/empty/dir/missing.txt"); err != nil {
		t.Fatalf("delete missing key: %v", err)
	}
	_, dirsAfter, emptyAfter, _ = inspectBlobStoreTree(t, root)
	if dirsAfter != 0 || len(emptyAfter) != 0 {
		t.Fatalf("expected missing-key delete to prune leftover empty dirs, got dirs=%d empty=%v", dirsAfter, emptyAfter)
	}

	// 5. Deleting a key beneath a regular file parent fails closed without touching the live file.
	if err := store.Put(ctx, "liveparent/blob", []byte("keep-me")); err != nil {
		t.Fatalf("put liveparent/blob: %v", err)
	}
	if err := store.Delete(ctx, "liveparent/blob/child"); err == nil {
		t.Fatal("expected Delete beneath regular-file parent to fail")
	}
	if got, err := store.Get(ctx, "liveparent/blob"); err != nil || string(got) != "keep-me" {
		t.Fatalf("liveparent/blob damaged: %q, %v", got, err)
	}
	if err := store.Delete(ctx, "liveparent/blob"); err != nil {
		t.Fatalf("cleanup liveparent/blob: %v", err)
	}
	filesAfter, dirsAfter, emptyAfter, _ = inspectBlobStoreTree(t, root)
	if filesAfter != 0 || dirsAfter != 0 || len(emptyAfter) != 0 {
		t.Fatalf("after cleanup: files=%d dirs=%d empty=%v (want 0/0/0)", filesAfter, dirsAfter, emptyAfter)
	}
}

func TestLocalBlobStoreConcurrentSiblingDeletesLeaveZeroEmptyDirs(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "blobs")
	store, err := NewLocalBlobStore(root)
	if err != nil {
		t.Fatalf("new local blob store: %v", err)
	}

	const (
		rounds   = 20
		siblings = 16
	)
	for r := 0; r < rounds; r++ {
		keys := make([]string, siblings)
		for i := 0; i < siblings; i++ {
			keys[i] = fmt.Sprintf("tree/r%02d/branch-%d/sub/a/b/leaf_%02d.bin", r, i%4, i)
			if err := store.Put(ctx, keys[i], []byte{byte(r), byte(i)}); err != nil {
				t.Fatalf("round %d put %s: %v", r, keys[i], err)
			}
		}

		start := make(chan struct{})
		var wg sync.WaitGroup
		for _, k := range keys {
			wg.Add(1)
			go func(key string) {
				defer wg.Done()
				<-start
				if err := store.Delete(ctx, key); err != nil {
					t.Errorf("round %d concurrent delete %s: %v", r, key, err)
				}
			}(k)
		}
		close(start)
		wg.Wait()

		files, dirs, emptyDirs, tmpFiles := inspectBlobStoreTree(t, root)
		if files != 0 || dirs != 0 || len(emptyDirs) != 0 || len(tmpFiles) != 0 {
			t.Fatalf("round %d leaked after concurrent sibling deletes: files=%d dirs=%d empty=%v tmp=%v",
				r, files, dirs, emptyDirs, tmpFiles)
		}
	}
}

func TestLocalBlobStoreConcurrentPutDeleteDirectoryPruneRace(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "blobs")
	store, err := NewLocalBlobStore(root)
	if err != nil {
		t.Fatalf("new local blob store: %v", err)
	}

	// Seed survivor keys sharing upper parent directories with churning keys.
	survivors := map[string][]byte{
		"sync-blobs/u1/v1/ab/survivor_a":    bytes.Repeat([]byte("A"), 128),
		"sync-blobs/u1/v1/cd/survivor_c":    bytes.Repeat([]byte("C"), 128),
		"gardens/g1/v1/rel_live/index.html": []byte("<h1>live</h1>"),
	}
	for k, data := range survivors {
		if err := store.Put(ctx, k, data); err != nil {
			t.Fatalf("seed survivor %s: %v", k, err)
		}
	}

	const (
		workers = 24
		iters   = 40
	)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			<-start
			for it := 0; it < iters; it++ {
				// Mix 2-worker hot-pair deep subtrees (constantly emptied and pruned
				// right as the peer calls MkdirAll/OpenFile) with wider shared subtrees
				// under live survivor parents.
				var key string
				switch worker % 4 {
				case 0:
					key = fmt.Sprintf("hot-pair-%d/l1/l2/l3/l4/l5/k_%d.bin", worker/4, worker%2)
				case 1:
					key = fmt.Sprintf("churn/l1/l2/l3/l4/l5/w%02d_%02d.bin", worker, it)
				case 2:
					key = fmt.Sprintf("sync-blobs/u1/v1/ef/tmp_w%02d_%02d.bin", worker, it)
				default:
					key = fmt.Sprintf("gardens/g1/v2/rel_churn/a/b/c/w%02d_%02d.html", worker, it)
				}
				payload := []byte(fmt.Sprintf("worker=%d iter=%d", worker, it))
				if err := store.Put(ctx, key, payload); err != nil {
					t.Errorf("worker %d iter %d Put(%s) failed during concurrent prune: %v", worker, it, key, err)
					return
				}
				got, err := store.Get(ctx, key)
				if err != nil {
					t.Errorf("worker %d iter %d Get(%s) failed: %v", worker, it, key, err)
					return
				}
				if !bytes.Equal(got, payload) {
					t.Errorf("worker %d iter %d Get(%s) content mismatch: got %q want %q", worker, it, key, got, payload)
					return
				}
				if err := store.Delete(ctx, key); err != nil {
					t.Errorf("worker %d iter %d Delete(%s) failed: %v", worker, it, key, err)
					return
				}
			}
		}(w)
	}
	// Dedicated 2-worker hot pairs hammering the exact same leaf directory to
	// maximize MkdirAll/OpenFile vs Delete directory-prune collisions.
	for pair := 0; pair < 4; pair++ {
		for member := 0; member < 2; member++ {
			wg.Add(1)
			go func(p, m int) {
				defer wg.Done()
				<-start
				key := fmt.Sprintf("tight-pair-%d/a/b/c/d/e/f/member_%d.bin", p, m)
				for it := 0; it < 60; it++ {
					payload := []byte(fmt.Sprintf("p=%d m=%d it=%d", p, m, it))
					if err := store.Put(ctx, key, payload); err != nil {
						t.Errorf("tight pair (%d,%d) iter %d Put failed: %v", p, m, it, err)
						return
					}
					got, err := store.Get(ctx, key)
					if err != nil || !bytes.Equal(got, payload) {
						t.Errorf("tight pair (%d,%d) iter %d Get mismatch: err=%v", p, m, it, err)
						return
					}
					if err := store.Delete(ctx, key); err != nil {
						t.Errorf("tight pair (%d,%d) iter %d Delete failed: %v", p, m, it, err)
						return
					}
				}
			}(pair, member)
		}
	}
	close(start)
	wg.Wait()

	// All churning keys were deleted; survivors must remain 100% intact with 0 empty dirs and 0 temp files.
	for k, want := range survivors {
		got, err := store.Get(ctx, k)
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("survivor %s corrupted: err=%v len=%d", k, err, len(got))
		}
	}
	files, _, emptyDirs, tmpFiles := inspectBlobStoreTree(t, root)
	if files != len(survivors) || len(emptyDirs) != 0 || len(tmpFiles) != 0 {
		t.Fatalf("post-storm state: files=%d (want %d) emptyDirs=%v tmpFiles=%v",
			files, len(survivors), emptyDirs, tmpFiles)
	}

	// Deleting all survivors must leave 0 files and 0 directories under root.
	for k := range survivors {
		if err := store.Delete(ctx, k); err != nil {
			t.Fatalf("delete survivor %s: %v", k, err)
		}
	}
	files, dirs, emptyDirs, tmpFiles := inspectBlobStoreTree(t, root)
	if files != 0 || dirs != 0 || len(emptyDirs) != 0 || len(tmpFiles) != 0 {
		t.Fatalf("final state after deleting survivors: files=%d dirs=%d empty=%v tmp=%v (want 0/0/0/0)",
			files, dirs, emptyDirs, tmpFiles)
	}
}
