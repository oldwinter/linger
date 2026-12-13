package reminder

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/secguard-go/fence"
)

// DefaultOnceWaitTTL is the default deadline horizon when a once_wait Routine
// omits an explicit run_at deadline.
const DefaultOnceWaitTTL = 30 * 24 * time.Hour

// OnceWaitEvent describes an incoming external event that may satisfy one or
// more active once_wait Routines before their deadlines arrive.
type OnceWaitEvent struct {
	TenantID          string
	OwnerActorID      string
	Source            string
	Key               string
	EventKind         string
	Summary           string
	WebhookEndpointID string
	// WatchPR carries structured GitHub PR lifecycle metadata when Source is
	// "github", enabling composite watch-pr routines to run the push-gated
	// repair state machine and external reviewer guard.
	WatchPR *WatchPREvent
}

// OnceWaitTriggerResult records one once_wait Routine fired (or handled by a
// composite watch-pr state transition) on an incoming event.
type OnceWaitTriggerResult struct {
	RoutineID            string
	RoomID               string
	MessageID            string
	RoomSeq              int64
	WatchPRAction        string
	Classification       string
	CanTriggerCodeChange bool
	Swallowed            bool
}

func normalizeOnceWaitEvent(event OnceWaitEvent) (source, key, eventKind string) {
	source = strings.ToLower(strings.TrimSpace(event.Source))
	key = strings.ToLower(strings.TrimSpace(event.Key))
	eventKind = strings.ToLower(strings.TrimSpace(event.EventKind))
	return source, key, eventKind
}

// TriggerOnceWait matches and fires active once_wait Routines belonging to
// Rooms the event owner participates in. Each matching Routine is locked FOR
// UPDATE and finished atomically with full predicate re-verification so an
// event, a concurrent Routine edit, and the deadline timer can never race or
// fire the same Routine twice.
func (s *Service) TriggerOnceWait(ctx context.Context, event OnceWaitEvent) ([]OnceWaitTriggerResult, error) {
	dispatched, err := s.TriggerOnceWaitDetailed(ctx, event)
	return dispatched.Triggered, err
}

// TriggerOnceWaitDetailed matches active once_wait Routines (including
// composite watch-pr Routines) and reports both woken deliveries and
// state-machine events swallowed without waking an Agent.
func (s *Service) TriggerOnceWaitDetailed(ctx context.Context, event OnceWaitEvent) (OnceWaitDispatchResult, error) {
	source, key, eventKind := normalizeOnceWaitEvent(event)
	if strings.TrimSpace(event.TenantID) == "" || strings.TrimSpace(event.OwnerActorID) == "" || source == "" || key == "" {
		return OnceWaitDispatchResult{}, nil
	}
	candidates, err := store.New(s.pool).ListMatchingOnceWaitReminders(ctx, store.ListMatchingOnceWaitRemindersParams{
		TenantID:        event.TenantID,
		OwnerActorID:    event.OwnerActorID,
		WaitEventSource: source,
		WaitEventKey:    key,
	})
	if err != nil {
		return OnceWaitDispatchResult{}, err
	}
	if len(candidates) == 0 {
		return OnceWaitDispatchResult{}, nil
	}
	out := OnceWaitDispatchResult{
		Triggered: make([]OnceWaitTriggerResult, 0, len(candidates)),
	}
	var errs []error
	for _, candidate := range candidates {
		if ctx.Err() != nil {
			errs = append(errs, ctx.Err())
			break
		}
		if _, isWatchPR := ParseWatchPRState(candidate.Instruction); isWatchPR && source == "github" {
			watchEv := watchPREventFromOnceWait(event, key, eventKind)
			if !matchesWaitEventKind(candidate.WaitEventKinds, watchEv.EventKind) {
				continue
			}
			res, handled, woken, err := s.fireWatchPRByEvent(ctx, candidate.ID, event, watchEv)
			if err != nil {
				errs = append(errs, err)
				continue
			}
			if handled {
				out.HandledCount++
				if woken {
					out.Triggered = append(out.Triggered, res)
				} else {
					out.SwallowedCount++
				}
			}
			continue
		}
		if !matchesWaitEventKind(candidate.WaitEventKinds, eventKind) {
			continue
		}
		triggered, ok, err := s.fireOnceWaitByEvent(ctx, candidate.ID, event)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if ok {
			out.HandledCount++
			out.Triggered = append(out.Triggered, triggered)
		}
	}
	return out, errors.Join(errs...)
}

func watchPREventFromOnceWait(event OnceWaitEvent, key, eventKind string) WatchPREvent {
	if event.WatchPR != nil {
		watchEv := *event.WatchPR
		if strings.TrimSpace(watchEv.PRSubject) == "" {
			watchEv.PRSubject = key
		}
		if strings.TrimSpace(watchEv.EventKind) == "" {
			watchEv.EventKind = eventKind
		}
		if watchEv.Summary == "" {
			watchEv.Summary = event.Summary
		}
		if watchEv.WebhookEndpoint == "" {
			watchEv.WebhookEndpoint = event.WebhookEndpointID
		}
		return watchEv
	}
	return WatchPREvent{
		PRSubject:       key,
		EventKind:       eventKind,
		Summary:         event.Summary,
		WebhookEndpoint: event.WebhookEndpointID,
	}
}

// MatchesWaitEventKind reports whether eventKind satisfies a once_wait
// Routine's allowed WaitEventKinds filter (an empty filter matches any event).
func MatchesWaitEventKind(allowed []string, eventKind string) bool {
	return matchesWaitEventKind(allowed, eventKind)
}

func matchesWaitEventKind(allowed []string, eventKind string) bool {
	if len(allowed) == 0 {
		return true
	}
	normalized := strings.ToLower(strings.TrimSpace(eventKind))
	if normalized == "" {
		return false
	}
	for _, entry := range allowed {
		if strings.ToLower(strings.TrimSpace(entry)) == normalized {
			return true
		}
	}
	return false
}

func lockOnceWait(ctx context.Context, queries *store.Queries, id, tenantID string) (store.RoomReminder, error) {
	return queries.LockActiveOnceWaitReminder(ctx, store.LockActiveOnceWaitReminderParams{
		ID:       id,
		TenantID: tenantID,
	})
}

func (s *Service) fireOnceWaitByEvent(ctx context.Context, routineID string, event OnceWaitEvent) (OnceWaitTriggerResult, bool, error) {
	source, key, eventKind := normalizeOnceWaitEvent(event)
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	record, err := lockOnceWait(ctx, queries, routineID, event.TenantID)
	if errors.Is(err, pgx.ErrNoRows) {
		return OnceWaitTriggerResult{}, false, nil
	}
	if err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	if strings.ToLower(strings.TrimSpace(record.WaitEventSource.String)) != source ||
		strings.ToLower(strings.TrimSpace(record.WaitEventKey.String)) != key ||
		!matchesWaitEventKind(record.WaitEventKinds, eventKind) {
		return OnceWaitTriggerResult{}, false, nil
	}
	status, err := templateAgentStatus(ctx, queries, record)
	if err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	now := s.currentTime()
	fireStatus := "event_triggered"
	fireDetail := formatFireDetail("matched " + source + " " + key + func() string {
		if eventKind != "" {
			return " (" + eventKind + ")"
		}
		return ""
	}())
	if status != "active" {
		fireStatus = "skipped_inactive"
		fireDetail = ""
	}
	finished, err := finishMatchingOnceWaitReminderTx(
		ctx, tx, record.ID, event.TenantID, event.OwnerActorID, source, key, fireStatus, now, fireDetail,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return OnceWaitTriggerResult{}, false, nil
	}
	if err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	if status != "active" {
		if err := tx.Commit(ctx); err != nil {
			return OnceWaitTriggerResult{}, false, err
		}
		return OnceWaitTriggerResult{}, false, nil
	}
	extra := formatOnceWaitEventContext(event, now)
	seq, messageID, _, err := deliverReminderWithExtra(ctx, tx, queries, finished, true, extra, true, event.WebhookEndpointID)
	if err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	return OnceWaitTriggerResult{
		RoutineID: finished.ID,
		RoomID:    finished.RoomID,
		MessageID: messageID,
		RoomSeq:   seq,
	}, true, nil
}

// finishMatchingOnceWaitReminderTx atomically finishes an active once_wait
// Routine only when its tenant, cadence_kind, normalized wait_event_source,
// normalized wait_event_key, active Room, and owner membership predicates all
// still hold at update time.
func finishMatchingOnceWaitReminderTx(
	ctx context.Context,
	tx pgx.Tx,
	id, tenantID, ownerActorID, source, key, fireStatus string,
	firedAt time.Time,
	fireDetail string,
) (store.RoomReminder, error) {
	const query = `
UPDATE room_reminders
SET enabled = false,
    next_run_at = NULL,
    last_fire_status = $1::text,
    last_fire_at = $2::timestamptz,
    last_fire_detail = $3::text,
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE id = $4::text
  AND tenant_id = $5::text
  AND cadence_kind = 'once_wait'
  AND enabled
  AND lower(wait_event_source) = $6::text
  AND lower(wait_event_key) = $7::text
  AND EXISTS (
      SELECT 1
      FROM rooms room
      WHERE room.id = room_reminders.room_id
        AND room.tenant_id = room_reminders.tenant_id
        AND room.deleted_at IS NULL
        AND room.archived_at IS NULL
  )
  AND EXISTS (
      SELECT 1
      FROM active_room_members member
      WHERE member.room_id = room_reminders.room_id
        AND member.tenant_id = room_reminders.tenant_id
        AND member.actor_id = $8::text
  )
RETURNING id, tenant_id, room_id, created_by_actor_id, instruction, mention_actor_id, cadence_kind,
          timezone, hour, minute, enabled, next_run_at, revision, created_at, updated_at, name,
          weekdays, template_agent_actor_id, template_routine_key, trigger, run_at,
          tracking_item_id, tracking_purpose, interval_minutes, cron_expression, model_override,
          precheck_command, wait_event_source, wait_event_key, wait_event_kinds,
          last_fire_status, last_fire_at, last_fire_detail
`
	row := tx.QueryRow(ctx, query,
		fireStatus,
		requiredTimestamptz(firedAt),
		fireDetail,
		id,
		tenantID,
		source,
		key,
		ownerActorID,
	)
	var i store.RoomReminder
	err := row.Scan(
		&i.ID,
		&i.TenantID,
		&i.RoomID,
		&i.CreatedByActorID,
		&i.Instruction,
		&i.MentionActorID,
		&i.CadenceKind,
		&i.Timezone,
		&i.Hour,
		&i.Minute,
		&i.Enabled,
		&i.NextRunAt,
		&i.Revision,
		&i.CreatedAt,
		&i.UpdatedAt,
		&i.Name,
		&i.Weekdays,
		&i.TemplateAgentActorID,
		&i.TemplateRoutineKey,
		&i.Trigger,
		&i.RunAt,
		&i.TrackingItemID,
		&i.TrackingPurpose,
		&i.IntervalMinutes,
		&i.CronExpression,
		&i.ModelOverride,
		&i.PrecheckCommand,
		&i.WaitEventSource,
		&i.WaitEventKey,
		&i.WaitEventKinds,
		&i.LastFireStatus,
		&i.LastFireAt,
		&i.LastFireDetail,
	)
	return i, err
}

func sanitizeOnceWaitHeaderField(raw string) string {
	cleaned := strings.NewReplacer("\x00", "", "\r", " ", "\n", " ", "\t", " ").Replace(raw)
	return fence.NeutralizeTags(strings.TrimSpace(cleaned))
}

func formatOnceWaitEventContext(event OnceWaitEvent, receivedAt time.Time) string {
	lines := []string{
		"[Once-wait event matched]",
		"Source: " + sanitizeOnceWaitHeaderField(event.Source),
		"Subject: " + sanitizeOnceWaitHeaderField(event.Key),
	}
	if kind := sanitizeOnceWaitHeaderField(event.EventKind); kind != "" {
		lines = append(lines, "Event: "+kind)
	}
	lines = append(lines,
		"Received: "+receivedAt.UTC().Format(time.RFC3339),
		"<event>",
		fence.NeutralizeTags(strings.TrimSpace(event.Summary)),
		"</event>",
		Prompt(EventData, nil),
	)
	return strings.Join(lines, "\n") + "\n"
}

func formatFireDetail(detail string) string {
	trimmed := strings.TrimSpace(detail)
	if utf8.RuneCountInString(trimmed) <= 500 {
		return trimmed
	}
	return string([]rune(trimmed)[:500])
}
