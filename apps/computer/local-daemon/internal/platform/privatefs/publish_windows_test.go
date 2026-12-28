//go:build windows

package privatefs

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unsafe"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func createWindowsTestJunction(t *testing.T, linkPath, targetPath string) {
	t.Helper()
	if err := os.Mkdir(linkPath, 0o700); err != nil {
		t.Fatal(err)
	}
	name, err := windows.UTF16PtrFromString(linkPath)
	if err != nil {
		t.Fatal(err)
	}
	handle, err := windows.CreateFile(
		name,
		windows.GENERIC_WRITE,
		0,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		t.Fatal(err)
	}
	data := winio.EncodeReparsePoint(&winio.ReparsePoint{Target: targetPath, IsMountPoint: true})
	var returned uint32
	err = windows.DeviceIoControl(handle, windows.FSCTL_SET_REPARSE_POINT, &data[0], uint32(len(data)), nil, 0, &returned, nil)
	_ = windows.CloseHandle(handle)
	if err != nil {
		t.Fatal(err)
	}
}

func TestReplaceFileRetriesTransientSharingErrors(t *testing.T) {
	origRename := renameFile
	origDelays := replaceRetryDelay
	t.Cleanup(func() {
		renameFile = origRename
		replaceRetryDelay = origDelays
	})
	replaceRetryDelay = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}

	attempts := 0
	renameFile = func(_, _ string) error {
		attempts++
		switch attempts {
		case 1:
			return &os.LinkError{Op: "rename", Err: windows.ERROR_SHARING_VIOLATION}
		case 2:
			return &os.LinkError{Op: "rename", Err: windows.ERROR_ACCESS_DENIED}
		default:
			return nil
		}
	}
	if err := ReplaceFile("a.tmp", "a.json"); err != nil {
		t.Fatalf("ReplaceFile failed after transient sharing errors: %v", err)
	}
	if attempts != 3 {
		t.Fatalf("attempts = %d, want 3", attempts)
	}

	attempts = 0
	renameFile = func(_, _ string) error {
		attempts++
		return &os.LinkError{Op: "rename", Err: windows.ERROR_FILE_NOT_FOUND}
	}
	if err := ReplaceFile("a.tmp", "a.json"); !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || attempts != 1 {
		t.Fatalf("non-retryable error: err=%v attempts=%d, want ERROR_FILE_NOT_FOUND in 1 attempt", err, attempts)
	}
}

func TestWindowsReplaceFileRejectsUnsafePaths(t *testing.T) {
	root := t.TempDir()
	validSrc := filepath.Join(root, "valid.tmp")
	validDst := filepath.Join(root, "valid.json")
	if err := WriteFile(validSrc, []byte("new"), true); err != nil {
		t.Fatal(err)
	}
	if err := WriteFile(validDst, []byte("old"), true); err != nil {
		t.Fatal(err)
	}

	origSetInfo := setFileRenameInfoEx
	origFallback := fallbackRenameFile
	t.Cleanup(func() {
		setFileRenameInfoEx = origSetInfo
		fallbackRenameFile = origFallback
	})
	setFileRenameInfoEx = func(_ windows.Handle, _ uint32, _ *byte, _ uint32) error {
		t.Fatal("setFileRenameInfoEx must not be called for unsafe path")
		return nil
	}
	fallbackRenameFile = func(_, _ string) error {
		t.Fatal("fallbackRenameFile must not be called for unsafe path")
		return nil
	}

	unsafePaths := []struct {
		name string
		path string
	}{
		{"extended_unc", `\\?\UNC\server\share\secret.json`},
		{"unc_backslash", `\\server\share\secret.json`},
		{"unc_forward_slash", `//server/share/secret.json`},
		{"extended_local_bypass", `\\?\` + validDst},
		{"extended_traversal", `\\?\` + filepath.Join(root, "sub") + `\..\valid.json`},
		{"backslash_traversal", filepath.Join(root, "sub") + `\..\valid.json`},
		{"forward_slash_traversal", filepath.Join(root, "sub") + `/../valid.json`},
		{"relative_traversal", `..\escape.json`},
		{"drive_relative_traversal", `C:..\evil.txt`},
		{"drive_relative_forward_traversal", `C:../evil.txt`},
		{"ads_named_stream", validDst + ":hidden"},
		{"ads_data_stream", validDst + "::$DATA"},
		{"empty", ""},
	}
	for _, tc := range unsafePaths {
		t.Run("dst_"+tc.name, func(t *testing.T) {
			if err := ReplaceFile(validSrc, tc.path); err == nil {
				t.Fatalf("ReplaceFile accepted unsafe destination %q", tc.path)
			}
			if err := ReplaceFileContext(context.Background(), validSrc, tc.path); err == nil {
				t.Fatalf("ReplaceFileContext accepted unsafe destination %q", tc.path)
			}
		})
		t.Run("src_"+tc.name, func(t *testing.T) {
			if err := ReplaceFile(tc.path, validDst); err == nil {
				t.Fatalf("ReplaceFile accepted unsafe source %q", tc.path)
			}
			if err := ReplaceFileContext(context.Background(), tc.path, validDst); err == nil {
				t.Fatalf("ReplaceFileContext accepted unsafe source %q", tc.path)
			}
		})
	}
	if got, err := ReadFile(validDst, 0); err != nil || string(got) != "old" {
		t.Fatalf("validDst mutated after rejected calls: got=%q err=%v", got, err)
	}
}

func TestWindowsReplaceFileRejectsJunctionAncestorsAndReparseSource(t *testing.T) {
	root := t.TempDir()
	realDir := filepath.Join(root, "real")
	otherDir := filepath.Join(root, "other")
	if err := EnsureDir(realDir); err != nil {
		t.Fatal(err)
	}
	if err := EnsureDir(otherDir); err != nil {
		t.Fatal(err)
	}
	realSrc := filepath.Join(realDir, "src.tmp")
	realDst := filepath.Join(realDir, "dst.json")
	if err := WriteFile(realSrc, []byte("from-real"), true); err != nil {
		t.Fatal(err)
	}
	if err := WriteFile(realDst, []byte("orig"), true); err != nil {
		t.Fatal(err)
	}

	junctionDir := filepath.Join(root, "junction-dir")
	createWindowsTestJunction(t, junctionDir, realDir)

	// 1. Junction ancestor on destination is rejected by pinParents.
	otherSrc := filepath.Join(otherDir, "other.tmp")
	if err := WriteFile(otherSrc, []byte("from-other"), true); err != nil {
		t.Fatal(err)
	}
	if err := ReplaceFile(otherSrc, filepath.Join(junctionDir, "dst.json")); err == nil {
		t.Fatal("ReplaceFile accepted junction ancestor on destination")
	}

	// 2. Junction ancestor on source (cross-directory) is rejected by pinParents.
	otherDst := filepath.Join(otherDir, "other.json")
	if err := WriteFile(otherDst, []byte("other-orig"), true); err != nil {
		t.Fatal(err)
	}
	if err := ReplaceFile(filepath.Join(junctionDir, "src.tmp"), otherDst); err == nil {
		t.Fatal("ReplaceFile accepted junction ancestor on source")
	}

	// 3. Reparse-point source itself is rejected fail-closed after opening with
	// FILE_FLAG_OPEN_REPARSE_POINT.
	reparseSrc := filepath.Join(root, "reparse-src")
	createWindowsTestJunction(t, reparseSrc, otherDir)
	if err := ReplaceFile(reparseSrc, otherDst); err == nil {
		t.Fatal("ReplaceFile accepted reparse-point source")
	}
	if got, err := ReadFile(otherDst, 0); err != nil || string(got) != "other-orig" {
		t.Fatalf("otherDst mutated after reparse rejections: got=%q err=%v", got, err)
	}

	// 4. Legitimate cross-directory local replace succeeds and releases both
	// source and destination pinned ancestor handles cleanly.
	if err := ReplaceFile(otherSrc, realDst); err != nil {
		t.Fatalf("legitimate cross-directory ReplaceFile failed: %v", err)
	}
	if got, err := ReadFile(realDst, 0); err != nil || string(got) != "from-other" {
		t.Fatalf("ReadFile after cross-dir replace = (%q, %v), want (\"from-other\", nil)", got, err)
	}
	if err := os.Rename(otherDir, otherDir+".moved"); err != nil {
		t.Fatalf("source parent handle leaked after cross-dir replace: %v", err)
	}
	if err := os.Rename(realDir, realDir+".moved"); err != nil {
		t.Fatalf("destination parent handle leaked after cross-dir replace: %v", err)
	}
}

func TestWindowsPrivateOpenReadAllowsConcurrentAtomicReplaceAndPreservesSnapshot(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "secret.json")
	if err := WriteFile(path, []byte("first"), true); err != nil {
		t.Fatal(err)
	}
	file, err := OpenRead(path, true)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()

	// Holding an OpenRead handle must not block WriteFile atomic replacement.
	if err := WriteFile(path, []byte("second"), false); err != nil {
		t.Fatalf("WriteFile while OpenRead handle is held: %v", err)
	}

	// Direct ReplaceFileContext must also succeed while the same handle is held.
	staged := filepath.Join(root, ".secret.json.staged.tmp")
	if err := WriteFile(staged, []byte("third"), true); err != nil {
		t.Fatalf("stage WriteFile: %v", err)
	}
	if err := ReplaceFileContext(context.Background(), staged, path); err != nil {
		t.Fatalf("ReplaceFileContext while OpenRead handle is held: %v", err)
	}

	// The replaced handle is now unlinked (NumberOfLinks == 0), so CheckFile
	// reports fs.ErrNotExist while the handle itself still reads the full old snapshot.
	if err := CheckFile(file, "file", true); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("CheckFile(unlinked handle) = %v, want fs.ErrNotExist", err)
	}
	oldBytes, err := io.ReadAll(file)
	if err != nil {
		t.Fatalf("read held old handle: %v", err)
	}
	if string(oldBytes) != "first" {
		t.Fatalf("held old handle returned %q, want %q", string(oldBytes), "first")
	}
	if err := file.Close(); err != nil {
		t.Fatalf("close held handle: %v", err)
	}

	newBytes, err := ReadFile(path, 0)
	if err != nil {
		t.Fatalf("ReadFile after replacement: %v", err)
	}
	if string(newBytes) != "third" {
		t.Fatalf("ReadFile after replacement = %q, want %q", string(newBytes), "third")
	}
	if err := CheckPath(path, "file", true); err != nil {
		t.Fatalf("CheckPath after replacement: %v", err)
	}
}

func TestWindowsPinParentsBlocksAncestorRenameAndDelete(t *testing.T) {
	root := t.TempDir()
	outer := filepath.Join(root, "outer")
	inner := filepath.Join(outer, "inner")
	secret := filepath.Join(inner, "secret.json")
	if err := WriteFile(secret, []byte("secret"), true); err != nil {
		t.Fatal(err)
	}

	release, err := pinParents(secret)
	if err != nil {
		t.Fatalf("pinParents(%s): %v", secret, err)
	}
	if err := os.Rename(inner, inner+".moved"); err == nil {
		release()
		t.Fatal("pinned parent directory was renamed")
	}
	if err := os.Rename(outer, outer+".moved"); err == nil {
		release()
		t.Fatal("pinned grandparent directory was renamed")
	}
	release()

	emptyDir := filepath.Join(root, "empty-pinned")
	if err := EnsureDir(emptyDir); err != nil {
		t.Fatal(err)
	}
	releaseEmpty, err := pinParents(filepath.Join(emptyDir, "leaf.json"))
	if err != nil {
		t.Fatalf("pinParents(emptyDir): %v", err)
	}
	if err := os.Remove(emptyDir); err == nil {
		releaseEmpty()
		t.Fatal("pinned empty parent directory was deleted")
	}
	releaseEmpty()
	if err := os.Remove(emptyDir); err != nil {
		t.Fatalf("os.Remove after pinParents release: %v", err)
	}

	dirHandle, err := openHandle(inner, windows.FILE_READ_ATTRIBUTES, windows.OPEN_EXISTING, nil)
	if err != nil {
		t.Fatalf("openHandle(dir): %v", err)
	}
	if err := os.Rename(inner, inner+".moved"); err == nil {
		_ = dirHandle.Close()
		t.Fatal("directory opened with openHandle was renamed")
	}
	if err := dirHandle.Close(); err != nil {
		t.Fatalf("close dirHandle: %v", err)
	}
	if err := os.Rename(inner, inner+".moved"); err != nil {
		t.Fatalf("os.Rename after closing handles failed: %v", err)
	}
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
		setSDDLForTest(t, traverseOnly, "D:P(A;;0x1600A0;;;"+user+")(A;;FA;;;SY)", true)

		traversePtr, err := windows.UTF16PtrFromString(win32ExtendedPath(traverseOnly))
		if err != nil {
			t.Fatal(err)
		}
		if h, openErr := windows.CreateFile(traversePtr, windows.FILE_LIST_DIRECTORY|windows.FILE_READ_ATTRIBUTES, shareReadWrite, nil, windows.OPEN_EXISTING, openFlags, 0); openErr == nil {
			_ = windows.CloseHandle(h)
			t.Skip("runner token bypasses FILE_LIST_DIRECTORY DACL with FILE_FLAG_BACKUP_SEMANTICS (e.g. elevated SeBackupPrivilege); covered deterministically by TestWindowsPinnedHandleAccessFallbacksDeterministic")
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
				t.Skipf("runner token bypasses %s DACL with FILE_FLAG_BACKUP_SEMANTICS (e.g. elevated SeBackupPrivilege); covered deterministically by TestWindowsPinnedHandleAccessFallbacksDeterministic", tc.name)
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

func TestWindowsProtectFileAndStagingHandlesOmitShareDelete(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "credential.json")
	if err := WriteFile(target, []byte("initial"), true); err != nil {
		t.Fatal(err)
	}

	// 1. ProtectFile opens without FILE_SHARE_DELETE so neither os.Rename nor
	// ReplaceFileContext can swap or unlink the file during DACL mutation.
	stagedForProtect := filepath.Join(root, ".credential.protect.tmp")
	if err := WriteFile(stagedForProtect, []byte("swap-during-protect"), true); err != nil {
		t.Fatal(err)
	}
	origProtectOpen := openProtectHandle
	t.Cleanup(func() { openProtectHandle = origProtectOpen })
	protectChecked := false
	openProtectHandle = func(path string, access, disposition uint32, sa *windows.SecurityAttributes) (*os.File, error) {
		f, err := origProtectOpen(path, access, disposition, sa)
		if err != nil {
			return nil, err
		}
		protectChecked = true
		if renameErr := os.Rename(path, path+".hijacked"); renameErr == nil {
			_ = f.Close()
			t.Fatalf("ProtectFile handle allowed concurrent os.Rename on %s", path)
		}
		if replaceErr := replaceFilePOSIX(stagedForProtect, path); replaceErr == nil {
			_ = f.Close()
			t.Fatalf("ProtectFile handle allowed concurrent POSIX replace on %s", path)
		}
		return f, nil
	}
	if err := ProtectFile(target); err != nil {
		t.Fatalf("ProtectFile(%s): %v", target, err)
	}
	if !protectChecked {
		t.Fatal("ProtectFile did not invoke openProtectHandle")
	}
	_ = os.Remove(stagedForProtect)

	// 2. Exclusive staging temp handles opened by openWrite omit FILE_SHARE_DELETE.
	stagingTmp := filepath.Join(root, ".staging.exclusive.tmp")
	stagedFile, err := openWrite(stagingTmp, true)
	if err != nil {
		t.Fatalf("openWrite(exclusive): %v", err)
	}
	if _, err := stagedFile.Write([]byte("published")); err != nil {
		_ = stagedFile.Close()
		t.Fatalf("write stagedFile: %v", err)
	}
	if err := os.Rename(stagingTmp, stagingTmp+".hijacked"); err == nil {
		_ = stagedFile.Close()
		t.Fatal("exclusive openWrite staging handle allowed concurrent os.Rename")
	}
	if err := os.Remove(stagingTmp); err == nil {
		_ = stagedFile.Close()
		t.Fatal("exclusive openWrite staging handle allowed concurrent os.Remove")
	}
	if err := stagedFile.Close(); err != nil {
		t.Fatalf("close stagedFile: %v", err)
	}

	// 3. replaceFilePOSIX opens the staging source without FILE_SHARE_DELETE so
	// no concurrent actor can unlink or swap the staging source before rename,
	// while the rename itself still succeeds over an open OpenRead handle.
	reader, err := OpenRead(target, true)
	if err != nil {
		t.Fatalf("OpenRead(%s): %v", target, err)
	}
	defer reader.Close()

	origSetInfo := setFileRenameInfoEx
	t.Cleanup(func() { setFileRenameInfoEx = origSetInfo })
	sourcePinnedChecked := false
	setFileRenameInfoEx = func(handle windows.Handle, class uint32, buf *byte, bufLen uint32) error {
		sourcePinnedChecked = true
		if renameErr := os.Rename(stagingTmp, stagingTmp+".hijacked"); renameErr == nil {
			t.Fatalf("replaceFilePOSIX source handle allowed concurrent os.Rename on %s", stagingTmp)
		}
		if removeErr := os.Remove(stagingTmp); removeErr == nil {
			t.Fatalf("replaceFilePOSIX source handle allowed concurrent os.Remove on %s", stagingTmp)
		}
		return origSetInfo(handle, class, buf, bufLen)
	}
	if err := ReplaceFileContext(context.Background(), stagingTmp, target); err != nil {
		t.Fatalf("ReplaceFileContext while OpenRead held: %v", err)
	}
	if !sourcePinnedChecked {
		t.Fatal("replaceFilePOSIX did not invoke setFileRenameInfoEx")
	}

	oldData, err := io.ReadAll(reader)
	if err != nil || string(oldData) != "initial" {
		t.Fatalf("held OpenRead returned (%q, %v), want (\"initial\", nil)", string(oldData), err)
	}
	newData, err := ReadFile(target, 0)
	if err != nil || string(newData) != "published" {
		t.Fatalf("ReadFile after replace returned (%q, %v), want (\"published\", nil)", string(newData), err)
	}
}

func TestWindowsFileRenameInfoExLayoutAndFallback(t *testing.T) {
	ptrSize := unsafe.Sizeof(uintptr(0))
	if got := unsafe.Offsetof(fileRenameInfo{}.Flags); got != 0 {
		t.Fatalf("offsetof(Flags) = %d, want 0", got)
	}
	if got := unsafe.Offsetof(fileRenameInfo{}.RootDirectory); got != ptrSize {
		t.Fatalf("offsetof(RootDirectory) = %d, want %d", got, ptrSize)
	}
	if got := unsafe.Offsetof(fileRenameInfo{}.FileNameLength); got != 2*ptrSize {
		t.Fatalf("offsetof(FileNameLength) = %d, want %d", got, 2*ptrSize)
	}
	if got := unsafe.Offsetof(fileRenameInfo{}.FileName); got != 2*ptrSize+4 {
		t.Fatalf("offsetof(FileName) = %d, want %d", got, 2*ptrSize+4)
	}
	wantStructSize := uintptr(24)
	if ptrSize == 4 {
		wantStructSize = 16
	}
	if got := unsafe.Sizeof(fileRenameInfo{}); got != wantStructSize {
		t.Fatalf("sizeof(fileRenameInfo) = %d, want %d", got, wantStructSize)
	}

	longDst := `\\?\C:\` + strings.Repeat("segment\\", 35) + "cua-blocked-apps.json"
	for _, dst := range []string{`C:\state\cua-blocked-apps.json`, longDst} {
		const flags = windows.FILE_RENAME_REPLACE_IF_EXISTS | windows.FILE_RENAME_POSIX_SEMANTICS
		words, bufLen, err := buildFileRenameInfoEx(dst, flags)
		if err != nil {
			t.Fatalf("buildFileRenameInfoEx(%q): %v", dst, err)
		}
		wantUTF16, err := windows.UTF16FromString(dst)
		if err != nil {
			t.Fatal(err)
		}
		info := (*fileRenameInfo)(unsafe.Pointer(&words[0]))
		if info.Flags != flags || info.RootDirectory != 0 {
			t.Fatalf("header = (Flags:%#x RootDirectory:%#x), want (%#x, 0)", info.Flags, info.RootDirectory, flags)
		}
		wantNameBytes := uint32((len(wantUTF16) - 1) * 2)
		if info.FileNameLength != wantNameBytes {
			t.Fatalf("FileNameLength = %d, want %d", info.FileNameLength, wantNameBytes)
		}
		if int(bufLen) < int(unsafe.Sizeof(fileRenameInfo{}))+int(wantNameBytes) ||
			int(bufLen) < int(unsafe.Offsetof(fileRenameInfo{}.FileName))+len(wantUTF16)*2 ||
			len(words)*int(ptrSize) < int(bufLen) {
			t.Fatalf("bufLen=%d invalid for FileNameLength=%d backing=%d", bufLen, wantNameBytes, len(words)*int(ptrSize))
		}
		gotUTF16 := unsafe.Slice(&info.FileName[0], len(wantUTF16))
		for i := range wantUTF16 {
			if gotUTF16[i] != wantUTF16[i] {
				t.Fatalf("FileName[%d] = %#x, want %#x", i, gotUTF16[i], wantUTF16[i])
			}
		}
	}

	origSetInfo := setFileRenameInfoEx
	origFallback := fallbackRenameFile
	t.Cleanup(func() {
		setFileRenameInfoEx = origSetInfo
		fallbackRenameFile = origFallback
	})

	for _, tc := range []struct {
		name string
		err  error
	}{
		{"ERROR_NOT_SUPPORTED", windows.ERROR_NOT_SUPPORTED},
		{"ERROR_INVALID_PARAMETER", windows.ERROR_INVALID_PARAMETER},
		{"ERROR_INVALID_FUNCTION", windows.ERROR_INVALID_FUNCTION},
	} {
		t.Run("fallback_on_"+tc.name, func(t *testing.T) {
			parent := filepath.Join(t.TempDir(), "pinned-parent")
			src := filepath.Join(parent, "src.tmp")
			dst := filepath.Join(parent, "dst.json")
			if err := WriteFile(src, []byte("new"), true); err != nil {
				t.Fatal(err)
			}
			if err := WriteFile(dst, []byte("old"), true); err != nil {
				t.Fatal(err)
			}

			fallbackCalled := 0
			setFileRenameInfoEx = func(_ windows.Handle, class uint32, _ *byte, _ uint32) error {
				if class != windows.FileRenameInfoEx {
					t.Fatalf("class = %d, want FileRenameInfoEx (%d)", class, windows.FileRenameInfoEx)
				}
				return tc.err
			}
			fallbackRenameFile = func(oldPath, newPath string) error {
				fallbackCalled++
				if renameErr := os.Rename(parent, parent+".hijacked"); renameErr == nil {
					t.Fatal("parent directory was not pinned during MoveFileEx fallback")
				}
				return origFallback(oldPath, newPath)
			}
			if err := replaceFilePOSIX(src, dst); err != nil {
				t.Fatalf("replaceFilePOSIX fallback failed: %v", err)
			}
			if fallbackCalled != 1 {
				t.Fatalf("fallbackCalled = %d, want 1", fallbackCalled)
			}
			got, err := ReadFile(dst, 0)
			if err != nil || string(got) != "new" {
				t.Fatalf("post-fallback ReadFile = (%q, %v), want (\"new\", nil)", got, err)
			}
		})
	}

	for _, tc := range []struct {
		name string
		err  error
	}{
		{"ERROR_ACCESS_DENIED", windows.ERROR_ACCESS_DENIED},
		{"ERROR_SHARING_VIOLATION", windows.ERROR_SHARING_VIOLATION},
		{"ERROR_FILE_NOT_FOUND", windows.ERROR_FILE_NOT_FOUND},
	} {
		t.Run("no_fallback_on_"+tc.name, func(t *testing.T) {
			dir := t.TempDir()
			src := filepath.Join(dir, "src.tmp")
			dst := filepath.Join(dir, "dst.json")
			if err := WriteFile(src, []byte("new"), true); err != nil {
				t.Fatal(err)
			}

			fallbackCalled := 0
			setFileRenameInfoEx = func(_ windows.Handle, _ uint32, _ *byte, _ uint32) error {
				return tc.err
			}
			fallbackRenameFile = func(_, _ string) error {
				fallbackCalled++
				return nil
			}
			err := replaceFilePOSIX(src, dst)
			if !errors.Is(err, tc.err) {
				t.Fatalf("replaceFilePOSIX err = %v, want %v", err, tc.err)
			}
			if fallbackCalled != 0 {
				t.Fatalf("fallback unexpectedly called %d times for %v", fallbackCalled, tc.err)
			}
		})
	}
}

func TestWindowsConcurrentOpenReadAndWriteFileAtomicStress(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	path := filepath.Join(dir, "cua-blocked-apps.json")
	if err := WriteFile(path, []byte("payload-init"), true); err != nil {
		t.Fatalf("seed WriteFile: %v", err)
	}

	const (
		readerCount    = 4
		writerCount    = 4
		writesPerGroup = 30
	)
	validPayloads := make(map[string]struct{}, 1+writerCount*writesPerGroup)
	validPayloads["payload-init"] = struct{}{}
	for w := 0; w < writerCount; w++ {
		for i := 0; i < writesPerGroup; i++ {
			validPayloads[fmt.Sprintf("payload-%d-%d", w, i)] = struct{}{}
		}
	}
	stopReaders := make(chan struct{})
	errCh := make(chan error, readerCount+writerCount)
	var (
		writersWG sync.WaitGroup
		readersWG sync.WaitGroup
	)

	for r := 0; r < readerCount; r++ {
		readersWG.Add(1)
		go func(id int) {
			defer readersWG.Done()
			for i := 0; ; i++ {
				select {
				case <-stopReaders:
					return
				default:
				}
				switch i % 3 {
				case 0:
					data, err := ReadFile(path, 4096)
					if err != nil {
						errCh <- fmt.Errorf("reader-%d ReadFile failed: %w", id, err)
						return
					}
					if _, ok := validPayloads[string(data)]; !ok {
						errCh <- fmt.Errorf("reader-%d saw unexpected payload %q", id, string(data))
						return
					}
				case 1:
					f, err := OpenRead(path, true)
					if err != nil {
						errCh <- fmt.Errorf("reader-%d OpenRead failed: %w", id, err)
						return
					}
					data, readErr := io.ReadAll(f)
					_ = f.Close()
					if readErr != nil {
						errCh <- fmt.Errorf("reader-%d io.ReadAll failed: %w", id, readErr)
						return
					}
					if _, ok := validPayloads[string(data)]; !ok {
						errCh <- fmt.Errorf("reader-%d OpenRead saw unexpected payload %q", id, string(data))
						return
					}
				default:
					if err := CheckPath(path, "file", true); err != nil {
						errCh <- fmt.Errorf("reader-%d CheckPath failed: %w", id, err)
						return
					}
				}
			}
		}(r)
	}

	for w := 0; w < writerCount; w++ {
		writersWG.Add(1)
		go func(worker int) {
			defer writersWG.Done()
			for i := 0; i < writesPerGroup; i++ {
				payload := []byte(fmt.Sprintf("payload-%d-%d", worker, i))
				if err := WriteFile(path, payload, false); err != nil {
					errCh <- fmt.Errorf("writer-%d iter=%d WriteFile failed: %w", worker, i, err)
					return
				}
			}
		}(w)
	}

	writersWG.Wait()
	close(stopReaders)
	readersWG.Wait()
	close(errCh)

	for err := range errCh {
		t.Fatal(err)
	}
	if err := CheckPath(path, "file", true); err != nil {
		t.Fatalf("final CheckPath: %v", err)
	}
	finalData, err := ReadFile(path, 4096)
	if err != nil {
		t.Fatalf("final ReadFile failed: %v", err)
	}
	if _, ok := validPayloads[string(finalData)]; !ok || string(finalData) == "payload-init" {
		t.Fatalf("final ReadFile = %q, want one of the written payloads", string(finalData))
	}
}
