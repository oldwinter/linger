package reminder

import (
	"errors"
	"testing"
	"time"
)

func TestRRuleMonthlyTimeZones(t *testing.T) {
	cases := []struct {
		name     string
		zone     string
		raw      string
		wantUTC  []string // The first occurrence is also DTSTART.
		through  string   // An additional cutoff between occurrences.
		consumed int
	}{
		{
			name: "Kathmandu first of month at 00:15",
			zone: "Asia/Kathmandu",
			raw:  "FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=1;BYHOUR=0;BYMINUTE=15;COUNT=3",
			// January, March and May 1 at +05:45 all fall in the previous UTC month.
			wantUTC:  []string{"2023-12-31T18:30:00Z", "2024-02-29T18:30:00Z", "2024-04-30T18:30:00Z"},
			through:  "2024-03-01T00:00:00Z",
			consumed: 2,
		},
		{
			name:     "New York skips missing March 10 at 02:30",
			zone:     "America/New_York",
			raw:      "FREQ=MONTHLY;BYMONTHDAY=10;BYHOUR=2;BYMINUTE=30;COUNT=3",
			wantUTC:  []string{"2024-02-10T07:30:00Z", "2024-04-10T06:30:00Z", "2024-05-10T06:30:00Z"},
			through:  "2024-03-10T07:30:00Z", // No replacement at 03:30 EDT.
			consumed: 1,
		},
		{
			name:     "New York fires only at the first 01:30 on November 3",
			zone:     "America/New_York",
			raw:      "FREQ=MONTHLY;BYMONTHDAY=3;BYHOUR=1;BYMINUTE=30;COUNT=3",
			wantUTC:  []string{"2024-10-03T05:30:00Z", "2024-11-03T05:30:00Z", "2024-12-03T06:30:00Z"},
			through:  "2024-11-03T06:30:00Z", // The second 01:30 (EST) consumes nothing.
			consumed: 2,
		},
		{
			name: "Lord Howe skips 02:15 but keeps 02:30 after the half-hour jump",
			zone: "Australia/Lord_Howe",
			raw:  "FREQ=MONTHLY;BYMONTHDAY=6;BYHOUR=2;BYMINUTE=15,30;COUNT=5",
			wantUTC: []string{
				"2024-09-05T15:45:00Z", "2024-09-05T16:00:00Z",
				"2024-10-05T15:30:00Z", // October 6 starts daylight time at 02:30 +11:00.
				"2024-11-05T15:15:00Z", "2024-11-05T15:30:00Z",
			},
			through:  "2024-10-05T15:45:00Z",
			consumed: 3,
		},
		{
			name: "Lord Howe 01:15 to 02:15 spans 90 minutes on April 7",
			zone: "Australia/Lord_Howe",
			raw:  "FREQ=MONTHLY;BYMONTHDAY=7;BYHOUR=1,2;BYMINUTE=15;COUNT=6",
			wantUTC: []string{
				"2024-03-06T14:15:00Z", "2024-03-06T15:15:00Z",
				"2024-04-06T14:15:00Z", "2024-04-06T15:45:00Z",
				"2024-05-06T14:45:00Z", "2024-05-06T15:45:00Z",
			},
			through:  "2024-04-06T15:15:00Z", // 01:45 +10:30, still before 02:15.
			consumed: 3,
		},
		{
			name: "New York inherits 09:15 from DTSTART across both offset changes",
			zone: "America/New_York",
			raw:  "FREQ=MONTHLY;INTERVAL=4;BYMONTHDAY=15;COUNT=4",
			wantUTC: []string{
				"2024-02-15T14:15:00Z", "2024-06-15T13:15:00Z",
				"2024-10-15T13:15:00Z", "2025-02-15T14:15:00Z",
			},
			through:  "2024-11-03T06:00:00Z",
			consumed: 3,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			loc, err := time.LoadLocation(tc.zone)
			if err != nil {
				t.Fatal(err)
			}
			rule, err := ParseRRule(tc.raw)
			if err != nil {
				t.Fatal(err)
			}
			parseUTC := func(s string) time.Time {
				t.Helper()
				at, err := time.Parse(time.RFC3339, s)
				if err != nil {
					t.Fatal(err)
				}
				return at
			}
			want := make([]time.Time, len(tc.wantUTC))
			for i, s := range tc.wantUTC {
				want[i] = parseUTC(s)
			}
			start := want[0]
			checkAdvance := func(prior int, through time.Time, total int) {
				t.Helper()
				got, err := rule.AdvanceThrough(want[prior], through, start, loc, prior)
				expected := RRuleAdvanceResult{Consumed: total - prior}
				if total == len(want) {
					expected.Exhausted = true
					expected.ExhaustedByCount = true
				} else {
					expected.NextRunAt = want[total]
				}
				if err != nil || got != expected {
					t.Errorf("AdvanceThrough(%v, prior=%d) = %+v, %v, want %+v", through, prior, got, err, expected)
				}
			}

			after := start.Add(-time.Second)
			for i, due := range want {
				got, err := rule.Next(after, start, loc)
				if err != nil || !got.Equal(due) {
					t.Errorf("Next(%v) = %v, %v, want %v", after, got, err, due)
				}
				after = due
				if i > 0 {
					checkAdvance(0, due.Add(-time.Second), i)
				}
				checkAdvance(0, due, i+1)
				checkAdvance(0, due.Add(time.Second), i+1)
			}
			checkAdvance(0, parseUTC(tc.through), tc.consumed)
			end := parseUTC("2025-12-31T23:59:59Z")
			checkAdvance(0, end, len(want))
			checkAdvance(tc.consumed, end, len(want))

			cadence := Cadence{Kind: "rrule", Timezone: tc.zone, RRule: tc.raw, RRuleDTStart: &start, RRuleFireCount: len(want)}
			if next, err := nextRunAt(cadence, after); !errors.Is(err, ErrRRuleExhausted) || !next.IsZero() {
				t.Errorf("nextRunAt after COUNT = %v, %v, want no next run and ErrRRuleExhausted", next, err)
			}
		})
	}
}
