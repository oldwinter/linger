package taskexecution

import (
	"context"
	"errors"
	"fmt"
	"hash/fnv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// QuotaWakeSource marks a Work Item waiting for a subscription quota window reset.
	QuotaWakeSource = "quota_reset"
	// QuotaStopReasonCode records an Attempt paused due to subscription rate limits.
	QuotaStopReasonCode = "quota_rate_limited"
	// DefaultQuotaResumeBackoff is used when a rate_limited terminal carries no
	// explicit reset timestamp.
	DefaultQuotaResumeBackoff = 30 * time.Minute
	// MinQuotaResumeLeadTime guards against scheduling a resume in the past.
	MinQuotaResumeLeadTime = 1 * time.Minute
	// MaxQuotaResumeHorizon bounds scheduled quota waits to seven days.
	MaxQuotaResumeHorizon = 7 * 24 * time.Hour
	// QuotaResumeBaseJitter adds a small buffer past the nominal reset moment so
	// provider quota buckets have rolled over before the Task resumes.
	QuotaResumeBaseJitter = 30 * time.Second
	// QuotaResumeSpreadSeconds distributes concurrent tasks deterministically
	// across a 0..15s window beyond QuotaResumeBaseJitter.
	QuotaResumeSpreadSeconds = 16

	maxQuotaWaitReasonRunes = 500
)

// QuotaWaitRequest carries the metadata needed to schedule one deduplicated
// once_wait auto-resume trigger when a Task exhausts its subscription quota.
type QuotaWaitRequest struct {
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

// QuotaWaitScheduler persists a deduplicated once_wait resume trigger inside tx.
type QuotaWaitScheduler func(ctx context.Context, tx pgx.Tx, req QuotaWaitRequest) error

// QuotaResumeArgs is the fallback River job that resumes a quota-waiting Task
// when no Room once_wait Routine scheduler is attached or no Room exists.
type QuotaResumeArgs struct {
	TaskID            string `json:"task_id"`
	Generation        int64  `json:"generation"`
	ExecutionRevision int64  `json:"execution_revision"`
	Runtime           string `json:"runtime,omitempty"`
}

// Kind names the quota resume job in river_job.
func (QuotaResumeArgs) Kind() string { return "task_execution.quota_resume" }

// InsertOpts deduplicates unfinished or retrying resume jobs for the same Task
// generation and execution revision.
func (QuotaResumeArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       jobs.QueueSchedule,
		MaxAttempts: 10,
		UniqueOpts:  jobs.UniqueUnfinishedOrRetrying,
	}
}

// SetQuotaWaitScheduler attaches the reminder once_wait scheduler used when a
// Task enters automatic waiting due to subscription quota exhaustion.
func (s *Service) SetQuotaWaitScheduler(scheduler QuotaWaitScheduler) {
	if s == nil {
		return
	}
	s.quotaWaitScheduler = scheduler
}

// DeterministicQuotaResumeAt computes the deterministic resume timestamp for a
// quota-exhausted Task: resetsAt (clamped to [now+1m, now+7d], defaulting to
// now+30m when absent) plus QuotaResumeBaseJitter (30s) plus a stable 0..15s
// spread derived from taskID.
func DeterministicQuotaResumeAt(taskID string, resetsAt, now time.Time) time.Time {
	nowUTC := now.UTC()
	if nowUTC.IsZero() {
		nowUTC = time.Now().UTC()
	}
	target := resetsAt.UTC()
	if target.IsZero() {
		target = nowUTC.Add(DefaultQuotaResumeBackoff)
	}
	minTarget := nowUTC.Add(MinQuotaResumeLeadTime)
	maxTarget := nowUTC.Add(MaxQuotaResumeHorizon)
	if target.Before(minTarget) {
		target = minTarget
	}
	if target.After(maxTarget) {
		target = maxTarget
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(strings.TrimSpace(taskID)))
	spread := time.Duration(h.Sum32()%QuotaResumeSpreadSeconds) * time.Second
	return target.Add(QuotaResumeBaseJitter + spread).Truncate(time.Second)
}

// FormatQuotaWaitReason formats a human-friendly Work Item wait_reason string
// for subscription quota exhaustion, bounded to PostgreSQL's 500-rune check.
func FormatQuotaWaitReason(runtime string, resetsAt time.Time) string {
	label := quotaRuntimeLabel(runtime)
	reason := fmt.Sprintf("%s subscription quota resets at %s", label, resetsAt.UTC().Format(time.RFC3339))
	if utf8.RuneCountInString(reason) > maxQuotaWaitReasonRunes {
		return string([]rune(reason)[:maxQuotaWaitReasonRunes])
	}
	return reason
}

func quotaRuntimeLabel(runtime string) string {
	switch strings.ToLower(strings.TrimSpace(runtime)) {
	case "claude":
		return "Claude"
	case "codex":
		return "Codex"
	case "antigravity":
		return "Antigravity"
	case "gemini":
		return "Gemini"
	case "cursor":
		return "Cursor"
	case "opencode":
		return "OpenCode"
	case "hermes":
		return "Hermes"
	default:
		return "Subscription"
	}
}

func parseQuotaResetsAt(raw string, now time.Time) time.Time {
	trimmed := strings.TrimSpace(raw)
	if trimmed != "" {
		if parsed, err := time.Parse(time.RFC3339, trimmed); err == nil {
			return parsed.UTC()
		}
	}
	return now.UTC().Add(DefaultQuotaResumeBackoff)
}

// ResumeQuotaWaitingTaskTx resumes a Task that is still in waiting state with
// wake_source="quota_reset" and task_execution_status="idle". It returns true
// if the Task was resumed and false if it was already resumed, canceled, or
// closed.
func ResumeQuotaWaitingTaskTx(ctx context.Context, tx pgx.Tx, taskID, reason string) (bool, error) {
	if tx == nil || strings.TrimSpace(taskID) == "" {
		return false, ErrInvalid
	}
	queries := store.New(tx)
	snapshot, err := queries.LockTaskExecutionSnapshot(ctx, strings.TrimSpace(taskID))
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if snapshot.ArchivedAt.Valid ||
		snapshot.WorkItemState != "waiting" ||
		snapshot.WakeSource.String != QuotaWakeSource ||
		snapshot.TaskExecutionStatus.String != "idle" {
		return false, nil
	}
	body := strings.TrimSpace(reason)
	if body == "" {
		body = "Subscription quota reset window reached; automatically resuming task."
	}
	if _, err := AppendTaskInput(ctx, queries, TaskInput{
		TaskID: snapshot.TaskID,
		Cause:  TaskInputSystem,
		Body:   body,
	}); err != nil {
		return false, err
	}
	return true, nil
}

func enqueueQuotaResumeJobTx(ctx context.Context, tx pgx.Tx, args QuotaResumeArgs, resumeAt time.Time) error {
	var opts river.InsertOpts
	if resumeAt.After(time.Now()) {
		opts.ScheduledAt = resumeAt.UTC()
	}
	return jobs.InsertTx(ctx, tx, args, &opts)
}
