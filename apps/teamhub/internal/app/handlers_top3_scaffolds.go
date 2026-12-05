package app

import (
	"net/http"

	"github.com/gin-gonic/gin"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// Gate-0 contract scaffolds for Top 3 features (#01 Pocket Handoff,
// #02 Bot FM & Commute Briefing Barge-In, #03 Live Studio & Overnight Timelapse).
// Wave 1-3 PRs replace these handlers with full implementations without
// changing OpenAPI routes or generated contracts.

func (a *App) getVoiceCompanionBriefingContext(c *gin.Context) {
	a.writeError(c, http.StatusNotImplemented, "NOT_IMPLEMENTED", "Voice Companion briefing context endpoint is not yet implemented")
}

func (a *App) submitVoiceCompanionBargeIn(c *gin.Context) {
	a.writeError(c, http.StatusNotImplemented, "NOT_IMPLEMENTED", "Voice Companion barge-in endpoint is not yet implemented")
}

func (a *App) getLiveStudioSnapshot(c *gin.Context) {
	a.writeError(c, http.StatusNotImplemented, "NOT_IMPLEMENTED", "Live Studio snapshot endpoint is not yet implemented")
}

func (a *App) getLiveStudioTimelapse(c *gin.Context) {
	params := contractParams[httpapi.GetLiveStudioTimelapseParams](c)
	if params.From != nil && params.To != nil && params.From.After(*params.To) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "from must be earlier than or equal to to")
		return
	}
	a.writeError(c, http.StatusNotImplemented, "NOT_IMPLEMENTED", "Live Studio timelapse endpoint is not yet implemented")
}

func (a *App) putPhoneLiveActivityGrant(c *gin.Context) {
	a.writeError(c, http.StatusNotImplemented, "NOT_IMPLEMENTED", "Live Activity grant registration endpoint is not yet implemented")
}

func (a *App) deletePhoneLiveActivityGrant(c *gin.Context) {
	params := contractParams[httpapi.DeletePhoneLiveActivityGrantParams](c)
	if params.TokenKind != nil && !params.TokenKind.Valid() {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "token_kind must be push_to_start or activity_update")
		return
	}
	a.writeError(c, http.StatusNotImplemented, "NOT_IMPLEMENTED", "Live Activity grant removal endpoint is not yet implemented")
}

func (a *App) reportDesktopHandoffState(c *gin.Context) {
	a.writeError(c, http.StatusNotImplemented, "NOT_IMPLEMENTED", "Desktop handoff state endpoint is not yet implemented")
}

func (a *App) submitTenantQuickAsk(c *gin.Context) {
	a.writeError(c, http.StatusNotImplemented, "NOT_IMPLEMENTED", "Tenant Quick-Ask endpoint is not yet implemented")
}
