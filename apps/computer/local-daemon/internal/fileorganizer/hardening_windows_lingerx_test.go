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

func TestHardeningWindowsOwnerMatchesUACLinkedToken(t *testing.T) {
	adminSID, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	must(t, err)
	worldSID, err := windows.CreateWellKnownSid(windows.WinWorldSid)
	must(t, err)
	userSID, err := windows.CreateWellKnownSid(windows.WinAuthenticatedUserSid)
	must(t, err)

	alwaysTrue := func(*windows.SID) bool { return true }
	alwaysFalse := func(*windows.SID) bool { return false }

	if !windowsOwnerMatches(userSID, userSID, alwaysFalse, alwaysFalse) {
		t.Fatal("expected exact current-user SID match to succeed")
	}
	if !windowsOwnerMatches(adminSID, userSID, alwaysTrue, alwaysFalse) {
		t.Fatal("expected direct Administrators membership to succeed")
	}
	if !windowsOwnerMatches(adminSID, userSID, alwaysFalse, alwaysTrue) {
		t.Fatal("expected UAC split-token linked Administrators membership to succeed")
	}
	if windowsOwnerMatches(adminSID, userSID, alwaysFalse, alwaysFalse) {
		t.Fatal("expected non-admin user to be rejected for Administrators-owned dir")
	}
	if windowsOwnerMatches(worldSID, userSID, alwaysTrue, alwaysTrue) {
		t.Fatal("expected unrelated owner SID to be rejected even for admin user")
	}
}
