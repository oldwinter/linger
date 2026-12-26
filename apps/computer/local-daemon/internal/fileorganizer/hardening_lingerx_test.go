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
		name      string
		folderA   string
		folderB   string
		needsCase bool
		needsNorm bool
	}{
		{name: "ascii_case", folderA: "Media", folderB: "media", needsCase: true},
		{name: "unicode_nfc_nfd", folderA: "Caf\u00e9", folderB: "Cafe\u0301", needsNorm: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := fixture(t, "a.jpg", "b.txt")
			root, err := os.OpenRoot(r.Root)
			must(t, err)
			policy := detectNamePolicy(root)
			_ = root.Close()
			shouldCollide := (tc.needsCase && policy.caseInsensitive) || (tc.needsNorm && policy.normInsensitive)

			r.Action = "preview"
			r.Rules[0].Folder = tc.folderA
			r.Rules[1].Folder = tc.folderB
			p := call(t, r).Plan
			if len(p.Items) != 2 {
				t.Fatalf("expected 2 items, got %d", len(p.Items))
			}
			if shouldCollide {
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
			} else {
				if p.Items[0].Issue != "" || p.Items[1].Issue != "" {
					t.Fatalf("case/norm-sensitive filesystem must allow distinct folders %q and %q, got %+v", tc.folderA, tc.folderB, p.Items)
				}
				r.Action = "run"
				r.Plan = p
				_ = call(t, r)
				contents(t, filepath.Join(r.Root, tc.folderA, "a.jpg"), "a.jpg")
				contents(t, filepath.Join(r.Root, tc.folderB, "b.txt"), "b.txt")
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

	t.Run("colliding_target_exact_and_policy_aware", func(t *testing.T) {
		r := fixture(t, "a.txt", "b.txt")
		r.Plan.Items[0].Name = "report.txt"
		r.Plan.Items[1].Name = "report.txt"
		if _, err := dispatch(r); !errors.Is(err, errInvalid) {
			t.Fatalf("expected errInvalid for exact colliding targets, got %v", err)
		}
		contents(t, filepath.Join(r.Root, "a.txt"), "a.txt")
		contents(t, filepath.Join(r.Root, "b.txt"), "b.txt")
		if _, err := os.Lstat(filepath.Join(r.Root, "Documents")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("Documents should not have been created: %v", err)
		}

		// Case-only target collision is rejected on case-insensitive filesystems.
		r2 := fixture(t, "a.txt", "b.txt")
		root2, err := os.OpenRoot(r2.Root)
		must(t, err)
		policy := detectNamePolicy(root2)
		_ = root2.Close()
		r2.Plan.Items[0].Name = "Report.txt"
		r2.Plan.Items[1].Name = "report.txt"
		if policy.caseInsensitive {
			if _, err := dispatch(r2); !errors.Is(err, errInvalid) {
				t.Fatalf("expected errInvalid for case-colliding targets on case-insensitive FS, got %v", err)
			}
			contents(t, filepath.Join(r2.Root, "a.txt"), "a.txt")
			contents(t, filepath.Join(r2.Root, "b.txt"), "b.txt")
		} else {
			_ = call(t, r2)
			contents(t, filepath.Join(r2.Root, "Documents", "Report.txt"), "a.txt")
			contents(t, filepath.Join(r2.Root, "Documents", "report.txt"), "b.txt")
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
	r := fixture(t, "a.txt", "b.txt", "c.txt", "d.jpg")
	root, err := os.OpenRoot(r.Root)
	must(t, err)
	defer root.Close()

	// Move a.txt, b.txt, c.txt first, then simulate an interrupted mkdir for d.jpg's folder.
	b := batch{RootID: r.RootID, Items: r.Plan.Items}
	interrupted := errors.New("interrupted before Images mkdir")
	err = b.apply(root, false, func() error {
		if b.Creating == "Images" {
			return interrupted
		}
		return nil
	})
	if !errors.Is(err, interrupted) {
		t.Fatalf("expected interrupted during Images creation, got %v", err)
	}
	if b.Creating != "Images" || b.CreatingToken == "" {
		t.Fatalf("expected Creating=Images and token before undo, got %q / %q", b.Creating, b.CreatingToken)
	}

	var order []string
	must(t, b.apply(root, true, func() error {
		for _, it := range b.Items {
			if it.State == "restoring" {
				order = append(order, it.Source)
			}
		}
		return nil
	}))

	if b.Creating != "" || b.CreatingToken != "" {
		t.Fatalf("expected b.Creating and CreatingToken cleared during undo, got %q / %q", b.Creating, b.CreatingToken)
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
	for _, name := range append(want, "d.jpg") {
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

func TestHardeningCrashRecoveryRefusesForeignEmptyDirectory(t *testing.T) {
	t.Run("foreign_empty_dir_after_creating_crash_not_adopted", func(t *testing.T) {
		r := fixture(t, "a.txt")
		root, err := os.OpenRoot(r.Root)
		must(t, err)
		defer root.Close()

		// Simulate crash right after b.Creating = "Documents" was persisted,
		// before root.Mkdir ran, followed by an unrelated foreign empty dir.
		b := batch{RootID: r.RootID, Items: r.Plan.Items}
		var snapshot []byte
		interrupted := errors.New("crash after persisting Creating")
		err = b.apply(root, false, func() error {
			if b.Creating == "Documents" {
				var mErr error
				snapshot, mErr = json.Marshal(b)
				if mErr != nil {
					return mErr
				}
				return interrupted
			}
			return nil
		})
		if !errors.Is(err, interrupted) {
			t.Fatalf("expected interrupted error, got %v", err)
		}

		// An unrelated user/process creates an empty Documents folder.
		must(t, os.Mkdir(filepath.Join(r.Root, "Documents"), 0o700))

		var restored batch
		must(t, json.Unmarshal(snapshot, &restored))
		if err := restored.apply(root, false, func() error { return nil }); !errors.Is(err, errChanged) {
			t.Fatalf("expected errChanged rather than adopting foreign empty dir, got %v", err)
		}
		contents(t, filepath.Join(r.Root, "a.txt"), "a.txt")
		entries, err := os.ReadDir(filepath.Join(r.Root, "Documents"))
		must(t, err)
		if len(entries) != 0 {
			t.Fatalf("foreign empty directory was mutated: %v", entries)
		}
	})

	t.Run("creating_without_ownership_token_rejected", func(t *testing.T) {
		r := fixture(t, "a.txt")
		root, err := os.OpenRoot(r.Root)
		must(t, err)
		defer root.Close()

		must(t, os.Mkdir(filepath.Join(r.Root, "Documents"), 0o700))
		b := batch{RootID: r.RootID, Creating: "Documents", Items: r.Plan.Items}
		if err := b.apply(root, false, func() error { return nil }); !errors.Is(err, errInvalid) {
			t.Fatalf("expected errInvalid for Creating without ownership token, got %v", err)
		}
		if err := b.recoverOwnedDirectory(root); !errors.Is(err, errChanged) {
			t.Fatalf("expected defense-in-depth errChanged in recoverOwnedDirectory, got %v", err)
		}
		contents(t, filepath.Join(r.Root, "a.txt"), "a.txt")
	})
}

func TestHardeningDecodeRequestRejectsNonObjectAndOversizedWhitespace(t *testing.T) {
	t.Run("non_object_json_rejected", func(t *testing.T) {
		for _, payload := range []string{"null", "  null\n", "[]", `"hello"`, "123", "true", "", "   \n\t "} {
			var out bytes.Buffer
			if code := Run(bytes.NewBufferString(payload), &out); code == 0 {
				t.Fatalf("expected non-zero exit for non-object payload %q, got 0 (out=%q)", payload, out.String())
			}
		}
	})

	t.Run("valid_object_with_leading_trailing_whitespace_accepted", func(t *testing.T) {
		r := fixture(t, "a.txt")
		r.Action = "history"
		r.Plan = nil
		encoded, err := json.Marshal(r)
		must(t, err)
		padded := append([]byte(" \n\t "), encoded...)
		padded = append(padded, []byte(" \n\t ")...)
		var out bytes.Buffer
		if code := Run(bytes.NewReader(padded), &out); code != 0 {
			t.Fatalf("expected exit 0 for padded valid JSON, got %d", code)
		}
		var got result
		must(t, json.Unmarshal(out.Bytes(), &got))
		if got.Code != "" {
			t.Fatalf("expected empty code, got %q", got.Code)
		}
	})

	t.Run("oversized_payload_with_trailing_whitespace_rejected", func(t *testing.T) {
		r := fixture(t, "a.txt")
		r.Action = "history"
		r.Plan = nil
		encoded, err := json.Marshal(r)
		must(t, err)
		padLen := (2 << 20) - len(encoded) + 1
		oversized := make([]byte, 0, len(encoded)+padLen)
		oversized = append(oversized, encoded...)
		oversized = append(oversized, bytes.Repeat([]byte(" "), padLen)...)
		var out bytes.Buffer
		if code := Run(bytes.NewReader(oversized), &out); code == 0 {
			t.Fatalf("expected non-zero exit for >2 MiB payload padded with whitespace, got 0")
		}
	})
}

func TestHardeningJournalSemanticValidation(t *testing.T) {
	r := fixture(t, "a.txt")
	ran := call(t, r)
	validBatch := ran.Batches[0]

	entries, err := os.ReadDir(r.Storage)
	must(t, err)
	var stateDir string
	for _, e := range entries {
		if e.IsDir() {
			stateDir = filepath.Join(r.Storage, e.Name())
			break
		}
	}
	journalPath := filepath.Join(stateDir, validBatch.ID)

	mutate := func(name string, fn func(*batch)) {
		t.Run(name, func(t *testing.T) {
			b := validBatch
			b.Items = append([]item(nil), validBatch.Items...)
			fn(&b)
			raw, err := json.Marshal(b)
			must(t, err)
			must(t, os.WriteFile(journalPath, raw, 0o600))
			histReq := request{Action: "history", Root: r.Root, RootID: r.RootID, Storage: r.Storage}
			if _, err := dispatch(histReq); !errors.Is(err, errInvalid) {
				t.Fatalf("%s: expected errInvalid, got %v", name, err)
			}
		})
	}

	mutate("zero_created_timestamp", func(b *batch) { b.Created = 0 })
	mutate("mismatched_created_timestamp", func(b *batch) { b.Created = validBatch.Created + 1000 })
	mutate("invalid_group_enum", func(b *batch) { b.Items[0].Group = "Videos" })
	mutate("invalid_issue_enum", func(b *batch) { b.Items[0].Issue = "busy" })
	mutate("restored_state_when_not_undoing", func(b *batch) {
		b.Undoing = false
		b.Items[0].State = "restored"
	})
	mutate("restoring_state_when_not_undoing", func(b *batch) {
		b.Undoing = false
		b.Items[0].State = "restoring"
	})
	mutate("creating_set_on_terminal_moved_batch", func(b *batch) {
		b.Creating = "Documents"
	})
	mutate("creating_set_when_undoing", func(b *batch) {
		b.Undoing = true
		b.Creating = "Documents"
	})
	mutate("malformed_stamp_format", func(b *batch) {
		b.Items[0].Stamp = "not-a-valid-stamp"
	})
	mutate("stray_creating_token_without_creating", func(b *batch) {
		b.Creating = ""
		b.CreatingToken = "0123456789abcdef0123456789abcdef"
	})
	mutate("invalid_creating_token_format", func(b *batch) {
		b.Items[0].State = "pending"
		b.Items[0].DirID = ""
		b.Creating = b.Items[0].Folder
		b.CreatingToken = "not-hex"
	})
	mutate("creating_with_empty_token", func(b *batch) {
		b.Items[0].State = "pending"
		b.Items[0].DirID = ""
		b.Creating = b.Items[0].Folder
		b.CreatingToken = ""
	})
	mutate("restored_item_with_nonempty_issue", func(b *batch) {
		b.Undoing = true
		b.Items[0].State = "restored"
		b.Items[0].Issue = "failed"
	})
	mutate("moved_item_with_issue_when_not_undoing", func(b *batch) {
		b.Undoing = false
		b.Items[0].State = "moved"
		b.Items[0].Issue = "occupied"
	})
	mutate("moving_item_with_occupied_issue", func(b *batch) {
		b.Items[0].State = "moving"
		b.Items[0].Issue = "occupied"
	})
	mutate("restoring_item_with_failed_issue", func(b *batch) {
		b.Undoing = true
		b.Items[0].State = "restoring"
		b.Items[0].Issue = "failed"
	})
}

func TestHardeningRecoveryKeepsProofMarkerIfSaveFails(t *testing.T) {
	r := fixture(t, "a.txt")
	root, err := os.OpenRoot(r.Root)
	must(t, err)
	defer root.Close()

	// Interrupt right after Mkdir + proof marker creation (save #3 fails).
	b := batch{RootID: r.RootID, Items: r.Plan.Items}
	var snapshot []byte
	count := 0
	interrupted := errors.New("crash before save 3")
	err = b.apply(root, false, func() error {
		count++
		if count == 3 {
			return interrupted
		}
		var mErr error
		snapshot, mErr = json.Marshal(b)
		return mErr
	})
	if !errors.Is(err, interrupted) {
		t.Fatalf("expected interrupted at save 3, got %v", err)
	}

	var firstRetry batch
	must(t, json.Unmarshal(snapshot, &firstRetry))
	marker := creatingMarkerName(firstRetry.CreatingToken)
	if _, err := os.Lstat(filepath.Join(r.Root, marker)); err != nil {
		t.Fatalf("expected proof marker on disk before recovery: %v", err)
	}

	// Simulate crash during recovery's save(): marker must remain on disk.
	saveErr := errors.New("disk full during recovery save")
	if err := firstRetry.apply(root, false, func() error { return saveErr }); !errors.Is(err, saveErr) {
		t.Fatalf("expected recovery save error, got %v", err)
	}
	if _, err := os.Lstat(filepath.Join(r.Root, marker)); err != nil {
		t.Fatalf("proof marker was prematurely deleted before durable save: %v", err)
	}

	// Second retry with healthy save must recover cleanly and remove the marker.
	var secondRetry batch
	must(t, json.Unmarshal(snapshot, &secondRetry))
	must(t, secondRetry.apply(root, false, func() error { return nil }))
	contents(t, filepath.Join(r.Root, "Documents", "a.txt"), "a.txt")
	if _, err := os.Lstat(filepath.Join(r.Root, marker)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("proof marker was not cleaned up after successful recovery: %v", err)
	}
}

func TestHardeningOrphanedProofMarkerIsolatedPerBatchAndProtectsUserFiles(t *testing.T) {
	t.Run("batch_b_does_not_delete_interrupted_batch_a_marker", func(t *testing.T) {
		rA := fixture(t, "a.txt", "b.jpg")
		root, err := os.OpenRoot(rA.Root)
		must(t, err)
		defer root.Close()

		// Start Batch A for a.txt only and interrupt at save #3 (after Documents Mkdir + proof marker).
		var itemA item
		for _, it := range rA.Plan.Items {
			if it.Source == "a.txt" {
				itemA = it
				break
			}
		}
		batchA := batch{RootID: rA.RootID, Items: []item{itemA}}
		var snapA []byte
		count := 0
		interrupted := errors.New("batch A crash at save 3")
		err = batchA.apply(root, false, func() error {
			count++
			if count == 3 {
				return interrupted
			}
			var mErr error
			snapA, mErr = json.Marshal(batchA)
			return mErr
		})
		if !errors.Is(err, interrupted) {
			t.Fatalf("expected interrupted for batch A, got %v", err)
		}
		var restoredA batch
		must(t, json.Unmarshal(snapA, &restoredA))
		markerA := creatingMarkerName(restoredA.CreatingToken)
		if _, err := os.Lstat(filepath.Join(rA.Root, markerA)); err != nil {
			t.Fatalf("expected batch A marker on disk: %v", err)
		}

		// Now run an unrelated Batch B moving b.jpg -> Images/b.jpg on the same Root.
		rB := request{Action: "pick", Root: rA.Root, Storage: t.TempDir()}
		planB := call(t, rB).Plan
		for i := range planB.Items {
			if planB.Items[i].Source != "b.jpg" {
				planB.Items[i].State = "excluded"
			}
		}
		rB.Action, rB.RootID, rB.Plan = "run", planB.RootID, planB
		_ = call(t, rB)
		contents(t, filepath.Join(rA.Root, "Images", "b.jpg"), "b.jpg")

		// Batch A's proof marker MUST still exist intact after Batch B finishes!
		if _, err := os.Lstat(filepath.Join(rA.Root, markerA)); err != nil {
			t.Fatalf("Batch B deleted interrupted Batch A's proof marker: %v", err)
		}

		// Batch A must still resume cleanly and then clean up its own marker.
		must(t, restoredA.apply(root, false, func() error { return nil }))
		contents(t, filepath.Join(rA.Root, "Documents", "a.txt"), "a.txt")
		if _, err := os.Lstat(filepath.Join(rA.Root, markerA)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("Batch A failed to clean up its own marker after recovery: %v", err)
		}
	})

	t.Run("user_file_matching_marker_prefix_never_deleted", func(t *testing.T) {
		r := fixture(t, "a.txt")
		userDotfile := creatingMarkerName("abcdef0123456789abcdef0123456789")
		userPath := filepath.Join(r.Root, userDotfile)
		must(t, os.WriteFile(userPath, []byte("user private data"), 0o600))

		r.Action = "pick"
		got := call(t, r)
		if len(got.Plan.Items) != 1 || got.Plan.Items[0].Source != "a.txt" {
			t.Fatalf("expected only a.txt in preview, got %+v", got.Plan.Items)
		}

		r.Action = "run"
		r.Plan = got.Plan
		_ = call(t, r)
		contents(t, filepath.Join(r.Root, "Documents", "a.txt"), "a.txt")
		// User file matching the marker prefix must NEVER be deleted.
		contents(t, userPath, "user private data")
	})

	t.Run("own_orphaned_marker_cleaned_on_this_batch_resume", func(t *testing.T) {
		r := fixture(t, "a.txt")
		root, err := os.OpenRoot(r.Root)
		must(t, err)
		defer root.Close()

		// Simulate crash immediately after save() #3 committed CleanupToken,
		// leaving this batch's own proof marker on disk.
		b := batch{RootID: r.RootID, Items: r.Plan.Items}
		var snapAfterSave3 []byte
		count := 0
		must(t, b.apply(root, false, func() error {
			count++
			if count == 3 {
				var mErr error
				snapAfterSave3, mErr = json.Marshal(b)
				return mErr
			}
			return nil
		}))
		var crashed batch
		must(t, json.Unmarshal(snapAfterSave3, &crashed))
		if !validCreatingToken(crashed.CleanupToken) {
			t.Fatalf("expected durable CleanupToken in save #3 snapshot, got %q", crashed.CleanupToken)
		}
		// Re-create the exact proof marker as if the process died before cleanupBatchMarker ran.
		orphan := creatingMarkerName(crashed.CleanupToken)
		orphanPath := filepath.Join(r.Root, orphan)
		must(t, os.WriteFile(orphanPath, []byte(proofMarkerPayload(crashed.ID, crashed.Items[0].DirID)), 0o600))

		// Resuming THIS batch cleans up its own orphaned proof marker cleanly.
		must(t, crashed.apply(root, false, func() error { return nil }))
		if crashed.CleanupToken != "" {
			t.Fatalf("expected CleanupToken cleared after cleanup, got %q", crashed.CleanupToken)
		}
		if _, err := os.Lstat(orphanPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("batch failed to clean up its own orphaned marker: %v", err)
		}

		// Verify mismatched DirID payload is refused by cleanupBatchMarker.
		mismatchTok := "fedcba9876543210fedcba9876543210"
		mismatchPath := filepath.Join(r.Root, creatingMarkerName(mismatchTok))
		mismatchBody := proofMarkerPayload(crashed.ID, "999999:999999")
		must(t, os.WriteFile(mismatchPath, []byte(mismatchBody), 0o600))
		crashed.CleanupToken = mismatchTok
		must(t, crashed.cleanupBatchMarker(root))
		contents(t, mismatchPath, mismatchBody)

		// Verify a hard-linked marker (Nlink > 1) is refused without failing cleanup.
		linkedTok := "0123456789abcdef0123456789abcdef"
		linkedPath := filepath.Join(r.Root, creatingMarkerName(linkedTok))
		linkedAlias := filepath.Join(r.Root, "linked-marker-alias")
		linkedBody := proofMarkerPayload(crashed.ID, crashed.Items[0].DirID)
		must(t, os.WriteFile(linkedPath, []byte(linkedBody), 0o600))
		must(t, os.Link(linkedPath, linkedAlias))
		crashed.CleanupToken = linkedTok
		must(t, crashed.cleanupBatchMarker(root))
		if crashed.CleanupToken != "" {
			t.Fatalf("expected CleanupToken cleared after refusing hard-linked marker, got %q", crashed.CleanupToken)
		}
		contents(t, linkedPath, linkedBody)
		contents(t, linkedAlias, linkedBody)
	})
}

func TestHardeningFilesystemAwareNameFoldingPolicy(t *testing.T) {
	t.Run("case_and_norm_sensitive_policy_allows_distinct_names", func(t *testing.T) {
		r := fixture(t, "a.jpg", "b.txt")
		root, err := os.OpenRoot(r.Root)
		must(t, err)
		defer root.Close()

		sensitive := namePolicy{caseInsensitive: false, normInsensitive: false}
		rules := defaults()
		rules[0].Folder = "Media"
		rules[1].Folder = "media"
		p, err := previewWithPolicy(root, r.RootID, rules, nil, sensitive)
		must(t, err)
		if p.Items[0].Issue != "" || p.Items[1].Issue != "" {
			t.Fatalf("case-sensitive policy must allow Media and media, got %+v", p.Items)
		}
		b := batch{RootID: r.RootID, Items: p.Items}
		if err := validateBatchWithPolicy(&b, false, sensitive); err != nil {
			t.Fatalf("case-sensitive validateBatch must accept Media and media, got %v", err)
		}

		// Distinct NFC vs NFD folder names are allowed on byte-exact filesystems.
		rules[0].Folder = "Caf\u00e9"
		rules[1].Folder = "Cafe\u0301"
		p2, err := previewWithPolicy(root, r.RootID, rules, nil, sensitive)
		must(t, err)
		if p2.Items[0].Issue != "" || p2.Items[1].Issue != "" {
			t.Fatalf("norm-sensitive policy must allow NFC and NFD folders, got %+v", p2.Items)
		}
		b2 := batch{RootID: r.RootID, Items: p2.Items}
		if err := validateBatchWithPolicy(&b2, false, sensitive); err != nil {
			t.Fatalf("norm-sensitive validateBatch must accept NFC and NFD folders, got %v", err)
		}

		// Case-differing targets in same folder are allowed, while exact duplicates still fail.
		b3 := batch{RootID: r.RootID, Items: append([]item(nil), r.Plan.Items...)}
		b3.Items[0].Folder, b3.Items[1].Folder = "Docs", "Docs"
		b3.Items[0].Name, b3.Items[1].Name = "Report.txt", "report.txt"
		if err := validateBatchWithPolicy(&b3, false, sensitive); err != nil {
			t.Fatalf("case-sensitive policy must allow Report.txt and report.txt, got %v", err)
		}
		b3.Items[0].Name = "report.txt"
		if err := validateBatchWithPolicy(&b3, false, sensitive); !errors.Is(err, errInvalid) {
			t.Fatalf("exact duplicate target must still fail under case-sensitive policy, got %v", err)
		}
	})

	t.Run("case_and_norm_insensitive_policy_blocks_collisions", func(t *testing.T) {
		r := fixture(t, "a.jpg", "b.txt")
		root, err := os.OpenRoot(r.Root)
		must(t, err)
		defer root.Close()

		insensitive := namePolicy{caseInsensitive: true, normInsensitive: true}
		for _, pair := range [][2]string{{"Media", "media"}, {"Caf\u00e9", "Cafe\u0301"}} {
			rules := defaults()
			rules[0].Folder = pair[0]
			rules[1].Folder = pair[1]
			p, err := previewWithPolicy(root, r.RootID, rules, nil, insensitive)
			must(t, err)
			if p.Items[0].Issue != "" || p.Items[1].Issue != "occupied" {
				t.Fatalf("insensitive policy must mark %v collision occupied, got %+v", pair, p.Items)
			}
			p.Items[1].Issue = ""
			b := batch{RootID: r.RootID, Items: p.Items}
			if err := validateBatchWithPolicy(&b, false, insensitive); !errors.Is(err, errInvalid) {
				t.Fatalf("insensitive validateBatch must reject %v collision, got %v", pair, err)
			}
		}

		b := batch{RootID: r.RootID, Items: append([]item(nil), r.Plan.Items...)}
		b.Items[0].Folder, b.Items[1].Folder = "Docs", "Docs"
		b.Items[0].Name, b.Items[1].Name = "Report.txt", "report.txt"
		if err := validateBatchWithPolicy(&b, false, insensitive); !errors.Is(err, errInvalid) {
			t.Fatalf("insensitive policy must reject Report.txt vs report.txt, got %v", err)
		}
	})

	t.Run("detect_name_policy_matches_live_root_read_only", func(t *testing.T) {
		r := fixture(t, "probe.txt")
		root, err := os.OpenRoot(r.Root)
		must(t, err)
		defer root.Close()

		origInfo, err := root.Lstat("probe.txt")
		must(t, err)
		altInfo, altErr := root.Lstat("Probe.txt")
		wantCaseInsensitive := altErr == nil && os.SameFile(origInfo, altInfo)

		got := detectNamePolicy(root)
		if got.caseInsensitive != wantCaseInsensitive {
			t.Fatalf("detectNamePolicy.caseInsensitive=%v, live filesystem=%v", got.caseInsensitive, wantCaseInsensitive)
		}
		// Verify probe did not mutate root.
		entries, err := os.ReadDir(r.Root)
		must(t, err)
		if len(entries) != 1 || entries[0].Name() != "probe.txt" {
			t.Fatalf("detectNamePolicy mutated root: %v", entries)
		}
	})

	t.Run("no_probeable_names_uses_os_default_in_preview_and_temp_probes_in_apply", func(t *testing.T) {
		r := fixture(t, "123", "456")
		root, err := os.OpenRoot(r.Root)
		must(t, err)
		defer root.Close()

		ro := probeNamePolicyReadOnly(root)
		if ro.caseProbed {
			t.Fatalf("expected caseProbed=false for digits-only directory, got %+v", ro)
		}
		// Read-only detectNamePolicy falls back cleanly to OS native default without writing files.
		if got, want := detectNamePolicy(root), defaultNamePolicy(); got != want {
			t.Fatalf("expected OS native default policy %+v when no alphabetic entry exists, got %+v", want, got)
		}
		// Verify linux-style sensitive default allows distinct Media/media in read-only preview.
		rules := defaults()
		rules[4].Folder = "Media"
		pSens, err := previewWithPolicy(root, r.RootID, rules, nil, namePolicy{caseInsensitive: false, normInsensitive: false})
		must(t, err)
		if len(pSens.Items) != 2 || pSens.Items[0].Issue != "" || pSens.Items[1].Issue != "" {
			t.Fatalf("case-sensitive preview on digits-only root had unexpected issues: %+v", pSens.Items)
		}
		entries, err := os.ReadDir(r.Root)
		must(t, err)
		if len(entries) != 2 {
			t.Fatalf("read-only probe mutated root: %v", entries)
		}

		// Mutating apply on digits-only root with a folded collision candidate runs temp probe
		// and blocks colliding targets on case-insensitive mounts before moving any file.
		items := append([]item(nil), pSens.Items...)
		items[0].Folder, items[0].Name = "Media", "123"
		items[1].Folder, items[1].Name = "media", "456"
		b := batch{RootID: r.RootID, Items: items}
		resolved := resolveBatchNamePolicy(root, &b)
		if resolved.caseInsensitive {
			if err := b.apply(root, false, func() error { return nil }); !errors.Is(err, errInvalid) {
				t.Fatalf("expected apply to block case-colliding folders after temp probe, got %v", err)
			}
			contents(t, filepath.Join(r.Root, "123"), "123")
			contents(t, filepath.Join(r.Root, "456"), "456")
		}

		// Temp probe on an empty root deterministically probes both dimensions
		// and leaves zero leftover probe artifacts behind.
		emptyPath, err := filepath.EvalSymlinks(t.TempDir())
		must(t, err)
		emptyRoot, err := os.OpenRoot(emptyPath)
		must(t, err)
		defer emptyRoot.Close()

		probed := probeNamePolicyWithTemp(emptyRoot, probeNamePolicyReadOnly(emptyRoot), true, true)
		if !probed.caseProbed || !probed.normProbed {
			t.Fatalf("expected temp probe to resolve both dimensions, got %+v", probed)
		}
		afterEntries, err := os.ReadDir(emptyPath)
		must(t, err)
		if len(afterEntries) != 0 {
			t.Fatalf("temp probe left artifacts in root: %v", afterEntries)
		}
	})

	t.Run("nested_nonexistent_storage_created_via_pinned_root", func(t *testing.T) {
		r := fixture(t, "a.txt")
		nestedStorage := filepath.Join(t.TempDir(), "nested", "level2", "storage")
		pickReq := request{Action: "pick", Root: r.Root, Storage: nestedStorage}
		got := call(t, pickReq)
		if got.Plan == nil || len(got.Plan.Items) != 1 {
			t.Fatalf("expected valid plan with nested storage, got %+v", got)
		}
	})
}
