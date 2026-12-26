//go:build windows

package fileorganizer

import (
	"errors"
	"fmt"
	"os"
	"runtime"
	"unsafe"

	statefs "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"golang.org/x/sys/windows"
)

func tokenHasAdminMembership(direct, linked func(*windows.SID) bool, adminSID *windows.SID) bool {
	if direct != nil && direct(adminSID) {
		return true
	}
	return linked != nil && linked(adminSID)
}

func currentProcessDirectAdmin(adminSID *windows.SID) bool {
	member, err := windows.Token(0).IsMember(adminSID)
	return err == nil && member
}

func currentProcessLinkedAdmin(adminSID *windows.SID) bool {
	linked, err := windows.GetCurrentProcessToken().GetLinkedToken()
	if err != nil {
		return false
	}
	defer linked.Close()
	member, err := linked.IsMember(adminSID)
	return err == nil && member
}

func windowsOwnerMatches(owner, current *windows.SID, directAdmin, linkedAdmin func(*windows.SID) bool) bool {
	if owner == nil {
		return false
	}
	if current != nil && windows.EqualSid(owner, current) {
		return true
	}
	if !owner.IsWellKnown(windows.WinBuiltinAdministratorsSid) {
		return false
	}
	adminSID, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		return false
	}
	return tokenHasAdminMembership(directAdmin, linkedAdmin, adminSID)
}

// tightenPinnedDirOS applies a protected owner-only DACL directly on the
// pinned *os.Root directory object via handle-relative NtCreateFile (empty
// ObjectName relative to RootDirectory), eliminating any post-pin path lookup
// or rename/junction replacement window.
func tightenPinnedDirOS(dirRoot *os.Root) error {
	dirFile, err := dirRoot.Open(".")
	if err != nil {
		return err
	}
	defer dirFile.Close()
	if err := statefs.CheckFile(dirFile, "directory", true); err == nil {
		return nil
	}
	emptyName, err := windows.NewNTUnicodeString("")
	if err != nil {
		return err
	}
	oa := windows.OBJECT_ATTRIBUTES{
		ObjectName:    emptyName,
		RootDirectory: windows.Handle(dirFile.Fd()),
	}
	oa.Length = uint32(unsafe.Sizeof(oa))
	var h windows.Handle
	var iosb windows.IO_STATUS_BLOCK
	err = windows.NtCreateFile(
		&h,
		windows.FILE_READ_ATTRIBUTES|windows.READ_CONTROL|windows.WRITE_DAC,
		&oa,
		&iosb,
		nil,
		0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		windows.FILE_OPEN,
		windows.FILE_DIRECTORY_FILE|windows.FILE_OPEN_REPARSE_POINT,
		0,
		0,
	)
	runtime.KeepAlive(dirFile)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)

	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return errors.New("private directory is unsafe")
	}
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return err
	}
	owner, _, err := sd.Owner()
	current, currentErr := statefs.CurrentSID()
	if err != nil || currentErr != nil || !windowsOwnerMatches(owner, current, currentProcessDirectAdmin, currentProcessLinkedAdmin) {
		return errors.New("private directory belongs to another user")
	}
	desired, err := statefs.SecurityDescriptor()
	if err != nil {
		return err
	}
	dacl, _, err := desired.DACL()
	if err != nil {
		return err
	}
	if err := windows.SetSecurityInfo(
		h,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil,
		nil,
		dacl,
		nil,
	); err != nil {
		return fmt.Errorf("protect private directory: %w", err)
	}
	return statefs.CheckFile(dirFile, "directory", true)
}
