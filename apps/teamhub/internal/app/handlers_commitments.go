package app

import (
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/commitments"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) previewCommitments(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	if !a.requireSpace(c, c.Param("tenantId")) || !a.requireLocalAiLabHostOwner(c) {
		return
	}
	var req httpapi.CommitmentPreviewRequest
	if err := decodeJSON(c, &req); err != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid commitment preview request")
		return
	}
	suggestions, err := a.commitmentPreview.Run(c.Request.Context(), req.Excerpts)
	switch {
	case errors.Is(err, commitments.ErrInput):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Select up to eight excerpts and 8000 characters per preview")
	case errors.Is(err, commitments.ErrOutput):
		a.writeError(c, http.StatusServiceUnavailable, "INVALID_MODEL_OUTPUT", "The local model returned an invalid preview. Try fewer excerpts or add a draft manually.")
	case err != nil:
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_MODEL_UNAVAILABLE", "Local preview is busy or unavailable. Try again or add a draft manually.")
	default:
		c.JSON(http.StatusOK, httpapi.CommitmentPreviewResponse{Suggestions: suggestions})
	}
}
