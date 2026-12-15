package app

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/actionhome"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lookaround"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/needsyouinbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var loadActionHomeSources = defaultLoadActionHomeSources

func (a *App) registerActionHome() {
	var baseDataDir string
	if strings.TrimSpace(a.cfg.ArtifactStorageRoot) != "" {
		baseDataDir = filepath.Dir(filepath.Clean(a.cfg.ArtifactStorageRoot))
	} else {
		baseDataDir = filepath.Join(os.TempDir(), "linger-action-home-data")
	}
	a.actionHome = actionhome.New(actionhome.Config{
		StorageRoot: filepath.Join(baseDataDir, "action-home-mutes"),
		Logger:      a.logger,
	})
}

func (a *App) actionHomeService() *actionhome.Service {
	if a == nil {
		return nil
	}
	return a.actionHome
}

func (a *App) getActionHomeFeed(c *gin.Context) {
	session := currentPrincipal(c).Session
	if session.AccountID == "" || session.HumanActorID == "" {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Active session is required")
		return
	}
	tenantID := c.Param("tenantId")
	humanActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	svc := a.actionHomeService()
	if svc == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Action Home is unavailable")
		return
	}
	params := contractParams[httpapi.GetActionHomeFeedParams](c)
	limit := actionhome.DefaultLimit
	if params.Limit != nil {
		limit = *params.Limit
	}
	sources := loadActionHomeSources(c.Request.Context(), a, session.AccountID, tenantID, humanActorID)
	feed, err := svc.BuildFeed(actionhome.Owner{TenantID: tenantID, ActorID: humanActorID}, sources, limit)
	if a.writeActionHomeError(c, "build Action Home feed", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, feed)
}

func (a *App) listActionHomeMutes(c *gin.Context) {
	session := currentPrincipal(c).Session
	if session.AccountID == "" || session.HumanActorID == "" {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Active session is required")
		return
	}
	tenantID := c.Param("tenantId")
	humanActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	svc := a.actionHomeService()
	if svc == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Action Home is unavailable")
		return
	}
	items, err := svc.ListMutes(actionhome.Owner{TenantID: tenantID, ActorID: humanActorID})
	if a.writeActionHomeError(c, "list Action Home mutes", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.ActionHomeMuteListResponse{Items: items})
}

func (a *App) createActionHomeMute(c *gin.Context) {
	session := currentPrincipal(c).Session
	if session.AccountID == "" || session.HumanActorID == "" {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Active session is required")
		return
	}
	tenantID := c.Param("tenantId")
	humanActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	svc := a.actionHomeService()
	if svc == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Action Home is unavailable")
		return
	}
	var req httpapi.ActionHomeMuteCreateRequest
	if decodeJSON(c, &req) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Mute preference request is invalid")
		return
	}
	rule, items, err := svc.UpsertMute(actionhome.Owner{TenantID: tenantID, ActorID: humanActorID}, req)
	if a.writeActionHomeError(c, "create Action Home mute", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.ActionHomeMuteCreateResponse{
		Rule:  rule,
		Items: items,
	})
}

func (a *App) deleteActionHomeMute(c *gin.Context) {
	session := currentPrincipal(c).Session
	if session.AccountID == "" || session.HumanActorID == "" {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Active session is required")
		return
	}
	tenantID := c.Param("tenantId")
	humanActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	svc := a.actionHomeService()
	if svc == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Action Home is unavailable")
		return
	}
	items, err := svc.DeleteMute(actionhome.Owner{TenantID: tenantID, ActorID: humanActorID}, c.Param("ruleKey"))
	if a.writeActionHomeError(c, "delete Action Home mute", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, httpapi.ActionHomeMuteListResponse{Items: items})
}

func (a *App) actOnActionHomeTrackingItem(c *gin.Context) {
	session := currentPrincipal(c).Session
	if session.AccountID == "" || session.HumanActorID == "" {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Active session is required")
		return
	}
	tenantID := c.Param("tenantId")
	humanActorID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	svc := a.actionHomeService()
	if svc == nil || a.tracking == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Action Home tracking action is unavailable")
		return
	}
	var req httpapi.ActionHomeTrackingActionRequest
	if decodeJSON(c, &req) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Tracking item action request is invalid")
		return
	}
	resp, err := svc.ActOnTrackingItem(
		c.Request.Context(),
		a.tracking,
		actionhome.Owner{TenantID: tenantID, ActorID: humanActorID},
		c.Param("trackingItemId"),
		req,
	)
	if a.writeActionHomeError(c, "act on Action Home tracking item", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) writeActionHomeError(c *gin.Context, operation string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, actionhome.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Action Home request is invalid")
	case errors.Is(err, actionhome.ErrNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Action Home item was not found")
	case errors.Is(err, actionhome.ErrConflict):
		a.writeError(c, http.StatusConflict, "CONFLICT", "Action Home item changed; refresh and try again")
	case errors.Is(err, actionhome.ErrUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Action Home is unavailable")
	default:
		a.internalError(c, operation, err)
	}
	return true
}

func defaultLoadActionHomeSources(
	ctx context.Context,
	a *App,
	accountID, tenantID, humanActorID string,
) actionhome.SourcesInput {
	var sources actionhome.SourcesInput
	if a == nil {
		return sources
	}
	var wg sync.WaitGroup
	spawn := func(fn func()) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			fn()
		}()
	}

	if a.needsYouInbox != nil {
		spawn(func() {
			inbox, err := a.needsYouInbox.GetInbox(ctx, accountID, tenantID, false, 30)
			if err == nil {
				sources.NeedsYou = inbox
			} else if a.logger != nil {
				a.logger.Warn("action_home.needs_you_failed", "tenant_id", tenantID, "error", err)
			}
		})
	}
	if a.lookAround != nil {
		spawn(func() {
			items, err := a.lookAround.ListOpenSuggestionsForHuman(ctx, accountID, tenantID, 20)
			if err == nil {
				sources.LookAroundItems = items
			} else if a.logger != nil {
				a.logger.Warn("action_home.look_around_failed", "tenant_id", tenantID, "error", err)
			}
		})
	}
	if a.externalSources != nil {
		sources.ExternalApps = a.externalSources.ListApps()
		spawn(func() {
			conns, err := a.externalSources.ListConnections(ctx, accountID)
			if err == nil {
				sources.ExternalConnections = conns
			} else if a.logger != nil {
				a.logger.Warn("action_home.external_connections_failed", "tenant_id", tenantID, "error", err)
			}
		})
	}
	if a.workItems != nil {
		spawn(func() {
			page, err := a.workItems.ListForHuman(ctx, accountID, tenantID, workitem.ListFilter{Limit: 30})
			if err == nil {
				sources.WorkItems = page.Items
			} else if a.logger != nil {
				a.logger.Warn("action_home.work_items_failed", "tenant_id", tenantID, "error", err)
			}
		})
	}
	if a.tracking != nil {
		spawn(func() {
			page, err := a.tracking.List(ctx, reminder.TrackingOwner{TenantID: tenantID, ActorID: humanActorID}, "", 50, true)
			if err == nil {
				sources.TrackingItems = page.Items
			} else if a.logger != nil {
				a.logger.Warn("action_home.tracking_items_failed", "tenant_id", tenantID, "error", err)
			}
		})
	}

	wg.Wait()
	// Guarantee non-nil slices for deterministic downstream handling.
	if sources.LookAroundItems == nil {
		sources.LookAroundItems = []lookaround.HumanOpenSuggestion{}
	}
	if sources.ExternalConnections == nil {
		sources.ExternalConnections = []externalsource.Connection{}
	}
	if sources.ExternalApps == nil {
		sources.ExternalApps = []externalsource.ExternalApp{}
	}
	if sources.WorkItems == nil {
		sources.WorkItems = []workitem.Item{}
	}
	if sources.TrackingItems == nil {
		sources.TrackingItems = []reminder.TrackingItem{}
	}
	if sources.NeedsYou.Decisions == nil {
		sources.NeedsYou.Decisions = []needsyouinbox.DecisionItem{}
	}
	return sources
}
