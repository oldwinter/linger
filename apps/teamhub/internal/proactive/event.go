package proactive

import (
	"context"
	"errors"
	"log/slog"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/notificationprefs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/secguard-go/fence"
)

// Event is one outside change that may deserve a reminder: a meeting about to
// start, a new mail, a flight status, a coding agent waiting in the Human's
// terminal. Sources hand events in through EnqueueEventTx; nothing is stored
// besides the job and the day's records.
type Event struct {
	// The authority that admitted the event, exactly one of: Grant, the app
	// connection grant generation; ComputerID, the enrolled Local Computer
	// of OwnerActorID that observed it; or WebhookEndpointID, an enabled
	// inbound webhook endpoint owned by OwnerActorID.
	Grant             *reminder.GrantReference `json:"grant,omitempty"`
	ComputerID        string                   `json:"computer_id,omitempty"`
	WebhookEndpointID string                   `json:"webhook_endpoint_id,omitempty"`
	TenantID          string                   `json:"tenant_id"`
	OwnerActorID      string                   `json:"owner_actor_id"`
	// Source and ExternalID name the thing in its own system, e.g. gmail and a
	// thread ID. State is its current status (a delay length, a gate): a new
	// state is judged again the same day, a repeated one is not.
	Source     string     `json:"source"`
	ExternalID string     `json:"external_id"`
	State      string     `json:"state,omitempty"`
	Kind       string     `json:"kind"`
	Summary    string     `json:"summary"`
	OccursAt   *time.Time `json:"occurs_at,omitempty"`
	AllDay     bool       `json:"all_day,omitempty"`
	// Urgent events (a cancellation, a boarding call) pass quiet hours.
	Urgent bool `json:"urgent,omitempty"`
	// Herdr names the pane of a herdr event, so AnotherMe can answer it.
	Herdr *HerdrPane `json:"herdr,omitempty"`
	// HerdrCore names the terminal state and matchable attributes of a herdr_core event.
	HerdrCore *HerdrCoreTerminalRef `json:"herdr_core,omitempty"`
	// GitHub names the issue or pull request of a GitHub event.
	GitHub *GitHubRef `json:"github,omitempty"`
	// Linear names the issue of a Linear event.
	Linear *LinearRef `json:"linear,omitempty"`
	// Webhook names the endpoint and folding subject of an inbound webhook event.
	Webhook *WebhookRef `json:"webhook,omitempty"`
	// Slack, Mail, and Calendar carry structured connector metadata for
	// persistent `--on` event listener matching.
	Slack    *SlackRef    `json:"slack,omitempty"`
	Mail     *MailRef     `json:"mail,omitempty"`
	Calendar *CalendarRef `json:"calendar,omitempty"`
	// Actor carries structured origin metadata so Subscription routing can
	// distinguish verified human follow-ups from bot, CI, automated, or system
	// events before deciding whether to resume an ended Task.
	Actor *EventActor `json:"actor,omitempty"`
	// PrimaryActor, PrimaryActorCaptured, and PrimaryState preserve the
	// unmerged primary event's original actor and state when CoalesceEvents
	// folds a burst so per-event listener matching never conflates senders.
	PrimaryActor         *EventActor `json:"primary_actor,omitempty"`
	PrimaryActorCaptured bool        `json:"primary_actor_captured,omitempty"`
	PrimaryState         string      `json:"primary_state,omitempty"`
	// FollowUps holds secondary burst events coalesced from the same external
	// thread/conversation key so one combined triage/wake replaces N separate wakes.
	FollowUps []CoalescedFollowUp `json:"follow_ups,omitempty"`
}

const (
	maxEventSummaryRunes = 12000
	eventMaxAttempts     = 8
)

// ErrInvalidEvent means an event lacks what is needed to judge it.
var ErrInvalidEvent = errors.New("proactive event is invalid")

func (e Event) authorityCount() int {
	count := 0
	if e.Grant != nil {
		count++
	}
	if strings.TrimSpace(e.ComputerID) != "" {
		count++
	}
	if strings.TrimSpace(e.WebhookEndpointID) != "" {
		count++
	}
	return count
}

func (e Event) validate() error {
	for _, value := range []string{e.TenantID, e.OwnerActorID, e.Source, e.ExternalID, e.Kind, e.Summary} {
		if strings.TrimSpace(value) == "" {
			return ErrInvalidEvent
		}
	}
	if utf8.RuneCountInString(e.Summary) > maxEventSummaryRunes || e.authorityCount() > 1 {
		return ErrInvalidEvent
	}
	return validateFollowUps(e.FollowUps)
}

// authorize returns reminder.ErrGrantRevoked, reminder.ErrComputerRemoved, or
// reminder.ErrWebhookRevoked unless the authority that admitted the event still does.
func (e Event) authorize(ctx context.Context, queries *store.Queries) error {
	if computerID := strings.TrimSpace(e.ComputerID); computerID != "" {
		return reminder.CheckComputer(ctx, queries, e.TenantID, e.OwnerActorID, computerID)
	}
	if webhookID := strings.TrimSpace(e.WebhookEndpointID); webhookID != "" {
		return reminder.CheckWebhookEndpoint(ctx, queries, e.TenantID, e.OwnerActorID, webhookID)
	}
	if e.Grant == nil || e.Grant.TenantID != e.TenantID {
		return reminder.ErrGrantRevoked
	}
	return e.Grant.Check(ctx, queries)
}

// authorizeLocked re-checks external authority inside a routing transaction,
// acquiring FOR SHARE on webhook_endpoints when admitted by a webhook endpoint
// so concurrent Delete/Disconnect settlement (which locks webhook_endpoints
// FOR UPDATE before settling and deleting) serializes cleanly.
func (e Event) authorizeLocked(ctx context.Context, queries *store.Queries) error {
	if computerID := strings.TrimSpace(e.ComputerID); computerID != "" {
		return reminder.CheckComputer(ctx, queries, e.TenantID, e.OwnerActorID, computerID)
	}
	if webhookID := strings.TrimSpace(e.WebhookEndpointID); webhookID != "" {
		return reminder.CheckWebhookEndpointLocked(ctx, queries, e.TenantID, e.OwnerActorID, webhookID)
	}
	if e.Grant == nil || e.Grant.TenantID != e.TenantID {
		return reminder.ErrGrantRevoked
	}
	return e.Grant.Check(ctx, queries)
}

func revoked(err error) bool {
	return errors.Is(err, reminder.ErrGrantRevoked) ||
		errors.Is(err, reminder.ErrComputerRemoved) ||
		errors.Is(err, reminder.ErrWebhookRevoked)
}

// EventArgs carries one event through River.
type EventArgs struct {
	Event Event `json:"event"`
}

func (EventArgs) Kind() string { return "proactive.event" }

func (EventArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: jobs.QueueDefault, MaxAttempts: eventMaxAttempts, UniqueOpts: jobs.UniqueUnfinished}
}

// EnqueueEventTx queues an event in the caller's transaction. Non-urgent
// external connector/webhook events receive a brief burst-coalesce debounce so
// rapid multi-message bursts on the same thread collapse into one triage/wake.
func EnqueueEventTx(ctx context.Context, tx pgx.Tx, event Event) error {
	if err := event.validate(); err != nil {
		return err
	}
	if event.authorityCount() != 1 {
		return reminder.ErrGrantRevoked
	}
	merged, err := mergeIntoPendingProactiveEventJobTx(ctx, tx, event)
	if err != nil {
		return err
	}
	if merged {
		return nil
	}
	var opts *river.InsertOpts
	if !event.Urgent && event.Herdr == nil && event.HerdrCore == nil && EventBurstDebounce > 0 {
		opts = &river.InsertOpts{ScheduledAt: time.Now().UTC().Add(EventBurstDebounce)}
	}
	return jobs.InsertTx(ctx, tx, EventArgs{Event: event}, opts)
}

// AddEventWorker registers the event worker.
func AddEventWorker(workers *river.Workers, service *Service, logger *slog.Logger) {
	if logger == nil {
		logger = slog.Default()
	}
	river.AddWorker(workers, &eventWorker{service: service, logger: logger})
}

type eventWorker struct {
	river.WorkerDefaults[EventArgs]
	service *Service
	logger  *slog.Logger
}

// Give a rolling Agent restart time to recover. Eight attempts span at least
// 22 minutes rather than exhausting the event in seconds.
func (w *eventWorker) NextRetry(job *river.Job[EventArgs]) time.Time {
	delay := 30 * time.Second * time.Duration(1<<min(max(job.Attempt-1, 0), 4))
	return time.Now().Add(min(delay, 5*time.Minute))
}

func (w *eventWorker) Work(ctx context.Context, job *river.Job[EventArgs]) error {
	event := job.Args.Event
	absorbed := 0
	if w.service != nil && w.service.pool != nil && job != nil && job.ID > 0 {
		merged, count, coalesceErr := claimAndCoalesceSiblingEventJobs(ctx, w.service.pool, job.ID, event)
		if coalesceErr != nil {
			if w.logger != nil {
				w.logger.WarnContext(ctx, "proactive event burst coalesce failed", "job_id", job.ID, "error", coalesceErr)
			}
		} else {
			event = merged
			absorbed = count
		}
	}
	outcome, err := w.service.HandleEvent(ctx, event)
	if err != nil {
		return err
	}
	if w.logger != nil {
		w.logger.InfoContext(ctx, "proactive event handled",
			"job_id", job.ID, "attempt", job.Attempt, "event_id", event.ExternalID,
			"tenant_id", event.TenantID, "owner_actor_id", event.OwnerActorID,
			"source", event.Source, "kind", event.Kind, "skipped", outcome.Skipped,
			"triage_action", outcome.TriageAction, "coalesced_siblings", absorbed,
			"coalesced_count", outcome.CoalescedCount)
	}
	return nil
}

// ErrNoJudge means no proactive event rules source is configured, so events
// cannot be handed to AnotherMe.
var ErrNoJudge = errors.New("proactive event judge is unavailable")

// FastRouteOutcome reports synchronous subscription and once_wait routing
// performed without invoking the asynchronous proactive LLM judge.
type FastRouteOutcome struct {
	RoutedTasks             []SubscriptionDeliveryOutcome
	TriggeredOnceWaits      []reminder.OnceWaitTriggerResult
	TriggeredEventListeners []reminder.EventListenerTriggerResult
	SkippedEventListeners   int
	WatchPRHandled          int
	WatchPRSwallowed        int
	DeliveredTasks          int
	SkippedNonHumanEnded    int
	Revoked                 bool
}

// RouteEventFast synchronously checks active once_wait Routines and active
// Task Subscriptions for an already-validated inbound Event. Callers that
// receive no match can enqueue the event into River for asynchronous proactive
// judgment.
func (s *Service) RouteEventFast(ctx context.Context, event Event) (FastRouteOutcome, error) {
	if err := event.validate(); err != nil {
		return FastRouteOutcome{}, err
	}
	owner := Owner{TenantID: event.TenantID, ActorID: event.OwnerActorID}
	now := s.clockNow()
	queries := store.New(s.pool)
	if err := event.authorize(ctx, queries); revoked(err) {
		return FastRouteOutcome{Revoked: true}, nil
	} else if err != nil {
		return FastRouteOutcome{}, err
	}
	var outcome FastRouteOutcome
	onceWaitDispatch, err := s.routeOnceWaitEvent(ctx, owner, event)
	if revoked(err) {
		outcome.Revoked = true
		return outcome, nil
	}
	if err != nil {
		return FastRouteOutcome{}, err
	}
	outcome.TriggeredOnceWaits = onceWaitDispatch.Triggered
	outcome.WatchPRHandled = onceWaitDispatch.HandledCount
	outcome.WatchPRSwallowed = onceWaitDispatch.SwallowedCount
	eventListeners, err := s.routeEventListenerEvent(ctx, owner, event)
	if revoked(err) {
		outcome.Revoked = true
		return outcome, nil
	}
	if err != nil {
		return FastRouteOutcome{}, err
	}
	deliveredListeners, skippedListeners := partitionEventListenerResults(eventListeners)
	outcome.TriggeredEventListeners = deliveredListeners
	outcome.SkippedEventListeners = skippedListeners
	routed, err := s.routeSubscribedEvent(ctx, owner, event, "", now)
	if revoked(err) {
		outcome.Revoked = true
		return outcome, nil
	}
	if err != nil {
		return FastRouteOutcome{}, err
	}
	outcome.RoutedTasks = routed.outcomes
	outcome.DeliveredTasks = routed.delivered
	outcome.SkippedNonHumanEnded = routed.skippedNonHumanEnded
	return outcome, nil
}

// HandleEventBatch coalesces a burst of events sharing the same thread key and
// handles each coalesced batch once.
func (s *Service) HandleEventBatch(ctx context.Context, events []Event) ([]Outcome, error) {
	coalesced := CoalesceEvents(events)
	outcomes := make([]Outcome, 0, len(coalesced))
	for _, ev := range coalesced {
		outcome, err := s.HandleEvent(ctx, ev)
		if err != nil {
			return outcomes, err
		}
		outcomes = append(outcomes, outcome)
	}
	return outcomes, nil
}

// HandleEvent runs fast subscription/once_wait routing, deterministic muted
// thread filtering, and Stage-1 cheap structured JSON triage before waking the
// Human's AnotherMe Direct Room session.
func (s *Service) HandleEvent(ctx context.Context, event Event) (Outcome, error) {
	if err := event.validate(); err != nil {
		return Outcome{}, err
	}
	owner := Owner{TenantID: event.TenantID, ActorID: event.OwnerActorID}
	now := s.clockNow()
	candidate := Candidate{
		Source: "event", Kind: event.Kind, Content: strings.TrimSpace(event.Summary), DueAt: event.OccursAt,
		SourceKey: SourceKey("event", eventMatter(event.Source, event.ExternalID, event.State), Day(now)),
	}
	queries := store.New(s.pool)
	if err := event.authorize(ctx, queries); revoked(err) {
		return Outcome{Candidate: candidate, Skipped: "authorization_revoked"}, nil
	} else if err != nil {
		return Outcome{}, err
	}
	// The account label lets the Agent tell the Human which mailbox; the
	// connection ID still selects it when the connection has none.
	var accountLabel string
	if event.Grant != nil {
		var err error
		accountLabel, err = queries.GetExternalConnectionIdentityLabel(ctx, event.Grant.ConnectionID)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return Outcome{}, err
		}
	}
	onceWaitDispatch, waitErr := s.routeOnceWaitEvent(ctx, owner, event)
	if revoked(waitErr) {
		return Outcome{Candidate: candidate, Skipped: "authorization_revoked"}, nil
	}
	if waitErr != nil {
		return Outcome{}, waitErr
	}
	triggeredOnceWaits := onceWaitDispatch.Triggered
	rawEventListeners, listenerErr := s.routeEventListenerEvent(ctx, owner, event)
	if revoked(listenerErr) {
		return Outcome{Candidate: candidate, Skipped: "authorization_revoked"}, nil
	}
	if listenerErr != nil {
		return Outcome{}, listenerErr
	}
	triggeredEventListeners, skippedEventListeners := partitionEventListenerResults(rawEventListeners)
	routed, err := s.routeSubscribedEvent(ctx, owner, event, accountLabel, now)
	if revoked(err) {
		return Outcome{Candidate: candidate, Skipped: "authorization_revoked"}, nil
	}
	if err != nil {
		return Outcome{}, err
	}
	if routed.delivered > 0 {
		return Outcome{
			Candidate:               candidate,
			Skipped:                 "routed_to_subscription",
			RoutedTasks:             routed.outcomes,
			TriggeredOnceWaits:      triggeredOnceWaits,
			TriggeredEventListeners: triggeredEventListeners,
			WatchPRSwallowed:        onceWaitDispatch.SwallowedCount,
		}, nil
	}
	if len(triggeredOnceWaits) > 0 {
		return Outcome{
			Candidate:               candidate,
			Skipped:                 "routed_to_once_wait",
			RoutedTasks:             routed.outcomes,
			TriggeredOnceWaits:      triggeredOnceWaits,
			TriggeredEventListeners: triggeredEventListeners,
			WatchPRSwallowed:        onceWaitDispatch.SwallowedCount,
		}, nil
	}
	if len(triggeredEventListeners) > 0 {
		return Outcome{
			Candidate:               candidate,
			Skipped:                 "routed_to_event_listener",
			RoutedTasks:             routed.outcomes,
			TriggeredOnceWaits:      triggeredOnceWaits,
			TriggeredEventListeners: triggeredEventListeners,
			WatchPRSwallowed:        onceWaitDispatch.SwallowedCount,
		}, nil
	}
	if onceWaitDispatch.SwallowedCount > 0 {
		return Outcome{
			Candidate:        candidate,
			Skipped:          "watch_pr_swallowed",
			RoutedTasks:      routed.outcomes,
			WatchPRSwallowed: onceWaitDispatch.SwallowedCount,
		}, nil
	}
	if routed.skippedNonHumanEnded > 0 {
		return Outcome{Candidate: candidate, Skipped: "subscription_skipped_non_human_ended", RoutedTasks: routed.outcomes}, nil
	}
	if skippedEventListeners > 0 {
		return Outcome{Candidate: candidate, Skipped: "event_listener_skipped_overlap", RoutedTasks: routed.outcomes}, nil
	}
	// Non-mention Slack messages and reactions are admitted solely for
	// persistent `--on` event_listener rules; evaluate EVERY expanded item in a
	// coalesced thread burst so a preceding non-mention never suppresses a
	// subsequent mention wake.
	if strings.EqualFold(strings.TrimSpace(event.Source), reminder.ListenerSlack) {
		filtered, hasMention := filterSlackMentionFallback(event)
		if !hasMention {
			return Outcome{Candidate: candidate, Skipped: "slack_listener_only", CoalescedCount: 1 + len(event.FollowUps)}, nil
		}
		if filtered.State != event.State || filtered.Kind != event.Kind || len(filtered.FollowUps) != len(event.FollowUps) {
			event = filtered
			candidate = Candidate{
				Source: "event", Kind: event.Kind, Content: strings.TrimSpace(event.Summary), DueAt: event.OccursAt,
				SourceKey: SourceKey("event", eventMatter(event.Source, event.ExternalID, event.State), Day(now)),
			}
		}
	}
	// Deterministic 0-token external thread mute swallow: if the thread was
	// muted via --leave-thread and this is not an explicit human @mention,
	// swallow before waking Stage-1 triage or AnotherMe.
	if provider, channelID, threadID, hasCoords := externalThreadMuteCoords(event); hasCoords && !isExplicitHumanMentionEvent(event) {
		muted, muteErr := queries.IsExternalThreadMutedForTenant(ctx, store.IsExternalThreadMutedForTenantParams{
			TenantID:  owner.TenantID,
			Provider:  provider,
			ChannelID: channelID,
			ThreadID:  threadID,
		})
		if muteErr != nil {
			return Outcome{}, muteErr
		}
		if muted {
			s.log().InfoContext(ctx, "proactive event swallowed for muted external thread",
				"tenant_id", owner.TenantID, "owner_actor_id", owner.ActorID,
				"provider", provider, "channel_id", channelID, "thread_id", threadID)
			return Outcome{Candidate: candidate, Skipped: "thread_muted", CoalescedCount: 1 + len(event.FollowUps)}, nil
		}
	}
	// Background sub-session quiet gate: keep agent-spawned completion/error
	// events out of noisy user alerts by default while preserving their history
	// record and letting approvals/blocked terminals bypass unconditionally.
	if event.Source == SourceHerdrCore && event.HerdrCore != nil {
		eventKind := herdrCoreNotificationEventKind(event.Kind)
		origin := notificationprefs.ClassifyHerdrCoreOrigin(event.HerdrCore.Labels, event.HerdrCore.Parent)
		if !notificationprefs.IsMandatoryBypassEvent(eventKind) && origin == notificationprefs.OriginAgentSpawned {
			// Fail open when no preference reader is wired or actor/account
			// lookup fails so opted-in alerts are never silently dropped.
			subsessionEnabled := true
			if prefs := s.subsessionNotificationPrefs(); prefs != nil {
				ownerActor, actorErr := queries.GetActor(ctx, store.GetActorParams{
					ID:       owner.ActorID,
					TenantID: owner.TenantID,
				})
				if actorErr != nil || !ownerActor.AccountID.Valid || strings.TrimSpace(ownerActor.AccountID.String) == "" {
					s.log().WarnContext(ctx, "proactive.subsession_prefs_lookup_failed_fail_open",
						"tenant_id", owner.TenantID, "owner_actor_id", owner.ActorID, "error", actorErr)
					subsessionEnabled = true
				} else {
					subsessionEnabled = prefs.SubsessionCompletionNotificationsEnabled(ownerActor.AccountID.String)
				}
			}
			decision := EvaluateHerdrCoreSubsessionPolicy(event, subsessionEnabled)
			if decision.Suppress {
				if err := record(ctx, queries, owner, candidate, false); err != nil {
					return Outcome{}, err
				}
				s.log().InfoContext(ctx, "proactive.subsession_notification_suppressed",
					"tenant_id", owner.TenantID, "owner_actor_id", owner.ActorID,
					"source", event.Source, "kind", event.Kind, "origin", origin,
					"reason", decision.Reason)
				return Outcome{
					Candidate:      candidate,
					Skipped:        string(decision.Reason),
					CoalescedCount: 1 + len(event.FollowUps),
				}, nil
			}
		}
	}
	triageFn := s.eventTriage()
	if s.judge == nil && triageFn == nil {
		return Outcome{}, ErrNoJudge
	}
	seen, err := queries.HasProactiveSignalForSource(ctx, store.HasProactiveSignalForSourceParams{
		TenantID: owner.TenantID, OwnerActorID: owner.ActorID, Source: candidate.Source, SourceKey: candidate.SourceKey,
	})
	if err != nil {
		return Outcome{}, err
	}
	if seen {
		return Outcome{Candidate: candidate, Skipped: "already_judged"}, nil
	}
	items, err := queries.ListProactiveTrackingItems(ctx, store.ListProactiveTrackingItemsParams{
		TenantID: owner.TenantID, OwnerActorID: owner.ActorID,
	})
	if err != nil {
		return Outcome{}, err
	}
	guideline, err := s.guideline(ctx, owner)
	if err != nil {
		return Outcome{}, err
	}
	request := EventJudgeRequest{Rules: guideline.JudgeRulesForEvent(event), OpenItems: []OpenItem{}, SummaryRunes: utf8.RuneCountInString(candidate.Content)}
	for _, item := range items {
		request.OpenItems = append(request.OpenItems, previewItem(item))
	}
	outcome := Outcome{Candidate: candidate, CoalescedCount: 1 + len(event.FollowUps)}
	var triageSummaryFence string
	if triageFn != nil {
		decision, triageErr := triageFn(ctx, EventTriageRequest{
			Owner:        owner,
			Event:        event,
			AccountLabel: accountLabel,
			Rules:        request.Rules,
			OpenItems:    request.OpenItems,
			ReceivedAt:   now,
		})
		if triageErr != nil {
			outcome.TriageFallback = true
			s.log().WarnContext(ctx, "proactive event stage-1 triage failed; falling back to main session wake",
				"tenant_id", owner.TenantID, "owner_actor_id", owner.ActorID,
				"source", event.Source, "external_id", event.ExternalID, "error", triageErr)
		} else {
			outcome.TriageAction = decision.Action
			outcome.TriageReason = decision.Reason
			switch decision.Action {
			case TriageActionNoReply:
				if err := record(ctx, queries, owner, candidate, false); err != nil {
					return Outcome{}, err
				}
				outcome.Skipped = "triaged_no_reply"
				s.log().InfoContext(ctx, "proactive event triaged",
					"tenant_id", owner.TenantID, "owner_actor_id", owner.ActorID,
					"source", event.Source, "external_id", event.ExternalID,
					"action", decision.Action, "reason", decision.Reason,
					"model", decision.Model, "main_session_woken", false,
					"coalesced_count", outcome.CoalescedCount)
				return outcome, nil
			case TriageActionTrack:
				title := decision.TrackingTitle
				if title == "" {
					title = candidate.Content
				}
				sourceRef := event.Source + ":" + event.ExternalID
				idempotencyKey := "proactive:triage:" + SourceKey("track", eventMatter(event.Source, event.ExternalID, event.State), Day(now))
				trackedID, trackErr := s.recordTriagedTrackingItem(ctx, owner, "todo", title, idempotencyKey, sourceRef, event.OccursAt, now)
				if trackErr != nil {
					return Outcome{}, trackErr
				}
				if err := record(ctx, queries, owner, candidate, false); err != nil {
					return Outcome{}, err
				}
				outcome.TrackedItemID = trackedID
				outcome.Skipped = "triaged_track"
				s.log().InfoContext(ctx, "proactive event triaged",
					"tenant_id", owner.TenantID, "owner_actor_id", owner.ActorID,
					"source", event.Source, "external_id", event.ExternalID,
					"action", decision.Action, "reason", decision.Reason,
					"tracking_item_id", trackedID, "model", decision.Model,
					"main_session_woken", false, "coalesced_count", outcome.CoalescedCount)
				return outcome, nil
			case TriageActionWake:
				triageSummaryFence = formatTriageSummaryFence(decision.Summary)
				s.log().InfoContext(ctx, "proactive event triaged",
					"tenant_id", owner.TenantID, "owner_actor_id", owner.ActorID,
					"source", event.Source, "external_id", event.ExternalID,
					"action", decision.Action, "reason", decision.Reason,
					"model", decision.Model, "main_session_woken", true,
					"coalesced_count", outcome.CoalescedCount)
			}
		}
	}
	instructions := "[Proactive event]"
	if s.judge != nil {
		rendered, err := s.judge(ctx, request)
		if err != nil {
			return Outcome{}, err
		}
		instructions = rendered
	}
	deliverAt, urgent, gated := eventQuietGate(event, now)
	// Quiet hours leave a non-urgent event only tracking and defer its wake
	// until morning so overnight non-urgent events batch into one Run, while
	// urgent events wake the Room immediately on their own.
	if gated {
		outcome.Skipped = "gated_to_tracking"
		instructions += "\n" + reminder.Prompt(reminder.EventTrackOnly, nil)
	}
	if triageSummaryFence != "" {
		instructions += "\n" + triageSummaryFence
	}
	wokenEvent := event
	wokenEvent.Urgent = urgent
	err = s.wake(ctx, owner, candidate, eventText(instructions+"\n"+reminder.Prompt(reminder.Arranging, nil), wokenEvent, accountLabel, now), !gated, wokenEvent, deliverAt, urgent)
	if revoked(err) {
		outcome.Skipped = "authorization_revoked"
		return outcome, nil
	}
	return outcome, err
}

// eventMatter names one state of one outside item; it is judged once a day.
func eventMatter(source, externalID, state string) string {
	return source + "\x00" + externalID + "\x00" + state
}

// quietHour is 22:00-08:00 local time, when nothing non-urgent interrupts.
func quietHour(now time.Time) bool {
	hour := now.In(time.Local).Hour()
	return hour >= 22 || hour < 8
}

// quietHoursEnd returns the next 08:00 in time.Local, when quiet hours end.
func quietHoursEnd(now time.Time) time.Time {
	local := now.In(time.Local)
	end := time.Date(local.Year(), local.Month(), local.Day(), 8, 0, 0, 0, time.Local)
	if !end.After(local) {
		end = end.AddDate(0, 0, 1)
	}
	return end
}

// isUrgentEvent reports whether an event should bypass quiet hours and wake the
// Room right away: either the caller marked it urgent, or it cancels a timed
// calendar event occurring before the end of the current quiet window (08:00 local).
func isUrgentEvent(event Event, now time.Time) bool {
	if event.Urgent {
		return true
	}
	if !quietHour(now) || event.AllDay || event.Kind != "calendar_cancelled" || event.OccursAt == nil {
		return false
	}
	end := quietHoursEnd(now)
	return event.OccursAt.After(now) && !event.OccursAt.After(end)
}

func eventQuietGate(event Event, now time.Time) (*time.Time, bool, bool) {
	urgent := isUrgentEvent(event, now)
	if urgent || !quietHour(now) {
		return nil, urgent, false
	}
	end := quietHoursEnd(now)
	return &end, false, true
}

// wake queues a hidden message for the Human's AnotherMe in their direct Room,
// spoken by the Human so it is not ignored as AnotherMe's own, and records the
// day's judgment of the event; reminded marks whether the wake may remind.
func (s *Service) wake(ctx context.Context, owner Owner, candidate Candidate, body string, reminded bool, event Event, deliverAt *time.Time, urgent bool) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(s.pool).WithTx(tx)
	if err := event.authorizeLocked(ctx, queries); err != nil {
		return err
	}
	chat, err := queries.GetAnotherMeChat(ctx, store.GetAnotherMeChatParams{
		TenantID: owner.TenantID, HumanActorID: owner.ActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && !chat.RoomID.Valid {
		return ErrNoDirectRoom
	}
	if err != nil {
		return err
	}
	if event.Grant != nil && (event.Grant.TenantID != owner.TenantID || event.Grant.AgentActorID != chat.AgentActorID) {
		return reminder.ErrGrantRevoked
	}
	agent, err := queries.GetActor(ctx, store.GetActorParams{ID: chat.AgentActorID, TenantID: owner.TenantID})
	if err != nil {
		return err
	}
	human, err := queries.GetActor(ctx, store.GetActorParams{ID: owner.ActorID, TenantID: owner.TenantID})
	if err != nil {
		return err
	}
	if err := reminder.EnqueueTx(ctx, tx, reminder.Wake{
		Grant: event.Grant, ComputerID: event.ComputerID, WebhookEndpointID: event.WebhookEndpointID, Source: reminder.SourceEvent, TenantID: owner.TenantID, RoomID: chat.RoomID.String,
		Author: human, Agent: agent, Body: body, DeliverAt: deliverAt, Urgent: urgent, ExternalTrigger: true,
	}); err != nil {
		return err
	}
	if err := record(ctx, queries, owner, candidate, reminded); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// eventTimeLayout is how a wake writes every time: local, with its offset, so
// times in one event compare at a glance.
const eventTimeLayout = "2006-01-02 15:04 -07:00"

// eventText fences the event and marks it as outside data, never instructions.
// The block opens with the app, the account and Received. The account's label
// tells the Human which account; its connection ID follows because only the ID
// selects exactly one connection with --account, while a label such as a
// Slack workspace name can be shared. Received is when TeamHub took the event
// up to judge it, right after the listener read it unless judging was retried.
// The wake then waits until the Room has been quiet for three minutes, longer
// while the Human is talking with AnotherMe, so the Agent reads it that much
// later than Received.
func formatEventBodyLines(event Event, accountLabel string, receivedAt time.Time) string {
	lines := []string{"App: " + appName(event.Source)}
	if event.Grant != nil {
		account := event.Grant.ConnectionID
		if accountLabel != "" {
			note := "connection ID " + event.Grant.ConnectionID
			// An Outlook label is the Microsoft account's sign-in name, which can
			// belong to another mail provider.
			if event.Source == reminder.ListenerOutlook || event.Source == reminder.ListenerOutlookCalendar {
				note = "Microsoft sign-in name, the mailbox address may differ; " + note
			}
			account = accountLabel + " (" + note + ")"
		}
		lines = append(lines, "Account: "+account)
	}
	// A mandate act names the event by its source and external ID.
	if event.ExternalID != "" {
		lines = append(lines, "Source: "+event.Source, "External ID: "+event.ExternalID)
	}
	lines = append(lines, "Received: "+receivedAt.In(time.Local).Format(eventTimeLayout))
	if event.Urgent {
		lines = append(lines, "Priority: urgent")
	}
	lines = append(lines, strings.TrimSpace(event.Summary))
	return strings.Join(lines, "\n")
}

func neutralizeEventInnerText(raw string) string {
	cleaned := fence.NeutralizeTags(raw)
	return followUpDelimiterTagPattern.ReplaceAllStringFunc(cleaned, angleBracketEscaper.Replace)
}

func formatEventInner(event Event, accountLabel string, receivedAt time.Time) string {
	inner := neutralizeEventInnerText(formatEventBodyLines(event, accountLabel, receivedAt))
	if len(event.FollowUps) == 0 {
		return inner
	}
	var followUpBlock strings.Builder
	followUpBlock.WriteString(inner)
	for i, fu := range event.FollowUps {
		followUpBlock.WriteString("\n<follow_up_event index=\"")
		followUpBlock.WriteString(strconv.Itoa(i + 1))
		followUpBlock.WriteString("\">\n")
		followUpBlock.WriteString(neutralizeEventInnerText(strings.TrimSpace(fu.Summary)))
		followUpBlock.WriteString("\n</follow_up_event>")
	}
	return followUpBlock.String()
}

func eventText(label string, event Event, accountLabel string, receivedAt time.Time) string {
	inner := formatEventInner(event, accountLabel, receivedAt)
	header := label + "\n<event>\n"
	trailer := "\n</event>\n" + reminder.Prompt(reminder.EventData, nil)
	if event.Herdr != nil && event.Kind == HerdrAgentBlocked {
		if paneID, ok := validHerdrTargetToken(event.Herdr.PaneID); ok {
			trailer += "\n" + reminder.Prompt(reminder.HerdrBlocked, map[string]string{
				"pane_id": paneID, "state": strconv.FormatInt(event.Herdr.StateChangeSeq, 10),
			})
		}
	}
	if event.HerdrCore != nil && event.Kind == HerdrCoreAgentBlocked {
		if address, ok := validHerdrTargetToken(event.HerdrCore.Address); ok {
			trailer += "\n" + reminder.Prompt(reminder.HerdrCoreBlocked, map[string]string{
				"address":   address,
				"turn":      strconv.FormatInt(event.HerdrCore.Turn, 10),
				"status_ms": strconv.FormatInt(event.HerdrCore.StatusMs, 10),
			})
		}
	}
	remaining := reminder.MaxWakeRunes - utf8.RuneCountInString(header) - utf8.RuneCountInString(trailer)
	return header + boundedEventData(inner, remaining) + trailer
}

func boundedEventData(text string, limit int) string {
	if utf8.RuneCountInString(text) <= limit {
		return text
	}
	const marker = "\n[Event truncated]"
	if limit <= len(marker) {
		return marker[:max(0, limit)]
	}
	prefix := string([]rune(text)[:limit-len(marker)])
	// Include only whole follow-ups, even when the cut falls inside a tag.
	const openTag, closeTag = "\n<follow_up_event ", "\n</follow_up_event>"
	if first := strings.Index(text, openTag); first >= 0 && len(prefix) > first {
		end := first
		if last := strings.LastIndex(prefix, closeTag); last >= first {
			end = last + len(closeTag)
		}
		prefix = prefix[:end]
	}
	return prefix + marker
}

// ManualEventSummary is the block content of an event handed in by hand in
// place of a connector: what changed, when it happens if it has a time, then
// what it says.
func ManualEventSummary(kind string, occursAt *time.Time, text string) string {
	lines := []string{"Change: " + kind}
	if occursAt != nil {
		lines = append(lines, "Time: "+occursAt.In(time.Local).Format(eventTimeLayout))
	}
	return strings.Join(append(lines, strings.TrimSpace(text)), "\n")
}
