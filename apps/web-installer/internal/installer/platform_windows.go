//go:build windows

package installer

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

const (
	winUninstallSubkey = `Software\Microsoft\Windows\CurrentVersion\Uninstall\LingerX`
	hkeyCurrentUser    = uintptr(0x80000001)
	keyWrite           = uintptr(0x20006)
	regSZ              = uintptr(1)
	regDWORD           = uintptr(4)
)

var (
	advapi32         = syscall.NewLazyDLL("advapi32.dll")
	procRegCreateKey = advapi32.NewProc("RegCreateKeyExW")
	procRegSetValue  = advapi32.NewProc("RegSetValueExW")
	procRegDeleteKey = advapi32.NewProc("RegDeleteKeyW")
	procRegCloseKey  = advapi32.NewProc("RegCloseKey")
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

// ApplyPlatformIntegration registers per-user HKCU Uninstall metadata and
// creates a Start Menu shortcut without requiring administrator privileges.
func ApplyPlatformIntegration(installDir, version string) ([]string, error) {
	var notes []string
	exePath := filepath.Join(installDir, "LingerX.exe")
	uninstallHelper := filepath.Join(installDir, "uninstall-lingerx.cmd")
	if err := writeWindowsUninstallScript(uninstallHelper, installDir); err == nil {
		notes = append(notes, fmt.Sprintf("Wrote per-user uninstaller script %s", uninstallHelper))
	}

	if err := registerHKCUUninstall(installDir, exePath, uninstallHelper, version); err != nil {
		notes = append(notes, "HKCU uninstall registration skipped: "+err.Error())
	} else {
		notes = append(notes, `Registered per-user Uninstall entry under HKCU\`+winUninstallSubkey)
	}

	if shortcutPath, err := createWindowsStartMenuShortcut(exePath, installDir); err != nil {
		notes = append(notes, "Start Menu shortcut skipped: "+err.Error())
	} else if shortcutPath != "" {
		notes = append(notes, "Created Start Menu shortcut "+shortcutPath)
	}
	return notes, nil
}

func writeWindowsUninstallScript(scriptPath, installDir string) error {
	content := "@echo off\r\n" +
		"setlocal\r\n" +
		`reg delete "HKCU\` + winUninstallSubkey + `" /f >nul 2>&1` + "\r\n" +
		`del /f /q "%APPDATA%\Microsoft\Windows\Start Menu\Programs\LingerX.lnk" >nul 2>&1` + "\r\n" +
		`start "" /b cmd /c "timeout /t 1 /nobreak >nul & rmdir /s /q "` + installDir + `""` + "\r\n"
	return os.WriteFile(scriptPath, []byte(content), 0o600)
}

func registerHKCUUninstall(installDir, exePath, uninstallCmd, version string) error {
	subkeyPtr, err := syscall.UTF16PtrFromString(winUninstallSubkey)
	if err != nil {
		return err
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
		return fmt.Errorf("RegCreateKeyExW failed (%d): %v", r1, callErr)
	}
	defer func() { _, _, _ = procRegCloseKey.Call(handle) }()

	stringsToSet := map[string]string{
		"DisplayName":     "LingerX",
		"DisplayVersion":  version,
		"Publisher":       "LingerX",
		"InstallLocation": installDir,
		"DisplayIcon":     exePath,
		"UninstallString": fmt.Sprintf(`"%s"`, uninstallCmd),
	}
	for name, val := range stringsToSet {
		if err := regSetSZ(handle, name, val); err != nil {
			return err
		}
	}
	if err := regSetDWORD(handle, "NoModify", 1); err != nil {
		return err
	}
	return regSetDWORD(handle, "NoRepair", 1)
}

func regSetSZ(handle uintptr, name, value string) error {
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
		regSZ,
		uintptr(unsafe.Pointer(&utf16Val[0])),
		uintptr(byteLen),
	)
	if r1 != 0 {
		return fmt.Errorf("RegSetValueExW(%s) failed (%d): %v", name, r1, callErr)
	}
	return nil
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
	psScript := `$w = New-Object -ComObject WScript.Shell; ` +
		`$s = $w.CreateShortcut($args[0]); ` +
		`$s.TargetPath = $args[1]; ` +
		`$s.WorkingDirectory = $args[2]; ` +
		`$s.IconLocation = $args[1]; ` +
		`$s.Save()`
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript, lnkPath, exePath, installDir)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if out, err := cmd.CombinedOutput(); err != nil {
		return "", fmt.Errorf("create shortcut: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	return lnkPath, nil
}

// LaunchInstalled starts LingerX.exe without spawning a visible console window.
func LaunchInstalled(installDir string) error {
	exePath := filepath.Join(installDir, "LingerX.exe")
	cmd := exec.Command(exePath)
	cmd.Dir = installDir
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	return cmd.Start()
}

// Uninstall removes the per-user installation, Start Menu shortcut, and HKCU Uninstall key.
func Uninstall(installDir string) ([]string, error) {
	if strings.TrimSpace(installDir) == "" {
		installDir = DefaultInstallDir()
	}
	var notes []string
	if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
		lnk := filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "LingerX.lnk")
		if err := os.Remove(lnk); err == nil {
			notes = append(notes, "Removed Start Menu shortcut "+lnk)
		}
	}
	if subkeyPtr, err := syscall.UTF16PtrFromString(winUninstallSubkey); err == nil {
		_, _, _ = procRegDeleteKey.Call(hkeyCurrentUser, uintptr(unsafe.Pointer(subkeyPtr)))
		notes = append(notes, `Removed HKCU\`+winUninstallSubkey)
	}
	if err := os.RemoveAll(installDir); err != nil {
		return notes, fmt.Errorf("remove %s: %w", installDir, err)
	}
	notes = append(notes, fmt.Sprintf("Removed %s (user data preserved)", installDir))
	return notes, nil
}
