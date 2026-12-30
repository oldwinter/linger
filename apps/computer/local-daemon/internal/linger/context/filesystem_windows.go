//go:build windows

package lingercontext

import (
	"context"
	"errors"
	"os"
	"path"
	"strings"
	"time"
	"unicode"

	"golang.org/x/sys/windows"
)

const contextFileOpenFlags = os.O_RDONLY

func validatePlatformRelativePath(relative string) error {
	for _, segment := range strings.Split(relative, "/") {
		if segment == "" || segment == "." || segment == ".." || strings.TrimRight(segment, ". ") != segment || strings.ContainsAny(segment, `<>:"\|?*`) || strings.IndexFunc(segment, func(r rune) bool { return unicode.IsControl(r) }) >= 0 {
			return errors.New("Context path is not representable on Windows")
		}
		stem := strings.ToUpper(strings.SplitN(segment, ".", 2)[0])
		if stem == "CON" || stem == "PRN" || stem == "AUX" || stem == "NUL" || stem == "CONIN$" || stem == "CONOUT$" || ((strings.HasPrefix(stem, "COM") || strings.HasPrefix(stem, "LPT")) && strings.Contains("123456789¹²³", strings.TrimPrefix(strings.TrimPrefix(stem, "COM"), "LPT")) && len([]rune(stem)) == 4) {
			return errors.New("Context path uses a reserved Windows name")
		}
	}
	return nil
}
func validatePlatformMappings(mappings []Mapping) error {
	spellings := map[string]string{}
	register := func(relative string) error {
		if err := validatePlatformRelativePath(relative); err != nil {
			return err
		}
		prefix := ""
		for _, part := range strings.Split(relative, "/") {
			prefix = path.Join(prefix, part)
			key := strings.ToUpper(prefix)
			if previous, ok := spellings[key]; ok && previous != prefix {
				return errors.New("Context paths collide on Windows")
			}
			spellings[key] = prefix
		}
		return nil
	}
	for _, mapping := range mappings {
		if err := register(mapping.TargetPath); err != nil {
			return err
		}
		for _, file := range mapping.Files {
			if err := validatePlatformRelativePath(file.RelativePath); err != nil {
				return err
			}
			if err := register(path.Join(mapping.TargetPath, file.RelativePath)); err != nil {
				return err
			}
		}
	}
	return nil
}

var windowsReplaceRetryDelays = []time.Duration{
	20 * time.Millisecond,
	40 * time.Millisecond,
	80 * time.Millisecond,
	120 * time.Millisecond,
	200 * time.Millisecond,
}

const windowsReplaceMaxTotalWait = 500 * time.Millisecond

func isWindowsTransientReplaceError(err error) bool {
	return errors.Is(err, windows.ERROR_SHARING_VIOLATION) || errors.Is(err, windows.ERROR_ACCESS_DENIED)
}

func platformProjectionReplaceOps(root *os.Root) (projectionReplaceOps, bool) {
	return projectionReplaceOps{
		stat:           root.Stat,
		chmod:          func(name string, mode os.FileMode) error { return chmodOpened(root, name, mode) },
		rename:         root.Rename,
		isRetryable:    isWindowsTransientReplaceError,
		delays:         windowsReplaceRetryDelays,
		maxTotalWait:   windowsReplaceMaxTotalWait,
		rollbackDelays: defaultRollbackRetryDelays,
		sleep:          sleepWithContext,
	}, true
}

func removeTemporaryCLIFile(root *os.Root, relative string) error {
	return removeTemporaryFileWithRetry(context.Background(), relative, temporaryRemoveOps{
		remove:       root.Remove,
		isRetryable:  isWindowsTransientReplaceError,
		delays:       defaultRollbackRetryDelays,
		maxTotalWait: defaultRollbackMaxTotalWait,
		sleep:        sleepWithContext,
	})
}

// Windows has no directory fsync primitive available to an ordinary user.
// Contents are flushed before publication; the SQLite projection journal
// replays interrupted replacements on the next activation.
func syncDirectory(_ *os.Root, _ string) error { return nil }

// windowsFileLinkQuery abstracts the Win32 handle queries behind
// singleLinkFile so tests can cover query errors, reparse points, non-disk
// handles, and link-count edge cases alongside real NTFS handles.
type windowsFileLinkQuery struct {
	getFileType func(windows.Handle) (uint32, error)
	getFileInfo func(windows.Handle, *windows.ByHandleFileInformation) error
}

var defaultWindowsFileLinkQuery = windowsFileLinkQuery{
	getFileType: windows.GetFileType,
	getFileInfo: windows.GetFileInformationByHandle,
}

// singleLinkFile reports whether file refers to a single-link regular disk
// file with no reparse-point, directory, or device attributes. It queries the
// already-open Win32 handle via GetFileType and GetFileInformationByHandle to
// avoid path-based TOCTOU races and fails closed on any error.
func singleLinkFile(file *os.File) bool {
	return checkSingleLinkFile(file, func(f *os.File) (openFileLinkState, error) {
		return inspectWindowsFileLinkState(f, defaultWindowsFileLinkQuery)
	})
}

func inspectWindowsFileLinkState(file *os.File, query windowsFileLinkQuery) (openFileLinkState, error) {
	if file == nil || query.getFileType == nil || query.getFileInfo == nil {
		return openFileLinkState{}, errors.New("windows file link inspection is unavailable")
	}
	rawConn, err := file.SyscallConn()
	if err != nil {
		return openFileLinkState{}, err
	}
	var (
		state    openFileLinkState
		queryErr error
	)
	if err := rawConn.Control(func(fd uintptr) {
		state, queryErr = inspectWindowsHandleLinkState(windows.Handle(fd), query)
	}); err != nil {
		return openFileLinkState{}, err
	}
	return state, queryErr
}

func inspectWindowsHandleLinkState(handle windows.Handle, query windowsFileLinkQuery) (openFileLinkState, error) {
	if handle == 0 || handle == windows.InvalidHandle {
		return openFileLinkState{}, windows.ERROR_INVALID_HANDLE
	}
	if query.getFileType == nil || query.getFileInfo == nil {
		return openFileLinkState{}, errors.New("windows handle link query is unavailable")
	}
	fileType, err := query.getFileType(handle)
	if err != nil {
		return openFileLinkState{}, err
	}
	var bhfi windows.ByHandleFileInformation
	if err := query.getFileInfo(handle, &bhfi); err != nil {
		return openFileLinkState{}, err
	}
	reparse := bhfi.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0
	regular := fileType == windows.FILE_TYPE_DISK &&
		!reparse &&
		bhfi.FileAttributes&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_DEVICE) == 0
	return openFileLinkState{
		regular:      regular,
		reparsePoint: reparse,
		linkCount:    toLinkCount(bhfi.NumberOfLinks),
	}, nil
}
