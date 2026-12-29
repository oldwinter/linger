//go:build windows

package sandbox

import (
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

type windowsACLLeaseQuery struct {
	targetNorm string
	longNorm   string
	fileIDs    []windowsFileIdentity
	publicIDs  []WindowsFileIdentity
	entryIDs   []string
}

func (q windowsACLLeaseQuery) empty() bool {
	return q.targetNorm == "" && q.longNorm == "" && len(q.fileIDs) == 0 && len(q.entryIDs) == 0
}

func toInternalWindowsFileIdentity(id WindowsFileIdentity) windowsFileIdentity {
	return windowsFileIdentity{
		volumeSerial:  id.VolumeSerialNumber,
		fileIndexHigh: id.FileIndexHigh,
		fileIndexLow:  id.FileIndexLow,
	}
}

// Resolve 8.3 names before taking windowsSealMu. GetLongPathName can touch
// the filesystem, and an existing lease may know only the long spelling.
func windowsACLLeaseQueryPaths(path string) (norm, longNorm string) {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return "", ""
	}
	norm = normalizeWindowsSealPath(trimmed)
	if long := expandWindowsLongPathAlias(trimmed); long != "" {
		longNorm = normalizeWindowsSealPath(long)
	}
	return norm, longNorm
}

// collectBestEffortWindowsFileIDs extracts NTFS File-IDs along rawPath and its
// ancestors without following name-surrogate/AppExecLink reparse points. This
// lets path-only callers still match leases across subst drives and
// FILE_TRAVERSE-only 8.3 short paths where GetLongPathName fails.
func collectBestEffortWindowsFileIDs(rawPath string) []WindowsFileIdentity {
	clean, err := canonicalCleanWindowsPath(rawPath)
	if err != nil {
		return nil
	}
	var ids []WindowsFileIdentity
	cur := clean
	const (
		shareAll  = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE
		openFlags = windows.FILE_FLAG_BACKUP_SEMANTICS | windows.FILE_FLAG_OPEN_REPARSE_POINT
	)
	for {
		name, utf16Err := windows.UTF16PtrFromString(win32SealPath(cur))
		if utf16Err == nil {
			handle, openErr := windows.CreateFile(
				name,
				windows.FILE_READ_ATTRIBUTES,
				shareAll,
				nil,
				windows.OPEN_EXISTING,
				openFlags,
				0,
			)
			if openErr == nil {
				var info windows.ByHandleFileInformation
				infoErr := windows.GetFileInformationByHandle(handle, &info)
				skipReparse := false
				if infoErr == nil && info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
					tag, tagErr := queryHandleReparseTag(handle)
					skipReparse = tagErr != nil || isNameSurrogateReparseTag(tag) || isAppExecLinkReparseTag(tag)
				}
				_ = windows.CloseHandle(handle)
				if infoErr == nil && !skipReparse {
					id := WindowsFileIdentity{
						VolumeSerialNumber: info.VolumeSerialNumber,
						FileIndexHigh:      info.FileIndexHigh,
						FileIndexLow:       info.FileIndexLow,
					}
					if id.Valid() {
						ids = append(ids, id)
					}
				}
			}
		}
		next := filepath.Dir(cur)
		if next == cur {
			break
		}
		cur = next
	}
	return ids
}

func buildWindowsACLLeaseQuery(path string, explicitIDs []WindowsFileIdentity) windowsACLLeaseQuery {
	targetNorm, longNorm := windowsACLLeaseQueryPaths(path)
	var combined []WindowsFileIdentity
	if len(explicitIDs) > 0 {
		combined = append(combined, explicitIDs...)
	} else if trimmed := strings.TrimSpace(path); trimmed != "" {
		combined = collectBestEffortWindowsFileIDs(trimmed)
	}
	publicIDs, entryIDs := dedupeValidWindowsFileIDs(combined)
	internalIDs := make([]windowsFileIdentity, len(publicIDs))
	for i, id := range publicIDs {
		internalIDs[i] = toInternalWindowsFileIdentity(id)
	}
	return windowsACLLeaseQuery{
		targetNorm: targetNorm,
		longNorm:   longNorm,
		fileIDs:    internalIDs,
		publicIDs:  publicIDs,
		entryIDs:   entryIDs,
	}
}

func hasPersistentWindowsACLLease(query windowsACLLeaseQuery) bool {
	journalDir, err := windowsACLJournalDirFn()
	if err != nil || strings.TrimSpace(journalDir) == "" {
		return true
	}
	return hasPersistentWindowsACLLeaseInDir(
		journalDir,
		query.targetNorm,
		query.longNorm,
		query.publicIDs,
		normalizeWindowsSealPath,
	)
}

func hasPersistentWindowsACLLeaseByEntryIDs(entryIDs []string) bool {
	if len(entryIDs) == 0 {
		return false
	}
	journalDir, err := windowsACLJournalDirFn()
	if err != nil || strings.TrimSpace(journalDir) == "" {
		return true
	}
	return hasPersistentWindowsACLLeaseByEntryIDsInDir(journalDir, entryIDs)
}

// HasActiveWindowsACLLease reports whether path, any ancestor of path, any
// descendant of path, or any supplied NTFS file identity currently overlaps a
// tracked in-process Windows sandbox ACL lease, pending journal op, or
// persistent cross-process sandbox-acl-journal entry.
func HasActiveWindowsACLLease(path string, fileIDs ...WindowsFileIdentity) bool {
	query := buildWindowsACLLeaseQuery(path, fileIDs)
	if query.empty() {
		return false
	}
	windowsSealMu.Lock()
	tracked := hasTrackedWindowsACLLeaseQueryLocked(query)
	windowsSealMu.Unlock()
	if tracked {
		return true
	}
	return hasPersistentWindowsACLLease(query)
}

// WithWindowsACLLeaseExclusion serializes fn against concurrent Windows sandbox
// lease acquisition and release operations. It waits for any in-flight per-key
// seal or unlock transition to finish, checks under windowsSealMu whether path
// overlaps any tracked in-process or persistent cross-process lease entry
// (active lease, pending restore, deferred descendant, terminal blocker,
// pending journal op, or persisted sandbox-acl-journal entry), and executes fn
// while holding windowsSealMu only when no overlap exists. Callers must ensure
// fn never re-enters sandbox lease APIs.
func WithWindowsACLLeaseExclusion(path string, fn func() error) (skipped bool, err error) {
	return WithWindowsACLLeaseExclusionWithFileIDs(path, nil, fn)
}

// WithWindowsACLLeaseExclusionWithFileIDs behaves like
// WithWindowsACLLeaseExclusion and additionally matches active in-process
// leases, pending journal ops, and persistent journal entries by the supplied
// NTFS file identities (target and pinned ancestors).
func WithWindowsACLLeaseExclusionWithFileIDs(path string, fileIDs []WindowsFileIdentity, fn func() error) (skipped bool, err error) {
	if fn == nil {
		return WithWindowsACLLeaseExclusionScoped(path, fileIDs, nil)
	}
	return WithWindowsACLLeaseExclusionScoped(path, fileIDs, func(func(WindowsFileIdentity) bool) error {
		return fn()
	})
}

// WithWindowsACLLeaseExclusionScoped behaves like
// WithWindowsACLLeaseExclusionWithFileIDs and passes fn a lock-safe predicate
// for checking individual child NTFS file identities without re-locking
// windowsSealMu.
func WithWindowsACLLeaseExclusionScoped(
	path string,
	fileIDs []WindowsFileIdentity,
	fn func(hasActiveFileID func(WindowsFileIdentity) bool) error,
) (skipped bool, err error) {
	query := buildWindowsACLLeaseQuery(path, fileIDs)
	if query.empty() {
		if fn == nil {
			return false, nil
		}
		return false, fn(func(id WindowsFileIdentity) bool {
			return HasActiveWindowsACLLease("", id)
		})
	}
	for {
		windowsSealMu.Lock()
		var waitCh chan struct{}
		for _, ch := range windowsSealBusy {
			waitCh = ch
			break
		}
		if waitCh != nil {
			windowsSealMu.Unlock()
			<-waitCh
			continue
		}
		if hasTrackedWindowsACLLeaseQueryLocked(query) || hasPersistentWindowsACLLease(query) {
			windowsSealMu.Unlock()
			return true, nil
		}
		if fn == nil {
			windowsSealMu.Unlock()
			return false, nil
		}
		muHeld := true
		hasActiveFileID := func(id WindowsFileIdentity) bool {
			if !id.Valid() {
				return false
			}
			if !muHeld {
				return HasActiveWindowsACLLease("", id)
			}
			entryID := id.JournalEntryID()
			childQuery := windowsACLLeaseQuery{
				fileIDs:   []windowsFileIdentity{toInternalWindowsFileIdentity(id)},
				publicIDs: []WindowsFileIdentity{id},
				entryIDs:  []string{entryID},
			}
			if hasTrackedWindowsACLLeaseQueryLocked(childQuery) {
				return true
			}
			return hasPersistentWindowsACLLeaseByEntryIDs(childQuery.entryIDs)
		}
		defer func() {
			muHeld = false
			windowsSealMu.Unlock()
		}()
		return false, fn(hasActiveFileID)
	}
}

func hasTrackedWindowsACLLeaseLocked(targetNorm, longNorm string) bool {
	return hasTrackedWindowsACLLeaseQueryLocked(windowsACLLeaseQuery{
		targetNorm: targetNorm,
		longNorm:   longNorm,
	})
}

func hasTrackedWindowsACLLeaseQueryLocked(query windowsACLLeaseQuery) bool {
	if query.empty() {
		return false
	}
	overlaps := func(norm string) bool {
		return windowsLeasePathsOverlap(query.targetNorm, norm) || windowsLeasePathsOverlap(query.longNorm, norm)
	}
	matchesFileID := func(id windowsFileIdentity, hasID bool) bool {
		if !hasID || !isValidWindowsFileIdentity(id) {
			return false
		}
		for _, cand := range query.fileIDs {
			if cand == id {
				return true
			}
		}
		return false
	}
	matchesEntryID := func(entryID string) bool {
		if entryID == "" || len(query.entryIDs) == 0 {
			return false
		}
		for _, cand := range query.entryIDs {
			if strings.EqualFold(cand, entryID) {
				return true
			}
		}
		return false
	}

	for key, state := range windowsSealState {
		if matchesFileID(key.fileID, key.hasFileID) || overlaps(key.fallbackPath) {
			return true
		}
		if state == nil {
			continue
		}
		if matchesFileID(state.fileID, state.hasFileID) || matchesEntryID(state.journalEntryID) {
			return true
		}
		if overlaps(state.normPath) || (state.path != "" && overlaps(normalizeWindowsSealPath(state.path))) {
			return true
		}
		for alias := range state.aliases {
			if overlaps(alias) {
				return true
			}
		}
	}
	// Queued journal work can outlive the in-memory lease. Journal entries
	// retain the original case of paths, unlike the normalized state aliases.
	for _, op := range windowsPendingJournalOps {
		if matchesFileID(op.key.fileID, op.key.hasFileID) ||
			matchesFileID(op.fileID, op.hasFileID) ||
			matchesEntryID(op.entryID) {
			return true
		}
		if overlaps(op.key.fallbackPath) || (op.canonicalPath != "" && overlaps(normalizeWindowsSealPath(op.canonicalPath))) {
			return true
		}
		for _, alias := range op.aliases {
			if alias != "" && overlaps(normalizeWindowsSealPath(alias)) {
				return true
			}
		}
	}
	return false
}
