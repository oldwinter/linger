package sandbox

import (
	"errors"
	"fmt"
	"log/slog"
	"os"
	"sort"
	"strings"
)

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
			if errors.Is(readErr, errWindowsJournalLegacyV1MissingFileID) {
				slog.Default().Warn(
					"process.sandbox.windows_journal_legacy_v1_missing_file_id",
					"file", name,
					"error", readErr,
				)
			}
			errs = append(errs, readErr)
			continue
		}
		records = append(records, windowsACLJournalRecord{
			entryID:  strings.TrimSuffix(name, ".json"),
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
	Recovered           int
	Downgraded          int
	CleanedMissing      int
	CleanedMismatch     int
	SkippedLiveOwner    int
	SkippedUnknownOwner int
	SkippedActive       int
	MigrationRequired   int
	Failed              int
}

func recoverWindowsACLJournalEntries(
	store windowsACLJournalStore,
	livenessFn func(pid int, createTime uint64) windowsProcessLiveness,
	beforeEntryLock func(entry windowsACLJournalEntry) func(),
	downgradeFn func(entry windowsACLJournalEntry) (windowsACLRecoveryOutcome, error),
	restoreFn func(entry windowsACLJournalEntry) (windowsACLRecoveryOutcome, error),
) (windowsACLRecoverySummary, error) {
	records, listErrs := store.listEntries()
	migrationReq := 0
	for _, listErr := range listErrs {
		if errors.Is(listErr, errWindowsJournalLegacyV1MissingFileID) {
			migrationReq++
		}
	}
	summary := windowsACLRecoverySummary{
		MigrationRequired: migrationReq,
		Failed:            len(listErrs),
	}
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
		var releaseOuter func()
		if beforeEntryLock != nil {
			releaseOuter = beforeEntryLock(rec.entry)
		}
		lockErr := store.withEntryLock(rec.entryID, func() error {
			entry, readErr := store.readEntryFile(rec.filename)
			if errors.Is(readErr, os.ErrNotExist) {
				return nil
			}
			if readErr != nil {
				summary.Failed++
				errs = append(errs, readErr)
				return nil
			}

			beforeMode := effectiveJournalOwnersMode(entry.Owners)
			var surviving []windowsACLLeaseJournalOwner
			sawAlive := false
			sawUnknown := false
			for _, owner := range entry.Owners {
				state := windowsProcessUnknown
				if livenessFn != nil {
					state = livenessFn(owner.PID, owner.CreationTime)
				}
				switch state {
				case windowsProcessDead:
					continue
				case windowsProcessAlive:
					sawAlive = true
					surviving = append(surviving, owner)
				default:
					sawUnknown = true
					surviving = append(surviving, owner)
				}
			}

			if len(surviving) > 0 {
				// Always tally indeterminate probes BEFORE any early return so
				// recovery never prematurely latches done=true.
				if sawUnknown {
					summary.SkippedUnknownOwner++
				} else if sawAlive {
					summary.SkippedLiveOwner++
				}

				afterMode := effectiveJournalOwnersMode(surviving)
				needsDowngrade := beforeMode == windowsSealModeReadOnly &&
					afterMode == windowsSealModeParentPin &&
					entry.IsDir &&
					strings.TrimSpace(entry.ParentPinSDDL) != "" &&
					downgradeFn != nil
				if needsDowngrade {
					outcome, dgErr := downgradeFn(entry)
					switch outcome {
					case windowsACLRecoveryRestored:
						entry.Owners = surviving
						if writeErr := store.writeEntryLocked(rec.filename, entry); writeErr != nil {
							summary.Failed++
							errs = append(errs, fmt.Errorf("update downgraded journal %s: %w", rec.filename, writeErr))
							return nil
						}
						summary.Downgraded++
					case windowsACLRecoveryTargetMissing:
						if rmErr := store.removeEntryLocked(rec.filename); rmErr != nil {
							summary.Failed++
							errs = append(errs, fmt.Errorf("remove missing-target journal %s: %w", rec.filename, rmErr))
						} else {
							summary.CleanedMissing++
						}
					case windowsACLRecoveryIdentityMismatch:
						if rmErr := store.removeEntryLocked(rec.filename); rmErr != nil {
							summary.Failed++
							errs = append(errs, fmt.Errorf("remove mismatched journal %s: %w", rec.filename, rmErr))
						} else {
							summary.CleanedMismatch++
						}
					case windowsACLRecoverySkippedActive:
						summary.SkippedActive++
					default:
						summary.Failed++
						if dgErr != nil {
							errs = append(errs, fmt.Errorf("downgrade %s: %w", entry.CanonicalPath, dgErr))
						} else {
							errs = append(errs, fmt.Errorf("downgrade %s: unknown failure", entry.CanonicalPath))
						}
					}
					return nil
				}
				if len(surviving) != len(entry.Owners) {
					entry.Owners = surviving
					if writeErr := store.writeEntryLocked(rec.filename, entry); writeErr != nil {
						summary.Failed++
						errs = append(errs, fmt.Errorf("prune dead owners in %s: %w", rec.filename, writeErr))
					}
				}
				return nil
			}

			outcome, restoreErr := restoreFn(entry)
			switch outcome {
			case windowsACLRecoveryRestored:
				if rmErr := store.removeEntryLocked(rec.filename); rmErr != nil {
					summary.Failed++
					errs = append(errs, fmt.Errorf("remove recovered journal %s: %w", rec.filename, rmErr))
				} else {
					summary.Recovered++
				}
			case windowsACLRecoveryTargetMissing:
				if rmErr := store.removeEntryLocked(rec.filename); rmErr != nil {
					summary.Failed++
					errs = append(errs, fmt.Errorf("remove missing-target journal %s: %w", rec.filename, rmErr))
				} else {
					summary.CleanedMissing++
				}
			case windowsACLRecoveryIdentityMismatch:
				if rmErr := store.removeEntryLocked(rec.filename); rmErr != nil {
					summary.Failed++
					errs = append(errs, fmt.Errorf("remove mismatched journal %s: %w", rec.filename, rmErr))
				} else {
					summary.CleanedMismatch++
				}
			case windowsACLRecoverySkippedActive:
				summary.SkippedActive++
			default:
				summary.Failed++
				if restoreErr != nil {
					errs = append(errs, fmt.Errorf("recover %s: %w", entry.CanonicalPath, restoreErr))
				} else {
					errs = append(errs, fmt.Errorf("recover %s: unknown failure", entry.CanonicalPath))
				}
			}
			return nil
		})
		if releaseOuter != nil {
			releaseOuter()
		}
		if lockErr != nil {
			summary.Failed++
			errs = append(errs, fmt.Errorf("lock journal %s: %w", rec.filename, lockErr))
		}
	}
	return summary, errors.Join(errs...)
}
