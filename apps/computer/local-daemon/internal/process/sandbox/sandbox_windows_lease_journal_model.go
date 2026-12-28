package sandbox

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	windowsACLJournalSchemaVersion = 1
	windowsACLJournalMaxEntryBytes = 64 * 1024
)

type windowsSealMode uint8

const (
	windowsSealModeNone windowsSealMode = iota
	windowsSealModeParentPin
	windowsSealModeReadOnly
)

func (m windowsSealMode) String() string {
	switch m {
	case windowsSealModeNone:
		return "none"
	case windowsSealModeParentPin:
		return "parent-pin"
	case windowsSealModeReadOnly:
		return "read-only"
	default:
		return fmt.Sprintf("unknown(%d)", m)
	}
}

type windowsTransitionAction uint8

const (
	windowsTransitionKeepApplied windowsTransitionAction = iota
	windowsTransitionDeleteEntry
	windowsTransitionMarkApplied
	windowsTransitionScheduleRetry
)

type windowsTransitionOutcome struct {
	action          windowsTransitionAction
	triggerDeferred bool
	removeJournal   bool
	err             error
}

// resolveWindowsTransitionOutcome determines the exact state-machine transition
// after attempting to apply a downgrade or final restore on disk. Final
// restores (desired == none) clean up stale entries when the target is missing
// or identity-mismatched; downgrades (e.g. ReadOnly -> ParentPin) NEVER mark
// the target mode applied unless handle identity verification and DACL write
// both succeeded.
func resolveWindowsTransitionOutcome(
	path string,
	desired windowsSealMode,
	wasReadOnlyDir bool,
	gone bool,
	restoreErr error,
	isIdentityMismatch bool,
) windowsTransitionOutcome {
	if desired == windowsSealModeNone {
		switch {
		case gone || restoreErr == nil:
			return windowsTransitionOutcome{
				action:          windowsTransitionDeleteEntry,
				triggerDeferred: wasReadOnlyDir,
				removeJournal:   true,
				err:             nil,
			}
		case isIdentityMismatch:
			return windowsTransitionOutcome{
				action:          windowsTransitionDeleteEntry,
				triggerDeferred: wasReadOnlyDir,
				removeJournal:   true,
				err:             restoreErr,
			}
		default:
			return windowsTransitionOutcome{
				action: windowsTransitionScheduleRetry,
				err:    restoreErr,
			}
		}
	}

	switch {
	case !gone && restoreErr == nil:
		return windowsTransitionOutcome{
			action:          windowsTransitionMarkApplied,
			triggerDeferred: wasReadOnlyDir,
			err:             nil,
		}
	case gone:
		return windowsTransitionOutcome{
			action: windowsTransitionKeepApplied,
			err:    fmt.Errorf("downgrade %s to %s failed: target missing: %w", path, desired, os.ErrNotExist),
		}
	case isIdentityMismatch:
		return windowsTransitionOutcome{
			action: windowsTransitionKeepApplied,
			err:    fmt.Errorf("downgrade %s to %s refused: %w", path, desired, restoreErr),
		}
	default:
		return windowsTransitionOutcome{
			action: windowsTransitionScheduleRetry,
			err:    restoreErr,
		}
	}
}

// windowsACLJournalEntry records the pre-seal baseline security descriptor and
// owning process generation for a single sealed or parent-pinned NTFS object so
// a subsequent Daemon startup can safely restore it after an abrupt crash.
type windowsACLJournalEntry struct {
	Version            int    `json:"version"`
	CanonicalPath      string `json:"canonical_path"`
	NormalizedPath     string `json:"normalized_path"`
	IsDir              bool   `json:"is_dir"`
	HasFileID          bool   `json:"has_file_id"`
	VolumeSerialNumber uint32 `json:"volume_serial_number"`
	FileIndexHigh      uint32 `json:"file_index_high"`
	FileIndexLow       uint32 `json:"file_index_low"`
	OrigSDDL           string `json:"orig_sddl"`
	WasProtected       bool   `json:"was_protected"`
	OwnerPID           int    `json:"owner_pid"`
	OwnerCreateTime    uint64 `json:"owner_create_time"`
}

func validateWindowsACLJournalEntry(entry windowsACLJournalEntry) error {
	if entry.Version != windowsACLJournalSchemaVersion {
		return fmt.Errorf("unsupported Windows ACL journal schema version %d", entry.Version)
	}
	if strings.TrimSpace(entry.CanonicalPath) == "" {
		return errors.New("Windows ACL journal entry has empty canonical_path")
	}
	if strings.TrimSpace(entry.NormalizedPath) == "" {
		return errors.New("Windows ACL journal entry has empty normalized_path")
	}
	if strings.TrimSpace(entry.OrigSDDL) == "" {
		return errors.New("Windows ACL journal entry has empty orig_sddl")
	}
	if entry.OwnerPID <= 0 {
		return fmt.Errorf("Windows ACL journal entry has invalid owner_pid %d", entry.OwnerPID)
	}
	if entry.OwnerCreateTime == 0 {
		return errors.New("Windows ACL journal entry has zero owner_create_time")
	}
	if entry.HasFileID && entry.VolumeSerialNumber == 0 && entry.FileIndexHigh == 0 && entry.FileIndexLow == 0 {
		return errors.New("Windows ACL journal entry has invalid zero file identity")
	}
	return nil
}

func windowsACLJournalFilename(hasFileID bool, volSerial, fileIndexHigh, fileIndexLow uint32, normPath string) string {
	var raw string
	if hasFileID && (volSerial != 0 || fileIndexHigh != 0 || fileIndexLow != 0) {
		raw = fmt.Sprintf("fid:%08x:%08x:%08x", volSerial, fileIndexHigh, fileIndexLow)
	} else {
		raw = "path:" + strings.ToLower(strings.TrimSpace(normPath))
	}
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:16]) + ".json"
}

func (e windowsACLJournalEntry) filename() string {
	return windowsACLJournalFilename(e.HasFileID, e.VolumeSerialNumber, e.FileIndexHigh, e.FileIndexLow, e.NormalizedPath)
}

type windowsACLJournalRecord struct {
	filename string
	entry    windowsACLJournalEntry
}

type windowsACLJournalStore struct {
	dir string
}

func newWindowsACLJournalStore(dir string) windowsACLJournalStore {
	return windowsACLJournalStore{dir: filepath.Clean(dir)}
}

func (s windowsACLJournalStore) entryPath(filename string) string {
	return filepath.Join(s.dir, filename)
}

func (s windowsACLJournalStore) readEntryFile(filename string) (windowsACLJournalEntry, error) {
	data, err := privatefs.ReadFile(s.entryPath(filename), windowsACLJournalMaxEntryBytes)
	if err != nil {
		return windowsACLJournalEntry{}, err
	}
	var entry windowsACLJournalEntry
	if err := json.Unmarshal(data, &entry); err != nil {
		return windowsACLJournalEntry{}, fmt.Errorf("parse Windows ACL journal %s: %w", filename, err)
	}
	if err := validateWindowsACLJournalEntry(entry); err != nil {
		return windowsACLJournalEntry{}, fmt.Errorf("validate Windows ACL journal %s: %w", filename, err)
	}
	return entry, nil
}

// writeEntry atomically persists entry inside the private journal directory
// before any on-disk DACL mutation. If an entry owned by a different process
// generation already exists on disk, writeEntry refuses to overwrite it so a
// crashed or peer process's true baseline SDDL is never clobbered.
func (s windowsACLJournalStore) writeEntry(entry windowsACLJournalEntry) (string, error) {
	if err := validateWindowsACLJournalEntry(entry); err != nil {
		return "", err
	}
	if err := privatefs.EnsureDir(s.dir); err != nil {
		return "", fmt.Errorf("prepare Windows ACL journal dir %s: %w", s.dir, err)
	}
	filename := entry.filename()
	existing, readErr := s.readEntryFile(filename)
	if readErr == nil {
		if existing.OwnerPID != entry.OwnerPID || existing.OwnerCreateTime != entry.OwnerCreateTime {
			return "", fmt.Errorf(
				"refusing to overwrite existing Windows ACL journal baseline for %s owned by pid %d (created %d)",
				entry.CanonicalPath, existing.OwnerPID, existing.OwnerCreateTime,
			)
		}
	} else if !errors.Is(readErr, os.ErrNotExist) {
		return "", fmt.Errorf("inspect existing Windows ACL journal %s: %w", filename, readErr)
	}
	data, err := json.Marshal(entry)
	if err != nil {
		return "", err
	}
	if err := privatefs.WriteFile(s.entryPath(filename), data, false); err != nil {
		return "", fmt.Errorf("write Windows ACL journal %s: %w", filename, err)
	}
	return filename, nil
}

func (s windowsACLJournalStore) removeEntry(filename string) error {
	if strings.TrimSpace(filename) == "" {
		return nil
	}
	err := privatefs.RemoveFile(s.entryPath(filename))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func (s windowsACLJournalStore) listEntries() ([]windowsACLJournalRecord, []error) {
	dirEntries, err := os.ReadDir(s.dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, []error{fmt.Errorf("list Windows ACL journal dir %s: %w", s.dir, err)}
	}
	var records []windowsACLJournalRecord
	var errs []error
	for _, de := range dirEntries {
		name := de.Name()
		if de.IsDir() || strings.HasPrefix(name, ".") || !strings.HasSuffix(name, ".json") {
			continue
		}
		entry, readErr := s.readEntryFile(name)
		if readErr != nil {
			if errors.Is(readErr, os.ErrNotExist) {
				continue
			}
			errs = append(errs, readErr)
			continue
		}
		records = append(records, windowsACLJournalRecord{
			filename: name,
			entry:    entry,
		})
	}
	return records, errs
}

type windowsACLRecoveryOutcome uint8

const (
	windowsACLRecoveryRestored windowsACLRecoveryOutcome = iota
	windowsACLRecoveryTargetMissing
	windowsACLRecoveryIdentityMismatch
	windowsACLRecoverySkippedActive
	windowsACLRecoveryFailed
)

type windowsACLRecoverySummary struct {
	Recovered        int
	CleanedMissing   int
	CleanedMismatch  int
	SkippedLiveOwner int
	SkippedActive    int
	Failed           int
}

func recoverWindowsACLJournalEntries(
	store windowsACLJournalStore,
	ownerAliveFn func(pid int, createTime uint64) bool,
	restoreFn func(entry windowsACLJournalEntry) (windowsACLRecoveryOutcome, error),
) (windowsACLRecoverySummary, error) {
	records, listErrs := store.listEntries()
	summary := windowsACLRecoverySummary{Failed: len(listErrs)}
	errs := append([]error(nil), listErrs...)
	if len(records) == 0 {
		return summary, errors.Join(errs...)
	}

	// Restore shallowest-first so ancestor directories are unlocked before
	// descendants restore unprotected inheritance.
	sort.Slice(records, func(i, j int) bool {
		di := windowsPathDepthPortable(records[i].entry.NormalizedPath)
		dj := windowsPathDepthPortable(records[j].entry.NormalizedPath)
		if di != dj {
			return di < dj
		}
		if len(records[i].entry.NormalizedPath) != len(records[j].entry.NormalizedPath) {
			return len(records[i].entry.NormalizedPath) < len(records[j].entry.NormalizedPath)
		}
		return records[i].entry.NormalizedPath < records[j].entry.NormalizedPath
	})

	for _, rec := range records {
		if ownerAliveFn != nil && ownerAliveFn(rec.entry.OwnerPID, rec.entry.OwnerCreateTime) {
			summary.SkippedLiveOwner++
			continue
		}
		outcome, err := restoreFn(rec.entry)
		switch outcome {
		case windowsACLRecoveryRestored:
			if rmErr := store.removeEntry(rec.filename); rmErr != nil {
				summary.Failed++
				errs = append(errs, fmt.Errorf("remove recovered journal %s: %w", rec.filename, rmErr))
			} else {
				summary.Recovered++
			}
		case windowsACLRecoveryTargetMissing:
			if rmErr := store.removeEntry(rec.filename); rmErr != nil {
				summary.Failed++
				errs = append(errs, fmt.Errorf("remove missing-target journal %s: %w", rec.filename, rmErr))
			} else {
				summary.CleanedMissing++
			}
		case windowsACLRecoveryIdentityMismatch:
			if rmErr := store.removeEntry(rec.filename); rmErr != nil {
				summary.Failed++
				errs = append(errs, fmt.Errorf("remove mismatched journal %s: %w", rec.filename, rmErr))
			} else {
				summary.CleanedMismatch++
			}
		case windowsACLRecoverySkippedActive:
			summary.SkippedActive++
		default:
			summary.Failed++
			if err != nil {
				errs = append(errs, fmt.Errorf("recover %s: %w", rec.entry.CanonicalPath, err))
			} else {
				errs = append(errs, fmt.Errorf("recover %s: unknown failure", rec.entry.CanonicalPath))
			}
		}
	}
	return summary, errors.Join(errs...)
}
