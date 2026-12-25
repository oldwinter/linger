package workspace

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	// DefaultRuntimeHomeBloatTrimAge is the minimum idle duration before
	// disposable in-home bloat (such as Codex tracing log databases and
	// Antigravity per-conversation scratch directories) is trimmed from an
	// unlocked runtime home while preserving all resumable session state.
	DefaultRuntimeHomeBloatTrimAge = time.Hour
	// DefaultRuntimeHomeMaxIdleLogBytes is the size threshold above which an
	// unlocked idle Antigravity home's unbounded acp.log is trimmed once it
	// passes BloatTrimIdleAge.
	DefaultRuntimeHomeMaxIdleLogBytes int64 = 4 << 20

	runtimeHomeDiagnosticsLogFile = "runner-diagnostics.log"
	antigravityACPLogFile         = "acp.log"
	antigravityBrainDirName       = "brain"
	antigravityScratchDirName     = "scratch"
)

// isCodexDisposableLogDBFile reports whether name is a Codex CLI internal
// tracing log SQLite database or sidecar (`logs_<digits>.sqlite`,
// `logs_<digits>.sqlite-wal`, `logs_<digits>.sqlite-shm`, or
// `logs_<digits>.sqlite-journal`). Session and thread-history databases
// (`state_*.sqlite*`, `thread_history_*.sqlite*`) never match.
func isCodexDisposableLogDBFile(name string) bool {
	if !strings.HasPrefix(name, "logs_") {
		return false
	}
	rest := strings.TrimPrefix(name, "logs_")
	var digits string
	for _, suffix := range []string{".sqlite", ".sqlite-wal", ".sqlite-shm", ".sqlite-journal"} {
		if strings.HasSuffix(rest, suffix) {
			digits = strings.TrimSuffix(rest, suffix)
			break
		}
	}
	if len(digits) == 0 {
		return false
	}
	for i := range len(digits) {
		if digits[i] < '0' || digits[i] > '9' {
			return false
		}
	}
	return true
}

func isSingleSegment(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, "/\\")
}

func diagLogTrimAge(opts RuntimeHomePruneOptions) time.Duration {
	if opts.RecentProtectAge > 0 {
		return opts.RecentProtectAge
	}
	return DefaultRuntimeHomeRecentProtectAge
}

func openVerifiedDirRoot(dirPath string) (*os.Root, fs.FileInfo, error) {
	info, err := os.Lstat(dirPath)
	if err != nil {
		return nil, nil, err
	}
	if !info.IsDir() || isSymlinkOrIrregular(info) {
		return nil, nil, errors.New("Runtime home path is not a real directory")
	}
	root, err := os.OpenRoot(dirPath)
	if err != nil {
		return nil, nil, err
	}
	rootInfo, statErr := root.Stat(".")
	if statErr != nil || !os.SameFile(info, rootInfo) {
		_ = root.Close()
		if statErr != nil {
			return nil, nil, statErr
		}
		return nil, nil, errors.New("Runtime home directory changed during open")
	}
	return root, info, nil
}

func openVerifiedSubroot(parent *os.Root, name string) (*os.Root, fs.FileInfo, bool, error) {
	if parent == nil || !isSingleSegment(name) {
		return nil, nil, false, fs.ErrInvalid
	}
	info, err := parent.Lstat(name)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil, false, nil
	}
	if err != nil {
		return nil, nil, false, err
	}
	if !info.IsDir() || isSymlinkOrIrregular(info) {
		return nil, info, false, nil
	}
	sub, err := parent.OpenRoot(name)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil, false, nil
	}
	if err != nil {
		return nil, info, false, err
	}
	subInfo, statErr := sub.Stat(".")
	if statErr != nil || !os.SameFile(info, subInfo) {
		_ = sub.Close()
		if statErr != nil {
			return nil, info, false, statErr
		}
		return nil, info, false, nil
	}
	return sub, info, true, nil
}

func readRootEntryNames(dirRoot *os.Root) ([]string, error) {
	f, err := dirRoot.Open(".")
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	entries, err := f.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return names, nil
}

// measureRootTreeBytes sums regular-file sizes strictly inside dirRoot without
// following symlinks or Windows junctions.
func measureRootTreeBytes(dirRoot *os.Root) int64 {
	names, err := readRootEntryNames(dirRoot)
	if err != nil {
		return 0
	}
	var total int64
	for _, name := range names {
		if !isSingleSegment(name) {
			continue
		}
		info, statErr := dirRoot.Lstat(name)
		if statErr != nil || isSymlinkOrIrregular(info) {
			continue
		}
		if info.IsDir() {
			sub, _, ok, openErr := openVerifiedSubroot(dirRoot, name)
			if openErr == nil && ok && sub != nil {
				total += measureRootTreeBytes(sub)
				_ = sub.Close()
			}
			continue
		}
		if info.Mode().IsRegular() {
			total += info.Size()
		}
	}
	return total
}

// removeSubtreeInRootCounted removes a verified real child directory strictly
// within parentRoot bottom-up without following symlinks or junctions,
// crediting freedBytes only for regular files whose Remove returns nil.
func removeSubtreeInRootCounted(parentRoot *os.Root, name string) (int64, error) {
	childRoot, _, ok, err := openVerifiedSubroot(parentRoot, name)
	if err != nil || !ok || childRoot == nil {
		return 0, err
	}
	names, readErr := readRootEntryNames(childRoot)
	if readErr != nil && runtime.GOOS != "windows" {
		_ = parentRoot.Chmod(name, 0o700)
		names, readErr = readRootEntryNames(childRoot)
	}
	if readErr != nil {
		_ = childRoot.Close()
		if errors.Is(readErr, fs.ErrNotExist) {
			return 0, nil
		}
		return 0, readErr
	}

	var freed int64
	var firstErr error
	for _, childName := range names {
		if !isSingleSegment(childName) {
			continue
		}
		info, statErr := childRoot.Lstat(childName)
		if errors.Is(statErr, fs.ErrNotExist) {
			continue
		}
		if statErr != nil {
			if firstErr == nil {
				firstErr = statErr
			}
			continue
		}
		if info.IsDir() && !isSymlinkOrIrregular(info) {
			subFreed, subErr := removeSubtreeInRootCounted(childRoot, childName)
			freed += subFreed
			if subErr != nil && firstErr == nil {
				firstErr = subErr
			}
			continue
		}
		var size int64
		if info.Mode().IsRegular() && !isSymlinkOrIrregular(info) {
			size = info.Size()
		}
		rmErr := childRoot.Remove(childName)
		if rmErr != nil && !errors.Is(rmErr, fs.ErrNotExist) && runtime.GOOS != "windows" {
			_ = parentRoot.Chmod(name, 0o700)
			if !isSymlinkOrIrregular(info) {
				_ = childRoot.Chmod(childName, 0o600)
			}
			rmErr = childRoot.Remove(childName)
		}
		if rmErr == nil {
			freed += size
		} else if !errors.Is(rmErr, fs.ErrNotExist) && firstErr == nil {
			firstErr = rmErr
		}
	}

	// Close childRoot before removing the directory so Windows RemoveDirectoryW succeeds.
	_ = childRoot.Close()
	if firstErr != nil {
		return freed, firstErr
	}
	if rmErr := parentRoot.Remove(name); rmErr != nil && !errors.Is(rmErr, fs.ErrNotExist) {
		if runtime.GOOS != "windows" {
			_ = parentRoot.Chmod(".", 0o700)
			_ = parentRoot.Chmod(name, 0o700)
			if retryErr := parentRoot.Remove(name); retryErr != nil && !errors.Is(retryErr, fs.ErrNotExist) {
				return freed, retryErr
			}
			return freed, nil
		}
		return freed, rmErr
	}
	return freed, nil
}

func shouldTrimDiagnosticsLog(age time.Duration, opts RuntimeHomePruneOptions) bool {
	return opts.BloatTrimIdleAge > 0 && age >= diagLogTrimAge(opts)
}

func shouldTrimAntigravityACPLog(size int64, age time.Duration, opts RuntimeHomePruneOptions) bool {
	if opts.BloatTrimIdleAge <= 0 || age < opts.BloatTrimIdleAge {
		return false
	}
	if age >= diagLogTrimAge(opts) {
		return true
	}
	return size > DefaultRuntimeHomeMaxIdleLogBytes
}

func shouldInspectIdleHomeForTrim(provider string, age time.Duration, opts RuntimeHomePruneOptions) bool {
	if provider == "dsh" && !opts.DryRun {
		return true
	}
	return opts.BloatTrimIdleAge > 0 && age >= opts.BloatTrimIdleAge
}

// measureIdleRuntimeHomeBloat computes reclaimable regular-file bytes from
// strictly allowlisted disposable bloat inside an idle runtime home without
// mutating the filesystem or acquiring locks.
func measureIdleRuntimeHomeBloat(provider, homePath string, age time.Duration, opts RuntimeHomePruneOptions) int64 {
	if !shouldInspectIdleHomeForTrim(provider, age, opts) {
		return 0
	}
	homeRoot, _, err := openVerifiedDirRoot(homePath)
	if err != nil {
		return 0
	}
	defer func() { _ = homeRoot.Close() }()

	var reclaimable int64
	if shouldTrimDiagnosticsLog(age, opts) {
		if info, statErr := homeRoot.Lstat(runtimeHomeDiagnosticsLogFile); statErr == nil && info.Mode().IsRegular() && !isSymlinkOrIrregular(info) {
			reclaimable += info.Size()
		}
	}

	switch provider {
	case "codex":
		if opts.BloatTrimIdleAge > 0 && age >= opts.BloatTrimIdleAge {
			if names, readErr := readRootEntryNames(homeRoot); readErr == nil {
				for _, name := range names {
					if !isCodexDisposableLogDBFile(name) {
						continue
					}
					if info, statErr := homeRoot.Lstat(name); statErr == nil && info.Mode().IsRegular() && !isSymlinkOrIrregular(info) {
						reclaimable += info.Size()
					}
				}
			}
		}
	case "antigravity":
		if opts.BloatTrimIdleAge > 0 && age >= opts.BloatTrimIdleAge {
			if info, statErr := homeRoot.Lstat(antigravityACPLogFile); statErr == nil && info.Mode().IsRegular() && !isSymlinkOrIrregular(info) {
				if shouldTrimAntigravityACPLog(info.Size(), age, opts) {
					reclaimable += info.Size()
				}
			}
			reclaimable += measureAntigravityBrainScratch(homeRoot)
		}
	case "dsh":
		if dshRoot, _, ok, openErr := openVerifiedSubroot(homeRoot, "dsh"); openErr == nil && ok && dshRoot != nil {
			if info, statErr := dshRoot.Lstat(DSHOverlayPatchFileName); statErr == nil && info.Mode().IsRegular() && !isSymlinkOrIrregular(info) {
				reclaimable += info.Size()
			}
			_ = dshRoot.Close()
		}
	}
	return reclaimable
}

func measureAntigravityBrainScratch(homeRoot *os.Root) int64 {
	geminiRoot, _, ok, err := openVerifiedSubroot(homeRoot, "gemini")
	if err != nil || !ok || geminiRoot == nil {
		return 0
	}
	defer func() { _ = geminiRoot.Close() }()

	appDataRoot, _, ok, err := openVerifiedSubroot(geminiRoot, "antigravity-cli")
	if err != nil || !ok || appDataRoot == nil {
		return 0
	}
	defer func() { _ = appDataRoot.Close() }()

	brainRoot, _, ok, err := openVerifiedSubroot(appDataRoot, antigravityBrainDirName)
	if err != nil || !ok || brainRoot == nil {
		return 0
	}
	defer func() { _ = brainRoot.Close() }()

	convNames, err := readRootEntryNames(brainRoot)
	if err != nil {
		return 0
	}
	var total int64
	for _, convName := range convNames {
		if !isSingleSegment(convName) {
			continue
		}
		convRoot, _, ok, openErr := openVerifiedSubroot(brainRoot, convName)
		if openErr != nil || !ok || convRoot == nil {
			continue
		}
		scratchRoot, _, scratchOK, scratchErr := openVerifiedSubroot(convRoot, antigravityScratchDirName)
		if scratchErr == nil && scratchOK && scratchRoot != nil {
			total += measureRootTreeBytes(scratchRoot)
			_ = scratchRoot.Close()
		}
		_ = convRoot.Close()
	}
	return total
}

type savedMtime struct {
	path    string
	modTime time.Time
}

// trimIdleRuntimeHome removes strictly allowlisted disposable bloat (Codex
// `logs_<N>.sqlite*`, Antigravity `brain/*/scratch/` and oversized/stale
// `acp.log`, stale `runner-diagnostics.log`, and DSH crash-leftover overlay
// patches) from an unlocked idle runtime home while holding both `.runtime_lock`
// and `.resident_lock` and confining all operations inside a pinned `*os.Root`.
// Resumable session state (`sessions/`, `state_*.sqlite*`, `thread_history_*.sqlite*`,
// `conversations/`, `brain/*/.system_generated/`, and artifacts) is never touched,
// and pre-trim directory/lock timestamps are restored so trimming never resets LRU age.
func trimIdleRuntimeHome(provider, homePath string, age time.Duration, origLastUsed time.Time, opts RuntimeHomePruneOptions) (freedBytes int64, active bool, err error) {
	if !shouldInspectIdleHomeForTrim(provider, age, opts) {
		return 0, false, nil
	}
	if measureIdleRuntimeHomeBloat(provider, homePath, age, opts) == 0 && provider != "dsh" {
		return 0, false, nil
	}
	// For dsh, skip lock acquisition when neither overlay patch nor stale diagnostics exist.
	if provider == "dsh" && !hasDSHOverlayPatch(homePath) && measureIdleRuntimeHomeBloat(provider, homePath, age, opts) == 0 {
		return 0, false, nil
	}

	homePath = filepath.Clean(homePath)
	done := make(chan struct{})
	runtimeHomeMu.Lock()
	if _, claimed := runtimeHomeStates[homePath]; claimed {
		runtimeHomeMu.Unlock()
		return 0, true, nil
	}
	if lease := residentRuntimeHomes[homePath]; lease != nil && lease.refs > 0 {
		runtimeHomeMu.Unlock()
		return 0, true, nil
	}
	runtimeHomeStates[homePath] = &runtimeHomeState{evicting: true, done: done}
	runtimeHomeMu.Unlock()
	defer func() {
		runtimeHomeMu.Lock()
		delete(runtimeHomeStates, homePath)
		runtimeHomeMu.Unlock()
		close(done)
	}()

	homeInfoBefore, statErr := os.Lstat(homePath)
	if errors.Is(statErr, fs.ErrNotExist) {
		return 0, false, nil
	}
	if statErr != nil {
		return 0, false, statErr
	}
	if !homeInfoBefore.IsDir() || isSymlinkOrIrregular(homeInfoBefore) {
		return 0, false, errors.New("Runtime home path is not a real directory")
	}
	origHomeModTime := homeInfoBefore.ModTime()
	runtimeLockPath := filepath.Join(homePath, runtimeHomeLockFile)
	residentLockPath := filepath.Join(homePath, runtimeHomeResidentLockFile)
	origRuntimeLockMod, hadRuntimeLock := existingRegularMtime(runtimeLockPath)
	origResidentLockMod, hadResidentLock := existingRegularMtime(residentLockPath)

	lock, lockErr := acquireVerifiedHomeLock(homePath, runtimeHomeLockFile)
	if lockErr != nil {
		if errors.Is(lockErr, os.ErrExist) {
			return 0, true, nil
		}
		if errors.Is(lockErr, fs.ErrNotExist) || errors.Is(lockErr, errStaleRuntimeHomeLock) {
			return 0, false, nil
		}
		return 0, false, lockErr
	}
	defer ReleaseRuntimeHomeLock(lock)

	resLock, resLockErr := acquireVerifiedHomeLock(homePath, runtimeHomeResidentLockFile)
	if resLockErr != nil {
		if errors.Is(resLockErr, os.ErrExist) {
			return 0, true, nil
		}
		if errors.Is(resLockErr, fs.ErrNotExist) || errors.Is(resLockErr, errStaleRuntimeHomeLock) {
			return 0, false, nil
		}
		return 0, false, resLockErr
	}
	defer privatefs.ReleaseLock(resLock)

	var mtimesToRestore []savedMtime
	defer func() {
		for i := len(mtimesToRestore) - 1; i >= 0; i-- {
			_ = os.Chtimes(mtimesToRestore[i].path, mtimesToRestore[i].modTime, mtimesToRestore[i].modTime)
		}
		// Keep newly created lock files and homePath at their pre-trim
		// timestamps so trimming never freshens LRU age.
		restoreLockTime := origHomeModTime
		if !origLastUsed.IsZero() && origLastUsed.Before(restoreLockTime) {
			restoreLockTime = origLastUsed
		}
		if hadRuntimeLock {
			_ = os.Chtimes(runtimeLockPath, origRuntimeLockMod, origRuntimeLockMod)
		} else {
			_ = os.Chtimes(runtimeLockPath, restoreLockTime, restoreLockTime)
		}
		if hadResidentLock {
			_ = os.Chtimes(residentLockPath, origResidentLockMod, origResidentLockMod)
		} else {
			_ = os.Chtimes(residentLockPath, restoreLockTime, restoreLockTime)
		}
		_ = os.Chtimes(homePath, origHomeModTime, origHomeModTime)
	}()

	homeRoot, _, openErr := openVerifiedDirRoot(homePath)
	if openErr != nil {
		if errors.Is(openErr, fs.ErrNotExist) {
			return 0, false, nil
		}
		return 0, false, openErr
	}
	defer func() { _ = homeRoot.Close() }()

	var firstErr error
	removeRegularInRoot := func(dirRoot *os.Root, name string) int64 {
		info, lErr := dirRoot.Lstat(name)
		if lErr != nil || !info.Mode().IsRegular() || isSymlinkOrIrregular(info) {
			return 0
		}
		size := info.Size()
		if rmErr := dirRoot.Remove(name); rmErr != nil {
			if !errors.Is(rmErr, fs.ErrNotExist) && firstErr == nil {
				firstErr = rmErr
			}
			return 0
		}
		return size
	}

	if shouldTrimDiagnosticsLog(age, opts) {
		freedBytes += removeRegularInRoot(homeRoot, runtimeHomeDiagnosticsLogFile)
	}

	switch provider {
	case "codex":
		if opts.BloatTrimIdleAge > 0 && age >= opts.BloatTrimIdleAge {
			if names, readErr := readRootEntryNames(homeRoot); readErr == nil {
				for _, name := range names {
					if !isCodexDisposableLogDBFile(name) {
						continue
					}
					freedBytes += removeRegularInRoot(homeRoot, name)
				}
			} else if firstErr == nil {
				firstErr = readErr
			}
		}
	case "antigravity":
		if opts.BloatTrimIdleAge > 0 && age >= opts.BloatTrimIdleAge {
			if info, lErr := homeRoot.Lstat(antigravityACPLogFile); lErr == nil && info.Mode().IsRegular() && !isSymlinkOrIrregular(info) {
				if shouldTrimAntigravityACPLog(info.Size(), age, opts) {
					freedBytes += removeRegularInRoot(homeRoot, antigravityACPLogFile)
				}
			}
			scratchFreed, restored, scratchErr := trimAntigravityBrainScratch(homeRoot, homePath)
			freedBytes += scratchFreed
			mtimesToRestore = append(mtimesToRestore, restored...)
			if scratchErr != nil && firstErr == nil {
				firstErr = scratchErr
			}
		}
	case "dsh":
		dshRoot, dshInfo, ok, dshErr := openVerifiedSubroot(homeRoot, "dsh")
		if dshErr == nil && ok && dshRoot != nil {
			dshPath := filepath.Join(homePath, "dsh")
			if patchInfo, lErr := dshRoot.Lstat(DSHOverlayPatchFileName); lErr == nil && patchInfo.Mode().IsRegular() && !isSymlinkOrIrregular(patchInfo) {
				mtimesToRestore = append(mtimesToRestore, savedMtime{path: dshPath, modTime: dshInfo.ModTime()})
				freedBytes += removeRegularInRoot(dshRoot, DSHOverlayPatchFileName)
			}
			_ = dshRoot.Close()
		}
	}

	return freedBytes, false, firstErr
}

func hasDSHOverlayPatch(homePath string) bool {
	info, err := os.Lstat(filepath.Join(homePath, "dsh", DSHOverlayPatchFileName))
	return err == nil && info.Mode().IsRegular() && !isSymlinkOrIrregular(info)
}

func existingRegularMtime(path string) (time.Time, bool) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || isSymlinkOrIrregular(info) {
		return time.Time{}, false
	}
	return info.ModTime(), true
}

func trimAntigravityBrainScratch(homeRoot *os.Root, homePath string) (int64, []savedMtime, error) {
	geminiRoot, geminiInfo, ok, err := openVerifiedSubroot(homeRoot, "gemini")
	if err != nil || !ok || geminiRoot == nil {
		return 0, nil, err
	}
	defer func() { _ = geminiRoot.Close() }()

	appDataRoot, appDataInfo, ok, err := openVerifiedSubroot(geminiRoot, "antigravity-cli")
	if err != nil || !ok || appDataRoot == nil {
		return 0, nil, err
	}
	defer func() { _ = appDataRoot.Close() }()

	brainRoot, brainInfo, ok, err := openVerifiedSubroot(appDataRoot, antigravityBrainDirName)
	if err != nil || !ok || brainRoot == nil {
		return 0, nil, err
	}
	defer func() { _ = brainRoot.Close() }()

	convNames, err := readRootEntryNames(brainRoot)
	if err != nil {
		return 0, nil, err
	}

	geminiPath := filepath.Join(homePath, "gemini")
	appDataPath := filepath.Join(geminiPath, "antigravity-cli")
	brainPath := filepath.Join(appDataPath, antigravityBrainDirName)

	var freed int64
	var restored []savedMtime
	var firstErr error
	modifiedBrain := false
	for _, convName := range convNames {
		if !isSingleSegment(convName) {
			continue
		}
		convRoot, convInfo, ok, openErr := openVerifiedSubroot(brainRoot, convName)
		if openErr != nil {
			if firstErr == nil {
				firstErr = openErr
			}
			continue
		}
		if !ok || convRoot == nil {
			continue
		}
		scratchInfo, lErr := convRoot.Lstat(antigravityScratchDirName)
		if lErr == nil && scratchInfo.IsDir() && !isSymlinkOrIrregular(scratchInfo) {
			convPath := filepath.Join(brainPath, convName)
			restored = append(restored, savedMtime{path: convPath, modTime: convInfo.ModTime()})
			modifiedBrain = true
			subFreed, rmErr := removeSubtreeInRootCounted(convRoot, antigravityScratchDirName)
			freed += subFreed
			if rmErr != nil && firstErr == nil {
				firstErr = rmErr
			}
		}
		_ = convRoot.Close()
	}
	if modifiedBrain {
		restored = append(restored,
			savedMtime{path: brainPath, modTime: brainInfo.ModTime()},
			savedMtime{path: appDataPath, modTime: appDataInfo.ModTime()},
			savedMtime{path: geminiPath, modTime: geminiInfo.ModTime()},
		)
	}
	return freed, restored, firstErr
}
