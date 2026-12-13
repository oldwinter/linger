//go:build !windows

package herdrcore

import "os/exec"

func hideSubprocessWindow(*exec.Cmd) {}
