package winupdate

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	// CurrentPointerFileName is the atomic pointer file at the root of
	// installDir identifying the active app-<version> subdirectory.
	CurrentPointerFileName = "current.json"
	// ApplyResultFileName persists structured failure details from
	// apply-windows-update so Desktop can inform the user and offer a 0-byte
	// retry on next launch.
	ApplyResultFileName = "update-apply-result.json"
	// AppDirPrefix prefixes every versioned payload directory inside installDir.
	AppDirPrefix = "app-"
	// LegacyExePrefix prefixes displaced legacy flat LingerX.exe files swept on
	// subsequent idle startup GC.
	LegacyExePrefix = ".LingerX-legacy-exe-"

	// CurrentPointerSchema is the supported schema version for current.json.
	CurrentPointerSchema = 1
	// ApplyResultSchema is the supported schema version for
	// update-apply-result.json.
	ApplyResultSchema = 1

	// LegacyInstallerStubContent is the 1-line marker left at
	// resources/app/dist/installer/installer.js for pre-versioned uninstallers
	// after legacy flat resources/app payloads are swept.
	LegacyInstallerStubContent = "// Forwarded by LingerX thin launcher to the active app-<version> installer.\n"

	maxPointerBytes = 64 << 10
)

var (
	// LauncherRelParts is the relative path of the thin launcher copy bundled
	// inside every versioned Windows payload.
	LauncherRelParts = []string{"resources", "launcher", "LingerX.exe"}
	// LegacyInstallerScriptRelParts is the installer.js path that pre-versioned
	// NSIS uninstallers probe before invoking LingerX.exe --stop.
	LegacyInstallerScriptRelParts = []string{"resources", "app", "dist", "installer", "installer.js"}

	appDirNamePattern    = regexp.MustCompile(`^app-[0-9A-Za-z][0-9A-Za-z._-]*$`)
	appDirSemverPattern  = regexp.MustCompile(`^app-(\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?)$`)
	appDirSuffixedSemver = regexp.MustCompile(`^app-(\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?)-(\d{10,})(?:-\d+)?$`)
)

// CurrentPointer identifies the active versioned directory inside installDir.
type CurrentPointer struct {
	Schema  int    `json:"schema"`
	Version string `json:"version"`
	Dir     string `json:"dir"`
}

// ApplyResult captures a structured failure receipt from apply-windows-update
// written outside installDir so the restarted previous app can surface a
// friendly localized error and keep the verified staged package for retry.
type ApplyResult struct {
	Schema           int              `json:"schema"`
	Version          string           `json:"version"`
	Stage            string           `json:"stage"`
	ErrorCode        string           `json:"errorCode"`
	Error            string           `json:"error"`
	LockingProcesses []LockingProcess `json:"lockingProcesses,omitempty"`
	OccurredAt       string           `json:"occurredAt"`
	LogPath          string           `json:"logPath,omitempty"`
	StagedDir        string           `json:"stagedDir,omitempty"`
	ArchivePath      string           `json:"archivePath,omitempty"`
	StagedSHA256     string           `json:"stagedSha256,omitempty"`
	StagedTreeSHA256 string           `json:"stagedTreeSha256,omitempty"`
	RollbackFailed   bool             `json:"rollbackFailed,omitempty"`
	RollbackError    string           `json:"rollbackError,omitempty"`
}

// IsValidAppDirName reports whether name is a single safe app-<version>
// directory segment without traversal or path separators.
func IsValidAppDirName(name string) bool {
	if !appDirNamePattern.MatchString(name) {
		return false
	}
	if strings.Contains(name, "..") || strings.ContainsAny(name, `/\`) {
		return false
	}
	return true
}

// ExtractVersionFromAppDir returns the semantic version encoded in an app-*
// directory name, handling collision-disambiguated suffixes such as
// app-0.2.9-1700000000000.
func ExtractVersionFromAppDir(name string) (string, bool) {
	if !IsValidAppDirName(name) {
		return "", false
	}
	if m := appDirSuffixedSemver.FindStringSubmatch(name); len(m) == 3 {
		return m[1], true
	}
	if m := appDirSemverPattern.FindStringSubmatch(name); len(m) == 2 {
		return m[1], true
	}
	return "", false
}

// ParseCurrentPointer validates a current.json payload.
func ParseCurrentPointer(data []byte) (CurrentPointer, error) {
	if len(data) == 0 || len(data) > maxPointerBytes {
		return CurrentPointer{}, errors.New("current pointer size out of bounds")
	}
	var ptr CurrentPointer
	if err := json.Unmarshal(data, &ptr); err != nil {
		return CurrentPointer{}, fmt.Errorf("parse current pointer: %w", err)
	}
	if ptr.Schema != CurrentPointerSchema {
		return CurrentPointer{}, fmt.Errorf("unsupported current pointer schema %d", ptr.Schema)
	}
	if !IsValidAppDirName(ptr.Dir) {
		return CurrentPointer{}, fmt.Errorf("invalid current pointer dir %q", ptr.Dir)
	}
	if strings.TrimSpace(ptr.Version) == "" {
		return CurrentPointer{}, errors.New("current pointer missing version")
	}
	return ptr, nil
}

// MarshalCurrentPointer serializes a validated current.json payload.
func MarshalCurrentPointer(version, dirName string) ([]byte, error) {
	if !IsValidAppDirName(dirName) {
		return nil, fmt.Errorf("invalid app dir name %q", dirName)
	}
	if strings.TrimSpace(version) == "" {
		return nil, errors.New("version is required")
	}
	data, err := json.Marshal(CurrentPointer{
		Schema:  CurrentPointerSchema,
		Version: version,
		Dir:     dirName,
	})
	if err != nil {
		return nil, err
	}
	return append(data, '\n'), nil
}

// MarshalApplyResult serializes a structured update-apply-result.json receipt.
func MarshalApplyResult(res ApplyResult) ([]byte, error) {
	res.Schema = ApplyResultSchema
	data, err := json.Marshal(res)
	if err != nil {
		return nil, err
	}
	return append(data, '\n'), nil
}

type parsedSemver struct {
	major int
	minor int
	patch int
	pre   []string
}

func parseSemver(raw string) (parsedSemver, bool) {
	trimmed := strings.TrimSpace(raw)
	if idx := strings.IndexByte(trimmed, '+'); idx >= 0 {
		trimmed = trimmed[:idx]
	}
	core := trimmed
	var pre []string
	if idx := strings.IndexByte(trimmed, '-'); idx >= 0 {
		core = trimmed[:idx]
		prePart := trimmed[idx+1:]
		if prePart == "" {
			return parsedSemver{}, false
		}
		pre = strings.Split(prePart, ".")
		for _, p := range pre {
			if p == "" {
				return parsedSemver{}, false
			}
		}
	}
	parts := strings.Split(core, ".")
	if len(parts) != 3 {
		return parsedSemver{}, false
	}
	major, err1 := strconv.Atoi(parts[0])
	minor, err2 := strconv.Atoi(parts[1])
	patch, err3 := strconv.Atoi(parts[2])
	if err1 != nil || err2 != nil || err3 != nil || major < 0 || minor < 0 || patch < 0 {
		return parsedSemver{}, false
	}
	return parsedSemver{major: major, minor: minor, patch: patch, pre: pre}, true
}

// CompareSemver compares two semantic versions according to SemVer 2.0.0 rules
// (returning -1, 0, or 1).
func CompareSemver(a, b string) int {
	pa, oka := parseSemver(a)
	pb, okb := parseSemver(b)
	if !oka && !okb {
		return strings.Compare(a, b)
	}
	if !oka {
		return -1
	}
	if !okb {
		return 1
	}
	if pa.major != pb.major {
		return compareInt(pa.major, pb.major)
	}
	if pa.minor != pb.minor {
		return compareInt(pa.minor, pb.minor)
	}
	if pa.patch != pb.patch {
		return compareInt(pa.patch, pb.patch)
	}
	if len(pa.pre) == 0 && len(pb.pre) == 0 {
		return 0
	}
	if len(pa.pre) == 0 {
		return 1
	}
	if len(pb.pre) == 0 {
		return -1
	}
	n := len(pa.pre)
	if len(pb.pre) < n {
		n = len(pb.pre)
	}
	for i := 0; i < n; i++ {
		if pa.pre[i] == pb.pre[i] {
			continue
		}
		na, erra := strconv.Atoi(pa.pre[i])
		nb, errb := strconv.Atoi(pb.pre[i])
		switch {
		case erra == nil && errb == nil:
			return compareInt(na, nb)
		case erra == nil:
			return -1
		case errb == nil:
			return 1
		default:
			return strings.Compare(pa.pre[i], pb.pre[i])
		}
	}
	return compareInt(len(pa.pre), len(pb.pre))
}

func compareInt(a, b int) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

// VersionDirCandidate describes one validated versioned app-* payload directory
// under installDir in launch fallback priority order.
type VersionDirCandidate struct {
	DirPath string
	Version string
}

// ResolveVersionDirCandidates returns all validated versioned payload
// directories under installDir ordered with current.json's target first (when
// valid), followed by remaining valid semver app-* directories in descending
// semver order so launchers can cleanly fall back to a preserved prior healthy
// version if the active version fails to start.
func ResolveVersionDirCandidates(
	installDir string,
	readPointer func(path string) ([]byte, error),
	validateTarget func(versionDir, exePath string) bool,
) ([]VersionDirCandidate, error) {
	if readPointer == nil {
		readPointer = os.ReadFile
	}
	var ordered []VersionDirCandidate
	seen := make(map[string]struct{})
	pointerPath := filepath.Join(installDir, CurrentPointerFileName)
	if data, readErr := readPointer(pointerPath); readErr == nil {
		if ptr, parseErr := ParseCurrentPointer(data); parseErr == nil {
			candidateDir := filepath.Join(installDir, ptr.Dir)
			candidateExe := filepath.Join(candidateDir, "LingerX.exe")
			if validateTarget(candidateDir, candidateExe) {
				ordered = append(ordered, VersionDirCandidate{
					DirPath: candidateDir,
					Version: ptr.Version,
				})
				seen[strings.ToLower(filepath.Clean(candidateDir))] = struct{}{}
			}
		}
	}

	entries, readDirErr := os.ReadDir(installDir)
	if readDirErr != nil {
		if len(ordered) > 0 {
			return ordered, nil
		}
		return nil, fmt.Errorf("scan install directory %s: %w", installDir, readDirErr)
	}
	type candidate struct {
		dirName string
		dirPath string
		version string
	}
	var scanned []candidate
	for _, entry := range entries {
		name := entry.Name()
		ver, ok := ExtractVersionFromAppDir(name)
		if !ok {
			continue
		}
		dirPath := filepath.Join(installDir, name)
		if _, dup := seen[strings.ToLower(filepath.Clean(dirPath))]; dup {
			continue
		}
		exePath := filepath.Join(dirPath, "LingerX.exe")
		if !validateTarget(dirPath, exePath) {
			continue
		}
		scanned = append(scanned, candidate{
			dirName: name,
			dirPath: dirPath,
			version: ver,
		})
	}
	sort.Slice(scanned, func(i, j int) bool {
		if cmp := CompareSemver(scanned[i].version, scanned[j].version); cmp != 0 {
			return cmp > 0
		}
		return scanned[i].dirName > scanned[j].dirName
	})
	for _, item := range scanned {
		ordered = append(ordered, VersionDirCandidate{
			DirPath: item.dirPath,
			Version: item.version,
		})
	}
	if len(ordered) == 0 {
		return nil, fmt.Errorf("no valid app-* installation found in %s", installDir)
	}
	return ordered, nil
}

// FindDisplacedLegacyFlatExe returns the newest valid displaced flat
// LingerX.exe backup (`.LingerX-legacy-exe-*` or `.Linger-legacy-exe-*`) inside
// installDir for rollback fallback during a first-hop flat-to-versioned
// upgrade before post-boot startup GC has swept legacy flat files.
func FindDisplacedLegacyFlatExe(installDir string, isRegular func(string) bool) string {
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
	var matches []string
	for _, entry := range entries {
		name := entry.Name()
		lower := strings.ToLower(name)
		if !strings.HasPrefix(lower, strings.ToLower(LegacyExePrefix)) &&
			!strings.HasPrefix(lower, ".linger-legacy-exe-") {
			continue
		}
		full := filepath.Join(installDir, name)
		if isRegular(full) {
			matches = append(matches, full)
		}
	}
	if len(matches) == 0 {
		return ""
	}
	sort.Slice(matches, func(i, j int) bool {
		return strings.ToLower(filepath.Base(matches[i])) > strings.ToLower(filepath.Base(matches[j]))
	})
	return matches[0]
}

// ResolveActiveVersionDir resolves the active versioned payload directory under
// installDir by reading current.json first and falling back to the highest
// valid semver app-* directory containing a valid LingerX.exe.
//
// validateTarget is called with (versionDir, exePath) and must return true
// only when both are safe, non-reparse paths and exePath is a regular file.
func ResolveActiveVersionDir(
	installDir string,
	readPointer func(path string) ([]byte, error),
	validateTarget func(versionDir, exePath string) bool,
) (versionDir string, version string, err error) {
	candidates, err := ResolveVersionDirCandidates(installDir, readPointer, validateTarget)
	if err != nil {
		return "", "", err
	}
	return candidates[0].DirPath, candidates[0].Version, nil
}

// ChooseTargetAppDir selects a fresh app-<version> directory name under
// installDir. If app-<version> matches any path in protectedDirs (such as the
// currently active version directory) or already exists and cannot be removed,
// it falls back to a timestamped suffix that still satisfies IsValidAppDirName.
func ChooseTargetAppDir(installDir, version string, now time.Time, protectedDirs ...string) (dirName string, fullPath string, err error) {
	preferred := AppDirPrefix + version
	if !IsValidAppDirName(preferred) {
		return "", "", fmt.Errorf("invalid target app dir name %q", preferred)
	}
	candidate := filepath.Join(installDir, preferred)
	isProtected := false
	for _, protected := range protectedDirs {
		if protected != "" && strings.EqualFold(filepath.Clean(candidate), filepath.Clean(protected)) {
			isProtected = true
			break
		}
	}
	if !isProtected {
		if _, statErr := os.Lstat(candidate); errors.Is(statErr, os.ErrNotExist) {
			return preferred, candidate, nil
		}
		if removeErr := os.RemoveAll(candidate); removeErr == nil {
			if _, statErr := os.Lstat(candidate); errors.Is(statErr, os.ErrNotExist) {
				return preferred, candidate, nil
			}
		}
	}
	ts := now.UnixMilli()
	base := fmt.Sprintf("%s-%d", preferred, ts)
	candidate = filepath.Join(installDir, base)
	if _, statErr := os.Lstat(candidate); errors.Is(statErr, os.ErrNotExist) {
		return base, candidate, nil
	}
	for i := 1; i <= 100; i++ {
		name := fmt.Sprintf("%s-%d", base, i)
		candidate = filepath.Join(installDir, name)
		if _, statErr := os.Lstat(candidate); errors.Is(statErr, os.ErrNotExist) {
			return name, candidate, nil
		}
	}
	return "", "", errors.New("could not allocate unique app version directory")
}
