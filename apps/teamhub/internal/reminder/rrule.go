package reminder

import (
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	maxRRuleLength      = 512
	maxRRuleInterval    = 1000
	maxRRuleCount       = 100000
	rruleSearchYears    = 10
	rruleMinCheckEvents = 160
)

// RRuleFreq is a supported RFC 5545 recurrence frequency.
type RRuleFreq string

// Supported RFC 5545 RRULE frequency values.
const (
	RRuleFreqHourly  RRuleFreq = "HOURLY"
	RRuleFreqDaily   RRuleFreq = "DAILY"
	RRuleFreqWeekly  RRuleFreq = "WEEKLY"
	RRuleFreqMonthly RRuleFreq = "MONTHLY"
)

// RRuleByDay represents one RFC 5545 BYDAY atom such as MO, 1MO, or -1FR.
type RRuleByDay struct {
	Ordinal int // 0 means every matching weekday; +1..+5 or -5..-1 for MONTHLY nth weekday.
	Weekday time.Weekday
}

var rruleWeekdayFromCode = map[string]time.Weekday{
	"SU": time.Sunday,
	"MO": time.Monday,
	"TU": time.Tuesday,
	"WE": time.Wednesday,
	"TH": time.Thursday,
	"FR": time.Friday,
	"SA": time.Saturday,
}

var rruleCodeFromWeekday = [7]string{"SU", "MO", "TU", "WE", "TH", "FR", "SA"}

// RRuleSchedule is a validated practical RFC 5545 recurrence rule supporting
// FREQ=HOURLY|DAILY|WEEKLY|MONTHLY with INTERVAL, BYDAY (including monthly
// ordinals such as 1MO / -1FR), BYHOUR, BYMINUTE, BYMONTHDAY, UNTIL, COUNT,
// and WKST.
type RRuleSchedule struct {
	canonical     string
	Freq          RRuleFreq
	Interval      int
	ByDay         []RRuleByDay
	ByHour        []int
	ByMinute      []int
	ByMonthDay    []int
	Count         *int
	HasUntil      bool
	UntilUTC      time.Time
	UntilDateOnly bool
	UntilFloating bool
	UntilY        int
	UntilM        time.Month
	UntilD        int
	UntilHour     int
	UntilMin      int
	UntilSec      int
	Wkst          time.Weekday
}

// Bound the nominal COUNT span independently of filters and DST. Keep the
// same limits as routine-rrule.ts. Divide first so even a malformed schedule
// cannot overflow an interval * count product.
func (r RRuleSchedule) validSpan() bool {
	if r.Interval < 1 || r.Interval > maxRRuleInterval {
		return false
	}
	if r.Count == nil {
		return true
	}
	const hours = int(math.MaxInt64 / int64(time.Hour))
	var periods int
	switch r.Freq {
	case RRuleFreqHourly:
		periods = hours
	case RRuleFreqDaily:
		periods = hours / 24
	case RRuleFreqWeekly:
		periods = hours / (7 * 24)
	case RRuleFreqMonthly:
		periods = 292 * 12
	default:
		return false
	}
	return *r.Count > 0 && *r.Count <= min(maxRRuleCount, periods/r.Interval)
}

// ParseRRule parses and strictly validates a practical RFC 5545 RRULE string.
func ParseRRule(raw string) (RRuleSchedule, error) {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) >= 6 && strings.EqualFold(trimmed[:6], "RRULE:") {
		trimmed = strings.TrimSpace(trimmed[6:])
	}
	if trimmed == "" || !utf8.ValidString(trimmed) || len(trimmed) > maxRRuleLength {
		return RRuleSchedule{}, ErrRRuleInvalid
	}
	for _, r := range trimmed {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return RRuleSchedule{}, ErrRRuleInvalid
		}
	}

	parts := strings.Split(trimmed, ";")
	if len(parts) == 0 {
		return RRuleSchedule{}, ErrRRuleInvalid
	}

	sched := RRuleSchedule{
		Interval: 1,
		Wkst:     time.Monday,
	}
	seenKeys := make(map[string]struct{}, len(parts))
	var hasFreq bool

	for _, part := range parts {
		if part == "" {
			return RRuleSchedule{}, ErrRRuleInvalid
		}
		rawKey, rawVal, ok := strings.Cut(part, "=")
		if !ok || rawKey == "" || rawVal == "" || strings.Contains(rawVal, "=") {
			return RRuleSchedule{}, ErrRRuleInvalid
		}
		key := strings.ToUpper(rawKey)
		if _, dup := seenKeys[key]; dup {
			return RRuleSchedule{}, fmt.Errorf("%w: duplicate %s parameter", ErrRRuleInvalid, key)
		}
		seenKeys[key] = struct{}{}

		switch key {
		case "FREQ":
			freq := RRuleFreq(strings.ToUpper(rawVal))
			switch freq {
			case RRuleFreqHourly, RRuleFreqDaily, RRuleFreqWeekly, RRuleFreqMonthly:
				sched.Freq = freq
				hasFreq = true
			default:
				return RRuleSchedule{}, fmt.Errorf("%w: unsupported FREQ=%s", ErrRRuleInvalid, rawVal)
			}
		case "INTERVAL":
			n, err := parseStrictPositiveInt(rawVal, 1, maxRRuleInterval)
			if err != nil {
				return RRuleSchedule{}, fmt.Errorf("%w: invalid INTERVAL", ErrRRuleInvalid)
			}
			sched.Interval = n
		case "BYDAY":
			days, err := parseRRuleByDay(rawVal)
			if err != nil {
				return RRuleSchedule{}, err
			}
			sched.ByDay = days
		case "BYHOUR":
			hours, err := parseRRuleIntList(rawVal, 0, 23, false)
			if err != nil {
				return RRuleSchedule{}, fmt.Errorf("%w: invalid BYHOUR", ErrRRuleInvalid)
			}
			sched.ByHour = hours
		case "BYMINUTE":
			mins, err := parseRRuleIntList(rawVal, 0, 59, false)
			if err != nil {
				return RRuleSchedule{}, fmt.Errorf("%w: invalid BYMINUTE", ErrRRuleInvalid)
			}
			sched.ByMinute = mins
		case "BYMONTHDAY":
			mdays, err := parseRRuleIntList(rawVal, -31, 31, true)
			if err != nil {
				return RRuleSchedule{}, fmt.Errorf("%w: invalid BYMONTHDAY", ErrRRuleInvalid)
			}
			sched.ByMonthDay = mdays
		case "COUNT":
			n, err := parseStrictPositiveInt(rawVal, 1, maxRRuleCount)
			if err != nil {
				return RRuleSchedule{}, fmt.Errorf("%w: invalid COUNT", ErrRRuleInvalid)
			}
			sched.Count = &n
		case "UNTIL":
			if err := parseRRuleUntil(rawVal, &sched); err != nil {
				return RRuleSchedule{}, err
			}
		case "WKST":
			wd, ok := rruleWeekdayFromCode[strings.ToUpper(rawVal)]
			if !ok {
				return RRuleSchedule{}, fmt.Errorf("%w: invalid WKST", ErrRRuleInvalid)
			}
			sched.Wkst = wd
		default:
			return RRuleSchedule{}, fmt.Errorf("%w: unsupported parameter %s", ErrRRuleInvalid, key)
		}
	}

	if !hasFreq {
		return RRuleSchedule{}, fmt.Errorf("%w: FREQ is required", ErrRRuleInvalid)
	}
	if sched.Count != nil && sched.HasUntil {
		return RRuleSchedule{}, fmt.Errorf("%w: COUNT and UNTIL cannot both be set", ErrRRuleInvalid)
	}
	if !sched.validSpan() {
		return RRuleSchedule{}, fmt.Errorf("%w: COUNT and INTERVAL exceed the supported span", ErrRRuleInvalid)
	}
	if sched.Freq != RRuleFreqMonthly {
		for _, spec := range sched.ByDay {
			if spec.Ordinal != 0 {
				return RRuleSchedule{}, fmt.Errorf("%w: ordinal BYDAY is only supported with FREQ=MONTHLY", ErrRRuleInvalid)
			}
		}
	}

	sched.canonical = sched.formatCanonical()
	if len(sched.canonical) > maxRRuleLength {
		return RRuleSchedule{}, ErrRRuleInvalid
	}

	// Ensure the calendar filter combination is satisfiable (e.g. reject
	// impossible intersections like BYMONTHDAY=1;BYDAY=2MO) without rejecting
	// valid odd/even hourly interval parities against a synthetic midnight anchor.
	unbounded := sched.unboundedCopy()
	unbounded.Interval = 1
	ref := time.Date(2024, time.January, 1, 0, 0, 0, 0, time.UTC)
	if _, err := unbounded.Next(ref.Add(-time.Minute), ref, time.UTC); err != nil {
		return RRuleSchedule{}, fmt.Errorf("%w: no satisfiable occurrence", ErrRRuleInvalid)
	}
	return sched, nil
}

// Canonical returns the normalized RFC 5545 RRULE string (without "RRULE:").
func (r RRuleSchedule) Canonical() string {
	return r.canonical
}

func (r RRuleSchedule) unboundedCopy() RRuleSchedule {
	cp := r
	cp.Count = nil
	cp.HasUntil = false
	cp.UntilUTC = time.Time{}
	cp.UntilDateOnly = false
	cp.UntilFloating = false
	return cp
}

// ViolatesMinInterval reports whether any two consecutive firing times of r
// within r's real validity window (honoring COUNT and UNTIL boundaries) occur
// fewer than minMinutes apart in the target IANA timezone loc, including across
// real DST transitions (spring-forward / fall-back), month-end, and leap-year
// boundaries.
func (r RRuleSchedule) ViolatesMinInterval(minMinutes int, dtstart time.Time, loc *time.Location) bool {
	return r.ViolatesMinIntervalAfter(minMinutes, time.Time{}, dtstart, loc, 0)
}

// ViolatesMinIntervalAfter reports whether any two consecutive remaining firing
// times of r strictly after after (or from dtstart when after is zero), given
// fireCount already-consumed fires against COUNT, occur fewer than minMinutes
// apart in loc.
func (r RRuleSchedule) ViolatesMinIntervalAfter(
	minMinutes int,
	after, dtstart time.Time,
	loc *time.Location,
	fireCount int,
) bool {
	if !r.validSpan() || dtstart.Year() < 1 || dtstart.Year() > 9999 || after.Year() > 9999 {
		return true
	}
	if minMinutes <= 1 {
		return false
	}
	if loc == nil {
		loc = time.UTC
	}
	if dtstart.IsZero() {
		dtstart = time.Date(2024, time.January, 1, 0, 0, 0, 0, loc).UTC()
	} else {
		dtstart = dtstart.UTC().Truncate(time.Second)
	}
	var afterUTC time.Time
	if !after.IsZero() {
		afterUTC = after.UTC()
	}

	minGap := time.Duration(minMinutes) * time.Minute

	const maxExactFiniteCheck = 5000

	// For finite COUNT rules, evaluate real localized remaining occurrences
	// strictly up to remaining = *r.Count - fireCount (never falling back to
	// unbounded probes after 5000) so out-of-lifetime DST transitions are never
	// falsely rejected while late-enabled or anchored schedules are checked
	// against their actual remaining firing points.
	if r.Count != nil {
		remaining := *r.Count - max(fireCount, 0)
		if remaining <= 1 {
			return false
		}
		return r.violatesMinIntervalExactCountAfter(minGap, minMinutes, afterUTC, dtstart, loc, remaining)
	}

	// For UNTIL rules, honor r's exact UNTIL boundary directly (never strip UNTIL).
	if r.HasUntil {
		untilUTC := r.resolveUntilUTC(loc)
		startAfter := dtstart.Add(-time.Second)
		if !afterUTC.IsZero() && afterUTC.After(startAfter) {
			startAfter = afterUTC
		}
		prev, err := r.Next(startAfter, dtstart, loc)
		if err != nil {
			return false
		}
		for i := 0; i < maxExactFiniteCheck; i++ {
			next, err := r.Next(prev, dtstart, loc)
			if err != nil {
				return false // exhausted before UNTIL with zero violations
			}
			if next.Sub(prev) < minGap {
				return true
			}
			prev = next
		}
		return r.violatesMinIntervalProbes(minGap, minMinutes, dtstart, prev, untilUTC, loc)
	}

	// Unbounded rule: fast analytical check within a single hour, followed by
	// real-time probes from max(dtstart, after) and across DST / month-end /
	// leap-year transitions.
	if len(r.ByMinute) >= 2 {
		for i := 1; i < len(r.ByMinute); i++ {
			if r.ByMinute[i]-r.ByMinute[i-1] < minMinutes {
				return true
			}
		}
	}
	startAfter := dtstart.Add(-time.Second)
	if !afterUTC.IsZero() && afterUTC.After(startAfter) {
		startAfter = afterUTC
	}
	if r.violatesMinIntervalWindow(minGap, startAfter, dtstart, loc, rruleMinCheckEvents) {
		return true
	}
	probeStart := dtstart
	if !afterUTC.IsZero() && afterUTC.After(probeStart) {
		probeStart = afterUTC
	}
	return r.violatesMinIntervalProbes(minGap, minMinutes, dtstart, probeStart, time.Time{}, loc)
}

func (r RRuleSchedule) violatesMinIntervalWindow(minGap time.Duration, afterStart, anchor time.Time, zone *time.Location, limit int) bool {
	prev, err := r.Next(afterStart, anchor, zone)
	if err != nil {
		return false
	}
	for i := 0; i < limit; i++ {
		next, err := r.Next(prev, anchor, zone)
		if err != nil {
			break
		}
		if next.Sub(prev) < minGap {
			return true
		}
		prev = next
	}
	return false
}

func (r RRuleSchedule) violatesMinIntervalProbes(minGap time.Duration, minMinutes int, dtstart, probeStart, maxEnd time.Time, loc *time.Location) bool {
	// Probe every real DST transition in loc within [probeStart, min(probeStart+rruleSearchYears, maxEnd)]
	// preserving dtstart's phase so spring-forward gaps are always caught.
	for _, transition := range findDSTTransitionDays(probeStart, loc, rruleSearchYears) {
		afterStart := transition.Add(-24 * time.Hour)
		if !maxEnd.IsZero() && afterStart.After(maxEnd) {
			break
		}
		if afterStart.Before(dtstart.Add(-time.Second)) {
			afterStart = dtstart.Add(-time.Second)
		}
		if r.violatesMinIntervalWindow(minGap, afterStart, dtstart, loc, 96) {
			return true
		}
	}

	// When wrap-around minutes across hour/midnight boundaries can be closer
	// than minMinutes (e.g. BYMINUTE=0,55), also probe month-end / leap-year
	// boundaries in loc preserving dtstart's phase.
	if len(r.ByMinute) >= 2 && (60-r.ByMinute[len(r.ByMinute)-1])+r.ByMinute[0] < minMinutes {
		baseYear := probeStart.In(loc).Year()
		leapYear := baseYear
		for !(leapYear%4 == 0 && (leapYear%100 != 0 || leapYear%400 == 0)) {
			leapYear++
		}
		probes := []time.Time{
			time.Date(baseYear+1, time.January, 28, 0, 0, 0, 0, loc).UTC(),
			time.Date(leapYear, time.February, 27, 0, 0, 0, 0, loc).UTC(),
			time.Date(baseYear, time.December, 29, 0, 0, 0, 0, loc).UTC(),
		}
		for _, probe := range probes {
			if !maxEnd.IsZero() && probe.After(maxEnd) {
				continue
			}
			afterStart := probe
			if afterStart.Before(dtstart.Add(-time.Second)) {
				afterStart = dtstart.Add(-time.Second)
			}
			if r.violatesMinIntervalWindow(minGap, afterStart, dtstart, loc, 96) {
				return true
			}
		}
	}
	return false
}

// findDSTTransitionDays scans [start, start+years] day-by-day in loc and
// returns the UTC timestamps of days where loc's UTC offset changes.
func findDSTTransitionDays(start time.Time, loc *time.Location, years int) []time.Time {
	if loc == nil || loc == time.UTC || years <= 0 {
		return nil
	}
	return findDSTTransitionDaysBetween(start, start.AddDate(years, 0, 2), loc)
}

// DefaultDTStart chooses a valid default DTSTART at or after now in loc so
// odd/even hourly interval combinations (e.g. FREQ=HOURLY;INTERVAL=2;BYHOUR=1)
// anchor cleanly when the caller does not specify an explicit DTSTART.
func (r RRuleSchedule) DefaultDTStart(now time.Time, loc *time.Location) time.Time {
	if loc == nil {
		loc = time.UTC
	}
	base := now.UTC().Truncate(time.Second)
	unbounded := r.unboundedCopy()
	if _, err := unbounded.Next(base.Add(-time.Second), base, loc); err == nil {
		return base
	}
	relaxed := unbounded
	relaxed.Interval = 1
	if first, err := relaxed.Next(base.Add(-time.Second), base, loc); err == nil {
		return first.UTC().Truncate(time.Second)
	}
	return base
}

// RRuleAdvanceResult summarizes advancing an RRULE past one or more elapsed
// windows while accurately tracking COUNT consumption.
type RRuleAdvanceResult struct {
	Consumed         int
	Exhausted        bool
	ExhaustedByCount bool
	NextRunAt        time.Time
}

// AdvanceThrough advances r from its current scheduled occurrence dueAt past
// now in loc, counting dueAt plus every skipped occurrence <= now against COUNT
// so skipping multiple missed windows never exceeds the total COUNT cap.
func (r RRuleSchedule) AdvanceThrough(
	dueAt, now, dtstart time.Time,
	loc *time.Location,
	currentFireCount int,
) (RRuleAdvanceResult, error) {
	if !r.validSpan() || dueAt.Year() < 1 || dueAt.Year() > 9999 || now.Year() > 9999 || dtstart.Year() < 1 || dtstart.Year() > 9999 {
		return RRuleAdvanceResult{}, ErrRRuleInvalid
	}
	if loc == nil {
		loc = time.UTC
	}
	dueAt = dueAt.UTC()
	now = now.UTC()
	if dtstart.IsZero() {
		dtstart = dueAt.Truncate(time.Second)
	} else {
		dtstart = dtstart.UTC().Truncate(time.Second)
	}

	consumed := 1
	if r.Count != nil && currentFireCount+consumed >= *r.Count {
		return RRuleAdvanceResult{
			Consumed:         consumed,
			Exhausted:        true,
			ExhaustedByCount: true,
		}, nil
	}

	if !now.After(dueAt) {
		next, err := r.nextWithStart(dueAt, dtstart, loc)
		if errors.Is(err, ErrRRuleExhausted) {
			return RRuleAdvanceResult{Consumed: consumed, Exhausted: true}, nil
		}
		if err != nil {
			return RRuleAdvanceResult{}, err
		}
		return RRuleAdvanceResult{Consumed: consumed, NextRunAt: next}, nil
	}

	return r.advanceThroughRange(dueAt, now, dtstart, loc, currentFireCount)
}

// Next returns the first occurrence strictly after after (and on or after
// dtstart) evaluated in loc, returned in UTC. Returns ErrRRuleExhausted when
// UNTIL is reached with no further occurrence.
func (r RRuleSchedule) Next(after, dtstart time.Time, loc *time.Location) (time.Time, error) {
	if !r.validSpan() || dtstart.Year() < 1 || dtstart.Year() > 9999 || after.Year() > 9999 {
		return time.Time{}, ErrRRuleInvalid
	}
	if loc == nil {
		loc = time.UTC
	}
	if dtstart.IsZero() {
		dtstart = after.UTC().Truncate(time.Minute)
	}
	return r.nextWithStart(after.UTC(), dtstart.UTC().Truncate(time.Second), loc)
}

// AdvanceThrough has already resolved its anchor. In particular, a due date
// of January 1, year 1 must not be replaced with the end of the range.
func (r RRuleSchedule) nextWithStart(afterUTC, dtstartUTC time.Time, loc *time.Location) (time.Time, error) {
	hasUntil := r.HasUntil
	var untilUTC time.Time
	if hasUntil {
		untilUTC = r.resolveUntilUTC(loc)
		if !untilUTC.After(afterUTC) {
			return time.Time{}, ErrRRuleExhausted
		}
	}

	baseSearch := afterUTC
	if dtstartUTC.After(baseSearch) {
		baseSearch = dtstartUTC
	}
	horizon := baseSearch.AddDate(rruleSearchYears, 0, 2)
	if hasUntil && untilUTC.Before(horizon) {
		horizon = untilUTC
	}

	var candidate time.Time
	var err error
	switch r.Freq {
	case RRuleFreqHourly:
		candidate, err = r.nextHourly(afterUTC, dtstartUTC, horizon, loc)
	case RRuleFreqDaily:
		candidate, err = r.nextDaily(afterUTC, dtstartUTC, horizon, loc)
	case RRuleFreqWeekly:
		candidate, err = r.nextWeekly(afterUTC, dtstartUTC, horizon, loc)
	case RRuleFreqMonthly:
		candidate, err = r.nextMonthly(afterUTC, dtstartUTC, horizon, loc)
	default:
		return time.Time{}, ErrRRuleInvalid
	}
	if err != nil {
		return time.Time{}, err
	}
	if candidate.Year() > 9999 || (hasUntil && candidate.After(untilUTC)) {
		return time.Time{}, ErrRRuleExhausted
	}
	return candidate.UTC(), nil
}

func (r RRuleSchedule) resolveUntilUTC(loc *time.Location) time.Time {
	if r.UntilDateOnly {
		return time.Date(r.UntilY, r.UntilM, r.UntilD, 23, 59, 59, 0, loc).UTC()
	}
	if r.UntilFloating {
		return time.Date(r.UntilY, r.UntilM, r.UntilD, r.UntilHour, r.UntilMin, r.UntilSec, 0, loc).UTC()
	}
	return r.UntilUTC.UTC()
}

func (r RRuleSchedule) effectiveHours(dtstartLocal time.Time) []int {
	if len(r.ByHour) > 0 {
		return r.ByHour
	}
	return []int{dtstartLocal.Hour()}
}

func (r RRuleSchedule) effectiveMinutes(dtstartLocal time.Time) []int {
	if len(r.ByMinute) > 0 {
		return r.ByMinute
	}
	return []int{dtstartLocal.Minute()}
}

func localHourStart(t time.Time, loc *time.Location) time.Time {
	lt := t.In(loc)
	h := time.Date(lt.Year(), lt.Month(), lt.Day(), lt.Hour(), 0, 0, 0, loc).UTC()
	if h.After(t.UTC()) {
		h = h.Add(-time.Hour)
	}
	return h
}

func (r RRuleSchedule) nextHourly(afterUTC, dtstartUTC, horizon time.Time, loc *time.Location) (time.Time, error) {
	dtstartLocal := dtstartUTC.In(loc)
	minutes := r.effectiveMinutes(dtstartLocal)

	// Pure hourly recurrence when no calendar day/hour filters are active.
	// Across DST transitions (including 30-minute shifts such as Australia/Lord_Howe
	// +10:30 <-> +11:00), enumerate candidate slots using both pre- and post-transition
	// UTC offsets so no valid firing point is missed and no nonexistent wall-clock
	// time is emitted, regardless of the anchor's seasonal UTC offset.
	if len(r.ByHour) == 0 && len(r.ByDay) == 0 && len(r.ByMonthDay) == 0 {
		baseHour := localHourStart(dtstartUTC, loc)
		k := max(hourlyIndex(baseHour, afterUTC, r.Interval)-2, 0)
		for {
			hourUTC := hourlyAt(baseHour, k, r.Interval)
			if hourUTC.After(horizon.Add(2 * time.Hour)) {
				break
			}
			for _, cand := range hourlyStepSlots(hourUTC, r.Interval, minutes, loc) {
				if cand.Before(dtstartUTC) || !cand.After(afterUTC) {
					continue
				}
				if cand.After(horizon) {
					if r.HasUntil {
						return time.Time{}, ErrRRuleExhausted
					}
					return time.Time{}, fmt.Errorf("%w: no matching occurrence within %d years", ErrRRuleInvalid, rruleSearchYears)
				}
				return cand, nil
			}
			k++
		}
		if r.HasUntil {
			return time.Time{}, ErrRRuleExhausted
		}
		return time.Time{}, fmt.Errorf("%w: no matching occurrence within %d years", ErrRRuleInvalid, rruleSearchYears)
	}

	// Filtered hourly recurrence: iterate day-by-day in loc.
	dtstartDay := calendarDateOf(dtstartLocal)
	anchorHour := dtstartLocal.Hour()
	startDay := calendarDateOf(afterUTC.In(loc)).AddDate(0, 0, -1)
	if startDay.Before(dtstartDay) {
		startDay = dtstartDay
	}
	horizonDay := calendarDateOf(horizon.In(loc)).AddDate(0, 0, 1)

	for day := startDay; !day.After(horizonDay); day = day.AddDate(0, 0, 1) {
		if !r.matchesDayFilters(day.Year(), day.Month(), day.Day(), day.Weekday()) {
			continue
		}
		hours := r.filteredHours(dtstartDay, day, anchorHour)
		slots := expandDaySlots(day.Year(), day.Month(), day.Day(), hours, minutes, loc)
		for _, cand := range slots {
			if cand.Before(dtstartUTC) || !cand.After(afterUTC) {
				continue
			}
			if cand.After(horizon) {
				if r.HasUntil {
					return time.Time{}, ErrRRuleExhausted
				}
				return time.Time{}, fmt.Errorf("%w: no matching occurrence within %d years", ErrRRuleInvalid, rruleSearchYears)
			}
			return cand, nil
		}
	}
	if r.HasUntil {
		return time.Time{}, ErrRRuleExhausted
	}
	return time.Time{}, fmt.Errorf("%w: no matching occurrence within %d years", ErrRRuleInvalid, rruleSearchYears)
}

func (r RRuleSchedule) nextDaily(afterUTC, dtstartUTC, horizon time.Time, loc *time.Location) (time.Time, error) {
	dtstartLocal := dtstartUTC.In(loc)
	hours := r.effectiveHours(dtstartLocal)
	minutes := r.effectiveMinutes(dtstartLocal)

	anchorDay := calendarDateOf(dtstartLocal)
	afterDay := calendarDateOf(afterUTC.In(loc))
	horizonDay := calendarDateOf(horizon.In(loc)).AddDate(0, 0, 1)

	k := 0
	if diff := calendarDaysBetween(anchorDay, afterDay); diff > 0 {
		k = diff/r.Interval - 1
		if k < 0 {
			k = 0
		}
	}

	for {
		day := anchorDay.AddDate(0, 0, k*r.Interval)
		if day.After(horizonDay) {
			break
		}
		if r.matchesDayFilters(day.Year(), day.Month(), day.Day(), day.Weekday()) {
			slots := expandDaySlots(day.Year(), day.Month(), day.Day(), hours, minutes, loc)
			for _, cand := range slots {
				if cand.Before(dtstartUTC) || !cand.After(afterUTC) {
					continue
				}
				if cand.After(horizon) {
					if r.HasUntil {
						return time.Time{}, ErrRRuleExhausted
					}
					return time.Time{}, fmt.Errorf("%w: no matching occurrence within %d years", ErrRRuleInvalid, rruleSearchYears)
				}
				return cand, nil
			}
		}
		k++
	}
	if r.HasUntil {
		return time.Time{}, ErrRRuleExhausted
	}
	return time.Time{}, fmt.Errorf("%w: no matching occurrence within %d years", ErrRRuleInvalid, rruleSearchYears)
}

func (r RRuleSchedule) nextWeekly(afterUTC, dtstartUTC, horizon time.Time, loc *time.Location) (time.Time, error) {
	dtstartLocal := dtstartUTC.In(loc)
	hours := r.effectiveHours(dtstartLocal)
	minutes := r.effectiveMinutes(dtstartLocal)

	// Determine target weekday offsets (0..6 from WKST).
	var offsets []int
	if len(r.ByDay) == 0 {
		offsets = []int{(int(dtstartLocal.Weekday()) - int(r.Wkst) + 7) % 7}
	} else {
		for _, spec := range r.ByDay {
			off := (int(spec.Weekday) - int(r.Wkst) + 7) % 7
			if !slices.Contains(offsets, off) {
				offsets = append(offsets, off)
			}
		}
		slices.Sort(offsets)
	}

	anchorWeekStart := startOfWeek(calendarDateOf(dtstartLocal), r.Wkst)
	afterWeekStart := startOfWeek(calendarDateOf(afterUTC.In(loc)), r.Wkst)
	horizonDay := calendarDateOf(horizon.In(loc)).AddDate(0, 0, 1)

	k := rruleWeeklyInitialStep(anchorWeekStart, afterWeekStart, r.Interval)

	for {
		weekStart := anchorWeekStart.AddDate(0, 0, k*r.Interval*7)
		if weekStart.After(horizonDay) {
			break
		}
		for _, off := range offsets {
			day := weekStart.AddDate(0, 0, off)
			if day.After(horizonDay) {
				continue
			}
			if !r.matchesMonthDayFilter(day) {
				continue
			}
			slots := expandDaySlots(day.Year(), day.Month(), day.Day(), hours, minutes, loc)
			for _, cand := range slots {
				if cand.Before(dtstartUTC) || !cand.After(afterUTC) {
					continue
				}
				if cand.After(horizon) {
					if r.HasUntil {
						return time.Time{}, ErrRRuleExhausted
					}
					return time.Time{}, fmt.Errorf("%w: no matching occurrence within %d years", ErrRRuleInvalid, rruleSearchYears)
				}
				return cand, nil
			}
		}
		k++
	}
	if r.HasUntil {
		return time.Time{}, ErrRRuleExhausted
	}
	return time.Time{}, fmt.Errorf("%w: no matching occurrence within %d years", ErrRRuleInvalid, rruleSearchYears)
}

func (r RRuleSchedule) nextMonthly(afterUTC, dtstartUTC, horizon time.Time, loc *time.Location) (time.Time, error) {
	dtstartLocal := dtstartUTC.In(loc)
	hours := r.effectiveHours(dtstartLocal)
	minutes := r.effectiveMinutes(dtstartLocal)

	anchorYM := dtstartLocal.Year()*12 + int(dtstartLocal.Month()-1)
	afterLocal := afterUTC.In(loc)
	afterYM := afterLocal.Year()*12 + int(afterLocal.Month()-1)
	horizonLocal := horizon.In(loc)
	horizonYM := horizonLocal.Year()*12 + int(horizonLocal.Month()-1) + 1

	k := 0
	if diff := afterYM - anchorYM; diff > 0 {
		k = diff/r.Interval - 1
		if k < 0 {
			k = 0
		}
	}

	for {
		ym := anchorYM + k*r.Interval
		if ym > horizonYM {
			break
		}
		year := ym / 12
		month := time.Month(ym%12 + 1)
		days := r.matchingDaysInMonth(year, month, dtstartLocal.Day())
		for _, day := range days {
			slots := expandDaySlots(year, month, day, hours, minutes, loc)
			for _, cand := range slots {
				if cand.Before(dtstartUTC) || !cand.After(afterUTC) {
					continue
				}
				if cand.After(horizon) {
					if r.HasUntil {
						return time.Time{}, ErrRRuleExhausted
					}
					return time.Time{}, fmt.Errorf("%w: no matching occurrence within %d years", ErrRRuleInvalid, rruleSearchYears)
				}
				return cand, nil
			}
		}
		k++
	}
	if r.HasUntil {
		return time.Time{}, ErrRRuleExhausted
	}
	return time.Time{}, fmt.Errorf("%w: no matching occurrence within %d years", ErrRRuleInvalid, rruleSearchYears)
}

func (r RRuleSchedule) matchingDaysInMonth(year int, month time.Month, defaultDay int) []int {
	dim := daysInMonth(year, month)
	hasMDay := len(r.ByMonthDay) > 0
	hasBDay := len(r.ByDay) > 0

	if !hasMDay && !hasBDay {
		if defaultDay >= 1 && defaultDay <= dim {
			return []int{defaultDay}
		}
		return nil
	}

	var mdaySet map[int]struct{}
	if hasMDay {
		mdaySet = make(map[int]struct{}, len(r.ByMonthDay))
		for _, md := range r.ByMonthDay {
			d := md
			if md < 0 {
				d = dim + 1 + md
			}
			if d >= 1 && d <= dim {
				mdaySet[d] = struct{}{}
			}
		}
		if len(mdaySet) == 0 {
			return nil
		}
	}

	var bdaySet map[int]struct{}
	if hasBDay {
		bdaySet = make(map[int]struct{}, 8)
		for _, spec := range r.ByDay {
			var matches []int
			for d := 1; d <= dim; d++ {
				wd := time.Date(year, month, d, 12, 0, 0, 0, time.UTC).Weekday()
				if wd == spec.Weekday {
					matches = append(matches, d)
				}
			}
			if spec.Ordinal == 0 {
				for _, d := range matches {
					bdaySet[d] = struct{}{}
				}
			} else if spec.Ordinal > 0 {
				if spec.Ordinal <= len(matches) {
					bdaySet[matches[spec.Ordinal-1]] = struct{}{}
				}
			} else {
				idx := len(matches) + spec.Ordinal
				if idx >= 0 && idx < len(matches) {
					bdaySet[matches[idx]] = struct{}{}
				}
			}
		}
		if len(bdaySet) == 0 {
			return nil
		}
	}

	result := make([]int, 0, 8)
	switch {
	case hasMDay && hasBDay:
		for d := range mdaySet {
			if _, ok := bdaySet[d]; ok {
				result = append(result, d)
			}
		}
	case hasMDay:
		for d := range mdaySet {
			result = append(result, d)
		}
	default:
		for d := range bdaySet {
			result = append(result, d)
		}
	}
	slices.Sort(result)
	return result
}

// Filter in civil hours before constructing any localized candidates.
// expandDaySlots only emits instants that round-trip to the requested hour.
func (r RRuleSchedule) filteredHours(anchorDay, day time.Time, anchorHour int) []int {
	first := anchorHour
	if days := calendarDaysBetween(anchorDay, day); days > 0 {
		first = (anchorHour - days*24) % r.Interval
		if first < 0 {
			first += r.Interval
		}
	}
	var hours []int
	for h := first; h < 24; h += r.Interval {
		if len(r.ByHour) == 0 || slices.Contains(r.ByHour, h) {
			hours = append(hours, h)
		}
	}
	return hours
}

func rruleWeeklyInitialStep(anchorWeekStart, afterWeekStart time.Time, interval int) int {
	diffDays := calendarDaysBetween(anchorWeekStart, afterWeekStart)
	if diffDays <= 0 {
		return 0
	}
	stepDays := interval * 7
	k := diffDays/stepDays - 1
	if k < 0 {
		return 0
	}
	return k
}

func (r RRuleSchedule) matchesMonthDayFilter(day time.Time) bool {
	return len(r.ByMonthDay) == 0 || matchesByMonthDay(day.Year(), day.Month(), day.Day(), r.ByMonthDay)
}

func (r RRuleSchedule) matchesDayFilters(year int, month time.Month, day int, wd time.Weekday) bool {
	if len(r.ByMonthDay) > 0 && !matchesByMonthDay(year, month, day, r.ByMonthDay) {
		return false
	}
	if len(r.ByDay) > 0 {
		matched := false
		for _, spec := range r.ByDay {
			if spec.Weekday == wd {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
	}
	return true
}

func matchesByMonthDay(year int, month time.Month, day int, byMonthDay []int) bool {
	dim := daysInMonth(year, month)
	for _, md := range byMonthDay {
		target := md
		if md < 0 {
			target = dim + 1 + md
		}
		if target == day {
			return true
		}
	}
	return false
}

func expandDaySlots(year int, month time.Month, day int, hours, minutes []int, loc *time.Location) []time.Time {
	slots := make([]time.Time, 0, len(hours)*len(minutes))
	for _, h := range hours {
		for _, m := range minutes {
			candLocal := time.Date(year, month, day, h, m, 0, 0, loc)
			// Skip non-existent DST spring-forward local wall-clock times rather
			// than allowing time.Date to silently normalize them onto a neighboring hour.
			if candLocal.Year() != year ||
				candLocal.Month() != month ||
				candLocal.Day() != day ||
				candLocal.Hour() != h ||
				candLocal.Minute() != m {
				continue
			}
			slots = append(slots, candLocal.UTC())
		}
	}
	slices.SortFunc(slots, func(a, b time.Time) int {
		switch {
		case a.Before(b):
			return -1
		case a.After(b):
			return 1
		default:
			return 0
		}
	})
	return slices.CompactFunc(slots, func(a, b time.Time) bool {
		return a.Equal(b)
	})
}

func calendarDateOf(t time.Time) time.Time {
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC)
}

func calendarDaysBetween(from, to time.Time) int {
	return int((to.Unix() - from.Unix()) / 86400)
}

func startOfWeek(day time.Time, wkst time.Weekday) time.Time {
	diff := (int(day.Weekday()) - int(wkst) + 7) % 7
	return day.AddDate(0, 0, -diff)
}

func daysInMonth(year int, month time.Month) int {
	return time.Date(year, month+1, 0, 0, 0, 0, 0, time.UTC).Day()
}

func parseStrictPositiveInt(raw string, minVal, maxVal int) (int, error) {
	if raw == "" {
		return 0, ErrRRuleInvalid
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, ErrRRuleInvalid
		}
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v < minVal || v > maxVal {
		return 0, ErrRRuleInvalid
	}
	return v, nil
}

func parseRRuleIntList(raw string, minVal, maxVal int, forbidZero bool) ([]int, error) {
	atoms := strings.Split(raw, ",")
	if len(atoms) == 0 {
		return nil, ErrRRuleInvalid
	}
	out := make([]int, 0, len(atoms))
	for _, atom := range atoms {
		if atom == "" {
			return nil, ErrRRuleInvalid
		}
		sign := 1
		digits := atom
		if digits[0] == '+' {
			digits = digits[1:]
		} else if digits[0] == '-' {
			sign = -1
			digits = digits[1:]
		}
		if digits == "" {
			return nil, ErrRRuleInvalid
		}
		for i := 0; i < len(digits); i++ {
			if digits[i] < '0' || digits[i] > '9' {
				return nil, ErrRRuleInvalid
			}
		}
		n, err := strconv.Atoi(digits)
		if err != nil {
			return nil, ErrRRuleInvalid
		}
		val := sign * n
		if val < minVal || val > maxVal || (forbidZero && val == 0) {
			return nil, ErrRRuleInvalid
		}
		if !slices.Contains(out, val) {
			out = append(out, val)
		}
	}
	slices.Sort(out)
	return out, nil
}

func parseRRuleByDay(raw string) ([]RRuleByDay, error) {
	atoms := strings.Split(raw, ",")
	if len(atoms) == 0 {
		return nil, ErrRRuleInvalid
	}
	out := make([]RRuleByDay, 0, len(atoms))
	for _, atom := range atoms {
		upper := strings.ToUpper(atom)
		if len(upper) < 2 {
			return nil, fmt.Errorf("%w: invalid BYDAY token %q", ErrRRuleInvalid, atom)
		}
		code := upper[len(upper)-2:]
		wd, ok := rruleWeekdayFromCode[code]
		if !ok {
			return nil, fmt.Errorf("%w: invalid BYDAY weekday %q", ErrRRuleInvalid, atom)
		}
		prefix := upper[:len(upper)-2]
		ordinal := 0
		if prefix != "" {
			sign := 1
			digits := prefix
			if digits[0] == '+' {
				digits = digits[1:]
			} else if digits[0] == '-' {
				sign = -1
				digits = digits[1:]
			}
			if digits == "" {
				return nil, fmt.Errorf("%w: invalid BYDAY ordinal %q", ErrRRuleInvalid, atom)
			}
			n, err := parseStrictPositiveInt(digits, 1, 5)
			if err != nil {
				return nil, fmt.Errorf("%w: invalid BYDAY ordinal %q", ErrRRuleInvalid, atom)
			}
			ordinal = sign * n
		}
		spec := RRuleByDay{Ordinal: ordinal, Weekday: wd}
		if !slices.Contains(out, spec) {
			out = append(out, spec)
		}
	}
	slices.SortFunc(out, func(a, b RRuleByDay) int {
		if a.Ordinal != b.Ordinal {
			return a.Ordinal - b.Ordinal
		}
		return ((int(a.Weekday) + 6) % 7) - ((int(b.Weekday) + 6) % 7)
	})
	return out, nil
}

func parseRRuleUntil(raw string, sched *RRuleSchedule) error {
	upper := strings.ToUpper(raw)
	// RFC 5545 UTC date-time: YYYYMMDDTHHMMSSZ
	if len(upper) == 16 && upper[8] == 'T' && upper[15] == 'Z' {
		t, err := time.Parse("20060102T150405Z", upper)
		if err != nil {
			return fmt.Errorf("%w: invalid UNTIL timestamp", ErrRRuleInvalid)
		}
		sched.HasUntil = true
		sched.UntilUTC = t.UTC()
		return nil
	}
	// RFC 5545 floating local date-time: YYYYMMDDTHHMMSS
	if len(upper) == 15 && upper[8] == 'T' {
		t, err := time.Parse("20060102T150405", upper)
		if err != nil {
			return fmt.Errorf("%w: invalid UNTIL timestamp", ErrRRuleInvalid)
		}
		sched.HasUntil = true
		sched.UntilFloating = true
		sched.UntilY, sched.UntilM, sched.UntilD = t.Year(), t.Month(), t.Day()
		sched.UntilHour, sched.UntilMin, sched.UntilSec = t.Hour(), t.Minute(), t.Second()
		return nil
	}
	// RFC 5545 date-only: YYYYMMDD
	if len(upper) == 8 {
		t, err := time.Parse("20060102", upper)
		if err != nil {
			return fmt.Errorf("%w: invalid UNTIL date", ErrRRuleInvalid)
		}
		sched.HasUntil = true
		sched.UntilDateOnly = true
		sched.UntilY, sched.UntilM, sched.UntilD = t.Year(), t.Month(), t.Day()
		return nil
	}
	// Convenience RFC 3339 timestamp
	if t, err := time.Parse(time.RFC3339, raw); err == nil {
		sched.HasUntil = true
		sched.UntilUTC = t.UTC()
		return nil
	}
	return fmt.Errorf("%w: invalid UNTIL format", ErrRRuleInvalid)
}

func (r RRuleSchedule) formatCanonical() string {
	parts := []string{"FREQ=" + string(r.Freq)}
	if r.Interval > 1 {
		parts = append(parts, "INTERVAL="+strconv.Itoa(r.Interval))
	}
	if len(r.ByMonthDay) > 0 {
		items := make([]string, len(r.ByMonthDay))
		for i, v := range r.ByMonthDay {
			items[i] = strconv.Itoa(v)
		}
		parts = append(parts, "BYMONTHDAY="+strings.Join(items, ","))
	}
	if len(r.ByDay) > 0 {
		items := make([]string, len(r.ByDay))
		for i, spec := range r.ByDay {
			code := rruleCodeFromWeekday[spec.Weekday]
			if spec.Ordinal != 0 {
				items[i] = strconv.Itoa(spec.Ordinal) + code
			} else {
				items[i] = code
			}
		}
		parts = append(parts, "BYDAY="+strings.Join(items, ","))
	}
	if len(r.ByHour) > 0 {
		items := make([]string, len(r.ByHour))
		for i, v := range r.ByHour {
			items[i] = strconv.Itoa(v)
		}
		parts = append(parts, "BYHOUR="+strings.Join(items, ","))
	}
	if len(r.ByMinute) > 0 {
		items := make([]string, len(r.ByMinute))
		for i, v := range r.ByMinute {
			items[i] = strconv.Itoa(v)
		}
		parts = append(parts, "BYMINUTE="+strings.Join(items, ","))
	}
	if r.Count != nil {
		parts = append(parts, "COUNT="+strconv.Itoa(*r.Count))
	} else if r.HasUntil {
		switch {
		case r.UntilDateOnly:
			parts = append(parts, fmt.Sprintf("UNTIL=%04d%02d%02d", r.UntilY, r.UntilM, r.UntilD))
		case r.UntilFloating:
			parts = append(parts, fmt.Sprintf("UNTIL=%04d%02d%02dT%02d%02d%02d", r.UntilY, r.UntilM, r.UntilD, r.UntilHour, r.UntilMin, r.UntilSec))
		default:
			parts = append(parts, "UNTIL="+r.UntilUTC.UTC().Format("20060102T150405Z"))
		}
	}
	if r.Wkst != time.Monday {
		parts = append(parts, "WKST="+rruleCodeFromWeekday[r.Wkst])
	}
	return strings.Join(parts, ";")
}
