package cache

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// AttachmentFiles pins the original workspace directory even if a reset removes
// it and a later session creates another directory at the same path.
type AttachmentFiles struct {
	root     *os.Root
	key      string
	metadata api.MessageAttachment
}

func attachmentDir(scope string) string {
	return filepath.Join("media", fmt.Sprintf("attachments-v1-%x", sha256.Sum256([]byte(scope))))
}

// OpenAttachmentFiles confines all file operations to a private, per-owner directory.
func OpenAttachmentFiles(base, scope string, a api.MessageAttachment) (*AttachmentFiles, error) {
	if base == "" || scope == "" || a.ValidateDownload() != nil {
		return nil, api.ErrInvalidAttachment
	}
	if err := os.MkdirAll(base, 0o700); err != nil {
		return nil, err
	}
	parent, err := os.OpenRoot(base)
	if err != nil {
		return nil, err
	}
	defer parent.Close()
	dir := attachmentDir(scope)
	for _, name := range []string{"media", dir} {
		if err := parent.Mkdir(name, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, err
		}
		info, err := parent.Lstat(name)
		if err != nil || !info.IsDir() {
			return nil, os.ErrPermission
		}
	}
	root, err := parent.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	if err := root.Chmod(".", 0o700); err != nil {
		root.Close()
		return nil, err
	}
	key := sha256.Sum256([]byte(fmt.Sprintf("%s\x00%s\x00%d", a.DocumentVersionID, a.SHA256, a.SizeBytes)))
	return &AttachmentFiles{root: root, key: hex.EncodeToString(key[:]), metadata: a}, nil
}

// PurgeAttachments removes the entire workspace, including partial downloads.
func PurgeAttachments(base, scope string) error {
	if base == "" || scope == "" {
		return nil
	}
	parent, err := os.OpenRoot(base)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer parent.Close()
	return parent.RemoveAll(attachmentDir(scope))
}

// Close releases the pinned directory.
func (f *AttachmentFiles) Close() { f.root.Close() }

// RelativePath is suitable for use under the native app's configured cache directory.
func (f *AttachmentFiles) RelativePath() string {
	return filepath.Join("media", filepath.Base(f.root.Name()), f.key)
}

// Discard removes the unfinished copy, if any.
func (f *AttachmentFiles) Discard() error {
	err := f.root.Remove(f.key + ".part")
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// Cached evicts a bad final file and any stale prefix before a fresh GET.
func (f *AttachmentFiles) Cached(ctx context.Context) (bool, error) {
	err := f.verify(ctx, f.key)
	switch {
	case err == nil:
		return true, nil
	case errors.Is(err, os.ErrNotExist):
		return false, nil
	case errors.Is(err, api.ErrAttachmentIntegrity):
		if err := f.root.Remove(f.key); err != nil {
			return false, err
		}
		return false, f.Discard()
	default:
		return false, err
	}
}

// Partial opens the prefix for append. A file that never reached publication
// must receive at least one authorized response before it can become a hit.
func (f *AttachmentFiles) Partial() (*os.File, int64, error) {
	name := f.key + ".part"
	info, err := f.root.Lstat(name)
	if err == nil && (!info.Mode().IsRegular() || info.Mode().Perm() != 0o600 || info.Size() >= f.metadata.SizeBytes) {
		if err := f.Discard(); err != nil {
			return nil, 0, err
		}
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, 0, err
	}
	file, err := f.root.OpenFile(name, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, 0, err
	}
	offset, err := file.Seek(0, io.SeekEnd)
	if err != nil {
		file.Close()
		return nil, 0, err
	}
	return file, offset, nil
}

// VerifyPartial streams the closed file back from disk before publication.
func (f *AttachmentFiles) VerifyPartial(ctx context.Context) error {
	return f.verify(ctx, f.key+".part")
}

func (f *AttachmentFiles) verify(ctx context.Context, name string) error {
	info, err := f.root.Lstat(name)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 || info.Size() != f.metadata.SizeBytes {
		return api.ErrAttachmentIntegrity
	}
	file, err := f.root.Open(name)
	if err != nil {
		return err
	}
	defer file.Close()
	h := sha256.New()
	buf := make([]byte, 64<<10)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, err := file.Read(buf)
		h.Write(buf[:n])
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
	}
	if hex.EncodeToString(h.Sum(nil)) != f.metadata.SHA256 {
		return api.ErrAttachmentIntegrity
	}
	return nil
}

// Publish atomically installs the verified file while the owner is still current.
func (f *AttachmentFiles) Publish() error {
	return f.root.Rename(f.key+".part", f.key)
}
