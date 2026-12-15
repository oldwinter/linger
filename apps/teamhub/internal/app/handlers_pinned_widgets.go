package app

import (
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pinnedwidget"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// Allows JSON escaping overhead around the 128 KiB html_fragment, 64 KiB
// panel_spec, and 8 KiB summary_json payloads without letting callers buffer
// unbounded bodies.
const maxPinnedWidgetRequestBytes = 384 * 1024

func (a *App) listPinnedWidgets(c *gin.Context) {
	tenantID, ownerID, ok := a.pinnedWidgetOwner(c)
	if !ok {
		return
	}
	result, err := a.pinnedWidgets.List(c.Request.Context(), tenantID, ownerID)
	if a.writePinnedWidgetError(c, "list pinned widgets", err) {
		return
	}
	items := make([]httpapi.PinnedWidget, 0, len(result.Items))
	for _, w := range result.Items {
		items = append(items, toPublicPinnedWidget(w))
	}
	setPinnedWidgetSecurityHeaders(c)
	c.JSON(http.StatusOK, httpapi.PinnedWidgetListResponse{
		Items:              items,
		MaxWidgets:         result.MaxWidgets,
		MaxDesktopPinned:   result.MaxDesktopPinned,
		DesktopPinnedCount: result.DesktopPinnedCount,
	})
}

func (a *App) createPinnedWidget(c *gin.Context) {
	tenantID, ownerID, ok := a.pinnedWidgetOwner(c)
	if !ok {
		return
	}
	var req httpapi.CreatePinnedWidgetRequest
	body := http.MaxBytesReader(c.Writer, c.Request.Body, maxPinnedWidgetRequestBytes)
	if err := decodeStrictJSON(body, &req, "request body must contain one JSON object"); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Pinned widget payload exceeds maximum allowed size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Pinned widget request body is invalid")
		return
	}
	var sizePreset *string
	if req.SizePreset != nil {
		v := string(*req.SizePreset)
		sizePreset = &v
	}
	var panelKind *string
	if req.PanelKind != nil {
		v := string(*req.PanelKind)
		panelKind = &v
	}
	var templateKind *string
	if req.TemplateKind != nil {
		v := string(*req.TemplateKind)
		templateKind = &v
	}
	created, err := a.pinnedWidgets.Create(c.Request.Context(), tenantID, ownerID, pinnedwidget.CreateInput{
		SourceRoomID:    derefString(req.SourceRoomId),
		SourceMessageID: derefString(req.SourceMessageId),
		Title:           req.Title,
		HTMLFragment:    derefString(req.HtmlFragment),
		Summary:         fromPublicPinnedWidgetSummary(req.SummaryJson),
		SizePreset:      sizePreset,
		DesktopPinned:   req.DesktopPinned,
		PanelKind:       panelKind,
		TemplateKind:    templateKind,
		DockHome:        req.DockHome,
		DockSidebar:     req.DockSidebar,
		PanelSpec:       fromPublicLivePanelSpec(req.PanelSpec),
		BoundRoutineID:  req.BoundRoutineId,
	})
	if a.writePinnedWidgetError(c, "create pinned widget", err) {
		return
	}
	setPinnedWidgetSecurityHeaders(c)
	c.JSON(http.StatusCreated, toPublicPinnedWidget(created))
}

func (a *App) updatePinnedWidget(c *gin.Context) {
	tenantID, ownerID, ok := a.pinnedWidgetOwner(c)
	if !ok {
		return
	}
	var req httpapi.UpdatePinnedWidgetRequest
	body := http.MaxBytesReader(c.Writer, c.Request.Body, 192*1024)
	if err := decodeStrictJSON(body, &req, "request body must contain one JSON object"); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Pinned widget update exceeds maximum allowed size")
			return
		}
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Pinned widget update request body is invalid")
		return
	}
	var sizePreset *string
	if req.SizePreset != nil {
		v := string(*req.SizePreset)
		sizePreset = &v
	}
	updated, err := a.pinnedWidgets.Update(c.Request.Context(), tenantID, ownerID, c.Param("widgetId"), pinnedwidget.UpdateInput{
		ExpectedUpdatedAt: req.ExpectedUpdatedAt,
		Title:             req.Title,
		SizePreset:        sizePreset,
		DesktopPinned:     req.DesktopPinned,
		Summary:           fromPublicPinnedWidgetSummary(req.SummaryJson),
		DockHome:          req.DockHome,
		DockSidebar:       req.DockSidebar,
		PanelSpec:         fromPublicLivePanelSpec(req.PanelSpec),
		BoundRoutineID:    req.BoundRoutineId,
		ClearBoundRoutine: req.ClearBoundRoutine != nil && *req.ClearBoundRoutine,
	})
	if a.writePinnedWidgetError(c, "update pinned widget", err) {
		return
	}
	setPinnedWidgetSecurityHeaders(c)
	c.JSON(http.StatusOK, toPublicPinnedWidget(updated))
}

func (a *App) deletePinnedWidget(c *gin.Context) {
	tenantID, ownerID, ok := a.pinnedWidgetOwner(c)
	if !ok {
		return
	}
	params := contractParams[httpapi.DeletePinnedWidgetParams](c)
	// The binder accepts date-only values and uses the first repeated value.
	// A malformed query must never become an unconditional legacy deletion.
	query, err := url.ParseQuery(c.Request.URL.RawQuery)
	values := query["expected_updated_at"]
	if err != nil || len(values) > 1 || (len(values) == 1 && (params.ExpectedUpdatedAt == nil || !strings.Contains(values[0], "T"))) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid card version")
		return
	}
	err = a.pinnedWidgets.Delete(c.Request.Context(), tenantID, ownerID, c.Param("widgetId"), params.ExpectedUpdatedAt)
	if a.writePinnedWidgetError(c, "delete pinned widget", err) {
		return
	}
	setPinnedWidgetSecurityHeaders(c)
	c.Status(http.StatusNoContent)
}

func (a *App) pinnedWidgetOwner(c *gin.Context) (string, string, bool) {
	principal := currentPrincipal(c)
	if !principal.inSpace(c.Param("tenantId")) {
		a.writeError(c, http.StatusNotFound, "TENANT_NOT_FOUND", "Tenant membership was not found")
		return "", "", false
	}
	if a.pinnedWidgets == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Pinned widgets service is unavailable")
		return "", "", false
	}
	return principal.Session.HumanTenantID, principal.Session.HumanActorID, true
}

func (a *App) writePinnedWidgetError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, pinnedwidget.ErrConflict):
		a.writeError(c, http.StatusConflict, "PINNED_WIDGET_CONFLICT", "Card or outline changed. Reload before trying again.")
	case errors.Is(err, pinnedwidget.ErrInvalidInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, pinnedwidget.ErrPayloadTooLarge):
		a.writeError(c, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Payload exceeds the maximum allowed size")
	case errors.Is(err, pinnedwidget.ErrSensitiveSummary):
		a.writeError(c, http.StatusUnprocessableEntity, "SENSITIVE_SUMMARY_BLOCKED", "Pinned widget content must not contain credentials or sensitive secrets")
	case errors.Is(err, pinnedwidget.ErrSourceNotFound):
		a.writeError(c, http.StatusNotFound, "SOURCE_MESSAGE_NOT_FOUND", "Source room or message was not found")
	case errors.Is(err, pinnedwidget.ErrRoutineNotFound):
		a.writeError(c, http.StatusNotFound, "ROUTINE_NOT_FOUND", "Bound Automation was not found or is not accessible")
	case errors.Is(err, pinnedwidget.ErrBlockNotFound):
		a.writeError(c, http.StatusNotFound, "LIVE_PANEL_BLOCK_NOT_FOUND", "Target Live Panel block was not found")
	case errors.Is(err, pinnedwidget.ErrActionNotFound):
		a.writeError(c, http.StatusNotFound, "LIVE_PANEL_ACTION_NOT_FOUND", "Target Live Panel action was not found")
	case errors.Is(err, pinnedwidget.ErrShareNotFound):
		a.writeError(c, http.StatusNotFound, "LIVE_PANEL_SHARE_NOT_FOUND", "Live Panel share was not found or has been revoked")
	case errors.Is(err, pinnedwidget.ErrShareLimitReached):
		a.writeError(c, http.StatusConflict, "LIVE_PANEL_SHARE_LIMIT_REACHED", "You can keep at most 20 active shares per Live Panel; revoke one before creating another")
	case errors.Is(err, pinnedwidget.ErrLiveRefreshForbidden):
		a.writeError(c, http.StatusForbidden, "LIVE_REFRESH_FORBIDDEN", "Live refresh is available only to authorized members of this workspace")
	case errors.Is(err, pinnedwidget.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "PINNED_WIDGET_NOT_FOUND", "Pinned widget was not found")
	case errors.Is(err, pinnedwidget.ErrWidgetLimitReached):
		a.writeError(c, http.StatusConflict, "PINNED_WIDGET_LIMIT_REACHED", "You can keep at most 20 pinned live cards; remove one before pinning another")
	case errors.Is(err, pinnedwidget.ErrDesktopPinLimitReached):
		a.writeError(c, http.StatusConflict, "DESKTOP_PIN_LIMIT_REACHED", "You can pin at most 3 floating live cards on Desktop; unpin one first")
	default:
		a.internalError(c, action, err)
	}
	return true
}

func setPinnedWidgetSecurityHeaders(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
}

func fromPublicPinnedWidgetSummary(src *httpapi.PinnedWidgetSummary) *pinnedwidget.Summary {
	if src == nil {
		return nil
	}
	out := &pinnedwidget.Summary{Briefing: fromPublicBriefing(src.Briefing)}
	if src.Headline != nil {
		out.Headline = *src.Headline
	}
	if src.UpdatedLabel != nil {
		out.UpdatedLabel = *src.UpdatedLabel
	}
	if src.Metrics != nil && len(*src.Metrics) > 0 {
		metrics := make([]pinnedwidget.SummaryMetric, 0, len(*src.Metrics))
		for _, m := range *src.Metrics {
			var tone string
			if m.Tone != nil {
				tone = string(*m.Tone)
			}
			metrics = append(metrics, pinnedwidget.SummaryMetric{
				Label: m.Label,
				Value: m.Value,
				Tone:  tone,
			})
		}
		out.Metrics = metrics
	}
	return out
}

func toPublicPinnedWidget(w pinnedwidget.Widget) httpapi.PinnedWidget {
	var summary httpapi.PinnedWidgetSummary
	if b := w.Summary.Briefing; b != nil {
		summary.Briefing = &httpapi.CommuteBriefing{Days: b.Days, Seconds: b.Seconds, RoomIds: b.RoomIDs}
	}
	if w.Summary.Headline != "" {
		headline := w.Summary.Headline
		summary.Headline = &headline
	}
	if w.Summary.UpdatedLabel != "" {
		updated := w.Summary.UpdatedLabel
		summary.UpdatedLabel = &updated
	}
	if len(w.Summary.Metrics) > 0 {
		metrics := make([]httpapi.PinnedWidgetSummaryMetric, 0, len(w.Summary.Metrics))
		for _, m := range w.Summary.Metrics {
			var tone *httpapi.PinnedWidgetMetricTone
			if m.Tone != "" {
				t := httpapi.PinnedWidgetMetricTone(m.Tone)
				tone = &t
			}
			metrics = append(metrics, httpapi.PinnedWidgetSummaryMetric{
				Label: m.Label,
				Value: m.Value,
				Tone:  tone,
			})
		}
		summary.Metrics = &metrics
	}
	out := httpapi.PinnedWidget{
		Id:              w.ID,
		TenantId:        w.TenantID,
		OwnerActorId:    w.OwnerActorID,
		SourceRoomId:    w.SourceRoomID,
		SourceMessageId: w.SourceMessageID,
		Title:           w.Title,
		HtmlFragment:    w.HTMLFragment,
		SummaryJson:     summary,
		SizePreset:      httpapi.PinnedWidgetSizePreset(w.SizePreset),
		DesktopPinned:   w.DesktopPinned,
		CreatedAt:       w.CreatedAt,
		UpdatedAt:       w.UpdatedAt,
	}
	if w.PanelKind != "" {
		pk := httpapi.LivePanelKind(w.PanelKind)
		out.PanelKind = &pk
	}
	if w.TemplateKind != "" {
		tk := httpapi.LivePanelTemplateKind(w.TemplateKind)
		out.TemplateKind = &tk
	}
	dockHome := w.DockHome
	out.DockHome = &dockHome
	dockSidebar := w.DockSidebar
	out.DockSidebar = &dockSidebar
	if w.PanelSpec != nil {
		spec := toPublicLivePanelSpec(*w.PanelSpec)
		out.PanelSpec = &spec
	}
	if w.BoundRoutineID != "" {
		rid := w.BoundRoutineID
		out.BoundRoutineId = &rid
	}
	if w.LastRefreshedAt != nil {
		ts := *w.LastRefreshedAt
		out.LastRefreshedAt = &ts
	}
	if w.RefreshStatus != "" {
		rs := httpapi.LivePanelRefreshStatus(w.RefreshStatus)
		out.RefreshStatus = &rs
	}
	if w.RefreshErrorCode != "" {
		ec := w.RefreshErrorCode
		out.RefreshErrorCode = &ec
	}
	return out
}
