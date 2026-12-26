package reminder

// Quiet wakes hold proactive wakes for a Human's AnotherMe direct Room until
// the Room has been quiet for three minutes. Routine fires, outside events and
// conversation reviews all queue here; the worker then delivers the queue in
// order as hidden agent_runtime messages that AnotherMe answers.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Window is how long the Human and AnotherMe must both be silent before a
// proactive wake goes out. AnotherMe's answers to earlier wakes do not count.
const Window = 3 * time.Minute

// EventSettle holds an outside event's wake before its first delivery
// attempt. One matter often shows up in several apps at once, a mail and a
// renamed meeting, and every new item becomes its own event job; delivered
// separately, the later wake can miss the Run the first one starts and
// AnotherMe acts on half the facts. Waiting lets the events of the same polls
// reach the queue, so one delivery sends them together into one Run. Urgent
// events wait too: a cancellation often comes with a mail explaining it.
const EventSettle = time.Minute

// Sources of a wake. Every source but Scheduled is proactive: its answer is
// recorded for the Human's nightly learning.
const (
	SourceReview    = "review"
	SourceRoutine   = "routine"
	SourceEvent     = "event"
	SourcePlan      = "plan"
	SourceScheduled = "scheduled"
)

// Wake is one queued proactive wake.
type Wake struct {
	// Source names what queued the wake, one of the Source constants.
	Source   string
	TenantID string
	RoomID   string
	// Author speaks the hidden message, normally the Human, so AnotherMe does
	// not ignore it as its own.
	Author store.Actor
	Agent  store.Actor
	// Body is the full text after the @AnotherMe reference, label included.
	Body string
	// TrackingItemID cancels the wake when that Tracking Item is deleted.
	TrackingItemID string
	PlanItemIDs    []string
	// An event wake carries the authority that admitted its event: Grant for
	// app data, ComputerID for a Local Computer, or WebhookEndpointID for an
	// inbound webhook endpoint.
	Grant             *GrantReference
	ComputerID        string
	WebhookEndpointID string
	// FiredRoutine is set only by the Routine scheduler; the delivered
	// Message records it.
	FiredRoutine *messagecreation.FiredRoutine
	// RoutineRunID links this pending wake to its exact routine_runs record so
	// delivery, single-run cancellation, and revocation settle only that run.
	RoutineRunID string
	// DeliverAt defers the first delivery attempt until that time; when nil,
	// event wakes wait EventSettle so simultaneous events share one Run.
	DeliverAt *time.Time
	// Urgent marks an outside event that bypasses quiet hours and orders ahead
	// of ordinary due wakes in the same delivery batch.
	Urgent bool
	// ExternalTrigger marks a wake originated from an external webhook or
	// external event source so its delivered Message always queues rather than
	// steering an active Run.
	ExternalTrigger bool
}

// AnotherMeRoom reports the AnotherMe of a Human's direct Room, if roomID is one.
func AnotherMeRoom(ctx context.Context, queries *store.Queries, tenantID, roomID string) (store.GetAnotherMeDirectRoomAgentRow, bool, error) {
	row, err := queries.GetAnotherMeDirectRoomAgent(ctx, store.GetAnotherMeDirectRoomAgentParams{RoomID: roomID, TenantID: tenantID})
	if errors.Is(err, pgx.ErrNoRows) {
		return row, false, nil
	}
	return row, err == nil, err
}

// EnqueueTx queues a wake in the caller's transaction. Each wake gets its own
// job; whichever job finds the Room quiet first delivers the whole queue.
func EnqueueTx(ctx context.Context, tx pgx.Tx, wake Wake) error {
	switch wake.Source {
	case SourceReview, SourceRoutine, SourceEvent, SourcePlan, SourceScheduled:
	default:
		return errors.New("quiet wake source is unknown")
	}
	if strings.TrimSpace(wake.Body) == "" || wake.TenantID == "" || wake.RoomID == "" {
		return errors.New("quiet wake is incomplete")
	}
	authorities := 0
	if wake.Grant != nil {
		authorities++
	}
	if wake.ComputerID != "" {
		authorities++
	}
	if wake.WebhookEndpointID != "" {
		authorities++
	}
	if authorities > 1 {
		return errors.New("quiet wake has multiple authorities")
	}
	if wake.Source == SourceEvent && authorities == 0 {
		return ErrGrantRevoked
	}
	id := ids.New("pwake")
	var tracking, computer, webhookEndpoint pgtype.Text
	if wake.TrackingItemID != "" {
		tracking = pgtype.Text{String: wake.TrackingItemID, Valid: true}
	}
	if wake.ComputerID != "" {
		computer = pgtype.Text{String: wake.ComputerID, Valid: true}
	}
	if wake.WebhookEndpointID != "" {
		webhookEndpoint = pgtype.Text{String: wake.WebhookEndpointID, Valid: true}
	}
	var firedRoutineID, firedRoutineInstruction, routineRunID pgtype.Text
	if wake.FiredRoutine != nil {
		firedRoutineID = pgtype.Text{String: wake.FiredRoutine.ID, Valid: true}
		firedRoutineInstruction = pgtype.Text{String: wake.FiredRoutine.Instruction, Valid: true}
	}
	if strings.TrimSpace(wake.RoutineRunID) != "" {
		routineRunID = pgtype.Text{String: strings.TrimSpace(wake.RoutineRunID), Valid: true}
	}
	grant, err := json.Marshal(wake.Grant)
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	var deliverAt pgtype.Timestamptz
	if wake.DeliverAt != nil {
		deliverAt = pgtype.Timestamptz{Time: wake.DeliverAt.UTC(), Valid: true}
	}
	externalTrigger := wakeIsExternalTrigger(wake.ExternalTrigger, wake.Source, wake.WebhookEndpointID)
	if err := store.New(tx).InsertPendingWake(ctx, store.InsertPendingWakeParams{
		ID: id, TenantID: wake.TenantID, RoomID: wake.RoomID, AuthorActorID: wake.Author.ID,
		ConnectionGrant: grant, LocalComputerID: computer, WebhookEndpointID: webhookEndpoint, AgentActorID: wake.Agent.ID, Body: wake.Body, TrackingItemID: tracking, PlanItemIds: wake.PlanItemIDs, Source: wake.Source,
		FiredRoutineID: firedRoutineID, FiredRoutineInstruction: firedRoutineInstruction, RoutineRunID: routineRunID,
		DeliverAt: deliverAt, Urgent: wake.Urgent, ExternalTrigger: externalTrigger,
	}); err != nil {
		return err
	}
	if wake.DeliverAt == nil || !wake.DeliverAt.After(now) {
		if err := store.New(tx).NotifyVoiceLiveRoomAlert(ctx, store.NotifyVoiceLiveRoomAlertParams{RoomID: wake.RoomID, WakeID: id}); err != nil {
			return err
		}
	}
	return jobs.InsertTx(ctx, tx, deliverArgs{WakeID: id}, deliverInsertOpts(wake, now))
}

func deliverInsertOpts(wake Wake, now time.Time) *river.InsertOpts {
	var scheduledAt time.Time
	if wake.DeliverAt != nil {
		scheduledAt = wake.DeliverAt.UTC()
	}
	if wake.Source == SourceEvent {
		settleAt := now.UTC().Add(EventSettle)
		if scheduledAt.Before(settleAt) {
			scheduledAt = settleAt
		}
	}
	if scheduledAt.IsZero() {
		return nil
	}
	return &river.InsertOpts{ScheduledAt: scheduledAt}
}

type deliverArgs struct {
	WakeID string `json:"wake_id"`
}

func (deliverArgs) Kind() string { return "proactive.quiet_wake" }

func (deliverArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: jobs.QueueDefault, MaxAttempts: 10}
}

// AddWorker registers delivery after Window of quiet.
func AddWorker(workers *river.Workers, pool *pgxpool.Pool, logger *slog.Logger) {
	if logger == nil {
		logger = slog.Default()
	}
	river.AddWorker(workers, &worker{pool: pool, logger: logger, now: time.Now})
}

type worker struct {
	river.WorkerDefaults[deliverArgs]
	pool   *pgxpool.Pool
	logger *slog.Logger
	now    func() time.Time
}

func (w *worker) Work(ctx context.Context, job *river.Job[deliverArgs]) error {
	nowFn := w.now
	if nowFn == nil {
		nowFn = time.Now
	}
	wait, err := Deliver(ctx, w.pool, job.Args.WakeID, nowFn(), Window)
	if err != nil {
		return err
	}
	if wait > 0 {
		return river.JobSnooze(wait)
	}
	return nil
}

// Deliver sends the Room's queued wakes in order once the Room is quiet. It
// returns how long to wait when the Room is still in conversation, and zero
// once delivered or when the wake was already delivered or cancelled.
func Deliver(ctx context.Context, pool *pgxpool.Pool, wakeID string, now time.Time, quiet time.Duration) (time.Duration, error) {
	wake, err := store.New(pool).GetPendingWakeRoom(ctx, wakeID)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && wake.DeliveredAt.Valid {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	// Ordinary wakes need just one pass. If a quiet batch needs Tracking
	// Items, release the Room and lock those items first, like Done and
	// Memory. Recheck the queue under the Room lock before any writes.
	var locks store.LockDeliveryTrackingItemsParams
	for {
		wait, err := deliverBatch(ctx, pool, wake.RoomID, wakeID, now, quiet, &locks)
		if !errors.Is(err, errDeliveryLocksChanged) {
			return wait, err
		}
	}
}

var errDeliveryLocksChanged = errors.New("quiet wake batch needs different tracking locks")

// deliverBatch updates locks for the next transaction only when the due
// batch has changed. Database errors go back to the worker unchanged.
func deliverBatch(ctx context.Context, pool *pgxpool.Pool, roomID, wakeID string, now time.Time, quiet time.Duration, locks *store.LockDeliveryTrackingItemsParams) (time.Duration, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	open, err := lockDeliveryItems(ctx, queries, *locks)
	if err != nil {
		return 0, err
	}
	if err := queries.LockRoomPendingWakes(ctx, roomID); err != nil {
		return 0, err
	}
	pending, err := queries.ListUndeliveredWakes(ctx, roomID)
	if err != nil || !slices.ContainsFunc(pending, func(w store.ProactivePendingWake) bool { return w.ID == wakeID }) {
		return 0, err
	}
	last, err := queries.GetRoomLastConversationAt(ctx, roomID)
	if err != nil {
		return 0, err
	}
	if wait := deliverWait(pending, now, Wait(last, now, quiet)); wait > 0 {
		return wait, nil
	}
	required := deliveryLocks(pending, now)
	if !slices.Equal(required.Ids, locks.Ids) || !slices.Equal(required.RebuildOwners, locks.RebuildOwners) {
		*locks = required
		return 0, errDeliveryLocksChanged
	}
	deliver, snooze, err := planWakeDelivery(pending, wakeID, now, func(item store.ProactivePendingWake) (bool, error) {
		if item.FiredRoutineID.Valid && strings.TrimSpace(item.FiredRoutineID.String) != "" {
			exists, existErr := queries.RoomReminderExists(ctx, store.RoomReminderExistsParams{
				ID:       item.FiredRoutineID.String,
				TenantID: item.TenantID,
			})
			if existErr != nil {
				return false, existErr
			}
			if !exists {
				if delErr := queries.DeletePendingWake(ctx, item.ID); delErr != nil {
					return false, delErr
				}
				return false, nil
			}
		}
		authorized, err := CheckPendingWakeAuthorized(ctx, queries, item)
		if err != nil {
			return false, err
		}
		if !authorized {
			if err := queries.DeletePendingWake(ctx, item.ID); err != nil {
				return false, err
			}
			if item.FiredRoutineID.Valid && strings.TrimSpace(item.FiredRoutineID.String) != "" {
				routineRecord, loadErr := queries.GetRoomReminderByIDInTenant(ctx, store.GetRoomReminderByIDInTenantParams{
					ID:       item.FiredRoutineID.String,
					TenantID: item.TenantID,
				})
				if loadErr == nil && routineRecord.FailLoudOnMissingSource {
					sourceLabel, reconnectHint := describeRevokedWakeAuthority(item)
					detail := formatFireDetail(fmt.Sprintf("source %q disconnected or authorization revoked", sourceLabel))
					if item.RoutineRunID.Valid && strings.TrimSpace(item.RoutineRunID.String) != "" {
						if _, settleErr := queries.UpdateRoutineRunTerminal(ctx, store.UpdateRoutineRunTerminalParams{
							Status:       RunStatusFailedMissingSource,
							FinishedAt:   requiredTimestamptz(now),
							Summary:      detail,
							ErrorMessage: detail,
							ID:           item.RoutineRunID.String,
							RoutineID:    routineRecord.ID,
							TenantID:     item.TenantID,
						}); settleErr != nil && !errors.Is(settleErr, pgx.ErrNoRows) {
							return false, settleErr
						}
					}
					if outcomeErr := queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
						ID:             routineRecord.ID,
						LastFireStatus: RunStatusFailedMissingSource,
						LastFireAt:     requiredTimestamptz(now),
						LastFireDetail: detail,
					}); outcomeErr != nil {
						return false, outcomeErr
					}
					if _, alertErr := postMissingSourceAlertTx(ctx, queries, routineRecord, sourceLabel, "authorization revoked or source disconnected", reconnectHint); alertErr != nil {
						return false, alertErr
					}
					return false, nil
				}
			}
			if item.RoutineRunID.Valid && strings.TrimSpace(item.RoutineRunID.String) != "" &&
				item.FiredRoutineID.Valid && strings.TrimSpace(item.FiredRoutineID.String) != "" {
				if _, settleErr := queries.UpdateRoutineRunTerminal(ctx, store.UpdateRoutineRunTerminalParams{
					Status:       RunStatusCanceled,
					FinishedAt:   requiredTimestamptz(now),
					Summary:      "canceled: wake authority revoked",
					ErrorMessage: "",
					ID:           item.RoutineRunID.String,
					RoutineID:    item.FiredRoutineID.String,
					TenantID:     item.TenantID,
				}); settleErr != nil && !errors.Is(settleErr, pgx.ErrNoRows) {
					return false, settleErr
				}
			}
			return false, nil
		}
		return true, nil
	})
	if err != nil {
		return 0, err
	}
	rebuild := make(map[string][]string)
	for _, item := range deliver {
		if item.Source == SourcePlan && len(item.PlanItemIds) == 0 {
			rebuild[item.AuthorActorID] = nil
		}
	}
	for id, row := range open {
		if _, ok := rebuild[row.OwnerActorID]; ok {
			rebuild[row.OwnerActorID] = append(rebuild[row.OwnerActorID], id)
		}
	}
	ready := deliver[:0]
	for _, item := range deliver {
		if item.TrackingItemID.Valid && open[item.TrackingItemID.String].TenantID != item.TenantID {
			if err := queries.DeletePendingWake(ctx, item.ID); err != nil {
				return 0, err
			}
			continue
		}
		if item.Source == SourcePlan {
			// Reconcile legacy snapshots once per owner. Restrict the second
			// lookup to the locked set even if more items have since appeared.
			if all, legacy := rebuild[item.AuthorActorID]; legacy {
				item.PlanItemIds = all
				rebuild[item.AuthorActorID] = nil
			} else {
				item.PlanItemIds = slices.DeleteFunc(item.PlanItemIds, func(id string) bool {
					return open[id].OwnerActorID != item.AuthorActorID || open[id].CreatedAt.Time.After(item.CreatedAt.Time)
				})
			}
			if len(item.PlanItemIds) > 0 {
				if err := refreshPlan(ctx, tx, queries, &item); err != nil {
					return 0, err
				}
			}
			if len(item.PlanItemIds) == 0 {
				if err := queries.DeletePendingWake(ctx, item.ID); err != nil {
					return 0, err
				}
				continue
			}
		}
		ready = append(ready, item)
	}
	for _, item := range ready {
		if err := deliverOne(ctx, queries, item); err != nil {
			return 0, err
		}
	}
	if err := queries.DeleteOldDeliveredWakes(ctx, roomID); err != nil {
		return 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return snooze, nil
}

// deliveryLocks collects due items together so the query can lock in item
// order even when delivery order is the reverse of a concurrent Memory batch.
func deliveryLocks(pending []store.ProactivePendingWake, now time.Time) store.LockDeliveryTrackingItemsParams {
	var locks store.LockDeliveryTrackingItemsParams
	for _, item := range pending {
		if !isWakeDue(item, now) {
			continue
		}
		if item.TrackingItemID.Valid {
			locks.Ids = append(locks.Ids, item.TrackingItemID.String)
		}
		if item.Source == SourcePlan {
			locks.Ids = append(locks.Ids, item.PlanItemIds...)
			if len(item.PlanItemIds) == 0 {
				locks.RebuildOwners = append(locks.RebuildOwners, item.AuthorActorID)
			}
		}
	}
	return locks
}

// lockDeliveryItems returns the open items behind a batch of persisted
// deliveries. Only a legacy plan needs all open items of its owner.
func lockDeliveryItems(ctx context.Context, q *store.Queries, locks store.LockDeliveryTrackingItemsParams) (map[string]store.LockDeliveryTrackingItemsRow, error) {
	if len(locks.Ids) == 0 && len(locks.RebuildOwners) == 0 {
		return nil, nil
	}
	rows, err := q.LockDeliveryTrackingItems(ctx, locks)
	if err != nil {
		return nil, err
	}
	open := make(map[string]store.LockDeliveryTrackingItemsRow, len(rows))
	for _, row := range rows {
		open[row.ID] = row
	}
	return open, nil
}

func isWakeDue(item store.ProactivePendingWake, now time.Time) bool {
	return !item.DeliverAt.Valid || !item.DeliverAt.Time.After(now)
}

func deliverWait(pending []store.ProactivePendingWake, now time.Time, quietWait time.Duration) time.Duration {
	quietWait = max(0, quietWait)
	if len(pending) == 0 {
		return 0
	}
	var earliestDeferred time.Time
	for _, item := range pending {
		if isWakeDue(item, now) {
			return quietWait
		}
		if earliestDeferred.IsZero() || item.DeliverAt.Time.Before(earliestDeferred) {
			earliestDeferred = item.DeliverAt.Time
		}
	}
	return max(quietWait, earliestDeferred.Sub(now))
}

func planWakeDelivery(
	pending []store.ProactivePendingWake,
	wakeID string,
	now time.Time,
	checkGrant func(store.ProactivePendingWake) (bool, error),
) ([]store.ProactivePendingWake, time.Duration, error) {
	urgentDeliver := make([]store.ProactivePendingWake, 0, len(pending))
	normalDeliver := make([]store.ProactivePendingWake, 0, len(pending))
	var targetDeferredAt time.Time
	for _, item := range pending {
		if !isWakeDue(item, now) {
			if item.ID == wakeID {
				targetDeferredAt = item.DeliverAt.Time
			}
			continue
		}
		ok, err := checkGrant(item)
		if err != nil {
			return nil, 0, err
		}
		if !ok {
			continue
		}
		if item.Urgent {
			urgentDeliver = append(urgentDeliver, item)
		} else {
			normalDeliver = append(normalDeliver, item)
		}
	}
	urgentDeliver = append(urgentDeliver, normalDeliver...)
	if !targetDeferredAt.IsZero() {
		return urgentDeliver, targetDeferredAt.Sub(now), nil
	}
	return urgentDeliver, 0, nil
}

// Wait is how long until the Room has been quiet for the quiet window.
func Wait(lastConversation pgtype.Timestamptz, now time.Time, quiet time.Duration) time.Duration {
	if !lastConversation.Valid || lastConversation.InfinityModifier != pgtype.Finite {
		return 0
	}
	return max(0, lastConversation.Time.Add(quiet).Sub(now))
}

// routineInstructionRef marks the first line of an oversized scheduled wake.
// That line remains usable by older workers and when the complete instruction
// plus guidance and mention would exceed the 50,000-character Message limit.
const routineInstructionRef = "[routine-instruction:v1] "

func deliveryBody(wake store.ProactivePendingWake, mention string) string {
	if (wake.Source == SourceRoutine || wake.Source == SourceScheduled) && wake.FiredRoutineInstruction.Valid && strings.HasPrefix(wake.Body, routineInstructionRef) {
		_, guidance, ok := strings.Cut(wake.Body, "\n")
		full := guidance + wake.FiredRoutineInstruction.String
		if ok && utf8.RuneCountInString(mention)+1+utf8.RuneCountInString(full) <= 50_000 {
			return full
		}
	}
	return wake.Body
}

func deliverOne(ctx context.Context, queries *store.Queries, wake store.ProactivePendingWake) error {
	author, err := queries.GetActor(ctx, store.GetActorParams{ID: wake.AuthorActorID, TenantID: wake.TenantID})
	if err != nil {
		return err
	}
	agent, err := queries.GetActor(ctx, store.GetActorParams{ID: wake.AgentActorID, TenantID: wake.TenantID})
	if err != nil {
		return err
	}
	mention := "@" + agent.DisplayName
	content, err := messagecreation.Normalize([]messagecreation.Segment{
		{Type: "reference", Content: mention, Target: agent.ID, TargetType: "agent"},
		{Type: "text", Content: " " + deliveryBody(wake, mention)},
	})
	if err != nil {
		return err
	}
	draft := messagecreation.Draft{
		TenantID:        wake.TenantID,
		RoomID:          wake.RoomID,
		Author:          author,
		Content:         content,
		Kind:            "agent_runtime",
		ExternalTrigger: wakeIsExternalTrigger(wake.ExternalTrigger, wake.Source, wake.WebhookEndpointID.String),
	}
	if wake.FiredRoutineID.Valid {
		draft.FiredRoutine = &messagecreation.FiredRoutine{ID: wake.FiredRoutineID.String, Instruction: wake.FiredRoutineInstruction.String}
	}
	created, err := messagecreation.Create(ctx, queries, draft)
	if err != nil {
		return err
	}
	if wake.RoutineRunID.Valid && strings.TrimSpace(wake.RoutineRunID.String) != "" {
		attached, err := queries.AttachRoutineRunMessageIDByID(ctx, store.AttachRoutineRunMessageIDByIDParams{
			MessageID: created.Message.ID,
			ID:        wake.RoutineRunID.String,
			TenantID:  wake.TenantID,
		})
		if err != nil {
			return err
		}
		if attached != 1 {
			return fmt.Errorf("quiet wake %s failed to attach message %s to routine run %s (updated %d rows)", wake.ID, created.Message.ID, wake.RoutineRunID.String, attached)
		}
		var foldKey pgtype.Text
		if wake.FiredRoutineID.Valid && strings.TrimSpace(wake.FiredRoutineID.String) != "" {
			if runRow, runErr := queries.GetRoutineRun(ctx, store.GetRoutineRunParams{
				ID:        wake.RoutineRunID.String,
				RoutineID: wake.FiredRoutineID.String,
				TenantID:  wake.TenantID,
				RoomID:    wake.RoomID,
			}); runErr == nil {
				foldKey = runRow.FoldKey
			} else if !errors.Is(runErr, pgx.ErrNoRows) {
				return runErr
			}
		}
		if err := recordRoutineRunMessageTx(ctx, queries, wake.RoutineRunID.String, wake.TenantID, created.Message.ID, foldKey); err != nil {
			return err
		}
	}
	return queries.MarkWakeDelivered(ctx, store.MarkWakeDeliveredParams{ID: wake.ID, MessageID: created.Message.ID, Body: wake.Body, PlanItemIds: wake.PlanItemIds})
}

func wakeIsExternalTrigger(explicit bool, source, webhookEndpointID string) bool {
	return explicit || source == SourceEvent || strings.TrimSpace(webhookEndpointID) != ""
}

func describeRevokedWakeAuthority(item store.ProactivePendingWake) (sourceLabel, reconnectHint string) {
	if item.WebhookEndpointID.Valid && strings.TrimSpace(item.WebhookEndpointID.String) != "" {
		return "Webhook endpoint", "Automations > Webhooks"
	}
	if item.LocalComputerID.Valid && strings.TrimSpace(item.LocalComputerID.String) != "" {
		return "Local Computer", "Settings > Computers"
	}
	return "Connected App", "Settings > Connected Apps"
}

// QueueTrackingPlanTx queues plans for the requested items still open.
func QueueTrackingPlanTx(ctx context.Context, tx pgx.Tx, owner TrackingOwner, itemIDs []string) error {
	queries := store.New(tx)
	items, err := queries.ListOpenTrackingItemsByID(ctx, store.ListOpenTrackingItemsByIDParams{
		TenantID: owner.TenantID, OwnerActorID: owner.ActorID, Ids: itemIDs,
	})
	if err != nil || len(items) == 0 {
		return err
	}
	chat, err := queries.GetAnotherMeChat(ctx, store.GetAnotherMeChatParams{
		TenantID: owner.TenantID, HumanActorID: owner.ActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && !chat.RoomID.Valid {
		return nil
	}
	if err != nil {
		return err
	}
	human, err := queries.GetActor(ctx, store.GetActorParams{ID: owner.ActorID, TenantID: owner.TenantID})
	if err != nil {
		return err
	}
	agent, err := queries.GetActor(ctx, store.GetActorParams{ID: chat.AgentActorID, TenantID: owner.TenantID})
	if err != nil {
		return err
	}
	_, specific, err := ReadGuideline(ctx, queries, owner.TenantID, owner.ActorID)
	if err != nil {
		return err
	}
	return enqueuePlanBatches(ctx, tx, Wake{Source: SourcePlan, TenantID: owner.TenantID, RoomID: chat.RoomID.String, Author: human, Agent: agent}, specific, items)
}

func enqueuePlanBatches(ctx context.Context, tx pgx.Tx, wake Wake, specific []string, items []store.ListOpenTrackingItemsByIDRow) error {
	for len(items) > 0 {
		wake.Body, wake.PlanItemIDs = PlanPrompt(specific, items)
		if err := EnqueueTx(ctx, tx, wake); err != nil {
			return err
		}
		items = items[len(wake.PlanItemIDs):]
	}
	return nil
}

// A plan waits for the Room to go quiet. During that wait the Human may
// cancel one matter or change its date without invalidating the other IDs.
func refreshPlan(ctx context.Context, tx pgx.Tx, q *store.Queries, wake *store.ProactivePendingWake) error {
	items, err := q.ListOpenTrackingItemsByID(ctx, store.ListOpenTrackingItemsByIDParams{TenantID: wake.TenantID, OwnerActorID: wake.AuthorActorID, Ids: wake.PlanItemIds})
	if err != nil {
		return err
	}
	if len(items) == 0 {
		wake.PlanItemIds = nil
		return nil
	}
	_, specific, err := ReadGuideline(ctx, q, wake.TenantID, wake.AuthorActorID)
	if err != nil {
		return err
	}
	wake.Body, wake.PlanItemIds = PlanPrompt(specific, items)
	// Edits and legacy reconciliation can exceed a single wake's text budget.
	if tail := items[len(wake.PlanItemIds):]; len(tail) > 0 {
		return enqueuePlanBatches(ctx, tx, Wake{
			Source: SourcePlan, TenantID: wake.TenantID, RoomID: wake.RoomID,
			Author: store.Actor{ID: wake.AuthorActorID}, Agent: store.Actor{ID: wake.AgentActorID},
		}, specific, tail)
	}
	return nil
}

// ReadGuideline reads the latest bounded set of personal rules for a wake.
func ReadGuideline(ctx context.Context, q *store.Queries, tenantID, ownerID string) (int, []string, error) {
	row, err := q.GetLatestProactiveGuideline(ctx, store.GetLatestProactiveGuidelineParams{TenantID: tenantID, OwnerActorID: ownerID})
	if errors.Is(err, pgx.ErrNoRows) {
		return 1, nil, nil
	}
	if err != nil {
		return 0, nil, err
	}
	// Plan wakes do not carry an event. Apply only active, unscoped rules,
	// as in proactive.Guideline.JudgeRules.
	var rules []struct {
		Text      string
		Status    string
		HerdrCore *struct {
			Machine, Cwd, App string
			Labels            map[string]string
		} `json:"herdr_core"`
	}
	if err := json.Unmarshal(row.Rules, &rules); err != nil {
		return 0, nil, err
	}
	var specific []string
	for _, rule := range rules {
		if rule.Status != "active" {
			continue
		}
		if c := rule.HerdrCore; c != nil && (strings.TrimSpace(c.Machine) != "" || strings.TrimSpace(c.Cwd) != "" || strings.TrimSpace(c.App) != "" || len(c.Labels) > 0) {
			continue
		}
		specific = append(specific, rule.Text)
	}
	return int(row.Version), specific[:min(20, len(specific))], nil
}
