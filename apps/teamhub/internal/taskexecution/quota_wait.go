package taskexecution

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// QuotaWakeSource marks a Work Item waiting for a subscription quota window reset.
	QuotaWakeSource = "quota_reset"
	// QuotaEscalatedWakeSource marks a Work Item escalated out of automatic quota
	// recovery after reaching MaxAutoQuotaResumes, matching Web UI's manual label.
	QuotaEscalatedWakeSource = "manual"
	// QuotaStopReasonCode records an Attempt paused due to subscription rate limits.
	QuotaStopReasonCode = "quota_rate_limited"
	// QuotaResumeLimitReasonCode records a Task escalated to manual intervention
	// after exhausting consecutive automatic quota resumes.
	QuotaResumeLimitReasonCode = "quota_resume_limit_reached"
	// MaxAutoQuotaResumes bounds consecutive automatic quota-reset resumes before
	// escalating the Task to manual human attention.
	MaxAutoQuotaResumes = 6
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

	// QuotaResumeSourceScheduled identifies a resume triggered by a once_wait Routine.
	QuotaResumeSourceScheduled = "scheduled"
	// QuotaResumeSourceRiverJob identifies a resume triggered by fallback QuotaResumeArgs.
	QuotaResumeSourceRiverJob = "river_job"
	// QuotaResumeSourceWatchdog identifies a resume triggered by the periodic watchdog sweep.
	QuotaResumeSourceWatchdog = "watchdog"
	// QuotaResumeSourceAccountReady identifies an early resume triggered when a
	// subscription account becomes healthy.
	QuotaResumeSourceAccountReady = "account_ready"

	maxQuotaWaitReasonRunes = 500
	maxSoftQuotaReplyRunes  = 600
	maxSoftQuotaLineRunes   = 400
)

var (
	softQuotaResetsInPattern = regexp.MustCompile(`(?i)\bresets?\s+in\s+((?:\d+\s*(?:days?|hours?|hrs?|hr|minutes?|mins?|min|seconds?|secs?|sec|d|h|m|s)(?:[\s,]+(?:and\s+)?)?)+)`)
	softQuotaUnitPattern     = regexp.MustCompile(`(?i)(\d+)\s*(days?|hours?|hrs?|hr|minutes?|mins?|min|seconds?|secs?|sec|d|h|m|s)`)
	softQuotaRFC3339Pattern  = regexp.MustCompile(`\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))\b`)
)

// SoftQuotaLimitMatch describes a subscription quota notice returned as an
// ordinary assistant reply (for example, Antigravity's "Individual quota
// reached... Resets in 1h18m19s.") when the runtime reported status="succeeded".
type SoftQuotaLimitMatch struct {
	Runtime         string
	ResetsAt        time.Time
	ParsedResetTime bool
	WaitReason      string
}

// DetectSoftQuotaLimitReply detects provider soft-quota replies that arrive as
// normal succeeded assistant output instead of a structured rate_limited error.
// It guards against false positives on long reports that merely mention the
// phrase in prose, while catching standalone notices and trailing warning lines.
func DetectSoftQuotaLimitReply(reply, runtime string, now time.Time) (SoftQuotaLimitMatch, bool) {
	trimmed := strings.TrimSpace(reply)
	if trimmed == "" {
		return SoftQuotaLimitMatch{}, false
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}

	matchedSegment := ""
	if utf8.RuneCountInString(trimmed) <= maxSoftQuotaReplyRunes && startsWithIndividualQuotaReached(trimmed) {
		matchedSegment = trimmed
	} else if line := lastNonEmptyLine(trimmed); line != "" &&
		utf8.RuneCountInString(line) <= maxSoftQuotaLineRunes &&
		startsWithWarningQuotaReached(line) {
		matchedSegment = line
	}
	if matchedSegment == "" {
		return SoftQuotaLimitMatch{}, false
	}

	resolvedRuntime := strings.ToLower(strings.TrimSpace(runtime))
	if resolvedRuntime == "" {
		resolvedRuntime = "antigravity"
	}
	resetsAt, parsed := parseSoftQuotaResetsAt(matchedSegment, now)
	if !parsed {
		resetsAt = now.Add(DefaultQuotaResumeBackoff).UTC()
	}
	return SoftQuotaLimitMatch{
		Runtime:         resolvedRuntime,
		ResetsAt:        resetsAt,
		ParsedResetTime: parsed,
		WaitReason:      FormatQuotaWaitReason(resolvedRuntime, resetsAt),
	}, true
}

func startsWithIndividualQuotaReached(text string) bool {
	cleaned := stripSoftQuotaPrefix(text)
	lower := strings.ToLower(cleaned)
	if !strings.HasPrefix(lower, "individual quota reached") {
		return false
	}
	rest := lower[len("individual quota reached"):]
	return rest == "" || !isASCIILetter(rest[0])
}

func startsWithWarningQuotaReached(line string) bool {
	trimmed := strings.TrimSpace(strings.TrimLeft(line, ">*_` "))
	if !strings.HasPrefix(trimmed, "⚠") {
		return false
	}
	return startsWithIndividualQuotaReached(trimmed)
}

func stripSoftQuotaPrefix(text string) string {
	s := strings.TrimSpace(text)
	for {
		before := s
		s = strings.TrimLeft(s, " \t\r\n>*_`![]()-:")
		s = strings.TrimPrefix(s, "⚠")
		s = strings.TrimPrefix(s, "\ufe0f")
		s = strings.TrimPrefix(s, "🚫")
		s = strings.TrimPrefix(s, "⛔")
		lower := strings.ToLower(s)
		switch {
		case strings.HasPrefix(lower, "warning:"):
			s = s[len("warning:"):]
		case strings.HasPrefix(lower, "error:"):
			s = s[len("error:"):]
		}
		s = strings.TrimSpace(s)
		if s == before {
			return s
		}
	}
}

func lastNonEmptyLine(text string) string {
	lines := strings.Split(text, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if line := strings.TrimSpace(lines[i]); line != "" {
			return line
		}
	}
	return ""
}

func isASCIILetter(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func parseSoftQuotaResetsAt(message string, now time.Time) (time.Time, bool) {
	if match := softQuotaResetsInPattern.FindStringSubmatch(message); len(match) >= 2 {
		if duration, ok := parseSoftQuotaDuration(match[1]); ok {
			return clampSoftQuotaReset(now.Add(duration), now), true
		}
	}
	if match := softQuotaRFC3339Pattern.FindStringSubmatch(message); len(match) >= 2 {
		if parsed, err := time.Parse(time.RFC3339, match[1]); err == nil {
			return clampSoftQuotaReset(parsed, now), true
		}
	}
	return time.Time{}, false
}

func parseSoftQuotaDuration(raw string) (time.Duration, bool) {
	submatches := softQuotaUnitPattern.FindAllStringSubmatch(raw, -1)
	if len(submatches) == 0 {
		return 0, false
	}
	var total time.Duration
	for _, unit := range submatches {
		qty, err := strconv.ParseInt(unit[1], 10, 64)
		if err != nil || qty <= 0 {
			continue
		}
		var step time.Duration
		switch strings.ToLower(unit[2]) {
		case "d", "day", "days":
			if qty > 365 {
				qty = 365
			}
			step = time.Duration(qty) * 24 * time.Hour
		case "h", "hr", "hrs", "hour", "hours":
			if qty > 24*365 {
				qty = 24 * 365
			}
			step = time.Duration(qty) * time.Hour
		case "m", "min", "mins", "minute", "minutes":
			if qty > 60*24*365 {
				qty = 60 * 24 * 365
			}
			step = time.Duration(qty) * time.Minute
		case "s", "sec", "secs", "second", "seconds":
			if qty > 3600*24*365 {
				qty = 3600 * 24 * 365
			}
			step = time.Duration(qty) * time.Second
		}
		total += step
		if total >= MaxQuotaResumeHorizon {
			return MaxQuotaResumeHorizon, true
		}
	}
	if total <= 0 {
		return 0, false
	}
	return total, true
}

func clampSoftQuotaReset(candidate, now time.Time) time.Time {
	candidate = candidate.UTC()
	minTarget := now.UTC().Add(MinQuotaResumeLeadTime)
	maxTarget := now.UTC().Add(MaxQuotaResumeHorizon)
	if candidate.Before(minTarget) {
		return minTarget
	}
	if candidate.After(maxTarget) {
		return maxTarget
	}
	return candidate
}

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
	s.mu.Lock()
	s.quotaWaitScheduler = scheduler
	s.mu.Unlock()
}

func (s *Service) getQuotaWaitScheduler() QuotaWaitScheduler {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	scheduler := s.quotaWaitScheduler
	s.mu.RUnlock()
	return scheduler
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
	return target.Add(QuotaResumeBaseJitter + quotaResumeSpread(taskID)).Truncate(time.Second)
}

func quotaResumeSpread(taskID string) time.Duration {
	h := fnv.New32a()
	_, _ = h.Write([]byte(strings.TrimSpace(taskID)))
	return time.Duration(h.Sum32()%QuotaResumeSpreadSeconds) * time.Second
}

// FormatQuotaWaitReason formats a human-friendly Work Item wait_reason string
// for subscription quota exhaustion, bounded to PostgreSQL's 500-rune check.
func FormatQuotaWaitReason(runtime string, resetsAt time.Time) string {
	label := quotaRuntimeLabel(runtime)
	reason := fmt.Sprintf("%s subscription quota resets at %s", label, resetsAt.UTC().Format(time.RFC3339))
	return clampQuotaWaitReason(reason)
}

// FormatQuotaEscalatedWaitReason formats the Work Item wait_reason recorded
// when a Task exhausts its consecutive automatic quota-resume budget and
// escalates to manual intervention.
func FormatQuotaEscalatedWaitReason(runtime string, maxResumes int) string {
	if maxResumes <= 0 {
		maxResumes = MaxAutoQuotaResumes
	}
	normalized := strings.ToLower(strings.TrimSpace(runtime))
	var reason string
	if normalized != "" {
		reason = fmt.Sprintf(
			"Automatic quota resume limit (%d consecutive attempts) reached for %s; manual intervention required.",
			maxResumes,
			quotaRuntimeLabel(normalized),
		)
	} else {
		reason = fmt.Sprintf(
			"Automatic quota resume limit (%d consecutive attempts) reached; manual intervention required.",
			maxResumes,
		)
	}
	return clampQuotaWaitReason(reason)
}

func clampQuotaWaitReason(reason string) string {
	if utf8.RuneCountInString(reason) > maxQuotaWaitReasonRunes {
		return string([]rune(reason)[:maxQuotaWaitReasonRunes])
	}
	return reason
}

func formatQuotaEscalationReport(taskTitle, taskID string, maxResumes int, waitReason string, quiet bool) string {
	report := fmt.Sprintf(
		"Task %s (%s) paused after %d consecutive automatic quota resumes and now requires manual intervention: %s",
		taskTitle,
		taskID,
		maxResumes,
		waitReason,
	)
	if quiet {
		report += " " + quietTaskNote + "Remind the user without it, or say nothing."
	}
	return report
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
	case "dsh":
		return "DeepSeek Harness"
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

// QuotaResumeOutcome describes the result of evaluating a quota-waiting Task
// for automatic recovery.
type QuotaResumeOutcome string

const (
	// QuotaResumeOutcomeSkipped means the Task was no longer eligible (already
	// resumed, archived, moved to a newer revision, mismatched runtime, or closed).
	QuotaResumeOutcomeSkipped QuotaResumeOutcome = "skipped"
	// QuotaResumeOutcomeResumed means the Task was woken with a new Attempt.
	QuotaResumeOutcomeResumed QuotaResumeOutcome = "resumed"
	// QuotaResumeOutcomeEscalated means the Task reached MaxAutoQuotaResumes and
	// was escalated to manual intervention instead of starting another Attempt.
	QuotaResumeOutcomeEscalated QuotaResumeOutcome = "escalated"
)

// QuotaResumeOptions controls fencing, runtime filtering, provenance tagging,
// and dead-letter bounds for automatic quota recovery.
type QuotaResumeOptions struct {
	// ExpectedGeneration, when > 0, skips resuming if the Task moved generations.
	ExpectedGeneration int64
	// ExpectedExecutionRevision, when > 0, skips resuming if the Task already
	// advanced past this revision (for example, resumed and entered a newer wait).
	ExpectedExecutionRevision int64
	// RuntimeFilter, when non-empty, skips Tasks whose paused runtime is known
	// and differs from this runtime.
	RuntimeFilter string
	// Source tags structured fact metadata (scheduled, river_job, watchdog, account_ready).
	Source string
	// MaxAutoResumes caps consecutive automatic resumes before escalating to
	// manual intervention. Zero defaults to MaxAutoQuotaResumes; a negative value
	// disables the cap.
	MaxAutoResumes int
}

// QuotaResumeDecision reports the transactional decision taken on one Task.
type QuotaResumeDecision struct {
	Outcome           QuotaResumeOutcome
	TaskID            string
	TenantID          string
	Generation        int64
	ExecutionRevision int64
	AutoResumeCount   int
	Runtime           string
	WaitReason        string
}

// QuotaFactRecord is the minimal projection of task_execution_facts needed to
// inspect quota pause/resume streaks without requiring a database dependency.
type QuotaFactRecord struct {
	ExecutionStatus string
	ReasonCode      string
	Payload         []byte
	CreatedAt       time.Time
}

type quotaFactPayloadView struct {
	QuotaAutoResume bool   `json:"quota_auto_resume"`
	Runtime         string `json:"runtime"`
	ResumeAt        string `json:"resume_at"`
	QuotaResetsAt   string `json:"quota_resets_at"`
}

// CountConsecutiveAutoQuotaResumes counts how many consecutive automatic quota
// resumes occurred in facts (ordered by ascending execution_revision) since the
// last non-quota progress or human/Meta intervention.
func CountConsecutiveAutoQuotaResumes(facts []QuotaFactRecord) int {
	consecutive := 0
	pausedForQuota := false
	for _, fact := range facts {
		switch {
		case fact.ExecutionStatus == "idle" && fact.ReasonCode == QuotaStopReasonCode:
			pausedForQuota = true
		case fact.ExecutionStatus == "running" && isQuotaAutoResumeFact(fact, pausedForQuota):
			consecutive++
			pausedForQuota = false
		case fact.ExecutionStatus == "running":
			consecutive = 0
			pausedForQuota = false
		case fact.ExecutionStatus == "idle" && fact.ReasonCode == QuotaResumeLimitReasonCode:
			pausedForQuota = false
		default:
			consecutive = 0
			pausedForQuota = false
		}
	}
	return consecutive
}

func isQuotaAutoResumeFact(fact QuotaFactRecord, afterQuotaPause bool) bool {
	if len(fact.Payload) > 0 {
		var view quotaFactPayloadView
		if json.Unmarshal(fact.Payload, &view) == nil && view.QuotaAutoResume {
			return true
		}
	}
	// Legacy facts committed before structured quota_auto_resume tagging still
	// appear as a system wake immediately following a quota_rate_limited pause.
	return afterQuotaPause && fact.ReasonCode == TaskInputSystem
}

// LatestQuotaRuntime returns the normalized runtime recorded in the newest
// quota-pause fact payload, or empty string when unknown.
func LatestQuotaRuntime(facts []QuotaFactRecord) string {
	for i := len(facts) - 1; i >= 0; i-- {
		fact := facts[i]
		if fact.ReasonCode != QuotaStopReasonCode && fact.ReasonCode != QuotaResumeLimitReasonCode {
			continue
		}
		if rt := extractQuotaFactRuntime(fact.Payload); rt != "" {
			return rt
		}
	}
	return ""
}

func extractQuotaFactRuntime(raw []byte) string {
	if len(raw) == 0 {
		return ""
	}
	var view quotaFactPayloadView
	if json.Unmarshal(raw, &view) != nil {
		return ""
	}
	return strings.ToLower(strings.TrimSpace(view.Runtime))
}

func quotaRuntimeMatchesFilter(taskRuntime, filter string) bool {
	normFilter := strings.ToLower(strings.TrimSpace(filter))
	normTask := strings.ToLower(strings.TrimSpace(taskRuntime))
	if normFilter == "" || normTask == "" {
		return true
	}
	return normTask == normFilter
}

func storeFactsToQuotaFactRecords(rows []store.TaskExecutionFact) []QuotaFactRecord {
	out := make([]QuotaFactRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, QuotaFactRecord{
			ExecutionStatus: row.ExecutionStatus,
			ReasonCode:      textValue(row.ReasonCode),
			Payload:         row.Payload,
			CreatedAt:       row.CreatedAt.Time,
		})
	}
	return out
}

func countConsecutiveAutoQuotaResumesFromStoreFacts(rows []store.TaskExecutionFact) int {
	return CountConsecutiveAutoQuotaResumes(storeFactsToQuotaFactRecords(rows))
}

// ResumeQuotaWaitingTaskTx resumes a Task that is still in waiting state with
// wake_source="quota_reset" and task_execution_status="idle". It returns true
// if the Task was resumed and false if it was already resumed, canceled,
// closed, or escalated after reaching MaxAutoQuotaResumes.
func ResumeQuotaWaitingTaskTx(ctx context.Context, tx pgx.Tx, taskID, reason string) (bool, error) {
	decision, err := ResumeOrEscalateQuotaWaitingTaskTx(ctx, tx, taskID, reason, QuotaResumeOptions{
		Source:         QuotaResumeSourceScheduled,
		MaxAutoResumes: MaxAutoQuotaResumes,
	})
	if err != nil {
		return false, err
	}
	return decision.Outcome == QuotaResumeOutcomeResumed, nil
}

// ResumeOrEscalateQuotaWaitingTaskTx atomically locks taskID inside tx,
// re-verifies waiting/quota_reset/idle eligibility and optional revision
// fences, enforces the consecutive MaxAutoQuotaResumes dead-letter guard, and
// either starts a new Attempt or escalates the Task to manual intervention.
func ResumeOrEscalateQuotaWaitingTaskTx(
	ctx context.Context,
	tx pgx.Tx,
	taskID, reason string,
	opts QuotaResumeOptions,
) (QuotaResumeDecision, error) {
	trimmedTaskID := strings.TrimSpace(taskID)
	if tx == nil || trimmedTaskID == "" {
		return QuotaResumeDecision{}, ErrInvalid
	}
	queries := store.New(tx)
	snapshot, err := queries.LockTaskExecutionSnapshot(ctx, trimmedTaskID)
	if errors.Is(err, pgx.ErrNoRows) {
		return QuotaResumeDecision{Outcome: QuotaResumeOutcomeSkipped, TaskID: trimmedTaskID}, nil
	}
	if err != nil {
		return QuotaResumeDecision{}, err
	}
	if snapshot.ArchivedAt.Valid ||
		!snapshot.TaskExecutionGeneration.Valid ||
		!snapshot.TaskExecutionRevision.Valid ||
		snapshot.WorkItemState != "waiting" ||
		snapshot.WakeSource.String != QuotaWakeSource ||
		snapshot.TaskExecutionStatus.String != "idle" {
		return QuotaResumeDecision{
			Outcome:           QuotaResumeOutcomeSkipped,
			TaskID:            snapshot.TaskID,
			TenantID:          snapshot.TenantID,
			Generation:        intValue(snapshot.TaskExecutionGeneration),
			ExecutionRevision: intValue(snapshot.TaskExecutionRevision),
		}, nil
	}
	generation := snapshot.TaskExecutionGeneration.Int64
	revision := snapshot.TaskExecutionRevision.Int64
	if opts.ExpectedGeneration > 0 && generation != opts.ExpectedGeneration {
		return QuotaResumeDecision{
			Outcome:           QuotaResumeOutcomeSkipped,
			TaskID:            snapshot.TaskID,
			TenantID:          snapshot.TenantID,
			Generation:        generation,
			ExecutionRevision: revision,
		}, nil
	}
	if opts.ExpectedExecutionRevision > 0 && revision != opts.ExpectedExecutionRevision {
		return QuotaResumeDecision{
			Outcome:           QuotaResumeOutcomeSkipped,
			TaskID:            snapshot.TaskID,
			TenantID:          snapshot.TenantID,
			Generation:        generation,
			ExecutionRevision: revision,
		}, nil
	}

	// Do not wake a Task whose executing Agent was revoked while waiting.
	if snapshot.ResultAgentActorID != "" {
		if _, regErr := queries.GetActiveAgentRegistrationForAdmission(ctx, store.GetActiveAgentRegistrationForAdmissionParams{
			ActorID: snapshot.ResultAgentActorID, TenantID: snapshot.TenantID,
		}); errors.Is(regErr, pgx.ErrNoRows) {
			return QuotaResumeDecision{
				Outcome:           QuotaResumeOutcomeSkipped,
				TaskID:            snapshot.TaskID,
				TenantID:          snapshot.TenantID,
				Generation:        generation,
				ExecutionRevision: revision,
			}, nil
		} else if regErr != nil {
			return QuotaResumeDecision{}, regErr
		}
	}

	factRows, err := queries.ListTaskExecutionFacts(ctx, store.ListTaskExecutionFactsParams{
		TaskID:     snapshot.TaskID,
		Generation: generation,
	})
	if err != nil {
		return QuotaResumeDecision{}, err
	}
	factRecords := storeFactsToQuotaFactRecords(factRows)
	runtime := LatestQuotaRuntime(factRecords)
	if !quotaRuntimeMatchesFilter(runtime, opts.RuntimeFilter) {
		return QuotaResumeDecision{
			Outcome:           QuotaResumeOutcomeSkipped,
			TaskID:            snapshot.TaskID,
			TenantID:          snapshot.TenantID,
			Generation:        generation,
			ExecutionRevision: revision,
			Runtime:           runtime,
		}, nil
	}

	source := strings.TrimSpace(opts.Source)
	if source == "" {
		source = QuotaResumeSourceScheduled
	}
	maxResumes := opts.MaxAutoResumes
	if maxResumes == 0 {
		maxResumes = MaxAutoQuotaResumes
	}
	consecutive := CountConsecutiveAutoQuotaResumes(factRecords)
	if maxResumes > 0 && consecutive >= maxResumes {
		return escalateQuotaWaitingTaskTx(ctx, queries, snapshot, runtime, consecutive, maxResumes, source)
	}

	body := strings.TrimSpace(reason)
	if body == "" {
		body = "Subscription quota reset window reached; automatically resuming task."
	}
	if utf8.RuneCountInString(body) > MaxTaskInputRunes {
		body = string([]rune(body)[:MaxTaskInputRunes])
	}
	extraPayload := map[string]any{
		"quota_auto_resume":         true,
		"quota_auto_resume_attempt": consecutive + 1,
		"quota_auto_resume_source":  source,
	}
	if runtime != "" {
		extraPayload["runtime"] = runtime
	}
	res, err := appendDelegatedTaskInput(ctx, queries, snapshot, snapshot.TaskID, TaskInputSystem, body, false, extraPayload)
	if err != nil {
		return QuotaResumeDecision{}, err
	}
	return QuotaResumeDecision{
		Outcome:           QuotaResumeOutcomeResumed,
		TaskID:            snapshot.TaskID,
		TenantID:          snapshot.TenantID,
		Generation:        generation,
		ExecutionRevision: res.ExecutionRevision,
		AutoResumeCount:   consecutive + 1,
		Runtime:           runtime,
	}, nil
}

func escalateQuotaWaitingTaskTx(
	ctx context.Context,
	queries *store.Queries,
	snapshot store.LockTaskExecutionSnapshotRow,
	runtime string,
	consecutive, maxResumes int,
	source string,
) (QuotaResumeDecision, error) {
	generation := snapshot.TaskExecutionGeneration.Int64
	nextRevision := snapshot.TaskExecutionRevision.Int64 + 1
	waitReason := FormatQuotaEscalatedWaitReason(runtime, maxResumes)
	payload := map[string]any{
		"auto_resume_count":    consecutive,
		"max_auto_resumes":     maxResumes,
		"previous_wait_reason": snapshot.WaitReason.String,
		"wait_reason":          waitReason,
		"wake_source":          QuotaEscalatedWakeSource,
		"escalated_by":         source,
	}
	if runtime != "" {
		payload["runtime"] = runtime
	}
	if err := insertFact(ctx, queries, factInput{
		TaskID:                 snapshot.TaskID,
		TenantID:               snapshot.TenantID,
		Generation:             generation,
		Revision:               nextRevision,
		Kind:                   "TASK_EXECUTION_CHANGED",
		Status:                 "idle",
		ControlSettledRevision: intValue(snapshot.TaskControlSettledRevision),
		ReasonCode:             QuotaResumeLimitReasonCode,
		Payload:                payload,
	}); err != nil {
		return QuotaResumeDecision{}, err
	}
	if _, err := queries.AdvanceTaskExecutionStatus(ctx, store.AdvanceTaskExecutionStatusParams{
		WorkItemState:             "waiting",
		Resolution:                pgtype.Text{},
		NextStatus:                "idle",
		ReasonCode:                optionalText(QuotaResumeLimitReasonCode),
		WaitReason:                optionalText(waitReason),
		WakeSource:                optionalText(QuotaEscalatedWakeSource),
		TaskID:                    snapshot.TaskID,
		TenantID:                  snapshot.TenantID,
		Generation:                generation,
		ExpectedExecutionRevision: snapshot.TaskExecutionRevision.Int64,
		ExpectedControlRevision:   intValue(snapshot.TaskControlRevision),
		ExpectedStatus:            "idle",
	}); errors.Is(err, pgx.ErrNoRows) {
		return QuotaResumeDecision{}, ErrConflict
	} else if err != nil {
		return QuotaResumeDecision{}, err
	}
	if _, err := queries.FinishActiveQuotaResetRemindersForTask(ctx, store.FinishActiveQuotaResetRemindersForTaskParams{
		Detail:   "task escalated to manual quota intervention",
		TenantID: snapshot.TenantID,
		TaskID:   snapshot.TaskID,
	}); err != nil {
		return QuotaResumeDecision{}, err
	}
	report := formatQuotaEscalationReport(snapshot.Title, snapshot.TaskID, maxResumes, waitReason, snapshot.Quiet)
	if err := appendTaskReport(ctx, queries, snapshot, generation, report); err != nil {
		return QuotaResumeDecision{}, err
	}
	eventRoomID := strings.TrimSpace(snapshot.EventRoomID)
	if eventRoomID == "" {
		eventRoomID = strings.TrimSpace(snapshot.OriginRoomID)
	}
	if eventRoomID != "" {
		if err := appendExecutionEventsForRooms(ctx, queries, snapshot.TenantID, []string{eventRoomID}, snapshot.TaskID,
			snapshot.ResultAgentActorID, snapshot.Version, nextRevision, "idle", true); err != nil {
			return QuotaResumeDecision{}, err
		}
	} else if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
		TenantID: snapshot.TenantID,
		Resource: realtime.InvalidateWorkItems,
		ID:       snapshot.TenantID,
	}); err != nil {
		return QuotaResumeDecision{}, err
	}
	return QuotaResumeDecision{
		Outcome:           QuotaResumeOutcomeEscalated,
		TaskID:            snapshot.TaskID,
		TenantID:          snapshot.TenantID,
		Generation:        generation,
		ExecutionRevision: nextRevision,
		AutoResumeCount:   consecutive,
		Runtime:           runtime,
		WaitReason:        waitReason,
	}, nil
}

func enqueueQuotaResumeJobTx(ctx context.Context, tx pgx.Tx, args QuotaResumeArgs, resumeAt time.Time) error {
	var opts river.InsertOpts
	if resumeAt.After(time.Now()) {
		opts.ScheduledAt = resumeAt.UTC()
	}
	return jobs.InsertTx(ctx, tx, args, &opts)
}
