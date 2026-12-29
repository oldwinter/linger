package agentregistry

import (
	"context"
	"errors"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var (
	// ErrAgentConfigurationConflict reports an Agent configuration revision that changed since the caller read it.
	ErrAgentConfigurationConflict = errors.New("Agent configuration revision changed")
	// ErrAgentUpdateUnavailable reports an Agent that cannot be edited from its current state.
	ErrAgentUpdateUnavailable = errors.New("Agent update is unavailable")
)

// ExecuteTenantAgentUpdate replaces an Agent's Runtime, and possibly moves it
// to another Computer or workspace grant, in one transaction. The target
// Computer may be offline: the Agent waits for it, and Agent Service places it
// there at its next Run. The previous Computer's CLI credentials end in the
// same transaction.
func (s *Service) ExecuteTenantAgentUpdate(
	ctx context.Context,
	accountID, tenantID, actorID string,
	request httpapi.TenantAgentUpdateRequest,
) (httpapi.TenantAgent, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	// The same lock the profile-only update takes.
	if err := queries.AcquireAdvisoryTransactionLock(ctx, tenantID+"|agent-update|"+actorID); err != nil {
		return httpapi.TenantAgent{}, err
	}
	creator, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{TenantID: tenantID, AccountID: textValue(accountID)})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "agent-skill-bindings|"+actorID); err != nil {
		return httpapi.TenantAgent{}, err
	}
	row, err := queries.GetAgentRegistrationForUpdate(ctx, store.GetAgentRegistrationForUpdateParams{ActorID: actorID, TenantID: tenantID})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	switch {
	case EffectiveRegistrationOwner(row.UserArtifactOwnerActorID, row.RepresentedHumanActorID, row.CreatedByActorID) != creator.ID:
		return httpapi.TenantAgent{}, collaboration.ErrAgentSponsorRequired
	case row.Status != "active",
		// Another Me keeps its product-owned description, instructions, and purpose;
		// its Sponsor may only rename it or change its Runtime.
		isAnotherMeImmutableFieldEdited(row, request):
		return httpapi.TenantAgent{}, ErrAgentUpdateUnavailable
	}
	runtime := *request.Runtime
	placement := runtime.Placement
	computerChanged := *placement.ComputerId != row.ComputerID.String
	workspaceGrantChanged := *placement.WorkspaceGrantId != row.WorkspaceGrantID.String
	if row.ConfigurationRevision != request.ExpectedConfigurationRevision {
		// Parallel client switches (such as Local Models switching Another Me
		// and its followers together) can race behind Another Me's automatic
		// follower sync; treat a stale runtime-only write that already matches
		// the synced Runtime as settled instead of failing with a conflict.
		if canTreatStaleFollowerUpdateAsSynced(row, request, computerChanged, workspaceGrantChanged) {
			resolved := runtime
			if computer, err := queries.GetAgentRuntimeLocalComputer(ctx, *placement.ComputerId); err == nil {
				resolved.ReasoningEffort = resolveRegistrationReasoningEffort(
					computer.RuntimeDiagnostics,
					string(*placement.RuntimeType),
					resolved.Model,
					resolved.ReasoningEffort,
				)
			} else if !errors.Is(err, pgx.ErrNoRows) {
				return httpapi.TenantAgent{}, err
			}
			if followerRuntimeMatches(row, string(*placement.RuntimeType), resolved.Model, optionalAgentReasoningEffort(resolved.ReasoningEffort)) {
				return tenantAgentUpdateResponse(ctx, tx, queries, tenantID, actorID, row)
			}
		}
		return httpapi.TenantAgent{}, ErrAgentConfigurationConflict
	}
	var targetComputer store.RuntimeLocalComputer
	var hasTargetComputer bool
	if computerChanged || workspaceGrantChanged {
		if computerChanged {
			if err := lockAgentPlacementComputers(ctx, queries, row.ComputerID.String, *placement.ComputerId); err != nil {
				return httpapi.TenantAgent{}, err
			}
		}
		var err error
		targetComputer, err = requireAgentPlacementTarget(ctx, queries, tenantID, creator.ID, *placement.ComputerId, *placement.WorkspaceGrantId)
		if err != nil {
			return httpapi.TenantAgent{}, err
		}
		hasTargetComputer = true
		// Work held by a Computer that is not online can never finish there.
		// End it before the pending-work gate so the move can proceed.
		previousOnline, err := agentComputerOnline(ctx, queries, row.ComputerID.String)
		if err != nil {
			return httpapi.TenantAgent{}, err
		}
		if !previousOnline {
			if _, err := agentruntimestate.TerminateLocalWorkForUnreachableComputer(ctx, queries, tenantID, actorID); err != nil {
				return httpapi.TenantAgent{}, err
			}
		}
	} else if computer, err := queries.GetAgentRuntimeLocalComputer(ctx, *placement.ComputerId); err == nil {
		targetComputer, hasTargetComputer = computer, true
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return httpapi.TenantAgent{}, err
	}
	if hasTargetComputer {
		runtime.ReasoningEffort = resolveRegistrationReasoningEffort(
			targetComputer.RuntimeDiagnostics,
			string(*placement.RuntimeType),
			runtime.Model,
			runtime.ReasoningEffort,
		)
	}
	pendingLocalWork, err := queries.HasPendingAgentLocalWork(ctx, store.HasPendingAgentLocalWorkParams{TenantID: tenantID, AgentActorID: actorID})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	if pendingLocalWork {
		return httpapi.TenantAgent{}, ErrAgentHasActiveRuns
	}
	description, instructions := row.Description, row.Instructions
	helperPurpose, helperRule := row.HelperPurpose, row.HelperRule
	if request.Description != nil {
		description = *request.Description
	}
	if request.Instructions != nil {
		instructions = *request.Instructions
	}
	if request.HelperPurpose != nil {
		helperPurpose = optionalHelperPurpose(request.HelperPurpose)
	}
	if request.HelperRule != nil {
		helperRule = strings.TrimSpace(*request.HelperRule)
	}
	if err := pauseRoutinesForEdit(ctx, queries, creator.ID, row, request); err != nil {
		return httpapi.TenantAgent{}, err
	}
	nextEffort := optionalAgentReasoningEffort(runtime.ReasoningEffort)
	updated, err := queries.ApplyAgentConfigurationUpdate(ctx, store.ApplyAgentConfigurationUpdateParams{
		ActorID: actorID, TenantID: tenantID,
		ExpectedRevision:        row.ConfigurationRevision,
		NextRevision:            row.ConfigurationRevision + 1,
		Description:             description,
		Instructions:            instructions,
		HelperPurpose:           helperPurpose,
		HelperRule:              helperRule,
		RuntimeModel:            runtime.Model,
		RuntimeReasoningEffort:  nextEffort,
		ComputerID:              *placement.ComputerId,
		LocalRuntimeType:        string(*placement.RuntimeType),
		WorkspaceGrantID:        *placement.WorkspaceGrantId,
		FollowsAnotherMeRuntime: false,
	})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	if updated != 1 {
		return httpapi.TenantAgent{}, ErrAgentConfigurationConflict
	}
	if shouldClearAnotherMeBackgroundFailures(
		row.AgentType,
		anotherMeRuntimeTarget{
			computerID:       row.ComputerID.String,
			runtimeType:      row.LocalRuntimeType.String,
			workspaceGrantID: row.WorkspaceGrantID.String,
			model:            row.RuntimeModel,
			reasoningEffort:  row.RuntimeReasoningEffort.String,
		},
		anotherMeRuntimeTarget{
			computerID:       *placement.ComputerId,
			runtimeType:      string(*placement.RuntimeType),
			workspaceGrantID: *placement.WorkspaceGrantId,
			model:            runtime.Model,
			reasoningEffort:  nextEffort.String,
		},
	) {
		if err := clearAnotherMeBackgroundFailuresTx(ctx, queries, tenantID, actorID); err != nil {
			return httpapi.TenantAgent{}, err
		}
	}
	var prevComputerDiagnostics []byte
	if computerChanged {
		prevComputerDiagnostics = lookupComputerDiagnosticsTx(ctx, queries, row.ComputerID.String)
	} else if hasTargetComputer {
		prevComputerDiagnostics = targetComputer.RuntimeDiagnostics
	}
	var targetDiagnostics []byte
	if hasTargetComputer {
		targetDiagnostics = targetComputer.RuntimeDiagnostics
	}
	var sourceRoomID string
	if request.SourceRoomId != nil {
		sourceRoomID = strings.TrimSpace(*request.SourceRoomId)
	}
	if err := postRuntimeSwitchedNoticeTx(ctx, queries, runtimeSwitchedNoticeParams{
		TenantID:     tenantID,
		Author:       creator,
		AgentActorID: actorID,
		SourceRoomID: sourceRoomID,
		From: runtimeTargetSnapshot{
			RuntimeType:     row.LocalRuntimeType.String,
			Model:           row.RuntimeModel,
			ModelLabel:      resolveDiagnosticModelLabel(prevComputerDiagnostics, row.LocalRuntimeType.String, row.RuntimeModel),
			ReasoningEffort: row.RuntimeReasoningEffort.String,
		},
		To: runtimeTargetSnapshot{
			RuntimeType:     string(*placement.RuntimeType),
			Model:           runtime.Model,
			ModelLabel:      resolveDiagnosticModelLabel(targetDiagnostics, string(*placement.RuntimeType), runtime.Model),
			ReasoningEffort: nextEffort.String,
		},
		Scope: "agent",
	}); err != nil {
		return httpapi.TenantAgent{}, err
	}
	if request.Name != nil {
		if updated, err := queries.UpdateAgentActorDisplayName(ctx, store.UpdateAgentActorDisplayNameParams{
			ID: actorID, TenantID: tenantID, DisplayName: *request.Name,
		}); err != nil || updated != 1 {
			if err == nil {
				err = errors.New("Agent Actor was not updated")
			}
			return httpapi.TenantAgent{}, err
		}
	}
	var syncedAgentIDs []string
	if row.AgentType == "anotherme" && !computerChanged && !workspaceGrantChanged {
		syncedAgentIDs, err = syncAnotherMeRuntimeFollowersTx(
			ctx, queries, tenantID, creator,
			*placement.ComputerId, *placement.WorkspaceGrantId,
			string(*placement.RuntimeType), runtime.Model, nextEffort,
			targetDiagnostics,
		)
		if err != nil {
			return httpapi.TenantAgent{}, err
		}
	}
	if err := createTenantAgentDirectoryDeliveries(ctx, queries, tenantID); err != nil {
		return httpapi.TenantAgent{}, err
	}
	current, err := queries.GetAgentRegistrationForUpdate(ctx, store.GetAgentRegistrationForUpdateParams{ActorID: actorID, TenantID: tenantID})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	agent, err := tenantAgentUpdateResponse(ctx, tx, queries, tenantID, actorID, current)
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	notifiedIDs := make([]string, 0, 1+len(syncedAgentIDs))
	notifiedIDs = append(notifiedIDs, row.AgentManagementID.String)
	notifiedIDs = append(notifiedIDs, syncedAgentIDs...)
	s.NotifyAgentRegistrationsChanged(ctx, notifiedIDs)
	return agent, nil
}

// lockAgentPlacementComputers takes both ends of a placement move in one
// deterministic order. Message creation only locks the selected computer and
// never takes the registration lock, so this closes the move/send TOCTOU
// without introducing an AB-BA lock cycle.
func lockAgentPlacementComputers(
	ctx context.Context,
	queries *store.Queries,
	sourceComputerID, targetComputerID string,
) error {
	ids := make([]string, 0, 2)
	seen := make(map[string]struct{}, 2)
	for _, id := range []string{sourceComputerID, targetComputerID} {
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if _, err := queries.LockAgentRuntimeLocalComputer(ctx, id); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
	}
	return nil
}

// syncAnotherMeRuntimeFollowersTx mirrors an in-place Another Me Runtime
// update to the Sponsor's idle follower Agents on the same Computer and
// workspace grant. Busy followers stay on their active Run and keep following
// for subsequent updates. Locks are acquired in actor_id order after Another Me
// to match SwitchComputerRuntime and avoid lock-order deadlocks.
func syncAnotherMeRuntimeFollowersTx(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	sponsor store.Actor,
	computerID, workspaceGrantID, runtimeType, model string,
	reasoningEffort pgtype.Text,
	computerDiagnostics []byte,
) ([]string, error) {
	sponsorActorID := sponsor.ID
	followerIDs, err := queries.ListSponsorRuntimeFollowerActorIDs(ctx, store.ListSponsorRuntimeFollowerActorIDsParams{
		TenantID:         tenantID,
		SponsorActorID:   sponsorActorID,
		ComputerID:       computerID,
		WorkspaceGrantID: workspaceGrantID,
	})
	if err != nil {
		return nil, err
	}
	var updated []string
	for _, followerID := range followerIDs {
		if err := queries.AcquireAdvisoryTransactionLock(ctx, tenantID+"|agent-update|"+followerID); err != nil {
			return nil, err
		}
		if err := queries.AcquireAdvisoryTransactionLock(ctx, "agent-skill-bindings|"+followerID); err != nil {
			return nil, err
		}
		follower, err := queries.GetAgentRegistrationForUpdate(ctx, store.GetAgentRegistrationForUpdateParams{
			ActorID: followerID, TenantID: tenantID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if follower.Status != "active" || follower.AgentType != "general" ||
			EffectiveRegistrationOwner(follower.UserArtifactOwnerActorID, follower.RepresentedHumanActorID, follower.CreatedByActorID) != sponsorActorID || !follower.FollowsAnotherMeRuntime ||
			follower.ComputerID.String != computerID || follower.WorkspaceGrantID.String != workspaceGrantID {
			continue
		}
		if followerRuntimeMatches(follower, runtimeType, model, reasoningEffort) {
			continue
		}
		pending, err := queries.HasPendingAgentLocalWork(ctx, store.HasPendingAgentLocalWorkParams{
			TenantID: tenantID, AgentActorID: followerID,
		})
		if err != nil {
			return nil, err
		}
		if pending {
			continue
		}
		changed, err := queries.ApplyAgentConfigurationUpdate(ctx, store.ApplyAgentConfigurationUpdateParams{
			ActorID: followerID, TenantID: tenantID,
			ExpectedRevision:        follower.ConfigurationRevision,
			NextRevision:            follower.ConfigurationRevision + 1,
			Description:             follower.Description,
			Instructions:            follower.Instructions,
			HelperPurpose:           follower.HelperPurpose,
			HelperRule:              follower.HelperRule,
			RuntimeModel:            model,
			RuntimeReasoningEffort:  reasoningEffort,
			ComputerID:              computerID,
			LocalRuntimeType:        runtimeType,
			WorkspaceGrantID:        workspaceGrantID,
			FollowsAnotherMeRuntime: true,
		})
		if err != nil {
			return nil, err
		}
		if changed != 1 {
			return nil, ErrAgentConfigurationConflict
		}
		if err := postRuntimeSwitchedNoticeTx(ctx, queries, runtimeSwitchedNoticeParams{
			TenantID:     tenantID,
			Author:       sponsor,
			AgentActorID: followerID,
			From: runtimeTargetSnapshot{
				RuntimeType:     follower.LocalRuntimeType.String,
				Model:           follower.RuntimeModel,
				ModelLabel:      resolveDiagnosticModelLabel(computerDiagnostics, follower.LocalRuntimeType.String, follower.RuntimeModel),
				ReasoningEffort: follower.RuntimeReasoningEffort.String,
			},
			To: runtimeTargetSnapshot{
				RuntimeType:     runtimeType,
				Model:           model,
				ModelLabel:      resolveDiagnosticModelLabel(computerDiagnostics, runtimeType, model),
				ReasoningEffort: reasoningEffort.String,
			},
			Scope: "agent",
		}); err != nil {
			return nil, err
		}
		updated = append(updated, follower.AgentManagementID.String)
	}
	return updated, nil
}

func canTreatStaleFollowerUpdateAsSynced(
	row store.GetAgentRegistrationForUpdateRow,
	request httpapi.TenantAgentUpdateRequest,
	computerChanged, workspaceGrantChanged bool,
) bool {
	return row.AgentType == "general" &&
		row.FollowsAnotherMeRuntime &&
		request.ExpectedConfigurationRevision < row.ConfigurationRevision &&
		!computerChanged && !workspaceGrantChanged &&
		request.Name == nil && request.Description == nil && request.Instructions == nil &&
		request.HelperPurpose == nil && request.HelperRule == nil
}

func followerRuntimeMatches(
	row store.GetAgentRegistrationForUpdateRow,
	runtimeType, model string,
	reasoningEffort pgtype.Text,
) bool {
	return row.LocalRuntimeType.String == runtimeType &&
		row.RuntimeModel == model &&
		row.RuntimeReasoningEffort.Valid == reasoningEffort.Valid &&
		row.RuntimeReasoningEffort.String == reasoningEffort.String
}

// agentComputerOnline reports whether the Computer is online. A Computer that
// no longer exists is not.
func agentComputerOnline(ctx context.Context, queries *store.Queries, computerID string) (bool, error) {
	if computerID == "" {
		return false, nil
	}
	computer, err := queries.GetAgentRuntimeLocalComputer(ctx, computerID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return computer.Status == "online", nil
}

// tenantAgentUpdateResponse commits tx and returns the changed Agent.
func tenantAgentUpdateResponse(ctx context.Context, tx pgx.Tx, queries *store.Queries, tenantID, actorID string, row store.GetAgentRegistrationForUpdateRow) (httpapi.TenantAgent, error) {
	actor, err := queries.GetActor(ctx, store.GetActorParams{ID: actorID, TenantID: tenantID})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	creator, err := queries.GetActor(ctx, store.GetActorParams{ID: row.CreatedByActorID, TenantID: tenantID})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	bindings, err := listAgentRegistrationBindings(ctx, queries, []string{actorID})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	images, err := AgentAvatarImageVersions(ctx, queries, tenantID, []string{actorID})
	if err != nil {
		return httpapi.TenantAgent{}, err
	}
	model := withAgentAvatarImage(tenantAgentModelWithBindings(actor, creator, agentRegistrationFromUpdateRow(row), bindings[actorID]), images)
	if err := tx.Commit(ctx); err != nil {
		return httpapi.TenantAgent{}, err
	}
	return model, nil
}

func agentRegistrationFromUpdateRow(row store.GetAgentRegistrationForUpdateRow) store.AgentRegistration {
	return store.AgentRegistration{
		ActorID: row.ActorID, TenantID: row.TenantID, AgentManagementID: row.AgentManagementID,
		Status: row.Status, Description: row.Description, AvatarKey: row.AvatarKey, ConfigurationRevision: row.ConfigurationRevision,
		RuntimeConfigurationRevision: row.RuntimeConfigurationRevision,
		Instructions:                 row.Instructions, RuntimeModel: row.RuntimeModel,
		RuntimeReasoningEffort: row.RuntimeReasoningEffort,
		ComputerID:             row.ComputerID, LocalRuntimeType: row.LocalRuntimeType, WorkspaceGrantID: row.WorkspaceGrantID,
		CreatedByActorID: row.CreatedByActorID, RepresentedHumanActorID: row.RepresentedHumanActorID,
		UserArtifactOwnerActorID: row.UserArtifactOwnerActorID, VisibilityScope: row.VisibilityScope, AgentType: row.AgentType,
		CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt, FollowsAnotherMeRuntime: row.FollowsAnotherMeRuntime,
		ArchivedAt: row.ArchivedAt, ArchivedByActorID: row.ArchivedByActorID,
		HelperPurpose: row.HelperPurpose, HelperRule: row.HelperRule,
	}
}

func isAnotherMeImmutableFieldEdited(row store.GetAgentRegistrationForUpdateRow, request httpapi.TenantAgentUpdateRequest) bool {
	if row.AgentType != "anotherme" {
		return false
	}
	return request.Description != nil || request.Instructions != nil || request.HelperPurpose != nil || request.HelperRule != nil
}

func pauseRoutinesForEdit(
	ctx context.Context,
	queries *store.Queries,
	creatorID string,
	row store.GetAgentRegistrationForUpdateRow,
	request httpapi.TenantAgentUpdateRequest,
) error {
	if !shouldPauseDirectRoutinesOnPurposeChange(row.HelperPurpose, request.HelperPurpose, request.PauseRoutinesOnPurposeChange) {
		return nil
	}
	_, err := reminder.PauseAgentDirectRoomRoutinesInTx(ctx, queries, row.TenantID, row.ActorID, creatorID)
	return err
}

func shouldPauseDirectRoutinesOnPurposeChange(current pgtype.Text, next *httpapi.HelperPurpose, requested *bool) bool {
	if next != nil && current.Valid && current.String == string(httpapi.HelperPurposeOngoingHelp) && string(*next) != string(httpapi.HelperPurposeOngoingHelp) {
		return requested == nil || *requested
	}
	return requested != nil && *requested
}
