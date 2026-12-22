package localmodels

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
)

const (
	// omlxMaxLogFileBytes caps the active managed oMLX log file at 4 MiB.
	// When exceeded at startup or during runtime writes, the active file is
	// rotated into a single .1 backup (8 MiB worst-case disk footprint).
	omlxMaxLogFileBytes int64 = 4 * 1024 * 1024
)

// boundedRotatingLogWriter is a thread-safe io.WriteCloser that keeps a single
// active log file under maxBytes during long-running subprocess lifetimes by
// rotating into `<path>.1` whenever a write would cross the ceiling.
type boundedRotatingLogWriter struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
	file     *os.File
	size     int64
	closed   bool
}

func newBoundedRotatingLogWriter(path string, maxBytes int64) (*boundedRotatingLogWriter, error) {
	if path == "" {
		return nil, errors.New("log path is empty")
	}
	if maxBytes <= 0 {
		maxBytes = omlxMaxLogFileBytes
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	if info, err := os.Stat(path); err == nil && info.Size() >= maxBytes {
		backupPath := path + ".1"
		_ = os.Remove(backupPath)
		if renameErr := os.Rename(path, backupPath); renameErr != nil {
			_ = os.Truncate(path, 0)
		}
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, err
	}
	var currentSize int64
	if info, statErr := f.Stat(); statErr == nil {
		currentSize = info.Size()
	}
	return &boundedRotatingLogWriter{
		path:     path,
		maxBytes: maxBytes,
		file:     f,
		size:     currentSize,
	}, nil
}

func (w *boundedRotatingLogWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.file == nil {
		return len(p), nil
	}
	payload := p
	if int64(len(payload)) >= w.maxBytes {
		if w.size > 0 {
			if err := w.rotateLocked(); err != nil {
				return len(p), nil
			}
		}
		payload = payload[len(payload)-int(w.maxBytes):]
	} else if w.size+int64(len(payload)) > w.maxBytes {
		if err := w.rotateLocked(); err != nil {
			return len(p), nil
		}
	}
	if w.file == nil {
		return len(p), nil
	}
	n, err := w.file.Write(payload)
	if n > 0 {
		w.size += int64(n)
	}
	if err != nil {
		// Never fail child stdout/stderr writes on transient disk errors.
		return len(p), nil
	}
	return len(p), nil
}

func (w *boundedRotatingLogWriter) rotateLocked() error {
	if w.file != nil {
		_ = w.file.Close()
		w.file = nil
	}
	backupPath := w.path + ".1"
	_ = os.Remove(backupPath)
	if err := os.Rename(w.path, backupPath); err != nil {
		_ = os.Truncate(w.path, 0)
	}
	f, err := os.OpenFile(w.path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		w.size = 0
		return err
	}
	w.file = f
	w.size = 0
	return nil
}

func (w *boundedRotatingLogWriter) Close() error {
	if w == nil {
		return nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed {
		return nil
	}
	w.closed = true
	if w.file == nil {
		return nil
	}
	err := w.file.Close()
	w.file = nil
	return err
}
