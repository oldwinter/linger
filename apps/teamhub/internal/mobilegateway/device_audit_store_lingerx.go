package mobilegateway

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// DeviceAuditStore persists strictly allowlisted paired-device behavioral audit
// entries in an atomic 0o600 JSONL sidecar with hard 30-day, 500-entry, and
// 256 KiB retention ceilings.
type DeviceAuditStore struct {
	mu          sync.Mutex
	path        string
	now         func() time.Time
	loaded      bool
	entries     []DeviceAuditEntry // chronological oldest -> newest
	deviceNames map[string]string  // bounded sanitized device_id -> device_name cache
}

// NewDeviceAuditStore builds a behavioral audit store backed by path (or purely
// in memory when path is empty).
func NewDeviceAuditStore(path string, now func() time.Time) *DeviceAuditStore {
	if now == nil {
		now = time.Now
	}
	return &DeviceAuditStore{
		path:        strings.TrimSpace(path),
		now:         now,
		entries:     []DeviceAuditEntry{},
		deviceNames: make(map[string]string),
	}
}

func (s *DeviceAuditStore) currentTime() time.Time {
	if s.now != nil {
		return s.now().UTC()
	}
	return time.Now().UTC()
}

// SetClock overrides the store clock for deterministic 30-day pruning tests.
func (s *DeviceAuditStore) SetClock(fn func() time.Time) {
	s.mu.Lock()
	if fn == nil {
		s.now = time.Now
	} else {
		s.now = fn
	}
	s.mu.Unlock()
}

func pruneAuditEntries(entries []DeviceAuditEntry, now time.Time) []DeviceAuditEntry {
	if len(entries) == 0 {
		return []DeviceAuditEntry{}
	}
	cutoff := now.UTC().Add(-DeviceAuditRetentionDays * 24 * time.Hour)
	kept := make([]DeviceAuditEntry, 0, min(len(entries), DeviceAuditMaxEntries))
	for _, entry := range entries {
		ts, ok := parseAuditLineTime(entry.OccurredAt)
		if !ok || ts.Before(cutoff) {
			continue
		}
		kept = append(kept, entry)
	}
	if len(kept) > DeviceAuditMaxEntries {
		kept = kept[len(kept)-DeviceAuditMaxEntries:]
	}
	out := make([]DeviceAuditEntry, len(kept))
	copy(out, kept)
	return out
}

func readDeviceAuditFile(path string, now time.Time) ([]DeviceAuditEntry, error) {
	if path == "" {
		return []DeviceAuditEntry{}, nil
	}
	file, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []DeviceAuditEntry{}, nil
		}
		return nil, err
	}
	defer file.Close()

	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	var tailed bool
	if info.Size() > DeviceAuditMaxFileBytes {
		if pos, seekErr := file.Seek(-(DeviceAuditMaxFileBytes + 1), io.SeekEnd); seekErr == nil && pos >= 0 {
			tailed = true
		} else if _, resetErr := file.Seek(0, io.SeekStart); resetErr != nil {
			return nil, resetErr
		}
	}

	readLimit := int64(DeviceAuditMaxFileBytes)
	if tailed {
		readLimit = DeviceAuditMaxFileBytes + 1
	}
	raw, err := io.ReadAll(io.LimitReader(file, readLimit))
	if err != nil {
		return nil, err
	}
	var data []byte
	if !tailed {
		data = raw
	} else if len(raw) > 0 {
		startsAtLineBoundary := raw[0] == '\n'
		data = raw[1:]
		if !startsAtLineBoundary {
			// Seeking into an over-cap JSONL file may start mid-line; discard the
			// leading partial line so only complete newest tail records are parsed.
			if idx := bytes.IndexByte(data, '\n'); idx >= 0 {
				data = data[idx+1:]
			} else {
				data = nil
			}
		}
	}
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 0, 4096), DeviceAuditMaxFileBytes+1)
	parsed := make([]DeviceAuditEntry, 0, 32)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		// Malformed or privacy-violating lines are skipped cleanly on read
		// without modifying or corrupting disk state.
		entry, decodeErr := DecodeDeviceAuditEntry(bytes.NewReader(line), now)
		if decodeErr != nil {
			continue
		}
		parsed = append(parsed, entry)
	}
	return pruneAuditEntries(parsed, now), nil
}

func encodeBoundedJSONL(entries []DeviceAuditEntry) ([]byte, []DeviceAuditEntry, error) {
	encodedLines := make([][]byte, 0, len(entries))
	totalBytes := 0
	for _, entry := range entries {
		raw, err := json.Marshal(entry)
		if err != nil {
			return nil, nil, err
		}
		raw = append(raw, '\n')
		encodedLines = append(encodedLines, raw)
		totalBytes += len(raw)
	}
	startIdx := 0
	for totalBytes > DeviceAuditMaxFileBytes && startIdx < len(encodedLines) {
		totalBytes -= len(encodedLines[startIdx])
		startIdx++
	}
	var buf bytes.Buffer
	buf.Grow(totalBytes)
	for _, line := range encodedLines[startIdx:] {
		buf.Write(line)
	}
	kept := make([]DeviceAuditEntry, len(entries)-startIdx)
	copy(kept, entries[startIdx:])
	return buf.Bytes(), kept, nil
}

func writeDeviceAuditFileAtomic(path string, payload []byte) error {
	if path == "" {
		return nil
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, ".device-audit-*")
	if err != nil {
		return err
	}
	tempPath := file.Name()
	defer os.Remove(tempPath)
	if err = file.Chmod(0o600); err != nil {
		_ = file.Close()
		return err
	}
	if _, err = file.Write(payload); err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err != nil {
		return err
	} else if closeErr != nil {
		return closeErr
	}
	return os.Rename(tempPath, path)
}

// AppendStrict validates entry strictly (rejecting privacy violations or invalid
// fields without writing anything), enforces the 30-day / 500-entry / 256 KiB
// ceilings, and persists atomically with 0o600 permissions.
func (s *DeviceAuditStore) AppendStrict(entry DeviceAuditEntry) (DeviceAuditEntry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.currentTime()
	validated, err := ValidateDeviceAuditEntry(entry, now)
	if err != nil {
		return DeviceAuditEntry{}, err
	}
	if !s.loaded {
		if s.path != "" {
			loaded, readErr := readDeviceAuditFile(s.path, now)
			if readErr == nil {
				s.entries = loaded
			}
		}
		s.loaded = true
	}
	candidate := append(pruneAuditEntries(s.entries, now), validated)
	candidate = pruneAuditEntries(candidate, now)
	payload, bounded, err := encodeBoundedJSONL(candidate)
	if err != nil {
		return DeviceAuditEntry{}, err
	}
	if err := writeDeviceAuditFileAtomic(s.path, payload); err != nil {
		return DeviceAuditEntry{}, err
	}
	s.entries = bounded
	return validated, nil
}

// RecordSafe blanks any unsafe display label rather than storing sensitive text
// or dropping critical security audit events, then persists via AppendStrict.
func (s *DeviceAuditStore) RecordSafe(entry DeviceAuditEntry) (DeviceAuditEntry, error) {
	if entry.DeviceName != "" {
		entry.DeviceName = SanitizeAuditLabel(entry.DeviceName, "")
	}
	if entry.RelayLabel != "" {
		entry.RelayLabel = SanitizeAuditLabel(entry.RelayLabel, "")
	}
	if entry.DeviceID != "" && entry.DeviceName != "" {
		s.RememberDeviceName(entry.DeviceID, entry.DeviceName)
	}
	return s.AppendStrict(entry)
}

// RememberDeviceName caches one strictly sanitized device name for low-overhead
// connect/disconnect behavioral audit enrichment without extra DB lookups.
func (s *DeviceAuditStore) RememberDeviceName(deviceID, rawName string) {
	if s == nil || deviceID == "" {
		return
	}
	safe := SanitizeAuditLabel(rawName, "")
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.deviceNames == nil {
		s.deviceNames = make(map[string]string)
	}
	if safe == "" {
		delete(s.deviceNames, deviceID)
		return
	}
	if _, exists := s.deviceNames[deviceID]; !exists && len(s.deviceNames) >= deviceAuditMaxCachedNames {
		clear(s.deviceNames)
	}
	s.deviceNames[deviceID] = safe
}

// CachedDeviceName returns the last sanitized display label known for deviceID.
func (s *DeviceAuditStore) CachedDeviceName(deviceID string) string {
	if s == nil || deviceID == "" {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.deviceNames[deviceID]
}

// Entries returns a newest-first detached slice of retained behavioral audit
// entries within the 30-day window and 500-entry ceiling. Reading never mutates
// or corrupts the on-disk file.
func (s *DeviceAuditStore) Entries() []DeviceAuditEntry {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.currentTime()
	var current []DeviceAuditEntry
	if s.path != "" {
		if loaded, err := readDeviceAuditFile(s.path, now); err == nil {
			current = loaded
		} else {
			current = pruneAuditEntries(s.entries, now)
		}
	} else {
		current = pruneAuditEntries(s.entries, now)
	}
	out := make([]DeviceAuditEntry, len(current))
	copy(out, current)
	slices.Reverse(out)
	return out
}

func newDeviceAuditStoreForChainPath(chainPath string) *DeviceAuditStore {
	trimmed := strings.TrimSpace(chainPath)
	if trimmed == "" {
		return NewDeviceAuditStore("", nil)
	}
	return NewDeviceAuditStore(filepath.Join(filepath.Dir(trimmed), "mobile-device-audit-lingerx.jsonl"), nil)
}
