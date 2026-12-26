package reminder

import (
	"context"
	"errors"
	"regexp"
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

var instructionConclusionTokenPattern = regexp.MustCompile(`\[conclusion=([a-z0-9_]+)\]`)

// OnceWaitEvent describes an incoming external event that may satisfy one or
// more active once_wait Routines before their deadlines arrive.
type OnceWaitEvent struct {
	TenantID     string
	OwnerActorID string
	Source       string
	Key          string
	EventKind    string
	// EventKinds optionally carries additional canonical event kinds produced by
	// a single upstream delivery (for example both "pr_opened" and "opened", or
	// "workflow_finished" and "workflow_finished:failure").
	EventKinds []string
	// Conclusion carries the structured workflow_run conclusion when Source is
	// "github" and the event is workflow_finished (e.g. "failure", "success",
	// "cancelled", "timed_out").
	Conclusion        string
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

// EscapeBracketTokens replaces ASCII '[' and ']' in untrusted external text
// with fullwidth '［' and '］' so untrusted GitHub workflow fields (run name,
// commit title, branch, path) can never spoof reserved tokens like
// "[conclusion=failure]".
func EscapeBracketTokens(raw string) string {
	return strings.NewReplacer("[", "［", "]", "］").Replace(raw)
}

// NormalizeWorkflowConclusion normalizes a GitHub workflow_run conclusion token.
func NormalizeWorkflowConclusion(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "success", "failure", "cancelled", "timed_out", "neutral", "skipped", "action_required", "startup_failure", "stale":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return ""
	}
}

func onceWaitEventKinds(event OnceWaitEvent) []string {
	seen := make(map[string]struct{}, len(event.EventKinds)+2)
	out := make([]string, 0, len(event.EventKinds)+2)
	add := func(kind string) {
		normalized := strings.ToLower(strings.TrimSpace(kind))
		if normalized == "" {
			return
		}
		if _, ok := seen[normalized]; ok {
			return
		}
		seen[normalized] = struct{}{}
		out = append(out, normalized)
	}
	add(event.EventKind)
	for _, kind := range event.EventKinds {
		add(kind)
	}
	if conclusion := NormalizeWorkflowConclusion(event.Conclusion); conclusion != "" {
		if _, hasWF := seen["workflow_finished"]; hasWF {
			add("workflow_finished:" + conclusion)
		}
	}
	return out
}

func extractAllowedWorkflowConclusions(allowed []string) map[string]struct{} {
	var conclusions map[string]struct{}
	for _, entry := range allowed {
		norm := strings.ToLower(strings.TrimSpace(entry))
		if !strings.HasPrefix(norm, "workflow_finished:") {
			continue
		}
		if c := NormalizeWorkflowConclusion(strings.TrimPrefix(norm, "workflow_finished:")); c != "" {
			if conclusions == nil {
				conclusions = make(map[string]struct{}, 2)
			}
			conclusions[c] = struct{}{}
		}
	}
	return conclusions
}

func matchesOnceWaitCandidate(allowed []string, instruction string, event OnceWaitEvent) bool {
	kinds := onceWaitEventKinds(event)
	requiredConclusions := extractAllowedWorkflowConclusions(allowed)
	if len(allowed) > 0 {
		matchedKind := false
		for _, kind := range kinds {
			if matchesWaitEventKind(allowed, kind) {
				matchedKind = true
				break
			}
		}
		if !matchedKind {
			return false
		}
	}
	// If allowed contains any explicit workflow_finished:<conclusion> filter,
	// enforce it as a strict AND predicate on workflow_finished events even if
	// a legacy row also contains bare "workflow_finished".
	if len(requiredConclusions) > 0 && matchesWaitEventKind(kinds, "workflow_finished") {
		if _, ok := requiredConclusions[NormalizeWorkflowConclusion(event.Conclusion)]; !ok {
			return false
		}
	}
	// If the trusted Routine instruction explicitly declares a reserved
	// [conclusion=<value>] filter for a workflow_finished wait, require the
	// structured event.Conclusion to match (never inspect untrusted summary text).
	if required := extractTrustedInstructionConclusion(instruction); required != "" {
		if matchesWaitEventKind(kinds, "workflow_finished") || matchesWaitEventKind(allowed, "workflow_finished") || len(requiredConclusions) > 0 {
			if NormalizeWorkflowConclusion(event.Conclusion) != required {
				return false
			}
		}
	}
	return true
}

func extractTrustedInstructionConclusion(instruction string) string {
	m := instructionConclusionTokenPattern.FindStringSubmatch(strings.ToLower(instruction))
	if len(m) != 2 {
		return ""
	}
	return NormalizeWorkflowConclusion(m[1])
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
				if isEventAuthorityRevoked(err) {
					return out, err
				}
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
		if !matchesOnceWaitCandidate(candidate.WaitEventKinds, candidate.Instruction, event) {
			continue
		}
		triggered, ok, err := s.fireOnceWaitByEvent(ctx, candidate.ID, event)
		if err != nil {
			if isEventAuthorityRevoked(err) {
				return out, err
			}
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
	requiredConclusions := extractAllowedWorkflowConclusions(allowed)
	if len(requiredConclusions) > 0 && normalized == "workflow_finished" {
		// Explicit workflow_finished:<conclusion> filters strictly narrow
		// workflow_finished so bare "workflow_finished" cannot match via OR.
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
		!matchesEventOwner(record.EventOwnerActorID, event.OwnerActorID) ||
		!matchesOnceWaitCandidate(record.WaitEventKinds, record.Instruction, event) {
		return OnceWaitTriggerResult{}, false, nil
	}
	if err := checkOptionalWebhookEndpointLocked(ctx, queries, event.TenantID, event.OwnerActorID, event.WebhookEndpointID); err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	status, err := templateAgentStatus(ctx, queries, record)
	if err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	now := s.currentTime()
	displaySubject := sanitizeRunSubject(key, event.WebhookEndpointID)
	if displaySubject == "" {
		displaySubject = "[redacted]"
	}
	safeEventKind := redactRunTextSecrets(eventKind, event.WebhookEndpointID)
	fireStatus := "event_triggered"
	fireDetail := formatFireDetail("matched " + source + " " + displaySubject + func() string {
		if safeEventKind != "" {
			return " (" + safeEventKind + ")"
		}
		return ""
	}())
	if status != "active" {
		fireStatus = "skipped_inactive"
		fireDetail = ""
	}
	finished, err := queries.FinishMatchingOnceWaitReminder(ctx, store.FinishMatchingOnceWaitReminderParams{
		LastFireStatus:  fireStatus,
		LastFireAt:      requiredTimestamptz(now),
		LastFireDetail:  fireDetail,
		ID:              record.ID,
		TenantID:        event.TenantID,
		WaitEventSource: source,
		WaitEventKey:    key,
		OwnerActorID:    event.OwnerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return OnceWaitTriggerResult{}, false, nil
	}
	if err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	triggerKind := RunTriggerOnceWait
	if source == "webhook" {
		triggerKind = RunTriggerWebhook
	}
	payloadSummary := projectOnceWaitTriggerPayloadSummary(event)
	if status != "active" {
		if _, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
			Record:                finished,
			TriggerKind:           triggerKind,
			Status:                RunStatusSkippedInactive,
			StartedAt:             now,
			FinishedAt:            &now,
			Summary:               "bound agent is inactive",
			TriggerPayloadSummary: payloadSummary,
			WebhookEndpointID:     event.WebhookEndpointID,
		}); err != nil {
			return OnceWaitTriggerResult{}, false, err
		}
		if err := tx.Commit(ctx); err != nil {
			return OnceWaitTriggerResult{}, false, err
		}
		return OnceWaitTriggerResult{}, false, nil
	}
	runRecord, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
		Record:                finished,
		TriggerKind:           triggerKind,
		Status:                RunStatusRunning,
		StartedAt:             now,
		Summary:               fireDetail,
		TriggerPayloadSummary: payloadSummary,
		WebhookEndpointID:     event.WebhookEndpointID,
	})
	if err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	extra := formatOnceWaitEventContext(event, now)
	delivery, err := deliverReminderDetailed(ctx, tx, queries, finished, true, extra, true, deliveryAuthority{
		WebhookEndpointID: event.WebhookEndpointID,
	}, runRecord.ID)
	if err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	runSummary := fireDetail
	if delivery.FallbackNote != "" {
		runSummary = formatFireDetail(runSummary + "; " + delivery.FallbackNote)
	}
	finalRunStatus, err := finalizeRoutineRunDeliveryTx(ctx, queries, runRecord, delivery, now, runSummary)
	if err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return OnceWaitTriggerResult{}, false, err
	}
	if finalRunStatus != RunStatusRunning {
		s.notifyRoutineRunSettled(ctx, finished.TenantID, finished.ID, finalRunStatus)
	}
	return OnceWaitTriggerResult{
		RoutineID: finished.ID,
		RoomID:    finished.RoomID,
		MessageID: delivery.MessageID,
		RoomSeq:   delivery.RoomSeq,
	}, true, nil
}

func sanitizeOnceWaitHeaderField(raw string) string {
	cleaned := strings.NewReplacer("\x00", "", "\r", " ", "\n", " ", "\t", " ").Replace(raw)
	return fence.NeutralizeTags(strings.TrimSpace(cleaned))
}

func formatOnceWaitEventContext(event OnceWaitEvent, receivedAt time.Time) string {
	displaySubject := sanitizeRunSubject(event.Key, event.WebhookEndpointID)
	if displaySubject == "" && strings.TrimSpace(event.Key) != "" {
		displaySubject = "[redacted]"
	}
	lines := []string{
		"[Once-wait event matched]",
		"Source: " + sanitizeOnceWaitHeaderField(event.Source),
		"Subject: " + displaySubject,
	}
	if kind := sanitizeOnceWaitHeaderField(redactRunTextSecrets(event.EventKind, event.WebhookEndpointID)); kind != "" {
		lines = append(lines, "Event: "+kind)
	}
	if conclusion := NormalizeWorkflowConclusion(event.Conclusion); conclusion != "" {
		lines = append(lines, "Conclusion: [conclusion="+conclusion+"]")
	}
	body := redactRunTextSecrets(fence.NeutralizeTags(strings.TrimSpace(event.Summary)), event.WebhookEndpointID)
	if NormalizeWorkflowConclusion(event.Conclusion) != "" || matchesWaitEventKind(onceWaitEventKinds(event), "workflow_finished") {
		body = EscapeBracketTokens(body)
	}
	lines = append(lines,
		"Received: "+receivedAt.UTC().Format(time.RFC3339),
		"<event>",
		body,
		"</event>",
		Prompt(EventData, nil),
	)
	return strings.Join(lines, "\n") + "\n"
}

func formatFireDetail(detail string) string {
	trimmed := strings.TrimSpace(redactRunTextSecrets(detail))
	if utf8.RuneCountInString(trimmed) <= 500 {
		return trimmed
	}
	return string([]rune(trimmed)[:500])
}
