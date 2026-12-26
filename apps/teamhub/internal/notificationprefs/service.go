package notificationprefs

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode/utf8"
)

const maxPreferenceFileBytes = 16 * 1024

// Sentinel errors returned by Service operations.
var (
	ErrInvalid     = errors.New("invalid notification preferences request")
	ErrUnavailable = errors.New("notification preferences service unavailable")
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
}

type storedPreferencesFile struct {
	Version     int         `json:"version"`
	Preferences Preferences `json:"preferences"`
}

// Service persists per-Account notification preferences atomically on disk
// with an in-memory write-through cache for fast dispatch-layer reads.
type Service struct {
	storageRoot string
	logger      *slog.Logger

	mu     sync.RWMutex
	memory map[string]Preferences
}

// New constructs a notification preferences Service. When StorageRoot is empty,
// preferences remain in memory (intended for unit tests).
func New(cfg Config) *Service {
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		storageRoot: strings.TrimSpace(cfg.StorageRoot),
		logger:      logger,
		memory:      make(map[string]Preferences),
	}
}

// Get reads the persisted preferences for accountID, returning
// DefaultPreferences when none have been saved yet.
func (s *Service) Get(accountID string) (Preferences, error) {
	if s == nil {
		return DefaultPreferences(), ErrUnavailable
	}
	accountID = strings.TrimSpace(accountID)
	if !validAccountID(accountID) {
		return DefaultPreferences(), ErrInvalid
	}
	s.mu.RLock()
	cached, ok := s.memory[accountID]
	s.mu.RUnlock()
	if ok {
		return cached, nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if cached, ok := s.memory[accountID]; ok {
		return cached, nil
	}
	prefs, err := s.loadLocked(accountID)
	if err != nil {
		return DefaultPreferences(), err
	}
	s.memory[accountID] = prefs
	return prefs, nil
}

// Update atomically persists prefs for accountID so restarts and all
// notification dispatch channels observe the new value immediately.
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
	if err := s.saveLocked(accountID, prefs); err != nil {
		return DefaultPreferences(), err
	}
	s.memory[accountID] = prefs
	return prefs, nil
}

// SubsessionCompletionNotificationsEnabled returns whether accountID opted in
// to notifications for agent-spawned background sub-session completions and
// failures. Defaults to false when unset or unavailable.
func (s *Service) SubsessionCompletionNotificationsEnabled(accountID string) bool {
	if s == nil || strings.TrimSpace(accountID) == "" {
		return false
	}
	prefs, err := s.Get(accountID)
	if err != nil {
		if s.logger != nil {
			s.logger.Warn("notification_prefs.read_failed", "error", err)
		}
		return false
	}
	return prefs.SubsessionCompletionNotifications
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

func (s *Service) loadLocked(accountID string) (Preferences, error) {
	if s.storageRoot == "" {
		if prefs, ok := s.memory[accountID]; ok {
			return prefs, nil
		}
		return DefaultPreferences(), nil
	}
	rootInfo, err := os.Lstat(s.storageRoot)
	if errors.Is(err, os.ErrNotExist) {
		return DefaultPreferences(), nil
	}
	if err != nil {
		return DefaultPreferences(), err
	}
	if rootInfo.Mode()&os.ModeSymlink != 0 || !rootInfo.IsDir() {
		return DefaultPreferences(), ErrInvalid
	}
	root, err := os.OpenRoot(s.storageRoot)
	if err != nil {
		return DefaultPreferences(), err
	}
	defer root.Close()

	fileName := accountFilename(accountID)
	stat, err := root.Lstat(fileName)
	if errors.Is(err, os.ErrNotExist) {
		return DefaultPreferences(), nil
	}
	if err != nil {
		return DefaultPreferences(), err
	}
	if stat.Mode()&os.ModeSymlink != 0 || !stat.Mode().IsRegular() {
		return DefaultPreferences(), ErrInvalid
	}
	f, err := root.Open(fileName)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return DefaultPreferences(), nil
		}
		return DefaultPreferences(), err
	}
	raw, readErr := io.ReadAll(io.LimitReader(f, maxPreferenceFileBytes+1))
	_ = f.Close()
	if readErr != nil {
		return DefaultPreferences(), readErr
	}
	if len(raw) > maxPreferenceFileBytes {
		return DefaultPreferences(), ErrInvalid
	}
	var payload storedPreferencesFile
	if err := json.Unmarshal(raw, &payload); err != nil {
		// Recover cleanly from a corrupt local file with safe defaults.
		s.logger.Warn("notification_prefs.file_corrupt", "error", err)
		return DefaultPreferences(), nil
	}
	return payload.Preferences, nil
}

func (s *Service) saveLocked(accountID string, prefs Preferences) error {
	if s.storageRoot == "" {
		return nil
	}
	if err := os.MkdirAll(s.storageRoot, 0o700); err != nil {
		return err
	}
	rootInfo, err := os.Lstat(s.storageRoot)
	if err != nil {
		return err
	}
	if rootInfo.Mode()&os.ModeSymlink != 0 || !rootInfo.IsDir() {
		return ErrInvalid
	}
	root, err := os.OpenRoot(s.storageRoot)
	if err != nil {
		return err
	}
	defer root.Close()

	fileName := accountFilename(accountID)
	if targetStat, statErr := root.Lstat(fileName); statErr == nil {
		if targetStat.Mode()&os.ModeSymlink != 0 || !targetStat.Mode().IsRegular() {
			return ErrInvalid
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return statErr
	}

	encoded, err := json.MarshalIndent(storedPreferencesFile{
		Version:     1,
		Preferences: prefs,
	}, "", "  ")
	if err != nil {
		return err
	}
	cleanRoot := filepath.Clean(s.storageRoot)
	tmpFile, err := os.CreateTemp(cleanRoot, ".prefs-*.tmp")
	if err != nil {
		return err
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
		return err
	}
	if err := tmpFile.Chmod(0o600); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		return err
	}
	target := filepath.Join(cleanRoot, fileName)
	if err := os.Rename(tmpPath, target); err != nil {
		return err
	}
	cleanup = false
	return nil
}
