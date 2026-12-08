//go:build unix

package process

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"golang.org/x/sys/unix"
	"pgregory.net/rapid"
)

// TestPropertyUnixInheritedFDCleanupAndRangeFallback verifies commit 4706918f4
// (unix-inherited-fd-cleanup-and-range-fallback).
func TestPropertyUnixInheritedFDCleanupAndRangeFallback(t *testing.T) {
	t.Parallel()

	baseDir := t.TempDir()

	t.Run("CloseInheritedFDsFromDirectory", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			fdDir, err := os.MkdirTemp(baseDir, "fddir-*")
			if err != nil {
				t.Fatalf("MkdirTemp: %v", err)
			}
			defer func() { _ = os.RemoveAll(fdDir) }()

			type fdSpec struct {
				flags    int
				getErr   bool
				closeErr bool
			}

			specs := make(map[int]fdSpec)
			validEntryFDs := make(map[int]struct{})

			// Populate fdDir with mix of 0..2, valid FDs >= 3, negative numbers, and non-numeric filenames.
			entryCount := rapid.IntRange(0, 16).Draw(t, "entryCount")
			for range entryCount {
				kind := rapid.IntRange(0, 3).Draw(t, "entryKind")
				var name string
				switch kind {
				case 0:
					// stdio 0..2
					fd := rapid.IntRange(0, 2).Draw(t, "stdioFD")
					name = strconv.Itoa(fd)
				case 1:
					// negative or non-numeric
					name = rapid.SampledFrom([]string{"-1", "-42", "abc", "3a", "fd.txt"}).Draw(t, "badName")
				default:
					// valid FD >= 3
					fd := rapid.IntRange(3, 40).Draw(t, "validFD")
					name = strconv.Itoa(fd)
					validEntryFDs[fd] = struct{}{}
					if _, exists := specs[fd]; !exists {
						flags := 0
						if rapid.Bool().Draw(t, "cloexec") {
							flags = unix.FD_CLOEXEC
						}
						specs[fd] = fdSpec{
							flags:    flags,
							getErr:   rapid.Bool().Draw(t, "getErr"),
							closeErr: rapid.Bool().Draw(t, "closeErr"),
						}
					}
				}
				if err := os.WriteFile(filepath.Join(fdDir, name), nil, 0o600); err != nil {
					t.Fatalf("create fd entry %q: %v", name, err)
				}
			}

			closedCalls := make(map[int]int)
			getFlags := func(fd int) (int, error) {
				if fd < 3 {
					t.Fatalf("getFlags must never be called for stdio/negative fd %d", fd)
				}
				s, ok := specs[fd]
				if !ok || s.getErr {
					return 0, errors.New("ebadf")
				}
				return s.flags, nil
			}
			closeFD := func(fd int) error {
				if fd < 3 {
					t.Fatalf("closeFD must never be called for fd %d", fd)
				}
				closedCalls[fd]++
				s := specs[fd]
				if s.closeErr {
					return errors.New("close failed")
				}
				return nil
			}

			gotCount := closeInheritedFDsFrom(fdDir, getFlags, closeFD, func() int {
				t.Fatalf("limitFn should not be called when fdDir is readable")
				return 0
			})

			wantSuccess := 0
			for fd := range validEntryFDs {
				s := specs[fd]
				wantAttempt := !s.getErr && s.flags&unix.FD_CLOEXEC == 0
				gotAttempt := closedCalls[fd]
				if wantAttempt && gotAttempt != 1 {
					t.Fatalf("fd %d: closeFD calls=%d want 1", fd, gotAttempt)
				}
				if !wantAttempt && gotAttempt != 0 {
					t.Fatalf("fd %d (getErr=%v cloexec=%v): unexpected closeFD calls=%d", fd, s.getErr, s.flags&unix.FD_CLOEXEC != 0, gotAttempt)
				}
				if wantAttempt && !s.closeErr {
					wantSuccess++
				}
			}
			if gotCount != wantSuccess {
				t.Fatalf("closeInheritedFDsFrom count=%d want %d", gotCount, wantSuccess)
			}
		})
	})

	t.Run("CloseInheritedFDsRangeAndMissingDirFallback", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			limit := rapid.IntRange(-5, 32).Draw(t, "limit")
			type fdSpec struct {
				flags    int
				getErr   bool
				closeErr bool
			}
			specs := make(map[int]fdSpec)
			for fd := 3; fd < limit; fd++ {
				flags := 0
				if rapid.Bool().Draw(t, "rangeCloexec") {
					flags = unix.FD_CLOEXEC
				}
				specs[fd] = fdSpec{
					flags:    flags,
					getErr:   rapid.Bool().Draw(t, "rangeGetErr"),
					closeErr: rapid.Bool().Draw(t, "rangeCloseErr"),
				}
			}

			getCalls := 0
			closedCalls := make(map[int]int)
			getFlags := func(fd int) (int, error) {
				getCalls++
				if fd < 3 || fd >= limit {
					t.Fatalf("getFlags called out of range fd=%d limit=%d", fd, limit)
				}
				s := specs[fd]
				if s.getErr {
					return 0, errors.New("ebadf")
				}
				return s.flags, nil
			}
			closeFD := func(fd int) error {
				closedCalls[fd]++
				if specs[fd].closeErr {
					return errors.New("eio")
				}
				return nil
			}

			missingDir := filepath.Join(baseDir, "nonexistent-fd-dir")
			gotCount := closeInheritedFDsFrom(missingDir, getFlags, closeFD, func() int { return limit })

			if limit <= 3 {
				if gotCount != 0 || getCalls != 0 || len(closedCalls) != 0 {
					t.Fatalf("limit=%d <= 3 must make zero calls and return 0; got count=%d getCalls=%d closed=%v",
						limit, gotCount, getCalls, closedCalls)
				}
				return
			}

			wantSuccess := 0
			for fd := 3; fd < limit; fd++ {
				s := specs[fd]
				wantAttempt := !s.getErr && s.flags&unix.FD_CLOEXEC == 0
				if wantAttempt && closedCalls[fd] != 1 {
					t.Fatalf("fd %d: closeFD calls=%d want 1", fd, closedCalls[fd])
				}
				if !wantAttempt && closedCalls[fd] != 0 {
					t.Fatalf("fd %d: unexpected closeFD calls=%d", fd, closedCalls[fd])
				}
				if wantAttempt && !s.closeErr {
					wantSuccess++
				}
			}
			if gotCount != wantSuccess {
				t.Fatalf("fallback range count=%d want %d", gotCount, wantSuccess)
			}
		})
	})
}
