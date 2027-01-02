//go:build windows

package winupdate

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/windows"
)

func copyFileRegular(src, dst string) error {
	in, err := openRegularFileForReadNoReparse(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, in)
	syncErr := out.Sync()
	closeErr := out.Close()
	if copyErr != nil || syncErr != nil || closeErr != nil {
		_ = os.Remove(dst)
		return errors.Join(copyErr, syncErr, closeErr)
	}
	return nil
}

func atomicWriteFileWindows(targetPath string, data []byte) error {
	dir := filepath.Dir(targetPath)
	tmpPath := filepath.Join(dir, fmt.Sprintf(".%s.tmp-%s", filepath.Base(targetPath), randomHex(6)))
	file, err := os.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, writeErr := file.Write(data)
	syncErr := file.Sync()
	closeErr := file.Close()
	if writeErr != nil || syncErr != nil || closeErr != nil {
		_ = os.Remove(tmpPath)
		return errors.Join(writeErr, syncErr, closeErr)
	}
	srcPtr, err := windows.UTF16PtrFromString(win32ExtendedPath(tmpPath))
	if err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	dstPtr, err := windows.UTF16PtrFromString(win32ExtendedPath(targetPath))
	if err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := windows.MoveFileEx(srcPtr, dstPtr, windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH); err != nil {
		_ = os.Remove(tmpPath)
		return &os.PathError{Op: "replace", Path: targetPath, Err: err}
	}
	return nil
}

func randomHex(n int) string {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf)
}

func hasStagedPrefix(name string) bool {
	return strings.HasPrefix(strings.ToLower(name), stagedDirPrefix) && len(name) > len(stagedDirPrefix)
}

func pathWithin(candidate, root string) bool {
	if strings.EqualFold(candidate, root) {
		return true
	}
	prefix := root
	if !strings.HasSuffix(prefix, `\`) {
		prefix += `\`
	}
	return len(candidate) > len(prefix) && strings.EqualFold(candidate[:len(prefix)], prefix)
}

// validateLocalPath ensures raw is an absolute local Windows drive path (e.g.
// C:\path), rejecting UNC paths, device paths, relative paths, and NTFS ADS
// colons.
func validateLocalPath(raw, field string) (string, error) {
	if strings.TrimSpace(raw) == "" {
		return "", fmt.Errorf("%s is required", field)
	}
	if strings.HasPrefix(raw, `\\`) || strings.HasPrefix(raw, `//`) {
		return "", fmt.Errorf("%s must be a local filesystem path", field)
	}
	clean := filepath.Clean(raw)
	vol := filepath.VolumeName(clean)
	if len(vol) != 2 || vol[1] != ':' || !isASCIIAlpha(vol[0]) || !filepath.IsAbs(clean) {
		return "", fmt.Errorf("%s must be an absolute local drive path", field)
	}
	rest := strings.TrimPrefix(clean, vol)
	if strings.Contains(rest, ":") {
		return "", fmt.Errorf("%s must not contain alternate data streams", field)
	}
	return clean, nil
}

// win32ExtendedPath prefixes cleaned local absolute drive paths at or above
// 248 bytes with \\?\ so Win32 file APIs (CreateFile, MoveFileEx) succeed past
// MAX_PATH even without a longPathAware application manifest.
func win32ExtendedPath(raw string) string {
	if strings.HasPrefix(raw, `\\?\`) || strings.HasPrefix(raw, `\\`) {
		return raw
	}
	clean := filepath.Clean(raw)
	if len(clean) < 248 {
		return raw
	}
	vol := filepath.VolumeName(clean)
	if len(vol) != 2 || vol[1] != ':' || !isASCIIAlpha(vol[0]) || !filepath.IsAbs(clean) {
		return raw
	}
	return `\\?\` + clean
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

// verifyDirChainNoReparse checks every directory from the volume root down to
// dir, rejecting symlinks, junctions, and other reparse points without keeping
// handles open after return.
func verifyDirChainNoReparse(dir string) error {
	var chain []string
	cur := dir
	for {
		chain = append(chain, cur)
		next := filepath.Dir(cur)
		if next == cur {
			break
		}
		cur = next
	}
	for i := len(chain) - 1; i >= 0; i-- {
		if err := verifyDirNoReparse(chain[i]); err != nil {
			return err
		}
	}
	return nil
}

func verifyDirNoReparse(dir string) error {
	info, err := statNoReparse(dir)
	if err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("reparse point rejected: %s", dir)
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
		return fmt.Errorf("expected directory: %s", dir)
	}
	return nil
}

func verifyRegularFileNoReparse(filePath string) error {
	info, err := statNoReparse(filePath)
	if err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("reparse point rejected: %s", filePath)
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		return fmt.Errorf("expected regular file: %s", filePath)
	}
	return nil
}

func verifySingleLinkRegularFileNoReparse(filePath string) error {
	if err := verifyDirChainNoReparse(filepath.Dir(filePath)); err != nil {
		return err
	}
	info, err := statNoReparse(filePath)
	if err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("reparse point rejected: %s", filePath)
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		return fmt.Errorf("expected regular file: %s", filePath)
	}
	if info.NumberOfLinks != 1 {
		return fmt.Errorf("hard-linked file rejected (%d links): %s", info.NumberOfLinks, filePath)
	}
	return nil
}

// IsRegularFileNoReparse reports whether target exists as a regular,
// non-reparse file without following symlinks or junctions.
func IsRegularFileNoReparse(target string) bool {
	return verifyRegularFileNoReparse(target) == nil
}

// IsDirectoryNoReparse reports whether target exists as a non-reparse
// directory without following symlinks or junctions.
func IsDirectoryNoReparse(target string) bool {
	return verifyDirNoReparse(target) == nil
}

// ValidateVersionedTargetNoReparse reports whether versionDir is a real
// non-reparse directory containing a real non-reparse exePath.
func ValidateVersionedTargetNoReparse(versionDir, exePath string) bool {
	return IsDirectoryNoReparse(versionDir) && IsRegularFileNoReparse(exePath)
}

// ValidateCliDaemonTargetNoReparse reports whether a versioned app-<version>
// directory and its full chain to resources\computer\linger-computer-daemon.exe
// contain zero reparse points and both LingerX.exe and the daemon are regular files.
func ValidateCliDaemonTargetNoReparse(versionDir, daemonExe string) bool {
	if !IsDirectoryNoReparse(versionDir) {
		return false
	}
	if !IsRegularFileNoReparse(filepath.Join(versionDir, "LingerX.exe")) {
		return false
	}
	resourcesDir := filepath.Join(versionDir, "resources")
	computerDir := filepath.Join(resourcesDir, "computer")
	return IsDirectoryNoReparse(resourcesDir) &&
		IsDirectoryNoReparse(computerDir) &&
		IsRegularFileNoReparse(daemonExe)
}

// ValidateFlatCliDaemonNoReparse reports whether a legacy flat installDir and
// its resources\computer\linger-computer-daemon.exe chain contain zero reparse
// points and the daemon binary is a regular file.
func ValidateFlatCliDaemonNoReparse(installDir, daemonExe string) bool {
	if !IsDirectoryNoReparse(installDir) {
		return false
	}
	resourcesDir := filepath.Join(installDir, "resources")
	computerDir := filepath.Join(resourcesDir, "computer")
	return IsDirectoryNoReparse(resourcesDir) &&
		IsDirectoryNoReparse(computerDir) &&
		IsRegularFileNoReparse(daemonExe)
}

// ReadPointerNoReparse reads a bounded current.json file without following
// reparse points.
func ReadPointerNoReparse(pointerPath string) ([]byte, error) {
	return readRegularFileNoReparse(pointerPath, maxPointerBytes)
}

func statNoReparse(target string) (windows.ByHandleFileInformation, error) {
	name, err := windows.UTF16PtrFromString(win32ExtendedPath(target))
	if err != nil {
		return windows.ByHandleFileInformation{}, err
	}
	handle, err := windows.CreateFile(
		name,
		windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return windows.ByHandleFileInformation{}, &os.PathError{Op: "stat", Path: target, Err: err}
	}
	defer windows.CloseHandle(handle)
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return windows.ByHandleFileInformation{}, err
	}
	return info, nil
}

func readRegularFileNoReparse(filePath string, limit int64) ([]byte, error) {
	file, err := openRegularFileForReadNoReparse(filePath)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("file exceeds %d byte limit", limit)
	}
	return data, nil
}

func openRegularFileForReadNoReparse(filePath string) (*os.File, error) {
	name, err := windows.UTF16PtrFromString(win32ExtendedPath(filePath))
	if err != nil {
		return nil, err
	}
	handle, err := windows.CreateFile(
		name,
		windows.GENERIC_READ|windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: filePath, Err: err}
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		_ = windows.CloseHandle(handle)
		return nil, err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		_ = windows.CloseHandle(handle)
		return nil, fmt.Errorf("reparse point rejected: %s", filePath)
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 {
		_ = windows.CloseHandle(handle)
		return nil, fmt.Errorf("expected regular file: %s", filePath)
	}
	return os.NewFile(uintptr(handle), filePath), nil
}

func ensureRelativeSubdirsNoReparse(root, relDir string) error {
	if relDir == "." || relDir == "" {
		return nil
	}
	cur := root
	for _, part := range strings.Split(filepath.Clean(relDir), string(filepath.Separator)) {
		if part == "" || part == "." {
			continue
		}
		cur = filepath.Join(cur, part)
		if err := os.Mkdir(cur, 0o750); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		if err := verifyDirNoReparse(cur); err != nil {
			return err
		}
	}
	return nil
}
