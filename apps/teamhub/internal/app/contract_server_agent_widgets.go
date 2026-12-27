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
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pinnedwidget"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const (
	cliActionCodeWidgetsCreate    = "widgets.create"
	cliActionCodeWidgetsUpdate    = "widgets.update"
	cliActionCodeWidgetsDelete    = "widgets.delete"
	agentWidgetMaxCreateHTMLBytes = 24 * 1024
)

type agentPinnedWidgetsService interface {
	List(context.Context, string, string) (pinnedwidget.ListResult, error)
	Get(context.Context, string, string, string) (pinnedwidget.Widget, error)
	Create(context.Context, string, string, pinnedwidget.CreateInput) (pinnedwidget.Widget, error)
	Update(context.Context, string, string, string, pinnedwidget.UpdateInput) (pinnedwidget.Widget, error)
	Delete(context.Context, string, string, string, *time.Time) error
}

type widgetCreateConfirmParams struct {
	TenantID        string                `json:"tenant_id"`
	SourceRoomID    string                `json:"source_room_id"`
	SourceMessageID string                `json:"source_message_id"`
	Title           string                `json:"title"`
	HTMLFragment    string                `json:"html_fragment"`
	Summary         *pinnedwidget.Summary `json:"summary,omitempty"`
	SizePreset      *string               `json:"size_preset,omitempty"`
	DesktopPinned   *bool                 `json:"desktop_pinned,omitempty"`
}

type widgetUpdateConfirmParams struct {
	TenantID      string                `json:"tenant_id"`
	WidgetID      string                `json:"widget_id"`
	Title         *string               `json:"title,omitempty"`
	SizePreset    *string               `json:"size_preset,omitempty"`
	DesktopPinned *bool                 `json:"desktop_pinned,omitempty"`
	Summary       *pinnedwidget.Summary `json:"summary,omitempty"`
}

type widgetDeleteConfirmParams struct {
	TenantID string `json:"tenant_id"`
	WidgetID string `json:"widget_id"`
}

func (a *App) requirePinnedWidgetsService(c *gin.Context) (agentPinnedWidgetsService, bool) {
	svc := a.pinnedWidgetsService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Pinned widgets service is unavailable")
		return nil, false
	}
	return svc, true
}

type pinnedWidgetsAdapter struct {
	base pinnedWidgetService
}

func (p pinnedWidgetsAdapter) List(ctx context.Context, tenantID, ownerActorID string) (pinnedwidget.ListResult, error) {
	return p.base.List(ctx, tenantID, ownerActorID)
}

func (p pinnedWidgetsAdapter) Get(ctx context.Context, tenantID, ownerActorID, widgetID string) (pinnedwidget.Widget, error) {
	if getter, ok := p.base.(interface {
		Get(context.Context, string, string, string) (pinnedwidget.Widget, error)
	}); ok {
		return getter.Get(ctx, tenantID, ownerActorID, widgetID)
	}
	res, err := p.base.List(ctx, tenantID, ownerActorID)
	if err != nil {
		return pinnedwidget.Widget{}, err
	}
	for _, item := range res.Items {
		if item.ID == widgetID {
			return item, nil
		}
	}
	return pinnedwidget.Widget{}, pinnedwidget.ErrNotFound
}

func (p pinnedWidgetsAdapter) Create(ctx context.Context, tenantID, ownerActorID string, input pinnedwidget.CreateInput) (pinnedwidget.Widget, error) {
	return p.base.Create(ctx, tenantID, ownerActorID, input)
}

func (p pinnedWidgetsAdapter) Update(ctx context.Context, tenantID, ownerActorID, widgetID string, input pinnedwidget.UpdateInput) (pinnedwidget.Widget, error) {
	return p.base.Update(ctx, tenantID, ownerActorID, widgetID, input)
}

func (p pinnedWidgetsAdapter) Delete(ctx context.Context, tenantID, ownerActorID, widgetID string, expected *time.Time) error {
	return p.base.Delete(ctx, tenantID, ownerActorID, widgetID, expected)
}

func (a *App) pinnedWidgetsService() agentPinnedWidgetsService {
	if a.agentPinnedWidgets != nil {
		return a.agentPinnedWidgets
	}
	if a.pinnedWidgets != nil {
		return pinnedWidgetsAdapter{base: a.pinnedWidgets}
	}
	return nil
}

// registerWidgetCliActionHandlers binds Wave 2 Pinned Widgets Tier C confirmation
// executors on the App's CliActionRegistry.
func (a *App) registerWidgetCliActionHandlers() {
	if a == nil || a.cliActions == nil {
		return
	}
	registrations := []struct {
		code    string
		handler CliActionHandler
	}{
		{cliActionCodeWidgetsCreate, cliActionHandlerFunc{execute: a.executeWidgetCreate}},
		{cliActionCodeWidgetsUpdate, cliActionHandlerFunc{checkTOCTOU: a.checkWidgetUpdateTOCTOU, execute: a.executeWidgetUpdate}},
		{cliActionCodeWidgetsDelete, cliActionHandlerFunc{checkTOCTOU: a.checkWidgetDeleteTOCTOU, execute: a.executeWidgetDelete}},
	}
	for _, reg := range registrations {
		if _, exists := a.cliActions.Lookup(reg.code); !exists {
			_ = a.cliActions.Register(reg.code, reg.handler)
		}
	}
}

func scanWidgetContentForSecrets(title, htmlFragment string, summary *pinnedwidget.Summary) bool {
	if strings.TrimSpace(title) != "" && len(agentpackage.ScanContent("widget_title.txt", title)) > 0 {
		return true
	}
	if strings.TrimSpace(htmlFragment) != "" && len(agentpackage.ScanContent("widget_fragment.html", htmlFragment)) > 0 {
		return true
	}
	if summary != nil {
		if raw, err := json.Marshal(summary); err == nil && len(agentpackage.ScanContent("widget_summary.json", string(raw))) > 0 {
			return true
		}
	}
	return false
}

func (a *App) listAgentPinnedWidgets(c *gin.Context) {
	auth, ownerActorID, _, ok := a.authorizeUserArtifactOwnerAction(c, "widgets_list", "Pinned widgets")
	if !ok {
		return
	}
	reqHTML, validBool := parseOptionalQueryBool(c, "include_html")
	if !validBool {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "include_html must be true or false")
		return
	}
	includeHTML := reqHTML != nil && *reqHTML
	if includeHTML {
		unredacted := false
		if _, allowed := a.resolveAgentRedactFlag(c, auth, &unredacted); !allowed {
			return
		}
	}
	svc, ok := a.requirePinnedWidgetsService(c)
	if !ok {
		return
	}
	result, err := svc.List(c.Request.Context(), auth.TenantID, ownerActorID)
	if a.writeAgentPinnedWidgetError(c, "list agent pinned widgets", err) {
		return
	}
	restrictedRoomScope := auth.AgentType != "anotherme" || auth.ParticipantTaskID != ""
	var roomMembershipCache map[string]bool
	if restrictedRoomScope {
		roomMembershipCache = make(map[string]bool, len(result.Items))
	}
	items := make([]teamhubagentapi.AgentPinnedWidget, 0, len(result.Items))
	desktopPinnedCount := 0
	for _, w := range result.Items {
		if restrictedRoomScope {
			allowed, err := a.canAgentReadPinnedWidget(c.Request.Context(), svc, auth, w, roomMembershipCache)
			if err != nil {
				a.writeAgentPinnedWidgetError(c, "verify agent pinned widget room membership", err)
				return
			}
			if !allowed {
				continue
			}
		}
		if w.DesktopPinned {
			desktopPinnedCount++
		}
		items = append(items, projectAgentPinnedWidget(w, includeHTML))
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, teamhubagentapi.AgentWidgetListResponse{
		Items:              items,
		MaxWidgets:         result.MaxWidgets,
		MaxDesktopPinned:   result.MaxDesktopPinned,
		DesktopPinnedCount: desktopPinnedCount,
	})
}

func (a *App) canAgentReadPinnedWidget(
	ctx context.Context,
	svc agentPinnedWidgetsService,
	auth agentauth.Authorization,
	w pinnedwidget.Widget,
	cache map[string]bool,
) (bool, error) {
	var checkMember func(context.Context, string, string, string) (bool, error)
	if checker, ok := svc.(agentActiveRoomMembershipChecker); ok {
		checkMember = checker.IsAgentActiveRoomMember
	} else if a.agentRoomLifecycle != nil {
		checkMember = a.agentRoomLifecycle.IsAgentActiveRoomMember
	} else if a.collaboration != nil {
		checkMember = a.collaboration.IsAgentActiveRoomMember
	}
	if checkMember == nil {
		return false, nil
	}
	srcRoomID := strings.TrimSpace(w.SourceRoomID)
	if srcRoomID == "" {
		return false, nil
	}
	requiredRooms := make([]string, 0, 1)
	requiredRooms = append(requiredRooms, srcRoomID)
	if w.Summary.Briefing != nil {
		for _, rid := range w.Summary.Briefing.RoomIDs {
			trimmed := strings.TrimSpace(rid)
			if trimmed == "" {
				return false, nil
			}
			requiredRooms = append(requiredRooms, trimmed)
		}
	}
	ctxRoomID := strings.TrimSpace(auth.RoomID)
	for _, rid := range requiredRooms {
		if auth.ParticipantTaskID != "" && (ctxRoomID == "" || rid != ctxRoomID) {
			return false, nil
		}
		isMember, cached := cache[rid]
		if !cached {
			var err error
			isMember, err = checkMember(ctx, auth.TenantID, auth.AgentActorID, rid)
			if err != nil {
				return false, err
			}
			cache[rid] = isMember
		}
		if !isMember {
			return false, nil
		}
	}
	return true, nil
}

func (a *App) createAgentPinnedWidget(c *gin.Context) {
	auth, _, _, ok := a.authorizeUserArtifactOwnerAction(c, "widgets_create", "Pinned widget create")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentWidgetCreateRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	srcRoom := strings.TrimSpace(req.SourceRoomId)
	srcMsg := strings.TrimSpace(req.SourceMessageId)
	title := strings.TrimSpace(req.Title)
	if srcRoom == "" || srcMsg == "" || title == "" || strings.TrimSpace(req.HtmlFragment) == "" {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "source_room_id, source_message_id, title, and html_fragment are required")
		return
	}
	if len(req.HtmlFragment) > agentWidgetMaxCreateHTMLBytes {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "html_fragment exceeds the 24 KiB Agent confirmation payload limit")
		return
	}
	if hasControlOrInvalidUTF8(derefString(req.Rationale), true) || hasControlOrInvalidUTF8(derefString(req.OperationId), false) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Pinned widget request contains invalid characters")
		return
	}
	summary := fromAgentWidgetSummary(req.SummaryJson)
	if scanWidgetContentForSecrets(title, req.HtmlFragment, summary) {
		a.writeAgentAPIError(c, http.StatusUnprocessableEntity, teamhubagentapi.AgentApiErrorCodeInvalidInput, "Pinned widget content was blocked by secret scanning")
		return
	}
	var sizePreset *string
	if req.SizePreset != nil {
		val := string(*req.SizePreset)
		sizePreset = &val
	}
	if err := pinnedwidget.ValidateCreateInput(pinnedwidget.CreateInput{
		SourceRoomID:    srcRoom,
		SourceMessageID: srcMsg,
		Title:           title,
		HTMLFragment:    req.HtmlFragment,
		Summary:         summary,
		SizePreset:      sizePreset,
		DesktopPinned:   req.DesktopPinned,
	}); a.writeAgentPinnedWidgetError(c, "validate create agent pinned widget", err) {
		return
	}
	if _, ok := a.requirePinnedWidgetsService(c); !ok {
		return
	}
	paramsBytes, err := json.Marshal(widgetCreateConfirmParams{
		TenantID:        auth.TenantID,
		SourceRoomID:    srcRoom,
		SourceMessageID: srcMsg,
		Title:           title,
		HTMLFragment:    req.HtmlFragment,
		Summary:         summary,
		SizePreset:      sizePreset,
		DesktopPinned:   req.DesktopPinned,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare pinned widget confirmation")
		return
	}
	desktopAfter := "false"
	if req.DesktopPinned != nil && *req.DesktopPinned {
		desktopAfter = "true"
	}
	presetAfter := pinnedwidget.SizePresetCompact
	if sizePreset != nil {
		presetAfter = *sizePreset
	}
	summaryLine := fmt.Sprintf("Create pinned live card %q (desktop_pinned=%s)", truncateRunesStr(StripHostPaths(title), 80), desktopAfter)
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode: cliActionCodeWidgetsCreate,
		Domain:     "widgets",
		RiskLevel:  "high",
		Params:     paramsBytes,
		FrozenDiff: []typedcard.CliActionDiffItem{
			{Field: "title", Before: "", After: truncateRunesStr(StripHostPaths(title), 120)},
			{Field: "size_preset", Before: "", After: presetAfter},
			{Field: "desktop_pinned", Before: "false", After: desktopAfter},
			{Field: "html_bytes", Before: "0", After: strconv.Itoa(len(req.HtmlFragment))},
		},
		AgentRationale: derefString(req.Rationale),
		TargetSummary:  summaryLine,
		ActionSummary:  summaryLine,
		CommandPreview: fmt.Sprintf("teamhub widgets create --room-id %s --message-id %s --title %q", srcRoom, srcMsg, truncateRunesStr(StripHostPaths(title), 60)),
		OperationID:    resolveSidebarOperationID(c, req.OperationId),
	})
}

func (a *App) updateAgentPinnedWidget(c *gin.Context) {
	auth, ownerActorID, _, ok := a.authorizeUserArtifactOwnerAction(c, "widgets_update", "Pinned widget update")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentWidgetUpdateRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	widgetID := strings.TrimSpace(req.WidgetId)
	if !isValidAgentIdentifier(widgetID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "widget_id is required")
		return
	}
	if req.Title == nil && req.SizePreset == nil && req.DesktopPinned == nil && req.SummaryJson == nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Provide at least one field to update (title, size_preset, desktop_pinned, or summary_json)")
		return
	}
	if hasControlOrInvalidUTF8(derefString(req.Rationale), true) || hasControlOrInvalidUTF8(derefString(req.OperationId), false) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Pinned widget update contains invalid characters")
		return
	}
	summary := fromAgentWidgetSummary(req.SummaryJson)
	if scanWidgetContentForSecrets(derefString(req.Title), "", summary) {
		a.writeAgentAPIError(c, http.StatusUnprocessableEntity, teamhubagentapi.AgentApiErrorCodeInvalidInput, "Pinned widget update was blocked by secret scanning")
		return
	}
	var sizePreset *string
	if req.SizePreset != nil {
		val := string(*req.SizePreset)
		sizePreset = &val
	}
	if err := pinnedwidget.ValidateUpdateInput(pinnedwidget.UpdateInput{
		Title:         req.Title,
		SizePreset:    sizePreset,
		DesktopPinned: req.DesktopPinned,
		Summary:       summary,
	}); a.writeAgentPinnedWidgetError(c, "validate update agent pinned widget", err) {
		return
	}
	svc, ok := a.requirePinnedWidgetsService(c)
	if !ok {
		return
	}
	existing, err := svc.Get(c.Request.Context(), auth.TenantID, ownerActorID, widgetID)
	if a.writeAgentPinnedWidgetError(c, "preflight update agent pinned widget", err) {
		return
	}
	paramsBytes, err := json.Marshal(widgetUpdateConfirmParams{
		TenantID:      auth.TenantID,
		WidgetID:      existing.ID,
		Title:         req.Title,
		SizePreset:    sizePreset,
		DesktopPinned: req.DesktopPinned,
		Summary:       summary,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare pinned widget update confirmation")
		return
	}
	nextTitle := existing.Title
	if req.Title != nil {
		nextTitle = strings.TrimSpace(*req.Title)
	}
	nextPreset := existing.SizePreset
	if sizePreset != nil {
		nextPreset = *sizePreset
	}
	nextDesktop := existing.DesktopPinned
	if req.DesktopPinned != nil {
		nextDesktop = *req.DesktopPinned
	}
	summaryLine := fmt.Sprintf("Update pinned live card %q (%s)", truncateRunesStr(StripHostPaths(existing.Title), 60), existing.ID)
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:           cliActionCodeWidgetsUpdate,
		Domain:               "widgets",
		RiskLevel:            "high",
		ExpectedStateVersion: widgetStateVersion(existing),
		Params:               paramsBytes,
		FrozenDiff: []typedcard.CliActionDiffItem{
			{Field: "widget_id", Before: existing.ID, After: existing.ID},
			{Field: "title", Before: truncateRunesStr(StripHostPaths(existing.Title), 120), After: truncateRunesStr(StripHostPaths(nextTitle), 120)},
			{Field: "size_preset", Before: existing.SizePreset, After: nextPreset},
			{Field: "desktop_pinned", Before: strconv.FormatBool(existing.DesktopPinned), After: strconv.FormatBool(nextDesktop)},
		},
		AgentRationale: derefString(req.Rationale),
		TargetSummary:  summaryLine,
		ActionSummary:  summaryLine,
		CommandPreview: fmt.Sprintf("teamhub widgets update %s", existing.ID),
		OperationID:    resolveSidebarOperationID(c, req.OperationId),
	})
}

func (a *App) deleteAgentPinnedWidget(c *gin.Context) {
	auth, ownerActorID, _, ok := a.authorizeUserArtifactOwnerAction(c, "widgets_delete", "Pinned widget delete")
	if !ok {
		return
	}
	var req teamhubagentapi.AgentWidgetDeleteRequest
	if !a.decodeAgentRequest(c, &req) {
		return
	}
	widgetID := strings.TrimSpace(req.WidgetId)
	if !isValidAgentIdentifier(widgetID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Explicit widget_id is required to delete a pinned widget")
		return
	}
	expectedVersion, ok := a.parseOptionalExpectedStateVersion(c, req.ExpectedStateVersion)
	if !ok {
		return
	}
	if hasControlOrInvalidUTF8(derefString(req.Rationale), true) || hasControlOrInvalidUTF8(derefString(req.OperationId), false) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Pinned widget deletion request contains invalid characters")
		return
	}
	svc, ok := a.requirePinnedWidgetsService(c)
	if !ok {
		return
	}
	existing, err := svc.Get(c.Request.Context(), auth.TenantID, ownerActorID, widgetID)
	if a.writeAgentPinnedWidgetError(c, "preflight delete agent pinned widget", err) {
		return
	}
	currentVersion := widgetStateVersion(existing)
	if !a.verifyAgentExpectedStateVersion(c, expectedVersion, currentVersion, "Pinned widget") {
		return
	}
	summaryLine := fmt.Sprintf("Delete pinned live card %q (%s)", truncateRunesStr(StripHostPaths(existing.Title), 80), existing.ID)
	if derefBool(req.DryRun) {
		stateBefore := "pinned"
		if existing.DesktopPinned {
			stateBefore = "desktop_pinned"
		}
		a.writeAgentDryRunPlan(c, auth, agentDryRunPlanSpec{
			Action:               "widgets_delete",
			RequiresConfirmation: true,
			AffectedCount:        1,
			ExpectedStateVersion: currentVersion,
			RiskFlags: []teamhubagentapi.AgentDryRunRiskFlag{
				teamhubagentapi.AgentDryRunRiskFlagDestructive,
				teamhubagentapi.AgentDryRunRiskFlagIrreversible,
				teamhubagentapi.AgentDryRunRiskFlagConfirmationRequired,
			},
			ResourceType: "pinned_widget",
			TargetID:     existing.ID,
			TargetName:   existing.Title,
			StateBefore:  stateBefore,
			StateAfter:   "deleted",
			Summary:      summaryLine,
			Changes: []teamhubagentapi.AgentDryRunDiffChange{
				dryRunDiffChange("widget_id", existing.ID, "deleted"),
				dryRunDiffChange("title", truncateRunesStr(SanitizeAgentSensitiveText(existing.Title), 120), ""),
				dryRunDiffChange("desktop_pinned", strconv.FormatBool(existing.DesktopPinned), "false"),
			},
		})
		return
	}
	paramsBytes, err := json.Marshal(widgetDeleteConfirmParams{
		TenantID: auth.TenantID,
		WidgetID: existing.ID,
	})
	if err != nil {
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Could not prepare pinned widget deletion confirmation")
		return
	}
	a.createAndWriteCliConfirmation(c, auth, CliConfirmationSpec{
		ActionCode:           cliActionCodeWidgetsDelete,
		Domain:               "widgets",
		RiskLevel:            "high",
		ExpectedStateVersion: currentVersion,
		Params:               paramsBytes,
		FrozenDiff: []typedcard.CliActionDiffItem{
			{Field: "widget_id", Before: existing.ID, After: "deleted"},
			{Field: "title", Before: truncateRunesStr(StripHostPaths(existing.Title), 120), After: ""},
			{Field: "desktop_pinned", Before: strconv.FormatBool(existing.DesktopPinned), After: "false"},
		},
		AgentRationale: derefString(req.Rationale),
		TargetSummary:  summaryLine,
		ActionSummary:  summaryLine,
		CommandPreview: fmt.Sprintf("teamhub widgets delete %s", existing.ID),
		RiskFlags:      []string{typedcard.CliActionRiskFlagIrreversible},
		OperationID:    resolveSidebarOperationID(c, req.OperationId),
	})
}

func (a *App) executeWidgetCreate(
	ctx context.Context,
	decision typedcard.ClaimedDecision,
	req typedcard.CliActionConfirmationRequest,
) (typedcard.DecisionResult, error) {
	var params widgetCreateConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil || strings.TrimSpace(params.TenantID) == "" {
		return cliActionFailed("invalid widget create parameters")
	}
	if !widgetTenantMatches(decision, params.TenantID) {
		return cliActionFailed("pinned widget tenant mismatch")
	}
	if scanWidgetContentForSecrets(params.Title, params.HTMLFragment, params.Summary) {
		return cliActionFailed("pinned widget content blocked by secret scanner")
	}
	svc := a.pinnedWidgetsService()
	if svc == nil {
		return cliActionFailed("pinned widgets service is unavailable")
	}
	created, err := svc.Create(ctx, params.TenantID, req.SponsorActorID, pinnedwidget.CreateInput{
		SourceRoomID:    params.SourceRoomID,
		SourceMessageID: params.SourceMessageID,
		Title:           params.Title,
		HTMLFragment:    params.HTMLFragment,
		Summary:         params.Summary,
		SizePreset:      params.SizePreset,
		DesktopPinned:   params.DesktopPinned,
	})
	if err != nil {
		return cliActionFailed("pinned widget creation failed: " + err.Error())
	}
	return typedcard.DecisionResult{
		Status: "succeeded",
		Data: map[string]any{
			"widget_id":      created.ID,
			"tenant_id":      created.TenantID,
			"desktop_pinned": created.DesktopPinned,
		},
	}, nil
}

func (a *App) checkWidgetStateTOCTOU(ctx context.Context, sponsorActorID, tenantID, widgetID, expectedVersion string) (pinnedwidget.Widget, error) {
	svc := a.pinnedWidgetsService()
	if svc == nil {
		return pinnedwidget.Widget{}, errors.New("pinned widgets service is unavailable")
	}
	existing, err := svc.Get(ctx, tenantID, sponsorActorID, widgetID)
	if errors.Is(err, pinnedwidget.ErrNotFound) {
		return pinnedwidget.Widget{}, fmt.Errorf("%w: pinned widget no longer exists", ErrCliActionStateConflict)
	}
	if err != nil {
		return pinnedwidget.Widget{}, err
	}
	if expectedVersion != "" && widgetStateVersion(existing) != expectedVersion {
		return pinnedwidget.Widget{}, fmt.Errorf("%w: pinned widget changed before approval", ErrCliActionStateConflict)
	}
	return existing, nil
}

func (a *App) checkWidgetUpdateTOCTOU(ctx context.Context, req typedcard.CliActionConfirmationRequest) error {
	var params widgetUpdateConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil || strings.TrimSpace(params.WidgetID) == "" || strings.TrimSpace(params.TenantID) == "" {
		return fmt.Errorf("%w: invalid widget update parameters", ErrCliActionStateConflict)
	}
	_, err := a.checkWidgetStateTOCTOU(ctx, req.SponsorActorID, params.TenantID, params.WidgetID, req.ExpectedStateVersion)
	return err
}

func (a *App) executeWidgetUpdate(
	ctx context.Context,
	decision typedcard.ClaimedDecision,
	req typedcard.CliActionConfirmationRequest,
) (typedcard.DecisionResult, error) {
	var params widgetUpdateConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil || strings.TrimSpace(params.WidgetID) == "" || strings.TrimSpace(params.TenantID) == "" {
		return cliActionFailed("invalid widget update parameters")
	}
	if !widgetTenantMatches(decision, params.TenantID) {
		return cliActionFailed("pinned widget tenant mismatch")
	}
	if scanWidgetContentForSecrets(derefString(params.Title), "", params.Summary) {
		return cliActionFailed("pinned widget update blocked by secret scanner")
	}
	existing, err := a.checkWidgetStateTOCTOU(ctx, req.SponsorActorID, params.TenantID, params.WidgetID, req.ExpectedStateVersion)
	if err != nil {
		return cliActionFailed(err.Error())
	}
	svc := a.pinnedWidgetsService()
	expectedAt := existing.UpdatedAt
	updated, err := svc.Update(ctx, params.TenantID, req.SponsorActorID, params.WidgetID, pinnedwidget.UpdateInput{
		ExpectedUpdatedAt: &expectedAt,
		Title:             params.Title,
		SizePreset:        params.SizePreset,
		DesktopPinned:     params.DesktopPinned,
		Summary:           params.Summary,
	})
	if err != nil {
		return cliActionFailed("pinned widget update failed: " + err.Error())
	}
	return typedcard.DecisionResult{
		Status: "succeeded",
		Data: map[string]any{
			"widget_id":      updated.ID,
			"tenant_id":      updated.TenantID,
			"desktop_pinned": updated.DesktopPinned,
		},
	}, nil
}

func (a *App) checkWidgetDeleteTOCTOU(ctx context.Context, req typedcard.CliActionConfirmationRequest) error {
	var params widgetDeleteConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil || strings.TrimSpace(params.WidgetID) == "" || strings.TrimSpace(params.TenantID) == "" {
		return fmt.Errorf("%w: invalid widget deletion parameters", ErrCliActionStateConflict)
	}
	_, err := a.checkWidgetStateTOCTOU(ctx, req.SponsorActorID, params.TenantID, params.WidgetID, req.ExpectedStateVersion)
	return err
}

func (a *App) executeWidgetDelete(
	ctx context.Context,
	decision typedcard.ClaimedDecision,
	req typedcard.CliActionConfirmationRequest,
) (typedcard.DecisionResult, error) {
	var params widgetDeleteConfirmParams
	if err := json.Unmarshal(req.Params, &params); err != nil || strings.TrimSpace(params.WidgetID) == "" || strings.TrimSpace(params.TenantID) == "" {
		return cliActionFailed("invalid widget deletion parameters")
	}
	if !widgetTenantMatches(decision, params.TenantID) {
		return cliActionFailed("pinned widget tenant mismatch")
	}
	existing, err := a.checkWidgetStateTOCTOU(ctx, req.SponsorActorID, params.TenantID, params.WidgetID, req.ExpectedStateVersion)
	if err != nil {
		return cliActionFailed(err.Error())
	}
	expectedAt := existing.UpdatedAt
	if err := a.pinnedWidgetsService().Delete(ctx, params.TenantID, req.SponsorActorID, params.WidgetID, &expectedAt); err != nil {
		return cliActionFailed("pinned widget deletion failed: " + err.Error())
	}
	return typedcard.DecisionResult{
		Status: "succeeded",
		Data: map[string]any{
			"widget_id": params.WidgetID,
			"tenant_id": params.TenantID,
			"deleted":   true,
		},
	}, nil
}

func widgetTenantMatches(decision typedcard.ClaimedDecision, expectedTenantID string) bool {
	decTenant := strings.TrimSpace(decision.TenantID)
	return decTenant == "" || decTenant == expectedTenantID
}

func widgetStateVersion(w pinnedwidget.Widget) string {
	payload := strings.Join([]string{
		w.ID,
		w.TenantID,
		w.OwnerActorID,
		w.Title,
		w.SizePreset,
		strconv.FormatBool(w.DesktopPinned),
		w.UpdatedAt.UTC().Format(time.RFC3339Nano),
	}, "|")
	sum := sha256.Sum256([]byte(payload))
	return "pwidv1:" + hex.EncodeToString(sum[:16])
}

func (a *App) writeAgentPinnedWidgetError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, pinnedwidget.ErrInvalidInput):
		a.writeAgentAPIError(
			c,
			http.StatusBadRequest,
			teamhubagentapi.AgentApiErrorCodeInvalidRequest,
			err.Error(),
		)
	case errors.Is(err, pinnedwidget.ErrPayloadTooLarge):
		a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, teamhubagentapi.AgentApiErrorCodePayloadTooLarge, "Pinned widget html_fragment exceeds maximum allowed size")
	case errors.Is(err, pinnedwidget.ErrSensitiveSummary):
		a.writeAgentAPIError(c, http.StatusUnprocessableEntity, teamhubagentapi.AgentApiErrorCodeInvalidInput, "Pinned widget summary must not contain credentials or sensitive secrets")
	case errors.Is(err, pinnedwidget.ErrNotFound), errors.Is(err, pinnedwidget.ErrSourceNotFound):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Pinned widget or source message was not found")
	case errors.Is(err, pinnedwidget.ErrConflict), errors.Is(err, pinnedwidget.ErrWidgetLimitReached), errors.Is(err, pinnedwidget.ErrDesktopPinLimitReached):
		a.writeAgentAPIError(
			c,
			http.StatusConflict,
			teamhubagentapi.AgentApiErrorCodeVersionConflict,
			err.Error(),
		)
	default:
		if a.logger != nil {
			a.logger.Error(action, "request_id", c.GetString("request_id"), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Pinned widget operation could not complete")
	}
	return true
}

func fromAgentWidgetSummary(src *teamhubagentapi.AgentWidgetSummary) *pinnedwidget.Summary {
	if src == nil {
		return nil
	}
	out := &pinnedwidget.Summary{}
	if src.Headline != nil {
		out.Headline = *src.Headline
	}
	if src.UpdatedLabel != nil {
		out.UpdatedLabel = *src.UpdatedLabel
	}
	if src.Briefing != nil {
		out.Briefing = &pinnedwidget.Briefing{
			Days:    src.Briefing.Days,
			Seconds: src.Briefing.Seconds,
			RoomIDs: append([]string(nil), src.Briefing.RoomIds...),
		}
	}
	if src.Metrics != nil && len(*src.Metrics) > 0 {
		out.Metrics = make([]pinnedwidget.SummaryMetric, 0, len(*src.Metrics))
		for _, m := range *src.Metrics {
			tone := ""
			if m.Tone != nil {
				tone = string(*m.Tone)
			}
			out.Metrics = append(out.Metrics, pinnedwidget.SummaryMetric{
				Label: m.Label,
				Value: m.Value,
				Tone:  tone,
			})
		}
	}
	return out
}

func projectAgentPinnedWidget(w pinnedwidget.Widget, includeHTML bool) teamhubagentapi.AgentPinnedWidget {
	summary := teamhubagentapi.AgentWidgetSummary{}
	if w.Summary.Headline != "" {
		val := SanitizeAgentSensitiveText(w.Summary.Headline)
		summary.Headline = &val
	}
	if w.Summary.UpdatedLabel != "" {
		val := SanitizeAgentSensitiveText(w.Summary.UpdatedLabel)
		summary.UpdatedLabel = &val
	}
	if w.Summary.Briefing != nil {
		summary.Briefing = &teamhubagentapi.AgentWidgetBriefingConfig{
			Days:    w.Summary.Briefing.Days,
			Seconds: w.Summary.Briefing.Seconds,
			RoomIds: append([]string(nil), w.Summary.Briefing.RoomIDs...),
		}
	}
	if len(w.Summary.Metrics) > 0 {
		metrics := make([]teamhubagentapi.AgentWidgetSummaryMetric, 0, len(w.Summary.Metrics))
		for _, m := range w.Summary.Metrics {
			item := teamhubagentapi.AgentWidgetSummaryMetric{
				Label: SanitizeAgentSensitiveText(m.Label),
				Value: SanitizeAgentSensitiveText(m.Value),
			}
			if m.Tone != "" {
				tone := teamhubagentapi.AgentWidgetMetricTone(m.Tone)
				item.Tone = &tone
			}
			metrics = append(metrics, item)
		}
		summary.Metrics = &metrics
	}
	out := teamhubagentapi.AgentPinnedWidget{
		Id:              w.ID,
		TenantId:        w.TenantID,
		OwnerActorId:    w.OwnerActorID,
		SourceRoomId:    w.SourceRoomID,
		SourceMessageId: w.SourceMessageID,
		Title:           SanitizeAgentSensitiveText(w.Title),
		HtmlBytes:       len(w.HTMLFragment),
		SummaryJson:     summary,
		SizePreset:      teamhubagentapi.AgentWidgetSizePreset(w.SizePreset),
		DesktopPinned:   w.DesktopPinned,
		CreatedAt:       w.CreatedAt,
		UpdatedAt:       w.UpdatedAt,
	}
	if includeHTML {
		sanitizedHTML := SanitizeAgentSensitiveText(w.HTMLFragment)
		if len(agentpackage.ScanContent("widget_fragment.html", sanitizedHTML)) > 0 {
			sanitizedHTML = webhook.RedactedPreviewValue
		}
		out.HtmlFragment = &sanitizedHTML
	}
	return out
}

func isValidAgentIdentifier(value string) bool {
	if value == "" || len(value) > 128 || !utf8.ValidString(value) {
		return false
	}
	for _, r := range value {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return false
		}
	}
	return true
}

func hasControlOrInvalidUTF8(value string, allowMultiline bool) bool {
	if !utf8.ValidString(value) {
		return true
	}
	for _, r := range value {
		if r == '\x00' {
			return true
		}
		if unicode.IsControl(r) {
			if allowMultiline && (r == '\n' || r == '\r' || r == '\t') {
				continue
			}
			return true
		}
	}
	return false
}
