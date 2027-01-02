package winupdate

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const (
	// OldLauncherPrefix prefixes transient displaced previous thin-launcher
	// binaries during versioned-to-versioned upgrades or repeat setups. Entries
	// under this prefix are NEVER eligible as flat rollback launch fallbacks
	// (preventing thin-launcher self-relaunch loops) and are swept by post-boot GC.
	OldLauncherPrefix = ".LingerX-old-launcher-"

	// LauncherDepthEnvKey bounds recursive fallback launches inside
	// linger-win-launcher so a displaced launcher copy can never self-loop.
	LauncherDepthEnvKey = "LINGERX_WIN_LAUNCHER_DEPTH"

	// RetainedArchiveName is the canonical filename Desktop places beside the
	// extracted staged app directory inside .LingerX-update-<version>\archive.zip.
	RetainedArchiveName = "archive.zip"
)

var (
	// CliShimRelParts is the relative path of the console-subsystem CLI shim
	// bundled inside every versioned Windows payload and synced to bin\linger-cli.exe.
	CliShimRelParts = []string{"resources", "launcher", "linger-cli.exe"}

	// CliDaemonRelParts is the relative path of the bundled computer daemon
	// invoked by the CLI shim for `linger` / `lingerx`.
	CliDaemonRelParts = []string{"resources", "computer", "linger-computer-daemon.exe"}
)

// IsCanonicalRetainedArchivePath reports whether archivePath is the exact
// canonical retained ZIP file `<wrapperDir>\archive.zip` (case-insensitive)
// and not any other file inside wrapperDir.
func IsCanonicalRetainedArchivePath(wrapperDir, archivePath string) bool {
	if strings.TrimSpace(wrapperDir) == "" || strings.TrimSpace(archivePath) == "" {
		return false
	}
	expected := filepath.Clean(filepath.Join(wrapperDir, RetainedArchiveName))
	return strings.EqualFold(filepath.Clean(archivePath), expected)
}

// FindDisplacedLegacyFlatExeSafe returns the newest valid displaced flat
// LingerX.exe backup (`.LingerX-legacy-exe-*` or `.Linger-legacy-exe-*`) inside
// installDir while strictly excluding:
//   - `.LingerX-old-launcher-*` transient thin-launcher backups,
//   - the currently executing launcher path itself, and
//   - any file whose SHA-256 equals the currently executing thin launcher or
//     any bundled `app-*\resources\launcher\LingerX.exe` binary.
func FindDisplacedLegacyFlatExeSafe(
	installDir string,
	executingLauncher string,
	isRegular func(string) bool,
) string {
	if isRegular == nil {
		isRegular = func(p string) bool {
			info, err := os.Lstat(p)
			return err == nil && info.Mode().IsRegular() && info.Mode()&os.ModeSymlink == 0
		}
	}
	entries, err := os.ReadDir(installDir)
	if err != nil {
		return ""
	}
	cleanExec := ""
	if strings.TrimSpace(executingLauncher) != "" {
		cleanExec = filepath.Clean(executingLauncher)
	}
	excludedHashes := make(map[string]struct{})
	if cleanExec != "" && isRegular(cleanExec) {
		if h, hashErr := FileSHA256Hex(cleanExec); hashErr == nil {
			excludedHashes[strings.ToLower(h)] = struct{}{}
		}
	}
	for _, entry := range entries {
		if _, ok := ExtractVersionFromAppDir(entry.Name()); !ok {
			continue
		}
		bundledLauncher := filepath.Join(append([]string{installDir, entry.Name()}, LauncherRelParts...)...)
		if isRegular(bundledLauncher) {
			if h, hashErr := FileSHA256Hex(bundledLauncher); hashErr == nil {
				excludedHashes[strings.ToLower(h)] = struct{}{}
			}
		}
	}

	var matches []string
	for _, entry := range entries {
		name := entry.Name()
		lower := strings.ToLower(name)
		if !strings.HasPrefix(lower, strings.ToLower(LegacyExePrefix)) &&
			!strings.HasPrefix(lower, ".linger-legacy-exe-") {
			continue
		}
		full := filepath.Join(installDir, name)
		if cleanExec != "" && strings.EqualFold(filepath.Clean(full), cleanExec) {
			continue
		}
		if !isRegular(full) {
			continue
		}
		if len(excludedHashes) > 0 {
			if h, hashErr := FileSHA256Hex(full); hashErr == nil {
				if _, isThinLauncher := excludedHashes[strings.ToLower(h)]; isThinLauncher {
					continue
				}
			}
		}
		matches = append(matches, full)
	}
	if len(matches) == 0 {
		return ""
	}
	sort.Slice(matches, func(i, j int) bool {
		return strings.ToLower(filepath.Base(matches[i])) > strings.ToLower(filepath.Base(matches[j]))
	})
	return matches[0]
}

// ResolveCliDaemonCandidates resolves candidate `linger-computer-daemon.exe`
// executables under installDir in deterministic priority order matching the
// GUI thin launcher (`ResolveVersionDirCandidates`):
//
//   - When `current.json` is absent (`os.ErrNotExist`), a valid legacy flat
//     `<installDir>\resources\computer\linger-computer-daemon.exe` takes
//     precedence (preserving flat installs and rolled-back first-hop upgrades),
//     followed by validated SemVer `app-*` directories in descending SemVer order.
//   - When `current.json` exists, its validated target comes first (parsed with
//     standard JSON so arbitrary whitespace/formatting works identically to
//     `linger-win-launcher`), followed by remaining validated SemVer `app-*`
//     directories in descending SemVer order, and finally legacy flat fallback.
//
// Callers supply `readPointer`, `validateVersionTarget`, and `validateFlatTarget`
// enforcing Windows reparse-point containment on every path segment.
func ResolveCliDaemonCandidates(
	installDir string,
	readPointer func(path string) ([]byte, error),
	validateVersionTarget func(versionDir, daemonExe string) bool,
	validateFlatTarget func(installDir, daemonExe string) bool,
) ([]string, error) {
	if readPointer == nil {
		readPointer = os.ReadFile
	}
	var ordered []string
	seen := make(map[string]struct{})
	addCandidate := func(exe string) {
		key := strings.ToLower(filepath.Clean(exe))
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		ordered = append(ordered, exe)
	}

	flatDaemon := filepath.Join(append([]string{installDir}, CliDaemonRelParts...)...)
	pointerPath := filepath.Join(installDir, CurrentPointerFileName)
	data, readErr := readPointer(pointerPath)
	pointerMissing := errors.Is(readErr, os.ErrNotExist)

	if readErr == nil {
		if ptr, parseErr := ParseCurrentPointer(data); parseErr == nil {
			versionDir := filepath.Join(installDir, ptr.Dir)
			daemonExe := filepath.Join(append([]string{versionDir}, CliDaemonRelParts...)...)
			if validateVersionTarget(versionDir, daemonExe) {
				addCandidate(daemonExe)
			}
		}
	} else if pointerMissing && validateFlatTarget != nil && validateFlatTarget(installDir, flatDaemon) {
		addCandidate(flatDaemon)
	}

	entries, readDirErr := os.ReadDir(installDir)
	if readDirErr != nil {
		if len(ordered) > 0 {
			return ordered, nil
		}
		return nil, fmt.Errorf("scan install directory %s: %w", installDir, readDirErr)
	}

	type versionCandidate struct {
		dirName   string
		version   string
		daemonExe string
	}
	var scanned []versionCandidate
	for _, entry := range entries {
		name := entry.Name()
		ver, ok := ExtractVersionFromAppDir(name)
		if !ok {
			continue
		}
		versionDir := filepath.Join(installDir, name)
		daemonExe := filepath.Join(append([]string{versionDir}, CliDaemonRelParts...)...)
		if _, dup := seen[strings.ToLower(filepath.Clean(daemonExe))]; dup {
			continue
		}
		if !validateVersionTarget(versionDir, daemonExe) {
			continue
		}
		scanned = append(scanned, versionCandidate{
			dirName:   name,
			version:   ver,
			daemonExe: daemonExe,
		})
	}
	sort.Slice(scanned, func(i, j int) bool {
		if cmp := CompareSemver(scanned[i].version, scanned[j].version); cmp != 0 {
			return cmp > 0
		}
		return scanned[i].dirName > scanned[j].dirName
	})
	for _, item := range scanned {
		addCandidate(item.daemonExe)
	}

	if !pointerMissing && validateFlatTarget != nil && validateFlatTarget(installDir, flatDaemon) {
		addCandidate(flatDaemon)
	}

	if len(ordered) == 0 {
		return nil, fmt.Errorf("no valid linger-computer-daemon.exe found in %s", installDir)
	}
	return ordered, nil
}
