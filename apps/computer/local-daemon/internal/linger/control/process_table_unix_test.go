//go:build !windows

package control

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"syscall"
	"testing"
)

type fakeProcDirEntry struct {
	name string
}

func (e fakeProcDirEntry) Name() string               { return e.name }
func (e fakeProcDirEntry) IsDir() bool                { return true }
func (e fakeProcDirEntry) Type() fs.FileMode          { return fs.ModeDir }
func (e fakeProcDirEntry) Info() (fs.FileInfo, error) { return nil, fs.ErrInvalid }

func validLinuxProcStat(pid int, comm, state string, ppid, pgid int, startTime string) []byte {
	return []byte(fmt.Sprintf(
		"%d (%s) %s %d %d 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 %s 0 0\n",
		pid, comm, state, ppid, pgid, startTime,
	))
}

func TestReadLinuxProcessWithClassifiesVanishedAndDeniedErrors(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name       string
		err        error
		wantStatus linuxProcReadStatus
	}{
		{
			name:       "os.ErrNotExist",
			err:        os.ErrNotExist,
			wantStatus: linuxProcReadSkipped,
		},
		{
			name:       "wrapped ENOENT",
			err:        &os.PathError{Op: "open", Path: "/proc/42/stat", Err: syscall.ENOENT},
			wantStatus: linuxProcReadSkipped,
		},
		{
			name:       "bare ESRCH",
			err:        syscall.ESRCH,
			wantStatus: linuxProcReadSkipped,
		},
		{
			name:       "wrapped ESRCH on read",
			err:        &os.PathError{Op: "read", Path: "/proc/42/stat", Err: syscall.ESRCH},
			wantStatus: linuxProcReadSkipped,
		},
		{
			name:       "os.ErrPermission",
			err:        os.ErrPermission,
			wantStatus: linuxProcReadDenied,
		},
		{
			name:       "wrapped EACCES",
			err:        &os.PathError{Op: "open", Path: "/proc/42/stat", Err: syscall.EACCES},
			wantStatus: linuxProcReadDenied,
		},
		{
			name:       "wrapped EPERM",
			err:        &os.PathError{Op: "open", Path: "/proc/42/stat", Err: syscall.EPERM},
			wantStatus: linuxProcReadDenied,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			record, status, err := readLinuxProcessWith(42, func(path string) ([]byte, error) {
				if path != "/proc/42/stat" {
					t.Fatalf("unexpected path %q", path)
				}
				return nil, tc.err
			})
			if err != nil {
				t.Fatalf("readLinuxProcessWith(42) err=%v, want nil", err)
			}
			if status != tc.wantStatus {
				t.Fatalf("readLinuxProcessWith(42) status=%v, want %v", status, tc.wantStatus)
			}
			if record != (processRecord{}) {
				t.Fatalf("readLinuxProcessWith(42) record=%+v, want zero value", record)
			}
		})
	}
}

func TestReadLinuxProcessWithPropagatesUnexpectedAndMalformedErrors(t *testing.T) {
	t.Parallel()

	t.Run("EIO is propagated", func(t *testing.T) {
		t.Parallel()
		record, status, err := readLinuxProcessWith(42, func(string) ([]byte, error) {
			return nil, &os.PathError{Op: "read", Path: "/proc/42/stat", Err: syscall.EIO}
		})
		if err == nil {
			t.Fatalf("expected error on EIO, got status=%v record=%+v", status, record)
		}
		if status != linuxProcReadSkipped {
			t.Fatalf("expected skipped status on EIO error, got status=%v record=%+v", status, record)
		}
	})

	t.Run("malformed readable stat is propagated", func(t *testing.T) {
		t.Parallel()
		malformed := []byte("42 (daemon) S notanint 42 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 12345 0 0\n")
		record, status, err := readLinuxProcessWith(42, func(string) ([]byte, error) {
			return malformed, nil
		})
		if err == nil {
			t.Fatalf("expected malformed stat error, got status=%v record=%+v", status, record)
		}
		if status != linuxProcReadSkipped {
			t.Fatalf("expected skipped status on malformed stat, got status=%v record=%+v", status, record)
		}
	})

	t.Run("multi-char state is rejected as malformed", func(t *testing.T) {
		t.Parallel()
		malformed := validLinuxProcStat(42, "daemon", "SS", 1, 42, "12345")
		if _, status, err := readLinuxProcessWith(42, func(string) ([]byte, error) {
			return malformed, nil
		}); err == nil || status != linuxProcReadSkipped {
			t.Fatalf("expected malformed stat error for state SS, got status=%v err=%v", status, err)
		}
	})
}

func TestReadLinuxProcessWithParsesValidAndSkipsTruncatedOrKernel(t *testing.T) {
	t.Parallel()

	t.Run("valid stat with spaces and parentheses in comm", func(t *testing.T) {
		t.Parallel()
		stat := validLinuxProcStat(123, "my (daemon) 1", "S", 1, 123, "987654")
		record, status, err := readLinuxProcessWith(123, func(string) ([]byte, error) {
			return stat, nil
		})
		if err != nil || status != linuxProcReadFound {
			t.Fatalf("readLinuxProcessWith(123) = (%+v, %v, %v), want found err=nil", record, status, err)
		}
		want := processRecord{
			PID:            123,
			ParentPID:      1,
			ProcessGroupID: 123,
			State:          "S",
			StartTime:      "987654",
		}
		if record != want {
			t.Fatalf("record = %+v, want %+v", record, want)
		}
	})

	t.Run("truncated stat without closing paren is skipped", func(t *testing.T) {
		t.Parallel()
		record, status, err := readLinuxProcessWith(123, func(string) ([]byte, error) {
			return []byte("123 (exiting"), nil
		})
		if err != nil || status != linuxProcReadSkipped || record != (processRecord{}) {
			t.Fatalf("got (%+v, %v, %v), want zero skipped record", record, status, err)
		}
	})

	t.Run("kernel thread with pgid 0 is skipped", func(t *testing.T) {
		t.Parallel()
		stat := validLinuxProcStat(2, "kthreadd", "S", 0, 0, "1")
		record, status, err := readLinuxProcessWith(2, func(string) ([]byte, error) {
			return stat, nil
		})
		if err != nil || status != linuxProcReadSkipped || record != (processRecord{}) {
			t.Fatalf("got (%+v, %v, %v), want zero skipped record", record, status, err)
		}
	})
}

func TestReadLinuxProcessTableWithTracksDeniedSeparatelyFromVanishedAndSiblings(t *testing.T) {
	t.Parallel()

	entries := []os.DirEntry{
		fakeProcDirEntry{name: "self"},
		fakeProcDirEntry{name: "uptime"},
		fakeProcDirEntry{name: "0"},
		fakeProcDirEntry{name: "100"},
		fakeProcDirEntry{name: "101"},
		fakeProcDirEntry{name: "102"},
		fakeProcDirEntry{name: "103"},
		fakeProcDirEntry{name: "104"},
		fakeProcDirEntry{name: "200"},
	}
	readFile := func(path string) ([]byte, error) {
		switch path {
		case "/proc/100/stat":
			return validLinuxProcStat(100, "daemon-a", "S", 1, 100, "1111"), nil
		case "/proc/101/stat":
			return nil, &os.PathError{Op: "read", Path: path, Err: syscall.ESRCH}
		case "/proc/102/stat":
			return nil, &os.PathError{Op: "open", Path: path, Err: syscall.EPERM}
		case "/proc/103/stat":
			return nil, &os.PathError{Op: "open", Path: path, Err: syscall.EACCES}
		case "/proc/104/stat":
			return nil, &os.PathError{Op: "open", Path: path, Err: syscall.ENOENT}
		case "/proc/200/stat":
			return validLinuxProcStat(200, "worker-b", "R", 100, 100, "2222"), nil
		default:
			return nil, fmt.Errorf("unexpected read path %q", path)
		}
	}

	table, err := readLinuxProcessTableWith(
		context.Background(),
		func() ([]os.DirEntry, error) { return entries, nil },
		readFile,
	)
	if err != nil {
		t.Fatalf("readLinuxProcessTableWith err=%v, want nil", err)
	}
	if len(table.processes) != 2 {
		t.Fatalf("len(table.processes) = %d (%+v), want 2", len(table.processes), table.processes)
	}
	want0 := processRecord{PID: 100, ParentPID: 1, ProcessGroupID: 100, State: "S", StartTime: "1111"}
	want1 := processRecord{PID: 200, ParentPID: 100, ProcessGroupID: 100, State: "R", StartTime: "2222"}
	if table.processes[0] != want0 || table.processes[1] != want1 {
		t.Fatalf("table.processes = %+v, want [%+v %+v]", table.processes, want0, want1)
	}
	if !table.denied(102) || !table.denied(103) {
		t.Fatalf("expected denied PIDs 102 and 103 to be recorded, got %+v", table.deniedPIDs)
	}
	for _, notDenied := range []int{100, 101, 104, 200} {
		if table.denied(notDenied) {
			t.Fatalf("PID %d should not be marked denied, got %+v", notDenied, table.deniedPIDs)
		}
	}
}

func TestReadLinuxProcessTableWithPropagatesFatalErrors(t *testing.T) {
	t.Parallel()

	t.Run("unexpected EIO aborts scan", func(t *testing.T) {
		t.Parallel()
		entries := []os.DirEntry{
			fakeProcDirEntry{name: "100"},
			fakeProcDirEntry{name: "101"},
		}
		_, err := readLinuxProcessTableWith(
			context.Background(),
			func() ([]os.DirEntry, error) { return entries, nil },
			func(path string) ([]byte, error) {
				if path == "/proc/100/stat" {
					return validLinuxProcStat(100, "daemon", "S", 1, 100, "1111"), nil
				}
				return nil, &os.PathError{Op: "read", Path: path, Err: syscall.EIO}
			},
		)
		if err == nil {
			t.Fatal("expected EIO to abort table scan")
		}
	})

	t.Run("readProcDir error aborts scan", func(t *testing.T) {
		t.Parallel()
		_, err := readLinuxProcessTableWith(
			context.Background(),
			func() ([]os.DirEntry, error) { return nil, syscall.EIO },
			func(string) ([]byte, error) { return nil, errors.New("should not read") },
		)
		if err == nil {
			t.Fatal("expected readProcDir error to abort table scan")
		}
	})

	t.Run("cancelled context aborts scan", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		_, err := readLinuxProcessTableWith(
			ctx,
			func() ([]os.DirEntry, error) { return []os.DirEntry{fakeProcDirEntry{name: "100"}}, nil },
			func(string) ([]byte, error) { return nil, errors.New("should not read") },
		)
		if err == nil {
			t.Fatal("expected cancelled context error")
		}
	})
}
