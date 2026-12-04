package reminder

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

const (
	maxCronExpressionLength = 120
	cronSearchYears         = 4
)

var cronMonthNames = map[string]int{
	"jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
	"jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
}

var cronWeekdayNames = map[string]int{
	"sun": 0, "mon": 1, "tue": 2, "wed": 3, "thu": 4, "fri": 5, "sat": 6,
}

// CronSchedule is a validated standard 5-field cron expression
// ("minute hour day-of-month month day-of-week").
type CronSchedule struct {
	canonical   string
	minute      uint64
	hour        uint32
	dom         uint32
	month       uint16
	dow         uint8
	domWildcard bool
	dowWildcard bool
}

// ParseCron parses and strictly validates a standard 5-field cron expression.
// Supported field syntax includes wildcards (*), steps (*/n, a-b/n, a/n),
// ranges (a-b), comma-separated lists, month names (JAN-DEC), and weekday
// names (SUN-SAT, with both 0 and 7 meaning Sunday).
func ParseCron(raw string) (CronSchedule, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxCronExpressionLength {
		return CronSchedule{}, ErrCronInvalid
	}
	fields := strings.Fields(trimmed)
	if len(fields) != 5 {
		return CronSchedule{}, ErrCronInvalid
	}
	canonical := strings.Join(fields, " ")
	if len(canonical) > maxCronExpressionLength {
		return CronSchedule{}, ErrCronInvalid
	}
	minuteMask, _, err := parseCronField(fields[0], 0, 59, nil, false)
	if err != nil {
		return CronSchedule{}, err
	}
	hourMask, _, err := parseCronField(fields[1], 0, 23, nil, false)
	if err != nil {
		return CronSchedule{}, err
	}
	domMask, domWildcard, err := parseCronField(fields[2], 1, 31, nil, false)
	if err != nil {
		return CronSchedule{}, err
	}
	monthMask, _, err := parseCronField(fields[3], 1, 12, cronMonthNames, false)
	if err != nil {
		return CronSchedule{}, err
	}
	dowMask, dowWildcard, err := parseCronField(fields[4], 0, 7, cronWeekdayNames, true)
	if err != nil {
		return CronSchedule{}, err
	}
	schedule := CronSchedule{
		canonical:   canonical,
		minute:      minuteMask,
		hour:        uint32(hourMask),
		dom:         uint32(domMask),
		month:       uint16(monthMask),
		dow:         uint8(dowMask),
		domWildcard: domWildcard,
		dowWildcard: dowWildcard,
	}
	// Reject impossible calendar combinations such as February 30.
	if _, err := schedule.Next(time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC), time.UTC); err != nil {
		return CronSchedule{}, ErrCronInvalid
	}
	return schedule, nil
}

// Canonical returns the whitespace-normalized 5-field cron expression.
func (c CronSchedule) Canonical() string {
	return c.canonical
}

// violatesMinInterval reports whether any two consecutive firing times of c
// occur fewer than minMinutes apart (within the same hour, across adjacent
// hours, or across midnight between consecutive matching calendar days).
func (c CronSchedule) violatesMinInterval(minMinutes int) bool {
	if minMinutes <= 1 {
		return false
	}
	var mins []int
	for m := 0; m < 60; m++ {
		if hasBit(c.minute, m) {
			mins = append(mins, m)
		}
	}
	if len(mins) == 0 {
		return false
	}
	for i := 1; i < len(mins); i++ {
		if mins[i]-mins[i-1] < minMinutes {
			return true
		}
	}
	wrapGap := (60 - mins[len(mins)-1]) + mins[0]
	if wrapGap >= minMinutes {
		return false
	}
	for h := 0; h < 23; h++ {
		if hasBit(uint64(c.hour), h) && hasBit(uint64(c.hour), h+1) {
			return true
		}
	}
	if !hasBit(uint64(c.hour), 23) || !hasBit(uint64(c.hour), 0) {
		return false
	}
	// Check a full 28-year Gregorian cycle (covering every leap and non-leap
	// weekday alignment) for any two consecutive matching calendar days.
	prevMatched := false
	start := time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC)
	end := time.Date(2052, 1, 2, 0, 0, 0, 0, time.UTC)
	for d := start; !d.After(end); d = d.AddDate(0, 0, 1) {
		matched := hasBit(uint64(c.month), int(d.Month())) && c.matchesDay(d.Day(), int(d.Weekday()))
		if matched && prevMatched {
			return true
		}
		prevMatched = matched
	}
	return false
}

// Next returns the first instant strictly after after that matches the cron
// schedule in loc, returned in UTC.
func (c CronSchedule) Next(after time.Time, loc *time.Location) (time.Time, error) {
	if loc == nil {
		loc = time.UTC
	}
	afterUTC := after.UTC()
	local := afterUTC.In(loc)
	// Start at the next whole wall-clock minute.
	candidate := time.Date(local.Year(), local.Month(), local.Day(), local.Hour(), local.Minute(), 0, 0, loc).Add(time.Minute)
	if !candidate.After(afterUTC) {
		// Handle fall-back DST repeated hour where Add(time.Minute) could map
		// earlier or equal in UTC.
		candidate = afterUTC.Truncate(time.Minute).Add(time.Minute).In(loc)
	}
	limit := afterUTC.AddDate(cronSearchYears, 0, 2)
	for !candidate.After(limit) {
		month := int(candidate.Month())
		if !hasBit(uint64(c.month), month) {
			next := time.Date(candidate.Year(), candidate.Month()+1, 1, 0, 0, 0, 0, loc)
			if !next.After(candidate) {
				next = candidate.Add(24 * time.Hour)
			}
			candidate = next
			continue
		}
		if !c.matchesDay(candidate.Day(), int(candidate.Weekday())) {
			next := time.Date(candidate.Year(), candidate.Month(), candidate.Day()+1, 0, 0, 0, 0, loc)
			if !next.After(candidate) {
				// Southern-hemisphere midnight DST gap: advance into the next day.
				next = candidate.Add(time.Hour)
			}
			candidate = next
			continue
		}
		hour := candidate.Hour()
		if !hasBit(uint64(c.hour), hour) {
			next := time.Date(candidate.Year(), candidate.Month(), candidate.Day(), hour+1, 0, 0, 0, loc)
			if !next.After(candidate) {
				// Spring-forward DST gap: time.Date rolled hour+1 back to the
				// pre-transition hour. Advance by a full elapsed hour to cross
				// the gap cleanly.
				advanced := candidate.Add(time.Hour)
				next = time.Date(advanced.Year(), advanced.Month(), advanced.Day(), advanced.Hour(), 0, 0, 0, loc)
				if !next.After(candidate) {
					next = advanced
				}
			}
			candidate = next
			continue
		}
		minute := candidate.Minute()
		if !hasBit(c.minute, minute) {
			candidate = candidate.Add(time.Minute)
			continue
		}
		if !candidate.After(afterUTC) {
			candidate = candidate.Add(time.Minute)
			continue
		}
		return candidate.UTC(), nil
	}
	return time.Time{}, fmt.Errorf("%w: no matching occurrence within %d years", ErrCronInvalid, cronSearchYears)
}

func (c CronSchedule) matchesDay(day, weekday int) bool {
	domMatch := hasBit(uint64(c.dom), day)
	dowMatch := hasBit(uint64(c.dow), weekday)
	switch {
	case c.domWildcard && c.dowWildcard:
		return true
	case c.domWildcard:
		return dowMatch
	case c.dowWildcard:
		return domMatch
	default:
		// Standard Vixie cron: when both DOM and DOW are restricted, either match fires.
		return domMatch || dowMatch
	}
}

func hasBit(mask uint64, bit int) bool {
	return bit >= 0 && bit < 64 && (mask&(uint64(1)<<uint(bit))) != 0
}

func parseCronField(field string, minVal, maxVal int, names map[string]int, wrapSunday bool) (uint64, bool, error) {
	if field == "" {
		return 0, false, ErrCronInvalid
	}
	if field == "*" {
		var mask uint64
		for v := minVal; v <= maxVal; v++ {
			bit := v
			if wrapSunday && bit == 7 {
				bit = 0
			}
			mask |= uint64(1) << uint(bit)
		}
		return mask, true, nil
	}
	parts := strings.Split(field, ",")
	var mask uint64
	for _, part := range parts {
		if part == "" {
			return 0, false, ErrCronInvalid
		}
		rangePart, stepPart, hasStep := strings.Cut(part, "/")
		step := 1
		if hasStep {
			if stepPart == "" || strings.Contains(stepPart, "/") {
				return 0, false, ErrCronInvalid
			}
			parsedStep, err := parseStrictCronInt(stepPart)
			if err != nil || parsedStep <= 0 {
				return 0, false, ErrCronInvalid
			}
			step = parsedStep
		}
		var start, end int
		switch {
		case rangePart == "*":
			start, end = minVal, maxVal
		case strings.Contains(rangePart, "-"):
			loRaw, hiRaw, _ := strings.Cut(rangePart, "-")
			if strings.Contains(hiRaw, "-") {
				return 0, false, ErrCronInvalid
			}
			lo, err := parseCronAtom(loRaw, minVal, maxVal, names)
			if err != nil {
				return 0, false, err
			}
			hi, err := parseCronAtom(hiRaw, minVal, maxVal, names)
			if err != nil {
				return 0, false, err
			}
			if lo > hi {
				return 0, false, ErrCronInvalid
			}
			start, end = lo, hi
		default:
			val, err := parseCronAtom(rangePart, minVal, maxVal, names)
			if err != nil {
				return 0, false, err
			}
			start = val
			if hasStep {
				end = maxVal
			} else {
				end = val
			}
		}
		for v := start; v <= end; v += step {
			bit := v
			if wrapSunday && bit == 7 {
				bit = 0
			}
			mask |= uint64(1) << uint(bit)
		}
	}
	if mask == 0 {
		return 0, false, ErrCronInvalid
	}
	return mask, false, nil
}

func parseCronAtom(raw string, minVal, maxVal int, names map[string]int) (int, error) {
	if raw == "" {
		return 0, ErrCronInvalid
	}
	if names != nil {
		if named, ok := names[strings.ToLower(raw)]; ok {
			return named, nil
		}
	}
	val, err := parseStrictCronInt(raw)
	if err != nil || val < minVal || val > maxVal {
		return 0, ErrCronInvalid
	}
	return val, nil
}

func parseStrictCronInt(raw string) (int, error) {
	if raw == "" {
		return 0, ErrCronInvalid
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, ErrCronInvalid
		}
	}
	val, err := strconv.Atoi(raw)
	if err != nil {
		return 0, ErrCronInvalid
	}
	return val, nil
}
