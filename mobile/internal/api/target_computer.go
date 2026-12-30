package api

import (
	"errors"
	"strings"
)

// LocalComputerItem aliases LocalComputer for paired-computer target pickers.
type LocalComputerItem = LocalComputer

// Canonical TeamHub error codes for explicit target_computer_id rejections.
const (
	ErrCodeTargetComputerOffline     = "TARGET_COMPUTER_OFFLINE"
	ErrCodeTargetComputerUnavailable = "TARGET_COMPUTER_UNAVAILABLE"
	ErrCodeTargetComputerMismatch    = "TARGET_COMPUTER_MISMATCH"
)

type targetComputerCoder interface {
	TargetComputerCode() string
}

// NormalizeTargetComputerErrorCode maps canonical TeamHub codes (and defensive
// legacy/proxy aliases) onto one of the three canonical target-computer error codes.
func NormalizeTargetComputerErrorCode(raw string) (string, bool) {
	switch strings.ToUpper(strings.TrimSpace(raw)) {
	case ErrCodeTargetComputerOffline, "COMPUTER_OFFLINE", "LOCAL_COMPUTER_OFFLINE":
		return ErrCodeTargetComputerOffline, true
	case ErrCodeTargetComputerUnavailable, "COMPUTER_REVOKED", "COMPUTER_NOT_FOUND", "LOCAL_COMPUTER_REMOVED", "LOCAL_COMPUTER_NOT_FOUND":
		return ErrCodeTargetComputerUnavailable, true
	case ErrCodeTargetComputerMismatch, "COMPUTER_MISMATCH":
		return ErrCodeTargetComputerMismatch, true
	default:
		return "", false
	}
}

// ClassifyTargetComputerError extracts a canonical target-computer rejection code
// from err when TeamHub or local pre-flight rejected an explicit target_computer_id.
func ClassifyTargetComputerError(err error) (string, bool) {
	if err == nil {
		return "", false
	}
	var coder targetComputerCoder
	if errors.As(err, &coder) {
		if code, ok := NormalizeTargetComputerErrorCode(coder.TargetComputerCode()); ok {
			return code, true
		}
	}
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		if code, ok := NormalizeTargetComputerErrorCode(apiErr.Code); ok {
			return code, true
		}
	}
	return "", false
}

// IsTargetComputerError reports whether err is a typed target-computer rejection
// rather than a transient network error.
func IsTargetComputerError(err error) bool {
	_, ok := ClassifyTargetComputerError(err)
	return ok
}

// IsLocalComputerAvailable reports whether computer is currently online and
// does not require an incompatible-runner upgrade.
func IsLocalComputerAvailable(computer LocalComputer) bool {
	return strings.EqualFold(strings.TrimSpace(computer.Status), "online") && !computer.UpgradeRequired
}

// ShortComputerID computes the minimal stable suffix (at least 8 characters,
// matching Web computer-target.tsx) that uniquely identifies id within computers.
func ShortComputerID(id string, computers []LocalComputer) string {
	cleanID := strings.TrimSpace(id)
	if cleanID == "" {
		return ""
	}
	size := 8
	if len(cleanID) < size {
		size = len(cleanID)
	}
	for size < len(cleanID) {
		suffix := cleanID[len(cleanID)-size:]
		collides := false
		for _, item := range computers {
			otherID := strings.TrimSpace(item.ComputerID)
			if otherID == "" || otherID == cleanID {
				continue
			}
			if strings.HasSuffix(otherID, suffix) {
				collides = true
				break
			}
		}
		if !collides {
			break
		}
		size++
	}
	return cleanID[len(cleanID)-size:]
}

// HasDuplicateComputerDisplayName reports whether two or more computers in
// computers share the same trimmed case-insensitive display name.
func HasDuplicateComputerDisplayName(computer LocalComputer, computers []LocalComputer) bool {
	name := strings.TrimSpace(computer.DisplayName)
	if name == "" {
		return false
	}
	matches := 0
	for _, item := range computers {
		if strings.EqualFold(strings.TrimSpace(item.DisplayName), name) {
			matches++
			if matches >= 2 {
				return true
			}
		}
	}
	return false
}

// DisambiguatedComputerLabel returns the display name for computer, appending
// " · <short_id>" whenever another paired computer shares the same trimmed
// case-insensitive display name.
func DisambiguatedComputerLabel(computer LocalComputer, computers []LocalComputer) string {
	name := strings.TrimSpace(computer.DisplayName)
	shortID := ShortComputerID(computer.ComputerID, computers)
	if name == "" {
		return shortID
	}
	if HasDuplicateComputerDisplayName(computer, computers) && shortID != "" {
		return name + " \u00b7 " + shortID
	}
	return name
}

// MessageComputerLabel formats the compact computer label displayed on a
// message pinned to target_computer_id (matching Web computerLabelText).
func MessageComputerLabel(id, displayName, fallbackComputerWord string, computers []LocalComputer) string {
	cleanID := strings.TrimSpace(id)
	cleanName := strings.TrimSpace(displayName)
	if cleanName != "" {
		shortID := ShortComputerID(cleanID, computers)
		if shortID != "" {
			return cleanName + " \u00b7 " + shortID
		}
		return cleanName
	}
	word := strings.TrimSpace(fallbackComputerWord)
	if word == "" {
		word = "Computer"
	}
	if cleanID == "" {
		return word
	}
	return word + " \u00b7 " + cleanID
}
