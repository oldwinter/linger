package app

import (
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func defaultUnavailableCompanionHealth() httpapi.LocalAiCompanionHealthSummary {
	return httpapi.LocalAiCompanionHealthSummary{
		ObservedAt: time.Now().UTC(),
		Retrieval: httpapi.LocalAiCompanionRetrievalHealth{
			Available: false,
		},
		Decision: httpapi.LocalAiCompanionDecisionHealth{
			Available: false,
		},
		ModelQueue: httpapi.LocalAiModelQueueHealth{
			Available: false,
			Lanes:     []httpapi.LocalAiModelQueueLaneHealth{},
		},
	}
}

func (a *App) getLocalAiCompanionHealth(c *gin.Context) {
	tenantID := c.Param("tenantId")
	if _, ok := a.spaceHuman(c, tenantID); !ok {
		return
	}
	computerID := strings.TrimSpace(c.Query("computer_id"))
	if computerID != "" {
		if _, _, ok := a.authorizeOwnedLocalComputer(c, tenantID, computerID); !ok {
			return
		}
	} else if !a.requireLocalAiLabHostOwner(c) {
		return
	}

	upstreamPath := "/internal/v1/hybrid-router/companion-health"
	if computerID != "" {
		upstreamPath += "?computer_id=" + url.QueryEscape(computerID)
	}

	raw, err := a.fetchNodeServicesJSON(c.Request.Context(), http.MethodGet, upstreamPath, nil, localAiControlTimeout)
	if err != nil {
		if !errors.Is(err, errLocalAiNodeServicesNotConfigured) {
			a.logger.Warn("local_ai_lab.companion_health_unavailable", "error", err)
		}
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, defaultUnavailableCompanionHealth())
		return
	}
	summary, convErr := convertJSON[httpapi.LocalAiCompanionHealthSummary](raw)
	if convErr != nil {
		a.logger.Warn("local_ai_lab.companion_health_decode_failed", "error", convErr)
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, defaultUnavailableCompanionHealth())
		return
	}
	if summary.ModelQueue.Lanes == nil {
		summary.ModelQueue.Lanes = []httpapi.LocalAiModelQueueLaneHealth{}
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, summary)
}
