//go:build windows

package privatefs

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/windows"
)

func cleanValidatedLeafPath(path string) (cleanPath, base string, err error) {
	if strings.TrimSpace(path) == "" || strings.ContainsRune(path, 0) {
		return "", "", errors.New("invalid private file path")
	}
	if hasParentTraversalSegment(path) {
		return "", "", errors.New("invalid private file path")
	}
	cleanPath = filepath.Clean(path)
	base = filepath.Base(cleanPath)
	if base == "" || base == "." || base == ".." || base == string(filepath.Separator) {
		return "", "", errors.New("invalid private file path")
	}
	return cleanPath, base, nil
}

// createRequiredPinnedHandle opens name without FILE_SHARE_DELETE and strictly
// requires an IoCheckShareAccess-enforcing access right (FILE_LIST_DIRECTORY or
// FILE_TRAVERSE for directories, or caller-supplied shareAccessRights for
// files). Unlike createPinnedHandle, it never falls back to metadata-only
// access that could bypass NTFS delete/rename pinning.
func createRequiredPinnedHandle(name *uint16, access, shareMode, disposition uint32, sa *windows.SecurityAttributes, flags uint32) (windows.Handle, error) {
	if access&shareAccessRights != 0 {
		return createPinnedFileFn(name, access, shareMode, sa, disposition, flags, 0)
	}
	handle, err := createPinnedFileFn(name, access|windows.FILE_LIST_DIRECTORY, shareMode, sa, disposition, flags, 0)
	if err == nil || !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		return handle, err
	}
	return createPinnedFileFn(name, access|windows.FILE_TRAVERSE, shareMode, sa, disposition, flags, 0)
}

// pinValidatedParentsForLeaf pins every ancestor directory without
// FILE_SHARE_DELETE (failing closed without metadata-only fallback), validates
// non-reparse directory type on every ancestor, and validates owner SID + DACL
// directly on the exact pinned immediate-parent handle while keeping every
// ancestor handle open until the caller closes the returned release function.
func pinValidatedParentsForLeaf(cleanPath string) (absLeaf, extendedLeaf string, release func(), err error) {
	if strings.HasPrefix(cleanPath, `\\`) || strings.HasPrefix(cleanPath, `//`) {
		return "", "", nil, errors.New("private state requires a local filesystem path")
	}
	absolute, err := filepath.Abs(cleanPath)
	if err != nil {
		return "", "", nil, err
	}
	if strings.HasPrefix(absolute, `\\`) || hasUnsafeStreamSeparator(absolute) {
		return "", "", nil, errors.New("private state requires a local filesystem path")
	}
	parent := filepath.Dir(absolute)
	var paths []string
	for {
		paths = append(paths, parent)
		next := filepath.Dir(parent)
		if next == parent {
			break
		}
		parent = next
	}
	handles := make([]windows.Handle, 0, len(paths))
	closeAll := func() {
		for i := len(handles) - 1; i >= 0; i-- {
			_ = windows.CloseHandle(handles[i])
		}
	}
	for i := len(paths) - 1; i >= 0; i-- {
		name, utfErr := windows.UTF16PtrFromString(win32ExtendedPath(paths[i]))
		if utfErr != nil {
			closeAll()
			return "", "", nil, utfErr
		}
		access := uint32(windows.FILE_READ_ATTRIBUTES)
		if i == 0 {
			access |= windows.READ_CONTROL
		}
		handle, openErr := createRequiredPinnedHandle(
			name,
			access,
			shareReadWrite,
			windows.OPEN_EXISTING,
			nil,
			windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		)
		if openErr != nil {
			closeAll()
			return "", "", nil, &os.PathError{Op: "open private ancestor", Path: paths[i], Err: openErr}
		}
		handles = append(handles, handle)
		var info windows.ByHandleFileInformation
		if infoErr := windows.GetFileInformationByHandle(handle, &info); infoErr != nil {
			closeAll()
			return "", "", nil, infoErr
		}
		if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
			closeAll()
			return "", "", nil, fmt.Errorf("private path has an unsafe ancestor (%s)", paths[i])
		}
		if i == 0 {
			sd, sdErr := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
			if sdErr != nil {
				closeAll()
				return "", "", nil, sdErr
			}
			if valErr := validateDescriptor(sd, false); valErr != nil {
				closeAll()
				return "", "", nil, valErr
			}
		}
	}
	return absolute, win32ExtendedPath(absolute), closeAll, nil
}

func validateExistingLeafUnderPinnedParents(cleanPath, extendedLeaf string) error {
	name, err := windows.UTF16PtrFromString(extendedLeaf)
	if err != nil {
		return err
	}
	sharingAttempts := 0
	unlinkedAttempts := 0
	for {
		handle, openErr := windows.CreateFile(
			name,
			windows.FILE_READ_ATTRIBUTES|windows.READ_CONTROL,
			shareAll,
			nil,
			windows.OPEN_EXISTING,
			windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS,
			0,
		)
		if openErr != nil {
			if errors.Is(openErr, windows.ERROR_FILE_NOT_FOUND) || errors.Is(openErr, os.ErrNotExist) {
				return nil
			}
			if (errors.Is(openErr, windows.ERROR_SHARING_VIOLATION) || errors.Is(openErr, windows.ERROR_ACCESS_DENIED)) &&
				sharingAttempts < len(openReadRetryDelay) {
				time.Sleep(openReadRetryDelay[sharingAttempts])
				sharingAttempts++
				continue
			}
			return &os.PathError{Op: "open private path", Path: cleanPath, Err: openErr}
		}
		candidate := os.NewFile(uintptr(handle), cleanPath)
		fileType, typeErr := windows.GetFileType(windows.Handle(candidate.Fd()))
		if typeErr != nil || fileType != windows.FILE_TYPE_DISK {
			_ = candidate.Close()
			return errors.New("private path is not a regular disk file")
		}
		valErr := validateFileHandle(candidate, "file", true)
		_ = candidate.Close()
		if valErr == nil {
			return nil
		}
		if !errors.Is(valErr, errUnlinkedRegularFile) {
			return valErr
		}
		if unlinkedAttempts >= len(unlinkedOpenRetryDelays) {
			if _, lstatErr := os.Lstat(extendedLeaf); errors.Is(lstatErr, fs.ErrNotExist) {
				return nil
			}
			return &os.PathError{Op: "open private path", Path: cleanPath, Err: errPrivateFileReplaced}
		}
		waitUnlinkedRetry(unlinkedOpenRetryDelays[unlinkedAttempts], time.Sleep)
		unlinkedAttempts++
	}
}

// AtomicOverwriteFile atomically publishes data to path inside a protected
// owner-only parent directory while keeping every ancestor directory pinned
// without FILE_SHARE_DELETE. It rejects unsafe existing targets (reparse
// points, directories, non-disk files, hard-linked files, foreign owners, or
// unsafe DACLs), stages an exclusive protected-DACL temporary file in the same
// directory, syncs and closes it, atomically replaces the target via NTFS POSIX
// rename semantics, and cleans up the temporary file if publication fails.
func AtomicOverwriteFile(path string, data []byte) error {
	cleanPath, base, err := cleanValidatedLeafPath(path)
	if err != nil {
		return err
	}
	absPath, _, err := win32LocalRenamePath(cleanPath)
	if err != nil {
		return err
	}
	parent := filepath.Dir(absPath)
	if err := EnsureDir(parent); err != nil {
		return err
	}
	_, extendedLeaf, closeParents, err := pinValidatedParentsForLeaf(absPath)
	if err != nil {
		return err
	}
	defer closeParents()

	if err := validateExistingLeafUnderPinnedParents(cleanPath, extendedLeaf); err != nil {
		return err
	}

	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	tmpPath := filepath.Join(parent, "."+base+"."+hex.EncodeToString(nonce[:])+".tmp")
	tmpExtended := win32ExtendedPath(tmpPath)
	tmpPtr, err := windows.UTF16PtrFromString(tmpExtended)
	if err != nil {
		return err
	}
	sa, err := attributes()
	if err != nil {
		return err
	}
	handle, err := createRequiredPinnedHandle(
		tmpPtr,
		windows.GENERIC_WRITE|windows.FILE_READ_ATTRIBUTES|windows.READ_CONTROL,
		shareReadWrite,
		windows.CREATE_NEW,
		sa,
		windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS,
	)
	if err != nil {
		return &os.PathError{Op: "open private path", Path: tmpPath, Err: err}
	}
	tmpFile := os.NewFile(uintptr(handle), tmpPath)
	published := false
	closed := false
	defer func() {
		if !closed {
			_ = tmpFile.Close()
		}
		if !published {
			_ = os.Remove(tmpExtended)
		}
	}()

	fileType, err := windows.GetFileType(windows.Handle(tmpFile.Fd()))
	if err != nil || fileType != windows.FILE_TYPE_DISK {
		return errors.New("private path is not a regular disk file")
	}
	if err := validateFileHandle(tmpFile, "file", true); err != nil {
		return err
	}
	if _, err := tmpFile.Write(data); err != nil {
		return err
	}
	if err := tmpFile.Sync(); err != nil {
		return err
	}
	closed = true
	if err := tmpFile.Close(); err != nil {
		return err
	}
	if err := ReplaceFileContext(context.Background(), tmpPath, absPath); err != nil {
		return err
	}
	published = true
	return nil
}

// OverwriteExistingFile performs a non-atomic, in-place overwrite of an
// existing owner-only regular file while keeping pinned, owner/DACL-validated
// parent handles open through leaf open and using extended-length local path
// normalization. It refuses reparse points, directories, non-disk handles,
// hard-linked files, and foreign-owned targets before truncating, tightens to
// a protected owner-only DACL on the opened handle, and truncates, writes, and
// syncs on that exact handle.
func OverwriteExistingFile(path string, data []byte) error {
	cleanPath, _, err := cleanValidatedLeafPath(path)
	if err != nil {
		return err
	}

	_, extendedLeaf, closeParents, err := pinValidatedParentsForLeaf(cleanPath)
	if err != nil {
		return err
	}
	defer closeParents()

	name, err := windows.UTF16PtrFromString(extendedLeaf)
	if err != nil {
		return err
	}
	handle, err := createRequiredPinnedHandle(
		name,
		windows.GENERIC_WRITE|windows.FILE_READ_ATTRIBUTES|windows.WRITE_DAC|windows.READ_CONTROL,
		shareReadWrite,
		windows.OPEN_EXISTING,
		nil,
		windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS,
	)
	if err != nil {
		return &os.PathError{Op: "open private path", Path: cleanPath, Err: err}
	}
	file := os.NewFile(uintptr(handle), cleanPath)
	closed := false
	defer func() {
		if !closed {
			_ = file.Close()
		}
	}()

	fileType, err := windows.GetFileType(windows.Handle(file.Fd()))
	if err != nil {
		return err
	}
	if fileType != windows.FILE_TYPE_DISK {
		return errors.New("private path is not a regular disk file")
	}
	if err := protectOpenedWindowsFile(file); err != nil {
		if errors.Is(err, errUnlinkedRegularFile) {
			return fs.ErrNotExist
		}
		return err
	}
	if err := validateHandle(file, "file", true); err != nil {
		if errors.Is(err, errUnlinkedRegularFile) {
			return fs.ErrNotExist
		}
		return err
	}
	if err := file.Truncate(0); err != nil {
		return err
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return err
	}
	if _, err := file.Write(data); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	closed = true
	return file.Close()
}

// ReadFileInValidatedParent validates and pins every ancestor directory
// (including owner + DACL verification on the pinned immediate parent) through
// opening path without following reparse points, verifies regular disk-file
// identity and owner-only ACL on the opened handle, and reads at most maximum
// bytes. Negative limits fail closed; zero defaults to 1 MiB.
func ReadFileInValidatedParent(path string, maximum int64) ([]byte, error) {
	if maximum < 0 {
		return nil, errors.New("invalid private file size limit")
	}
	if maximum == 0 {
		maximum = 1024 * 1024
	}
	cleanPath, _, err := cleanValidatedLeafPath(path)
	if err != nil {
		return nil, err
	}

	_, extendedLeaf, closeParents, err := pinValidatedParentsForLeaf(cleanPath)
	if err != nil {
		return nil, err
	}
	defer closeParents()

	name, err := windows.UTF16PtrFromString(extendedLeaf)
	if err != nil {
		return nil, err
	}
	var file *os.File
	sharingAttempts := 0
	unlinkedAttempts := 0
	for {
		handle, openErr := windows.CreateFile(
			name,
			windows.GENERIC_READ|windows.FILE_READ_ATTRIBUTES|windows.READ_CONTROL,
			shareAll,
			nil,
			windows.OPEN_EXISTING,
			windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS,
			0,
		)
		if openErr != nil {
			if (errors.Is(openErr, windows.ERROR_SHARING_VIOLATION) || errors.Is(openErr, windows.ERROR_ACCESS_DENIED)) &&
				sharingAttempts < len(openReadRetryDelay) {
				time.Sleep(openReadRetryDelay[sharingAttempts])
				sharingAttempts++
				continue
			}
			return nil, &os.PathError{Op: "open private path", Path: cleanPath, Err: openErr}
		}
		candidate := os.NewFile(uintptr(handle), cleanPath)
		fileType, typeErr := windows.GetFileType(windows.Handle(candidate.Fd()))
		if typeErr != nil || fileType != windows.FILE_TYPE_DISK {
			_ = candidate.Close()
			return nil, errors.New("private path is not a regular disk file")
		}
		valErr := validateFileHandle(candidate, "file", true)
		if valErr == nil {
			file = candidate
			break
		}
		_ = candidate.Close()
		if !errors.Is(valErr, errUnlinkedRegularFile) {
			return nil, valErr
		}
		if unlinkedAttempts >= len(unlinkedOpenRetryDelays) {
			if _, lstatErr := os.Lstat(extendedLeaf); errors.Is(lstatErr, fs.ErrNotExist) {
				return nil, lstatErr
			}
			return nil, &os.PathError{Op: "open private path", Path: cleanPath, Err: errPrivateFileReplaced}
		}
		waitUnlinkedRetry(unlinkedOpenRetryDelays[unlinkedAttempts], time.Sleep)
		unlinkedAttempts++
	}
	defer file.Close()
	var reader io.Reader = file
	if maximum < math.MaxInt64 {
		reader = io.LimitReader(file, maximum+1)
	}
	data, err := io.ReadAll(reader)
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maximum {
		return nil, errors.New("private file exceeds size limit")
	}
	return data, nil
}
