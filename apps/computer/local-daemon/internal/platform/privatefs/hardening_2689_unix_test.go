//go:build unix

package privatefs

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestConcurrentAtomicWriteFileVsReadFileNoSpuriousNotExist(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "org-policy.json")
	if err := WriteFile(path, []byte(`{"seq":0}`), false); err != nil {
		t.Fatalf("seed WriteFile: %v", err)
	}

	const (
		writers  = 4
		readers  = 4
		duration = 250 * time.Millisecond
	)
	stop := make(chan struct{})
	var (
		writeCount          atomic.Int64
		writeErrs           atomic.Int64
		readCount           atomic.Int64
		spuriousErrNotExist atomic.Int64
		otherReadErrs       atomic.Int64
		corruptReads        atomic.Int64
		checkErrNotExist    atomic.Int64
		otherCheckErrs      atomic.Int64
		seq                 atomic.Int64
		firstWriteErr       atomic.Value
		firstReadErr        atomic.Value
		firstCheckErr       atomic.Value
	)

	var wg sync.WaitGroup
	for w := 0; w < writers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				n := seq.Add(1)
				payload := []byte(fmt.Sprintf(`{"seq":%d}`, n))
				if err := WriteFile(path, payload, false); err != nil {
					writeErrs.Add(1)
					firstWriteErr.CompareAndSwap(nil, err)
					continue
				}
				writeCount.Add(1)
			}
		}()
	}

	for r := 0; r < readers; r++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				data, err := ReadFile(path, 4096)
				if err != nil {
					if errors.Is(err, os.ErrNotExist) {
						spuriousErrNotExist.Add(1)
					} else {
						otherReadErrs.Add(1)
					}
					firstReadErr.CompareAndSwap(nil, err)
				} else {
					if !bytes.HasPrefix(data, []byte(`{"seq":`)) || !bytes.HasSuffix(data, []byte(`}`)) {
						corruptReads.Add(1)
					}
					readCount.Add(1)
				}

				if (i+id)%4 == 0 {
					if err := CheckPath(path, "file", true); err != nil {
						if errors.Is(err, os.ErrNotExist) {
							checkErrNotExist.Add(1)
						} else {
							otherCheckErrs.Add(1)
						}
						firstCheckErr.CompareAndSwap(nil, err)
					}
				}
			}
		}(r)
	}

	time.Sleep(duration)
	close(stop)
	wg.Wait()

	t.Logf(
		"concurrent atomic WriteFile vs ReadFile: writes=%d writeErrs=%d reads=%d spuriousErrNotExist=%d otherReadErrs=%d corruptReads=%d checkErrNotExist=%d otherCheckErrs=%d",
		writeCount.Load(),
		writeErrs.Load(),
		readCount.Load(),
		spuriousErrNotExist.Load(),
		otherReadErrs.Load(),
		corruptReads.Load(),
		checkErrNotExist.Load(),
		otherCheckErrs.Load(),
	)

	if writeCount.Load() == 0 || readCount.Load() == 0 {
		t.Fatalf("insufficient concurrency activity: writes=%d reads=%d", writeCount.Load(), readCount.Load())
	}
	if writeErrs.Load() != 0 {
		t.Fatalf("unexpected write errors: count=%d first=%v", writeErrs.Load(), firstWriteErr.Load())
	}
	if spuriousErrNotExist.Load() != 0 {
		t.Fatalf("spurious fs.ErrNotExist during concurrent atomic WriteFile vs ReadFile: count=%d first=%v", spuriousErrNotExist.Load(), firstReadErr.Load())
	}
	if otherReadErrs.Load() != 0 {
		t.Fatalf("unexpected non-ErrNotExist read errors: count=%d first=%v", otherReadErrs.Load(), firstReadErr.Load())
	}
	if corruptReads.Load() != 0 {
		t.Fatalf("observed %d corrupt/partial payloads", corruptReads.Load())
	}
	if checkErrNotExist.Load() != 0 || otherCheckErrs.Load() != 0 {
		t.Fatalf("CheckPath errors during concurrent atomic WriteFile: notExist=%d other=%d first=%v", checkErrNotExist.Load(), otherCheckErrs.Load(), firstCheckErr.Load())
	}
}

func TestReadFileGenuineDeleteReturnsErrNotExist(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "ephemeral.json")
	if err := WriteFile(path, []byte(`{"ok":true}`), false); err != nil {
		t.Fatal(err)
	}
	if data, err := ReadFile(path, 1024); err != nil || string(data) != `{"ok":true}` {
		t.Fatalf("ReadFile before delete = (%q, %v)", data, err)
	}
	if err := RemoveFile(path); err != nil {
		t.Fatalf("RemoveFile: %v", err)
	}
	if _, err := ReadFile(path, 1024); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("ReadFile after RemoveFile = %v, want fs.ErrNotExist", err)
	}
	if _, err := OpenRead(path, true); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("OpenRead after RemoveFile = %v, want fs.ErrNotExist", err)
	}
	if err := CheckPath(path, "file", true); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("CheckPath after RemoveFile = %v, want fs.ErrNotExist", err)
	}
	if err := ProtectFile(path); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("ProtectFile after RemoveFile = %v, want fs.ErrNotExist", err)
	}
}

func TestOpenValidatedRegularFileExhaustedRetriesNeverReturnErrNotExist(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "live.json")
	if err := WriteFile(path, []byte(`{"live":true}`), false); err != nil {
		t.Fatal(err)
	}

	// 1. Relentless Nlink == 0 across all bounded retries must close every
	// opened handle and return a non-fs.ErrNotExist contention error.
	var opened []*os.File
	attempts := 0
	sleepCalls := 0
	retryDelays := []time.Duration{0, time.Microsecond, 2 * time.Microsecond, 4 * time.Microsecond, 8 * time.Microsecond}
	wantAttempts := len(retryDelays) + 1
	file, err := openValidatedRegularFile(
		path,
		true,
		retryDelays,
		func(p string) (*os.File, error) {
			f, openErr := openNoFollowReadOnly(p)
			if openErr == nil {
				opened = append(opened, f)
			}
			return f, openErr
		},
		func(_ *os.File, _ string, _ bool) error {
			attempts++
			return errUnlinkedRegularFile
		},
		func(time.Duration) {
			sleepCalls++
		},
	)
	if file != nil {
		_ = file.Close()
		t.Fatalf("expected nil file on exhausted retries")
	}
	if attempts != wantAttempts {
		t.Fatalf("attempts = %d, want %d", attempts, wantAttempts)
	}
	if sleepCalls != len(retryDelays)-1 {
		t.Fatalf("sleepCalls = %d, want %d", sleepCalls, len(retryDelays)-1)
	}
	if err == nil {
		t.Fatal("expected contention error on exhausted retries, got nil")
	}
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, os.ErrNotExist) {
		t.Fatalf("exhausted retry error must not match fs.ErrNotExist: %v", err)
	}
	if !errors.Is(err, errPrivateFileReplaced) {
		t.Fatalf("exhausted retry error = %v, want errPrivateFileReplaced", err)
	}
	for i, f := range opened {
		if _, statErr := f.Stat(); statErr == nil {
			t.Fatalf("opened file descriptor %d leaked open after retry exhaustion", i)
		}
	}

	// 2. Transient Nlink == 0 on early attempts followed by a clean replacement
	// succeeds and returns the valid replacement handle with zero leaks.
	opened = nil
	attempts = 0
	file, err = openValidatedRegularFile(
		path,
		true,
		retryDelays,
		func(p string) (*os.File, error) {
			f, openErr := openNoFollowReadOnly(p)
			if openErr == nil {
				opened = append(opened, f)
			}
			return f, openErr
		},
		func(f *os.File, kind string, ownerOnly bool) error {
			attempts++
			if attempts <= 2 {
				return errUnlinkedRegularFile
			}
			return safe(f, kind, ownerOnly)
		},
		func(time.Duration) {},
	)
	if err != nil {
		t.Fatalf("expected recovery on attempt 3, got %v", err)
	}
	defer file.Close()
	if attempts != 3 {
		t.Fatalf("attempts = %d, want 3", attempts)
	}
	for i := 0; i < len(opened)-1; i++ {
		if _, statErr := opened[i].Stat(); statErr == nil {
			t.Fatalf("stale retry file descriptor %d leaked open", i)
		}
	}

	// 3. Genuine deletion mid-retry returns fs.ErrNotExist cleanly.
	delPath := filepath.Join(dir, "deleted-mid-retry.json")
	if err := WriteFile(delPath, []byte(`{"bye":true}`), false); err != nil {
		t.Fatal(err)
	}
	attempts = 0
	file, err = openValidatedRegularFile(
		delPath,
		true,
		retryDelays,
		openNoFollowReadOnly,
		func(_ *os.File, _ string, _ bool) error {
			attempts++
			if attempts == 1 {
				_ = os.Remove(delPath)
			}
			return errUnlinkedRegularFile
		},
		func(time.Duration) {},
	)
	if file != nil {
		_ = file.Close()
		t.Fatal("expected nil file after genuine deletion")
	}
	if !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("mid-retry genuine delete = %v, want fs.ErrNotExist", err)
	}
	if attempts != 1 {
		t.Fatalf("attempts = %d, want 1 (re-open should immediately observe ENOENT)", attempts)
	}

	// 4. Genuine deletion right before the final attempt returns fs.ErrNotExist.
	delFinalPath := filepath.Join(dir, "deleted-final.json")
	if err := WriteFile(delFinalPath, []byte(`{"bye":true}`), false); err != nil {
		t.Fatal(err)
	}
	file, err = openValidatedRegularFile(
		delFinalPath,
		true,
		nil,
		openNoFollowReadOnly,
		func(_ *os.File, _ string, _ bool) error {
			_ = os.Remove(delFinalPath)
			return errUnlinkedRegularFile
		},
		func(time.Duration) {},
	)
	if file != nil {
		_ = file.Close()
		t.Fatal("expected nil file after final-attempt deletion")
	}
	if !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("final-attempt genuine delete = %v, want fs.ErrNotExist", err)
	}
}

func TestReadFilePreservesFailClosedSafetyChecks(t *testing.T) {
	dir := t.TempDir()

	// Unsafe 0644 file must still be rejected.
	broad := filepath.Join(dir, "broad.json")
	if err := os.WriteFile(broad, []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(broad, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadFile(broad, 1024); !errors.Is(err, errUnsafePathPermissions) {
		t.Fatalf("ReadFile(0644) = %v, want errUnsafePathPermissions", err)
	}

	// Hard-linked file (Nlink > 1) must still be rejected.
	orig := filepath.Join(dir, "orig.json")
	alias := filepath.Join(dir, "alias.json")
	if err := WriteFile(orig, []byte("secret"), true); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(orig, alias); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadFile(orig, 1024); err == nil || errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("ReadFile(hardlink) = %v, want non-ErrNotExist error", err)
	}
	_ = os.Remove(alias)

	// Symlink file must still be rejected via O_NOFOLLOW.
	sym := filepath.Join(dir, "sym.json")
	if err := os.Symlink(orig, sym); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadFile(sym, 1024); err == nil || errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("ReadFile(symlink) = %v, want non-ErrNotExist error", err)
	}

	// FIFO special file must still be rejected without blocking.
	fifo := filepath.Join(dir, "pipe.fifo")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadFile(fifo, 1024); err == nil || errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("ReadFile(fifo) = %v, want non-ErrNotExist error", err)
	}
}

func TestEnsureDirFailClosedMatrix(t *testing.T) {
	base := t.TempDir()

	// 1. World-writable directories (0777, 0757, 0702) must fail closed without chmod.
	for _, perm := range []os.FileMode{0o777, 0o757, 0o702} {
		t.Run(fmt.Sprintf("world_writable_%04o", perm), func(t *testing.T) {
			dir := filepath.Join(base, fmt.Sprintf("ww-%04o", perm))
			if err := os.Mkdir(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(dir, perm); err != nil {
				t.Fatal(err)
			}
			if info, err := os.Stat(dir); err != nil || info.Mode().Perm() != perm {
				t.Fatalf("precondition mode = %04o (err=%v), want %04o", info.Mode().Perm(), err, perm)
			}
			err := EnsureDir(dir)
			if !errors.Is(err, errUnsafePathPermissions) {
				t.Fatalf("EnsureDir(%04o) = %v, want errUnsafePathPermissions", perm, err)
			}
			if info, statErr := os.Stat(dir); statErr != nil || info.Mode().Perm() != perm {
				t.Fatalf("EnsureDir mutated world-writable dir mode: got %04o want %04o (err=%v)", info.Mode().Perm(), perm, statErr)
			}

			// Creating a nested path inside a world-writable dir must also fail closed.
			nested := filepath.Join(dir, "child", "leaf")
			if nestedErr := EnsureDir(nested); !errors.Is(nestedErr, errUnsafePathPermissions) {
				t.Fatalf("EnsureDir(nested under %04o) = %v, want errUnsafePathPermissions", perm, nestedErr)
			}
			if _, statErr := os.Lstat(filepath.Join(dir, "child")); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("nested child created inside world-writable dir: err=%v", statErr)
			}
		})
	}

	// 2. Special mode bits (setgid 2775/2700, setuid 4700, sticky 1777/1700) must fail closed without chmod.
	specialCases := []struct {
		name string
		mode os.FileMode
	}{
		{"setgid_2775", os.ModeSetgid | 0o775},
		{"setgid_2700", os.ModeSetgid | 0o700},
		{"setuid_4700", os.ModeSetuid | 0o700},
		{"sticky_1777", os.ModeSticky | 0o777},
		{"sticky_1700", os.ModeSticky | 0o700},
	}
	const specialAndPermMask = os.ModeSetuid | os.ModeSetgid | os.ModeSticky | os.ModePerm
	for _, tc := range specialCases {
		t.Run(tc.name, func(t *testing.T) {
			dir := filepath.Join(base, tc.name)
			if err := os.Mkdir(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(dir, tc.mode); err != nil {
				t.Fatal(err)
			}
			preInfo, err := os.Stat(dir)
			if err != nil {
				t.Fatal(err)
			}
			if preInfo.Mode()&specialAndPermMask != tc.mode {
				t.Skipf("filesystem did not preserve mode %v (got %v)", tc.mode, preInfo.Mode())
			}

			if err := EnsureDir(dir); !errors.Is(err, errUnsafePathPermissions) {
				t.Fatalf("EnsureDir(%s) = %v, want errUnsafePathPermissions", tc.name, err)
			}
			postInfo, statErr := os.Stat(dir)
			if statErr != nil || postInfo.Mode()&specialAndPermMask != tc.mode {
				t.Fatalf("EnsureDir mutated %s mode: got %v want %v (err=%v)", tc.name, postInfo.Mode(), tc.mode, statErr)
			}

			// Creating a nested child under a special-bit directory must also fail closed.
			nested := filepath.Join(dir, "child")
			if err := EnsureDir(nested); !errors.Is(err, errUnsafePathPermissions) {
				t.Fatalf("EnsureDir(nested under %s) = %v, want errUnsafePathPermissions", tc.name, err)
			}
			if _, statErr := os.Lstat(nested); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("nested child created under %s: err=%v", tc.name, statErr)
			}
		})
	}

	// 3. Symlink to a directory (and nested path through symlink) must fail closed via O_NOFOLLOW.
	t.Run("symlink_target_and_ancestor", func(t *testing.T) {
		realDir := filepath.Join(base, "real-target-0755")
		if err := os.Mkdir(realDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(realDir, 0o755); err != nil {
			t.Fatal(err)
		}
		symDir := filepath.Join(base, "sym-dir")
		if err := os.Symlink(realDir, symDir); err != nil {
			t.Fatal(err)
		}

		if err := EnsureDir(symDir); err == nil {
			t.Fatal("EnsureDir accepted symlink directory")
		}
		if err := EnsureDir(symDir + string(filepath.Separator)); err == nil {
			t.Fatal("EnsureDir accepted symlink directory with trailing separator")
		}
		if info, err := os.Stat(realDir); err != nil || info.Mode().Perm() != 0o755 {
			t.Fatalf("EnsureDir via symlink mutated target mode: got %04o want 0755 (err=%v)", info.Mode().Perm(), err)
		}

		nestedViaSym := filepath.Join(symDir, "nested-child")
		if err := EnsureDir(nestedViaSym); err == nil {
			t.Fatal("EnsureDir created directory through intermediate symlink")
		}
		if _, err := os.Lstat(filepath.Join(realDir, "nested-child")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("EnsureDir created child inside symlink target: err=%v", err)
		}
	})

	// 4. Regular file target must fail closed without mutation.
	t.Run("regular_file_target", func(t *testing.T) {
		filePath := filepath.Join(base, "plain-file")
		if err := os.WriteFile(filePath, []byte("keep"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := EnsureDir(filePath); err == nil {
			t.Fatal("EnsureDir accepted regular file")
		}
		if info, err := os.Stat(filePath); err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("EnsureDir mutated regular file mode: got %04o (err=%v)", info.Mode().Perm(), err)
		}
	})

	// 5. Non-UPG supplementary group directory: 0750/0755 align with openValidatedParentDir
	// (no other user has write permission -> accepted and tightened to 0700), while 0770/0775
	// (group-writable by non-UPG group) must fail closed without chmod.
	t.Run("non_upg_supplementary_group_alignment", func(t *testing.T) {
		groups, err := os.Getgroups()
		if err != nil {
			t.Skipf("os.Getgroups: %v", err)
		}
		primaryGID := os.Getgid()
		var nonUPGGID int
		found := false
		for _, g := range groups {
			if g == primaryGID {
				continue
			}
			probe := filepath.Join(base, fmt.Sprintf("probe-gid-%d", g))
			if mkErr := os.Mkdir(probe, 0o700); mkErr != nil {
				t.Fatal(mkErr)
			}
			if chErr := os.Chown(probe, -1, g); chErr == nil {
				nonUPGGID = g
				found = true
				_ = os.Remove(probe)
				break
			}
			_ = os.Remove(probe)
		}
		if !found {
			t.Skip("no assignable non-primary supplementary group available")
		}

		for _, perm := range []os.FileMode{0o750, 0o755} {
			dir := filepath.Join(base, fmt.Sprintf("nonupg-safe-%04o", perm))
			if err := os.Mkdir(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Chown(dir, -1, nonUPGGID); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(dir, perm); err != nil {
				t.Fatal(err)
			}
			// Verify openValidatedParentDir accepts this non-group-writable dir.
			if pf, openErr := openValidatedParentDir(dir, false); openErr != nil {
				t.Fatalf("openValidatedParentDir(%04o non-UPG) = %v, want nil", perm, openErr)
			} else {
				_ = pf.Close()
			}
			// EnsureDir accepts and tightens to 0700.
			if err := EnsureDir(dir); err != nil {
				t.Fatalf("EnsureDir(%04o non-UPG) = %v, want nil", perm, err)
			}
			if err := CheckPath(dir, "directory", true); err != nil {
				t.Fatalf("CheckPath after EnsureDir(%04o non-UPG): %v", perm, err)
			}
		}

		for _, perm := range []os.FileMode{0o770, 0o775} {
			dir := filepath.Join(base, fmt.Sprintf("nonupg-writable-%04o", perm))
			if err := os.Mkdir(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Chown(dir, -1, nonUPGGID); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(dir, perm); err != nil {
				t.Fatal(err)
			}
			// Both openValidatedParentDir and EnsureDir must reject non-UPG group-writable dirs without chmod.
			if pf, openErr := openValidatedParentDir(dir, false); !errors.Is(openErr, errUnsafePathPermissions) {
				if pf != nil {
					_ = pf.Close()
				}
				t.Fatalf("openValidatedParentDir(%04o non-UPG) = %v, want errUnsafePathPermissions", perm, openErr)
			}
			if err := EnsureDir(dir); !errors.Is(err, errUnsafePathPermissions) {
				t.Fatalf("EnsureDir(%04o non-UPG) = %v, want errUnsafePathPermissions", perm, err)
			}
			if info, statErr := os.Stat(dir); statErr != nil || info.Mode().Perm() != perm {
				t.Fatalf("EnsureDir mutated non-UPG %04o dir: got %04o (err=%v)", perm, info.Mode().Perm(), statErr)
			}
		}
	})

	// 6. Calling EnsureDir on /tmp itself must fail closed, while creating a fresh
	// private subdirectory directly beneath /tmp must succeed at 0700.
	t.Run("system_tmp_root_boundary", func(t *testing.T) {
		if os.Getuid() != 0 {
			if err := EnsureDir("/tmp"); err == nil {
				t.Fatal("EnsureDir(/tmp) succeeded for non-root user")
			}
		}
		tmpProbe, err := os.MkdirTemp("/tmp", "linger-pfs-probe-*")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(tmpProbe); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(tmpProbe) })
		if err := EnsureDir(tmpProbe); err != nil {
			t.Fatalf("EnsureDir(fresh subdir under /tmp): %v", err)
		}
		if err := CheckPath(tmpProbe, "directory", true); err != nil {
			t.Fatalf("CheckPath(fresh subdir under /tmp): %v", err)
		}
	})
}

func TestEnsureDirLegitimateCreationAndUPGTightening(t *testing.T) {
	for _, mask := range []int{0o000, 0o002, 0o022} {
		t.Run(fmt.Sprintf("umask_%04o", mask), func(t *testing.T) {
			// Create base before setting umask 0000 because testing.T.TempDir
			// invokes os.Mkdir(..., 0o777) for the subtest directory.
			base := t.TempDir()
			if err := os.Chmod(base, 0o700); err != nil {
				t.Fatal(err)
			}

			prev := syscall.Umask(mask)
			defer syscall.Umask(prev)

			// Existing 0700 directory succeeds and remains 0700.
			existing0700 := filepath.Join(base, "existing-0700")
			if err := os.Mkdir(existing0700, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := EnsureDir(existing0700); err != nil {
				t.Fatalf("EnsureDir(existing 0700): %v", err)
			}
			if info, err := os.Stat(existing0700); err != nil || info.Mode().Perm() != 0o700 {
				t.Fatalf("existing0700 perm = %04o (err=%v), want 0700", info.Mode().Perm(), err)
			}

			// Fresh multi-level nested directory creation creates every level directly as 0700.
			nested := filepath.Join(base, "level1", "level2", "level3")
			if err := EnsureDir(nested); err != nil {
				t.Fatalf("EnsureDir(nested under umask %04o): %v", mask, err)
			}
			for _, rel := range []string{"level1", filepath.Join("level1", "level2"), filepath.Join("level1", "level2", "level3")} {
				p := filepath.Join(base, rel)
				info, err := os.Stat(p)
				if err != nil {
					t.Fatalf("stat %s: %v", rel, err)
				}
				if info.Mode().Perm() != 0o700 {
					t.Fatalf("%s perm under umask %04o = %04o, want 0700", rel, mask, info.Mode().Perm())
				}
				if err := CheckPath(p, "directory", true); err != nil {
					t.Fatalf("CheckPath(%s): %v", rel, err)
				}
			}

			// Pre-existing 0755 dir tightens cleanly to 0700.
			dir0755 := filepath.Join(base, "existing-0755")
			if err := os.Mkdir(dir0755, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(dir0755, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := EnsureDir(dir0755); err != nil {
				t.Fatalf("EnsureDir(existing 0755): %v", err)
			}
			if info, err := os.Stat(dir0755); err != nil || info.Mode().Perm() != 0o700 {
				t.Fatalf("dir0755 perm = %04o (err=%v), want 0700", info.Mode().Perm(), err)
			}
		})
	}

	// Legitimate Linux UPG 0775 and 0770 directories tighten to 0700.
	if _, ok := isPrimaryGroupNamedForUser(uint32(os.Getuid()), uint32(os.Getgid())); ok {
		t.Run("linux_upg_tightening", func(t *testing.T) {
			prev := syscall.Umask(0o002)
			defer syscall.Umask(prev)

			base := t.TempDir()
			for _, perm := range []os.FileMode{0o775, 0o770} {
				dir := filepath.Join(base, fmt.Sprintf("upg-%04o", perm))
				if err := os.Mkdir(dir, 0o777); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(dir, perm); err != nil {
					t.Fatal(err)
				}
				if err := EnsureDir(dir); err != nil {
					t.Fatalf("EnsureDir(UPG %04o): %v", perm, err)
				}
				if err := CheckPath(dir, "directory", true); err != nil {
					t.Fatalf("CheckPath after EnsureDir(UPG %04o): %v", perm, err)
				}
			}
		})
	}
}

func TestCanTightenUPGParentDirWithPolicyMatrix(t *testing.T) {
	t.Parallel()

	upgYes := func(uint32, uint32) bool { return true }
	upgNo := func(uint32, uint32) bool { return false }
	ancYes := func(string, uint32) bool { return true }
	ancNo := func(string, uint32) bool { return false }

	cases := []struct {
		name               string
		mode               fs.FileMode
		dirUID             uint32
		dirGID             uint32
		currentUID         uint32
		currentGID         uint32
		isUPG              func(uint32, uint32) bool
		hasPrivateAncestor func(string, uint32) bool
		want               bool
	}{
		{"strict_upg_0775_exposed_allowed", fs.ModeDir | 0o775, 1001, 1001, 1001, 1001, upgYes, ancNo, true},
		{"strict_upg_0770_exposed_allowed", fs.ModeDir | 0o770, 1001, 1001, 1001, 1001, upgYes, ancNo, true},
		{"macos_staff_0775_exposed_rejected", fs.ModeDir | 0o775, 501, 20, 501, 20, upgNo, ancNo, false},
		{"macos_staff_0770_exposed_rejected", fs.ModeDir | 0o770, 501, 20, 501, 20, upgNo, ancNo, false},
		{"macos_staff_0775_enclosed_allowed", fs.ModeDir | 0o775, 501, 20, 501, 20, upgNo, ancYes, true},
		{"macos_staff_0770_enclosed_allowed", fs.ModeDir | 0o770, 501, 20, 501, 20, upgNo, ancYes, true},
		{"linux_users_0775_exposed_rejected", fs.ModeDir | 0o775, 1000, 100, 1000, 100, upgNo, ancNo, false},
		{"linux_users_0770_exposed_rejected", fs.ModeDir | 0o770, 1000, 100, 1000, 100, upgNo, ancNo, false},
		{"linux_users_0775_enclosed_allowed", fs.ModeDir | 0o775, 1000, 100, 1000, 100, upgNo, ancYes, true},
		{"linux_users_0770_enclosed_allowed", fs.ModeDir | 0o770, 1000, 100, 1000, 100, upgNo, ancYes, true},
		{"world_writable_0777_enclosed_rejected", fs.ModeDir | 0o777, 501, 20, 501, 20, upgYes, ancYes, false},
		{"world_writable_0757_enclosed_rejected", fs.ModeDir | 0o757, 501, 20, 501, 20, upgYes, ancYes, false},
		{"world_writable_0702_enclosed_rejected", fs.ModeDir | 0o702, 501, 20, 501, 20, upgYes, ancYes, false},
		{"setgid_2775_enclosed_rejected", fs.ModeDir | os.ModeSetgid | 0o775, 501, 20, 501, 20, upgYes, ancYes, false},
		{"setgid_2700_enclosed_rejected", fs.ModeDir | os.ModeSetgid | 0o700, 501, 20, 501, 20, upgYes, ancYes, false},
		{"setuid_4775_enclosed_rejected", fs.ModeDir | os.ModeSetuid | 0o775, 501, 20, 501, 20, upgYes, ancYes, false},
		{"setuid_4700_enclosed_rejected", fs.ModeDir | os.ModeSetuid | 0o700, 501, 20, 501, 20, upgYes, ancYes, false},
		{"sticky_1775_enclosed_rejected", fs.ModeDir | os.ModeSticky | 0o775, 501, 20, 501, 20, upgYes, ancYes, false},
		{"sticky_1777_enclosed_rejected", fs.ModeDir | os.ModeSticky | 0o777, 501, 20, 501, 20, upgYes, ancYes, false},
		{"foreign_uid_0775_enclosed_rejected", fs.ModeDir | 0o775, 502, 20, 501, 20, upgYes, ancYes, false},
		{"supplementary_gid_0775_enclosed_rejected", fs.ModeDir | 0o775, 501, 80, 501, 20, upgYes, ancYes, false},
		{"supplementary_gid_0770_enclosed_rejected", fs.ModeDir | 0o770, 501, 80, 501, 20, upgYes, ancYes, false},
		{"regular_file_0664_enclosed_rejected", 0o664, 501, 20, 501, 20, upgYes, ancYes, false},
		{"already_safe_0755_enclosed_not_repaired", fs.ModeDir | 0o755, 501, 20, 501, 20, upgYes, ancYes, false},
		{"already_safe_0700_enclosed_not_repaired", fs.ModeDir | 0o700, 501, 20, 501, 20, upgYes, ancYes, false},
		{"nil_ancestor_callback_rejected", fs.ModeDir | 0o775, 501, 20, 501, 20, upgNo, nil, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := canTightenUPGParentDirWith(
				"/var/folders/ab/cdef/T/TestPrivate/001",
				tc.mode,
				tc.dirUID,
				tc.dirGID,
				tc.currentUID,
				tc.currentGID,
				tc.isUPG,
				tc.hasPrivateAncestor,
			)
			if got != tc.want {
				t.Fatalf("canTightenUPGParentDirWith(%s) = %v, want %v", tc.name, got, tc.want)
			}
		})
	}
}

func TestEnsureDirEnclosedVsExposedPrimaryGroupAndSymlinkAncestor(t *testing.T) {
	uid, gid := uint32(os.Getuid()), uint32(os.Getgid())

	// 1. Enclosed primary-group 0775 and 0770 directories inside a symlink-free
	// self-owned 0700 ancestor tighten cleanly to 0700 on both Linux and macOS,
	// including under umask 0002.
	t.Run("enclosed_primary_group_tightens_under_umask_0002", func(t *testing.T) {
		prev := syscall.Umask(0o002)
		defer syscall.Umask(prev)

		privRoot := t.TempDir()
		if err := os.Chmod(privRoot, 0o700); err != nil {
			t.Fatal(err)
		}
		for _, perm := range []os.FileMode{0o775, 0o770} {
			dirForEnsure := filepath.Join(privRoot, fmt.Sprintf("ensure-%04o", perm))
			if err := os.Mkdir(dirForEnsure, 0o777); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(dirForEnsure, perm); err != nil {
				t.Fatal(err)
			}
			if !hasOwnerOnlyAncestor(dirForEnsure, uid) {
				t.Fatalf("hasOwnerOnlyAncestor(%s) = false, want true", dirForEnsure)
			}
			if err := EnsureDir(dirForEnsure); err != nil {
				t.Fatalf("EnsureDir(enclosed %04o): %v", perm, err)
			}
			if err := CheckPath(dirForEnsure, "directory", true); err != nil {
				t.Fatalf("CheckPath after EnsureDir(enclosed %04o): %v", perm, err)
			}

			dirForWrite := filepath.Join(privRoot, fmt.Sprintf("write-%04o", perm))
			if err := os.Mkdir(dirForWrite, 0o777); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(dirForWrite, perm); err != nil {
				t.Fatal(err)
			}
			target := filepath.Join(dirForWrite, "state.json")
			if err := WriteFile(target, []byte(`{"ok":true}`), false); err != nil {
				t.Fatalf("WriteFile in enclosed %04o dir: %v", perm, err)
			}
			if err := CheckPath(dirForWrite, "directory", true); err != nil {
				t.Fatalf("CheckPath after WriteFile(enclosed %04o): %v", perm, err)
			}
		}
	})

	ensurePrimaryGID := func(t *testing.T, dir string) {
		t.Helper()
		if err := os.Chown(dir, -1, os.Getgid()); err != nil {
			t.Fatalf("Chown(%s, primary gid %d): %v", dir, gid, err)
		}
		info, err := os.Lstat(dir)
		if err != nil {
			t.Fatalf("Lstat(%s): %v", dir, err)
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || stat.Gid != gid {
			t.Fatalf("dir %s gid = %v (ok=%v), want primary gid %d", dir, stat.Gid, ok, gid)
		}
	}

	// 2. Exposed primary-group 0775 dir directly under /tmp (and under a 0755 dir
	// under /tmp) has no owner-only ancestor; when the primary group is not a
	// strict single-user UPG, both EnsureDir and WriteFile must fail closed
	// without mutating permissions.
	t.Run("exposed_primary_group_under_tmp_fails_closed", func(t *testing.T) {
		if hasOwnerOnlyAncestor("", uid) {
			t.Fatal("hasOwnerOnlyAncestor(\"\") = true, want false")
		}
		exposedDir, err := os.MkdirTemp("/tmp", "linger-pfs-exposed-*")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(exposedDir) })
		ensurePrimaryGID(t, exposedDir)
		if err := os.Chmod(exposedDir, 0o775); err != nil {
			t.Fatal(err)
		}
		if hasOwnerOnlyAncestor(exposedDir, uid) {
			t.Fatalf("hasOwnerOnlyAncestor(%s) = true, want false", exposedDir)
		}

		exposedParent0755, err := os.MkdirTemp("/tmp", "linger-pfs-exposed-0755-*")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(exposedParent0755) })
		if err := os.Chmod(exposedParent0755, 0o755); err != nil {
			t.Fatal(err)
		}
		exposedChild := filepath.Join(exposedParent0755, "sub-0775")
		if err := os.Mkdir(exposedChild, 0o700); err != nil {
			t.Fatal(err)
		}
		ensurePrimaryGID(t, exposedChild)
		if err := os.Chmod(exposedChild, 0o775); err != nil {
			t.Fatal(err)
		}
		if hasOwnerOnlyAncestor(exposedChild, uid) {
			t.Fatalf("hasOwnerOnlyAncestor(%s) = true, want false", exposedChild)
		}

		if !IsUserPrivateGroup(uid, gid) {
			for _, dir := range []string{exposedDir, exposedChild} {
				if err := EnsureDir(dir); !errors.Is(err, errUnsafePathPermissions) {
					t.Fatalf("EnsureDir(%s) = %v, want errUnsafePathPermissions", dir, err)
				}
				if info, statErr := os.Stat(dir); statErr != nil || info.Mode().Perm() != 0o775 {
					t.Fatalf("EnsureDir mutated exposed dir %s: got %04o (err=%v)", dir, info.Mode().Perm(), statErr)
				}
				if err := WriteFile(filepath.Join(dir, "secret.json"), []byte("x"), false); !errors.Is(err, errUnsafePathPermissions) {
					t.Fatalf("WriteFile(%s) = %v, want errUnsafePathPermissions", dir, err)
				}
				if info, statErr := os.Stat(dir); statErr != nil || info.Mode().Perm() != 0o775 {
					t.Fatalf("WriteFile mutated exposed dir %s: got %04o (err=%v)", dir, info.Mode().Perm(), statErr)
				}
			}
		}
	})

	// 3. A primary-group 0775 dir reached through an intermediate symlink inside
	// a 0700 ancestor must fail hasOwnerOnlyAncestor and fail closed on EnsureDir.
	t.Run("intermediate_symlink_inside_0700_ancestor_fails_closed", func(t *testing.T) {
		exposedBase, err := os.MkdirTemp("/tmp", "linger-pfs-sym-base-*")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(exposedBase) })
		if err := os.Chmod(exposedBase, 0o755); err != nil {
			t.Fatal(err)
		}
		targetChild := filepath.Join(exposedBase, "child-0775")
		if err := os.Mkdir(targetChild, 0o700); err != nil {
			t.Fatal(err)
		}
		ensurePrimaryGID(t, targetChild)
		if err := os.Chmod(targetChild, 0o775); err != nil {
			t.Fatal(err)
		}

		privRoot := t.TempDir()
		if err := os.Chmod(privRoot, 0o700); err != nil {
			t.Fatal(err)
		}
		sym := filepath.Join(privRoot, "escape-link")
		if err := os.Symlink(exposedBase, sym); err != nil {
			t.Fatal(err)
		}
		viaSym := filepath.Join(sym, "child-0775")

		if hasOwnerOnlyAncestor(viaSym, uid) {
			t.Fatalf("hasOwnerOnlyAncestor(%s) = true across intermediate symlink, want false", viaSym)
		}
		if canTightenUPGParentDirWith(
			viaSym,
			fs.ModeDir|0o775,
			uid,
			gid,
			uid,
			gid,
			func(uint32, uint32) bool { return false },
			hasOwnerOnlyAncestor,
		) {
			t.Fatalf("canTightenUPGParentDirWith(%s) = true across intermediate symlink, want false", viaSym)
		}
		if !IsUserPrivateGroup(uid, gid) {
			if err := EnsureDir(viaSym); !errors.Is(err, errUnsafePathPermissions) {
				t.Fatalf("EnsureDir(%s) = %v, want errUnsafePathPermissions", viaSym, err)
			}
			if info, statErr := os.Stat(targetChild); statErr != nil || info.Mode().Perm() != 0o775 {
				t.Fatalf("EnsureDir mutated symlink-reached targetChild: got %04o (err=%v)", info.Mode().Perm(), statErr)
			}
		}
	})

	// 4. Relative paths must fail closed in hasOwnerOnlyAncestor even when the
	// process working directory sits inside a self-owned 0700 directory.
	t.Run("relative_path_fails_closed_even_inside_0700_cwd", func(t *testing.T) {
		privRoot := t.TempDir()
		if err := os.Chmod(privRoot, 0o700); err != nil {
			t.Fatal(err)
		}
		relDir := filepath.Join(privRoot, "rel")
		relSub := filepath.Join(relDir, "sub")
		if err := os.MkdirAll(relSub, 0o700); err != nil {
			t.Fatal(err)
		}
		ensurePrimaryGID(t, relSub)
		if err := os.Chmod(relSub, 0o775); err != nil {
			t.Fatal(err)
		}
		t.Chdir(privRoot)

		for _, rel := range []string{"rel/sub", "./rel/sub", "."} {
			if hasOwnerOnlyAncestor(rel, uid) {
				t.Fatalf("hasOwnerOnlyAncestor(%q) = true inside 0700 cwd, want false", rel)
			}
		}
		if canTightenUPGParentDirWith(
			"rel/sub",
			fs.ModeDir|0o775,
			uid,
			gid,
			uid,
			gid,
			func(uint32, uint32) bool { return false },
			hasOwnerOnlyAncestor,
		) {
			t.Fatal("canTightenUPGParentDirWith(rel/sub) = true inside 0700 cwd, want false")
		}
		if !IsUserPrivateGroup(uid, gid) {
			if err := EnsureDir("rel/sub"); !errors.Is(err, errUnsafePathPermissions) {
				t.Fatalf("EnsureDir(rel/sub) = %v, want errUnsafePathPermissions", err)
			}
			if info, statErr := os.Stat(relSub); statErr != nil || info.Mode().Perm() != 0o775 {
				t.Fatalf("EnsureDir(rel/sub) mutated mode: got %04o (err=%v)", info.Mode().Perm(), statErr)
			}
		}
	})
}
