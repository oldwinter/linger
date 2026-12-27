//go:build unix

package multimodal

import (
	"errors"
	"syscall"
	"testing"
	"time"
)

const supportsProcessAliveProbe = true

func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return !errors.Is(err, syscall.ESRCH)
}

func assertGrandchildReaped(t *testing.T, pid int, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if err := syscall.Kill(pid, 0); errors.Is(err, syscall.ESRCH) {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	// The receipt cannot prove birth identity. The helper exits on fixture teardown.
	t.Fatalf("grandchild pid %d survived managed sidecar exit (process group not reaped)", pid)
}
