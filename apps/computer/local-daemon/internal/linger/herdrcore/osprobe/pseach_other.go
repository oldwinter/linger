//go:build !darwin && !linux

package osprobe

import (
	"context"
	"errors"
)

// InspectProcess returns a bounded stub on platforms without procfs or Darwin
// sysctl process tables, avoiding subprocess forks on hot polling paths.
func InspectProcess(ctx context.Context, pid int32) (ProcessInfo, error) {
	if pid <= 0 {
		return ProcessInfo{}, errors.New("pid must be positive")
	}
	if err := ctx.Err(); err != nil {
		return ProcessInfo{}, err
	}
	return ProcessInfo{PID: pid}, nil
}

// ListProcesses returns nil without forking subprocesses on non-Unix platforms.
func ListProcesses(ctx context.Context, _ bool) ([]ProcessInfo, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return nil, nil
}
