//go:build !windows

package control

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// OwnerStopped reports whether the Daemon recorded for stateDirectory is gone.
// Any process with its PID, or any member of its process group, counts as alive.
func OwnerStopped(ctx context.Context, stateDirectory string) (bool, error) {
	owner, err := readOwner(filepath.Join(stateDirectory, lockDirectoryName))
	if errors.Is(err, os.ErrNotExist) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	return ownerStoppedWith(ctx, owner, readProcessTable, probeProcess, groupExists)
}

func ownerStoppedWith(
	ctx context.Context,
	owner Owner,
	readTable func(context.Context) (processTable, error),
	probePID func(int) error,
	probeGroup func(int) bool,
) (bool, error) {
	table, err := readTable(ctx)
	if err != nil {
		return false, err
	}
	if err := checkIndeterminatePID(table, owner.PID, probePID); err != nil {
		return false, err
	}
	if err := checkIndeterminatePID(table, owner.ProcessGroupID, probePID); err != nil {
		return false, err
	}
	for _, record := range table.processes {
		if record.PID == owner.PID && !record.terminal() {
			return false, nil
		}
	}
	return !probeGroup(owner.ProcessGroupID), nil
}

// StopOwner terminates the recorded Daemon generation, its descendants and its
// process group. It reports whether an ownership record existed.
func StopOwner(ctx context.Context, stateDirectory string) (bool, error) {
	owner, err := readOwner(filepath.Join(stateDirectory, lockDirectoryName))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	expected := processRecord{PID: owner.PID, ProcessGroupID: owner.ProcessGroupID, StartTime: owner.StartTime}
	return true, terminateProcessGroup(ctx, expected, 10*time.Second, 2*time.Second)
}

func probeProcess(pid int) error {
	if pid <= 0 {
		return syscall.ESRCH
	}
	return syscall.Kill(pid, 0)
}

func groupExists(group int) bool {
	err := syscall.Kill(-group, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

// checkIndeterminatePID fails closed when pid could not be inspected due to a
// /proc permission denial or when pid is omitted from the snapshot yet probing
// it returns EPERM (for example, a hidden foreign PID under hidepid=2).
func checkIndeterminatePID(table processTable, pid int, probePID func(int) error) error {
	if pid <= 0 {
		return nil
	}
	if table.denied(pid) {
		return errors.New("unable to inspect Computer processes")
	}
	if _, found := find(table, pid); !found && errors.Is(probePID(pid), syscall.EPERM) {
		return errors.New("unable to inspect Computer processes")
	}
	return nil
}

type trackedGroup struct {
	expected  processRecord
	processes map[int]processRecord
	readTable func(context.Context) (processTable, error)
	probePID  func(int) error
	signalFn  func(int, syscall.Signal)
}

// terminateProcessGroup never signals a reused PID or a process group whose
// live leader is a different generation.
func terminateProcessGroup(ctx context.Context, expected processRecord, grace, force time.Duration) error {
	return terminateProcessGroupWith(ctx, expected, grace, force, readProcessTable, probeProcess, sendSignal)
}

func terminateProcessGroupWith(
	ctx context.Context,
	expected processRecord,
	grace, force time.Duration,
	readTable func(context.Context) (processTable, error),
	probePID func(int) error,
	signalFn func(int, syscall.Signal),
) error {
	table, err := readTable(ctx)
	if err != nil {
		return err
	}
	if err := checkIndeterminatePID(table, expected.PID, probePID); err != nil {
		return err
	}
	if err := checkIndeterminatePID(table, expected.ProcessGroupID, probePID); err != nil {
		return err
	}
	root, rootFound := find(table, expected.PID)
	if rootFound && !root.same(expected) {
		return nil
	}
	if rootFound && root.ProcessGroupID != root.PID {
		return fmt.Errorf("Computer daemon process %d does not own its process group", root.PID)
	}
	group, err := ownedGroup(table, expected, probePID)
	if err != nil {
		return err
	}
	if !rootFound && len(group) == 0 {
		return nil
	}
	tracked := trackedGroup{
		expected:  expected,
		processes: map[int]processRecord{},
		readTable: readTable,
		probePID:  probePID,
		signalFn:  signalFn,
	}
	tracked.add(table, group)
	if stopped, err := tracked.stopWithin(ctx, syscall.SIGTERM, grace); stopped || err != nil {
		return err
	}
	stopped, err := tracked.stopWithin(ctx, syscall.SIGKILL, force)
	if err == nil && !stopped {
		err = fmt.Errorf("Computer daemon process %d did not exit after SIGKILL", expected.PID)
	}
	return err
}

func (t *trackedGroup) checkIndeterminate(table processTable) error {
	if err := checkIndeterminatePID(table, t.expected.PID, t.probePID); err != nil {
		return err
	}
	if err := checkIndeterminatePID(table, t.expected.ProcessGroupID, t.probePID); err != nil {
		return err
	}
	for _, proc := range t.processes {
		if err := checkIndeterminatePID(table, proc.PID, t.probePID); err != nil {
			return err
		}
		if err := checkIndeterminatePID(table, proc.ProcessGroupID, t.probePID); err != nil {
			return err
		}
	}
	return nil
}

func (t *trackedGroup) add(table processTable, group []processRecord) {
	if root, ok := find(table, t.expected.PID); ok && root.same(t.expected) {
		pending := []int{root.PID}
		t.processes[root.PID] = root
		for len(pending) > 0 {
			parent := pending[len(pending)-1]
			pending = pending[:len(pending)-1]
			for _, record := range table.processes {
				if record.ParentPID == parent && !record.terminal() {
					if _, seen := t.processes[record.PID]; !seen {
						t.processes[record.PID] = record
						pending = append(pending, record.PID)
					}
				}
			}
		}
	}
	for _, record := range group {
		t.processes[record.PID] = record
	}
}

func (t *trackedGroup) stopWithin(ctx context.Context, signal syscall.Signal, budget time.Duration) (bool, error) {
	deadline := time.Now().Add(budget)
	for {
		table, err := t.readTable(ctx)
		if err != nil {
			return false, err
		}
		if err := t.checkIndeterminate(table); err != nil {
			return false, err
		}
		group, err := ownedGroup(table, t.expected, t.probePID)
		if err != nil {
			return false, err
		}
		t.add(table, group)
		if err := t.checkIndeterminate(table); err != nil {
			return false, err
		}
		live := make([]processRecord, 0, len(t.processes))
		for _, tracked := range t.processes {
			if current, ok := find(table, tracked.PID); ok && current.same(tracked) && !current.terminal() {
				live = append(live, current)
			}
		}
		if len(group) == 0 && len(live) == 0 {
			return true, nil
		}
		signalled := map[int]bool{}
		for _, member := range group {
			if member.same(t.expected) {
				t.signalFn(-t.expected.ProcessGroupID, signal)
				signalled[t.expected.ProcessGroupID] = true
				break
			}
		}
		for _, process := range live {
			if process.PID == process.ProcessGroupID && !signalled[process.ProcessGroupID] {
				t.signalFn(-process.ProcessGroupID, signal)
				signalled[process.ProcessGroupID] = true
			}
		}
		for _, process := range live {
			if !signalled[process.ProcessGroupID] {
				t.signalFn(process.PID, signal)
			}
		}
		if !time.Now().Before(deadline) {
			return false, nil
		}
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-time.After(min(25*time.Millisecond, time.Until(deadline))):
		}
	}
}

// ownedGroup returns the live members of the expected process group, or none
// when a different generation now leads it. It fails closed when the group
// leader is unreadable or cannot be confirmed absent before accepting a
// leaderless group.
func ownedGroup(table processTable, expected processRecord, probePID func(int) error) ([]processRecord, error) {
	if table.denied(expected.ProcessGroupID) {
		return nil, errors.New("unable to inspect Computer processes")
	}
	leader, leaderFound := find(table, expected.ProcessGroupID)
	if leaderFound && !leader.same(expected) {
		return nil, nil
	}
	var members []processRecord
	for _, record := range table.processes {
		if record.ProcessGroupID == expected.ProcessGroupID && !record.terminal() {
			members = append(members, record)
		}
	}
	if len(members) == 0 {
		return nil, nil
	}
	if !leaderFound && !errors.Is(probePID(expected.ProcessGroupID), syscall.ESRCH) {
		return nil, errors.New("unable to inspect Computer processes")
	}
	return members, nil
}

func find(table processTable, pid int) (processRecord, bool) {
	for _, record := range table.processes {
		if record.PID == pid {
			return record, true
		}
	}
	return processRecord{}, false
}

func sendSignal(pid int, signal syscall.Signal) {
	_ = syscall.Kill(pid, signal)
}
