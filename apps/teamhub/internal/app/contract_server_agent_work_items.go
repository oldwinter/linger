package app

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func (a *App) createAgentCliWorkItem(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	var req api.AgentCliWorkItemCreateRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	if !agentregistry.AgentInvocationPattern.MatchString(req.InvocationId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Work Item request is invalid")
		return
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, "work_item_create")
	if a.writeAgentAuthError(c, "create work item", err) {
		return
	}
	input := workitem.CreateInput{
		Kind:         "issue",
		Title:        req.Title,
		Priority:     "medium",
		OriginRoomID: auth.RoomID,
	}
	if req.Description != nil {
		input.Description = *req.Description
	}
	if req.Priority != nil {
		input.Priority = string(*req.Priority)
	}
	if req.ParentWorkItemId != nil {
		input.ParentWorkItemID = *req.ParentWorkItemId
	}
	if req.AssigneeActorIds != nil {
		input.AssigneeActorIDs = append([]string(nil), (*req.AssigneeActorIds)...)
		input.AssigneeActorIDsSet = true
	} else if auth.RoomID != "" && auth.AgentActorID != "" {
		input.AssigneeActorIDs = []string{auth.AgentActorID}
		input.AssigneeActorIDsSet = true
	}
	if req.ExternalLinks != nil {
		input.ExternalLinks = agentAPIExternalLinksToDomain(*req.ExternalLinks)
	}
	if req.Deliverables != nil {
		input.Deliverables = agentAPIDeliverablesToDomain(*req.Deliverables)
	}
	res, err := a.workItems.CreateForAgent(c.Request.Context(), auth.AgentID, req.InvocationId, input)
	if a.writeAgentCliWorkItemError(c, "create agent work item", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, api.AgentCliWorkItemResponse{
		WorkItem: agentAPIWorkItemModel(res.Value),
		Replayed: res.Replay,
	})
}

func (a *App) listAgentCliWorkItems(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	var req api.AgentCliWorkItemListRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	if req.Cursor != nil && invalidWorkItemCursor(*req.Cursor) {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Invalid Work Item cursor")
		return
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, "work_item_list")
	if a.writeAgentAuthError(c, "list work items", err) {
		return
	}
	filter := workitem.ListFilter{Limit: 50}
	if req.State != nil {
		filter.State = string(*req.State)
	}
	if req.Kind != nil {
		filter.Kind = string(*req.Kind)
	}
	if req.ParentWorkItemId != nil {
		filter.ParentWorkItemID = *req.ParentWorkItemId
	}
	if req.IncludeArchived != nil {
		filter.IncludeArchived = *req.IncludeArchived
	}
	if req.Cursor != nil {
		filter.Cursor = *req.Cursor
	}
	if req.Limit != nil {
		filter.Limit = int32(*req.Limit)
	}
	page, err := a.workItems.ListForAgent(c.Request.Context(), auth.AgentID, filter)
	if a.writeAgentCliWorkItemError(c, "list agent work items", err) {
		return
	}
	items := make([]api.AgentWorkItem, 0, len(page.Items))
	for _, item := range page.Items {
		items = append(items, agentAPIWorkItemModel(item))
	}
	meta := api.PageMeta{HasMore: page.HasMore}
	if page.NextCursor != "" {
		cursor := page.NextCursor
		meta.NextCursor = &cursor
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, api.AgentCliWorkItemListResponse{Items: items, Page: meta})
}

func (a *App) getAgentCliWorkItem(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	var req api.AgentCliWorkItemGetRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, "work_item_get")
	if a.writeAgentAuthError(c, "get work item", err) {
		return
	}
	item, err := a.workItems.GetForAgent(c.Request.Context(), auth.AgentID, req.WorkItemId)
	if a.writeAgentCliWorkItemError(c, "get agent work item", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, api.AgentCliWorkItemResponse{
		WorkItem: agentAPIWorkItemModel(item),
		Replayed: false,
	})
}

func (a *App) updateAgentCliWorkItem(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	var req api.AgentCliWorkItemUpdateRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	if !agentregistry.AgentInvocationPattern.MatchString(req.InvocationId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Work Item update is invalid")
		return
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, "work_item_update")
	if a.writeAgentAuthError(c, "update work item", err) {
		return
	}
	input := workitem.UpdateInput{
		ExpectedVersion:  req.ExpectedVersion,
		Title:            req.Title,
		Description:      req.Description,
		WaitReason:       req.WaitReason,
		WakeSource:       req.WakeSource,
		ParentWorkItemID: req.ParentWorkItemId,
		ClearParent:      req.ClearParent != nil && *req.ClearParent,
	}
	if req.Priority != nil {
		val := string(*req.Priority)
		input.Priority = &val
	}
	if req.ExternalLinks != nil {
		links := agentAPIExternalLinksToDomain(*req.ExternalLinks)
		input.ExternalLinks = &links
	}
	if req.Deliverables != nil {
		deliverables := agentAPIDeliverablesToDomain(*req.Deliverables)
		input.Deliverables = &deliverables
	}
	res, err := a.workItems.UpdateForAgent(c.Request.Context(), auth.AgentID, req.WorkItemId, req.InvocationId, input)
	if a.writeAgentCliWorkItemError(c, "update agent work item", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, api.AgentCliWorkItemResponse{
		WorkItem: agentAPIWorkItemModel(res.Value),
		Replayed: res.Replay,
	})
}

func (a *App) transitionAgentCliWorkItem(c *gin.Context) {
	token, ok := a.agentCommandBearer(c)
	if !ok {
		return
	}
	var req api.AgentCliWorkItemTransitionRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	if !agentregistry.AgentInvocationPattern.MatchString(req.InvocationId) {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Work Item transition is invalid")
		return
	}
	auth, err := a.agentAuth.Authorize(c.Request.Context(), token, "work_item_transition")
	if a.writeAgentAuthError(c, "transition work item", err) {
		return
	}
	input := workitem.TransitionInput{
		ExpectedVersion: req.ExpectedVersion,
		State:           string(req.State),
		WaitReason:      req.WaitReason,
		WakeSource:      req.WakeSource,
		Force:           req.Force != nil && *req.Force,
	}
	if req.ForceReason != nil {
		input.ForceReason = *req.ForceReason
	}
	if req.Resolution != nil {
		val := string(*req.Resolution)
		input.Resolution = &val
	}
	res, err := a.workItems.TransitionForAgent(c.Request.Context(), auth.AgentID, req.WorkItemId, req.InvocationId, input)
	if a.writeAgentCliWorkItemError(c, "transition agent work item", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, api.AgentCliWorkItemResponse{
		WorkItem: agentAPIWorkItemModel(res.Value),
		Replayed: res.Replay,
	})
}

func (a *App) writeAgentCliWorkItemError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	var openWorkErr *workitem.OpenWorkError
	switch {
	case errors.As(err, &openWorkErr):
		details := &api.AgentApiErrorDetails{}
		if len(openWorkErr.BlockingDecisionIDs) > 0 {
			ids := append([]string(nil), openWorkErr.BlockingDecisionIDs...)
			details.BlockingDecisionIds = &ids
		}
		if childIDs := openWorkErr.BlockingChildIDs(); len(childIDs) > 0 {
			details.BlockingChildWorkItemIds = &childIDs
		}
		if openWorkErr.ActiveTaskStatus != "" {
			status := openWorkErr.ActiveTaskStatus
			details.ActiveTaskStatus = &status
		}
		a.writeAgentAPIErrorWithDetails(c, http.StatusConflict, api.AgentApiErrorCodeWorkItemHasOpenWork, openWorkErr.Error(), details)
	case errors.Is(err, workitem.ErrNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, api.AgentApiErrorCodeNotFound, "Work Item was not found")
	case errors.Is(err, workitem.ErrInvalid):
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "Work Item command is invalid")
	case errors.Is(err, workitem.ErrIdempotencyConflict):
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeIdempotencyConflict, "Invocation ID was already used with different input")
	case errors.Is(err, workitem.ErrConflict):
		a.writeAgentAPIError(c, http.StatusConflict, api.AgentApiErrorCodeVersionConflict, "Work Item state or version conflicts with the request")
	case errors.Is(err, workitem.ErrForbidden):
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Agent is not permitted to perform this Work Item action")
	case errors.Is(err, workitem.ErrUnavailable):
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, api.AgentApiErrorCodeDependencyUnavailable, "Work Item capability is unavailable")
	default:
		a.log().Error(action, "request_id", c.GetString("request_id"), "error", err)
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, api.AgentApiErrorCodeDependencyUnavailable, "Work Items are temporarily unavailable")
	}
	return true
}

func agentAPIWorkItemModel(item workitem.Item) api.AgentWorkItem {
	model := api.AgentWorkItem{
		Id: item.ID, Number: item.Number,
		Kind: api.WorkItemKind(item.Kind), Title: item.Title, Description: item.Description,
		Priority: api.WorkItemPriority(item.Priority), State: api.WorkItemState(item.State), Version: item.Version,
		CreatedBy: agentAPIActorRef(item.CreatedBy), UpdatedBy: agentAPIActorRef(item.UpdatedBy),
		ReferencedActors:     make([]api.AgentActorRef, 0, len(item.ReferencedActors)),
		Assignees:            make([]api.AgentWorkItemAssignment, 0, len(item.Assignees)),
		ExplicitAccessGrants: make([]api.AgentWorkItemAccessGrant, 0, len(item.ExplicitAccessGrants)),
		CreatedAt:            item.CreatedAt, UpdatedAt: item.UpdatedAt,
	}
	for _, actor := range item.ReferencedActors {
		model.ReferencedActors = append(model.ReferencedActors, agentAPIActorRef(actor))
	}
	for _, assignment := range item.Assignees {
		model.Assignees = append(model.Assignees, api.AgentWorkItemAssignment{
			Actor:      agentAPIActorRef(assignment.Actor),
			AssignedBy: agentAPIActorRef(assignment.AssignedBy),
			AssignedAt: assignment.AssignedAt,
		})
	}
	for _, grant := range item.ExplicitAccessGrants {
		model.ExplicitAccessGrants = append(model.ExplicitAccessGrants, api.AgentWorkItemAccessGrant{
			Actor:     agentAPIActorRef(grant.Actor),
			GrantedBy: agentAPIActorRef(grant.GrantedBy),
			GrantedAt: grant.GrantedAt,
		})
	}
	if item.Resolution != nil {
		res := api.WorkItemResolution(*item.Resolution)
		model.Resolution = &res
	}
	model.WaitReason = item.WaitReason
	model.WakeSource = item.WakeSource
	model.SnoozedUntil = item.SnoozedUntil
	model.ParentWorkItemId = item.ParentWorkItemID
	if item.ParentWorkItem != nil {
		ref := agentAPIHierarchyRef(*item.ParentWorkItem)
		model.ParentWorkItem = &ref
	}
	children := make([]api.WorkItemHierarchyRef, 0, len(item.ChildWorkItems))
	for _, child := range item.ChildWorkItems {
		children = append(children, agentAPIHierarchyRef(child))
	}
	model.ChildWorkItems = &children
	links := make([]api.WorkItemExternalLink, 0, len(item.ExternalLinks))
	for _, link := range item.ExternalLinks {
		links = append(links, api.WorkItemExternalLink{
			Kind:    api.WorkItemExternalLinkKind(link.Kind),
			Label:   link.Label,
			Url:     optionalNonEmptyString(link.URL),
			Ref:     optionalNonEmptyString(link.Ref),
			Status:  optionalNonEmptyString(link.Status),
			Summary: optionalNonEmptyString(link.Summary),
		})
	}
	model.ExternalLinks = &links
	deliverables := make([]api.WorkItemDeliverable, 0, len(item.Deliverables))
	for _, d := range item.Deliverables {
		deliverables = append(deliverables, api.WorkItemDeliverable{
			Kind:    api.WorkItemDeliverableKind(d.Kind),
			Label:   d.Label,
			Ref:     optionalNonEmptyString(d.Ref),
			Summary: optionalNonEmptyString(d.Summary),
		})
	}
	model.Deliverables = &deliverables
	model.WaitingWatchdogNotifiedAt = item.WaitingWatchdogNotifiedAt
	if len(item.ActiveAutomations) > 0 {
		automations := make([]api.WorkItemActiveAutomation, 0, len(item.ActiveAutomations))
		for _, auto := range item.ActiveAutomations {
			entry := api.WorkItemActiveAutomation{
				Id:        auto.ID,
				RoomId:    auto.RoomID,
				Name:      auto.Name,
				Enabled:   auto.Enabled,
				NextRunAt: auto.NextRunAt,
			}
			if auto.CadenceKind != "" {
				kind := api.WorkItemActiveAutomationCadenceKind(auto.CadenceKind)
				entry.CadenceKind = &kind
			}
			if auto.LastFireStatus != nil {
				status := api.WorkItemActiveAutomationLastFireStatus(*auto.LastFireStatus)
				entry.LastFireStatus = &status
			}
			automations = append(automations, entry)
		}
		model.ActiveAutomations = &automations
	}
	model.OriginRoomId = item.OriginRoomID
	model.OriginMessageId = item.OriginMessageID
	model.WorkRoomId = item.WorkRoomID
	model.ArchivedAt = item.ArchivedAt
	return model
}

func agentAPIActorRef(actor workitem.Actor) api.AgentActorRef {
	return api.AgentActorRef{
		Id:          actor.ID,
		Kind:        api.ActorKind(actor.Kind),
		DisplayName: actor.DisplayName,
	}
}

func agentAPIHierarchyRef(ref workitem.HierarchyRef) api.WorkItemHierarchyRef {
	out := api.WorkItemHierarchyRef{
		Id:     ref.ID,
		Number: ref.Number,
		Title:  ref.Title,
		State:  api.WorkItemState(ref.State),
	}
	if ref.Resolution != nil {
		res := api.WorkItemResolution(*ref.Resolution)
		out.Resolution = &res
	}
	return out
}

func agentAPIExternalLinksToDomain(links []api.WorkItemExternalLink) []workitem.ExternalLink {
	out := make([]workitem.ExternalLink, 0, len(links))
	for _, link := range links {
		item := workitem.ExternalLink{Kind: string(link.Kind), Label: link.Label}
		if link.Url != nil {
			item.URL = *link.Url
		}
		if link.Ref != nil {
			item.Ref = *link.Ref
		}
		if link.Status != nil {
			item.Status = *link.Status
		}
		if link.Summary != nil {
			item.Summary = *link.Summary
		}
		out = append(out, item)
	}
	return out
}

func agentAPIDeliverablesToDomain(items []api.WorkItemDeliverable) []workitem.Deliverable {
	out := make([]workitem.Deliverable, 0, len(items))
	for _, d := range items {
		item := workitem.Deliverable{Kind: string(d.Kind), Label: d.Label}
		if d.Ref != nil {
			item.Ref = *d.Ref
		}
		if d.Summary != nil {
			item.Summary = *d.Summary
		}
		out = append(out, item)
	}
	return out
}
