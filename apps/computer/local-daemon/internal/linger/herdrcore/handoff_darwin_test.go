//go:build darwin

package herdrcore

import (
	"syscall"
	"testing"
)

func TestHandoffRetiredHoldersFiltering(t *testing.T) {
	var signaled []int
	count, err := handoffRetiredHoldersWith(t.Context(), []uint32{0, 1, 9999, 10001, 10002}, 9999, func(pid int) error {
		if pid == 10002 {
			return syscall.ESRCH
		}
		signaled = append(signaled, pid)
		return nil
	})
	if err != nil {
		t.Fatalf("handoffRetiredHoldersWith error: %v", err)
	}
	if count != 1 || len(signaled) != 1 || signaled[0] != 10001 {
		t.Fatalf("got count=%d signaled=%v, want count=1 signaled=[10001]", count, signaled)
	}
}
