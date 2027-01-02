package privatefs

import (
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func TestAtomicOverwriteFile(t *testing.T) {
	t.Parallel()

	t.Run("creates_private_parent_and_replaces_atomically_without_stray_temps", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		dir := filepath.Join(root, "nested", "state")
		target := filepath.Join(dir, "runtime-catalog-lkg.json")

		first := []byte("{\"schema_version\":1,\"entries\":{\"v\":1}}\n")
		if err := AtomicOverwriteFile(target, first); err != nil {
			t.Fatalf("first AtomicOverwriteFile failed: %v", err)
		}
		got, err := ReadFileInValidatedParent(target, 4096)
		if err != nil || string(got) != string(first) {
			t.Fatalf("ReadFileInValidatedParent(first) = (%q, %v), want %q", string(got), err, string(first))
		}
		if runtime.GOOS != "windows" {
			dirInfo, statErr := os.Stat(dir)
			if statErr != nil {
				t.Fatal(statErr)
			}
			if dirInfo.Mode().Perm() != 0o700 {
				t.Fatalf("dir mode = %#o, want 0700", dirInfo.Mode().Perm())
			}
			fileInfo, statErr := os.Stat(target)
			if statErr != nil {
				t.Fatal(statErr)
			}
			if fileInfo.Mode().Perm() != 0o600 {
				t.Fatalf("file mode = %#o, want 0600", fileInfo.Mode().Perm())
			}
		}

		second := []byte("{\"schema_version\":1,\"entries\":{\"v\":2}}\n")
		if err := AtomicOverwriteFile(target, second); err != nil {
			t.Fatalf("second AtomicOverwriteFile failed: %v", err)
		}
		got, err = ReadFileInValidatedParent(target, 4096)
		if err != nil || string(got) != string(second) {
			t.Fatalf("ReadFileInValidatedParent(second) = (%q, %v), want %q", string(got), err, string(second))
		}

		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		if len(entries) != 1 || entries[0].Name() != "runtime-catalog-lkg.json" {
			names := make([]string, 0, len(entries))
			for _, e := range entries {
				names = append(names, e.Name())
			}
			t.Fatalf("unexpected files left in parent dir: %v", names)
		}
	})

	t.Run("rejects_invalid_paths_directories_hardlinks_and_symlinks", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		dir := filepath.Join(root, "state")
		if err := EnsureDir(dir); err != nil {
			t.Fatal(err)
		}

		for _, bad := range []string{"", "   ", ".", "..", "a\x00b"} {
			if err := AtomicOverwriteFile(bad, []byte("x")); err == nil {
				t.Fatalf("AtomicOverwriteFile(%q) unexpectedly succeeded", bad)
			}
		}

		// Directory target fails closed and leaves no temp files.
		subDir := filepath.Join(dir, "subdir")
		if err := os.MkdirAll(subDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := AtomicOverwriteFile(subDir, []byte("x")); err == nil {
			t.Fatal("expected error for directory target")
		}

		// Hard-linked target fails closed without mutating linked file.
		hardA := filepath.Join(dir, "hard-a.json")
		hardB := filepath.Join(dir, "hard-b.json")
		const hardOriginal = "keep-hardlink-original"
		if err := os.WriteFile(hardA, []byte(hardOriginal), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Link(hardA, hardB); err != nil {
			t.Fatalf("os.Link: %v", err)
		}
		if err := AtomicOverwriteFile(hardA, []byte("clobbered")); err == nil {
			t.Fatal("expected error for hard-linked target")
		}
		if gotHard, err := os.ReadFile(hardB); err != nil || string(gotHard) != hardOriginal {
			t.Fatalf("hardlink modified: got=%q err=%v", string(gotHard), err)
		}

		// Ensure no stray .tmp files remain after rejections.
		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if strings.HasSuffix(e.Name(), ".tmp") {
				t.Fatalf("stray temp file left behind after rejection: %s", e.Name())
			}
		}

		if runtime.GOOS == "windows" {
			return
		}

		// Symlink target fails closed without touching sentinel.
		sentinel := filepath.Join(root, "sentinel.json")
		if err := os.WriteFile(sentinel, []byte("keep-sentinel"), 0o600); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(dir, "link.json")
		if err := os.Symlink(sentinel, link); err != nil {
			t.Fatal(err)
		}
		if err := AtomicOverwriteFile(link, []byte("clobbered")); err == nil {
			t.Fatal("expected error for symlink target")
		}
		if gotSentinel, err := os.ReadFile(sentinel); err != nil || string(gotSentinel) != "keep-sentinel" {
			t.Fatalf("symlink sentinel modified: got=%q err=%v", string(gotSentinel), err)
		}

		// Dangling symlink target fails closed without creating sentinel.
		danglingTarget := filepath.Join(root, "dangling-sentinel.json")
		danglingLink := filepath.Join(dir, "dangling.json")
		if err := os.Symlink(danglingTarget, danglingLink); err != nil {
			t.Fatal(err)
		}
		if err := AtomicOverwriteFile(danglingLink, []byte("clobbered")); err == nil {
			t.Fatal("expected error for dangling symlink target")
		}
		if _, err := os.Lstat(danglingTarget); !os.IsNotExist(err) {
			t.Fatalf("dangling symlink target was created: err=%v", err)
		}

		// Symlink parent directory fails closed.
		realDir := filepath.Join(root, "real-parent")
		if err := EnsureDir(realDir); err != nil {
			t.Fatal(err)
		}
		linkParent := filepath.Join(root, "link-parent")
		if err := os.Symlink(realDir, linkParent); err != nil {
			t.Fatal(err)
		}
		if err := AtomicOverwriteFile(filepath.Join(linkParent, "file.json"), []byte("clobbered")); err == nil {
			t.Fatal("expected error for symlink parent directory")
		}
	})

	t.Run("concurrent_writers_and_readers_preserve_whole_snapshots", func(t *testing.T) {
		t.Parallel()
		dir := filepath.Join(t.TempDir(), "state")
		target := filepath.Join(dir, "concurrent.json")
		payloadA := []byte(`{"account":"alice","models":["m1","m2","m3"]}`)
		payloadB := []byte(`{"account":"bob","models":["m4","m5","m6"]}`)
		if err := AtomicOverwriteFile(target, payloadA); err != nil {
			t.Fatalf("seed AtomicOverwriteFile: %v", err)
		}

		var wg sync.WaitGroup
		errCh := make(chan error, 8)
		for w := 0; w < 2; w++ {
			payload := payloadA
			if w == 1 {
				payload = payloadB
			}
			wg.Add(1)
			go func(body []byte) {
				defer wg.Done()
				for i := 0; i < 40; i++ {
					if err := AtomicOverwriteFile(target, body); err != nil {
						errCh <- fmt.Errorf("writer iter %d: %w", i, err)
						return
					}
				}
			}(payload)
		}
		for r := 0; r < 2; r++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for i := 0; i < 40; i++ {
					data, err := ReadFileInValidatedParent(target, 4096)
					if err != nil {
						errCh <- fmt.Errorf("reader iter %d: %w", i, err)
						return
					}
					if string(data) != string(payloadA) && string(data) != string(payloadB) {
						errCh <- fmt.Errorf("reader iter %d observed torn snapshot: %q", i, string(data))
						return
					}
				}
			}()
		}
		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Fatal(err)
		}

		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if strings.HasSuffix(e.Name(), ".tmp") {
				t.Fatalf("stray temp file left after concurrent overwrites: %s", e.Name())
			}
		}
	})
}

func TestOverwriteExistingFile(t *testing.T) {
	t.Parallel()

	t.Run("overwrites_regular_file_and_tightens_mode", func(t *testing.T) {
		t.Parallel()
		dir := filepath.Join(t.TempDir(), "state")
		if err := EnsureDir(dir); err != nil {
			t.Fatal(err)
		}
		target := filepath.Join(dir, "cache.json")
		if err := os.WriteFile(target, []byte(`{"old":"payload-with-extra-bytes"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if runtime.GOOS != "windows" {
			if err := os.Chmod(target, 0o644); err != nil {
				t.Fatal(err)
			}
		}

		want := []byte("{\"schema_version\":1,\"entries\":{}}\n")
		if err := OverwriteExistingFile(target, want); err != nil {
			t.Fatalf("OverwriteExistingFile failed: %v", err)
		}
		got, err := ReadFileInValidatedParent(target, 4096)
		if err != nil {
			t.Fatalf("ReadFileInValidatedParent after OverwriteExistingFile failed: %v", err)
		}
		if string(got) != string(want) {
			t.Fatalf("overwritten content = %q, want %q", string(got), string(want))
		}
		if runtime.GOOS != "windows" {
			info, err := os.Stat(target)
			if err != nil {
				t.Fatal(err)
			}
			if info.Mode().Perm() != 0o600 {
				t.Fatalf("mode = %#o, want 0600", info.Mode().Perm())
			}
		}
	})

	t.Run("refuses_missing_directory_hardlink_and_symlink", func(t *testing.T) {
		t.Parallel()
		root := t.TempDir()
		dir := filepath.Join(root, "state")
		if err := EnsureDir(dir); err != nil {
			t.Fatal(err)
		}

		// Missing target must fail closed without creating a file.
		missing := filepath.Join(dir, "does-not-exist.json")
		if err := OverwriteExistingFile(missing, []byte("x")); err == nil {
			t.Fatal("expected error for missing file")
		}
		if _, err := os.Lstat(missing); !os.IsNotExist(err) {
			t.Fatalf("missing target was created: stat err=%v", err)
		}

		// Directory target must fail closed.
		subDir := filepath.Join(dir, "subdir")
		if err := os.MkdirAll(subDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := OverwriteExistingFile(subDir, []byte("x")); err == nil {
			t.Fatal("expected error for directory target")
		}

		// Hard-linked file must fail closed without truncating content.
		hardA := filepath.Join(dir, "hard-a.json")
		hardB := filepath.Join(dir, "hard-b.json")
		const hardOriginal = "keep-hardlink-intact"
		if err := os.WriteFile(hardA, []byte(hardOriginal), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Link(hardA, hardB); err != nil {
			t.Fatalf("os.Link: %v", err)
		}
		if err := OverwriteExistingFile(hardA, []byte("clobbered")); err == nil {
			t.Fatal("expected error for hard-linked target")
		}
		gotHard, err := os.ReadFile(hardB)
		if err != nil {
			t.Fatal(err)
		}
		if string(gotHard) != hardOriginal {
			t.Fatalf("hardlink content modified: got %q, want %q", string(gotHard), hardOriginal)
		}

		if runtime.GOOS == "windows" {
			return
		}

		// Symlink target must fail closed without touching sentinel.
		sentinel := filepath.Join(root, "sentinel.txt")
		const sentinelContent = "keep-symlink-sentinel"
		if err := os.WriteFile(sentinel, []byte(sentinelContent), 0o600); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(dir, "link.json")
		if err := os.Symlink(sentinel, link); err != nil {
			t.Fatal(err)
		}
		if err := OverwriteExistingFile(link, []byte("clobbered")); err == nil {
			t.Fatal("expected error for symlink target")
		}
		gotSentinel, err := os.ReadFile(sentinel)
		if err != nil {
			t.Fatal(err)
		}
		if string(gotSentinel) != sentinelContent {
			t.Fatalf("symlink sentinel modified: got %q, want %q", string(gotSentinel), sentinelContent)
		}

		// Symlink parent directory must fail closed.
		realDir := filepath.Join(root, "real-parent")
		if err := EnsureDir(realDir); err != nil {
			t.Fatal(err)
		}
		realFile := filepath.Join(realDir, "file.json")
		if err := os.WriteFile(realFile, []byte("untouched"), 0o600); err != nil {
			t.Fatal(err)
		}
		linkParent := filepath.Join(root, "link-parent")
		if err := os.Symlink(realDir, linkParent); err != nil {
			t.Fatal(err)
		}
		if err := OverwriteExistingFile(filepath.Join(linkParent, "file.json"), []byte("clobbered")); err == nil {
			t.Fatal("expected error for symlink parent directory")
		}
		gotReal, err := os.ReadFile(realFile)
		if err != nil {
			t.Fatal(err)
		}
		if string(gotReal) != "untouched" {
			t.Fatalf("file behind symlink parent modified: got %q", string(gotReal))
		}
	})
}

func TestReadFileInValidatedParentBoundsAndMaxInt64(t *testing.T) {
	t.Parallel()
	dir := filepath.Join(t.TempDir(), "state")
	if err := EnsureDir(dir); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "cache.json")
	const payload = `{"schema_version":1,"entries":{"antigravity":{"ok":true}}}`
	if err := os.WriteFile(target, []byte(payload), 0o600); err != nil {
		t.Fatal(err)
	}

	// Negative maximum must fail closed.
	if _, err := ReadFileInValidatedParent(target, -1); err == nil {
		t.Fatal("ReadFileInValidatedParent accepted negative maximum")
	}

	// Zero maximum uses the default 1 MiB cap.
	gotDefault, err := ReadFileInValidatedParent(target, 0)
	if err != nil || string(gotDefault) != payload {
		t.Fatalf("ReadFileInValidatedParent(0) = (%q, %v), want %q", string(gotDefault), err, payload)
	}

	// math.MaxInt64 must not overflow maximum+1 to math.MinInt64 and return empty bytes.
	gotMax, err := ReadFileInValidatedParent(target, math.MaxInt64)
	if err != nil || string(gotMax) != payload {
		t.Fatalf("ReadFileInValidatedParent(math.MaxInt64) = (%q, %v), want %q", string(gotMax), err, payload)
	}

	// Exact file length succeeds; file length - 1 fails closed.
	gotExact, err := ReadFileInValidatedParent(target, int64(len(payload)))
	if err != nil || string(gotExact) != payload {
		t.Fatalf("ReadFileInValidatedParent(exact) = (%q, %v), want %q", string(gotExact), err, payload)
	}
	if _, err := ReadFileInValidatedParent(target, int64(len(payload)-1)); err == nil {
		t.Fatal("ReadFileInValidatedParent accepted file exceeding maximum by 1 byte")
	}
}
