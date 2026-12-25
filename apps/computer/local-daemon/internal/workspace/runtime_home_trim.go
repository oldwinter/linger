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

// testHookAfterTrimLockAcquired is an unexported test-only hook invoked while
// trimIdleRuntimeHome holds a home's maintenance locks, enabling deterministic
// interleaved-claim tests without sleep-based timing assumptions. Guarded by
// runtimeHomeMu.
var testHookAfterTrimLockAcquired func(homePath string)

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

func isCodexProtectedStateFile(name string) bool {
	if name == "history.jsonl" {
		return true
	}
	if strings.HasPrefix(name, "state_") || strings.HasPrefix(name, "thread_history_") {
		for _, suffix := range []string{".sqlite", ".sqlite-wal", ".sqlite-shm", ".sqlite-journal"} {
			if strings.HasSuffix(name, suffix) {
				return true
			}
		}
	}
	return false
}

func isSingleSegment(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, "/\\")
}

func diagLogTrimAge(opts RuntimeHomePruneOptions) time.Duration {
	age := opts.RecentProtectAge
	if age <= 0 {
		age = DefaultRuntimeHomeRecentProtectAge
	}
	if opts.BloatTrimIdleAge > age {
		age = opts.BloatTrimIdleAge
	}
	return age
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

type runtimeHomeScan struct {
	dirInfo  fs.FileInfo
	bytes    int64
	lastUsed time.Time
}

// scanRuntimeHome performs one single os.Root-confined walk of homePath,
// computing regular-file bytes and effective last-used time without following
// symlinks or Windows junctions. It samples verified top-level activity markers
// and protected session/state files (including in-place updates inside
// conversations/, brain/, and sessions/) while excluding disposable bloat files
// so bloat writes never mask real idle age.
func scanRuntimeHome(homePath string) (runtimeHomeScan, error) {
	homeRoot, dirInfo, err := openVerifiedDirRoot(homePath)
	if err != nil {
		return runtimeHomeScan{}, err
	}
	defer func() { _ = homeRoot.Close() }()
	scan := scanRuntimeHomeInRoot(homeRoot, dirInfo.ModTime(), false, false)
	scan.dirInfo = dirInfo
	return scan, nil
}

type scanZone uint8

const (
	scanZoneRoot scanZone = iota
	scanZoneProtected
	scanZoneGemini
	scanZoneAppData
	scanZoneBrain
	scanZoneBrainConv
	scanZoneDisposable
	scanZoneOther
)

func scanRuntimeHomeInRoot(homeRoot *os.Root, effectiveRootModTime time.Time, ignoreRuntimeLock, ignoreResidentLock bool) runtimeHomeScan {
	scan := runtimeHomeScan{lastUsed: effectiveRootModTime}
	walkRuntimeHomeInRoot(homeRoot, scanZoneRoot, ignoreRuntimeLock, ignoreResidentLock, &scan)
	return scan
}

func walkRuntimeHomeInRoot(dirRoot *os.Root, zone scanZone, ignoreRuntimeLock, ignoreResidentLock bool, scan *runtimeHomeScan) {
	names, err := readRootEntryNames(dirRoot)
	if err != nil {
		return
	}
	recordUsed := func(t time.Time) {
		if t.After(scan.lastUsed) {
			scan.lastUsed = t
		}
	}
	for _, name := range names {
		if !isSingleSegment(name) {
			continue
		}
		info, statErr := dirRoot.Lstat(name)
		if statErr != nil || isSymlinkOrIrregular(info) {
			continue
		}
		if info.IsDir() {
			nextZone := scanZoneOther
			switch zone {
			case scanZoneRoot:
				switch name {
				case "sessions":
					recordUsed(info.ModTime())
					nextZone = scanZoneProtected
				case "gemini":
					nextZone = scanZoneGemini
				}
			case scanZoneGemini:
				if name == "antigravity-cli" {
					nextZone = scanZoneAppData
				}
			case scanZoneAppData:
				switch name {
				case "conversations":
					recordUsed(info.ModTime())
					nextZone = scanZoneProtected
				case antigravityBrainDirName:
					recordUsed(info.ModTime())
					nextZone = scanZoneBrain
				}
			case scanZoneBrain:
				recordUsed(info.ModTime())
				nextZone = scanZoneBrainConv
			case scanZoneBrainConv:
				if name == antigravityScratchDirName {
					nextZone = scanZoneDisposable
				} else {
					nextZone = scanZoneProtected
				}
			case scanZoneProtected:
				nextZone = scanZoneProtected
			case scanZoneDisposable:
				nextZone = scanZoneDisposable
			}

			sub, _, ok, openErr := openVerifiedSubroot(dirRoot, name)
			if openErr == nil && ok && sub != nil {
				walkRuntimeHomeInRoot(sub, nextZone, ignoreRuntimeLock, ignoreResidentLock, scan)
				_ = sub.Close()
			}
			continue
		}
		if !info.Mode().IsRegular() {
			continue
		}
		scan.bytes += info.Size()
		switch zone {
		case scanZoneRoot:
			switch {
			case name == runtimeHomeLockFile:
				if !ignoreRuntimeLock {
					recordUsed(info.ModTime())
				}
			case name == runtimeHomeResidentLockFile:
				if !ignoreResidentLock {
					recordUsed(info.ModTime())
				}
			case name == runtimeHomeDiagnosticsLogFile || name == antigravityACPLogFile:
				recordUsed(info.ModTime())
			case isCodexProtectedStateFile(name):
				recordUsed(info.ModTime())
			}
		case scanZoneAppData:
			switch name {
			case antigravityOAuthTokenFile,
				antigravityUnifiedOAuthTokenFile,
				antigravityUnifiedOAuthSessionFile,
				antigravityAuthSourceFile:
				recordUsed(info.ModTime())
			}
		case scanZoneProtected, scanZoneBrainConv:
			recordUsed(info.ModTime())
		}
	}
}

// measureRootTreeBytes sums confirmed regular-file sizes strictly inside
// dirRoot without following symlinks or Windows junctions, and reports whether
// any removable content or unreadable subdirectory exists (so unsearchable 0444
// disposable subtrees are never skipped via a zero-byte fast path).
func measureRootTreeBytes(dirRoot *os.Root) (int64, bool) {
	names, err := readRootEntryNames(dirRoot)
	if err != nil {
		return 0, !errors.Is(err, fs.ErrNotExist)
	}
	var total int64
	hasWork := false
	for _, name := range names {
		if !isSingleSegment(name) {
			continue
		}
		info, statErr := dirRoot.Lstat(name)
		if errors.Is(statErr, fs.ErrNotExist) {
			continue
		}
		if statErr != nil {
			hasWork = true
			continue
		}
		hasWork = true
		if isSymlinkOrIrregular(info) {
			continue
		}
		if info.IsDir() {
			sub, _, ok, openErr := openVerifiedSubroot(dirRoot, name)
			if openErr != nil {
				hasWork = true
				continue
			}
			if ok && sub != nil {
				subBytes, subWork := measureRootTreeBytes(sub)
				total += subBytes
				if subWork {
					hasWork = true
				}
				_ = sub.Close()
			}
			continue
		}
		if info.Mode().IsRegular() {
			total += info.Size()
		}
	}
	return total, hasWork
}

// removeSubtreeInRootCounted removes a verified real disposable child directory
// strictly within parentRoot bottom-up without following symlinks or junctions,
// crediting freedBytes only for regular files whose Remove returns nil.
//
// On Unix, file leaves are NEVER chmodded (preventing permission corruption of
// hard-linked files outside the runtime home); only verified disposable
// directories inside the subtree are chmodded when needed. When
// parentIsRetained is true and parentRoot itself is read-only on Unix, its
// exact mode is temporarily widened via a pinned fd (fchmod) and restored in a
// defer on every exit path.
func removeSubtreeInRootCounted(parentRoot *os.Root, name string, parentIsRetained bool) (int64, error) {
	childRoot, _, ok, err := openVerifiedSubroot(parentRoot, name)
	if err != nil && runtime.GOOS != "windows" && errors.Is(err, fs.ErrPermission) {
		// Unsearchable (e.g. 0444) disposable directory: widen only this
		// verified non-symlink disposable directory and retry opening it.
		if lInfo, lErr := parentRoot.Lstat(name); lErr == nil && lInfo.IsDir() && !isSymlinkOrIrregular(lInfo) {
			_ = parentRoot.Chmod(name, 0o700)
			childRoot, _, ok, err = openVerifiedSubroot(parentRoot, name)
		}
	}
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
			subFreed, subErr := removeSubtreeInRootCounted(childRoot, childName, false)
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
			// On Unix, unlinking a file leaf only requires write+search on its
			// containing disposable directory; never chmod the file leaf itself.
			_ = parentRoot.Chmod(name, 0o700)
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
			if parentIsRetained {
				retryErr := removeChildWithRestoredParentMode(parentRoot, name)
				if retryErr != nil && !errors.Is(retryErr, fs.ErrNotExist) {
					return freed, retryErr
				}
				return freed, nil
			}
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

func removeChildWithRestoredParentMode(parentRoot *os.Root, name string) error {
	parentFile, err := parentRoot.Open(".")
	if err != nil {
		return err
	}
	origInfo, statErr := parentFile.Stat()
	if statErr != nil {
		_ = parentFile.Close()
		return statErr
	}
	origMode := origInfo.Mode().Perm()
	defer func() {
		_ = parentFile.Chmod(origMode)
		_ = parentFile.Close()
	}()
	if err := parentFile.Chmod(origMode | 0o700); err != nil {
		return err
	}
	_ = parentRoot.Chmod(name, 0o700)
	return parentRoot.Remove(name)
}

type idleTrimPlan struct {
	trimDiagnostics bool
	trimCodexLogs   bool
	trimAntigravity bool
	trimDSHPatch    bool
}

func (p idleTrimPlan) any() bool {
	return p.trimDiagnostics || p.trimCodexLogs || p.trimAntigravity || p.trimDSHPatch
}

// buildIdleTrimPlan computes identical trim eligibility for both DryRun and
// live sweeps so preview and execution never diverge. Diagnostics always honor
// BloatTrimIdleAge (including on DSH), while DSH crash-leftover overlay patch
// cleanup stays eligible for idle unlocked DSH homes.
func buildIdleTrimPlan(provider string, age time.Duration, opts RuntimeHomePruneOptions) idleTrimPlan {
	plan := idleTrimPlan{
		trimDiagnostics: opts.BloatTrimIdleAge > 0 && age >= diagLogTrimAge(opts),
		trimDSHPatch:    provider == "dsh",
	}
	if opts.BloatTrimIdleAge > 0 && age >= opts.BloatTrimIdleAge {
		switch provider {
		case "codex":
			plan.trimCodexLogs = true
		case "antigravity":
			plan.trimAntigravity = true
		}
	}
	return plan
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

// measureIdleRuntimeHomeBloat computes confirmed reclaimable regular-file bytes
// from strictly allowlisted disposable bloat inside an idle runtime home
// without mutating the filesystem or acquiring locks, and reports whether any
// trim work exists (including zero-byte patches or unreadable 0444 scratch dirs).
func measureIdleRuntimeHomeBloat(provider, homePath string, age time.Duration, opts RuntimeHomePruneOptions) (int64, bool) {
	plan := buildIdleTrimPlan(provider, age, opts)
	if !plan.any() {
		return 0, false
	}
	homeRoot, _, err := openVerifiedDirRoot(homePath)
	if err != nil {
		return 0, false
	}
	defer func() { _ = homeRoot.Close() }()
	return measureIdleRuntimeHomeBloatInRoot(homeRoot, plan, age, opts)
}

func measureIdleRuntimeHomeBloatInRoot(homeRoot *os.Root, plan idleTrimPlan, age time.Duration, opts RuntimeHomePruneOptions) (int64, bool) {
	var reclaimable int64
	hasWork := false

	if plan.trimDiagnostics {
		if info, statErr := homeRoot.Lstat(runtimeHomeDiagnosticsLogFile); statErr == nil && info.Mode().IsRegular() && !isSymlinkOrIrregular(info) {
			reclaimable += info.Size()
			hasWork = true
		}
	}
	if plan.trimCodexLogs {
		if names, readErr := readRootEntryNames(homeRoot); readErr == nil {
			for _, name := range names {
				if !isCodexDisposableLogDBFile(name) {
					continue
				}
				if info, statErr := homeRoot.Lstat(name); statErr == nil && info.Mode().IsRegular() && !isSymlinkOrIrregular(info) {
					reclaimable += info.Size()
					hasWork = true
				}
			}
		}
	}
	if plan.trimAntigravity {
		if info, statErr := homeRoot.Lstat(antigravityACPLogFile); statErr == nil && info.Mode().IsRegular() && !isSymlinkOrIrregular(info) {
			if shouldTrimAntigravityACPLog(info.Size(), age, opts) {
				reclaimable += info.Size()
				hasWork = true
			}
		}
		scratchBytes, scratchWork := measureAntigravityBrainScratch(homeRoot)
		reclaimable += scratchBytes
		if scratchWork {
			hasWork = true
		}
	}
	if plan.trimDSHPatch {
		if dshRoot, _, ok, openErr := openVerifiedSubroot(homeRoot, "dsh"); openErr == nil && ok && dshRoot != nil {
			if info, statErr := dshRoot.Lstat(DSHOverlayPatchFileName); statErr == nil && info.Mode().IsRegular() && !isSymlinkOrIrregular(info) {
				reclaimable += info.Size()
				hasWork = true
			}
			_ = dshRoot.Close()
		}
	}
	return reclaimable, hasWork
}

func measureAntigravityBrainScratch(homeRoot *os.Root) (int64, bool) {
	geminiRoot, _, ok, err := openVerifiedSubroot(homeRoot, "gemini")
	if err != nil || !ok || geminiRoot == nil {
		return 0, false
	}
	defer func() { _ = geminiRoot.Close() }()

	appDataRoot, _, ok, err := openVerifiedSubroot(geminiRoot, "antigravity-cli")
	if err != nil || !ok || appDataRoot == nil {
		return 0, false
	}
	defer func() { _ = appDataRoot.Close() }()

	brainRoot, _, ok, err := openVerifiedSubroot(appDataRoot, antigravityBrainDirName)
	if err != nil || !ok || brainRoot == nil {
		return 0, false
	}
	defer func() { _ = brainRoot.Close() }()

	convNames, err := readRootEntryNames(brainRoot)
	if err != nil {
		return 0, false
	}
	var total int64
	hasWork := false
	for _, convName := range convNames {
		if !isSingleSegment(convName) {
			continue
		}
		convRoot, _, ok, openErr := openVerifiedSubroot(brainRoot, convName)
		if openErr != nil || !ok || convRoot == nil {
			continue
		}
		scratchInfo, lErr := convRoot.Lstat(antigravityScratchDirName)
		if lErr == nil && scratchInfo.IsDir() && !isSymlinkOrIrregular(scratchInfo) {
			scratchRoot, _, scratchOK, scratchErr := openVerifiedSubroot(convRoot, antigravityScratchDirName)
			if scratchErr != nil {
				// Unsearchable disposable scratch dir (e.g. 0444): flag work so
				// live trim repairs permissions and cleans it instead of skipping.
				hasWork = true
			} else if scratchOK && scratchRoot != nil {
				subBytes, subWork := measureRootTreeBytes(scratchRoot)
				total += subBytes
				if subWork {
					hasWork = true
				}
				_ = scratchRoot.Close()
			}
		}
		_ = convRoot.Close()
	}
	return total, hasWork
}

type maintenanceLockHandle struct {
	file    *os.File
	name    string
	created bool
}

type maintenanceHomeLocks struct {
	homePath           string
	homeRoot           *os.Root
	origHomeInfo       fs.FileInfo
	origHomeModTime    time.Time
	runtimeLock        maintenanceLockHandle
	residentLock       maintenanceLockHandle
	homeDirModified    bool
	deletedMarkerMtime time.Time
	released           bool
}

// acquireHomeLockTracked acquires lockName inside homeRoot without clobbering
// pre-existing lock mtimes. When lockName does not exist, it captures the home
// directory's mtime immediately before exclusive creation (O_EXCL / CREATE_NEW)
// so callers know whether the lock file was created by maintenance and can
// cleanly remove it and restore homePath's mtime on release or partial failure.
func acquireHomeLockTracked(homeRoot *os.Root, homePath, lockName string) (handle maintenanceLockHandle, homeModBeforeCreate time.Time, active bool, err error) {
	for range 4 {
		info, lErr := homeRoot.Lstat(lockName)
		if lErr == nil {
			if !info.Mode().IsRegular() || isSymlinkOrIrregular(info) {
				return maintenanceLockHandle{}, time.Time{}, false, errStaleRuntimeHomeLock
			}
			f, openErr := homeRoot.OpenFile(lockName, os.O_RDWR, 0)
			if errors.Is(openErr, fs.ErrNotExist) {
				continue
			}
			if openErr != nil {
				return maintenanceLockHandle{}, time.Time{}, false, openErr
			}
			if checkErr := privatefs.CheckFile(f, "file", false); checkErr != nil {
				_ = f.Close()
				return maintenanceLockHandle{}, time.Time{}, false, errStaleRuntimeHomeLock
			}
			acquired, lockErr := privatefs.TryLock(f)
			if lockErr != nil {
				_ = f.Close()
				return maintenanceLockHandle{}, time.Time{}, false, lockErr
			}
			if !acquired {
				_ = f.Close()
				return maintenanceLockHandle{}, time.Time{}, true, nil
			}
			fdInfo, fdErr := f.Stat()
			afterInfo, afterErr := homeRoot.Lstat(lockName)
			if fdErr != nil || afterErr != nil || !afterInfo.Mode().IsRegular() || !os.SameFile(fdInfo, afterInfo) {
				privatefs.ReleaseLock(f)
				if errors.Is(afterErr, fs.ErrNotExist) {
					continue
				}
				return maintenanceLockHandle{}, time.Time{}, false, errStaleRuntimeHomeLock
			}
			return maintenanceLockHandle{file: f, name: lockName, created: false}, time.Time{}, false, nil
		}
		if !errors.Is(lErr, fs.ErrNotExist) {
			return maintenanceLockHandle{}, time.Time{}, false, lErr
		}

		// Capture home directory mtime immediately before exclusive create so
		// our own lock creation can be distinguished from concurrent claims.
		beforeDir, statErr := homeRoot.Stat(".")
		if statErr != nil {
			return maintenanceLockHandle{}, time.Time{}, false, statErr
		}
		lockPath := filepath.Join(homePath, lockName)
		f, openErr := privatefs.OpenLock(lockPath, true)
		if errors.Is(openErr, os.ErrExist) {
			continue
		}
		if openErr != nil {
			return maintenanceLockHandle{}, time.Time{}, false, openErr
		}
		acquired, lockErr := privatefs.TryLock(f)
		if lockErr != nil {
			privatefs.ReleaseLock(f)
			return maintenanceLockHandle{}, time.Time{}, false, lockErr
		}
		if !acquired {
			privatefs.ReleaseLock(f)
			return maintenanceLockHandle{}, time.Time{}, true, nil
		}
		fdInfo, fdErr := f.Stat()
		afterInfo, afterErr := homeRoot.Lstat(lockName)
		if fdErr != nil || afterErr != nil || !afterInfo.Mode().IsRegular() || !os.SameFile(fdInfo, afterInfo) {
			privatefs.ReleaseLock(f)
			if errors.Is(afterErr, fs.ErrNotExist) {
				return maintenanceLockHandle{}, time.Time{}, false, fs.ErrNotExist
			}
			return maintenanceLockHandle{}, time.Time{}, false, errStaleRuntimeHomeLock
		}
		return maintenanceLockHandle{file: f, name: lockName, created: true}, beforeDir.ModTime(), false, nil
	}
	return maintenanceLockHandle{}, time.Time{}, false, errStaleRuntimeHomeLock
}

// acquireMaintenanceHomeLocks opens homePath as a pinned *os.Root and acquires
// both `.runtime_lock` and `.resident_lock`. If acquiring `.resident_lock`
// fails (e.g. a parked resident holds it), any `.runtime_lock` created in step
// 1 is immediately removed and homePath's mtime is restored before returning so
// a failed probe leaves zero filesystem or timestamp side effects.
func acquireMaintenanceHomeLocks(homePath string) (*maintenanceHomeLocks, bool, error) {
	homeRoot, origHomeInfo, openErr := openVerifiedDirRoot(homePath)
	if openErr != nil {
		if errors.Is(openErr, fs.ErrNotExist) {
			return nil, false, nil
		}
		return nil, false, openErr
	}
	locks := &maintenanceHomeLocks{
		homePath:        homePath,
		homeRoot:        homeRoot,
		origHomeInfo:    origHomeInfo,
		origHomeModTime: origHomeInfo.ModTime(),
	}

	rtHandle, rtBeforeMod, rtActive, rtErr := acquireHomeLockTracked(homeRoot, homePath, runtimeHomeLockFile)
	if rtActive {
		_ = homeRoot.Close()
		return nil, true, nil
	}
	if rtErr != nil {
		_ = homeRoot.Close()
		if errors.Is(rtErr, fs.ErrNotExist) || errors.Is(rtErr, errStaleRuntimeHomeLock) {
			return nil, false, nil
		}
		return nil, false, rtErr
	}
	locks.runtimeLock = rtHandle
	if rtHandle.created {
		locks.origHomeModTime = rtBeforeMod
	}

	resHandle, resBeforeMod, resActive, resErr := acquireHomeLockTracked(homeRoot, homePath, runtimeHomeResidentLockFile)
	if resActive || resErr != nil {
		// Roll back step 1 cleanly so a busy resident never sees a stray
		// .runtime_lock or bumped homePath mtime.
		locks.release()
		if resActive {
			return nil, true, nil
		}
		if errors.Is(resErr, fs.ErrNotExist) || errors.Is(resErr, errStaleRuntimeHomeLock) {
			return nil, false, nil
		}
		return nil, false, resErr
	}
	locks.residentLock = resHandle
	if resHandle.created && !rtHandle.created {
		locks.origHomeModTime = resBeforeMod
	}
	return locks, false, nil
}

func (l *maintenanceHomeLocks) recordDeletedActivityMarker(mtime time.Time) {
	if mtime.After(l.deletedMarkerMtime) {
		l.deletedMarkerMtime = mtime
	}
}

// release unlinks any lock files exclusively created by maintenance, restores
// homePath's mtime ONLY when homePath itself was modified (or when preserving a
// deleted activity marker's timestamp) without clobbering concurrent newer
// activity, and releases all handles.
func (l *maintenanceHomeLocks) release() {
	if l == nil || l.released {
		return
	}
	l.released = true

	shouldRestoreHomeMtime := l.homeDirModified || l.runtimeLock.created || l.residentLock.created || !l.deletedMarkerMtime.IsZero()
	restoreTime := l.origHomeModTime
	if l.deletedMarkerMtime.After(restoreTime) {
		restoreTime = l.deletedMarkerMtime
	}

	if runtime.GOOS != "windows" {
		if l.residentLock.created && l.residentLock.file != nil {
			_ = l.homeRoot.Remove(l.residentLock.name)
		}
		if l.runtimeLock.created && l.runtimeLock.file != nil {
			_ = l.homeRoot.Remove(l.runtimeLock.name)
		}
		if shouldRestoreHomeMtime {
			// Still holding both OS locks and homeRoot on Unix: verify identity
			// via pinned root before restoring mtime.
			if curInfo, statErr := l.homeRoot.Stat("."); statErr == nil && os.SameFile(l.origHomeInfo, curInfo) {
				_ = l.homeRoot.Chtimes(".", restoreTime, restoreTime)
			}
		}
		if l.homeRoot != nil {
			_ = l.homeRoot.Close()
		}
		if l.residentLock.file != nil {
			privatefs.ReleaseLock(l.residentLock.file)
		}
		if l.runtimeLock.file != nil {
			ReleaseRuntimeHomeLock(l.runtimeLock.file)
		}
		return
	}

	// Windows: mark created locks delete-pending while holding handles with
	// FILE_SHARE_DELETE, close handles so NTFS finishes unlinking them, then
	// restore homePath mtime via pinned homeRoot.
	if l.residentLock.created && l.residentLock.file != nil {
		_ = l.homeRoot.Remove(l.residentLock.name)
	}
	if l.runtimeLock.created && l.runtimeLock.file != nil {
		_ = l.homeRoot.Remove(l.runtimeLock.name)
	}
	if l.residentLock.file != nil {
		privatefs.ReleaseLock(l.residentLock.file)
	}
	if l.runtimeLock.file != nil {
		ReleaseRuntimeHomeLock(l.runtimeLock.file)
	}
	if shouldRestoreHomeMtime && l.homeRoot != nil {
		if curInfo, statErr := l.homeRoot.Stat("."); statErr == nil && os.SameFile(l.origHomeInfo, curInfo) {
			_ = l.homeRoot.Chtimes(".", restoreTime, restoreTime)
		}
	}
	if l.homeRoot != nil {
		_ = l.homeRoot.Close()
	}
}

type trimHomeResult struct {
	freedBytes int64
	active     bool
	refreshed  bool
	removed    bool
	freshUsed  time.Time
	freshBytes int64
}

// trimIdleRuntimeHome removes strictly allowlisted disposable bloat (Codex
// `logs_<N>.sqlite*`, Antigravity `brain/*/scratch/` and oversized/stale
// `acp.log`, stale `runner-diagnostics.log`, and DSH crash-leftover overlay
// patches) from an unlocked idle runtime home while holding both `.runtime_lock`
// and `.resident_lock` inside a pinned `*os.Root`. Under lock it re-verifies
// directory identity (`os.SameFile`) and effective activity time so interleaved
// claims are never trimmed or misclassified, preserves deleted activity-marker
// timestamps on the home directory, and never touches untouched ancestor dirs.
func trimIdleRuntimeHome(
	provider, homePath string,
	sampledDirInfo fs.FileInfo,
	sampledLastUsed time.Time,
	now time.Time,
	opts RuntimeHomePruneOptions,
) (trimHomeResult, error) {
	initialAge := now.Sub(sampledLastUsed)
	if _, hasWork := measureIdleRuntimeHomeBloat(provider, homePath, initialAge, opts); !hasWork {
		return trimHomeResult{}, nil
	}

	homePath = filepath.Clean(homePath)
	done := make(chan struct{})
	runtimeHomeMu.Lock()
	if _, claimed := runtimeHomeStates[homePath]; claimed {
		runtimeHomeMu.Unlock()
		return trimHomeResult{active: true}, nil
	}
	if lease := residentRuntimeHomes[homePath]; lease != nil && lease.refs > 0 {
		runtimeHomeMu.Unlock()
		return trimHomeResult{active: true}, nil
	}
	runtimeHomeStates[homePath] = &runtimeHomeState{evicting: true, done: done}
	hook := testHookAfterTrimLockAcquired
	runtimeHomeMu.Unlock()
	defer func() {
		runtimeHomeMu.Lock()
		delete(runtimeHomeStates, homePath)
		runtimeHomeMu.Unlock()
		close(done)
	}()

	locks, activeNow, lockErr := acquireMaintenanceHomeLocks(homePath)
	if activeNow {
		return trimHomeResult{active: true}, nil
	}
	if lockErr != nil || locks == nil {
		return trimHomeResult{}, lockErr
	}
	defer locks.release()

	if hook != nil {
		hook(homePath)
	}

	// Re-verify directory identity under lock before touching any file.
	if sampledDirInfo != nil && !os.SameFile(sampledDirInfo, locks.origHomeInfo) {
		return trimHomeResult{removed: true, refreshed: true}, nil
	}

	// Re-scan freshness under lock, excluding only lock files created by this
	// maintenance acquisition itself.
	freshScan := scanRuntimeHomeInRoot(
		locks.homeRoot,
		locks.origHomeModTime,
		locks.runtimeLock.created,
		locks.residentLock.created,
	)
	if freshScan.lastUsed.After(sampledLastUsed) {
		return trimHomeResult{
			refreshed:  true,
			freshUsed:  freshScan.lastUsed,
			freshBytes: freshScan.bytes,
		}, nil
	}

	freshAge := now.Sub(freshScan.lastUsed)
	plan := buildIdleTrimPlan(provider, freshAge, opts)
	if !plan.any() {
		return trimHomeResult{}, nil
	}

	var freedBytes int64
	var firstErr error
	removeRootRegular := func(name string, isActivityMarker bool) int64 {
		info, lErr := locks.homeRoot.Lstat(name)
		if lErr != nil || !info.Mode().IsRegular() || isSymlinkOrIrregular(info) {
			return 0
		}
		size := info.Size()
		mtime := info.ModTime()
		if rmErr := locks.homeRoot.Remove(name); rmErr != nil {
			if !errors.Is(rmErr, fs.ErrNotExist) && firstErr == nil {
				firstErr = rmErr
			}
			return 0
		}
		locks.homeDirModified = true
		if isActivityMarker {
			locks.recordDeletedActivityMarker(mtime)
		}
		return size
	}

	if plan.trimDiagnostics {
		freedBytes += removeRootRegular(runtimeHomeDiagnosticsLogFile, true)
	}
	if plan.trimCodexLogs {
		if names, readErr := readRootEntryNames(locks.homeRoot); readErr == nil {
			for _, name := range names {
				if !isCodexDisposableLogDBFile(name) {
					continue
				}
				freedBytes += removeRootRegular(name, false)
			}
		} else if firstErr == nil {
			firstErr = readErr
		}
	}
	if plan.trimAntigravity {
		if info, lErr := locks.homeRoot.Lstat(antigravityACPLogFile); lErr == nil && info.Mode().IsRegular() && !isSymlinkOrIrregular(info) {
			if shouldTrimAntigravityACPLog(info.Size(), freshAge, opts) {
				freedBytes += removeRootRegular(antigravityACPLogFile, true)
			}
		}
		scratchFreed, scratchErr := trimAntigravityBrainScratch(locks.homeRoot)
		freedBytes += scratchFreed
		if scratchErr != nil && firstErr == nil {
			firstErr = scratchErr
		}
	}
	if plan.trimDSHPatch {
		dshRoot, dshInfo, ok, dshErr := openVerifiedSubroot(locks.homeRoot, "dsh")
		if dshErr == nil && ok && dshRoot != nil {
			if patchInfo, lErr := dshRoot.Lstat(DSHOverlayPatchFileName); lErr == nil && patchInfo.Mode().IsRegular() && !isSymlinkOrIrregular(patchInfo) {
				size := patchInfo.Size()
				if rmErr := dshRoot.Remove(DSHOverlayPatchFileName); rmErr == nil {
					freedBytes += size
					_ = locks.homeRoot.Chtimes("dsh", dshInfo.ModTime(), dshInfo.ModTime())
				} else if !errors.Is(rmErr, fs.ErrNotExist) && firstErr == nil {
					firstErr = rmErr
				}
			}
			_ = dshRoot.Close()
		}
	}

	return trimHomeResult{
		freedBytes: freedBytes,
		freshUsed:  freshScan.lastUsed,
		freshBytes: max(int64(0), freshScan.bytes-freedBytes),
	}, firstErr
}

// trimAntigravityBrainScratch removes verified real `brain/<conv-id>/scratch`
// directories via pinned *os.Root handles and restores mtime strictly on each
// modified `brain/<conv-id>` directory (never touching untouched ancestors such
// as `gemini`, `antigravity-cli`, or `brain`).
func trimAntigravityBrainScratch(homeRoot *os.Root) (int64, error) {
	geminiRoot, _, ok, err := openVerifiedSubroot(homeRoot, "gemini")
	if err != nil || !ok || geminiRoot == nil {
		return 0, err
	}
	defer func() { _ = geminiRoot.Close() }()

	appDataRoot, _, ok, err := openVerifiedSubroot(geminiRoot, "antigravity-cli")
	if err != nil || !ok || appDataRoot == nil {
		return 0, err
	}
	defer func() { _ = appDataRoot.Close() }()

	brainRoot, _, ok, err := openVerifiedSubroot(appDataRoot, antigravityBrainDirName)
	if err != nil || !ok || brainRoot == nil {
		return 0, err
	}
	defer func() { _ = brainRoot.Close() }()

	convNames, err := readRootEntryNames(brainRoot)
	if err != nil {
		return 0, err
	}

	var freed int64
	var firstErr error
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
			subFreed, rmErr := removeSubtreeInRootCounted(convRoot, antigravityScratchDirName, true)
			freed += subFreed
			if rmErr != nil && firstErr == nil {
				firstErr = rmErr
			}
			// Restore mtime ONLY on the directly modified conversation dir via
			// the pinned brainRoot while still holding the home's locks.
			if afterInfo, sErr := convRoot.Stat("."); sErr == nil && os.SameFile(convInfo, afterInfo) {
				_ = brainRoot.Chtimes(convName, convInfo.ModTime(), convInfo.ModTime())
			}
		}
		_ = convRoot.Close()
	}
	return freed, firstErr
}
