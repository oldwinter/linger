package storage

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestLocalBlobStoreDeepAsymmetricPutDeleteStorm(t *testing.T) {
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "blobs")
	store, err := NewLocalBlobStore(root)
	if err != nil {
		t.Fatalf("new local blob store: %v", err)
	}

	const (
		depth       = 200
		deleters    = 15
		writerIters = 15
	)
	deepPrefix := strings.Repeat("z/", depth)
	deepKey := deepPrefix + "leaf.bin"
	payload := bytes.Repeat([]byte("D"), 256)

	stopDeleters := make(chan struct{})
	start := make(chan struct{})
	var (
		deleterWG   sync.WaitGroup
		deleterErrs atomic.Int32
		deleteOps   atomic.Int64
	)
	for d := 0; d < deleters; d++ {
		deleterWG.Add(1)
		go func(id int) {
			defer deleterWG.Done()
			// Mix deleting the exact target key and sibling keys in the same
			// depth-200 directory so deleters aggressively prune ancestors while
			// the single writer recreates the path.
			delKey := deepKey
			if id%2 == 1 {
				delKey = fmt.Sprintf("%ssibling_%02d.bin", deepPrefix, id)
			}
			<-start
			for {
				select {
				case <-stopDeleters:
					return
				default:
				}
				if err := store.Delete(ctx, delKey); err != nil {
					deleterErrs.Add(1)
					t.Errorf("deleter %d Delete failed: %v", id, err)
					return
				}
				deleteOps.Add(1)
			}
		}(d)
	}

	var (
		putErrs    int
		totalPutNs int64
		maxPut     time.Duration
	)
	close(start)
	for iter := 0; iter < writerIters; iter++ {
		t0 := time.Now()
		err := store.Put(ctx, deepKey, payload)
		elapsed := time.Since(t0)
		totalPutNs += elapsed.Nanoseconds()
		if elapsed > maxPut {
			maxPut = elapsed
		}
		if err != nil {
			putErrs++
			t.Errorf("writer iter=%d Put(depth=%d) failed in %v: %v", iter, depth, elapsed, err)
			break
		}
	}
	close(stopDeleters)
	deleterWG.Wait()

	avgPut := time.Duration(totalPutNs / max(1, int64(writerIters)))
	t.Logf("depth=%d 1-writer vs %d-deleter storm: writerIters=%d putErrs=%d deleterErrs=%d deleteOps=%d avgPut=%v maxPut=%v",
		depth, deleters, writerIters, putErrs, deleterErrs.Load(), deleteOps.Load(), avgPut, maxPut)

	if putErrs != 0 || deleterErrs.Load() != 0 {
		t.Fatalf("deep asymmetric storm failed: putErrs=%d deleterErrs=%d avgPut=%v maxPut=%v",
			putErrs, deleterErrs.Load(), avgPut, maxPut)
	}
	if avgPut > 250*time.Millisecond {
		t.Fatalf("depth=%d avgPut=%v exceeded 250ms O(D) latency budget (maxPut=%v)", depth, avgPut, maxPut)
	}

	// Clean up and verify 0 remaining files/dirs/tmp files.
	if err := store.Delete(ctx, deepKey); err != nil {
		t.Fatalf("final cleanup delete: %v", err)
	}
	files, dirs, emptyDirs, tmpFiles := inspectBlobStoreTree(t, root)
	if files != 0 || dirs != 0 || len(emptyDirs) != 0 || len(tmpFiles) != 0 {
		t.Fatalf("post-storm cleanup leaked: files=%d dirs=%d empty=%v tmp=%v", files, dirs, emptyDirs, tmpFiles)
	}
}

func TestLocalBlobStoreInRootSymlinkDirAndRollingEvictionZeroEmptyDirs(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "blobs")
	store, err := NewLocalBlobStore(root)
	if err != nil {
		t.Fatalf("new local blob store: %v", err)
	}

	// 1. In-root intermediate directory symlink must be rejected on Put/Get/Stat/Delete.
	if err := store.Put(ctx, "real-dir/sub/target.bin", []byte("original")); err != nil {
		t.Fatalf("seed real-dir/sub/target.bin: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(root, "alias-parent"), 0o750); err != nil {
		t.Fatalf("mkdir alias-parent: %v", err)
	}
	if err := os.Symlink(filepath.Join(root, "real-dir", "sub"), filepath.Join(root, "alias-parent", "link-sub")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if err := store.Put(ctx, "alias-parent/link-sub/target.bin", []byte("tampered")); err == nil {
		t.Fatal("expected Put through in-root symlink dir to fail")
	}
	if _, err := store.Get(ctx, "alias-parent/link-sub/target.bin"); err == nil {
		t.Fatal("expected Get through in-root symlink dir to fail")
	}
	if _, err := store.Stat(ctx, "alias-parent/link-sub/target.bin"); err == nil {
		t.Fatal("expected Stat through in-root symlink dir to fail")
	}
	if err := store.Delete(ctx, "alias-parent/link-sub/target.bin"); err == nil {
		t.Fatal("expected Delete through in-root symlink dir to fail")
	}
	got, err := store.Get(ctx, "real-dir/sub/target.bin")
	if err != nil || string(got) != "original" {
		t.Fatalf("target damaged via in-root symlink dir: %q, %v", got, err)
	}
	_ = os.Remove(filepath.Join(root, "alias-parent", "link-sub"))
	_ = os.Remove(filepath.Join(root, "alias-parent"))
	if err := store.Delete(ctx, "real-dir/sub/target.bin"); err != nil {
		t.Fatalf("cleanup real-dir/sub/target.bin: %v", err)
	}

	// 2. 30x republish + rolling eviction (retain last 3 versions) keeps O(1) dir count and 0 empty dirs.
	const totalVersions = 30
	const retain = 3
	var baselineDirs int
	for v := 1; v <= totalVersions; v++ {
		key := fmt.Sprintf("gardens/g1/v%03d/rel_%03d/assets/app.js", v, v)
		if err := store.Put(ctx, key, []byte(fmt.Sprintf("bundle-%d", v))); err != nil {
			t.Fatalf("put v%d: %v", v, err)
		}
		if v > retain {
			oldV := v - retain
			oldKey := fmt.Sprintf("gardens/g1/v%03d/rel_%03d/assets/app.js", oldV, oldV)
			if err := store.Delete(ctx, oldKey); err != nil {
				t.Fatalf("evict v%d: %v", oldV, err)
			}
		}
		if v >= retain {
			files, dirs, emptyDirs, tmpFiles := inspectBlobStoreTree(t, root)
			if files != retain || len(emptyDirs) != 0 || len(tmpFiles) != 0 {
				t.Fatalf("version %d tree drift: files=%d (want %d) empty=%v tmp=%v", v, files, retain, emptyDirs, tmpFiles)
			}
			if baselineDirs == 0 {
				baselineDirs = dirs
			} else if dirs != baselineDirs {
				t.Fatalf("version %d dir count grew: dirs=%d, baseline=%d", v, dirs, baselineDirs)
			}
		}
	}
}
