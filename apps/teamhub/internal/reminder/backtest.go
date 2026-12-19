package reminder

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const backtestLimit = 200

// BacktestInput pairs a draft with the saved revision and a half-open time range.
type BacktestInput struct {
	Revision        int64
	Start, End      time.Time
	Draft           Cadence
	WaitInstruction *string
}

// BacktestDecision explains one trigger's result without disclosing event values.
type BacktestDecision struct {
	Reason string
	Rule   int
}

// BacktestItem compares both triggers on the same event or scheduled instant.
type BacktestItem struct {
	At            time.Time
	Source, Event string
	Saved, Draft  BacktestDecision
	DuplicateOf   int
}

// BacktestResult separates sample coverage and recorded runs from trigger decisions.
type BacktestResult struct {
	Items          []BacktestItem
	MissingSources []string
	ScheduledRuns  int
	Truncated      bool
}

// BacktestEvent is in-memory only. A delivery without its original payload
// must not be treated as an event with an empty body or a known sender.
type BacktestEvent struct {
	At           time.Time
	Listener     EventListenerEvent
	Waits        []OnceWaitEvent
	MetadataOnly bool
	Incomplete   bool
}

// BacktestHistory reads authorized events in the caller's snapshot and reports truncation.
type BacktestHistory func(context.Context, pgx.Tx, Authority, time.Time, time.Time, []string, int) ([]BacktestEvent, bool, error)

// BacktestForHuman compares conditions with the editor's saved revision in a
// single read-only snapshot. No mutation, precheck or routing service is used.
func (s *Service) BacktestForHuman(ctx context.Context, accountID, id string, in BacktestInput, history BacktestHistory) (BacktestResult, error) {
	var result BacktestResult
	if !isValidRoutineID(id) || in.Revision < 1 || in.Start.IsZero() || !in.Start.Before(in.End) ||
		in.End.Sub(in.Start) > 31*24*time.Hour || in.End.After(s.currentTime()) {
		return result, ErrInvalid
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly, IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return result, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	// ResolveReminderHumanRoomAuthority locks membership for writes. Perform
	// its participation check here without locking any live rows.
	var auth Authority
	err = tx.QueryRow(ctx, `SELECT r.tenant_id, r.room_id, a.id
 FROM room_reminders r JOIN rooms room ON room.id=r.room_id AND room.tenant_id=r.tenant_id
 JOIN actors a ON a.tenant_id=r.tenant_id AND a.account_id=$2 AND a.kind='human'
 JOIN room_members m ON m.room_id=room.id AND m.actor_id=a.id
 WHERE r.id=$1 AND room.deleted_at IS NULL AND room.archived_at IS NULL
 AND room_actor_participating(room.id, a.id)`, id, accountID).Scan(&auth.TenantID, &auth.RoomID, &auth.ActorID)
	if err != nil {
		return result, notFound(err)
	}
	q := store.New(tx)
	row, err := q.GetRoomReminder(ctx, store.GetRoomReminderParams{ID: id, TenantID: auth.TenantID, RoomID: auth.RoomID})
	if err != nil {
		return result, notFound(err)
	}
	owner, err := resolveExistingEventOwnedRoutineOwnerTx(ctx, q, auth.TenantID, row)
	if err != nil {
		return result, err
	}
	if owner != auth.ActorID {
		return result, ErrForbidden
	}
	if row.Revision != in.Revision {
		return result, ErrConflict
	}
	saved := FromRecord(row)
	if saved.Listener != nil || saved.WatchPR != nil || isInternalQuotaResetRoutine(row) {
		return result, ErrInvalid
	}
	draft, err := validateCadenceInput(in.Draft)
	if err != nil {
		return result, err
	}
	if saved.Cadence.Kind == "event_listener" || saved.Cadence.Kind == "once_wait" {
		if draft.Kind != saved.Cadence.Kind {
			return result, ErrInvalid
		}
		if err := verifyEventCreatorMatchesOwnerTx(ctx, q, auth.TenantID, row.CreatedByActorID, auth.ActorID); err != nil {
			return result, err
		}
		for _, rule := range draft.EventRules {
			if rule.WebhookID != "" {
				if err := CheckWebhookEndpoint(ctx, q, auth.TenantID, auth.ActorID, rule.WebhookID); err != nil {
					if errors.Is(err, ErrWebhookRevoked) {
						return result, ErrEventRuleInvalid
					}
					return result, err
				}
			}
		}
		sources := backtestSources(saved.Cadence, draft)
		events, limited, err := history(ctx, tx, auth, in.Start, in.End, sources, backtestLimit)
		if err != nil {
			return result, err
		}
		identities := make(map[string][]OwnerExternalIdentity)
		for _, source := range sources {
			if !slices.ContainsFunc(events, func(e BacktestEvent) bool {
				return e.Listener.Source == source || slices.ContainsFunc(e.Waits, func(w OnceWaitEvent) bool { return w.Source == source })
			}) {
				result.MissingSources = append(result.MissingSources, source)
				continue
			}
			if draft.Kind == "once_wait" {
				continue
			}
			ids, err := loadOwnerExternalIdentities(ctx, q, auth.TenantID, auth.ActorID, source)
			if err != nil {
				return result, err
			}
			identities[source] = ids
		}
		instruction := saved.Instruction
		if in.WaitInstruction != nil {
			instruction = *in.WaitInstruction
		}
		result.Truncated = limited
		result.Items, err = compareEvents(ctx, events, saved.Cadence, draft, saved.Instruction, instruction, identities)
		return result, err
	}
	if draft.Kind == "event_listener" || draft.Kind == "once_wait" {
		return result, ErrInvalid
	}
	err = tx.QueryRow(ctx, `SELECT count(*) FROM routine_runs
 WHERE routine_id=$1 AND tenant_id=$2 AND room_id=$3 AND trigger_kind='scheduled'
 AND started_at >= $4 AND started_at < $5`, id, auth.TenantID, auth.RoomID, in.Start, in.End).Scan(&result.ScheduledRuns)
	if err != nil {
		return result, err
	}
	result.Items, result.Truncated, err = compareSchedules(ctx, saved.Cadence, draft, in.Start.UTC(), in.End.UTC())
	return result, err
}

func backtestSources(saved, draft Cadence) []string {
	var sources []string
	for _, c := range []Cadence{saved, draft} {
		if c.Kind == "once_wait" {
			sources = append(sources, c.WaitEventSource)
		}
		for _, r := range c.EventRules {
			sources = append(sources, r.Source)
		}
	}
	slices.Sort(sources)
	return slices.Compact(sources)
}

func compareEvents(ctx context.Context, events []BacktestEvent, saved, draft Cadence, savedText, draftText string, identities map[string][]OwnerExternalIdentity) ([]BacktestItem, error) {
	type receipt struct{ scope, id string }
	seen := make(map[receipt]int)
	items := make([]BacktestItem, 0, len(events))
	var savedWait, draftWait backtestWait
	for _, e := range events {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		ev := e.Listener
		item := BacktestItem{At: e.At.UTC(), Source: ev.Source}
		if _, allowed := eventListenerAllowedEventsBySource[ev.Source][ev.Event]; allowed {
			item.Event = ev.Event
		}
		if ev.EventID != "" {
			key := receipt{eventListenerSourceScope(ev), normalizeStableEventID(ev.EventID)}
			item.DuplicateOf = seen[key]
			if item.DuplicateOf == 0 {
				seen[key] = len(items) + 1
			}
		}
		if saved.Kind == "once_wait" {
			item.Saved = savedWait.evaluate(saved, savedText, e, item.DuplicateOf == 0)
			item.Draft = draftWait.evaluate(draft, draftText, e, item.DuplicateOf == 0)
		} else {
			item.Saved = listenerDecision(saved.EventRules, e, identities[ev.Source])
			item.Draft = listenerDecision(draft.EventRules, e, identities[ev.Source])
		}
		items = append(items, item)
	}
	return items, nil
}

type backtestWait struct {
	consumed, uncertain bool
}

func (state *backtestWait) evaluate(c Cadence, instruction string, e BacktestEvent, unique bool) BacktestDecision {
	if state.consumed {
		return BacktestDecision{Reason: "consumed"}
	}
	if !e.At.Before(*c.RunAt) {
		return BacktestDecision{Reason: "deadline"}
	}
	if e.MetadataOnly || e.Incomplete {
		if e.Listener.Source != c.WaitEventSource && c.WaitEventSource != "channel" {
			return BacktestDecision{Reason: "source"}
		}
		if unique {
			state.uncertain = true
		}
		return BacktestDecision{Reason: "incomplete"}
	}
	reason := "source"
	for _, w := range e.Waits {
		source, key, _ := normalizeOnceWaitEvent(w)
		if source != c.WaitEventSource {
			continue
		}
		if key != c.WaitEventKey {
			if reason == "source" {
				reason = "subject"
			}
			continue
		}
		if matchesOnceWaitCandidate(c.WaitEventKinds, instruction, w) {
			if unique {
				state.consumed = true
			}
			// An earlier incomplete event may have satisfied this wait.
			if state.uncertain {
				return BacktestDecision{Reason: "incomplete"}
			}
			return BacktestDecision{Reason: "match"}
		}
		reason = "kind"
	}
	return BacktestDecision{Reason: reason}
}

func listenerDecision(rules []EventRule, e BacktestEvent, ids []OwnerExternalIdentity) BacktestDecision {
	best := BacktestDecision{Reason: "source"}
	for i, rule := range rules {
		if rule.Source != e.Listener.Source {
			continue
		}
		reason := eventRuleDecision(rule, e.Listener, ids)
		if e.Incomplete || e.MetadataOnly && (rule.Source != "webhook" || reason == "contains") {
			reason = "incomplete"
		}
		decision := BacktestDecision{Reason: reason, Rule: i + 1}
		if reason == "match" {
			return decision
		}
		if best.Reason == "source" || best.Reason == "kind" || reason == "incomplete" {
			best = decision
		}
	}
	return best
}
