//go:build windows

package winupdate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

func boolPtr(v bool) *bool    { return &v }
func strPtr(v string) *string { return &v }

func setupDirs(t *testing.T, nested bool) (parent, installDir, wrapperDir, stagedDir string) {
	t.Helper()
	parent = filepath.Join(t.TempDir(), "Programs")
	installDir = filepath.Join(parent, "Linger")
	if err := os.MkdirAll(filepath.Join(installDir, "resources", "cli"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(installDir, "LingerX.exe"), []byte("old-flat-linger"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(installDir, "ffmpeg.dll"), []byte("old-dll"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(installDir, UninstallerFileName), []byte("nsis-uninstaller"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(installDir, StopMarkerRelPath), []byte("stop"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Seed legacy flat resources/app payload bloat + oversized installer.js.
	legacyNative := filepath.Join(installDir, "resources", "app", "dist", "installer", "native", "postgres.tar.zst")
	if err := os.MkdirAll(filepath.Dir(legacyNative), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacyNative, []byte("legacy-native-payload"), 0o644); err != nil {
		t.Fatal(err)
	}
	legacyInstaller := filepath.Join(append([]string{installDir}, LegacyInstallerScriptRelParts...)...)
	if err := os.WriteFile(legacyInstaller, []byte("// old multi-line flat installer.js\n// line 2\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if nested {
		wrapperDir = filepath.Join(parent, ".LingerX-update-0.17.0")
		stagedDir = filepath.Join(wrapperDir, "Linger")
	} else {
		stagedDir = filepath.Join(parent, ".LingerX-update-0.17.0")
	}
	if err := os.MkdirAll(filepath.Join(stagedDir, "resources", "app"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(stagedDir, "resources", "launcher"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stagedDir, "LingerX.exe"), []byte("new-electron-0.17.0"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stagedDir, "resources", "launcher", "LingerX.exe"), []byte("thin-launcher-0.17.0"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stagedDir, "resources", "app", "marker.txt"), []byte("v0.17.0"), 0o644); err != nil {
		t.Fatal(err)
	}
	return parent, installDir, wrapperDir, stagedDir
}

func createTestRegistryKey(t *testing.T, installLocation *string, displayVersion string) string {
	t.Helper()
	keyPath := fmt.Sprintf(`Software\LingerTest\WinUpdate-%s`, uuid.NewString())
	key, _, err := registry.CreateKey(registry.CURRENT_USER, keyPath, registry.ALL_ACCESS)
	if err != nil {
		t.Fatalf("create test registry key: %v", err)
	}
	defer key.Close()
	if installLocation != nil {
		if err := key.SetStringValue("InstallLocation", *installLocation); err != nil {
			t.Fatalf("set InstallLocation: %v", err)
		}
	}
	if err := key.SetStringValue("DisplayVersion", displayVersion); err != nil {
		t.Fatalf("set DisplayVersion: %v", err)
	}
	t.Cleanup(func() {
		_ = registry.DeleteKey(registry.CURRENT_USER, keyPath)
		_ = registry.DeleteKey(registry.CURRENT_USER, `Software\LingerTest`)
	})
	return keyPath
}

func readTestRegistryVersion(t *testing.T, keyPath string) string {
	t.Helper()
	key, err := registry.OpenKey(registry.CURRENT_USER, keyPath, registry.QUERY_VALUE)
	if err != nil {
		t.Fatalf("open test registry key: %v", err)
	}
	defer key.Close()
	v, _, err := key.GetStringValue("DisplayVersion")
	if err != nil {
		t.Fatalf("read DisplayVersion: %v", err)
	}
	return v
}

func TestApplyHappyPathSingleHopFlatToVersionedAndRegistryUpdate(t *testing.T) {
	_, installDir, wrapperDir, stagedDir := setupDirs(t, true)
	archivePath := filepath.Join(wrapperDir, RetainedArchiveFileName)
	if err := os.WriteFile(archivePath, []byte("PK-retained-signed-zip"), 0o600); err != nil {
		t.Fatal(err)
	}
	regKey := createTestRegistryKey(t, strPtr(installDir), "0.16.0")
	logDir := t.TempDir()
	logPath := filepath.Join(logDir, "update-apply-0.17.0.log")

	var relaunched []string
	deps := defaultApplyDeps()
	deps.relaunchFn = func(exePath, _ string) error {
		relaunched = append(relaunched, exePath)
		return nil
	}

	err := apply(context.Background(), Request{
		InstallDir:  installDir,
		StagedDir:   stagedDir,
		Version:     "0.17.0",
		RegistryKey: regKey,
		LogPath:     logPath,
	}, deps)
	if err != nil {
		t.Fatalf("apply failed: %v", err)
	}

	// Active version lives under installDir\app-0.17.0\LingerX.exe.
	targetAppDir := filepath.Join(installDir, "app-0.17.0")
	gotVersionedExe, err := os.ReadFile(filepath.Join(targetAppDir, "LingerX.exe"))
	if err != nil || string(gotVersionedExe) != "new-electron-0.17.0" {
		t.Fatalf("expected versioned Electron exe, got %q (err=%v)", string(gotVersionedExe), err)
	}

	// Outer LingerX.exe was swapped to the thin launcher.
	gotOuterExe, err := os.ReadFile(filepath.Join(installDir, "LingerX.exe"))
	if err != nil || string(gotOuterExe) != "thin-launcher-0.17.0" {
		t.Fatalf("expected outer thin launcher, got %q (err=%v)", string(gotOuterExe), err)
	}

	// current.json atomically points to app-0.17.0.
	ptrBytes, err := os.ReadFile(filepath.Join(installDir, CurrentPointerFileName))
	if err != nil {
		t.Fatalf("read current.json: %v", err)
	}
	ptr, err := ParseCurrentPointer(ptrBytes)
	if err != nil || ptr.Version != "0.17.0" || ptr.Dir != "app-0.17.0" {
		t.Fatalf("unexpected current.json: %+v (err=%v)", ptr, err)
	}

	// Legacy uninstaller & compatibility markers preserved; flat installer.js
	// and legacy flat runtime files MUST stay untouched pre-boot until the new
	// version confirms healthy startup and runs post-boot GC.
	gotUninstaller, err := os.ReadFile(filepath.Join(installDir, UninstallerFileName))
	if err != nil || string(gotUninstaller) != "nsis-uninstaller" {
		t.Fatalf("uninstaller not preserved: %q (err=%v)", string(gotUninstaller), err)
	}
	if _, err := os.Stat(filepath.Join(installDir, StopMarkerRelPath)); err != nil {
		t.Fatalf("stop marker missing: %v", err)
	}
	if gotInstaller, err := os.ReadFile(filepath.Join(append([]string{installDir}, LegacyInstallerScriptRelParts...)...)); err != nil || !strings.Contains(string(gotInstaller), "old multi-line flat installer.js") {
		t.Fatalf("expected existing flat installer.js preserved pre-boot for rollback, got %q (err=%v)", string(gotInstaller), err)
	}

	if _, err := os.Lstat(archivePath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected retained archive %s to be removed, err=%v", archivePath, err)
	}
	// Legacy flat DLLs, resources/app payloads, and displaced flat LingerX.exe
	// MUST remain intact until post-boot startup verification completes.
	if _, err := os.Stat(filepath.Join(installDir, "ffmpeg.dll")); err != nil {
		t.Fatalf("expected legacy ffmpeg.dll preserved pre-boot until startup verification, err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(installDir, "resources", "app", "dist", "installer", "native", "postgres.tar.zst")); err != nil {
		t.Fatalf("expected legacy resources/app payload preserved pre-boot until startup verification, err=%v", err)
	}
	displacedFlat := FindDisplacedLegacyFlatExe(installDir, nil)
	if displacedFlat == "" {
		t.Fatal("expected displaced flat LingerX.exe backup preserved pre-boot for rollback")
	}
	if gotDisplaced, err := os.ReadFile(displacedFlat); err != nil || string(gotDisplaced) != "old-flat-linger" {
		t.Fatalf("displaced flat LingerX.exe = %q (err=%v), want old-flat-linger", string(gotDisplaced), err)
	}

	// Empty wrapper cleared.
	if _, err := os.Lstat(wrapperDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected wrapper dir %s to be removed, err=%v", wrapperDir, err)
	}

	if got := readTestRegistryVersion(t, regKey); got != "0.17.0" {
		t.Fatalf("DisplayVersion = %q, want 0.17.0", got)
	}
	if len(relaunched) != 1 || relaunched[0] != filepath.Join(targetAppDir, "LingerX.exe") {
		t.Fatalf("relaunched = %v, want [%s]", relaunched, filepath.Join(targetAppDir, "LingerX.exe"))
	}
	logBytes, err := os.ReadFile(logPath)
	if err != nil || !strings.Contains(string(logBytes), "apply completed version=0.17.0 dir=app-0.17.0") {
		t.Fatalf("expected diagnostic log in %s, got %q (err=%v)", logPath, string(logBytes), err)
	}
	if strings.Contains(string(logBytes), "cleanup wrapper") || strings.Contains(string(logBytes), "cleanup retained archive") {
		t.Fatalf("expected clean wrapper and archive.zip removal without skipped warnings, log=%q", string(logBytes))
	}
}

func TestApplySucceedsImmediatelyWhileLegacyFileInsideInstallDirIsLocked(t *testing.T) {
	_, installDir, _, stagedDir := setupDirs(t, true)
	lockedFile := filepath.Join(installDir, "resources", "cli", "linger-computer.exe")
	if err := os.WriteFile(lockedFile, []byte("locked-host"), 0o644); err != nil {
		t.Fatal(err)
	}
	held, err := os.Open(lockedFile)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()

	var relaunched []string
	deps := defaultApplyDeps()
	deps.relaunchFn = func(exePath, _ string) error {
		relaunched = append(relaunched, exePath)
		return nil
	}

	err = apply(context.Background(), Request{
		InstallDir:   installDir,
		StagedDir:    stagedDir,
		Version:      "0.17.0",
		SkipRegistry: true,
	}, deps)
	if err != nil {
		t.Fatalf("versioned apply must succeed even while legacy file inside installDir is locked: %v", err)
	}
	if _, err := os.Stat(filepath.Join(installDir, "app-0.17.0", "LingerX.exe")); err != nil {
		t.Fatalf("new versioned exe missing: %v", err)
	}
	if len(relaunched) != 1 || relaunched[0] != filepath.Join(installDir, "app-0.17.0", "LingerX.exe") {
		t.Fatalf("expected direct launch of new versioned exe, got %v", relaunched)
	}
}

func TestApplySkipsLegacyFlatSweepWhenOuterExeLocked(t *testing.T) {
	_, installDir, _, stagedDir := setupDirs(t, true)
	var relaunched []string
	deps := defaultApplyDeps()
	deps.launcherSwapTimeout = 60 * time.Millisecond
	deps.firstHopLauncherSwapTimeout = 60 * time.Millisecond
	deps.retryInterval = 20 * time.Millisecond
	deps.relaunchFn = func(exePath, _ string) error {
		relaunched = append(relaunched, exePath)
		return nil
	}
	deps.renameFn = func(from, to string) error {
		if strings.EqualFold(from, filepath.Join(installDir, "LingerX.exe")) {
			return windows.ERROR_SHARING_VIOLATION
		}
		return os.Rename(from, to)
	}

	err := apply(context.Background(), Request{
		InstallDir:   installDir,
		StagedDir:    stagedDir,
		Version:      "0.17.0",
		SkipRegistry: true,
	}, deps)
	if err != nil {
		t.Fatalf("apply should succeed and defer outer launcher swap to idle GC when old LingerX.exe is locked, got: %v", err)
	}
	// Legacy flat runtime files MUST stay intact while outer LingerX.exe is
	// still the flat Electron binary so a subsequent launch does not crash
	// with STATUS_DLL_NOT_FOUND before startup GC completes the swap.
	if _, statErr := os.Stat(filepath.Join(installDir, "ffmpeg.dll")); statErr != nil {
		t.Fatalf("expected legacy ffmpeg.dll to stay intact when outer launcher swap is deferred, err=%v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(installDir, "resources", "cli")); statErr != nil {
		t.Fatalf("expected legacy resources/cli to stay intact when outer launcher swap is deferred, err=%v", statErr)
	}
	if len(relaunched) != 1 || relaunched[0] != filepath.Join(installDir, "app-0.17.0", "LingerX.exe") {
		t.Fatalf("expected direct launch of new versioned exe, got %v", relaunched)
	}
}

func TestApplySkipsLegacyFlatSweepWhenSourceLauncherUnavailable(t *testing.T) {
	_, installDir, _, stagedDir := setupDirs(t, true)
	expectedTargetDir := filepath.Join(installDir, "app-0.17.0")
	var relaunched []string
	deps := defaultApplyDeps()
	deps.relaunchFn = func(exePath, _ string) error {
		relaunched = append(relaunched, exePath)
		return nil
	}
	deps.renameFn = func(from, to string) error {
		if err := os.Rename(from, to); err != nil {
			return err
		}
		if strings.EqualFold(to, expectedTargetDir) {
			sourceLauncher := filepath.Join(append([]string{to}, LauncherRelParts...)...)
			_ = os.Remove(sourceLauncher)
		}
		return nil
	}

	err := apply(context.Background(), Request{
		InstallDir:   installDir,
		StagedDir:    stagedDir,
		Version:      "0.17.0",
		SkipRegistry: true,
	}, deps)
	if err != nil {
		t.Fatalf("apply should complete when source thin launcher fails post-promotion, got: %v", err)
	}
	outerBytes, readErr := os.ReadFile(filepath.Join(installDir, "LingerX.exe"))
	if readErr != nil || string(outerBytes) != "old-flat-linger" {
		t.Fatalf("expected legacy flat outer LingerX.exe to remain untouched, got %q (err=%v)", string(outerBytes), readErr)
	}
	if _, statErr := os.Stat(filepath.Join(installDir, "ffmpeg.dll")); statErr != nil {
		t.Fatalf("expected legacy ffmpeg.dll to stay intact when outer thin launcher is unconfirmed, err=%v", statErr)
	}
	if _, statErr := os.Stat(filepath.Join(installDir, "resources", "cli")); statErr != nil {
		t.Fatalf("expected legacy resources/cli to stay intact when outer thin launcher is unconfirmed, err=%v", statErr)
	}
	if len(relaunched) != 1 || relaunched[0] != filepath.Join(expectedTargetDir, "LingerX.exe") {
		t.Fatalf("expected direct launch of new versioned exe, got %v", relaunched)
	}
}

func TestApplyWritesStructuredFailureReceiptAndPreservesStagedOnPromoteError(t *testing.T) {
	_, installDir, _, stagedDir := setupDirs(t, true)
	downloadsDir := t.TempDir()
	resultPath := filepath.Join(downloadsDir, ApplyResultFileName)
	archivePath := filepath.Join(downloadsDir, "Linger-0.17.0-windows-x64.zip")
	if err := os.WriteFile(archivePath, []byte("signed-zip-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	var relaunched []string

	deps := defaultApplyDeps()
	deps.promoteTimeout = 80 * time.Millisecond
	deps.retryInterval = 20 * time.Millisecond
	deps.relaunchFn = func(exePath, _ string) error {
		relaunched = append(relaunched, exePath)
		return nil
	}
	deps.findLockingProcessesFn = func(_ []string) ([]LockingProcess, error) {
		return []LockingProcess{{PID: 4242, AppName: "Google Chrome"}}, nil
	}
	deps.renameFn = func(from, to string) error {
		return &os.PathError{Op: "rename", Path: from, Err: windows.ERROR_SHARING_VIOLATION}
	}

	archiveHash := strings.Repeat("a", 64)
	treeHash, err := ComputeStagedTreeSHA256(stagedDir, verifyDirNoReparse, openRegularFileForReadNoReparse)
	if err != nil {
		t.Fatalf("ComputeStagedTreeSHA256 failed: %v", err)
	}
	err = apply(context.Background(), Request{
		InstallDir:       installDir,
		StagedDir:        stagedDir,
		Version:          "0.17.0",
		SkipRegistry:     true,
		ResultPath:       resultPath,
		ArchivePath:      archivePath,
		StagedSHA256:     strings.ToUpper(archiveHash),
		StagedTreeSHA256: strings.ToUpper(treeHash),
	}, deps)
	if err == nil {
		t.Fatal("expected promote error")
	}
	if _, statErr := os.Stat(filepath.Join(stagedDir, "LingerX.exe")); statErr != nil {
		t.Fatalf("stagedDir must be preserved on failure: %v", statErr)
	}
	if _, statErr := os.Stat(archivePath); statErr != nil {
		t.Fatalf("archivePath must be preserved on failure: %v", statErr)
	}
	rawReceipt, readErr := os.ReadFile(resultPath)
	if readErr != nil {
		t.Fatalf("read failure receipt: %v", readErr)
	}
	var receipt ApplyResult
	if err := json.Unmarshal(rawReceipt, &receipt); err != nil {
		t.Fatalf("unmarshal failure receipt: %v", err)
	}
	if receipt.Schema != ApplyResultSchema || receipt.Version != "0.17.0" || receipt.Stage != "promote_staged" || receipt.ErrorCode != "locked" {
		t.Fatalf("unexpected receipt: %+v", receipt)
	}
	if !strings.EqualFold(receipt.ArchivePath, archivePath) || receipt.StagedSHA256 != archiveHash || receipt.StagedTreeSHA256 != treeHash {
		t.Fatalf("unexpected receipt archive/digests: %+v", receipt)
	}
	if len(receipt.LockingProcesses) != 1 || receipt.LockingProcesses[0].AppName != "Google Chrome" {
		t.Fatalf("expected Google Chrome in lockingProcesses, got %+v", receipt.LockingProcesses)
	}
	if len(relaunched) != 1 || relaunched[0] != filepath.Join(installDir, "LingerX.exe") {
		t.Fatalf("expected relaunch of existing app, got %v", relaunched)
	}
}

func TestApplyPointerWriteFailureRollsBackOrRetainsAndRelaunchesExisting(t *testing.T) {
	t.Run("successful rollback restores stagedDir", func(t *testing.T) {
		_, installDir, _, stagedDir := setupDirs(t, true)
		var relaunched []string
		deps := defaultApplyDeps()
		deps.relaunchFn = func(exePath, _ string) error {
			relaunched = append(relaunched, exePath)
			return nil
		}
		deps.atomicWriteFn = func(targetPath string, data []byte) error {
			if strings.EqualFold(filepath.Base(targetPath), CurrentPointerFileName) {
				return &os.PathError{Op: "replace", Path: targetPath, Err: windows.ERROR_SHARING_VIOLATION}
			}
			return atomicWriteFileWindows(targetPath, data)
		}

		if err := apply(context.Background(), Request{
			InstallDir:   installDir,
			StagedDir:    stagedDir,
			Version:      "0.17.0",
			SkipRegistry: true,
		}, deps); err == nil {
			t.Fatal("expected write_pointer error")
		}
		if _, statErr := os.Stat(filepath.Join(stagedDir, "LingerX.exe")); statErr != nil {
			t.Fatalf("expected stagedDir to be restored by rollback: %v", statErr)
		}
		if len(relaunched) != 1 || relaunched[0] != filepath.Join(installDir, "LingerX.exe") {
			t.Fatalf("expected relaunch of existing app, got %v", relaunched)
		}
	})

	t.Run("rollback failure records promoted app dir in receipt and still relaunches existing app", func(t *testing.T) {
		_, installDir, _, stagedDir := setupDirs(t, true)
		resultPath := filepath.Join(t.TempDir(), ApplyResultFileName)
		expectedPromotedDir := filepath.Join(installDir, "app-0.17.0")
		var relaunched []string
		deps := defaultApplyDeps()
		deps.rollbackTimeout = 60 * time.Millisecond
		deps.retryInterval = 20 * time.Millisecond
		deps.relaunchFn = func(exePath, _ string) error {
			relaunched = append(relaunched, exePath)
			return nil
		}
		deps.atomicWriteFn = func(targetPath string, data []byte) error {
			if strings.EqualFold(filepath.Base(targetPath), CurrentPointerFileName) {
				return &os.PathError{Op: "replace", Path: targetPath, Err: windows.ERROR_SHARING_VIOLATION}
			}
			return atomicWriteFileWindows(targetPath, data)
		}
		deps.renameFn = func(from, to string) error {
			if strings.EqualFold(from, expectedPromotedDir) && strings.EqualFold(to, stagedDir) {
				return &os.PathError{Op: "rename", Path: from, Err: windows.ERROR_SHARING_VIOLATION}
			}
			return os.Rename(from, to)
		}

		if err := apply(context.Background(), Request{
			InstallDir:   installDir,
			StagedDir:    stagedDir,
			Version:      "0.17.0",
			SkipRegistry: true,
			ResultPath:   resultPath,
		}, deps); err == nil {
			t.Fatal("expected write_pointer error")
		}
		if _, statErr := os.Stat(filepath.Join(expectedPromotedDir, "LingerX.exe")); statErr != nil {
			t.Fatalf("expected promoted app-0.17.0 to survive rollback failure: %v", statErr)
		}
		rawReceipt, readErr := os.ReadFile(resultPath)
		if readErr != nil {
			t.Fatalf("read failure receipt: %v", readErr)
		}
		var receipt ApplyResult
		if err := json.Unmarshal(rawReceipt, &receipt); err != nil {
			t.Fatalf("unmarshal failure receipt: %v", err)
		}
		if receipt.Stage != "write_pointer" || !receipt.RollbackFailed || !strings.EqualFold(receipt.StagedDir, expectedPromotedDir) {
			t.Fatalf("expected rollbackFailed write_pointer receipt pointing at %s, got %+v", expectedPromotedDir, receipt)
		}
		if len(relaunched) != 1 || relaunched[0] != filepath.Join(installDir, "LingerX.exe") {
			t.Fatalf("expected relaunch of existing app, got %v", relaunched)
		}
	})
}

func TestApplyRestoresPreviousPointerOrFlatExeOnRelaunchFailure(t *testing.T) {
	t.Run("restores validated previous current.json", func(t *testing.T) {
		_, installDir, _, stagedDir := setupDirs(t, true)
		prevAppDir := filepath.Join(installDir, "app-0.16.7")
		if err := os.MkdirAll(prevAppDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(prevAppDir, "LingerX.exe"), []byte("prev-electron"), 0o755); err != nil {
			t.Fatal(err)
		}
		prevPtrBytes, err := MarshalCurrentPointer("0.16.7", "app-0.16.7")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(installDir, CurrentPointerFileName), prevPtrBytes, 0o644); err != nil {
			t.Fatal(err)
		}

		expectedNewExe := filepath.Join(installDir, "app-0.17.0", "LingerX.exe")
		outerLauncher := filepath.Join(installDir, "LingerX.exe")
		var relaunched []string
		deps := defaultApplyDeps()
		deps.relaunchFn = func(exePath, _ string) error {
			relaunched = append(relaunched, exePath)
			if strings.EqualFold(exePath, expectedNewExe) {
				return &os.PathError{Op: "start", Path: exePath, Err: windows.ERROR_ACCESS_DENIED}
			}
			return nil
		}

		if err := apply(context.Background(), Request{
			InstallDir:   installDir,
			StagedDir:    stagedDir,
			Version:      "0.17.0",
			SkipRegistry: true,
		}, deps); err == nil {
			t.Fatal("expected relaunch error")
		}
		gotPtrBytes, err := os.ReadFile(filepath.Join(installDir, CurrentPointerFileName))
		if err != nil {
			t.Fatalf("read restored current.json: %v", err)
		}
		gotPtr, err := ParseCurrentPointer(gotPtrBytes)
		if err != nil || gotPtr.Version != "0.16.7" || gotPtr.Dir != "app-0.16.7" {
			t.Fatalf("expected restored current.json -> app-0.16.7, got %+v (err=%v)", gotPtr, err)
		}
		if len(relaunched) != 2 || !strings.EqualFold(relaunched[0], expectedNewExe) || !strings.EqualFold(relaunched[1], outerLauncher) {
			t.Fatalf("expected relaunch attempt of new exe then fallback outer launcher, got %v", relaunched)
		}
	})

	t.Run("first-hop relaunch failure restores flat LingerX.exe and removes current.json", func(t *testing.T) {
		_, installDir, _, stagedDir := setupDirs(t, true)
		regKey := createTestRegistryKey(t, strPtr(installDir), "0.16.0")
		expectedNewExe := filepath.Join(installDir, "app-0.17.0", "LingerX.exe")
		outerExe := filepath.Join(installDir, "LingerX.exe")
		var relaunched []string
		var relaunchedOuterBytes []byte
		deps := defaultApplyDeps()
		deps.relaunchFn = func(exePath, _ string) error {
			relaunched = append(relaunched, exePath)
			if strings.EqualFold(exePath, expectedNewExe) {
				return &os.PathError{Op: "start", Path: exePath, Err: windows.ERROR_ACCESS_DENIED}
			}
			relaunchedOuterBytes, _ = os.ReadFile(exePath)
			return nil
		}

		if err := apply(context.Background(), Request{
			InstallDir:  installDir,
			StagedDir:   stagedDir,
			Version:     "0.17.0",
			RegistryKey: regKey,
		}, deps); err == nil {
			t.Fatal("expected first-hop relaunch error")
		}
		if _, statErr := os.Lstat(filepath.Join(installDir, CurrentPointerFileName)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected first-hop current.json removed, statErr=%v", statErr)
		}
		if string(relaunchedOuterBytes) != "old-flat-linger" {
			t.Fatalf("expected restored flat LingerX.exe at fallback relaunch, got %q", string(relaunchedOuterBytes))
		}
		if _, statErr := os.Stat(filepath.Join(installDir, "ffmpeg.dll")); statErr != nil {
			t.Fatalf("legacy flat ffmpeg.dll must remain intact after first-hop relaunch failure: %v", statErr)
		}
		if got := readTestRegistryVersion(t, regKey); got != "0.16.0" {
			t.Fatalf("DisplayVersion = %q, want 0.16.0", got)
		}
		if len(relaunched) != 2 || !strings.EqualFold(relaunched[0], expectedNewExe) || !strings.EqualFold(relaunched[1], outerExe) {
			t.Fatalf("expected relaunch attempt of new exe then restored flat exe, got %v", relaunched)
		}
	})

	t.Run("repairs corrupt prior current.json to verified older app-* directory", func(t *testing.T) {
		_, installDir, _, stagedDir := setupDirs(t, true)
		olderDir := filepath.Join(installDir, "app-0.16.7")
		if err := os.MkdirAll(olderDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(olderDir, "LingerX.exe"), []byte("older-0.16.7"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(installDir, CurrentPointerFileName), []byte(`{"schema":1,"version":"0.15.0","dir":"app-0.15.0"}`), 0o644); err != nil {
			t.Fatal(err)
		}

		expectedNewExe := filepath.Join(installDir, "app-0.17.0", "LingerX.exe")
		outerLauncher := filepath.Join(installDir, "LingerX.exe")
		var relaunched []string
		deps := defaultApplyDeps()
		deps.relaunchFn = func(exePath, _ string) error {
			relaunched = append(relaunched, exePath)
			if strings.EqualFold(exePath, expectedNewExe) {
				return &os.PathError{Op: "start", Path: exePath, Err: windows.ERROR_ACCESS_DENIED}
			}
			return nil
		}

		if err := apply(context.Background(), Request{
			InstallDir:   installDir,
			StagedDir:    stagedDir,
			Version:      "0.17.0",
			SkipRegistry: true,
		}, deps); err == nil {
			t.Fatal("expected relaunch error")
		}
		ptrBytes, err := os.ReadFile(filepath.Join(installDir, CurrentPointerFileName))
		if err != nil {
			t.Fatalf("read repaired current.json: %v", err)
		}
		ptr, err := ParseCurrentPointer(ptrBytes)
		if err != nil || ptr.Version != "0.16.7" || ptr.Dir != "app-0.16.7" {
			t.Fatalf("expected repaired current.json -> app-0.16.7, got %+v (err=%v)", ptr, err)
		}
		if len(relaunched) != 2 || !strings.EqualFold(relaunched[0], expectedNewExe) || !strings.EqualFold(relaunched[1], outerLauncher) {
			t.Fatalf("expected relaunch attempt of new exe then outer launcher, got %v", relaunched)
		}
	})

	t.Run("does not invoke thin launcher into failed version when no older app-* directory exists", func(t *testing.T) {
		_, installDir, _, stagedDir := setupDirs(t, true)
		if err := os.WriteFile(filepath.Join(installDir, "LingerX.exe"), []byte("thin-launcher-0.17.0"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(installDir, CurrentPointerFileName), []byte(`{corrupt`), 0o644); err != nil {
			t.Fatal(err)
		}

		expectedNewExe := filepath.Join(installDir, "app-0.17.0", "LingerX.exe")
		var relaunched []string
		deps := defaultApplyDeps()
		deps.relaunchFn = func(exePath, _ string) error {
			relaunched = append(relaunched, exePath)
			return &os.PathError{Op: "start", Path: exePath, Err: windows.ERROR_ACCESS_DENIED}
		}

		if err := apply(context.Background(), Request{
			InstallDir:   installDir,
			StagedDir:    stagedDir,
			Version:      "0.17.0",
			SkipRegistry: true,
		}, deps); err == nil {
			t.Fatal("expected relaunch error")
		}
		if _, statErr := os.Lstat(filepath.Join(installDir, CurrentPointerFileName)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected current.json removed when no valid older dir exists, statErr=%v", statErr)
		}
		if len(relaunched) != 1 || !strings.EqualFold(relaunched[0], expectedNewExe) {
			t.Fatalf("must not invoke thin launcher into failed version; got relaunches=%v", relaunched)
		}
	})
}

func TestApplyRejectsTamperedStagedTreeBeforePromotion(t *testing.T) {
	_, installDir, wrapperDir, stagedDir := setupDirs(t, true)
	expectedTreeHash, err := ComputeStagedTreeSHA256(stagedDir, verifyDirNoReparse, openRegularFileForReadNoReparse)
	if err != nil {
		t.Fatalf("ComputeStagedTreeSHA256 failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(stagedDir, "LingerX.exe"), []byte("tampered-binary"), 0o755); err != nil {
		t.Fatal(err)
	}

	var relaunched []string
	deps := defaultApplyDeps()
	deps.relaunchFn = func(exePath, _ string) error {
		relaunched = append(relaunched, exePath)
		return nil
	}

	err = apply(context.Background(), Request{
		InstallDir:       installDir,
		StagedDir:        stagedDir,
		Version:          "0.17.0",
		SkipRegistry:     true,
		StagedTreeSHA256: strings.ToUpper(expectedTreeHash),
	}, deps)
	if err == nil {
		t.Fatal("expected staged tree integrity mismatch error")
	}
	if _, statErr := os.Stat(filepath.Join(installDir, "app-0.17.0")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("tampered staged directory must not be promoted, statErr=%v", statErr)
	}
	if _, statErr := os.Lstat(stagedDir); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("tampered stagedDir must be removed to prevent relaunch loop, statErr=%v", statErr)
	}
	if _, statErr := os.Lstat(wrapperDir); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("empty wrapperDir must be removed after stagedDir cleanup, statErr=%v", statErr)
	}
	if len(relaunched) != 1 || !strings.EqualFold(relaunched[0], filepath.Join(installDir, "LingerX.exe")) {
		t.Fatalf("expected relaunch of existing app after integrity mismatch, got %v", relaunched)
	}
}

func TestApplyVerifyStagedTreeTransientLockRetryAndPreservation(t *testing.T) {
	t.Run("retries transient sharing violation and promotes once unlocked", func(t *testing.T) {
		_, installDir, _, stagedDir := setupDirs(t, true)
		expectedTreeHash, err := ComputeStagedTreeSHA256(stagedDir, verifyDirNoReparse, openRegularFileForReadNoReparse)
		if err != nil {
			t.Fatalf("ComputeStagedTreeSHA256 failed: %v", err)
		}

		attempts := 0
		deps := defaultApplyDeps()
		deps.verifyTimeout = 500 * time.Millisecond
		deps.retryInterval = 10 * time.Millisecond
		deps.computeTreeHashFn = func(rootDir string) (string, error) {
			attempts++
			if attempts < 3 {
				return "", &os.PathError{Op: "open", Path: filepath.Join(rootDir, "LingerX.exe"), Err: windows.ERROR_SHARING_VIOLATION}
			}
			return ComputeStagedTreeSHA256(rootDir, verifyDirNoReparse, openRegularFileForReadNoReparse)
		}

		err = apply(context.Background(), Request{
			InstallDir:       installDir,
			StagedDir:        stagedDir,
			Version:          "0.17.0",
			SkipRegistry:     true,
			Relaunch:         boolPtr(false),
			StagedTreeSHA256: expectedTreeHash,
		}, deps)
		if err != nil {
			t.Fatalf("expected apply to succeed after transient lock clears, got: %v", err)
		}
		if attempts != 3 {
			t.Fatalf("expected 3 verification attempts, got %d", attempts)
		}
		gotExe, readErr := os.ReadFile(filepath.Join(installDir, "app-0.17.0", "LingerX.exe"))
		if readErr != nil || string(gotExe) != "new-electron-0.17.0" {
			t.Fatalf("expected promoted app-0.17.0/LingerX.exe, got %q (err=%v)", string(gotExe), readErr)
		}
	})

	t.Run("preserves stagedDir and probes lockers when transient lock persists", func(t *testing.T) {
		for _, tc := range []struct {
			name    string
			lockErr error
		}{
			{name: "sharing_violation", lockErr: windows.ERROR_SHARING_VIOLATION},
			{name: "lock_violation", lockErr: windows.ERROR_LOCK_VIOLATION},
			{name: "access_denied", lockErr: windows.ERROR_ACCESS_DENIED},
		} {
			t.Run(tc.name, func(t *testing.T) {
				_, installDir, wrapperDir, stagedDir := setupDirs(t, true)
				expectedTreeHash, err := ComputeStagedTreeSHA256(stagedDir, verifyDirNoReparse, openRegularFileForReadNoReparse)
				if err != nil {
					t.Fatalf("ComputeStagedTreeSHA256 failed: %v", err)
				}

				attempts := 0
				var probedPaths []string
				var relaunched []string
				deps := defaultApplyDeps()
				deps.verifyTimeout = 45 * time.Millisecond
				deps.retryInterval = 10 * time.Millisecond
				deps.computeTreeHashFn = func(rootDir string) (string, error) {
					attempts++
					return "", &os.PathError{Op: "open", Path: filepath.Join(rootDir, "LingerX.exe"), Err: tc.lockErr}
				}
				deps.findLockingProcessesFn = func(paths []string) ([]LockingProcess, error) {
					probedPaths = append([]string(nil), paths...)
					return []LockingProcess{{PID: 4242, AppName: "Antimalware Service Executable"}}, nil
				}
				deps.relaunchFn = func(exePath, _ string) error {
					relaunched = append(relaunched, exePath)
					return nil
				}

				err = apply(context.Background(), Request{
					InstallDir:       installDir,
					StagedDir:        stagedDir,
					Version:          "0.17.0",
					SkipRegistry:     true,
					StagedTreeSHA256: expectedTreeHash,
				}, deps)
				if err == nil || !errors.Is(err, tc.lockErr) {
					t.Fatalf("expected wrapped %v error, got: %v", tc.lockErr, err)
				}
				if attempts < 2 {
					t.Fatalf("expected bounded retries on transient lock, got attempts=%d", attempts)
				}
				if _, statErr := os.Stat(filepath.Join(stagedDir, "LingerX.exe")); statErr != nil {
					t.Fatalf("stagedDir must be preserved after transient lock exhaustion: %v", statErr)
				}
				if _, statErr := os.Stat(wrapperDir); statErr != nil {
					t.Fatalf("wrapperDir must remain intact when stagedDir is preserved: %v", statErr)
				}
				if _, statErr := os.Stat(filepath.Join(installDir, "app-0.17.0")); !errors.Is(statErr, os.ErrNotExist) {
					t.Fatalf("locked staged update must not be promoted, statErr=%v", statErr)
				}
				if len(probedPaths) == 0 {
					t.Fatal("expected locking process probe on stagedDir files")
				}
				if len(relaunched) != 1 || !strings.EqualFold(relaunched[0], filepath.Join(installDir, "LingerX.exe")) {
					t.Fatalf("expected relaunch of existing app after lock failure, got %v", relaunched)
				}
			})
		}
	})

	t.Run("discards stagedDir immediately without retry on missing file error", func(t *testing.T) {
		_, installDir, wrapperDir, stagedDir := setupDirs(t, true)
		expectedTreeHash, err := ComputeStagedTreeSHA256(stagedDir, verifyDirNoReparse, openRegularFileForReadNoReparse)
		if err != nil {
			t.Fatalf("ComputeStagedTreeSHA256 failed: %v", err)
		}

		attempts := 0
		deps := defaultApplyDeps()
		deps.verifyTimeout = 200 * time.Millisecond
		deps.retryInterval = 10 * time.Millisecond
		deps.computeTreeHashFn = func(rootDir string) (string, error) {
			attempts++
			return "", &os.PathError{Op: "open", Path: filepath.Join(rootDir, "missing.dll"), Err: windows.ERROR_FILE_NOT_FOUND}
		}

		err = apply(context.Background(), Request{
			InstallDir:       installDir,
			StagedDir:        stagedDir,
			Version:          "0.17.0",
			SkipRegistry:     true,
			Relaunch:         boolPtr(false),
			StagedTreeSHA256: expectedTreeHash,
		}, deps)
		if err == nil {
			t.Fatal("expected missing file error")
		}
		if attempts != 1 {
			t.Fatalf("expected zero retries on non-transient integrity error, got attempts=%d", attempts)
		}
		if _, statErr := os.Lstat(stagedDir); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("corrupt stagedDir must be removed, statErr=%v", statErr)
		}
		if _, statErr := os.Lstat(wrapperDir); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("empty wrapperDir must be removed, statErr=%v", statErr)
		}
	})
}

func TestApplyVerifyStagedTransientLockReceiptClassification(t *testing.T) {
	cases := []struct {
		name              string
		computeErr        error
		tamper            bool
		lockers           []LockingProcess
		wantCode          string
		wantRetainedStage bool
	}{
		{
			name:              "sharing violation with lockers classifies as locked and retains stagedDir",
			computeErr:        windows.ERROR_SHARING_VIOLATION,
			lockers:           []LockingProcess{{PID: 5150, AppName: "Windows Defender"}},
			wantCode:          "locked",
			wantRetainedStage: true,
		},
		{
			name:              "access denied with lockers classifies as locked and retains stagedDir",
			computeErr:        windows.ERROR_ACCESS_DENIED,
			lockers:           []LockingProcess{{PID: 6160, AppName: "Security Scanner"}},
			wantCode:          "locked",
			wantRetainedStage: true,
		},
		{
			name:              "pure access denied without lockers classifies as permission and retains stagedDir",
			computeErr:        windows.ERROR_ACCESS_DENIED,
			lockers:           nil,
			wantCode:          "permission",
			wantRetainedStage: true,
		},
		{
			name:              "integrity mismatch discards stagedDir and omits retainedDir from receipt",
			tamper:            true,
			wantCode:          "unknown",
			wantRetainedStage: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, installDir, _, stagedDir := setupDirs(t, true)
			resultPath := filepath.Join(t.TempDir(), ApplyResultFileName)
			lockedNonBinary := filepath.Join(stagedDir, "resources", "manifest.json")
			if err := os.MkdirAll(filepath.Dir(lockedNonBinary), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(lockedNonBinary, []byte(`{"ok":true}`), 0o644); err != nil {
				t.Fatal(err)
			}
			expectedTreeHash, err := ComputeStagedTreeSHA256(stagedDir, verifyDirNoReparse, openRegularFileForReadNoReparse)
			if err != nil {
				t.Fatalf("ComputeStagedTreeSHA256 failed: %v", err)
			}
			if tc.tamper {
				if err := os.WriteFile(filepath.Join(stagedDir, "LingerX.exe"), []byte("tampered"), 0o755); err != nil {
					t.Fatal(err)
				}
			}

			deps := defaultApplyDeps()
			deps.verifyTimeout = 35 * time.Millisecond
			deps.retryInterval = 10 * time.Millisecond
			deps.relaunchFn = func(_, _ string) error { return nil }
			if tc.computeErr != nil {
				deps.computeTreeHashFn = func(_ string) (string, error) {
					return "", &os.PathError{Op: "open", Path: lockedNonBinary, Err: tc.computeErr}
				}
			}
			var probedFiles []string
			deps.findLockingProcessesFn = func(files []string) ([]LockingProcess, error) {
				probedFiles = append([]string(nil), files...)
				return tc.lockers, nil
			}

			err = apply(context.Background(), Request{
				InstallDir:       installDir,
				StagedDir:        stagedDir,
				Version:          "0.17.0",
				SkipRegistry:     true,
				ResultPath:       resultPath,
				StagedTreeSHA256: expectedTreeHash,
			}, deps)
			if err == nil {
				t.Fatal("expected verify_staged failure")
			}

			rawReceipt, readErr := os.ReadFile(resultPath)
			if readErr != nil {
				t.Fatalf("read failure receipt: %v", readErr)
			}
			var receipt ApplyResult
			if err := json.Unmarshal(rawReceipt, &receipt); err != nil {
				t.Fatalf("unmarshal failure receipt: %v", err)
			}
			if receipt.Stage != "verify_staged" || receipt.ErrorCode != tc.wantCode {
				t.Fatalf("receipt stage=%q errorCode=%q, want verify_staged / %q (full=%+v)", receipt.Stage, receipt.ErrorCode, tc.wantCode, receipt)
			}
			if tc.computeErr != nil {
				if len(probedFiles) == 0 || !strings.EqualFold(filepath.Clean(probedFiles[0]), filepath.Clean(lockedNonBinary)) {
					t.Fatalf("findLockingProcessesFn probedFiles=%v, want failing non-binary file %q prepended first", probedFiles, lockedNonBinary)
				}
			}
			if len(receipt.LockingProcesses) != len(tc.lockers) {
				t.Fatalf("receipt lockingProcesses=%+v, want %+v", receipt.LockingProcesses, tc.lockers)
			}
			if tc.wantRetainedStage {
				if !strings.EqualFold(receipt.StagedDir, stagedDir) {
					t.Fatalf("receipt stagedDir=%q, want preserved %q", receipt.StagedDir, stagedDir)
				}
				if _, statErr := os.Stat(filepath.Join(stagedDir, "LingerX.exe")); statErr != nil {
					t.Fatalf("stagedDir must remain on disk: %v", statErr)
				}
			} else {
				if receipt.StagedDir != "" {
					t.Fatalf("receipt stagedDir=%q, want empty when stagedDir was discarded", receipt.StagedDir)
				}
				if _, statErr := os.Lstat(stagedDir); !errors.Is(statErr, os.ErrNotExist) {
					t.Fatalf("corrupt stagedDir must be discarded, statErr=%v", statErr)
				}
			}
		})
	}
}

func TestApplyDirectSiblingLayoutAndSkipRegistry(t *testing.T) {
	_, installDir, _, stagedDir := setupDirs(t, false)
	err := Apply(context.Background(), Request{
		InstallDir:   installDir,
		StagedDir:    stagedDir,
		Version:      "0.17.0-rc.1",
		SkipRegistry: true,
		Relaunch:     boolPtr(false),
	})
	if err != nil {
		t.Fatalf("Apply direct sibling failed: %v", err)
	}
	gotExe, err := os.ReadFile(filepath.Join(installDir, "app-0.17.0-rc.1", "LingerX.exe"))
	if err != nil || string(gotExe) != "new-electron-0.17.0" {
		t.Fatalf("expected versioned LingerX.exe, got %q (err=%v)", string(gotExe), err)
	}
}

func TestWinUpdateHelperSleep(t *testing.T) {
	if os.Getenv("GO_WANT_WINUPDATE_SLEEP") != "1" {
		return
	}
	// ratchet-ok: real child process hold time so Win32 WaitForSingleObject parent-exit wait can be verified
	time.Sleep(400 * time.Millisecond)
	os.Exit(0)
}

func TestApplyWaitsForRealParentProcessExit(t *testing.T) {
	_, installDir, _, stagedDir := setupDirs(t, true)
	cmd := exec.Command(os.Args[0], "-test.run=^TestWinUpdateHelperSleep$")
	cmd.Env = append(os.Environ(), "GO_WANT_WINUPDATE_SLEEP=1")
	if err := cmd.Start(); err != nil {
		t.Fatalf("start helper child: %v", err)
	}
	var waitOnce sync.Once
	reap := func() {
		waitOnce.Do(func() {
			_ = cmd.Wait()
		})
	}
	defer reap()

	started := time.Now()
	err := Apply(context.Background(), Request{
		ParentPID:    cmd.Process.Pid,
		InstallDir:   installDir,
		StagedDir:    stagedDir,
		Version:      "0.17.0",
		SkipRegistry: true,
		Relaunch:     boolPtr(false),
	})
	elapsed := time.Since(started)
	reap()

	if err != nil {
		t.Fatalf("Apply with ParentPID failed: %v", err)
	}
	// ratchet-ok: real Win32 child process exit-wait lower-bound check against 400ms helper process
	if elapsed < 250*time.Millisecond {
		t.Fatalf("expected Apply to wait for child process exit, returned in %s", elapsed)
	}
}

func TestApplyRegistryGuards(t *testing.T) {
	t.Run("updates DisplayVersion when InstallLocation has trailing backslash, mixed case, and quotes", func(t *testing.T) {
		_, installDir, _, stagedDir := setupDirs(t, true)
		formatted := fmt.Sprintf(` "%s\" `, strings.ToUpper(installDir))
		regKey := createTestRegistryKey(t, strPtr(formatted), "0.16.0")

		err := Apply(context.Background(), Request{
			InstallDir:  installDir,
			StagedDir:   stagedDir,
			Version:     "0.17.0",
			RegistryKey: regKey,
			Relaunch:    boolPtr(false),
		})
		if err != nil {
			t.Fatalf("Apply failed: %v", err)
		}
		if got := readTestRegistryVersion(t, regKey); got != "0.17.0" {
			t.Fatalf("DisplayVersion = %q, want 0.17.0", got)
		}
	})

	t.Run("does not overwrite DisplayVersion when InstallLocation mismatches", func(t *testing.T) {
		_, installDir, _, stagedDir := setupDirs(t, true)
		otherLocation := filepath.Join(t.TempDir(), "OtherInstall")
		regKey := createTestRegistryKey(t, strPtr(otherLocation), "0.16.0")

		err := Apply(context.Background(), Request{
			InstallDir:  installDir,
			StagedDir:   stagedDir,
			Version:     "0.17.0",
			RegistryKey: regKey,
			Relaunch:    boolPtr(false),
		})
		if err != nil {
			t.Fatalf("Apply failed: %v", err)
		}
		if got := readTestRegistryVersion(t, regKey); got != "0.16.0" {
			t.Fatalf("DisplayVersion was overwritten despite InstallLocation mismatch: got %q", got)
		}
	})
	t.Run("does not create a missing registry key", func(t *testing.T) {
		_, installDir, _, stagedDir := setupDirs(t, true)
		missingKey := fmt.Sprintf(`Software\LingerTest\Missing-%s`, uuid.NewString())
		t.Cleanup(func() {
			_ = registry.DeleteKey(registry.CURRENT_USER, missingKey)
			_ = registry.DeleteKey(registry.CURRENT_USER, `Software\LingerTest`)
		})

		err := Apply(context.Background(), Request{
			InstallDir:  installDir,
			StagedDir:   stagedDir,
			Version:     "0.17.0",
			RegistryKey: missingKey,
			Relaunch:    boolPtr(false),
		})
		if err != nil {
			t.Fatalf("Apply failed: %v", err)
		}
		key, openErr := registry.OpenKey(registry.CURRENT_USER, missingKey, registry.QUERY_VALUE)
		if openErr == nil {
			_ = key.Close()
			t.Fatalf("expected missing key %s not to be created", missingKey)
		}
	})
}

func TestApplySecurityRejections(t *testing.T) {
	t.Run("rejects UNC, relative, root, wrong parent, nested overlap, missing exe/launcher, bad version, and unsafe logPath", func(t *testing.T) {
		_, installDir, wrapperDir, stagedDir := setupDirs(t, true)
		wrongParent := filepath.Join(t.TempDir(), "Elsewhere", ".LingerX-update-0.17.0", "Linger")
		if err := os.MkdirAll(filepath.Join(wrongParent, "resources", "launcher"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(wrongParent, "LingerX.exe"), []byte("x"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(wrongParent, "resources", "launcher", "LingerX.exe"), []byte("launcher"), 0o755); err != nil {
			t.Fatal(err)
		}

		noPrefixStaged := filepath.Join(filepath.Dir(installDir), "OtherStage")
		if err := os.MkdirAll(filepath.Join(noPrefixStaged, "resources", "launcher"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(noPrefixStaged, "LingerX.exe"), []byte("x"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(noPrefixStaged, "resources", "launcher", "LingerX.exe"), []byte("launcher"), 0o755); err != nil {
			t.Fatal(err)
		}

		missingExeStage := filepath.Join(filepath.Dir(installDir), ".LingerX-update-0.18.0", "Linger")
		if err := os.MkdirAll(filepath.Join(missingExeStage, "resources", "launcher"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(missingExeStage, "resources", "launcher", "LingerX.exe"), []byte("launcher"), 0o755); err != nil {
			t.Fatal(err)
		}

		missingLauncherStage := filepath.Join(filepath.Dir(installDir), ".LingerX-update-0.18.1", "Linger")
		if err := os.MkdirAll(missingLauncherStage, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(missingLauncherStage, "LingerX.exe"), []byte("exe"), 0o755); err != nil {
			t.Fatal(err)
		}

		stagedInsideInstall := filepath.Join(installDir, ".LingerX-update-0.19.0")
		if err := os.MkdirAll(filepath.Join(stagedInsideInstall, "resources", "launcher"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(stagedInsideInstall, "LingerX.exe"), []byte("x"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(stagedInsideInstall, "resources", "launcher", "LingerX.exe"), []byte("launcher"), 0o755); err != nil {
			t.Fatal(err)
		}

		missingInstallExeParent := filepath.Join(t.TempDir(), "MissingInstallExe")
		missingInstallExeDir := filepath.Join(missingInstallExeParent, "Linger")
		missingInstallExeStaged := filepath.Join(missingInstallExeParent, ".LingerX-update-0.17.0", "Linger")
		if err := os.MkdirAll(missingInstallExeDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(missingInstallExeStaged, "resources", "launcher"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(missingInstallExeStaged, "LingerX.exe"), []byte("new"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(missingInstallExeStaged, "resources", "launcher", "LingerX.exe"), []byte("launcher"), 0o755); err != nil {
			t.Fatal(err)
		}

		cases := []struct {
			name string
			req  Request
		}{
			{
				name: "UNC installDir",
				req: Request{
					InstallDir: `\\server\share\Linger`,
					StagedDir:  `\\server\share\.LingerX-update-0.17.0\Linger`,
					Version:    "0.17.0",
				},
			},
			{
				name: "relative path",
				req: Request{
					InstallDir: `Linger`,
					StagedDir:  `.LingerX-update-0.17.0\Linger`,
					Version:    "0.17.0",
				},
			},
			{
				name: "wrong parent",
				req: Request{
					InstallDir: installDir,
					StagedDir:  wrongParent,
					Version:    "0.17.0",
				},
			},
			{
				name: "stagedDir inside installDir",
				req: Request{
					InstallDir: installDir,
					StagedDir:  stagedInsideInstall,
					Version:    "0.19.0",
				},
			},
			{
				name: "missing staged prefix",
				req: Request{
					InstallDir: installDir,
					StagedDir:  noPrefixStaged,
					Version:    "0.17.0",
				},
			},
			{
				name: "missing installDir LingerX.exe",
				req: Request{
					InstallDir: missingInstallExeDir,
					StagedDir:  missingInstallExeStaged,
					Version:    "0.17.0",
				},
			},
			{
				name: "missing LingerX.exe",
				req: Request{
					InstallDir: installDir,
					StagedDir:  missingExeStage,
					Version:    "0.18.0",
				},
			},
			{
				name: "missing bundled thin launcher",
				req: Request{
					InstallDir: installDir,
					StagedDir:  missingLauncherStage,
					Version:    "0.18.1",
				},
			},
			{
				name: "invalid version",
				req: Request{
					InstallDir: installDir,
					StagedDir:  stagedDir,
					Version:    "0.17",
				},
			},
			{
				name: "version with whitespace",
				req: Request{
					InstallDir: installDir,
					StagedDir:  stagedDir,
					Version:    "0.17.0;evil",
				},
			},
			{
				name: "logPath inside installDir",
				req: Request{
					InstallDir: installDir,
					StagedDir:  stagedDir,
					Version:    "0.17.0",
					LogPath:    filepath.Join(installDir, "apply.log"),
				},
			},
			{
				name: "logPath inside stagedDir",
				req: Request{
					InstallDir: installDir,
					StagedDir:  stagedDir,
					Version:    "0.17.0",
					LogPath:    filepath.Join(stagedDir, "apply.log"),
				},
			},
			{
				name: "logPath inside wrapperDir",
				req: Request{
					InstallDir: installDir,
					StagedDir:  stagedDir,
					Version:    "0.17.0",
					LogPath:    filepath.Join(wrapperDir, "apply.log"),
				},
			},
		}

		for _, tc := range cases {
			tc.req.SkipRegistry = true
			tc.req.Relaunch = boolPtr(false)
			if err := Apply(context.Background(), tc.req); err == nil {
				t.Errorf("%s: expected rejection, got nil", tc.name)
			}
		}

		// Verify installDir was never mutated by any rejected request.
		gotExe, err := os.ReadFile(filepath.Join(installDir, "LingerX.exe"))
		if err != nil || string(gotExe) != "old-flat-linger" {
			t.Fatalf("installDir mutated after rejections: %q (err=%v)", string(gotExe), err)
		}
	})

	t.Run("rejects NTFS directory junctions on installDir, stagedDir, and wrapperDir", func(t *testing.T) {
		mkJunction := func(link, target string) {
			t.Helper()
			out, err := exec.Command("cmd.exe", "/c", "mklink", "/J", link, target).CombinedOutput()
			if err != nil {
				t.Fatalf("mklink /J %s -> %s failed: %v (%s)", link, target, err, string(out))
			}
		}

		// 1. Junction at installDir.
		root1 := filepath.Join(t.TempDir(), "Programs")
		realTarget1 := filepath.Join(t.TempDir(), "RealInstall")
		if err := os.MkdirAll(root1, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(realTarget1, 0o755); err != nil {
			t.Fatal(err)
		}
		jInstall := filepath.Join(root1, "Linger")
		mkJunction(jInstall, realTarget1)
		s1 := filepath.Join(root1, ".LingerX-update-0.17.0", "Linger")
		if err := os.MkdirAll(filepath.Join(s1, "resources", "launcher"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(s1, "LingerX.exe"), []byte("new"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(s1, "resources", "launcher", "LingerX.exe"), []byte("launcher"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := Apply(context.Background(), Request{
			InstallDir:   jInstall,
			StagedDir:    s1,
			Version:      "0.17.0",
			SkipRegistry: true,
			Relaunch:     boolPtr(false),
		}); err == nil || !strings.Contains(err.Error(), "reparse") {
			t.Fatalf("expected reparse error for junction installDir, got %v", err)
		}

		// 2. Junction at stagedDir.
		parent2, install2, _, _ := setupDirs(t, false)
		realStaged2 := filepath.Join(t.TempDir(), "RealStaged")
		if err := os.MkdirAll(filepath.Join(realStaged2, "resources", "launcher"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(realStaged2, "LingerX.exe"), []byte("new"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(realStaged2, "resources", "launcher", "LingerX.exe"), []byte("launcher"), 0o755); err != nil {
			t.Fatal(err)
		}
		jStaged := filepath.Join(parent2, ".LingerX-update-0.17.1")
		mkJunction(jStaged, realStaged2)
		if err := Apply(context.Background(), Request{
			InstallDir:   install2,
			StagedDir:    jStaged,
			Version:      "0.17.1",
			SkipRegistry: true,
			Relaunch:     boolPtr(false),
		}); err == nil || !strings.Contains(err.Error(), "reparse") {
			t.Fatalf("expected reparse error for junction stagedDir, got %v", err)
		}

		// 3. Junction at wrapperDir.
		parent3, install3, _, _ := setupDirs(t, false)
		realWrapper3 := filepath.Join(t.TempDir(), "RealWrapper")
		if err := os.MkdirAll(filepath.Join(realWrapper3, "Linger", "resources", "launcher"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(realWrapper3, "Linger", "LingerX.exe"), []byte("new"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(realWrapper3, "Linger", "resources", "launcher", "LingerX.exe"), []byte("launcher"), 0o755); err != nil {
			t.Fatal(err)
		}
		jWrapper := filepath.Join(parent3, ".LingerX-update-0.17.2")
		mkJunction(jWrapper, realWrapper3)
		if err := Apply(context.Background(), Request{
			InstallDir:   install3,
			StagedDir:    filepath.Join(jWrapper, "Linger"),
			Version:      "0.17.2",
			SkipRegistry: true,
			Relaunch:     boolPtr(false),
		}); err == nil || !strings.Contains(err.Error(), "reparse") {
			t.Fatalf("expected reparse error for junction wrapperDir, got %v", err)
		}
	})
}

func TestApplyConfigFileRemovesFileAndRejectsUnknownFields(t *testing.T) {
	_, installDir, _, stagedDir := setupDirs(t, true)
	cfgDir := t.TempDir()
	t.Chdir(t.TempDir())

	badCfg := filepath.Join(cfgDir, "bad.json")
	if err := os.WriteFile(badCfg, []byte(`{"installDir":"C:\\x","unknownField":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := ApplyConfigFile(context.Background(), badCfg); err == nil {
		t.Fatal("expected ApplyConfigFile to reject unknown field")
	}
	if _, err := os.Lstat(badCfg); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected bad config file to be removed, err=%v", err)
	}

	goodCfg := filepath.Join(cfgDir, "good.json")
	payload, err := json.Marshal(Request{
		InstallDir:   installDir,
		StagedDir:    stagedDir,
		Version:      "0.17.0",
		SkipRegistry: true,
		Relaunch:     boolPtr(false),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(goodCfg, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := ApplyConfigFile(context.Background(), goodCfg); err != nil {
		t.Fatalf("ApplyConfigFile failed: %v", err)
	}
	if _, err := os.Lstat(goodCfg); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected good config file to be removed, err=%v", err)
	}
	gotExe, err := os.ReadFile(filepath.Join(installDir, "app-0.17.0", "LingerX.exe"))
	if err != nil || string(gotExe) != "new-electron-0.17.0" {
		t.Fatalf("expected versioned LingerX.exe, got %q (err=%v)", string(gotExe), err)
	}
}

func TestApplyProtectsActiveSameVersionDirWhenPromoteFails(t *testing.T) {
	_, installDir, _, stagedDir := setupDirs(t, true)
	activeDir := filepath.Join(installDir, "app-0.17.0")
	if err := os.MkdirAll(activeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(activeDir, "LingerX.exe"), []byte("working-0.17.0"), 0o755); err != nil {
		t.Fatal(err)
	}
	ptrBytes, err := MarshalCurrentPointer("0.17.0", "app-0.17.0")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(installDir, CurrentPointerFileName), ptrBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	var relaunched []string
	deps := defaultApplyDeps()
	deps.promoteTimeout = 50 * time.Millisecond
	deps.retryInterval = 10 * time.Millisecond
	deps.renameFn = func(_, _ string) error { return errors.New("injected promote failure") }
	deps.relaunchFn = func(exePath, _ string) error {
		relaunched = append(relaunched, exePath)
		return nil
	}

	if err := apply(context.Background(), Request{
		InstallDir:   installDir,
		StagedDir:    stagedDir,
		Version:      "0.17.0",
		SkipRegistry: true,
	}, deps); err == nil {
		t.Fatal("expected promote error")
	}

	// Working app-0.17.0 must remain completely intact!
	gotExe, err := os.ReadFile(filepath.Join(activeDir, "LingerX.exe"))
	if err != nil || string(gotExe) != "working-0.17.0" {
		t.Fatalf("active same-version app-0.17.0 was destroyed: got %q (err=%v)", string(gotExe), err)
	}
	if len(relaunched) != 1 || !strings.EqualFold(relaunched[0], filepath.Join(installDir, "LingerX.exe")) {
		t.Fatalf("expected existing app relaunched, got %v", relaunched)
	}
}

func TestApplyFirstHopQuitTimeUsesExtendedSwapTimeoutAndRollsBackOnFailure(t *testing.T) {
	t.Run("uses extended first-hop timeout and succeeds once outer exe unlocks", func(t *testing.T) {
		_, installDir, _, stagedDir := setupDirs(t, true)
		outerExe := filepath.Join(installDir, "LingerX.exe")
		attempts := 0
		deps := defaultApplyDeps()
		deps.launcherSwapTimeout = 0
		deps.firstHopLauncherSwapTimeout = 300 * time.Millisecond
		deps.retryInterval = 20 * time.Millisecond
		deps.renameFn = func(from, to string) error {
			if strings.EqualFold(from, outerExe) {
				attempts++
				if attempts < 3 {
					return windows.ERROR_SHARING_VIOLATION
				}
			}
			return os.Rename(from, to)
		}

		if err := apply(context.Background(), Request{
			InstallDir:   installDir,
			StagedDir:    stagedDir,
			Version:      "0.17.0",
			SkipRegistry: true,
			Relaunch:     boolPtr(false),
		}, deps); err != nil {
			t.Fatalf("expected first-hop quit-time apply to retry past launcherSwapTimeout and succeed, got: %v", err)
		}
		if attempts < 3 {
			t.Fatalf("expected at least 3 swap attempts using extended first-hop timeout, got %d", attempts)
		}
		outerBytes, err := os.ReadFile(outerExe)
		if err != nil || string(outerBytes) != "thin-launcher-0.17.0" {
			t.Fatalf("expected outer thin launcher installed, got %q (err=%v)", string(outerBytes), err)
		}
	})

	t.Run("fails closed and rolls back current.json and stagedDir on first-hop quit-time swap timeout", func(t *testing.T) {
		_, installDir, wrapperDir, stagedDir := setupDirs(t, true)
		outerExe := filepath.Join(installDir, "LingerX.exe")
		resultPath := filepath.Join(t.TempDir(), "update-apply-result.json")
		deps := defaultApplyDeps()
		deps.launcherSwapTimeout = 20 * time.Millisecond
		deps.firstHopLauncherSwapTimeout = 60 * time.Millisecond
		deps.retryInterval = 20 * time.Millisecond
		deps.findLockingProcessesFn = func(_ []string) ([]LockingProcess, error) {
			return []LockingProcess{{PID: 9001, AppName: "LingerX.exe"}}, nil
		}
		deps.renameFn = func(from, to string) error {
			if strings.EqualFold(from, outerExe) {
				return windows.ERROR_SHARING_VIOLATION
			}
			return os.Rename(from, to)
		}

		err := apply(context.Background(), Request{
			InstallDir:   installDir,
			StagedDir:    stagedDir,
			Version:      "0.17.0",
			SkipRegistry: true,
			Relaunch:     boolPtr(false),
			ResultPath:   resultPath,
		}, deps)
		if err == nil {
			t.Fatal("expected first-hop quit-time apply to fail closed when outer LingerX.exe stays locked")
		}
		receiptBytes, readReceiptErr := os.ReadFile(resultPath)
		if readReceiptErr != nil {
			t.Fatalf("expected failure receipt at %s: %v", resultPath, readReceiptErr)
		}
		var receipt ApplyResult
		if unmarshalErr := json.Unmarshal(receiptBytes, &receipt); unmarshalErr != nil {
			t.Fatalf("unmarshal failure receipt: %v", unmarshalErr)
		}
		if receipt.Stage != "launcher_swap" || receipt.ErrorCode != "locked" || !strings.EqualFold(receipt.StagedDir, stagedDir) || receipt.RollbackFailed {
			t.Fatalf("unexpected launcher_swap receipt: %+v", receipt)
		}
		if _, statErr := os.Lstat(filepath.Join(installDir, CurrentPointerFileName)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected current.json removed on rollback, statErr=%v", statErr)
		}
		if _, statErr := os.Lstat(filepath.Join(installDir, "app-0.17.0")); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected promoted app-0.17.0 rolled back to stagedDir, statErr=%v", statErr)
		}
		if _, statErr := os.Stat(filepath.Join(stagedDir, "LingerX.exe")); statErr != nil {
			t.Fatalf("expected stagedDir restored on rollback, statErr=%v", statErr)
		}
		if _, statErr := os.Stat(wrapperDir); statErr != nil {
			t.Fatalf("expected wrapperDir preserved on rollback, statErr=%v", statErr)
		}
		outerBytes, readErr := os.ReadFile(outerExe)
		if readErr != nil || string(outerBytes) != "old-flat-linger" {
			t.Fatalf("expected flat LingerX.exe preserved, got %q (err=%v)", string(outerBytes), readErr)
		}
		if _, statErr := os.Stat(filepath.Join(installDir, "ffmpeg.dll")); statErr != nil {
			t.Fatalf("expected flat runtime preserved, statErr=%v", statErr)
		}
	})
}

func TestWin32ExtendedPath(t *testing.T) {
	short := `C:\Users\alice\AppData\Local\Programs\Linger\LingerX.exe`
	if got := win32ExtendedPath(short); got != short {
		t.Fatalf("short path = %q, want unchanged %q", got, short)
	}

	at248 := `C:\` + strings.Repeat("a", 245)
	if len(at248) != 248 {
		t.Fatalf("len(at248) = %d, want 248", len(at248))
	}
	if got := win32ExtendedPath(at248); got != `\\?\`+at248 {
		t.Fatalf("248-byte path = %q, want \\\\?\\%s", got, at248)
	}

	already := `\\?\` + at248
	if got := win32ExtendedPath(already); got != already {
		t.Fatalf("already-prefixed path = %q, want unchanged", got)
	}

	unc := `\\server\share\` + strings.Repeat("b", 260)
	if got := win32ExtendedPath(unc); got != unc {
		t.Fatalf("UNC path = %q, want unchanged", got)
	}
}

func TestComputeStagedTreeSHA256LongPath(t *testing.T) {
	stagedDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(stagedDir, "LingerX.exe"), []byte("new-linger"), 0o600); err != nil {
		t.Fatal(err)
	}
	deepDir := stagedDir
	for len(deepDir) <= 265 {
		deepDir = filepath.Join(deepDir, "node_modules-long-segment-0123456789")
	}
	if err := os.MkdirAll(deepDir, 0o750); err != nil {
		t.Fatalf("MkdirAll(%d-byte path): %v", len(deepDir), err)
	}
	deepFile := filepath.Join(deepDir, "nested-module-index.js")
	if len(deepFile) <= 260 {
		t.Fatalf("expected deepFile > 260 chars, got %d", len(deepFile))
	}
	if err := os.WriteFile(deepFile, []byte("export const ok = true;\n"), 0o600); err != nil {
		t.Fatalf("WriteFile(%d-byte path): %v", len(deepFile), err)
	}

	if err := verifyDirNoReparse(deepDir); err != nil {
		t.Fatalf("verifyDirNoReparse(%d-byte path) failed: %v", len(deepDir), err)
	}
	if err := verifyRegularFileNoReparse(deepFile); err != nil {
		t.Fatalf("verifyRegularFileNoReparse(%d-byte path) failed: %v", len(deepFile), err)
	}
	digest, err := ComputeStagedTreeSHA256(stagedDir, verifyDirNoReparse, openRegularFileForReadNoReparse)
	if err != nil {
		t.Fatalf("ComputeStagedTreeSHA256 with %d-byte staged file failed: %v", len(deepFile), err)
	}
	if len(digest) != 64 {
		t.Fatalf("expected 64-char sha256 hex digest, got %q", digest)
	}
}

func TestApplyCleanupWrapperRefusesReparseArchiveTarget(t *testing.T) {
	_, installDir, wrapperDir, stagedDir := setupDirs(t, true)
	outsideDir := filepath.Join(t.TempDir(), "OutsideKeep")
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outsideDir, "keep.txt")
	if err := os.WriteFile(outsideFile, []byte("do-not-delete"), 0o600); err != nil {
		t.Fatal(err)
	}
	archiveJunction := filepath.Join(wrapperDir, RetainedArchiveFileName)
	if out, err := exec.Command("cmd.exe", "/c", "mklink", "/J", archiveJunction, outsideDir).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J failed: %v (%s)", err, string(out))
	}
	t.Cleanup(func() {
		_ = os.Remove(archiveJunction)
	})

	err := Apply(context.Background(), Request{
		InstallDir:   installDir,
		StagedDir:    stagedDir,
		Version:      "0.17.0",
		SkipRegistry: true,
		Relaunch:     boolPtr(false),
	})
	if err != nil {
		t.Fatalf("Apply failed: %v", err)
	}
	gotKeep, readErr := os.ReadFile(outsideFile)
	if readErr != nil || string(gotKeep) != "do-not-delete" {
		t.Fatalf("outside junction target was modified or deleted: %q (err=%v)", string(gotKeep), readErr)
	}
	if _, statErr := os.Lstat(archiveJunction); statErr != nil {
		t.Fatalf("expected reparse archive.zip entry not to be removed: %v", statErr)
	}
}

func TestApplyPreservesUnknownFilesAndRollbackStatePreBoot(t *testing.T) {
	_, installDir, _, stagedDir := setupDirs(t, true)
	unknownFiles := []string{
		filepath.Join(installDir, "custom.dll"),
		filepath.Join(installDir, "user-theme.pak"),
		filepath.Join(installDir, "user-model.bin"),
		filepath.Join(installDir, "user-data.dat"),
		filepath.Join(installDir, "user-notes.txt"),
		filepath.Join(installDir, "custom-user-dir", "plugin.dll"),
		filepath.Join(installDir, "resources", "user-extra.txt"),
		filepath.Join(installDir, "resources", "app", "user-plugin.txt"),
	}
	for _, p := range unknownFiles {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("keep-unknown-user-file"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	deps := defaultApplyDeps()
	deps.relaunchFn = func(_, _ string) error { return nil }

	if err := apply(context.Background(), Request{
		InstallDir:   installDir,
		StagedDir:    stagedDir,
		Version:      "0.17.0",
		SkipRegistry: true,
	}, deps); err != nil {
		t.Fatalf("apply failed: %v", err)
	}

	// All unknown user files must stay 100% intact.
	for _, p := range unknownFiles {
		got, err := os.ReadFile(p)
		if err != nil || string(got) != "keep-unknown-user-file" {
			t.Fatalf("unknown user file %s was altered or removed: got %q (err=%v)", p, string(got), err)
		}
	}
	// Pre-boot rollback state (displaced flat LingerX.exe + legacy flat runtime)
	// must also stay intact until the new version verifies healthy startup.
	if displaced := FindDisplacedLegacyFlatExe(installDir, nil); displaced == "" {
		t.Fatal("displaced legacy flat LingerX.exe must stay intact pre-boot")
	}
	for _, keepPreBoot := range []string{
		filepath.Join(installDir, "ffmpeg.dll"),
		filepath.Join(installDir, "resources", "cli"),
		filepath.Join(installDir, "resources", "app", "dist", "installer", "native", "postgres.tar.zst"),
	} {
		if _, err := os.Stat(keepPreBoot); err != nil {
			t.Fatalf("legacy flat file %s was deleted pre-boot before startup verification: %v", keepPreBoot, err)
		}
	}
}

func TestApplyDesktopShapedCanonicalArchivePathImmediateQuitAndRetry(t *testing.T) {
	// Finding 1 cross-boundary regression: Desktop ALWAYS places stagedDir at
	// <root>\.LingerX-update-<version>\Linger and retained archivePath at
	// <root>\.LingerX-update-<version>\archive.zip (same wrapper parent).
	t.Run("immediate install with canonical wrapper archivePath succeeds and cleans wrapper", func(t *testing.T) {
		_, installDir, wrapperDir, stagedDir := setupDirs(t, true)
		archivePath := filepath.Join(wrapperDir, RetainedArchiveFileName)
		if err := os.WriteFile(archivePath, []byte("PK-desktop-signed-zip"), 0o600); err != nil {
			t.Fatal(err)
		}
		treeHash, err := ComputeStagedTreeSHA256(stagedDir, verifyDirNoReparse, openRegularFileForReadNoReparse)
		if err != nil {
			t.Fatal(err)
		}
		logPath := filepath.Join(t.TempDir(), "apply.log")
		resultPath := filepath.Join(t.TempDir(), ApplyResultFileName)
		var relaunched []string
		deps := defaultApplyDeps()
		deps.relaunchFn = func(exePath, _ string) error {
			relaunched = append(relaunched, exePath)
			return nil
		}

		err = apply(context.Background(), Request{
			InstallDir:       installDir,
			StagedDir:        stagedDir,
			ArchivePath:      archivePath,
			Version:          "0.17.0",
			SkipRegistry:     true,
			LogPath:          logPath,
			ResultPath:       resultPath,
			StagedSHA256:     strings.Repeat("b", 64),
			StagedTreeSHA256: treeHash,
			Relaunch:         boolPtr(true),
		}, deps)
		if err != nil {
			t.Fatalf("Desktop-shaped immediate apply failed: %v", err)
		}
		if _, statErr := os.Lstat(archivePath); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected canonical archive.zip cleaned after success, err=%v", statErr)
		}
		if _, statErr := os.Lstat(wrapperDir); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected wrapperDir cleaned after success, err=%v", statErr)
		}
		if len(relaunched) != 1 || !strings.EqualFold(relaunched[0], filepath.Join(installDir, "app-0.17.0", "LingerX.exe")) {
			t.Fatalf("expected relaunch of app-0.17.0\\LingerX.exe, got %v", relaunched)
		}
	})

	t.Run("apply on quit (Relaunch=false) accepts Desktop-shaped canonical archivePath", func(t *testing.T) {
		_, installDir, wrapperDir, stagedDir := setupDirs(t, true)
		archivePath := filepath.Join(wrapperDir, RetainedArchiveFileName)
		if err := os.WriteFile(archivePath, []byte("PK-quit-signed-zip"), 0o600); err != nil {
			t.Fatal(err)
		}
		var relaunched []string
		deps := defaultApplyDeps()
		deps.relaunchFn = func(exePath, _ string) error {
			relaunched = append(relaunched, exePath)
			return nil
		}

		err := apply(context.Background(), Request{
			InstallDir:   installDir,
			StagedDir:    stagedDir,
			ArchivePath:  archivePath,
			Version:      "0.17.0",
			SkipRegistry: true,
			Relaunch:     boolPtr(false),
		}, deps)
		if err != nil {
			t.Fatalf("Desktop-shaped quit apply failed: %v", err)
		}
		if len(relaunched) != 0 {
			t.Fatalf("expected zero relaunches on quit apply, got %v", relaunched)
		}
		if _, statErr := os.Stat(filepath.Join(installDir, "app-0.17.0", "LingerX.exe")); statErr != nil {
			t.Fatalf("expected promoted app-0.17.0\\LingerX.exe: %v", statErr)
		}
	})

	t.Run("retained-ZIP failure writes receipt and preserves archive.zip for retry, then retry succeeds", func(t *testing.T) {
		_, installDir, wrapperDir, stagedDir := setupDirs(t, true)
		archivePath := filepath.Join(wrapperDir, RetainedArchiveFileName)
		if err := os.WriteFile(archivePath, []byte("PK-retry-signed-zip"), 0o600); err != nil {
			t.Fatal(err)
		}
		resultPath := filepath.Join(t.TempDir(), ApplyResultFileName)
		depsFail := defaultApplyDeps()
		depsFail.promoteTimeout = 40 * time.Millisecond
		depsFail.retryInterval = 10 * time.Millisecond
		depsFail.relaunchFn = func(_, _ string) error { return nil }
		depsFail.renameFn = func(from, _ string) error {
			return &os.PathError{Op: "rename", Path: from, Err: windows.ERROR_SHARING_VIOLATION}
		}

		req := Request{
			InstallDir:   installDir,
			StagedDir:    stagedDir,
			ArchivePath:  archivePath,
			Version:      "0.17.0",
			SkipRegistry: true,
			ResultPath:   resultPath,
			StagedSHA256: strings.Repeat("c", 64),
		}
		if err := apply(context.Background(), req, depsFail); err == nil {
			t.Fatal("expected initial locked promote to fail")
		}
		// Failure receipt MUST be written AND archive.zip MUST remain intact for retry.
		rawReceipt, readErr := os.ReadFile(resultPath)
		if readErr != nil {
			t.Fatalf("expected failure receipt at %s: %v", resultPath, readErr)
		}
		var receipt ApplyResult
		if err := json.Unmarshal(rawReceipt, &receipt); err != nil || !strings.EqualFold(receipt.ArchivePath, archivePath) {
			t.Fatalf("unexpected failure receipt: %+v (err=%v)", receipt, err)
		}
		if _, statErr := os.Stat(archivePath); statErr != nil {
			t.Fatalf("retained archive.zip must survive failure for retry: %v", statErr)
		}

		// Retry with the exact same Desktop-shaped request succeeds and clears receipt + wrapper.
		depsOK := defaultApplyDeps()
		depsOK.relaunchFn = func(_, _ string) error { return nil }
		if err := apply(context.Background(), req, depsOK); err != nil {
			t.Fatalf("retained-ZIP retry failed: %v", err)
		}
		if _, statErr := os.Lstat(resultPath); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("expected previous failure receipt cleared after retry, err=%v", statErr)
		}
	})

	t.Run("rejects unsafe archivePath inside installDir, inside stagedDir, non-canonical wrapper file, or reparse/directory", func(t *testing.T) {
		_, installDir, wrapperDir, stagedDir := setupDirs(t, true)
		inInstall := filepath.Join(installDir, "archive.zip")
		inStaged := filepath.Join(stagedDir, "archive.zip")
		nonCanonical := filepath.Join(wrapperDir, "other.zip")
		dirArchive := filepath.Join(t.TempDir(), "archive-dir")
		for _, f := range []string{inInstall, inStaged, nonCanonical} {
			if err := os.WriteFile(f, []byte("PK"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.MkdirAll(dirArchive, 0o755); err != nil {
			t.Fatal(err)
		}
		for _, bad := range []string{inInstall, inStaged, nonCanonical, dirArchive, filepath.Join(wrapperDir, RetainedArchiveFileName)} {
			_, err := validateRequest(Request{
				InstallDir:   installDir,
				StagedDir:    stagedDir,
				ArchivePath:  bad,
				Version:      "0.17.0",
				SkipRegistry: true,
			})
			if err == nil {
				t.Fatalf("expected validateRequest to reject unsafe/missing archivePath %q", bad)
			}
		}
	})
}

func TestSyncOuterLauncherSeparatesFlatBackupFromOldThinLauncher(t *testing.T) {
	// Finding 5: second/versioned upgrade before verified boot MUST NOT overwrite
	// or create a second fallback-eligible .LingerX-legacy-exe-* holding a thin launcher.
	_, installDir, _, stagedDir := setupDirs(t, true)
	existingFlat := filepath.Join(installDir, ".LingerX-legacy-exe-nsis.exe")
	if err := os.WriteFile(existingFlat, []byte("MZ-original-flat-app"), 0o755); err != nil {
		t.Fatal(err)
	}
	deps := defaultApplyDeps()
	deps.relaunchFn = func(_, _ string) error { return nil }

	// Run apply (even on firstHop=true, existingFlat already exists -> displaced outer
	// must be stored under OldLauncherPrefix, never LegacyExePrefix!).
	if err := apply(context.Background(), Request{
		InstallDir:   installDir,
		StagedDir:    stagedDir,
		Version:      "0.17.0",
		SkipRegistry: true,
	}, deps); err != nil {
		t.Fatalf("apply failed: %v", err)
	}
	gotFlat, err := os.ReadFile(existingFlat)
	if err != nil || string(gotFlat) != "MZ-original-flat-app" {
		t.Fatalf("original flat backup altered: %q (err=%v)", string(gotFlat), err)
	}
	entries, err := os.ReadDir(installDir)
	if err != nil {
		t.Fatal(err)
	}
	legacyCount := 0
	oldLauncherCount := 0
	for _, entry := range entries {
		lower := strings.ToLower(entry.Name())
		if strings.HasPrefix(lower, strings.ToLower(LegacyExePrefix)) {
			legacyCount++
		}
		if strings.HasPrefix(lower, strings.ToLower(OldLauncherPrefix)) {
			oldLauncherCount++
		}
	}
	if legacyCount != 1 {
		t.Fatalf("expected exactly 1 genuine flat backup under %s, got %d", LegacyExePrefix, legacyCount)
	}
	if oldLauncherCount != 1 {
		t.Fatalf("expected displaced outer exe stored under %s, got %d", OldLauncherPrefix, oldLauncherCount)
	}
}
