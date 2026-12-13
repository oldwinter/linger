package installer

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestWindowsStartMenuShortcutSpecUsesEnvVarsNoArgsBug(t *testing.T) {
	lnkPath := `C:\Users\Alice & Bob (100%)\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\LingerX.lnk`
	exePath := `C:\Users\Alice & Bob (100%)\AppData\Local\Programs\LingerX\LingerX.exe`
	installDir := `C:\Users\Alice & Bob (100%)\AppData\Local\Programs\LingerX`

	args, env := windowsStartMenuShortcutSpec(lnkPath, exePath, installDir)
	joinedArgs := strings.Join(args, " ")
	if strings.Contains(joinedArgs, "$args") {
		t.Fatalf("PowerShell shortcut script must not rely on -Command $args positional binding: %v", args)
	}
	if strings.Contains(joinedArgs, lnkPath) || strings.Contains(joinedArgs, exePath) || strings.Contains(joinedArgs, installDir) {
		t.Fatalf("PowerShell -Command args must not interpolate raw paths into command string: %v", args)
	}
	if len(args) != 6 || args[4] != "-Command" {
		t.Fatalf("unexpected PowerShell args layout: %v", args)
	}
	script := args[5]
	for _, token := range []string{
		"$ErrorActionPreference = 'Stop'",
		"$env:LINGERX_SHORTCUT_LNK",
		"$env:LINGERX_SHORTCUT_TARGET",
		"$env:LINGERX_SHORTCUT_WORKDIR",
		"WScript.Shell",
		"CreateShortcut",
		".Save()",
	} {
		if !strings.Contains(script, token) {
			t.Fatalf("PowerShell shortcut script missing %q: %s", token, script)
		}
	}
	envMap := map[string]string{}
	for _, kv := range env {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			t.Fatalf("malformed env entry %q", kv)
		}
		envMap[k] = v
	}
	if envMap["LINGERX_SHORTCUT_LNK"] != lnkPath ||
		envMap["LINGERX_SHORTCUT_TARGET"] != exePath ||
		envMap["LINGERX_SHORTCUT_WORKDIR"] != installDir {
		t.Fatalf("unexpected shortcut env map: %+v", envMap)
	}
}

func TestWindowsURLProtocolSpecsMatchNSIS(t *testing.T) {
	exePath := `C:\Users\alice\AppData\Local\Programs\LingerX\LingerX.exe`
	specs := windowsURLProtocolSpecs(exePath)
	if len(specs) != 2 {
		t.Fatalf("expected 2 URL protocol specs (lingerx, linger), got %d", len(specs))
	}
	want := map[string]windowsURLProtocolSpec{
		"lingerx": {
			Scheme:            "lingerx",
			ClassSubkey:       `Software\Classes\lingerx`,
			Description:       "URL:LingerX Protocol",
			DefaultIconSubkey: `Software\Classes\lingerx\DefaultIcon`,
			DefaultIconValue:  exePath + ",0",
			CommandSubkey:     `Software\Classes\lingerx\shell\open\command`,
			CommandValue:      `"` + exePath + `" -- "%1"`,
		},
		"linger": {
			Scheme:            "linger",
			ClassSubkey:       `Software\Classes\linger`,
			Description:       "URL:Linger Protocol",
			DefaultIconSubkey: `Software\Classes\linger\DefaultIcon`,
			DefaultIconValue:  exePath + ",0",
			CommandSubkey:     `Software\Classes\linger\shell\open\command`,
			CommandValue:      `"` + exePath + `" -- "%1"`,
		},
	}
	for _, spec := range specs {
		expected, ok := want[spec.Scheme]
		if !ok {
			t.Fatalf("unexpected scheme %q", spec.Scheme)
		}
		if spec != expected {
			t.Fatalf("protocol spec %q = %+v, want %+v", spec.Scheme, spec, expected)
		}
	}
}

func TestWriteWindowsCLIWrappers(t *testing.T) {
	installDir := filepath.Join(t.TempDir(), "LingerX & Co (100%)")
	written, err := writeWindowsCLIWrappers(installDir)
	if err != nil {
		t.Fatalf("writeWindowsCLIWrappers failed: %v", err)
	}
	if len(written) != 2 {
		t.Fatalf("expected 2 wrappers, got %v", written)
	}
	for _, name := range []string{"linger.cmd", "lingerx.cmd"} {
		p := filepath.Join(installDir, "bin", name)
		raw, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("read %s: %v", p, err)
		}
		content := string(raw)
		if !strings.Contains(content, "\r\n") {
			t.Fatalf("%s should use CRLF line endings: %q", name, content)
		}
		if !strings.Contains(content, `"%~dp0..\resources\computer\linger-computer-daemon.exe" cli %*`) {
			t.Fatalf("%s unexpected wrapper content: %q", name, content)
		}
	}
}

func TestBuildWindowsUninstallScriptStopsProcessesAndAvoidsBrokenNestedQuotes(t *testing.T) {
	script := buildWindowsUninstallScript()
	if !strings.Contains(script, "\r\n") {
		t.Fatalf("uninstall script must use CRLF line endings")
	}
	for _, required := range []string{
		`set "INSTALL_DIR=%~dp0"`,
		`"%INSTALL_DIR%\LingerX.exe" --quit --keep-services`,
		`set "ELECTRON_RUN_AS_NODE=1"`,
		`"%INSTALL_DIR%\LingerX.exe" "%INSTALL_DIR%\resources\app\dist\installer\installer.js" --instance desktop --stop`,
		`reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\LingerX" /f`,
		`reg delete "HKCU\Software\Classes\lingerx" /f`,
		`reg delete "HKCU\Software\Classes\linger" /f`,
		`reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v "dev.oldwinter.lingerx.desktop" /f`,
		`del /f /q "%APPDATA%\Microsoft\Windows\Start Menu\Programs\LingerX.lnk"`,
		`set "LINGERX_UNINSTALL_DIR=%INSTALL_DIR%"`,
		`cd /d "%TEMP%"`,
		`start "" /b cmd /d /s /c "for /L %%i in (1,1,10) do (timeout /t 1 /nobreak >nul & rmdir /s /q "%%LINGERX_UNINSTALL_DIR%%" 2>nul & if not exist "%%LINGERX_UNINSTALL_DIR%%" exit /b 0)"`,
	} {
		if !strings.Contains(script, required) {
			t.Fatalf("uninstall script missing required statement %q:\n%s", required, script)
		}
	}
	// Must never emit the old broken unescaped nested-quote rmdir command.
	if strings.Contains(script, `rmdir /s /q "`+"`") || strings.Contains(script, `""\r\n`) {
		t.Fatalf("uninstall script contains broken double-quote termination:\n%s", script)
	}
}
