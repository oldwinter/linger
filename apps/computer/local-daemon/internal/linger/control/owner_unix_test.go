//go:build !windows

package control

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// startOwner runs a process that leads its own session, like the Daemon, and
// records it as the state directory's owner.
func startOwner(t *testing.T, stateDirectory string) (*exec.Cmd, processRecord) {
	t.Helper()
	child := exec.Command("/bin/sh", "-c", "sleep 30 & sleep 30; wait")
	child.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { _ = child.Wait(); close(done) }()
	var record processRecord
	t.Cleanup(func() {
		select {
		case <-done:
			return
		default:
		}
		// Reuse the owner generation check, never signal a stale numeric PGID.
		if record.PID > 1 && record.StartTime != "" {
			if err := terminateProcessGroup(context.Background(), record, time.Second, time.Second); err != nil {
				t.Errorf("fixture teardown: %v", err)
			}
		}
		<-done
	})
	deadline := time.Now().Add(5 * time.Second)
	for {
		table, err := readProcessTable(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if found, ok := find(table, child.Process.Pid); ok && found.ProcessGroupID == child.Process.Pid {
			record = found
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("owner process did not appear")
		}
		time.Sleep(20 * time.Millisecond)
	}
	return child, record
}

func writeTestOwner(t *testing.T, stateDirectory string, record processRecord) {
	t.Helper()
	owner := Owner{PID: record.PID, ProcessGroupID: record.ProcessGroupID, StartTime: record.StartTime, Nonce: "owner-nonce"}
	if err := writeOwner(filepath.Join(stateDirectory, lockDirectoryName), owner); err != nil {
		t.Fatal(err)
	}
}

func TestStopOwnerTerminatesTheRecordedDaemonGroup(t *testing.T) {
	state := t.TempDir()
	if stopped, err := OwnerStopped(context.Background(), state); err != nil || !stopped {
		t.Fatalf("no owner: stopped=%v err=%v", stopped, err)
	}
	if found, err := StopOwner(context.Background(), state); err != nil || found {
		t.Fatalf("no owner: found=%v err=%v", found, err)
	}
	child, record := startOwner(t, state)
	writeTestOwner(t, state, record)
	if stopped, err := OwnerStopped(context.Background(), state); err != nil || stopped {
		t.Fatalf("live owner: stopped=%v err=%v", stopped, err)
	}
	if found, err := StopOwner(context.Background(), state); err != nil || !found {
		t.Fatalf("stop: found=%v err=%v", found, err)
	}
	if err := syscall.Kill(-child.Process.Pid, 0); err == nil {
		t.Fatal("owner process group survived")
	}
	if stopped, err := OwnerStopped(context.Background(), state); err != nil || !stopped {
		t.Fatalf("after stop: stopped=%v err=%v", stopped, err)
	}
}

func TestStopOwnerNeverSignalsAReusedProcessGeneration(t *testing.T) {
	state := t.TempDir()
	child, record := startOwner(t, state)
	record.StartTime = "another generation"
	writeTestOwner(t, state, record)
	if found, err := StopOwner(context.Background(), state); err != nil || !found {
		t.Fatalf("found=%v err=%v", found, err)
	}
	if err := syscall.Kill(child.Process.Pid, 0); err != nil {
		t.Fatalf("a different process generation was signalled: %v", err)
	}
}

func TestOwnerRecordMustBePrivate(t *testing.T) {
	state := t.TempDir()
	_, record := startOwner(t, state)
	writeTestOwner(t, state, record)
	if err := os.Chmod(filepath.Join(state, lockDirectoryName, ownerFileName), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := OwnerStopped(context.Background(), state); err == nil {
		t.Fatal("a readable owner record was trusted")
	}
}

type recordedSignal struct {
	target int
	signal syscall.Signal
}

func TestOwnerOwnershipDecisionsWithDeniedAndHiddenPIDs(t *testing.T) {
	t.Parallel()

	expected := processRecord{PID: 100, ParentPID: 1, ProcessGroupID: 100, State: "S", StartTime: "gen-1"}
	owner := Owner{PID: 100, ProcessGroupID: 100, StartTime: "gen-1", Nonce: "nonce-1"}

	t.Run("denied owner PID fails closed with no signals", func(t *testing.T) {
		t.Parallel()
		table := processTable{
			deniedPIDs: map[int]struct{}{100: {}},
		}
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			100*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) { return table, nil },
			func(int) error { return syscall.ESRCH },
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err == nil {
			t.Fatal("expected error when owner PID is denied, got nil")
		}
		if len(signals) != 0 {
			t.Fatalf("expected zero signals on denied owner PID, got %+v", signals)
		}

		stopped, err := ownerStoppedWith(
			context.Background(),
			owner,
			func(context.Context) (processTable, error) { return table, nil },
			func(int) error { return syscall.ESRCH },
			func(int) bool { return false },
		)
		if err == nil || stopped {
			t.Fatalf("ownerStoppedWith(denied owner) = (%v, %v), want (false, non-nil error)", stopped, err)
		}
	})

	t.Run("hidden foreign owner PID returning EPERM fails closed", func(t *testing.T) {
		t.Parallel()
		table := processTable{}
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			100*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) { return table, nil },
			func(pid int) error {
				if pid == 100 {
					return syscall.EPERM
				}
				return syscall.ESRCH
			},
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err == nil {
			t.Fatal("expected error when owner PID probe returns EPERM, got nil")
		}
		if len(signals) != 0 {
			t.Fatalf("expected zero signals on hidden EPERM owner PID, got %+v", signals)
		}

		stopped, err := ownerStoppedWith(
			context.Background(),
			owner,
			func(context.Context) (processTable, error) { return table, nil },
			func(pid int) error {
				if pid == 100 {
					return syscall.EPERM
				}
				return syscall.ESRCH
			},
			func(int) bool { return false },
		)
		if err == nil || stopped {
			t.Fatalf("ownerStoppedWith(hidden EPERM owner) = (%v, %v), want (false, non-nil error)", stopped, err)
		}
	})

	t.Run("denied group leader with visible member fails closed without signalling member", func(t *testing.T) {
		t.Parallel()
		table := processTable{
			processes: []processRecord{
				{PID: 101, ParentPID: 100, ProcessGroupID: 100, State: "S", StartTime: "child-1"},
			},
			deniedPIDs: map[int]struct{}{100: {}},
		}
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			100*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) { return table, nil },
			func(int) error { return syscall.ESRCH },
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err == nil {
			t.Fatal("expected error when group leader is denied, got nil")
		}
		if len(signals) != 0 {
			t.Fatalf("expected zero signals when group leader is denied, got %+v", signals)
		}
	})

	t.Run("unconfirmed missing group leader with visible member fails closed", func(t *testing.T) {
		t.Parallel()
		for _, probeErr := range []error{syscall.EPERM, nil} {
			table := processTable{
				processes: []processRecord{
					{PID: 101, ParentPID: 100, ProcessGroupID: 100, State: "S", StartTime: "child-1"},
				},
			}
			var signals []recordedSignal
			err := terminateProcessGroupWith(
				context.Background(),
				expected,
				100*time.Millisecond,
				100*time.Millisecond,
				func(context.Context) (processTable, error) { return table, nil },
				func(pid int) error {
					if pid == 100 {
						return probeErr
					}
					return syscall.ESRCH
				},
				func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
			)
			if err == nil {
				t.Fatalf("probeErr=%v: expected error when missing leader is unconfirmed, got nil", probeErr)
			}
			if len(signals) != 0 {
				t.Fatalf("probeErr=%v: expected zero signals when missing leader is unconfirmed, got %+v", probeErr, signals)
			}
		}
	})

	t.Run("previously tracked child becoming unreadable fails closed", func(t *testing.T) {
		t.Parallel()
		child := processRecord{PID: 101, ParentPID: 100, ProcessGroupID: 100, State: "S", StartTime: "child-1"}
		scans := []processTable{
			// Initial inspection scan in terminateProcessGroupWith.
			{processes: []processRecord{expected, child}},
			// First scan inside stopWithin(SIGTERM): signals -100.
			{processes: []processRecord{expected, child}},
			// Second scan inside stopWithin(SIGTERM): leader exited, child became unreadable.
			{deniedPIDs: map[int]struct{}{101: {}}},
		}
		scanIdx := 0
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			500*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) {
				if scanIdx >= len(scans) {
					return scans[len(scans)-1], nil
				}
				table := scans[scanIdx]
				scanIdx++
				return table, nil
			},
			func(int) error { return syscall.ESRCH },
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err == nil {
			t.Fatal("expected error when previously tracked child became unreadable, got nil")
		}
		if len(signals) != 1 || signals[0] != (recordedSignal{target: -100, signal: syscall.SIGTERM}) {
			t.Fatalf("expected only initial SIGTERM to -100 before scan 3 failed closed, got %+v", signals)
		}
	})

	t.Run("unrelated denied sibling PID does not block stop or status checks", func(t *testing.T) {
		t.Parallel()
		child := processRecord{PID: 101, ParentPID: 100, ProcessGroupID: 100, State: "S", StartTime: "child-1"}
		unrelatedDenied := map[int]struct{}{999: {}}
		scans := []processTable{
			{processes: []processRecord{expected, child}, deniedPIDs: unrelatedDenied},
			{processes: []processRecord{expected, child}, deniedPIDs: unrelatedDenied},
			{deniedPIDs: unrelatedDenied},
		}
		scanIdx := 0
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			500*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) {
				if scanIdx >= len(scans) {
					return scans[len(scans)-1], nil
				}
				table := scans[scanIdx]
				scanIdx++
				return table, nil
			},
			func(int) error { return syscall.ESRCH },
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err != nil {
			t.Fatalf("expected stop to succeed despite unrelated denied PID 999, got %v", err)
		}
		if len(signals) != 1 || signals[0] != (recordedSignal{target: -100, signal: syscall.SIGTERM}) {
			t.Fatalf("expected single SIGTERM to -100, got %+v", signals)
		}

		stopped, err := ownerStoppedWith(
			context.Background(),
			owner,
			func(context.Context) (processTable, error) {
				return processTable{processes: []processRecord{expected}, deniedPIDs: unrelatedDenied}, nil
			},
			func(int) error { return syscall.ESRCH },
			func(int) bool { return true },
		)
		if err != nil || stopped {
			t.Fatalf("ownerStoppedWith(live owner + unrelated denied) = (%v, %v), want (false, nil)", stopped, err)
		}

		stopped, err = ownerStoppedWith(
			context.Background(),
			owner,
			func(context.Context) (processTable, error) {
				return processTable{deniedPIDs: unrelatedDenied}, nil
			},
			func(int) error { return syscall.ESRCH },
			func(int) bool { return false },
		)
		if err != nil || !stopped {
			t.Fatalf("ownerStoppedWith(exited owner + unrelated denied) = (%v, %v), want (true, nil)", stopped, err)
		}
	})

	t.Run("confirmed vanished leader allows stopping orphaned visible member", func(t *testing.T) {
		t.Parallel()
		orphan := processRecord{PID: 101, ParentPID: 1, ProcessGroupID: 100, State: "S", StartTime: "child-1"}
		scans := []processTable{
			{processes: []processRecord{orphan}},
			{processes: []processRecord{orphan}},
			{},
		}
		scanIdx := 0
		var signals []recordedSignal
		err := terminateProcessGroupWith(
			context.Background(),
			expected,
			500*time.Millisecond,
			100*time.Millisecond,
			func(context.Context) (processTable, error) {
				if scanIdx >= len(scans) {
					return scans[len(scans)-1], nil
				}
				table := scans[scanIdx]
				scanIdx++
				return table, nil
			},
			func(int) error { return syscall.ESRCH },
			func(target int, sig syscall.Signal) { signals = append(signals, recordedSignal{target, sig}) },
		)
		if err != nil {
			t.Fatalf("expected confirmed leaderless group cleanup to succeed, got %v", err)
		}
		if len(signals) != 1 || signals[0] != (recordedSignal{target: 101, signal: syscall.SIGTERM}) {
			t.Fatalf("expected SIGTERM to orphaned member 101, got %+v", signals)
		}
	})
}
