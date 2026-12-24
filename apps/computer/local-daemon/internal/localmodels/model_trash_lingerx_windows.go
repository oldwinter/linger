//go:build windows

package localmodels

import (
	"context"
	"fmt"
)

// moveToTrashPlatform fails closed on Windows. SHFileOperationW with
// FO_DELETE + FOF_ALLOWUNDO silently permanently deletes when the Recycle
// Bin is disabled, full, or unavailable (non-interactive sessions included),
// so it must never be called for a Trash (non-permanent) request. Until a
// true recycle-only API guarantees zero permanent deletion, Windows Trash
// reports ErrTrashUnavailable before touching anything; users can still
// explicitly choose permanent deletion instead.
func moveToTrashPlatform(ctx context.Context, path string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return "", fmt.Errorf("%w: Windows Recycle Bin cannot guarantee recoverable deletion", ErrTrashUnavailable)
}

func diskFreeBytesForDir(dir string) (uint64, error) {
	return diskFreeSpaceEx(dir)
}
