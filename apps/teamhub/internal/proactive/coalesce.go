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
// (tenant, owner, source, external_id, authority) into combined Event chunks
// with up to maxCoalescedFollowUps secondary items attached in FollowUps.
// Bursts exceeding one chunk are split losslessly into subsequent chunks rather
// than dropping trailing events. Distinct threads preserve arrival order.
func CoalesceEvents(events []Event) []Event {
	if len(events) == 0 {
		return events
	}
	if len(events) == 1 && len(events[0].FollowUps) <= maxCoalescedFollowUps {
		return events
	}
	type chunk struct {
		primary      Event
		states       []string
		coalescedAny bool
	}
	chunks := make([]*chunk, 0, len(events))
	activeByKey := make(map[string]*chunk, len(events))
	seenByKey := make(map[string]map[string]struct{}, len(events))

	startChunk := func(key string, ev Event) *chunk {
		primary := ev
		primary.FollowUps = nil
		if !primary.PrimaryActorCaptured {
			primary.PrimaryActor = ev.Actor
			primary.PrimaryActorCaptured = true
			primary.PrimaryState = strings.TrimSpace(ev.State)
		}
		primaryState := primary.PrimaryState
		if primaryState == "" {
			primaryState = strings.TrimSpace(ev.State)
		}
		c := &chunk{primary: primary}
		if primaryState != "" {
			c.states = append(c.states, primaryState)
		}
		activeByKey[key] = c
		chunks = append(chunks, c)
		return c
	}

	for _, inputEv := range events {
		for idx, raw := range ExpandCoalescedEvents(inputEv) {
			key := eventCoalesceKey(raw)
			trimmedSummary := strings.TrimSpace(raw.Summary)
			if idx > 0 && trimmedSummary == "" {
				continue
			}
			evState := strings.TrimSpace(raw.State)
			if raw.PrimaryState != "" {
				evState = raw.PrimaryState
			}
			pairKey := strings.TrimSpace(raw.Kind) + "\x00" + evState + "\x00" + trimmedSummary
			seen := seenByKey[key]
			if seen == nil {
				seen = make(map[string]struct{})
				seenByKey[key] = seen
			}
			if _, dup := seen[pairKey]; dup {
				continue
			}
			seen[pairKey] = struct{}{}

			c, exists := activeByKey[key]
			if !exists {
				startChunk(key, raw)
				continue
			}
			if trimmedSummary == "" {
				continue
			}
			if len(c.primary.FollowUps) >= maxCoalescedFollowUps {
				startChunk(key, raw)
				continue
			}

			evActor := raw.Actor
			if raw.PrimaryActorCaptured {
				evActor = raw.PrimaryActor
			}
			c.coalescedAny = true
			if evState != "" {
				c.states = append(c.states, evState)
			}
			if raw.Urgent {
				c.primary.Urgent = true
			}
			// Promote a human follow-up actor onto primary only when primary is not
			// already attributed to a human (so triage/subscription keeps human-ness
			// while never overwriting human A with human B).
			if evActor != nil && evActor.Kind == EventActorHuman && (c.primary.Actor == nil || c.primary.Actor.Kind != EventActorHuman) {
				c.primary.Actor = evActor
			}
			c.primary.FollowUps = append(c.primary.FollowUps, CoalescedFollowUp{
				State:    evState,
				Kind:     strings.TrimSpace(raw.Kind),
				Summary:  truncateRunes(trimmedSummary, maxEventSummaryRunes),
				OccursAt: raw.OccursAt,
				AllDay:   raw.AllDay,
				Urgent:   raw.Urgent,
				Actor:    evActor,
				Slack:    raw.Slack,
				Mail:     raw.Mail,
				Calendar: raw.Calendar,
				GitHub:   raw.GitHub,
				Linear:   raw.Linear,
				Webhook:  raw.Webhook,
			})
		}
	}

	result := make([]Event, 0, len(chunks))
	for _, c := range chunks {
		if c.coalescedAny && len(c.states) > 1 {
			sum := sha256.Sum256([]byte(strings.Join(c.states, "\x00")))
			c.primary.State = "coalesced:" + hex.EncodeToString(sum[:12])
		}
		result = append(result, c.primary)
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
		} else if strings.HasPrefix(child.State, "coalesced:") {
			child.State = ""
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
			copied.Text = ""
			copied.Reaction = ""
			copied.IsOnMine = false
			copied.TargetAuthorID = ""
			copied.EventKind = strings.ToLower(strings.TrimSpace(child.Kind))
			copied.IsMention = copied.EventKind == "mention"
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
			copied.FromAddress = ""
			copied.FromName = ""
			copied.FromStructured = false
			if fu.Actor != nil {
				copied.From = firstNonEmpty(fu.Actor.Email, fu.Actor.Handle)
				copied.FromAddress = normalizeStructuredEmailAddress(fu.Actor.Email)
				copied.FromName = strings.TrimSpace(fu.Actor.DisplayName)
				copied.FromStructured = copied.FromAddress != "" || copied.FromName != ""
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
			copied.Labels = nil
			copied.StateChanged = false
			copied.AssigneeChanged = false
			copied.HasMention = false
			copied.Body = ""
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
		chunks := CoalesceEvents([]Event{existing.Event, event})
		if len(chunks) != 1 {
			// Existing pending job cannot absorb this event losslessly within
			// maxCoalescedFollowUps; inspect later pending jobs or enqueue a new chunk.
			continue
		}
		merged := chunks[0]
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
	merged := primary
	absorbedIDs := make([]int64, 0, len(rows))
	for _, row := range rows {
		var args EventArgs
		if err := json.Unmarshal(row.Args, &args); err != nil {
			continue
		}
		if eventAuthorityKey(args.Event) != primaryAuth {
			continue
		}
		chunks := CoalesceEvents([]Event{merged, args.Event})
		if len(chunks) != 1 {
			// Stop absorbing at the lossless chunk boundary so overflow bursts
			// stay queued in River for subsequent claims rather than dropping items.
			break
		}
		merged = chunks[0]
		absorbedIDs = append(absorbedIDs, row.ID)
	}
	if len(absorbedIDs) == 0 {
		return primary, 0, nil
	}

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

// filterSlackMentionFallback expands a coalesced Slack burst and retains only
// mention items so a preceding non-mention never suppresses a subsequent mention wake.
func filterSlackMentionFallback(event Event) (Event, bool) {
	expanded := ExpandCoalescedEvents(event)
	mentions := make([]Event, 0, len(expanded))
	for _, item := range expanded {
		if strings.EqualFold(strings.TrimSpace(item.Kind), "mention") || (item.Slack != nil && item.Slack.IsMention) {
			mentions = append(mentions, item)
		}
	}
	if len(mentions) == 0 {
		return Event{}, false
	}
	if len(mentions) == len(expanded) {
		return event, true
	}
	rebuilt := CoalesceEvents(mentions)
	if len(rebuilt) == 0 {
		return Event{}, false
	}
	return rebuilt[0], true
}
