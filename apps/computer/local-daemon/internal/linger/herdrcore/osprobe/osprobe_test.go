package osprobe

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync/atomic"
	"testing"
	"time"
)

func TestOpenFilePathsFindsOwnOpenFileWithoutForking(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("open FD inspection is darwin/linux specific")
	}
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "rollout-zero-fork.jsonl")
	if err := os.WriteFile(target, []byte(`{"ok":true}`+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(target)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()

	paths, err := OpenFilePaths(t.Context(), int32(os.Getpid()))
	if err != nil {
		t.Fatalf("OpenFilePaths failed: %v", err)
	}
	if !slices.Contains(paths, target) {
		t.Fatalf("expected open file %q in %v", target, paths)
	}
}

func TestInspectAndListProcessesSelf(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("native process inspection is darwin/linux specific")
	}
	selfPID := int32(os.Getpid())
	info, err := InspectProcess(t.Context(), selfPID)
	if err != nil {
		t.Fatalf("InspectProcess(self) failed: %v", err)
	}
	if info.PID != selfPID {
		t.Fatalf("PID=%d, want %d", info.PID, selfPID)
	}
	if len(info.Argv) == 0 {
		t.Fatalf("expected non-empty argv for self process: %+v", info)
	}

	list, err := ListProcesses(t.Context(), false)
	if err != nil {
		t.Fatalf("ListProcesses failed: %v", err)
	}
	found := false
	for _, p := range list {
		if p.PID == selfPID {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected self PID %d in ListProcesses result (count=%d)", selfPID, len(list))
	}
}

func TestReadDirStatsBulkAndRejectsSymlinkDir(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "session.jsonl")
	payload := []byte("hello world\n")
	if err := os.WriteFile(filePath, payload, 0600); err != nil {
		t.Fatal(err)
	}
	subDir := filepath.Join(dir, "nested")
	if err := os.Mkdir(subDir, 0700); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		if err := os.Symlink(filePath, filepath.Join(dir, "link.jsonl")); err != nil {
			t.Fatal(err)
		}
	}

	entries, err := ReadDirStats(t.Context(), dir)
	if err != nil {
		t.Fatalf("ReadDirStats failed: %v", err)
	}
	byName := make(map[string]DirEntry, len(entries))
	for _, e := range entries {
		byName[e.Name] = e
	}
	reg, ok := byName["session.jsonl"]
	if !ok || !reg.IsReg || reg.Size != int64(len(payload)) {
		t.Fatalf("unexpected regular entry: %+v (found=%v)", reg, ok)
	}
	sub, ok := byName["nested"]
	if !ok || !sub.IsDir {
		t.Fatalf("unexpected dir entry: %+v (found=%v)", sub, ok)
	}
	if runtime.GOOS != "windows" {
		lnk, ok := byName["link.jsonl"]
		if !ok || !lnk.IsLink || lnk.IsReg {
			t.Fatalf("unexpected symlink entry: %+v (found=%v)", lnk, ok)
		}
		dirLink := filepath.Join(t.TempDir(), "dir-link")
		if err := os.Symlink(dir, dirLink); err != nil {
			t.Fatal(err)
		}
		if _, err := ReadDirStats(t.Context(), dirLink); err == nil {
			t.Fatalf("expected ReadDirStats to reject symlink directory %s", dirLink)
		}
	}
}

func TestDirCacheStaggerAndLRUWithoutCliffClear(t *testing.T) {
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	var readCalls atomic.Int32
	var statCalls atomic.Int32

	root := t.TempDir()
	quietDir := filepath.Join(root, "2026", "12", "20")
	if err := os.MkdirAll(quietDir, 0700); err != nil {
		t.Fatal(err)
	}
	oldTime := now.Add(-72 * time.Hour)
	if err := os.Chtimes(quietDir, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}

	cache := NewDirCache(DirCacheOptions{
		Now:        func() time.Time { return now },
		MaxEntries: 4,
		StatDir: func(dir string) (os.FileInfo, error) {
			statCalls.Add(1)
			return os.Lstat(dir)
		},
		ReadDir: func(ctx context.Context, dir string) ([]DirEntry, error) {
			readCalls.Add(1)
			return ReadDirStats(ctx, dir)
		},
	})

	if _, err := cache.List(t.Context(), quietDir); err != nil {
		t.Fatal(err)
	}
	if readCalls.Load() != 1 || statCalls.Load() != 1 {
		t.Fatalf("initial reads=%d stats=%d, want 1/1", readCalls.Load(), statCalls.Load())
	}

	// Within staggered 30-45s window, neither stat nor readdir should fire.
	now = now.Add(20 * time.Second)
	if _, err := cache.List(t.Context(), quietDir); err != nil {
		t.Fatal(err)
	}
	if readCalls.Load() != 1 || statCalls.Load() != 1 {
		t.Fatalf("within quiet stagger window reads=%d stats=%d, want 1/1", readCalls.Load(), statCalls.Load())
	}

	// After 46s, Lstat runs; because mtime is unchanged, ReadDir is still skipped.
	now = now.Add(26 * time.Second)
	if _, err := cache.List(t.Context(), quietDir); err != nil {
		t.Fatal(err)
	}
	if statCalls.Load() != 2 || readCalls.Load() != 1 {
		t.Fatalf("after stagger with unchanged mtime reads=%d stats=%d, want 1/2", readCalls.Load(), statCalls.Load())
	}

	// Verify single-entry LRU eviction (no cliff-clear when exceeding MaxEntries=4).
	for i := range 6 {
		d := filepath.Join(root, "active-"+string(rune('a'+i)))
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
		now = now.Add(time.Second)
		if _, err := cache.List(t.Context(), d); err != nil {
			t.Fatal(err)
		}
		if cache.Len() > 4 {
			t.Fatalf("cache len=%d exceeded MaxEntries=4", cache.Len())
		}
	}
	if cache.Len() != 4 {
		t.Fatalf("expected LRU cache to retain 4 entries (no cliff clear), got %d", cache.Len())
	}

	// Verify live-set pruning removes dead entries cleanly.
	keepDir := filepath.Clean(filepath.Join(root, "active-f"))
	cache.Prune(map[string]struct{}{keepDir: {}})
	if cache.Len() != 1 {
		t.Fatalf("expected 1 entry after live-set prune, got %d", cache.Len())
	}
}
