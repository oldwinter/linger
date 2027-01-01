//go:build !windows

package mcpproxy

import (
	"testing"

	"golang.org/x/sys/unix"
)

func createTestFIFO(t *testing.T, path string) bool {
	t.Helper()
	if err := unix.Mkfifo(path, 0o600); err != nil {
		t.Fatalf("unix.Mkfifo(%q): %v", path, err)
	}
	return true
}
