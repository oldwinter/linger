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

func TestHardeningStorageSymlinkRejection(t *testing.T) {
	t.Run("symlinked_storage_dir_rejected", func(t *testing.T) {
		r := fixture(t, "a.txt")
		outside := t.TempDir()
		linkStorage := filepath.Join(t.TempDir(), "storage-link")
		must(t, os.Symlink(outside, linkStorage))

		req := request{Action: "pick", Root: r.Root, Storage: linkStorage}
		if _, err := dispatch(req); err == nil {
			t.Fatal("expected symlinked storage dir to be rejected")
		}
		entries, err := os.ReadDir(outside)
		must(t, err)
		if len(entries) != 0 {
			t.Fatalf("symlinked storage target was mutated: %v", entries)
		}
	})

	t.Run("symlinked_state_subdir_rejected", func(t *testing.T) {
		r := fixture(t, "a.txt")
		entries, err := os.ReadDir(r.Storage)
		must(t, err)
		var stateSub string
		for _, e := range entries {
			if e.IsDir() {
				stateSub = filepath.Join(r.Storage, e.Name())
				break
			}
		}
		outside := t.TempDir()
		must(t, os.RemoveAll(stateSub))
		must(t, os.Symlink(outside, stateSub))

		if _, err := dispatch(r); err == nil {
			t.Fatal("expected symlinked state subdir to be rejected")
		}
		outEntries, err := os.ReadDir(outside)
		must(t, err)
		if len(outEntries) != 0 {
			t.Fatalf("symlinked state subdir target was mutated: %v", outEntries)
		}
	})

	t.Run("symlinked_rules_and_lock_rejected", func(t *testing.T) {
		r := fixture(t, "a.txt")
		outside := t.TempDir()
		outsideFile := filepath.Join(outside, "victim.json")
		must(t, os.WriteFile(outsideFile, []byte("keep"), 0o600))

		rulesPath := filepath.Join(r.Storage, "rules.json")
		must(t, os.Symlink(outsideFile, rulesPath))
		saveReq := request{Action: "save", Root: r.Root, RootID: r.RootID, Storage: r.Storage, Rules: r.Rules}
		if _, err := dispatch(saveReq); err == nil {
			t.Fatal("expected symlinked rules.json to be rejected on save")
		}
		contents(t, outsideFile, "keep")
		must(t, os.Remove(rulesPath))

		entries, err := os.ReadDir(r.Storage)
		must(t, err)
		var stateSub string
		for _, e := range entries {
			if e.IsDir() {
				stateSub = filepath.Join(r.Storage, e.Name())
				break
			}
		}
		lockPath := filepath.Join(stateSub, "lock")
		must(t, os.Remove(lockPath))
		must(t, os.Symlink(outsideFile, lockPath))
		if _, err := dispatch(r); err == nil {
			t.Fatal("expected symlinked lock file to be rejected")
		}
		contents(t, outsideFile, "keep")
	})

	t.Run("in_flight_storage_symlink_swap_confined_to_pinned_root", func(t *testing.T) {
		r := fixture(t, "a.txt")
		storageRoot, stateRoot, err := openPinnedStorage(r.Root, r.RootID, r.Storage)
		must(t, err)
		defer storageRoot.Close()
		defer stateRoot.Close()

		// Swap the storage path on disk with a symlink to an outside directory
		// after pinning. All pinned operations must remain confined to the
		// original directory and never touch the symlink target.
		movedOrig := filepath.Join(t.TempDir(), "orig-storage")
		outside := t.TempDir()
		must(t, os.Rename(r.Storage, movedOrig))
		must(t, os.Symlink(outside, r.Storage))

		rules := defaults()
		rules[0].Folder = "PinnedPhotos"
		must(t, writeToRoot(storageRoot, "rules.json", rules))
		var loaded []rule
		must(t, loadFromRoot(storageRoot, "rules.json", &loaded))
		if len(loaded) != len(rules) || loaded[0].Folder != "PinnedPhotos" {
			t.Fatalf("unexpected rules loaded from pinned storageRoot: %+v", loaded)
		}

		outEntries, err := os.ReadDir(outside)
		must(t, err)
		if len(outEntries) != 0 {
			t.Fatalf("in-flight symlink swap escaped pinned storageRoot: %v", outEntries)
		}
	})

	t.Run("nested_storage_through_symlinked_parent_rejected_without_mkdir", func(t *testing.T) {
		r := fixture(t, "a.txt")
		outside := t.TempDir()
		linkParent := filepath.Join(t.TempDir(), "link-parent")
		must(t, os.Symlink(outside, linkParent))

		nestedStorage := filepath.Join(linkParent, "nested", "state")
		req := request{Action: "pick", Root: r.Root, Storage: nestedStorage}
		if _, err := dispatch(req); err == nil {
			t.Fatal("expected nested storage under symlinked parent to be rejected")
		}
		outEntries, err := os.ReadDir(outside)
		must(t, err)
		if len(outEntries) != 0 {
			t.Fatalf("nested Mkdir followed symlinked parent into outside: %v", outEntries)
		}
	})
}
