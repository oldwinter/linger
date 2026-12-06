//go:build windows

package native

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func sealAntigravityHookDir(dir, agentsDir, hooksFile string) error {
	sid, err := privatefs.CurrentSID()
	if err != nil {
		return fmt.Errorf("resolve Windows SID for Antigravity hook sealing: %w", err)
	}
	sidStr := sid.String()
	fileSD, err := windows.SecurityDescriptorFromString("O:" + sidStr + "D:P(A;;GXGR;;;" + sidStr + ")(A;;FA;;;SY)")
	if err != nil {
		return fmt.Errorf("build Windows read-only file descriptor: %w", err)
	}
	dirSD, err := windows.SecurityDescriptorFromString("O:" + sidStr + "D:P(A;OICI;GXGR;;;" + sidStr + ")(A;OICI;FA;;;SY)")
	if err != nil {
		return fmt.Errorf("build Windows read-only directory descriptor: %w", err)
	}
	if err := applyWindowsProtectedDACL(hooksFile, fileSD); err != nil {
		return fmt.Errorf("seal Antigravity hooks.json DACL: %w", err)
	}
	if err := applyWindowsProtectedDACL(agentsDir, dirSD); err != nil {
		return fmt.Errorf("seal Antigravity .agents dir DACL: %w", err)
	}
	if err := applyWindowsProtectedDACL(dir, dirSD); err != nil {
		return fmt.Errorf("seal Antigravity hook dir DACL: %w", err)
	}
	return nil
}

func unlockAntigravityHookDir(dir string) {
	if dir == "" {
		return
	}
	sd, err := privatefs.SecurityDescriptor()
	if err != nil {
		return
	}
	agentsDir := filepath.Join(dir, ".agents")
	hooksFile := filepath.Join(agentsDir, "hooks.json")
	for _, target := range []string{dir, agentsDir, hooksFile} {
		if _, statErr := os.Lstat(target); errors.Is(statErr, os.ErrNotExist) {
			continue
		}
		_ = applyWindowsProtectedDACL(target, sd)
	}
}

func applyWindowsProtectedDACL(target string, sd *windows.SECURITY_DESCRIPTOR) error {
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	if dacl == nil {
		return errors.New("security descriptor has no DACL")
	}
	abs, err := filepath.Abs(target)
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(
		abs,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil,
		nil,
		dacl,
		nil,
	)
}
