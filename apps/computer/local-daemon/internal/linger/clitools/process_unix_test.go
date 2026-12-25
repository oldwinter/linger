//go:build !windows

package clitools

import (
	"errors"
	"strconv"
	"syscall"
	"testing"
	"time"
)

func assertChildGone(t *testing.T, raw string) {
	t.Helper()
	pid, err := strconv.Atoi(raw)
	if err != nil || pid < 1 {
		t.Fatal("invalid child")
	}
	for range 100 {
		if errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("package manager descendant survived cancellation")
}
