//go:build windows

package storagemanager

import (
	"context"
	"fmt"
	"time"
)

// moveToOSTrashPlatform returns errHistoryTrashUnavailable on Windows so
// moveToTrashOrQuarantine automatically uses the guaranteed-recoverable 7-day
// soft quarantine under <StateDirectory>/storage-quarantine/ (avoiding
// SHFileOperationW silent permanent deletion when Recycle Bin is full,
// disabled, or running in a non-interactive daemon session).
func moveToOSTrashPlatform(ctx context.Context, _ string, _ string, _ time.Time) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return "", fmt.Errorf("%w: falling back to Windows soft quarantine for guaranteed recoverability", errHistoryTrashUnavailable)
}
