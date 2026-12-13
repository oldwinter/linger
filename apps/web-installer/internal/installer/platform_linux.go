//go:build linux

package installer

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// DefaultInstallDir returns ~/.local/share/lingerx (user-level, no root needed).
func DefaultInstallDir() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ".local/share/lingerx"
	}
	return filepath.Join(home, ".local", "share", "lingerx")
}

// ApplyPlatformIntegration creates ~/.local/bin/lingerx symlink and an XDG
// desktop entry at ~/.local/share/applications/lingerx.desktop.
func ApplyPlatformIntegration(installDir, version string) ([]string, error) {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return nil, fmt.Errorf("resolve home directory: %w", err)
	}
	var notes []string

	execPath := findLinuxExecutable(installDir)
	binDir := filepath.Join(home, ".local", "bin")
	if err := os.MkdirAll(binDir, 0o750); err == nil && execPath != "" {
		linkPath := filepath.Join(binDir, "lingerx")
		_ = os.Remove(linkPath)
		if err := os.Symlink(execPath, linkPath); err == nil {
			notes = append(notes, fmt.Sprintf("Linked launcher %s -> %s", linkPath, execPath))
		}
	}

	appsDir := filepath.Join(home, ".local", "share", "applications")
	if err := os.MkdirAll(appsDir, 0o750); err != nil {
		return notes, fmt.Errorf("create XDG applications directory: %w", err)
	}
	desktopPath := filepath.Join(appsDir, "lingerx.desktop")
	iconPath := filepath.Join(installDir, "resources", "icon.png")
	if _, err := os.Stat(iconPath); err != nil {
		iconPath = "lingerx"
	}
	execCmd := execPath
	if execCmd == "" {
		execCmd = filepath.Join(installDir, "lingerx")
	}
	desktopContent := fmt.Sprintf(`[Desktop Entry]
Type=Application
Version=1.0
Name=LingerX
GenericName=Local AI Workspace
Comment=Privacy-first local AI workspace (v%s)
Exec=%q %%U
Icon=%s
Terminal=false
Categories=Utility;Development;
StartupWMClass=LingerX
`, version, execCmd, iconPath)

	//nolint:gosec // G306: XDG .desktop entry must be readable by desktop launchers.
	if err := os.WriteFile(desktopPath, []byte(desktopContent), 0o644); err != nil {
		return notes, fmt.Errorf("write desktop entry: %w", err)
	}
	notes = append(notes, fmt.Sprintf("Installed XDG desktop entry %s", desktopPath))
	return notes, nil
}

func findLinuxExecutable(installDir string) string {
	for _, name := range []string{"lingerx", "linger"} {
		candidate := filepath.Join(installDir, name)
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}
	return filepath.Join(installDir, "lingerx")
}

// LaunchInstalled starts the installed LingerX binary detached on Linux.
func LaunchInstalled(installDir string) error {
	execPath := findLinuxExecutable(installDir)
	cmd := exec.Command(execPath)
	cmd.Dir = installDir
	return cmd.Start()
}

// Uninstall removes ~/.local/share/lingerx, ~/.local/bin/lingerx, and the XDG desktop entry.
func Uninstall(installDir string) ([]string, error) {
	if strings.TrimSpace(installDir) == "" {
		installDir = DefaultInstallDir()
	}
	var notes []string
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		for _, p := range []string{
			filepath.Join(home, ".local", "bin", "lingerx"),
			filepath.Join(home, ".local", "share", "applications", "lingerx.desktop"),
		} {
			if err := os.Remove(p); err == nil {
				notes = append(notes, "Removed "+p)
			}
		}
	}
	if err := os.RemoveAll(installDir); err != nil {
		return notes, fmt.Errorf("remove %s: %w", installDir, err)
	}
	notes = append(notes, fmt.Sprintf("Removed %s (user data in ~/.lingerx was preserved)", installDir))
	return notes, nil
}
