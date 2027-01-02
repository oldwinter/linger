package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const cliActionCodeRoomDelete = "room.delete"

type agentActiveRoomMembershipChecker interface {
	IsAgentActiveRoomMember(ctx context.Context, tenantID, agentActorID, roomID string) (bool, error)
}

type agentRoomReadAuthorizer interface {
	agentActiveRoomMembershipChecker
	GetRoom(ctx context.Context, accountID, roomID string) (httpapi.Room, error)
}

type agentRoomLifecycleService interface {
	agentRoomReadAuthorizer
	PreflightUpdateRoom(ctx context.Context, accountID, tenantID, roomID string) (httpapi.Room, error)
	UpdateRoom(ctx context.Context, accountID, roomID string, request httpapi.RoomUpdateRequest) (httpapi.Room, error)
	UpdateRoomWithExpectedVersion(ctx context.Context, accountID, tenantID, roomID string, request httpapi.RoomUpdateRequest, expectedStateVersion string) (httpapi.Room, error)
	PreflightSetRoomArchive(ctx context.Context, accountID, tenantID, roomID string) (httpapi.Room, error)
	SetRoomArchive(ctx context.Context, accountID, roomID string, archived, keepChildSideChats bool) (httpapi.Room, error)
	SetRoomArchiveWithExpectedVersion(ctx context.Context, accountID, tenantID, roomID string, archived, keepChildSideChats bool, expectedStateVersion string) (httpapi.Room, error)
	SetRoomArchiveWithOptions(ctx context.Context, accountID, tenantID, roomID string, opts collaboration.SetRoomArchiveOptions) (httpapi.Room, error)
	PreflightDeleteRoom(ctx context.Context, accountID, tenantID, roomID string) (httpapi.Room, error)
	DeleteRoom(ctx context.Context, accountID, roomID string) error
}

var _ agentRoomLifecycleService = (*collaboration.Service)(nil)

type roomDeleteConfirmParams struct {
	RoomID   string `json:"room_id"`
	TenantID string `json:"tenant_id"`
}

func (a *App) roomLifecycleService() agentRoomLifecycleService {
	if a.agentRoomLifecycle != nil {
		return a.agentRoomLifecycle
	}
	if a.collaboration != nil {
		return a.collaboration
	}
	return nil
}

// registerRoomCliActionHandlers binds Wave 2 Room Tier C confirmation executors
// on the App's CliActionRegistry so approved deletion cards execute cleanly.
func (a *App) registerRoomCliActionHandlers() {
	if a == nil || a.cliActions == nil {
		return
	}
	if _, exists := a.cliActions.Lookup(cliActionCodeRoomDelete); exists {
		return
	}
	_ = a.cliActions.Register(cliActionCodeRoomDelete, a.roomDeleteExecutor())
}

func resolveAgentTargetRoomID(requested *string, auth agentauth.Authorization) (string, bool) {
	roomID := strings.TrimSpace(auth.RoomID)
	if requested != nil && strings.TrimSpace(*requested) != "" {
		roomID = strings.TrimSpace(*requested)
	}
	if !isValidAgentIdentifier(roomID) {
		return "", false
	}
	return roomID, true
}

func (a *App) requireAgentTargetRoomID(c *gin.Context, requested *string, auth agentauth.Authorization) (string, bool) {
	roomID, valid := resolveAgentTargetRoomID(requested, auth)
	if !valid {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "room_id is required when no active Room context is set")
		return "", false
	}
	return roomID, true
}

func verifyAgentRoomInTenant(
	ctx context.Context,
	svc interface {
		GetRoom(ctx context.Context, accountID, roomID string) (httpapi.Room, error)
	},
	accountID, tenantID, roomID string,
) (httpapi.Room, error) {
	room, err := svc.GetRoom(ctx, accountID, roomID)
	if err != nil {
		return httpapi.Room{}, err
	}
	if room.TenantId != tenantID {
		return httpapi.Room{}, pgx.ErrNoRows
	}
	return room, nil
}

func verifyAgentRoomReadAccess(
	ctx context.Context,
	svc agentRoomReadAuthorizer,
	auth agentauth.Authorization,
	roomID string,
) (httpapi.Room, error) {
	if auth.Principal == nil {
		return httpapi.Room{}, pgx.ErrNoRows
	}
	if auth.AgentType != "anotherme" || auth.ParticipantTaskID != "" {
		if auth.ParticipantTaskID != "" {
			ctxRoomID := strings.TrimSpace(auth.RoomID)
			if ctxRoomID == "" || roomID != ctxRoomID {
				return httpapi.Room{}, pgx.ErrNoRows
			}
		}
		isMember, err := svc.IsAgentActiveRoomMember(ctx, auth.TenantID, auth.AgentActorID, roomID)
		if err != nil {
			return httpapi.Room{}, err
		}
		if !isMember {
			return httpapi.Room{}, pgx.ErrNoRows
		}
	}
	return verifyAgentRoomInTenant(ctx, svc, auth.SponsorAccountID, auth.TenantID, roomID)
}

func (a *App) getAgentRoom(c *gin.Context) {
	auth, ok := a.authorizeSponsorScopedAction(c, "room_get", "Room read")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentRoomGetRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	roomID, valid := a.requireAgentTargetRoomID(c, req.RoomId, auth)
	if !valid {
		return
	}
	svc := a.roomLifecycleService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Room service is unavailable")
		return
	}
	room, err := verifyAgentRoomReadAccess(c.Request.Context(), svc, auth, roomID)
	if a.writeAgentRoomLifecycleError(c, "get agent room", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentRoomDetail(room))
}

func (a *App) updateAgentRoom(c *gin.Context) {
	auth, ok := a.authorizeSponsorScopedAction(c, "room_update", "Room update")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentRoomUpdateRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	roomID, valid := a.requireAgentTargetRoomID(c, req.RoomId, auth)
	if !valid {
		return
	}
	expectedVersion, ok := a.parseOptionalExpectedStateVersion(c, req.ExpectedStateVersion)
	if !ok {
		return
	}
	if (req.Name == nil && req.Description == nil) || !validRoomText(req.Name, req.Description) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Specify a valid Room name (1-120 characters) or description (at most 2000 characters)")
		return
	}
	svc := a.roomLifecycleService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Room service is unavailable")
		return
	}
	if derefBool(req.DryRun) {
		room, err := svc.PreflightUpdateRoom(c.Request.Context(), auth.SponsorAccountID, auth.TenantID, roomID)
		if a.writeAgentRoomLifecycleError(c, "preflight update agent room", err) {
			return
		}
		currentVersion := collaboration.RoomUpdateStateVersion(room)
		if !a.verifyAgentExpectedStateVersion(c, expectedVersion, currentVersion, "Room") {
			return
		}
		changes := make([]teamhubagentapi.AgentDryRunDiffChange, 0, 2)
		changed := false
		if req.Name != nil {
			nextName := strings.TrimSpace(*req.Name)
			if nextName != room.Name {
				changed = true
			}
			changes = append(changes, dryRunDiffChange("name", room.Name, nextName))
		}
		if req.Description != nil {
			beforeDesc := derefString(room.Description)
			afterDesc := *req.Description
			if afterDesc != beforeDesc {
				changed = true
			}
			changes = append(changes, dryRunDiffChange("description", beforeDesc, afterDesc))
		}
		affectedCount := 0
		riskFlags := []teamhubagentapi.AgentDryRunRiskFlag{}
		if changed {
			affectedCount = 1
			riskFlags = append(riskFlags, teamhubagentapi.AgentDryRunRiskFlagMetadataChange)
		}
		state := roomArchiveStateLabel(room)
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "room_update",
			AffectedCount:        affectedCount,
			ExpectedStateVersion: currentVersion,
			RiskFlags:            riskFlags,
			ResourceType:         "room",
			TargetID:             room.Id,
			TargetName:           room.Name,
			StateBefore:          state,
			StateAfter:           state,
			Summary:              fmt.Sprintf("Update Room %q (%s) metadata", room.Name, room.Id),
			Changes:              changes,
		})
		return
	}
	updated, err := svc.UpdateRoomWithExpectedVersion(
		c.Request.Context(),
		auth.SponsorAccountID,
		auth.TenantID,
		roomID,
		httpapi.RoomUpdateRequest{
			Name:        req.Name,
			Description: req.Description,
		},
		expectedVersion,
	)
	if a.writeAgentRoomLifecycleError(c, "update agent room", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentRoomDetail(updated))
}

func (a *App) updateAgentRoomArchive(c *gin.Context) {
	auth, ok := a.authorizeSponsorScopedAction(c, "room_archive_update", "Room archive")
	if !ok {
		return
	}
	var req struct {
		RoomId               *string   `json:"room_id,omitempty"`
		Archived             *bool     `json:"archived"`
		PauseRoutineIds      *[]string `json:"pause_routine_ids,omitempty"`
		KeepRoutinesPaused   *bool     `json:"keep_routines_paused,omitempty"`
		DryRun               *bool     `json:"dry_run,omitempty"`
		ExpectedStateVersion *string   `json:"expected_state_version,omitempty"`
		OperationId          *string   `json:"operation_id,omitempty"`
	}
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	if req.Archived == nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "archived must be a boolean")
		return
	}
	keepRoutinesPaused := derefBool(req.KeepRoutinesPaused)
	var rawPauseIDs []string
	if req.PauseRoutineIds != nil {
		rawPauseIDs = *req.PauseRoutineIds
	}
	if *req.Archived && (len(rawPauseIDs) > 0 || keepRoutinesPaused) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, collaboration.ErrPauseRoutinesOnArchive.Error())
		return
	}
	if keepRoutinesPaused && len(rawPauseIDs) > 0 {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "keep_routines_paused and pause_routine_ids are mutually exclusive")
		return
	}
	pauseRoutineIDs, normErr := collaboration.NormalizePauseRoutineIDs(rawPauseIDs)
	if normErr != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, normErr.Error())
		return
	}
	roomID, valid := a.requireAgentTargetRoomID(c, req.RoomId, auth)
	if !valid {
		return
	}
	expectedVersion, ok := a.parseOptionalExpectedStateVersion(c, req.ExpectedStateVersion)
	if !ok {
		return
	}
	svc := a.roomLifecycleService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Room service is unavailable")
		return
	}
	if derefBool(req.DryRun) {
		room, err := svc.PreflightSetRoomArchive(c.Request.Context(), auth.SponsorAccountID, auth.TenantID, roomID)
		if a.writeAgentRoomLifecycleError(c, "preflight update agent room archive", err) {
			return
		}
		currentVersion := collaboration.RoomArchiveStateVersion(room)
		if !a.verifyAgentExpectedStateVersion(c, expectedVersion, currentVersion, "Room") {
			return
		}
		currentlyArchived := room.ArchivedAt != nil
		targetArchived := *req.Archived
		stateBefore := roomArchiveStateLabel(room)
		stateAfter := "active"
		verb := "Unarchive"
		actionKind := "unarchive"
		if targetArchived {
			stateAfter = "archived"
			verb = "Archive"
			actionKind = "archive"
		}
		affectedCount := 0
		riskFlags := []teamhubagentapi.AgentDryRunRiskFlag{}
		if currentlyArchived != targetArchived {
			affectedCount = 1
			riskFlags = append(riskFlags, teamhubagentapi.AgentDryRunRiskFlagArchiveStateChange)
		}
		changes := []teamhubagentapi.AgentDryRunDiffChange{
			dryRunDiffChange("archived", strconv.FormatBool(currentlyArchived), strconv.FormatBool(targetArchived)),
		}
		routines, routinesErr := a.listRoomRoutinesForDryRun(c.Request.Context(), auth.TenantID, room.Id)
		if a.writeAgentRoomLifecycleError(c, "list room routines for archive dry-run", routinesErr) {
			return
		}
		changes = appendRoomRoutineDryRunChanges(changes, routines, actionKind, pauseRoutineIDs, keepRoutinesPaused, time.Now().UTC())
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "room_archive_update",
			AffectedCount:        affectedCount,
			ExpectedStateVersion: currentVersion,
			RiskFlags:            riskFlags,
			ResourceType:         "room",
			TargetID:             room.Id,
			TargetName:           room.Name,
			StateBefore:          stateBefore,
			StateAfter:           stateAfter,
			Summary:              fmt.Sprintf("%s Room %q (%s)", verb, room.Name, room.Id),
			Changes:              changes,
		})
		return
	}
	room, err := svc.SetRoomArchiveWithOptions(
		c.Request.Context(),
		auth.SponsorAccountID,
		auth.TenantID,
		roomID,
		collaboration.SetRoomArchiveOptions{
			Archived:             *req.Archived,
			ExpectedStateVersion: expectedVersion,
			PauseRoutineIDs:      pauseRoutineIDs,
			KeepRoutinesPaused:   keepRoutinesPaused,
		},
	)
	if a.writeAgentRoomLifecycleError(c, "update agent room archive", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentRoomDetail(room))
}

func (a *App) deleteAgentRoom(c *gin.Context) {
	auth, ok := a.authorizeSponsorScopedAction(c, "room_delete", "Room deletion")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentRoomDeleteRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	roomID := strings.TrimSpace(req.RoomId)
	if roomID == "" || len(roomID) > 128 || !utf8.ValidString(roomID) || strings.ContainsAny(roomID, " \t\r\n\x00") {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Explicit room_id is required to delete a Room")
		return
	}
	expectedVersion, ok := a.parseOptionalExpectedStateVersion(c, req.ExpectedStateVersion)
	if !ok {
		return
	}
	svc := a.roomLifecycleService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Room service is unavailable")
		return
	}
	room, err := svc.PreflightDeleteRoom(c.Request.Context(), auth.SponsorAccountID, auth.TenantID, roomID)
	if a.writeAgentRoomLifecycleError(c, "preflight delete agent room", err) {
		return
	}
	currentVersion := roomDeleteStateVersion(room)
	if !a.verifyAgentExpectedStateVersion(c, expectedVersion, currentVersion, "Room") {
		return
	}
	currentState := roomArchiveStateLabel(room)
	summary := fmt.Sprintf("Permanently delete Room %q (%s)", room.Name, room.Id)
	if derefBool(req.DryRun) {
		changes := []teamhubagentapi.AgentDryRunDiffChange{
			dryRunDiffChange("room_id", room.Id, "deleted"),
			dryRunDiffChange("room_name", room.Name, ""),
			dryRunDiffChange("action", currentState, "permanent_delete"),
		}
		routines, routinesErr := a.listRoomRoutinesForDryRun(c.Request.Context(), auth.TenantID, room.Id)
		if a.writeAgentRoomLifecycleError(c, "list room routines for delete dry-run", routinesErr) {
			return
		}
		changes = appendRoomRoutineDryRunChanges(changes, routines, "delete", nil, false, time.Now().UTC())
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "room_delete",
			RequiresConfirmation: true,
			AffectedCount:        1,
			ExpectedStateVersion: currentVersion,
			RiskFlags: []teamhubagentapi.AgentDryRunRiskFlag{
				teamhubagentapi.AgentDryRunRiskFlagDestructive,
				teamhubagentapi.AgentDryRunRiskFlagIrreversible,
				teamhubagentapi.AgentDryRunRiskFlagConfirmationRequired,
			},
			ResourceType: "room",
			TargetID:     room.Id,
			TargetName:   room.Name,
			StateBefore:  currentState,
			StateAfter:   "deleted",
			Summary:      summary,
			Changes:      changes,
		})
		return
	}
	paramsBytes, err := json.Marshal(roomDeleteConfirmParams{
		RoomID:   room.Id,
		TenantID: auth.TenantID,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare Room deletion confirmation")
		return
	}
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:           cliActionCodeRoomDelete,
		Domain:               "room",
		RiskLevel:            "high",
		ExpectedStateVersion: currentVersion,
		Params:               paramsBytes,
		FrozenDiff: []typedcard.CliActionDiffItem{
			{Field: "room_id", Before: room.Id, After: "deleted"},
			{Field: "room_name", Before: room.Name, After: ""},
			{Field: "action", Before: currentState, After: "permanent_delete"},
		},
		AgentRationale: derefString(req.Rationale),
		TargetSummary:  summary,
		ActionSummary:  summary,
		CommandPreview: fmt.Sprintf("teamhub room delete %s", room.Id),
		RiskFlags:      []string{typedcard.CliActionRiskFlagIrreversible},
		OperationID:    resolveSidebarOperationID(c, req.OperationId),
	})
}

func (a *App) roomDeleteExecutor() CliActionHandler {
	return cliActionHandlerFunc{
		checkTOCTOU: a.checkRoomDeleteTOCTOU,
		execute:     a.executeRoomDelete,
	}
}

func (a *App) checkRoomDeleteTOCTOU(ctx context.Context, req typedcard.CliActionConfirmationRequest) error {
	var params roomDeleteConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil ||
		strings.TrimSpace(params.RoomID) == "" ||
		strings.TrimSpace(params.TenantID) == "" {
		return fmt.Errorf("%w: invalid room deletion parameters", ErrCliActionStateConflict)
	}
	svc := a.roomLifecycleService()
	if svc == nil {
		return errors.New("room service is unavailable")
	}
	room, err := verifyAgentRoomInTenant(ctx, svc, req.SponsorAccountID, params.TenantID, params.RoomID)
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("%w: room no longer exists", ErrCliActionStateConflict)
	}
	if err != nil {
		return err
	}
	if req.ExpectedStateVersion != "" && roomDeleteStateVersion(room) != req.ExpectedStateVersion {
		return fmt.Errorf("%w: room changed before approval", ErrCliActionStateConflict)
	}
	return nil
}

func (a *App) executeRoomDelete(
	ctx context.Context,
	decision typedcard.ClaimedDecision,
	req typedcard.CliActionConfirmationRequest,
) (typedcard.DecisionResult, error) {
	var params roomDeleteConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil ||
		strings.TrimSpace(params.RoomID) == "" ||
		strings.TrimSpace(params.TenantID) == "" {
		return cliActionFailed("invalid room deletion parameters")
	}
	if strings.TrimSpace(decision.TenantID) != "" && decision.TenantID != params.TenantID {
		return cliActionFailed("room tenant mismatch")
	}
	svc := a.roomLifecycleService()
	if svc == nil {
		return cliActionFailed("room service is unavailable")
	}
	if _, err := verifyAgentRoomInTenant(ctx, svc, req.SponsorAccountID, params.TenantID, params.RoomID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return cliActionFailed("room was already deleted or is no longer accessible")
		}
		return cliActionFailed("could not verify room before deletion")
	}
	if err := svc.DeleteRoom(ctx, req.SponsorAccountID, params.RoomID); err != nil {
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			return cliActionFailed("room was already deleted")
		case errors.Is(err, collaboration.ErrRoomOwnerRequired):
			return cliActionFailed("only a Room owner can delete the Room")
		case errors.Is(err, collaboration.ErrRoomIsWorkRoom):
			return cliActionFailed("work rooms cannot be deleted independently from their Work Item")
		case errors.Is(err, collaboration.ErrDirectRoomImmutable):
			return cliActionFailed("direct room cannot be deleted while its peer is active")
		case errors.Is(err, collaboration.ErrThreadImmutable):
			return cliActionFailed("thread room cannot be deleted independently")
		case errors.Is(err, collaboration.ErrPendingCardDecision):
			return cliActionFailed("resolve pending card work before deleting the Room")
		default:
			return cliActionFailed("room deletion could not complete")
		}
	}
	return typedcard.DecisionResult{
		Status: "succeeded",
		Data: map[string]any{
			"room_id":   params.RoomID,
			"tenant_id": params.TenantID,
			"deleted":   true,
		},
	}, nil
}

func roomArchiveStateLabel(room httpapi.Room) string {
	if room.ArchivedAt != nil {
		return "archived"
	}
	return "active"
}

func roomDeleteStateVersion(room httpapi.Room) string {
	archivedAt := ""
	if room.ArchivedAt != nil {
		archivedAt = room.ArchivedAt.UTC().Format(time.RFC3339Nano)
	}
	payload := strings.Join([]string{
		room.Id,
		room.TenantId,
		room.Name,
		room.UpdatedAt.UTC().Format(time.RFC3339Nano),
		archivedAt,
	}, "|")
	sum := sha256.Sum256([]byte(payload))
	return "roomv1:" + hex.EncodeToString(sum[:16])
}

func (a *App) writeAgentRoomLifecycleError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, collaboration.ErrInvalidPauseRoutineIDs),
		errors.Is(err, collaboration.ErrPauseRoutinesOnArchive):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, err.Error())
	case errors.Is(err, pgx.ErrNoRows):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Room was not found")
	case errors.Is(err, collaboration.ErrRoomOwnerRequired):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeForbidden, "Only a Room owner can modify or delete this Room")
	case errors.Is(err, collaboration.ErrRoomVersionConflict):
		a.log().WarnContext(
			c.Request.Context(),
			"agent_api.version_conflict",
			"request_id", requestIDOrNew(c),
			"resource", "Room",
		)
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Room state changed since the plan was computed; rerun with --dry-run to inspect the current state")
	case errors.Is(err, collaboration.ErrRoomIsWorkRoom):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "A Work Room cannot be archived or deleted independently from its Work Item")
	case errors.Is(err, collaboration.ErrDirectRoomImmutable):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Direct Room cannot be modified, archived, or deleted")
	case errors.Is(err, collaboration.ErrThreadImmutable):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Thread room cannot be modified, archived, or deleted independently")
	case errors.Is(err, collaboration.ErrPendingCardDecision):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Resolve pending card decisions before deleting the Room")
	default:
		if a.logger != nil {
			a.logger.Error(action, "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Room operation could not complete")
	}
	return true
}

func projectAgentRoomDetail(room httpapi.Room) teamhubagentapi.AgentRoomDetail {
	kind := teamhubagentapi.AgentRoomKindRoom
	switch room.Kind {
	case httpapi.RoomKindDirect:
		kind = teamhubagentapi.AgentRoomKindDirect
	case httpapi.RoomKindThread:
		kind = teamhubagentapi.AgentRoomKindThread
	}
	out := teamhubagentapi.AgentRoomDetail{
		Id:                 room.Id,
		TenantId:           room.TenantId,
		Name:               room.Name,
		Description:        room.Description,
		Kind:               kind,
		Archived:           room.ArchivedAt != nil,
		ArchivedAt:         room.ArchivedAt,
		ParentRoomId:       room.ParentRoomId,
		RootMessageId:      room.RootMessageId,
		SideChatOfRoomId:   room.SideChatOfRoomId,
		DirectPeerActive:   room.DirectPeerActive,
		DirectPeerArchived: room.DirectPeerArchived,
		SnapshotRoomSeq:    room.SnapshotRoomSeq,
		CreatedAt:          room.CreatedAt,
		UpdatedAt:          room.UpdatedAt,
	}
	if room.CreatedBy.Id != "" {
		out.CreatedBy = &teamhubagentapi.AgentRoomActorSummary{
			Id:          room.CreatedBy.Id,
			Kind:        string(room.CreatedBy.Kind),
			DisplayName: room.CreatedBy.DisplayName,
		}
	}
	if room.DirectPeer != nil && room.DirectPeer.Id != "" {
		out.DirectPeer = &teamhubagentapi.AgentRoomActorSummary{
			Id:          room.DirectPeer.Id,
			Kind:        string(room.DirectPeer.Kind),
			DisplayName: room.DirectPeer.DisplayName,
		}
	}
	if room.SideChatKind != nil && string(*room.SideChatKind) != "" {
		val := string(*room.SideChatKind)
		out.SideChatKind = &val
	}
	if room.Channel != nil && *room.Channel != "" {
		val := *room.Channel
		out.Channel = &val
	}
	if room.Participation != nil && string(*room.Participation) != "" {
		val := string(*room.Participation)
		out.Participation = &val
	}
	return out
}
