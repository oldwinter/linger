package proactive

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// EventBurstDebounce holds non-urgent external events briefly in River so
	// rapid multi-message bursts on the same thread coalesce before triage.
	EventBurstDebounce = 1500 * time.Millisecond

	// maxCoalescedFollowUps caps attached secondary burst events per combined
	// proactive event so a pathological storm cannot bloat prompts or jobs.
	maxCoalescedFollowUps = 20
)

// CoalescedFollowUp is one secondary event folded into a primary Event sharing
// the same (tenant, owner, source, external_id, authority) thread key.
type CoalescedFollowUp struct {
	State    string      `json:"state,omitempty"`
	Kind     string      `json:"kind,omitempty"`
	Summary  string      `json:"summary"`
	OccursAt *time.Time  `json:"occurs_at,omitempty"`
	AllDay   bool        `json:"all_day,omitempty"`
	Urgent   bool        `json:"urgent,omitempty"`
	Actor    *EventActor `json:"actor,omitempty"`
}

func eventCoalesceKey(event Event) string {
	return strings.Join([]string{
		strings.TrimSpace(event.TenantID),
		strings.TrimSpace(event.OwnerActorID),
		strings.TrimSpace(event.Source),
		strings.TrimSpace(event.ExternalID),
		eventAuthorityKey(event),
	}, "\x00")
}

func eventAuthorityKey(event Event) string {
	if event.Grant != nil {
		return fmt.Sprintf("grant:%s:%d:%s:%s:%s",
			event.Grant.TenantID, event.Grant.Revision, event.Grant.ID,
			event.Grant.ConnectionID, event.Grant.AgentActorID)
	}
	if computerID := strings.TrimSpace(event.ComputerID); computerID != "" {
		return "computer:" + computerID
	}
	if webhookID := strings.TrimSpace(event.WebhookEndpointID); webhookID != "" {
		return "webhook:" + webhookID
	}
	return "none"
}

// CoalesceEvents deterministically folds multiple events sharing the same
// (tenant, owner, source, external_id, authority) into one combined Event with
// secondary items attached in FollowUps. Distinct threads preserve arrival order.
func CoalesceEvents(events []Event) []Event {
	if len(events) <= 1 {
		return events
	}
	type group struct {
		primary      Event
		seenPairs    map[string]struct{}
		states       []string
		overflow     int
		coalescedAny bool
	}
	order := make([]string, 0, len(events))
	groups := make(map[string]*group, len(events))

	appendFollowUp := func(g *group, state, kind, summary string, occursAt *time.Time, allDay, urgent bool, actor *EventActor) {
		trimmed := strings.TrimSpace(summary)
		if trimmed == "" {
			return
		}
		pairKey := strings.TrimSpace(state) + "\x00" + trimmed
		if _, dup := g.seenPairs[pairKey]; dup {
			return
		}
		g.seenPairs[pairKey] = struct{}{}
		g.coalescedAny = true
		if trimmedState := strings.TrimSpace(state); trimmedState != "" {
			g.states = append(g.states, trimmedState)
		}
		if urgent {
			g.primary.Urgent = true
		}
		if actor != nil && actor.Kind == EventActorHuman {
			g.primary.Actor = actor
		}
		if len(g.primary.FollowUps) >= maxCoalescedFollowUps {
			g.overflow++
			return
		}
		g.primary.FollowUps = append(g.primary.FollowUps, CoalescedFollowUp{
			State:    strings.TrimSpace(state),
			Kind:     strings.TrimSpace(kind),
			Summary:  truncateRunes(trimmed, maxEventSummaryRunes),
			OccursAt: occursAt,
			AllDay:   allDay,
			Urgent:   urgent,
			Actor:    actor,
		})
	}

	for _, ev := range events {
		key := eventCoalesceKey(ev)
		g, exists := groups[key]
		if !exists {
			primary := ev
			primary.FollowUps = nil
			g = &group{
				primary:   primary,
				seenPairs: make(map[string]struct{}),
			}
			primaryPair := strings.TrimSpace(ev.State) + "\x00" + strings.TrimSpace(ev.Summary)
			g.seenPairs[primaryPair] = struct{}{}
			if trimmedState := strings.TrimSpace(ev.State); trimmedState != "" {
				g.states = append(g.states, trimmedState)
			}
			for _, fu := range ev.FollowUps {
				appendFollowUp(g, fu.State, fu.Kind, fu.Summary, fu.OccursAt, fu.AllDay, fu.Urgent, fu.Actor)
			}
			groups[key] = g
			order = append(order, key)
			continue
		}
		appendFollowUp(g, ev.State, ev.Kind, ev.Summary, ev.OccursAt, ev.AllDay, ev.Urgent, ev.Actor)
		for _, fu := range ev.FollowUps {
			appendFollowUp(g, fu.State, fu.Kind, fu.Summary, fu.OccursAt, fu.AllDay, fu.Urgent, fu.Actor)
		}
	}

	result := make([]Event, 0, len(order))
	for _, key := range order {
		g := groups[key]
		if g.overflow > 0 {
			g.primary.FollowUps = append(g.primary.FollowUps, CoalescedFollowUp{
				Kind:    "coalesced_overflow",
				Summary: fmt.Sprintf("(%d additional burst event(s) omitted)", g.overflow),
			})
		}
		if g.coalescedAny && len(g.states) > 1 {
			sum := sha256.Sum256([]byte(strings.Join(g.states, "\x00")))
			g.primary.State = "coalesced:" + hex.EncodeToString(sum[:12])
		}
		result = append(result, g.primary)
	}
	return result
}

// mergeIntoPendingProactiveEventJobTx coalesces an incoming external event
// directly into an existing pending (scheduled or available) River job for the
// same thread and authority inside the caller's transaction, preventing burst
// traffic from creating N competing River jobs.
func mergeIntoPendingProactiveEventJobTx(ctx context.Context, tx pgx.Tx, event Event) (bool, error) {
	if tx == nil || event.Herdr != nil || event.HerdrCore != nil {
		return false, nil
	}
	queries := store.New(tx)
	lockSum := sha256.Sum256([]byte("proactive.event:" + eventCoalesceKey(event)))
	lockKey := hex.EncodeToString(lockSum[:16])
	if err := queries.AcquireProactiveEventCoalesceLock(ctx, lockKey); err != nil {
		return false, err
	}
	rows, err := queries.ListSiblingProactiveEventJobsForUpdate(ctx, store.ListSiblingProactiveEventJobsForUpdateParams{
		ExcludeJobID: 0,
		TenantID:     event.TenantID,
		OwnerActorID: event.OwnerActorID,
		Source:       event.Source,
		ExternalID:   event.ExternalID,
	})
	if err != nil || len(rows) == 0 {
		return false, err
	}
	targetAuth := eventAuthorityKey(event)
	for _, row := range rows {
		var existing EventArgs
		if err := json.Unmarshal(row.Args, &existing); err != nil {
			continue
		}
		if eventAuthorityKey(existing.Event) != targetAuth {
			continue
		}
		merged := CoalesceEvents([]Event{existing.Event, event})[0]
		encodedArgs, err := json.Marshal(EventArgs{Event: merged})
		if err != nil {
			return false, err
		}
		if err := queries.UpdateProactiveEventJobArgs(ctx, store.UpdateProactiveEventJobArgsParams{
			ID:            row.ID,
			Args:          encodedArgs,
			PromoteUrgent: merged.Urgent,
		}); err != nil {
			return false, err
		}
		return true, nil
	}
	return false, nil
}

// claimAndCoalesceSiblingEventJobs atomically absorbs any queued sibling
// proactive.event River jobs for the same thread key and persists the merged
// EventArgs onto jobID before marking sibling jobs completed.
func claimAndCoalesceSiblingEventJobs(
	ctx context.Context,
	pool *pgxpool.Pool,
	jobID int64,
	primary Event,
) (Event, int, error) {
	if pool == nil || jobID <= 0 {
		return primary, 0, nil
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		return primary, 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	queries := store.New(tx)
	rows, err := queries.ListSiblingProactiveEventJobsForUpdate(ctx, store.ListSiblingProactiveEventJobsForUpdateParams{
		ExcludeJobID: jobID,
		TenantID:     primary.TenantID,
		OwnerActorID: primary.OwnerActorID,
		Source:       primary.Source,
		ExternalID:   primary.ExternalID,
	})
	if err != nil || len(rows) == 0 {
		return primary, 0, err
	}

	primaryAuth := eventAuthorityKey(primary)
	batch := make([]Event, 0, len(rows)+1)
	batch = append(batch, primary)
	absorbedIDs := make([]int64, 0, len(rows))
	for _, row := range rows {
		var args EventArgs
		if err := json.Unmarshal(row.Args, &args); err != nil {
			continue
		}
		if eventAuthorityKey(args.Event) != primaryAuth {
			continue
		}
		batch = append(batch, args.Event)
		absorbedIDs = append(absorbedIDs, row.ID)
	}
	if len(absorbedIDs) == 0 {
		return primary, 0, nil
	}

	coalesced := CoalesceEvents(batch)
	merged := coalesced[0]
	encodedArgs, err := json.Marshal(EventArgs{Event: merged})
	if err != nil {
		return primary, 0, err
	}
	if err := queries.UpdateProactiveEventJobArgs(ctx, store.UpdateProactiveEventJobArgsParams{
		ID:            jobID,
		Args:          encodedArgs,
		PromoteUrgent: merged.Urgent,
	}); err != nil {
		return primary, 0, err
	}
	if _, err := queries.CompleteCoalescedProactiveEventJobs(ctx, absorbedIDs); err != nil {
		return primary, 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		return primary, 0, err
	}
	return merged, len(absorbedIDs), nil
}

func validateFollowUps(followUps []CoalescedFollowUp) error {
	if len(followUps) > maxCoalescedFollowUps+1 {
		return ErrInvalidEvent
	}
	for _, item := range followUps {
		if strings.TrimSpace(item.Summary) == "" || utf8.RuneCountInString(item.Summary) > maxEventSummaryRunes {
			return ErrInvalidEvent
		}
	}
	return nil
}

// externalThreadMuteCoords extracts (provider, channelID, threadID) matching
// external_conversation_links when an external event belongs to a bridgeable
// Slack, GitHub, or Linear thread.
func externalThreadMuteCoords(event Event) (provider, channelID, threadID string, ok bool) {
	switch strings.ToLower(strings.TrimSpace(event.Source)) {
	case reminder.ListenerSlack:
		ch, th, found := strings.Cut(strings.TrimSpace(event.ExternalID), ":")
		if !found || strings.TrimSpace(ch) == "" || strings.TrimSpace(th) == "" {
			return "", "", "", false
		}
		return "slack", strings.TrimSpace(ch), strings.TrimSpace(th), true
	case SourceGitHub:
		if event.GitHub == nil || strings.TrimSpace(event.GitHub.Repo) == "" || event.GitHub.Number <= 0 {
			return "", "", "", false
		}
		repo := strings.TrimSpace(event.GitHub.Repo)
		if owner := strings.TrimSpace(event.GitHub.Owner); owner != "" && !strings.Contains(repo, "/") {
			repo = owner + "/" + repo
		}
		return "github", repo, fmt.Sprintf("#%d", event.GitHub.Number), true
	case SourceLinear:
		if event.Linear == nil || strings.TrimSpace(event.Linear.TeamKey) == "" || event.Linear.Number <= 0 {
			return "", "", "", false
		}
		team := strings.TrimSpace(event.Linear.TeamKey)
		return "linear", team, fmt.Sprintf("%s-%d", team, event.Linear.Number), true
	default:
		return "", "", "", false
	}
}

// isExplicitHumanMentionEvent reports whether an inbound proactive event
// represents a structured explicit human @mention (never inferred from prose).
func isExplicitHumanMentionEvent(event Event) bool {
	if event.Actor != nil && event.Actor.Kind != "" && event.Actor.Kind != EventActorHuman {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(event.Kind), "mention")
}
