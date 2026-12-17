package voicemedia

import (
	"context"
	"os/exec"
)

// NewCommandContext creates an exec.Cmd configured to avoid flashing a
// console window on Windows.
func NewCommandContext(ctx context.Context, name string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, name, args...)
	hideCommandWindow(cmd)
	return cmd
}

func newCommandContext(ctx context.Context, name string, args ...string) *exec.Cmd {
	return NewCommandContext(ctx, name, args...)
}
