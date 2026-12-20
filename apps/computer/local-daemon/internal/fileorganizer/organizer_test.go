package fileorganizer

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func fixture(t *testing.T, names ...string) request {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	must(t, err)
	for _, name := range names {
		must(t, os.WriteFile(filepath.Join(root, name), []byte(name), 0o600))
	}
	r := request{Action: "pick", Root: root, Storage: t.TempDir()}
	p := call(t, r).Plan
	r.RootID, r.Plan, r.Rules, r.Action = p.RootID, p, p.Rules, "run"
	return r
}
func call(t *testing.T, r request) result {
	t.Helper()
	input, err := json.Marshal(r)
	must(t, err)
	var out bytes.Buffer
	if Run(bytes.NewReader(input), &out) != 0 {
		t.Fatal("command failed")
	}
	var got result
	must(t, json.Unmarshal(out.Bytes(), &got))
	if got.Code != "" {
		t.Fatal(got.Code)
	}
	return got
}
func contents(t *testing.T, path, want string) {
	t.Helper()
	data, err := os.ReadFile(path)
	must(t, err)
	if string(data) != want {
		t.Fatalf("%s: got %q", filepath.Base(path), data)
	}
}
func TestPreviewRulesExclusionAndOwnerIsolation(t *testing.T) {
	r := fixture(t, "A picture.JPG", "notes.txt", "song.mp3", "a.zip", "skip.sh", ".hidden")
	if len(r.Plan.Items) != 5 || r.Plan.Skipped != 1 {
		t.Fatal(r.Plan)
	}
	r.Action = "save"
	r.Rules[0].Folder = "Photos"
	r.Rules[0].Prefix = "Trip-"
	r.Rules[2].Enabled = false
	r.Exclude = []string{"skip.sh"}
	r.Plan = call(t, r).Plan
	if r.Plan.Items[0].Name != "Trip-A-picture.JPG" {
		t.Fatal(r.Plan.Items)
	}
	if _, err := os.Stat(filepath.Join(r.Root, "Photos")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("preview mutated directory")
	}
	r.Action = "run"
	got := call(t, r)
	if len(got.Batches) != 1 || len(got.Batches[0].Items) != 3 {
		t.Fatal(got)
	}
	for file, original := range map[string]string{"Photos/Trip-A-picture.JPG": "A picture.JPG", "song.mp3": "song.mp3", ".hidden": ".hidden", "skip.sh": "skip.sh", "Documents/notes.txt": "notes.txt", "Archives/a.zip": "a.zip"} {
		contents(t, filepath.Join(r.Root, file), original)
	}
	fresh := request{Root: r.Root, Storage: r.Storage, Action: "pick"}
	res := call(t, fresh)
	if res.Plan.Rules[0].Folder != "Photos" || res.Plan.Items[0].State != "pending" {
		t.Fatal("group rule or individual exclusion persisted incorrectly")
	}
	fresh.Storage = t.TempDir()
	other := call(t, fresh)
	if len(other.Batches) != 0 || other.Plan.Rules[0].Folder != "Images" {
		t.Fatal("owner leak")
	}
}

func TestConflictsAndTraversal(t *testing.T) {
	r := fixture(t, "a b.jpg", "a-b.jpg")
	if r.Plan.Items[1].Issue != "occupied" {
		t.Fatal("missed duplicate destination")
	}
	if _, err := dispatch(r); !errors.Is(err, errInvalid) {
		t.Fatal(err)
	}
	for _, name := range []string{"..", "../escape", "/tmp/escape", `C:\escape`, `..\escape`, "CON", "x:stream", "foo.", "\u202eabc", "\n"} {
		r.Rules[0].Folder = name
		if validRules(r.Rules) {
			t.Fatalf("accepted %q", name)
		}
		r.Plan.Items[0].Folder = name
		r.Plan.Items[1].State = "excluded"
		if _, err := dispatch(r); !errors.Is(err, errInvalid) {
			t.Fatal(err)
		}
	}
	r = fixture(t, "a.txt")
	must(t, os.Mkdir(filepath.Join(r.Root, "Documents"), 0o700))
	path := filepath.Join(r.Root, "Documents", "a.txt")
	must(t, os.WriteFile(path, []byte("existing"), 0o600))
	if _, err := dispatch(r); !errors.Is(err, errChanged) {
		t.Fatal(err)
	}
	r.Action = "pick"
	if call(t, r).Plan.Items[0].Issue != "occupied" {
		t.Fatal("missed conflict")
	}
	contents(t, path, "existing")
}

func TestStaleLastItemStopsBatchEvenWithRestoredMtime(t *testing.T) {
	r := fixture(t, "a.txt", "b.txt")
	src := filepath.Join(r.Root, "b.txt")
	info, err := os.Stat(src)
	must(t, err)
	must(t, os.WriteFile(src, []byte("other"), 0o600))
	must(t, os.Chtimes(src, info.ModTime(), info.ModTime()))
	if _, err := dispatch(r); !errors.Is(err, errChanged) {
		t.Fatal(err)
	}
	contents(t, filepath.Join(r.Root, "a.txt"), "a.txt")
	if _, err := os.Stat(filepath.Join(r.Root, "Documents")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
}
func TestNoFollowEvenWhenSwappedAfterPreflight(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating symlinks needs a privilege on Windows")
	}
	r := fixture(t, "a.txt")
	outside := t.TempDir()
	must(t, os.Symlink(outside, filepath.Join(r.Root, "Documents")))
	must(t, os.Symlink(filepath.Join(r.Root, "a.txt"), filepath.Join(r.Root, "alias")))
	r.Action = "pick"
	p := call(t, r).Plan
	if len(p.Items) != 1 || p.Items[0].Issue != "occupied" {
		t.Fatal(p)
	}
	must(t, os.Remove(filepath.Join(r.Root, "Documents")))
	root, err := os.OpenRoot(r.Root)
	must(t, err)
	defer root.Close()
	b := batch{Items: r.Plan.Items}
	err = b.apply(root, false, func() error {
		if b.Items[0].State == "moving" {
			must(t, os.Remove(filepath.Join(r.Root, "Documents")))
			must(t, os.Symlink(outside, filepath.Join(r.Root, "Documents")))
		}
		return nil
	})
	if !errors.Is(err, errChanged) {
		t.Fatal(err)
	}
	files, err := os.ReadDir(outside)
	must(t, err)
	if len(files) != 0 {
		t.Fatal("escaped root")
	}
	contents(t, filepath.Join(r.Root, "a.txt"), "a.txt")
}
func TestAtomicRenameNeverReplaces(t *testing.T) {
	r := fixture(t, "a.txt", "b.txt")
	dir, err := os.Open(r.Root)
	must(t, err)
	defer dir.Close()
	if rename(dir, "a.txt", dir, "b.txt") == nil {
		t.Fatal("overwrote target")
	}
	contents(t, filepath.Join(r.Root, "b.txt"), "b.txt")
	contents(t, filepath.Join(r.Root, "a.txt"), "a.txt")
}
func TestInterruptBeforeAndAfterRenameThenResume(t *testing.T) {
	for _, at := range []int{2, 3, 4, 5} {
		r := fixture(t, "a.txt", "b.txt")
		root, err := os.OpenRoot(r.Root)
		must(t, err)
		b := batch{RootID: r.RootID, Items: r.Plan.Items}
		var snapshot []byte
		count := 0
		interrupted := errors.New("power cut")
		err = b.apply(root, false, func() error {
			count++
			if count == at {
				return interrupted
			}
			snapshot, err = json.Marshal(b)
			return err
		})
		if !errors.Is(err, interrupted) {
			t.Fatal(err)
		}
		var restored batch
		must(t, json.Unmarshal(snapshot, &restored))
		must(t, restored.apply(root, false, func() error { return nil }))
		for _, it := range restored.Items {
			if it.State != "moved" {
				t.Fatal(it)
			}
			contents(t, filepath.Join(r.Root, it.Folder, it.Name), it.Source)
		}
		count = 0
		err = restored.apply(root, true, func() error {
			count++
			if count == at {
				return interrupted
			}
			snapshot, err = json.Marshal(restored)
			return err
		})
		if !errors.Is(err, interrupted) {
			t.Fatal(err)
		}
		var restart batch
		must(t, json.Unmarshal(snapshot, &restart))
		must(t, restart.apply(root, true, func() error { return nil }))
		for _, it := range restart.Items {
			contents(t, filepath.Join(r.Root, it.Source), it.Source)
		}
		must(t, root.Close())
	}
}
func TestPartialUndoProtectsEditsAndNewOriginals(t *testing.T) {
	r := fixture(t, "a.txt", "b.txt", "c.txt")
	reviewed := call(t, r).Batches[0]
	moved := filepath.Join(r.Root, "Documents", "a.txt")
	original := filepath.Join(r.Root, "b.txt")
	must(t, os.WriteFile(moved, []byte("edited"), 0o600))
	must(t, os.WriteFile(original, []byte("new"), 0o600))
	r.Action, r.Expected, r.Plan = "undo", &reviewed, nil
	partial := call(t, r).Batches[0]
	items := partial.Items
	if items[0].Issue != "changed" || items[1].Issue != "occupied" || items[2].State != "restored" {
		t.Fatal(items)
	}
	contents(t, moved, "edited")
	contents(t, original, "new")
	contents(t, filepath.Join(r.Root, "c.txt"), "c.txt")
	if _, err := dispatch(r); !errors.Is(err, errChanged) {
		t.Fatal("stale batch was accepted")
	}
	r.Expected = &partial
	must(t, os.Remove(original))
	if call(t, r).Batches[0].Items[1].State != "restored" {
		t.Fatal("retry failed")
	}
	contents(t, original, "b.txt")
	contents(t, moved, "edited")
}

func TestSourceSwapBetweenPreflightAndRenameRetiresPlan(t *testing.T) {
	r := fixture(t, "a.txt", "b.txt")
	root, err := os.OpenRoot(r.Root)
	must(t, err)
	defer root.Close()
	b := batch{Items: r.Plan.Items}
	err = b.apply(root, false, func() error {
		if b.Items[1].State == "moving" {
			must(t, os.WriteFile(filepath.Join(r.Root, "b.txt"), []byte("changed"), 0o600))
		}
		return nil
	})
	if !errors.Is(err, errChanged) || !b.Stale || b.Items[0].State != "moved" {
		t.Fatal(b, err)
	}
	if err := b.apply(root, false, func() error { return nil }); !errors.Is(err, errInvalid) {
		t.Fatal("resumed a stale plan")
	}
	must(t, b.apply(root, true, func() error { return nil }))
	contents(t, filepath.Join(r.Root, "a.txt"), "a.txt")
	contents(t, filepath.Join(r.Root, "b.txt"), "changed")
}

func TestReplacedRootCannotReusePreview(t *testing.T) {
	r := fixture(t, "a.txt")
	other := fixture(t, "a.txt")
	r.Root = other.Root
	if _, err := dispatch(r); !errors.Is(err, errChanged) {
		t.Fatal(err)
	}
	contents(t, filepath.Join(other.Root, "a.txt"), "a.txt")
}
