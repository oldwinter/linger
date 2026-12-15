package trustnet

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

var (
	forbiddenCalendarJSONKeys = map[string]bool{
		"title":          true,
		"summary":        true,
		"event_title":    true,
		"event_name":     true,
		"meeting_title":  true,
		"location":       true,
		"attendees":      true,
		"description":    true,
		"notes":          true,
		"body":           true,
		"calendar_event": true,
	}

	secretPatterns = []*regexp.Regexp{
		regexp.MustCompile(`-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----`),
		regexp.MustCompile(`\b(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b`),
		regexp.MustCompile(`(?i)\b(?:api_key|secret_key|private_key|access_token|password)\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{12,}["']?`),
	}
)

// ComputeFreeWindowsFromBusyIntervals converts private local busy intervals into
// title-free available time windows within [rangeStart, rangeEnd] of at least minDuration.
// Private event titles are never accepted or emitted.
func ComputeFreeWindowsFromBusyIntervals(
	busy []BusyInterval,
	rangeStart, rangeEnd time.Time,
	minDuration time.Duration,
) []FreeTimeSlot {
	start := rangeStart.UTC()
	end := rangeEnd.UTC()
	if !end.After(start) {
		return []FreeTimeSlot{}
	}
	if minDuration <= 0 {
		minDuration = 15 * time.Minute
	}

	clamped := make([]BusyInterval, 0, len(busy))
	for _, b := range busy {
		bs := b.StartAt.UTC()
		be := b.EndAt.UTC()
		if !be.After(bs) || !be.After(start) || !bs.Before(end) {
			continue
		}
		if bs.Before(start) {
			bs = start
		}
		if be.After(end) {
			be = end
		}
		clamped = append(clamped, BusyInterval{StartAt: bs, EndAt: be})
	}
	slices.SortFunc(clamped, func(a, b BusyInterval) int {
		if a.StartAt.Before(b.StartAt) {
			return -1
		}
		if a.StartAt.After(b.StartAt) {
			return 1
		}
		if a.EndAt.Before(b.EndAt) {
			return -1
		}
		if a.EndAt.After(b.EndAt) {
			return 1
		}
		return 0
	})

	merged := make([]BusyInterval, 0, len(clamped))
	for _, cur := range clamped {
		if len(merged) == 0 || cur.StartAt.After(merged[len(merged)-1].EndAt) {
			merged = append(merged, cur)
			continue
		}
		if cur.EndAt.After(merged[len(merged)-1].EndAt) {
			merged[len(merged)-1].EndAt = cur.EndAt
		}
	}

	slots := []FreeTimeSlot{}
	cursor := start
	for _, b := range merged {
		if b.StartAt.Sub(cursor) >= minDuration {
			slots = append(slots, FreeTimeSlot{
				StartAt:    cursor,
				EndAt:      b.StartAt,
				Preference: "available",
			})
		}
		if b.EndAt.After(cursor) {
			cursor = b.EndAt
		}
	}
	if end.Sub(cursor) >= minDuration {
		slots = append(slots, FreeTimeSlot{
			StartAt:    cursor,
			EndAt:      end,
			Preference: "available",
		})
	}
	return slots
}

// RejectForbiddenCalendarFields inspects arbitrary JSON to fail closed if any
// private calendar title, attendee, location, or description field is present.
func RejectForbiddenCalendarFields(raw []byte) error {
	var parsed any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return ErrInvalidInput
	}
	var walk func(v any) error
	walk = func(v any) error {
		switch node := v.(type) {
		case map[string]any:
			for k, child := range node {
				if forbiddenCalendarJSONKeys[strings.ToLower(strings.TrimSpace(k))] {
					return ErrCalendarTitleLeak
				}
				if err := walk(child); err != nil {
					return err
				}
			}
		case []any:
			for _, child := range node {
				if err := walk(child); err != nil {
					return err
				}
			}
		}
		return nil
	}
	return walk(parsed)
}

// ValidateSchedulePayload validates a title-free schedule availability payload and returns a normalized copy.
func ValidateSchedulePayload(in ScheduleAvailabilityPayload) (ScheduleAvailabilityPayload, error) {
	tz := strings.TrimSpace(in.Timezone)
	if tz == "" || len(tz) > 64 {
		return ScheduleAvailabilityPayload{}, ErrInvalidInput
	}
	if in.DurationMinutes < 5 || in.DurationMinutes > 480 {
		return ScheduleAvailabilityPayload{}, ErrInvalidInput
	}
	if len(in.FreeSlots) == 0 || len(in.FreeSlots) > 50 {
		return ScheduleAvailabilityPayload{}, ErrInvalidInput
	}
	decision := strings.TrimSpace(in.Decision)
	if decision == "" {
		decision = "propose"
	}
	switch decision {
	case "propose", "counter", "accept", "decline":
	default:
		return ScheduleAvailabilityPayload{}, ErrInvalidInput
	}
	reqID := strings.TrimSpace(in.RequestID)
	if reqID == "" {
		reqID = newID("sched")
	}
	slots := make([]FreeTimeSlot, 0, len(in.FreeSlots))
	for _, slot := range in.FreeSlots {
		if slot.StartAt.IsZero() || slot.EndAt.IsZero() || !slot.EndAt.After(slot.StartAt) {
			return ScheduleAvailabilityPayload{}, ErrInvalidInput
		}
		pref := strings.TrimSpace(slot.Preference)
		switch pref {
		case "preferred", "available", "tentative":
		default:
			return ScheduleAvailabilityPayload{}, ErrInvalidInput
		}
		slots = append(slots, FreeTimeSlot{
			StartAt:    slot.StartAt.UTC(),
			EndAt:      slot.EndAt.UTC(),
			Preference: pref,
		})
	}
	return ScheduleAvailabilityPayload{
		RequestID:       reqID,
		Timezone:        tz,
		DurationMinutes: in.DurationMinutes,
		Decision:        decision,
		FreeSlots:       slots,
	}, nil
}

// ValidateFileTransferPayload validates filename safety, size cap, SHA-256 integrity,
// and runs a secret pre-scan to prevent accidental credential exfiltration.
func ValidateFileTransferPayload(fileName, mediaType, contentBase64, note string) (FileTransferPayload, []byte, error) {
	cleanName := strings.TrimSpace(fileName)
	if cleanName == "" || len(cleanName) > 255 ||
		strings.ContainsAny(cleanName, "/\\\x00") ||
		filepath.Base(cleanName) != cleanName ||
		cleanName == "." || cleanName == ".." {
		return FileTransferPayload{}, nil, ErrInvalidInput
	}
	cleanMedia := strings.TrimSpace(mediaType)
	if cleanMedia == "" || len(cleanMedia) > 128 || strings.ContainsAny(cleanMedia, "\r\n\x00") {
		return FileTransferPayload{}, nil, ErrInvalidInput
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(contentBase64))
	if err != nil {
		raw, err = base64.RawURLEncoding.DecodeString(strings.TrimSpace(contentBase64))
		if err != nil {
			return FileTransferPayload{}, nil, ErrInvalidInput
		}
	}
	if len(raw) == 0 {
		return FileTransferPayload{}, nil, ErrInvalidInput
	}
	if len(raw) > MaxFileTransferBytes {
		return FileTransferPayload{}, nil, ErrPayloadTooLarge
	}
	if ContainsPotentialSecret(raw) || ContainsPotentialSecret([]byte(note)) {
		return FileTransferPayload{}, nil, ErrSecretScanBlocked
	}
	sum := sha256.Sum256(raw)
	cleanNote := strings.TrimSpace(note)
	if len(cleanNote) > 240 {
		return FileTransferPayload{}, nil, ErrInvalidInput
	}
	return FileTransferPayload{
		FileName:      cleanName,
		MediaType:     cleanMedia,
		SizeBytes:     int64(len(raw)),
		FileSHA256:    hex.EncodeToString(sum[:]),
		ContentBase64: base64.StdEncoding.EncodeToString(raw),
		Note:          cleanNote,
	}, raw, nil
}

// VerifyFileTransferIntegrity checks that a decrypted FileTransferPayload's bytes match its SHA-256 digest.
func VerifyFileTransferIntegrity(p FileTransferPayload) error {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(p.ContentBase64))
	if err != nil || len(raw) == 0 || int64(len(raw)) != p.SizeBytes || len(raw) > MaxFileTransferBytes {
		return ErrDecryptFailed
	}
	sum := sha256.Sum256(raw)
	if hex.EncodeToString(sum[:]) != strings.ToLower(strings.TrimSpace(p.FileSHA256)) {
		return ErrDecryptFailed
	}
	return nil
}

// ValidateTaskSyncPayload validates collaborative item status sync fields.
func ValidateTaskSyncPayload(in TaskSyncPayload) (TaskSyncPayload, error) {
	itemID := strings.TrimSpace(in.CollabItemID)
	title := strings.TrimSpace(in.Title)
	note := strings.TrimSpace(in.CheckpointNote)
	if itemID == "" || len(itemID) > 128 || title == "" || len(title) > 160 || len(note) > 500 || in.Revision < 1 {
		return TaskSyncPayload{}, ErrInvalidInput
	}
	switch in.Status {
	case "todo", "in_progress", "waiting", "blocked", "done", "cancelled":
	default:
		return TaskSyncPayload{}, ErrInvalidInput
	}
	switch in.OwnerSide {
	case "local", "peer", "shared":
	default:
		return TaskSyncPayload{}, ErrInvalidInput
	}
	if ContainsPotentialSecret([]byte(title)) || ContainsPotentialSecret([]byte(note)) {
		return TaskSyncPayload{}, ErrSecretScanBlocked
	}
	var due *time.Time
	if in.DueAt != nil && !in.DueAt.IsZero() {
		u := in.DueAt.UTC()
		due = &u
	}
	return TaskSyncPayload{
		CollabItemID:   itemID,
		Title:          title,
		Status:         in.Status,
		OwnerSide:      in.OwnerSide,
		Revision:       in.Revision,
		DueAt:          due,
		CheckpointNote: note,
	}, nil
}

// ContainsPotentialSecret checks whether raw bytes appear to contain raw private keys
// or cloud/API secret tokens so they cannot be inadvertently exfiltrated over peer A2A.
func ContainsPotentialSecret(raw []byte) bool {
	if len(raw) == 0 {
		return false
	}
	sample := raw
	if len(sample) > 512*1024 {
		sample = sample[:512*1024]
	}
	for _, pat := range secretPatterns {
		if pat.Match(sample) {
			return true
		}
	}
	return false
}

// CanonicalPayloadBytesAndHash serializes payload deterministically and returns its SHA-256 hex digest.
func CanonicalPayloadBytesAndHash(payload any) ([]byte, string, error) {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, "", err
	}
	sum := sha256.Sum256(encoded)
	return encoded, hex.EncodeToString(sum[:]), nil
}

// BuildDisclosureSummary constructs a human-readable disclosure summary for the
// mandatory local owner approval gate.
func BuildDisclosureSummary(protocol string, payload any) string {
	switch p := payload.(type) {
	case ScheduleAvailabilityPayload:
		return fmt.Sprintf("Share %d free time window(s) (%d min, %s) — 0 calendar event titles included", len(p.FreeSlots), p.DurationMinutes, p.Timezone)
	case FileTransferPayload:
		return fmt.Sprintf("Send E2EE file %q (%d bytes, sha256:%s…)", p.FileName, p.SizeBytes, shortPrefix(p.FileSHA256, 12))
	case TaskSyncPayload:
		return fmt.Sprintf("Sync collaborative item %q -> status %s (rev %d)", p.Title, p.Status, p.Revision)
	default:
		return fmt.Sprintf("Send %s E2EE disclosure", protocol)
	}
}

func shortPrefix(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}
