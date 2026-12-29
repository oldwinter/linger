package agentruntimestate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// ErrPresentationActivityLifecycle means an offered activity cannot follow its stored lifecycle.
var ErrPresentationActivityLifecycle = fmt.Errorf("presentation activity lifecycle: %w", ErrConflict)

// ErrPresentationLogStopped means a new event was offered after the Run stopped.
var ErrPresentationLogStopped = fmt.Errorf("presentation status log stopped: %w", ErrConflict)

var (
	roomInboxPattern     = regexp.MustCompile(`^room:([A-Za-z0-9][A-Za-z0-9_-]{0,63})$`)
	threadInboxPattern   = regexp.MustCompile(`^thread:([A-Za-z0-9][A-Za-z0-9_-]{0,63})$`)
	taskInboxPattern     = regexp.MustCompile(`^task:([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$`)
	taskMetaInboxPattern = regexp.MustCompile(`^taskmeta:([A-Za-z0-9][A-Za-z0-9._:-]{0,127})$`)
	metaInboxPattern     = regexp.MustCompile(`^meta:`)
	activityIDPattern    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)
	commandIDPattern     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{7,255}$`)
)

// OpenRuntimeStatus makes the Room its sources resolve to show a queued or
// running Run's status under the active Agent Service epoch.
func (s *Service) OpenRuntimeStatus(ctx context.Context, input OpenStatusInput) (OpenStatusResult, error) {
	if strings.TrimSpace(input.LocalRunID) == "" || len(input.InitialSourceIDs) > 1024 {
		return OpenStatusResult{}, ErrInvalid
	}
	if hasDuplicateOrBlank(input.InitialSourceIDs) {
		return OpenStatusResult{}, ErrInvalid
	}
	return executeEpochTx(ctx, s, input.Epoch, func(ctx context.Context, _ pgx.Tx, queries *store.Queries) (OpenStatusResult, error) {
		inputs, err := queries.ListAgentLocalRunInputs(ctx, input.LocalRunID)
		if err != nil {
			return OpenStatusResult{}, err
		}
		provenance, err := runtimeStatusProvenance(inputs)
		if err != nil {
			return OpenStatusResult{}, ErrConflict
		}
		// Reject clearly mismatched source sets before locking, while deferring
		// the attempt_count > 1 rolling-deploy check until GetAgentLocalRun
		// runs after lockInboxContext (preserving lock order).
		if !openRuntimeStatusInitialSourcesCandidate(input.InitialSourceIDs, inputs, provenance) {
			return OpenStatusResult{}, ErrConflict
		}
		contextRow, authority, err := lockInboxContext(ctx, queries, input.ContextKey, provenance.SourceInboxIDs, false)
		if err != nil {
			return OpenStatusResult{}, err
		}
		run, err := queries.GetAgentLocalRun(ctx, store.GetAgentLocalRunParams{
			ContextKey: input.ContextKey, RunID: input.LocalRunID,
		})
		if isNoRows(err) {
			return OpenStatusResult{}, ErrNotFound
		}
		if err != nil {
			return OpenStatusResult{}, err
		}
		if !openRuntimeStatusInitialSourcesMatch(input.InitialSourceIDs, inputs, provenance, run.AttemptCount) {
			return OpenStatusResult{}, ErrConflict
		}
		if run.Status == "running" {
			if run.Epoch.String != input.Epoch {
				return OpenStatusResult{}, ErrConflict
			}
		} else if run.Status != "queued" || run.Epoch.Valid {
			return OpenStatusResult{}, ErrConflict
		}
		visibility, err := resolveInputsVisibility(ctx, queries, contextRow, runInputIDsFromLocalRows(inputs))
		if err != nil {
			return OpenStatusResult{}, err
		}
		log, err := openRunStatus(ctx, queries, contextRow, input.LocalRunID, authority.memberRooms, provenance.SourceInboxIDs, visibility)
		if err != nil || log == nil {
			return OpenStatusResult{}, err
		}
		if err := log.publish(ctx, queries); err != nil {
			return OpenStatusResult{}, err
		}
		return OpenStatusResult{Opened: true, RoomID: log.run.StatusRoomID}, nil
	})
}

// openRunStatus resolves the Room that shows a Run's status from its initial
// sources and records it on the Run. Nil means no Room may show it.
func openRunStatus(
	ctx context.Context,
	queries *store.Queries,
	contextRow contextRecord,
	runID string,
	memberRooms map[string]bool,
	sourceInboxIDs []string,
	visibility runVisibilitySpec,
) (*runStatusLog, error) {
	roomID, memberRoomID, publishable, err := resolveRuntimeStatusRoom(ctx, queries, contextRow, sourceInboxIDs)
	if err != nil || !publishable {
		return nil, err
	}
	// Reception can be authorized without Work Room membership. A member added
	// after the prelock is not a reason to acquire a new row lock while holding
	// Context authority: leave takes those same locks in the opposite order.
	if !memberRooms[memberRoomID] {
		return nil, nil
	}
	if contextRow.RoomID.Valid && contextRow.RoomID.String != memberRoomID {
		return nil, ErrFenced
	}
	authority, err := queries.GetRoomAgentMessageAuthority(ctx, store.GetRoomAgentMessageAuthorityParams{
		RoomID: roomID, AgentManagementID: contextRow.AgentManagementID,
	})
	if isNoRows(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if authority.TenantID != contextRow.TenantID || authority.AgentID != contextRow.AgentActorID {
		return nil, ErrConflict
	}
	return showRunStatus(ctx, queries, runID, roomID, visibility)
}

func projectQueuedRun(ctx context.Context, queries *store.Queries, contextKey, runID string, memberRooms map[string]bool) error {
	contextRow, err := queries.GetAgentExecutionContext(ctx, contextKey)
	if err != nil {
		return err
	}
	inputs, err := queries.ListAgentLocalRunInputs(ctx, runID)
	if err != nil {
		return err
	}
	provenance, err := runtimeStatusProvenance(inputs)
	if err != nil {
		return err
	}
	visibility, err := resolveInputsVisibility(ctx, queries, contextRow, runInputIDsFromLocalRows(inputs))
	if err != nil {
		return err
	}
	log, err := openRunStatus(ctx, queries, contextRow, runID, memberRooms, provenance.SourceInboxIDs, visibility)
	if errors.Is(err, ErrFenced) || errors.Is(err, ErrConflict) || errors.Is(err, ErrInvalid) {
		// The queued status is a best-effort public indicator. A Run whose
		// sources do not resolve to a publishable Room for this Context (for
		// example a coordinator accepting Task input from another work Room)
		// still enqueues; it simply has no queued status to show.
		return nil
	}
	if err != nil || log == nil || log.stopped() {
		return err
	}
	if log.last == 0 {
		if _, err := log.append(ctx, queries, store.InsertAgentRuntimePresentationEventParams{
			CommandID: "queued-status:" + runID, EventType: "status.changed",
			Payload: json.RawMessage(`{"type":"status.changed","status":"queued"}`),
		}); err != nil {
			return err
		}
	}
	return log.publish(ctx, queries)
}

// OfferRuntimePresentationEvents appends one ordered batch of a running Run's
// events and announces the new sequence. The event log is the command
// receipt: an event whose command already has an event returns that event's
// ordinal, or conflicts when the stored event differs.
func (s *Service) OfferRuntimePresentationEvents(ctx context.Context, input OfferPresentationEventsInput) (OfferPresentationEventResult, error) {
	if strings.TrimSpace(input.LocalRunID) == "" || len(input.Events) == 0 || len(input.Events) > 100 {
		return OfferPresentationEventResult{}, ErrInvalid
	}
	events := make([]normalizedPresentationEvent, 0, len(input.Events))
	for _, offered := range input.Events {
		event, err := normalizeOfferedPresentationEvent(offered.Event)
		if err != nil || !commandIDPattern.MatchString(offered.CommandID) {
			return OfferPresentationEventResult{}, ErrInvalid
		}
		events = append(events, event)
	}
	if s == nil || s.pool == nil {
		return OfferPresentationEventResult{}, ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return OfferPresentationEventResult{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	if containsStatusChangedEvent(events) {
		if err := queries.LockAgentLocalRunForVisibility(ctx, input.LocalRunID); err != nil {
			return OfferPresentationEventResult{}, err
		}
	}
	log, err := openRunStatusLog(ctx, queries, input.LocalRunID)
	if err != nil {
		return OfferPresentationEventResult{}, err
	}
	if log == nil {
		return OfferPresentationEventResult{}, ErrNotFound
	}
	var last int64
	appended := false
	notifyTaskOrigins := false
	for index, event := range events {
		commandID := input.Events[index].CommandID
		if log.taskRun() {
			event, err = taskPublicPresentationEvent(event)
			if err != nil {
				return OfferPresentationEventResult{}, err
			}
		}
		accepted, err := queries.GetAgentRuntimePresentationEventByCommand(ctx, commandID)
		if err == nil {
			if accepted.LocalRunID != input.LocalRunID || accepted.EventType != event.EventType || !sameJSON(accepted.Payload, event.Payload) {
				return OfferPresentationEventResult{}, ErrIdempotencyConflict
			}
			last = accepted.EventOrdinal
			continue
		}
		if !isNoRows(err) {
			return OfferPresentationEventResult{}, err
		}
		if log.stopped() {
			return OfferPresentationEventResult{}, ErrPresentationLogStopped
		}
		if err := validatePresentationActivityLifecycle(ctx, queries, input.LocalRunID, event); err != nil {
			return OfferPresentationEventResult{}, err
		}
		inserted, err := log.append(ctx, queries, store.InsertAgentRuntimePresentationEventParams{
			CommandID: commandID, EventType: event.EventType, Payload: event.Payload,
			Outcome: optionalText(event.Outcome), ActivityID: optionalText(event.ActivityID),
		})
		if err != nil {
			return OfferPresentationEventResult{}, err
		}
		if event.EventType == "status.changed" {
			if err := applyOfferedStatusVisibility(ctx, queries, input.LocalRunID, event.Payload); err != nil {
				return OfferPresentationEventResult{}, err
			}
		}
		if event.EventType == "status.changed" || event.EventType == "activity.started" || event.EventType == "activity.finished" || event.EventType == "plan.updated" {
			notifyTaskOrigins = true
		}
		last, appended = inserted.EventOrdinal, true
	}
	if appended {
		if err := log.publishWithTaskOrigins(ctx, queries, notifyTaskOrigins); err != nil {
			return OfferPresentationEventResult{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return OfferPresentationEventResult{}, err
	}
	return OfferPresentationEventResult{Accepted: true, EventOrdinal: last}, nil
}

type statusProvenance struct {
	SourceInboxIDs []string
}

func runtimeStatusProvenance(rows []store.ListAgentLocalRunInputsRow) (statusProvenance, error) {
	return runtimeStatusProvenanceRows(rows, false)
}

func runtimeStatusProvenanceRows(rows []store.ListAgentLocalRunInputsRow, includeAppliedSteers bool) (statusProvenance, error) {
	result := statusProvenance{}
	sources := map[string]struct{}{}
	for _, row := range rows {
		if row.RunRelation != "initial" &&
			!(includeAppliedSteers && row.RunRelation == "steer" && row.SteerOutcome.Valid && row.SteerOutcome.String == "applied") {
			continue
		}
		var payload struct {
			SourceInboxIDs []string `json:"sourceInboxIds"`
		}
		if json.Unmarshal(row.Payload, &payload) != nil {
			return statusProvenance{}, ErrConflict
		}
		for _, inboxID := range payload.SourceInboxIDs {
			if strings.TrimSpace(inboxID) == "" {
				return statusProvenance{}, ErrConflict
			}
			if _, exists := sources[inboxID]; !exists {
				sources[inboxID] = struct{}{}
				result.SourceInboxIDs = append(result.SourceInboxIDs, inboxID)
			}
		}
	}
	return result, nil
}

func openRuntimeStatusInitialSourcesCandidate(
	requested []string,
	rows []store.ListAgentLocalRunInputsRow,
	initialProvenance statusProvenance,
) bool {
	if requested == nil || sameStringSet(requested, initialProvenance.SourceInboxIDs) {
		return true
	}
	claimedProvenance, err := runtimeStatusProvenanceRows(rows, true)
	if err != nil {
		return false
	}
	return sameStringSet(requested, claimedProvenance.SourceInboxIDs)
}

func openRuntimeStatusInitialSourcesMatch(
	requested []string,
	rows []store.ListAgentLocalRunInputsRow,
	initialProvenance statusProvenance,
	attemptCount int32,
) bool {
	if requested == nil || sameStringSet(requested, initialProvenance.SourceInboxIDs) {
		return true
	}
	if attemptCount <= 1 {
		return false
	}
	// TeamHub-first rolling deploy compatibility: older Agent Services send
	// sourceInboxIds from every claimed input, which on retried fresh-session
	// claims includes confirmed applied steers. Accept that set on retries while
	// still resolving and locking status against initial provenance only.
	return openRuntimeStatusInitialSourcesCandidate(requested, rows, initialProvenance)
}

// resolveRuntimeStatusRoom returns the Room that shows a Run's status and the
// Room whose membership authorizes it. Sources from one Thread show in that
// Thread under its parent's membership; sources from a Room and its Threads,
// or from several of its Threads, show in the Room. Sources from different
// Rooms do not publish.
func resolveRuntimeStatusRoom(
	ctx context.Context,
	queries *store.Queries,
	contextRow contextRecord,
	sourceInboxIDs []string,
) (string, string, bool, error) {
	if len(sourceInboxIDs) == 0 {
		if contextRow.ContextKind == "meta" && contextRow.RoomID.Valid {
			return contextRow.RoomID.String, contextRow.RoomID.String, true, nil
		}
		return "", "", false, nil
	}
	if contextRow.ContextKind == "alter_ego" && len(sourceInboxIDs) == 1 && metaInboxPattern.MatchString(sourceInboxIDs[0]) {
		roomID, publishable, err := resolveTaskRuntimeStatusRoom(ctx, queries, contextRow, sourceInboxIDs)
		return roomID, roomID, publishable, err
	}
	roomID, memberRoomID := "", ""
	for _, inboxID := range sourceInboxIDs {
		var shown, member string
		if matches := roomInboxPattern.FindStringSubmatch(inboxID); matches != nil {
			shown, member = matches[1], matches[1]
		} else if matches := threadInboxPattern.FindStringSubmatch(inboxID); matches != nil {
			value, err := queries.GetAgentRuntimeThreadInboxParentRoom(ctx, store.GetAgentRuntimeThreadInboxParentRoomParams{
				ThreadID: matches[1], TenantID: contextRow.TenantID, AgentActorID: contextRow.AgentActorID,
			})
			if isNoRows(err) {
				return "", "", false, nil
			}
			if err != nil {
				return "", "", false, err
			}
			shown, member = matches[1], value
		} else if matches := taskInboxPattern.FindStringSubmatch(inboxID); matches != nil {
			value, err := queries.GetAgentRuntimeTaskInboxRoom(ctx, store.GetAgentRuntimeTaskInboxRoomParams{
				TaskID: matches[1], TenantID: contextRow.TenantID, AgentActorID: contextRow.AgentActorID,
			})
			if isNoRows(err) {
				return "", "", false, nil
			}
			if err != nil {
				return "", "", false, err
			}
			shown, member = value, value
		} else if metaInboxPattern.MatchString(inboxID) {
			return "", "", false, nil
		} else if taskMetaInboxPattern.MatchString(inboxID) {
			if contextRow.ContextKind != "meta" || !contextRow.RoomID.Valid {
				return "", "", false, nil
			}
			room, err := queries.ResolveAgentRuntimeMetaStatusRoom(ctx, store.ResolveAgentRuntimeMetaStatusRoomParams{
				ContextKey: contextRow.ContextKey, InboxID: inboxID,
			})
			if err != nil {
				return "", "", false, err
			}
			if room == "" {
				return "", "", false, nil
			}
			shown, member = room, contextRow.RoomID.String
		} else {
			return "", "", false, ErrInvalid
		}
		switch {
		case memberRoomID == "":
			roomID, memberRoomID = shown, member
		case memberRoomID != member:
			return "", "", false, nil
		case roomID != shown:
			roomID = memberRoomID
		}
	}
	return roomID, memberRoomID, true, nil
}

type runVisibilitySpec struct {
	Kind  string
	Title string
}

func runInputIDsFromLocalRows(rows []store.ListAgentLocalRunInputsRow) []string {
	inputIDs := make([]string, 0, len(rows))
	for _, row := range rows {
		inputIDs = append(inputIDs, row.InputID)
	}
	return inputIDs
}

func resolveInputsVisibility(
	ctx context.Context,
	queries *store.Queries,
	contextRow contextRecord,
	inputIDs []string,
) (runVisibilitySpec, error) {
	if contextRow.ContextKind != "meta" {
		return runVisibilitySpec{}, nil
	}
	if len(inputIDs) == 0 {
		return runVisibilitySpec{Kind: "starting"}, nil
	}
	resolved, err := queries.ResolveAgentRuntimeInputsVisibility(ctx, store.ResolveAgentRuntimeInputsVisibilityParams{
		ContextKey: contextRow.ContextKey, InputIds: inputIDs,
	})
	if err != nil {
		return runVisibilitySpec{}, err
	}
	return runVisibilitySpec{Kind: resolved.VisibilityKind, Title: resolved.VisibilityTitle}, nil
}

func containsStatusChangedEvent(events []normalizedPresentationEvent) bool {
	for _, event := range events {
		if event.EventType == "status.changed" {
			return true
		}
	}
	return false
}

func applyOfferedStatusVisibility(ctx context.Context, queries *store.Queries, runID string, raw json.RawMessage) error {
	var event workingStatusEvent
	_ = json.Unmarshal(raw, &event)
	if event.Type != "status.changed" {
		return nil
	}
	switch event.Status {
	case "queued":
		if event.QueueAhead == nil {
			return nil
		}
		_, err := queries.SetAgentRunQueueAhead(ctx, store.SetAgentRunQueueAheadParams{
			RunID:      runID,
			QueueAhead: pgtype.Int4{Int32: *event.QueueAhead, Valid: true},
		})
		return err
	case "working", "thinking":
		_, err := queries.PromoteStartingRunToForeground(ctx, runID)
		return err
	default:
		return nil
	}
}

type normalizedPresentationEvent struct {
	EventType  string
	Payload    json.RawMessage
	Outcome    string
	ActivityID string
}

type workingStatusEvent struct {
	Type         string        `json:"type"`
	Status       string        `json:"status"`
	Stage        *string       `json:"stage,omitempty"`
	QueueAhead   *int32        `json:"queue_ahead,omitempty"`
	Title        *string       `json:"title,omitempty"`
	GoalState    *GoalState    `json:"goal_state,omitempty"`
	McpDiagnosis *McpDiagnosis `json:"mcp_diagnosis,omitempty"`
}

type stoppedStatusEvent struct {
	UnconfirmedInputIDs []string              `json:"unconfirmed_input_ids,omitempty"`
	Type                string                `json:"type"`
	Status              string                `json:"status"`
	Outcome             string                `json:"outcome"`
	Failure             *PublicRuntimeFailure `json:"failure,omitempty"`
	GoalState           *GoalState            `json:"goal_state,omitempty"`
}

type planUpdatedEvent struct {
	Type        string     `json:"type"`
	Explanation *string    `json:"explanation,omitempty"`
	Steps       []planStep `json:"steps"`
}

type planStep struct {
	Content string `json:"content"`
	Status  string `json:"status"`
}

type activityProgress struct {
	Done    *int64 `json:"done,omitempty"`
	Total   *int64 `json:"total,omitempty"`
	Cached  *int64 `json:"cached,omitempty"`
	Percent *int   `json:"percent,omitempty"`
}

type activityStartedEvent struct {
	Type             string                 `json:"type"`
	ActivityID       string                 `json:"activity_id"`
	Kind             string                 `json:"kind"`
	Title            string                 `json:"title"`
	Content          []activityContentBlock `json:"content,omitempty"`
	Progress         *activityProgress      `json:"progress,omitempty"`
	ToolActivityKind *string                `json:"tool_activity_kind,omitempty"`
}

type activityUpdatedEvent struct {
	Type       string            `json:"type"`
	ActivityID string            `json:"activity_id"`
	Detail     string            `json:"detail"`
	Progress   *activityProgress `json:"progress,omitempty"`
}

type activityFinishedEvent struct {
	Type       string                 `json:"type"`
	ActivityID string                 `json:"activity_id"`
	Outcome    string                 `json:"outcome"`
	Content    []activityContentBlock `json:"content,omitempty"`
}

type activityContentBlock struct {
	Format  string  `json:"format"`
	Label   *string `json:"label,omitempty"`
	Content string  `json:"content"`
}

type usageUpdatedTokenCounts struct {
	Input      int64  `json:"input"`
	CacheRead  int64  `json:"cache_read"`
	CacheWrite int64  `json:"cache_write"`
	Output     int64  `json:"output"`
	Reasoning  *int64 `json:"reasoning,omitempty"`
}

type usageUpdatedStep struct {
	Sequence             int32                   `json:"sequence"`
	Model                *string                 `json:"model,omitempty"`
	Granularity          string                  `json:"granularity"`
	StartedAtUnixMs      int64                   `json:"started_at_unix_ms"`
	FirstItemAtUnixMs    *int64                  `json:"first_item_at_unix_ms,omitempty"`
	RespondedAtUnixMs    int64                   `json:"responded_at_unix_ms"`
	Usage                usageUpdatedTokenCounts `json:"usage"`
	KVHitRatio           *float64                `json:"kv_hit_ratio,omitempty"`
	CumulativeKVHitRatio *float64                `json:"cumulative_kv_hit_ratio,omitempty"`
	KVDegradedReason     *string                 `json:"kv_degraded_reason,omitempty"`
	Engine               *string                 `json:"engine,omitempty"`
	PromptMs             *int64                  `json:"prompt_ms,omitempty"`
	DecodeMs             *int64                  `json:"decode_ms,omitempty"`
	TokensPerSecond      *float64                `json:"tokens_per_second,omitempty"`
	TruncatedReason      *string                 `json:"truncated_reason,omitempty"`
}

type usageUpdatedEvent struct {
	Type                      string                     `json:"type"`
	Model                     *string                    `json:"model,omitempty"`
	Granularity               *string                    `json:"granularity,omitempty"`
	StartedAtUnixMs           *int64                     `json:"started_at_unix_ms,omitempty"`
	FirstItemAtUnixMs         *int64                     `json:"first_item_at_unix_ms,omitempty"`
	RespondedAtUnixMs         *int64                     `json:"responded_at_unix_ms,omitempty"`
	LastUsage                 usageUpdatedTokenCounts    `json:"last_usage"`
	LastUsageSource           *string                    `json:"last_usage_source,omitempty"`
	CumulativeUsage           usageUpdatedTokenCounts    `json:"cumulative_usage"`
	CumulativeUsageSource     *string                    `json:"cumulative_usage_source,omitempty"`
	RequestCount              int32                      `json:"request_count"`
	ToolCount                 int32                      `json:"tool_count"`
	ToolErrorCount            int32                      `json:"tool_error_count"`
	ToolTotalMs               int64                      `json:"tool_total_ms"`
	KVHitRatio                *float64                   `json:"kv_hit_ratio,omitempty"`
	CumulativeKVHitRatio      *float64                   `json:"cumulative_kv_hit_ratio,omitempty"`
	KVDegradedReason          *string                    `json:"kv_degraded_reason,omitempty"`
	Engine                    *string                    `json:"engine,omitempty"`
	IsLocal                   *bool                      `json:"is_local,omitempty"`
	PromptMs                  *int64                     `json:"prompt_ms,omitempty"`
	DecodeMs                  *int64                     `json:"decode_ms,omitempty"`
	TokensPerSecond           *float64                   `json:"tokens_per_second,omitempty"`
	TruncatedReason           *string                    `json:"truncated_reason,omitempty"`
	TruncatedMessageID        *string                    `json:"truncated_message_id,omitempty"`
	Final                     *bool                      `json:"final,omitempty"`
	Steps                     []usageUpdatedStep         `json:"steps,omitempty"`
	EstimatedContextBreakdown *EstimatedContextBreakdown `json:"estimated_context_breakdown,omitempty"`
	PromptCacheExpiresAt      *string                    `json:"prompt_cache_expires_at,omitempty"`
	PromptCacheEstimated      *bool                      `json:"prompt_cache_estimated,omitempty"`
	PromptCacheTokens         *int64                     `json:"prompt_cache_tokens,omitempty"`
	PromptCacheTTLSeconds     *int32                     `json:"prompt_cache_ttl_seconds,omitempty"`
}

func normalizeOfferedPresentationEvent(raw json.RawMessage) (normalizedPresentationEvent, error) {
	if len(raw) == 0 || len(raw) > 200000 {
		return normalizedPresentationEvent{}, ErrInvalid
	}
	var discriminator struct {
		Type string `json:"type"`
	}
	if json.Unmarshal(raw, &discriminator) != nil {
		return normalizedPresentationEvent{}, ErrInvalid
	}
	switch discriminator.Type {
	case "status.changed":
		var event workingStatusEvent
		if strictJSON(raw, &event) != nil || event.Type != "status.changed" ||
			event.Status != "queued" && event.Status != "working" && event.Status != "thinking" && event.Status != "waiting_background" ||
			event.Stage != nil && (event.Status != "queued" || (*event.Stage != "loading_local_model" && *event.Stage != "yielded")) ||
			event.QueueAhead != nil && (event.Status != "queued" || *event.QueueAhead < 0) ||
			event.Title != nil && ((event.Status != "thinking" && event.Status != "queued") || strings.TrimSpace(*event.Title) == "" || len([]rune(*event.Title)) > 50000) {
			return normalizedPresentationEvent{}, ErrInvalid
		}
		if event.GoalState != nil {
			normalizedGoal, err := NormalizeGoalState(event.GoalState)
			if err != nil {
				return normalizedPresentationEvent{}, ErrInvalid
			}
			event.GoalState = normalizedGoal
		}
		if event.McpDiagnosis != nil {
			normalized, err := ValidateAndNormalizeMcpDiagnosis(event.McpDiagnosis)
			if err != nil {
				return normalizedPresentationEvent{}, ErrInvalid
			}
			event.McpDiagnosis = normalized
		}
		return normalizedEvent(event.Type, event)
	case "plan.updated":
		var event planUpdatedEvent
		if strictJSON(raw, &event) != nil || event.Type != "plan.updated" || event.Steps == nil || len(event.Steps) > 1000 {
			return normalizedPresentationEvent{}, ErrInvalid
		}
		if event.Explanation != nil && len([]rune(*event.Explanation)) > 50000 {
			return normalizedPresentationEvent{}, ErrInvalid
		}
		for _, step := range event.Steps {
			if len([]rune(step.Content)) > 50000 || step.Status != "pending" && step.Status != "in_progress" && step.Status != "completed" && step.Status != "canceled" {
				return normalizedPresentationEvent{}, ErrInvalid
			}
		}
		return normalizedEvent(event.Type, event)
	case "activity.started":
		var event activityStartedEvent
		if strictJSON(raw, &event) != nil || event.Type != "activity.started" ||
			!activityIDPattern.MatchString(event.ActivityID) || !validActivityKind(event.Kind) ||
			strings.TrimSpace(event.Title) == "" || len([]rune(event.Title)) > 200 || !validActivityContent(event.Content) ||
			!validActivityProgress(event.Progress) || !validToolActivityKind(event.ToolActivityKind) {
			return normalizedPresentationEvent{}, ErrInvalid
		}
		normalized, err := normalizedEvent(event.Type, event)
		normalized.ActivityID = event.ActivityID
		return normalized, err
	case "activity.updated":
		var event activityUpdatedEvent
		if strictJSON(raw, &event) != nil || event.Type != "activity.updated" ||
			!activityIDPattern.MatchString(event.ActivityID) || strings.TrimSpace(event.Detail) == "" || len([]rune(event.Detail)) > 200 ||
			!validActivityProgress(event.Progress) {
			return normalizedPresentationEvent{}, ErrInvalid
		}
		normalized, err := normalizedEvent(event.Type, event)
		normalized.ActivityID = event.ActivityID
		return normalized, err
	case "activity.finished":
		var event activityFinishedEvent
		if strictJSON(raw, &event) != nil || event.Type != "activity.finished" ||
			!activityIDPattern.MatchString(event.ActivityID) || !validActivityOutcome(event.Outcome) || !validActivityContent(event.Content) {
			return normalizedPresentationEvent{}, ErrInvalid
		}
		normalized, err := normalizedEvent(event.Type, event)
		normalized.ActivityID, normalized.Outcome = event.ActivityID, event.Outcome
		return normalized, err
	case "usage.updated":
		var event usageUpdatedEvent
		if hasExplicitNullUsageField(raw) || strictJSON(raw, &event) != nil {
			return normalizedPresentationEvent{}, ErrInvalid
		}
		sanitizeOptionalUsageUpdatedMetrics(&event)
		if !validUsageUpdatedEvent(event) {
			return normalizedPresentationEvent{}, ErrInvalid
		}
		return normalizedEvent(event.Type, event)
	default:
		return normalizedPresentationEvent{}, ErrInvalid
	}
}

func validUsageUpdatedGranularity(value string) bool {
	return value == "delta" || value == "block" || value == "item"
}

func validUsageUpdatedLastUsageSource(value string) bool {
	return value == "native_step" || value == "transcript_step" || value == "context_used"
}

func validUsageUpdatedCumulativeUsageSource(value string) bool {
	return value == "usage" || value == "context_used"
}

func validUsageUpdatedTruncatedReason(value string) bool {
	return value == "max_tokens"
}

func validUsageUpdatedCounts(counts usageUpdatedTokenCounts) bool {
	return counts.Input >= 0 && counts.CacheRead >= 0 && counts.CacheWrite >= 0 && counts.Output >= 0 &&
		(counts.Reasoning == nil || *counts.Reasoning >= 0)
}

func validUsageUpdatedRatio(ratio *float64) bool {
	if ratio == nil {
		return true
	}
	return !math.IsNaN(*ratio) && !math.IsInf(*ratio, 0) && *ratio >= 0 && *ratio <= 1
}

const (
	maxUsageUpdatedTokensPerSecond = 1e7
	maxUsageUpdatedDurationMs      = int64(31_536_000_000)
)

func isJSONNullLiteral(raw json.RawMessage) bool {
	return bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
}

func objectHasNullField(raw json.RawMessage) bool {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return true
	}
	for _, value := range fields {
		if isJSONNullLiteral(value) {
			return true
		}
	}
	return false
}

// hasExplicitNullUsageField enforces the OpenAPI optional-but-non-null
// contract on usage.updated payloads so explicit JSON null values cannot
// silently decode into nil Go pointers.
func hasExplicitNullUsageField(raw json.RawMessage) bool {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil {
		return true
	}
	for key, value := range top {
		if isJSONNullLiteral(value) {
			if key == "prompt_cache_expires_at" {
				continue
			}
			return true
		}
		switch key {
		case "last_usage", "cumulative_usage", "estimated_context_breakdown":
			if objectHasNullField(value) {
				return true
			}
		case "steps":
			var rawSteps []json.RawMessage
			if err := json.Unmarshal(value, &rawSteps); err != nil {
				return true
			}
			for _, stepRaw := range rawSteps {
				if isJSONNullLiteral(stepRaw) {
					return true
				}
				var stepFields map[string]json.RawMessage
				if err := json.Unmarshal(stepRaw, &stepFields); err != nil {
					return true
				}
				for stepKey, stepVal := range stepFields {
					if isJSONNullLiteral(stepVal) {
						return true
					}
					if stepKey == "usage" && objectHasNullField(stepVal) {
						return true
					}
				}
			}
		}
	}
	return false
}

// sanitizeOptionalUsageUpdatedMetrics strips out-of-range or non-finite
// optional speed/duration fields (such as 1e308 floats) so one malformed
// optional telemetry metric never causes the entire usage.updated event to be
// dropped. Negative values and explicit JSON nulls still fail validation.
func sanitizeOptionalUsageUpdatedMetrics(event *usageUpdatedEvent) {
	if event.TokensPerSecond != nil && (math.IsNaN(*event.TokensPerSecond) || math.IsInf(*event.TokensPerSecond, 0) || *event.TokensPerSecond > maxUsageUpdatedTokensPerSecond) {
		event.TokensPerSecond = nil
	}
	if event.DecodeMs != nil && *event.DecodeMs > maxUsageUpdatedDurationMs {
		event.DecodeMs = nil
	}
	if event.PromptMs != nil && *event.PromptMs > maxUsageUpdatedDurationMs {
		event.PromptMs = nil
	}
	for i := range event.Steps {
		step := &event.Steps[i]
		if step.TokensPerSecond != nil && (math.IsNaN(*step.TokensPerSecond) || math.IsInf(*step.TokensPerSecond, 0) || *step.TokensPerSecond > maxUsageUpdatedTokensPerSecond) {
			step.TokensPerSecond = nil
		}
		if step.DecodeMs != nil && *step.DecodeMs > maxUsageUpdatedDurationMs {
			step.DecodeMs = nil
		}
		if step.PromptMs != nil && *step.PromptMs > maxUsageUpdatedDurationMs {
			step.PromptMs = nil
		}
	}
}

func validUsageUpdatedTokensPerSecond(value *float64) bool {
	if value == nil {
		return true
	}
	return !math.IsNaN(*value) && !math.IsInf(*value, 0) && *value >= 0 && *value <= maxUsageUpdatedTokensPerSecond
}

func validUsageUpdatedDurationMs(value *int64) bool {
	if value == nil {
		return true
	}
	return *value >= 0 && *value <= maxUsageUpdatedDurationMs
}

func validUsageUpdatedBoundedLabel(value *string, maxRunes int) bool {
	if value == nil {
		return true
	}
	return strings.TrimSpace(*value) != "" && len([]rune(*value)) <= maxRunes
}

func validUsageUpdatedPromptCache(event usageUpdatedEvent) bool {
	if event.PromptCacheExpiresAt != nil {
		trimmed := strings.TrimSpace(*event.PromptCacheExpiresAt)
		if trimmed == "" {
			return false
		}
		if _, err := time.Parse(time.RFC3339, trimmed); err != nil {
			return false
		}
	}
	if event.PromptCacheTokens != nil && (*event.PromptCacheTokens < 0 || *event.PromptCacheTokens > 9007199254740991) {
		return false
	}
	if event.PromptCacheTTLSeconds != nil && (*event.PromptCacheTTLSeconds < 1 || *event.PromptCacheTTLSeconds > maxPromptCacheTTLSeconds) {
		return false
	}
	return true
}

func validUsageUpdatedEvent(event usageUpdatedEvent) bool {
	if event.Type != "usage.updated" ||
		!validUsageUpdatedCounts(event.LastUsage) ||
		!validUsageUpdatedCounts(event.CumulativeUsage) ||
		event.RequestCount < 0 || event.ToolCount < 0 || event.ToolErrorCount < 0 || event.ToolTotalMs < 0 ||
		!validUsageUpdatedRatio(event.KVHitRatio) ||
		!validUsageUpdatedRatio(event.CumulativeKVHitRatio) ||
		!validUsageUpdatedBoundedLabel(event.Engine, 64) ||
		!validUsageUpdatedPromptCache(event) ||
		!validUsageUpdatedDurationMs(event.PromptMs) ||
		!validUsageUpdatedDurationMs(event.DecodeMs) ||
		!validUsageUpdatedTokensPerSecond(event.TokensPerSecond) ||
		len(event.Steps) > 32 {
		return false
	}
	if event.Model != nil && (strings.TrimSpace(*event.Model) == "" || len([]rune(*event.Model)) > 200) {
		return false
	}
	if event.Granularity != nil && !validUsageUpdatedGranularity(*event.Granularity) {
		return false
	}
	if event.LastUsageSource != nil && !validUsageUpdatedLastUsageSource(*event.LastUsageSource) {
		return false
	}
	if event.CumulativeUsageSource != nil && !validUsageUpdatedCumulativeUsageSource(*event.CumulativeUsageSource) {
		return false
	}
	if event.StartedAtUnixMs != nil && *event.StartedAtUnixMs < 0 {
		return false
	}
	if event.FirstItemAtUnixMs != nil && *event.FirstItemAtUnixMs < 0 {
		return false
	}
	if event.RespondedAtUnixMs != nil && *event.RespondedAtUnixMs < 0 {
		return false
	}
	if event.KVDegradedReason != nil && (strings.TrimSpace(*event.KVDegradedReason) == "" || len([]rune(*event.KVDegradedReason)) > 64) {
		return false
	}
	if event.TruncatedReason != nil && !validUsageUpdatedTruncatedReason(*event.TruncatedReason) {
		return false
	}
	if event.TruncatedMessageID != nil {
		trimmed := strings.TrimSpace(*event.TruncatedMessageID)
		if trimmed == "" || len([]rune(trimmed)) > 128 || event.TruncatedReason == nil {
			return false
		}
	}
	for _, step := range event.Steps {
		if step.Sequence < 1 || !validUsageUpdatedGranularity(step.Granularity) ||
			step.StartedAtUnixMs < 0 || step.RespondedAtUnixMs < 0 ||
			(step.FirstItemAtUnixMs != nil && *step.FirstItemAtUnixMs < 0) ||
			!validUsageUpdatedCounts(step.Usage) ||
			!validUsageUpdatedRatio(step.KVHitRatio) ||
			!validUsageUpdatedRatio(step.CumulativeKVHitRatio) ||
			!validUsageUpdatedBoundedLabel(step.Engine, 64) ||
			!validUsageUpdatedDurationMs(step.PromptMs) ||
			!validUsageUpdatedDurationMs(step.DecodeMs) ||
			!validUsageUpdatedTokensPerSecond(step.TokensPerSecond) {
			return false
		}
		if step.Model != nil && (strings.TrimSpace(*step.Model) == "" || len([]rune(*step.Model)) > 200) {
			return false
		}
		if step.KVDegradedReason != nil && (strings.TrimSpace(*step.KVDegradedReason) == "" || len([]rune(*step.KVDegradedReason)) > 64) {
			return false
		}
		if step.TruncatedReason != nil && !validUsageUpdatedTruncatedReason(*step.TruncatedReason) {
			return false
		}
	}
	if event.EstimatedContextBreakdown != nil && !validEstimatedContextBreakdown(*event.EstimatedContextBreakdown) {
		return false
	}
	return true
}

func validActivityKind(value string) bool {
	switch value {
	case "command", "tool", "file_change", "search", "read", "browse", "message", "message_read", "image", "delegation", "response", "interaction", "recovery", "review":
		return true
	default:
		return false
	}
}

func validActivityOutcome(value string) bool {
	return value == "succeeded" || value == "failed" || value == "canceled" || value == "declined"
}

func validActivityContent(blocks []activityContentBlock) bool {
	if len(blocks) > 6 {
		return false
	}
	for _, block := range blocks {
		if block.Format != "text" && block.Format != "code" && block.Format != "json" ||
			strings.TrimSpace(block.Content) == "" || len([]rune(block.Content)) > 4000 ||
			block.Label != nil && (strings.TrimSpace(*block.Label) == "" || len([]rune(*block.Label)) > 80) {
			return false
		}
	}
	return true
}

func validActivityProgress(progress *activityProgress) bool {
	if progress == nil {
		return true
	}
	if progress.Done != nil && *progress.Done < 0 {
		return false
	}
	if progress.Total != nil && *progress.Total < 0 {
		return false
	}
	if progress.Cached != nil && *progress.Cached < 0 {
		return false
	}
	if progress.Percent != nil && (*progress.Percent < 0 || *progress.Percent > 100) {
		return false
	}
	return true
}

func validatePresentationActivityLifecycle(
	ctx context.Context,
	queries *store.Queries,
	localRunID string,
	event normalizedPresentationEvent,
) error {
	if event.ActivityID == "" {
		return nil
	}
	latest, err := queries.GetLatestAgentRuntimeActivityEvent(ctx, store.GetLatestAgentRuntimeActivityEventParams{
		LocalRunID: localRunID, ActivityID: event.ActivityID,
	})
	if err != nil && !isNoRows(err) {
		return err
	}
	if event.EventType == "activity.started" {
		if isNoRows(err) {
			return nil
		}
		return ErrPresentationActivityLifecycle
	}
	if isNoRows(err) || latest.EventType == "activity.finished" {
		return ErrPresentationActivityLifecycle
	}
	return nil
}

func normalizedEvent(eventType string, value any) (normalizedPresentationEvent, error) {
	payload, err := canonicalJSON(value)
	if err != nil || len(payload) > 200000 {
		return normalizedPresentationEvent{}, ErrInvalid
	}
	return normalizedPresentationEvent{EventType: eventType, Payload: payload}, nil
}

func strictJSON(raw []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return ErrInvalid
	}
	return nil
}

// appendStoppedEvent ends a stopped Run's log with its stopped event.
func appendStoppedEvent(ctx context.Context, queries *store.Queries, log *runStatusLog, intent string, failure *PublicRuntimeFailure) error {
	outcome := "failed"
	if intent == "complete" {
		outcome = "completed"
	} else if intent == "canceled" {
		outcome = "canceled"
	}
	unconfirmed, err := queries.ListUnconfirmedAgentRuntimeRunInputs(ctx, log.run.RunID)
	if err != nil {
		return err
	}
	event := stoppedStatusEvent{Type: "status.changed", Status: "stopped", Outcome: outcome, Failure: failure, UnconfirmedInputIDs: unconfirmed}
	if priorPayload, goalErr := queries.GetLatestAgentRuntimeGoalStateEventForRun(ctx, log.run.RunID); goalErr == nil {
		var envelope struct {
			GoalState *GoalState `json:"goal_state"`
		}
		if json.Unmarshal(priorPayload, &envelope) == nil && envelope.GoalState != nil {
			if normalized, normErr := NormalizeGoalState(envelope.GoalState); normErr == nil {
				event.GoalState = ResolveTerminalGoalState(normalized, intent, time.Now().UTC())
			}
		}
	} else if !isNoRows(goalErr) {
		return goalErr
	}
	if log.taskRun() {
		event.UnconfirmedInputIDs = nil
	}
	payload, err := canonicalJSON(event)
	if err != nil {
		return err
	}
	_, err = log.append(ctx, queries, store.InsertAgentRuntimePresentationEventParams{
		CommandID: "stopped:" + log.run.RunID, EventType: event.Type, Payload: payload, Outcome: optionalText(""),
	})
	return err
}

func hasDuplicateOrBlank(values []string) bool {
	seen := make(map[string]struct{}, len(values))
	for _, value := range values {
		if strings.TrimSpace(value) == "" {
			return true
		}
		if _, duplicate := seen[value]; duplicate {
			return true
		}
		seen[value] = struct{}{}
	}
	return false
}

func sameStringSet(left, right []string) bool {
	if len(left) != len(right) {
		return false
	}
	leftCopy := append([]string(nil), left...)
	rightCopy := append([]string(nil), right...)
	sort.Strings(leftCopy)
	sort.Strings(rightCopy)
	for index := range leftCopy {
		if leftCopy[index] != rightCopy[index] {
			return false
		}
	}
	return true
}
