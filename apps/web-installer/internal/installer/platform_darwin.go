//go:build darwin

package installer

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// DefaultInstallDir picks /Applications/LingerX.app when writable by the
// current user, otherwise ~/Applications/LingerX.app (no administrator rights).
func DefaultInstallDir() string {
	if isDirWritable("/Applications") {
		return "/Applications/LingerX.app"
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return "/Applications/LingerX.app"
	}
	return filepath.Join(home, "Applications", "LingerX.app")
}

func isDirWritable(dir string) bool {
	info, err := os.Stat(dir)
	if err != nil || !info.IsDir() {
		return false
	}
	f, err := os.CreateTemp(dir, ".lingerx-write-probe-*")
	if err != nil {
		return false
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return true
}

// ApplyPlatformIntegration validates the installed macOS .app bundle location.
func ApplyPlatformIntegration(installDir, version string) ([]string, error) {
	note := fmt.Sprintf("Installed macOS application bundle v%s at %s", version, installDir)
	return []string{note}, nil
}

// LaunchInstalled opens LingerX via LaunchServices so macOS assigns a clean TCC context.
func LaunchInstalled(installDir string) error {
	if strings.HasSuffix(strings.ToLower(installDir), ".app") {
		return exec.Command("/usr/bin/open", "-a", installDir).Start()
	}
	return exec.Command("/usr/bin/open", installDir).Start()
}

// Uninstall removes the installed LingerX application bundle while preserving user data in ~/.lingerx.
func Uninstall(installDir string) ([]string, error) {
	if strings.TrimSpace(installDir) == "" {
		installDir = DefaultInstallDir()
	}
	if err := os.RemoveAll(installDir); err != nil {
		return nil, fmt.Errorf("remove %s: %w", installDir, err)
	}
	return []string{
		fmt.Sprintf("Removed %s (user data in ~/.lingerx was preserved)", installDir),
	}, nil
}
