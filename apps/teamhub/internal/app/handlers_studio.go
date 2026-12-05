package app

import (
	"context"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/studio"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var (
	studioNow = func() time.Time {
		return time.Now().UTC()
	}

	loadLiveStudioSnapshot  = defaultLoadLiveStudioSnapshot
	loadLiveStudioTimelapse = defaultLoadLiveStudioTimelapse
)

func studioSession(c *gin.Context) (string, string, bool) {
	raw, exists := c.Get(principalKey)
	if !exists {
		return "", "", false
	}
	p, ok := raw.(principal)
	if !ok || p.Session.AccountID == "" || p.Session.HumanActorID == "" {
		return "", "", false
	}
	return p.Session.AccountID, p.Session.HumanActorID, true
}

func (a *App) getLiveStudioSnapshot(c *gin.Context) {
	accountID, _, ok := studioSession(c)
	if !ok {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Active session is required")
		return
	}
	tenantID := c.Param("tenantId")
	humanActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}

	resp, err := loadLiveStudioSnapshot(
		c.Request.Context(),
		a,
		accountID,
		tenantID,
		humanActorID,
	)
	if err != nil {
		a.internalError(c, "load Live Studio snapshot", err)
		return
	}
	if resp.Agents == nil {
		resp.Agents = []httpapi.LiveStudioAgentEntry{}
	}
	if resp.HandoffEdges == nil {
		resp.HandoffEdges = []httpapi.LiveStudioHandoffEdge{}
	}
	if resp.GeneratedAt.IsZero() {
		resp.GeneratedAt = studioNow().UTC()
	} else {
		resp.GeneratedAt = resp.GeneratedAt.UTC()
	}
	if !resp.StudioLighting.Valid() {
		resp.StudioLighting = httpapi.StudioLightingDay
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) getLiveStudioTimelapse(c *gin.Context) {
	accountID, _, ok := studioSession(c)
	if !ok {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Active session is required")
		return
	}
	tenantID := c.Param("tenantId")
	humanActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}

	params := contractParams[httpapi.GetLiveStudioTimelapseParams](c)
	windowEnd := studioNow().UTC()
	if params.To != nil {
		windowEnd = params.To.UTC()
	}
	windowStart := windowEnd.Add(-studio.DefaultTimelapseWindow)
	if params.From != nil {
		windowStart = params.From.UTC()
	}
	if windowStart.After(windowEnd) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "from must be earlier than or equal to to")
		return
	}
	if windowEnd.Sub(windowStart) > studio.MaxTimelapseWindow {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "timelapse window must not exceed 72 hours")
		return
	}

	redact := true
	if params.Redact != nil {
		redact = *params.Redact
	}

	resp, err := loadLiveStudioTimelapse(
		c.Request.Context(),
		a,
		accountID,
		tenantID,
		humanActorID,
		windowStart,
		windowEnd,
		redact,
	)
	if err != nil {
		a.internalError(c, "load Live Studio timelapse", err)
		return
	}
	if resp.Events == nil {
		resp.Events = []httpapi.LiveStudioTimelapseEvent{}
	}
	if resp.WindowStart.IsZero() {
		resp.WindowStart = windowStart
	} else {
		resp.WindowStart = resp.WindowStart.UTC()
	}
	if resp.WindowEnd.IsZero() {
		resp.WindowEnd = windowEnd
	} else {
		resp.WindowEnd = resp.WindowEnd.UTC()
	}
	if resp.Summary.LocalSavingsUsd != nil && *resp.Summary.LocalSavingsUsd <= 0 {
		resp.Summary.LocalSavingsUsd = nil
	}

	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func defaultLoadLiveStudioSnapshot(
	ctx context.Context,
	a *App,
	accountID, tenantID, humanActorID string,
) (httpapi.LiveStudioSnapshotResponse, error) {
	svc := studio.New(a.pool, a.needsYouInbox, a.logger)
	return svc.Snapshot(ctx, accountID, tenantID, humanActorID)
}

func defaultLoadLiveStudioTimelapse(
	ctx context.Context,
	a *App,
	accountID, tenantID, humanActorID string,
	windowStart, windowEnd time.Time,
	redact bool,
) (httpapi.LiveStudioTimelapseResponse, error) {
	svc := studio.New(a.pool, a.needsYouInbox, a.logger)
	return svc.Timelapse(ctx, accountID, tenantID, humanActorID, windowStart, windowEnd, redact)
}
