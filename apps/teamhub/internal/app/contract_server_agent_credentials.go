package app

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

// registerInternalRunTokenRoutes mounts the internal Run Token issuance,
// Daemon bootstrap exchange, and revocation endpoints outside the public
// Agent API contract.
func (a *App) registerInternalRunTokenRoutes(engine *gin.Engine) {
	agentService := a.requireAgentService()
	engine.POST(
		"/internal/agents/:agentId/run-tokens",
		agentService,
		a.issueAgentRunToken,
	)
	engine.POST(
		"/internal/agents/:agentId/run-tokens/revoke",
		agentService,
		a.revokeAgentRunTokens,
	)
	engine.POST(
		"/internal/v1/agent-run-tokens/exchange",
		a.exchangeAgentRunToken,
	)
}

func (a *App) issueAgentRunToken(c *gin.Context) {
	if a.agentCredentials == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Agent credential service is unavailable")
		return
	}
	agentID := c.Param("agentId")
	var input struct {
		RunID            string `json:"run_id"`
		ContextKind      string `json:"context_kind"`
		ContextID        string `json:"context_id"`
		PolicyMode       string `json:"policy_mode"`
		ComputerID       string `json:"computer_id"`
		WorkspaceGrantID string `json:"workspace_grant_id"`
		TTLSeconds       int64  `json:"ttl_seconds"`
	}
	if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 4096), &input, "invalid Run Token request") != nil ||
		strings.TrimSpace(input.RunID) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid Run Token request")
		return
	}
	var ttl time.Duration
	if input.TTLSeconds != 0 {
		if input.TTLSeconds < 1 || input.TTLSeconds > int64(agentcredential.MaxRunTokenTTL.Seconds()) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid Run Token ttl_seconds")
			return
		}
		ttl = time.Duration(input.TTLSeconds) * time.Second
	}
	ctx := c.Request.Context()
	if len(a.signingKey) > 0 && len(agentcredential.RunTokenSigningKeyFromContext(ctx)) == 0 {
		ctx = agentcredential.WithRunTokenSigningKey(ctx, a.signingKey)
	}
	issued, err := a.agentCredentials.IssueRunToken(ctx, agentcredential.IssueRunTokenInput{
		AgentID:          agentID,
		RunID:            input.RunID,
		ContextKind:      input.ContextKind,
		ContextID:        input.ContextID,
		PolicyMode:       input.PolicyMode,
		ComputerID:       input.ComputerID,
		WorkspaceGrantID: input.WorkspaceGrantID,
		TTL:              ttl,
	})
	if a.writeAgentCredentialError(c, err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, issued)
}

func (a *App) revokeAgentRunTokens(c *gin.Context) {
	if a.agentCredentials == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Agent credential service is unavailable")
		return
	}
	agentID := c.Param("agentId")
	var input struct {
		TenantID string `json:"tenant_id"`
		RunID    string `json:"run_id"`
		JTI      string `json:"jti"`
	}
	if c.Request.Body != nil && c.Request.ContentLength != 0 {
		if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 4096), &input, "invalid Run Token revocation request") != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid Run Token revocation request")
			return
		}
	}
	revoked, err := a.agentCredentials.RevokeRunTokens(c.Request.Context(), input.TenantID, agentID, input.RunID, input.JTI)
	if a.writeAgentCredentialError(c, err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{"revoked": revoked})
}

func (a *App) exchangeAgentRunToken(c *gin.Context) {
	if a.agentCredentials == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Agent credential service is unavailable")
		return
	}
	bootstrapToken, ok := strictAgentBearer(c)
	if !ok || !agentcredential.ValidToken(bootstrapToken) {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "A valid Agent bootstrap credential is required")
		return
	}
	ctx := c.Request.Context()
	tenants, agents := c.Request.Header.Values("X-TeamHub-Expected-Tenant-Id"), c.Request.Header.Values("X-TeamHub-Expected-Agent-Id")
	if len(tenants) != 0 || len(agents) != 0 {
		if len(tenants) != 1 || len(agents) != 1 || tenants[0] == "" || agents[0] == "" || len(tenants[0]) > 128 || len(agents[0]) > 128 || strings.ContainsAny(tenants[0]+agents[0], " ,\t\r\n") {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Expected Agent identity requires one tenant and Agent identifier")
			return
		}
		ctx = agentcredential.WithExpectedIdentity(ctx, tenants[0], agents[0])
	}
	if len(a.signingKey) > 0 && len(agentcredential.RunTokenSigningKeyFromContext(ctx)) == 0 {
		ctx = agentcredential.WithRunTokenSigningKey(ctx, a.signingKey)
	}
	var input struct {
		RunID       string `json:"run_id"`
		ContextKind string `json:"context_kind"`
		ContextID   string `json:"context_id"`
		PolicyMode  string `json:"policy_mode"`
		TTLSeconds  int64  `json:"ttl_seconds"`
	}
	if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 4096), &input, "invalid Run Token exchange request") != nil ||
		strings.TrimSpace(input.RunID) == "" {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid Run Token exchange request")
		return
	}
	var ttl time.Duration
	if input.TTLSeconds != 0 {
		if input.TTLSeconds < 1 || input.TTLSeconds > int64(agentcredential.MaxRunTokenTTL.Seconds()) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "invalid Run Token ttl_seconds")
			return
		}
		ttl = time.Duration(input.TTLSeconds) * time.Second
	}
	issued, err := a.agentCredentials.ExchangeBootstrapForRunToken(ctx, bootstrapToken, agentcredential.IssueRunTokenInput{
		RunID:       input.RunID,
		ContextKind: input.ContextKind,
		ContextID:   input.ContextID,
		PolicyMode:  input.PolicyMode,
		TTL:         ttl,
	})
	if errors.Is(err, agentcredential.ErrInvalid) {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Agent bootstrap credential is invalid or expired")
		return
	}
	if a.writeAgentCredentialError(c, err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	if versions := c.Request.Header.Values("X-TeamHub-Run-Communication"); len(versions) == 1 && versions[0] == "v1" &&
		issued.ContextKind == "room" && issued.PolicyMode == agentcredential.PolicyModeDefault && !issued.ExternalNonOwner {
		if grant := agentcredential.IssueCommunicationGrant(ctx, issued.AccessToken, a.permissionReviewEnabled()); grant != "" {
			c.Header("X-TeamHub-Run-Communication", "v1")
			c.Header("X-TeamHub-Run-Grant", grant)
		}
	}
	c.JSON(http.StatusCreated, issued)
}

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
