//go:build !windows

package native

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestCodexProjectMCPWriteLessFIFONeverBlocks(t *testing.T) {
	t.Parallel()

	t.Run("fifo_at_config_toml", func(t *testing.T) {
		t.Parallel()

		home := t.TempDir()
		if err := unix.Mkfifo(filepath.Join(home, codexConfigName), 0o600); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() {
			done <- codexProjectMCP(home, json.RawMessage(`{"mcpServers":{}}`))
		}()
		select {
		case err := <-done:
			if err == nil {
				t.Fatal("codexProjectMCP(FIFO config.toml) unexpectedly succeeded")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("codexProjectMCP blocked on write-less FIFO at config.toml")
		}
	})

	t.Run("fifo_at_home_dir", func(t *testing.T) {
		t.Parallel()

		parent := t.TempDir()
		homeFIFO := filepath.Join(parent, "codex-home")
		if err := unix.Mkfifo(homeFIFO, 0o600); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() {
			done <- codexProjectMCP(homeFIFO, json.RawMessage(`{"mcpServers":{}}`))
		}()
		select {
		case err := <-done:
			if err == nil {
				t.Fatal("codexProjectMCP(FIFO home) unexpectedly succeeded")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("codexProjectMCP blocked on write-less FIFO at home directory")
		}
	})

	t.Run("symlink_at_home_dir", func(t *testing.T) {
		t.Parallel()

		parent := t.TempDir()
		realDir := filepath.Join(parent, "real")
		if err := os.MkdirAll(realDir, 0o700); err != nil {
			t.Fatal(err)
		}
		linkHome := filepath.Join(parent, "link-home")
		if err := os.Symlink(realDir, linkHome); err != nil {
			t.Fatal(err)
		}
		if err := codexProjectMCP(linkHome, json.RawMessage(`{"mcpServers":{}}`)); err == nil {
			t.Fatal("codexProjectMCP accepted symlinked home directory")
		}
	})
}
