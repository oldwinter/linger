//go:build !windows

package localtools

import (
	"io/fs"
	"os"
	"runtime"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

func createTestFIFO3525(t *testing.T, path string) bool {
	t.Helper()
	if err := unix.Mkfifo(path, 0o600); err != nil {
		t.Fatalf("unix.Mkfifo(%q): %v", path, err)
	}
	return true
}

func makeRawFIFO3525(path string) error {
	return unix.Mkfifo(path, 0o600)
}

func openFDCount3525(t *testing.T) (int, bool) {
	t.Helper()
	if runtime.GOOS != "linux" {
		return 0, false
	}
	entries, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		t.Fatalf("os.ReadDir(/proc/self/fd): %v", err)
	}
	return len(entries), true
}

func assertDirPerm3525(t *testing.T, path string, want fs.FileMode) {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatalf("os.Lstat(%q): %v", path, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		t.Fatalf("%q is not a real directory: mode=%v", path, info.Mode())
	}
	if got := info.Mode().Perm(); got != want {
		t.Fatalf("directory %q perm = %04o, want %04o", path, got, want)
	}
}

func nlinkToUint643525[T ~uint16 | ~uint32 | ~uint64 | ~int32 | ~int64](v T) uint64 {
	return uint64(v)
}

func assertNlinkAtLeast3525(t *testing.T, path string, want uint64) {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatalf("os.Lstat(%q): %v", path, err)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat == nil {
		t.Fatalf("stat_t unavailable for %q", path)
	}
	if nlinkToUint643525(stat.Nlink) < want {
		t.Fatalf("%q nlink = %d, want >= %d", path, stat.Nlink, want)
	}
}
