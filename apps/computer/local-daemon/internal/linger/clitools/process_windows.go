package clitools

import (
	"context"
	"os/exec"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// Windows Job Objects bind all descendants to the command lifetime.
func runCommand(ctx context.Context, cmd *exec.Cmd) error {
	return process.Run(ctx, cmd, 250*time.Millisecond)
}
