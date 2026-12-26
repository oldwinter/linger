package notificationprefs

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	maxPreferenceFileBytes = 16 * 1024
	defaultCacheTTL        = 5 * time.Second
)

// Sentinel errors returned by Service operations.
var (
	ErrInvalid     = errors.New("invalid notification preferences request")
	ErrUnavailable = errors.New("notification preferences service unavailable")
	ErrCorrupt     = errors.New("corrupt notification preferences file")
)

// Preferences holds persisted per-Account notification preferences.
type Preferences struct {
	SubsessionCompletionNotifications bool `json:"subsession_completion_notifications"`
}

// DefaultPreferences returns the safe default preferences where background
// agent-spawned sub-session completions remain quiet.
func DefaultPreferences() Preferences {
	return Preferences{
		SubsessionCompletionNotifications: false,
	}
}

// Config configures the per-Account notification preference store.
type Config struct {
	StorageRoot string
	Logger      *slog.Logger
	CacheTTL    time.Duration
	Now         func() time.Time
}

type storedPreferencesFile struct {
	Version     int         `json:"version"`
	Preferences Preferences `json:"preferences"`
}

type fileStamp struct {
	exists  bool
	modTime time.Time
	size    int64
}

type cachedPreferences struct {
	prefs    Preferences
	stamp    fileStamp
	loadedAt time.Time
}

// Service persists per-Account notification preferences atomically on disk
// with a stat/TTL-validated in-memory write-through cache for fast dispatch
// reads. Read failures never poison the cache and fail open for notification
// dispatch so alerts are never silently dropped on storage faults.
type Service struct {
	storageRoot string
	logger      *slog.Logger
	cacheTTL    time.Duration
	now         func() time.Time

	mu     sync.Mutex
	memory map[string]cachedPreferences
}

// New constructs a notification preferences Service. When StorageRoot is empty,
// preferences remain in memory (intended for unit tests).
func New(cfg Config) *Service {
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	cacheTTL := cfg.CacheTTL
	if cacheTTL <= 0 {
		cacheTTL = defaultCacheTTL
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Service{
		storageRoot: strings.TrimSpace(cfg.StorageRoot),
		logger:      logger,
		cacheTTL:    cacheTTL,
		now:         nowFn,
		memory:      make(map[string]cachedPreferences),
	}
}

// Get reads the persisted preferences for accountID, returning
// DefaultPreferences when no preference file exists yet. Any storage IO,
// permission, symlink, or JSON parse error is returned without caching the
// failed state.
func (s *Service) Get(accountID string) (Preferences, error) {
	if s == nil {
		return DefaultPreferences(), ErrUnavailable
	}
	accountID = strings.TrimSpace(accountID)
	if !validAccountID(accountID) {
		return DefaultPreferences(), ErrInvalid
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if s.storageRoot == "" {
		if cached, ok := s.memory[accountID]; ok {
			return cached.prefs, nil
		}
		return DefaultPreferences(), nil
	}

	now := s.now()
	stamp, err := s.statAccountFileLocked(accountID)
	if err != nil {
		delete(s.memory, accountID)
		return DefaultPreferences(), err
	}
	if cached, ok := s.memory[accountID]; ok &&
		cached.stamp.matches(stamp) &&
		now.Sub(cached.loadedAt) < s.cacheTTL {
		return cached.prefs, nil
	}
	if !stamp.exists {
		defaults := DefaultPreferences()
		s.memory[accountID] = cachedPreferences{
			prefs:    defaults,
			stamp:    stamp,
			loadedAt: now,
		}
		return defaults, nil
	}

	prefs, loadedStamp, err := s.loadExistingLocked(accountID)
	if err != nil {
		delete(s.memory, accountID)
		return DefaultPreferences(), err
	}
	s.memory[accountID] = cachedPreferences{
		prefs:    prefs,
		stamp:    loadedStamp,
		loadedAt: now,
	}
	return prefs, nil
}

// Update atomically persists prefs for accountID so restarts, concurrent
// readers, and external instances observe the updated value immediately.
func (s *Service) Update(accountID string, prefs Preferences) (Preferences, error) {
	if s == nil {
		return DefaultPreferences(), ErrUnavailable
	}
	accountID = strings.TrimSpace(accountID)
	if !validAccountID(accountID) {
		return DefaultPreferences(), ErrInvalid
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.now()
	if s.storageRoot == "" {
		s.memory[accountID] = cachedPreferences{
			prefs:    prefs,
			stamp:    fileStamp{exists: true},
			loadedAt: now,
		}
		return prefs, nil
	}
	stamp, err := s.saveLocked(accountID, prefs)
	if err != nil {
		delete(s.memory, accountID)
		return DefaultPreferences(), err
	}
	s.memory[accountID] = cachedPreferences{
		prefs:    prefs,
		stamp:    stamp,
		loadedAt: now,
	}
	return prefs, nil
}

// SubsessionCompletionNotificationsEnabled returns whether accountID opted in
// to notifications for agent-spawned background sub-session completions and
// failures. A missing preference file cleanly defaults to false (quiet), while
// a nil service, storage IO, corruption, or validation errors fail open
// (return true) so alerts are never silently swallowed during a fault or when
// preferences are unavailable.
func (s *Service) SubsessionCompletionNotificationsEnabled(accountID string) bool {
	if s == nil {
		return true
	}
	if strings.TrimSpace(accountID) == "" {
		if s.logger != nil {
			s.logger.Warn("notification_prefs.read_failed_fail_open", "error", ErrInvalid)
		}
		return true
	}
	prefs, err := s.Get(accountID)
	if err != nil {
		if s.logger != nil {
			s.logger.Warn("notification_prefs.read_failed_fail_open", "error", err)
		}
		return true
	}
	return prefs.SubsessionCompletionNotifications
}

func (f fileStamp) matches(other fileStamp) bool {
	if f.exists != other.exists {
		return false
	}
	if !f.exists {
		return true
	}
	return f.size == other.size && f.modTime.Equal(other.modTime)
}

func validAccountID(accountID string) bool {
	return accountID != "" &&
		len(accountID) <= 256 &&
		utf8.ValidString(accountID) &&
		!strings.ContainsRune(accountID, '\x00')
}

func accountFilename(accountID string) string {
	sum := sha256.Sum256([]byte(accountID))
	return hex.EncodeToString(sum[:]) + ".json"
}

func (s *Service) statAccountFileLocked(accountID string) (fileStamp, error) {
	rootInfo, err := os.Lstat(s.storageRoot)
	if errors.Is(err, os.ErrNotExist) {
		return fileStamp{exists: false}, nil
	}
	if err != nil {
		return fileStamp{}, err
	}
	if rootInfo.Mode()&os.ModeSymlink != 0 || !rootInfo.IsDir() {
		return fileStamp{}, ErrInvalid
	}
	root, err := os.OpenRoot(s.storageRoot)
	if err != nil {
		return fileStamp{}, err
	}
	defer root.Close()

	fileName := accountFilename(accountID)
	stat, err := root.Lstat(fileName)
	if errors.Is(err, os.ErrNotExist) {
		return fileStamp{exists: false}, nil
	}
	if err != nil {
		return fileStamp{}, err
	}
	if stat.Mode()&os.ModeSymlink != 0 || !stat.Mode().IsRegular() {
		return fileStamp{}, ErrInvalid
	}
	return fileStamp{
		exists:  true,
		modTime: stat.ModTime(),
		size:    stat.Size(),
	}, nil
}

func (s *Service) loadExistingLocked(accountID string) (Preferences, fileStamp, error) {
	rootInfo, err := os.Lstat(s.storageRoot)
	if errors.Is(err, os.ErrNotExist) {
		return DefaultPreferences(), fileStamp{exists: false}, nil
	}
	if err != nil {
		return DefaultPreferences(), fileStamp{}, err
	}
	if rootInfo.Mode()&os.ModeSymlink != 0 || !rootInfo.IsDir() {
		return DefaultPreferences(), fileStamp{}, ErrInvalid
	}
	root, err := os.OpenRoot(s.storageRoot)
	if err != nil {
		return DefaultPreferences(), fileStamp{}, err
	}
	defer root.Close()

	fileName := accountFilename(accountID)
	stat, err := root.Lstat(fileName)
	if errors.Is(err, os.ErrNotExist) {
		return DefaultPreferences(), fileStamp{exists: false}, nil
	}
	if err != nil {
		return DefaultPreferences(), fileStamp{}, err
	}
	if stat.Mode()&os.ModeSymlink != 0 || !stat.Mode().IsRegular() {
		return DefaultPreferences(), fileStamp{}, ErrInvalid
	}
	f, err := root.Open(fileName)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return DefaultPreferences(), fileStamp{exists: false}, nil
		}
		return DefaultPreferences(), fileStamp{}, err
	}
	raw, readErr := io.ReadAll(io.LimitReader(f, maxPreferenceFileBytes+1))
	_ = f.Close()
	if readErr != nil {
		return DefaultPreferences(), fileStamp{}, readErr
	}
	if len(raw) > maxPreferenceFileBytes {
		return DefaultPreferences(), fileStamp{}, ErrInvalid
	}
	var payload storedPreferencesFile
	if err := json.Unmarshal(raw, &payload); err != nil {
		s.logger.Warn("notification_prefs.file_corrupt", "error", err)
		return DefaultPreferences(), fileStamp{}, fmt.Errorf("%w: %w", ErrCorrupt, err)
	}
	return payload.Preferences, fileStamp{
		exists:  true,
		modTime: stat.ModTime(),
		size:    stat.Size(),
	}, nil
}

func (s *Service) saveLocked(accountID string, prefs Preferences) (fileStamp, error) {
	if err := os.MkdirAll(s.storageRoot, 0o700); err != nil {
		return fileStamp{}, err
	}
	rootInfo, err := os.Lstat(s.storageRoot)
	if err != nil {
		return fileStamp{}, err
	}
	if rootInfo.Mode()&os.ModeSymlink != 0 || !rootInfo.IsDir() {
		return fileStamp{}, ErrInvalid
	}
	root, err := os.OpenRoot(s.storageRoot)
	if err != nil {
		return fileStamp{}, err
	}
	defer root.Close()

	fileName := accountFilename(accountID)
	if targetStat, statErr := root.Lstat(fileName); statErr == nil {
		if targetStat.Mode()&os.ModeSymlink != 0 || !targetStat.Mode().IsRegular() {
			return fileStamp{}, ErrInvalid
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return fileStamp{}, statErr
	}

	encoded, err := json.MarshalIndent(storedPreferencesFile{
		Version:     1,
		Preferences: prefs,
	}, "", "  ")
	if err != nil {
		return fileStamp{}, err
	}
	cleanRoot := filepath.Clean(s.storageRoot)
	tmpFile, err := os.CreateTemp(cleanRoot, ".prefs-*.tmp")
	if err != nil {
		return fileStamp{}, err
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmpFile.Write(encoded); err != nil {
		_ = tmpFile.Close()
		return fileStamp{}, err
	}
	if err := tmpFile.Chmod(0o600); err != nil {
		_ = tmpFile.Close()
		return fileStamp{}, err
	}
	if err := tmpFile.Close(); err != nil {
		return fileStamp{}, err
	}
	target := filepath.Join(cleanRoot, fileName)
	if err := os.Rename(tmpPath, target); err != nil {
		return fileStamp{}, err
	}
	cleanup = false
	finalStat, statErr := root.Lstat(fileName)
	if statErr != nil {
		return fileStamp{}, statErr
	}
	return fileStamp{
		exists:  true,
		modTime: finalStat.ModTime(),
		size:    finalStat.Size(),
	}, nil
}
