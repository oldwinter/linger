package mobilegateway

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

const (
	// DeviceAuditControlPath serves the host-only paired-device behavioral audit
	// log and 90-day inactivity status view.
	DeviceAuditControlPath = "/v0/local/device-audit"
	// DeviceAuditSweepPath triggers an idempotent on-demand 90-day inactivity
	// revocation sweep from the host computer.
	DeviceAuditSweepPath = "/v0/local/device-audit/sweep"
	// DeviceAuditRelayImpactPath previews paired devices affected by disabling
	// or removing one self-hosted relay entry.
	DeviceAuditRelayImpactPath = "/v0/local/device-audit/relay-impact"

	// DeviceAuditRetentionDays caps how long behavioral audit entries are kept.
	DeviceAuditRetentionDays = 30
	// DeviceAuditMaxEntries caps how many behavioral audit entries are retained.
	DeviceAuditMaxEntries = 500
	// DeviceAuditMaxFileBytes caps the serialized on-disk JSONL sidecar size.
	DeviceAuditMaxFileBytes = 256 * 1024
	// DeviceAuditMaxLabelRunes caps sanitized device and relay display labels.
	DeviceAuditMaxLabelRunes = 32
	// DeviceAuditMaxLabelTokens caps whitespace-separated words in a display label.
	DeviceAuditMaxLabelTokens = 4

	deviceAuditMaxASCIITokenRun = 19
	deviceAuditMaxCJKRun        = 12
	deviceAuditMaxTotalCJK      = 14
	deviceAuditMaxCachedNames   = 256
)

// DeviceAuditEventType is the closed enum of behavioral audit events permitted
// in the zero-privacy paired-device audit log.
type DeviceAuditEventType string

// Closed allowlist of behavioral audit event types.
const (
	DeviceAuditEventPaired             DeviceAuditEventType = "device_paired"
	DeviceAuditEventConnected          DeviceAuditEventType = "device_connected"
	DeviceAuditEventDisconnected       DeviceAuditEventType = "device_disconnected"
	DeviceAuditEventRevokedManual      DeviceAuditEventType = "device_revoked_manual"
	DeviceAuditEventRevokedInactive90d DeviceAuditEventType = "device_revoked_inactive_90d"
	DeviceAuditEventRelaySwitched      DeviceAuditEventType = "relay_switched"
	DeviceAuditEventRelayDisabled      DeviceAuditEventType = "relay_disabled"
	DeviceAuditEventRelayRemoved       DeviceAuditEventType = "relay_removed"
)

// DeviceAuditOutcome is the closed enum of outcomes recorded per behavioral event.
type DeviceAuditOutcome string

// Closed allowlist of behavioral audit outcomes.
const (
	DeviceAuditOutcomeOK      DeviceAuditOutcome = "ok"
	DeviceAuditOutcomeBlocked DeviceAuditOutcome = "blocked"
	DeviceAuditOutcomeWarning DeviceAuditOutcome = "warning"
)

var (
	// ErrDeviceAuditInvalid reports a malformed audit payload, invalid enum, or
	// unknown/forbidden JSON field.
	ErrDeviceAuditInvalid = errors.New("invalid device audit entry")
	// ErrDeviceAuditPrivacyViolation reports an attempt to record sensitive
	// content such as file paths, URLs, credentials, or shell commands.
	ErrDeviceAuditPrivacyViolation = errors.New("device audit entry violates zero-privacy guard")

	auditIDPattern      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)
	secretPrefixPattern = regexp.MustCompile(`(?i)\b(?:sk[-_][a-z0-9_-]{6,}|(?:pk|rk)_(?:live|test)_[a-z0-9_-]{6,}|gh[pousr]_[a-z0-9]{8,}|github_pat_[a-z0-9_]{8,}|xox[baprs]-[a-z0-9-]{8,}|eyj[a-z0-9_-]{6,}|akia[a-z0-9]{12,})`)

	forbiddenLabelCompounds = map[string]struct{}{
		"id_rsa": {}, "id_ed25519": {}, "id_ecdsa": {}, "id_dsa": {},
		"api_key": {}, "access_key": {}, "secret_key": {}, "private_key": {},
		"auth_token": {}, "session_token": {}, "refresh_token": {},
		"ssh_key": {}, "authorized_keys": {},
	}
	forbiddenLabelKeywords = map[string]struct{}{
		"password": {}, "passwd": {}, "secret": {}, "token": {},
		"bearer": {}, "apikey": {}, "ssh": {}, "shadow": {},
		"credential": {}, "credentials": {}, "privatekey": {},
		"authorization": {}, "cookie": {}, "jwt": {}, "oauth": {},
		"ed25519": {},
	}
	forbiddenLabelLeadCommands = map[string]struct{}{
		"curl": {}, "wget": {}, "bash": {}, "sh": {},
		"zsh": {}, "powershell": {}, "sudo": {}, "rm": {},
	}
)

// DeviceAuditEntry is one strictly allowlisted behavioral audit record.
// Free-form conversation messages, prompts, shell commands, paths, URLs,
// tokens, or payloads do not exist on this schema by construction.
type DeviceAuditEntry struct {
	ID           string               `json:"id"`
	OccurredAt   string               `json:"occurred_at"`
	DeviceID     string               `json:"device_id,omitempty"`
	DeviceName   string               `json:"device_name,omitempty"`
	EventType    DeviceAuditEventType `json:"event_type"`
	Outcome      DeviceAuditOutcome   `json:"outcome"`
	RelayLabel   string               `json:"relay_label,omitempty"`
	InactiveDays int                  `json:"inactive_days,omitempty"`
}

// ConnectedDeviceSession reports one live mobile gateway connection and, when
// connected through a relay, which relay endpoint carries that session.
type ConnectedDeviceSession struct {
	PhoneID    string `json:"phone_id"`
	Route      string `json:"route"`
	RelayID    string `json:"relay_id,omitempty"`
	RelayURL   string `json:"relay_url,omitempty"`
	RelayLabel string `json:"relay_label,omitempty"`
}

// ActiveDeviceSummary carries the minimal identity needed to evaluate relay
// offline-device impact without leaking private fields.
type ActiveDeviceSummary struct {
	DeviceID   string
	DeviceName string
}

// AffectedDeviceView describes one paired device impacted by disabling or
// removing a self-hosted relay.
type AffectedDeviceView struct {
	DeviceID          string `json:"device_id"`
	DeviceName        string `json:"device_name"`
	ConnectedViaRelay bool   `json:"connected_via_relay"`
	RemoteOnlyRisk    bool   `json:"remote_only_risk"`
}

// RelayImpactPreview reports the exact offline-device impact of disabling or
// removing one self-hosted relay entry.
type RelayImpactPreview struct {
	RelayID                   string               `json:"relay_id"`
	RelayLabel                string               `json:"relay_label"`
	Action                    string               `json:"action"`
	RemainingEnabledRelays    int                  `json:"remaining_enabled_relays"`
	WouldLeaveNoEnabledRelays bool                 `json:"would_leave_no_enabled_relays"`
	ConnectedViaRelayCount    int                  `json:"connected_via_relay_count"`
	AffectedCount             int                  `json:"affected_count"`
	AffectedDevices           []AffectedDeviceView `json:"affected_devices"`
}

func isValidAuditEventType(et DeviceAuditEventType) bool {
	switch et {
	case DeviceAuditEventPaired, DeviceAuditEventConnected, DeviceAuditEventDisconnected,
		DeviceAuditEventRevokedManual, DeviceAuditEventRevokedInactive90d,
		DeviceAuditEventRelaySwitched, DeviceAuditEventRelayDisabled, DeviceAuditEventRelayRemoved:
		return true
	}
	return false
}

func isValidAuditOutcome(o DeviceAuditOutcome) bool {
	return o == DeviceAuditOutcomeOK || o == DeviceAuditOutcomeBlocked || o == DeviceAuditOutcomeWarning
}

func isAuditCJK(r rune) bool {
	return unicode.Is(unicode.Han, r) || unicode.Is(unicode.Hiragana, r) ||
		unicode.Is(unicode.Katakana, r) || unicode.Is(unicode.Hangul, r)
}

func isAuditASCIITokenRune(r rune) bool {
	return (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' || r == '-'
}

func isAuditLabelSubSep(r rune) bool {
	return r == '-' || r == '_' || r == '(' || r == ')' || r == '\uFF08' || r == '\uFF09'
}

// CheckAuditLabelSafety enforces a strict structural allowlist on short device
// and relay display labels, blocking control chars, absolute/relative paths,
// punctuation/URLs/shell snippets, opaque tokens, credential keywords, and
// free-form prose sentences.
func CheckAuditLabelSafety(raw string) error {
	if raw == "" {
		return nil
	}
	for _, r := range raw {
		if r < 0x20 || r == 0x7f {
			return ErrDeviceAuditPrivacyViolation
		}
	}
	trimmed := strings.Trim(raw, " ")
	if trimmed == "" || utf8.RuneCountInString(trimmed) > DeviceAuditMaxLabelRunes {
		return ErrDeviceAuditPrivacyViolation
	}

	var hasAlphaNum, prevSpace bool
	var asciiRun, cjkRun, totalCJK int
	for _, r := range trimmed {
		if r == ' ' {
			if prevSpace {
				return ErrDeviceAuditPrivacyViolation
			}
			prevSpace, asciiRun, cjkRun = true, 0, 0
			continue
		}
		prevSpace = false
		isAlphaNum := unicode.IsLetter(r) || unicode.IsNumber(r)
		if !isAlphaNum && !isAuditLabelSubSep(r) {
			return ErrDeviceAuditPrivacyViolation
		}
		hasAlphaNum = hasAlphaNum || isAlphaNum
		if isAuditASCIITokenRune(r) {
			if asciiRun++; asciiRun > deviceAuditMaxASCIITokenRun {
				return ErrDeviceAuditPrivacyViolation
			}
		} else {
			asciiRun = 0
		}
		if isAuditCJK(r) {
			cjkRun++
			totalCJK++
			if cjkRun > deviceAuditMaxCJKRun || totalCJK > deviceAuditMaxTotalCJK {
				return ErrDeviceAuditPrivacyViolation
			}
		} else {
			cjkRun = 0
		}
	}
	if !hasAlphaNum {
		return ErrDeviceAuditPrivacyViolation
	}
	tokens := strings.Split(trimmed, " ")
	if len(tokens) > DeviceAuditMaxLabelTokens || secretPrefixPattern.MatchString(trimmed) {
		return ErrDeviceAuditPrivacyViolation
	}
	for idx, tok := range tokens {
		compound := strings.ReplaceAll(strings.ToLower(strings.Trim(tok, "()\uFF08\uFF09")), "-", "_")
		if _, bad := forbiddenLabelCompounds[compound]; bad {
			return ErrDeviceAuditPrivacyViolation
		}
		subs := strings.FieldsFunc(tok, isAuditLabelSubSep)
		for i, rawSub := range subs {
			sub := strings.ToLower(rawSub)
			if _, bad := forbiddenLabelKeywords[sub]; bad {
				return ErrDeviceAuditPrivacyViolation
			}
			if idx == 0 && len(tokens) >= 2 && i == 0 {
				if _, bad := forbiddenLabelLeadCommands[sub]; bad {
					return ErrDeviceAuditPrivacyViolation
				}
			}
			if i+1 < len(subs) {
				if _, bad := forbiddenLabelCompounds[sub+"_"+strings.ToLower(subs[i+1])]; bad {
					return ErrDeviceAuditPrivacyViolation
				}
			}
		}
	}
	return nil
}

// SanitizeAuditLabel returns raw trimmed if and only if it passes the strict
// CheckAuditLabelSafety allowlist; otherwise it substitutes fallback without
// truncating or leaking any part of an unsafe string.
func SanitizeAuditLabel(raw, fallback string) string {
	trimmed := strings.Trim(raw, " ")
	if trimmed == "" || CheckAuditLabelSafety(raw) != nil {
		return fallback
	}
	return trimmed
}

// ValidateDeviceAuditEntry enforces every schema and zero-privacy invariant on
// one DeviceAuditEntry before persistence or response encoding.
func ValidateDeviceAuditEntry(entry DeviceAuditEntry, now time.Time) (DeviceAuditEntry, error) {
	if !isValidAuditEventType(entry.EventType) || !isValidAuditOutcome(entry.Outcome) ||
		entry.InactiveDays < 0 || entry.InactiveDays > 36500 {
		return DeviceAuditEntry{}, ErrDeviceAuditInvalid
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	occurredStr := strings.TrimSpace(entry.OccurredAt)
	if occurredStr == "" {
		occurredStr = now.UTC().Format(time.RFC3339)
	} else if parsed, ok := parseAuditLineTime(occurredStr); ok {
		occurredStr = parsed.Format(time.RFC3339)
	} else {
		return DeviceAuditEntry{}, ErrDeviceAuditInvalid
	}

	id := strings.TrimSpace(entry.ID)
	if id == "" {
		id = idgen.New("daudit")
	} else if !auditIDPattern.MatchString(id) {
		return DeviceAuditEntry{}, ErrDeviceAuditInvalid
	}
	deviceID := strings.TrimSpace(entry.DeviceID)
	if deviceID != "" && !auditIDPattern.MatchString(deviceID) {
		return DeviceAuditEntry{}, ErrDeviceAuditInvalid
	}
	if err := CheckAuditLabelSafety(entry.DeviceName); err != nil {
		return DeviceAuditEntry{}, err
	}
	if err := CheckAuditLabelSafety(entry.RelayLabel); err != nil {
		return DeviceAuditEntry{}, err
	}
	return DeviceAuditEntry{
		ID: id, OccurredAt: occurredStr, DeviceID: deviceID,
		DeviceName: strings.Trim(entry.DeviceName, " "), EventType: entry.EventType,
		Outcome: entry.Outcome, RelayLabel: strings.Trim(entry.RelayLabel, " "),
		InactiveDays: entry.InactiveDays,
	}, nil
}

// DecodeDeviceAuditEntry decodes one strict JSON object, rejecting any unknown
// fields (including free-form text, prompts, commands, paths, URLs, or secrets)
// and trailing tokens, then enforces ValidateDeviceAuditEntry.
func DecodeDeviceAuditEntry(r io.Reader, now time.Time) (DeviceAuditEntry, error) {
	var raw DeviceAuditEntry
	dec := json.NewDecoder(r)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&raw); err != nil || dec.Decode(new(any)) != io.EOF {
		return DeviceAuditEntry{}, ErrDeviceAuditInvalid
	}
	return ValidateDeviceAuditEntry(raw, now)
}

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

func parseAuditLineTime(ts string) (time.Time, bool) {
	parsed, err := time.Parse(time.RFC3339, ts)
	if err != nil {
		parsed, err = time.Parse(time.RFC3339Nano, ts)
		if err != nil {
			return time.Time{}, false
		}
	}
	return parsed.UTC(), true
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

// ConfigureDeviceAudit replaces the Gateway's behavioral audit store (used by
// startup wiring or deterministic tests with custom sidecar paths/clocks).
func (g *Gateway) ConfigureDeviceAudit(store *DeviceAuditStore) {
	if g != nil && g.relayChain != nil && store != nil {
		g.relayChain.deviceAudit.Store(store)
	}
}

// DeviceAudit returns the Gateway's zero-privacy behavioral audit store.
func (g *Gateway) DeviceAudit() *DeviceAuditStore {
	if g == nil || g.relayChain == nil {
		return nil
	}
	return g.relayChain.deviceAudit.Load()
}

// RecordDeviceAudit safely records one strictly allowlisted behavioral audit
// entry onto the Gateway's sidecar store.
func (g *Gateway) RecordDeviceAudit(entry DeviceAuditEntry) {
	if store := g.DeviceAudit(); store != nil {
		_, _ = store.RecordSafe(entry)
	}
}

// RememberAuditDeviceName records a sanitized device display name in memory so
// subsequent connect/disconnect events carry a privacy-safe label.
func (g *Gateway) RememberAuditDeviceName(deviceID, rawName string) {
	if store := g.DeviceAudit(); store != nil {
		store.RememberDeviceName(deviceID, rawName)
	}
}

func (g *Gateway) cachedAuditDeviceName(deviceID string) string {
	if store := g.DeviceAudit(); store != nil {
		return store.CachedDeviceName(deviceID)
	}
	return ""
}

type inactivityAuditingPhones struct {
	inner               Phones
	gateway             *Gateway
	enforceBeforeResume func(context.Context, []byte) error
}

func (p *inactivityAuditingPhones) Resume(ctx context.Context, publicKey []byte) (Phone, error) {
	if p.enforceBeforeResume != nil {
		if err := p.enforceBeforeResume(ctx, publicKey); err != nil {
			return Phone{}, err
		}
	}
	phone, err := p.inner.Resume(ctx, publicKey)
	if err == nil && !phone.Pending && phone.ID != "" && !p.gateway.Connected()[phone.ID] {
		p.gateway.RecordDeviceAudit(DeviceAuditEntry{
			DeviceID:   phone.ID,
			DeviceName: p.gateway.cachedAuditDeviceName(phone.ID),
			EventType:  DeviceAuditEventConnected,
			Outcome:    DeviceAuditOutcomeOK,
		})
	}
	return phone, err
}

func (p *inactivityAuditingPhones) Pair(ctx context.Context, request PairRequest) (Phone, error) {
	return p.inner.Pair(ctx, request)
}

// AttachPhoneInactivityGuard wraps the Gateway's Phones authenticator with
// pre-resume 90-day inactivity enforcement and connection audit recording.
// Must be called during startup before Gateway.Run begins serving sessions.
func (g *Gateway) AttachPhoneInactivityGuard(enforceBeforeResume func(context.Context, []byte) error) {
	if g == nil || g.phones == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if _, already := g.phones.(*inactivityAuditingPhones); already {
		return
	}
	g.phones = &inactivityAuditingPhones{
		inner:               g.phones,
		gateway:             g,
		enforceBeforeResume: enforceBeforeResume,
	}
}

type relayTaggedWire struct {
	wire
	gateway        *Gateway
	relayURL       string
	disconnectOnce sync.Once
}

func (g *Gateway) wrapSessionWire(w wire, link *relayLink) wire {
	if w == nil {
		return nil
	}
	var relayURL string
	if link != nil {
		relayURL = link.url
	}
	return &relayTaggedWire{wire: w, gateway: g, relayURL: relayURL}
}

func (g *Gateway) wrapRelayWire(w wire, link *relayLink) wire { return g.wrapSessionWire(w, link) }

func (w *relayTaggedWire) Close(code int, reason string) {
	w.disconnectOnce.Do(func() {
		if w.gateway != nil {
			w.gateway.recordWireDisconnectAudit(w)
		}
	})
	w.wire.Close(code, reason)
}

func (g *Gateway) relayLabelByURL(relayURL string) string {
	if g == nil || relayURL == "" {
		return ""
	}
	for _, r := range g.RelayChain().Relays {
		if r.URL == relayURL {
			return SanitizeAuditLabel(r.Label, "")
		}
		if parsed, err := ParseRelayEndpointURL(r.URL, true); err == nil && parsed.DialWSURL == relayURL {
			return SanitizeAuditLabel(r.Label, "")
		}
	}
	for _, r := range g.Relays() {
		if r.URL == relayURL {
			return SanitizeAuditLabel(r.Label, "")
		}
	}
	return ""
}

func (g *Gateway) recordWireDisconnectAudit(tw *relayTaggedWire) {
	if g == nil || tw == nil {
		return
	}
	var phone Phone
	var found bool
	g.mu.Lock()
	for s := range g.sessions {
		if s.wire == tw {
			phone, found = s.currentPhone(), true
			break
		}
	}
	g.mu.Unlock()
	if !found || phone.ID == "" || phone.Pending {
		return
	}
	g.RecordDeviceAudit(DeviceAuditEntry{
		DeviceID: phone.ID, DeviceName: g.cachedAuditDeviceName(phone.ID),
		EventType: DeviceAuditEventDisconnected, Outcome: DeviceAuditOutcomeOK,
		RelayLabel: g.relayLabelByURL(tw.relayURL),
	})
}

// ConnectedSessions returns a snapshot of every live phone session with its
// active transport route ("lan" or "relay") and relay identity when applicable.
func (g *Gateway) ConnectedSessions() []ConnectedDeviceSession {
	if g == nil {
		return []ConnectedDeviceSession{}
	}
	chainStatus := g.RelayChain()
	byURL := make(map[string]RelayRuntimeStatus, len(chainStatus.Relays)*2)
	for _, r := range chainStatus.Relays {
		byURL[r.URL] = r
		if parsed, err := ParseRelayEndpointURL(r.URL, true); err == nil && parsed.DialWSURL != "" {
			byURL[parsed.DialWSURL] = r
		}
	}

	g.mu.Lock()
	defer g.mu.Unlock()
	out := make([]ConnectedDeviceSession, 0, len(g.sessions))
	for s := range g.sessions {
		phone := s.currentPhone()
		if phone.ID == "" {
			continue
		}
		var relayID, relayURL, relayLabel string
		if tw, ok := s.wire.(*relayTaggedWire); ok && tw.relayURL != "" {
			relayURL = tw.relayURL
			if matched, found := byURL[tw.relayURL]; found {
				relayID = matched.ID
				relayLabel = SanitizeAuditLabel(matched.Label, "Relay")
			}
		}
		out = append(out, ConnectedDeviceSession{
			PhoneID:    phone.ID,
			Route:      s.route,
			RelayID:    relayID,
			RelayURL:   relayURL,
			RelayLabel: relayLabel,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].PhoneID != out[j].PhoneID {
			return out[i].PhoneID < out[j].PhoneID
		}
		return out[i].RelayID < out[j].RelayID
	})
	return out
}

func (g *Gateway) recordRelaySwitchAudit(label string) {
	g.RecordDeviceAudit(DeviceAuditEntry{
		EventType:  DeviceAuditEventRelaySwitched,
		Outcome:    DeviceAuditOutcomeOK,
		RelayLabel: label,
	})
}

// RelayLabelByID resolves one relay chain entry's sanitized label by ID.
func (g *Gateway) RelayLabelByID(id string) string {
	if g == nil || g.relayChain == nil || id == "" {
		return ""
	}
	g.relayChain.mu.Lock()
	defer g.relayChain.mu.Unlock()
	for _, entry := range g.relayChain.cfg.Relays {
		if entry.ID == id {
			return SanitizeAuditLabel(entry.Label, "")
		}
	}
	return ""
}

// ComputeRelayImpact calculates which active paired devices would be affected if
// relayID is disabled or removed, identifying both live relay connections and
// remote-only devices placed at risk when zero enabled self-hosted relays remain.
func ComputeRelayImpact(status RelayChainStatus, relayID, action string, activeDevices []ActiveDeviceSummary, sessions []ConnectedDeviceSession) (RelayImpactPreview, error) {
	if action != "disable" && action != "remove" {
		return RelayImpactPreview{}, ErrRelayChainInvalid
	}
	var target *RelayRuntimeStatus
	remainingEnabled := 0
	for i := range status.Relays {
		if entry := &status.Relays[i]; entry.ID == relayID {
			target = entry
		} else if entry.Enabled {
			remainingEnabled++
		}
	}
	if target == nil {
		return RelayImpactPreview{}, ErrRelayNotFound
	}

	targetParsed, _ := ParseRelayEndpointURL(target.URL, true)
	viaTarget, onLAN := make(map[string]bool), make(map[string]bool)
	for _, sess := range sessions {
		if sess.PhoneID == "" {
			continue
		}
		if sess.Route == "lan" {
			onLAN[sess.PhoneID] = true
		} else if sess.Route == "relay" && (sess.RelayID == target.ID || (sess.RelayURL != "" && (sess.RelayURL == target.URL || (targetParsed.DialWSURL != "" && sess.RelayURL == targetParsed.DialWSURL)))) {
			viaTarget[sess.PhoneID] = true
		}
	}

	wouldLeaveNoEnabled := target.Enabled && remainingEnabled == 0
	affected := make([]AffectedDeviceView, 0, len(activeDevices))
	seenDevice := make(map[string]struct{}, len(activeDevices))
	connectedViaCount := 0

	for _, dev := range activeDevices {
		if dev.DeviceID == "" {
			continue
		}
		if _, dup := seenDevice[dev.DeviceID]; dup {
			continue
		}
		seenDevice[dev.DeviceID] = struct{}{}
		connectedHere := viaTarget[dev.DeviceID]
		remoteRisk := wouldLeaveNoEnabled && !onLAN[dev.DeviceID]
		if !connectedHere && !remoteRisk {
			continue
		}
		if connectedHere {
			connectedViaCount++
		}
		affected = append(affected, AffectedDeviceView{
			DeviceID:          dev.DeviceID,
			DeviceName:        SanitizeAuditLabel(dev.DeviceName, "Paired Device"),
			ConnectedViaRelay: connectedHere,
			RemoteOnlyRisk:    remoteRisk,
		})
	}
	// Include any live relay session whose device was not present in activeDevices.
	for phoneID := range viaTarget {
		if _, seen := seenDevice[phoneID]; seen {
			continue
		}
		connectedViaCount++
		affected = append(affected, AffectedDeviceView{
			DeviceID:          phoneID,
			DeviceName:        "Paired Device",
			ConnectedViaRelay: true,
			RemoteOnlyRisk:    wouldLeaveNoEnabled,
		})
	}
	sort.Slice(affected, func(i, j int) bool {
		if affected[i].ConnectedViaRelay != affected[j].ConnectedViaRelay {
			return affected[i].ConnectedViaRelay
		}
		if affected[i].DeviceName != affected[j].DeviceName {
			return affected[i].DeviceName < affected[j].DeviceName
		}
		return affected[i].DeviceID < affected[j].DeviceID
	})

	return RelayImpactPreview{
		RelayID: target.ID, RelayLabel: SanitizeAuditLabel(target.Label, "Relay"),
		Action: action, RemainingEnabledRelays: remainingEnabled,
		WouldLeaveNoEnabledRelays: wouldLeaveNoEnabled, ConnectedViaRelayCount: connectedViaCount,
		AffectedCount: len(affected), AffectedDevices: affected,
	}, nil
}

// PreviewRelayImpact computes the offline-device impact for disabling or
// removing relayID using the Gateway's live chain state and active sessions.
func (g *Gateway) PreviewRelayImpact(relayID, action string, activeDevices []ActiveDeviceSummary) (RelayImpactPreview, error) {
	if g == nil {
		return RelayImpactPreview{}, ErrRelayChainInvalid
	}
	return ComputeRelayImpact(g.RelayChain(), relayID, action, activeDevices, g.ConnectedSessions())
}
