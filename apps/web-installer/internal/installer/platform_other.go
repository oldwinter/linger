//go:build !darwin && !windows && !linux

package installer

import (
	"fmt"
	"os"
	"path/filepath"
)

// DefaultInstallDir returns a user-local LingerX install path.
func DefaultInstallDir() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return "lingerx"
	}
	return filepath.Join(home, ".local", "share", "lingerx")
}

// ApplyPlatformIntegration is a no-op on other platforms.
func ApplyPlatformIntegration(installDir, version string) ([]string, error) {
	return []string{fmt.Sprintf("Installed LingerX v%s at %s", version, installDir)}, nil
}

// LaunchInstalled is unsupported on unknown platforms.
func LaunchInstalled(installDir string) error {
	return fmt.Errorf("launch is not implemented on this platform for %s", installDir)
}

// Uninstall removes the install directory.
func Uninstall(installDir string) ([]string, error) {
	if installDir == "" {
		installDir = DefaultInstallDir()
	}
	if err := os.RemoveAll(installDir); err != nil {
		return nil, err
	}
	return []string{"Removed " + installDir}, nil
}
