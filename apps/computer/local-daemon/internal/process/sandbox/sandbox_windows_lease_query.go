//go:build windows

package sandbox

import "strings"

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

// HasActiveWindowsACLLease reports whether path, any ancestor of path, or any
// descendant of path currently overlaps a tracked Windows sandbox ACL lease
// entry in this process.
func HasActiveWindowsACLLease(path string) bool {
	targetNorm, longNorm := windowsACLLeaseQueryPaths(path)
	if targetNorm == "" {
		return false
	}
	windowsSealMu.Lock()
	defer windowsSealMu.Unlock()
	return hasTrackedWindowsACLLeaseLocked(targetNorm, longNorm)
}

// WithWindowsACLLeaseExclusion serializes fn against concurrent Windows sandbox
// lease acquisition and release operations. It waits for any in-flight per-key
// seal or unlock transition to finish, checks under windowsSealMu whether path
// overlaps any tracked lease entry (active lease, pending restore, deferred
// descendant, or terminal blocker), and executes fn while holding windowsSealMu
// only when no overlap exists. Callers must ensure fn never re-enters sandbox
// lease APIs.
func WithWindowsACLLeaseExclusion(path string, fn func() error) (skipped bool, err error) {
	targetNorm, longNorm := windowsACLLeaseQueryPaths(path)
	if targetNorm == "" {
		if fn == nil {
			return false, nil
		}
		return false, fn()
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
		if hasTrackedWindowsACLLeaseLocked(targetNorm, longNorm) {
			windowsSealMu.Unlock()
			return true, nil
		}
		if fn == nil {
			windowsSealMu.Unlock()
			return false, nil
		}
		defer windowsSealMu.Unlock()
		return false, fn()
	}
}

func hasTrackedWindowsACLLeaseLocked(targetNorm, longNorm string) bool {
	overlaps := func(norm string) bool {
		return windowsSealPathsOverlap(targetNorm, norm) || windowsSealPathsOverlap(longNorm, norm)
	}
	for _, state := range windowsSealState {
		if state == nil {
			continue
		}
		if overlaps(state.normPath) {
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

func windowsSealPathsOverlap(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	return a == b || isStrictWindowsAncestor(a, b) || isStrictWindowsAncestor(b, a)
}
