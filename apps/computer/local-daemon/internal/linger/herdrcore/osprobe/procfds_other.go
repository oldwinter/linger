//go:build !darwin && !linux

package osprobe

import (
	"context"
	"errors"
)

// OpenFilePaths returns nil on platforms without a zero-fork open-FD API so
// callers fall back to timestamp/session-metadata matching cleanly.
func OpenFilePaths(ctx context.Context, pid int32) ([]string, error) {
	if pid <= 0 {
		return nil, errors.New("pid must be positive")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return nil, nil
}
