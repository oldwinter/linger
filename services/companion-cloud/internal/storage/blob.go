package storage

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
	"runtime"
	"strings"
	"sync"
)

const (
	maxPutDirRaceAttempts = 16
	pruneCheckpointStride = 32
)

// ErrBlobNotFound is returned when an object key does not exist in a BlobStore.
var ErrBlobNotFound = errors.New("blob not found")

// ErrBlobTooLarge is returned when a fetched blob exceeds the configured size limit.
var ErrBlobTooLarge = errors.New("blob exceeds maximum size")

// BlobStore abstracts encrypted object and static asset persistence across
// local disk and S3-compatible object storage backends.
type BlobStore interface {
	Put(ctx context.Context, key string, data []byte) error
	Get(ctx context.Context, key string) ([]byte, error)
	Stat(ctx context.Context, key string) (int64, error)
	Delete(ctx context.Context, key string) error
	Exists(ctx context.Context, key string) (bool, error)
}

// LocalBlobStore stores opaque byte payloads atomically on the local filesystem.
// dirMu coordinates concurrent Put directory creation/temp-file staging (RLock)
// against Delete empty-ancestor pruning (Lock) so in-process storms never race
// on freshly created empty directories while keeping Put I/O and fsync unlocked.
type LocalBlobStore struct {
	root  string
	dirMu sync.RWMutex
}

// NewLocalBlobStore initializes a local disk blob store under root.
func NewLocalBlobStore(root string) (*LocalBlobStore, error) {
	cleaned := filepath.Clean(strings.TrimSpace(root))
	if cleaned == "" || cleaned == "." {
		return nil, errors.New("local blob store root must not be empty")
	}
	absRoot, err := filepath.Abs(cleaned)
	if err != nil {
		return nil, fmt.Errorf("resolve blob store root: %w", err)
	}
	if err := os.MkdirAll(absRoot, 0o750); err != nil {
		return nil, fmt.Errorf("create blob store root: %w", err)
	}
	handle, err := os.OpenRoot(absRoot)
	if err != nil {
		return nil, fmt.Errorf("open blob store root: %w", err)
	}
	if err := handle.Close(); err != nil {
		return nil, fmt.Errorf("close blob store root: %w", err)
	}
	return &LocalBlobStore{root: absRoot}, nil
}

// Root returns the absolute filesystem directory holding stored blobs.
func (s *LocalBlobStore) Root() string {
	return s.root
}

func (s *LocalBlobStore) resolveRelKey(key string) (string, error) {
	clean, err := SanitizeObjectKey(key)
	if err != nil {
		return "", err
	}
	full := filepath.Join(s.root, filepath.FromSlash(clean))
	rel, err := filepath.Rel(s.root, full)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return "", errors.New("object key escapes storage root")
	}
	return clean, nil
}

// openParentRootNoSymlink walks dirParts component-by-component in O(D) syscalls
// and O(1) open file descriptors, rejecting any in-root or external symlink
// directory or non-directory component. When create is true, missing directories
// are created atomically one component at a time.
func openParentRootNoSymlink(root *os.Root, dirParts []string, create bool) (*os.Root, func(), error) {
	if len(dirParts) == 0 {
		return root, func() {}, nil
	}
	cur := root
	ownsCur := false
	closeCur := func() {
		if ownsCur && cur != nil {
			_ = cur.Close()
		}
	}

	for _, seg := range dirParts {
		info, err := cur.Lstat(seg)
		if err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				closeCur()
				return nil, nil, fmt.Errorf("inspect blob directory: %w", err)
			}
			if !create {
				closeCur()
				return nil, nil, fs.ErrNotExist
			}
			if mkErr := cur.Mkdir(seg, 0o750); mkErr != nil && !errors.Is(mkErr, fs.ErrExist) {
				closeCur()
				return nil, nil, fmt.Errorf("create blob directory: %w", mkErr)
			}
			info, err = cur.Lstat(seg)
			if err != nil {
				closeCur()
				return nil, nil, fmt.Errorf("inspect blob directory: %w", err)
			}
		}
		if info.Mode()&os.ModeSymlink != 0 {
			closeCur()
			return nil, nil, errors.New("blob path rejects symlink directory")
		}
		if !info.IsDir() {
			closeCur()
			return nil, nil, errors.New("blob path parent is not a directory")
		}
		next, err := cur.OpenRoot(seg)
		if err != nil {
			closeCur()
			if !create && errors.Is(err, fs.ErrNotExist) {
				return nil, nil, fs.ErrNotExist
			}
			return nil, nil, fmt.Errorf("open blob directory: %w", err)
		}
		closeCur()
		cur = next
		ownsCur = true
	}

	return cur, func() { _ = cur.Close() }, nil
}

func checkLeafNoSymlink(parent *os.Root, leafName string) error {
	info, err := parent.Lstat(leafName)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("inspect blob target: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return errors.New("blob path rejects symlink object")
	}
	if info.IsDir() {
		return errors.New("blob target is a directory")
	}
	return nil
}

func openExclusiveTempFileInDir(parent *os.Root) (*os.File, string, error) {
	const maxAttempts = 8
	var nonce [16]byte
	for i := 0; i < maxAttempts; i++ {
		if _, err := rand.Read(nonce[:]); err != nil {
			return nil, "", fmt.Errorf("generate temp blob nonce: %w", err)
		}
		tmpName := ".blob-" + hex.EncodeToString(nonce[:]) + ".tmp"
		f, err := parent.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL|blobOpenNoFollowFlag, 0o600)
		if err != nil {
			if errors.Is(err, os.ErrExist) {
				continue
			}
			return nil, "", fmt.Errorf("create temp blob file: %w", err)
		}
		return f, tmpName, nil
	}
	return nil, "", errors.New("create temp blob file: exceeded unique name attempts")
}

// Put writes data atomically via a per-call exclusive temporary file and rename.
func (s *LocalBlobStore) Put(ctx context.Context, key string, data []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	clean, err := s.resolveRelKey(key)
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(s.root)
	if err != nil {
		return fmt.Errorf("open blob store root: %w", err)
	}
	defer root.Close()

	parts := strings.Split(clean, "/")
	dirParts := parts[:len(parts)-1]
	leafName := parts[len(parts)-1]

	maxAttempts := 1
	if len(dirParts) > 0 {
		maxAttempts = maxPutDirRaceAttempts
	}
	var lastErr error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		retryable, err := s.putBlobAttempt(root, dirParts, leafName, data)
		if err == nil {
			return nil
		}
		lastErr = err
		if !retryable || attempt == maxAttempts-1 {
			return err
		}
		runtime.Gosched()
	}
	return lastErr
}

func (s *LocalBlobStore) putBlobAttempt(root *os.Root, dirParts []string, leafName string, data []byte) (bool, error) {
	hasDirs := len(dirParts) > 0

	// Phase 1 (RLock): ensure parent chain exists without symlinks and create
	// the exclusive temp file inside parent. Once the temp file exists, parent
	// and all ancestors are non-empty so concurrent Delete pruning stops cleanly
	// with ENOTEMPTY while Phase 2 writes, fsyncs, and renames without holding dirMu.
	if hasDirs {
		s.dirMu.RLock()
	}
	parent, closeParent, err := openParentRootNoSymlink(root, dirParts, true)
	if err != nil {
		if hasDirs {
			s.dirMu.RUnlock()
		}
		if hasDirs && (errors.Is(err, fs.ErrNotExist) || errors.Is(err, fs.ErrExist)) {
			return true, err
		}
		return false, err
	}
	if err := checkLeafNoSymlink(parent, leafName); err != nil {
		closeParent()
		if hasDirs {
			s.dirMu.RUnlock()
		}
		return false, err
	}
	tmp, tmpName, err := openExclusiveTempFileInDir(parent)
	if hasDirs {
		s.dirMu.RUnlock()
	}
	if err != nil {
		closeParent()
		if hasDirs && errors.Is(err, fs.ErrNotExist) {
			return true, err
		}
		return false, err
	}

	cleanup := true
	defer func() {
		if cleanup {
			_ = parent.Remove(tmpName)
		}
		closeParent()
		if cleanup && hasDirs {
			s.dirMu.Lock()
			_ = deleteOrPruneLocked(root, dirParts, "", false)
			s.dirMu.Unlock()
		}
	}()

	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return false, fmt.Errorf("write temp blob: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return false, fmt.Errorf("sync temp blob: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return false, fmt.Errorf("close temp blob: %w", err)
	}
	if err := checkLeafNoSymlink(parent, leafName); err != nil {
		return false, err
	}
	if err := parent.Rename(tmpName, leafName); err != nil {
		if hasDirs && errors.Is(err, fs.ErrNotExist) {
			return true, fmt.Errorf("commit blob file: %w", err)
		}
		return false, fmt.Errorf("commit blob file: %w", err)
	}
	cleanup = false
	return false, nil
}

// Get reads the complete opaque byte slice for key.
func (s *LocalBlobStore) Get(ctx context.Context, key string) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	clean, err := s.resolveRelKey(key)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(s.root)
	if err != nil {
		return nil, fmt.Errorf("open blob store root: %w", err)
	}
	defer root.Close()

	parts := strings.Split(clean, "/")
	dirParts := parts[:len(parts)-1]
	leafName := parts[len(parts)-1]

	parent, closeParent, err := openParentRootNoSymlink(root, dirParts, false)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, ErrBlobNotFound
		}
		return nil, err
	}
	defer closeParent()

	if err := checkLeafNoSymlink(parent, leafName); err != nil {
		return nil, err
	}
	f, err := parent.OpenFile(leafName, os.O_RDONLY|blobOpenNoFollowFlag, 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrBlobNotFound
		}
		return nil, fmt.Errorf("read blob: %w", err)
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("stat blob: %w", err)
	}
	if info.IsDir() {
		return nil, errors.New("blob target is a directory")
	}
	data, err := io.ReadAll(f)
	if err != nil {
		return nil, fmt.Errorf("read blob: %w", err)
	}
	return data, nil
}

// Stat returns the byte length of key.
func (s *LocalBlobStore) Stat(ctx context.Context, key string) (int64, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	clean, err := s.resolveRelKey(key)
	if err != nil {
		return 0, err
	}
	root, err := os.OpenRoot(s.root)
	if err != nil {
		return 0, fmt.Errorf("open blob store root: %w", err)
	}
	defer root.Close()

	parts := strings.Split(clean, "/")
	dirParts := parts[:len(parts)-1]
	leafName := parts[len(parts)-1]

	parent, closeParent, err := openParentRootNoSymlink(root, dirParts, false)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return 0, ErrBlobNotFound
		}
		return 0, err
	}
	defer closeParent()

	info, err := parent.Lstat(leafName)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, ErrBlobNotFound
		}
		return 0, fmt.Errorf("stat blob: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return 0, errors.New("blob path rejects symlink object")
	}
	if info.IsDir() {
		return 0, errors.New("blob target is a directory")
	}
	return info.Size(), nil
}

// Exists reports whether key is stored.
func (s *LocalBlobStore) Exists(ctx context.Context, key string) (bool, error) {
	_, err := s.Stat(ctx, key)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, ErrBlobNotFound) {
		return false, nil
	}
	return false, err
}

// Delete removes key if present and prunes now-empty ancestor directories
// strictly within the blob store root in O(D) syscalls. Missing keys are
// treated as no-ops.
func (s *LocalBlobStore) Delete(ctx context.Context, key string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	clean, err := s.resolveRelKey(key)
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(s.root)
	if err != nil {
		return fmt.Errorf("open blob store root: %w", err)
	}
	defer root.Close()

	parts := strings.Split(clean, "/")
	dirParts := parts[:len(parts)-1]
	leafName := parts[len(parts)-1]

	if len(dirParts) == 0 {
		if err := checkLeafNoSymlink(root, leafName); err != nil {
			return err
		}
		if err := root.Remove(leafName); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("delete blob: %w", err)
		}
		return nil
	}

	// Fast-skip when the top-level ancestor does not exist so repeated deletes
	// of absent deep keys avoid unnecessary write-lock contention.
	topInfo, err := root.Lstat(dirParts[0])
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("inspect blob directory: %w", err)
	}
	if topInfo.Mode()&os.ModeSymlink != 0 {
		return errors.New("blob path rejects symlink directory")
	}
	if !topInfo.IsDir() {
		return errors.New("blob path parent is not a directory")
	}

	s.dirMu.Lock()
	defer s.dirMu.Unlock()
	return deleteOrPruneLocked(root, dirParts, leafName, true)
}

// deleteOrPruneLocked validates dirParts in O(D) syscalls, removes leafName when
// removeLeaf is true, and prunes now-empty ancestor directories bottom-up using
// checkpointed *os.Root handles (O(D) syscalls, O(sqrt(D)) bounded open FDs, and
// closing every handle to a directory before removing it for Windows safety).
func deleteOrPruneLocked(root *os.Root, dirParts []string, leafName string, removeLeaf bool) error {
	stride := pruneCheckpointStride
	if len(dirParts) > pruneCheckpointStride*pruneCheckpointStride {
		stride = int(math.Ceil(math.Sqrt(float64(len(dirParts)))))
	}

	// checkpoints[k] holds the open *os.Root at depth k*stride (checkpoints[0] == root).
	checkpoints := make([]*os.Root, 1, len(dirParts)/stride+2)
	checkpoints[0] = root
	defer func() {
		for i := len(checkpoints) - 1; i >= 1; i-- {
			if checkpoints[i] != nil {
				_ = checkpoints[i].Close()
				checkpoints[i] = nil
			}
		}
	}()

	cur := root
	curIsCheckpoint := true
	closeCurIfTemp := func() {
		if !curIsCheckpoint && cur != nil {
			_ = cur.Close()
		}
	}
	defer func() { closeCurIfTemp() }()

	deepest := 0
	for i, seg := range dirParts {
		info, err := cur.Lstat(seg)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				break
			}
			return fmt.Errorf("inspect blob directory: %w", err)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return errors.New("blob path rejects symlink directory")
		}
		if !info.IsDir() {
			return errors.New("blob path parent is not a directory")
		}
		next, err := cur.OpenRoot(seg)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				break
			}
			return fmt.Errorf("open blob directory: %w", err)
		}
		closeCurIfTemp()
		cur = next
		deepest = i + 1
		if deepest < len(dirParts) && deepest%stride == 0 {
			checkpoints = append(checkpoints, cur)
			curIsCheckpoint = true
		} else {
			curIsCheckpoint = false
		}
	}

	if removeLeaf && deepest == len(dirParts) {
		if err := checkLeafNoSymlink(cur, leafName); err != nil {
			return err
		}
		if err := cur.Remove(leafName); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("delete blob: %w", err)
		}
	}
	closeCurIfTemp()
	cur = nil
	curIsCheckpoint = true

	for endDepth := deepest; endDepth > 0; {
		k := (endDepth - 1) / stride
		chunkStart := k * stride
		for len(checkpoints)-1 > k {
			last := len(checkpoints) - 1
			if checkpoints[last] != nil {
				_ = checkpoints[last].Close()
				checkpoints[last] = nil
			}
			checkpoints = checkpoints[:last]
		}

		span := endDepth - chunkStart
		handles := make([]*os.Root, span)
		handles[0] = checkpoints[k]
		opened := 1
		for j := 1; j < span; j++ {
			h, openErr := handles[j-1].OpenRoot(dirParts[chunkStart+j-1])
			if openErr != nil {
				for m := opened - 1; m >= 1; m-- {
					_ = handles[m].Close()
				}
				return nil
			}
			handles[j] = h
			opened++
		}

		stopped := false
		for j := span - 1; j >= 0; j-- {
			segName := dirParts[chunkStart+j]
			info, statErr := handles[j].Lstat(segName)
			var remErr error
			switch {
			case statErr != nil:
				if !errors.Is(statErr, fs.ErrNotExist) {
					stopped = true
				}
			case info.Mode()&os.ModeSymlink != 0 || !info.IsDir():
				stopped = true
			default:
				remErr = handles[j].Remove(segName)
				if remErr != nil && !errors.Is(remErr, fs.ErrNotExist) {
					stopped = true
				}
			}
			if j >= 1 {
				_ = handles[j].Close()
				handles[j] = nil
			}
			if stopped {
				for m := j - 1; m >= 1; m-- {
					if handles[m] != nil {
						_ = handles[m].Close()
						handles[m] = nil
					}
				}
				break
			}
		}
		if stopped {
			return nil
		}
		if k > 0 {
			_ = checkpoints[k].Close()
			checkpoints[k] = nil
			checkpoints = checkpoints[:k]
		}
		endDepth = chunkStart
	}
	return nil
}

// SanitizeObjectKey validates and normalizes a slash-separated object key.
func SanitizeObjectKey(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("object key must not be empty")
	}
	if strings.ContainsAny(trimmed, "\\\x00") || strings.HasPrefix(trimmed, "/") {
		return "", errors.New("invalid object key")
	}
	parts := strings.Split(trimmed, "/")
	out := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("invalid object key segment %q", seg)
		}
		out = append(out, seg)
	}
	return strings.Join(out, "/"), nil
}
