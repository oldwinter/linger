//go:build windows

package installer

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	hkeyCurrentUser = uintptr(0x80000001)
	keyRead         = uintptr(0x20019)
	keyWrite        = uintptr(0x20006)
	keyReadWrite    = keyRead | keyWrite
	regSZ           = uintptr(1)
	regExpandSZ     = uintptr(2)
	regDWORD        = uintptr(4)
	errFileNotFound = uintptr(2)
	hwndBroadcast   = uintptr(0xffff)
	wmSettingChange = uintptr(0x001A)
	smtoAbortIfHung = uintptr(0x0002)
)

var (
	advapi32               = syscall.NewLazyDLL("advapi32.dll")
	procRegCreateKey       = advapi32.NewProc("RegCreateKeyExW")
	procRegOpenKeyEx       = advapi32.NewProc("RegOpenKeyExW")
	procRegQueryValueEx    = advapi32.NewProc("RegQueryValueExW")
	procRegSetValue        = advapi32.NewProc("RegSetValueExW")
	procRegDeleteKey       = advapi32.NewProc("RegDeleteKeyW")
	procRegDeleteTree      = advapi32.NewProc("RegDeleteTreeW")
	procRegDeleteValue     = advapi32.NewProc("RegDeleteValueW")
	procRegCloseKey        = advapi32.NewProc("RegCloseKey")
	user32                 = syscall.NewLazyDLL("user32.dll")
	procSendMessageTimeout = user32.NewProc("SendMessageTimeoutW")
)

// DefaultInstallDir returns %LOCALAPPDATA%\Programs\LingerX (per-user, no UAC).
func DefaultInstallDir() string {
	if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
		return filepath.Join(localAppData, "Programs", "LingerX")
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return `LingerX`
	}
	return filepath.Join(home, "AppData", "Local", "Programs", "LingerX")
}

// ApplyPlatformIntegration registers per-user HKCU Uninstall metadata, URL
// protocol handlers (`lingerx://` / `linger://`), CLI wrappers (`bin\linger.cmd`
// and `bin\lingerx.cmd`), and a Start Menu shortcut without administrator rights.
func ApplyPlatformIntegration(installDir, version string) ([]string, error) {
	var notes []string
	exePath := filepath.Join(installDir, "LingerX.exe")
	uninstallHelper := filepath.Join(installDir, "uninstall-lingerx.cmd")
	if err := writeWindowsUninstallScript(uninstallHelper); err != nil {
		notes = append(notes, "Per-user uninstaller script skipped: "+err.Error())
	} else {
		notes = append(notes, fmt.Sprintf("Wrote per-user uninstaller script %s", uninstallHelper))
	}

	if wrappers, err := writeWindowsCLIWrappers(installDir); err != nil {
		notes = append(notes, "CLI wrappers skipped: "+err.Error())
	} else if len(wrappers) > 0 {
		notes = append(notes, fmt.Sprintf("Installed CLI wrappers (%s)", strings.Join(wrappers, ", ")))
		binDir := filepath.Join(installDir, "bin")
		if added, pathErr := ensureWindowsUserPath(binDir); pathErr != nil {
			notes = append(notes, "User PATH registration skipped: "+pathErr.Error())
		} else if added {
			notes = append(notes, fmt.Sprintf(`Added %s to user PATH (HKCU\%s\Path)`, binDir, winEnvironmentSubkey))
		}
	}

	if err := registerHKCUUninstall(installDir, exePath, uninstallHelper, version); err != nil {
		notes = append(notes, "HKCU uninstall registration skipped: "+err.Error())
	} else {
		notes = append(notes, `Registered per-user Uninstall entry under HKCU\`+winUninstallSubkey)
	}

	if err := registerHKCUURLProtocols(exePath); err != nil {
		notes = append(notes, "HKCU URL protocol registration skipped: "+err.Error())
	} else {
		notes = append(notes, `Registered lingerx:// and linger:// URL protocol handlers under HKCU\`+winProtocolClassRoot)
	}

	if shortcutPath, err := createWindowsStartMenuShortcut(exePath, installDir); err != nil {
		notes = append(notes, "Start Menu shortcut skipped: "+err.Error())
	} else if shortcutPath != "" {
		notes = append(notes, "Created Start Menu shortcut "+shortcutPath)
	}
	return notes, nil
}

func writeWindowsUninstallScript(scriptPath string) error {
	return os.WriteFile(scriptPath, []byte(buildWindowsUninstallScript()), 0o600)
}

func regCreateKey(subkey string) (uintptr, error) {
	subkeyPtr, err := syscall.UTF16PtrFromString(subkey)
	if err != nil {
		return 0, err
	}
	var handle uintptr
	var disposition uint32
	r1, _, callErr := procRegCreateKey.Call(
		hkeyCurrentUser,
		uintptr(unsafe.Pointer(subkeyPtr)),
		0,
		0,
		0,
		keyWrite,
		0,
		uintptr(unsafe.Pointer(&handle)),
		uintptr(unsafe.Pointer(&disposition)),
	)
	if r1 != 0 {
		return 0, fmt.Errorf("RegCreateKeyExW(%s) failed (%d): %v", subkey, r1, callErr)
	}
	return handle, nil
}

func registerHKCUUninstall(installDir, exePath, uninstallCmd, version string) error {
	handle, err := regCreateKey(winUninstallSubkey)
	if err != nil {
		return err
	}
	defer func() { _, _, _ = procRegCloseKey.Call(handle) }()

	for name, val := range windowsUninstallRegistryValues(installDir, exePath, uninstallCmd, version) {
		if err := regSetSZ(handle, name, val); err != nil {
			return err
		}
	}
	if err := regSetDWORD(handle, "NoModify", 1); err != nil {
		return err
	}
	return regSetDWORD(handle, "NoRepair", 1)
}

func registerHKCUURLProtocols(exePath string) error {
	for _, spec := range windowsURLProtocolSpecs(exePath) {
		rootHandle, err := regCreateKey(spec.ClassSubkey)
		if err != nil {
			return err
		}
		setErr := regSetSZ(rootHandle, "", spec.Description)
		if setErr == nil {
			setErr = regSetSZ(rootHandle, "URL Protocol", "")
		}
		_, _, _ = procRegCloseKey.Call(rootHandle)
		if setErr != nil {
			return setErr
		}

		iconHandle, err := regCreateKey(spec.DefaultIconSubkey)
		if err != nil {
			return err
		}
		setErr = regSetSZ(iconHandle, "", spec.DefaultIconValue)
		_, _, _ = procRegCloseKey.Call(iconHandle)
		if setErr != nil {
			return setErr
		}

		cmdHandle, err := regCreateKey(spec.CommandSubkey)
		if err != nil {
			return err
		}
		setErr = regSetSZ(cmdHandle, "", spec.CommandValue)
		_, _, _ = procRegCloseKey.Call(cmdHandle)
		if setErr != nil {
			return setErr
		}
	}
	return nil
}

func regDeleteTree(subkey string) {
	subkeyPtr, err := syscall.UTF16PtrFromString(subkey)
	if err != nil {
		return
	}
	if procRegDeleteTree.Find() == nil {
		if r1, _, _ := procRegDeleteTree.Call(hkeyCurrentUser, uintptr(unsafe.Pointer(subkeyPtr))); r1 == 0 {
			return
		}
	}
	_, _, _ = procRegDeleteKey.Call(hkeyCurrentUser, uintptr(unsafe.Pointer(subkeyPtr)))
}

func regDeleteValue(subkey, valueName string) {
	subkeyPtr, err := syscall.UTF16PtrFromString(subkey)
	if err != nil {
		return
	}
	var handle uintptr
	r1, _, _ := procRegOpenKeyEx.Call(
		hkeyCurrentUser,
		uintptr(unsafe.Pointer(subkeyPtr)),
		0,
		keyWrite,
		uintptr(unsafe.Pointer(&handle)),
	)
	if r1 != 0 {
		return
	}
	defer func() { _, _, _ = procRegCloseKey.Call(handle) }()
	if valPtr, err := syscall.UTF16PtrFromString(valueName); err == nil {
		_, _, _ = procRegDeleteValue.Call(handle, uintptr(unsafe.Pointer(valPtr)))
	}
}

func regSetSZ(handle uintptr, name, value string) error {
	return regSetStringValue(handle, name, value, regSZ)
}

func regSetExpandSZ(handle uintptr, name, value string) error {
	return regSetStringValue(handle, name, value, regExpandSZ)
}

func regSetStringValue(handle uintptr, name, value string, valueType uintptr) error {
	namePtr, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return err
	}
	utf16Val, err := syscall.UTF16FromString(value)
	if err != nil {
		return err
	}
	byteLen := len(utf16Val) * 2
	r1, _, callErr := procRegSetValue.Call(
		handle,
		uintptr(unsafe.Pointer(namePtr)),
		0,
		valueType,
		uintptr(unsafe.Pointer(&utf16Val[0])),
		uintptr(byteLen),
	)
	if r1 != 0 {
		return fmt.Errorf("RegSetValueExW(%s) failed (%d): %v", name, r1, callErr)
	}
	return nil
}

func regQueryStringValue(handle uintptr, name string) (string, bool, error) {
	namePtr, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return "", false, err
	}
	var valueType uint32
	var byteLen uint32
	r1, _, callErr := procRegQueryValueEx.Call(
		handle,
		uintptr(unsafe.Pointer(namePtr)),
		0,
		uintptr(unsafe.Pointer(&valueType)),
		0,
		uintptr(unsafe.Pointer(&byteLen)),
	)
	if r1 == errFileNotFound {
		return "", false, nil
	}
	if r1 != 0 {
		return "", false, fmt.Errorf("RegQueryValueExW(%s) size failed (%d): %v", name, r1, callErr)
	}
	if byteLen == 0 {
		return "", true, nil
	}
	buf := make([]uint16, (byteLen+1)/2)
	r1, _, callErr = procRegQueryValueEx.Call(
		handle,
		uintptr(unsafe.Pointer(namePtr)),
		0,
		uintptr(unsafe.Pointer(&valueType)),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(unsafe.Pointer(&byteLen)),
	)
	if r1 != 0 {
		return "", false, fmt.Errorf("RegQueryValueExW(%s) read failed (%d): %v", name, r1, callErr)
	}
	return syscall.UTF16ToString(buf), true, nil
}

func regOpenKeyReadWrite(subkey string) (uintptr, error) {
	subkeyPtr, err := syscall.UTF16PtrFromString(subkey)
	if err != nil {
		return 0, err
	}
	var handle uintptr
	var disposition uint32
	r1, _, callErr := procRegCreateKey.Call(
		hkeyCurrentUser,
		uintptr(unsafe.Pointer(subkeyPtr)),
		0,
		0,
		0,
		keyReadWrite,
		0,
		uintptr(unsafe.Pointer(&handle)),
		uintptr(unsafe.Pointer(&disposition)),
	)
	if r1 != 0 {
		return 0, fmt.Errorf("RegCreateKeyExW(%s) failed (%d): %v", subkey, r1, callErr)
	}
	return handle, nil
}

func broadcastWindowsEnvironmentChange() {
	envPtr, err := syscall.UTF16PtrFromString("Environment")
	if err != nil {
		return
	}
	var result uintptr
	_, _, _ = procSendMessageTimeout.Call(
		hwndBroadcast,
		wmSettingChange,
		0,
		uintptr(unsafe.Pointer(envPtr)),
		smtoAbortIfHung,
		5000,
		uintptr(unsafe.Pointer(&result)),
	)
}

func ensureWindowsUserPath(binDir string) (bool, error) {
	handle, err := regOpenKeyReadWrite(winEnvironmentSubkey)
	if err != nil {
		return false, err
	}
	defer func() { _, _, _ = procRegCloseKey.Call(handle) }()

	current, _, err := regQueryStringValue(handle, "Path")
	if err != nil {
		return false, err
	}
	next, changed := addWindowsUserPathEntry(current, binDir)
	if !changed {
		return false, nil
	}
	if err := regSetExpandSZ(handle, "Path", next); err != nil {
		return false, err
	}
	broadcastWindowsEnvironmentChange()
	return true, nil
}

func removeWindowsUserPath(binDir string) (bool, error) {
	handle, err := regOpenKeyReadWrite(winEnvironmentSubkey)
	if err != nil {
		return false, err
	}
	defer func() { _, _, _ = procRegCloseKey.Call(handle) }()

	current, exists, err := regQueryStringValue(handle, "Path")
	if err != nil || !exists {
		return false, err
	}
	next, changed := removeWindowsUserPathEntry(current, binDir)
	if !changed {
		return false, nil
	}
	if err := regSetExpandSZ(handle, "Path", next); err != nil {
		return false, err
	}
	broadcastWindowsEnvironmentChange()
	return true, nil
}

func regSetDWORD(handle uintptr, name string, value uint32) error {
	namePtr, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return err
	}
	r1, _, callErr := procRegSetValue.Call(
		handle,
		uintptr(unsafe.Pointer(namePtr)),
		0,
		regDWORD,
		uintptr(unsafe.Pointer(&value)),
		uintptr(unsafe.Sizeof(value)),
	)
	if r1 != 0 {
		return fmt.Errorf("RegSetValueExW(%s) failed (%d): %v", name, r1, callErr)
	}
	return nil
}

func createWindowsStartMenuShortcut(exePath, installDir string) (string, error) {
	appData := strings.TrimSpace(os.Getenv("APPDATA"))
	if appData == "" {
		return "", nil
	}
	programsDir := filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs")
	if err := os.MkdirAll(programsDir, 0o750); err != nil {
		return "", err
	}
	lnkPath := filepath.Join(programsDir, "LingerX.lnk")
	args, extraEnv := windowsStartMenuShortcutSpec(lnkPath, exePath, installDir)
	cmd := exec.Command("powershell.exe", args...)
	cmd.Env = append(os.Environ(), extraEnv...)
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: winCreateNoWindow,
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		return "", fmt.Errorf("create shortcut: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	return lnkPath, nil
}

func stopWindowsLingerProcesses(installDir string) {
	exePath := filepath.Join(installDir, "LingerX.exe")
	if _, err := os.Stat(exePath); err != nil {
		return
	}
	quitCtx, quitCancel := context.WithTimeout(context.Background(), 10*time.Second)
	quitCmd := exec.CommandContext(quitCtx, exePath, "--quit", "--keep-services")
	quitCmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: winCreateNoWindow,
	}
	_ = quitCmd.Run()
	quitCancel()

	installerScript := filepath.Join(installDir, "resources", "app", "dist", "installer", "installer.js")
	if _, err := os.Stat(installerScript); err == nil {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 30*time.Second)
		stopCmd := exec.CommandContext(stopCtx, exePath, installerScript, "--instance", "desktop", "--stop")
		stopCmd.Env = append(os.Environ(), "ELECTRON_RUN_AS_NODE=1")
		stopCmd.SysProcAttr = &syscall.SysProcAttr{
			HideWindow:    true,
			CreationFlags: winCreateNoWindow,
		}
		_ = stopCmd.Run()
		stopCancel()
	}
}

// LaunchInstalled starts LingerX.exe without spawning a visible console window.
func LaunchInstalled(installDir string) error {
	exePath := filepath.Join(installDir, "LingerX.exe")
	cmd := exec.Command(exePath)
	cmd.Dir = installDir
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd.Start()
}

// Uninstall gracefully stops running LingerX processes/services, removes the
// Start Menu shortcut, cleans HKCU Uninstall / URL protocol / Run entries, and
// removes the per-user installation directory with lock retries.
func Uninstall(installDir string) ([]string, error) {
	if strings.TrimSpace(installDir) == "" {
		installDir = DefaultInstallDir()
	}
	var notes []string
	stopWindowsLingerProcesses(installDir)
	notes = append(notes, "Requested graceful shutdown of running LingerX processes and local services")

	if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
		lnk := filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "LingerX.lnk")
		if err := os.Remove(lnk); err == nil {
			notes = append(notes, "Removed Start Menu shortcut "+lnk)
		}
	}
	regDeleteTree(winUninstallSubkey)
	notes = append(notes, `Removed HKCU\`+winUninstallSubkey)
	for _, spec := range windowsURLProtocolSpecs("") {
		regDeleteTree(spec.ClassSubkey)
	}
	notes = append(notes, `Removed lingerx:// and linger:// URL protocol handlers`)
	regDeleteValue(winRunSubkey, winAppID)
	if removed, err := removeWindowsUserPath(filepath.Join(installDir, "bin")); err == nil && removed {
		notes = append(notes, fmt.Sprintf(`Removed %s from user PATH (HKCU\%s\Path)`, filepath.Join(installDir, "bin"), winEnvironmentSubkey))
	}

	var removeErr error
	for attempt := 0; attempt < 10; attempt++ {
		removeErr = os.RemoveAll(installDir)
		if removeErr == nil {
			break
		}
		time.Sleep(500 * time.Millisecond)
	}
	if removeErr != nil {
		return notes, fmt.Errorf("remove %s: %w", installDir, removeErr)
	}
	notes = append(notes, fmt.Sprintf("Removed %s (user data preserved)", installDir))
	return notes, nil
}
