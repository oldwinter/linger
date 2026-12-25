package provider

import (
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

const (
	// DefaultQuotaBackoff is the conservative reset backoff applied when a
	// quota or rate-limit failure does not contain a parseable reset timestamp.
	DefaultQuotaBackoff = 30 * time.Minute
	// MinQuotaBackoff prevents zero or negative cooldown durations caused by
	// clock skew or stale timestamps.
	MinQuotaBackoff = 1 * time.Minute
	// MaxQuotaBackoff caps parsed reset timestamps so a malformed future date
	// cannot wedge an account profile indefinitely.
	MaxQuotaBackoff = 7 * 24 * time.Hour
)

// IsSubscriptionRuntime reports whether runtime is a subscription-backed CLI
// runtime subject to single-account quota cooldown tracking.
func IsSubscriptionRuntime(runtime string) bool {
	switch strings.ToLower(strings.TrimSpace(runtime)) {
	case "claude", "codex", "antigravity", "gemini", "cursor", "opencode", "hermes", "dsh":
		return true
	default:
		return false
	}
}

// QuotaLimitEvent describes a classified subscription quota or rate-limit
// failure, including its resolved reset timestamp and failover status.
type QuotaLimitEvent struct {
	antigravitySubject   string
	Runtime              string    `json:"runtime"`
	ProfileID            string    `json:"profile_id,omitempty"`
	AccountEmail         string    `json:"account_email,omitempty"`
	AccountIdentityKnown bool      `json:"-"`
	ModelBucket          string    `json:"model_bucket,omitempty"`
	ResetsAt             time.Time `json:"resets_at"`
	ParsedResetTime      bool      `json:"parsed_reset_time"`
	RawMessage           string    `json:"raw_message"`
	FallbackAvailable    bool      `json:"fallback_available"`
}

var (
	quotaMessageIndicators = []string{
		"usage limit reached",
		"usage limit exceeded",
		"usage_limit_reached",
		"usage_limit_exceeded",
		"claude ai usage limit",
		"claude code continues",
		"codex usage resets",
		"hit your limit",
		"5-hour limit",
		"5 hour limit",
		"weekly limit",
		"session limit reached",
		"spending cap reached",
		"monthly limit reached",
		"fast requests limit",
		"out of extra usage",
		"your limit will reset",
		"rate limit exceeded",
		"rate_limit_exceeded",
		"rate-limit exceeded",
		"rate limited",
		"rate-limited",
		"too many requests",
		"quota exceeded",
		"quota_exceeded",
		"quota reached",
		"individual quota reached",
		"quota has been reached",
		"quota limit reached",
		"quota exhausted",
		"daily quota reached",
		"weekly quota reached",
		"monthly quota reached",
		"quota limit",
		"subscription quota resets",
		"insufficient_quota",
		"insufficient quota",
		"resource_exhausted",
		"resource exhausted",
		"billing hard limit",
		"overloaded_error",
	}

	http429IndicatorPattern = regexp.MustCompile(`(?i)\b(?:http(?:/[0-9.]+)?|status(?:\s+code)?|error|code)\s*[:=]?\s*429\b|\b429\s+too\s+many\s+requests\b`)
	retryAfterHeaderPattern = regexp.MustCompile(`(?i)\bretry[-_\s]?after\s*[:=]\s*([^\r\n;]+)`)

	// ISO-8601 / RFC3339 timestamps such as 2026-12-04T20:00:00Z, 2026-12-04T20:00:00+08:00, or 2026-12-04 20:00:00 UTC.
	isoTimestampPattern = regexp.MustCompile(`\b(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}|\s+[A-Z]{2,5}))\b`)

	// Explicit JSON or key-value reset epoch timestamps or relative reset seconds.
	unixResetEpochPattern   = regexp.MustCompile(`(?i)(?:resets?_?at|reset_?timestamp)\s*["']?\s*[:=]\s*["']?(\d{10,13})\b`)
	resetInSecondsPattern   = regexp.MustCompile(`(?i)(?:resets?_?in_?seconds|retry_?after_?seconds?)\s*["']?\s*[:=]\s*["']?(\d{1,7})\b`)
	relativeDurationPattern = regexp.MustCompile(`(?i)\b(?:resets?\s+in|try\s+again\s+in|retry\s+in|available\s+in|wait(?:\s+for)?|continue(?:s)?\s+in|in)\s+(\d+\s*(?:days?|hours?|hrs?|hr|minutes?|mins?|min|seconds?|secs?|sec|d|h|m|s)(?:(?:[\s,]+(?:and\s+)?)?\d+\s*(?:days?|hours?|hrs?|hr|minutes?|mins?|min|seconds?|secs?|sec|d|h|m|s))*)\b`)
	durationUnitPattern     = regexp.MustCompile(`(?i)(\d+)\s*(days?|hours?|hrs?|hr|minutes?|mins?|min|seconds?|secs?|sec|d|h|m|s)`)

	// Month-day with optional year and clock time, e.g. "Dec 5 at 2:30pm UTC" or "Dec 5, 2026, 5pm (America/Los_Angeles)".
	monthDayTimePattern = regexp.MustCompile(`(?i)\b(?:resets?(?:\s+on)?|continues?(?:\s+on)?|try\s+again(?:\s+on)?|until)?\s*(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?(?:(?:,?\s*(?:at\s+)?|\s+)(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?(?:\s*(?:\(([A-Za-z0-9_/+ -]{2,40})\)|([A-Z]{2,5})))?`)

	// Clock time preceded by a reset/retry/continue cue, e.g. "resets at 5pm UTC", "try again at 17:30 (America/New_York)".
	clockTimePattern = regexp.MustCompile(`(?i)\b(?:resets?|continues?|try\s+again|available|retry|until)(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*(?:\(([A-Za-z0-9_/+ -]{2,40})\)|([A-Z]{2,5})))?`)
)

var quotaTimezoneOffsets = map[string]int{
	"UTC":  0,
	"GMT":  0,
	"Z":    0,
	"EST":  -5 * 3600,
	"EDT":  -4 * 3600,
	"CST":  -6 * 3600,
	"CDT":  -5 * 3600,
	"MST":  -7 * 3600,
	"MDT":  -6 * 3600,
	"PST":  -8 * 3600,
	"PDT":  -7 * 3600,
	"CET":  1 * 3600,
	"CEST": 2 * 3600,
	"BST":  1 * 3600,
	"IST":  5*3600 + 30*60,
	"JST":  9 * 3600,
	"KST":  9 * 3600,
	"SGT":  8 * 3600,
	"HKT":  8 * 3600,
	"AEST": 10 * 3600,
	"AEDT": 11 * 3600,
}

var quotaMonthLookup = map[string]time.Month{
	"jan": time.January, "january": time.January,
	"feb": time.February, "february": time.February,
	"mar": time.March, "march": time.March,
	"apr": time.April, "april": time.April,
	"may": time.May,
	"jun": time.June, "june": time.June,
	"jul": time.July, "july": time.July,
	"aug": time.August, "august": time.August,
	"sep": time.September, "sept": time.September, "september": time.September,
	"oct": time.October, "october": time.October,
	"nov": time.November, "november": time.November,
	"dec": time.December, "december": time.December,
}

// ClassifyQuotaLimit inspects structured runtime diagnostics and error output
// to detect subscription quota or rate-limit exhaustion. Normal build, syntax,
// or tool errors return ok=false. When a quota limit is detected without a
// parseable reset timestamp, ResetsAt falls back to now + DefaultQuotaBackoff.
func ClassifyQuotaLimit(
	runtime, profileID, rawMessage string,
	diagnostics native.RuntimeFailureDiagnostics,
	now time.Time,
) (QuotaLimitEvent, bool) {
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	if !isQuotaLimitSignal(rawMessage, diagnostics) {
		return QuotaLimitEvent{}, false
	}
	resetsAt, parsed := ParseQuotaResetTime(rawMessage, now)
	if !parsed {
		resetsAt = now.Add(DefaultQuotaBackoff).UTC()
	}
	sanitized := FormatFailureDetail(rawMessage, diagnostics)
	return QuotaLimitEvent{
		Runtime:         strings.ToLower(strings.TrimSpace(runtime)),
		ProfileID:       strings.TrimSpace(profileID),
		ResetsAt:        resetsAt.UTC(),
		ParsedResetTime: parsed,
		RawMessage:      sanitized,
	}, true
}

func isQuotaLimitSignal(rawMessage string, diagnostics native.RuntimeFailureDiagnostics) bool {
	if diagnostics.StatusCode != nil && (*diagnostics.StatusCode == 429 || *diagnostics.StatusCode == 402) {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(diagnostics.Code)) {
	case "usagelimitexceeded", "rate_limit_exceeded", "ratelimitexceeded",
		"quota_exceeded", "quotaexceeded", "rate_limited", "ratelimited",
		"resource_exhausted", "resourceexhausted", "insufficient_quota":
		return true
	}
	normalized := strings.ToLower(strings.TrimSpace(rawMessage))
	if normalized == "" {
		return false
	}
	for _, indicator := range quotaMessageIndicators {
		if strings.Contains(normalized, indicator) {
			return true
		}
	}
	if http429IndicatorPattern.MatchString(rawMessage) {
		return true
	}
	if retryAfterHeaderPattern.MatchString(rawMessage) &&
		(strings.Contains(normalized, "rate") || strings.Contains(normalized, "quota") ||
			strings.Contains(normalized, "limit") || strings.Contains(normalized, "429") ||
			strings.Contains(normalized, "too many")) {
		return true
	}
	return false
}

// ParseQuotaResetTime extracts a reset timestamp from provider error messages
// across HTTP Retry-After headers, ISO-8601 timestamps, Unix reset epochs,
// relative durations, and clock/calendar expressions. The returned timestamp is
// always normalized to UTC and clamped to [now+MinQuotaBackoff, now+MaxQuotaBackoff].
func ParseQuotaResetTime(message string, now time.Time) (time.Time, bool) {
	if strings.TrimSpace(message) == "" {
		return time.Time{}, false
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	redacted := redact.Text(message)

	if ts, ok := parseRetryAfter(redacted, now); ok {
		return clampQuotaReset(ts, now), true
	}
	if ts, ok := parseResetInSeconds(redacted, now); ok {
		return clampQuotaReset(ts, now), true
	}
	if ts, ok := parseUnixResetEpoch(redacted, now); ok {
		return clampQuotaReset(ts, now), true
	}
	if ts, ok := parseISOTimestamp(redacted); ok {
		return clampQuotaReset(ts, now), true
	}
	if ts, ok := parseRelativeDuration(redacted, now); ok {
		return clampQuotaReset(ts, now), true
	}
	if ts, ok := parseMonthDayClock(redacted, now); ok {
		return clampQuotaReset(ts, now), true
	}
	if ts, ok := parseBareClockTime(redacted, now); ok {
		return clampQuotaReset(ts, now), true
	}
	return time.Time{}, false
}

func parseRetryAfter(message string, now time.Time) (time.Time, bool) {
	match := retryAfterHeaderPattern.FindStringSubmatch(message)
	if len(match) < 2 {
		return time.Time{}, false
	}
	raw := strings.TrimSpace(strings.Trim(match[1], `"'.,)`))
	if raw == "" {
		return time.Time{}, false
	}
	// Strip optional trailing "s" or "sec" for numeric seconds.
	trimmedSec := strings.TrimSpace(strings.TrimSuffix(strings.TrimSuffix(strings.ToLower(raw), "seconds"), "sec"))
	trimmedSec = strings.TrimSpace(strings.TrimSuffix(trimmedSec, "s"))
	if secs, err := strconv.ParseInt(trimmedSec, 10, 64); err == nil && secs > 0 {
		return now.Add(time.Duration(secs) * time.Second).UTC(), true
	}
	if parsed, err := http.ParseTime(raw); err == nil {
		return parsed.UTC(), true
	}
	for _, layout := range []string{time.RFC1123Z, time.RFC1123, time.RFC850, time.ANSIC} {
		if parsed, err := time.Parse(layout, raw); err == nil {
			return parsed.UTC(), true
		}
	}
	return time.Time{}, false
}

func parseResetInSeconds(message string, now time.Time) (time.Time, bool) {
	match := resetInSecondsPattern.FindStringSubmatch(message)
	if len(match) < 2 {
		return time.Time{}, false
	}
	secs, err := strconv.ParseInt(match[1], 10, 64)
	if err != nil || secs <= 0 {
		return time.Time{}, false
	}
	return now.Add(time.Duration(secs) * time.Second).UTC(), true
}

func parseUnixResetEpoch(message string, now time.Time) (time.Time, bool) {
	match := unixResetEpochPattern.FindStringSubmatch(message)
	if len(match) < 2 {
		return time.Time{}, false
	}
	raw := match[1]
	value, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || value <= 0 {
		return time.Time{}, false
	}
	var parsed time.Time
	if len(raw) >= 13 {
		parsed = time.UnixMilli(value).UTC()
	} else {
		parsed = time.Unix(value, 0).UTC()
	}
	if parsed.Before(now.Add(-24 * time.Hour)) {
		return time.Time{}, false
	}
	return parsed, true
}

func parseISOTimestamp(message string) (time.Time, bool) {
	match := isoTimestampPattern.FindStringSubmatch(message)
	if len(match) < 2 {
		return time.Time{}, false
	}
	candidate := strings.TrimSpace(match[1])
	for _, layout := range []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02T15:04:05-0700",
		"2006-01-02T15:04Z07:00",
		"2006-01-02 15:04:05 MST",
		"2006-01-02 15:04 MST",
		"2006-01-02 15:04:05Z07:00",
	} {
		if parsed, err := time.Parse(layout, candidate); err == nil {
			return parsed.UTC(), true
		}
	}
	// Handle space-separated named timezone abbreviations known to quotaTimezoneOffsets.
	parts := strings.Fields(candidate)
	if len(parts) == 3 {
		if loc, ok := resolveQuotaTimezone(parts[2]); ok {
			for _, layout := range []string{"2006-01-02 15:04:05", "2006-01-02 15:04"} {
				if parsed, err := time.ParseInLocation(layout, parts[0]+" "+parts[1], loc); err == nil {
					return parsed.UTC(), true
				}
			}
		}
	}
	return time.Time{}, false
}

func parseRelativeDuration(message string, now time.Time) (time.Time, bool) {
	match := relativeDurationPattern.FindStringSubmatch(message)
	if len(match) < 2 {
		return time.Time{}, false
	}
	submatches := durationUnitPattern.FindAllStringSubmatch(match[1], -1)
	if len(submatches) == 0 {
		return time.Time{}, false
	}
	var total time.Duration
	for _, unit := range submatches {
		qty, err := strconv.ParseInt(unit[1], 10, 64)
		if err != nil || qty <= 0 {
			continue
		}
		switch strings.ToLower(unit[2]) {
		case "d", "day", "days":
			total += time.Duration(qty) * 24 * time.Hour
		case "h", "hr", "hrs", "hour", "hours":
			total += time.Duration(qty) * time.Hour
		case "m", "min", "mins", "minute", "minutes":
			total += time.Duration(qty) * time.Minute
		case "s", "sec", "secs", "second", "seconds":
			total += time.Duration(qty) * time.Second
		}
	}
	if total <= 0 {
		return time.Time{}, false
	}
	return now.Add(total).UTC(), true
}

func parseMonthDayClock(message string, now time.Time) (time.Time, bool) {
	match := monthDayTimePattern.FindStringSubmatch(message)
	if len(match) < 9 {
		return time.Time{}, false
	}
	// Require a time or explicit cue so random prose dates aren't treated as reset times.
	if match[4] == "" && !strings.Contains(strings.ToLower(match[0]), "reset") && !strings.Contains(strings.ToLower(match[0]), "until") {
		return time.Time{}, false
	}
	month, ok := quotaMonthLookup[strings.ToLower(match[1])]
	if !ok {
		return time.Time{}, false
	}
	day, err := strconv.Atoi(match[2])
	if err != nil || day < 1 || day > 31 {
		return time.Time{}, false
	}
	loc := time.UTC
	if tzName := firstNonEmpty(match[7], match[8]); tzName != "" {
		if resolved, ok := resolveQuotaTimezone(tzName); ok {
			loc = resolved
		}
	}
	nowInLoc := now.In(loc)
	year := nowInLoc.Year()
	explicitYear := false
	if match[3] != "" {
		if parsedYear, err := strconv.Atoi(match[3]); err == nil && parsedYear >= 2020 && parsedYear <= 2100 {
			year = parsedYear
			explicitYear = true
		}
	}
	hour, minute := 0, 0
	if match[4] != "" {
		h, m, valid := parseClockHourMinute(match[4], match[5], match[6])
		if !valid {
			return time.Time{}, false
		}
		hour, minute = h, m
	}
	candidate := time.Date(year, month, day, hour, minute, 0, 0, loc)
	if !explicitYear && !candidate.After(nowInLoc) {
		candidate = time.Date(year+1, month, day, hour, minute, 0, 0, loc)
	}
	return candidate.UTC(), true
}

func parseBareClockTime(message string, now time.Time) (time.Time, bool) {
	match := clockTimePattern.FindStringSubmatch(message)
	if len(match) < 6 {
		return time.Time{}, false
	}
	// Require either minutes or am/pm so numbers like "retry 3" don't match as 3:00.
	if match[2] == "" && match[3] == "" {
		return time.Time{}, false
	}
	hour, minute, valid := parseClockHourMinute(match[1], match[2], match[3])
	if !valid {
		return time.Time{}, false
	}
	loc := time.UTC
	if tzName := firstNonEmpty(match[4], match[5]); tzName != "" {
		if resolved, ok := resolveQuotaTimezone(tzName); ok {
			loc = resolved
		}
	}
	nowInLoc := now.In(loc)
	candidate := time.Date(nowInLoc.Year(), nowInLoc.Month(), nowInLoc.Day(), hour, minute, 0, 0, loc)
	if !candidate.After(nowInLoc) {
		candidate = candidate.AddDate(0, 0, 1)
	}
	return candidate.UTC(), true
}

func parseClockHourMinute(rawHour, rawMinute, meridiem string) (int, int, bool) {
	hour, err := strconv.Atoi(rawHour)
	if err != nil {
		return 0, 0, false
	}
	minute := 0
	if rawMinute != "" {
		minute, err = strconv.Atoi(rawMinute)
		if err != nil || minute < 0 || minute > 59 {
			return 0, 0, false
		}
	}
	switch strings.ToLower(strings.TrimSpace(meridiem)) {
	case "am":
		if hour < 1 || hour > 12 {
			return 0, 0, false
		}
		if hour == 12 {
			hour = 0
		}
	case "pm":
		if hour < 1 || hour > 12 {
			return 0, 0, false
		}
		if hour != 12 {
			hour += 12
		}
	case "":
		if hour < 0 || hour > 23 {
			return 0, 0, false
		}
	default:
		return 0, 0, false
	}
	return hour, minute, true
}

func resolveQuotaTimezone(raw string) (*time.Location, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, false
	}
	if offset, ok := quotaTimezoneOffsets[strings.ToUpper(trimmed)]; ok {
		return time.FixedZone(strings.ToUpper(trimmed), offset), true
	}
	if loc, err := time.LoadLocation(trimmed); err == nil {
		return loc, true
	}
	return nil, false
}

func clampQuotaReset(candidate, now time.Time) time.Time {
	candidate = candidate.UTC()
	minReset := now.UTC().Add(MinQuotaBackoff)
	maxReset := now.UTC().Add(MaxQuotaBackoff)
	if candidate.Before(minReset) {
		return minReset
	}
	if candidate.After(maxReset) {
		return maxReset
	}
	return candidate
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

// FormatQuotaWaitReason builds a concise, user-facing waiting explanation for
// a subscription quota reset event.
func FormatQuotaWaitReason(runtime string, resetsAt time.Time) string {
	label := subscriptionRuntimeDisplayName(runtime)
	return fmt.Sprintf("%s subscription quota resets at %s", label, resetsAt.UTC().Format(time.RFC3339))
}

func subscriptionRuntimeDisplayName(runtime string) string {
	switch strings.ToLower(strings.TrimSpace(runtime)) {
	case "claude":
		return "Claude"
	case "codex":
		return "Codex"
	case "antigravity":
		return "Antigravity"
	case "gemini":
		return "Gemini"
	case "cursor":
		return "Cursor"
	case "opencode":
		return "OpenCode"
	case "hermes":
		return "Hermes"
	case "dsh":
		return "DeepSeek Harness"
	default:
		trimmed := strings.TrimSpace(runtime)
		if trimmed == "" {
			return "Subscription"
		}
		return strings.ToUpper(trimmed[:1]) + trimmed[1:]
	}
}
