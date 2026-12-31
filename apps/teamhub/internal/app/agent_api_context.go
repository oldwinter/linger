package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

var agentRunIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)

const (
	agentEmptyBodyCheckMaxBytes = 4 << 10
	jsonUnknownFieldPrefix      = `json: unknown field "`
)

// agentExecutionClaimKeys are execution facts an Agent command body must
// never assert, in JSON or in multipart metadata.
var agentExecutionClaimKeys = []string{"execution_run_ref", "execution_run_id", "context_session_id", "context_generation_id", "mcp_context_token", "expected_manifest_version", "expected_manifest_digest", "source_inbox_ids"}

type agentExecutionClaimError struct {
	Key string
}

func (e agentExecutionClaimError) Error() string {
	return "Agent commands cannot supply execution authority: " + e.Key
}

func agentExecutionClaim(fields map[string]json.RawMessage) string {
	for _, key := range agentExecutionClaimKeys {
		if _, supplied := fields[key]; supplied {
			return key
		}
	}
	return ""
}

func agentExecutionClaimFromDecodeError(err error) string {
	if err == nil {
		return ""
	}
	msg := err.Error()
	if !strings.HasPrefix(msg, jsonUnknownFieldPrefix) || !strings.HasSuffix(msg, `"`) {
		return ""
	}
	key := msg[len(jsonUnknownFieldPrefix) : len(msg)-1]
	for _, forbidden := range agentExecutionClaimKeys {
		if key == forbidden {
			return key
		}
	}
	return ""
}

func isAgentLibraryGalleryPath(path string) bool {
	return path == "/api/agent/v1/library/gallery" || strings.HasPrefix(path, "/api/agent/v1/library/gallery/")
}

func isAgentMeetingWorkspacePath(path string) bool {
	switch path {
	case "/api/agent/v1/meetings/memo",
		"/api/agent/v1/meetings/transcript",
		"/api/agent/v1/meetings/transcript/edits",
		"/api/agent/v1/meetings/speakers/set",
		"/api/agent/v1/meetings/speakers/delete",
		"/api/agent/v1/meetings/hide",
		"/api/agent/v1/meetings/preferences",
		"/api/agent/v1/meetings/templates":
		return true
	default:
		return strings.HasPrefix(path, "/api/agent/v1/meetings/templates/") ||
			strings.HasPrefix(path, "/api/agent/v1/meetings/series-defaults/")
	}
}

func isAgentLibraryDocsPath(path string) bool {
	switch path {
	case "/api/agent/v1/library/documents/search",
		"/api/agent/v1/library/storage/summary",
		"/api/agent/v1/library/trash",
		"/api/agent/v1/library/trash/move",
		"/api/agent/v1/library/trash/restore",
		"/api/agent/v1/library/trash/purge":
		return true
	default:
		return false
	}
}

func isStrictAgentAPINoStorePath(path string) bool {
	return isAgentLibraryGalleryPath(path) || isAgentMeetingWorkspacePath(path) || isAgentLibraryDocsPath(path)
}

func (a *App) writeAgentTargetError(
	c *gin.Context,
	status int,
	agentCode teamhubagentapi.AgentApiErrorCode,
	legacyCode string,
	message string,
) {
	if c.Request != nil && c.Request.URL != nil && isStrictAgentAPINoStorePath(c.Request.URL.Path) {
		a.writeAgentAPIError(c, status, agentCode, message)
		return
	}
	a.writeError(c, status, legacyCode, message)
}

// writeAgentExecutionClaimError writes the standard execution-authority error
// when err resulted from a caller supplying a forbidden execution claim field.
func (a *App) writeAgentExecutionClaimError(c *gin.Context, err error) bool {
	var claimErr agentExecutionClaimError
	if !errors.As(err, &claimErr) {
		return false
	}
	a.writeAgentTargetError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "INVALID_REQUEST", claimErr.Error())
	return true
}

// A CLI profile chooses the requested resource for legacy th_agent_* tokens;
// for server-signed th_run_* Run Tokens, verified signed claims bind the
// execution context, policy mode, Run ID, and external taint and all client
// context/run headers are ignored.
//
// This middleware never buffers or parses the request body before credential
// verification; handlers enforce execution-claim rejection after auth using
// their own route-specific body size bounds.
func (a *App) agentAPITarget(c *gin.Context) {
	isAgentAPI := strings.HasPrefix(c.Request.URL.Path, "/api/agent/v1/")
	if isStrictAgentAPINoStorePath(c.Request.URL.Path) {
		c.Header("Cache-Control", "no-store")
	}
	var token string
	if isAgentAPI {
		var ok bool
		token, ok = strictAgentBearer(c)
		if !ok || (!strings.HasPrefix(token, "th_agent_") && !strings.HasPrefix(token, agentcredential.RunTokenPrefix)) {
			a.writeAgentTargetError(c, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeUnauthenticated, "UNAUTHENTICATED", "An Agent identity credential is required")
			c.Abort()
			return
		}
	}
	if len(a.signingKey) > 0 && len(agentcredential.RunTokenSigningKeyFromContext(c.Request.Context())) == 0 {
		c.Request = c.Request.WithContext(agentcredential.WithRunTokenSigningKey(c.Request.Context(), a.signingKey))
	}
	tenants, agents := c.Request.Header.Values("X-TeamHub-Expected-Tenant-Id"), c.Request.Header.Values("X-TeamHub-Expected-Agent-Id")
	if len(tenants) != 0 || len(agents) != 0 {
		if len(tenants) != 1 || len(agents) != 1 || tenants[0] == "" || agents[0] == "" || len(tenants[0]) > 128 || len(agents[0]) > 128 || strings.ContainsAny(tenants[0]+agents[0], " ,\t\r\n") {
			a.writeAgentTargetError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "INVALID_REQUEST", "Expected Agent identity requires one tenant and Agent identifier")
			c.Abort()
			return
		}
		c.Request = c.Request.WithContext(agentcredential.WithExpectedIdentity(c.Request.Context(), tenants[0], agents[0]))
	}

	routeSweepAllowed := !isAgentAPI || readOnlySweepAllowedRoute(c.Request.Method, c.FullPath(), c.Request.URL.Path)
	if !routeSweepAllowed {
		c.Request = c.Request.WithContext(agentauth.WithReadOnlySweepRouteDenied(c.Request.Context()))
	}
	docID, hasDocParam := c.Params.Get("documentId")
	if isAgentAPI && hasDocParam {
		c.Request = c.Request.WithContext(agentauth.WithRequestedDocumentID(c.Request.Context(), docID))
	}

	if isAgentAPI && strings.HasPrefix(token, agentcredential.RunTokenPrefix) {
		signingKey := a.signingKey
		if len(signingKey) == 0 {
			signingKey = agentcredential.RunTokenSigningKeyFromContext(c.Request.Context())
		}
		claims, err := agentcredential.ParseAndVerifyRunToken(token, signingKey, time.Now())
		if err != nil {
			a.writeAgentTargetError(c, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeUnauthenticated, "UNAUTHENTICATED", "Agent Run Token is invalid or expired")
			c.Abort()
			return
		}
		ctx := messagecreation.WithRunClaim(c.Request.Context(), claims.RunID)
		ctx = agentauth.WithTarget(ctx, claims.ContextKind, claims.ContextID)
		c.Request = c.Request.WithContext(ctx)
		if claims.PolicyMode == agentcredential.PolicyModeReadOnlySweep && !routeSweepAllowed {
			a.writeReadOnlySweepForbidden(c)
			c.Abort()
			return
		}
		if hasDocParam && !claims.AllowsDocumentTarget(docID) {
			a.writeDocumentScopeForbidden(c)
			c.Abort()
			return
		}
		c.Next()
		return
	}

	// Legacy Stage 1 th_agent_* path: the CLI names the Run it serves;
	// domain authorization enforces Stage 1 Fail-Closed active-run verification.
	if runIDs := c.Request.Header.Values("X-TeamHub-Run-Id"); isAgentAPI && len(runIDs) != 0 {
		if len(runIDs) != 1 || !agentRunIDPattern.MatchString(runIDs[0]) {
			a.writeAgentTargetError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "INVALID_REQUEST", "Specify one Run identifier")
			c.Abort()
			return
		}
		c.Request = c.Request.WithContext(messagecreation.WithRunClaim(c.Request.Context(), runIDs[0]))
	}

	kinds, ids := c.Request.Header.Values("X-TeamHub-Context-Kind"), c.Request.Header.Values("X-TeamHub-Context-Id")
	if len(kinds) != 0 || len(ids) != 0 {
		if len(kinds) != 1 || len(ids) != 1 || ids[0] == "" || len(ids[0]) > 256 || strings.ContainsAny(ids[0], " ,\t\r\n") {
			a.writeAgentTargetError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "INVALID_REQUEST", "Specify one business context kind and identifier")
			c.Abort()
			return
		}
		switch kinds[0] {
		case "room", "task", "document", "thread":
			c.Request = c.Request.WithContext(agentauth.WithTarget(c.Request.Context(), kinds[0], ids[0]))
		default:
			a.writeAgentTargetError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "INVALID_REQUEST", "Unsupported business context kind")
			c.Abort()
			return
		}
	}

	if !routeSweepAllowed && !a.enforceLegacyReadOnlySweepRoute(c, token) {
		return
	}
	c.Next()
}

type legacyReadOnlySweepChecker interface {
	IsLegacyReadOnlySweep(ctx context.Context, token string) (bool, error)
}

var _ legacyReadOnlySweepChecker = (*agentauth.Service)(nil)

func (a *App) writeReadOnlySweepForbidden(c *gin.Context) {
	a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Operation is forbidden under read_only_sweep policy")
}

func (a *App) writeDocumentScopeForbidden(c *gin.Context) {
	a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeForbidden, "Document access is forbidden outside the Run Token Document scope")
}

// enforceLegacyReadOnlySweepRoute applies the same route-level read_only_sweep
// policy gate to legacy th_agent_* tokens that agentAPITarget enforces on
// signed th_run_* Run Tokens.
func (a *App) enforceLegacyReadOnlySweepRoute(c *gin.Context, token string) bool {
	if !strings.HasPrefix(token, "th_agent_") || a.agentAuth == nil {
		return true
	}
	checker, ok := a.agentAuth.(legacyReadOnlySweepChecker)
	if !ok {
		return true
	}
	inSweep, err := checker.IsLegacyReadOnlySweep(c.Request.Context(), token)
	if err != nil {
		a.writeAgentAuthError(c, "enforce legacy read_only_sweep route policy", err)
		c.Abort()
		return false
	}
	if inSweep {
		a.writeReadOnlySweepForbidden(c)
		c.Abort()
		return false
	}
	return true
}

func readOnlySweepAllowedRoute(method, fullPath, rawPath string) bool {
	routePath := fullPath
	if routePath == "" {
		routePath = rawPath
	}
	entry, ok := agentAPIRoutePolicyTable[method+" "+routePath]
	if !ok {
		return false
	}
	return entry.allowsReadOnlySweep()
}

// rejectEmptyAgentBodyExecutionClaims runs after authentication on POST Agent
// API routes that do not decode a JSON payload, rejecting caller-supplied
// execution claims without buffering unauthenticated bodies.
func (a *App) rejectEmptyAgentBodyExecutionClaims(c *gin.Context) bool {
	if c.ContentType() != "application/json" || c.Request.Body == nil {
		return true
	}
	var empty struct{}
	err := decodeStrictJSON(
		http.MaxBytesReader(c.Writer, c.Request.Body, agentEmptyBodyCheckMaxBytes),
		&empty,
		"request body must contain one JSON object",
	)
	if err == nil || errors.Is(err, io.EOF) {
		return true
	}
	if a.writeAgentExecutionClaimError(c, err) {
		return false
	}
	return true
}
