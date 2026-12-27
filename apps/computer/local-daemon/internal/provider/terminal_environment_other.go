//go:build windows

package provider

import "os/exec"

func detachTerminalProbe(*exec.Cmd) {}
