package reminder

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func normalizeStableEventID(id string) string {
	id = strings.TrimSpace(id)
	clean := strings.ToValidUTF8(strings.ReplaceAll(id, "\x00", ""), "")
	if clean != id || utf8.RuneCountInString(clean) > 512 {
		return fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(id)))
	}
	return clean
}

const (
	maxPendingWakeBodyRunes = 19500

	eventListenerDispositionDelivered       = "delivered"
	eventListenerDispositionFolded          = "folded"
	eventListenerDispositionSkippedInactive = "skipped_inactive"
	eventListenerDispositionSkippedOverlap  = "skipped_overlap"
)

// verifyEventListenerCreatorMatchesOwnerTx enforces that converting a Routine
// into an event_listener binds event_owner_actor_id only to the Routine's own
// Human creator or the active Human Sponsor of its active creator Agent,
// matching ListActiveEventListenerReminders / LockActiveEventListenerReminder.
func verifyEventListenerCreatorMatchesOwnerTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, createdByActorID, ownerActorID string,
) error {
	return verifyEventCreatorMatchesOwnerTx(ctx, queries, tenantID, createdByActorID, ownerActorID)
}

func isEventAuthorityRevoked(err error) bool {
	return errors.Is(err, ErrGrantRevoked) ||
		errors.Is(err, ErrComputerRemoved) ||
		errors.Is(err, ErrWebhookRevoked)
}

func validateEventListenerAuthority(ev EventListenerEvent) error {
	count := 0
	if ev.Grant != nil {
		count++
	}
	if strings.TrimSpace(ev.ComputerID) != "" {
		count++
	}
	if strings.TrimSpace(ev.WebhookEndpointID) != "" {
		count++
	}
	if count == 0 {
		return ErrGrantRevoked
	}
	if count > 1 {
		return ErrInvalid
	}
	return nil
}

func verifyEventListenerAuthorityTx(
	ctx context.Context,
	queries *store.Queries,
	ev EventListenerEvent,
	roomID string,
	lockWebhook bool,
) error {
	if compID := strings.TrimSpace(ev.ComputerID); compID != "" {
		return CheckComputer(ctx, queries, ev.TenantID, ev.OwnerActorID, compID)
	}
	if hookID := strings.TrimSpace(ev.WebhookEndpointID); hookID != "" {
		if lockWebhook {
			return CheckWebhookEndpointLocked(ctx, queries, ev.TenantID, ev.OwnerActorID, hookID)
		}
		return CheckWebhookEndpoint(ctx, queries, ev.TenantID, ev.OwnerActorID, hookID)
	}
	if ev.Grant == nil || ev.Grant.TenantID != ev.TenantID {
		return ErrGrantRevoked
	}
	if err := ev.Grant.CheckForOwner(ctx, queries, ev.OwnerActorID); err != nil {
		return err
	}
	if roomID != "" {
		room, ok, err := AnotherMeRoom(ctx, queries, ev.TenantID, roomID)
		if err != nil {
			return err
		}
		if ok && room.AgentActorID != ev.Grant.AgentActorID {
			return ErrGrantRevoked
		}
	}
	return nil
}

// TriggerEventListeners evaluates all active persistent `event_listener`
// Routines strictly owned by event.OwnerActorID in event.TenantID.
// Matching events either fold into an in-flight queued RoutineRun sharing the
// same (routine_id, fold_key) up to MaxFoldedEventsPerRun (20), record a
// throttled skipped_overlap row when capped, or start a fresh tracked run.
func (s *Service) TriggerEventListeners(ctx context.Context, event EventListenerEvent) ([]EventListenerTriggerResult, error) {
	source := strings.ToLower(strings.TrimSpace(event.Source))
	if strings.TrimSpace(event.TenantID) == "" || strings.TrimSpace(event.OwnerActorID) == "" || source == "" {
		return nil, nil
	}
	event.Source = source
	if err := validateEventListenerAuthority(event); err != nil {
		return nil, err
	}
	queries := store.New(s.pool)
	if err := verifyEventListenerAuthorityTx(ctx, queries, event, "", false); err != nil {
		return nil, err
	}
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
			if isEventAuthorityRevoked(fireErr) {
				return results, fireErr
			}
			errs = append(errs, fireErr)
			continue
		}
		if handled {
			results = append(results, res)
		}
	}
	return results, errors.Join(errs...)
}

func identityProvidersForSource(source string) []string {
	switch strings.ToLower(strings.TrimSpace(source)) {
	case "github":
		return []string{"github"}
	case "slack":
		return []string{"slack"}
	case "linear":
		return []string{"linear"}
	case "gmail":
		return []string{"gmail"}
	case "outlook":
		return []string{"outlook"}
	case "feishu_mail":
		return []string{"feishu_mail"}
	case "calendar":
		return []string{"google_calendar", "gcal", "outlook_calendar", "outlook"}
	default:
		return nil
	}
}

func loadOwnerExternalIdentities(
	ctx context.Context,
	queries *store.Queries,
	tenantID, ownerActorID, source string,
) ([]OwnerExternalIdentity, error) {
	providers := identityProvidersForSource(source)
	if len(providers) == 0 {
		return nil, nil
	}
	rows, err := queries.ListOwnerExternalIdentitiesForSource(ctx, store.ListOwnerExternalIdentitiesForSourceParams{
		OwnerActorID: ownerActorID,
		TenantID:     tenantID,
		Providers:    providers,
	})
	if err != nil {
		return nil, err
	}
	out := make([]OwnerExternalIdentity, 0, len(rows))
	for _, row := range rows {
		out = append(out, OwnerExternalIdentity{
			Provider:      row.Provider,
			ConnectionID:  row.ConnectionID,
			WorkspaceID:   row.WorkspaceID,
			RemoteUserID:  row.ExternalUserID,
			IdentityLabel: row.IdentityLabel,
			PrincipalKey:  row.PrincipalKey,
			BotID:         row.BotID,
			BotHandle:     row.BotHandle,
			AntiSelfOnly:  row.AntiSelfOnly,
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
//	  -> external authority checks (FOR SHARE)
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
	event.EventID = normalizeStableEventID(event.EventID)
	foldKey := DeriveEventFoldKey(event)
	sourceScope := eventListenerSourceScope(event)
	stableEventID := event.EventID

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

	// 2. Lock the routine row FOR NO KEY UPDATE and re-verify ownership,
	// authority, and rules under lock.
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
	if !record.EventOwnerActorID.Valid || record.EventOwnerActorID.String != event.OwnerActorID {
		return EventListenerTriggerResult{}, false, nil
	}
	if err := verifyEventListenerAuthorityTx(ctx, queries, event, record.RoomID, true); err != nil {
		return EventListenerTriggerResult{}, false, err
	}

	rules := unmarshalEventRules(record.EventRules)
	matchedRule, matched := MatchEventRules(rules, event, ownerIdentities)
	if !matched {
		return EventListenerTriggerResult{}, false, nil
	}

	// 2b. Transactional idempotency receipt: if an earlier attempt committed
	// this listener before a sibling listener failed and triggered retry,
	// return idempotently without re-firing or re-folding.
	hasReceipt := false
	if stableEventID != "" {
		_, recErr := queries.InsertRoutineEventListenerReceipt(ctx, store.InsertRoutineEventListenerReceiptParams{
			TenantID:      event.TenantID,
			RoutineID:     record.ID,
			SourceScope:   sourceScope,
			StableEventID: stableEventID,
		})
		if errors.Is(recErr, pgx.ErrNoRows) {
			existing, getErr := queries.GetRoutineEventListenerReceipt(ctx, store.GetRoutineEventListenerReceiptParams{
				RoutineID:     record.ID,
				SourceScope:   sourceScope,
				StableEventID: stableEventID,
			})
			if getErr != nil {
				return EventListenerTriggerResult{}, false, getErr
			}
			replayed := EventListenerTriggerResult{
				RoutineID:        record.ID,
				RoomID:           record.RoomID,
				AlreadyProcessed: true,
			}
			switch existing.Disposition {
			case eventListenerDispositionSkippedOverlap:
				replayed.Skipped = true
				replayed.FoldCapReached = true
			case eventListenerDispositionSkippedInactive:
				replayed.Skipped = true
			}
			return replayed, true, nil
		}
		if recErr != nil {
			return EventListenerTriggerResult{}, false, recErr
		}
		hasReceipt = true
	}

	updateReceipt := func(runID string, folded bool, disposition string) error {
		if !hasReceipt {
			return nil
		}
		return queries.UpdateRoutineEventListenerReceipt(ctx, store.UpdateRoutineEventListenerReceiptParams{
			RoutineRunID:  optionalNonEmptyText(runID),
			Folded:        folded,
			Disposition:   disposition,
			RoutineID:     record.ID,
			SourceScope:   sourceScope,
			StableEventID: stableEventID,
		})
	}

	now := s.currentTime()
	payloadSummary := projectEventListenerTriggerPayloadSummary(event, matchedRule)

	// Skip firing when an enclosing Ops Canvas Project Context Zone owned by
	// this routine's human owner is paused.
	zoneAgentID := strings.TrimSpace(record.TemplateAgentActorID.String)
	if zoneAgentID == "" {
		zoneAgentID = strings.TrimSpace(record.MentionActorID.String)
	}
	ownerAccountID := resolveRoutineOwnerAccountID(ctx, queries, record)
	if zonePaused, pauseReason := s.isRoutinePausedByZone(ctx, record.TenantID, ownerAccountID, record.RoomID, zoneAgentID); zonePaused {
		detail := formatFireDetail(pauseReason)
		if detail == "" {
			detail = "paused by project context zone"
		}
		if err := recordReminderFireOutcomeTx(ctx, queries, record.ID, "skipped_inactive", now, detail); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
		skipRun, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
			Record:                record,
			TriggerKind:           RunTriggerEventListener,
			Status:                RunStatusSkippedInactive,
			StartedAt:             now,
			FinishedAt:            &now,
			Summary:               detail,
			TriggerPayloadSummary: payloadSummary,
			FoldKey:               foldKey,
		})
		if err != nil {
			return EventListenerTriggerResult{}, false, err
		}
		if err := updateReceipt(skipRun.ID, false, eventListenerDispositionSkippedInactive); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
		if err := tx.Commit(ctx); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
		return EventListenerTriggerResult{
			RoutineID: record.ID,
			RoomID:    record.RoomID,
			RunID:     skipRun.ID,
			Skipped:   true,
		}, true, nil
	}

	status, err := templateAgentStatus(ctx, queries, record)
	if err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	if status != "active" {
		if err := recordReminderFireOutcomeTx(ctx, queries, record.ID, "skipped_inactive", now, ""); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
		skipRun, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
			Record:                record,
			TriggerKind:           RunTriggerEventListener,
			Status:                RunStatusSkippedInactive,
			StartedAt:             now,
			FinishedAt:            &now,
			Summary:               "bound agent is inactive",
			TriggerPayloadSummary: payloadSummary,
			FoldKey:               foldKey,
		})
		if err != nil {
			return EventListenerTriggerResult{}, false, err
		}
		if err := updateReceipt(skipRun.ID, false, eventListenerDispositionSkippedInactive); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
		if err := tx.Commit(ctx); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
		return EventListenerTriggerResult{
			RoutineID: record.ID,
			RoomID:    record.RoomID,
			RunID:     skipRun.ID,
			Skipped:   true,
		}, true, nil
	}

	// 3. In-flight Event Folding: check for an active foldable execution sharing
	// the same (routine_id, fold_key, routine_revision).
	if foldKey != "" {
		res, foldedOrCapped, foldErr := s.tryFoldIntoRunningRunTx(ctx, tx, queries, record, event, matchedRule, foldKey, payloadSummary, now)
		if foldErr != nil {
			return EventListenerTriggerResult{}, false, foldErr
		}
		if foldedOrCapped {
			disposition := eventListenerDispositionFolded
			if res.Skipped {
				disposition = eventListenerDispositionSkippedOverlap
			}
			if err := updateReceipt(res.RunID, res.Folded, disposition); err != nil {
				return EventListenerTriggerResult{}, false, err
			}
			if err := tx.Commit(ctx); err != nil {
				return EventListenerTriggerResult{}, false, err
			}
			return res, true, nil
		}
	}

	// 4. Start a fresh tracked running execution.
	fireDetail := formatEventListenerFireDetail(event, matchedRule, 0)
	runRecord, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
		Record:                record,
		TriggerKind:           RunTriggerEventListener,
		Status:                RunStatusRunning,
		StartedAt:             now,
		Summary:               fireDetail,
		TriggerPayloadSummary: payloadSummary,
		FoldKey:               foldKey,
		WebhookEndpointID:     event.WebhookEndpointID,
	})
	if err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	extra := FormatEventListenerContext(event, matchedRule, now, 0)
	delivery, err := deliverReminderDetailed(ctx, tx, queries, record, true, extra, true, deliveryAuthority{
		Grant:             event.Grant,
		ComputerID:        event.ComputerID,
		WebhookEndpointID: event.WebhookEndpointID,
		FoldKey:           foldKey,
		IsEventTrigger:    true,
	}, runRecord.ID)
	if err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	runSummary := fireDetail
	if delivery.FallbackNote != "" {
		runSummary = formatFireDetail(runSummary + "; " + delivery.FallbackNote)
	}
	finalRunStatus, finalizeErr := finalizeRoutineRunDeliveryTx(ctx, queries, runRecord, delivery, now, runSummary)
	if finalizeErr != nil {
		return EventListenerTriggerResult{}, false, finalizeErr
	}
	if err := recordReminderFireOutcomeTx(ctx, queries, record.ID, "event_triggered", now, runSummary); err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	if err := updateReceipt(runRecord.ID, false, eventListenerDispositionDelivered); err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	if finalRunStatus != RunStatusRunning {
		s.notifyRoutineRunSettled(ctx, record.TenantID, record.ID, finalRunStatus)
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
	_ pgx.Tx,
	queries *store.Queries,
	record store.RoomReminder,
	event EventListenerEvent,
	matchedRule EventRule,
	foldKey string,
	payloadSummary string,
	now time.Time,
) (EventListenerTriggerResult, bool, error) {
	// Read unlocked first so we preserve canonical lock ordering across all
	// candidate running runs matching this exact routine delivery revision:
	//   proactive_pending_wakes -> agent_execution_contexts (asc)
	//   -> agent_local_runs -> routine_runs.
	candidates, err := queries.ListRunningRoutineRunsByFoldKey(ctx, store.ListRunningRoutineRunsByFoldKeyParams{
		RoutineID:       record.ID,
		TenantID:        record.TenantID,
		FoldKey:         foldKey,
		RoutineRevision: record.Revision,
	})
	if err != nil || len(candidates) == 0 {
		return EventListenerTriggerResult{}, false, err
	}
	currentMention, _ := resolveFireMention(ctx, queries, record)
	expectedFiredInstruction := firedRoutineOrigin(record).Instruction

	needsWakeLock := false
	contextKeySet := make(map[string]struct{})
	for _, cand := range candidates {
		if !cand.MessageID.Valid || strings.TrimSpace(cand.MessageID.String) == "" {
			needsWakeLock = true
		}
		keys, keyErr := queries.ListMetaContextKeysForRoutineCancel(ctx, store.ListMetaContextKeysForRoutineCancelParams{
			TenantID:     record.TenantID,
			RunSessionID: cand.RunSessionID,
			MessageID:    cand.MessageID,
			RoutineRunID: pgtype.Text{String: cand.ID, Valid: true},
		})
		if keyErr != nil {
			return EventListenerTriggerResult{}, false, keyErr
		}
		for _, k := range keys {
			contextKeySet[k] = struct{}{}
		}
	}

	if needsWakeLock {
		if err := queries.LockRoomPendingWakes(ctx, record.RoomID); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
	}
	if len(contextKeySet) > 0 {
		sortedKeys := make([]string, 0, len(contextKeySet))
		for k := range contextKeySet {
			sortedKeys = append(sortedKeys, k)
		}
		slices.Sort(sortedKeys)
		if _, err := queries.LockAgentExecutionContextsForUpdate(ctx, sortedKeys); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
	}

	for _, candidate := range candidates {
		// Path A: Quiet-wake queue (no MessageID yet).
		if !candidate.MessageID.Valid || strings.TrimSpace(candidate.MessageID.String) == "" {
			refreshed, getErr := queries.GetRoutineRun(ctx, store.GetRoutineRunParams{
				ID: candidate.ID, RoutineID: record.ID, TenantID: record.TenantID, RoomID: record.RoomID,
			})
			if errors.Is(getErr, pgx.ErrNoRows) || (getErr == nil && refreshed.Status != RunStatusRunning) {
				continue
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
					continue
				}
				if wakeErr != nil {
					return EventListenerTriggerResult{}, false, wakeErr
				}
				authorized, authErr := CheckPendingWakeAuthorized(ctx, queries, wake)
				if authErr != nil {
					return EventListenerTriggerResult{}, false, authErr
				}
				if !authorized {
					continue
				}
				// Verify the queued wake still matches the current routine
				// delivery target and origin instruction before folding into it.
				if currentMention == nil || wake.AgentActorID != currentMention.ID ||
					!wake.FiredRoutineInstruction.Valid || wake.FiredRoutineInstruction.String != expectedFiredInstruction {
					continue
				}
				lockedRun, foundLocked, lockErr := lockRoutineRunRowTx(ctx, queries, record, candidate.ID)
				if lockErr != nil {
					return EventListenerTriggerResult{}, false, lockErr
				}
				if !foundLocked || lockedRun.Status != RunStatusRunning || lockedRun.CancellationRequestedAt.Valid ||
					!lockedRun.RoutineRevision.Valid || lockedRun.RoutineRevision.Int64 != record.Revision {
					continue
				}
				if int(lockedRun.FoldedEventCount) >= MaxFoldedEventsPerRun {
					reason := fmt.Sprintf("fold limit (%d) reached for running execution %s", MaxFoldedEventsPerRun, lockedRun.ID)
					return recordFoldSkipTx(ctx, queries, record, lockedRun, foldKey, payloadSummary, now, reason)
				}
				nextCount := int(lockedRun.FoldedEventCount) + 1
				combinedBody, fits := appendPendingWakeFoldedContext(wake.Body, event, matchedRule, now, nextCount)
				if !fits {
					reason := fmt.Sprintf("quiet-wake buffer capacity reached for running execution %s", lockedRun.ID)
					return recordFoldSkipTx(ctx, queries, record, lockedRun, foldKey, payloadSummary, now, reason)
				}
				updatedRows, updErr := queries.UpdateUndeliveredWakeBody(ctx, store.UpdateUndeliveredWakeBodyParams{
					Body: combinedBody,
					ID:   wake.ID,
				})
				if updErr != nil {
					return EventListenerTriggerResult{}, false, updErr
				}
				if updatedRows == 0 {
					continue
				}
				fireDetail := formatEventListenerFireDetail(event, matchedRule, nextCount)
				updatedRun, incErr := queries.IncrementRoutineRunFoldedEventCount(ctx, store.IncrementRoutineRunFoldedEventCountParams{
					Summary:           truncateRunText(fireDetail, maxRunSummaryRunes),
					WebhookEndpointID: optionalNonEmptyText(event.WebhookEndpointID),
					ID:                lockedRun.ID,
					RoutineID:         record.ID,
					TenantID:          record.TenantID,
					RoutineRevision:   record.Revision,
				})
				if errors.Is(incErr, pgx.ErrNoRows) {
					reason := fmt.Sprintf("fold limit (%d) reached for running execution %s", MaxFoldedEventsPerRun, lockedRun.ID)
					return recordFoldSkipTx(ctx, queries, record, lockedRun, foldKey, payloadSummary, now, reason)
				}
				if incErr != nil {
					return EventListenerTriggerResult{}, false, incErr
				}
				if err := recordReminderFireOutcomeTx(ctx, queries, record.ID, "event_triggered", now, fireDetail); err != nil {
					return EventListenerTriggerResult{}, false, err
				}
				seq, err := appendChangedWithName(ctx, queries, authorityForReminderRecord(record), record.ID, "updated", record.Revision, record.Name)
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

		// Path B: Delivered trigger message (or active RunSessionID).
		// Only fold into an active agent execution when the current target Agent
		// still resolves and matches the queued LocalRun's Agent.
		if currentMention == nil {
			continue
		}
		localRun, hasLocalRun, localErr := getRoutineRunActiveLocalRunTx(
			ctx,
			queries,
			record.TenantID,
			pgtype.Text{String: candidate.ID, Valid: true},
			candidate.RunSessionID,
			candidate.MessageID,
		)
		if localErr != nil {
			return EventListenerTriggerResult{}, false, localErr
		}
		if hasLocalRun {
			if localRun.AgentActorID != currentMention.ID {
				continue
			}
			localRow, foundLocal, err := lockRoutineLocalRunTx(ctx, queries, localRun)
			if err != nil {
				return EventListenerTriggerResult{}, false, err
			}
			if foundLocal {
				switch localRow.Status {
				case "succeeded", "failed", "canceled":
					// Underlying Agent run already finished; synchronize terminal
					// status and continue scanning or start a fresh run.
					errMsg := agentruntimestate.PublicRoutineRunErrorFromTerminal(localRow.Status, localRow.Terminal)
					_, _ = queries.UpdateRoutineRunTerminal(ctx, store.UpdateRoutineRunTerminalParams{
						Status:       localRow.Status,
						FinishedAt:   requiredTimestamptz(now),
						Summary:      "underlying run " + localRow.Status,
						ErrorMessage: errMsg,
						ID:           candidate.ID,
						RoutineID:    record.ID,
						TenantID:     record.TenantID,
					})
					continue
				case "running":
					// External triggers cannot steer an already-running LocalRun.
					// Never write an orphaned follow-up message attached to this
					// run; let a newer queued follow-up run (if any) fold it or
					// spawn a fresh tracked routine_run with its own queued LocalRun.
					continue
				case "queued":
					if localRow.CancellationRequested {
						continue
					}
				default:
					continue
				}
			}
		}

		lockedRun, foundLocked, lockErr := lockRoutineRunRowTx(ctx, queries, record, candidate.ID)
		if lockErr != nil {
			return EventListenerTriggerResult{}, false, lockErr
		}
		if !foundLocked || lockedRun.Status != RunStatusRunning || lockedRun.CancellationRequestedAt.Valid ||
			!lockedRun.RoutineRevision.Valid || lockedRun.RoutineRevision.Int64 != record.Revision {
			continue
		}
		msgIDs, msgErr := collectRoutineRunMessageIDsTx(ctx, queries, record.TenantID, lockedRun)
		if msgErr != nil {
			return EventListenerTriggerResult{}, false, msgErr
		}
		canceledAny := false
		for _, mid := range msgIDs {
			canceled, cancelCheckErr := queries.RoutineRunMessageCancellationExists(ctx, store.RoutineRunMessageCancellationExistsParams{
				MessageID: mid,
				TenantID:  record.TenantID,
			})
			if cancelCheckErr != nil {
				return EventListenerTriggerResult{}, false, cancelCheckErr
			}
			if canceled {
				canceledAny = true
				break
			}
		}
		if canceledAny {
			continue
		}

		if int(lockedRun.FoldedEventCount) >= MaxFoldedEventsPerRun {
			reason := fmt.Sprintf("fold limit (%d) reached for running execution %s", MaxFoldedEventsPerRun, lockedRun.ID)
			return recordFoldSkipTx(ctx, queries, record, lockedRun, foldKey, payloadSummary, now, reason)
		}

		nextCount := int(lockedRun.FoldedEventCount) + 1
		fireDetail := formatEventListenerFireDetail(event, matchedRule, nextCount)
		updatedRun, incErr := queries.IncrementRoutineRunFoldedEventCount(ctx, store.IncrementRoutineRunFoldedEventCountParams{
			Summary:           truncateRunText(fireDetail, maxRunSummaryRunes),
			WebhookEndpointID: optionalNonEmptyText(event.WebhookEndpointID),
			ID:                lockedRun.ID,
			RoutineID:         record.ID,
			TenantID:          record.TenantID,
			RoutineRevision:   record.Revision,
		})
		if errors.Is(incErr, pgx.ErrNoRows) {
			reason := fmt.Sprintf("fold limit (%d) reached for running execution %s", MaxFoldedEventsPerRun, lockedRun.ID)
			return recordFoldSkipTx(ctx, queries, record, lockedRun, foldKey, payloadSummary, now, reason)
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

		// Deliver the folded event as a queued hidden follow-up into the queued
		// execution's Room/Thread and record it in routine_run_messages with
		// (updatedRun.ID, foldKey) so place_agent_inbox_input coalesces it into
		// that exact queued LocalRun and CancelRun withdraws it atomically.
		msgID, err := deliverFoldedEventFollowUpTx(ctx, queries, record, currentMention, updatedRun.ID, foldKey, targetRoomID, replyToID, event, matchedRule, now, int(updatedRun.FoldedEventCount))
		if err != nil {
			return EventListenerTriggerResult{}, false, err
		}
		if err := recordReminderFireOutcomeTx(ctx, queries, record.ID, "event_triggered", now, fireDetail); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
		seq, err := appendChangedWithName(ctx, queries, authorityForReminderRecord(record), record.ID, "updated", record.Revision, record.Name)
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
	return EventListenerTriggerResult{}, false, nil
}

func recordFoldSkipTx(
	ctx context.Context,
	queries *store.Queries,
	record store.RoomReminder,
	running store.RoutineRun,
	foldKey string,
	payloadSummary string,
	now time.Time,
	reason string,
) (EventListenerTriggerResult, bool, error) {
	alreadySkipped, err := queries.HasFoldCapSkipForActiveRun(ctx, store.HasFoldCapSkipForActiveRunParams{
		RoutineID:          record.ID,
		TenantID:           record.TenantID,
		FoldKey:            foldKey,
		RoutineRevision:    record.Revision,
		ActiveRunStartedAt: running.StartedAt,
	})
	if err != nil {
		return EventListenerTriggerResult{}, false, err
	}
	var skipRunID string
	if !alreadySkipped {
		detail := formatFireDetail(reason)
		skipRun, recErr := recordRoutineRunTx(ctx, queries, routineRunInsert{
			Record:                record,
			TriggerKind:           RunTriggerEventListener,
			Status:                RunStatusSkippedOverlap,
			StartedAt:             now,
			FinishedAt:            &now,
			Summary:               detail,
			TriggerPayloadSummary: payloadSummary,
			FoldKey:               foldKey,
		})
		if recErr != nil {
			return EventListenerTriggerResult{}, false, recErr
		}
		skipRunID = skipRun.ID
		if err := recordReminderFireOutcomeTx(ctx, queries, record.ID, "skipped_overlap", now, detail); err != nil {
			return EventListenerTriggerResult{}, false, err
		}
	}
	return EventListenerTriggerResult{
		RoutineID:        record.ID,
		RoomID:           record.RoomID,
		RunID:            skipRunID,
		Folded:           false,
		FoldedEventCount: int(running.FoldedEventCount),
		FoldCapReached:   true,
		Skipped:          true,
	}, true, nil
}

func deliverFoldedEventFollowUpTx(
	ctx context.Context,
	queries *store.Queries,
	record store.RoomReminder,
	mention *store.Actor,
	routineRunID string,
	foldKey string,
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
	if err := recordRoutineRunMessageTx(ctx, queries, routineRunID, record.TenantID, created.Message.ID, optionalNonEmptyText(foldKey)); err != nil {
		return "", err
	}
	return created.Message.ID, nil
}

func appendPendingWakeFoldedContext(
	existingBody string,
	ev EventListenerEvent,
	rule EventRule,
	receivedAt time.Time,
	foldNumber int,
) (string, bool) {
	const sep = "\n\n"
	remaining := maxPendingWakeBodyRunes - utf8.RuneCountInString(existingBody) - utf8.RuneCountInString(sep)
	if remaining <= 0 {
		return "", false
	}
	if remaining > MaxEventListenerContextRunes {
		remaining = MaxEventListenerContextRunes
	}
	foldedBlock, fits := formatEventListenerContextWithBudget(ev, rule, receivedAt, foldNumber, remaining)
	if !fits {
		return "", false
	}
	return existingBody + sep + foldedBlock, true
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
