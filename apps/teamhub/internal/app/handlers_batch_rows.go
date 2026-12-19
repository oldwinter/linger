package app

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var batchAttempt = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.([1-9][0-9]?|100)\.[1-3]$`)

func (a *App) listBatchRowModels(c *gin.Context) {
	tenant := c.Param("tenantId")
	if !a.requireSpace(c, tenant) || !a.requireLocalAiLabHostOwner(c) {
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 5*time.Second)
	defer cancel()
	revision, err := a.agents.BatchRevision(ctx, currentPrincipal(c).Session.AccountID, tenant, c.Param("agentId"))
	if a.writeHelperError(c, "authorize table", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{"revision": revision, "models": a.batchModel.BatchModels(ctx)})
}

func (a *App) runBatchRow(c *gin.Context) {
	tenant, agent := c.Param("tenantId"), c.Param("agentId")
	if !a.requireSpace(c, tenant) || !a.requireLocalAiLabHostOwner(c) {
		return
	}
	key, ok := a.requireIdempotencyKey(c)
	if !ok {
		return
	}
	var req httpapi.RunBatchRowJSONRequestBody
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 32<<10)
	if !batchAttempt.MatchString(key) || decodeJSON(c, &req) != nil ||
		strings.TrimSpace(req.Prompt) == "" || utf8.RuneCountInString(req.Prompt) > 4000 ||
		req.Model == "" || len(req.Model) > 256 || req.Revision < 1 {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid row, model or attempt")
		return
	}
	if a.batchModel == nil {
		a.writeError(c, http.StatusServiceUnavailable, "BATCH_MODEL_UNAVAILABLE", "No local model endpoint is available")
		return
	}
	select {
	case a.batchSlot <- struct{}{}:
		defer func() { <-a.batchSlot }()
	default:
		a.writeError(c, http.StatusServiceUnavailable, "BATCH_BUSY", "Another local table row is running")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 35*time.Second)
	defer cancel()
	account := currentPrincipal(c).Session.AccountID
	instructions, err := a.agents.ClaimBatchRow(ctx, account, tenant, agent, key, req.Revision, req.Model, req.Prompt)
	if errors.Is(err, idempotency.ErrConflict) {
		a.writeError(c, http.StatusConflict, "BATCH_ATTEMPT_SPENT", "This row attempt has already been claimed")
		return
	}
	if a.writeHelperError(c, "claim table row", err) {
		return
	}
	result, err := a.batchModel.CompleteBatchRow(ctx, req.Model, instructions, req.Prompt)
	result = strings.TrimSpace(result)
	switch {
	case errors.Is(err, agentpackage.ErrBatchModelMissing):
		a.writeError(c, http.StatusServiceUnavailable, "BATCH_MODEL_UNAVAILABLE", "The selected model is no longer available")
	case errors.Is(err, agentpackage.ErrCompletionRejected):
		a.writeError(c, http.StatusServiceUnavailable, "BATCH_ROW_REJECTED", "The local model rejected this row")
	case errors.Is(err, agentpackage.ErrPreviewToolCall):
		a.writeError(c, http.StatusServiceUnavailable, "BATCH_TOOL_BLOCKED", "The model requested a blocked tool")
	case err != nil:
		a.writeError(c, http.StatusServiceUnavailable, "BATCH_UNCERTAIN", "No confirmed result was received")
	case result == "" || strings.ContainsRune(result, 0) || utf8.RuneCountInString(result) > 4000:
		a.writeError(c, http.StatusServiceUnavailable, "BATCH_INVALID_RESULT", "The local model returned empty, invalid or oversized text")
	default:
		if !a.requireLocalAiLabHostOwner(c) {
			return
		}
		revision, readErr := a.agents.BatchRevision(ctx, account, tenant, agent)
		if readErr == nil && revision != req.Revision {
			readErr = agentregistry.ErrAgentConfigurationConflict
		}
		if a.writeHelperError(c, "authorize table result", readErr) {
			return
		}
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, gin.H{"result": result})
	}
}
