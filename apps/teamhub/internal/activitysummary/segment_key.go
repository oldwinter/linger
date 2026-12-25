// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package activitysummary

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
)

// DefaultScope is the default content-addressing scope for Room activity groups.
const DefaultScope = "linger"

// SegmentKey computes a deterministic, order-sensitive content-addressed key
// for a sequence of activity entry IDs. The format matches the Web client's
// TypeScript implementation byte-for-byte:
// "<scope>:<first 16 lowercase hex chars of SHA-256(scope + ":" + join(cleanIDs, "|"))>".
// Empty or whitespace-only IDs are ignored; an empty cleaned list returns "".
func SegmentKey(scope string, ids []string) string {
	cleanScope := strings.TrimSpace(scope)
	if cleanScope == "" {
		cleanScope = DefaultScope
	}
	clean := make([]string, 0, len(ids))
	for _, raw := range ids {
		trimmed := strings.TrimSpace(raw)
		if trimmed != "" {
			clean = append(clean, trimmed)
		}
	}
	if len(clean) == 0 {
		return ""
	}
	sum := sha256.Sum256([]byte(cleanScope + ":" + strings.Join(clean, "|")))
	return cleanScope + ":" + hex.EncodeToString(sum[:])[:16]
}

// EntrySignature computes a compact deterministic digest over entry identities,
// kinds, and statuses so cached rows record the shape of the summarized group.
func EntrySignature(entries []Entry) string {
	if len(entries) == 0 {
		return ""
	}
	parts := make([]string, 0, len(entries))
	for _, entry := range entries {
		id := strings.TrimSpace(entry.ID)
		if id == "" {
			continue
		}
		parts = append(parts, id+"|"+strings.TrimSpace(entry.Kind)+"|"+strings.TrimSpace(entry.Status))
	}
	if len(parts) == 0 {
		return ""
	}
	sum := sha256.Sum256([]byte(strings.Join(parts, "\n")))
	return hex.EncodeToString(sum[:])[:16]
}
