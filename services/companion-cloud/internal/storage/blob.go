package storage

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
)

const maxPutDirRaceAttempts = 64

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
type LocalBlobStore struct {
	root string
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

func ensureNoSymlinkPath(root *os.Root, cleanSlashKey string, checkLeaf bool) error {
	parts := strings.Split(cleanSlashKey, "/")
	for i := 0; i < len(parts)-1; i++ {
		prefix := filepath.FromSlash(strings.Join(parts[:i+1], "/"))
		info, err := root.Lstat(prefix)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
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
	}
	if checkLeaf {
		leaf := filepath.FromSlash(cleanSlashKey)
		info, err := root.Lstat(leaf)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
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
	}
	return nil
}

func openExclusiveTempFile(root *os.Root, parentSlash string) (*os.File, string, error) {
	const maxAttempts = 8
	var nonce [16]byte
	for i := 0; i < maxAttempts; i++ {
		if _, err := rand.Read(nonce[:]); err != nil {
			return nil, "", fmt.Errorf("generate temp blob nonce: %w", err)
		}
		tmpName := ".blob-" + hex.EncodeToString(nonce[:]) + ".tmp"
		tmpSlash := tmpName
		if parentSlash != "." {
			tmpSlash = parentSlash + "/" + tmpName
		}
		tmpRel := filepath.FromSlash(tmpSlash)
		f, err := root.OpenFile(tmpRel, os.O_WRONLY|os.O_CREATE|os.O_EXCL|blobOpenNoFollowFlag, 0o600)
		if err != nil {
			if errors.Is(err, os.ErrExist) {
				continue
			}
			return nil, "", fmt.Errorf("create temp blob file: %w", err)
		}
		return f, tmpRel, nil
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

	parentSlash := path.Dir(clean)
	maxAttempts := 1
	if parentSlash != "." {
		maxAttempts = maxPutDirRaceAttempts
	}
	var lastErr error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		retryable, err := putBlobAttempt(root, clean, parentSlash, data)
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

func putBlobAttempt(root *os.Root, clean, parentSlash string, data []byte) (bool, error) {
	if err := ensureNoSymlinkPath(root, clean, true); err != nil {
		return false, err
	}
	if parentSlash != "." {
		if err := root.MkdirAll(filepath.FromSlash(parentSlash), 0o750); err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return true, fmt.Errorf("create blob directory: %w", err)
			}
			if errors.Is(err, fs.ErrExist) {
				// os.Root.MkdirAll can return EEXIST when a concurrent Delete
				// prunes the leaf directory between mkdirat and modeAt. Re-run
				// symlink/type validation so real file or symlink conflicts
				// fail closed while transient prune races retry cleanly.
				if checkErr := ensureNoSymlinkPath(root, clean, true); checkErr != nil {
					return false, checkErr
				}
				return true, fmt.Errorf("create blob directory: %w", err)
			}
			return false, fmt.Errorf("create blob directory: %w", err)
		}
		if err := ensureNoSymlinkPath(root, clean, true); err != nil {
			return false, err
		}
	}

	tmp, tmpRel, err := openExclusiveTempFile(root, parentSlash)
	if err != nil {
		if parentSlash != "." && errors.Is(err, fs.ErrNotExist) {
			return true, err
		}
		return false, err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = root.Remove(tmpRel)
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
	if err := ensureNoSymlinkPath(root, clean, true); err != nil {
		return false, err
	}
	if err := root.Rename(tmpRel, filepath.FromSlash(clean)); err != nil {
		if parentSlash != "." && errors.Is(err, fs.ErrNotExist) {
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

	if err := ensureNoSymlinkPath(root, clean, true); err != nil {
		return nil, err
	}
	f, err := root.OpenFile(filepath.FromSlash(clean), os.O_RDONLY|blobOpenNoFollowFlag, 0)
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

	if err := ensureNoSymlinkPath(root, clean, true); err != nil {
		return 0, err
	}
	info, err := root.Lstat(filepath.FromSlash(clean))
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
// strictly within the blob store root. Missing keys are treated as no-ops.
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

	if err := ensureNoSymlinkPath(root, clean, true); err != nil {
		return err
	}
	if err := root.Remove(filepath.FromSlash(clean)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("delete blob: %w", err)
	}
	pruneEmptyParentDirs(root, clean)
	return nil
}

// pruneEmptyParentDirs removes now-empty ancestor directories upward within
// root without crossing the store root or unlinking files/symlinks.
func pruneEmptyParentDirs(root *os.Root, cleanSlashKey string) {
	for dir := path.Dir(cleanSlashKey); dir != "." && dir != "" && dir != "/"; dir = path.Dir(dir) {
		rel := filepath.FromSlash(dir)
		info, err := root.Lstat(rel)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			return
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return
		}
		if err := root.Remove(rel); err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			return
		}
	}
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
