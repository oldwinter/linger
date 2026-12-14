//go:build darwin

package localtools

import (
	"context"
	"fmt"
	"os/exec"
	"time"
)

func focusOpenKitchenBrowserWindow(ctx context.Context, profileDir string) {
	if profileDir == "" {
		return
	}
	pid := readProfileLockPID(profileDir)
	if pid <= 1 {
		return
	}
	focusCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	script := fmt.Sprintf(`tell application "System Events" to set frontmost of first process whose unix id is %d to true`, pid)
	_ = exec.CommandContext(focusCtx, "/usr/bin/osascript", "-e", script).Run()
}
