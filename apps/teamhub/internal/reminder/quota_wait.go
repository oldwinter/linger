package reminder

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// QuotaWaitEventSource is the once_wait Routine event source used for
// automated subscription quota reset resumes.
const QuotaWaitEventSource = "quota_reset"

// QuotaTaskResumer resumes one quota-waiting Task inside the caller's
// transaction. It returns true when the Task was still waiting for a quota
// reset and was resumed, or false when the Task already moved on.
type QuotaTaskResumer func(ctx context.Context, tx pgx.Tx, taskID, reason string) (bool, error)

// QuotaWaitScheduleRequest describes an automated once_wait resume trigger
// scheduled when a Task exhausts its subscription quota.
type QuotaWaitScheduleRequest struct {
	TenantID         string
	RoomID           string
	CreatedByActorID string
	MentionActorID   string
	TaskID           string
	TaskTitle        string
	Runtime          string
	ResetsAt         time.Time
	ResumeAt         time.Time
	WaitReason       string
}

// SetQuotaTaskResumer wires the callback that resumes a quota-waiting Task
// when its once_wait Routine deadline or an early quota-reset event fires.
func (s *Service) SetQuotaTaskResumer(resumer QuotaTaskResumer) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.quotaTaskResumer = resumer
	s.mu.Unlock()
}

// ScheduleQuotaWaitTx creates or updates one deduplicated once_wait Routine
// for a quota-waiting Task inside tx and schedules its River fire job at
// req.ResumeAt. Repeated calls for the same Task reschedule the existing
// active once_wait row instead of creating duplicates.
func (s *Service) ScheduleQuotaWaitTx(ctx context.Context, tx pgx.Tx, req QuotaWaitScheduleRequest) (string, error) {
	if tx == nil || strings.TrimSpace(req.TenantID) == "" || strings.TrimSpace(req.RoomID) == "" ||
		strings.TrimSpace(req.CreatedByActorID) == "" || strings.TrimSpace(req.TaskID) == "" || req.ResumeAt.IsZero() {
		return "", ErrInvalid
	}
	queries := store.New(tx)
	waitKey := strings.ToLower(strings.TrimSpace(req.TaskID))
	resumeAt := req.ResumeAt.UTC().Truncate(time.Microsecond)
	instruction := formatQuotaResumeInstruction(req)
	name := formatQuotaResumeName(req)

	existing, err := queries.LockActiveOnceWaitReminderBySourceKey(ctx, store.LockActiveOnceWaitReminderBySourceKeyParams{
		TenantID:        req.TenantID,
		RoomID:          req.RoomID,
		WaitEventSource: QuotaWaitEventSource,
		WaitEventKey:    waitKey,
	})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}
	if err == nil {
		updated, updateErr := queries.RescheduleOnceWaitReminder(ctx, store.RescheduleOnceWaitReminderParams{
			Instruction: instruction,
			RunAt:       requiredTimestamptz(resumeAt),
			NextRunAt:   requiredTimestamptz(resumeAt),
			ID:          existing.ID,
		})
		if updateErr != nil {
			return "", updateErr
		}
		if err := enqueueFireTx(ctx, tx, updated.ID, resumeAt); err != nil {
			return "", err
		}
		return updated.ID, nil
	}

	cadenceKind := "once_wait"
	source := QuotaWaitEventSource
	record, err := queries.CreateRoomReminder(ctx, store.CreateRoomReminderParams{
		ID:                      ids.New("routine"),
		TenantID:                req.TenantID,
		RoomID:                  req.RoomID,
		CreatedByActorID:        req.CreatedByActorID,
		Name:                    name,
		Instruction:             instruction,
		MentionActorID:          optionalNonEmptyText(req.MentionActorID),
		CadenceKind:             optionalText(&cadenceKind),
		Timezone:                "UTC",
		RunAt:                   optionalTimestamptz(&resumeAt),
		WaitEventSource:         optionalNonEmptyText(source),
		WaitEventKey:            optionalNonEmptyText(waitKey),
		QuietWhenUnchanged:      true,
		FailLoudOnMissingSource: true,
		Enabled:                 true,
		NextRunAt:               optionalTimestamptz(&resumeAt),
	})
	if err != nil {
		return "", err
	}
	if err := enqueueFireTx(ctx, tx, record.ID, resumeAt); err != nil {
		return "", err
	}
	return record.ID, nil
}

// TriggerQuotaResetResume wakes active quota_reset once_wait Routines early
// (for example, when the user resets an account's cooldown or adds a healthy
// subscription profile) and resumes their waiting Tasks atomically.
func (s *Service) TriggerQuotaResetResume(ctx context.Context, tenantID, taskIDFilter, reason string) (int, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(tenantID) == "" {
		return 0, nil
	}
	waitKey := strings.ToLower(strings.TrimSpace(taskIDFilter))
	records, err := store.New(s.pool).ListActiveQuotaResetOnceWaitReminders(ctx, store.ListActiveQuotaResetOnceWaitRemindersParams{
		TenantID:     tenantID,
		WaitEventKey: waitKey,
	})
	if err != nil {
		return 0, err
	}
	resumedCount := 0
	var errs []error
	for _, record := range records {
		if ctx.Err() != nil {
			errs = append(errs, ctx.Err())
			break
		}
		resumed, fireErr := s.fireQuotaWaitEarly(ctx, record.ID, tenantID, reason)
		if fireErr != nil {
			errs = append(errs, fireErr)
			continue
		}
		if resumed {
			resumedCount++
		}
	}
	return resumedCount, errors.Join(errs...)
}

func (s *Service) fireQuotaWaitEarly(ctx context.Context, routineID, tenantID, reason string) (bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	record, err := queries.LockActiveOnceWaitReminder(ctx, store.LockActiveOnceWaitReminderParams{
		ID:       routineID,
		TenantID: tenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if record.WaitEventSource.String != QuotaWaitEventSource {
		return false, nil
	}
	now := s.currentTime()
	resumed := false
	fireStatus := "skipped_closed"
	fireDetail := "task is no longer waiting for quota reset"
	quotaResumer := s.getQuotaTaskResumer()
	if quotaResumer != nil && strings.TrimSpace(record.WaitEventKey.String) != "" {
		wakeReason := strings.TrimSpace(reason)
		if wakeReason == "" {
			wakeReason = "Subscription quota account became healthy; resuming task automatically."
		}
		ok, resumeErr := quotaResumer(ctx, tx, record.WaitEventKey.String, wakeReason)
		if resumeErr != nil {
			return false, resumeErr
		}
		if ok {
			resumed = true
			fireStatus = "event_triggered"
			fireDetail = formatFireDetail("resumed quota-waiting task early: " + wakeReason)
		}
	}
	if _, err := queries.FinishOnceWaitReminder(ctx, store.FinishOnceWaitReminderParams{
		ID:             record.ID,
		LastFireStatus: fireStatus,
		LastFireAt:     requiredTimestamptz(now),
		LastFireDetail: fireDetail,
	}); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return false, err
	}
	return resumed, nil
}

func formatQuotaResumeName(req QuotaWaitScheduleRequest) string {
	title := strings.TrimSpace(req.TaskTitle)
	if title == "" {
		title = req.TaskID
	}
	name := "Resume after quota reset: " + title
	runes := []rune(name)
	if len(runes) > maxNameRunes {
		return string(runes[:maxNameRunes])
	}
	return name
}

func formatQuotaResumeInstruction(req QuotaWaitScheduleRequest) string {
	reason := strings.TrimSpace(req.WaitReason)
	if reason == "" {
		reason = fmt.Sprintf("Subscription quota resets at %s", req.ResetsAt.UTC().Format(time.RFC3339))
	}
	return fmt.Sprintf("Resume Task %s automatically once subscription quota resets (%s).", req.TaskID, reason)
}
