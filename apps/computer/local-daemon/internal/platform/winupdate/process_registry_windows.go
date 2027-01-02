//go:build windows

package winupdate

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

func waitForParentExit(ctx context.Context, pid int, timeout time.Duration, logger *applyLogger) error {
	if pid <= 0 {
		return nil
	}
	handle, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if errors.Is(err, windows.ERROR_INVALID_PARAMETER) {
		return nil
	}
	if err != nil {
		logger.printf("open parent pid=%d returned %v; proceeding", pid, err)
		return nil // proceed if PID cannot be opened
	}
	defer windows.CloseHandle(handle)

	deadline := time.Now().Add(timeout)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			logger.printf("parent pid=%d did not exit within %s; proceeding", pid, timeout)
			return nil
		}
		slice := remaining
		if slice > 250*time.Millisecond {
			slice = 250 * time.Millisecond
		}
		ms := uint32((slice + time.Millisecond - 1) / time.Millisecond)
		if ms == 0 {
			ms = 1
		}
		event, waitErr := windows.WaitForSingleObject(handle, ms)
		switch event {
		case windows.WAIT_OBJECT_0:
			logger.printf("parent pid=%d exited", pid)
			return nil
		case uint32(windows.WAIT_TIMEOUT):
			continue
		default:
			logger.printf("wait parent pid=%d returned event=%d err=%v; proceeding", pid, event, waitErr)
			return nil
		}
	}
}

func renameWithRetry(
	ctx context.Context,
	renameFn func(string, string) error,
	from, to string,
	timeout, interval time.Duration,
) error {
	deadline := time.Now().Add(timeout)
	if interval <= 0 {
		interval = 50 * time.Millisecond
	}
	var lastErr error
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		err := renameFn(from, to)
		if err == nil {
			return nil
		}
		lastErr = err
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return lastErr
		}
		wait := interval
		if wait > remaining {
			wait = remaining
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}

func updateUninstallDisplayVersion(regKey, installDir, version string, logger *applyLogger) {
	key, err := registry.OpenKey(registry.CURRENT_USER, regKey, registry.QUERY_VALUE|registry.SET_VALUE)
	if err != nil {
		if !errors.Is(err, registry.ErrNotExist) {
			logger.printf("open uninstall registry key failed: %v", err)
		}
		return
	}
	defer key.Close()

	location, _, err := key.GetStringValue("InstallLocation")
	if err != nil {
		logger.printf("skipping registry update: InstallLocation unreadable: %v", err)
		return
	}
	trimmed := strings.TrimSpace(strings.Trim(strings.TrimSpace(location), `"`))
	if trimmed == "" {
		logger.printf("skipping registry update: InstallLocation is empty")
		return
	}
	if !strings.EqualFold(filepath.Clean(trimmed), installDir) {
		logger.printf("skipping registry update: InstallLocation mismatch")
		return
	}
	if err := key.SetStringValue("DisplayVersion", version); err != nil {
		logger.printf("write DisplayVersion failed: %v", err)
		return
	}
	logger.printf("updated DisplayVersion to %s", version)
}

type applyLogger struct {
	file *os.File
}

func openApplyLogger(logPath string) *applyLogger {
	if logPath == "" {
		return &applyLogger{}
	}
	if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
		return &applyLogger{}
	}
	if err := verifyDirChainNoReparse(filepath.Dir(logPath)); err != nil {
		return &applyLogger{}
	}
	info, err := statNoReparse(logPath)
	if err == nil && info.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY) != 0 {
		return &applyLogger{}
	}
	if err != nil && !isNotExist(err) {
		return &applyLogger{}
	}
	file, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return &applyLogger{}
	}
	return &applyLogger{file: file}
}

func (l *applyLogger) printf(format string, args ...any) {
	if l == nil || l.file == nil {
		return
	}
	line := fmt.Sprintf("%s %s\n", time.Now().UTC().Format(time.RFC3339Nano), fmt.Sprintf(format, args...))
	_, _ = l.file.WriteString(line)
}

func (l *applyLogger) close() {
	if l == nil || l.file == nil {
		return
	}
	_ = l.file.Close()
}

func isNotExist(err error) bool {
	return errors.Is(err, os.ErrNotExist) || errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND)
}
