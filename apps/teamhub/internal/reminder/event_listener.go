package reminder

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const maxPendingWakeBodyRunes = 19500

// TriggerEventListeners evaluates all active persistent `event_listener`
// Routines owned by or visible to event.OwnerActorID in event.TenantID.
// Matching events either fold into an in-flight running RoutineRun sharing the
// same (routine_id, fold_key) up to MaxFoldedEventsPerRun (20), record an
// anti-flood skipped_overlap row when the cap is reached, or start a fresh run.
func (s *Service) TriggerEventListeners(ctx context.Context, event EventListenerEvent) ([]EventListenerTriggerResult, error) {
	source := strings.ToLower(strings.TrimSpace(event.Source))
	if strings.TrimSpace(event.TenantID) == "" || strings.TrimSpace(event.OwnerActorID) == "" || source == "" {
		return nil, nil
	}
	event.Source = source
	queries := store.New(s.pool)
	candidates, err := queries.ListActiveEventListenerReminders(ctx, store.ListActiveEventListenerRemindersParams{
		TenantID:     event.TenantID,
		OwnerActorID: event.OwnerActorID,
	})
	if err != nil {
		return nil, err
	}
	if len(candidates) == 0 {
		return nil, nil
	}
	ownerIdentities, err := loadOwnerExternalIdentities(ctx, queries, event.TenantID, event.OwnerActorID, source)
	if err != nil {
		return nil, err
	}

	results := make([]EventListenerTriggerResult, 0, len(candidates))
	var errs []error
	for _, candidate := range candidates {
		if ctx.Err() != nil {
			errs = append(errs, ctx.Err())
			break
		}
		rules := unmarshalEventRules(candidate.EventRules)
		if len(rules) == 0 {
			continue
		}
		if _, matched := MatchEventRules(rules, event, ownerIdentities); !matched {
			continue
		}
		res, handled, fireErr := s.fireOrFoldEventListener(ctx, candidate.ID, event, ownerIdentities)
		if fireErr != nil {
			errs = append(errs, fireErr)
			continue
		}
		if handled {
			results = append(results, res)
		}
	}
	return results, errors.Join(errs...)
}

func loadOwnerExternalIdentities(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID, source string,
) ([]OwnerExternalIdentity, error) {
	if source != "github" {
		return nil, nil
	}
	rows, err := queries.ListOwnerGitHubConnectionIdentities(ctx, store.ListOwnerGitHubConnectionIdentitiesParams{
		OwnerActorID: ownerActorID,
		TenantID:     tenantID,
	})
	if err != nil {
		return nil, err
	}
	out := make([]OwnerExternalIdentity, 0, len(rows))
	for _, row := range rows {
		out = append(out, OwnerExternalIdentity{
			Provider:      "github",
			RemoteUserID:  row.RemoteUserID,
			IdentityLabel: row.IdentityLabel,
		})
	}
	return out, nil
}

// fireOrFoldEventListener executes one matched persistent event_listener firing
// or in-flight fold inside a single transaction following the canonical
// deadlock-free lock order:
//
//	advisory("routine-fold|<routine_id>|<fold_key>")
//	  -> room_reminders (FOR NO KEY UPDATE)
//	  -> proactive_pending_wakes (LockRoomPendingWakes, when wake path applies)
//	  -> agent_execution_contexts (FOR NO KEY UPDATE asc)
//	  -> agent_local_runs (FOR NO KEY UPDATE)
//	  -> routine_runs (FOR NO KEY UPDATE)
func (s *Service) fireOrFoldEventListener(
	ctx context.Context,
	routineID string,
	event EventListenerEvent,
	ownerIdentities []OwnerExternalIdentity,
) (EventListenerTriggerResult, bool, error) {
	foldKey := DeriveEventFoldKey(event)

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	// 1. Serialize concurrent events sharing the same (routine_id, fold_key)
	// before touching room_reminders so simultaneous arrivals fold cleanly
	// instead of spawning duplicate running runs.
	if foldKey != "" {
		if err := queries.LockEventListenerFoldKey(ctx, store.LockEventListenerFoldKeyParams{
			RoutineID: routineID,
			FoldKey:   foldKey,
		}); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
	}

	// 2. Lock the routine row FOR NO KEY UPDATE and re-verify rules under lock.
	record, err := queries.LockActiveEventListenerReminder(ctx, store.LockActiveEventListenerReminderParams{
		ID:           routineID,
		TenantID:     event.TenantID,
		OwnerActorID: event.OwnerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return EventListenerTriggerResult{}, false, nil
	}
	if err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	rules := unmarshalEventRules(record.EventRules)
	matchedRule, matched := MatchEventRules(rules, event, ownerIdentities)
	if !matched {
		return EventListenerTriggerResult{}, false, nil
	}

	now := s.currentTime()
	payloadSummary := projectEventListenerTriggerPayloadSummary(event, matchedRule)

	status, err := templateAgentStatus(ctx, queries, record)
	if err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	if status != "active" {
		if err := queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
			ID:             record.ID,
			LastFireStatus: "skipped_inactive",
			LastFireAt:     requiredTimestamptz(now),
			LastFireDetail: "",
		}); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
		if _, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
			Record:                record,
			TriggerKind:           RunTriggerEventListener,
			Status:                RunStatusSkippedInactive,
			StartedAt:             now,
			FinishedAt:            &now,
			Summary:               "bound agent is inactive",
			TriggerPayloadSummary: payloadSummary,
			FoldKey:               foldKey,
		}); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
		if err := tx.Commit(ctx); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
		return EventListenerTriggerResult{}, false, nil
	}

	// 3. In-flight Event Folding: check for an active running execution sharing
	// the same (routine_id, fold_key).
	if foldKey != "" {
		res, foldedOrCapped, foldErr := s.tryFoldIntoRunningRunTx(ctx, tx, queries, record, event, matchedRule, foldKey, payloadSummary, now)
		if foldErr != nil {
			return EventListenerTriggerResult{}, false, foldErr
		}
		if foldedOrCapped {
			if err := tx.Commit(ctx); err != nil {
				return EventListenerTriggerResult{}, false, err
			}
			return res, true, nil
		}
	}

	// 4. Start a fresh running execution.
	fireDetail := formatEventListenerFireDetail(event, matchedRule, 0)
	runRecord, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
		Record:                record,
		TriggerKind:           RunTriggerEventListener,
		Status:                RunStatusRunning,
		StartedAt:             now,
		Summary:               fireDetail,
		TriggerPayloadSummary: payloadSummary,
		FoldKey:               foldKey,
	})
	if err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	extra := FormatEventListenerContext(event, matchedRule, now, 0)
	delivery, err := deliverReminderDetailed(ctx, tx, queries, record, true, extra, true, event.WebhookEndpointID, runRecord.ID)
	if err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	runSummary := fireDetail
	if delivery.FallbackNote != "" {
		runSummary = formatFireDetail(runSummary + "; " + delivery.FallbackNote)
	}
	if err := finalizeRoutineRunDeliveryTx(ctx, queries, runRecord, delivery, now, runSummary); err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	if err := queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
		ID:             record.ID,
		LastFireStatus: "event_triggered",
		LastFireAt:     requiredTimestamptz(now),
		LastFireDetail: runSummary,
	}); err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	return EventListenerTriggerResult{
		RoutineID:        record.ID,
		RoomID:           record.RoomID,
		RunID:            runRecord.ID,
		MessageID:        delivery.MessageID,
		RoomSeq:          delivery.RoomSeq,
		Folded:           false,
		FoldedEventCount: 0,
	}, true, nil
}

func (s *Service) tryFoldIntoRunningRunTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	record store.RoomReminder,
	event EventListenerEvent,
	matchedRule EventRule,
	foldKey string,
	payloadSummary string,
	now time.Time,
) (EventListenerTriggerResult, bool, error) {
	// Read unlocked first so we preserve canonical lock ordering before locking
	// routine_runs FOR NO KEY UPDATE.
	candidate, err := queries.GetRunningRoutineRunByFoldKey(ctx, store.GetRunningRoutineRunByFoldKeyParams{
		RoutineID: record.ID,
		TenantID:  record.TenantID,
		FoldKey:   foldKey,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return EventListenerTriggerResult{}, false, nil
	}
	if err != nil {
		return EventListenerTriggerResult{}, false, err
	}

	// Path A: Quiet-wake queue (no MessageID yet). Lock Room wakes before
	// re-reading or locking routine_runs.
	if !candidate.MessageID.Valid || strings.TrimSpace(candidate.MessageID.String) == "" {
		if err := queries.LockRoomPendingWakes(ctx, record.RoomID); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
		refreshed, getErr := queries.GetRoutineRun(ctx, store.GetRoutineRunParams{
			ID: candidate.ID, RoutineID: record.ID, TenantID: record.TenantID, RoomID: record.RoomID,
		})
		if errors.Is(getErr, pgx.ErrNoRows) || (getErr == nil && refreshed.Status != RunStatusRunning) {
			return EventListenerTriggerResult{}, false, nil
		}
		if getErr != nil {
			return EventListenerTriggerResult{}, false, getErr
		}
		candidate = refreshed
		if !candidate.MessageID.Valid || strings.TrimSpace(candidate.MessageID.String) == "" {
			wake, wakeErr := queries.GetUndeliveredWakeForRoutineRun(ctx, store.GetUndeliveredWakeForRoutineRunParams{
				TenantID:     record.TenantID,
				RoomID:       record.RoomID,
				RoutineID:    record.ID,
				RoutineRunID: candidate.ID,
			})
			if errors.Is(wakeErr, pgx.ErrNoRows) {
				// Wake disappeared without attaching a message; start a fresh run.
				return EventListenerTriggerResult{}, false, nil
			}
			if wakeErr != nil {
				return EventListenerTriggerResult{}, false, wakeErr
			}
			lockedRun, lockErr := queries.LockRoutineRunForUpdate(ctx, store.LockRoutineRunForUpdateParams{
				ID: candidate.ID, RoutineID: record.ID, TenantID: record.TenantID, RoomID: record.RoomID,
			})
			if errors.Is(lockErr, pgx.ErrNoRows) {
				return EventListenerTriggerResult{}, false, nil
			}
			if lockErr != nil {
				return EventListenerTriggerResult{}, false, lockErr
			}
			if lockedRun.Status != RunStatusRunning || lockedRun.CancellationRequestedAt.Valid {
				return EventListenerTriggerResult{}, false, nil
			}
			if int(lockedRun.FoldedEventCount) >= MaxFoldedEventsPerRun {
				return recordFoldCapReachedTx(ctx, queries, record, lockedRun, foldKey, payloadSummary, now)
			}
			nextCount := int(lockedRun.FoldedEventCount) + 1
			foldedBlock := FormatEventListenerContext(event, matchedRule, now, nextCount)
			combinedBody := appendPendingWakeFoldedContext(wake.Body, foldedBlock)
			updatedRows, updErr := queries.UpdateUndeliveredWakeBody(ctx, store.UpdateUndeliveredWakeBodyParams{
				Body: combinedBody,
				ID:   wake.ID,
			})
			if updErr != nil {
				return EventListenerTriggerResult{}, false, updErr
			}
			if updatedRows == 0 {
				return EventListenerTriggerResult{}, false, nil
			}
			fireDetail := formatEventListenerFireDetail(event, matchedRule, nextCount)
			updatedRun, incErr := queries.IncrementRoutineRunFoldedEventCount(ctx, store.IncrementRoutineRunFoldedEventCountParams{
				Summary:   truncateRunText(fireDetail, maxRunSummaryRunes),
				ID:        lockedRun.ID,
				RoutineID: record.ID,
				TenantID:  record.TenantID,
			})
			if errors.Is(incErr, pgx.ErrNoRows) {
				return recordFoldCapReachedTx(ctx, queries, record, lockedRun, foldKey, payloadSummary, now)
			}
			if incErr != nil {
				return EventListenerTriggerResult{}, false, incErr
			}
			if err := queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
				ID:             record.ID,
				LastFireStatus: "event_triggered",
				LastFireAt:     requiredTimestamptz(now),
				LastFireDetail: fireDetail,
			}); err != nil {
				return EventListenerTriggerResult{}, false, err
			}
			seq, err := appendChangedWithName(ctx, queries, Authority{
				TenantID: record.TenantID, RoomID: record.RoomID, ActorID: record.CreatedByActorID,
			}, record.ID, "updated", record.Revision, record.Name)
			if err != nil {
				return EventListenerTriggerResult{}, false, err
			}
			return EventListenerTriggerResult{
				RoutineID:        record.ID,
				RoomID:           record.RoomID,
				RunID:            updatedRun.ID,
				RoomSeq:          seq,
				Folded:           true,
				FoldedEventCount: int(updatedRun.FoldedEventCount),
			}, true, nil
		}
	}

	// Path B: Delivered trigger message (or active RunSessionID). Acquire locks
	// strictly in CancelRun's canonical order:
	//   agent_execution_contexts (asc) -> agent_local_runs -> routine_runs.
	contextKeys, err := queries.ListMetaContextKeysForRoutineCancel(ctx, store.ListMetaContextKeysForRoutineCancelParams{
		TenantID:     record.TenantID,
		RunSessionID: candidate.RunSessionID,
		MessageID:    candidate.MessageID,
	})
	if err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	if len(contextKeys) > 0 {
		if _, err := queries.LockAgentExecutionContextsForUpdate(ctx, contextKeys); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
	}

	localRun, localErr := queries.GetRoutineRunActiveLocalRun(ctx, store.GetRoutineRunActiveLocalRunParams{
		TenantID:     record.TenantID,
		RunSessionID: candidate.RunSessionID,
		MessageID:    candidate.MessageID,
	})
	if localErr != nil && !errors.Is(localErr, pgx.ErrNoRows) {
		return EventListenerTriggerResult{}, false, localErr
	}
	if localErr == nil {
		lockedLocal, lockLocalErr := queries.LockRoutineLocalRunForUpdate(ctx, store.LockRoutineLocalRunForUpdateParams{
			RunID:      localRun.RunID,
			ContextKey: localRun.ContextKey,
		})
		if lockLocalErr != nil && !errors.Is(lockLocalErr, pgx.ErrNoRows) {
			return EventListenerTriggerResult{}, false, lockLocalErr
		}
		if lockLocalErr == nil {
			switch lockedLocal.Status {
			case "succeeded", "failed", "canceled":
				// Underlying Agent run already finished; synchronize terminal
				// status and start a fresh Run for the new event.
				errMsg := agentruntimestate.PublicRoutineRunErrorFromTerminal(lockedLocal.Status, lockedLocal.Terminal)
				_, _ = queries.UpdateRoutineRunTerminal(ctx, store.UpdateRoutineRunTerminalParams{
					Status:       lockedLocal.Status,
					FinishedAt:   requiredTimestamptz(now),
					Summary:      "underlying run " + lockedLocal.Status,
					ErrorMessage: errMsg,
					ID:           candidate.ID,
					RoutineID:    record.ID,
					TenantID:     record.TenantID,
				})
				return EventListenerTriggerResult{}, false, nil
			default:
				if lockedLocal.CancellationRequested {
					return EventListenerTriggerResult{}, false, nil
				}
			}
		}
	}

	lockedRun, lockErr := queries.LockRoutineRunForUpdate(ctx, store.LockRoutineRunForUpdateParams{
		ID: candidate.ID, RoutineID: record.ID, TenantID: record.TenantID, RoomID: record.RoomID,
	})
	if errors.Is(lockErr, pgx.ErrNoRows) {
		return EventListenerTriggerResult{}, false, nil
	}
	if lockErr != nil {
		return EventListenerTriggerResult{}, false, lockErr
	}
	if lockedRun.Status != RunStatusRunning || lockedRun.CancellationRequestedAt.Valid {
		return EventListenerTriggerResult{}, false, nil
	}
	if lockedRun.MessageID.Valid && strings.TrimSpace(lockedRun.MessageID.String) != "" {
		canceled, cancelCheckErr := queries.RoutineRunMessageCancellationExists(ctx, store.RoutineRunMessageCancellationExistsParams{
			MessageID: lockedRun.MessageID.String,
			TenantID:  record.TenantID,
		})
		if cancelCheckErr != nil {
			return EventListenerTriggerResult{}, false, cancelCheckErr
		}
		if canceled {
			return EventListenerTriggerResult{}, false, nil
		}
	}

	if int(lockedRun.FoldedEventCount) >= MaxFoldedEventsPerRun {
		return recordFoldCapReachedTx(ctx, queries, record, lockedRun, foldKey, payloadSummary, now)
	}

	nextCount := int(lockedRun.FoldedEventCount) + 1
	fireDetail := formatEventListenerFireDetail(event, matchedRule, nextCount)
	updatedRun, incErr := queries.IncrementRoutineRunFoldedEventCount(ctx, store.IncrementRoutineRunFoldedEventCountParams{
		Summary:   truncateRunText(fireDetail, maxRunSummaryRunes),
		ID:        lockedRun.ID,
		RoutineID: record.ID,
		TenantID:  record.TenantID,
	})
	if errors.Is(incErr, pgx.ErrNoRows) {
		return recordFoldCapReachedTx(ctx, queries, record, lockedRun, foldKey, payloadSummary, now)
	}
	if incErr != nil {
		return EventListenerTriggerResult{}, false, incErr
	}

	targetRoomID := record.RoomID
	replyToID := ""
	if lockedRun.MessageID.Valid && strings.TrimSpace(lockedRun.MessageID.String) != "" {
		msgID := strings.TrimSpace(lockedRun.MessageID.String)
		replyToID = msgID
		if msgRoomID, roomErr := queries.GetMessageRoomIDByID(ctx, store.GetMessageRoomIDByIDParams{
			ID:       msgID,
			TenantID: record.TenantID,
		}); roomErr == nil && strings.TrimSpace(msgRoomID) != "" {
			targetRoomID = strings.TrimSpace(msgRoomID)
		} else if roomErr != nil && !errors.Is(roomErr, pgx.ErrNoRows) {
			return EventListenerTriggerResult{}, false, roomErr
		}
	}

	// Deliver the folded event as a queued hidden follow-up into the running
	// execution's Room/Thread (never DeliveryMode="steer", which is forbidden
	// for external triggers).
	msgID, err := deliverFoldedEventFollowUpTx(ctx, queries, record, targetRoomID, replyToID, event, matchedRule, now, int(updatedRun.FoldedEventCount))
	if err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	if err := queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
		ID:             record.ID,
		LastFireStatus: "event_triggered",
		LastFireAt:     requiredTimestamptz(now),
		LastFireDetail: fireDetail,
	}); err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	seq, err := appendChangedWithName(ctx, queries, Authority{
		TenantID: record.TenantID, RoomID: record.RoomID, ActorID: record.CreatedByActorID,
	}, record.ID, "updated", record.Revision, record.Name)
	if err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	return EventListenerTriggerResult{
		RoutineID:        record.ID,
		RoomID:           targetRoomID,
		RunID:            updatedRun.ID,
		MessageID:        msgID,
		RoomSeq:          seq,
		Folded:           true,
		FoldedEventCount: int(updatedRun.FoldedEventCount),
	}, true, nil
}

func recordFoldCapReachedTx(
	ctx context.Context,
	queries *store.Queries,
	record store.RoomReminder,
	running store.RoutineRun,
	foldKey string,
	payloadSummary string,
	now time.Time,
) (EventListenerTriggerResult, bool, error) {
	detail := formatFireDetail(fmt.Sprintf("fold limit (%d) reached for running execution %s", MaxFoldedEventsPerRun, running.ID))
	skipRun, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
		Record:                record,
		TriggerKind:           RunTriggerEventListener,
		Status:                RunStatusSkippedOverlap,
		StartedAt:             now,
		FinishedAt:            &now,
		Summary:               detail,
		TriggerPayloadSummary: payloadSummary,
		FoldKey:               foldKey,
	})
	if err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	if err := queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
		ID:             record.ID,
		LastFireStatus: "skipped_overlap",
		LastFireAt:     requiredTimestamptz(now),
		LastFireDetail: detail,
	}); err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	return EventListenerTriggerResult{
		RoutineID:        record.ID,
		RoomID:           record.RoomID,
		RunID:            skipRun.ID,
		Folded:           false,
		FoldedEventCount: int(running.FoldedEventCount),
		FoldCapReached:   true,
	}, true, nil
}

func deliverFoldedEventFollowUpTx(
	ctx context.Context,
	queries *store.Queries,
	record store.RoomReminder,
	targetRoomID string,
	replyToMessageID string,
	event EventListenerEvent,
	matchedRule EventRule,
	now time.Time,
	foldCount int,
) (string, error) {
	creator, err := loadReminderCreator(ctx, queries, record)
	if err != nil {
		return "", err
	}
	mention, _ := resolveFireMention(ctx, queries, record)
	author, err := routineMessageAuthor(ctx, queries, record, creator, mention)
	if err != nil {
		return "", err
	}
	foldedContext := FormatEventListenerContext(event, matchedRule, now, foldCount)
	body := fmt.Sprintf("Follow-up event folded into running automation %q (#%d).\n%s", record.Name, foldCount, foldedContext)
	content, err := fireContent(scheduleLabel(record.Name), body, mention)
	if err != nil {
		return "", err
	}
	draft := messagecreation.Draft{
		TenantID:         record.TenantID,
		RoomID:           targetRoomID,
		Author:           author,
		Content:          content,
		Kind:             "conversation",
		DeliveryMode:     "queue",
		ReplyToMessageID: replyToMessageID,
		ExternalTrigger:  true,
	}
	if mention != nil {
		draft.Kind = "agent_runtime"
		draft.FiredRoutine = firedRoutineOrigin(record)
	}
	created, err := messagecreation.Create(ctx, queries, draft)
	if err != nil {
		return "", err
	}
	return created.Message.ID, nil
}

func appendPendingWakeFoldedContext(existingBody, foldedBlock string) string {
	combined := existingBody + "\n\n" + foldedBlock
	if utf8.RuneCountInString(combined) <= maxPendingWakeBodyRunes {
		return combined
	}
	// Preserve the existing body intact up to budget and append a compact
	// note so we never split an open <untrusted_event> fence across truncation.
	const note = "\n\n[Additional folded follow-up event truncated to fit quiet-wake buffer]"
	if utf8.RuneCountInString(existingBody)+utf8.RuneCountInString(note) <= maxPendingWakeBodyRunes {
		return existingBody + note
	}
	return existingBody
}

func formatEventListenerFireDetail(ev EventListenerEvent, rule EventRule, foldCount int) string {
	displaySubject := sanitizeRunSubject(ev.Subject, ev.WebhookEndpointID)
	if displaySubject == "" && strings.TrimSpace(ev.Subject) != "" {
		displaySubject = "[redacted]"
	}
	label := rule.Source + "." + rule.Event
	if displaySubject != "" {
		label += " " + displaySubject
	}
	if foldCount > 0 {
		return formatFireDetail(fmt.Sprintf("folded #%d %s", foldCount, label))
	}
	return formatFireDetail("matched " + label)
}
