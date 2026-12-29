package sandbox

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
)

const (
	windowsACLJournalSchemaVersionV1 = 1
	windowsACLJournalSchemaVersion   = 2
	maxWindowsACLLeaseJournalBytes   = 64 * 1024
	maxWindowsACLJournalAliases      = 32
	windowsACLJournalLockTimeout     = 3 * time.Second
)

var (
	errInvalidWindowsFileIdentity          = errors.New("Windows NTFS file identity is invalid or zero")
	errWindowsJournalOversize              = errors.New("Windows ACL journal entry exceeds 64 KiB limit")
	errWindowsJournalWriteFailed           = errors.New("Windows ACL journal write failed")
	errWindowsJournalUnlinkFailed          = errors.New("Windows ACL journal unlink failed")
	errWindowsJournalMissing               = errors.New("Windows ACL journal entry missing")
	errWindowsJournalRollbackFailed        = errors.New("Windows ACL journal rollback failed")
	errWindowsJournalAliasCapExceeded      = errors.New("Windows ACL journal alias cap exceeded")
	errWindowsJournalLegacyV1MissingFileID = errors.New("legacy v1 Windows ACL journal entry is missing NTFS file identity; manual migration required")
)

// isTerminalWindowsJournalError reports non-retryable journal corruption or
// budget errors (oversized file > 64 KiB, alias cap exceeded on merge or
// decode, or legacy v1 missing NTFS File-ID) that must stop background
// auto-retry while preserving fail-closed blocking state.
func isTerminalWindowsJournalError(err error) bool {
	return errors.Is(err, errWindowsJournalOversize) ||
		errors.Is(err, errWindowsJournalAliasCapExceeded) ||
		errors.Is(err, errWindowsJournalLegacyV1MissingFileID)
}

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

func parseWindowsSealMode(raw string) (windowsSealMode, error) {
	switch strings.TrimSpace(raw) {
	case "parent-pin":
		return windowsSealModeParentPin, nil
	case "read-only":
		return windowsSealModeReadOnly, nil
	default:
		return windowsSealModeNone, fmt.Errorf("invalid Windows seal mode %q", raw)
	}
}

// windowsProcessLiveness classifies whether a journal owner process generation
// is confirmed alive, confirmed dead, or indeterminate (for example
// ERROR_ACCESS_DENIED on OpenProcess). Zero value defaults to unknown so
// recovery fails safe and never strips an active lease when liveness is unsure.
type windowsProcessLiveness uint8

const (
	windowsProcessUnknown windowsProcessLiveness = iota
	windowsProcessAlive
	windowsProcessDead
)

type windowsTransitionAction uint8

const (
	windowsTransitionKeepApplied windowsTransitionAction = iota
	windowsTransitionDeleteEntry
	windowsTransitionMarkApplied
	windowsTransitionScheduleRetry
	windowsTransitionTerminalBlock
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

// windowsACLLeaseJournalOwner identifies one active process instance holding a
// lease on an NTFS object along with its strongest local lease mode
// ("read-only" or "parent-pin"). Including CreationTime and InstanceID defeats
// PID reuse and distinguishes concurrent holders cleanly.
type windowsACLLeaseJournalOwner struct {
	PID          int    `json:"pid"`
	CreationTime uint64 `json:"creation_time"`
	InstanceID   string `json:"instance_id"`
	Mode         string `json:"mode"`
}

func sameJournalOwnerIdentity(a, b windowsACLLeaseJournalOwner) bool {
	return a.PID == b.PID && a.CreationTime == b.CreationTime && a.InstanceID == b.InstanceID
}

func (o windowsACLLeaseJournalOwner) withMode(mode windowsSealMode) windowsACLLeaseJournalOwner {
	o.Mode = mode.String()
	return o
}

func validateWindowsACLJournalOwner(owner windowsACLLeaseJournalOwner) error {
	if owner.PID <= 0 {
		return fmt.Errorf("Windows ACL journal owner has invalid pid %d", owner.PID)
	}
	if owner.CreationTime == 0 {
		return errors.New("Windows ACL journal owner has zero creation_time")
	}
	if strings.TrimSpace(owner.InstanceID) == "" {
		return errors.New("Windows ACL journal owner has empty instance_id")
	}
	if _, err := parseWindowsSealMode(owner.Mode); err != nil {
		return fmt.Errorf("Windows ACL journal owner %w", err)
	}
	return nil
}

func effectiveJournalOwnersMode(owners []windowsACLLeaseJournalOwner) windowsSealMode {
	effective := windowsSealModeNone
	for _, owner := range owners {
		mode, err := parseWindowsSealMode(owner.Mode)
		if err != nil {
			continue
		}
		if mode > effective {
			effective = mode
		}
	}
	return effective
}

// windowsACLJournalEntry (schema v2) records the single immutable pre-seal
// baseline security descriptor, optional precomputed ParentPin SDDL for
// directories, and all active owning process generations (with their active
// lease mode) for one NTFS file or directory, keyed by its mandatory non-zero
// NTFS File-ID. Legacy schema v1 entries are accepted on read and normalized
// cleanly, while all writes emit schema v2.
type windowsACLJournalEntry struct {
	Version            int                           `json:"version"`
	CanonicalPath      string                        `json:"canonical_path"`
	NormalizedPath     string                        `json:"normalized_path"`
	Aliases            []string                      `json:"aliases,omitempty"`
	IsDir              bool                          `json:"is_dir"`
	VolumeSerialNumber uint32                        `json:"volume_serial_number"`
	FileIndexHigh      uint32                        `json:"file_index_high"`
	FileIndexLow       uint32                        `json:"file_index_low"`
	OriginalSDDL       string                        `json:"original_sddl"`
	OriginalProtected  bool                          `json:"original_protected"`
	ParentPinSDDL      string                        `json:"parent_pin_sddl,omitempty"`
	Owners             []windowsACLLeaseJournalOwner `json:"owners"`
}

type rawWindowsACLJournalEntry struct {
	windowsACLJournalEntry
	LegacyOrigSDDL        string `json:"orig_sddl"`
	LegacyWasProtected    bool   `json:"was_protected"`
	LegacyOwnerPID        int    `json:"owner_pid"`
	LegacyOwnerCreateTime uint64 `json:"owner_create_time"`
}

func parseWindowsACLJournalEntry(data []byte) (windowsACLJournalEntry, error) {
	var raw rawWindowsACLJournalEntry
	if err := json.Unmarshal(data, &raw); err != nil {
		return windowsACLJournalEntry{}, err
	}
	entry := raw.windowsACLJournalEntry
	if entry.Version == windowsACLJournalSchemaVersionV1 {
		if strings.TrimSpace(entry.OriginalSDDL) == "" && strings.TrimSpace(raw.LegacyOrigSDDL) != "" {
			entry.OriginalSDDL = raw.LegacyOrigSDDL
			entry.OriginalProtected = raw.LegacyWasProtected
		}
		if len(entry.Owners) == 0 && raw.LegacyOwnerPID > 0 {
			entry.Owners = []windowsACLLeaseJournalOwner{{
				PID:          raw.LegacyOwnerPID,
				CreationTime: raw.LegacyOwnerCreateTime,
				InstanceID:   "legacy-v1",
				Mode:         windowsSealModeReadOnly.String(),
			}}
		}
		for i := range entry.Owners {
			if strings.TrimSpace(entry.Owners[i].Mode) == "" {
				entry.Owners[i].Mode = windowsSealModeReadOnly.String()
			}
		}
	}
	mergedAliases, aliasErr := mergeWindowsJournalAliasesChecked(entry.Aliases, entry.CanonicalPath)
	if aliasErr != nil {
		return windowsACLJournalEntry{}, aliasErr
	}
	entry.Aliases = mergedAliases
	if err := validateWindowsACLJournalEntry(entry); err != nil {
		return windowsACLJournalEntry{}, err
	}
	return entry, nil
}

func mergeWindowsJournalAliasesChecked(existing []string, canonicalPath string, extras ...string) ([]string, error) {
	seen := make(map[string]struct{}, len(existing)+len(extras)+1)
	if canonNorm := strings.ToLower(strings.TrimSpace(canonicalPath)); canonNorm != "" {
		seen[canonNorm] = struct{}{}
	}
	out := make([]string, 0, min(maxWindowsACLJournalAliases, len(existing)+len(extras)))
	capExceeded := false
	add := func(raw string) {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || strings.ContainsAny(trimmed, "\x00\r\n") {
			return
		}
		norm := strings.ToLower(trimmed)
		if _, dup := seen[norm]; dup {
			return
		}
		if len(out) >= maxWindowsACLJournalAliases {
			capExceeded = true
			return
		}
		seen[norm] = struct{}{}
		out = append(out, trimmed)
	}
	for _, a := range existing {
		add(a)
	}
	for _, a := range extras {
		add(a)
	}
	var capErr error
	if capExceeded {
		capErr = fmt.Errorf("%w (limit %d)", errWindowsJournalAliasCapExceeded, maxWindowsACLJournalAliases)
	}
	if len(out) == 0 {
		return nil, capErr
	}
	return out, capErr
}

func isValidJournalFileID(volSerial, fileIndexHigh, fileIndexLow uint32) bool {
	return volSerial != 0 && (fileIndexHigh != 0 || fileIndexLow != 0)
}

func validateWindowsACLJournalEntry(entry windowsACLJournalEntry) error {
	if entry.Version != windowsACLJournalSchemaVersionV1 && entry.Version != windowsACLJournalSchemaVersion {
		return fmt.Errorf(
			"unsupported Windows ACL journal schema version %d (want %d or %d)",
			entry.Version,
			windowsACLJournalSchemaVersionV1,
			windowsACLJournalSchemaVersion,
		)
	}
	if strings.TrimSpace(entry.CanonicalPath) == "" {
		return errors.New("Windows ACL journal entry has empty canonical_path")
	}
	if strings.TrimSpace(entry.NormalizedPath) == "" {
		return errors.New("Windows ACL journal entry has empty normalized_path")
	}
	if strings.TrimSpace(entry.OriginalSDDL) == "" {
		return errors.New("Windows ACL journal entry has empty original_sddl")
	}
	if !isValidJournalFileID(entry.VolumeSerialNumber, entry.FileIndexHigh, entry.FileIndexLow) {
		if entry.Version == windowsACLJournalSchemaVersionV1 {
			return fmt.Errorf("%w: %s", errWindowsJournalLegacyV1MissingFileID, entry.CanonicalPath)
		}
		return errInvalidWindowsFileIdentity
	}
	if len(entry.Aliases) > maxWindowsACLJournalAliases {
		return fmt.Errorf("%w (limit %d)", errWindowsJournalAliasCapExceeded, maxWindowsACLJournalAliases)
	}
	if len(entry.Owners) == 0 {
		return errors.New("Windows ACL journal entry has no owners")
	}
	for _, owner := range entry.Owners {
		if err := validateWindowsACLJournalOwner(owner); err != nil {
			return err
		}
	}
	return nil
}

func marshalWindowsACLJournalEntry(entry windowsACLJournalEntry) ([]byte, error) {
	if entry.Version != windowsACLJournalSchemaVersion {
		return nil, fmt.Errorf(
			"unsupported Windows ACL journal write schema version %d (want %d)",
			entry.Version,
			windowsACLJournalSchemaVersion,
		)
	}
	if err := validateWindowsACLJournalEntry(entry); err != nil {
		return nil, err
	}
	data, err := json.Marshal(entry)
	if err != nil {
		return nil, err
	}
	if len(data) > maxWindowsACLLeaseJournalBytes {
		return nil, fmt.Errorf("%w (%d bytes > %d)", errWindowsJournalOversize, len(data), maxWindowsACLLeaseJournalBytes)
	}
	return data, nil
}

func windowsACLJournalEntryID(volSerial, fileIndexHigh, fileIndexLow uint32) string {
	raw := fmt.Sprintf("fid:%08x:%08x:%08x", volSerial, fileIndexHigh, fileIndexLow)
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:16])
}

func (e windowsACLJournalEntry) entryID() string {
	return windowsACLJournalEntryID(e.VolumeSerialNumber, e.FileIndexHigh, e.FileIndexLow)
}

func (e windowsACLJournalEntry) filename() string {
	return e.entryID() + ".json"
}
