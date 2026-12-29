package agentregistry

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var (
	// ErrHelperNotFound reports a missing or inaccessible Helper resource.
	ErrHelperNotFound = errors.New("Helper resource was not found")
	// ErrHelperInvalidInput reports invalid Helper request input.
	ErrHelperInvalidInput = errors.New("Helper request input is invalid")
	// ErrHelperArchiveUnavailable reports an Agent that cannot be archived (e.g. Another Me or already revoked).
	ErrHelperArchiveUnavailable = errors.New("Agent cannot be archived in its current state")
	// ErrHelperNotArchived reports a restore attempt against an Agent that is not archived.
	ErrHelperNotArchived = errors.New("Agent is not archived")
	// ErrHelperConsentRequired reports a conversation-to-helper write without explicit confirmed=true.
	ErrHelperConsentRequired = errors.New("explicit user confirmation is required")
	// ErrHelperHandoffDigestMismatch reports a handoff commit whose digest does not match confirmed_items.
	ErrHelperHandoffDigestMismatch = errors.New("handoff payload digest does not match confirmed items")
	// ErrHelperKnowledgeDuplicate reports attaching an already-linked Document or Wiki page to a Helper.
	ErrHelperKnowledgeDuplicate = errors.New("knowledge source is already attached to this Helper")
	// ErrHelperRuntimeUnavailable reports creating a Helper without an explicit Runtime or active default placement.
	ErrHelperRuntimeUnavailable = errors.New("no available Runtime placement for the new Helper")
)

// HelperArchiveBlockedError reports structured archive blockers enforced by the requested policies.
type HelperArchiveBlockedError struct {
	ActiveRunCount       int
	PendingDecisionCount int
	OpenWorkItemCount    int
}

// Error summarizes the blockers preventing immediate Helper archive.
func (e *HelperArchiveBlockedError) Error() string {
	parts := make([]string, 0, 3)
	if e.ActiveRunCount > 0 {
		parts = append(parts, fmt.Sprintf("%d active run(s)", e.ActiveRunCount))
	}
	if e.PendingDecisionCount > 0 {
		parts = append(parts, fmt.Sprintf("%d pending decision(s)", e.PendingDecisionCount))
	}
	if e.OpenWorkItemCount > 0 {
		parts = append(parts, fmt.Sprintf("%d open work item(s)", e.OpenWorkItemCount))
	}
	if len(parts) == 0 {
		return "Helper archive is blocked by open work"
	}
	return "Helper archive is blocked by " + strings.Join(parts, ", ")
}

// PreviewTenantAgentArchive computes the authoritative archive impact for a
// Sponsor-owned General Agent without mutating any state.
func (s *Service) PreviewTenantAgentArchive(
	ctx context.Context,
	accountID, tenantID, actorID string,
) (httpapi.AgentArchivePreview, error) {
	tx, queries, err := s.beginReadOnlyHelperTx(ctx)
	if err != nil {
		return httpapi.AgentArchivePreview{}, err
	}
	defer tx.Rollback(ctx)

	caller, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID: tenantID, AccountID: textValue(accountID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.AgentArchivePreview{}, ErrHelperNotFound
	}
	if err != nil {
		return httpapi.AgentArchivePreview{}, err
	}

	reg, err := loadAgentRegistrationRow(ctx, queries, tenantID, actorID)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.AgentArchivePreview{}, ErrHelperNotFound
	}
	if err != nil {
		return httpapi.AgentArchivePreview{}, err
	}
	if EffectiveRegistrationOwner(reg.UserArtifactOwnerActorID, reg.RepresentedHumanActorID, reg.CreatedByActorID) != caller.ID {
		return httpapi.AgentArchivePreview{}, collaboration.ErrAgentSponsorRequired
	}
	if reg.AgentType == "anotherme" || reg.Status == "revoked" {
		return httpapi.AgentArchivePreview{}, ErrHelperArchiveUnavailable
	}

	activeRuns, err := loadAgentArchiveActiveRuns(ctx, queries, tenantID, actorID)
	if err != nil {
		return httpapi.AgentArchivePreview{}, err
	}
	pendingDecisions, err := loadPendingDecisions(ctx, queries, tenantID, actorID)
	if err != nil {
		return httpapi.AgentArchivePreview{}, err
	}
	openWorkItems, err := loadAgentOpenWorkItems(ctx, queries, tenantID, actorID)
	if err != nil {
		return httpapi.AgentArchivePreview{}, err
	}
	routineRows, err := queries.ListAgentOwnedEnabledRoutinesForArchive(ctx, store.ListAgentOwnedEnabledRoutinesForArchiveParams{
		TenantID: tenantID, AgentActorID: actorID,
	})
	if err != nil {
		return httpapi.AgentArchivePreview{}, err
	}
	routinesToPause := make([]httpapi.AgentArchiveRoutineImpact, 0, len(routineRows))
	for _, r := range routineRows {
		impact := httpapi.AgentArchiveRoutineImpact{
			Id:         r.ID,
			Name:       r.Name,
			RoomId:     r.RoomID,
			RoomName:   r.RoomName,
			Enabled:    r.Enabled,
			IsListener: r.IsListener,
		}
		if r.CadenceKind != "" {
			kind := httpapi.RoutineCadenceKind(r.CadenceKind)
			impact.CadenceKind = &kind
		}
		routinesToPause = append(routinesToPause, impact)
	}

	sharedRows, err := queries.ListAgentSharedRoomsForArchive(ctx, store.ListAgentSharedRoomsForArchiveParams{
		TenantID: tenantID, AgentActorID: actorID,
	})
	if err != nil {
		return httpapi.AgentArchivePreview{}, err
	}
	sharedRooms := make([]httpapi.AgentArchiveSharedRoomImpact, 0, len(sharedRows))
	for _, r := range sharedRows {
		sharedRooms = append(sharedRooms, httpapi.AgentArchiveSharedRoomImpact{
			RoomId:                     r.RoomID,
			RoomName:                   r.RoomName,
			EnabledMentionRoutineCount: int(r.EnabledMentionRoutineCount),
		})
	}

	directRoomID, err := findDirectRoom(ctx, queries, tenantID, caller.ID, actorID)
	if err != nil {
		return httpapi.AgentArchivePreview{}, err
	}

	return httpapi.AgentArchivePreview{
		AgentActorId:          actorID,
		Status:                httpapi.TenantAgentStatus(reg.Status),
		ConfigurationRevision: reg.ConfigurationRevision,
		DirectRoomId:          directRoomID,
		CanArchiveImmediately: reg.Status == "active" && len(activeRuns) == 0 && len(pendingDecisions) == 0,
		ActiveRuns:            activeRuns,
		PendingDecisions:      pendingDecisions,
		OpenWorkItems:         openWorkItems,
		RoutinesToPause:       routinesToPause,
		SharedRooms:           sharedRooms,
		Effects: httpapi.AgentArchiveEffects{
			PausesDirectRoutines:         true,
			PreservesHistoryReadOnly:     true,
			PreservesSearch:              true,
			PreservesSharedRooms:         true,
			AutoReopensRoutinesOnRestore: false,
			ReplaysMissedWorkOnRestore:   false,
		},
	}, nil
}

// ArchiveTenantAgent atomically transitions a Sponsor-owned General Agent into
// reversible archived state, enforcing optimistic revision, policy gates,
// routine pausing, wake cleanup, and context suspension without deleting rooms,
// memberships, or history.
func (s *Service) ArchiveTenantAgent(
	ctx context.Context,
	accountID, tenantID, actorID, key string,
	request httpapi.AgentArchiveRequest,
) (idempotency.Result, error) {
	if strings.TrimSpace(key) == "" || request.ExpectedConfigurationRevision < 1 {
		return idempotency.Result{}, ErrHelperInvalidInput
	}
	activeRunPolicy := httpapi.AgentArchiveActiveRunPolicyBlock
	if request.ActiveRunPolicy != nil {
		activeRunPolicy = *request.ActiveRunPolicy
	}
	if activeRunPolicy != httpapi.AgentArchiveActiveRunPolicyBlock && activeRunPolicy != httpapi.AgentArchiveActiveRunPolicyCancelAndArchive {
		return idempotency.Result{}, ErrHelperInvalidInput
	}
	pendingDecisionPolicy := httpapi.AgentArchivePendingDecisionPolicyBlock
	if request.PendingDecisionPolicy != nil {
		pendingDecisionPolicy = *request.PendingDecisionPolicy
	}
	if pendingDecisionPolicy != httpapi.AgentArchivePendingDecisionPolicyBlock && pendingDecisionPolicy != httpapi.AgentArchivePendingDecisionPolicyKeepOpen {
		return idempotency.Result{}, ErrHelperInvalidInput
	}
	openWorkPolicy := httpapi.AgentArchiveOpenWorkPolicyKeepOpen
	if request.OpenWorkPolicy != nil {
		openWorkPolicy = *request.OpenWorkPolicy
	}
	if openWorkPolicy != httpapi.AgentArchiveOpenWorkPolicyKeepOpen && openWorkPolicy != httpapi.AgentArchiveOpenWorkPolicyBlock && openWorkPolicy != httpapi.AgentArchiveOpenWorkPolicyUnassign {
		return idempotency.Result{}, ErrHelperInvalidInput
	}

	for attempt := 1; ; attempt++ {
		result, err := s.archiveTenantAgentAttempt(ctx, accountID, tenantID, actorID, key, request, activeRunPolicy, pendingDecisionPolicy, openWorkPolicy)
		if !errors.Is(err, errAgentRoomsChanged) || attempt == agentDeletionAttempts {
			return result, err
		}
	}
}

func (s *Service) archiveTenantAgentAttempt(
	ctx context.Context,
	accountID, tenantID, actorID, key string,
	request httpapi.AgentArchiveRequest,
	activeRunPolicy httpapi.AgentArchiveActiveRunPolicy,
	pendingDecisionPolicy httpapi.AgentArchivePendingDecisionPolicy,
	openWorkPolicy httpapi.AgentArchiveOpenWorkPolicy,
) (idempotency.Result, error) {
	idemKey := idempotency.AccountKey(accountID, "archiveTenantAgent:"+tenantID+":"+actorID, key)
	requestHash := idempotency.HashRequest(struct {
		ExpectedRevision      int64
		ActiveRunPolicy       httpapi.AgentArchiveActiveRunPolicy
		PendingDecisionPolicy httpapi.AgentArchivePendingDecisionPolicy
		OpenWorkPolicy        httpapi.AgentArchiveOpenWorkPolicy
	}{request.ExpectedConfigurationRevision, activeRunPolicy, pendingDecisionPolicy, openWorkPolicy})

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return idempotency.Result{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)

	if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
		return idempotency.Result{}, err
	}
	record, found, err := lookupIdempotentRecord(ctx, tx, idemKey, requestHash)
	if isIdempotencyConflict(err) {
		return idempotency.Result{}, idempotency.ErrConflict
	}
	if err != nil {
		return idempotency.Result{}, err
	}
	if found {
		if err := tx.Commit(ctx); err != nil {
			return idempotency.Result{}, err
		}
		return idempotentReplay(record), nil
	}

	caller, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID: tenantID, AccountID: textValue(accountID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return idempotency.Result{}, ErrHelperNotFound
	}
	if err != nil {
		return idempotency.Result{}, err
	}

	// Follow the global lock hierarchy: room-membership -> agent-authority ->
	// agent-update -> room_members -> contexts -> agent_registrations.
	roomIDs, err := lockAgentRoomsAndAuthority(ctx, queries, tenantID, actorID)
	if err != nil {
		return idempotency.Result{}, err
	}
	if err := lockAgentUpdateAdvisory(ctx, queries, tenantID, actorID); err != nil {
		return idempotency.Result{}, err
	}
	if err := lockAgentDeletionFinalizationMembers(ctx, queries, actorID, "", roomIDs); err != nil {
		return idempotency.Result{}, err
	}
	if err := agentruntimestate.LockContextsForAgentRevocation(ctx, queries, tenantID, actorID, roomIDs); err != nil {
		return idempotency.Result{}, err
	}

	reg, err := lockAgentRegistrationRow(ctx, queries, tenantID, actorID)
	if errors.Is(err, pgx.ErrNoRows) {
		return idempotency.Result{}, ErrHelperNotFound
	}
	if err != nil {
		return idempotency.Result{}, err
	}
	if EffectiveRegistrationOwner(reg.UserArtifactOwnerActorID, reg.RepresentedHumanActorID, reg.CreatedByActorID) != caller.ID {
		return idempotency.Result{}, collaboration.ErrAgentSponsorRequired
	}
	if reg.AgentType == "anotherme" || reg.Status == "revoked" {
		return idempotency.Result{}, ErrHelperArchiveUnavailable
	}
	if reg.Status == "archived" {
		return idempotency.Result{}, ErrAgentConfigurationConflict
	}
	if reg.ConfigurationRevision != request.ExpectedConfigurationRevision {
		return idempotency.Result{}, ErrAgentConfigurationConflict
	}

	activeRuns, err := loadAgentArchiveActiveRuns(ctx, queries, tenantID, actorID)
	if err != nil {
		return idempotency.Result{}, err
	}
	pendingDecisions, err := loadPendingDecisions(ctx, queries, tenantID, actorID)
	if err != nil {
		return idempotency.Result{}, err
	}
	openWorkItems, err := loadAgentOpenWorkItems(ctx, queries, tenantID, actorID)
	if err != nil {
		return idempotency.Result{}, err
	}

	blocked := &HelperArchiveBlockedError{}
	if len(activeRuns) > 0 && activeRunPolicy == httpapi.AgentArchiveActiveRunPolicyBlock {
		blocked.ActiveRunCount = len(activeRuns)
	}
	if len(pendingDecisions) > 0 && pendingDecisionPolicy == httpapi.AgentArchivePendingDecisionPolicyBlock {
		blocked.PendingDecisionCount = len(pendingDecisions)
	}
	if len(openWorkItems) > 0 && openWorkPolicy == httpapi.AgentArchiveOpenWorkPolicyBlock {
		blocked.OpenWorkItemCount = len(openWorkItems)
	}
	if blocked.ActiveRunCount > 0 || blocked.PendingDecisionCount > 0 || blocked.OpenWorkItemCount > 0 {
		return idempotency.Result{}, blocked
	}

	// Pause Direct Room and template Routines before taking Room sequence or
	// tenant directory delivery locks.
	pausedRoutineIDs, err := reminder.PauseAgentDirectAndTemplateRoutinesInTx(ctx, queries, tenantID, actorID, caller.ID)
	if err != nil {
		return idempotency.Result{}, err
	}
	if err := queries.DeleteAgentUndeliveredWakes(ctx, store.DeleteAgentUndeliveredWakesParams{
		TenantID: tenantID, AgentActorID: actorID,
	}); err != nil {
		return idempotency.Result{}, err
	}

	keptPendingDecisionIDs := make([]httpapi.Id, 0, len(pendingDecisions))
	for _, d := range pendingDecisions {
		keptPendingDecisionIDs = append(keptPendingDecisionIDs, d.DecisionId)
	}
	keptOpenWorkItemIDs := make([]httpapi.Id, 0, len(openWorkItems))
	unassignedWorkItemIDs := make([]httpapi.Id, 0)
	if openWorkPolicy == httpapi.AgentArchiveOpenWorkPolicyUnassign && len(openWorkItems) > 0 {
		unassigned, unassignErr := queries.UnassignAgentOpenWorkItemsForArchive(ctx, store.UnassignAgentOpenWorkItemsForArchiveParams{
			TenantID: tenantID, AgentActorID: actorID,
		})
		if unassignErr != nil {
			return idempotency.Result{}, unassignErr
		}
		unassignedWorkItemIDs = append(unassignedWorkItemIDs, unassigned...)
	} else {
		for _, wi := range openWorkItems {
			keptOpenWorkItemIDs = append(keptOpenWorkItemIDs, wi.Id)
		}
	}

	updated, err := queries.ArchiveAgentRegistration(ctx, store.ArchiveAgentRegistrationParams{
		ArchivedByActorID: caller.ID,
		ActorID:           actorID,
		TenantID:          tenantID,
		ExpectedRevision:  pgtype.Int8{Int64: request.ExpectedConfigurationRevision, Valid: true},
	})
	if err != nil {
		return idempotency.Result{}, err
	}
	if updated != 1 {
		return idempotency.Result{}, ErrAgentConfigurationConflict
	}

	canceledRunIDs, err := agentruntimestate.SuspendContextsForAgentArchive(ctx, queries, tenantID, actorID)
	if err != nil {
		return idempotency.Result{}, err
	}
	if canceledRunIDs == nil {
		canceledRunIDs = []string{}
	}
	if pausedRoutineIDs == nil {
		pausedRoutineIDs = []string{}
	}

	if err := broadcastTenantAgentDirectoryUpdate(ctx, queries, tenantID); err != nil {
		return idempotency.Result{}, err
	}
	refreshed, err := lockAgentRegistrationRow(ctx, queries, tenantID, actorID)
	if err != nil {
		return idempotency.Result{}, err
	}
	agentModel, err := buildTenantAgentModelInTx(ctx, queries, tenantID, caller.ID, refreshed)
	if err != nil {
		return idempotency.Result{}, err
	}

	resp := httpapi.AgentArchiveResponse{
		Agent:                  agentModel,
		CanceledRunIds:         canceledRunIDs,
		KeptOpenWorkItemIds:    keptOpenWorkItemIDs,
		KeptPendingDecisionIds: keptPendingDecisionIDs,
		PausedRoutineIds:       pausedRoutineIDs,
		UnassignedWorkItemIds:  unassignedWorkItemIDs,
	}
	body, err := json.Marshal(resp)
	if err != nil {
		return idempotency.Result{}, err
	}
	if err := idempotency.Save(ctx, tx, idemKey, requestHash, idempotency.Record{
		ResourceID: actorID, Status: http.StatusOK, Body: body,
	}); err != nil {
		return idempotency.Result{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return idempotency.Result{}, err
	}
	s.NotifyAgentRegistrationChanged(ctx, reg.AgentManagementID.String)
	return idempotency.Result{Status: http.StatusOK, Body: body}, nil
}

// RestoreTenantAgent returns an archived Helper back to active status without
// backfilling missed wakes or auto-re-enabling paused Routines.
func (s *Service) RestoreTenantAgent(
	ctx context.Context,
	accountID, tenantID, actorID, key string,
	request httpapi.AgentRestoreRequest,
) (idempotency.Result, error) {
	if strings.TrimSpace(key) == "" || request.ExpectedConfigurationRevision < 1 {
		return idempotency.Result{}, ErrHelperInvalidInput
	}
	idemKey := idempotency.AccountKey(accountID, "restoreTenantAgent:"+tenantID+":"+actorID, key)
	requestHash := idempotency.HashRequest(request)

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return idempotency.Result{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)

	if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
		return idempotency.Result{}, err
	}
	record, found, err := lookupIdempotentRecord(ctx, tx, idemKey, requestHash)
	if isIdempotencyConflict(err) {
		return idempotency.Result{}, idempotency.ErrConflict
	}
	if err != nil {
		return idempotency.Result{}, err
	}
	if found {
		if err := tx.Commit(ctx); err != nil {
			return idempotency.Result{}, err
		}
		return idempotentReplay(record), nil
	}

	caller, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID: tenantID, AccountID: textValue(accountID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return idempotency.Result{}, ErrHelperNotFound
	}
	if err != nil {
		return idempotency.Result{}, err
	}
	if err := tenantmembership.LockAgent(ctx, queries, actorID); err != nil {
		return idempotency.Result{}, err
	}
	if err := lockAgentUpdateAdvisory(ctx, queries, tenantID, actorID); err != nil {
		return idempotency.Result{}, err
	}
	reg, err := lockAgentRegistrationRow(ctx, queries, tenantID, actorID)
	if errors.Is(err, pgx.ErrNoRows) {
		return idempotency.Result{}, ErrHelperNotFound
	}
	if err != nil {
		return idempotency.Result{}, err
	}
	if EffectiveRegistrationOwner(reg.UserArtifactOwnerActorID, reg.RepresentedHumanActorID, reg.CreatedByActorID) != caller.ID {
		return idempotency.Result{}, collaboration.ErrAgentSponsorRequired
	}
	if reg.Status != "archived" {
		return idempotency.Result{}, ErrHelperNotArchived
	}
	if reg.ConfigurationRevision != request.ExpectedConfigurationRevision {
		return idempotency.Result{}, ErrAgentConfigurationConflict
	}

	// Ensure no stale proactive wakes remain and advance any still-enabled
	// shared-room Routines past now without backfilling missed occurrences.
	if err := queries.DeleteAgentUndeliveredWakes(ctx, store.DeleteAgentUndeliveredWakesParams{
		TenantID: tenantID, AgentActorID: actorID,
	}); err != nil {
		return idempotency.Result{}, err
	}
	if err := reminder.AdvancePastDueForRestoredAgentTx(ctx, tx, queries, tenantID, actorID, time.Now().UTC()); err != nil {
		return idempotency.Result{}, err
	}

	restored, err := queries.RestoreAgentRegistration(ctx, store.RestoreAgentRegistrationParams{
		ActorID:          actorID,
		TenantID:         tenantID,
		ExpectedRevision: pgtype.Int8{Int64: request.ExpectedConfigurationRevision, Valid: true},
	})
	if err != nil {
		return idempotency.Result{}, err
	}
	if restored != 1 {
		return idempotency.Result{}, ErrAgentConfigurationConflict
	}

	openWorkItems, err := loadAgentOpenWorkItems(ctx, queries, tenantID, actorID)
	if err != nil {
		return idempotency.Result{}, err
	}
	pendingDecisions, err := loadPendingDecisions(ctx, queries, tenantID, actorID)
	if err != nil {
		return idempotency.Result{}, err
	}
	pausedRoutineCount, err := queries.CountAgentPausedDirectAndTemplateRoutines(ctx, store.CountAgentPausedDirectAndTemplateRoutinesParams{
		TenantID: tenantID, AgentActorID: actorID,
	})
	if err != nil {
		return idempotency.Result{}, err
	}

	if err := broadcastTenantAgentDirectoryUpdate(ctx, queries, tenantID); err != nil {
		return idempotency.Result{}, err
	}
	refreshed, err := lockAgentRegistrationRow(ctx, queries, tenantID, actorID)
	if err != nil {
		return idempotency.Result{}, err
	}
	agentModel, err := buildTenantAgentModelInTx(ctx, queries, tenantID, caller.ID, refreshed)
	if err != nil {
		return idempotency.Result{}, err
	}

	resp := httpapi.AgentRestoreResponse{
		Agent:                agentModel,
		OpenWorkItemCount:    len(openWorkItems),
		PausedRoutineCount:   int(pausedRoutineCount),
		PendingDecisionCount: len(pendingDecisions),
	}
	body, err := json.Marshal(resp)
	if err != nil {
		return idempotency.Result{}, err
	}
	if err := idempotency.Save(ctx, tx, idemKey, requestHash, idempotency.Record{
		ResourceID: actorID, Status: http.StatusOK, Body: body,
	}); err != nil {
		return idempotency.Result{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return idempotency.Result{}, err
	}
	s.NotifyAgentRegistrationChanged(ctx, reg.AgentManagementID.String)
	return idempotency.Result{Status: http.StatusOK, Body: body}, nil
}

func loadAgentArchiveActiveRuns(ctx context.Context, queries *store.Queries, tenantID, actorID string) ([]httpapi.AgentArchiveActiveRun, error) {
	runs, err := queries.ListAgentActiveRunBlockers(ctx, store.ListAgentActiveRunBlockersParams{
		TenantID: tenantID, AgentActorID: actorID,
	})
	if err != nil {
		return nil, err
	}
	steers, err := queries.ListAgentSteeringInputBlockers(ctx, store.ListAgentSteeringInputBlockersParams{
		TenantID: tenantID, AgentActorID: actorID,
	})
	if err != nil {
		return nil, err
	}
	result := make([]httpapi.AgentArchiveActiveRun, 0, len(runs)+len(steers))
	for _, r := range runs {
		item := httpapi.AgentArchiveActiveRun{
			RunId:      r.RunID,
			ContextKey: r.ContextKey,
			Status:     httpapi.AgentArchiveActiveRunStatus(r.Status),
		}
		if r.RoomID != "" {
			rid := r.RoomID
			item.RoomId = &rid
		}
		if r.TaskID != "" {
			tid := r.TaskID
			item.TaskId = &tid
		}
		result = append(result, item)
	}
	for _, st := range steers {
		item := httpapi.AgentArchiveActiveRun{
			RunId:      st.InputID,
			ContextKey: st.ContextKey,
			Status:     httpapi.AgentArchiveActiveRunStatusSteering,
		}
		if st.RoomID != "" {
			rid := st.RoomID
			item.RoomId = &rid
		}
		if st.TaskID != "" {
			tid := st.TaskID
			item.TaskId = &tid
		}
		result = append(result, item)
	}
	return result, nil
}

func loadAgentPendingDecisions(ctx context.Context, queries *store.Queries, tenantID, actorID string) ([]httpapi.HelperPendingDecision, error) {
	rows, err := queries.ListAgentPendingDecisionBlockers(ctx, store.ListAgentPendingDecisionBlockersParams{
		TenantID: tenantID, AgentActorID: actorID,
	})
	if err != nil {
		return nil, err
	}
	result := make([]httpapi.HelperPendingDecision, 0, len(rows))
	for _, row := range rows {
		item := httpapi.HelperPendingDecision{
			DecisionId: row.ID,
			MessageId:  row.MessageID,
			RoomId:     row.RoomID,
			RoomName:   row.RoomName,
			CreatedAt:  row.CreatedAt.Time,
		}
		if row.Title != "" {
			title := row.Title
			item.Title = &title
		}
		if row.WorkItemID != "" {
			wi := row.WorkItemID
			item.WorkItemId = &wi
		}
		result = append(result, item)
	}
	return result, nil
}

func loadAgentOpenWorkItems(ctx context.Context, queries *store.Queries, tenantID, actorID string) ([]httpapi.AgentArchiveOpenWorkItem, error) {
	rows, err := queries.ListAgentOpenWorkItemBlockers(ctx, store.ListAgentOpenWorkItemBlockersParams{
		TenantID: tenantID, AgentActorID: actorID,
	})
	if err != nil {
		return nil, err
	}
	result := make([]httpapi.AgentArchiveOpenWorkItem, 0, len(rows))
	for _, row := range rows {
		item := httpapi.AgentArchiveOpenWorkItem{
			Id:     row.ID,
			Number: row.Number,
			Kind:   httpapi.WorkItemKind(row.Kind),
			State:  httpapi.WorkItemState(row.State),
			Title:  row.Title,
		}
		if row.OriginRoomID != "" {
			rid := row.OriginRoomID
			item.OriginRoomId = &rid
		}
		if row.WorkRoomID != "" {
			rid := row.WorkRoomID
			item.WorkRoomId = &rid
		}
		if row.TaskExecutionStatus != "" {
			status := httpapi.TaskExecutionStatus(row.TaskExecutionStatus)
			item.ActiveTaskStatus = &status
		}
		result = append(result, item)
	}
	return result, nil
}

func buildTenantAgentModelInTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID, viewerActorID string,
	row store.GetAgentRegistrationForUpdateRow,
) (httpapi.TenantAgent, error) {
	actor, err := loadTenantActorByID(ctx, queries, tenantID, row.ActorID)
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	creator, err := loadTenantActorByID(ctx, queries, tenantID, row.CreatedByActorID)
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	bindings, err := listAgentRegistrationBindings(ctx, queries, []string{row.ActorID})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	images, err := loadSingleAgentAvatarVersion(ctx, queries, tenantID, row.ActorID)
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	model := withAgentAvatarImage(tenantAgentModelWithBindings(actor, creator, agentRegistrationFromUpdateRow(row), bindings[row.ActorID]), images)
	if rid, lookupErr := findDirectRoom(ctx, queries, tenantID, viewerActorID, row.ActorID); lookupErr == nil && rid != nil {
		model.DirectRoomId = rid
	}
	return model, nil
}
