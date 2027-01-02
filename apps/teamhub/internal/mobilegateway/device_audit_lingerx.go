package mobilegateway

import (
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"strings"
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
