//go:build !windows

package worktree

import "os/exec"

func hideSubprocessWindow(*exec.Cmd) {}
