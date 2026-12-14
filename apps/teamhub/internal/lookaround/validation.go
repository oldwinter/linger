package lookaround

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

var (
	repoSegmentPattern  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`)
	scopeChannelPattern = regexp.MustCompile(`^[#@]?[A-Za-z0-9][A-Za-z0-9._:/#-]{0,127}$`)
	dedupeKeyPattern    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,199}$`)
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
	// MaxFocusPromptRunes caps the length of an Agent's Look Around focus_prompt.
	MaxFocusPromptRunes = 1000
)

var (
	validSuggestionCategories = [...]string{
		string(api.LookAroundSuggestionCategoryPrReview),
		string(api.LookAroundSuggestionCategoryCiFailure),
		string(api.LookAroundSuggestionCategoryIssueTriage),
		string(api.LookAroundSuggestionCategoryStaleBranch),
		string(api.LookAroundSuggestionCategoryCodeHealth),
		string(api.LookAroundSuggestionCategoryChannelFollowup),
		string(api.LookAroundSuggestionCategoryGeneral),
	}

	validSuggestionPriorities = [...]string{
		string(api.LookAroundSuggestionPriorityLow),
		string(api.LookAroundSuggestionPriorityMedium),
		string(api.LookAroundSuggestionPriorityHigh),
		string(api.LookAroundSuggestionPriorityUrgent),
	}
)

// ValidSuggestionCategories returns a copy of the canonical Look Around
// suggestion categories in OpenAPI contract order.
func ValidSuggestionCategories() []string {
	out := make([]string, len(validSuggestionCategories))
	copy(out, validSuggestionCategories[:])
	return out
}

// ValidSuggestionPriorities returns a copy of the canonical Look Around
// suggestion priorities in OpenAPI contract order.
func ValidSuggestionPriorities() []string {
	out := make([]string, len(validSuggestionPriorities))
	copy(out, validSuggestionPriorities[:])
	return out
}

// IsValidSuggestionCategory reports whether category is a supported Look Around
// suggestion category.
func IsValidSuggestionCategory(category string) bool {
	return slices.Contains(validSuggestionCategories[:], category)
}

// IsValidSuggestionPriority reports whether priority is a supported Look Around
// suggestion priority.
func IsValidSuggestionPriority(priority string) bool {
	return slices.Contains(validSuggestionPriorities[:], priority)
}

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
// watch targets for a Look Around configuration. Entries must be strict
// repository or channel identifiers rather than free-form natural language.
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
		if err := validateScopeEntry(value, field); err != nil {
			return nil, err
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

func validateScopeEntry(value, field string) error {
	switch field {
	case "scope_repos":
		if isValidScopeRepo(value) {
			return nil
		}
		return fmt.Errorf("%w: %s entries must be owner/repo identifiers or credential-free repository URLs", ErrInvalid, field)
	case "scope_channels":
		if scopeChannelPattern.MatchString(value) {
			return nil
		}
		return fmt.Errorf("%w: %s entries must be valid channel identifiers without whitespace or prompt text", ErrInvalid, field)
	default:
		if scopeChannelPattern.MatchString(value) {
			return nil
		}
		return fmt.Errorf("%w: invalid entry in %s", ErrInvalid, field)
	}
}

func isValidScopeRepo(value string) bool {
	if strings.Contains(value, "://") {
		parsed, err := url.Parse(value)
		if err != nil || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
			return false
		}
		scheme := strings.ToLower(parsed.Scheme)
		if (scheme != "https" && scheme != "http") || strings.TrimSpace(parsed.Host) == "" || strings.ContainsAny(parsed.Host, " \t") {
			return false
		}
		lower := strings.ToLower(value)
		for _, marker := range embeddedTokenMarkers {
			if strings.Contains(lower, marker) {
				return false
			}
		}
		path := strings.Trim(parsed.Path, "/")
		return isValidRepoSlug(path)
	}
	return isValidRepoSlug(value)
}

func isValidRepoSlug(slug string) bool {
	parts := strings.Split(slug, "/")
	if len(parts) < 2 || len(parts) > 4 {
		return false
	}
	for _, part := range parts {
		if part == "." || part == ".." || !repoSegmentPattern.MatchString(part) {
			return false
		}
	}
	return true
}

// ValidateFocusPrompt trims and validates an optional Look Around focus prompt.
// It normalizes CRLF to LF, rejects control characters other than newline/tab,
// and enforces MaxFocusPromptRunes.
func ValidateFocusPrompt(raw string) (string, error) {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	trimmed := strings.TrimSpace(normalized)
	if trimmed == "" {
		return "", nil
	}
	if utf8.RuneCountInString(trimmed) > MaxFocusPromptRunes {
		return "", fmt.Errorf("%w: focus_prompt must be at most %d characters", ErrInvalid, MaxFocusPromptRunes)
	}
	if hasControlChar(trimmed, true) || strings.ContainsAny(trimmed, "\r\u2028\u2029") {
		return "", fmt.Errorf("%w: focus_prompt contains unsupported control characters", ErrInvalid)
	}
	return trimmed, nil
}

// ValidateDedupeKey ensures an explicit suggestion dedupe_key uses a strict
// identifier character set and cannot carry free-form prompt text.
func ValidateDedupeKey(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if hasControlChar(trimmed, false) || !dedupeKeyPattern.MatchString(trimmed) {
		return "", fmt.Errorf("%w: dedupe_key must be a compact identifier using letters, digits, or . _ : / # -", ErrInvalid)
	}
	return trimmed, nil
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

// DeriveDedupeKey normalizes an explicit dedupe key or computes a canonical
// URL/title dedupe key (`link:<host>/<canonical-path>` or `title:<normalized>`).
func DeriveDedupeKey(rawKey, title, sourceURL string) string {
	trimmed := strings.TrimSpace(rawKey)
	if trimmed != "" {
		if utf8.RuneCountInString(trimmed) > 200 {
			return string([]rune(trimmed)[:200])
		}
		return trimmed
	}
	if canonical := CanonicalDedupeKey(title, sourceURL); canonical != "" {
		return canonical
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

type normalizedSuggestion struct {
	Title     string
	Summary   string
	Rationale string
	Category  string
	Priority  string
	DedupeKey string
	SourceURL string
}

func normalizeSuggestionCreate(req api.AgentLookAroundSuggestionCreateRequest) (normalizedSuggestion, error) {
	title := strings.TrimSpace(req.Title)
	summary := strings.TrimSpace(req.Summary)
	if title == "" || utf8.RuneCountInString(title) > MaxSuggestionTitleRunes || hasControlChar(title, false) {
		return normalizedSuggestion{}, fmt.Errorf("%w: title must be 1-%d characters without control characters", ErrInvalid, MaxSuggestionTitleRunes)
	}
	if summary == "" || utf8.RuneCountInString(summary) > 2000 || hasControlChar(summary, true) {
		return normalizedSuggestion{}, fmt.Errorf("%w: summary must be 1-2000 characters", ErrInvalid)
	}
	rationale := ""
	if req.Rationale != nil {
		rationale = strings.TrimSpace(*req.Rationale)
		if utf8.RuneCountInString(rationale) > MaxSuggestionWhyRunes || hasControlChar(rationale, true) {
			return normalizedSuggestion{}, fmt.Errorf("%w: rationale must be at most %d characters", ErrInvalid, MaxSuggestionWhyRunes)
		}
	}
	category := string(api.LookAroundSuggestionCategoryGeneral)
	if req.Category != nil && strings.TrimSpace(string(*req.Category)) != "" {
		category = strings.TrimSpace(string(*req.Category))
		if !IsValidSuggestionCategory(category) {
			return normalizedSuggestion{}, fmt.Errorf("%w: unsupported category %q", ErrInvalid, category)
		}
	}
	priority := string(api.LookAroundSuggestionPriorityMedium)
	if req.Priority != nil && strings.TrimSpace(string(*req.Priority)) != "" {
		priority = strings.TrimSpace(string(*req.Priority))
		if !IsValidSuggestionPriority(priority) {
			return normalizedSuggestion{}, fmt.Errorf("%w: unsupported priority %q", ErrInvalid, priority)
		}
	}
	sourceURL := ""
	if req.SourceUrl != nil {
		validatedURL, err := ValidateSourceURL(*req.SourceUrl)
		if err != nil {
			return normalizedSuggestion{}, err
		}
		sourceURL = validatedURL
	}
	rawDedupe := ""
	if req.DedupeKey != nil {
		validatedDedupe, dedupeErr := ValidateDedupeKey(*req.DedupeKey)
		if dedupeErr != nil {
			return normalizedSuggestion{}, dedupeErr
		}
		rawDedupe = validatedDedupe
	}
	if err := ScanSuggestionForSecrets(title, summary, rationale, rawDedupe, sourceURL); err != nil {
		return normalizedSuggestion{}, err
	}
	return normalizedSuggestion{
		Title:     title,
		Summary:   summary,
		Rationale: rationale,
		Category:  category,
		Priority:  priority,
		DedupeKey: DeriveDedupeKey(rawDedupe, title, sourceURL),
		SourceURL: sourceURL,
	}, nil
}
