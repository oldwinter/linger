package reminder

import (
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"
	"time"
	_ "time/tzdata"
	"unicode"
	"unicode/utf8"
)

var (
	clockPattern         = regexp.MustCompile(`^(?:[01][0-9]|2[0-3]):[0-5][0-9]$`)
	modelOverridePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,127}$`)
	waitEventKindPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._:-]{0,63}$`)
	githubRunURLPattern  = regexp.MustCompile(`^https?://(?:www\.)?github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/actions/runs/([0-9]+)(?:/.*)?(?:\?.*)?(?:#.*)?$`)
	githubRunKeyPattern  = regexp.MustCompile(`^([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)#run:([0-9]+)$`)
)

const (
	minMissedRunGraceMinutes = 1
	maxMissedRunGraceMinutes = 7 * 24 * 60
)

var weekdayIndex = map[string]time.Weekday{
	"sunday":    time.Sunday,
	"monday":    time.Monday,
	"tuesday":   time.Tuesday,
	"wednesday": time.Wednesday,
	"thursday":  time.Thursday,
	"friday":    time.Friday,
	"saturday":  time.Saturday,
}

func hasInvalidRoutineText(value string) bool {
	return !utf8.ValidString(value) || strings.ContainsRune(value, '\x00')
}

func isValidRoutineID(value string) bool {
	if value == "" || utf8.RuneCountInString(value) > 128 || !utf8.ValidString(value) {
		return false
	}
	for _, r := range value {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return false
		}
	}
	return true
}

func normalizeName(value string) (string, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" || hasInvalidRoutineText(trimmed) || utf8.RuneCountInString(trimmed) > maxNameRunes {
		return "", ErrInvalid
	}
	return trimmed, nil
}

func normalizePrompt(value string) (string, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" || hasInvalidRoutineText(trimmed) || utf8.RuneCountInString(trimmed) > maxPromptRunes {
		return "", ErrInvalid
	}
	return trimmed, nil
}

func normalizeModelOverride(value *string) (*string, error) {
	if value == nil {
		return nil, nil
	}
	trimmed := strings.TrimSpace(*value)
	if trimmed == "" || !modelOverridePattern.MatchString(trimmed) {
		return nil, ErrModelOverrideInvalid
	}
	return &trimmed, nil
}

// The optional shell runner also processes pre-existing server-side commands.
func normalizeStoredPrecheckCommand(value *string) (*string, error) {
	if value == nil {
		return nil, nil
	}
	trimmed := strings.TrimSpace(*value)
	if trimmed == "" || utf8.RuneCountInString(trimmed) > 1000 || hasInvalidRoutineText(*value) || strings.ContainsAny(*value, "\r\n") {
		return nil, ErrPrecheckInvalid
	}
	return &trimmed, nil
}

func normalizePrecheckCommand(value *string) (*string, error) {
	trimmed, err := normalizeStoredPrecheckCommand(value)
	if err != nil || trimmed == nil {
		return nil, err
	}
	if len(*trimmed) > 1000 || strings.ContainsAny(*trimmed, "\u2018\u2019\u201c\u201d") {
		return nil, ErrPrecheckInvalid
	}
	if err := validatePrecheckPolicy(*trimmed); err != nil {
		return nil, err
	}
	return trimmed, nil
}

// Mirror the daemon's shell-free syntax before storing a precheck. Workspace
// path resolution and executable-specific flag checks stay on the Computer.
func validatePrecheckPolicy(raw string) error {
	if strings.Contains(raw, "$(") || strings.ContainsRune(raw, '`') {
		return ErrPrecheckInvalid
	}
	var args []string
	clauses := 0
	for len(raw) > 0 {
		raw = strings.TrimLeft(raw, " \t")
		if raw == "" {
			break
		}
		switch raw[0] {
		case ';', '&', '|':
			if !readOnlyPrecheckClause(args) {
				return ErrPrecheckInvalid
			}
			clauses++
			if clauses >= 16 {
				return ErrPrecheckInvalid
			}
			args = nil
			if raw[0] == ';' {
				raw = raw[1:]
			} else if strings.HasPrefix(raw, "&&") || strings.HasPrefix(raw, "||") {
				raw = raw[2:]
			} else {
				return ErrPrecheckInvalid
			}
			continue
		}
		var word strings.Builder
		redirect := ""
		for _, op := range []string{"2>&1", "2>/dev/null"} {
			if strings.HasPrefix(raw, op) && (len(raw) == len(op) || strings.ContainsRune(" \t;|&", rune(raw[len(op)]))) {
				redirect = op
				break
			}
		}
		if redirect != "" {
			word.WriteString(redirect)
			raw = raw[len(redirect):]
		} else {
			for len(raw) > 0 && !strings.ContainsRune(" \t;|&", rune(raw[0])) {
				ch := raw[0]
				raw = raw[1:]
				switch ch {
				case '\'':
					literal, rest, ok := strings.Cut(raw, "'")
					if !ok {
						return ErrPrecheckInvalid
					}
					word.WriteString(literal)
					raw = rest
				case '"', '<', '>', '$', '(', ')', '{', '}', '\\', '*', '?', '#':
					return ErrPrecheckInvalid
				case '[', ']', '!':
					if word.Len() != 0 {
						return ErrPrecheckInvalid
					}
					word.WriteByte(ch)
					if ch == '!' && strings.HasPrefix(raw, "=") {
						word.WriteByte('=')
						raw = raw[1:]
					}
					if len(raw) > 0 && !strings.ContainsRune(" \t;|&", rune(raw[0])) {
						return ErrPrecheckInvalid
					}
				case '~':
					if word.Len() == 0 || strings.HasSuffix(word.String(), "=") {
						return ErrPrecheckInvalid
					}
					word.WriteByte(ch)
				default:
					if ch < 32 || ch == 127 {
						return ErrPrecheckInvalid
					}
					word.WriteByte(ch)
				}
			}
		}
		args = append(args, word.String())
	}
	if !readOnlyPrecheckClause(args) {
		return ErrPrecheckInvalid
	}
	return nil
}

func readOnlyPrecheckClause(argv []string) bool {
	if len(argv) == 0 {
		return false
	}
	program, args := argv[0], argv[1:]
	if len(args) > 0 && (args[len(args)-1] == "2>&1" || args[len(args)-1] == "2>/dev/null") {
		args = args[:len(args)-1]
	}
	for _, arg := range args {
		if arg == "2>&1" || arg == "2>/dev/null" {
			return false
		}
	}
	switch program {
	case "true", "false":
		return len(args) == 0
	case "ls", "stat", "test", "jq":
		return true
	case "[":
		return len(args) > 0 && args[len(args)-1] == "]"
	case "git":
		for len(args) > 0 && args[0] == "-C" {
			if len(args) < 3 {
				return false
			}
			args = args[2:]
		}
		return len(args) > 0 && slices.Contains([]string{"status", "diff", "show", "log", "rev-parse", "ls-files", "ls-tree", "show-ref", "describe", "grep", "blame", "rev-list", "merge-base", "shortlog", "cat-file"}, args[0])
	case "gh":
		if len(args) < 2 {
			return false
		}
		switch args[0] {
		case "pr":
			return slices.Contains([]string{"list", "view", "checks", "diff", "status"}, args[1])
		case "issue":
			return slices.Contains([]string{"list", "view", "status"}, args[1])
		case "run", "workflow", "release", "repo":
			return args[1] == "list" || args[1] == "view"
		case "search":
			return slices.Contains([]string{"prs", "issues", "repos", "code", "commits"}, args[1])
		}
	case "teamhub":
		if len(args) < 2 {
			return false
		}
		for _, verb := range args[1:min(3, len(args))] {
			if verb == "suggest" {
				return false
			}
		}
		return slices.Contains([]string{"list", "get", "show", "view", "search", "read", "status", "history", "query", "peek", "inspect"}, args[1])
	}
	return false
}

func normalizeReasoningEffortOverride(value *string) (*string, error) {
	if value == nil {
		return nil, nil
	}
	trimmed := strings.ToLower(strings.TrimSpace(*value))
	switch trimmed {
	case ReasoningEffortLow, ReasoningEffortMedium, ReasoningEffortHigh, ReasoningEffortXHigh:
		return &trimmed, nil
	default:
		return nil, ErrReasoningEffortInvalid
	}
}

func normalizeWorkItemID(value *string) (*string, error) {
	if value == nil {
		return nil, nil
	}
	trimmed := strings.TrimSpace(*value)
	if trimmed == "" || utf8.RuneCountInString(trimmed) > 128 {
		return nil, ErrInvalid
	}
	for _, r := range trimmed {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return nil, ErrInvalid
		}
	}
	return &trimmed, nil
}

func normalizeMissedRunGraceMinutes(value *int) (*int, error) {
	if value == nil {
		return nil, nil
	}
	if *value < minMissedRunGraceMinutes || *value > maxMissedRunGraceMinutes {
		return nil, ErrMissedRunGraceInvalid
	}
	v := *value
	return &v, nil
}

func normalizeRunsInMode(value *string) (string, error) {
	if value == nil {
		return RunsInRoom, nil
	}
	trimmed := strings.ToLower(strings.TrimSpace(*value))
	if trimmed == "" {
		return RunsInRoom, nil
	}
	switch trimmed {
	case RunsInRoom, RunsInNewThread, RunsInFreshSession:
		return trimmed, nil
	default:
		return "", ErrOrchestrationModeInvalid
	}
}

func normalizeResultsToMode(value *string) (string, error) {
	if value == nil {
		return ResultsToRoom, nil
	}
	trimmed := strings.ToLower(strings.TrimSpace(*value))
	if trimmed == "" {
		return ResultsToRoom, nil
	}
	switch trimmed {
	case ResultsToRoom, ResultsToThread, ResultsToNone, ResultsToExternalChannel, ResultsToLinearIssue:
		return trimmed, nil
	default:
		return "", ErrOrchestrationModeInvalid
	}
}

// IsExternalResultsToMode reports whether mode delivers Run output to an
// external destination outside Linger Rooms.
func IsExternalResultsToMode(mode string) bool {
	return mode == ResultsToExternalChannel || mode == ResultsToLinearIssue
}

// ValidateOrchestrationCombination rejects invalid combinations of runs_in_mode,
// results_to_mode, and mention_actor_id.
func ValidateOrchestrationCombination(runsInMode, resultsToMode string, hasMention bool) error {
	if runsInMode == "" {
		runsInMode = RunsInRoom
	}
	if resultsToMode == "" {
		resultsToMode = ResultsToRoom
	}
	if (resultsToMode == ResultsToNone || IsExternalResultsToMode(resultsToMode)) && !hasMention {
		return fmt.Errorf("%w: results_to_mode=%s requires an Agent mention", ErrOrchestrationModeInvalid, resultsToMode)
	}
	if runsInMode == RunsInFreshSession && !hasMention {
		return fmt.Errorf("%w: runs_in_mode=fresh_session requires an Agent mention", ErrOrchestrationModeInvalid)
	}
	if runsInMode == RunsInFreshSession && resultsToMode == ResultsToThread {
		return fmt.Errorf("%w: runs_in_mode=fresh_session cannot be combined with results_to_mode=thread", ErrOrchestrationModeInvalid)
	}
	if runsInMode == RunsInNewThread && resultsToMode != ResultsToThread {
		return fmt.Errorf("%w: runs_in_mode=new_thread requires results_to_mode=thread (results_to_mode=%s is not supported)", ErrOrchestrationModeInvalid, resultsToMode)
	}
	return nil
}

// NormalizeGitHubWorkflowRunKey converts either a GitHub Actions run URL
// (https://github.com/<owner>/<repo>/actions/runs/<runId>) or a canonical
// <owner>/<repo>#run:<runId> key into the normalized lowercase key form.
func NormalizeGitHubWorkflowRunKey(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	if m := githubRunURLPattern.FindStringSubmatch(trimmed); len(m) == 4 {
		return strings.ToLower(m[1] + "/" + m[2] + "#run:" + m[3]), true
	}
	if m := githubRunKeyPattern.FindStringSubmatch(trimmed); len(m) == 4 {
		return strings.ToLower(m[1] + "/" + m[2] + "#run:" + m[3]), true
	}
	return "", false
}

func normalizeWaitEventSource(raw string, allowInternal bool) (string, error) {
	source := strings.ToLower(strings.TrimSpace(raw))
	switch source {
	case "github", "linear", "webhook", "channel":
		return source, nil
	case QuotaWaitEventSource:
		if allowInternal {
			return source, nil
		}
		return "", ErrWaitEventInvalid
	default:
		return "", ErrWaitEventInvalid
	}
}

func normalizeWaitEventKeyForSource(source, raw string) (string, error) {
	if source == "github" {
		if runKey, ok := NormalizeGitHubWorkflowRunKey(raw); ok {
			return runKey, nil
		}
		if prSubject, err := NormalizePRSubject(raw); err == nil {
			return prSubject, nil
		}
	}
	return normalizeWaitEventKey(raw)
}

func normalizeWaitEventKey(raw string) (string, error) {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if trimmed == "" || utf8.RuneCountInString(trimmed) > 512 {
		return "", ErrWaitEventInvalid
	}
	for _, r := range trimmed {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return "", ErrWaitEventInvalid
		}
	}
	return trimmed, nil
}

func normalizeWaitEventKinds(kinds []string) ([]string, error) {
	if len(kinds) == 0 {
		return nil, nil
	}
	if len(kinds) > 32 {
		return nil, ErrWaitEventInvalid
	}
	result := make([]string, 0, len(kinds))
	for _, kind := range kinds {
		normalized := strings.ToLower(strings.TrimSpace(kind))
		if !waitEventKindPattern.MatchString(normalized) {
			return nil, ErrWaitEventInvalid
		}
		if !slices.Contains(result, normalized) {
			result = append(result, normalized)
		}
	}
	hasWorkflowConclusionFilter := false
	for _, kind := range result {
		if strings.HasPrefix(kind, "workflow_finished:") && NormalizeWorkflowConclusion(strings.TrimPrefix(kind, "workflow_finished:")) != "" {
			hasWorkflowConclusionFilter = true
			break
		}
	}
	if hasWorkflowConclusionFilter {
		filtered := make([]string, 0, len(result))
		for _, kind := range result {
			if kind == "workflow_finished" {
				continue
			}
			filtered = append(filtered, kind)
		}
		result = filtered
	}
	slices.Sort(result)
	return result, nil
}

const (
	minIntervalMinutes = 10
	maxIntervalMinutes = 7 * 24 * 60
	intervalMinuteStep = 10
)

func hasExtraCadenceFields(cadence Cadence) bool {
	return strings.TrimSpace(cadence.CronExpression) != "" ||
		strings.TrimSpace(cadence.RRule) != "" ||
		strings.TrimSpace(cadence.WaitEventSource) != "" ||
		strings.TrimSpace(cadence.WaitEventKey) != "" ||
		len(cadence.WaitEventKinds) > 0 ||
		len(cadence.EventRules) > 0
}

// IsCanonicalCadenceKind reports whether kind exactly matches one of the
// persisted Routine cadence kinds without leading/trailing whitespace.
func IsCanonicalCadenceKind(kind string) bool {
	switch kind {
	case "daily", "weekly", "every_n_minutes", "once", "cron", "rrule", "once_wait", "event_listener":
		return true
	default:
		return false
	}
}

// IsCanonicalScheduleKind reports whether kind exactly matches one of the
// Agent-facing Routine schedule kinds without leading/trailing whitespace.
func IsCanonicalScheduleKind(kind string) bool {
	return IsCanonicalCadenceKind(kind) || kind == "every_n_hours"
}

// Reject host-dependent zone aliases on input. Existing Routines can still
// advance until their cadence is edited with an explicit timezone.
func validateCadenceInput(cadence Cadence) (Cadence, error) {
	zone := strings.TrimSpace(cadence.Timezone)
	if zone == "Local" || strings.EqualFold(zone, "localtime") {
		return Cadence{}, fmt.Errorf("%w: timezone", ErrInvalid)
	}
	return validateCadence(cadence)
}

func validateCadence(cadence Cadence) (Cadence, error) {
	return validateCadenceWithOptions(cadence, false)
}

func validateCadenceWithOptions(cadence Cadence, allowInternalSources bool) (Cadence, error) {
	timezone := strings.TrimSpace(cadence.Timezone)
	if timezone == "" {
		return Cadence{}, ErrInvalid
	}
	if _, err := time.LoadLocation(timezone); err != nil {
		return Cadence{}, fmt.Errorf("%w: timezone", ErrInvalid)
	}
	kind := cadence.Kind
	switch kind {
	case "daily":
		hour, minute, err := requireClock(cadence.Hour, cadence.Minute)
		if err != nil || cadence.Weekdays != nil || cadence.IntervalMinutes != nil || cadence.RunAt != nil || hasExtraCadenceFields(cadence) {
			return Cadence{}, ErrInvalid
		}
		return Cadence{Kind: kind, Timezone: timezone, Hour: &hour, Minute: &minute}, nil
	case "weekly":
		hour, minute, err := requireClock(cadence.Hour, cadence.Minute)
		if err != nil || cadence.IntervalMinutes != nil || cadence.RunAt != nil || hasExtraCadenceFields(cadence) {
			return Cadence{}, ErrInvalid
		}
		weekdays, err := normalizeWeekdays(cadence.Weekdays)
		if err != nil {
			return Cadence{}, err
		}
		return Cadence{Kind: kind, Timezone: timezone, Hour: &hour, Minute: &minute, Weekdays: weekdays}, nil
	case "every_n_minutes":
		if cadence.Hour != nil || cadence.Minute != nil || cadence.Weekdays != nil || cadence.RunAt != nil || hasExtraCadenceFields(cadence) {
			return Cadence{}, ErrInvalid
		}
		if cadence.IntervalMinutes == nil ||
			*cadence.IntervalMinutes < minIntervalMinutes ||
			*cadence.IntervalMinutes > maxIntervalMinutes ||
			*cadence.IntervalMinutes%intervalMinuteStep != 0 {
			return Cadence{}, ErrIntervalInvalid
		}
		minutes := *cadence.IntervalMinutes
		return Cadence{Kind: kind, Timezone: timezone, IntervalMinutes: &minutes}, nil
	case "once":
		if cadence.RunAt == nil || cadence.Hour != nil || cadence.Minute != nil ||
			cadence.Weekdays != nil || cadence.IntervalMinutes != nil || hasExtraCadenceFields(cadence) {
			return Cadence{}, ErrInvalid
		}
		runAt := cadence.RunAt.UTC().Truncate(time.Second)
		return Cadence{Kind: kind, Timezone: timezone, RunAt: &runAt}, nil
	case "cron":
		if cadence.Hour != nil || cadence.Minute != nil || cadence.Weekdays != nil ||
			cadence.IntervalMinutes != nil || cadence.RunAt != nil ||
			strings.TrimSpace(cadence.RRule) != "" ||
			strings.TrimSpace(cadence.WaitEventSource) != "" ||
			strings.TrimSpace(cadence.WaitEventKey) != "" ||
			len(cadence.WaitEventKinds) > 0 ||
			len(cadence.EventRules) > 0 {
			return Cadence{}, ErrInvalid
		}
		parsed, err := ParseCron(cadence.CronExpression)
		if err != nil {
			return Cadence{}, err
		}
		if parsed.violatesMinInterval(minIntervalMinutes) {
			return Cadence{}, fmt.Errorf("%w: minimum interval is %d minutes", ErrCronInvalid, minIntervalMinutes)
		}
		return Cadence{
			Kind:           kind,
			Timezone:       timezone,
			CronExpression: parsed.Canonical(),
		}, nil
	case "rrule":
		if cadence.Hour != nil || cadence.Minute != nil || cadence.Weekdays != nil ||
			cadence.IntervalMinutes != nil || cadence.RunAt != nil ||
			strings.TrimSpace(cadence.CronExpression) != "" ||
			strings.TrimSpace(cadence.WaitEventSource) != "" ||
			strings.TrimSpace(cadence.WaitEventKey) != "" ||
			len(cadence.WaitEventKinds) > 0 ||
			len(cadence.EventRules) > 0 {
			return Cadence{}, ErrInvalid
		}
		parsed, err := ParseRRule(cadence.RRule)
		if err != nil {
			return Cadence{}, err
		}
		loc, err := time.LoadLocation(timezone)
		if err != nil {
			return Cadence{}, fmt.Errorf("%w: timezone", ErrInvalid)
		}
		var dtstart time.Time
		if cadence.RRuleDTStart != nil {
			dtstart = cadence.RRuleDTStart.UTC().Truncate(time.Second)
			if _, serr := parsed.unboundedCopy().Next(dtstart.Add(-time.Second), dtstart, loc); serr != nil {
				return Cadence{}, fmt.Errorf("%w: no satisfiable occurrence for dtstart", ErrRRuleInvalid)
			}
			if parsed.ViolatesMinIntervalAfter(minIntervalMinutes, time.Time{}, dtstart, loc, cadence.RRuleFireCount) {
				return Cadence{}, fmt.Errorf("%w: minimum interval is %d minutes", ErrRRuleInvalid, minIntervalMinutes)
			}
		} else if parsed.Count == nil && !parsed.HasUntil {
			if parsed.ViolatesMinInterval(minIntervalMinutes, dtstart, loc) {
				return Cadence{}, fmt.Errorf("%w: minimum interval is %d minutes", ErrRRuleInvalid, minIntervalMinutes)
			}
		}
		out := Cadence{
			Kind:           kind,
			Timezone:       timezone,
			RRule:          parsed.Canonical(),
			RRuleFireCount: cadence.RRuleFireCount,
		}
		if cadence.RRuleDTStart != nil {
			dt := dtstart
			out.RRuleDTStart = &dt
		}
		return out, nil
	case "once_wait":
		if cadence.RunAt == nil || cadence.Hour != nil || cadence.Minute != nil ||
			cadence.Weekdays != nil || cadence.IntervalMinutes != nil ||
			strings.TrimSpace(cadence.CronExpression) != "" ||
			strings.TrimSpace(cadence.RRule) != "" ||
			len(cadence.EventRules) > 0 {
			return Cadence{}, ErrInvalid
		}
		source, err := normalizeWaitEventSource(cadence.WaitEventSource, allowInternalSources)
		if err != nil {
			return Cadence{}, err
		}
		key, err := normalizeWaitEventKeyForSource(source, cadence.WaitEventKey)
		if err != nil {
			return Cadence{}, err
		}
		kinds, err := normalizeWaitEventKinds(cadence.WaitEventKinds)
		if err != nil {
			return Cadence{}, err
		}
		runAt := cadence.RunAt.UTC().Truncate(time.Second)
		return Cadence{
			Kind:            kind,
			Timezone:        timezone,
			RunAt:           &runAt,
			WaitEventSource: source,
			WaitEventKey:    key,
			WaitEventKinds:  kinds,
		}, nil
	case "event_listener":
		if cadence.Hour != nil || cadence.Minute != nil || cadence.Weekdays != nil ||
			cadence.IntervalMinutes != nil || cadence.RunAt != nil ||
			strings.TrimSpace(cadence.CronExpression) != "" ||
			strings.TrimSpace(cadence.RRule) != "" ||
			strings.TrimSpace(cadence.WaitEventSource) != "" ||
			strings.TrimSpace(cadence.WaitEventKey) != "" ||
			len(cadence.WaitEventKinds) > 0 {
			return Cadence{}, ErrInvalid
		}
		rules, err := NormalizeEventRules(cadence.EventRules)
		if err != nil {
			return Cadence{}, err
		}
		return Cadence{
			Kind:       kind,
			Timezone:   timezone,
			EventRules: rules,
		}, nil
	default:
		return Cadence{}, ErrInvalid
	}
}

// ParseSchedule validates an Agent-facing Schedule and returns a Cadence.
func ParseSchedule(schedule Schedule) (Cadence, error) {
	kind := schedule.Kind
	extraPresent := strings.TrimSpace(schedule.CronExpression) != "" ||
		strings.TrimSpace(schedule.RRule) != "" ||
		strings.TrimSpace(schedule.WaitEventSource) != "" ||
		strings.TrimSpace(schedule.WaitEventKey) != "" ||
		len(schedule.WaitEventKinds) > 0 ||
		len(schedule.EventRules) > 0
	switch kind {
	case "daily", "weekly":
		if schedule.IntervalMinutes != nil || schedule.IntervalHours != nil || schedule.RunAt != nil || (kind == "daily" && schedule.Weekdays != nil) || extraPresent {
			return Cadence{}, ErrInvalid
		}
		hour, minute, err := parseClock(schedule.Time)
		if err != nil {
			return Cadence{}, err
		}
		cadence := Cadence{
			Kind: kind, Timezone: strings.TrimSpace(schedule.Timezone), Hour: &hour, Minute: &minute,
		}
		if kind == "weekly" {
			cadence.Weekdays = schedule.Weekdays
		}
		return validateCadenceInput(cadence)
	case "every_n_minutes":
		if strings.TrimSpace(schedule.Time) != "" || strings.TrimSpace(schedule.Timezone) != "" || schedule.Weekdays != nil || schedule.RunAt != nil || schedule.IntervalHours != nil || extraPresent {
			return Cadence{}, ErrInvalid
		}
		if schedule.IntervalMinutes == nil {
			return Cadence{}, ErrIntervalInvalid
		}
		minutes := *schedule.IntervalMinutes
		return validateCadenceInput(Cadence{Kind: kind, Timezone: "UTC", IntervalMinutes: &minutes})
	case "every_n_hours":
		if strings.TrimSpace(schedule.Time) != "" || strings.TrimSpace(schedule.Timezone) != "" || schedule.Weekdays != nil || schedule.RunAt != nil || schedule.IntervalMinutes != nil || extraPresent {
			return Cadence{}, ErrInvalid
		}
		if schedule.IntervalHours == nil || *schedule.IntervalHours < 1 || *schedule.IntervalHours > maxIntervalMinutes/60 {
			return Cadence{}, ErrIntervalInvalid
		}
		minutes := *schedule.IntervalHours * 60
		return validateCadenceInput(Cadence{Kind: "every_n_minutes", Timezone: "UTC", IntervalMinutes: &minutes})
	case "once":
		if strings.TrimSpace(schedule.Time) != "" || schedule.Weekdays != nil ||
			schedule.IntervalMinutes != nil || schedule.IntervalHours != nil || schedule.RunAt == nil || extraPresent {
			return Cadence{}, ErrInvalid
		}
		timezone := strings.TrimSpace(schedule.Timezone)
		if timezone == "" {
			timezone = "UTC"
		}
		return validateCadenceInput(Cadence{Kind: kind, Timezone: timezone, RunAt: schedule.RunAt})
	case "cron":
		if strings.TrimSpace(schedule.Time) != "" || schedule.Weekdays != nil ||
			schedule.IntervalMinutes != nil || schedule.IntervalHours != nil || schedule.RunAt != nil ||
			strings.TrimSpace(schedule.RRule) != "" ||
			strings.TrimSpace(schedule.WaitEventSource) != "" ||
			strings.TrimSpace(schedule.WaitEventKey) != "" ||
			len(schedule.WaitEventKinds) > 0 ||
			len(schedule.EventRules) > 0 {
			return Cadence{}, ErrInvalid
		}
		timezone := strings.TrimSpace(schedule.Timezone)
		if timezone == "" {
			timezone = "UTC"
		}
		return validateCadenceInput(Cadence{
			Kind:           kind,
			Timezone:       timezone,
			CronExpression: schedule.CronExpression,
		})
	case "rrule":
		if strings.TrimSpace(schedule.Time) != "" || schedule.Weekdays != nil ||
			schedule.IntervalMinutes != nil || schedule.IntervalHours != nil || schedule.RunAt != nil ||
			strings.TrimSpace(schedule.CronExpression) != "" ||
			strings.TrimSpace(schedule.WaitEventSource) != "" ||
			strings.TrimSpace(schedule.WaitEventKey) != "" ||
			len(schedule.WaitEventKinds) > 0 ||
			len(schedule.EventRules) > 0 {
			return Cadence{}, ErrInvalid
		}
		timezone := strings.TrimSpace(schedule.Timezone)
		if timezone == "" {
			timezone = "UTC"
		}
		return validateCadenceInput(Cadence{
			Kind:     kind,
			Timezone: timezone,
			RRule:    schedule.RRule,
		})
	case "once_wait":
		if strings.TrimSpace(schedule.Time) != "" || schedule.Weekdays != nil ||
			schedule.IntervalMinutes != nil || schedule.IntervalHours != nil ||
			strings.TrimSpace(schedule.CronExpression) != "" ||
			strings.TrimSpace(schedule.RRule) != "" ||
			len(schedule.EventRules) > 0 {
			return Cadence{}, ErrInvalid
		}
		timezone := strings.TrimSpace(schedule.Timezone)
		if timezone == "" {
			timezone = "UTC"
		}
		runAt := schedule.RunAt
		if runAt == nil {
			deadline := time.Now().UTC().Add(DefaultOnceWaitTTL).Truncate(time.Second)
			runAt = &deadline
		}
		return validateCadenceInput(Cadence{
			Kind:            kind,
			Timezone:        timezone,
			RunAt:           runAt,
			WaitEventSource: schedule.WaitEventSource,
			WaitEventKey:    schedule.WaitEventKey,
			WaitEventKinds:  schedule.WaitEventKinds,
		})
	case "event_listener":
		if strings.TrimSpace(schedule.Time) != "" || schedule.Weekdays != nil ||
			schedule.IntervalMinutes != nil || schedule.IntervalHours != nil ||
			schedule.RunAt != nil ||
			strings.TrimSpace(schedule.CronExpression) != "" ||
			strings.TrimSpace(schedule.RRule) != "" ||
			strings.TrimSpace(schedule.WaitEventSource) != "" ||
			strings.TrimSpace(schedule.WaitEventKey) != "" ||
			len(schedule.WaitEventKinds) > 0 {
			return Cadence{}, ErrInvalid
		}
		timezone := strings.TrimSpace(schedule.Timezone)
		if timezone == "" {
			timezone = "UTC"
		}
		return validateCadenceInput(Cadence{
			Kind:       kind,
			Timezone:   timezone,
			EventRules: schedule.EventRules,
		})
	default:
		return Cadence{}, ErrInvalid
	}
}

// ScheduleFromCadence projects a persisted Cadence to the Agent-facing Schedule.
func ScheduleFromCadence(cadence Cadence) Schedule {
	if cadence.Kind == "every_n_minutes" {
		return Schedule{Kind: cadence.Kind, IntervalMinutes: cadence.IntervalMinutes}
	}
	if cadence.Kind == "once" {
		return Schedule{Kind: cadence.Kind, Timezone: cadence.Timezone, RunAt: cadence.RunAt}
	}
	if cadence.Kind == "cron" {
		return Schedule{Kind: cadence.Kind, Timezone: cadence.Timezone, CronExpression: cadence.CronExpression}
	}
	if cadence.Kind == "rrule" {
		return Schedule{Kind: cadence.Kind, Timezone: cadence.Timezone, RRule: cadence.RRule}
	}
	if cadence.Kind == "once_wait" {
		return Schedule{
			Kind:            cadence.Kind,
			Timezone:        cadence.Timezone,
			RunAt:           cadence.RunAt,
			WaitEventSource: cadence.WaitEventSource,
			WaitEventKey:    cadence.WaitEventKey,
			WaitEventKinds:  cadence.WaitEventKinds,
		}
	}
	if cadence.Kind == "event_listener" {
		return Schedule{
			Kind:       cadence.Kind,
			Timezone:   cadence.Timezone,
			EventRules: append([]EventRule(nil), cadence.EventRules...),
		}
	}
	schedule := Schedule{Kind: cadence.Kind, Timezone: cadence.Timezone, Weekdays: cadence.Weekdays}
	if cadence.Hour != nil && cadence.Minute != nil {
		schedule.Time = fmt.Sprintf("%02d:%02d", *cadence.Hour, *cadence.Minute)
	}
	return schedule
}

func parseClock(value string) (int, int, error) {
	if !clockPattern.MatchString(value) {
		return 0, 0, ErrInvalid
	}
	hour := int(value[0]-'0')*10 + int(value[1]-'0')
	minute := int(value[3]-'0')*10 + int(value[4]-'0')
	return hour, minute, nil
}

func requireClock(hour, minute *int) (int, int, error) {
	if hour == nil || minute == nil || *hour < 0 || *hour > 23 || *minute < 0 || *minute > 59 {
		return 0, 0, ErrInvalid
	}
	return *hour, *minute, nil
}

// normalizeWeekdays returns one canonical, sorted set of days.
func normalizeWeekdays(days []string) ([]string, error) {
	if len(days) < 1 || len(days) > 7 {
		return nil, ErrInvalid
	}
	result := make([]string, 0, len(days))
	for _, day := range days {
		day = strings.ToLower(strings.TrimSpace(day))
		if _, ok := weekdayIndex[day]; !ok || slices.Contains(result, day) {
			return nil, ErrInvalid
		}
		result = append(result, day)
	}
	slices.SortFunc(result, func(a, b string) int { return (int(weekdayIndex[a])+6)%7 - (int(weekdayIndex[b])+6)%7 })
	return result, nil
}

func nextRunAt(cadence Cadence, after time.Time) (time.Time, error) {
	normalized, err := validateCadenceWithOptions(cadence, true)
	if err != nil {
		return time.Time{}, err
	}
	after = after.UTC()
	switch normalized.Kind {
	case "daily":
		return nextDaily(*normalized.Hour, *normalized.Minute, normalized.Timezone, after)
	case "weekly":
		var next time.Time
		for _, day := range normalized.Weekdays {
			candidate, err := nextWeekly(*normalized.Hour, *normalized.Minute, day, normalized.Timezone, after)
			if err != nil {
				return time.Time{}, err
			}
			if next.IsZero() || candidate.Before(next) {
				next = candidate
			}
		}
		return next, nil
	case "every_n_minutes":
		next := after.Add(time.Duration(*normalized.IntervalMinutes) * time.Minute)
		if !next.After(after) {
			return time.Time{}, ErrInvalid
		}
		return next, nil
	case "once", "once_wait":
		// A one-shot or once_wait deadline already past has no next occurrence.
		if !normalized.RunAt.After(after) {
			return time.Time{}, ErrInvalid
		}
		return *normalized.RunAt, nil
	case "cron":
		loc, err := time.LoadLocation(normalized.Timezone)
		if err != nil {
			return time.Time{}, fmt.Errorf("%w: timezone", ErrInvalid)
		}
		parsed, err := ParseCron(normalized.CronExpression)
		if err != nil {
			return time.Time{}, err
		}
		return parsed.Next(after, loc)
	case "rrule":
		loc, err := time.LoadLocation(normalized.Timezone)
		if err != nil {
			return time.Time{}, fmt.Errorf("%w: timezone", ErrInvalid)
		}
		parsed, err := ParseRRule(normalized.RRule)
		if err != nil {
			return time.Time{}, err
		}
		if parsed.Count != nil && normalized.RRuleFireCount >= *parsed.Count {
			return time.Time{}, ErrRRuleExhausted
		}
		dtstart := after.Truncate(time.Second)
		if normalized.RRuleDTStart != nil {
			dtstart = normalized.RRuleDTStart.UTC().Truncate(time.Second)
		}
		if parsed.ViolatesMinIntervalAfter(minIntervalMinutes, after, dtstart, loc, normalized.RRuleFireCount) {
			return time.Time{}, fmt.Errorf("%w: minimum interval is %d minutes", ErrRRuleInvalid, minIntervalMinutes)
		}
		return parsed.Next(after, dtstart, loc)
	default:
		return time.Time{}, ErrInvalid
	}
}

// validateRRuleCadenceAt verifies that an RRULE cadence with its resolved
// anchor (RRuleDTStart) and consumed RRuleFireCount satisfies the minimum
// 10-minute interval across all actual remaining firing points after now.
func validateRRuleCadenceAt(cadence Cadence, now time.Time) error {
	normalized, err := validateCadenceWithOptions(cadence, true)
	if err != nil {
		return err
	}
	if normalized.Kind != "rrule" {
		return nil
	}
	parsed, err := ParseRRule(normalized.RRule)
	if err != nil {
		return err
	}
	loc, err := time.LoadLocation(normalized.Timezone)
	if err != nil {
		return fmt.Errorf("%w: timezone", ErrInvalid)
	}
	afterUTC := now.UTC()
	dtstart := afterUTC.Truncate(time.Second)
	if normalized.RRuleDTStart != nil {
		dtstart = normalized.RRuleDTStart.UTC().Truncate(time.Second)
	}
	if parsed.ViolatesMinIntervalAfter(minIntervalMinutes, afterUTC, dtstart, loc, normalized.RRuleFireCount) {
		return fmt.Errorf("%w: minimum interval is %d minutes", ErrRRuleInvalid, minIntervalMinutes)
	}
	return nil
}

// nextOccurrenceAt advances a fired or skipped occurrence to the next future
// slot. Interval cadences advance on the fixed dueAt + k*interval grid so
// scheduling latency never accumulates drift and downtime never replays missed
// slots.
func nextOccurrenceAt(cadence Cadence, dueAt, now time.Time) (time.Time, error) {
	normalized, err := validateCadenceWithOptions(cadence, true)
	if err != nil {
		return time.Time{}, err
	}
	if normalized.Kind == "every_n_minutes" {
		return nextIntervalRunAt(dueAt, now, time.Duration(*normalized.IntervalMinutes)*time.Minute)
	}
	return nextRunAt(normalized, maxTime(now, dueAt))
}

func nextIntervalRunAt(dueAt, now time.Time, interval time.Duration) (time.Time, error) {
	if interval <= 0 {
		return time.Time{}, ErrInvalid
	}
	dueAt = dueAt.UTC()
	now = now.UTC()
	if now.Before(dueAt) {
		return dueAt.Add(interval), nil
	}
	elapsed := now.Sub(dueAt)
	// Guard against int64 duration saturation (time.Sub saturates at ~292 years)
	// and step*interval multiplication overflow, which would otherwise wrap to a
	// negative duration and schedule a past timestamp.
	if elapsed == math.MaxInt64 {
		return now.Add(interval), nil
	}
	steps := int64(elapsed/interval) + 1
	if steps > math.MaxInt64/int64(interval) {
		return now.Add(interval), nil
	}
	next := dueAt.Add(time.Duration(steps) * interval)
	if !next.After(now) {
		next = now.Add(interval)
	}
	return next, nil
}

func nextDaily(hour, minute int, timezone string, after time.Time) (time.Time, error) {
	location, err := time.LoadLocation(timezone)
	if err != nil {
		return time.Time{}, err
	}
	local := after.In(location)
	// Each candidate is built from its own calendar day: time.Date moves a
	// clock time that a DST change skips, and shifting that result would
	// carry the moved clock to the next days. Two days ahead covers a gap
	// at midnight, which can move the next day's slot back to after or
	// earlier.
	for day := 0; day <= 2; day++ {
		candidate := time.Date(local.Year(), local.Month(), local.Day()+day, hour, minute, 0, 0, location)
		if candidate.After(after) {
			return candidate.UTC(), nil
		}
	}
	return time.Time{}, ErrInvalid
}

func nextWeekly(hour, minute int, weekdayName, timezone string, after time.Time) (time.Time, error) {
	location, err := time.LoadLocation(timezone)
	if err != nil {
		return time.Time{}, err
	}
	wanted, ok := weekdayIndex[weekdayName]
	if !ok {
		return time.Time{}, ErrInvalid
	}
	local := after.In(location)
	days := int(wanted - local.Weekday())
	if days < 0 {
		days += 7
	}
	// Pick the calendar date before resolving its clock across an offset change.
	candidate := time.Date(local.Year(), local.Month(), local.Day()+days, hour, minute, 0, 0, location)
	if !candidate.After(after) {
		candidate = time.Date(local.Year(), local.Month(), local.Day()+days+7, hour, minute, 0, 0, location)
	}
	if !candidate.After(after) {
		return time.Time{}, ErrInvalid
	}
	return candidate.UTC(), nil
}

func maxTime(left, right time.Time) time.Time {
	if right.After(left) {
		return right
	}
	return left
}
