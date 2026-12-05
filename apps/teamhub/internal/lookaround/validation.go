package lookaround

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// PolicyModeReadOnlySweep is the mandatory hard policy mode enforced for every Look Around sweep.
	PolicyModeReadOnlySweep = "read_only_sweep"
	// DefaultCadencePreset schedules sweeps every 4 hours on weekdays (08:00-20:00).
	DefaultCadencePreset = "weekdays_4h"
	// DefaultIntervalHours is the default hours between sweeps.
	DefaultIntervalHours = 4
	// DefaultActiveHoursStart is the default inclusive start hour in the configured timezone.
	DefaultActiveHoursStart = 8
	// DefaultActiveHoursEnd is the default inclusive end hour in the configured timezone.
	DefaultActiveHoursEnd = 20
	// DefaultTimezone is used when an Agent has not configured a custom timezone.
	DefaultTimezone = "UTC"
	// DefaultMaxDurationSec caps a single read-only sweep run to 10 minutes.
	DefaultMaxDurationSec = 600
	// DefaultMaxActiveSuggestions caps the active open queue per Agent.
	DefaultMaxActiveSuggestions = 5
	// DefaultFeaturedSuggestionsLimit caps the featured subset highlighted in UI.
	DefaultFeaturedSuggestionsLimit = 3
	// MaxConsecutiveFailures automatically disables Look Around after 10 failures in a row.
	MaxConsecutiveFailures = 10
	// DefaultSnoozeDurationHours is used when a snooze request omits both duration and timestamp.
	DefaultSnoozeDurationHours = 24
	// MaxScopeEntries limits how many repositories or channels a single config may watch.
	MaxScopeEntries = 20
)

var credentialQueryKeys = map[string]bool{
	"token":                true,
	"access_token":         true,
	"refresh_token":        true,
	"id_token":             true,
	"private_token":        true,
	"auth":                 true,
	"auth_token":           true,
	"api_key":              true,
	"apikey":               true,
	"key":                  true,
	"secret":               true,
	"password":             true,
	"passwd":               true,
	"pwd":                  true,
	"sig":                  true,
	"signature":            true,
	"bearer":               true,
	"jwt":                  true,
	"session":              true,
	"session_id":           true,
	"cookie":               true,
	"x-amz-credential":     true,
	"x-amz-security-token": true,
	"x-amz-signature":      true,
	"x-goog-signature":     true,
	"x-goog-credential":    true,
}

var embeddedTokenMarkers = []string{
	"ghp_",
	"gho_",
	"ghu_",
	"ghs_",
	"ghr_",
	"github_pat_",
	"xoxb-",
	"xoxp-",
	"xoxe-",
	"xoxa-",
	"th_agent_",
	"th_run_",
	"lin_api_",
	"akia",
	"aiza",
	"sk-ant-",
	"sk-proj-",
	"glpat-",
	"npm_",
}

// ValidateSourceURL validates an optional suggestion source URL. Only clean
// http/https URLs with a non-empty host and zero embedded credentials or
// secret tokens are accepted.
func ValidateSourceURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if utf8.RuneCountInString(trimmed) > 2048 || hasControlChar(trimmed, false) {
		return "", fmt.Errorf("%w: source_url is too long or contains control characters", ErrInvalid)
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("%w: source_url is malformed", ErrInvalid)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", fmt.Errorf("%w: source_url must use https or http scheme", ErrInvalid)
	}
	if strings.TrimSpace(parsed.Host) == "" {
		return "", fmt.Errorf("%w: source_url must include a host", ErrInvalid)
	}
	if parsed.User != nil {
		return "", fmt.Errorf("%w: source_url must not contain embedded credentials", ErrInvalid)
	}
	for key := range parsed.Query() {
		if credentialQueryKeys[strings.ToLower(strings.TrimSpace(key))] {
			return "", fmt.Errorf("%w: source_url must not contain credential query parameter %q", ErrInvalid, key)
		}
	}
	if parsed.Fragment != "" {
		if fragmentQuery, err := url.ParseQuery(parsed.Fragment); err == nil {
			for key := range fragmentQuery {
				if credentialQueryKeys[strings.ToLower(strings.TrimSpace(key))] {
					return "", fmt.Errorf("%w: source_url fragment must not contain credential parameter %q", ErrInvalid, key)
				}
			}
		}
	}
	lower := strings.ToLower(trimmed)
	for _, marker := range embeddedTokenMarkers {
		if strings.Contains(lower, marker) {
			return "", fmt.Errorf("%w: source_url appears to contain an embedded secret token", ErrInvalid)
		}
	}
	return parsed.String(), nil
}

// ValidateScopeList trims, deduplicates, and validates repository or channel
// watch targets for a Look Around configuration.
func ValidateScopeList(items []string, field string) ([]string, error) {
	if len(items) == 0 {
		return []string{}, nil
	}
	if len(items) > MaxScopeEntries {
		return nil, fmt.Errorf("%w: %s exceeds maximum of %d entries", ErrInvalid, field, MaxScopeEntries)
	}
	seen := make(map[string]bool, len(items))
	out := make([]string, 0, len(items))
	for _, raw := range items {
		value := strings.TrimSpace(raw)
		if value == "" {
			continue
		}
		if utf8.RuneCountInString(value) > 200 || hasControlChar(value, false) {
			return nil, fmt.Errorf("%w: invalid entry in %s", ErrInvalid, field)
		}
		if strings.Contains(value, "@") && strings.Contains(value, "://") {
			return nil, fmt.Errorf("%w: %s entries must not contain embedded credentials", ErrInvalid, field)
		}
		key := strings.ToLower(value)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, value)
	}
	return out, nil
}

// ValidateTimezone loads an IANA timezone name and returns its location.
func ValidateTimezone(raw string) (string, *time.Location, error) {
	tz := strings.TrimSpace(raw)
	if tz == "" {
		tz = DefaultTimezone
	}
	if len(tz) > 128 || hasControlChar(tz, false) {
		return "", nil, fmt.Errorf("%w: invalid timezone", ErrInvalid)
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return "", nil, fmt.Errorf("%w: unknown timezone %q", ErrInvalid, tz)
	}
	return tz, loc, nil
}

// ScheduleSpec captures the normalized schedule parameters used to compute the
// next scheduled Look Around sweep timestamp.
type ScheduleSpec struct {
	CadencePreset    string
	IntervalHours    int
	WeekdaysOnly     bool
	ActiveHoursStart int
	ActiveHoursEnd   int
	Timezone         string
}

// ComputeNextRunAt computes the earliest strictly future sweep slot after from
// that satisfies the Agent's cadence, weekday filter, active hours window, and timezone.
func ComputeNextRunAt(spec ScheduleSpec, from time.Time) time.Time {
	loc := time.UTC
	if parsedLoc, err := time.LoadLocation(spec.Timezone); err == nil {
		loc = parsedLoc
	}
	interval := spec.IntervalHours
	if interval < 1 {
		interval = DefaultIntervalHours
	}
	if spec.CadencePreset == "daily" {
		interval = 24
	}
	startHour := spec.ActiveHoursStart
	endHour := spec.ActiveHoursEnd
	if startHour < 0 || startHour > 23 {
		startHour = DefaultActiveHoursStart
	}
	if endHour <= startHour || endHour > 24 {
		endHour = DefaultActiveHoursEnd
	}

	localFrom := from.In(loc)
	dayStart := time.Date(localFrom.Year(), localFrom.Month(), localFrom.Day(), 0, 0, 0, 0, loc)
	// Scan up to 14 days ahead to guarantee finding the next valid weekday slot.
	for dayOffset := 0; dayOffset <= 14; dayOffset++ {
		day := dayStart.AddDate(0, 0, dayOffset)
		if spec.WeekdaysOnly {
			wd := day.Weekday()
			if wd == time.Saturday || wd == time.Sunday {
				continue
			}
		}
		if spec.CadencePreset == "daily" {
			slot := time.Date(day.Year(), day.Month(), day.Day(), startHour, 0, 0, 0, loc)
			if slot.After(localFrom) {
				return slot.UTC()
			}
			continue
		}
		for hour := startHour; hour <= endHour && hour < 24; hour += interval {
			slot := time.Date(day.Year(), day.Month(), day.Day(), hour, 0, 0, 0, loc)
			if slot.After(localFrom) {
				return slot.UTC()
			}
		}
	}
	return from.UTC().Add(time.Duration(interval) * time.Hour)
}

// DeriveDedupeKey normalizes an explicit dedupe key or computes a deterministic
// fallback key from the suggestion title and source URL.
func DeriveDedupeKey(rawKey, title, sourceURL string) string {
	trimmed := strings.TrimSpace(rawKey)
	if trimmed != "" {
		if utf8.RuneCountInString(trimmed) > 200 {
			return string([]rune(trimmed)[:200])
		}
		return trimmed
	}
	sum := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(title)) + "\n" + strings.ToLower(strings.TrimSpace(sourceURL))))
	return "auto:" + hex.EncodeToString(sum[:16])
}

func hasControlChar(value string, allowNewline bool) bool {
	for _, r := range value {
		if r == 0x7f {
			return true
		}
		if r < 0x20 {
			if allowNewline && (r == '\n' || r == '\t' || r == '\r') {
				continue
			}
			return true
		}
	}
	return false
}
