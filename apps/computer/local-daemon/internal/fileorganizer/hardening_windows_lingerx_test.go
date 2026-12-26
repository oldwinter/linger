//go:build windows

package fileorganizer

import (
	"errors"
	"testing"

	"golang.org/x/sys/windows"
)

func TestHardeningWindowsRenameErrorClassification(t *testing.T) {
	if err := classifyWindowsRenameErr(windows.STATUS_OBJECT_NAME_COLLISION); !errors.Is(err, errOccupied) || issue(err) != "occupied" {
		t.Fatalf("expected STATUS_OBJECT_NAME_COLLISION -> errOccupied, got %v (%q)", err, issue(err))
	}
	for _, status := range []windows.NTStatus{
		windows.STATUS_OBJECT_NAME_NOT_FOUND,
		windows.STATUS_OBJECT_PATH_NOT_FOUND,
		windows.STATUS_FILE_IS_A_DIRECTORY,
	} {
		if err := classifyWindowsRenameErr(status); !errors.Is(err, errChanged) || issue(err) != "changed" {
			t.Fatalf("expected %v -> errChanged, got %v (%q)", status, err, issue(err))
		}
	}
}
