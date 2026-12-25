package lifecycle

import (
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"
	"syscall"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
)

func TestComputePTYReserve(t *testing.T) {
	cases := []struct {
		max  int
		want int
	}{
		{max: 511, want: 102},
		{max: 500, want: 100},
		{max: 480, want: 96},
		{max: 200, want: 96},
		{max: 96, want: 96},
		{max: 64, want: 64},
		{max: 0, want: 0},
		{max: -5, want: 0},
	}
	for _, tc := range cases {
		if got := ComputePTYReserve(tc.max); got != tc.want {
			t.Errorf("ComputePTYReserve(%d) = %d, want %d", tc.max, got, tc.want)
		}
	}
}

func TestIsPTYExhaustedError(t *testing.T) {
	exhausted := []error{
		syscall.ENXIO,
		fmt.Errorf("wrapped: %w", syscall.ENXIO),
		fmt.Errorf("openpty failed: %w", syscall.ENOSPC),
		&os.PathError{Op: "open", Path: "/dev/ptmx", Err: syscall.ENOSPC},
		&herdrcore.Error{Code: -32000, Kind: herdrcore.ErrKindSpawnFailed, Message: "openpty failed: Device not configured (os error 6)"},
		&herdrcore.Error{Code: -32000, Kind: herdrcore.ErrKindIO, Message: "ptmx allocation failed: os error 28"},
		&herdrcore.Error{Code: -32000, Kind: "pty_exhausted", Message: "out of ptys"},
		errors.New("failed to open pty: ENXIO"),
	}
	for _, err := range exhausted {
		if !IsPTYExhaustedError(err) {
			t.Errorf("expected IsPTYExhaustedError(%v) == true", err)
		}
	}

	nonExhausted := []error{
		nil,
		errors.New("permission denied"),
		syscall.ENOSPC,
		&os.PathError{Op: "write", Path: "test.log", Err: syscall.ENOSPC},
		&herdrcore.Error{Code: -32602, Kind: herdrcore.ErrKindInvalidParams, Message: "invalid cols"},
		&herdrcore.Error{Code: -32000, Kind: herdrcore.ErrKindIO, Message: "connection refused (os error 61)"},
		&herdrcore.Error{Code: -32000, Kind: herdrcore.ErrKindIO, Message: "operation timed out (os error 60)"},
		errors.New("connect unix /tmp/hc.sock: connection refused (os error 61)"),
		errors.New("disk full: os error 28"),
		errors.New("write file failed: ENOSPC"),
	}
	for _, err := range nonExhausted {
		if IsPTYExhaustedError(err) {
			t.Errorf("expected IsPTYExhaustedError(%v) == false", err)
		}
	}
}

func TestFormatPTYExhaustedMessage(t *testing.T) {
	msg := FormatPTYExhaustedMessage(&PTYUsage{Used: 430, Max: 511, Reserve: 102})
	if !strings.Contains(msg, "430/511") || !strings.Contains(msg, "102") {
		t.Fatalf("unexpected message: %q", msg)
	}
	fallback := FormatPTYExhaustedMessage(nil)
	if !strings.Contains(fallback, "Host PTY limit reached") {
		t.Fatalf("unexpected fallback message: %q", fallback)
	}
}

func TestReadPTYUsageLiveSmoke(t *testing.T) {
	usage, err := ReadPTYUsage()
	if err != nil {
		t.Fatalf("ReadPTYUsage() error: %v", err)
	}
	if runtime.GOOS == "darwin" || runtime.GOOS == "linux" {
		if usage == nil {
			t.Fatalf("expected non-nil PTYUsage on %s", runtime.GOOS)
		}
		if usage.Max <= 0 || usage.Used < 0 || usage.Reserve != ComputePTYReserve(usage.Max) {
			t.Fatalf("unexpected live PTYUsage: %+v", usage)
		}
	}
}
