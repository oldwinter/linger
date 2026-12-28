//go:build windows

package privatefs

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

// verifyBackupSemanticsBypassOrFatal is called only after a CreateFile probe
// with FILE_FLAG_BACKUP_SEMANTICS unexpectedly succeeded against a restricted
// DACL. It opens a regular file carrying the same restricted DACL without
// FILE_FLAG_BACKUP_SEMANTICS; only when that ordinary open returns exact
// ERROR_ACCESS_DENIED (independently proving the DACL denies access and only
// backup semantics bypassed it) does it skip. Any other outcome fails loudly so
// misconfigured SDDLs or LocalSystem matches are never silently masked.
func verifyBackupSemanticsBypassOrFatal(t *testing.T, probeFilePath string, access uint32, label string) {
	t.Helper()
	ptr, err := windows.UTF16PtrFromString(win32ExtendedPath(probeFilePath))
	if err != nil {
		t.Fatalf("UTF16PtrFromString(%q): %v", probeFilePath, err)
	}
	h, openErr := windows.CreateFile(ptr, access, shareAll, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if openErr == nil {
		_ = windows.CloseHandle(h)
		t.Fatalf("expected %s open on %s to fail with ERROR_ACCESS_DENIED even without FILE_FLAG_BACKUP_SEMANTICS (DACL did not deny access)", label, probeFilePath)
	}
	if !errors.Is(openErr, windows.ERROR_ACCESS_DENIED) {
		t.Fatalf("ordinary %s open without FILE_FLAG_BACKUP_SEMANTICS on %s = %v, want ERROR_ACCESS_DENIED", label, probeFilePath, openErr)
	}
	t.Skipf("runner token bypasses %s DACL only with FILE_FLAG_BACKUP_SEMANTICS (ordinary open returned ERROR_ACCESS_DENIED); covered deterministically by TestWindowsPinnedHandleAccessFallbacksDeterministic", label)
}

func TestWindowsPinnedHandleAccessFallbacks(t *testing.T) {
	sid, err := CurrentSID()
	if err != nil {
		t.Fatal(err)
	}
	user := sid.String()
	restoreFull := func(path string, isDir bool) {
		sddl := "D:P(A;;FA;;;" + user + ")(A;;FA;;;SY)"
		if isDir {
			sddl = "D:P(A;OICI;FA;;;" + user + ")(A;OICI;FA;;;SY)"
		}
		sd, sdErr := windows.SecurityDescriptorFromString(sddl)
		if sdErr != nil {
			return
		}
		acl, _, aclErr := sd.DACL()
		if aclErr != nil || acl == nil {
			return
		}
		_ = windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil)
	}

	// 1. Traverse-only ancestor (denies FILE_LIST_DIRECTORY, grants
	// FILE_TRAVERSE | FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC |
	// SYNCHRONIZE = 0x1600A0): direct FILE_LIST_DIRECTORY open fails with
	// ERROR_ACCESS_DENIED, pinParents falls back to FILE_TRAVERSE and still
	// engages IoCheckShareAccess to block renaming the ancestor, and releasing
	// the pin lets rename succeed under the exact same permissions.
	const openFlags = windows.FILE_FLAG_BACKUP_SEMANTICS | windows.FILE_FLAG_OPEN_REPARSE_POINT
	t.Run("traverse_only_ancestor", func(t *testing.T) {
		root := t.TempDir()
		traverseOnly := filepath.Join(root, "traverse-only")
		traverseMoved := traverseOnly + ".moved"
		childDir := filepath.Join(traverseOnly, "private")
		secret := filepath.Join(childDir, "secret.json")
		if err := EnsureDir(traverseOnly); err != nil {
			t.Fatal(err)
		}
		if err := WriteFile(secret, []byte("ok"), true); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			restoreFull(traverseOnly, true)
			restoreFull(traverseMoved, true)
		})
		traverseSDDL := "D:P(A;;0x1600A0;;;" + user + ")(A;;FA;;;SY)"
		setSDDLForTest(t, traverseOnly, traverseSDDL, true)

		traversePtr, err := windows.UTF16PtrFromString(win32ExtendedPath(traverseOnly))
		if err != nil {
			t.Fatal(err)
		}
		if h, openErr := windows.CreateFile(traversePtr, windows.FILE_LIST_DIRECTORY|windows.FILE_READ_ATTRIBUTES, shareReadWrite, nil, windows.OPEN_EXISTING, openFlags, 0); openErr == nil {
			_ = windows.CloseHandle(h)
			probeFile := filepath.Join(root, "dacl-probe.tmp")
			if err := WriteFile(probeFile, []byte("probe"), true); err != nil {
				t.Fatalf("create DACL probe file: %v", err)
			}
			t.Cleanup(func() { restoreFull(probeFile, false) })
			setSDDLForTest(t, probeFile, traverseSDDL, true)
			verifyBackupSemanticsBypassOrFatal(t, probeFile, windows.FILE_READ_DATA, "FILE_LIST_DIRECTORY")
		} else if !errors.Is(openErr, windows.ERROR_ACCESS_DENIED) {
			t.Fatalf("FILE_LIST_DIRECTORY on traverse-only ancestor = %v, want ERROR_ACCESS_DENIED", openErr)
		}

		release, err := pinParents(secret)
		if err != nil {
			t.Fatalf("pinParents under traverse-only ancestor failed: %v", err)
		}
		if err := os.Rename(traverseOnly, traverseMoved); err == nil {
			release()
			t.Fatal("traverse-only pinned ancestor directory was renamed")
		}
		release()

		directPin, err := createPinnedHandle(traversePtr, windows.FILE_READ_ATTRIBUTES, shareReadWrite, windows.OPEN_EXISTING, nil, openFlags)
		if err != nil {
			t.Fatalf("createPinnedHandle(traverse-only): %v", err)
		}
		if err := os.Rename(traverseOnly, traverseMoved); err == nil {
			_ = windows.CloseHandle(directPin)
			t.Fatal("directly pinned traverse-only directory was renamed")
		}
		if err := windows.CloseHandle(directPin); err != nil {
			t.Fatalf("close directPin: %v", err)
		}
		if err := os.Rename(traverseOnly, traverseMoved); err != nil {
			t.Fatalf("os.Rename after releasing traverse-only pin failed: %v", err)
		}
		if got, err := ReadFile(filepath.Join(traverseMoved, "private", "secret.json"), 0); err != nil || string(got) != "ok" {
			t.Fatalf("ReadFile under moved traverse-only ancestor = (%q, %v), want (\"ok\", nil)", got, err)
		}
	})

	// 2. File whose broken DACL strips owner FILE_READ_DATA and FILE_EXECUTE
	// (leaving FILE_READ_ATTRIBUTES | READ_CONTROL | WRITE_DAC | SYNCHRONIZE =
	// 0x160080 for owner and FILE_READ_ATTRIBUTES = 0x80 for AU): both
	// FILE_READ_DATA and FILE_EXECUTE opens return ERROR_ACCESS_DENIED,
	// createPinnedHandle succeeds via the metadata fallback, and ProtectFile
	// repairs the DACL to owner-only FullControl.
	t.Run("broken_file_metadata_fallback", func(t *testing.T) {
		root := t.TempDir()
		brokenDir := filepath.Join(root, "broken-file-dir")
		if err := EnsureDir(brokenDir); err != nil {
			t.Fatal(err)
		}
		brokenFile := filepath.Join(brokenDir, "broken.json")
		if err := WriteFile(brokenFile, []byte("repaired"), true); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { restoreFull(brokenFile, false) })
		setSDDLForTest(t, brokenFile, "D:P(A;;0x160080;;;"+user+")(A;;FA;;;SY)(A;;0x80;;;AU)", true)

		brokenPtr, err := windows.UTF16PtrFromString(win32ExtendedPath(brokenFile))
		if err != nil {
			t.Fatal(err)
		}
		const protectMetaAccess = windows.FILE_READ_ATTRIBUTES | windows.WRITE_DAC | windows.READ_CONTROL
		for _, tc := range []struct {
			name  string
			extra uint32
		}{
			{"FILE_READ_DATA", windows.FILE_READ_DATA},
			{"FILE_EXECUTE", windows.FILE_EXECUTE},
		} {
			if h, openErr := windows.CreateFile(brokenPtr, protectMetaAccess|tc.extra, shareReadWrite, nil, windows.OPEN_EXISTING, openFlags, 0); openErr == nil {
				_ = windows.CloseHandle(h)
				verifyBackupSemanticsBypassOrFatal(t, brokenFile, tc.extra, tc.name)
			} else if !errors.Is(openErr, windows.ERROR_ACCESS_DENIED) {
				t.Fatalf("%s open on broken DACL file = %v, want ERROR_ACCESS_DENIED", tc.name, openErr)
			}
		}
		metaHandle, err := createPinnedHandle(brokenPtr, protectMetaAccess, shareReadWrite, windows.OPEN_EXISTING, nil, openFlags)
		if err != nil {
			t.Fatalf("createPinnedHandle metadata fallback failed: %v", err)
		}
		if err := windows.CloseHandle(metaHandle); err != nil {
			t.Fatalf("close metaHandle: %v", err)
		}

		if err := ProtectFile(brokenFile); err != nil {
			t.Fatalf("ProtectFile failed to repair file without owner FILE_READ_DATA: %v", err)
		}
		if err := CheckPath(brokenFile, "file", true); err != nil {
			t.Fatalf("CheckPath after ProtectFile repair: %v", err)
		}
		if got, err := ReadFile(brokenFile, 0); err != nil || string(got) != "repaired" {
			t.Fatalf("ReadFile after ProtectFile repair = (%q, %v), want (\"repaired\", nil)", got, err)
		}
	})
}

func TestWindowsPinnedHandleAccessFallbacksDeterministic(t *testing.T) {
	origCreate := createPinnedFileFn
	t.Cleanup(func() { createPinnedFileFn = origCreate })

	const openFlags = windows.FILE_FLAG_OPEN_REPARSE_POINT | windows.FILE_FLAG_BACKUP_SEMANTICS
	const metaAccess = windows.FILE_READ_ATTRIBUTES | windows.WRITE_DAC | windows.READ_CONTROL
	namePtr, err := windows.UTF16PtrFromString(`C:\linger-pinned-test`)
	if err != nil {
		t.Fatal(err)
	}

	type call struct {
		access    uint32
		shareMode uint32
		flags     uint32
	}
	type stepResult struct {
		handle windows.Handle
		err    error
	}

	cases := []struct {
		name         string
		baseAccess   uint32
		results      []stepResult
		wantAccesses []uint32
		wantHandle   windows.Handle
		wantErr      error
	}{
		{
			name:         "primary_list_directory_succeeds",
			baseAccess:   windows.FILE_READ_ATTRIBUTES,
			results:      []stepResult{{windows.Handle(0x111), nil}},
			wantAccesses: []uint32{windows.FILE_READ_ATTRIBUTES | windows.FILE_LIST_DIRECTORY},
			wantHandle:   windows.Handle(0x111),
		},
		{
			name:       "fallback_to_traverse_on_access_denied",
			baseAccess: windows.FILE_READ_ATTRIBUTES,
			results: []stepResult{
				{windows.InvalidHandle, windows.ERROR_ACCESS_DENIED},
				{windows.Handle(0x222), nil},
			},
			wantAccesses: []uint32{
				windows.FILE_READ_ATTRIBUTES | windows.FILE_LIST_DIRECTORY,
				windows.FILE_READ_ATTRIBUTES | windows.FILE_TRAVERSE,
			},
			wantHandle: windows.Handle(0x222),
		},
		{
			name:       "fallback_to_caller_access_when_list_and_traverse_denied",
			baseAccess: metaAccess,
			results: []stepResult{
				{windows.InvalidHandle, windows.ERROR_ACCESS_DENIED},
				{windows.InvalidHandle, windows.ERROR_ACCESS_DENIED},
				{windows.Handle(0x333), nil},
			},
			wantAccesses: []uint32{
				metaAccess | windows.FILE_LIST_DIRECTORY,
				metaAccess | windows.FILE_TRAVERSE,
				metaAccess,
			},
			wantHandle: windows.Handle(0x333),
		},
		{
			name:         "no_fallback_on_sharing_violation",
			baseAccess:   windows.FILE_READ_ATTRIBUTES,
			results:      []stepResult{{windows.InvalidHandle, windows.ERROR_SHARING_VIOLATION}},
			wantAccesses: []uint32{windows.FILE_READ_ATTRIBUTES | windows.FILE_LIST_DIRECTORY},
			wantHandle:   windows.InvalidHandle,
			wantErr:      windows.ERROR_SHARING_VIOLATION,
		},
		{
			name:         "no_fallback_on_file_not_found",
			baseAccess:   metaAccess,
			results:      []stepResult{{windows.InvalidHandle, windows.ERROR_FILE_NOT_FOUND}},
			wantAccesses: []uint32{metaAccess | windows.FILE_LIST_DIRECTORY},
			wantHandle:   windows.InvalidHandle,
			wantErr:      windows.ERROR_FILE_NOT_FOUND,
		},
		{
			name:       "no_metadata_fallback_on_traverse_sharing_violation",
			baseAccess: metaAccess,
			results: []stepResult{
				{windows.InvalidHandle, windows.ERROR_ACCESS_DENIED},
				{windows.InvalidHandle, windows.ERROR_SHARING_VIOLATION},
			},
			wantAccesses: []uint32{
				metaAccess | windows.FILE_LIST_DIRECTORY,
				metaAccess | windows.FILE_TRAVERSE,
			},
			wantHandle: windows.InvalidHandle,
			wantErr:    windows.ERROR_SHARING_VIOLATION,
		},
		{
			name:         "passthrough_when_caller_has_share_access_right",
			baseAccess:   windows.GENERIC_WRITE | windows.FILE_READ_ATTRIBUTES,
			results:      []stepResult{{windows.Handle(0x444), nil}},
			wantAccesses: []uint32{windows.GENERIC_WRITE | windows.FILE_READ_ATTRIBUTES},
			wantHandle:   windows.Handle(0x444),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var calls []call
			createPinnedFileFn = func(_ *uint16, access, shareMode uint32, _ *windows.SecurityAttributes, _ uint32, flags uint32, _ windows.Handle) (windows.Handle, error) {
				idx := len(calls)
				calls = append(calls, call{access: access, shareMode: shareMode, flags: flags})
				if idx >= len(tc.results) {
					t.Fatalf("unexpected extra CreateFile call #%d with access=%#x", idx+1, access)
				}
				return tc.results[idx].handle, tc.results[idx].err
			}

			gotHandle, gotErr := createPinnedHandle(namePtr, tc.baseAccess, shareReadWrite, windows.OPEN_EXISTING, nil, openFlags)
			if !errors.Is(gotErr, tc.wantErr) {
				t.Fatalf("err = %v, want %v", gotErr, tc.wantErr)
			}
			if gotHandle != tc.wantHandle {
				t.Fatalf("handle = %#x, want %#x", gotHandle, tc.wantHandle)
			}
			if len(calls) != len(tc.wantAccesses) {
				t.Fatalf("calls = %d, want %d (%+v)", len(calls), len(tc.wantAccesses), calls)
			}
			for i, wantAccess := range tc.wantAccesses {
				if calls[i].access != wantAccess {
					t.Fatalf("call[%d].access = %#x, want %#x", i, calls[i].access, wantAccess)
				}
				if calls[i].shareMode != shareReadWrite || calls[i].shareMode&windows.FILE_SHARE_DELETE != 0 {
					t.Fatalf("call[%d].shareMode = %#x, want %#x without FILE_SHARE_DELETE", i, calls[i].shareMode, shareReadWrite)
				}
				if calls[i].flags != openFlags {
					t.Fatalf("call[%d].flags = %#x, want %#x", i, calls[i].flags, openFlags)
				}
			}
		})
	}
}
