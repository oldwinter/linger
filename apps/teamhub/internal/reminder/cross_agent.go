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
	if auth.Principal == nil || auth.Target.Kind != "room" || auth.RoomID == "" || auth.ParticipantTaskID != "" {
		return Result{}, fmt.Errorf("%w: cross-Agent Routine provisioning requires a Room Context", ErrForbidden)
	}
	targetAgentActorID = strings.TrimSpace(targetAgentActorID)
	if targetAgentActorID == "" {
		return Result{}, ErrInvalid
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

	currentCaller, err := queries.ResolveReminderAgentRoomAuthority(ctx, store.ResolveReminderAgentRoomAuthorityParams{
		ActorID: auth.AgentActorID, AgentManagementID: auth.AgentID, RoomID: auth.RoomID,
	})
	if err != nil {
		return Result{}, notFound(err)
	}
	if currentCaller.TenantID != auth.TenantID || currentCaller.ActorID != auth.AgentActorID {
		return Result{}, ErrNotFound
	}
	if auth.SponsorActorID == "" {
		return Result{}, fmt.Errorf("%w: calling Agent has no active Sponsor", ErrForbidden)
	}
	sponsorMember, err := queries.IsActiveRoomMember(ctx, store.IsActiveRoomMemberParams{
		RoomID: auth.RoomID, TenantID: auth.TenantID, ActorID: auth.SponsorActorID,
	})
	if err != nil {
		return Result{}, err
	}
	if !sponsorMember {
		return Result{}, fmt.Errorf("%w: your Sponsor must be an active member of this Room to provision a Routine for another Agent", ErrForbidden)
	}
	sponsor, err := queries.GetActor(ctx, store.GetActorParams{ID: auth.SponsorActorID, TenantID: auth.TenantID})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && (sponsor.Kind != "human" || !sponsor.AccountID.Valid)) {
		return Result{}, ErrForbidden
	}
	if err != nil {
		return Result{}, err
	}
	reg, err := queries.GetAgentRegistrationByActor(ctx, store.GetAgentRegistrationByActorParams{
		ActorID: targetAgentActorID, TenantID: auth.TenantID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Result{}, fmt.Errorf("%w: target Agent must be an active General Agent owned by your Sponsor", ErrForbidden)
	}
	if err != nil {
		return Result{}, err
	}
	if reg.Status != "active" || reg.AgentType != "general" || reg.CreatedByActorID != auth.SponsorActorID {
		return Result{}, fmt.Errorf("%w: target Agent must be an active General Agent owned by your Sponsor", ErrForbidden)
	}
	targetActor, err := queries.GetActor(ctx, store.GetActorParams{ID: targetAgentActorID, TenantID: auth.TenantID})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && targetActor.Kind != "agent") {
		return Result{}, fmt.Errorf("%w: target Agent is unavailable", ErrForbidden)
	}
	if err != nil {
		return Result{}, err
	}

	if replayed {
		return replayOf(stored, tx.Commit(ctx))
	}

	direct, err := roomcreation.OpenOrCreateDirectRoom(ctx, queries, roomcreation.DirectSpec{
		TenantID: auth.TenantID,
		Human:    sponsor,
		Agent:    targetActor,
		Name:     targetActor.DisplayName,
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
	if err := agentruntimestate.EnsurePerRoomMetaContexts(ctx, queries, targetActor.ID); err != nil {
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
	record, err := queries.CreateRoomReminder(ctx, store.CreateRoomReminderParams{
		ID: ids.New("routine"), TenantID: auth.TenantID, RoomID: direct.Room.ID,
		CreatedByActorID: auth.AgentActorID, Name: normalized.name, Instruction: normalized.instruction,
		MentionActorID:  optionalText(input.MentionActorID),
		CadenceKind:     optionalText(&normalized.cadence.Kind),
		Timezone:        routineTimezone(normalized.cadence),
		Hour:            optionalInt4(normalized.cadence.Hour),
		Minute:          optionalInt4(normalized.cadence.Minute),
		Weekdays:        normalized.cadence.Weekdays,
		IntervalMinutes: optionalInt4(normalized.cadence.IntervalMinutes),
		RunAt:           optionalTimestamptz(normalized.cadence.RunAt),
		CronExpression:  optionalNonEmptyText(normalized.cadence.CronExpression),
		ModelOverride:   optionalText(normalized.modelOverride),
		PrecheckCommand: optionalText(normalized.precheckCommand),
		WaitEventSource: optionalNonEmptyText(normalized.cadence.WaitEventSource),
		WaitEventKey:    optionalNonEmptyText(normalized.cadence.WaitEventKey),
		WaitEventKinds:  normalized.cadence.WaitEventKinds,
		Enabled:         normalized.enabled,
		NextRunAt:       optionalTimestamptz(next),
		TrackingItemID:  normalized.trackingID, TrackingPurpose: normalized.trackingPurpose,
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
	body, err := json.Marshal(result.Value)
	if err != nil {
		return Result{}, err
	}
	if err := idempotency.Save(ctx, tx, replayKey, requestHash, idempotency.Record{
		ResourceID: result.Value.ID, Status: result.Status, Body: body,
	}); err != nil {
		return Result{}, err
	}
	return result, tx.Commit(ctx)
}
