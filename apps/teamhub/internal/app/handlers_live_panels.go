package app

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companionclient"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pinnedwidget"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/wikisync"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	maxLivePanelActionBodyBytes = 32 * 1024
	maxLivePanelReplyBodyBytes  = 64 * 1024
	maxLivePanelShareBodyBytes  = 32 * 1024
)

func (a *App) generateLivePanel(c *gin.Context) {
	tenantID, ownerID, ok := a.pinnedWidgetOwner(c)
	if !ok {
		return
	}
	var req httpapi.GenerateLivePanelRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxLivePanelReplyBodyBytes), &req, "request body must contain one JSON object"); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Live Panel generation request is invalid")
			return
		}
	}
	var sizePreset *string
	if req.SizePreset != nil {
		v := string(*req.SizePreset)
		sizePreset = &v
	}
	templateKind := "auto"
	if req.TemplateKind != nil {
		templateKind = string(*req.TemplateKind)
	}
	created, err := a.pinnedWidgets.GenerateLivePanel(c.Request.Context(), tenantID, ownerID, pinnedwidget.GenerateInput{
		TemplateKind:    templateKind,
		Prompt:          derefString(req.Prompt),
		Title:           derefString(req.Title),
		SourceRoomID:    derefString(req.SourceRoomId),
		SourceMessageID: derefString(req.SourceMessageId),
		DockHome:        req.DockHome != nil && *req.DockHome,
		DockSidebar:     req.DockSidebar != nil && *req.DockSidebar,
		DesktopPinned:   req.DesktopPinned != nil && *req.DesktopPinned,
		BoundRoutineID:  derefString(req.BoundRoutineId),
		SizePreset:      sizePreset,
	}, a.livePanelCompleter())
	if a.writePinnedWidgetError(c, "generate live panel", err) {
		return
	}
	// Best-effort initial live data hydration for dashboard/todo templates.
	if hydrated, changed := a.hydrateLivePanelData(c.Request.Context(), currentPrincipal(c).Session.AccountID, tenantID, created, true); changed {
		if saved, rErr := a.pinnedWidgets.MarkRefreshed(c.Request.Context(), tenantID, ownerID, created.ID, created.UpdatedAt, pinnedwidget.RefreshStatusSucceeded, "", hydrated); rErr == nil {
			created = saved
		}
	}
	setPinnedWidgetSecurityHeaders(c)
	c.JSON(http.StatusCreated, toPublicPinnedWidget(created))
}

func (a *App) replyLivePanelBlock(c *gin.Context) {
	tenantID, ownerID, ok := a.pinnedWidgetOwner(c)
	if !ok {
		return
	}
	var req httpapi.LivePanelReplyRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxLivePanelReplyBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Live Panel reply request is invalid")
		return
	}
	var op *pinnedwidget.BlockReplyOperation
	if req.Operation != nil {
		var targetPerDay *float64
		if req.Operation.TargetPerDay != nil {
			v := float64(*req.Operation.TargetPerDay)
			targetPerDay = &v
		}
		op = &pinnedwidget.BlockReplyOperation{
			Kind:         string(req.Operation.Kind),
			Title:        derefString(req.Operation.Title),
			TodoText:     derefString(req.Operation.TodoText),
			HabitID:      derefString(req.Operation.HabitId),
			TargetPerDay: targetPerDay,
			NoteAppend:   derefString(req.Operation.NoteAppend),
		}
		if req.Operation.ChartType != nil {
			op.ChartType = string(*req.Operation.ChartType)
		}
		if req.Operation.TodoPriority != nil {
			op.TodoPriority = string(*req.Operation.TodoPriority)
		}
	}
	mode := "auto"
	if req.Mode != nil {
		mode = string(*req.Mode)
	}
	updated, reply, revised, err := a.pinnedWidgets.ReplyBlock(c.Request.Context(), tenantID, ownerID, c.Param("widgetId"), pinnedwidget.BlockReplyInput{
		ExpectedUpdatedAt: req.ExpectedUpdatedAt,
		BlockID:           req.BlockId,
		Prompt:            req.Prompt,
		Mode:              mode,
		Operation:         op,
	}, a.livePanelCompleter())
	if a.writePinnedWidgetError(c, "reply to live panel block", err) {
		return
	}
	setPinnedWidgetSecurityHeaders(c)
	c.JSON(http.StatusOK, httpapi.LivePanelReplyResponse{
		Widget:  toPublicPinnedWidget(updated),
		Reply:   toPublicLivePanelBlockReply(reply),
		Revised: revised,
	})
}

func (a *App) refreshLivePanel(c *gin.Context) {
	tenantID, ownerID, ok := a.pinnedWidgetOwner(c)
	if !ok {
		return
	}
	var req httpapi.LivePanelRefreshRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxLivePanelActionBodyBytes), &req, "request body must contain one JSON object"); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Live Panel refresh request is invalid")
			return
		}
	}
	widget, err := a.pinnedWidgets.Get(c.Request.Context(), tenantID, ownerID, c.Param("widgetId"))
	if a.writePinnedWidgetError(c, "load live panel for refresh", err) {
		return
	}
	accountID := currentPrincipal(c).Session.AccountID
	triggeredRoutine := false
	refreshStatus := pinnedwidget.RefreshStatusSucceeded
	refreshErrCode := ""
	if req.TriggerRoutine != nil && *req.TriggerRoutine && widget.BoundRoutineID != "" && a.reminders != nil {
		if _, runErr := a.reminders.RunNow(c.Request.Context(), reminder.HumanCaller(accountID), widget.BoundRoutineID, "", nil); runErr != nil {
			refreshStatus = pinnedwidget.RefreshStatusFailed
			refreshErrCode = "ROUTINE_TRIGGER_FAILED"
		} else {
			triggeredRoutine = true
		}
	}
	syncTodos := req.SyncWorkItems != nil && *req.SyncWorkItems
	hydratedSpec, _ := a.hydrateLivePanelData(c.Request.Context(), accountID, tenantID, widget, syncTodos)
	updated, err := a.pinnedWidgets.MarkRefreshed(c.Request.Context(), tenantID, ownerID, widget.ID, widget.UpdatedAt, refreshStatus, refreshErrCode, hydratedSpec)
	if a.writePinnedWidgetError(c, "refresh live panel", err) {
		return
	}
	setPinnedWidgetSecurityHeaders(c)
	c.JSON(http.StatusOK, httpapi.LivePanelRefreshResponse{
		Widget:              toPublicPinnedWidget(updated),
		TriggeredRoutineRun: triggeredRoutine,
	})
}

func (a *App) executeLivePanelAction(c *gin.Context) {
	tenantID, ownerID, ok := a.pinnedWidgetOwner(c)
	if !ok {
		return
	}
	var req httpapi.LivePanelActionExecuteRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxLivePanelActionBodyBytes), &req, "request body must contain one JSON object"); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Live Panel action request is invalid")
			return
		}
	}
	actionID := strings.TrimSpace(c.Param("actionId"))
	widget, err := a.pinnedWidgets.Get(c.Request.Context(), tenantID, ownerID, c.Param("widgetId"))
	if a.writePinnedWidgetError(c, "load live panel for action", err) {
		return
	}
	if widget.PanelSpec == nil {
		a.writePinnedWidgetError(c, "find action", pinnedwidget.ErrActionNotFound)
		return
	}
	blockIdx, actionIdx := -1, -1
	for bi, blk := range widget.PanelSpec.Blocks {
		if blk.Kind != pinnedwidget.BlockKindActionBar {
			continue
		}
		for ai, act := range blk.Actions {
			if act.ID == actionID {
				blockIdx, actionIdx = bi, ai
				break
			}
		}
	}
	if blockIdx < 0 || actionIdx < 0 {
		a.writePinnedWidgetError(c, "find action", pinnedwidget.ErrActionNotFound)
		return
	}
	action := widget.PanelSpec.Blocks[blockIdx].Actions[actionIdx]
	approved := req.Approved != nil && *req.Approved

	// Fail-closed approval guardrail for write/mutating or explicitly approval-gated actions.
	requiresApproval := action.SafetyLevel == pinnedwidget.ActionSafetyRequiresApproval ||
		action.ActionKind == pinnedwidget.ActionKindSendPrompt ||
		action.ActionKind == pinnedwidget.ActionKindInvokeSkill ||
		action.ActionKind == pinnedwidget.ActionKindRunRoutine
	if requiresApproval && !approved {
		targetSummary := action.Label
		if action.SkillID != "" {
			targetSummary = fmt.Sprintf("Skill %s", action.SkillID)
		} else if action.RoutineID != "" {
			targetSummary = fmt.Sprintf("Automation %s", action.RoutineID)
		}
		payloadPreview := action.Prompt
		if payloadPreview == "" {
			payloadPreview = action.Description
		}
		preview := httpapi.LivePanelActionApprovalPreview{
			ActionKind:    httpapi.LivePanelActionKind(action.ActionKind),
			SafetyLevel:   httpapi.LivePanelActionSafetyLevel(pinnedwidget.ActionSafetyRequiresApproval),
			TargetSummary: targetSummary,
		}
		if payloadPreview != "" {
			preview.PayloadPreview = &payloadPreview
		}
		setPinnedWidgetSecurityHeaders(c)
		c.JSON(http.StatusOK, httpapi.LivePanelActionExecuteResponse{
			Status:   httpapi.LivePanelActionExecApprovalRequired,
			Widget:   toPublicPinnedWidget(widget),
			ActionId: action.ID,
			Preview:  &preview,
		})
		return
	}

	accountID := currentPrincipal(c).Session.AccountID
	now := time.Now().UTC()
	nextSpec := pinnedwidget.ClonePanelSpec(widget.PanelSpec)
	var execMessage string
	switch action.ActionKind {
	case pinnedwidget.ActionKindRefreshPanel:
		if hydrated, changed := a.hydrateLivePanelData(c.Request.Context(), accountID, tenantID, widget, true); changed && hydrated != nil {
			nextSpec = hydrated
		}
		execMessage = "Panel data refreshed."

	case pinnedwidget.ActionKindRunRoutine:
		routineID := strings.TrimSpace(action.RoutineID)
		if routineID == "" {
			routineID = widget.BoundRoutineID
		}
		if routineID == "" {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "This action is not bound to an Automation")
			return
		}
		if a.reminders == nil {
			a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Automation runner is unavailable")
			return
		}
		if _, runErr := a.reminders.RunNow(c.Request.Context(), reminder.HumanCaller(accountID), routineID, "", nil); runErr != nil {
			if a.writeReminderError(c, "run panel action routine", runErr) {
				return
			}
		}
		execMessage = "Automation triggered."

	case pinnedwidget.ActionKindInvokeSkill, pinnedwidget.ActionKindSendPrompt:
		roomID := strings.TrimSpace(derefString(req.RoomId))
		if roomID == "" {
			roomID = strings.TrimSpace(action.RoomID)
		}
		if roomID == "" {
			roomID = strings.TrimSpace(widget.SourceRoomID)
		}
		if roomID == "" {
			a.writeError(c, http.StatusBadRequest, "ROOM_REQUIRED", "Select a target Room before running this action")
			return
		}
		promptBody := strings.TrimSpace(action.Prompt)
		if action.ActionKind == pinnedwidget.ActionKindInvokeSkill && action.SkillID != "" {
			if promptBody == "" {
				promptBody = fmt.Sprintf("/%s", action.SkillID)
			} else if !strings.Contains(promptBody, action.SkillID) {
				promptBody = fmt.Sprintf("/%s %s", action.SkillID, promptBody)
			}
		}
		if promptBody == "" {
			promptBody = action.Label
		}
		var segment httpapi.MessageSegment
		if segErr := segment.FromTextSegment(httpapi.TextSegment{Type: "text", Content: promptBody}); segErr != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Action prompt content is invalid")
			return
		}
		msgReq := httpapi.MessageCreateRequest{
			RawMessage: promptBody,
			Segments:   []httpapi.MessageSegment{segment},
		}
		content, normErr := collaboration.NormalizeMessageCreateRequest(msgReq)
		if normErr != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Action prompt content is invalid")
			return
		}
		if a.collaboration != nil {
			if _, sendErr := a.collaboration.CreateMessage(c.Request.Context(), accountID, roomID, msgReq, content, idgen.New("lpact")); sendErr != nil {
				a.writeError(c, http.StatusConflict, "ACTION_DISPATCH_FAILED", "Could not dispatch action into the target Room")
				return
			}
		}
		execMessage = "Action dispatched to Room."
	}

	nextSpec.Blocks[blockIdx].Actions[actionIdx].LastRunAt = &now
	nextSpec.Blocks[blockIdx].Actions[actionIdx].LastRunStatus = pinnedwidget.ActionRunStatusSucceeded
	updated, err := a.pinnedWidgets.MarkRefreshed(c.Request.Context(), tenantID, ownerID, widget.ID, widget.UpdatedAt, pinnedwidget.RefreshStatusSucceeded, "", nextSpec)
	if a.writePinnedWidgetError(c, "record live panel action run", err) {
		return
	}
	setPinnedWidgetSecurityHeaders(c)
	c.JSON(http.StatusOK, httpapi.LivePanelActionExecuteResponse{
		Status:   httpapi.LivePanelActionExecSucceeded,
		Widget:   toPublicPinnedWidget(updated),
		ActionId: action.ID,
		Message:  &execMessage,
	})
}

func (a *App) listLivePanelShares(c *gin.Context) {
	tenantID, ownerID, ok := a.pinnedWidgetOwner(c)
	if !ok {
		return
	}
	shares, err := a.pinnedWidgets.ListShares(c.Request.Context(), tenantID, ownerID, c.Param("widgetId"))
	if a.writePinnedWidgetError(c, "list live panel shares", err) {
		return
	}
	items := make([]httpapi.LivePanelShare, 0, len(shares))
	for _, s := range shares {
		items = append(items, toPublicLivePanelShare(s))
	}
	setPinnedWidgetSecurityHeaders(c)
	c.JSON(http.StatusOK, httpapi.LivePanelShareListResponse{Items: items})
}

func (a *App) createLivePanelShare(c *gin.Context) {
	tenantID, ownerID, ok := a.pinnedWidgetOwner(c)
	if !ok {
		return
	}
	var req httpapi.CreateLivePanelShareRequest
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxLivePanelShareBodyBytes), &req, "request body must contain one JSON object"); err != nil && !errors.Is(err, io.EOF) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Live Panel share request is invalid")
			return
		}
	}
	widget, err := a.pinnedWidgets.Get(c.Request.Context(), tenantID, ownerID, c.Param("widgetId"))
	if a.writePinnedWidgetError(c, "load live panel for share", err) {
		return
	}
	title := strings.TrimSpace(derefString(req.Title))
	if title == "" {
		title = widget.Title
	}
	description := strings.TrimSpace(derefString(req.Description))
	baseSpec := widget.PanelSpec
	if baseSpec == nil {
		baseSpec = pinnedwidget.BuildTemplateSpec(pinnedwidget.TemplateKindCustom, widget.Summary.Headline, time.Now().UTC())
	}
	sanitizedSpec, findings := pinnedwidget.SanitizePanelSpecForShare(title, description, baseSpec)
	if len(findings) > 0 {
		writeLivePanelSecretBlocked(c, findings)
		return
	}

	var (
		companionSlug      string
		companionPublicURL string
		companionFiles     []httpapi.CompanionGardenPublishedFile
	)
	if req.PublishToCompanion != nil && *req.PublishToCompanion {
		if !a.companionReady(c) {
			return
		}
		accountID := currentPrincipal(c).Session.AccountID
		actCtx := a.activity.context(c.Request.Context(), networkactivity.Scope{Owner: accountID})
		slug := strings.TrimSpace(derefString(req.CompanionSlug))
		if slug == "" {
			slug = wikisync.GardenSlug("panels/"+widget.ID, title)
		}
		md := pinnedwidget.RenderPanelSpecMarkdown(title, description, sanitizedSpec)
		localOnly := req.LocalOnly != nil && *req.LocalOnly
		res, pubErr := a.companion.PublishGarden(actCtx, tenantID, accountID, companionclient.GardenPublishInput{
			Slug:        slug,
			Title:       title,
			Description: description,
			LocalOnly:   localOnly,
			Pages: []companionclient.GardenPageSource{
				{
					DocumentID:      widget.ID,
					PageKey:         "panels/" + slug + ".md",
					Title:           title,
					Collection:      "panels",
					Markdown:        md,
					UpdatedAt:       widget.UpdatedAt.UTC().Format(time.RFC3339),
					PublishApproved: true,
				},
			},
		})
		if a.writeCompanionError(c, "publish live panel to companion public garden", pubErr) {
			return
		}
		companionSlug = res.Slug
		companionPublicURL = res.PublicURL
		if len(res.Files) > 0 {
			companionFiles = make([]httpapi.CompanionGardenPublishedFile, 0, len(res.Files))
			for _, f := range res.Files {
				item := httpapi.CompanionGardenPublishedFile{
					Path:        f.Path,
					ContentType: f.ContentType,
					Sha256:      f.SHA256,
				}
				if res.LocalOnly {
					encoded := base64.StdEncoding.EncodeToString(f.Content)
					item.ContentBase64 = &encoded
				}
				companionFiles = append(companionFiles, item)
			}
		}
	}

	share, err := a.pinnedWidgets.CreateShare(c.Request.Context(), tenantID, ownerID, widget.ID, pinnedwidget.CreateShareInput{
		Title:                title,
		Description:          description,
		AllowTeamLiveRefresh: req.AllowTeamLiveRefresh != nil && *req.AllowTeamLiveRefresh,
		CompanionSlug:        companionSlug,
		CompanionPublicURL:   companionPublicURL,
	})
	if err != nil {
		var secErr *pinnedwidget.SecretBlockedError
		if errors.As(err, &secErr) {
			writeLivePanelSecretBlocked(c, secErr.Findings)
			return
		}
		a.writePinnedWidgetError(c, "create live panel share", err)
		return
	}
	pubShare := toPublicLivePanelShare(share)
	if share.ShareToken != "" {
		tok := share.ShareToken
		urlPath := "/s/panel/" + share.ShareToken
		pubShare.ShareToken = &tok
		pubShare.ShareUrl = &urlPath
	}
	resp := httpapi.CreateLivePanelShareResponse{Share: pubShare}
	if len(companionFiles) > 0 {
		resp.CompanionFiles = &companionFiles
	}
	setPinnedWidgetSecurityHeaders(c)
	c.JSON(http.StatusCreated, resp)
}

func (a *App) revokeLivePanelShare(c *gin.Context) {
	tenantID, ownerID, ok := a.pinnedWidgetOwner(c)
	if !ok {
		return
	}
	err := a.pinnedWidgets.RevokeShare(c.Request.Context(), tenantID, ownerID, c.Param("widgetId"), c.Param("shareId"))
	if a.writePinnedWidgetError(c, "revoke live panel share", err) {
		return
	}
	setPinnedWidgetSecurityHeaders(c)
	c.Status(http.StatusNoContent)
}

func (a *App) readSharedLivePanel(c *gin.Context) {
	sharedGardenHeaders(c)
	if !a.wikiGardenReadRateLimiter().allow(trustedGardenClientIP(c)) {
		a.writeError(c, http.StatusTooManyRequests, "RATE_LIMITED", "Too many requests to shared Live Panel. Please try again shortly.")
		return
	}
	if a.pinnedWidgets == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Live Panels service is unavailable")
		return
	}
	var req httpapi.ReadSharedLivePanelRequest
	if err := decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, maxGardenReadBodyBytes), &req, "request body must contain one JSON object"); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Shared Live Panel request is invalid")
		return
	}
	record, err := a.pinnedWidgets.ReadShareByToken(c.Request.Context(), req.Token)
	if errors.Is(err, pinnedwidget.ErrShareNotFound) {
		a.writeError(c, http.StatusNotFound, "LIVE_PANEL_SHARE_NOT_FOUND", "This shared Live Panel snapshot is unavailable or has been revoked.")
		return
	}
	if err != nil {
		a.internalError(c, "read shared live panel", err)
		return
	}

	// Live refresh is strictly restricted to signed-in members of the share's Tenant
	// AND only when the owner explicitly enabled allow_team_live_refresh.
	canLiveRefresh := false
	if record.Share.AllowTeamLiveRefresh {
		if p, signedIn, pErr := a.optionalPrincipal(c); pErr == nil && signedIn && p.inSpace(record.Share.TenantID) {
			canLiveRefresh = true
		}
	}
	requestedMode := httpapi.SharedLivePanelReqModeSnapshot
	if req.Mode != nil {
		requestedMode = *req.Mode
	}
	if requestedMode == httpapi.SharedLivePanelReqModeLive && !canLiveRefresh {
		a.writeError(c, http.StatusForbidden, "LIVE_REFRESH_FORBIDDEN", "Live refresh is available only to authorized signed-in workspace members.")
		return
	}

	outMode := httpapi.SharedLivePanelRespModeSnapshot
	outTitle := record.Share.Title
	outSpec := record.Share.SnapshotSpec
	outHTML := record.Share.SnapshotHTML
	var lastRefreshed *time.Time
	if requestedMode == httpapi.SharedLivePanelReqModeLive && record.LiveSpec != nil {
		sanitizedLive, findings := pinnedwidget.SanitizePanelSpecForShare(record.LiveTitle, record.Share.Description, record.LiveSpec)
		if len(findings) == 0 {
			outMode = httpapi.SharedLivePanelRespModeLive
			outTitle = record.LiveTitle
			outSpec = sanitizedLive
			outHTML = pinnedwidget.RenderPanelSpecHTML(record.LiveTitle, sanitizedLive)
			lastRefreshed = record.LiveLastRefreshed
			if lastRefreshed == nil {
				ts := record.LiveUpdatedAt
				lastRefreshed = &ts
			}
		}
	}
	if outSpec == nil {
		outSpec = pinnedwidget.BuildTemplateSpec(pinnedwidget.TemplateKindCustom, "", record.Share.CreatedAt)
	}
	resp := httpapi.ReadSharedLivePanelResponse{
		ShareId:              record.Share.ID,
		Title:                outTitle,
		Description:          record.Share.Description,
		Mode:                 outMode,
		CanLiveRefresh:       canLiveRefresh,
		AllowTeamLiveRefresh: record.Share.AllowTeamLiveRefresh,
		TemplateKind:         httpapi.LivePanelTemplateKind(outSpec.TemplateKind),
		Spec:                 toPublicLivePanelSpec(*outSpec),
		HtmlSnapshot:         outHTML,
		PublishedAt:          record.Share.CreatedAt,
		LastRefreshedAt:      lastRefreshed,
	}
	if record.Share.CompanionPublicURL != "" {
		urlStr := record.Share.CompanionPublicURL
		resp.CompanionPublicUrl = &urlStr
	}
	c.JSON(http.StatusOK, resp)
}

func (a *App) hydrateLivePanelData(
	ctx context.Context,
	accountID, tenantID string,
	widget pinnedwidget.Widget,
	syncTodos bool,
) (*pinnedwidget.LivePanelSpec, bool) {
	if widget.PanelSpec == nil {
		return nil, false
	}
	spec := pinnedwidget.ClonePanelSpec(widget.PanelSpec)
	changed := false

	// 1. Hydrate open assistant Work Items into synced todo_list blocks and dashboard KPIs.
	var openWorkItems []workitem.Item
	if a.workItems != nil {
		if page, err := a.workItems.ListForHuman(ctx, accountID, tenantID, workitem.ListFilter{
			State: "open",
			Limit: 25,
		}); err == nil {
			openWorkItems = page.Items
		}
	}

	// 2. Count enabled Tenant Automations for briefing_dashboard KPIs.
	enabledRoutinesCount := -1
	if a.reminders != nil && spec.TemplateKind == pinnedwidget.TemplateKindBriefingDashboard {
		enabledTrue := true
		if page, err := a.reminders.ListForTenantHuman(ctx, accountID, tenantID, reminder.TenantListFilter{
			Enabled: &enabledTrue,
			Limit:   50,
		}); err == nil {
			enabledRoutinesCount = len(page.Items)
		}
	}

	for bi := range spec.Blocks {
		blk := &spec.Blocks[bi]
		if blk.Kind == pinnedwidget.BlockKindTodoList && (blk.SyncWorkItems || syncTodos) && len(openWorkItems) > 0 {
			existingByWI := make(map[string]int, len(blk.Items))
			for idx, it := range blk.Items {
				if it.WorkItemID != "" {
					existingByWI[it.WorkItemID] = idx
				}
			}
			for _, wi := range openWorkItems {
				if _, exists := existingByWI[wi.ID]; exists {
					continue
				}
				if len(blk.Items) >= pinnedwidget.MaxTodosPerBlock {
					break
				}
				prio := wi.Priority
				if prio != "low" && prio != "medium" && prio != "high" {
					prio = "high"
				}
				blk.Items = append(blk.Items, pinnedwidget.LivePanelTodoItem{
					ID:         "wi_" + wi.ID,
					Text:       sanitizeLivePanelTodoText(wi.Title, 240),
					Done:       wi.State == "resolved",
					Priority:   prio,
					DueLabel:   "Assistant",
					WorkItemID: wi.ID,
				})
				changed = true
			}
		}
		if blk.Kind == pinnedwidget.BlockKindMetricGrid && spec.TemplateKind == pinnedwidget.TemplateKindBriefingDashboard {
			for mi := range blk.Metrics {
				switch blk.Metrics[mi].ID {
				case "met_open":
					if a.workItems != nil {
						blk.Metrics[mi].Value = strconv.Itoa(len(openWorkItems))
						changed = true
					}
				case "met_auto":
					if enabledRoutinesCount >= 0 {
						blk.Metrics[mi].Value = strconv.Itoa(enabledRoutinesCount)
						changed = true
					}
				case "met_fresh":
					blk.Metrics[mi].Value = time.Now().UTC().Format("15:04 UTC")
					changed = true
				}
			}
		}
	}
	return spec, changed
}

func sanitizeLivePanelTodoText(raw string, maxRunes int) string {
	valid := strings.ToValidUTF8(raw, "")
	var b strings.Builder
	b.Grow(len(valid))
	prevSpace := false
	for _, r := range valid {
		if r == 0 || unicode.IsControl(r) || unicode.IsSpace(r) {
			if !prevSpace {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		b.WriteRune(r)
		prevSpace = false
	}
	cleaned := strings.TrimSpace(b.String())
	if cleaned == "" {
		return "Untitled work item"
	}
	if maxRunes > 0 && utf8.RuneCountInString(cleaned) > maxRunes {
		cleaned = string([]rune(cleaned)[:maxRunes])
	}
	return cleaned
}

func writeLivePanelSecretBlocked(c *gin.Context, findings []wikisync.SecretFinding) {
	out := make([]httpapi.CompanionSecretFinding, 0, len(findings))
	for _, f := range findings {
		out = append(out, httpapi.CompanionSecretFinding{
			File:           f.File,
			Line:           f.Line,
			Column:         f.Column,
			Rule:           f.Rule,
			Severity:       f.Severity,
			MaskedLocation: f.MaskedLocation,
		})
	}
	c.Header("Cache-Control", "private, no-store")
	c.JSON(http.StatusUnprocessableEntity, httpapi.CompanionSecretBlockedResponse{
		Code:     httpapi.CompanionSecretBlockedCodeGarden,
		Message:  "Public Garden snapshot publish was blocked because the secret scanner detected potential credentials.",
		Findings: out,
	})
}

func fromPublicLivePanelSpec(src *httpapi.LivePanelSpec) *pinnedwidget.LivePanelSpec {
	if src == nil {
		return nil
	}
	out := &pinnedwidget.LivePanelSpec{
		Version:      src.Version,
		TemplateKind: string(src.TemplateKind),
		Subtitle:     derefString(src.Subtitle),
		SourcePrompt: derefString(src.SourcePrompt),
		ActiveTab:    derefString(src.ActiveTab),
		ActiveFilter: derefString(src.ActiveFilter),
		Blocks:       make([]pinnedwidget.LivePanelBlock, 0, len(src.Blocks)),
	}
	for _, b := range src.Blocks {
		blk := pinnedwidget.LivePanelBlock{
			ID:            b.Id,
			Kind:          string(b.Kind),
			Title:         b.Title,
			TabKey:        derefString(b.TabKey),
			SyncWorkItems: b.SyncWorkItems != nil && *b.SyncWorkItems,
			Unit:          derefString(b.Unit),
			Body:          derefString(b.Body),
			SourceLabel:   derefString(b.SourceLabel),
		}
		if b.FilterTags != nil {
			blk.FilterTags = append([]string(nil), (*b.FilterTags)...)
		}
		if b.ChartType != nil {
			blk.ChartType = string(*b.ChartType)
		}
		if b.Items != nil {
			blk.Items = make([]pinnedwidget.LivePanelTodoItem, 0, len(*b.Items))
			for _, it := range *b.Items {
				prio := ""
				if it.Priority != nil {
					prio = string(*it.Priority)
				}
				blk.Items = append(blk.Items, pinnedwidget.LivePanelTodoItem{
					ID:         it.Id,
					Text:       it.Text,
					Done:       it.Done,
					Priority:   prio,
					DueLabel:   derefString(it.DueLabel),
					WorkItemID: derefString(it.WorkItemId),
				})
			}
		}
		if b.Habits != nil {
			blk.Habits = make([]pinnedwidget.LivePanelHabitItem, 0, len(*b.Habits))
			for _, h := range *b.Habits {
				item := pinnedwidget.LivePanelHabitItem{
					ID:              h.Id,
					Name:            h.Name,
					Unit:            h.Unit,
					TargetPerDay:    float64(h.TargetPerDay),
					CurrentToday:    float64(h.CurrentToday),
					StreakDays:      h.StreakDays,
					BestStreak:      h.BestStreak,
					LastCheckinDate: derefString(h.LastCheckinDate),
				}
				if h.History != nil {
					item.History = make([]pinnedwidget.LivePanelHabitDay, 0, len(*h.History))
					for _, d := range *h.History {
						item.History = append(item.History, pinnedwidget.LivePanelHabitDay{
							Date:      d.Date,
							Completed: d.Completed,
							Value:     float64(d.Value),
						})
					}
				}
				blk.Habits = append(blk.Habits, item)
			}
		}
		if b.Metrics != nil {
			blk.Metrics = make([]pinnedwidget.LivePanelMetric, 0, len(*b.Metrics))
			for _, m := range *b.Metrics {
				tone := ""
				if m.Tone != nil {
					tone = string(*m.Tone)
				}
				blk.Metrics = append(blk.Metrics, pinnedwidget.LivePanelMetric{
					ID:          m.Id,
					Label:       m.Label,
					Value:       m.Value,
					Delta:       derefString(m.Delta),
					Tone:        tone,
					SourceLabel: derefString(m.SourceLabel),
				})
			}
		}
		if b.Points != nil {
			blk.Points = make([]pinnedwidget.LivePanelChartPoint, 0, len(*b.Points))
			for _, pt := range *b.Points {
				blk.Points = append(blk.Points, pinnedwidget.LivePanelChartPoint{
					Label:    pt.Label,
					Value:    float64(pt.Value),
					Category: derefString(pt.Category),
					Note:     derefString(pt.Note),
				})
			}
		}
		if b.Actions != nil {
			blk.Actions = make([]pinnedwidget.LivePanelAction, 0, len(*b.Actions))
			for _, act := range *b.Actions {
				runStatus := ""
				if act.LastRunStatus != nil {
					runStatus = string(*act.LastRunStatus)
				}
				blk.Actions = append(blk.Actions, pinnedwidget.LivePanelAction{
					ID:            act.Id,
					Label:         act.Label,
					Description:   derefString(act.Description),
					ActionKind:    string(act.ActionKind),
					SafetyLevel:   string(act.SafetyLevel),
					RoutineID:     derefString(act.RoutineId),
					SkillID:       derefString(act.SkillId),
					SkillVersion:  derefString(act.SkillVersion),
					RoomID:        derefString(act.RoomId),
					Prompt:        derefString(act.Prompt),
					LastRunAt:     act.LastRunAt,
					LastRunStatus: runStatus,
				})
			}
		}
		if b.Replies != nil {
			blk.Replies = make([]pinnedwidget.LivePanelBlockReply, 0, len(*b.Replies))
			for _, rep := range *b.Replies {
				srcVal := ""
				if rep.AssistantSource != nil {
					srcVal = string(*rep.AssistantSource)
				}
				blk.Replies = append(blk.Replies, pinnedwidget.LivePanelBlockReply{
					ID:              rep.Id,
					Prompt:          rep.Prompt,
					Mode:            string(rep.Mode),
					Answer:          rep.Answer,
					AssistantSource: srcVal,
					CreatedAt:       rep.CreatedAt,
				})
			}
		}
		out.Blocks = append(out.Blocks, blk)
	}
	return out
}

func toPublicLivePanelSpec(src pinnedwidget.LivePanelSpec) httpapi.LivePanelSpec {
	out := httpapi.LivePanelSpec{
		Version:      src.Version,
		TemplateKind: httpapi.LivePanelTemplateKind(src.TemplateKind),
		Blocks:       make([]httpapi.LivePanelBlock, 0, len(src.Blocks)),
	}
	if src.Subtitle != "" {
		v := src.Subtitle
		out.Subtitle = &v
	}
	if src.SourcePrompt != "" {
		v := src.SourcePrompt
		out.SourcePrompt = &v
	}
	if src.ActiveTab != "" {
		v := src.ActiveTab
		out.ActiveTab = &v
	}
	if src.ActiveFilter != "" {
		v := src.ActiveFilter
		out.ActiveFilter = &v
	}
	for _, b := range src.Blocks {
		blk := httpapi.LivePanelBlock{
			Id:    b.ID,
			Kind:  httpapi.LivePanelBlockKind(b.Kind),
			Title: b.Title,
		}
		if b.TabKey != "" {
			v := b.TabKey
			blk.TabKey = &v
		}
		if len(b.FilterTags) > 0 {
			tags := append([]string(nil), b.FilterTags...)
			blk.FilterTags = &tags
		}
		if b.Kind == pinnedwidget.BlockKindTodoList {
			syncFlag := b.SyncWorkItems
			blk.SyncWorkItems = &syncFlag
			items := make([]httpapi.LivePanelTodoItem, 0, len(b.Items))
			for _, it := range b.Items {
				item := httpapi.LivePanelTodoItem{
					Id:   it.ID,
					Text: it.Text,
					Done: it.Done,
				}
				if it.Priority != "" {
					p := httpapi.LivePanelTodoPriority(it.Priority)
					item.Priority = &p
				}
				if it.DueLabel != "" {
					v := it.DueLabel
					item.DueLabel = &v
				}
				if it.WorkItemID != "" {
					v := it.WorkItemID
					item.WorkItemId = &v
				}
				items = append(items, item)
			}
			blk.Items = &items
		}
		if len(b.Habits) > 0 {
			habits := make([]httpapi.LivePanelHabitItem, 0, len(b.Habits))
			for _, h := range b.Habits {
				item := httpapi.LivePanelHabitItem{
					Id:           h.ID,
					Name:         h.Name,
					Unit:         h.Unit,
					TargetPerDay: float32(h.TargetPerDay),
					CurrentToday: float32(h.CurrentToday),
					StreakDays:   h.StreakDays,
					BestStreak:   h.BestStreak,
				}
				if h.LastCheckinDate != "" {
					v := h.LastCheckinDate
					item.LastCheckinDate = &v
				}
				if len(h.History) > 0 {
					hist := make([]httpapi.LivePanelHabitDay, 0, len(h.History))
					for _, d := range h.History {
						hist = append(hist, httpapi.LivePanelHabitDay{
							Date:      d.Date,
							Completed: d.Completed,
							Value:     float32(d.Value),
						})
					}
					item.History = &hist
				}
				habits = append(habits, item)
			}
			blk.Habits = &habits
		}
		if len(b.Metrics) > 0 {
			metrics := make([]httpapi.LivePanelMetric, 0, len(b.Metrics))
			for _, m := range b.Metrics {
				item := httpapi.LivePanelMetric{
					Id:    m.ID,
					Label: m.Label,
					Value: m.Value,
				}
				if m.Delta != "" {
					v := m.Delta
					item.Delta = &v
				}
				if m.Tone != "" {
					t := httpapi.PinnedWidgetMetricTone(m.Tone)
					item.Tone = &t
				}
				if m.SourceLabel != "" {
					v := m.SourceLabel
					item.SourceLabel = &v
				}
				metrics = append(metrics, item)
			}
			blk.Metrics = &metrics
		}
		if b.ChartType != "" {
			ct := httpapi.LivePanelChartType(b.ChartType)
			blk.ChartType = &ct
		}
		if b.Unit != "" {
			v := b.Unit
			blk.Unit = &v
		}
		if len(b.Points) > 0 {
			pts := make([]httpapi.LivePanelChartPoint, 0, len(b.Points))
			for _, pt := range b.Points {
				item := httpapi.LivePanelChartPoint{
					Label: pt.Label,
					Value: float32(pt.Value),
				}
				if pt.Category != "" {
					v := pt.Category
					item.Category = &v
				}
				if pt.Note != "" {
					v := pt.Note
					item.Note = &v
				}
				pts = append(pts, item)
			}
			blk.Points = &pts
		}
		if len(b.Actions) > 0 {
			acts := make([]httpapi.LivePanelAction, 0, len(b.Actions))
			for _, act := range b.Actions {
				item := httpapi.LivePanelAction{
					Id:          act.ID,
					Label:       act.Label,
					ActionKind:  httpapi.LivePanelActionKind(act.ActionKind),
					SafetyLevel: httpapi.LivePanelActionSafetyLevel(act.SafetyLevel),
					LastRunAt:   act.LastRunAt,
				}
				if act.Description != "" {
					v := act.Description
					item.Description = &v
				}
				if act.RoutineID != "" {
					v := act.RoutineID
					item.RoutineId = &v
				}
				if act.SkillID != "" {
					v := act.SkillID
					item.SkillId = &v
				}
				if act.SkillVersion != "" {
					v := act.SkillVersion
					item.SkillVersion = &v
				}
				if act.RoomID != "" {
					v := act.RoomID
					item.RoomId = &v
				}
				if act.Prompt != "" {
					v := act.Prompt
					item.Prompt = &v
				}
				if act.LastRunStatus != "" {
					rs := httpapi.LivePanelActionRunStatus(act.LastRunStatus)
					item.LastRunStatus = &rs
				}
				acts = append(acts, item)
			}
			blk.Actions = &acts
		}
		if b.Body != "" {
			v := b.Body
			blk.Body = &v
		}
		if b.SourceLabel != "" {
			v := b.SourceLabel
			blk.SourceLabel = &v
		}
		if len(b.Replies) > 0 {
			reps := make([]httpapi.LivePanelBlockReply, 0, len(b.Replies))
			for _, rep := range b.Replies {
				reps = append(reps, toPublicLivePanelBlockReply(rep))
			}
			blk.Replies = &reps
		}
		out.Blocks = append(out.Blocks, blk)
	}
	return out
}

func toPublicLivePanelBlockReply(rep pinnedwidget.LivePanelBlockReply) httpapi.LivePanelBlockReply {
	out := httpapi.LivePanelBlockReply{
		Id:        rep.ID,
		Prompt:    rep.Prompt,
		Mode:      httpapi.LivePanelBlockReplyMode(rep.Mode),
		Answer:    rep.Answer,
		CreatedAt: rep.CreatedAt,
	}
	if rep.AssistantSource != "" {
		s := httpapi.LivePanelBlockReplyAssistantSource(rep.AssistantSource)
		out.AssistantSource = &s
	}
	return out
}

func toPublicLivePanelShare(s pinnedwidget.PanelShare) httpapi.LivePanelShare {
	out := httpapi.LivePanelShare{
		Id:                   s.ID,
		WidgetId:             s.WidgetID,
		Title:                s.Title,
		Description:          s.Description,
		AllowTeamLiveRefresh: s.AllowTeamLiveRefresh,
		CreatedAt:            s.CreatedAt,
		UpdatedAt:            s.UpdatedAt,
	}
	if s.CompanionSlug != "" {
		v := s.CompanionSlug
		out.CompanionSlug = &v
	}
	if s.CompanionPublicURL != "" {
		v := s.CompanionPublicURL
		out.CompanionPublicUrl = &v
	}
	return out
}
