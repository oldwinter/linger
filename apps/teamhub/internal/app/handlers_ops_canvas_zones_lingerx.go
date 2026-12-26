package app

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/opscanvas"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) listOpsCanvasZones(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	includeArchived := false
	if raw := strings.TrimSpace(c.Query("includeArchived")); raw != "" {
		parsed, err := strconv.ParseBool(raw)
		if err != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "includeArchived query parameter must be a boolean")
			return
		}
		includeArchived = parsed
	}
	zones, err := a.opsCanvas.ListZones(c.Request.Context(), scope, includeArchived)
	if err != nil {
		a.writeOpsCanvasError(c, "list ops canvas zones", err)
		return
	}
	out := make([]httpapi.OpsCanvasProjectZone, 0, len(zones))
	for _, z := range zones {
		out = append(out, toPublicOpsCanvasProjectZone(z))
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.OpsCanvasProjectZoneListResponse{Zones: out})
}

func (a *App) createOpsCanvasZone(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	var req httpapi.CreateOpsCanvasProjectZoneRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "project zone request body is invalid")
		return
	}
	headerKey := strings.TrimSpace(c.GetHeader("Idempotency-Key"))
	bodyOpID := ""
	if req.OperationId != nil {
		bodyOpID = strings.TrimSpace(*req.OperationId)
	}
	if headerKey != "" && bodyOpID != "" && headerKey != bodyOpID {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Idempotency-Key header does not match body operationId")
		return
	}
	opID := bodyOpID
	if opID == "" {
		opID = headerKey
	}
	color := ""
	if req.Color != nil {
		color = *req.Color
	}
	input := opscanvas.CreateProjectZoneInput{
		OperationID: opID,
		Title:       req.Title,
		Color:       color,
	}
	if req.SharedWikiRefs != nil {
		input.SharedWikiRefs = fromPublicOpsCanvasZoneWikiRefInputs(*req.SharedWikiRefs)
	}
	if req.MemberRoomIds != nil {
		input.MemberRoomIDs = append([]string(nil), (*req.MemberRoomIds)...)
	}
	if req.MemberAgentIds != nil {
		input.MemberAgentIDs = append([]string(nil), (*req.MemberAgentIds)...)
	}
	res, err := a.opsCanvas.CreateZone(c.Request.Context(), scope, input)
	if err != nil {
		a.writeOpsCanvasError(c, "create ops canvas project zone", err)
		return
	}
	status := http.StatusCreated
	if res.IdempotentReplay {
		status = http.StatusOK
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(status, httpapi.OpsCanvasProjectZoneMutationResponse{
		Zone:             toPublicOpsCanvasProjectZone(res.Zone),
		IdempotentReplay: res.IdempotentReplay,
	})
}

func (a *App) updateOpsCanvasZone(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	var req httpapi.UpdateOpsCanvasProjectZoneRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "project zone update request body is invalid")
		return
	}
	input := opscanvas.UpdateProjectZoneInput{
		Title: req.Title,
		Color: req.Color,
	}
	if req.SharedWikiRefs != nil {
		refs := fromPublicOpsCanvasZoneWikiRefInputs(*req.SharedWikiRefs)
		input.SharedWikiRefs = &refs
	}
	if req.MemberRoomIds != nil {
		rooms := append([]string(nil), (*req.MemberRoomIds)...)
		input.MemberRoomIDs = &rooms
	}
	if req.MemberAgentIds != nil {
		agents := append([]string(nil), (*req.MemberAgentIds)...)
		input.MemberAgentIDs = &agents
	}
	zone, err := a.opsCanvas.UpdateZone(c.Request.Context(), scope, c.Param("zoneId"), input)
	if err != nil {
		a.writeOpsCanvasError(c, "update ops canvas project zone", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.OpsCanvasProjectZoneResponse{
		Zone: toPublicOpsCanvasProjectZone(zone),
	})
}

func (a *App) deleteOpsCanvasZone(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	res, err := a.opsCanvas.DeleteZone(c.Request.Context(), scope, c.Param("zoneId"))
	if err != nil {
		a.writeOpsCanvasError(c, "delete ops canvas project zone", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.DeleteOpsCanvasProjectZoneResponse{
		ZoneId:             res.ZoneID,
		Deleted:            res.Deleted,
		RevokedMemberCount: res.RevokedMemberCount,
		RevokedSlotCount:   res.RevokedSlotCount,
	})
}

func (a *App) addOpsCanvasZoneMember(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	var req httpapi.OpsCanvasZoneMemberMutationRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "project zone member request body is invalid")
		return
	}
	res, err := a.opsCanvas.AddZoneMember(c.Request.Context(), scope, c.Param("zoneId"), opscanvas.ZoneMemberMutationInput{
		Kind: opscanvas.ZoneMemberKind(req.Kind),
		ID:   req.Id,
	})
	if err != nil {
		a.writeOpsCanvasError(c, "add ops canvas project zone member", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.OpsCanvasZoneMemberMutationResponse{
		Zone:            toPublicOpsCanvasProjectZone(res.Zone),
		Changed:         res.Changed,
		MountedRefCount: res.MountedRefCount,
		RevokedRefCount: res.RevokedRefCount,
	})
}

func (a *App) removeOpsCanvasZoneMember(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	res, err := a.opsCanvas.RemoveZoneMember(c.Request.Context(), scope, c.Param("zoneId"), opscanvas.ZoneMemberMutationInput{
		Kind: opscanvas.ZoneMemberKind(c.Param("memberKind")),
		ID:   c.Param("memberId"),
	})
	if err != nil {
		a.writeOpsCanvasError(c, "remove ops canvas project zone member", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.OpsCanvasZoneMemberMutationResponse{
		Zone:            toPublicOpsCanvasProjectZone(res.Zone),
		Changed:         res.Changed,
		MountedRefCount: res.MountedRefCount,
		RevokedRefCount: res.RevokedRefCount,
	})
}

func (a *App) pauseOpsCanvasZone(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	res, err := a.opsCanvas.PauseZone(c.Request.Context(), scope, c.Param("zoneId"))
	if err != nil {
		a.writeOpsCanvasError(c, "pause ops canvas project zone", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.OpsCanvasProjectZonePauseResponse{
		Zone:                         toPublicOpsCanvasProjectZone(res.Zone),
		PausedHandoffWireCount:       res.PausedHandoffWireCount,
		CancelledPendingHandoffCount: res.CancelledPendingHandoffCount,
		PausedRoutineCount:           res.PausedRoutineCount,
		UntouchedRunningCount:        res.UntouchedRunningCount,
	})
}

func (a *App) resumeOpsCanvasZone(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	res, err := a.opsCanvas.ResumeZone(c.Request.Context(), scope, c.Param("zoneId"))
	if err != nil {
		a.writeOpsCanvasError(c, "resume ops canvas project zone", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.OpsCanvasProjectZoneResumeResponse{
		Zone:                    toPublicOpsCanvasProjectZone(res.Zone),
		ResumedHandoffWireCount: res.ResumedHandoffWireCount,
		ResumedRoutineCount:     res.ResumedRoutineCount,
	})
}

func (a *App) archiveOpsCanvasZone(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	res, err := a.opsCanvas.ArchiveZone(c.Request.Context(), scope, c.Param("zoneId"))
	if err != nil {
		a.writeOpsCanvasError(c, "archive ops canvas project zone", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, httpapi.OpsCanvasProjectZoneArchiveResponse{
		Zone:                toPublicOpsCanvasProjectZone(res.Zone),
		Archived:            res.Archived,
		RevokedMemberCount:  res.RevokedMemberCount,
		RevokedSlotCount:    res.RevokedSlotCount,
		PreservedRoomCount:  res.PreservedRoomCount,
		PreservedAgentCount: res.PreservedAgentCount,
	})
}

func (a *App) getOpsCanvasMountedContext(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	kind := opscanvas.ZoneMemberKind(strings.TrimSpace(c.Query("kind")))
	targetID := strings.TrimSpace(c.Query("id"))
	res, err := a.opsCanvas.GetMountedContext(c.Request.Context(), scope, kind, targetID)
	if err != nil {
		a.writeOpsCanvasError(c, "resolve ops canvas mounted context", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, toPublicOpsCanvasMountedContext(res))
}

func (a *App) getOpsCanvasMobileOutline(c *gin.Context) {
	scope, ok := a.opsCanvasScope(c)
	if !ok {
		return
	}
	outline, err := a.opsCanvas.GetMobileOutline(c.Request.Context(), scope)
	if err != nil {
		a.writeOpsCanvasError(c, "load ops canvas mobile outline", err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	c.JSON(http.StatusOK, toPublicOpsCanvasMobileOutline(outline))
}

func fromPublicOpsCanvasZoneWikiRefInputs(items []httpapi.OpsCanvasZoneWikiRefInput) []opscanvas.ZoneWikiRefInput {
	out := make([]opscanvas.ZoneWikiRefInput, 0, len(items))
	for _, item := range items {
		ref := opscanvas.ZoneWikiRefInput{
			Kind: opscanvas.ZoneWikiRefKind(item.Kind),
		}
		if item.DocumentId != nil {
			ref.DocumentID = *item.DocumentId
		}
		if item.WikiPageKey != nil {
			ref.WikiPageKey = *item.WikiPageKey
		}
		out = append(out, ref)
	}
	return out
}

func toPublicOpsCanvasProjectZone(z opscanvas.ProjectZone) httpapi.OpsCanvasProjectZone {
	refs := make([]httpapi.OpsCanvasZoneWikiRef, 0, len(z.SharedWikiRefs))
	for _, r := range z.SharedWikiRefs {
		item := httpapi.OpsCanvasZoneWikiRef{
			RefId:    r.RefID,
			Kind:     httpapi.OpsCanvasZoneWikiRefKind(r.Kind),
			Title:    r.Title,
			ReadOnly: r.ReadOnly,
		}
		if r.DocumentID != "" {
			v := r.DocumentID
			item.DocumentId = &v
		}
		if r.WikiPageKey != "" {
			v := r.WikiPageKey
			item.WikiPageKey = &v
		}
		refs = append(refs, item)
	}
	rooms := z.MemberRoomIDs
	if rooms == nil {
		rooms = []string{}
	}
	agents := z.MemberAgentIDs
	if agents == nil {
		agents = []string{}
	}
	out := httpapi.OpsCanvasProjectZone{
		ZoneId:           z.ZoneID,
		Title:            z.Title,
		SharedWikiRefs:   refs,
		MemberRoomIds:    rooms,
		MemberAgentIds:   agents,
		Paused:           z.Paused,
		MountedSlotCount: z.MountedSlotCount,
		CreatedAt:        z.CreatedAt.UTC(),
		UpdatedAt:        z.UpdatedAt.UTC(),
	}
	if z.OperationID != "" {
		v := z.OperationID
		out.OperationId = &v
	}
	if z.Color != "" {
		v := z.Color
		out.Color = &v
	}
	if z.PausedAt != nil {
		ts := z.PausedAt.UTC()
		out.PausedAt = &ts
	}
	if z.ArchivedAt != nil {
		ts := z.ArchivedAt.UTC()
		out.ArchivedAt = &ts
	}
	return out
}

func toPublicOpsCanvasMountedContext(res opscanvas.MountedContextResult) httpapi.OpsCanvasMountedContextResponse {
	zoneIDs := res.ActiveZoneIDs
	if zoneIDs == nil {
		zoneIDs = []string{}
	}
	slots := make([]httpapi.OpsCanvasMountedContextSlot, 0, len(res.MountedSlots))
	for _, s := range res.MountedSlots {
		item := httpapi.OpsCanvasMountedContextSlot{
			SlotId:          s.SlotID,
			ZoneId:          s.ZoneID,
			ZoneTitle:       s.ZoneTitle,
			RefId:           s.RefID,
			Kind:            httpapi.OpsCanvasZoneWikiRefKind(s.Kind),
			Title:           s.Title,
			ProvenanceLabel: s.ProvenanceLabel,
			ReadOnly:        s.ReadOnly,
		}
		if s.DocumentID != "" {
			v := s.DocumentID
			item.DocumentId = &v
		}
		if s.WikiPageKey != "" {
			v := s.WikiPageKey
			item.WikiPageKey = &v
		}
		if s.Excerpt != "" {
			v := s.Excerpt
			item.Excerpt = &v
		}
		slots = append(slots, item)
	}
	return httpapi.OpsCanvasMountedContextResponse{
		TargetKind:           httpapi.OpsCanvasZoneMemberKind(res.TargetKind),
		TargetId:             res.TargetID,
		ActiveZoneIds:        zoneIDs,
		MountedSlots:         slots,
		RenderedContextBlock: res.RenderedContextBlock,
		RenderedByteCount:    res.RenderedByteCount,
	}
}

func toPublicOpsCanvasMobileOutline(outline opscanvas.MobileOutline) httpapi.OpsCanvasMobileOutlineResponse {
	sectionOrder := make([]httpapi.OpsCanvasMobileOutlineSectionKey, 0, len(outline.SectionOrder))
	for _, key := range outline.SectionOrder {
		sectionOrder = append(sectionOrder, httpapi.OpsCanvasMobileOutlineSectionKey(key))
	}
	approvals := make([]httpapi.OpsCanvasMobileOutlineApprovalItem, 0, len(outline.NeedsYouApprovals))
	for _, ap := range outline.NeedsYouApprovals {
		item := httpapi.OpsCanvasMobileOutlineApprovalItem{
			NodeId:    ap.NodeID,
			Kind:      httpapi.OpsCanvasMobileOutlineApprovalKind(ap.Kind),
			Title:     ap.Title,
			Summary:   ap.Summary,
			UpdatedAt: ap.UpdatedAt.UTC(),
		}
		if ap.ApprovalID != "" {
			v := ap.ApprovalID
			item.ApprovalId = &v
		}
		if ap.WireID != "" {
			v := ap.WireID
			item.WireId = &v
		}
		if ap.OperationID != "" {
			v := ap.OperationID
			item.OperationId = &v
		}
		if ap.RoomID != "" {
			v := ap.RoomID
			item.RoomId = &v
		}
		if ap.TaskID != "" {
			v := ap.TaskID
			item.TaskId = &v
		}
		if ap.AgentID != "" {
			v := ap.AgentID
			item.AgentId = &v
		}
		if ap.ZoneID != "" {
			v := ap.ZoneID
			item.ZoneId = &v
		}
		approvals = append(approvals, item)
	}
	zones := make([]httpapi.OpsCanvasMobileOutlineZoneGroup, 0, len(outline.Zones))
	for _, z := range outline.Zones {
		items := make([]httpapi.OpsCanvasMobileOutlineItem, 0, len(z.Items))
		for _, it := range z.Items {
			items = append(items, toPublicOpsCanvasMobileOutlineItem(it))
		}
		group := httpapi.OpsCanvasMobileOutlineZoneGroup{
			ZoneId:             z.ZoneID,
			Title:              z.Title,
			Paused:             z.Paused,
			SharedWikiRefCount: z.SharedWikiRefCount,
			MemberRoomCount:    z.MemberRoomCount,
			MemberAgentCount:   z.MemberAgentCount,
			RedLightCount:      z.RedLightCount,
			ActiveMemberCount:  z.ActiveMemberCount,
			Items:              items,
		}
		if z.Color != "" {
			v := z.Color
			group.Color = &v
		}
		zones = append(zones, group)
	}
	activeItems := make([]httpapi.OpsCanvasMobileOutlineItem, 0, len(outline.ActiveItems))
	for _, it := range outline.ActiveItems {
		activeItems = append(activeItems, toPublicOpsCanvasMobileOutlineItem(it))
	}
	return httpapi.OpsCanvasMobileOutlineResponse{
		GeneratedAt:  outline.GeneratedAt.UTC(),
		Revision:     outline.Revision,
		SectionOrder: sectionOrder,
		Counts: httpapi.OpsCanvasMobileOutlineCounts{
			NeedsYouCount:   outline.Counts.NeedsYouCount,
			ZoneCount:       outline.Counts.ZoneCount,
			PausedZoneCount: outline.Counts.PausedZoneCount,
			ActiveItemCount: outline.Counts.ActiveItemCount,
			Truncated:       outline.Counts.Truncated,
		},
		NeedsYouApprovals: approvals,
		Zones:             zones,
		ActiveItems:       activeItems,
	}
}

func toPublicOpsCanvasMobileOutlineItem(it opscanvas.MobileOutlineItem) httpapi.OpsCanvasMobileOutlineItem {
	out := httpapi.OpsCanvasMobileOutlineItem{
		NodeId:    it.NodeID,
		Kind:      httpapi.OpsCanvasNodeKind(it.Kind),
		Title:     it.Title,
		Status:    httpapi.OpsCanvasNodeStatus(it.Status),
		Summary:   it.Summary,
		UpdatedAt: it.UpdatedAt.UTC(),
	}
	if it.RoomID != "" {
		v := it.RoomID
		out.RoomId = &v
	}
	if it.TaskID != "" {
		v := it.TaskID
		out.TaskId = &v
	}
	if it.AgentID != "" {
		v := it.AgentID
		out.AgentId = &v
	}
	return out
}
