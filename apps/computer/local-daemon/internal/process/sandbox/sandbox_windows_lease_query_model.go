package sandbox

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// WindowsFileIdentity identifies an NTFS file or directory across path aliases
// (8.3 short names, subst drives, junctions, and hard links) using its volume
// serial number and 64-bit file index.
type WindowsFileIdentity struct {
	VolumeSerialNumber uint32
	FileIndexHigh      uint32
	FileIndexLow       uint32
}

// Valid reports whether id carries a non-zero NTFS volume serial and file index.
func (id WindowsFileIdentity) Valid() bool {
	return isValidJournalFileID(id.VolumeSerialNumber, id.FileIndexHigh, id.FileIndexLow)
}

// JournalEntryID returns the persistent Windows ACL lease journal entry ID for id.
func (id WindowsFileIdentity) JournalEntryID() string {
	if !id.Valid() {
		return ""
	}
	return windowsACLJournalEntryID(id.VolumeSerialNumber, id.FileIndexHigh, id.FileIndexLow)
}

func dedupeValidWindowsFileIDs(ids []WindowsFileIdentity) ([]WindowsFileIdentity, []string) {
	if len(ids) == 0 {
		return nil, nil
	}
	seen := make(map[WindowsFileIdentity]struct{}, len(ids))
	valid := make([]WindowsFileIdentity, 0, len(ids))
	entryIDs := make([]string, 0, len(ids))
	for _, id := range ids {
		if !id.Valid() {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		valid = append(valid, id)
		entryIDs = append(entryIDs, id.JournalEntryID())
	}
	return valid, entryIDs
}

func windowsLeasePathsOverlap(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	return isWindowsSameOrDescendant(a, b) || isWindowsSameOrDescendant(b, a)
}

func normalizeWindowsLeaseQueryPathPortable(raw string) string {
	if _, norm, ok := cleanWindowsPathPortable(raw); ok {
		return norm
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	cleaned := filepath.Clean(trimmed)
	return strings.ToLower(strings.ReplaceAll(cleaned, "/", `\`))
}

func persistentJournalEntryOverlapsPaths(
	entry windowsACLJournalEntry,
	targetNorm, longNorm string,
	normalizePath func(string) string,
) bool {
	if targetNorm == "" && longNorm == "" {
		return false
	}
	overlaps := func(raw string) bool {
		if strings.TrimSpace(raw) == "" {
			return false
		}
		norm := normalizePath(raw)
		return windowsLeasePathsOverlap(targetNorm, norm) || windowsLeasePathsOverlap(longNorm, norm)
	}
	if overlaps(entry.NormalizedPath) || overlaps(entry.CanonicalPath) {
		return true
	}
	for _, alias := range entry.Aliases {
		if overlaps(alias) {
			return true
		}
	}
	return false
}

// hasPersistentWindowsACLLeaseByEntryIDsInDir checks directly whether
// <journalDir>/<entryID>.json exists for any entryID. Non-ENOENT stat errors
// and unsafe journal directories fail closed (return true).
func hasPersistentWindowsACLLeaseByEntryIDsInDir(journalDir string, entryIDs []string) bool {
	if strings.TrimSpace(journalDir) == "" {
		return true
	}
	if len(entryIDs) == 0 {
		return false
	}
	dirInfo, err := os.Lstat(journalDir)
	if err != nil {
		return !os.IsNotExist(err)
	}
	if !dirInfo.IsDir() || dirInfo.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
		return true
	}
	for _, entryID := range entryIDs {
		if strings.TrimSpace(entryID) == "" {
			continue
		}
		_, statErr := os.Lstat(filepath.Join(journalDir, entryID+".json"))
		if statErr == nil {
			return true
		}
		if !os.IsNotExist(statErr) {
			return true
		}
	}
	return false
}

// hasPersistentWindowsACLLeaseInDir inspects the #2979 persistent Windows ACL
// lease journal directory without acquiring cross-process mutexes. It returns
// true whenever:
//   - journalDir cannot be resolved, is unsafe (symlink/non-dir), or cannot be read;
//   - <journalDir>/<entryID>.json exists for any provided NTFS File-ID;
//   - any .json entry in journalDir is unreadable, symlinked, oversize (>64 KiB),
//     corrupt, invalid schema, or legacy-v1 missing NTFS File-ID (fail closed);
//   - any valid .json entry matches a provided NTFS File-ID or overlaps
//     targetNorm/longNorm (equal, ancestor, or descendant across canonical path,
//     normalized path, and recorded aliases).
func hasPersistentWindowsACLLeaseInDir(
	journalDir string,
	targetNorm, longNorm string,
	fileIDs []WindowsFileIdentity,
	normalizePath func(string) string,
) bool {
	if strings.TrimSpace(journalDir) == "" {
		return true
	}
	if normalizePath == nil {
		normalizePath = normalizeWindowsLeaseQueryPathPortable
	}
	validIDs, entryIDs := dedupeValidWindowsFileIDs(fileIDs)

	dirInfo, statErr := os.Lstat(journalDir)
	if statErr != nil {
		return !os.IsNotExist(statErr)
	}
	if !dirInfo.IsDir() || dirInfo.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
		return true
	}

	for _, entryID := range entryIDs {
		_, err := os.Lstat(filepath.Join(journalDir, entryID+".json"))
		if err == nil {
			return true
		}
		if !os.IsNotExist(err) {
			return true
		}
	}

	dirEntries, readDirErr := os.ReadDir(journalDir)
	if readDirErr != nil {
		return !os.IsNotExist(readDirErr)
	}
	if len(dirEntries) == 0 {
		return false
	}

	fileIDSet := make(map[WindowsFileIdentity]struct{}, len(validIDs))
	for _, id := range validIDs {
		fileIDSet[id] = struct{}{}
	}
	entryIDSet := make(map[string]struct{}, len(entryIDs))
	for _, entryID := range entryIDs {
		entryIDSet[strings.ToLower(entryID)] = struct{}{}
	}

	store := newWindowsACLJournalStore(journalDir)
	for _, de := range dirEntries {
		name := de.Name()
		lowerName := strings.ToLower(name)
		if de.IsDir() || strings.HasPrefix(name, ".") || !strings.HasSuffix(lowerName, ".json") {
			continue
		}
		baseID := strings.TrimSuffix(lowerName, ".json")
		if _, matched := entryIDSet[baseID]; matched {
			return true
		}
		entry, readErr := store.readEntryFile(name)
		if readErr != nil {
			if errors.Is(readErr, os.ErrNotExist) {
				continue
			}
			// Fail closed on any unreadable, symlinked, oversize, corrupt, or
			// legacy-v1 missing-File-ID journal entry.
			return true
		}
		entryFileID := WindowsFileIdentity{
			VolumeSerialNumber: entry.VolumeSerialNumber,
			FileIndexHigh:      entry.FileIndexHigh,
			FileIndexLow:       entry.FileIndexLow,
		}
		if entryFileID.Valid() {
			if _, matched := fileIDSet[entryFileID]; matched {
				return true
			}
		}
		if persistentJournalEntryOverlapsPaths(entry, targetNorm, longNorm, normalizePath) {
			return true
		}
	}
	return false
}
