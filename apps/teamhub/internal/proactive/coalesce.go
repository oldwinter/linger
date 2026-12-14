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
	State    string       `json:"state,omitempty"`
	Kind     string       `json:"kind,omitempty"`
	Summary  string       `json:"summary"`
	OccursAt *time.Time   `json:"occurs_at,omitempty"`
	AllDay   bool         `json:"all_day,omitempty"`
	Urgent   bool         `json:"urgent,omitempty"`
	Actor    *EventActor  `json:"actor,omitempty"`
	Slack    *SlackRef    `json:"slack,omitempty"`
	Mail     *MailRef     `json:"mail,omitempty"`
	Calendar *CalendarRef `json:"calendar,omitempty"`
	GitHub   *GitHubRef   `json:"github,omitempty"`
	Linear   *LinearRef   `json:"linear,omitempty"`
	Webhook  *WebhookRef  `json:"webhook,omitempty"`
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

	appendFollowUp := func(g *group, fu CoalescedFollowUp) {
		trimmed := strings.TrimSpace(fu.Summary)
		if trimmed == "" {
			return
		}
		pairKey := strings.TrimSpace(fu.State) + "\x00" + trimmed
		if _, dup := g.seenPairs[pairKey]; dup {
			return
		}
		g.seenPairs[pairKey] = struct{}{}
		g.coalescedAny = true
		if trimmedState := strings.TrimSpace(fu.State); trimmedState != "" {
			g.states = append(g.states, trimmedState)
		}
		if fu.Urgent {
			g.primary.Urgent = true
		}
		// Promote a human follow-up actor onto primary only when primary is not
		// already attributed to a human (so triage/subscription keeps human-ness
		// while never overwriting human A with human B).
		if fu.Actor != nil && fu.Actor.Kind == EventActorHuman && (g.primary.Actor == nil || g.primary.Actor.Kind != EventActorHuman) {
			g.primary.Actor = fu.Actor
		}
		if len(g.primary.FollowUps) >= maxCoalescedFollowUps {
			g.overflow++
			return
		}
		fu.State = strings.TrimSpace(fu.State)
		fu.Kind = strings.TrimSpace(fu.Kind)
		fu.Summary = truncateRunes(trimmed, maxEventSummaryRunes)
		g.primary.FollowUps = append(g.primary.FollowUps, fu)
	}

	for _, ev := range events {
		key := eventCoalesceKey(ev)
		g, exists := groups[key]
		if !exists {
			primary := ev
			primary.FollowUps = nil
			if !primary.PrimaryActorCaptured {
				primary.PrimaryActor = ev.Actor
				primary.PrimaryActorCaptured = true
				primary.PrimaryState = strings.TrimSpace(ev.State)
			}
			g = &group{
				primary:   primary,
				seenPairs: make(map[string]struct{}),
			}
			primaryState := primary.PrimaryState
			if primaryState == "" {
				primaryState = strings.TrimSpace(ev.State)
			}
			primaryPair := primaryState + "\x00" + strings.TrimSpace(ev.Summary)
			g.seenPairs[primaryPair] = struct{}{}
			if primaryState != "" {
				g.states = append(g.states, primaryState)
			}
			for _, fu := range ev.FollowUps {
				appendFollowUp(g, fu)
			}
			groups[key] = g
			order = append(order, key)
			continue
		}
		evActor := ev.Actor
		if ev.PrimaryActorCaptured {
			evActor = ev.PrimaryActor
		}
		evState := strings.TrimSpace(ev.State)
		if ev.PrimaryState != "" {
			evState = ev.PrimaryState
		}
		appendFollowUp(g, CoalescedFollowUp{
			State:    evState,
			Kind:     ev.Kind,
			Summary:  ev.Summary,
			OccursAt: ev.OccursAt,
			AllDay:   ev.AllDay,
			Urgent:   ev.Urgent,
			Actor:    evActor,
			Slack:    ev.Slack,
			Mail:     ev.Mail,
			Calendar: ev.Calendar,
			GitHub:   ev.GitHub,
			Linear:   ev.Linear,
			Webhook:  ev.Webhook,
		})
		for _, fu := range ev.FollowUps {
			appendFollowUp(g, fu)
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

// ExpandCoalescedEvents splits a burst-coalesced Event back into its individual
// raw events (preserving each item's own Actor, Summary, State, and connector
// refs) so `--on` event listener rules match each raw event accurately before
// per-listener folding runs.
func ExpandCoalescedEvents(event Event) []Event {
	if len(event.FollowUps) == 0 {
		return []Event{event}
	}
	out := make([]Event, 0, 1+len(event.FollowUps))
	primary := event
	primary.FollowUps = nil
	if event.PrimaryActorCaptured {
		primary.Actor = event.PrimaryActor
	}
	if strings.TrimSpace(event.PrimaryState) != "" {
		primary.State = strings.TrimSpace(event.PrimaryState)
	}
	primary.PrimaryActor = nil
	primary.PrimaryActorCaptured = false
	primary.PrimaryState = ""
	out = append(out, primary)

	for _, fu := range event.FollowUps {
		if strings.EqualFold(strings.TrimSpace(fu.Kind), "coalesced_overflow") {
			continue
		}
		child := event
		child.FollowUps = nil
		child.PrimaryActor = nil
		child.PrimaryActorCaptured = false
		child.PrimaryState = ""
		child.Summary = fu.Summary
		child.Actor = fu.Actor
		if strings.TrimSpace(fu.State) != "" {
			child.State = strings.TrimSpace(fu.State)
		}
		if strings.TrimSpace(fu.Kind) != "" {
			child.Kind = strings.TrimSpace(fu.Kind)
		}
		if fu.OccursAt != nil {
			child.OccursAt = fu.OccursAt
		}
		child.AllDay = fu.AllDay
		child.Urgent = fu.Urgent

		if fu.Slack != nil {
			child.Slack = fu.Slack
		} else if child.Slack != nil {
			copied := *child.Slack
			copied.MessageID = strings.TrimSpace(fu.State)
			copied.Sender = ""
			if fu.Actor != nil {
				copied.Sender = firstNonEmpty(fu.Actor.ID, fu.Actor.Handle)
			}
			child.Slack = &copied
		}
		if fu.Mail != nil {
			child.Mail = fu.Mail
		} else if child.Mail != nil {
			copied := *child.Mail
			copied.MessageID = strings.TrimSpace(fu.State)
			copied.Subject = ""
			copied.From = ""
			if fu.Actor != nil {
				copied.From = firstNonEmpty(fu.Actor.Email, fu.Actor.Handle)
			}
			child.Mail = &copied
		}
		if fu.Calendar != nil {
			child.Calendar = fu.Calendar
		} else if child.Calendar != nil {
			copied := *child.Calendar
			copied.Summary = ""
			child.Calendar = &copied
		}
		if fu.GitHub != nil {
			child.GitHub = fu.GitHub
		} else if child.GitHub != nil {
			copied := *child.GitHub
			copied.CommentBody = ""
			copied.LabelName = ""
			child.GitHub = &copied
		}
		if fu.Linear != nil {
			child.Linear = fu.Linear
		} else if child.Linear != nil {
			copied := *child.Linear
			copied.CommentID = strings.TrimSpace(fu.State)
			child.Linear = &copied
		}
		if fu.Webhook != nil {
			child.Webhook = fu.Webhook
		}
		out = append(out, child)
	}
	return out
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
