package sandbox

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestWindowsACLJournalStoreWriteReadValidateAndRemove(t *testing.T) {
	journalDir := filepath.Join(t.TempDir(), "acl-journal")
	store := newWindowsACLJournalStore(journalDir)

	entry := windowsACLJournalEntry{
		Version:            windowsACLJournalSchemaVersion,
		CanonicalPath:      `C:\Users\alice\rh\.claude\settings.json`,
		NormalizedPath:     `c:\users\alice\rh\.claude\settings.json`,
		IsDir:              false,
		HasFileID:          true,
		VolumeSerialNumber: 0x11223344,
		FileIndexHigh:      0x00000001,
		FileIndexLow:       0x0000ABCD,
		OrigSDDL:           "D:",
		WasProtected:       false,
		OwnerPID:           4242,
		OwnerCreateTime:    133500000000000000,
	}

	filename, err := store.writeEntry(entry)
	if err != nil {
		t.Fatalf("writeEntry: %v", err)
	}
	if !strings.HasSuffix(filename, ".json") {
		t.Fatalf("unexpected journal filename %q", filename)
	}

	// Deterministic filename for same NTFS File-ID, distinct for fallback path.
	if got := entry.filename(); got != filename {
		t.Fatalf("entry.filename() = %q, want %q", got, filename)
	}
	fallbackName := windowsACLJournalFilename(false, 0, 0, 0, entry.NormalizedPath)
	if fallbackName == filename {
		t.Fatalf("expected distinct filenames for File-ID vs fallback path, both got %q", filename)
	}

	got, err := store.readEntryFile(filename)
	if err != nil {
		t.Fatalf("readEntryFile: %v", err)
	}
	if got != entry {
		t.Fatalf("round-trip entry mismatch:\n  got:  %+v\n  want: %+v", got, entry)
	}

	// Refuses to overwrite an existing baseline owned by another process generation.
	otherOwner := entry
	otherOwner.OwnerPID = 9999
	otherOwner.OrigSDDL = "D:P(A;;0x001200a9;;;S-1-5-21-1)"
	if _, err := store.writeEntry(otherOwner); err == nil || !strings.Contains(err.Error(), "refusing to overwrite") {
		t.Fatalf("expected overwrite refusal for foreign owner, got %v", err)
	}

	// Same process generation may re-write cleanly.
	if _, err := store.writeEntry(entry); err != nil {
		t.Fatalf("same-owner writeEntry failed: %v", err)
	}

	// Dot-prefixed staging files and non-.json files are ignored by listEntries.
	if err := os.WriteFile(filepath.Join(journalDir, ".staged.1234.tmp"), []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(journalDir, "README.txt"), []byte("ignore"), 0o600); err != nil {
		t.Fatal(err)
	}
	records, listErrs := store.listEntries()
	if len(listErrs) != 0 {
		t.Fatalf("unexpected listEntries errors: %v", listErrs)
	}
	if len(records) != 1 || records[0].entry != entry {
		t.Fatalf("unexpected listEntries records: %+v", records)
	}

	if err := store.removeEntry(filename); err != nil {
		t.Fatalf("removeEntry: %v", err)
	}
	if err := store.removeEntry(filename); err != nil {
		t.Fatalf("idempotent removeEntry failed: %v", err)
	}
	if _, err := store.readEntryFile(filename); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected os.ErrNotExist after removeEntry, got %v", err)
	}
}

func TestWindowsACLJournalValidationRejectsMalformedEntries(t *testing.T) {
	valid := windowsACLJournalEntry{
		Version:            windowsACLJournalSchemaVersion,
		CanonicalPath:      `C:\rh\settings.json`,
		NormalizedPath:     `c:\rh\settings.json`,
		HasFileID:          true,
		VolumeSerialNumber: 1,
		FileIndexLow:       2,
		OrigSDDL:           "D:",
		OwnerPID:           100,
		OwnerCreateTime:    12345,
	}
	cases := []struct {
		name   string
		mutate func(*windowsACLJournalEntry)
	}{
		{"wrong_version", func(e *windowsACLJournalEntry) { e.Version = 99 }},
		{"empty_canonical_path", func(e *windowsACLJournalEntry) { e.CanonicalPath = "  " }},
		{"empty_normalized_path", func(e *windowsACLJournalEntry) { e.NormalizedPath = "" }},
		{"empty_orig_sddl", func(e *windowsACLJournalEntry) { e.OrigSDDL = "" }},
		{"nonpositive_pid", func(e *windowsACLJournalEntry) { e.OwnerPID = 0 }},
		{"zero_create_time", func(e *windowsACLJournalEntry) { e.OwnerCreateTime = 0 }},
		{"zero_file_id_when_has_file_id", func(e *windowsACLJournalEntry) {
			e.HasFileID = true
			e.VolumeSerialNumber = 0
			e.FileIndexHigh = 0
			e.FileIndexLow = 0
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			candidate := valid
			tc.mutate(&candidate)
			if err := validateWindowsACLJournalEntry(candidate); err == nil {
				t.Fatalf("expected validation error for %s, got nil", tc.name)
			}
		})
	}
}

func TestRecoverWindowsACLJournalEntriesOrderingLivenessAndErrorHandling(t *testing.T) {
	journalDir := filepath.Join(t.TempDir(), "acl-recovery")
	store := newWindowsACLJournalStore(journalDir)

	mkEntry := func(path string, isDir bool, fidLow uint32, pid int, createTime uint64) windowsACLJournalEntry {
		return windowsACLJournalEntry{
			Version:            windowsACLJournalSchemaVersion,
			CanonicalPath:      path,
			NormalizedPath:     strings.ToLower(path),
			IsDir:              isDir,
			HasFileID:          true,
			VolumeSerialNumber: 0xAA,
			FileIndexLow:       fidLow,
			OrigSDDL:           "D:",
			WasProtected:       false,
			OwnerPID:           pid,
			OwnerCreateTime:    createTime,
		}
	}

	entries := []windowsACLJournalEntry{
		// Deepest child file (dead owner)
		mkEntry(`C:\rh\.claude\settings.json`, false, 10, 5001, 1001),
		// Middle dir (PID reused: same PID 7000 as live process, but OLD createTime 2001 != 9999)
		mkEntry(`C:\rh\.claude`, true, 11, 7000, 2001),
		// Shallowest root dir (dead owner)
		mkEntry(`C:\rh`, true, 12, 5001, 1001),
		// Live owner entry (PID 7000, current createTime 9999) -> must be skipped!
		mkEntry(`C:\live\.claude\settings.json`, false, 13, 7000, 9999),
		// Missing target (dead owner) -> cleaned up safely!
		mkEntry(`C:\gone\settings.json`, false, 14, 5002, 1002),
		// Mismatched / reparse-replaced target (dead owner) -> cleaned up without error!
		mkEntry(`C:\swapped\settings.json`, false, 15, 5002, 1002),
		// Transient failure target (dead owner) -> retained in journal for retry!
		mkEntry(`C:\transient\settings.json`, false, 16, 5002, 1002),
	}
	for _, e := range entries {
		if _, err := store.writeEntry(e); err != nil {
			t.Fatalf("writeEntry(%s): %v", e.CanonicalPath, err)
		}
	}

	ownerAlive := func(pid int, createTime uint64) bool {
		return pid == 7000 && createTime == 9999
	}

	failTransient := true
	transientErr := errors.New("transient sharing violation")
	var visitOrder []string
	restoreFn := func(e windowsACLJournalEntry) (windowsACLRecoveryOutcome, error) {
		visitOrder = append(visitOrder, e.CanonicalPath)
		switch e.CanonicalPath {
		case `C:\gone\settings.json`:
			return windowsACLRecoveryTargetMissing, nil
		case `C:\swapped\settings.json`:
			return windowsACLRecoveryIdentityMismatch, nil
		case `C:\transient\settings.json`:
			if failTransient {
				return windowsACLRecoveryFailed, transientErr
			}
			return windowsACLRecoveryRestored, nil
		default:
			return windowsACLRecoveryRestored, nil
		}
	}

	summary, err := recoverWindowsACLJournalEntries(store, ownerAlive, restoreFn)
	if !errors.Is(err, transientErr) {
		t.Fatalf("recover err = %v, want wrapped %v", err, transientErr)
	}
	if summary.Recovered != 3 || summary.CleanedMissing != 1 || summary.CleanedMismatch != 1 ||
		summary.SkippedLiveOwner != 1 || summary.Failed != 1 {
		t.Fatalf("unexpected recovery summary: %+v", summary)
	}

	// Verify strict shallowest-first ordering for C:\rh -> C:\rh\.claude -> C:\rh\.claude\settings.json.
	rhIdx := slices.Index(visitOrder, `C:\rh`)
	claudeIdx := slices.Index(visitOrder, `C:\rh\.claude`)
	settingsIdx := slices.Index(visitOrder, `C:\rh\.claude\settings.json`)
	if rhIdx < 0 || claudeIdx < 0 || settingsIdx < 0 || !(rhIdx < claudeIdx && claudeIdx < settingsIdx) {
		t.Fatalf("expected shallowest-first recovery order for rh -> .claude -> settings.json, got %v", visitOrder)
	}
	if slices.Contains(visitOrder, `C:\live\.claude\settings.json`) {
		t.Fatalf("live-owner entry must not be passed to restoreFn: %v", visitOrder)
	}

	// Only live-owner and transient-failure entries may remain on disk.
	remaining, listErrs := store.listEntries()
	if len(listErrs) != 0 {
		t.Fatalf("unexpected remaining list errors: %v", listErrs)
	}
	var remPaths []string
	for _, r := range remaining {
		remPaths = append(remPaths, r.entry.CanonicalPath)
	}
	slices.Sort(remPaths)
	wantRemaining := []string{`C:\live\.claude\settings.json`, `C:\transient\settings.json`}
	if !slices.Equal(remPaths, wantRemaining) {
		t.Fatalf("remaining journal entries = %v, want %v", remPaths, wantRemaining)
	}

	// Second recovery pass succeeds once transient error clears.
	failTransient = false
	summary2, err2 := recoverWindowsACLJournalEntries(store, ownerAlive, restoreFn)
	if err2 != nil {
		t.Fatalf("second recovery err = %v, want nil", err2)
	}
	if summary2.Recovered != 1 || summary2.SkippedLiveOwner != 1 || summary2.Failed != 0 {
		t.Fatalf("unexpected second recovery summary: %+v", summary2)
	}
	remaining2, _ := store.listEntries()
	if len(remaining2) != 1 || remaining2[0].entry.CanonicalPath != `C:\live\.claude\settings.json` {
		t.Fatalf("expected only live-owner entry remaining, got %+v", remaining2)
	}
}

func TestResolveWindowsTransitionOutcomeNeverMarksFailedDowngradeApplied(t *testing.T) {
	mismatchErr := errors.New("identity mismatch")
	transientErr := errors.New("sharing violation")

	t.Run("downgrade_missing_target_does_not_mark_applied", func(t *testing.T) {
		out := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeParentPin, true, true, nil, false)
		if out.action != windowsTransitionKeepApplied {
			t.Fatalf("action = %v, want windowsTransitionKeepApplied", out.action)
		}
		if out.triggerDeferred || out.removeJournal {
			t.Fatalf("failed downgrade must not triggerDeferred or removeJournal: %+v", out)
		}
		if !errors.Is(out.err, os.ErrNotExist) {
			t.Fatalf("err = %v, want wrapped os.ErrNotExist", out.err)
		}
	})

	t.Run("downgrade_identity_mismatch_does_not_mark_applied", func(t *testing.T) {
		out := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeParentPin, true, false, mismatchErr, true)
		if out.action != windowsTransitionKeepApplied {
			t.Fatalf("action = %v, want windowsTransitionKeepApplied", out.action)
		}
		if out.triggerDeferred || out.removeJournal {
			t.Fatalf("mismatched downgrade must not triggerDeferred or removeJournal: %+v", out)
		}
		if !errors.Is(out.err, mismatchErr) {
			t.Fatalf("err = %v, want wrapped mismatchErr", out.err)
		}
	})

	t.Run("downgrade_transient_error_schedules_retry_without_marking_applied", func(t *testing.T) {
		out := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeParentPin, true, false, transientErr, false)
		if out.action != windowsTransitionScheduleRetry {
			t.Fatalf("action = %v, want windowsTransitionScheduleRetry", out.action)
		}
		if out.triggerDeferred || out.removeJournal || !errors.Is(out.err, transientErr) {
			t.Fatalf("unexpected transient downgrade outcome: %+v", out)
		}
	})

	t.Run("downgrade_verified_write_success_marks_applied_and_keeps_journal", func(t *testing.T) {
		out := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeParentPin, true, false, nil, false)
		if out.action != windowsTransitionMarkApplied || !out.triggerDeferred || out.removeJournal || out.err != nil {
			t.Fatalf("unexpected successful downgrade outcome: %+v", out)
		}
	})

	t.Run("final_restore_removes_journal_only_on_completion_gone_or_mismatch", func(t *testing.T) {
		okOut := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeNone, true, false, nil, false)
		if okOut.action != windowsTransitionDeleteEntry || !okOut.removeJournal || !okOut.triggerDeferred || okOut.err != nil {
			t.Fatalf("unexpected final restore ok outcome: %+v", okOut)
		}
		goneOut := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeNone, true, true, nil, false)
		if goneOut.action != windowsTransitionDeleteEntry || !goneOut.removeJournal || !goneOut.triggerDeferred || goneOut.err != nil {
			t.Fatalf("unexpected final restore gone outcome: %+v", goneOut)
		}
		misOut := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeNone, true, false, mismatchErr, true)
		if misOut.action != windowsTransitionDeleteEntry || !misOut.removeJournal || !misOut.triggerDeferred || !errors.Is(misOut.err, mismatchErr) {
			t.Fatalf("unexpected final restore mismatch outcome: %+v", misOut)
		}
		retryOut := resolveWindowsTransitionOutcome(`C:\rh\.claude`, windowsSealModeNone, true, false, transientErr, false)
		if retryOut.action != windowsTransitionScheduleRetry || retryOut.removeJournal || retryOut.triggerDeferred || !errors.Is(retryOut.err, transientErr) {
			t.Fatalf("unexpected final restore transient outcome: %+v", retryOut)
		}
	})
}
