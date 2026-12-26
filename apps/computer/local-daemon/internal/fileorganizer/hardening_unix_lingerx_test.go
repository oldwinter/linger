//go:build darwin || linux

package fileorganizer

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestHardeningSpecialFilesAndSymlinksSkippedWithoutBlocking(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	outside := t.TempDir()
	must(t, os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("secret"), 0o600))
	must(t, os.WriteFile(filepath.Join(root, "ok.txt"), []byte("ok.txt"), 0o600))

	// Create a named pipe (FIFO), an escaping symlink, and a dangling symlink.
	must(t, unix.Mkfifo(filepath.Join(root, "pipe.txt"), 0o600))
	must(t, os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(root, "escape.txt")))
	must(t, os.Symlink(filepath.Join(outside, "nonexistent.txt"), filepath.Join(root, "dangling.txt")))

	r := request{Action: "pick", Root: root, Storage: t.TempDir()}
	got := call(t, r)
	if len(got.Plan.Items) != 1 || got.Plan.Items[0].Source != "ok.txt" {
		t.Fatalf("expected only ok.txt in plan, got %+v", got.Plan.Items)
	}
	if got.Plan.Skipped != 3 {
		t.Fatalf("expected 3 skipped special/symlink entries, got %d", got.Plan.Skipped)
	}

	r.Action = "run"
	r.RootID = got.Plan.RootID
	r.Plan = got.Plan
	_ = call(t, r)
	contents(t, filepath.Join(root, "Documents", "ok.txt"), "ok.txt")
	contents(t, filepath.Join(outside, "secret.txt"), "secret")
}
