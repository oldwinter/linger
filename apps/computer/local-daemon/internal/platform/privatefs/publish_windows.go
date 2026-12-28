package privatefs

import (
	"context"
	"errors"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// fileRenameInfo matches Win32 FILE_RENAME_INFO from <winbase.h> for
// SetFileInformationByHandle(..., windows.FileRenameInfoEx, ...):
//
//	typedef struct _FILE_RENAME_INFO {
//	    union {
//	        BOOLEAN ReplaceIfExists; // FileRenameInfo
//	        DWORD   Flags;           // FileRenameInfoEx
//	    };
//	    HANDLE RootDirectory;
//	    DWORD  FileNameLength;
//	    WCHAR  FileName[1];
//	} FILE_RENAME_INFO;
//
// On 64-bit Windows (amd64 and arm64), Flags is at offset 0 (with 4 bytes of
// alignment padding), RootDirectory at offset 8, FileNameLength at offset 16,
// and FileName at offset 20 (struct size 24).
type fileRenameInfo struct {
	Flags          uint32
	RootDirectory  windows.Handle
	FileNameLength uint32
	FileName       [1]uint16
}

var (
	renameFile          = replaceFilePOSIX
	setFileRenameInfoEx = windows.SetFileInformationByHandle
	fallbackRenameFile  = os.Rename
	replaceRetryDelay   = []time.Duration{
		20 * time.Millisecond,
		40 * time.Millisecond,
		80 * time.Millisecond,
		120 * time.Millisecond,
		200 * time.Millisecond,
	}
)

func win32RenamePath(path string) (string, error) {
	if path == "" {
		return "", windows.ERROR_INVALID_PARAMETER
	}
	if strings.HasPrefix(path, `\\?\`) {
		return path, nil
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	if strings.HasPrefix(abs, `\\`) {
		return abs, nil
	}
	return win32ExtendedPath(abs), nil
}

// buildFileRenameInfoEx encodes a pointer-aligned FILE_RENAME_INFO buffer for
// FileRenameInfoEx. FileNameLength is the UTF-16 byte length excluding the
// trailing NUL, while the allocated buffer includes both the trailing NUL and
// at least sizeof(FILE_RENAME_INFO) + FileNameLength bytes.
func buildFileRenameInfoEx(dstPath string, flags uint32) ([]uintptr, uint32, error) {
	dstUTF16, err := windows.UTF16FromString(dstPath)
	if err != nil {
		return nil, 0, err
	}
	if len(dstUTF16) <= 1 {
		return nil, 0, windows.ERROR_INVALID_PARAMETER
	}
	nameBytes := (len(dstUTF16) - 1) * 2
	headerBytes := int(unsafe.Offsetof(fileRenameInfo{}.FileName))
	structBytes := int(unsafe.Sizeof(fileRenameInfo{}))
	if uint64(nameBytes) > uint64(math.MaxUint32)-uint64(structBytes)-2 {
		return nil, 0, windows.ERROR_INVALID_PARAMETER
	}
	bufBytes := headerBytes + len(dstUTF16)*2
	if minBytes := structBytes + nameBytes; bufBytes < minBytes {
		bufBytes = minBytes
	}
	wordSize := int(unsafe.Sizeof(uintptr(0)))
	words := make([]uintptr, (bufBytes+wordSize-1)/wordSize)
	info := (*fileRenameInfo)(unsafe.Pointer(&words[0])) //nolint:gosec // G103: Win32 FILE_RENAME_INFO variable-length ABI struct backed by aligned uintptr buffer.
	info.Flags = flags
	info.RootDirectory = 0
	info.FileNameLength = uint32(nameBytes)
	copy(unsafe.Slice(&info.FileName[0], len(dstUTF16)), dstUTF16) //nolint:gosec // G103: copy bounded UTF-16 path into trailing FILE_RENAME_INFO.FileName flexible array.
	return words, uint32(bufBytes), nil
}

func shouldFallbackToMoveFileEx(err error) bool {
	return errors.Is(err, windows.ERROR_INVALID_PARAMETER) ||
		errors.Is(err, windows.ERROR_NOT_SUPPORTED) ||
		errors.Is(err, windows.ERROR_INVALID_FUNCTION)
}

// replaceFilePOSIX atomically replaces destination with source via NTFS
// FileRenameInfoEx (FILE_RENAME_REPLACE_IF_EXISTS | FILE_RENAME_POSIX_SEMANTICS),
// which unlinks destination immediately while existing FILE_SHARE_DELETE readers
// continue reading their open handles. Filesystems or OS builds that do not
// support FileRenameInfoEx fall back to MoveFileExW (os.Rename).
func replaceFilePOSIX(source, destination string) error {
	srcWin, err := win32RenamePath(source)
	if err != nil {
		return &os.LinkError{Op: "rename", Old: source, New: destination, Err: err}
	}
	dstWin, err := win32RenamePath(destination)
	if err != nil {
		return &os.LinkError{Op: "rename", Old: source, New: destination, Err: err}
	}
	words, bufLen, err := buildFileRenameInfoEx(
		dstWin,
		windows.FILE_RENAME_REPLACE_IF_EXISTS|windows.FILE_RENAME_POSIX_SEMANTICS,
	)
	if err != nil {
		return &os.LinkError{Op: "rename", Old: source, New: destination, Err: err}
	}
	srcPtr, err := windows.UTF16PtrFromString(srcWin)
	if err != nil {
		return &os.LinkError{Op: "rename", Old: source, New: destination, Err: err}
	}
	// Open the staging source without FILE_SHARE_DELETE so no concurrent actor
	// can unlink or swap it before rename; dwShareMode only restricts other
	// handles and still allows SetFileInformationByHandle on this DELETE handle
	// while permitting immediate FILE_SHARE_READ opens once renamed.
	handle, err := windows.CreateFile(
		srcPtr,
		windows.DELETE|windows.SYNCHRONIZE,
		shareReadWrite,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS,
		0,
	)
	if err != nil {
		return &os.LinkError{Op: "rename", Old: source, New: destination, Err: err}
	}
	err = setFileRenameInfoEx(
		handle,
		windows.FileRenameInfoEx,
		(*byte)(unsafe.Pointer(&words[0])), //nolint:gosec // G103: Win32 SetFileInformationByHandle takes *byte pointing to aligned FILE_RENAME_INFO buffer.
		bufLen,
	)
	runtime.KeepAlive(words)
	_ = windows.CloseHandle(handle)
	if err == nil {
		return nil
	}
	if shouldFallbackToMoveFileEx(err) {
		return fallbackRenameFile(source, destination)
	}
	return &os.LinkError{Op: "rename", Old: source, New: destination, Err: err}
}

func publishExclusive(source, destination string) error {
	srcPath, err := win32LocalExtendedPath(source)
	if err != nil {
		return err
	}
	dstPath, err := win32LocalExtendedPath(destination)
	if err != nil {
		return err
	}
	from, err := windows.UTF16PtrFromString(srcPath)
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(dstPath)
	if err != nil {
		return err
	}
	return windows.MoveFileEx(from, to, windows.MOVEFILE_WRITE_THROUGH)
}

// ReplaceFile atomically moves source onto destination, using NTFS POSIX rename
// semantics when supported and retrying briefly when antivirus scanners or
// non-delete-shared readers hold a transient sharing lock.
func ReplaceFile(source, destination string) error {
	return ReplaceFileContext(context.Background(), source, destination)
}

// ReplaceFileContext atomically moves source onto destination while honoring
// ctx cancellation before every attempt and throughout every backoff wait.
func ReplaceFileContext(ctx context.Context, source, destination string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	var err error
	for attempt := 0; ; attempt++ {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		err = renameFile(source, destination)
		if err == nil {
			return nil
		}
		if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) && !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			return err
		}
		if attempt >= len(replaceRetryDelay) {
			return err
		}
		timer := time.NewTimer(replaceRetryDelay[attempt])
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}
