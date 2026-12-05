//go:build !windows

package native

import (
	"os"
	"path/filepath"
)

func sealAntigravityHookDir(dir, agentsDir, hooksFile string) error {
	if err := os.Chmod(hooksFile, 0o400); err != nil {
		return err
	}
	if err := os.Chmod(agentsDir, 0o500); err != nil { //nolint:gosec // owner-only read-only directory mode; gosec expects a file mode for Chmod
		return err
	}
	return os.Chmod(dir, 0o500) //nolint:gosec // owner-only read-only directory mode; gosec expects a file mode for Chmod
}

func unlockAntigravityHookDir(dir string) {
	if dir == "" {
		return
	}
	_ = os.Chmod(dir, 0o700) //nolint:gosec // owner-only directory mode before removal; gosec expects a file mode for Chmod
	agentsDir := filepath.Join(dir, ".agents")
	_ = os.Chmod(agentsDir, 0o700) //nolint:gosec // owner-only directory mode before removal; gosec expects a file mode for Chmod
	_ = os.Chmod(filepath.Join(agentsDir, "hooks.json"), 0o600)
}
