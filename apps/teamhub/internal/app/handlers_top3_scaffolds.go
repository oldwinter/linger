package app

import (
	"net/http"

	"github.com/gin-gonic/gin"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// Gate-0 contract scaffolds for remaining Top 3 features (#03 Live Studio &
// Overnight Timelapse). Wave 3 PRs replace these handlers with full
// implementations without changing OpenAPI routes or generated contracts.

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
