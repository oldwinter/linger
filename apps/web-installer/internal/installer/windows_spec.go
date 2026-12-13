package installer

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	winUninstallSubkey   = `Software\Microsoft\Windows\CurrentVersion\Uninstall\LingerX`
	winRunSubkey         = `Software\Microsoft\Windows\CurrentVersion\Run`
	winAppID             = `dev.oldwinter.lingerx.desktop`
	winProtocolClassRoot = `Software\Classes`
	winCreateNoWindow    = 0x08000000

	// Passed verbatim to PowerShell -Command while reading dynamic paths from
	// environment variables so spaces, quotes, '$', '&', '%', and '^' in
	// user profile paths can never break argument binding or inject syntax.
	windowsStartMenuShortcutScript = `$ErrorActionPreference = 'Stop'; ` +
		`$w = New-Object -ComObject WScript.Shell; ` +
		`$s = $w.CreateShortcut($env:LINGERX_SHORTCUT_LNK); ` +
		`$s.TargetPath = $env:LINGERX_SHORTCUT_TARGET; ` +
		`$s.WorkingDirectory = $env:LINGERX_SHORTCUT_WORKDIR; ` +
		`$s.IconLocation = $env:LINGERX_SHORTCUT_TARGET; ` +
		`$s.Save()`
)

type windowsURLProtocolSpec struct {
	Scheme            string
	ClassSubkey       string
	Description       string
	DefaultIconSubkey string
	DefaultIconValue  string
	CommandSubkey     string
	CommandValue      string
}

func windowsURLProtocolSpecs(exePath string) []windowsURLProtocolSpec {
	schemes := []struct {
		scheme      string
		description string
	}{
		{scheme: "lingerx", description: "URL:LingerX Protocol"},
		{scheme: "linger", description: "URL:Linger Protocol"},
	}
	specs := make([]windowsURLProtocolSpec, 0, len(schemes))
	for _, entry := range schemes {
		root := winProtocolClassRoot + `\` + entry.scheme
		specs = append(specs, windowsURLProtocolSpec{
			Scheme:            entry.scheme,
			ClassSubkey:       root,
			Description:       entry.description,
			DefaultIconSubkey: root + `\DefaultIcon`,
			DefaultIconValue:  exePath + ",0",
			CommandSubkey:     root + `\shell\open\command`,
			CommandValue:      fmt.Sprintf(`"%s" -- "%%1"`, exePath),
		})
	}
	return specs
}

func windowsStartMenuShortcutSpec(lnkPath, exePath, installDir string) (args []string, env []string) {
	args = []string{
		"-NoProfile",
		"-NonInteractive",
		"-WindowStyle", "Hidden",
		"-Command", windowsStartMenuShortcutScript,
	}
	env = []string{
		"LINGERX_SHORTCUT_LNK=" + lnkPath,
		"LINGERX_SHORTCUT_TARGET=" + exePath,
		"LINGERX_SHORTCUT_WORKDIR=" + installDir,
	}
	return args, env
}

// windowsCLIWrapperScript returns the CRLF batch shim installed under
// `<installDir>\bin\{linger,lingerx}.cmd`. Using `%~dp0` keeps it immune to
// spaces and `%`/`&`/`^` characters in the install directory path.
func windowsCLIWrapperScript() string {
	return "@echo off\r\n" +
		`"%~dp0..\resources\computer\linger-computer-daemon.exe" cli %*` + "\r\n"
}

func writeWindowsCLIWrappers(installDir string) ([]string, error) {
	binDir := filepath.Join(installDir, "bin")
	if err := os.MkdirAll(binDir, 0o750); err != nil {
		return nil, fmt.Errorf("create bin directory: %w", err)
	}
	script := []byte(windowsCLIWrapperScript())
	names := []string{"linger.cmd", "lingerx.cmd"}
	written := make([]string, 0, len(names))
	for _, name := range names {
		p := filepath.Join(binDir, name)
		if err := os.WriteFile(p, script, 0o644); err != nil {
			return written, fmt.Errorf("write %s: %w", p, err)
		}
		written = append(written, p)
	}
	return written, nil
}

// buildWindowsUninstallScript returns the CRLF per-user uninstall script
// written to `<installDir>\uninstall-lingerx.cmd`. It derives INSTALL_DIR from
// `%~dp0` (never interpolating raw paths into cmd syntax), gracefully stops
// running LingerX / local services (matching installer.nsi), removes HKCU
// Uninstall, URL protocol, Run, and Start Menu registrations, and spawns a
// quote-safe deferred cleanup loop from `%TEMP%`.
func buildWindowsUninstallScript() string {
	lines := []string{
		"@echo off",
		"setlocal",
		`set "INSTALL_DIR=%~dp0"`,
		`if "%INSTALL_DIR:~-1%"=="\" set "INSTALL_DIR=%INSTALL_DIR:~0,-1%"`,
		`if exist "%INSTALL_DIR%\LingerX.exe" (`,
		`  "%INSTALL_DIR%\LingerX.exe" --quit --keep-services >nul 2>&1`,
		`)`,
		`if exist "%INSTALL_DIR%\LingerX.exe" if exist "%INSTALL_DIR%\resources\app\dist\installer\installer.js" (`,
		`  set "ELECTRON_RUN_AS_NODE=1"`,
		`  "%INSTALL_DIR%\LingerX.exe" "%INSTALL_DIR%\resources\app\dist\installer\installer.js" --instance desktop --stop >nul 2>&1`,
		`  set "ELECTRON_RUN_AS_NODE="`,
		`)`,
		`reg delete "HKCU\` + winUninstallSubkey + `" /f >nul 2>&1`,
		`reg delete "HKCU\` + winProtocolClassRoot + `\lingerx" /f >nul 2>&1`,
		`reg delete "HKCU\` + winProtocolClassRoot + `\linger" /f >nul 2>&1`,
		`reg delete "HKCU\` + winRunSubkey + `" /v "` + winAppID + `" /f >nul 2>&1`,
		`del /f /q "%APPDATA%\Microsoft\Windows\Start Menu\Programs\LingerX.lnk" >nul 2>&1`,
		`set "LINGERX_UNINSTALL_DIR=%INSTALL_DIR%"`,
		`cd /d "%TEMP%" >nul 2>&1`,
		`start "" /b cmd /d /s /c "for /L %%i in (1,1,10) do (timeout /t 1 /nobreak >nul & rmdir /s /q "%%LINGERX_UNINSTALL_DIR%%" 2>nul & if not exist "%%LINGERX_UNINSTALL_DIR%%" exit /b 0)"`,
	}
	return strings.Join(lines, "\r\n") + "\r\n"
}
