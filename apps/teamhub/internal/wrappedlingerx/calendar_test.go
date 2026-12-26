package wrappedlingerx

import (
	"testing"
	"time"
)

func TestTrailingWindowAtMidnightTransitions(t *testing.T) {
	for _, tc := range []struct {
		zone, today, start, end string
	}{
		// Go normalizes the nonexistent midnight backward in Santiago and forward in Cairo.
		{"America/Santiago", "2026-09-06", "2026-08-08T04:00:00Z", "2026-09-07T03:00:00Z"},
		{"Africa/Cairo", "2026-04-24", "2026-03-25T22:00:00Z", "2026-04-24T21:00:00Z"},
		// The missing midnight can also be either boundary of the half-open interval.
		{"America/Santiago", "2026-09-05", "2026-08-07T04:00:00Z", "2026-09-06T04:00:00Z"},
		{"America/Santiago", "2026-10-05", "2026-09-06T04:00:00Z", "2026-10-06T03:00:00Z"},
		// Both occurrences of Havana's repeated midnight belong to the first day.
		{"America/Havana", "2025-12-01", "2025-11-02T04:00:00Z", "2025-12-02T05:00:00Z"},
	} {
		t.Run(tc.zone+"/"+tc.today, func(t *testing.T) {
			now, err := time.Parse(time.RFC3339, tc.today+"T12:00:00Z")
			if err != nil {
				t.Fatal(err)
			}
			b, err := NormalizeWindow(now, QueryInput{Period: Period30d, TimeZone: tc.zone})
			if err != nil {
				t.Fatal(err)
			}
			if b.StartUTC.Format(time.RFC3339) != tc.start || b.EndUTC.Format(time.RFC3339) != tc.end {
				t.Errorf("got [%v, %v), want [%s, %s)", b.StartUTC, b.EndUTC, tc.start, tc.end)
			}
			if b.EndLocalDate.Format(time.DateOnly) != tc.today || !b.StartLocalDate.AddDate(0, 0, 29).Equal(b.EndLocalDate) {
				t.Errorf("local dates %v to %v, want 30 days through %s", b.StartLocalDate, b.EndLocalDate, tc.today)
			}
			s := ComputeSummary(now, b, RawSnapshot{ActivityBuckets: []ActivityBucketFact{
				{LocalDate: tc.today, LocalHour: 10, TotalMessages: 1},
			}})
			if s.Crew.TimelineLabels[29] != tc.today[5:] || s.Crew.TimelineCounts[29] != 1 || s.Meta.ActiveDays != 1 {
				t.Errorf("last bucket %q count %d, active days %d", s.Crew.TimelineLabels[29], s.Crew.TimelineCounts[29], s.Meta.ActiveDays)
			}
		})
	}
}
