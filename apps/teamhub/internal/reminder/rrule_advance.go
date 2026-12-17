package reminder

import (
	"errors"
	"slices"
	"time"
)

// Hourly anchors are whole seconds. Use Unix seconds for the index and
// offset so an old DTSTART cannot saturate Sub or overflow nanoseconds.
// Years 1..9999 and the bounded search windows fit comfortably in int64.
func hourlyIndex(base, at time.Time, interval int) int64 {
	return (at.Unix() - base.Unix()) / (int64(interval) * 3600)
}

func hourlyAt(base time.Time, index int64, interval int) time.Time {
	return time.Unix(base.Unix()+index*int64(interval)*3600, 0).UTC()
}

// Sparse filters can skip many periods per occurrence. Stop validation
// conservatively if a finite rule cannot be checked within this budget.
const maxRRuleScanSteps = 2 * maxRRuleCount

// Filtered hourly rules can expand up to 1,440 slots per day, or skip
// many consecutive days. Bound both costs when an exact scan is needed.
const (
	maxFilteredHourlyDays  = 16_384
	maxFilteredHourlySlots = 8_192
)

// hourlyStepSlots returns all valid occurrence instants in ascending UTC order
// for one pure-hourly step anchored at hourUTC in loc.
//
// For INTERVAL=1, consecutive steps [hourUTC, hourUTC+1h) form a disjoint
// partition of UTC time; enumerating candidates under every UTC offset observed
// inside that 1-hour window guarantees that sub-hour DST shifts (such as
// Australia/Lord_Howe +10:30 <-> +11:00) never miss valid instants regardless of
// the anchor's seasonal offset and never double-emit non-repeated local slots.
//
// For INTERVAL>1, each step selects one local wall-clock hour (Y, M, D, H) and
// evaluates every offset present around hourUTC so multi-hour spacing preserves
// local hour boundaries while still covering repeated fall-back sub-slots.
func hourlyStepSlots(hourUTC time.Time, interval int, minutes []int, loc *time.Location) []time.Time {
	if interval <= 1 {
		return hourlyWindowSlots(hourUTC, minutes, loc)
	}
	return hourlyLocalHourSlots(hourUTC, minutes, loc)
}

func hourlyWindowSlots(hourUTC time.Time, minutes []int, loc *time.Location) []time.Time {
	winStart := hourUTC.UTC().Truncate(time.Minute)
	winEnd := winStart.Add(time.Hour)
	offsets := make([]int, 0, 3)
	for _, probe := range []time.Time{winStart, winStart.Add(30 * time.Minute), winEnd.Add(-time.Minute)} {
		_, off := probe.In(loc).Zone()
		if !slices.Contains(offsets, off) {
			offsets = append(offsets, off)
		}
	}
	slots := make([]time.Time, 0, len(minutes)*len(offsets))
	for _, off := range offsets {
		// Floor within the hour even before the epoch and for offsets
		// containing seconds. Candidates stay on the UTC minute grid.
		winStartLocalMin := int(((winStart.Unix()+int64(off))%3600 + 3600) % 3600 / 60)
		for _, m := range minutes {
			deltaMin := (m - winStartLocalMin + 60) % 60
			cand := winStart.Add(time.Duration(deltaMin) * time.Minute)
			if cand.In(loc).Minute() == m {
				slots = append(slots, cand)
			}
		}
	}
	return sortAndCompactUTCTimes(slots)
}

func hourlyLocalHourSlots(hourUTC time.Time, minutes []int, loc *time.Location) []time.Time {
	localHour := hourUTC.In(loc)
	year, month, day, hour := localHour.Year(), localHour.Month(), localHour.Day(), localHour.Hour()
	offsets := make([]int, 0, 3)
	for _, shift := range []time.Duration{-2 * time.Hour, 0, 2 * time.Hour} {
		_, off := hourUTC.Add(shift).In(loc).Zone()
		if !slices.Contains(offsets, off) {
			offsets = append(offsets, off)
		}
	}
	slots := make([]time.Time, 0, len(minutes)*len(offsets))
	for _, off := range offsets {
		for _, m := range minutes {
			cand := time.Date(year, month, day, hour, m, 0, 0, time.UTC).Add(-time.Duration(off) * time.Second)
			candLocal := cand.In(loc)
			if candLocal.Year() != year ||
				candLocal.Month() != month ||
				candLocal.Day() != day ||
				candLocal.Hour() != hour ||
				candLocal.Minute() != m {
				continue
			}
			slots = append(slots, cand)
		}
	}
	return sortAndCompactUTCTimes(slots)
}

func sortAndCompactUTCTimes(slots []time.Time) []time.Time {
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

// findDSTTransitionDaysBetween scans [start-1d, end+2d] day-by-day in loc and
// returns UTC noon timestamps of days whose UTC offset differs from the prior day.
func findDSTTransitionDaysBetween(start, end time.Time, loc *time.Location) []time.Time {
	if loc == nil || loc == time.UTC || !end.After(start) {
		return nil
	}
	localStart := start.In(loc)
	localEnd := end.In(loc)
	// Walk UTC calendar dates. A local date can be skipped entirely by a
	// time zone change, in which case local AddDate can repeat an instant.
	day := calendarDateOf(localStart).AddDate(0, 0, -1)
	endDay := calendarDateOf(localEnd).AddDate(0, 0, 2)
	noon := func(d time.Time) time.Time {
		return time.Date(d.Year(), d.Month(), d.Day(), 12, 0, 0, 0, loc)
	}
	_, prevOffset := noon(day).Zone()
	var transitions []time.Time
	for d := day.AddDate(0, 0, 1); !d.After(endDay); d = d.AddDate(0, 0, 1) {
		cur := noon(d)
		_, off := cur.Zone()
		if off != prevOffset {
			transitions = append(transitions, cur.UTC())
			prevOffset = off
		}
	}
	return transitions
}

// countOccurrencesInRange counts every occurrence cand of r satisfying
// cand >= dtstartUTC && cand > afterUTC && !cand.After(endUTC) in loc.
// When limit > 0, counting stops early once count reaches limit.
func (r RRuleSchedule) countOccurrencesInRange(
	afterUTC, endUTC, dtstartUTC time.Time,
	loc *time.Location,
	limit int,
) (int, error) {
	if !endUTC.After(afterUTC) || endUTC.Before(dtstartUTC) {
		return 0, nil
	}
	switch r.Freq {
	case RRuleFreqHourly:
		return r.countHourlyInRange(afterUTC, endUTC, dtstartUTC, loc, limit), nil
	case RRuleFreqDaily:
		return r.countDailyInRange(afterUTC, endUTC, dtstartUTC, loc, limit), nil
	case RRuleFreqWeekly:
		return r.countWeeklyInRange(afterUTC, endUTC, dtstartUTC, loc, limit), nil
	case RRuleFreqMonthly:
		return r.countMonthlyInRange(afterUTC, endUTC, dtstartUTC, loc, limit), nil
	default:
		return 0, ErrRRuleInvalid
	}
}

// Some Go versions report the start of December 31 as the end of a
// projected zone in leap years. Advance to the next UTC year in that case
// so a walk over ZoneBounds cannot stall on the same boundary.
func hourlyZoneEnd(local time.Time) time.Time {
	_, end := local.ZoneBounds()
	if !end.IsZero() && !end.After(local) {
		return time.Date(local.UTC().Year()+1, 1, 1, 0, 0, 0, 0, time.UTC).In(local.Location())
	}
	return end
}

// For INTERVAL=1 the hourly windows partition UTC minutes. In a
// constant-offset segment each full 60-minute block contains every requested
// minute exactly once, even for historical offsets with nonzero seconds.
func countHourlyWindows(after, end, dtstart time.Time, minutes []int, loc *time.Location, limit int) int {
	first := after.Truncate(time.Minute).Add(time.Minute)
	if first.Before(dtstart) {
		first = dtstart.Add(time.Minute - time.Nanosecond).Truncate(time.Minute)
	}
	count := 0
	for !first.After(end) {
		local := first.In(loc)
		change := hourlyZoneEnd(local)
		last := end
		if !change.IsZero() && !change.After(end) {
			last = change.Add(-time.Nanosecond)
		}
		n := (last.Unix()-first.Unix())/60 + 1
		count += int(n/60) * len(minutes)
		startMinute := local.Minute()
		for _, m := range minutes {
			if (m-startMinute+60)%60 < int(n%60) {
				count++
			}
		}
		if limit > 0 && count >= limit {
			return limit
		}
		first = time.Unix(first.Unix()+n*60, 0).UTC()
	}
	return count
}

// hourlyLocalHourSlots probes two hours either side of each anchor. Only
// bulk-count steps whose entire probe range lies in one zone segment.
func stableHourlySteps(hour time.Time, interval int, loc *time.Location, steps int64) int64 {
	start, end := hour.In(loc).ZoneBounds()
	if !start.IsZero() && hour.Add(-2*time.Hour).Before(start) {
		return 0
	}
	if !end.IsZero() {
		last := end.Add(-2*time.Hour - time.Second)
		if last.Before(hour) {
			return 0
		}
		steps = min(steps, hourlyIndex(hour, last, interval)+1)
	}
	return steps
}

func (r RRuleSchedule) countHourlyInRange(
	afterUTC, endUTC, dtstartUTC time.Time,
	loc *time.Location,
	limit int,
) int {
	dtstartLocal := dtstartUTC.In(loc)
	minutes := r.effectiveMinutes(dtstartLocal)
	count := 0

	if len(r.ByHour) == 0 && len(r.ByDay) == 0 && len(r.ByMonthDay) == 0 {
		if r.Interval == 1 {
			return countHourlyWindows(afterUTC, endUTC, dtstartUTC, minutes, loc, limit)
		}
		baseHour := localHourStart(dtstartUTC, loc)
		if endUTC.Before(baseHour) {
			return 0
		}
		kStart := max(hourlyIndex(baseHour, afterUTC, r.Interval)-2, 0)
		kEnd := hourlyIndex(baseHour, endUTC, r.Interval) + 2
		var (
			hasLast     bool
			lastEmitted time.Time
		)

		for k := kStart; k <= kEnd; {
			hourUTC := hourlyAt(baseHour, k, r.Interval)
			if hourUTC.After(endUTC.Add(2 * time.Hour)) {
				break
			}
			// A step's local hour can start before its UTC anchor after
			// fractional offset changes. Leave both partial ends to enumeration.
			earliest := hourUTC.Add(-time.Hour)
			if earliest.After(afterUTC) && !earliest.Before(dtstartUTC) && (!hasLast || earliest.After(lastEmitted)) &&
				!hourUTC.Add(time.Hour).After(endUTC) {
				fullHours := hourlyIndex(hourUTC, endUTC.Add(-time.Hour), r.Interval) + 1
				fullHours = stableHourlySteps(hourUTC, r.Interval, loc, fullHours)
				if fullHours > 0 {
					add := fullHours * int64(len(minutes))
					if limit > 0 && int64(count)+add >= int64(limit) {
						return limit
					}
					count += int(add)
					slots := hourlyStepSlots(hourUTC, r.Interval, minutes, loc)
					lastEmitted = hourlyAt(slots[len(slots)-1], fullHours-1, r.Interval)
					hasLast = true
					k += fullHours
					continue
				}
			}
			for _, cand := range hourlyStepSlots(hourUTC, r.Interval, minutes, loc) {
				if cand.Before(dtstartUTC) || !cand.After(afterUTC) || cand.After(endUTC) {
					continue
				}
				if hasLast && !cand.After(lastEmitted) {
					continue
				}
				lastEmitted = cand
				hasLast = true
				count++
				if limit > 0 && count >= limit {
					return limit
				}
			}
			k++
		}
		return count
	}

	dtstartDay := calendarDateOf(dtstartLocal)
	anchorHour := dtstartLocal.Hour()
	startDay := calendarDateOf(afterUTC.In(loc)).AddDate(0, 0, -1)
	if startDay.Before(dtstartDay) {
		startDay = dtstartDay
	}
	endDay := calendarDateOf(endUTC.In(loc)).AddDate(0, 0, 1)

	for day := startDay; !day.After(endDay); day = day.AddDate(0, 0, 1) {
		if !r.matchesDayFilters(day.Year(), day.Month(), day.Day(), day.Weekday()) {
			continue
		}
		hours := r.filteredHours(dtstartDay, day, anchorHour)
		for _, cand := range expandDaySlots(day.Year(), day.Month(), day.Day(), hours, minutes, loc) {
			if cand.Before(dtstartUTC) || !cand.After(afterUTC) || cand.After(endUTC) {
				continue
			}
			count++
			if limit > 0 && count >= limit {
				return limit
			}
		}
	}
	return count
}

func (r RRuleSchedule) countDailyInRange(
	afterUTC, endUTC, dtstartUTC time.Time,
	loc *time.Location,
	limit int,
) int {
	dtstartLocal := dtstartUTC.In(loc)
	hours := r.effectiveHours(dtstartLocal)
	minutes := r.effectiveMinutes(dtstartLocal)
	anchorDay := calendarDateOf(dtstartLocal)
	afterDay := calendarDateOf(afterUTC.In(loc))
	endDay := calendarDateOf(endUTC.In(loc)).AddDate(0, 0, 1)

	k := 0
	if diff := calendarDaysBetween(anchorDay, afterDay); diff > 0 {
		k = diff/r.Interval - 1
		if k < 0 {
			k = 0
		}
	}

	slotsPerDay := int64(len(hours) * len(minutes))
	canFastUTC := loc == time.UTC && len(r.ByDay) == 0 && len(r.ByMonthDay) == 0
	count := 0
	for {
		day := anchorDay.AddDate(0, 0, k*r.Interval)
		if day.After(endDay) {
			break
		}
		if canFastUTC && day.After(afterUTC) && !day.Before(dtstartUTC) && !day.Add(24*time.Hour-time.Minute).After(endUTC) {
			lastFullDay := calendarDateOf(endUTC.Add(-(24*time.Hour - time.Minute)))
			if !day.After(lastFullDay) {
				fullSteps := int64(calendarDaysBetween(day, lastFullDay)/r.Interval) + 1
				add := fullSteps * slotsPerDay
				if limit > 0 && int64(count)+add >= int64(limit) {
					return limit
				}
				count += int(add)
				k += int(fullSteps)
				continue
			}
		}
		if r.matchesDayFilters(day.Year(), day.Month(), day.Day(), day.Weekday()) {
			for _, cand := range expandDaySlots(day.Year(), day.Month(), day.Day(), hours, minutes, loc) {
				if cand.Before(dtstartUTC) || !cand.After(afterUTC) || cand.After(endUTC) {
					continue
				}
				count++
				if limit > 0 && count >= limit {
					return limit
				}
			}
		}
		k++
	}
	return count
}

func (r RRuleSchedule) weeklyWeekdayOffsets(dtstartLocal time.Time) []int {
	if len(r.ByDay) == 0 {
		return []int{(int(dtstartLocal.Weekday()) - int(r.Wkst) + 7) % 7}
	}
	var offsets []int
	for _, spec := range r.ByDay {
		off := (int(spec.Weekday) - int(r.Wkst) + 7) % 7
		if !slices.Contains(offsets, off) {
			offsets = append(offsets, off)
		}
	}
	slices.Sort(offsets)
	return offsets
}

func (r RRuleSchedule) countWeeklyInRange(
	afterUTC, endUTC, dtstartUTC time.Time,
	loc *time.Location,
	limit int,
) int {
	dtstartLocal := dtstartUTC.In(loc)
	hours := r.effectiveHours(dtstartLocal)
	minutes := r.effectiveMinutes(dtstartLocal)
	offsets := r.weeklyWeekdayOffsets(dtstartLocal)

	anchorWeekStart := startOfWeek(calendarDateOf(dtstartLocal), r.Wkst)
	afterWeekStart := startOfWeek(calendarDateOf(afterUTC.In(loc)), r.Wkst)
	endDay := calendarDateOf(endUTC.In(loc)).AddDate(0, 0, 1)

	k := rruleWeeklyInitialStep(anchorWeekStart, afterWeekStart, r.Interval)

	count := 0
	for {
		weekStart := anchorWeekStart.AddDate(0, 0, k*r.Interval*7)
		if weekStart.After(endDay) {
			break
		}
		for _, off := range offsets {
			day := weekStart.AddDate(0, 0, off)
			if day.After(endDay) {
				continue
			}
			if !r.matchesMonthDayFilter(day) {
				continue
			}
			for _, cand := range expandDaySlots(day.Year(), day.Month(), day.Day(), hours, minutes, loc) {
				if cand.Before(dtstartUTC) || !cand.After(afterUTC) || cand.After(endUTC) {
					continue
				}
				count++
				if limit > 0 && count >= limit {
					return limit
				}
			}
		}
		k++
	}
	return count
}

func (r RRuleSchedule) countMonthlyInRange(
	afterUTC, endUTC, dtstartUTC time.Time,
	loc *time.Location,
	limit int,
) int {
	dtstartLocal := dtstartUTC.In(loc)
	hours := r.effectiveHours(dtstartLocal)
	minutes := r.effectiveMinutes(dtstartLocal)

	anchorYM := dtstartLocal.Year()*12 + int(dtstartLocal.Month()-1)
	afterLocal := afterUTC.In(loc)
	afterYM := afterLocal.Year()*12 + int(afterLocal.Month()-1)
	endLocal := endUTC.In(loc)
	endYM := endLocal.Year()*12 + int(endLocal.Month()-1) + 1

	k := 0
	if diff := afterYM - anchorYM; diff > 0 {
		k = diff/r.Interval - 1
		if k < 0 {
			k = 0
		}
	}

	count := 0
	for {
		ym := anchorYM + k*r.Interval
		if ym > endYM {
			break
		}
		year := ym / 12
		month := time.Month(ym%12 + 1)
		for _, day := range r.matchingDaysInMonth(year, month, dtstartLocal.Day()) {
			for _, cand := range expandDaySlots(year, month, day, hours, minutes, loc) {
				if cand.Before(dtstartUTC) || !cand.After(afterUTC) || cand.After(endUTC) {
					continue
				}
				count++
				if limit > 0 && count >= limit {
					return limit
				}
			}
		}
		k++
	}
	return count
}

// violatesMinIntervalExactCountAfter evaluates consecutive firing gaps strictly
// within the first maxCount real occurrences of r in loc satisfying
// cand >= dtstartUTC (and cand > afterUTC when afterUTC is non-zero), stopping
// at the exact maxCount-th occurrence without probing beyond the rule's lifetime.
func (r RRuleSchedule) violatesMinIntervalExactCountAfter(
	minGap time.Duration,
	minMinutes int,
	afterUTC, dtstartUTC time.Time,
	loc *time.Location,
	maxCount int,
) bool {
	if maxCount <= 1 {
		return false
	}
	var (
		hasPrev bool
		prev    time.Time
		count   int
	)
	eligible := func(cand time.Time) bool {
		if cand.Before(dtstartUTC) {
			return false
		}
		if !afterUTC.IsZero() && !cand.After(afterUTC) {
			return false
		}
		return true
	}
	observe := func(cand time.Time) (violated bool, done bool) {
		if hasPrev && !cand.After(prev) {
			return false, false
		}
		if hasPrev && cand.Sub(prev) < minGap {
			return true, true
		}
		prev = cand
		hasPrev = true
		count++
		return false, count >= maxCount
	}
	lastAnchor := func() time.Time {
		if hasPrev {
			return prev
		}
		if !afterUTC.IsZero() && afterUTC.After(dtstartUTC) {
			return afterUTC
		}
		return dtstartUTC
	}

	switch r.Freq {
	case RRuleFreqHourly:
		return r.violatesMinIntervalExactCountHourly(minGap, minMinutes, afterUTC, dtstartUTC, loc, maxCount, &hasPrev, &prev, &count, eligible, observe, lastAnchor)
	case RRuleFreqDaily:
		dtstartLocal := dtstartUTC.In(loc)
		hours := r.effectiveHours(dtstartLocal)
		minutes := r.effectiveMinutes(dtstartLocal)
		start := dtstartUTC
		if afterUTC.After(start) {
			start = afterUTC
		}
		if maxCount > maxFilteredHourlySlots && hourlyMinuteGridSafe(hours, minutes, minMinutes, start, loc) {
			return false
		}
		anchorDay := calendarDateOf(dtstartLocal)
		k := 0
		if !afterUTC.IsZero() && afterUTC.After(dtstartUTC) {
			if diff := calendarDaysBetween(anchorDay, calendarDateOf(afterUTC.In(loc))); diff > 0 {
				k = max(diff/r.Interval-1, 0)
			}
		}
		for steps := 0; ; k, steps = k+1, steps+1 {
			day := anchorDay.AddDate(0, 0, k*r.Interval)
			if steps >= maxRRuleScanSteps || day.Year() > 9999 {
				return true
			}
			if day.After(calendarDateOf(lastAnchor().In(loc)).AddDate(rruleSearchYears, 0, 2)) {
				return false
			}
			if !r.matchesDayFilters(day.Year(), day.Month(), day.Day(), day.Weekday()) {
				continue
			}
			for _, cand := range expandDaySlots(day.Year(), day.Month(), day.Day(), hours, minutes, loc) {
				if !eligible(cand) {
					continue
				}
				if violated, done := observe(cand); done {
					return violated
				}
			}
		}
	case RRuleFreqWeekly:
		dtstartLocal := dtstartUTC.In(loc)
		hours := r.effectiveHours(dtstartLocal)
		minutes := r.effectiveMinutes(dtstartLocal)
		start := dtstartUTC
		if afterUTC.After(start) {
			start = afterUTC
		}
		if maxCount > maxFilteredHourlySlots && hourlyMinuteGridSafe(hours, minutes, minMinutes, start, loc) {
			return false
		}
		offsets := r.weeklyWeekdayOffsets(dtstartLocal)
		anchorWeekStart := startOfWeek(calendarDateOf(dtstartLocal), r.Wkst)
		k := 0
		if !afterUTC.IsZero() && afterUTC.After(dtstartUTC) {
			k = rruleWeeklyInitialStep(anchorWeekStart, startOfWeek(calendarDateOf(afterUTC.In(loc)), r.Wkst), r.Interval)
		}
		for steps := 0; ; k, steps = k+1, steps+1 {
			weekStart := anchorWeekStart.AddDate(0, 0, k*r.Interval*7)
			if steps >= maxRRuleScanSteps || weekStart.Year() > 9999 {
				return true
			}
			if weekStart.After(calendarDateOf(lastAnchor().In(loc)).AddDate(rruleSearchYears, 0, 2)) {
				return false
			}
			for _, off := range offsets {
				day := weekStart.AddDate(0, 0, off)
				if len(r.ByMonthDay) > 0 && !matchesByMonthDay(day.Year(), day.Month(), day.Day(), r.ByMonthDay) {
					continue
				}
				for _, cand := range expandDaySlots(day.Year(), day.Month(), day.Day(), hours, minutes, loc) {
					if !eligible(cand) {
						continue
					}
					if violated, done := observe(cand); done {
						return violated
					}
				}
			}
		}
	case RRuleFreqMonthly:
		dtstartLocal := dtstartUTC.In(loc)
		hours := r.effectiveHours(dtstartLocal)
		minutes := r.effectiveMinutes(dtstartLocal)
		anchorYM := dtstartLocal.Year()*12 + int(dtstartLocal.Month()-1)
		k := 0
		if !afterUTC.IsZero() && afterUTC.After(dtstartUTC) {
			afterLocal := afterUTC.In(loc)
			afterYM := afterLocal.Year()*12 + int(afterLocal.Month()-1)
			if diff := afterYM - anchorYM; diff > 0 {
				k = max(diff/r.Interval-1, 0)
			}
		}
		for steps := 0; ; k, steps = k+1, steps+1 {
			ym := anchorYM + k*r.Interval
			year := ym / 12
			month := time.Month(ym%12 + 1)
			if steps >= maxRRuleScanSteps || year > 9999 {
				return true
			}
			horizonLocal := lastAnchor().In(loc).AddDate(rruleSearchYears, 0, 2)
			if ym > horizonLocal.Year()*12+int(horizonLocal.Month()-1)+1 {
				return false
			}
			for _, day := range r.matchingDaysInMonth(year, month, dtstartLocal.Day()) {
				for _, cand := range expandDaySlots(year, month, day, hours, minutes, loc) {
					if !eligible(cand) {
						continue
					}
					if violated, done := observe(cand); done {
						return violated
					}
				}
			}
		}
	default:
		return false
	}
}

// Removing hours or days cannot shrink the minimum gap on the full
// repeating minute grid. Within a constant-offset segment the smallest
// possible gap is the minimum circular spacing in minutes. Across a zone
// transition from offset o1 to o2 at instant T, any pair of occurrences
// (t1 < T <= t2) satisfies (t2 - t1) = (m2 - m1)*60 - (o2 - o1) (mod 3600),
// and a sub-minGap pair also requires an allowed hour on both sides of T
// within minGap when hours is non-empty. Otherwise fall back to exact slots.
func hourlyMinuteGridSafe(hours, minutes []int, minMinutes int, start time.Time, loc *time.Location) bool {
	if len(minutes) == 0 {
		return false
	}
	prev := minutes[len(minutes)-1] - 60
	for _, m := range minutes {
		if m-prev < minMinutes {
			return false
		}
		prev = m
	}
	minGapSec := int64(minMinutes) * 60
	type zoneSeg struct {
		offset int
		end    int64
	}
	local := start.In(loc)
	_, curOffset := local.Zone()
	var recent []zoneSeg
	checkedDeltas := make(map[int]bool, 4)

	deltaSafe := func(deltaSec int) bool {
		mod := ((deltaSec % 3600) + 3600) % 3600
		if mod == 0 {
			return true
		}
		if safe, ok := checkedDeltas[mod]; ok {
			return safe
		}
		for _, m1 := range minutes {
			for _, m2 := range minutes {
				rem := (((int64(m2-m1)*60 - int64(mod)) % 3600) + 3600) % 3600
				if rem > 0 && rem < minGapSec {
					checkedDeltas[mod] = false
					return false
				}
			}
		}
		checkedDeltas[mod] = true
		return true
	}

	hourRangeMatches := func(fromUnix, toUnix int64, offsetSec int) bool {
		if len(hours) == 0 {
			return true
		}
		h1 := int(((fromUnix+int64(offsetSec))%86400 + 86400) % 86400 / 3600)
		h2 := int(((toUnix+int64(offsetSec))%86400 + 86400) % 86400 / 3600)
		return slices.Contains(hours, h1) || (h2 != h1 && slices.Contains(hours, h2))
	}

	for {
		end := hourlyZoneEnd(local)
		if end.IsZero() || end.UTC().Year() > 9999 {
			return true
		}
		endUnix := end.UTC().Unix()
		_, nextOffset := end.Zone()
		kept := recent[:0]
		for _, seg := range recent {
			if endUnix-seg.end < minGapSec {
				kept = append(kept, seg)
			}
		}
		kept = append(kept, zoneSeg{offset: curOffset, end: endUnix})
		recent = kept
		for _, seg := range recent {
			if deltaSafe(nextOffset - seg.offset) {
				continue
			}
			if hourRangeMatches(endUnix-minGapSec+1, seg.end-1, seg.offset) &&
				hourRangeMatches(endUnix, seg.end+minGapSec-1, nextOffset) {
				return false
			}
		}
		curOffset = nextOffset
		local = end
	}
}

func (r RRuleSchedule) violatesMinIntervalExactCountHourly(
	minGap time.Duration,
	minMinutes int,
	afterUTC, dtstartUTC time.Time,
	loc *time.Location,
	maxCount int,
	hasPrev *bool,
	prev *time.Time,
	count *int,
	eligible func(time.Time) bool,
	observe func(time.Time) (bool, bool),
	lastAnchor func() time.Time,
) bool {
	dtstartLocal := dtstartUTC.In(loc)
	minutes := r.effectiveMinutes(dtstartLocal)

	if len(r.ByHour) == 0 && len(r.ByDay) == 0 && len(r.ByMonthDay) == 0 {
		baseHour := localHourStart(dtstartUTC, loc)
		var (
			intraGapSmall bool
			wrapGapSmall  bool
		)
		kStart := max(hourlyIndex(baseHour, afterUTC, r.Interval)-2, 0)
		for i := 1; i < len(minutes); i++ {
			if minutes[i]-minutes[i-1] < minMinutes {
				intraGapSmall = true
				break
			}
		}
		wrapGapSmall = (r.Interval*60-minutes[len(minutes)-1])+minutes[0] < minMinutes

		k := kStart
		for steps := 0; ; steps++ {
			hourUTC := hourlyAt(baseHour, k, r.Interval)
			if steps >= maxRRuleScanSteps || hourUTC.Year() > 9999 {
				return true
			}
			if hourUTC.After(lastAnchor().AddDate(rruleSearchYears, 0, 2)) {
				return false
			}
			// In a stable segment the same ordered slots repeat at every
			// step. Check both the join with prev and the wrap within the block.
			if *hasPrev && (r.Interval == 1 || hourUTC.Add(-time.Hour).After(*prev)) {
				fullHours := int64((maxCount - *count) / len(minutes))
				segHours := stableHourlySteps(hourUTC, r.Interval, loc, fullHours)
				if segHours >= 2 {
					slots := hourlyStepSlots(hourUTC, r.Interval, minutes, loc)
					lastSlot := hourlyAt(slots[len(slots)-1], segHours-1, r.Interval)
					if lastSlot.Year() > 9999 || intraGapSmall || wrapGapSmall || slots[0].Sub(*prev) < minGap {
						return true
					}
					*count += int(segHours) * len(minutes)
					*prev = lastSlot
					k += segHours
					if *count >= maxCount {
						return false
					}
					continue
				}
			}
			for _, cand := range hourlyStepSlots(hourUTC, r.Interval, minutes, loc) {
				if !eligible(cand) {
					continue
				}
				if violated, done := observe(cand); done {
					return violated
				}
			}
			k++
		}
	}

	// Try the grid proof first for counts that cannot fit in the scan
	// budget. Smaller counts may still exhaust it on sparse calendars.
	start := dtstartUTC
	if afterUTC.After(start) {
		start = afterUTC
	}
	if maxCount > maxFilteredHourlySlots && hourlyMinuteGridSafe(r.ByHour, minutes, minMinutes, start, loc) {
		return false
	}
	// Fail closed if neither a proof nor a bounded exact scan can decide.
	overBudget := func() bool {
		return maxCount > maxFilteredHourlySlots || !hourlyMinuteGridSafe(r.ByHour, minutes, minMinutes, start, loc)
	}
	remainingSlots := maxFilteredHourlySlots
	dtstartDay := calendarDateOf(dtstartLocal)
	anchorHour := dtstartLocal.Hour()
	startDay := dtstartDay
	if !afterUTC.IsZero() && afterUTC.After(dtstartUTC) {
		if candidateDay := calendarDateOf(afterUTC.In(loc)).AddDate(0, 0, -1); candidateDay.After(startDay) {
			startDay = candidateDay
		}
	}
	for day, steps := startDay, 0; ; day, steps = day.AddDate(0, 0, 1), steps+1 {
		if steps >= maxFilteredHourlyDays {
			return overBudget()
		}
		if day.Year() > 9999 {
			return true
		}
		if day.After(calendarDateOf(lastAnchor().In(loc)).AddDate(rruleSearchYears, 0, 2)) {
			return false
		}
		if !r.matchesDayFilters(day.Year(), day.Month(), day.Day(), day.Weekday()) {
			continue
		}
		hours := r.filteredHours(dtstartDay, day, anchorHour)
		remainingSlots -= len(hours) * len(minutes)
		if remainingSlots < 0 {
			return overBudget()
		}
		for _, cand := range expandDaySlots(day.Year(), day.Month(), day.Day(), hours, minutes, loc) {
			if !eligible(cand) {
				continue
			}
			if violated, done := observe(cand); done {
				return violated
			}
		}
	}
}

func (r RRuleSchedule) advanceThroughRange(
	dueAt, now, dtstart time.Time,
	loc *time.Location,
	currentFireCount int,
) (RRuleAdvanceResult, error) {
	consumed := 1
	endBound := now
	if r.HasUntil {
		if untilUTC := r.resolveUntilUTC(loc); untilUTC.Before(endBound) {
			endBound = untilUTC
		}
	}
	limit := 0
	if r.Count != nil {
		limit = *r.Count - currentFireCount - consumed
		if limit <= 0 {
			return RRuleAdvanceResult{
				Consumed:         consumed,
				Exhausted:        true,
				ExhaustedByCount: true,
			}, nil
		}
	}
	skipped, err := r.countOccurrencesInRange(dueAt, endBound, dtstart, loc, limit)
	if err != nil {
		return RRuleAdvanceResult{}, err
	}
	consumed += skipped
	if r.Count != nil && currentFireCount+consumed >= *r.Count {
		return RRuleAdvanceResult{
			Consumed:         consumed,
			Exhausted:        true,
			ExhaustedByCount: true,
		}, nil
	}
	next, nextErr := r.nextWithStart(now, dtstart, loc)
	if errors.Is(nextErr, ErrRRuleExhausted) {
		return RRuleAdvanceResult{Consumed: consumed, Exhausted: true}, nil
	}
	if nextErr != nil {
		return RRuleAdvanceResult{}, nextErr
	}
	return RRuleAdvanceResult{Consumed: consumed, NextRunAt: next}, nil
}
