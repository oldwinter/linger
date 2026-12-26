package uiruntime

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"sync"
)

// HumanTakeoverPrefs holds the user's local-only auto-pause configuration.
type HumanTakeoverPrefs struct {
	Enabled            bool `json:"enabled"`
	ResumeDelaySeconds int  `json:"resume_delay_seconds"`
}

// DefaultHumanTakeoverPrefs returns the default configuration (auto-pause ON,
// 3-second hands-off auto-resume).
func DefaultHumanTakeoverPrefs() HumanTakeoverPrefs {
	return HumanTakeoverPrefs{
		Enabled:            true,
		ResumeDelaySeconds: DefaultHumanTakeoverResumeDelaySec,
	}
}

// IsValidResumeDelaySeconds reports whether seconds is one of the allowed
// presets (0 = manual only, 2, 3, 5, 10).
func IsValidResumeDelaySeconds(seconds int) bool {
	return slices.Contains(AllowedResumeDelaySeconds, seconds)
}

// NormalizeHumanTakeoverPrefs clamps invalid delay values back to the default.
func NormalizeHumanTakeoverPrefs(p HumanTakeoverPrefs) HumanTakeoverPrefs {
	if !IsValidResumeDelaySeconds(p.ResumeDelaySeconds) {
		p.ResumeDelaySeconds = DefaultHumanTakeoverResumeDelaySec
	}
	return p
}

// HumanTakeoverPrefsPatch describes a partial update to HumanTakeoverPrefs.
type HumanTakeoverPrefsPatch struct {
	Enabled            *bool `json:"enabled,omitempty"`
	ResumeDelaySeconds *int  `json:"resume_delay_seconds,omitempty"`
}

// HumanTakeoverPrefsStore persists HumanTakeoverPrefs atomically on local disk
// with 0600 permissions and zero network calls.
type HumanTakeoverPrefsStore struct {
	path string
	mu   sync.Mutex
}

// NewHumanTakeoverPrefsStore creates a local JSON preference store at path.
func NewHumanTakeoverPrefsStore(path string) *HumanTakeoverPrefsStore {
	return &HumanTakeoverPrefsStore{path: path}
}

// Load reads persisted preferences from disk, returning defaults when the file
// is missing or corrupted.
func (s *HumanTakeoverPrefsStore) Load() HumanTakeoverPrefs {
	if s == nil || s.path == "" {
		return DefaultHumanTakeoverPrefs()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, err := os.ReadFile(s.path)
	if err != nil {
		return DefaultHumanTakeoverPrefs()
	}
	var disk struct {
		Version            int   `json:"version"`
		Enabled            *bool `json:"enabled"`
		ResumeDelaySeconds *int  `json:"resume_delay_seconds"`
	}
	if json.Unmarshal(raw, &disk) != nil {
		return DefaultHumanTakeoverPrefs()
	}
	prefs := DefaultHumanTakeoverPrefs()
	if disk.Enabled != nil {
		prefs.Enabled = *disk.Enabled
	}
	if disk.ResumeDelaySeconds != nil {
		prefs.ResumeDelaySeconds = *disk.ResumeDelaySeconds
	}
	return NormalizeHumanTakeoverPrefs(prefs)
}

// Save writes preferences atomically to disk with 0600 permissions.
func (s *HumanTakeoverPrefsStore) Save(prefs HumanTakeoverPrefs) error {
	if s == nil || s.path == "" {
		return nil
	}
	prefs = NormalizeHumanTakeoverPrefs(prefs)
	payload, err := json.MarshalIndent(map[string]any{
		"version":              1,
		"enabled":              prefs.Enabled,
		"resume_delay_seconds": prefs.ResumeDelaySeconds,
	}, "", "  ")
	if err != nil {
		return err
	}
	payload = append(payload, '\n')

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(s.path), "cua-takeover-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(payload); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, s.path); err != nil {
		return err
	}
	cleanup = false
	return nil
}
