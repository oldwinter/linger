package reminder

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// DefaultOnceWaitTTL is the default deadline horizon when a once_wait Routine
// omits an explicit run_at deadline.
const DefaultOnceWaitTTL = 30 * 24 * time.Hour

// OnceWaitEvent describes an incoming external event that may satisfy one or
// more active once_wait Routines before their deadlines arrive.
type OnceWaitEvent struct {
	TenantID     string
	OwnerActorID string
	Source       string
	Key          string
	EventKind    string
	Summary      string
}

// OnceWaitTriggerResult records one once_wait Routine fired and archived by an
// incoming event.
type OnceWaitTriggerResult struct {
	RoutineID string
	RoomID    string
	MessageID string
	RoomSeq   int64
}

// TriggerOnceWait matches and fires active once_wait Routines belonging to
// Rooms the event owner participates in. Each matching Routine is locked FOR
// UPDATE and finished atomically so an event and the deadline timer can never
// fire the same Routine twice.
func (s *Service) TriggerOnceWait(ctx context.Context, event OnceWaitEvent) ([]OnceWaitTriggerResult, error) {
	source := strings.ToLower(strings.TrimSpace(event.Source))
	key := strings.TrimSpace(event.Key)
	if strings.TrimSpace(event.TenantID) == "" || strings.TrimSpace(event.OwnerActorID) == "" || source == "" || key == "" {
		return nil, nil
	}
	candidates, err := store.New(s.pool).ListMatchingOnceWaitReminders(ctx, store.ListMatchingOnceWaitRemindersParams{
		TenantID:        event.TenantID,
		OwnerActorID:    event.OwnerActorID,
		WaitEventSource: source,
		WaitEventKey:    key,
	})
	if err != nil {
		return nil, err
	}
	if len(candidates) == 0 {
		return nil, nil
	}
	eventKind := strings.ToLower(strings.TrimSpace(event.EventKind))
	results := make([]OnceWaitTriggerResult, 0, len(candidates))
	for _, candidate := range candidates {
		if !matchesWaitEventKind(candidate.WaitEventKinds, eventKind) {
			continue
		}
		triggered, ok, err := s.fireOnceWaitByEvent(ctx, candidate.ID, event)
		if err != nil {
			return results, err
		}
		if ok {
			results = append(results, triggered)
		}
	}
	return results, nil
}

func matchesWaitEventKind(allowed []string, eventKind string) bool {
	if len(allowed) == 0 {
		return true
	}
	if eventKind == "" {
		return false
	}
	return slices.Contains(allowed, eventKind)
}

func (s *Service) fireOnceWaitByEvent(ctx context.Context, routineID string, event OnceWaitEvent) (OnceWaitTriggerResult, bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	record, err := queries.LockActiveOnceWaitReminder(ctx, store.LockActiveOnceWaitReminderParams{
		ID:       routineID,
		TenantID: event.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return OnceWaitTriggerResult{}, false, nil
	}
	if err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	if !matchesWaitEventKind(record.WaitEventKinds, strings.ToLower(strings.TrimSpace(event.EventKind))) {
		return OnceWaitTriggerResult{}, false, nil
	}
	status, err := templateAgentStatus(ctx, queries, record)
	if err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	now := s.currentTime()
	detail := formatFireDetail("matched " + event.Source + " " + event.Key + func() string {
		if strings.TrimSpace(event.EventKind) != "" {
			return " (" + strings.TrimSpace(event.EventKind) + ")"
		}
		return ""
	}())
	finished, err := queries.FinishOnceWaitReminder(ctx, store.FinishOnceWaitReminderParams{
		ID:             record.ID,
		LastFireStatus: "event_triggered",
		LastFireAt:     requiredTimestamptz(now),
		LastFireDetail: detail,
	})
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
	seq, messageID, _, err := deliverReminderWithExtra(ctx, tx, queries, finished, true, extra)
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

func formatOnceWaitEventContext(event OnceWaitEvent, receivedAt time.Time) string {
	lines := []string{
		"[Once-wait event matched]",
		"Source: " + strings.TrimSpace(event.Source),
		"Subject: " + strings.TrimSpace(event.Key),
	}
	if kind := strings.TrimSpace(event.EventKind); kind != "" {
		lines = append(lines, "Event: "+kind)
	}
	lines = append(lines,
		"Received: "+receivedAt.UTC().Format(time.RFC3339),
		"<event>",
		strings.TrimSpace(event.Summary),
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
