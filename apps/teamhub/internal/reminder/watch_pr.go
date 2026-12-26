package reminder

import (
	"context"
	"crypto/subtle"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// WatchPRUpsertInput configures creating or replacing a composite watch-pr
// once_wait Routine in a Room.
type WatchPRUpsertInput struct {
	PR                      string
	Name                    string
	Instruction             string
	MentionActorID          *string
	ModelOverride           *string
	ReasoningEffortOverride *string
	ForDuration             string
	By                      *time.Time
	Timezone                string
	MaxAttempts             *int
	WorkItemID              string
	TaskID                  string
	HeadSHA                 string
	QuietWhenUnchanged      *bool
	FailLoudOnMissingSource *bool
}

// WatchPRStopInput identifies an active composite watch-pr Routine to stop.
type WatchPRStopInput struct {
	PR             string
	MentionActorID *string
}

// WatchPRStopResult reports the outcome of stopping a composite watch-pr watch.
type WatchPRStopResult struct {
	Stopped   bool      `json:"stopped"`
	PRSubject string    `json:"pr_subject"`
	RoutineID string    `json:"routine_id,omitempty"`
	Routine   *Reminder `json:"routine,omitempty"`
	Status    int       `json:"-"`
	Replay    bool      `json:"-"`
}

// OnceWaitDispatchResult summarizes both woken and swallowed once_wait matches
// for a single inbound external event.
type OnceWaitDispatchResult struct {
	Triggered      []OnceWaitTriggerResult
	HandledCount   int
	SwallowedCount int
}

type normalizedWatchPRUpsert struct {
	name                    string
	instruction             string
	mentionID               *string
	modelOverride           *string
	reasoningEffortOverride *string
	workItemID              *string
	cadence                 Cadence
	state                   WatchPRState
	quietWhenUnchanged      bool
	failLoudOnMissingSource bool
}

func (s *Service) normalizeWatchPRUpsertInput(input WatchPRUpsertInput) (normalizedWatchPRUpsert, error) {
	prSubject, err := NormalizePRSubject(input.PR)
	if err != nil {
		return normalizedWatchPRUpsert{}, err
	}
	if strings.TrimSpace(input.ForDuration) != "" && input.By != nil {
		return normalizedWatchPRUpsert{}, ErrWatchPRInvalid
	}
	now := s.currentTime()
	var deadline time.Time
	if input.By != nil {
		deadline = input.By.UTC().Truncate(time.Second)
		if !deadline.After(now) || deadline.Sub(now) > WatchPRMaxDuration {
			return normalizedWatchPRUpsert{}, ErrWatchPRInvalid
		}
	} else {
		dur, err := ParseWatchPRDuration(input.ForDuration)
		if err != nil {
			return normalizedWatchPRUpsert{}, err
		}
		deadline = now.Add(dur).Truncate(time.Second)
	}
	maxAttempts, err := NormalizeWatchPRMaxAttempts(input.MaxAttempts)
	if err != nil {
		return normalizedWatchPRUpsert{}, err
	}
	headSHA, err := NormalizeWatchPRHeadSHA(input.HeadSHA)
	if err != nil {
		return normalizedWatchPRUpsert{}, err
	}
	workItemID, err := NormalizeWatchPRRefID(input.WorkItemID)
	if err != nil {
		return normalizedWatchPRUpsert{}, err
	}
	taskID, err := NormalizeWatchPRRefID(input.TaskID)
	if err != nil {
		return normalizedWatchPRUpsert{}, err
	}
	modelOverride, err := normalizeModelOverride(input.ModelOverride)
	if err != nil {
		return normalizedWatchPRUpsert{}, err
	}
	effortOverride, err := normalizeReasoningEffortOverride(input.ReasoningEffortOverride)
	if err != nil {
		return normalizedWatchPRUpsert{}, err
	}
	var workItemPtr *string
	if workItemID != "" {
		wi := workItemID
		workItemPtr = &wi
	}
	timezone := strings.TrimSpace(input.Timezone)
	if timezone == "" {
		timezone = "UTC"
	}
	state := WatchPRState{
		Version:     WatchPRStateVersion,
		PRSubject:   prSubject,
		Attempt:     0,
		MaxAttempts: maxAttempts,
		LastHeadSHA: headSHA,
		WorkItemID:  workItemID,
		TaskID:      taskID,
	}
	rawName := strings.TrimSpace(input.Name)
	if rawName == "" {
		rawName = "Watch PR " + prSubject
	}
	name, err := normalizeName(rawName)
	if err != nil {
		return normalizedWatchPRUpsert{}, err
	}
	rawInstruction := strings.TrimSpace(input.Instruction)
	if hasInvalidRoutineText(rawInstruction) {
		return normalizedWatchPRUpsert{}, ErrInvalid
	}
	if rawInstruction == "" {
		rawInstruction = DefaultWatchPRInstruction(state)
	}
	instruction, err := EncodeWatchPRInstruction(rawInstruction, state)
	if err != nil {
		return normalizedWatchPRUpsert{}, err
	}
	if hasInvalidRoutineText(timezone) {
		return normalizedWatchPRUpsert{}, ErrInvalid
	}
	cadence, err := validateCadence(Cadence{
		Kind:            "once_wait",
		Timezone:        timezone,
		RunAt:           &deadline,
		WaitEventSource: "github",
		WaitEventKey:    prSubject,
		WaitEventKinds:  DefaultWatchPREventKinds(),
	})
	if err != nil {
		return normalizedWatchPRUpsert{}, err
	}
	var mention *string
	if input.MentionActorID != nil {
		trimmed := strings.TrimSpace(*input.MentionActorID)
		if trimmed != "" {
			if !isValidRoutineID(trimmed) {
				return normalizedWatchPRUpsert{}, ErrInvalid
			}
			mention = &trimmed
		}
	}
	quietWhenUnchanged, failLoudOnMissingSource := resolveQuietContractFlags(
		input.QuietWhenUnchanged,
		input.FailLoudOnMissingSource,
	)
	return normalizedWatchPRUpsert{
		name:                    name,
		instruction:             instruction,
		mentionID:               mention,
		modelOverride:           modelOverride,
		reasoningEffortOverride: effortOverride,
		workItemID:              workItemPtr,
		cadence:                 cadence,
		state:                   state,
		quietWhenUnchanged:      quietWhenUnchanged,
		failLoudOnMissingSource: failLoudOnMissingSource,
	}, nil
}

// UpsertWatchPR compiles a composite watch-pr specification into a single
// once_wait Routine subscribed to all canonical GitHub PR lifecycle events,
// atomically replacing any existing active watch-pr Routine on the same
// (room, agent, pr_subject).
func (s *Service) UpsertWatchPR(
	ctx context.Context,
	caller Caller,
	roomID, key string,
	requestHash []byte,
	input WatchPRUpsertInput,
) (Result, error) {
	normalized, err := s.normalizeWatchPRUpsertInput(input)
	if err != nil {
		return Result{}, err
	}
	room := func(*store.Queries) (string, error) { return roomID, nil }
	operation := "watchPR:" + roomID + ":" + normalized.state.PRSubject
	return s.write(ctx, caller, operation, key, requestHash, room, func(
		ctx context.Context,
		tx pgx.Tx,
		queries *store.Queries,
		authority Authority,
	) (Result, error) {
		return s.upsertWatchPRTx(ctx, tx, queries, authority, normalized)
	})
}

func (s *Service) upsertWatchPRTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	authority Authority,
	normalized normalizedWatchPRUpsert,
) (Result, error) {
	if authority.Archived {
		return Result{}, ErrRoomArchived
	}
	if err := lockMention(ctx, queries, authority.RoomID, normalized.mentionID); err != nil {
		return Result{}, err
	}
	if err := validateWorkItemForAuthorityTx(ctx, queries, authority, normalized.workItemID); err != nil {
		return Result{}, err
	}
	next, err := upcomingRun(normalized.cadence, true, s.currentTime())
	if err != nil {
		return Result{}, err
	}
	active, err := queries.ListActiveWatchPRRemindersInRoom(ctx, store.ListActiveWatchPRRemindersInRoomParams{
		TenantID:     authority.TenantID,
		RoomID:       authority.RoomID,
		WaitEventKey: normalized.state.PRSubject,
	})
	if err != nil {
		return Result{}, err
	}
	eventOwnerActorID, ownerErr := resolveRequiredEventOwnerTx(ctx, queries, authority)
	if ownerErr != nil {
		return Result{}, ownerErr
	}
	matching, matchErr := matchingActiveWatchPRsTx(ctx, queries, authority.TenantID, active, normalized.mentionID, eventOwnerActorID, true)
	if matchErr != nil {
		return Result{}, matchErr
	}
	if len(matching) > 0 {
		primary := matching[0]
		updated, err := queries.ReplaceWatchPRReminder(ctx, store.ReplaceWatchPRReminderParams{
			Name:                    normalized.name,
			Instruction:             normalized.instruction,
			MentionActorID:          optionalText(normalized.mentionID),
			Timezone:                routineTimezone(normalized.cadence),
			RunAt:                   requiredTimestamptz(*normalized.cadence.RunAt),
			NextRunAt:               requiredTimestamptz(*next),
			ModelOverride:           optionalText(normalized.modelOverride),
			ReasoningEffortOverride: optionalText(normalized.reasoningEffortOverride),
			WorkItemID:              optionalText(normalized.workItemID),
			WaitEventKinds:          normalized.cadence.WaitEventKinds,
			EventOwnerActorID:       optionalNonEmptyText(eventOwnerActorID),
			QuietWhenUnchanged:      normalized.quietWhenUnchanged,
			FailLoudOnMissingSource: normalized.failLoudOnMissingSource,
			ID:                      primary.ID,
			TenantID:                authority.TenantID,
			RoomID:                  authority.RoomID,
		})
		if err != nil {
			return Result{}, err
		}
		now := s.currentTime()
		for _, extra := range matching[1:] {
			if err := stopDuplicateWatchPRTx(ctx, queries, authority, extra, now, "replaced by newer watch-pr"); err != nil {
				return Result{}, err
			}
		}
		if err := scheduleTx(ctx, tx, updated.ID, next); err != nil {
			return Result{}, err
		}
		return changed(ctx, queries, authority, updated, "updated", http.StatusOK)
	}
	if err := checkLimits(ctx, queries, authority, nil, normalized.cadence.Kind, true); err != nil {
		return Result{}, err
	}
	record, err := queries.CreateRoomReminder(ctx, store.CreateRoomReminderParams{
		ID:                      ids.New("routine"),
		TenantID:                authority.TenantID,
		RoomID:                  authority.RoomID,
		CreatedByActorID:        authority.ActorID,
		Name:                    normalized.name,
		Instruction:             normalized.instruction,
		MentionActorID:          optionalText(normalized.mentionID),
		CadenceKind:             optionalText(&normalized.cadence.Kind),
		Timezone:                routineTimezone(normalized.cadence),
		RunAt:                   optionalTimestamptz(normalized.cadence.RunAt),
		ModelOverride:           optionalText(normalized.modelOverride),
		ReasoningEffortOverride: optionalText(normalized.reasoningEffortOverride),
		WorkItemID:              optionalText(normalized.workItemID),
		RunsInMode:              RunsInRoom,
		ResultsToMode:           ResultsToRoom,
		QuietWhenUnchanged:      normalized.quietWhenUnchanged,
		FailLoudOnMissingSource: normalized.failLoudOnMissingSource,
		WaitEventSource:         optionalNonEmptyText(normalized.cadence.WaitEventSource),
		WaitEventKey:            optionalNonEmptyText(normalized.cadence.WaitEventKey),
		WaitEventKinds:          normalized.cadence.WaitEventKinds,
		EventOwnerActorID:       optionalNonEmptyText(eventOwnerActorID),
		Enabled:                 true,
		NextRunAt:               optionalTimestamptz(next),
	})
	if err != nil {
		return Result{}, err
	}
	if err := scheduleTx(ctx, tx, record.ID, next); err != nil {
		return Result{}, err
	}
	return changed(ctx, queries, authority, record, "created", http.StatusCreated)
}

// StopWatchPR cancels any active composite watch-pr Routine for the given
// (room, [agent], pr_subject). Stopping an already-inactive PR is idempotent.
func (s *Service) StopWatchPR(
	ctx context.Context,
	caller Caller,
	roomID, key string,
	requestHash []byte,
	input WatchPRStopInput,
) (WatchPRStopResult, error) {
	prSubject, err := NormalizePRSubject(input.PR)
	if err != nil {
		return WatchPRStopResult{}, err
	}
	var mention *string
	if input.MentionActorID != nil {
		trimmed := strings.TrimSpace(*input.MentionActorID)
		if trimmed != "" {
			mention = &trimmed
		}
	}
	room := func(*store.Queries) (string, error) { return roomID, nil }
	operation := "stopWatchPR:" + roomID + ":" + prSubject
	res, err := s.write(ctx, caller, operation, key, requestHash, room, func(
		ctx context.Context,
		_ pgx.Tx,
		queries *store.Queries,
		authority Authority,
	) (Result, error) {
		return s.stopWatchPRTx(ctx, queries, authority, prSubject, mention)
	})
	if err != nil {
		return WatchPRStopResult{}, err
	}
	return watchPRStopResultFromReminderResult(prSubject, res), nil
}

func (s *Service) stopWatchPRTx(
	ctx context.Context,
	queries *store.Queries,
	authority Authority,
	prSubject string,
	mention *string,
) (Result, error) {
	if authority.Archived {
		return Result{}, ErrRoomArchived
	}
	active, err := queries.ListActiveWatchPRRemindersInRoom(ctx, store.ListActiveWatchPRRemindersInRoomParams{
		TenantID:     authority.TenantID,
		RoomID:       authority.RoomID,
		WaitEventKey: prSubject,
	})
	if err != nil {
		return Result{}, err
	}
	eventOwnerActorID, ownerErr := resolveRequiredEventOwnerTx(ctx, queries, authority)
	if ownerErr != nil {
		return Result{}, ownerErr
	}
	matching, matchErr := matchingActiveWatchPRsTx(ctx, queries, authority.TenantID, active, mention, eventOwnerActorID, mention != nil)
	if matchErr != nil {
		return Result{}, matchErr
	}
	if len(matching) == 0 {
		return Result{Status: http.StatusOK}, nil
	}
	now := s.currentTime()
	var stoppedRecord store.RoomReminder
	for idx, item := range matching {
		state, _ := ParseWatchPRState(item.Instruction)
		state.PausedReason = WatchPRPausedStopped
		state.AwaitingPush = false
		updatedInstruction, encErr := EncodeWatchPRInstruction(item.Instruction, state)
		if encErr != nil {
			return Result{}, encErr
		}
		stopped, stopErr := queries.StopWatchPRReminder(ctx, store.StopWatchPRReminderParams{
			Instruction: updatedInstruction,
			StoppedAt:   requiredTimestamptz(now),
			Detail:      "stopped manually via watch-pr stop",
			ID:          item.ID,
			TenantID:    authority.TenantID,
			RoomID:      authority.RoomID,
		})
		if stopErr != nil {
			return Result{}, stopErr
		}
		if _, evErr := appendChanged(ctx, queries, authority, stopped.ID, "updated", stopped.Revision); evErr != nil {
			return Result{}, evErr
		}
		if idx == 0 {
			stoppedRecord = stopped
		}
	}
	return Result{Value: reminderFromRecord(stoppedRecord), Status: http.StatusOK}, nil
}

func watchPRStopResultFromReminderResult(prSubject string, res Result) WatchPRStopResult {
	out := WatchPRStopResult{
		PRSubject: prSubject,
		Status:    res.Status,
		Replay:    res.Replay,
	}
	if res.Value.ID != "" {
		val := res.Value
		out.Stopped = true
		out.RoutineID = val.ID
		out.Routine = &val
	}
	return out
}

func matchingActiveWatchPRsTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	rows []store.RoomReminder,
	mention *string,
	ownerActorID string,
	requireExactMention bool,
) ([]store.RoomReminder, error) {
	out := make([]store.RoomReminder, 0, len(rows))
	for _, row := range rows {
		if _, isWatchPR := ParseWatchPRState(row.Instruction); !isWatchPR {
			continue
		}
		if requireExactMention && !sameMentionTarget(row.MentionActorID, mention) {
			continue
		}
		rowOwnerID, err := resolveExistingEventOwnedRoutineOwnerTx(ctx, queries, tenantID, row)
		if err != nil {
			return nil, err
		}
		if ownerActorID != "" && rowOwnerID != ownerActorID {
			continue
		}
		out = append(out, row)
	}
	return out, nil
}

func sameMentionTarget(stored pgtype.Text, requested *string) bool {
	storedVal := ""
	if stored.Valid {
		storedVal = strings.TrimSpace(stored.String)
	}
	requestedVal := ""
	if requested != nil {
		requestedVal = strings.TrimSpace(*requested)
	}
	return storedVal == requestedVal
}

func stopDuplicateWatchPRTx(
	ctx context.Context,
	queries *store.Queries,
	authority Authority,
	row store.RoomReminder,
	now time.Time,
	detail string,
) error {
	state, ok := ParseWatchPRState(row.Instruction)
	if !ok {
		return nil
	}
	state.PausedReason = WatchPRPausedStopped
	state.AwaitingPush = false
	updatedInstruction, err := EncodeWatchPRInstruction(row.Instruction, state)
	if err != nil {
		return err
	}
	stopped, err := queries.StopWatchPRReminder(ctx, store.StopWatchPRReminderParams{
		Instruction: updatedInstruction,
		StoppedAt:   requiredTimestamptz(now),
		Detail:      formatFireDetail(detail),
		ID:          row.ID,
		TenantID:    authority.TenantID,
		RoomID:      authority.RoomID,
	})
	if err != nil {
		return err
	}
	_, err = appendChanged(ctx, queries, authority, stopped.ID, "updated", stopped.Revision)
	return err
}

func (s *Service) fireWatchPRByEvent(
	ctx context.Context,
	routineID string,
	event OnceWaitEvent,
	watchEv WatchPREvent,
) (OnceWaitTriggerResult, bool, bool, error) {
	prSubject, err := NormalizePRSubject(watchEv.PRSubject)
	if err != nil {
		prSubject = strings.ToLower(strings.TrimSpace(event.Key))
	}
	eventKind := strings.ToLower(strings.TrimSpace(watchEv.EventKind))
	if eventKind == "" {
		eventKind = strings.ToLower(strings.TrimSpace(event.EventKind))
	}
	watchEv.PRSubject = prSubject
	watchEv.EventKind = eventKind
	if watchEv.Summary == "" {
		watchEv.Summary = event.Summary
	}
	if watchEv.WebhookEndpoint == "" {
		watchEv.WebhookEndpoint = event.WebhookEndpointID
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return OnceWaitTriggerResult{}, false, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	record, err := lockOnceWait(ctx, queries, routineID, event.TenantID)
	if errors.Is(err, pgx.ErrNoRows) {
		return OnceWaitTriggerResult{}, false, false, nil
	}
	if err != nil {
		return OnceWaitTriggerResult{}, false, false, err
	}
	if strings.ToLower(strings.TrimSpace(record.WaitEventSource.String)) != "github" ||
		strings.ToLower(strings.TrimSpace(record.WaitEventKey.String)) != prSubject ||
		!matchesEventOwner(record.EventOwnerActorID, event.OwnerActorID) ||
		!matchesWaitEventKind(record.WaitEventKinds, eventKind) {
		return OnceWaitTriggerResult{}, false, false, nil
	}
	if err := checkOptionalWebhookEndpointLocked(ctx, queries, event.TenantID, event.OwnerActorID, watchEv.WebhookEndpoint); err != nil {
		return OnceWaitTriggerResult{}, false, false, err
	}
	state, ok := ParseWatchPRState(record.Instruction)
	if !ok {
		return OnceWaitTriggerResult{}, false, false, nil
	}
	// First-class work_item_id FK on room_reminders is the single source of truth.
	if record.WorkItemID.Valid {
		state.WorkItemID = record.WorkItemID.String
	} else {
		state.WorkItemID = ""
	}
	status, err := templateAgentStatus(ctx, queries, record)
	if err != nil {
		return OnceWaitTriggerResult{}, false, false, err
	}
	now := s.currentTime()
	if status != "active" {
		updatedInactive, err := queries.UpdateWatchPRReminderOnEvent(ctx, store.UpdateWatchPRReminderOnEventParams{
			Instruction:    record.Instruction,
			Enabled:        false,
			LastFireStatus: RunStatusSkippedInactive,
			LastFireAt:     requiredTimestamptz(now),
			LastFireDetail: "",
			ID:             record.ID,
			TenantID:       event.TenantID,
			WaitEventKey:   prSubject,
			OwnerActorID:   event.OwnerActorID,
		})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return OnceWaitTriggerResult{}, false, false, err
		}
		if err == nil {
			if _, runErr := recordRoutineRunTx(ctx, queries, routineRunInsert{
				Record:                updatedInactive,
				TriggerKind:           RunTriggerWatchPR,
				Status:                RunStatusSkippedInactive,
				StartedAt:             now,
				FinishedAt:            &now,
				Summary:               "bound agent is inactive",
				TriggerPayloadSummary: projectWatchPRTriggerPayloadSummary(watchEv, WatchPRTransition{NextState: state}),
				WebhookEndpointID:     watchEv.WebhookEndpoint,
			}); runErr != nil {
				return OnceWaitTriggerResult{}, false, false, runErr
			}
		}
		if err := tx.Commit(ctx); err != nil {
			return OnceWaitTriggerResult{}, false, false, err
		}
		return OnceWaitTriggerResult{}, true, false, nil
	}

	if isWatchPRReviewOrCommentKind(eventKind) && watchEv.ReviewerTrust == WatchPRTrustUnknown {
		trust, trustErr := classifyWatchPRReviewerTx(ctx, queries, record, event.OwnerActorID, state.PRSubject, watchEv)
		if trustErr != nil {
			return OnceWaitTriggerResult{}, false, false, trustErr
		}
		watchEv.ReviewerTrust = trust
	}

	transition := EvaluateWatchPRTransition(state, watchEv)
	if transition.Action == WatchPRActionIgnore && transition.NextState == state && transition.KeepWatching {
		return OnceWaitTriggerResult{
			RoutineID:            record.ID,
			RoomID:               record.RoomID,
			WatchPRAction:        string(transition.Action),
			Classification:       transition.Classification,
			CanTriggerCodeChange: transition.CanTriggerCodeChange,
			Swallowed:            true,
		}, true, false, nil
	}

	updatedInstruction, err := EncodeWatchPRInstruction(record.Instruction, transition.NextState)
	if err != nil {
		return OnceWaitTriggerResult{}, false, false, err
	}
	fireStatus := "event_triggered"
	if !transition.KeepWatching && !transition.WakeAgent {
		fireStatus = "skipped_closed"
	}
	updated, err := queries.UpdateWatchPRReminderOnEvent(ctx, store.UpdateWatchPRReminderOnEventParams{
		Instruction:    updatedInstruction,
		Enabled:        transition.KeepWatching,
		LastFireStatus: fireStatus,
		LastFireAt:     requiredTimestamptz(now),
		LastFireDetail: formatFireDetail(transition.Reason),
		ID:             record.ID,
		TenantID:       event.TenantID,
		WaitEventKey:   prSubject,
		OwnerActorID:   event.OwnerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return OnceWaitTriggerResult{}, false, false, nil
	}
	if err != nil {
		return OnceWaitTriggerResult{}, false, false, err
	}

	var (
		seq       int64
		messageID string
	)
	runSummary := formatFireDetail(transition.Reason)
	payloadSummary := projectWatchPRTriggerPayloadSummary(watchEv, transition)
	var finalRunStatus string
	if transition.WakeAgent {
		runRecord, runErr := recordRoutineRunTx(ctx, queries, routineRunInsert{
			Record:                updated,
			TriggerKind:           RunTriggerWatchPR,
			Status:                RunStatusRunning,
			StartedAt:             now,
			Summary:               runSummary,
			TriggerPayloadSummary: payloadSummary,
			WebhookEndpointID:     watchEv.WebhookEndpoint,
		})
		if runErr != nil {
			return OnceWaitTriggerResult{}, false, false, runErr
		}
		extra := FormatWatchPRWakeContext(watchEv, transition, now)
		delivery, delErr := deliverReminderDetailed(ctx, tx, queries, updated, true, extra, true, deliveryAuthority{
			WebhookEndpointID: watchEv.WebhookEndpoint,
		}, runRecord.ID)
		if delErr != nil {
			return OnceWaitTriggerResult{}, false, false, delErr
		}
		seq = delivery.RoomSeq
		messageID = delivery.MessageID
		if delivery.FallbackNote != "" {
			runSummary = formatFireDetail(runSummary + "; " + delivery.FallbackNote)
		}
		var finErr error
		finalRunStatus, finErr = finalizeRoutineRunDeliveryTx(ctx, queries, runRecord, delivery, now, runSummary)
		if finErr != nil {
			return OnceWaitTriggerResult{}, false, false, finErr
		}
	} else if !transition.KeepWatching {
		if _, runErr := recordRoutineRunTx(ctx, queries, routineRunInsert{
			Record:                updated,
			TriggerKind:           RunTriggerWatchPR,
			Status:                RunStatusSkippedClosed,
			StartedAt:             now,
			FinishedAt:            &now,
			Summary:               runSummary,
			TriggerPayloadSummary: payloadSummary,
			WebhookEndpointID:     watchEv.WebhookEndpoint,
		}); runErr != nil {
			return OnceWaitTriggerResult{}, false, false, runErr
		}
		finalRunStatus = RunStatusSkippedClosed
	}
	if err := tx.Commit(ctx); err != nil {
		return OnceWaitTriggerResult{}, false, false, err
	}
	if finalRunStatus != "" && finalRunStatus != RunStatusRunning {
		s.notifyRoutineRunSettled(ctx, updated.TenantID, updated.ID, finalRunStatus)
	}
	result := OnceWaitTriggerResult{
		RoutineID:            updated.ID,
		RoomID:               updated.RoomID,
		MessageID:            messageID,
		RoomSeq:              seq,
		WatchPRAction:        string(transition.Action),
		Classification:       transition.Classification,
		CanTriggerCodeChange: transition.CanTriggerCodeChange,
		Swallowed:            !transition.WakeAgent,
	}
	return result, true, transition.WakeAgent, nil
}

func isWatchPRReviewOrCommentKind(kind string) bool {
	switch kind {
	case "review", "review_comment", "comment":
		return true
	default:
		return false
	}
}

// classifyWatchPRReviewerTx performs a read-only trust lookup against the
// Agent's Owner GitHub identity and active agent_external_askers allowlist.
// Default-deny: any unrecognized or revoked commenter resolves to
// WatchPRTrustUntrustedReviewer.
func classifyWatchPRReviewerTx(
	ctx context.Context,
	queries *store.Queries,
	record store.RoomReminder,
	ownerActorID string,
	prSubject string,
	ev WatchPREvent,
) (WatchPRReviewerTrust, error) {
	handle := normalizeGitHubIdentityToken(ev.ActorHandle)
	actorID := normalizeGitHubIdentityToken(ev.ActorID)
	if handle == "" && actorID == "" {
		return WatchPRTrustUntrustedReviewer, nil
	}
	prRepo, prOwner := splitPRRepoAndOwner(prSubject)
	agentActorID, err := resolveWatchPRAgentActorID(ctx, queries, record)
	if err != nil {
		return WatchPRTrustUntrustedReviewer, err
	}

	// 1. Check Owner identity via enabled GitHub external_channel_bindings.
	if agentActorID != "" {
		bindings, err := queries.ListExternalChannelBindingsForAgent(ctx, store.ListExternalChannelBindingsForAgentParams{
			TenantID:     record.TenantID,
			AgentActorID: agentActorID,
		})
		if err != nil {
			return WatchPRTrustUntrustedReviewer, err
		}
		for _, binding := range bindings {
			if !binding.Enabled || !strings.EqualFold(binding.Provider, "github") {
				continue
			}
			if !workspaceMatchesGitHubPR(binding.WorkspaceID, prRepo, prOwner) {
				continue
			}
			if matchesGitHubIdentity(binding.OwnerExternalUserID, handle, actorID) {
				return WatchPRTrustOwner, nil
			}
		}
	}

	// 2. Check Owner identity via active GitHub external_connections.
	if strings.TrimSpace(ownerActorID) != "" {
		conns, err := queries.ListOwnerGitHubConnectionIdentities(ctx, store.ListOwnerGitHubConnectionIdentitiesParams{
			OwnerActorID: ownerActorID,
			TenantID:     record.TenantID,
		})
		if err != nil {
			return WatchPRTrustUntrustedReviewer, err
		}
		for _, conn := range conns {
			if matchesGitHubIdentity(conn.RemoteUserID, handle, actorID) ||
				matchesGitHubIdentity(conn.IdentityLabel, handle, actorID) {
				return WatchPRTrustOwner, nil
			}
		}
	}

	// 3. Check active agent_external_askers allowlist (read-only).
	if agentActorID != "" {
		askers, err := queries.ListExternalAskersForAgent(ctx, store.ListExternalAskersForAgentParams{
			TenantID:       record.TenantID,
			AgentActorID:   agentActorID,
			IncludeRevoked: false,
		})
		if err != nil {
			return WatchPRTrustUntrustedReviewer, err
		}
		for _, asker := range askers {
			if asker.Status != "active" || !strings.EqualFold(asker.Provider, "github") {
				continue
			}
			if !workspaceMatchesGitHubPR(asker.WorkspaceID, prRepo, prOwner) {
				continue
			}
			if matchesGitHubIdentity(asker.ExternalUserID, handle, actorID) {
				return WatchPRTrustAllowlistedAsker, nil
			}
		}
	}

	return WatchPRTrustUntrustedReviewer, nil
}

func resolveWatchPRAgentActorID(ctx context.Context, queries *store.Queries, record store.RoomReminder) (string, error) {
	if record.MentionActorID.Valid && strings.TrimSpace(record.MentionActorID.String) != "" {
		return strings.TrimSpace(record.MentionActorID.String), nil
	}
	creator, err := loadReminderCreator(ctx, queries, record)
	if err == nil && creator.Kind == "agent" {
		return creator.ID, nil
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}
	direct, ok, err := AnotherMeRoom(ctx, queries, record.TenantID, record.RoomID)
	if err != nil {
		return "", err
	}
	if ok {
		return direct.AgentActorID, nil
	}
	return "", nil
}

func splitPRRepoAndOwner(prSubject string) (repo, owner string) {
	repoPart, _, ok := strings.Cut(strings.ToLower(strings.TrimSpace(prSubject)), "#")
	if !ok {
		return "", ""
	}
	ownerPart, _, _ := strings.Cut(repoPart, "/")
	return repoPart, ownerPart
}

func workspaceMatchesGitHubPR(workspaceID, prRepo, prOwner string) bool {
	ws := strings.ToLower(strings.TrimSpace(workspaceID))
	if ws == "" || ws == "*" {
		return true
	}
	if prRepo != "" && ws == prRepo {
		return true
	}
	if prOwner != "" && ws == prOwner {
		return true
	}
	return false
}

func normalizeGitHubIdentityToken(raw string) string {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimPrefix(trimmed, "@")
	if trimmed == "" || hasWatchPRControlOrSpace(trimmed) {
		return ""
	}
	return strings.ToLower(trimmed)
}

func matchesGitHubIdentity(candidate, handle, actorID string) bool {
	norm := normalizeGitHubIdentityToken(candidate)
	if norm == "" {
		return false
	}
	normHandle := normalizeGitHubIdentityToken(handle)
	if normHandle != "" && subtle.ConstantTimeCompare([]byte(norm), []byte(normHandle)) == 1 {
		return true
	}
	normActorID := normalizeGitHubIdentityToken(actorID)
	if normActorID != "" && subtle.ConstantTimeCompare([]byte(norm), []byte(normActorID)) == 1 {
		return true
	}
	return false
}
