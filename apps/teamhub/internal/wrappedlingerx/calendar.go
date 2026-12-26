package wrappedlingerx

import "time"

// Represent civil dates in UTC so date arithmetic never crosses a clock change.
func calendarDate(local time.Time) time.Time {
	y, m, d := local.Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
}

// Resolve each boundary independently. A missing midnight may normalize
// backward into yesterday (Santiago) or forward to today's first hour (Cairo).
func startOfDateUTC(date time.Time, loc *time.Location) time.Time {
	y, m, d := date.Date()
	start := time.Date(y, m, d, 0, 0, 0, 0, loc)
	if calendarDate(start).Before(date) {
		_, transition := start.ZoneBounds()
		return transition.UTC()
	}
	// If Date chose the second occurrence of midnight, use the earlier offset.
	before := start.Add(-time.Nanosecond)
	if calendarDate(before).Equal(date) {
		_, offset := before.Zone()
		return date.Add(-time.Duration(offset) * time.Second)
	}
	return start.UTC()
}
