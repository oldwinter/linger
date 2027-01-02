package winupdate

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var (
	// Strict archive patterns for legacy flat pre-native installers that lived
	// directly under resources/app/dist/installer/. Never matches arbitrary user
	// files like runtime-notes.txt or teamhub-notes.md.
	legacyInstallerBundledModelsPattern = regexp.MustCompile(`^bundled-localmodels-(?:kit|runtime)\.(?:tgz|tar\.gz|tar\.zst)$`)
	legacyInstallerRuntimeArchive       = regexp.MustCompile(`^(?:teamhub|runtime)-(?:win32|darwin|linux)-(?:x64|arm64)\.(?:tgz|tar\.gz|tar\.zst|zip)$`)
)

// IsLegacyFlatRootCleanupCandidate reports whether a root entry in installDir
// belongs to a confirmed pre-versioned flat Electron installation (or a
// transient displaced thin-launcher backup) and is safe to sweep ONLY after
// the promoted versioned app-<version> has verified healthy startup. It uses
// an explicit allowlist with zero wildcard extension matching so unknown user
// files (including unknown .dll/.pak/.bin/.dat) are always preserved alongside
// LingerX.exe, Uninstall LingerX.exe, current.json, app-*, bin/, and resources/.
func IsLegacyFlatRootCleanupCandidate(name string) bool {
	lower := strings.ToLower(name)
	if strings.HasPrefix(lower, strings.ToLower(LegacyExePrefix)) ||
		strings.HasPrefix(lower, ".linger-legacy-exe-") ||
		strings.HasPrefix(lower, strings.ToLower(OldLauncherPrefix)) {
		return true
	}
	switch lower {
	case "locales",
		"swiftshader",
		"chrome_100_percent.pak",
		"chrome_200_percent.pak",
		"d3dcompiler_47.dll",
		"dxcompiler.dll",
		"dxil.dll",
		"ffmpeg.dll",
		"icudtl.dat",
		"libegl.dll",
		"libglesv2.dll",
		"license",
		"licenses.chromium.html",
		"resources.pak",
		"snapshot_blob.bin",
		"v8_context_snapshot.bin",
		"version",
		"vk_swiftshader.dll",
		"vk_swiftshader_icd.json",
		"vulkan-1.dll":
		return true
	}
	return false
}

// IsLegacyResourcesAppCleanupCandidate reports whether an entry inside legacy
// flat resources/app (depth 0), resources/app/dist (depth 1), or
// resources/app/dist/installer (depth 2) is a confirmed LingerX-owned payload
// entry safe to sweep during post-boot GC while preserving unknown user files.
func IsLegacyResourcesAppCleanupCandidate(depth int, name string) bool {
	lower := strings.ToLower(name)
	switch depth {
	case 0:
		switch lower {
		case "package.json", "node_modules", "app.asar", "app.asar.unpacked":
			return true
		}
	case 1:
		switch lower {
		case "main", "preload", "renderer", "web", "seed", "teamhub-cli",
			"computer", "computer-tools", "optional-packs", "optional-packs-staging", "source":
			return true
		}
	case 2:
		switch lower {
		case "native", "source", "distribution.json", "manifest.json", "seed-manifest.json", "installer.js.map":
			return true
		}
		return legacyInstallerBundledModelsPattern.MatchString(lower) ||
			legacyInstallerRuntimeArchive.MatchString(lower)
	}
	return false
}

// LegacyFlatResourceSubdirs lists subdirectories and files inside legacy flat
// resources/ that may be swept best-effort while preserving
// resources/stops-services and resources/app/dist/installer/installer.js for
// legacy uninstallers.
var LegacyFlatResourceSubdirs = []string{
	"cli",
	"computer",
	"runtime",
	"launcher",
	"linger.ico",
}

func resolveSafeInstallRoot(installDir string, verifyDir func(string) error) (string, bool) {
	absInstall, err := filepath.Abs(installDir)
	if err != nil {
		return "", false
	}
	cleanInstall := filepath.Clean(absInstall)
	parentInstall := filepath.Dir(cleanInstall)
	if parentInstall == cleanInstall {
		return "", false
	}
	rootInfo, statErr := os.Lstat(cleanInstall)
	if statErr != nil || !rootInfo.IsDir() || rootInfo.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
		return "", false
	}
	if verifyDir != nil && verifyDir(cleanInstall) != nil {
		return "", false
	}
	realParent, err := filepath.EvalSymlinks(parentInstall)
	if err != nil {
		return "", false
	}
	realInstallDir, err := filepath.EvalSymlinks(cleanInstall)
	if err != nil {
		return "", false
	}
	expectedRootReal := filepath.Join(realParent, filepath.Base(cleanInstall))
	if !strings.EqualFold(filepath.Clean(realInstallDir), filepath.Clean(expectedRootReal)) {
		return "", false
	}
	return realInstallDir, true
}

func checkLegacyDirSegment(dir, expectedReal string, verifyDir func(string) error) (exists, ok bool) {
	info, statErr := os.Lstat(dir)
	if statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			return false, true
		}
		return false, false
	}
	if !info.IsDir() || info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
		return true, false
	}
	if verifyDir != nil && verifyDir(dir) != nil {
		return true, false
	}
	resolved, evalErr := filepath.EvalSymlinks(dir)
	if evalErr != nil || !strings.EqualFold(filepath.Clean(resolved), filepath.Clean(expectedReal)) {
		return true, false
	}
	return true, true
}

func isSafeLegacyFileOrMissing(filePath, expectedParentReal string) bool {
	info, statErr := os.Lstat(filePath)
	if statErr != nil {
		return errors.Is(statErr, os.ErrNotExist)
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return false
	}
	resolved, evalErr := filepath.EvalSymlinks(filePath)
	if evalErr != nil {
		return false
	}
	return strings.EqualFold(filepath.Clean(filepath.Dir(resolved)), filepath.Clean(expectedParentReal))
}

func preflightLegacyResourcesChain(installDir, realInstallDir string, verifyDir func(string) error) bool {
	dirSegments := LegacyInstallerScriptRelParts[:len(LegacyInstallerScriptRelParts)-1]
	stubName := LegacyInstallerScriptRelParts[len(LegacyInstallerScriptRelParts)-1]
	cur := installDir
	expectedReal := realInstallDir
	for i, seg := range dirSegments {
		cur = filepath.Join(cur, seg)
		expectedReal = filepath.Join(expectedReal, seg)
		exists, ok := checkLegacyDirSegment(cur, expectedReal, verifyDir)
		if !ok {
			return false
		}
		if !exists {
			if i < 2 {
				return false
			}
			break
		}
	}
	stubParent := filepath.Join(append([]string{installDir}, dirSegments...)...)
	expectedStubParentReal := filepath.Join(append([]string{realInstallDir}, dirSegments...)...)
	stubPath := filepath.Join(stubParent, stubName)
	parentExists, parentOK := checkLegacyDirSegment(stubParent, expectedStubParentReal, verifyDir)
	if !parentOK {
		return false
	}
	return !parentExists || isSafeLegacyFileOrMissing(stubPath, expectedStubParentReal)
}

func ensureLegacyInstallerStub(
	installDir, realInstallDir string,
	verifyDir func(string) error,
	onErr func(relPath string, err error),
) {
	dirSegments := LegacyInstallerScriptRelParts[:len(LegacyInstallerScriptRelParts)-1]
	stubName := LegacyInstallerScriptRelParts[len(LegacyInstallerScriptRelParts)-1]
	cur := installDir
	expectedReal := realInstallDir
	for _, seg := range dirSegments {
		cur = filepath.Join(cur, seg)
		expectedReal = filepath.Join(expectedReal, seg)
		exists, ok := checkLegacyDirSegment(cur, expectedReal, verifyDir)
		if !ok {
			return
		}
		if !exists {
			if mkErr := os.Mkdir(cur, 0o750); mkErr != nil && !errors.Is(mkErr, os.ErrExist) {
				if onErr != nil {
					rel, _ := filepath.Rel(installDir, cur)
					onErr(rel, mkErr)
				}
				return
			}
			if exists, ok = checkLegacyDirSegment(cur, expectedReal, verifyDir); !exists || !ok {
				return
			}
		}
	}
	stubParent := filepath.Join(append([]string{installDir}, dirSegments...)...)
	expectedStubParentReal := filepath.Join(append([]string{realInstallDir}, dirSegments...)...)
	stubPath := filepath.Join(stubParent, stubName)
	if !isSafeLegacyFileOrMissing(stubPath, expectedStubParentReal) {
		return
	}
	if existing, readErr := os.ReadFile(stubPath); readErr == nil && string(existing) == LegacyInstallerStubContent {
		return
	}
	if exists, ok := checkLegacyDirSegment(stubParent, expectedStubParentReal, verifyDir); !exists || !ok {
		return
	}
	if !isSafeLegacyFileOrMissing(stubPath, expectedStubParentReal) {
		return
	}
	if writeErr := os.WriteFile(stubPath, []byte(LegacyInstallerStubContent), 0o600); writeErr != nil && onErr != nil {
		onErr(filepath.Join(LegacyInstallerScriptRelParts...), writeErr)
	}
}

// SweepLegacyResourcesApp removes legacy flat payload files under
// <installDir>/resources/app (such as dist/installer/native archives and
// bundled-localmodels-kit.tgz) while preserving the single 1-line compatibility
// stub at resources/app/dist/installer/installer.js.
//
// Aborts completely without deleting or writing anything if any segment along
// installDir -> resources -> app -> dist -> installer -> installer.js is a
// symlink, junction, or reparse point redirecting outside installDir.
func SweepLegacyResourcesApp(
	installDir string,
	verifyDir func(string) error,
	onErr func(relPath string, err error),
) {
	realInstallDir, ok := resolveSafeInstallRoot(installDir, verifyDir)
	if !ok || !preflightLegacyResourcesChain(installDir, realInstallDir, verifyDir) {
		return
	}

	// Phase 2: sweep only confirmed LingerX-owned non-stub children along
	// resources/app -> dist -> installer while preserving unknown user files.
	keepChain := LegacyInstallerScriptRelParts[2:] // dist, installer, installer.js
	cursor := filepath.Join(installDir, "resources", "app")
	expectedCursorReal := filepath.Join(realInstallDir, "resources", "app")
	for depth, keepSegment := range keepChain {
		exists, segOK := checkLegacyDirSegment(cursor, expectedCursorReal, verifyDir)
		if !segOK {
			return
		}
		if !exists {
			break
		}
		entries, readErr := os.ReadDir(cursor)
		if readErr != nil {
			break
		}
		for _, entry := range entries {
			if strings.EqualFold(entry.Name(), keepSegment) {
				continue
			}
			if !IsLegacyResourcesAppCleanupCandidate(depth, entry.Name()) {
				continue
			}
			target := filepath.Join(cursor, entry.Name())
			if rmErr := os.RemoveAll(target); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) && onErr != nil {
				rel, _ := filepath.Rel(installDir, target)
				onErr(rel, rmErr)
			}
		}
		cursor = filepath.Join(cursor, keepSegment)
		expectedCursorReal = filepath.Join(expectedCursorReal, keepSegment)
	}

	ensureLegacyInstallerStub(installDir, realInstallDir, verifyDir, onErr)
}
