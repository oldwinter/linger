//go:build darwin

package localtools

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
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
	cmd := exec.Command("/usr/bin/osascript", "-e", script)
	_ = process.Run(focusCtx, cmd, 500*time.Millisecond)
}

func readProfileLockPID(profileDir string) int {
	target, err := os.Readlink(filepath.Join(profileDir, "SingletonLock"))
	if err != nil {
		return 0
	}
	dash := strings.LastIndex(target, "-")
	if dash < 0 || dash+1 >= len(target) {
		return 0
	}
	pid, err := strconv.Atoi(target[dash+1:])
	if err != nil || pid <= 1 {
		return 0
	}
	return pid
}
