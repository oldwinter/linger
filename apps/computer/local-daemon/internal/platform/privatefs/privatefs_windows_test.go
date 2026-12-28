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

func TestWindowsPrivateOwnerIsUserOrAdministrators(t *testing.T) {
	sid, err := CurrentSID()
	if err != nil {
		t.Fatal(err)
	}
	original := currentUserIsAdministrator
	t.Cleanup(func() { currentUserIsAdministrator = original })
	for _, test := range []struct {
		name          string
		owner         string
		administrator bool
		allowed       bool
	}{
		{"current user", sid.String(), false, true},
		{"Administrators, for an administrator", "BA", true, true},
		{"Administrators, for a standard user", "BA", false, false},
		{"another account, for an administrator", "S-1-5-21-1-2-3-4", true, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			currentUserIsAdministrator = func() bool { return test.administrator }
			sd, err := windows.SecurityDescriptorFromString("O:" + test.owner + "D:P(A;;FA;;;" + sid.String() + ")(A;;FA;;;SY)")
			if err != nil {
				t.Fatal(err)
			}
			err = validateDescriptor(sd, true)
			if (err == nil) != test.allowed {
				t.Fatalf("allowed = %v, error = %v", test.allowed, err)
			}
		})
	}
}

func TestWindowsACLRejectsOtherUserWriteAndPrivateRead(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "config.json")
	if err := WriteFile(path, []byte("secret"), true); err != nil {
		t.Fatal(err)
	}
	sid, err := CurrentSID()
	if err != nil {
		t.Fatal(err)
	}
	set := func(access string) {
		t.Helper()
		sd, err := windows.SecurityDescriptorFromString("O:" + sid.String() + "D:P(A;;FA;;;" + sid.String() + ")(A;;" + access + ";;;WD)")
		if err != nil {
			t.Fatal(err)
		}
		acl, _, err := sd.DACL()
		if err != nil {
			t.Fatal(err)
		}
		if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
			t.Fatal(err)
		}
	}
	set("FR")
	if err := CheckPath(path, "file", false); err != nil {
		t.Fatalf("public read should be safe for Skills: %v", err)
	}
	if _, err := ReadFile(path, 0); err == nil {
		t.Fatal("credential readable by Everyone accepted")
	}
	set("FW")
	if err := CheckPath(path, "file", false); err == nil {
		t.Fatal("Everyone-writable Skill accepted")
	}
}
func TestWindowsPrivatePathsRejectJunctionAncestors(t *testing.T) {
	root := t.TempDir()
	source := filepath.Join(root, "source")
	alias := filepath.Join(root, "alias")
	if err := EnsureDir(source); err != nil {
		t.Fatal(err)
	}
	if err := WriteFile(filepath.Join(source, "secret"), []byte("secret"), true); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(alias, 0o700); err != nil {
		t.Fatal(err)
	}
	name, _ := windows.UTF16PtrFromString(alias)
	handle, err := windows.CreateFile(name, windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		t.Fatal(err)
	}
	data := winio.EncodeReparsePoint(&winio.ReparsePoint{Target: source, IsMountPoint: true})
	var returned uint32
	err = windows.DeviceIoControl(handle, windows.FSCTL_SET_REPARSE_POINT, &data[0], uint32(len(data)), nil, 0, &returned, nil)
	windows.CloseHandle(handle)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ReadFile(filepath.Join(alias, "secret"), 0); err == nil {
		t.Fatal("junction ancestor accepted")
	}
	if err := EnsureDir(alias); err == nil {
		t.Fatal("junction protected as ordinary directory")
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

	// Empty directory pinned via pinParents must reject deletion while pinned
	// and succeed once released (confirming no leaked handles).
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

	// Directory handles opened via openHandle also omit FILE_SHARE_DELETE.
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
		if info.Flags != flags {
			t.Fatalf("Flags = %#x, want %#x", info.Flags, flags)
		}
		if info.RootDirectory != 0 {
			t.Fatalf("RootDirectory = %#x, want 0", info.RootDirectory)
		}
		wantNameBytes := uint32((len(wantUTF16) - 1) * 2)
		if info.FileNameLength != wantNameBytes {
			t.Fatalf("FileNameLength = %d, want %d", info.FileNameLength, wantNameBytes)
		}
		if int(bufLen) < int(unsafe.Sizeof(fileRenameInfo{}))+int(wantNameBytes) {
			t.Fatalf("bufLen = %d < sizeof(fileRenameInfo)+FileNameLength (%d)", bufLen, int(unsafe.Sizeof(fileRenameInfo{}))+int(wantNameBytes))
		}
		if int(bufLen) < int(unsafe.Offsetof(fileRenameInfo{}.FileName))+len(wantUTF16)*2 {
			t.Fatalf("bufLen = %d too small for NUL-terminated FileName", bufLen)
		}
		if len(words)*int(ptrSize) < int(bufLen) {
			t.Fatalf("backing allocation %d bytes < bufLen %d", len(words)*int(ptrSize), bufLen)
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
			dir := t.TempDir()
			src := filepath.Join(dir, "src.tmp")
			dst := filepath.Join(dir, "dst.json")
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

func TestWindowsOpenReadAndCheckPathRetryUnlinkedDuringReplace(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	if err := WriteFile(path, []byte(`{"v":2}`), true); err != nil {
		t.Fatal(err)
	}

	origValidate := validateFileHandle
	origDelays := unlinkedOpenRetryDelays
	t.Cleanup(func() {
		validateFileHandle = origValidate
		unlinkedOpenRetryDelays = origDelays
	})
	unlinkedOpenRetryDelays = []time.Duration{0, time.Millisecond, time.Millisecond}

	attempts := 0
	validateFileHandle = func(file *os.File, kind string, ownerOnly bool) error {
		attempts++
		if attempts <= 2 {
			return errUnlinkedRegularFile
		}
		return origValidate(file, kind, ownerOnly)
	}
	got, err := ReadFile(path, 1024)
	if err != nil || string(got) != `{"v":2}` {
		t.Fatalf("ReadFile after transient unlinked validation = (%q, %v), want payload", got, err)
	}
	if attempts != 3 {
		t.Fatalf("ReadFile validation attempts = %d, want 3", attempts)
	}

	attempts = 0
	if err := CheckPath(path, "file", true); err != nil {
		t.Fatalf("CheckPath after transient unlinked validation: %v", err)
	}
	if attempts != 3 {
		t.Fatalf("CheckPath validation attempts = %d, want 3", attempts)
	}

	// Exhausted unlinked retries on an existing file report errPrivateFileReplaced.
	validateFileHandle = func(_ *os.File, _ string, _ bool) error {
		return errUnlinkedRegularFile
	}
	if _, err := OpenRead(path, true); !errors.Is(err, errPrivateFileReplaced) {
		t.Fatalf("exhausted unlinked OpenRead err = %v, want errPrivateFileReplaced", err)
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
					if !strings.HasPrefix(string(data), "payload-") {
						errCh <- fmt.Errorf("reader-%d saw torn payload %q", id, string(data))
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
					if !strings.HasPrefix(string(data), "payload-") {
						errCh <- fmt.Errorf("reader-%d OpenRead saw torn payload %q", id, string(data))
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
	if err != nil || !strings.HasPrefix(string(finalData), "payload-") {
		t.Fatalf("final ReadFile = (%q, %v), want valid payload", string(finalData), err)
	}
}

func TestWindowsPrivateWritePreservesExistingParentPermissions(t *testing.T) {
	root := t.TempDir()
	sid, err := CurrentSID()
	if err != nil {
		t.Fatal(err)
	}
	sd, err := windows.SecurityDescriptorFromString("O:" + sid.String() + "D:P(A;OICI;FA;;;" + sid.String() + ")(A;OICI;FR;;;WD)")
	if err != nil {
		t.Fatal(err)
	}
	acl, _, err := sd.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(root, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
		t.Fatal(err)
	}
	before, err := windows.GetNamedSecurityInfo(root, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "credential.json")
	if err := WriteFile(path, []byte("private"), true); err != nil {
		t.Fatal(err)
	}
	if err := WriteFile(path, []byte("replacement"), false); err != nil {
		t.Fatal(err)
	}
	after, err := windows.GetNamedSecurityInfo(root, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	if before.String() != after.String() {
		t.Fatal("writing a credential changed its parent ACL")
	}
	if err := CheckPath(path, "file", true); err != nil {
		t.Fatalf("new credential is not private: %v", err)
	}
	if err := CheckPath(root, "directory", true); err == nil {
		t.Fatal("shared read access was removed from parent")
	}
}

func TestWindowsPrivateWriteAllowsBroadAncestorACL(t *testing.T) {
	sid, err := CurrentSID()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name      string
		principal string
	}{
		{"Authenticated Users modify", "AU"},
		{"Everyone modify", "WD"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			private := filepath.Join(root, "private")
			if err := EnsureDir(private); err != nil {
				t.Fatal(err)
			}
			sd, err := windows.SecurityDescriptorFromString(
				"O:" + sid.String() + "D:P(A;OICI;FA;;;" + sid.String() + ")(A;OICI;0x1301bf;;;" + tc.principal + ")",
			)
			if err != nil {
				t.Fatal(err)
			}
			acl, _, err := sd.DACL()
			if err != nil {
				t.Fatal(err)
			}
			if err := windows.SetNamedSecurityInfo(root, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
				t.Fatal(err)
			}
			secret := filepath.Join(private, "secret")
			if err := WriteFile(secret, []byte("private"), true); err != nil {
				t.Fatalf("WriteFile under broad ancestor failed: %v", err)
			}
			got, err := ReadFile(secret, 0)
			if err != nil {
				t.Fatalf("ReadFile under broad ancestor failed: %v", err)
			}
			if string(got) != "private" {
				t.Fatalf("ReadFile = %q, want %q", string(got), "private")
			}
			if err := CheckPath(secret, "file", true); err != nil {
				t.Fatalf("target file is not strictly owner-only: %v", err)
			}
			if err := CheckPath(root, "directory", true); err == nil {
				t.Fatal("broadly accessible ancestor passed target-level owner-only check")
			}

			// Creating a brand-new private directory under the already-broad
			// ancestor applies a protected owner-only DACL to the directory and
			// its files.
			fresh := filepath.Join(root, "fresh-private")
			if err := EnsureDir(fresh); err != nil {
				t.Fatalf("EnsureDir fresh directory under broad ancestor failed: %v", err)
			}
			if err := CheckPath(fresh, "directory", true); err != nil {
				t.Fatalf("fresh directory is not strictly owner-only: %v", err)
			}
			freshSecret := filepath.Join(fresh, "secret")
			if err := WriteFile(freshSecret, []byte("fresh"), true); err != nil {
				t.Fatalf("WriteFile in fresh directory under broad ancestor failed: %v", err)
			}
			gotFresh, err := ReadFile(freshSecret, 0)
			if err != nil {
				t.Fatalf("ReadFile in fresh directory under broad ancestor failed: %v", err)
			}
			if string(gotFresh) != "fresh" {
				t.Fatalf("ReadFile(fresh) = %q, want %q", string(gotFresh), "fresh")
			}
			if err := CheckPath(freshSecret, "file", true); err != nil {
				t.Fatalf("fresh target file is not strictly owner-only: %v", err)
			}

			// Repairing a directory that inherited the ancestor's broad ACL
			// tightens the target directory to a protected owner-only DACL.
			inherited := filepath.Join(root, "inherited-private")
			if err := os.Mkdir(inherited, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := CheckPath(inherited, "directory", true); err == nil {
				t.Fatal("directory inheriting broad ancestor ACL passed CheckPath before EnsureDir")
			}
			if err := EnsureDir(inherited); err != nil {
				t.Fatalf("EnsureDir repair of inherited directory under broad ancestor failed: %v", err)
			}
			if err := CheckPath(inherited, "directory", true); err != nil {
				t.Fatalf("repaired directory is not strictly owner-only: %v", err)
			}
		})
	}
}

func TestWindowsOwnerOnlyDescriptor(t *testing.T) {
	sid, err := CurrentSID()
	if err != nil {
		t.Fatal(err)
	}
	user := sid.String()
	for _, test := range []struct {
		name      string
		dacl      string
		ownerOnly bool
		allowed   bool
	}{
		{"user and SYSTEM", "D:P(A;;FA;;;" + user + ")(A;;FA;;;SY)", true, true},
		{"user, SYSTEM and Administrators", "D:P(A;;FA;;;" + user + ")(A;;FA;;;SY)(A;;FA;;;BA)", true, true},
		{"inherited profile ACEs", "D:AI(A;ID;FA;;;" + user + ")(A;ID;FA;;;SY)(A;ID;FA;;;BA)", true, true},
		{"inherit-only Everyone", "D:P(A;;FA;;;" + user + ")(A;OICIIO;FA;;;WD)", true, true},
		{"denied Everyone", "D:P(A;;FA;;;" + user + ")(D;;FA;;;WD)", true, true},
		{"inherited Authenticated Users read", "D:AI(A;ID;FA;;;" + user + ")(A;ID;FR;;;AU)", true, false},
		{"Users read", "D:P(A;;FA;;;" + user + ")(A;;FR;;;BU)", true, false},
		{"Users read for public Skills", "D:P(A;;FA;;;" + user + ")(A;;FR;;;BU)", false, true},
		{"Users write for public Skills", "D:P(A;;FA;;;" + user + ")(A;;FW;;;BU)", false, false},
		{"no DACL", "", true, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			sd, err := windows.SecurityDescriptorFromString("O:" + user + test.dacl)
			if err != nil {
				t.Fatal(err)
			}
			err = validateDescriptor(sd, test.ownerOnly)
			if (err == nil) != test.allowed {
				t.Fatalf("allowed = %v, error = %v", test.allowed, err)
			}
		})
	}
}

func TestWindowsCreatedDescriptorIsOwnerOnly(t *testing.T) {
	sd, err := SecurityDescriptor()
	if err != nil {
		t.Fatal(err)
	}
	if err := validateDescriptor(sd, true); err != nil {
		t.Fatal(err)
	}
}

func TestWindowsOwnerOnlyErrorNamesTheAccount(t *testing.T) {
	sid, err := CurrentSID()
	if err != nil {
		t.Fatal(err)
	}
	sd, err := windows.SecurityDescriptorFromString("O:" + sid.String() + "D:P(A;;FA;;;" + sid.String() + ")(A;;FR;;;AU)")
	if err != nil {
		t.Fatal(err)
	}
	err = validateDescriptor(sd, true)
	if err == nil || !strings.Contains(err.Error(), "S-1-5-11") {
		t.Fatalf("error = %v, want the Authenticated Users SID", err)
	}
}

// Files an earlier Desktop wrote inherit the profile ACL; with a broader
// profile ACL the daemon refused its config on every start.
func TestWindowsProtectDirectoryRepairsInheritedFiles(t *testing.T) {
	root := filepath.Join(t.TempDir(), "computer")
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	sid, err := CurrentSID()
	if err != nil {
		t.Fatal(err)
	}
	broad, err := windows.SecurityDescriptorFromString("D:P(A;OICI;FA;;;" + sid.String() + ")(A;OICI;FA;;;SY)(A;OICI;FR;;;AU)")
	if err != nil {
		t.Fatal(err)
	}
	acl, _, err := broad.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(root, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(root, "config.json")
	if err := os.WriteFile(config, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	explicit := filepath.Join(root, "credential.json")
	if err := os.WriteFile(explicit, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(explicit, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadFile(config, 0); err == nil {
		t.Fatal("config readable by Authenticated Users accepted")
	}
	if err := ProtectDirectory(root); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{config, explicit} {
		if _, err := ReadFile(path, 0); err != nil {
			t.Fatalf("%s: %v", path, err)
		}
	}
	if err := CheckPath(root, "directory", true); err != nil {
		t.Fatal(err)
	}
	// A file created afterwards inherits the protected DACL.
	later := filepath.Join(root, "later.json")
	if err := os.WriteFile(later, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadFile(later, 0); err != nil {
		t.Fatal(err)
	}
}

func TestWindowsProtectFileRepairsWeakACLAndRejectsHardLinks(t *testing.T) {
	root := filepath.Join(t.TempDir(), "claude")
	if err := EnsureDir(root); err != nil {
		t.Fatal(err)
	}
	sid, err := CurrentSID()
	if err != nil {
		t.Fatal(err)
	}
	broad, err := windows.SecurityDescriptorFromString("D:P(A;;FA;;;" + sid.String() + ")(A;;FA;;;SY)(A;;0x1301bf;;;AU)")
	if err != nil {
		t.Fatal(err)
	}
	acl, _, err := broad.DACL()
	if err != nil {
		t.Fatal(err)
	}
	cred := filepath.Join(root, ".credentials.json")
	if err := os.WriteFile(cred, []byte(`{"token":"secret"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(cred, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
		t.Fatal(err)
	}
	if err := CheckPath(cred, "file", true); err == nil {
		t.Fatal("broadly accessible file passed CheckPath before ProtectFile")
	}
	if err := ProtectFile(cred); err != nil {
		t.Fatalf("ProtectFile: %v", err)
	}
	if err := CheckPath(cred, "file", true); err != nil {
		t.Fatalf("CheckPath after ProtectFile: %v", err)
	}
	// Hard-linked file with weak ACL must be rejected without modifying its ACL.
	linked := filepath.Join(root, "linked.json")
	if err := os.Link(cred, linked); err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(linked, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
		t.Fatal(err)
	}
	if err := ProtectFile(linked); err == nil {
		t.Fatal("hard-linked file accepted by ProtectFile")
	}
}

func TestWindowsEnsureDirSkipsRewriteWhenAlreadyPrivate(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "private-dir")
	if err := EnsureDir(dir); err != nil {
		t.Fatal(err)
	}
	sid, err := CurrentSID()
	if err != nil {
		t.Fatal(err)
	}
	// Apply a valid owner-only protected DACL distinct from SecurityDescriptor()
	// (adds BUILTIN\Administrators) and verify EnsureDir leaves it untouched.
	custom, err := windows.SecurityDescriptorFromString("O:" + sid.String() + "D:P(A;OICI;FA;;;" + sid.String() + ")(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)")
	if err != nil {
		t.Fatal(err)
	}
	customACL, _, err := custom.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, customACL, nil); err != nil {
		t.Fatal(err)
	}
	before, err := windows.GetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	if err := EnsureDir(dir); err != nil {
		t.Fatalf("EnsureDir fast-path: %v", err)
	}
	after, err := windows.GetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	if before.String() != after.String() {
		t.Fatalf("EnsureDir rewrote an already-private directory DACL:\nbefore: %s\nafter:  %s", before.String(), after.String())
	}

	// Weakening the DACL must still trigger repair.
	broad, err := windows.SecurityDescriptorFromString("D:P(A;OICI;FA;;;" + sid.String() + ")(A;OICI;FA;;;SY)(A;OICI;FR;;;AU)")
	if err != nil {
		t.Fatal(err)
	}
	broadACL, _, err := broad.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, broadACL, nil); err != nil {
		t.Fatal(err)
	}
	if err := EnsureDir(dir); err != nil {
		t.Fatalf("EnsureDir repair: %v", err)
	}
	if err := CheckPath(dir, "directory", true); err != nil {
		t.Fatalf("CheckPath after EnsureDir repair: %v", err)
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

func TestOpenReadAndCheckPathRetryTransientSharingErrors(t *testing.T) {
	path := filepath.Join(t.TempDir(), "blocked-apps.json")
	if err := WriteFile(path, []byte(`{"version":1}`), true); err != nil {
		t.Fatalf("seed WriteFile: %v", err)
	}

	origOpen := openReadHandle
	origDelays := openReadRetryDelay
	t.Cleanup(func() {
		openReadHandle = origOpen
		openReadRetryDelay = origDelays
	})
	openReadRetryDelay = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}

	attempts := 0
	openReadHandle = func(p string, access, disposition uint32, sa *windows.SecurityAttributes) (*os.File, error) {
		attempts++
		switch attempts {
		case 1:
			return nil, &os.PathError{Op: "open private path", Path: p, Err: windows.ERROR_SHARING_VIOLATION}
		case 2:
			return nil, &os.PathError{Op: "open private path", Path: p, Err: windows.ERROR_ACCESS_DENIED}
		default:
			return origOpen(p, access, disposition, sa)
		}
	}
	got, err := ReadFile(path, 1024)
	if err != nil || string(got) != `{"version":1}` {
		t.Fatalf("ReadFile after transient sharing errors = (%q, %v), want payload with nil err", got, err)
	}
	if attempts != 3 {
		t.Fatalf("ReadFile attempts = %d, want 3", attempts)
	}

	attempts = 0
	openReadHandle = func(p string, access, disposition uint32, sa *windows.SecurityAttributes) (*os.File, error) {
		attempts++
		if attempts == 1 {
			return nil, &os.PathError{Op: "open private path", Path: p, Err: windows.ERROR_SHARING_VIOLATION}
		}
		return origOpen(p, access, disposition, sa)
	}
	if err := CheckPath(path, "file", true); err != nil {
		t.Fatalf("CheckPath after transient sharing error: %v", err)
	}
	if attempts != 2 {
		t.Fatalf("CheckPath attempts = %d, want 2", attempts)
	}

	attempts = 0
	openReadHandle = func(p string, _, _ uint32, _ *windows.SecurityAttributes) (*os.File, error) {
		attempts++
		return nil, &os.PathError{Op: "open private path", Path: p, Err: windows.ERROR_FILE_NOT_FOUND}
	}
	if _, err := OpenRead(path, true); !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || attempts != 1 {
		t.Fatalf("non-retryable error: err=%v attempts=%d, want ERROR_FILE_NOT_FOUND in 1 attempt", err, attempts)
	}

	attempts = 0
	openReadHandle = func(p string, _, _ uint32, _ *windows.SecurityAttributes) (*os.File, error) {
		attempts++
		return nil, &os.PathError{Op: "open private path", Path: p, Err: windows.ERROR_ACCESS_DENIED}
	}
	if _, err := OpenRead(path, true); !errors.Is(err, windows.ERROR_ACCESS_DENIED) || attempts != len(openReadRetryDelay)+1 {
		t.Fatalf("exhausted retry error: err=%v attempts=%d, want ERROR_ACCESS_DENIED in %d attempts", err, attempts, len(openReadRetryDelay)+1)
	}
}

func TestWin32ExtendedPath(t *testing.T) {
	short := `C:\Users\tester\linger`
	if got := win32ExtendedPath(short); got != short {
		t.Fatalf("short path = %q, want %q", got, short)
	}

	at247 := `C:\` + strings.Repeat("a", 244)
	if len(at247) != 247 {
		t.Fatalf("unexpected length %d", len(at247))
	}
	if got := win32ExtendedPath(at247); got != at247 {
		t.Fatalf("247-byte path = %q, want unchanged", got)
	}

	at248 := `C:\` + strings.Repeat("a", 245)
	if len(at248) != 248 {
		t.Fatalf("unexpected length %d", len(at248))
	}
	if got := win32ExtendedPath(at248); got != `\\?\`+at248 {
		t.Fatalf("248-byte path = %q, want \\\\?\\%s", got, at248)
	}

	alreadyPrefixed := `\\?\` + at248
	if got := win32ExtendedPath(alreadyPrefixed); got != alreadyPrefixed {
		t.Fatalf("already-prefixed path = %q, want unchanged", got)
	}
}

func TestWindowsEnsureDirLongPath(t *testing.T) {
	dir := t.TempDir()
	for len(dir) <= 270 {
		dir = filepath.Join(dir, "long-private-segment-0123456789")
	}
	if err := EnsureDir(dir); err != nil {
		t.Fatalf("EnsureDir(%d-byte path) failed: %v", len(dir), err)
	}
	if err := CheckPath(dir, "directory", true); err != nil {
		t.Fatalf("CheckPath(%d-byte path) failed: %v", len(dir), err)
	}
	secret := filepath.Join(dir, "secret.json")
	if err := WriteFile(secret, []byte("long-path-secret"), true); err != nil {
		t.Fatalf("WriteFile(%d-byte path) failed: %v", len(secret), err)
	}
	got, err := ReadFile(secret, 0)
	if err != nil {
		t.Fatalf("ReadFile(%d-byte path) failed: %v", len(secret), err)
	}
	if string(got) != "long-path-secret" {
		t.Fatalf("ReadFile = %q, want %q", string(got), "long-path-secret")
	}
	if err := WriteFile(secret, []byte("long-path-replaced"), false); err != nil {
		t.Fatalf("WriteFile replace(%d-byte path) failed: %v", len(secret), err)
	}
	gotReplaced, err := ReadFile(secret, 0)
	if err != nil {
		t.Fatalf("ReadFile after replace(%d-byte path) failed: %v", len(secret), err)
	}
	if string(gotReplaced) != "long-path-replaced" {
		t.Fatalf("ReadFile after replace = %q, want %q", string(gotReplaced), "long-path-replaced")
	}
}

func TestProtectDirectoryStripsInheritedDACL(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "computer")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "credential.json")
	if err := os.WriteFile(file, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := ProtectDirectory(dir); err != nil {
		t.Fatalf("ProtectDirectory: %v", err)
	}
	for _, target := range []string{dir, file} {
		h, err := openHandle(target, windows.FILE_READ_ATTRIBUTES, windows.OPEN_EXISTING, nil)
		if err != nil {
			t.Fatalf("openHandle(%s): %v", target, err)
		}
		protected := hasProtectedOwnerOnlyDACL(windows.Handle(h.Fd()))
		_ = h.Close()
		if !protected {
			t.Fatalf("%s retained inherited or non-owner-only DACL after ProtectDirectory", target)
		}
	}
}
