package reminder

import (
	"context"
	"errors"
	"slices"
	"time"
)

// Treat both versions as enabled at the window start. In particular an
// interval starts a full period later and RRULE COUNT begins at zero.
// Actual runs are reported separately, never inferred from these slots.
func backtestSlots(ctx context.Context, c Cadence, start, end time.Time) ([]time.Time, error) {
	if c.Kind == "once" {
		if c.RunAt != nil && !c.RunAt.Before(start) && c.RunAt.Before(end) {
			return []time.Time{c.RunAt.UTC()}, nil
		}
		return nil, nil
	}
	after := start.Add(-time.Nanosecond)
	if c.Kind == "every_n_minutes" {
		after = start
	}
	next := func(at time.Time) (time.Time, error) { return nextRunAt(c, at) }
	var count *int
	if c.Kind == "rrule" {
		rule, err := ParseRRule(c.RRule)
		if err != nil {
			return nil, err
		}
		loc, err := time.LoadLocation(c.Timezone)
		if err != nil {
			return nil, ErrInvalid
		}
		anchor := resolveDefaultRRuleDTStart(c.RRule, c.Timezone, start)
		if rule.ViolatesMinIntervalAfter(minIntervalMinutes, after, anchor, loc, 0) {
			return nil, ErrRRuleInvalid
		}
		count = rule.Count
		next = func(at time.Time) (time.Time, error) { return rule.Next(at, anchor, loc) }
	}
	var out []time.Time
	for len(out) <= backtestLimit && (count == nil || len(out) < *count) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		at, err := next(after)
		if errors.Is(err, ErrRRuleExhausted) {
			break
		}
		if err != nil {
			return nil, err
		}
		if !at.After(after) {
			return nil, ErrInvalid
		}
		if !at.Before(end) {
			break
		}
		out = append(out, at.UTC())
		after = at
	}
	return out, nil
}

func compareSchedules(ctx context.Context, saved, draft Cadence, start, end time.Time) ([]BacktestItem, bool, error) {
	slots := make(map[time.Time]BacktestItem)
	for i, c := range []Cadence{saved, draft} {
		times, err := backtestSlots(ctx, c, start, end)
		if err != nil {
			return nil, false, err
		}
		for _, at := range times {
			item, ok := slots[at]
			if !ok {
				item = BacktestItem{At: at, Source: "schedule", Saved: BacktestDecision{Reason: "off_schedule"}, Draft: BacktestDecision{Reason: "off_schedule"}}
			}
			if i == 0 {
				item.Saved.Reason = "due"
			} else {
				item.Draft.Reason = "due"
			}
			slots[at] = item
		}
	}
	items := make([]BacktestItem, 0, len(slots))
	for _, item := range slots {
		items = append(items, item)
	}
	slices.SortFunc(items, func(a, b BacktestItem) int { return a.At.Compare(b.At) })
	return items[:min(len(items), backtestLimit)], len(items) > backtestLimit, nil
}
