//go:build !windows

package multimodal

import "syscall"

func probePIDAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	return syscall.Kill(pid, 0) == nil
}
