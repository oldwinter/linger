package transcript

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	defaultMaxImageBytes      int64 = 8 << 20  // 8 MiB per image
	defaultMaxImageStoreBytes int64 = 64 << 20 // 64 MiB total store budget
)

// ValidImageNamePattern strictly enforces sha256[:32] + allowlisted image ext.
var ValidImageNamePattern = regexp.MustCompile(`^[0-9a-f]{32}\.(png|jpg|jpeg|webp|gif)$`)

// ErrInvalidImageName indicates an image filename failed strict allowlist validation.
var ErrInvalidImageName = errors.New("invalid image name")

// ErrImageTooLarge indicates an image exceeds the per-image byte cap.
var ErrImageTooLarge = errors.New("image exceeds maximum size")

// ErrUnsupportedImageMIME indicates a non-allowlisted image MIME type.
var ErrUnsupportedImageMIME = errors.New("unsupported image mime type")

// ImageStoreOptions tunes ImageStore limits and storage root.
type ImageStoreOptions struct {
	RootDir       string
	MaxImageBytes int64
	MaxTotalBytes int64
	Now           func() time.Time
}

type imageIndexEntry struct {
	name       string
	size       int64
	lastAccess time.Time
}

// ImageStore stores extracted transcript images atomically (0600) keyed by
// sha256[:32] + allowlisted extension with bounded LRU eviction (never
// cliff-clearing the directory).
type ImageStore struct {
	mu            sync.Mutex
	rootDir       string
	maxImageBytes int64
	maxTotalBytes int64
	now           func() time.Time
	indexLoaded   bool
	totalBytes    int64
	entries       map[string]*imageIndexEntry
}

// NewImageStore constructs a content-addressed ImageStore beneath opts.RootDir.
func NewImageStore(opts ImageStoreOptions) *ImageStore {
	maxImg := opts.MaxImageBytes
	if maxImg <= 0 {
		maxImg = defaultMaxImageBytes
	}
	maxTotal := opts.MaxTotalBytes
	if maxTotal <= 0 {
		maxTotal = defaultMaxImageStoreBytes
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &ImageStore{
		rootDir:       filepath.Clean(opts.RootDir),
		maxImageBytes: maxImg,
		maxTotalBytes: maxTotal,
		now:           nowFn,
		entries:       make(map[string]*imageIndexEntry),
	}
}

// RootDir returns the backing images directory path.
func (s *ImageStore) RootDir() string {
	if s == nil {
		return ""
	}
	return s.rootDir
}

// IsValidImageName validates that name strictly matches sha256[:32] + allowlisted ext.
func IsValidImageName(name string) bool {
	return ValidImageNamePattern.MatchString(name)
}

// MIMEForImageName returns the exact Content-Type for a validated image filename.
func MIMEForImageName(name string) (string, bool) {
	if !IsValidImageName(name) {
		return "", false
	}
	ext := strings.ToLower(filepath.Ext(name))
	switch ext {
	case ".png":
		return "image/png", true
	case ".jpg", ".jpeg":
		return "image/jpeg", true
	case ".webp":
		return "image/webp", true
	case ".gif":
		return "image/gif", true
	default:
		return "", false
	}
}

func allowlistedExtAndMIME(rawMIME string, data []byte) (ext string, mime string, ok bool) {
	normalized := strings.ToLower(strings.TrimSpace(strings.Split(rawMIME, ";")[0]))
	if normalized == "" && len(data) > 0 {
		normalized = strings.ToLower(strings.TrimSpace(strings.Split(http.DetectContentType(data), ";")[0]))
	}
	switch normalized {
	case "image/png":
		return ".png", "image/png", true
	case "image/jpeg", "image/jpg":
		return ".jpg", "image/jpeg", true
	case "image/webp":
		return ".webp", "image/webp", true
	case "image/gif":
		return ".gif", "image/gif", true
	default:
		return "", "", false
	}
}

// Put atomically stores data in the content-addressed ImageStore and returns
// its ImageRef (URL populated when urlBase is non-empty).
func (s *ImageStore) Put(data []byte, rawMIME string, urlBase string) (ImageRef, error) {
	if s == nil || s.rootDir == "" {
		return ImageRef{}, errors.New("image store is not configured")
	}
	if len(data) == 0 {
		return ImageRef{}, errors.New("image payload is empty")
	}
	if int64(len(data)) > s.maxImageBytes {
		return ImageRef{}, ErrImageTooLarge
	}
	ext, mime, ok := allowlistedExtAndMIME(rawMIME, data)
	if !ok {
		return ImageRef{}, ErrUnsupportedImageMIME
	}

	sum := sha256.Sum256(data)
	name := hex.EncodeToString(sum[:])[:32] + ext
	targetPath := filepath.Join(s.rootDir, name)

	s.mu.Lock()
	defer s.mu.Unlock()

	if err := os.MkdirAll(s.rootDir, 0700); err != nil {
		return ImageRef{}, err
	}
	s.ensureIndexLoadedLocked()

	now := s.now()
	if existing, exists := s.entries[name]; exists {
		existing.lastAccess = now
		return makeImageRef(name, mime, urlBase), nil
	}

	if err := WriteFileAtomic(targetPath, data); err != nil {
		return ImageRef{}, err
	}
	size := int64(len(data))
	s.entries[name] = &imageIndexEntry{
		name:       name,
		size:       size,
		lastAccess: now,
	}
	s.totalBytes += size
	s.evictLRULocked(name)

	return makeImageRef(name, mime, urlBase), nil
}

// Read validates name strictly, opens it via rooted O_NOFOLLOW regular-file
// verification, and returns its bytes and exact Content-Type.
func (s *ImageStore) Read(name string) ([]byte, string, error) {
	if s == nil || s.rootDir == "" {
		return nil, "", os.ErrNotExist
	}
	if !IsValidImageName(name) {
		return nil, "", ErrInvalidImageName
	}
	mime, ok := MIMEForImageName(name)
	if !ok {
		return nil, "", ErrInvalidImageName
	}
	data, _, err := ReadRegularBounded(s.rootDir, name, s.maxImageBytes)
	if err != nil {
		return nil, "", err
	}
	s.mu.Lock()
	if entry, exists := s.entries[name]; exists {
		entry.lastAccess = s.now()
	}
	s.mu.Unlock()
	return data, mime, nil
}

func (s *ImageStore) ensureIndexLoadedLocked() {
	if s.indexLoaded {
		return
	}
	s.indexLoaded = true
	dirEntries, err := os.ReadDir(s.rootDir)
	if err != nil {
		return
	}
	for _, de := range dirEntries {
		name := de.Name()
		if !IsValidImageName(name) {
			continue
		}
		info, err := os.Lstat(filepath.Join(s.rootDir, name))
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		s.entries[name] = &imageIndexEntry{
			name:       name,
			size:       info.Size(),
			lastAccess: info.ModTime(),
		}
		s.totalBytes += info.Size()
	}
}

// evictLRULocked removes the oldest entries one by one until totalBytes fits
// within maxTotalBytes, never evicting pinnedName and never cliff-clearing.
func (s *ImageStore) evictLRULocked(pinnedName string) {
	if s.totalBytes <= s.maxTotalBytes {
		return
	}
	candidates := make([]*imageIndexEntry, 0, len(s.entries))
	for name, entry := range s.entries {
		if name == pinnedName {
			continue
		}
		candidates = append(candidates, entry)
	}
	sort.Slice(candidates, func(i, j int) bool {
		if !candidates[i].lastAccess.Equal(candidates[j].lastAccess) {
			return candidates[i].lastAccess.Before(candidates[j].lastAccess)
		}
		return candidates[i].name < candidates[j].name
	})
	for _, victim := range candidates {
		if s.totalBytes <= s.maxTotalBytes {
			break
		}
		_ = os.Remove(filepath.Join(s.rootDir, victim.name))
		delete(s.entries, victim.name)
		s.totalBytes -= victim.size
		if s.totalBytes < 0 {
			s.totalBytes = 0
		}
	}
}

func makeImageRef(name, mime, urlBase string) ImageRef {
	url := name
	if trimmed := strings.TrimRight(strings.TrimSpace(urlBase), "/"); trimmed != "" {
		url = trimmed + "/" + name
	}
	return ImageRef{
		Name: name,
		URL:  url,
		MIME: mime,
	}
}
