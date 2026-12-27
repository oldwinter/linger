package resourcemanager

import (
	"os"
	"testing"
)

func TestResolveDaemonProcessStartMsReturnsZeroWhenLookupFails(t *testing.T) {
	t.Parallel()
	selfPID := os.Getpid()

	if got := resolveDaemonProcessStartMs(selfPID, func(int) (int64, bool) { return 0, false }); got != 0 {
		t.Fatalf("resolveDaemonProcessStartMs(lookup failed) = %d, want 0", got)
	}
	if got := resolveDaemonProcessStartMs(selfPID, func(int) (int64, bool) { return -5, true }); got != 0 {
		t.Fatalf("resolveDaemonProcessStartMs(non-positive) = %d, want 0", got)
	}
	if got := resolveDaemonProcessStartMs(selfPID, nil); got != 0 {
		t.Fatalf("resolveDaemonProcessStartMs(nil lookup) = %d, want 0", got)
	}
	if got := resolveDaemonProcessStartMs(selfPID+1, func(int) (int64, bool) { return 1700000000000, true }); got != 0 {
		t.Fatalf("resolveDaemonProcessStartMs(other pid) = %d, want 0", got)
	}
	if got := resolveDaemonProcessStartMs(selfPID, func(int) (int64, bool) { return 1700000000123, true }); got != 1700000000123 {
		t.Fatalf("resolveDaemonProcessStartMs(valid) = %d, want 1700000000123", got)
	}
}
