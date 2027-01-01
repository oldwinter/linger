package reminder

import (
	"errors"
	"testing"
	"time"
)

func TestRRuleMonthlyCalendarCount(t *testing.T) {
	at := func(year int, month time.Month, day int) time.Time {
		return time.Date(year, month, day, 9, 0, 0, 0, time.UTC)
	}
	dtstart := at(2024, 1, 1)
	cases := []struct {
		name string
		raw  string
		want []time.Time
	}{
		{
			name: "31st skips short months",
			raw:  "FREQ=MONTHLY;BYMONTHDAY=31;COUNT=5",
			want: []time.Time{
				at(2024, 1, 31), at(2024, 3, 31), at(2024, 5, 31), at(2024, 7, 31), at(2024, 8, 31),
			},
		},
		{
			name: "29th includes only leap February",
			raw:  "FREQ=MONTHLY;BYMONTHDAY=29;COUNT=14",
			want: []time.Time{
				at(2024, 1, 29), at(2024, 2, 29), at(2024, 3, 29), at(2024, 4, 29),
				at(2024, 5, 29), at(2024, 6, 29), at(2024, 7, 29), at(2024, 8, 29),
				at(2024, 9, 29), at(2024, 10, 29), at(2024, 11, 29), at(2024, 12, 29),
				at(2025, 1, 29), at(2025, 3, 29),
			},
		},
		{
			name: "31st keeps five month interval across years",
			raw:  "FREQ=MONTHLY;INTERVAL=5;BYMONTHDAY=31;COUNT=4",
			// June and November 2024, April and September 2025, and February 2026 have no 31st.
			want: []time.Time{at(2024, 1, 31), at(2026, 7, 31), at(2026, 12, 31), at(2027, 5, 31)},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rule, err := ParseRRule(tc.raw)
			if err != nil {
				t.Fatal(err)
			}
			checkAdvance := func(prior int, through time.Time, wantTotal int) {
				t.Helper()
				got, err := rule.AdvanceThrough(tc.want[prior], through, dtstart, time.UTC, prior)
				if err != nil {
					t.Fatalf("AdvanceThrough(%v, %v): %v", tc.want[prior], through, err)
				}
				want := RRuleAdvanceResult{Consumed: wantTotal - prior}
				if wantTotal == len(tc.want) {
					want.Exhausted = true
					want.ExhaustedByCount = true
				} else {
					want.NextRunAt = tc.want[wantTotal]
				}
				if got != want {
					t.Fatalf("AdvanceThrough(%v, %v, prior=%d) = %+v, want %+v", tc.want[prior], through, prior, got, want)
				}
			}

			after := dtstart
			for i, due := range tc.want {
				got, err := rule.Next(after, dtstart, time.UTC)
				if err != nil || !got.Equal(due) {
					t.Fatalf("Next(%v) = %v, %v, want %v", after, got, err, due)
				}
				after = got
				if i > 0 {
					checkAdvance(0, due.Add(-time.Second), i)
				}
				checkAdvance(0, due, i+1)
			}

			// Next finds calendar candidates. The scheduler tracks COUNT across calls.
			n := len(tc.want)
			checkAdvance(0, at(2028, 1, 1), n)
			checkAdvance(1, at(2028, 1, 1), n)
			cadence := Cadence{Kind: "rrule", Timezone: "UTC", RRule: tc.raw, RRuleDTStart: &dtstart, RRuleFireCount: n}
			if next, err := nextRunAt(cadence, after); !errors.Is(err, ErrRRuleExhausted) || !next.IsZero() {
				t.Fatalf("nextRunAt after %d occurrences = %v, %v, want no next run and ErrRRuleExhausted", n, next, err)
			}
		})
	}
}
