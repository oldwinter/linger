//go:build windows

package localmodels

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// moveToTrashPlatform sends path to the Windows Recycle Bin via
// Microsoft.VisualBasic.FileIO.FileSystem. The path travels via environment
// (never interpolated into the script text), so no quoting escapes are
// possible. Without PowerShell the move fails closed.
func moveToTrashPlatform(ctx context.Context, path string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	powershell, err := exec.LookPath("powershell.exe")
	if err != nil {
		if powershell, err = exec.LookPath("pwsh.exe"); err != nil {
			return "", fmt.Errorf("%w: no PowerShell available for Recycle Bin", ErrTrashUnavailable)
		}
	}
	isDir := false
	if info, serr := os.Stat(path); serr == nil && info.IsDir() {
		isDir = true
	}
	script := "Add-Type -AssemblyName Microsoft.VisualBasic; " +
		"if ($env:LINGER_TRASH_IS_DIR -eq '1') { " +
		"[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:LINGER_TRASH_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin') " +
		"} else { " +
		"[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:LINGER_TRASH_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin') }"
	cmd := exec.CommandContext(ctx, powershell, "-NoProfile", "-NonInteractive", "-Command", script)
	process.Prepare(cmd)
	cmd.Env = append(os.Environ(),
		"LINGER_TRASH_PATH="+path,
		"LINGER_TRASH_IS_DIR="+map[bool]string{true: "1", false: "0"}[isDir],
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("%w: Recycle Bin move failed: %w (%s)", ErrTrashUnavailable, err, strings.TrimSpace(string(out)))
	}
	if _, serr := os.Stat(path); serr == nil {
		return "", fmt.Errorf("%w: Recycle Bin move left the source in place", ErrTrashUnavailable)
	}
	return "", nil
}

func diskFreeBytesForDir(dir string) (uint64, error) {
	return diskFreeSpaceEx(dir)
}
