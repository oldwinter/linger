package app

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func (a *App) issueManagedAgentAccessCredential(c *gin.Context) {
	agentID := c.Param("agentId")
	var input struct {
		Label            string `json:"label"`
		ComputerID       string `json:"computer_id"`
		WorkspaceGrantID string `json:"workspace_grant_id"`
		HeldTokenSHA256  string `json:"held_token_sha256"`
	}
	// The Gateway always names the Computer and workspace grant it installs
	// the credential on; issuance refuses a placement the Agent left.
	if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 4096), &input, "invalid credential request") != nil ||
		input.ComputerID == "" || input.WorkspaceGrantID == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid credential request")
		return
	}
	var held []byte
	if input.HeldTokenSHA256 != "" {
		decoded, err := hex.DecodeString(input.HeldTokenSHA256)
		if err != nil || len(decoded) != sha256.Size || hex.EncodeToString(decoded) != input.HeldTokenSHA256 {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid credential request")
			return
		}
		held = decoded
	}
	issued, current, err := a.agentCredentials.EnsureManagedForPlacement(c.Request.Context(), agentID, input.Label,
		agentcredential.ExpectedPlacement{ComputerID: input.ComputerID, WorkspaceGrantID: input.WorkspaceGrantID}, held)
	if a.writeAgentCredentialError(c, err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	if current {
		c.Status(http.StatusNoContent)
		return
	}
	c.JSON(http.StatusCreated, issued)
}

func (a *App) issueManagedAgentRunToken(c *gin.Context) {
	agentID := c.Param("agentId")
	var input struct {
		RunID            string `json:"run_id"`
		ComputerID       string `json:"computer_id"`
		WorkspaceGrantID string `json:"workspace_grant_id"`
		ContextKind      string `json:"context_kind"`
		ContextID        string `json:"context_id"`
		PolicyMode       string `json:"policy_mode"`
	}
	if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 4096), &input, "invalid run token request") != nil ||
		input.RunID == "" || input.ComputerID == "" || input.WorkspaceGrantID == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid run token request")
		return
	}
	issued, err := a.agentCredentials.IssueRunToken(c.Request.Context(), agentcredential.IssueRunTokenInput{
		AgentID:          agentID,
		RunID:            input.RunID,
		ComputerID:       input.ComputerID,
		WorkspaceGrantID: input.WorkspaceGrantID,
		ContextKind:      input.ContextKind,
		ContextID:        input.ContextID,
		PolicyMode:       input.PolicyMode,
	})
	if a.writeAgentCredentialError(c, err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, issued)
}

func (a *App) refreshAgentRunToken(c *gin.Context) {
	token, ok := strictAgentBearer(c)
	if !ok || !agentcredential.ValidToken(token) {
		a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeForbidden, "Refreshing a Run Token requires a durable daemon bootstrap credential")
		return
	}
	var input struct {
		RunID string `json:"run_id"`
	}
	if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 4096), &input, "invalid run token refresh request") != nil ||
		input.RunID == "" {
		a.writeAgentAPIError(c, http.StatusBadRequest, api.AgentApiErrorCodeInvalidRequest, "invalid run token refresh request")
		return
	}
	issued, err := a.agentCredentials.RefreshRunToken(c.Request.Context(), token, input.RunID, 0)
	if err != nil {
		switch {
		case errors.Is(err, agentcredential.ErrInvalid):
			a.writeAgentAPIError(c, http.StatusUnauthorized, api.AgentApiErrorCodeAgentCredentialInvalid, "Agent bootstrap credential is invalid or expired")
		case errors.Is(err, agentcredential.ErrForbidden):
			a.writeAgentAPIError(c, http.StatusForbidden, api.AgentApiErrorCodeOperationForbidden, "Run is not active or cannot refresh a Run Token")
		default:
			a.logger.Error("agent_credential.refresh_run_token_failed", "request_id", c.GetString("request_id"), "error", err)
			a.writeAgentAPIError(c, http.StatusInternalServerError, api.AgentApiErrorCodeInternalError, "Failed to refresh Agent Run Token")
		}
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, issued)
}

func (a *App) writeAgentCredentialError(c *gin.Context, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, agentcredential.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid Agent credential request")
	case errors.Is(err, agentcredential.ErrForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Agent credential operation is forbidden")
	default:
		a.internalError(c, "Agent credential operation", err)
	}
	return true
}
