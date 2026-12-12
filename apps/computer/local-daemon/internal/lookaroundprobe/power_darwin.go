//go:build darwin

package lookaroundprobe

import (
	"bytes"
	"context"
	"os/exec"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const darwinWakeCheckTimeout = 2 * time.Second

func checkPlatformWakeState(ctx context.Context) WakeStatus {
	checkCtx, cancel := context.WithTimeout(ctx, darwinWakeCheckTimeout)
	defer cancel()

	// #nosec G204 -- Fixed system binary and static arguments, no shell invocation.
	cmd := exec.CommandContext(checkCtx, "pmset", "-g", "systemstate")
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := process.Run(checkCtx, cmd, 500*time.Millisecond); err != nil {
		// Fail open if pmset is unavailable or restricted so sweeps still work.
		return WakeStatus{Awake: true}
	}
	return ParseMacOSSystemState(out.String())
}
