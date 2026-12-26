package fileorganizer

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"

	statefs "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func TestHardeningCaseFoldedFolderCollisionBlockedBeforeMutation(t *testing.T) {
	cases := []struct {
		name    string
		folderA string
		folderB string
	}{
		{name: "ascii_case", folderA: "Media", folderB: "media"},
		{name: "unicode_nfc_nfd", folderA: "Caf\u00e9", folderB: "Cafe\u0301"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := fixture(t, "a.jpg", "b.txt")
			r.Action = "preview"
			r.Rules[0].Folder = tc.folderA
			r.Rules[1].Folder = tc.folderB
			p := call(t, r).Plan
			if len(p.Items) != 2 {
				t.Fatalf("expected 2 items, got %d", len(p.Items))
			}
			if p.Items[0].Issue != "" || p.Items[1].Issue != "occupied" {
				t.Fatalf("expected second item to report folder collision occupied, got %+v", p.Items)
			}

			// Even if a caller bypasses preview and clears Issue, run must reject
			// before creating any folder or moving the first file.
			p.Items[1].Issue = ""
			r.Action = "run"
			r.Plan = p
			if _, err := dispatch(r); !errors.Is(err, errInvalid) {
				t.Fatalf("expected errInvalid for conflicting folder spellings, got %v", err)
			}
			contents(t, filepath.Join(r.Root, "a.jpg"), "a.jpg")
			contents(t, filepath.Join(r.Root, "b.txt"), "b.txt")
			if _, err := os.Lstat(filepath.Join(r.Root, tc.folderA)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("folder %q should not have been created: %v", tc.folderA, err)
			}
		})
	}
}

func TestHardeningMkdirFailureClearsCreatingAndPreventsForeignDirAdoption(t *testing.T) {
	r := fixture(t, "a.txt")
	root, err := os.OpenRoot(r.Root)
	must(t, err)
	defer root.Close()

	b := batch{RootID: r.RootID, Items: r.Plan.Items}
	var lastSaved []byte
	injected := false
	err = b.apply(root, false, func() error {
		var marshalErr error
		lastSaved, marshalErr = json.Marshal(b)
		if marshalErr != nil {
			return marshalErr
		}
		if b.Creating == "Documents" && !injected {
			injected = true
			// Simulate another process creating an empty directory before Mkdir runs.
			must(t, os.Mkdir(filepath.Join(r.Root, "Documents"), 0o700))
		}
		return nil
	})
	if !errors.Is(err, os.ErrExist) && !errors.Is(err, errOccupied) {
		t.Fatalf("expected occupied/exist error on colliding mkdir, got %v", err)
	}
	if b.Creating != "" {
		t.Fatalf("expected b.Creating cleared after mkdir failure, got %q", b.Creating)
	}
	if b.Items[0].Issue != "occupied" {
		t.Fatalf("expected item issue occupied after mkdir failure, got %q", b.Items[0].Issue)
	}

	var persisted batch
	must(t, json.Unmarshal(lastSaved, &persisted))
	if persisted.Creating != "" {
		t.Fatalf("expected persisted Creating cleared after mkdir failure, got %q", persisted.Creating)
	}

	// Resuming from the persisted journal must NOT adopt the foreign empty directory.
	if err := persisted.apply(root, false, func() error { return nil }); !errors.Is(err, errChanged) {
		t.Fatalf("expected errChanged rather than adopting foreign dir, got %v", err)
	}
	contents(t, filepath.Join(r.Root, "a.txt"), "a.txt")
	entries, err := os.ReadDir(filepath.Join(r.Root, "Documents"))
	must(t, err)
	if len(entries) != 0 {
		t.Fatalf("foreign directory was mutated: %v", entries)
	}
}

func TestHardeningIntraBatchDuplicateSourceAndTargetRejectedWithoutMutation(t *testing.T) {
	t.Run("duplicate_source", func(t *testing.T) {
		r := fixture(t, "a.txt")
		dup := r.Plan.Items[0]
		dup.Name = "copy.txt"
		r.Plan.Items = append(r.Plan.Items, dup)
		if _, err := dispatch(r); !errors.Is(err, errInvalid) {
			t.Fatalf("expected errInvalid for duplicate source, got %v", err)
		}
		contents(t, filepath.Join(r.Root, "a.txt"), "a.txt")
		if _, err := os.Lstat(filepath.Join(r.Root, "Documents")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("Documents should not have been created: %v", err)
		}
	})

	t.Run("colliding_target_case_insensitive", func(t *testing.T) {
		r := fixture(t, "a.txt", "b.txt")
		r.Plan.Items[0].Name = "Report.txt"
		r.Plan.Items[1].Name = "report.txt"
		if _, err := dispatch(r); !errors.Is(err, errInvalid) {
			t.Fatalf("expected errInvalid for colliding targets, got %v", err)
		}
		contents(t, filepath.Join(r.Root, "a.txt"), "a.txt")
		contents(t, filepath.Join(r.Root, "b.txt"), "b.txt")
		if _, err := os.Lstat(filepath.Join(r.Root, "Documents")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("Documents should not have been created: %v", err)
		}
	})

	t.Run("inconsistent_folder_dir_id", func(t *testing.T) {
		r := fixture(t, "a.txt", "b.txt")
		r.Plan.Items[0].DirID = ""
		r.Plan.Items[1].DirID = "1:2"
		if _, err := dispatch(r); !errors.Is(err, errInvalid) {
			t.Fatalf("expected errInvalid for inconsistent dirId, got %v", err)
		}
		contents(t, filepath.Join(r.Root, "a.txt"), "a.txt")
		contents(t, filepath.Join(r.Root, "b.txt"), "b.txt")
	})
}

func TestHardeningConcurrentDispatchReturnsBusyCode(t *testing.T) {
	r := fixture(t, "a.txt")
	// Locate the per-folder state directory created during fixture's pick.
	entries, err := os.ReadDir(r.Storage)
	must(t, err)
	var lockPath string
	for _, entry := range entries {
		if entry.IsDir() {
			lockPath = filepath.Join(r.Storage, entry.Name(), "lock")
			break
		}
	}
	if lockPath == "" {
		t.Fatal("failed to locate per-folder state directory")
	}

	lock, held, err := statefs.AcquireLock(lockPath)
	must(t, err)
	if !held {
		t.Fatal("failed to acquire test lock")
	}
	defer statefs.ReleaseLock(lock)

	const workers = 4
	var wg sync.WaitGroup
	codes := make([]string, workers)
	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			payload, mErr := json.Marshal(r)
			if mErr != nil {
				codes[idx] = "marshal_err"
				return
			}
			var out bytes.Buffer
			if exitCode := Run(bytes.NewReader(payload), &out); exitCode != 0 {
				codes[idx] = "exit_nonzero"
				return
			}
			var got result
			if uErr := json.Unmarshal(out.Bytes(), &got); uErr != nil {
				codes[idx] = "unmarshal_err"
				return
			}
			codes[idx] = got.Code
		}(i)
	}
	wg.Wait()

	for i, code := range codes {
		if code != "busy" {
			t.Fatalf("worker %d: expected code %q under lock contention, got %q", i, "busy", code)
		}
	}
	contents(t, filepath.Join(r.Root, "a.txt"), "a.txt")
}

func TestHardeningRejectsOverlappingAndUncleanStoragePaths(t *testing.T) {
	r := fixture(t, "a.txt")
	parentOfRoot := filepath.Dir(r.Root)
	childOfRoot := filepath.Join(r.Root, "organizer-state")
	uncleanStorage := t.TempDir() + string(filepath.Separator) + "sub" + string(filepath.Separator) + ".." + string(filepath.Separator) + "state"

	badStorages := []struct {
		name    string
		storage string
	}{
		{name: "same_as_root", storage: r.Root},
		{name: "inside_root", storage: childOfRoot},
		{name: "ancestor_of_root", storage: parentOfRoot},
		{name: "unclean_dotdot", storage: uncleanStorage},
		{name: "nul_byte", storage: filepath.Join(t.TempDir(), "bad\x00path")},
	}

	// On macOS, /var is a symlink to /private/var; test un-resolved alias pointing into Root.
	if runtime.GOOS == "darwin" && len(r.Root) > len("/private") && r.Root[:len("/private")] == "/private" {
		aliasInsideRoot := filepath.Join(r.Root[len("/private"):], "alias-state")
		badStorages = append(badStorages, struct {
			name    string
			storage string
		}{name: "darwin_symlink_alias_inside_root", storage: aliasInsideRoot})
	}

	for _, tc := range badStorages {
		t.Run(tc.name, func(t *testing.T) {
			req := request{Action: "pick", Root: r.Root, Storage: tc.storage}
			if _, err := dispatch(req); !errors.Is(err, errInvalid) {
				t.Fatalf("storage %q: expected errInvalid, got %v", tc.storage, err)
			}
		})
	}

	// Confirm nothing leaked into Root.
	if _, err := os.Lstat(filepath.Join(r.Root, "rules.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rules.json leaked into root: %v", err)
	}
	if _, err := os.Lstat(childOfRoot); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("child storage directory leaked into root: %v", err)
	}
}

func TestHardeningCorruptJournalAndTrailingInputFailClosed(t *testing.T) {
	t.Run("trailing_json_tokens_rejected", func(t *testing.T) {
		r := fixture(t, "a.txt")
		first, err := json.Marshal(r)
		must(t, err)
		for _, suffix := range []string{" garbage", string(first)} {
			var out bytes.Buffer
			if code := Run(bytes.NewReader(append(append([]byte{}, first...), suffix...)), &out); code == 0 {
				t.Fatalf("expected non-zero exit for trailing stdin suffix %q", suffix)
			}
		}
		contents(t, filepath.Join(r.Root, "a.txt"), "a.txt")
	})

	t.Run("corrupt_and_semantically_invalid_journals_preserved", func(t *testing.T) {
		r := fixture(t, "a.txt")
		ran := call(t, r)
		b := ran.Batches[0]

		entries, err := os.ReadDir(r.Storage)
		must(t, err)
		var stateDir string
		for _, e := range entries {
			if e.IsDir() {
				stateDir = filepath.Join(r.Storage, e.Name())
				break
			}
		}
		journalPath := filepath.Join(stateDir, b.ID)

		badPayloads := []struct {
			name string
			data []byte
		}{
			{name: "truncated_json", data: []byte(`{"id":"` + b.ID + `","rootId":`)},
			{name: "null_json", data: []byte(`null`)},
			{name: "empty_items", data: []byte(`{"id":"` + b.ID + `","rootId":"` + r.RootID + `","items":[]}`)},
			{name: "invalid_creating_traversal", data: []byte(`{"id":"` + b.ID + `","rootId":"` + r.RootID + `","creating":"../escape","items":[{"source":"a.txt","folder":"Documents","name":"a.txt","group":"Documents","stamp":"1:2:3:4","dirId":"1:2","state":"moved"}]}`)},
			{name: "invalid_item_state", data: []byte(`{"id":"` + b.ID + `","rootId":"` + r.RootID + `","items":[{"source":"a.txt","folder":"Documents","name":"a.txt","group":"Documents","stamp":"1:2:3:4","dirId":"1:2","state":"bogus"}]}`)},
			{name: "empty_stamp", data: []byte(`{"id":"` + b.ID + `","rootId":"` + r.RootID + `","items":[{"source":"a.txt","folder":"Documents","name":"a.txt","group":"Documents","stamp":"","dirId":"1:2","state":"moved"}]}`)},
			{name: "oversized_journal", data: bytes.Repeat([]byte(" "), (2<<20)+64)},
		}

		for _, tc := range badPayloads {
			t.Run(tc.name, func(t *testing.T) {
				must(t, os.WriteFile(journalPath, tc.data, 0o600))
				histReq := request{Action: "history", Root: r.Root, RootID: r.RootID, Storage: r.Storage}
				if _, err := dispatch(histReq); err == nil {
					t.Fatalf("%s: expected history/readBatch fail-closed error, got nil", tc.name)
				}
				undoReq := request{Action: "undo", Root: r.Root, RootID: r.RootID, Storage: r.Storage, Expected: &b}
				if _, err := dispatch(undoReq); err == nil {
					t.Fatalf("%s: expected undo fail-closed error, got nil", tc.name)
				}
				// The damaged journal file must remain intact on disk (never silently overwritten).
				after, readErr := os.ReadFile(journalPath)
				must(t, readErr)
				if !bytes.Equal(after, tc.data) {
					t.Fatalf("%s: corrupted journal was modified on disk", tc.name)
				}
			})
		}
	})

	t.Run("corrupt_rules_json_fails_closed_without_overwrite", func(t *testing.T) {
		r := fixture(t, "a.txt")
		rulesPath := filepath.Join(r.Storage, "rules.json")
		for _, bad := range [][]byte{[]byte(`{broken`), []byte(`null`)} {
			must(t, os.WriteFile(rulesPath, bad, 0o600))
			pickReq := request{Action: "pick", Root: r.Root, Storage: r.Storage}
			if _, err := dispatch(pickReq); err == nil {
				t.Fatalf("expected error for corrupt rules %q", bad)
			}
			after, err := os.ReadFile(rulesPath)
			must(t, err)
			if !bytes.Equal(after, bad) {
				t.Fatalf("corrupt rules.json was overwritten")
			}
		}
	})

	t.Run("corrupt_history_does_not_mask_primary_action_error", func(t *testing.T) {
		r := fixture(t, "a.txt")
		ran := call(t, r)
		b := ran.Batches[0]
		entries, err := os.ReadDir(r.Storage)
		must(t, err)
		var stateDir string
		for _, e := range entries {
			if e.IsDir() {
				stateDir = filepath.Join(r.Storage, e.Name())
				break
			}
		}
		must(t, os.WriteFile(filepath.Join(stateDir, b.ID), []byte(`{corrupt`), 0o600))

		badAction := request{Action: "unknown", Root: r.Root, RootID: r.RootID, Storage: r.Storage}
		if _, err := dispatch(badAction); !errors.Is(err, errInvalid) {
			t.Fatalf("expected primary action error errInvalid, got %v", err)
		}
	})
}

func TestHardeningUndoExecutesInReverseOrderAndClearsCreating(t *testing.T) {
	r := fixture(t, "a.txt", "b.txt", "c.txt")
	ran := call(t, r)
	b := ran.Batches[0]
	b.Creating = "InterruptedFolder"

	root, err := os.OpenRoot(r.Root)
	must(t, err)
	defer root.Close()

	var order []string
	must(t, b.apply(root, true, func() error {
		for _, it := range b.Items {
			if it.State == "restoring" {
				order = append(order, it.Source)
			}
		}
		return nil
	}))

	if b.Creating != "" {
		t.Fatalf("expected b.Creating cleared during undo, got %q", b.Creating)
	}
	want := []string{"c.txt", "b.txt", "a.txt"}
	if len(order) != len(want) {
		t.Fatalf("expected reverse undo order %v, got %v", want, order)
	}
	for i := range want {
		if order[i] != want[i] {
			t.Fatalf("expected reverse undo order %v, got %v", want, order)
		}
	}
	for _, name := range want {
		contents(t, filepath.Join(r.Root, name), name)
	}
}

func TestHardeningRenameMissingSourceMapsToChanged(t *testing.T) {
	r := fixture(t, "a.txt")
	dir, err := os.Open(r.Root)
	must(t, err)
	defer dir.Close()

	err = rename(dir, "missing.txt", dir, "dest.txt")
	if !errors.Is(err, errChanged) {
		t.Fatalf("expected rename of vanished source to wrap errChanged, got %v (issue=%q)", err, issue(err))
	}
	if got := issue(err); got != "changed" {
		t.Fatalf("expected issue %q, got %q", "changed", got)
	}
}
