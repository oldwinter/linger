// Package privatefs protects local credentials and ownership records using native
// filesystem identity and permissions. Checks apply to opened handles.
package privatefs

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

// unlinkedOpenRetryDelays bounds retries when opening a live path races with an
// in-flight atomic replacement and observes zero hard links during handle
// validation (Linux ext4 drop_nlink before d_move, or Windows NTFS POSIX
// FileRenameInfoEx unlinking the replaced entry). The first retry yields
// immediately so genuine deletions observe ENOENT without delay; subsequent
// progressive delays span typical filesystem rename latency.
var unlinkedOpenRetryDelays = []time.Duration{
	0,
	100 * time.Microsecond,
	200 * time.Microsecond,
	500 * time.Microsecond,
	1 * time.Millisecond,
	2 * time.Millisecond,
	4 * time.Millisecond,
	8 * time.Millisecond,
	10 * time.Millisecond,
	15 * time.Millisecond,
	20 * time.Millisecond,
	25 * time.Millisecond,
}

var (
	errUnlinkedRegularFile = errors.New("private file was unlinked during validation")
	errPrivateFileReplaced = errors.New("private file was concurrently replaced")
)

func waitUnlinkedRetry(delay time.Duration, sleep func(time.Duration)) {
	if delay <= 0 {
		runtime.Gosched()
		return
	}
	if sleep != nil {
		sleep(delay)
		return
	}
	time.Sleep(delay)
}

func ReadFile(path string, maximum int64) ([]byte, error) {
	if maximum <= 0 {
		maximum = 1024 * 1024
	}
	file, err := OpenRead(path, true)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maximum+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maximum {
		return nil, errors.New("private file exceeds size limit")
	}
	return data, nil
}

// WriteFile publishes an owner-only file. Exclusive creation never replaces an
// existing identity. Replacement occurs within a protected parent directory.
func WriteFile(path string, data []byte, exclusive bool) error {
	return WriteFileContext(context.Background(), path, data, exclusive)
}

// StagedFile holds a synced owner-only temporary file inside a validated
// private parent directory, ready to be published atomically or aborted.
type StagedFile struct {
	tempPath   string
	targetPath string
	exclusive  bool
	published  bool
}

// StageFileContext validates and prepares the parent directory and existing
// target, writes data into an owner-only temporary file in the same directory,
// fsyncs and closes it, and returns a StagedFile for atomic publication.
// Callers must call Abort (typically via defer) so failed or abandoned stages
// never leave stray temporary files behind.
func StageFileContext(ctx context.Context, path string, data []byte, exclusive bool) (*StagedFile, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	parent := filepath.Dir(path)
	if err := ensureParentDir(parent); err != nil {
		return nil, err
	}
	if !exclusive {
		if err := CheckPath(path, "file", true); err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, err
	}
	temp := filepath.Join(filepath.Dir(path), "."+filepath.Base(path)+"."+hex.EncodeToString(nonce[:])+".tmp")
	file, err := openWrite(temp, true)
	if err != nil {
		return nil, err
	}
	if _, err = file.Write(data); err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		_ = os.Remove(temp)
		return nil, err
	}
	if closeErr != nil {
		_ = os.Remove(temp)
		return nil, closeErr
	}
	if err := ctx.Err(); err != nil {
		_ = os.Remove(temp)
		return nil, err
	}
	return &StagedFile{
		tempPath:   temp,
		targetPath: path,
		exclusive:  exclusive,
	}, nil
}

// Publish atomically moves the staged temporary file onto its destination.
func (s *StagedFile) Publish(ctx context.Context) error {
	if s == nil || s.published {
		return errors.New("staged file is not publishable")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	var err error
	if s.exclusive {
		// A hard-link publication would leave two names after a crash, which
		// must remain unsafe for credential reads. Rename without replacement
		// publishes one complete, single-link file or leaves the path absent.
		err = publishExclusive(s.tempPath, s.targetPath)
	} else {
		err = ReplaceFileContext(ctx, s.tempPath, s.targetPath)
	}
	if err == nil {
		s.published = true
	}
	return err
}

// Abort removes the staged temporary file if it was not published.
func (s *StagedFile) Abort() {
	if s == nil || s.published || s.tempPath == "" {
		return
	}
	_ = os.Remove(s.tempPath)
	s.tempPath = ""
}

// WriteFileContext publishes an owner-only file while re-checking ctx before
// writing, after fsync/close, and before every atomic replacement attempt so an
// expired request never publishes stale state to disk.
func WriteFileContext(ctx context.Context, path string, data []byte, exclusive bool) error {
	staged, err := StageFileContext(ctx, path, data, exclusive)
	if err != nil {
		return err
	}
	defer staged.Abort()
	return staged.Publish(ctx)
}

// RemoveFile safely deletes an owner-only regular file inside a validated
// private parent directory. Absent targets return nil; symlinks, directories,
// hardlinks, foreign-owned files, and unsafe parents fail closed without
// unlinking anything.
func RemoveFile(path string) error {
	return RemoveFileContext(context.Background(), path)
}

// PublishDirectory moves a staged tree into place without replacing an existing entry.
func PublishDirectory(source, destination string) error {
	return publishExclusive(source, destination)
}
