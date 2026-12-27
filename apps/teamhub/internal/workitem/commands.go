package workitem

import (
	"context"
	"errors"
	"net/http"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
)

type humanItemCommand struct {
	tx      pgx.Tx
	queries *store.Queries
	actor   store.Actor
	item    store.WorkItem
}

// lockDeliveryScope takes the Work Item's Rooms and then its bound Documents,
// before any Account lock: Rooms -> Documents -> delivery Accounts.
func lockDeliveryScope(ctx context.Context, tx pgx.Tx, queries *store.Queries, item store.WorkItem, extraRoomIDs ...string) error {
	if err := queries.LockWorkItemDeliveryRoomsWithDirect(ctx, store.LockWorkItemDeliveryRoomsWithDirectParams{
		TenantID: item.TenantID, ExtraRoomIds: nonNilStrings(extraRoomIDs), WorkItemID: item.ID,
	}); err != nil {
		return err
	}
	return document.LockTaskBoundDocuments(ctx, tx, item.TenantID, item.ID)
}

// UpdateForHuman updates mutable metadata, snooze timing, waiting metadata, and external links on a Work Item.
func (s *Service) UpdateForHuman(ctx context.Context, accountID, workItemID, key string, input UpdateInput) (Result[Item], error) {
	if containsInvalidText(workItemID) {
		return Result[Item]{}, ErrInvalid
	}
	normalized, err := normalizeUpdate(input)
	if err != nil {
		return Result[Item]{}, err
	}
	operation := "update:" + workItemID
	hash := requestHash(normalized)
	command, err := s.beginHumanItemCommandWithOptions(ctx, accountID, workItemID, normalized.touchesHierarchy())
	if err != nil {
		return Result[Item]{}, err
	}
	defer command.tx.Rollback(ctx)
	if err := idempotency.Lock(ctx, command.tx, idempotency.ActorKey(command.actor.ID, operation, key)); err != nil {
		return Result[Item]{}, err
	}
	if replay, found, err := lookupReplay[Item](ctx, command.tx, command.actor.ID, operation, key, hash); err != nil {
		return Result[Item]{}, err
	} else if found {
		return replay, commitResult(ctx, command.tx, replay)
	}
	if err := lockDeliveryScope(ctx, command.tx, command.queries, command.item); err != nil {
		return Result[Item]{}, err
	}
	if command.item.Version != normalized.ExpectedVersion {
		return Result[Item]{}, ErrConflict
	}
	var affectedReferenceAgentIDs []string
	if normalized.ReferencedActorIDs != nil {
		previous, listErr := command.queries.ListWorkItemDescriptionReferencesByItems(ctx, []string{workItemID})
		if listErr != nil {
			return Result[Item]{}, listErr
		}
		affectedIDs := make(map[string]struct{}, len(previous)+len(*normalized.ReferencedActorIDs))
		for _, reference := range previous {
			affectedIDs[reference.ActorID] = struct{}{}
		}
		for _, actorID := range *normalized.ReferencedActorIDs {
			affectedIDs[actorID] = struct{}{}
		}
		orderedAffectedIDs := make([]string, 0, len(affectedIDs))
		for actorID := range affectedIDs {
			orderedAffectedIDs = append(orderedAffectedIDs, actorID)
		}
		sort.Strings(orderedAffectedIDs)
		affectedActors, resolveErr := resolveActors(
			ctx, command.queries, command.item.TenantID, orderedAffectedIDs,
		)
		if resolveErr != nil {
			return Result[Item]{}, resolveErr
		}
		for _, actorID := range orderedAffectedIDs {
			if affectedActors[actorID].Kind == "agent" {
				affectedReferenceAgentIDs = append(affectedReferenceAgentIDs, actorID)
			}
		}
	}
	record, err := applyWorkItemMetadataUpdateInTx(ctx, command.queries, command.item, command.actor, normalized, true)
	if err != nil {
		return Result[Item]{}, err
	}
	if normalized.ReferencedActorIDs != nil {
		if err := command.queries.DeleteWorkItemDescriptionReferences(ctx, workItemID); err != nil {
			return Result[Item]{}, err
		}
		if err := createDescriptionReferences(ctx, command.queries, record, *normalized.ReferencedActorIDs); err != nil {
			return Result[Item]{}, err
		}
		for _, actorID := range affectedReferenceAgentIDs {
			if err := document.RecomputeTaskActorAccess(
				ctx, command.tx, command.item.TenantID, workItemID, actorID, command.actor.ID,
			); err != nil {
				return Result[Item]{}, err
			}
		}
	}
	if err := createActivity(ctx, command.queries, workItemID, command.item.TenantID, "metadata_updated", command.actor.ID, "", "", ""); err != nil {
		return Result[Item]{}, err
	}
	result, err := itemCommandResult(ctx, command.queries, record, command.actor)
	if err != nil {
		return Result[Item]{}, err
	}
	if err := createReplay(ctx, command.tx, command.actor.ID, operation, key, hash, workItemID, http.StatusOK, result.Value); err != nil {
		return Result[Item]{}, err
	}
	return result, commitResult(ctx, command.tx, result)
}

// TransitionForHuman transitions a Work Item's lifecycle state on behalf of a signed-in Human.
func (s *Service) TransitionForHuman(ctx context.Context, accountID, workItemID, key string, input TransitionInput) (Result[Item], error) {
	if containsInvalidText(workItemID) {
		return Result[Item]{}, ErrInvalid
	}
	normalized, err := normalizeTransition(input)
	if err != nil {
		return Result[Item]{}, err
	}
	operation := "transition:" + workItemID
	hash := requestHash(normalized)
	command, err := s.beginHumanItemCommand(ctx, accountID, workItemID)
	if err != nil {
		return Result[Item]{}, err
	}
	defer command.tx.Rollback(ctx)
	if err := idempotency.Lock(ctx, command.tx, idempotency.ActorKey(command.actor.ID, operation, key)); err != nil {
		return Result[Item]{}, err
	}
	if replay, found, err := lookupReplay[Item](ctx, command.tx, command.actor.ID, operation, key, hash); err != nil {
		return Result[Item]{}, err
	} else if found {
		return replay, commitResult(ctx, command.tx, replay)
	}
	if err := lockDeliveryScope(ctx, command.tx, command.queries, command.item); err != nil {
		return Result[Item]{}, err
	}
	if command.item.Version != normalized.ExpectedVersion {
		return Result[Item]{}, ErrConflict
	}
	hasArchivedAgent, err := command.queries.WorkItemHasArchivedAssignedAgent(ctx, store.WorkItemHasArchivedAssignedAgentParams{
		WorkItemID: workItemID, TenantID: command.item.TenantID,
	})
	if err != nil {
		return Result[Item]{}, err
	}
	if hasArchivedAgent {
		return Result[Item]{}, ErrConflict
	}
	closeBlockers, err := guardOrdinaryTransitionInTx(ctx, command.queries, command.item, command.actor.ID, normalized, true)
	if err != nil {
		return Result[Item]{}, err
	}
	record, err := applyWorkItemTransitionInTx(ctx, command.tx, command.queries, command.item, command.actor, normalized, closeBlockers, true)
	if err != nil {
		return Result[Item]{}, err
	}
	result, err := itemCommandResult(ctx, command.queries, record, command.actor)
	if err != nil {
		return Result[Item]{}, err
	}
	if err := createReplay(ctx, command.tx, command.actor.ID, operation, key, hash, workItemID, http.StatusOK, result.Value); err != nil {
		return Result[Item]{}, err
	}
	if err := commitResult(ctx, command.tx, result); err != nil {
		return Result[Item]{}, err
	}
	s.notifyWorkItemSettled(ctx, result.Value)
	return result, nil
}

func (s *Service) SetArchivedForHuman(ctx context.Context, accountID, workItemID, key string, input VersionInput, archived bool) (Result[Item], error) {
	if containsInvalidText(workItemID) || input.ExpectedVersion < 1 {
		return Result[Item]{}, ErrInvalid
	}
	action := "unarchive"
	activityKind := "unarchived"
	if archived {
		action = "archive"
		activityKind = "archived"
	}
	operation := action + ":" + workItemID
	hash := requestHash(input)
	command, err := s.beginHumanItemCommand(ctx, accountID, workItemID)
	if err != nil {
		return Result[Item]{}, err
	}
	defer command.tx.Rollback(ctx)
	if err := idempotency.Lock(ctx, command.tx, idempotency.ActorKey(command.actor.ID, operation, key)); err != nil {
		return Result[Item]{}, err
	}
	if replay, found, err := lookupReplay[Item](ctx, command.tx, command.actor.ID, operation, key, hash); err != nil {
		return Result[Item]{}, err
	} else if found {
		return replay, commitResult(ctx, command.tx, replay)
	}
	if err := lockDeliveryScope(ctx, command.tx, command.queries, command.item); err != nil {
		return Result[Item]{}, err
	}
	if command.item.Version != input.ExpectedVersion || command.item.ArchivedAt.Valid == archived {
		return Result[Item]{}, ErrConflict
	}
	record, err := command.queries.SetWorkItemArchived(ctx, store.SetWorkItemArchivedParams{
		Archived: archived, UpdatedByActorID: command.actor.ID, ID: workItemID, TenantID: command.item.TenantID,
	})
	if err != nil {
		return Result[Item]{}, err
	}
	if command.item.Kind == "task" {
		if err := agentruntimestate.ReconcileAlterEgoContextsForTaskArchive(ctx, command.queries, workItemID, archived); err != nil {
			return Result[Item]{}, err
		}
		if archived && command.item.State == "waiting" {
			if _, err := command.queries.FinishActiveQuotaResetRemindersForTask(ctx, store.FinishActiveQuotaResetRemindersForTaskParams{
				Detail:   "task archived while waiting for quota reset",
				TenantID: command.item.TenantID,
				TaskID:   workItemID,
			}); err != nil {
				return Result[Item]{}, err
			}
		}
	}
	if err := document.RecomputeTaskAllActorAccess(
		ctx, command.tx, command.item.TenantID, workItemID, command.actor.ID,
	); err != nil {
		return Result[Item]{}, err
	}
	if err := createActivity(ctx, command.queries, workItemID, command.item.TenantID, activityKind, command.actor.ID, "", "", ""); err != nil {
		return Result[Item]{}, err
	}
	result, err := itemCommandResult(ctx, command.queries, record, command.actor)
	if err != nil {
		return Result[Item]{}, err
	}
	if err := createReplay(ctx, command.tx, command.actor.ID, operation, key, hash, workItemID, http.StatusOK, result.Value); err != nil {
		return Result[Item]{}, err
	}
	if err := commitResult(ctx, command.tx, result); err != nil {
		return Result[Item]{}, err
	}
	s.notifyWorkItemSettled(ctx, result.Value)
	return result, nil
}

func (s *Service) beginHumanItemCommand(ctx context.Context, accountID, workItemID string) (humanItemCommand, error) {
	return s.beginHumanItemCommandWithOptions(ctx, accountID, workItemID, false)
}

func (s *Service) beginHumanItemCommandWithOptions(ctx context.Context, accountID, workItemID string, lockHierarchy bool) (humanItemCommand, error) {
	if containsInvalidText(workItemID) {
		return humanItemCommand{}, ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return humanItemCommand{}, err
	}
	queries := store.New(tx)
	if lockHierarchy {
		// Serialize tenant-wide parent reparenting before taking row locks so
		// concurrent multi-node cycles and 2-node swaps never race or deadlock.
		preview, previewErr := queries.GetWorkItemForHuman(ctx, store.GetWorkItemForHumanParams{ID: workItemID, AccountID: accountID})
		if errors.Is(previewErr, pgx.ErrNoRows) {
			_ = tx.Rollback(ctx)
			return humanItemCommand{}, ErrNotFound
		}
		if previewErr != nil {
			_ = tx.Rollback(ctx)
			return humanItemCommand{}, previewErr
		}
		if err := queries.LockWorkItemHierarchy(ctx, preview.TenantID); err != nil {
			_ = tx.Rollback(ctx)
			return humanItemCommand{}, err
		}
	}
	item, err := queries.GetWorkItemForHumanForUpdate(ctx, store.GetWorkItemForHumanForUpdateParams{ID: workItemID, AccountID: accountID})
	if errors.Is(err, pgx.ErrNoRows) {
		_ = tx.Rollback(ctx)
		return humanItemCommand{}, ErrNotFound
	}
	if err != nil {
		_ = tx.Rollback(ctx)
		return humanItemCommand{}, err
	}
	actor, err := humanActor(ctx, queries, accountID, item.TenantID)
	if err != nil {
		_ = tx.Rollback(ctx)
		return humanItemCommand{}, err
	}
	return humanItemCommand{tx: tx, queries: queries, actor: actor, item: item}, nil
}

func itemCommandResult(ctx context.Context, queries *store.Queries, record store.WorkItem, actor store.Actor) (Result[Item], error) {
	var (
		item Item
		err  error
	)
	if actor.Kind == "agent" {
		item, err = loadItemForAgentViewer(ctx, queries, record, actor.ID)
	} else {
		item, err = loadItemForViewer(ctx, queries, record, actor.ID)
	}
	if err != nil {
		return Result[Item]{}, err
	}
	if err := appendChangedEvents(ctx, queries, item, actor.ID); err != nil {
		return Result[Item]{}, err
	}
	return Result[Item]{Value: item}, nil
}

func normalizeUpdate(input UpdateInput) (UpdateInput, error) {
	if input.ExpectedVersion < 1 {
		return UpdateInput{}, ErrInvalid
	}
	if input.SnoozedUntil != nil && input.ClearSnooze {
		return UpdateInput{}, ErrInvalid
	}
	if input.GoalID != nil && input.ClearGoal {
		return UpdateInput{}, ErrInvalid
	}
	if input.ParentWorkItemID != nil && input.ClearParent {
		return UpdateInput{}, ErrInvalid
	}
	if input.Title == nil && input.Description == nil && input.ReferencedActorIDs == nil &&
		input.Priority == nil && input.WaitReason == nil && input.WakeSource == nil &&
		input.SnoozedUntil == nil && !input.ClearSnooze && input.ExternalLinks == nil &&
		input.GoalID == nil && !input.ClearGoal &&
		input.ParentWorkItemID == nil && !input.ClearParent && input.Deliverables == nil {
		return UpdateInput{}, ErrInvalid
	}
	if input.ParentWorkItemID != nil {
		trimmed := strings.TrimSpace(*input.ParentWorkItemID)
		if trimmed == "" || containsInvalidText(trimmed) {
			return UpdateInput{}, ErrInvalid
		}
		input.ParentWorkItemID = &trimmed
	}
	if input.Deliverables != nil {
		normalized, err := NormalizeDeliverables(*input.Deliverables)
		if err != nil {
			return UpdateInput{}, err
		}
		input.Deliverables = &normalized
	}
	if input.GoalID != nil {
		trimmed := strings.TrimSpace(*input.GoalID)
		if trimmed == "" || containsInvalidText(trimmed) {
			return UpdateInput{}, ErrInvalid
		}
		input.GoalID = &trimmed
	}
	if input.Title != nil {
		trimmed := strings.TrimSpace(*input.Title)
		if trimmed == "" || containsInvalidText(trimmed) || utf8.RuneCountInString(trimmed) > 240 {
			return UpdateInput{}, ErrInvalid
		}
		input.Title = &trimmed
	}
	if input.Description != nil && (containsInvalidText(*input.Description) || utf8.RuneCountInString(*input.Description) > 50000) {
		return UpdateInput{}, ErrInvalid
	}
	if input.Priority != nil && !validRequired(*input.Priority, "low", "medium", "high", "urgent") {
		return UpdateInput{}, ErrInvalid
	}
	if input.ReferencedActorIDs != nil {
		normalized, err := normalizedActorIDs(*input.ReferencedActorIDs)
		if err != nil {
			return UpdateInput{}, err
		}
		input.ReferencedActorIDs = &normalized
	}
	if input.WaitReason != nil {
		normalized, err := NormalizeWaitReason(*input.WaitReason)
		if err != nil {
			return UpdateInput{}, err
		}
		input.WaitReason = &normalized
	}
	if input.WakeSource != nil {
		normalized, err := NormalizeWakeSource(*input.WakeSource)
		if err != nil {
			return UpdateInput{}, err
		}
		input.WakeSource = &normalized
	}
	if input.ExternalLinks != nil {
		normalized, err := NormalizeExternalLinks(*input.ExternalLinks)
		if err != nil {
			return UpdateInput{}, err
		}
		input.ExternalLinks = &normalized
	}
	return input, nil
}

func normalizeTransition(input TransitionInput) (TransitionInput, error) {
	if input.ExpectedVersion < 1 || !validRequired(input.State, "open", "in_progress", "waiting", "resolved") {
		return TransitionInput{}, ErrInvalid
	}
	if input.State != "resolved" && input.Resolution != nil || input.Resolution != nil && !validRequired(*input.Resolution, "completed", "failed", "not_planned", "duplicate") {
		return TransitionInput{}, ErrInvalid
	}
	if input.State != "waiting" && (input.WaitReason != nil || input.WakeSource != nil) {
		return TransitionInput{}, ErrInvalid
	}
	if input.WaitReason != nil {
		normalized, err := NormalizeWaitReason(*input.WaitReason)
		if err != nil {
			return TransitionInput{}, err
		}
		input.WaitReason = &normalized
	}
	if input.WakeSource != nil {
		normalized, err := NormalizeWakeSource(*input.WakeSource)
		if err != nil {
			return TransitionInput{}, err
		}
		input.WakeSource = &normalized
	}
	input.ForceReason = strings.TrimSpace(input.ForceReason)
	if containsInvalidText(input.ForceReason) {
		return TransitionInput{}, ErrInvalid
	}
	if input.Force {
		if input.State != "resolved" || input.ForceReason == "" || utf8.RuneCountInString(input.ForceReason) > maxForceCloseReasonRunes {
			return TransitionInput{}, ErrInvalid
		}
	} else if input.ForceReason != "" {
		return TransitionInput{}, ErrInvalid
	}
	return input, nil
}

func applyWorkItemMetadataUpdateInTx(
	ctx context.Context,
	queries *store.Queries,
	item store.WorkItem,
	actor store.Actor,
	normalized UpdateInput,
	allowGoalAndSnooze bool,
) (store.WorkItem, error) {
	title, description, priority := item.Title, item.Description, item.Priority
	if normalized.Title != nil {
		title = *normalized.Title
	}
	if normalized.Description != nil {
		description = *normalized.Description
	}
	if normalized.Priority != nil {
		priority = *normalized.Priority
	}
	waitReason, wakeSource := item.WaitReason, item.WakeSource
	if normalized.WaitReason != nil {
		if *normalized.WaitReason != "" && item.State != "waiting" {
			return store.WorkItem{}, ErrConflict
		}
		waitReason = optionalText(*normalized.WaitReason)
	}
	if normalized.WakeSource != nil {
		if *normalized.WakeSource != "" && item.State != "waiting" {
			return store.WorkItem{}, ErrConflict
		}
		wakeSource = optionalText(*normalized.WakeSource)
	}
	snoozedUntil := item.SnoozedUntil
	goalID := item.GoalID
	if allowGoalAndSnooze {
		if normalized.ClearSnooze {
			snoozedUntil = pgtype.Timestamptz{}
		} else if normalized.SnoozedUntil != nil {
			snoozedUntil = pgtype.Timestamptz{Time: normalized.SnoozedUntil.UTC(), Valid: true}
		}
		if normalized.ClearGoal {
			goalID = pgtype.Text{}
		} else if normalized.GoalID != nil {
			if err := validateGoalForOwner(ctx, queries, item.TenantID, actor.ID, *normalized.GoalID); err != nil {
				return store.WorkItem{}, err
			}
			goalID = optionalText(*normalized.GoalID)
		}
	}
	externalLinksJSON := item.ExternalLinks
	if len(externalLinksJSON) == 0 {
		externalLinksJSON = []byte("[]")
	}
	if normalized.ExternalLinks != nil {
		encodedLinks, encodeErr := EncodeExternalLinks(*normalized.ExternalLinks)
		if encodeErr != nil {
			return store.WorkItem{}, encodeErr
		}
		externalLinksJSON = encodedLinks
	}
	parentWorkItemID, err := resolveUpdatedParentID(ctx, queries, item, actor, normalized.ParentWorkItemID, normalized.ClearParent)
	if err != nil {
		return store.WorkItem{}, err
	}
	deliverablesJSON, err := resolveUpdatedDeliverablesJSON(item.DeliverablesJson, normalized.Deliverables)
	if err != nil {
		return store.WorkItem{}, err
	}
	updated, err := queries.UpdateWorkItemMetadata(ctx, store.UpdateWorkItemMetadataParams{
		Title: title, Description: description, Priority: priority,
		WaitReason: waitReason, WakeSource: wakeSource, SnoozedUntil: snoozedUntil,
		ExternalLinks:    externalLinksJSON,
		GoalID:           goalID,
		ParentWorkItemID: parentWorkItemID,
		DeliverablesJson: deliverablesJSON,
		UpdatedByActorID: actor.ID, ID: item.ID, TenantID: item.TenantID,
	})
	if err == nil && normalized.ParentWorkItemID != nil && updated.TaskExecutionGeneration.Valid {
		err = taskexecution.InheritTaskBudget(ctx, queries, parentWorkItemID.String, item.ID)
		if errors.Is(err, taskexecution.ErrConflict) {
			err = ErrConflict
		}
	}
	return updated, err
}

func applyWorkItemTransitionInTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	item store.WorkItem,
	actor store.Actor,
	input TransitionInput,
	closeBlockers *OpenWorkError,
	finishQuotaReminders bool,
) (store.WorkItem, error) {
	resolution := pgtype.Text{}
	if input.State == "resolved" && input.Resolution != nil {
		resolution = optionalText(*input.Resolution)
	}
	waitReason := pgtype.Text{}
	wakeSource := pgtype.Text{}
	if input.State == "waiting" {
		if input.WaitReason != nil {
			waitReason = optionalText(*input.WaitReason)
		}
		if input.WakeSource != nil {
			wakeSource = optionalText(*input.WakeSource)
		}
	}
	record, err := queries.TransitionWorkItem(ctx, store.TransitionWorkItemParams{
		State: input.State, Resolution: resolution,
		WaitReason: waitReason, WakeSource: wakeSource,
		UpdatedByActorID: actor.ID,
		ID:               item.ID, TenantID: item.TenantID,
	})
	if err != nil {
		return store.WorkItem{}, err
	}
	if finishQuotaReminders && item.State == "waiting" && input.State != "waiting" {
		quotaParams := store.FinishActiveQuotaResetRemindersForTaskParams{
			Detail:   "task transitioned out of waiting state",
			TenantID: item.TenantID,
			TaskID:   item.ID,
		}
		if _, err := queries.FinishActiveQuotaResetRemindersForTask(ctx, quotaParams); err != nil {
			return store.WorkItem{}, err
		}
	}
	if err := document.RecomputeTaskAllActorAccess(ctx, tx, item.TenantID, item.ID, actor.ID); err != nil {
		return store.WorkItem{}, err
	}
	if err := recordTransitionActivityInTx(ctx, queries, record, actor, item.State, input, closeBlockers); err != nil {
		return store.WorkItem{}, err
	}
	if input.State == "resolved" && item.State != "resolved" {
		if err := appendCompletionJournalInTx(ctx, queries, record, actor); err != nil {
			return store.WorkItem{}, err
		}
	}
	return record, nil
}

func transitionAllowed(from, to string) bool {
	switch from {
	case "open":
		return to == "in_progress" || to == "waiting" || to == "resolved"
	case "in_progress":
		return to == "open" || to == "waiting" || to == "resolved"
	case "waiting":
		return to == "open" || to == "in_progress" || to == "resolved"
	case "resolved":
		return to == "open"
	default:
		return false
	}
}

// managedTaskHumanTransitionAllowed permits a signed-in Human to resolve or
// reopen a delegated Task only when its execution is not currently running or
// waiting for approval. Actively executing Tasks remain controlled by their Agent.
func managedTaskHumanTransitionAllowed(item store.WorkItem, toState string) bool {
	if !item.TaskExecutionStatus.Valid {
		return false
	}
	switch item.TaskExecutionStatus.String {
	case "idle", "failed", "canceled":
	default:
		return false
	}
	switch item.State {
	case "in_progress", "waiting":
		return toState == "resolved"
	case "resolved":
		return toState == "in_progress"
	default:
		return false
	}
}
