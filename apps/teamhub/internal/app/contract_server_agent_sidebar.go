package app

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type agentSidebarService interface {
	GetRoomSidebarOrganizationDetail(ctx context.Context, accountID, tenantID string) (collaboration.SidebarOrganizationDetail, error)
	CreateSidebarCustomSection(ctx context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarGroupCreateInput) (collaboration.SidebarOrganizationDetail, error)
	RenameSidebarCustomSection(ctx context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarGroupRenameInput) (collaboration.SidebarOrganizationDetail, error)
	DeleteSidebarCustomSection(ctx context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarGroupDeleteInput) (collaboration.SidebarOrganizationDetail, error)
	AddRoomsToSidebarCustomSection(ctx context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarGroupRoomsInput) (collaboration.SidebarOrganizationDetail, error)
	RemoveRoomsFromSidebarCustomSection(ctx context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarGroupRoomsInput) (collaboration.SidebarOrganizationDetail, error)
	SetSidebarSortMode(ctx context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarSortInput) (collaboration.SidebarOrganizationDetail, error)
	SetSidebarSectionCollapsed(ctx context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarCollapseInput) (collaboration.SidebarOrganizationDetail, error)
	SetSidebarRoomPins(ctx context.Context, actor collaboration.SidebarAgentActor, input collaboration.SidebarPinInput) (collaboration.SidebarOrganizationDetail, error)
}

func (a *App) sidebarService() agentSidebarService {
	if a.agentSidebar != nil {
		return a.agentSidebar
	}
	if a.collaboration != nil {
		return a.collaboration
	}
	return nil
}

func (a *App) authorizeSidebarActor(c *gin.Context, action string, bodyOperationID *string) (collaboration.SidebarAgentActor, bool) {
	auth, ok := a.authorizeCliFacadeAction(c, action)
	if !ok {
		return collaboration.SidebarAgentActor{}, false
	}
	if auth.Principal == nil ||
		strings.TrimSpace(auth.TenantID) == "" ||
		strings.TrimSpace(auth.SponsorAccountID) == "" ||
		strings.TrimSpace(auth.SponsorActorID) == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Sidebar organization requires an active Human Sponsor")
		return collaboration.SidebarAgentActor{}, false
	}
	return collaboration.SidebarAgentActor{
		Principal:      auth.Principal,
		TenantID:       auth.TenantID,
		SponsorAccount: auth.SponsorAccountID,
		SponsorActorID: auth.SponsorActorID,
		OperationID:    resolveSidebarOperationID(c, bodyOperationID),
	}, true
}

func resolveSidebarOperationID(c *gin.Context, bodyOperationID *string) string {
	if header := strings.TrimSpace(c.GetHeader("X-TeamHub-Operation-Id")); header != "" {
		return header
	}
	if header := strings.TrimSpace(c.GetHeader("Idempotency-Key")); header != "" {
		return header
	}
	if bodyOperationID != nil {
		return strings.TrimSpace(*bodyOperationID)
	}
	return ""
}

func (a *App) getAgentSidebarOrganization(c *gin.Context) {
	actor, ok := a.authorizeSidebarActor(c, "sidebar_organization_get", nil)
	if !ok {
		return
	}
	svc := a.sidebarService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Sidebar organization service is unavailable")
		return
	}
	detail, err := svc.GetRoomSidebarOrganizationDetail(c.Request.Context(), actor.SponsorAccount, actor.TenantID)
	if a.writeAgentSidebarError(c, "read sidebar organization", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentSidebarResponse(detail))
}

func (a *App) createAgentSidebarGroup(c *gin.Context) {
	actor, ok := a.authorizeSidebarActor(c, "sidebar_organization_update", nil)
	if !ok {
		return
	}
	var req teamhubagentapi.AgentSidebarGroupCreateRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	actor.OperationID = resolveSidebarOperationID(c, req.OperationId)
	svc := a.sidebarService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Sidebar organization service is unavailable")
		return
	}
	detail, err := svc.CreateSidebarCustomSection(c.Request.Context(), actor, collaboration.SidebarGroupCreateInput{
		ID:        derefString(req.Id),
		Name:      req.Name,
		RoomIDs:   derefStringSlice(req.RoomIds),
		AgentIDs:  derefStringSlice(req.AgentIds),
		Collapsed: derefBool(req.Collapsed),
	})
	if a.writeAgentSidebarError(c, "create sidebar group", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentSidebarResponse(detail))
}

func (a *App) renameAgentSidebarGroup(c *gin.Context) {
	actor, ok := a.authorizeSidebarActor(c, "sidebar_organization_update", nil)
	if !ok {
		return
	}
	var req teamhubagentapi.AgentSidebarGroupRenameRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	actor.OperationID = resolveSidebarOperationID(c, req.OperationId)
	svc := a.sidebarService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Sidebar organization service is unavailable")
		return
	}
	detail, err := svc.RenameSidebarCustomSection(c.Request.Context(), actor, collaboration.SidebarGroupRenameInput{
		Group: req.Group,
		Name:  req.Name,
	})
	if a.writeAgentSidebarError(c, "rename sidebar group", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentSidebarResponse(detail))
}

func (a *App) deleteAgentSidebarGroup(c *gin.Context) {
	actor, ok := a.authorizeSidebarActor(c, "sidebar_organization_update", nil)
	if !ok {
		return
	}
	var req teamhubagentapi.AgentSidebarGroupDeleteRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	actor.OperationID = resolveSidebarOperationID(c, req.OperationId)
	svc := a.sidebarService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Sidebar organization service is unavailable")
		return
	}
	detail, err := svc.DeleteSidebarCustomSection(c.Request.Context(), actor, collaboration.SidebarGroupDeleteInput{
		Group: req.Group,
	})
	if a.writeAgentSidebarError(c, "delete sidebar group", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentSidebarResponse(detail))
}

func (a *App) addAgentSidebarGroupRooms(c *gin.Context) {
	actor, ok := a.authorizeSidebarActor(c, "sidebar_organization_update", nil)
	if !ok {
		return
	}
	var req teamhubagentapi.AgentSidebarGroupRoomsRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	actor.OperationID = resolveSidebarOperationID(c, req.OperationId)
	svc := a.sidebarService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Sidebar organization service is unavailable")
		return
	}
	detail, err := svc.AddRoomsToSidebarCustomSection(c.Request.Context(), actor, collaboration.SidebarGroupRoomsInput{
		Group:    req.Group,
		RoomIDs:  derefStringSlice(req.RoomIds),
		AgentIDs: derefStringSlice(req.AgentIds),
	})
	if a.writeAgentSidebarError(c, "add rooms to sidebar group", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentSidebarResponse(detail))
}

func (a *App) removeAgentSidebarGroupRooms(c *gin.Context) {
	actor, ok := a.authorizeSidebarActor(c, "sidebar_organization_update", nil)
	if !ok {
		return
	}
	var req teamhubagentapi.AgentSidebarGroupRoomsRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	actor.OperationID = resolveSidebarOperationID(c, req.OperationId)
	svc := a.sidebarService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Sidebar organization service is unavailable")
		return
	}
	detail, err := svc.RemoveRoomsFromSidebarCustomSection(c.Request.Context(), actor, collaboration.SidebarGroupRoomsInput{
		Group:    req.Group,
		RoomIDs:  derefStringSlice(req.RoomIds),
		AgentIDs: derefStringSlice(req.AgentIds),
	})
	if a.writeAgentSidebarError(c, "remove rooms from sidebar group", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentSidebarResponse(detail))
}

func (a *App) setAgentSidebarSort(c *gin.Context) {
	actor, ok := a.authorizeSidebarActor(c, "sidebar_organization_update", nil)
	if !ok {
		return
	}
	var req teamhubagentapi.AgentSidebarSortRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	actor.OperationID = resolveSidebarOperationID(c, req.OperationId)
	svc := a.sidebarService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Sidebar organization service is unavailable")
		return
	}
	detail, err := svc.SetSidebarSortMode(c.Request.Context(), actor, collaboration.SidebarSortInput{
		SortMode:       httpapi.RoomSidebarSortMode(req.SortMode),
		HasManualOrder: req.ManualOrder != nil || req.ManualAgentIds != nil,
		ManualRoomIDs:  derefStringSlice(req.ManualOrder),
		ManualAgentIDs: derefStringSlice(req.ManualAgentIds),
	})
	if a.writeAgentSidebarError(c, "set sidebar sort mode", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentSidebarResponse(detail))
}

func (a *App) setAgentSidebarCollapse(c *gin.Context) {
	actor, ok := a.authorizeSidebarActor(c, "sidebar_organization_update", nil)
	if !ok {
		return
	}
	var req teamhubagentapi.AgentSidebarCollapseRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	actor.OperationID = resolveSidebarOperationID(c, req.OperationId)
	svc := a.sidebarService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Sidebar organization service is unavailable")
		return
	}
	detail, err := svc.SetSidebarSectionCollapsed(c.Request.Context(), actor, collaboration.SidebarCollapseInput{
		Section:   req.Section,
		Collapsed: req.Collapsed,
	})
	if a.writeAgentSidebarError(c, "set sidebar collapse", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentSidebarResponse(detail))
}

func (a *App) setAgentSidebarPin(c *gin.Context) {
	actor, ok := a.authorizeSidebarActor(c, "sidebar_organization_pin", nil)
	if !ok {
		return
	}
	var req teamhubagentapi.AgentSidebarPinRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	actor.OperationID = resolveSidebarOperationID(c, req.OperationId)
	svc := a.sidebarService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Sidebar organization service is unavailable")
		return
	}
	detail, err := svc.SetSidebarRoomPins(c.Request.Context(), actor, collaboration.SidebarPinInput{
		RoomIDs:   derefStringSlice(req.RoomIds),
		AgentIDs:  derefStringSlice(req.AgentIds),
		Pinned:    req.Pinned,
		OrderOnly: derefBool(req.OrderOnly),
	})
	if a.writeAgentSidebarError(c, "set sidebar pin", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, projectAgentSidebarResponse(detail))
}

func (a *App) writeAgentSidebarError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, collaboration.ErrInvalidSidebarOrganization):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Sidebar organization request is invalid")
	case errors.Is(err, collaboration.ErrSidebarRoomNotAccessible):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "One or more specified rooms were not found or are not accessible to your Sponsor")
	case errors.Is(err, collaboration.ErrSidebarAgentNotAccessible):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "One or more specified Agents do not belong to your Sponsor or have no open Direct Room")
	case errors.Is(err, collaboration.ErrSidebarGroupNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Sidebar custom group was not found")
	case errors.Is(err, collaboration.ErrSidebarGroupAlreadyExists):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "A sidebar custom group with that ID already exists")
	case errors.Is(err, collaboration.ErrSidebarGroupNameAmbiguous):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "Multiple sidebar custom groups share that name; specify the exact group ID instead")
	case errors.Is(err, collaboration.ErrSidebarIdempotencyConflict), errors.Is(err, agentauth.ErrReceiptConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "Operation ID was already used with a different sidebar request")
	default:
		if a.logger != nil {
			a.logger.Error(action, "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Sidebar organization operation could not complete")
	}
	return true
}

func projectAgentSidebarResponse(detail collaboration.SidebarOrganizationDetail) teamhubagentapi.AgentSidebarOrganizationResponse {
	org := detail.State.Organization
	roomByID := make(map[string]collaboration.SidebarRoomSummary, len(detail.Rooms))
	for _, r := range detail.Rooms {
		roomByID[r.RoomID] = r
	}

	assignedRoomIDs := make(map[string]struct{})
	customSections := make([]teamhubagentapi.AgentSidebarCustomSection, 0, len(org.CustomSections))
	for _, sec := range org.CustomSections {
		secRoomIDs := make([]string, len(sec.RoomIds))
		copy(secRoomIDs, sec.RoomIds)
		secRooms := make([]teamhubagentapi.AgentSidebarRoomSummary, 0, len(sec.RoomIds))
		for _, rid := range sec.RoomIds {
			assignedRoomIDs[rid] = struct{}{}
			if summary, ok := roomByID[rid]; ok {
				secRooms = append(secRooms, toAgentSidebarRoomSummary(summary))
			}
		}
		customSections = append(customSections, teamhubagentapi.AgentSidebarCustomSection{
			Id:        sec.Id,
			Name:      sec.Name,
			RoomIds:   secRoomIDs,
			Collapsed: org.CollapsedSections["custom:"+sec.Id],
			Rooms:     secRooms,
		})
	}

	pinnedRooms := make([]teamhubagentapi.AgentSidebarRoomSummary, 0)
	pinnedSeen := make(map[string]struct{})
	for _, rid := range org.PinnedOrder {
		if summary, ok := roomByID[rid]; ok && summary.Pinned {
			pinnedRooms = append(pinnedRooms, toAgentSidebarRoomSummary(summary))
			pinnedSeen[rid] = struct{}{}
		}
	}
	for _, summary := range detail.Rooms {
		if !summary.Pinned {
			continue
		}
		if _, already := pinnedSeen[summary.RoomID]; already {
			continue
		}
		pinnedRooms = append(pinnedRooms, toAgentSidebarRoomSummary(summary))
		pinnedSeen[summary.RoomID] = struct{}{}
	}

	ungroupedRooms := make([]teamhubagentapi.AgentSidebarRoomSummary, 0)
	for _, summary := range detail.Rooms {
		if summary.Pinned {
			continue
		}
		if _, grouped := assignedRoomIDs[summary.RoomID]; grouped {
			continue
		}
		ungroupedRooms = append(ungroupedRooms, toAgentSidebarRoomSummary(summary))
	}

	pinnedOrder := make([]string, len(org.PinnedOrder))
	copy(pinnedOrder, org.PinnedOrder)
	manualOrder := make([]string, len(org.ManualOrder))
	copy(manualOrder, org.ManualOrder)
	collapsed := make(map[string]bool, len(org.CollapsedSections))
	for k, v := range org.CollapsedSections {
		if v {
			collapsed[k] = true
		}
	}

	resp := teamhubagentapi.AgentSidebarOrganizationResponse{
		SortMode:          teamhubagentapi.AgentSidebarSortMode(org.SortMode),
		PinnedOrder:       pinnedOrder,
		ManualOrder:       manualOrder,
		CustomSections:    customSections,
		CollapsedSections: collapsed,
		PinnedRooms:       pinnedRooms,
		UngroupedRooms:    ungroupedRooms,
		UpdatedAt:         detail.State.UpdatedAt,
	}
	if detail.Replayed {
		replayed := true
		resp.Replayed = &replayed
	}
	if detail.AffectedSectionID != "" {
		secID := detail.AffectedSectionID
		resp.AffectedSectionId = &secID
	}
	if len(detail.ResolvedRoomIDs) > 0 {
		ids := make([]string, len(detail.ResolvedRoomIDs))
		copy(ids, detail.ResolvedRoomIDs)
		resp.ResolvedRoomIds = &ids
	}
	return resp
}

func toAgentSidebarRoomSummary(summary collaboration.SidebarRoomSummary) teamhubagentapi.AgentSidebarRoomSummary {
	kind := teamhubagentapi.AgentSidebarRoomKindGroup
	switch summary.Kind {
	case "direct":
		kind = teamhubagentapi.AgentSidebarRoomKindDirect
	case "thread":
		kind = teamhubagentapi.AgentSidebarRoomKindThread
	}
	out := teamhubagentapi.AgentSidebarRoomSummary{
		RoomId: summary.RoomID,
		Name:   summary.Name,
		Kind:   kind,
		Pinned: summary.Pinned,
	}
	if summary.DirectAgentActorID != "" {
		actorID := summary.DirectAgentActorID
		out.DirectAgentActorId = &actorID
	}
	return out
}

func derefStringSlice(v *[]string) []string {
	if v == nil {
		return nil
	}
	return *v
}
