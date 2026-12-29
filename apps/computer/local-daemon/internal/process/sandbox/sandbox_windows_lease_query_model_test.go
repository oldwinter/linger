package sandbox

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func TestWindowsFileIdentityValidationAndEntryIDParity(t *testing.T) {
	invalid := []WindowsFileIdentity{
		{},
		{VolumeSerialNumber: 0, FileIndexHigh: 1, FileIndexLow: 2},
		{VolumeSerialNumber: 0x11223344, FileIndexHigh: 0, FileIndexLow: 0},
	}
	for _, id := range invalid {
		if id.Valid() {
			t.Fatalf("expected %+v to be invalid", id)
		}
		if id.JournalEntryID() != "" {
			t.Fatalf("expected empty JournalEntryID for invalid %+v, got %q", id, id.JournalEntryID())
		}
	}

	valid := WindowsFileIdentity{
		VolumeSerialNumber: 0x11223344,
		FileIndexHigh:      0x00000005,
		FileIndexLow:       0x0000ABCD,
	}
	if !valid.Valid() {
		t.Fatalf("expected %+v to be valid", valid)
	}
	want := windowsACLJournalEntryID(valid.VolumeSerialNumber, valid.FileIndexHigh, valid.FileIndexLow)
	if got := valid.JournalEntryID(); got != want {
		t.Fatalf("JournalEntryID() = %q, want %q", got, want)
	}
}

func TestPersistentWindowsACLLeaseInDirFileIDAndPathMatching(t *testing.T) {
	missingDir := filepath.Join(t.TempDir(), "does-not-exist")
	if hasPersistentWindowsACLLeaseInDir(missingDir, `c:\state\ctx\cli`, "", nil, nil) {
		t.Fatal("missing journal directory must not report an active lease")
	}

	journalDir := filepath.Join(t.TempDir(), "sandbox-acl-journal")
	store := newWindowsACLJournalStore(journalDir)
	sealedID := WindowsFileIdentity{
		VolumeSerialNumber: 0xAABBCCDD,
		FileIndexHigh:      0x00000001,
		FileIndexLow:       0x0000CAFE,
	}
	owner := windowsACLLeaseJournalOwner{
		PID:          4242,
		CreationTime: 999999,
		InstanceID:   "peer-live-1",
		Mode:         windowsSealModeReadOnly.String(),
	}
	baseline := windowsACLJournalEntry{
		CanonicalPath:      `C:\State\context-views\ctx-a\workspace\.teamhub\cli`,
		NormalizedPath:     `c:\state\context-views\ctx-a\workspace\.teamhub\cli`,
		Aliases:            []string{`C:\STATE\CONTEX~1\ctx-a\workspace\.teamhub\cli`},
		IsDir:              true,
		VolumeSerialNumber: sealedID.VolumeSerialNumber,
		FileIndexHigh:      sealedID.FileIndexHigh,
		FileIndexLow:       sealedID.FileIndexLow,
		OriginalSDDL:       "D:P(A;OICI;FA;;;S-1-5-21-1)(A;OICI;FA;;;SY)",
		OriginalProtected:  true,
	}
	if _, err := store.registerOwner(baseline, owner, nil); err != nil {
		t.Fatalf("registerOwner: %v", err)
	}

	// F-01 + F-02: NTFS File-ID matches even when queried through an unrelated
	// subst/alias path string with zero path overlap.
	if !hasPersistentWindowsACLLeaseInDir(journalDir, `z:\cli`, "", []WindowsFileIdentity{sealedID}, nil) {
		t.Fatal("expected NTFS File-ID to match persistent journal entry across subst/aliased path")
	}

	// Ancestor NTFS File-ID in the pinned chain matches as well.
	childID := WindowsFileIdentity{VolumeSerialNumber: 0xAABBCCDD, FileIndexHigh: 0x00000001, FileIndexLow: 0x0000D00D}
	if !hasPersistentWindowsACLLeaseInDir(journalDir, `z:\cli\sub`, "", []WindowsFileIdentity{childID, sealedID}, nil) {
		t.Fatal("expected pinned ancestor NTFS File-ID to match persistent journal entry")
	}

	// Path-only callers (no File-ID) match exact, ancestor, descendant, and
	// recorded alias spellings.
	for _, queryPath := range []string{
		`c:\state\context-views\ctx-a\workspace\.teamhub\cli`,
		`c:\state\context-views\ctx-a\workspace\.teamhub\cli\config.json`,
		`c:\state\context-views\ctx-a\workspace`,
		`c:\state\contex~1\ctx-a\workspace\.teamhub\cli`,
		`c:\state\contex~1\ctx-a\workspace\.teamhub\cli\token`,
	} {
		if !hasPersistentWindowsACLLeaseInDir(journalDir, queryPath, "", nil, nil) {
			t.Fatalf("expected path-only query %q to match persistent journal entry", queryPath)
		}
	}

	// Unrelated valid target with distinct File-ID and non-overlapping path must
	// not be falsely blocked.
	otherID := WindowsFileIdentity{VolumeSerialNumber: 0xAABBCCDD, FileIndexHigh: 0x00000002, FileIndexLow: 0x00001234}
	if hasPersistentWindowsACLLeaseInDir(
		journalDir,
		`c:\state\context-views\ctx-b\workspace\.teamhub\cli`,
		"",
		[]WindowsFileIdentity{otherID},
		nil,
	) {
		t.Fatal("unrelated context path/File-ID falsely matched another context's valid journal entry")
	}
}

func TestPersistentWindowsACLLeaseInDirFailsClosedOnCorruptOversizeLegacyAndUnsafe(t *testing.T) {
	unrelatedPath := `c:\state\context-views\ctx-clean\workspace\.teamhub\cli`
	unrelatedID := WindowsFileIdentity{VolumeSerialNumber: 0x11112222, FileIndexHigh: 0, FileIndexLow: 0x9999}

	t.Run("empty_journal_dir_fails_closed", func(t *testing.T) {
		if !hasPersistentWindowsACLLeaseInDir("", unrelatedPath, "", []WindowsFileIdentity{unrelatedID}, nil) {
			t.Fatal("empty journalDir must fail closed")
		}
		if !hasPersistentWindowsACLLeaseByEntryIDsInDir("", []string{unrelatedID.JournalEntryID()}) {
			t.Fatal("empty journalDir must fail closed in direct entryID lookup")
		}
	})

	t.Run("corrupt_json_fails_closed", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "journal")
		if err := privatefs.EnsureDir(dir); err != nil {
			t.Fatal(err)
		}
		if err := privatefs.WriteFile(filepath.Join(dir, "corrupt-entry.json"), []byte("{truncated"), false); err != nil {
			t.Fatal(err)
		}
		if !hasPersistentWindowsACLLeaseInDir(dir, unrelatedPath, "", []WindowsFileIdentity{unrelatedID}, nil) {
			t.Fatal("corrupt journal JSON must fail closed")
		}
	})

	t.Run("oversize_json_fails_closed", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "journal")
		if err := privatefs.EnsureDir(dir); err != nil {
			t.Fatal(err)
		}
		oversize := []byte(`{"pad":"` + strings.Repeat("a", maxWindowsACLLeaseJournalBytes+128) + `"}`)
		if err := privatefs.WriteFile(filepath.Join(dir, "oversize-entry.json"), oversize, false); err != nil {
			t.Fatal(err)
		}
		if !hasPersistentWindowsACLLeaseInDir(dir, unrelatedPath, "", []WindowsFileIdentity{unrelatedID}, nil) {
			t.Fatal("oversize (>64 KiB) journal entry must fail closed")
		}
	})

	t.Run("legacy_v1_missing_file_id_fails_closed", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "journal")
		if err := privatefs.EnsureDir(dir); err != nil {
			t.Fatal(err)
		}
		legacyV1 := []byte(`{"version":1,"canonical_path":"C:\\old\\cli","normalized_path":"c:\\old\\cli","is_dir":true,"orig_sddl":"D:","was_protected":false,"owner_pid":999,"owner_create_time":12345}`)
		if err := privatefs.WriteFile(filepath.Join(dir, "legacy-v1.json"), legacyV1, false); err != nil {
			t.Fatal(err)
		}
		if !hasPersistentWindowsACLLeaseInDir(dir, unrelatedPath, "", []WindowsFileIdentity{unrelatedID}, nil) {
			t.Fatal("legacy v1 journal entry missing File-ID must fail closed")
		}
	})

	t.Run("direct_entry_id_match_blocks_even_if_corrupt", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "journal")
		if err := privatefs.EnsureDir(dir); err != nil {
			t.Fatal(err)
		}
		targetPath := filepath.Join(dir, unrelatedID.JournalEntryID()+".json")
		if err := privatefs.WriteFile(targetPath, []byte("not-json"), false); err != nil {
			t.Fatal(err)
		}
		if !hasPersistentWindowsACLLeaseByEntryIDsInDir(dir, []string{unrelatedID.JournalEntryID()}) {
			t.Fatal("direct entryID lookup must block when <entryID>.json exists")
		}
	})

	t.Run("non_dir_journal_path_fails_closed", func(t *testing.T) {
		notADir := filepath.Join(t.TempDir(), "journal-file")
		if err := os.WriteFile(notADir, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		if !hasPersistentWindowsACLLeaseInDir(notADir, unrelatedPath, "", []WindowsFileIdentity{unrelatedID}, nil) {
			t.Fatal("non-directory journal path must fail closed")
		}
	})

	t.Run("dotfiles_and_non_json_ignored", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "journal")
		if err := privatefs.EnsureDir(dir); err != nil {
			t.Fatal(err)
		}
		if err := privatefs.WriteFile(filepath.Join(dir, ".tmp-write.json"), []byte("{bad"), false); err != nil {
			t.Fatal(err)
		}
		if err := privatefs.WriteFile(filepath.Join(dir, "readme.txt"), []byte("info"), false); err != nil {
			t.Fatal(err)
		}
		if hasPersistentWindowsACLLeaseInDir(dir, unrelatedPath, "", []WindowsFileIdentity{unrelatedID}, nil) {
			t.Fatal("dotfiles and non-.json files should not falsely block repair")
		}
	})
}
