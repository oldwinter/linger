package reminder

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
)

type resolvedSponsorSpecialist struct {
	sponsor     store.Actor
	targetActor store.Actor
}

func effectiveCrossAgentSponsorActorID(auth agentauth.Authorization) string {
	if auth.Principal == nil {
		return ""
	}
	if auth.AgentType == "anotherme" {
		return strings.TrimSpace(auth.UserArtifactOwnerActorID)
	}
	return strings.TrimSpace(auth.SponsorActorID)
}

func validateCrossAgentContext(auth agentauth.Authorization, targetAgentActorID string) (string, error) {
	if auth.Principal == nil || auth.Target.Kind != "room" || auth.RoomID == "" || auth.ParticipantTaskID != "" {
		return "", fmt.Errorf("%w: cross-Agent Routine operation requires a Room Context", ErrForbidden)
	}
	targetAgentActorID = strings.TrimSpace(targetAgentActorID)
	if !isValidRoutineID(targetAgentActorID) {
		return "", ErrInvalid
	}
	if auth.ExternalAttribution.ExternalNonOwner {
		return "", fmt.Errorf("%w: cross-Agent Routine operations are forbidden in an external non-Owner context", ErrForbidden)
	}
	return targetAgentActorID, nil
}

func validateCrossAgentWriteContext(auth agentauth.Authorization, targetAgentActorID string) (string, error) {
	targetAgentActorID, err := validateCrossAgentContext(auth, targetAgentActorID)
	if err != nil {
		return "", err
	}
	if auth.ExternalAttribution.ExternalNonOwner {
		return "", fmt.Errorf("%w: cross-Agent Routine writes are forbidden in an external non-Owner context", ErrForbidden)
	}
	return targetAgentActorID, nil
}

func hasActiveNonOwnerExternalLinkTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, agentActorID, taskID, roomID string,
) (bool, error) {
	if queries == nil || (roomID == "" && taskID == "") {
		return false, nil
	}
	_, err := queries.FindActiveNonOwnerExternalLinkForContext(ctx, store.FindActiveNonOwnerExternalLinkForContextParams{
		TenantID:     tenantID,
		AgentActorID: agentActorID,
		TaskID:       taskID,
		RoomID:       roomID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

func rejectCrossAgentExternalNonOwnerInTx(ctx context.Context, queries *store.Queries, auth agentauth.Authorization) error {
	if auth.ExternalAttribution.ExternalNonOwner {
		return fmt.Errorf("%w: cross-Agent Routine operations are forbidden in an external non-Owner context", ErrForbidden)
	}
	linked, err := hasActiveNonOwnerExternalLinkTx(ctx, queries, auth.TenantID, auth.AgentActorID, auth.ParticipantTaskID, auth.RoomID)
	if err != nil {
		return err
	}
	if linked {
		return fmt.Errorf("%w: cross-Agent Routine operations are forbidden in an external non-Owner context", ErrForbidden)
	}
	return nil
}

// resolveSponsorSpecialistInTx enforces the strict cross-Agent Sponsor boundary:
//  1. Caller is still an active Agent member of auth.RoomID in auth.TenantID.
//  2. Caller's Sponsor is an active Human member (with Account) of auth.RoomID.
//  3. targetAgentActorID is an active "general" Agent owned by the exact same
//     Sponsor in the same Tenant.
func resolveSponsorSpecialistInTx(
	ctx context.Context,
	queries *store.Queries,
	auth agentauth.Authorization,
	targetAgentActorID string,
) (resolvedSponsorSpecialist, error) {
	currentCaller, err := queries.ResolveReminderAgentRoomAuthority(ctx, store.ResolveReminderAgentRoomAuthorityParams{
		ActorID: auth.AgentActorID, AgentManagementID: auth.AgentID, RoomID: auth.RoomID,
	})
	if err != nil {
		return resolvedSponsorSpecialist{}, notFound(err)
	}
	if currentCaller.TenantID != auth.TenantID || currentCaller.ActorID != auth.AgentActorID {
		return resolvedSponsorSpecialist{}, ErrNotFound
	}
	sponsorActorID := effectiveCrossAgentSponsorActorID(auth)
	if sponsorActorID == "" {
		return resolvedSponsorSpecialist{}, fmt.Errorf("%w: calling Agent has no active Sponsor", ErrForbidden)
	}
	sponsorMember, err := queries.IsActiveRoomMember(ctx, store.IsActiveRoomMemberParams{
		RoomID: auth.RoomID, TenantID: auth.TenantID, ActorID: sponsorActorID,
	})
	if err != nil {
		return resolvedSponsorSpecialist{}, err
	}
	if !sponsorMember {
		return resolvedSponsorSpecialist{}, fmt.Errorf("%w: your Sponsor must be an active member of this Room to manage a Routine for another Agent", ErrForbidden)
	}
	sponsor, err := queries.GetActor(ctx, store.GetActorParams{ID: sponsorActorID, TenantID: auth.TenantID})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && (sponsor.Kind != "human" || !sponsor.AccountID.Valid)) {
		return resolvedSponsorSpecialist{}, ErrForbidden
	}
	if err != nil {
		return resolvedSponsorSpecialist{}, err
	}
	reg, err := queries.GetAgentRegistrationByActor(ctx, store.GetAgentRegistrationByActorParams{
		ActorID: targetAgentActorID, TenantID: auth.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return resolvedSponsorSpecialist{}, fmt.Errorf("%w: target Agent must be an active General Agent owned by your Sponsor", ErrForbidden)
	}
	if err != nil {
		return resolvedSponsorSpecialist{}, err
	}
	if reg.Status != "active" || reg.AgentType != "general" || reg.CreatedByActorID != sponsorActorID {
		return resolvedSponsorSpecialist{}, fmt.Errorf("%w: target Agent must be an active General Agent owned by your Sponsor", ErrForbidden)
	}
	targetActor, err := queries.GetActor(ctx, store.GetActorParams{ID: targetAgentActorID, TenantID: auth.TenantID})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && targetActor.Kind != "agent") {
		return resolvedSponsorSpecialist{}, fmt.Errorf("%w: target Agent is unavailable", ErrForbidden)
	}
	if err != nil {
		return resolvedSponsorSpecialist{}, err
	}
	return resolvedSponsorSpecialist{
		sponsor:     sponsor,
		targetActor: targetActor,
	}, nil
}

func resolveCrossAgentTargetDirectRoomReadTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	auth agentauth.Authorization,
	targetAgentActorID string,
) (store.Room, error) {
	if err := agentcredential.RevalidateInTx(ctx, tx, *auth.Principal); err != nil {
		if errors.Is(err, agentcredential.ErrInvalid) {
			return store.Room{}, ErrNotFound
		}
		return store.Room{}, err
	}
	if err := rejectCrossAgentExternalNonOwnerInTx(ctx, queries, auth); err != nil {
		return store.Room{}, err
	}
	resolved, err := resolveSponsorSpecialistInTx(ctx, queries, auth, targetAgentActorID)
	if err != nil {
		return store.Room{}, err
	}
	direct, err := queries.GetDirectRoomByPair(ctx, store.GetDirectRoomByPairParams{
		TenantID: auth.TenantID, HumanActorID: resolved.sponsor.ID, AgentActorID: resolved.targetActor.ID,
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && direct.DeletionStartedAt.Valid) {
		return store.Room{}, ErrNotFound
	}
	if err != nil {
		return store.Room{}, err
	}
	return direct, nil
}

func prepareCrossAgentTargetDirectRoomWriteTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	auth agentauth.Authorization,
	targetAgentActorID string,
	replayKey idempotency.Key,
	requestHash []byte,
) (store.Room, idempotency.Record, bool, error) {
	if err := tenantmembership.LockAgents(ctx, queries, auth.AgentActorID, targetAgentActorID); err != nil {
		return store.Room{}, idempotency.Record{}, false, err
	}
	if err := agentcredential.RevalidateInTx(ctx, tx, *auth.Principal); err != nil {
		if errors.Is(err, agentcredential.ErrInvalid) {
			return store.Room{}, idempotency.Record{}, false, ErrNotFound
		}
		return store.Room{}, idempotency.Record{}, false, err
	}
	if err := rejectCrossAgentExternalNonOwnerInTx(ctx, queries, auth); err != nil {
		return store.Room{}, idempotency.Record{}, false, err
	}
	if err := idempotency.Lock(ctx, tx, replayKey); err != nil {
		return store.Room{}, idempotency.Record{}, false, err
	}
	stored, replayed, err := idempotency.Lookup(ctx, tx, replayKey, requestHash)
	if errors.Is(err, idempotency.ErrConflict) {
		return store.Room{}, idempotency.Record{}, false, ErrIdempotencyConflict
	}
	if err != nil {
		return store.Room{}, idempotency.Record{}, false, err
	}
	resolved, err := resolveSponsorSpecialistInTx(ctx, queries, auth, targetAgentActorID)
	if err != nil {
		return store.Room{}, idempotency.Record{}, false, err
	}
	if replayed {
		return store.Room{}, stored, true, nil
	}
	direct, err := queries.GetDirectRoomByPair(ctx, store.GetDirectRoomByPairParams{
		TenantID: auth.TenantID, HumanActorID: resolved.sponsor.ID, AgentActorID: resolved.targetActor.ID,
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && direct.DeletionStartedAt.Valid) {
		return store.Room{}, idempotency.Record{}, false, ErrNotFound
	}
	if err != nil {
		return store.Room{}, idempotency.Record{}, false, err
	}
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-membership|"+direct.ID); err != nil {
		return store.Room{}, idempotency.Record{}, false, err
	}
	if _, err := queries.LockActiveRoomForMutation(ctx, direct.ID); err != nil {
		return store.Room{}, idempotency.Record{}, false, notFound(err)
	}
	return direct, idempotency.Record{}, false, nil
}

// CreateForTargetAgent provisions a Routine in the target specialist Agent's
// Direct Room with the shared Sponsor, mentioning targetAgentActorID.
//
// Strict Sponsor boundary:
//   - Caller must be in a Meta Room Context (not a Task Context).
//   - Caller's Sponsor must be an active member of auth.RoomID.
//   - targetAgentActorID must be an active "general" Agent owned by the exact
//     same Sponsor in the same Tenant.
func (s *Service) CreateForTargetAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentActorID, key string,
	requestHash []byte,
	input CreateInput,
) (Result, error) {
	targetAgentActorID, err := validateCrossAgentWriteContext(auth, targetAgentActorID)
	if err != nil {
		return Result{}, err
	}
	if input.MentionActorID == nil || strings.TrimSpace(*input.MentionActorID) == "" || strings.TrimSpace(*input.MentionActorID) == "self" {
		target := targetAgentActorID
		input.MentionActorID = &target
	} else if strings.TrimSpace(*input.MentionActorID) != targetAgentActorID {
		return Result{}, ErrMentionInvalid
	} else {
		target := targetAgentActorID
		input.MentionActorID = &target
	}
	normalized, err := s.normalizeCreateInput(input)
	if err != nil {
		return Result{}, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Result{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	// Acquire per-Agent locks in sorted canonical order before any credential
	// check or Direct Room mutation to prevent AB-BA deadlocks.
	if err := tenantmembership.LockAgents(ctx, queries, auth.AgentActorID, targetAgentActorID); err != nil {
		return Result{}, err
	}
	if err := agentcredential.RevalidateInTx(ctx, tx, *auth.Principal); err != nil {
		if errors.Is(err, agentcredential.ErrInvalid) {
			return Result{}, ErrNotFound
		}
		return Result{}, err
	}
	if err := rejectCrossAgentExternalNonOwnerInTx(ctx, queries, auth); err != nil {
		return Result{}, err
	}

	replayKey := idempotency.AgentKey(auth.AgentActorID, "createRoutine:target:"+targetAgentActorID, key)
	if err := idempotency.Lock(ctx, tx, replayKey); err != nil {
		return Result{}, err
	}
	stored, replayed, err := idempotency.Lookup(ctx, tx, replayKey, requestHash)
	if errors.Is(err, idempotency.ErrConflict) {
		return Result{}, ErrIdempotencyConflict
	}
	if err != nil {
		return Result{}, err
	}

	resolved, err := resolveSponsorSpecialistInTx(ctx, queries, auth, targetAgentActorID)
	if err != nil {
		return Result{}, err
	}

	if replayed {
		return replayOf(stored, tx.Commit(ctx))
	}

	direct, err := roomcreation.OpenOrCreateDirectRoom(ctx, queries, roomcreation.DirectSpec{
		TenantID: auth.TenantID,
		Human:    resolved.sponsor,
		Agent:    resolved.targetActor,
		Name:     resolved.targetActor.DisplayName,
	})
	if errors.Is(err, roomcreation.ErrDirectRoomDeleting) {
		return Result{}, ErrConflict
	}
	if errors.Is(err, roomcreation.ErrInvalid) || errors.Is(err, roomcreation.ErrAgentUnavailable) || errors.Is(err, roomcreation.ErrAgentSponsorRequired) {
		return Result{}, ErrForbidden
	}
	if err != nil {
		return Result{}, err
	}
	if err := agentruntimestate.EnsurePerRoomMetaContexts(ctx, queries, resolved.targetActor.ID); err != nil {
		return Result{}, err
	}
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-membership|"+direct.Room.ID); err != nil {
		return Result{}, err
	}
	if _, err := queries.LockActiveRoomForMutation(ctx, direct.Room.ID); err != nil {
		return Result{}, notFound(err)
	}

	targetAuthority := Authority{
		TenantID:  auth.TenantID,
		RoomID:    direct.Room.ID,
		ActorID:   auth.AgentActorID,
		Principal: auth.Principal,
	}
	if err := lockMention(ctx, queries, direct.Room.ID, input.MentionActorID); err != nil {
		return Result{}, err
	}
	if err := validateRunsInRoomTx(ctx, queries, direct.Room.ID, normalized.runsInMode); err != nil {
		return Result{}, err
	}
	var resultsToOwnerActorID string
	var resultsToBindingSnapshot []byte
	if IsExternalResultsToMode(normalized.resultsToMode) {
		if auth.ExternalAttribution.ExternalNonOwner {
			return Result{}, ErrExternalDeliveryForbidden
		}
		if auth.ParticipantTaskID != "" || auth.RoomID != "" {
			linked, linkErr := hasActiveNonOwnerExternalLinkTx(ctx, queries, auth.TenantID, auth.AgentActorID, auth.ParticipantTaskID, auth.RoomID)
			if linkErr != nil {
				return Result{}, linkErr
			}
			if linked {
				return Result{}, ErrExternalDeliveryForbidden
			}
		}
		var mentionActorID string
		if input.MentionActorID != nil {
			mentionActorID = strings.TrimSpace(*input.MentionActorID)
		}
		route, err := ResolveExternalDeliveryRouteTx(ctx, queries, auth.TenantID, resolved.sponsor.ID, mentionActorID, normalized.resultsToMode, *normalized.resultsToTarget)
		if err != nil {
			return Result{}, err
		}
		snapBytes, err := marshalBindingSnapshot(route.toSnapshot())
		if err != nil {
			return Result{}, err
		}
		resultsToOwnerActorID = resolved.sponsor.ID
		resultsToBindingSnapshot = snapBytes
	}
	if err := validateReminderWorkItemTx(ctx, queries, auth.TenantID, auth.AgentActorID, normalized.workItemID); err != nil {
		return Result{}, err
	}
	if err := checkLimits(ctx, queries, targetAuthority, nil, normalized.cadence.Kind, normalized.enabled); err != nil {
		return Result{}, err
	}
	if normalized.trackingID.Valid {
		if _, err := queries.GetAgentOwnedTrackingItem(ctx, store.GetAgentOwnedTrackingItemParams{
			ID: normalized.trackingID.String, AgentActorID: auth.AgentActorID,
		}); err != nil {
			return Result{}, notFound(err)
		}
	}
	next, err := upcomingRun(normalized.cadence, normalized.enabled, s.currentTime())
	if err != nil {
		return Result{}, err
	}
	var eventOwnerActorID string
	if normalized.cadence.Kind == "event_listener" ||
		(normalized.cadence.Kind == "once_wait" && !strings.EqualFold(normalized.cadence.WaitEventSource, "quota_reset")) {
		eventOwnerActorID = resolved.sponsor.ID
	}
	record, err := queries.CreateRoomReminder(ctx, store.CreateRoomReminderParams{
		ID: ids.New("routine"), TenantID: auth.TenantID, RoomID: direct.Room.ID,
		CreatedByActorID: auth.AgentActorID, Name: normalized.name, Instruction: normalized.instruction,
		MentionActorID:    optionalText(input.MentionActorID),
		CadenceKind:       optionalText(&normalized.cadence.Kind),
		Timezone:          routineTimezone(normalized.cadence),
		Hour:              optionalInt4(normalized.cadence.Hour),
		Minute:            optionalInt4(normalized.cadence.Minute),
		Weekdays:          normalized.cadence.Weekdays,
		IntervalMinutes:   optionalInt4(normalized.cadence.IntervalMinutes),
		RunAt:             optionalTimestamptz(normalized.cadence.RunAt),
		CronExpression:    optionalNonEmptyText(normalized.cadence.CronExpression),
		Rrule:             optionalNonEmptyText(normalized.cadence.RRule),
		RruleDtstart:      optionalTimestamptz(normalized.cadence.RRuleDTStart),
		RruleFireCount:    0,
		ModelOverride:     optionalText(normalized.modelOverride),
		PrecheckCommand:   optionalText(normalized.precheckCommand),
		WaitEventSource:   optionalNonEmptyText(normalized.cadence.WaitEventSource),
		WaitEventKey:      optionalNonEmptyText(normalized.cadence.WaitEventKey),
		WaitEventKinds:    normalized.cadence.WaitEventKinds,
		EventRules:        marshalEventRulesOrNil(normalized.cadence.EventRules),
		EventOwnerActorID: optionalNonEmptyText(eventOwnerActorID),
		Enabled:           normalized.enabled,
		NextRunAt:         optionalTimestamptz(next),
		TrackingItemID:    normalized.trackingID, TrackingPurpose: normalized.trackingPurpose,
		WorkItemID:               optionalText(normalized.workItemID),
		ReasoningEffortOverride:  optionalText(normalized.reasoningEffortOverride),
		MissedRunGraceMinutes:    optionalInt4(normalized.missedRunGraceMinutes),
		RunsInMode:               normalized.runsInMode,
		ResultsToMode:            normalized.resultsToMode,
		ResultsToTarget:          optionalText(normalized.resultsToTarget),
		ResultsToOwnerActorID:    optionalNonEmptyText(resultsToOwnerActorID),
		ResultsToBindingSnapshot: resultsToBindingSnapshot,
		QuietWhenUnchanged:       normalized.quietWhenUnchanged,
		FailLoudOnMissingSource:  normalized.failLoudOnMissingSource,
	})
	if err != nil {
		return Result{}, err
	}
	if err := scheduleTx(ctx, tx, record.ID, next); err != nil {
		return Result{}, err
	}
	result, err := changed(ctx, queries, targetAuthority, record, "created", http.StatusCreated)
	if err != nil {
		return Result{}, err
	}
	s.enrichSingleReminderWithUpgradeAdvice(ctx, queries, auth.TenantID, resolved.sponsor.ID, &result.Value)
	body, err := json.Marshal(result.Value)
	if err != nil {
		return Result{}, err
	}
	if err := idempotency.Save(ctx, tx, replayKey, requestHash, idempotency.Record{
		ResourceID: result.Value.ID, Status: result.Status, Body: body,
	}); err != nil {
		return Result{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Result{}, err
	}
	if result.settledRunStatus != "" {
		s.notifyRoutineRunSettled(ctx, result.settledTenantID, result.settledRoutineID, result.settledRunStatus)
	}
	return result, nil
}

// ListForTargetAgent lists Routines living in the target specialist Agent's
// Direct Room with the shared Sponsor, enforcing the same Sponsor boundary as
// CreateForTargetAgent. It never creates a Direct Room if none exists yet.
func (s *Service) ListForTargetAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentActorID, cursor string,
	limit int32,
) (Page, error) {
	targetAgentActorID, err := validateCrossAgentContext(auth, targetAgentActorID)
	if err != nil {
		return Page{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Page{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if err := agentcredential.RevalidateInTx(ctx, tx, *auth.Principal); err != nil {
		if errors.Is(err, agentcredential.ErrInvalid) {
			return Page{}, ErrNotFound
		}
		return Page{}, err
	}
	if err := rejectCrossAgentExternalNonOwnerInTx(ctx, queries, auth); err != nil {
		return Page{}, err
	}
	resolved, err := resolveSponsorSpecialistInTx(ctx, queries, auth, targetAgentActorID)
	if err != nil {
		return Page{}, err
	}
	direct, err := queries.GetDirectRoomByPair(ctx, store.GetDirectRoomByPairParams{
		TenantID: auth.TenantID, HumanActorID: resolved.sponsor.ID, AgentActorID: resolved.targetActor.ID,
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && direct.DeletionStartedAt.Valid) {
		return Page{Items: []Reminder{}}, nil
	}
	if err != nil {
		return Page{}, err
	}
	return s.listRoomReminders(ctx, queries, auth.TenantID, direct.ID, cursor, limit)
}

// GetForTargetAgent reads one Routine living in the target specialist Agent's
// Direct Room with the shared Sponsor, enforcing the same Sponsor boundary as
// ListForTargetAgent.
func (s *Service) GetForTargetAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentActorID, routineID string,
) (Reminder, error) {
	targetAgentActorID, err := validateCrossAgentContext(auth, targetAgentActorID)
	if err != nil {
		return Reminder{}, err
	}
	routineID = strings.TrimSpace(routineID)
	if !isValidRoutineID(routineID) {
		return Reminder{}, ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Reminder{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if err := agentcredential.RevalidateInTx(ctx, tx, *auth.Principal); err != nil {
		if errors.Is(err, agentcredential.ErrInvalid) {
			return Reminder{}, ErrNotFound
		}
		return Reminder{}, err
	}
	if err := rejectCrossAgentExternalNonOwnerInTx(ctx, queries, auth); err != nil {
		return Reminder{}, err
	}
	resolved, err := resolveSponsorSpecialistInTx(ctx, queries, auth, targetAgentActorID)
	if err != nil {
		return Reminder{}, err
	}
	direct, err := queries.GetDirectRoomByPair(ctx, store.GetDirectRoomByPairParams{
		TenantID: auth.TenantID, HumanActorID: resolved.sponsor.ID, AgentActorID: resolved.targetActor.ID,
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && direct.DeletionStartedAt.Valid) {
		return Reminder{}, ErrNotFound
	}
	if err != nil {
		return Reminder{}, err
	}
	record, err := queries.GetRoomReminder(ctx, store.GetRoomReminderParams{
		ID: routineID, TenantID: auth.TenantID, RoomID: direct.ID,
	})
	if err != nil {
		return Reminder{}, notFound(err)
	}
	return reminderFromRecord(record), nil
}

// UpsertWatchPRForTargetAgent provisions or replaces a composite watch-pr
// Routine in the target specialist Agent's Direct Room with the shared Sponsor,
// enforcing the same strict Sponsor boundary as CreateForTargetAgent.
func (s *Service) UpsertWatchPRForTargetAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentActorID, key string,
	requestHash []byte,
	input WatchPRUpsertInput,
) (Result, error) {
	targetAgentActorID, err := validateCrossAgentWriteContext(auth, targetAgentActorID)
	if err != nil {
		return Result{}, err
	}
	if input.MentionActorID == nil || strings.TrimSpace(*input.MentionActorID) == "" || strings.TrimSpace(*input.MentionActorID) == "self" {
		target := targetAgentActorID
		input.MentionActorID = &target
	} else if strings.TrimSpace(*input.MentionActorID) != targetAgentActorID {
		return Result{}, ErrMentionInvalid
	} else {
		target := targetAgentActorID
		input.MentionActorID = &target
	}
	normalized, err := s.normalizeWatchPRUpsertInput(input)
	if err != nil {
		return Result{}, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Result{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if err := tenantmembership.LockAgents(ctx, queries, auth.AgentActorID, targetAgentActorID); err != nil {
		return Result{}, err
	}
	if err := agentcredential.RevalidateInTx(ctx, tx, *auth.Principal); err != nil {
		if errors.Is(err, agentcredential.ErrInvalid) {
			return Result{}, ErrNotFound
		}
		return Result{}, err
	}
	if err := rejectCrossAgentExternalNonOwnerInTx(ctx, queries, auth); err != nil {
		return Result{}, err
	}

	replayKey := idempotency.AgentKey(auth.AgentActorID, "watchPR:target:"+targetAgentActorID+":"+normalized.state.PRSubject, key)
	if err := idempotency.Lock(ctx, tx, replayKey); err != nil {
		return Result{}, err
	}
	stored, replayed, err := idempotency.Lookup(ctx, tx, replayKey, requestHash)
	if errors.Is(err, idempotency.ErrConflict) {
		return Result{}, ErrIdempotencyConflict
	}
	if err != nil {
		return Result{}, err
	}

	resolved, err := resolveSponsorSpecialistInTx(ctx, queries, auth, targetAgentActorID)
	if err != nil {
		return Result{}, err
	}
	if replayed {
		return replayOf(stored, tx.Commit(ctx))
	}

	direct, err := roomcreation.OpenOrCreateDirectRoom(ctx, queries, roomcreation.DirectSpec{
		TenantID: auth.TenantID,
		Human:    resolved.sponsor,
		Agent:    resolved.targetActor,
		Name:     resolved.targetActor.DisplayName,
	})
	if errors.Is(err, roomcreation.ErrDirectRoomDeleting) {
		return Result{}, ErrConflict
	}
	if errors.Is(err, roomcreation.ErrInvalid) || errors.Is(err, roomcreation.ErrAgentUnavailable) || errors.Is(err, roomcreation.ErrAgentSponsorRequired) {
		return Result{}, ErrForbidden
	}
	if err != nil {
		return Result{}, err
	}
	if err := agentruntimestate.EnsurePerRoomMetaContexts(ctx, queries, resolved.targetActor.ID); err != nil {
		return Result{}, err
	}
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-membership|"+direct.Room.ID); err != nil {
		return Result{}, err
	}
	if _, err := queries.LockActiveRoomForMutation(ctx, direct.Room.ID); err != nil {
		return Result{}, notFound(err)
	}

	targetAuthority := Authority{
		TenantID:  auth.TenantID,
		RoomID:    direct.Room.ID,
		ActorID:   auth.AgentActorID,
		Principal: auth.Principal,
	}
	result, err := s.upsertWatchPRTx(ctx, tx, queries, targetAuthority, normalized)
	if err != nil {
		return Result{}, err
	}
	body, err := json.Marshal(result.Value)
	if err != nil {
		return Result{}, err
	}
	if err := idempotency.Save(ctx, tx, replayKey, requestHash, idempotency.Record{
		ResourceID: result.Value.ID, Status: result.Status, Body: body,
	}); err != nil {
		return Result{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Result{}, err
	}
	if result.settledRunStatus != "" {
		s.notifyRoutineRunSettled(ctx, result.settledTenantID, result.settledRoutineID, result.settledRunStatus)
	}
	return result, nil
}

// StopWatchPRForTargetAgent cancels active composite watch-pr Routines in the
// target specialist Agent's Direct Room with the shared Sponsor, enforcing the
// same Sponsor boundary as UpdateForTargetAgent. It never creates a Direct Room
// if none exists yet.
func (s *Service) StopWatchPRForTargetAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentActorID, key string,
	requestHash []byte,
	input WatchPRStopInput,
) (WatchPRStopResult, error) {
	targetAgentActorID, err := validateCrossAgentWriteContext(auth, targetAgentActorID)
	if err != nil {
		return WatchPRStopResult{}, err
	}
	prSubject, err := NormalizePRSubject(input.PR)
	if err != nil {
		return WatchPRStopResult{}, err
	}
	var mention *string
	if input.MentionActorID != nil {
		trimmed := strings.TrimSpace(*input.MentionActorID)
		if trimmed == "self" {
			target := targetAgentActorID
			mention = &target
		} else if trimmed != "" {
			mention = &trimmed
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return WatchPRStopResult{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if err := tenantmembership.LockAgents(ctx, queries, auth.AgentActorID, targetAgentActorID); err != nil {
		return WatchPRStopResult{}, err
	}
	if err := agentcredential.RevalidateInTx(ctx, tx, *auth.Principal); err != nil {
		if errors.Is(err, agentcredential.ErrInvalid) {
			return WatchPRStopResult{}, ErrNotFound
		}
		return WatchPRStopResult{}, err
	}
	if err := rejectCrossAgentExternalNonOwnerInTx(ctx, queries, auth); err != nil {
		return WatchPRStopResult{}, err
	}

	replayKey := idempotency.AgentKey(auth.AgentActorID, "stopWatchPR:target:"+targetAgentActorID+":"+prSubject, key)
	if err := idempotency.Lock(ctx, tx, replayKey); err != nil {
		return WatchPRStopResult{}, err
	}
	stored, replayed, err := idempotency.Lookup(ctx, tx, replayKey, requestHash)
	if errors.Is(err, idempotency.ErrConflict) {
		return WatchPRStopResult{}, ErrIdempotencyConflict
	}
	if err != nil {
		return WatchPRStopResult{}, err
	}

	resolved, err := resolveSponsorSpecialistInTx(ctx, queries, auth, targetAgentActorID)
	if err != nil {
		return WatchPRStopResult{}, err
	}
	if replayed {
		res, err := replayOf(stored, tx.Commit(ctx))
		if err != nil {
			return WatchPRStopResult{}, err
		}
		return watchPRStopResultFromReminderResult(prSubject, res), nil
	}

	direct, err := queries.GetDirectRoomByPair(ctx, store.GetDirectRoomByPairParams{
		TenantID: auth.TenantID, HumanActorID: resolved.sponsor.ID, AgentActorID: resolved.targetActor.ID,
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && direct.DeletionStartedAt.Valid) {
		empty := Result{Status: http.StatusOK}
		body, marshalErr := json.Marshal(empty.Value)
		if marshalErr != nil {
			return WatchPRStopResult{}, marshalErr
		}
		if err := idempotency.Save(ctx, tx, replayKey, requestHash, idempotency.Record{
			ResourceID: "", Status: empty.Status, Body: body,
		}); err != nil {
			return WatchPRStopResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return WatchPRStopResult{}, err
		}
		return watchPRStopResultFromReminderResult(prSubject, empty), nil
	}
	if err != nil {
		return WatchPRStopResult{}, err
	}
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-membership|"+direct.ID); err != nil {
		return WatchPRStopResult{}, err
	}
	if _, err := queries.LockActiveRoomForMutation(ctx, direct.ID); err != nil {
		return WatchPRStopResult{}, notFound(err)
	}

	targetAuthority := Authority{
		TenantID:  auth.TenantID,
		RoomID:    direct.ID,
		ActorID:   auth.AgentActorID,
		Principal: auth.Principal,
	}
	res, err := s.stopWatchPRTx(ctx, queries, targetAuthority, prSubject, mention)
	if err != nil {
		return WatchPRStopResult{}, err
	}
	body, err := json.Marshal(res.Value)
	if err != nil {
		return WatchPRStopResult{}, err
	}
	if err := idempotency.Save(ctx, tx, replayKey, requestHash, idempotency.Record{
		ResourceID: res.Value.ID, Status: res.Status, Body: body,
	}); err != nil {
		return WatchPRStopResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return WatchPRStopResult{}, err
	}
	return watchPRStopResultFromReminderResult(prSubject, res), nil
}

// UpdateForTargetAgent patches, pauses, or enables a Routine living in the
// target specialist Agent's Direct Room with the shared Sponsor.
func (s *Service) UpdateForTargetAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentActorID, routineID, key string,
	requestHash []byte,
	input UpdateInput,
) (Result, error) {
	targetAgentActorID, err := validateCrossAgentWriteContext(auth, targetAgentActorID)
	if err != nil {
		return Result{}, err
	}
	if input.MentionActorID != nil && *input.MentionActorID != nil {
		trimmed := strings.TrimSpace(**input.MentionActorID)
		if trimmed == "self" {
			target := targetAgentActorID
			ptr := &target
			input.MentionActorID = &ptr
		}
	}
	normalized, err := s.normalizeUpdateInput(input)
	if err != nil {
		return Result{}, err
	}
	return s.writeForTargetAgentRoutine(ctx, auth, targetAgentActorID, "updateRoutine", routineID, key, requestHash,
		func(ctx context.Context, tx pgx.Tx, queries *store.Queries, authority Authority, current store.RoomReminder) (Result, error) {
			return s.applyUpdateTx(ctx, tx, queries, authority, current, input, normalized)
		},
	)
}

// DeleteForTargetAgent removes a Routine living in the target specialist
// Agent's Direct Room with the shared Sponsor.
func (s *Service) DeleteForTargetAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentActorID, routineID, key string,
	requestHash []byte,
	expectedRevision int64,
) (Result, error) {
	targetAgentActorID, err := validateCrossAgentWriteContext(auth, targetAgentActorID)
	if err != nil {
		return Result{}, err
	}
	if expectedRevision < 0 {
		return Result{}, ErrInvalid
	}
	return s.writeForTargetAgentRoutine(ctx, auth, targetAgentActorID, "deleteRoutine", routineID, key, requestHash,
		func(ctx context.Context, _ pgx.Tx, queries *store.Queries, authority Authority, current store.RoomReminder) (Result, error) {
			return s.applyDeleteTx(ctx, queries, authority, current, expectedRevision)
		},
	)
}

// RunNowForTargetAgent fires a Routine living in the target specialist Agent's
// Direct Room with the shared Sponsor once, outside its schedule.
func (s *Service) RunNowForTargetAgent(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentActorID, routineID, key string,
	requestHash []byte,
) (Result, error) {
	targetAgentActorID, err := validateCrossAgentWriteContext(auth, targetAgentActorID)
	if err != nil {
		return Result{}, err
	}
	return s.writeForTargetAgentRoutine(ctx, auth, targetAgentActorID, "runRoutine", routineID, key, requestHash,
		func(ctx context.Context, tx pgx.Tx, queries *store.Queries, authority Authority, current store.RoomReminder) (Result, error) {
			return s.applyRunNowTx(ctx, tx, queries, authority, current)
		},
	)
}

func (s *Service) writeForTargetAgentRoutine(
	ctx context.Context,
	auth agentauth.Authorization,
	targetAgentActorID, operation, routineID, key string,
	requestHash []byte,
	apply func(ctx context.Context, tx pgx.Tx, queries *store.Queries, authority Authority, current store.RoomReminder) (Result, error),
) (Result, error) {
	if strings.TrimSpace(routineID) == "" {
		return Result{}, ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Result{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)

	if err := tenantmembership.LockAgents(ctx, queries, auth.AgentActorID, targetAgentActorID); err != nil {
		return Result{}, err
	}
	if err := agentcredential.RevalidateInTx(ctx, tx, *auth.Principal); err != nil {
		if errors.Is(err, agentcredential.ErrInvalid) {
			return Result{}, ErrNotFound
		}
		return Result{}, err
	}
	if err := rejectCrossAgentExternalNonOwnerInTx(ctx, queries, auth); err != nil {
		return Result{}, err
	}

	replayKey := idempotency.AgentKey(auth.AgentActorID, operation+":target:"+targetAgentActorID+":"+routineID, key)
	if err := idempotency.Lock(ctx, tx, replayKey); err != nil {
		return Result{}, err
	}
	stored, replayed, err := idempotency.Lookup(ctx, tx, replayKey, requestHash)
	if errors.Is(err, idempotency.ErrConflict) {
		return Result{}, ErrIdempotencyConflict
	}
	if err != nil {
		return Result{}, err
	}

	resolved, err := resolveSponsorSpecialistInTx(ctx, queries, auth, targetAgentActorID)
	if err != nil {
		return Result{}, err
	}
	if replayed {
		return replayOf(stored, tx.Commit(ctx))
	}

	direct, err := queries.GetDirectRoomByPair(ctx, store.GetDirectRoomByPairParams{
		TenantID: auth.TenantID, HumanActorID: resolved.sponsor.ID, AgentActorID: resolved.targetActor.ID,
	})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && direct.DeletionStartedAt.Valid) {
		return Result{}, ErrNotFound
	}
	if err != nil {
		return Result{}, err
	}
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-membership|"+direct.ID); err != nil {
		return Result{}, err
	}
	if _, err := queries.LockActiveRoomForMutation(ctx, direct.ID); err != nil {
		return Result{}, notFound(err)
	}
	current, err := queries.LockRoomReminder(ctx, store.LockRoomReminderParams{
		ID: routineID, TenantID: auth.TenantID, RoomID: direct.ID,
	})
	if err != nil {
		return Result{}, notFound(err)
	}

	targetAuthority := Authority{
		TenantID:  auth.TenantID,
		RoomID:    direct.ID,
		ActorID:   auth.AgentActorID,
		Principal: auth.Principal,
	}
	result, err := apply(ctx, tx, queries, targetAuthority, current)
	if err != nil {
		return Result{}, err
	}
	body, err := json.Marshal(result.Value)
	if err != nil {
		return Result{}, err
	}
	if err := idempotency.Save(ctx, tx, replayKey, requestHash, idempotency.Record{
		ResourceID: result.Value.ID, Status: result.Status, Body: body,
	}); err != nil {
		return Result{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Result{}, err
	}
	if result.settledRunStatus != "" {
		s.notifyRoutineRunSettled(ctx, result.settledTenantID, result.settledRoutineID, result.settledRunStatus)
	}
	return result, nil
}
