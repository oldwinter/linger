package app

import (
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

// writeAgentExecutionClaimError writes the standard execution-authority error
// when err resulted from a caller supplying a forbidden execution claim field.
func (a *App) writeAgentExecutionClaimError(c *gin.Context, err error) bool {
	var claimErr agentExecutionClaimError
	if !errors.As(err, &claimErr) {
		return false
	}
	a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", claimErr.Error())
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
	var token string
	if isAgentAPI {
		var ok bool
		token, ok = strictAgentBearer(c)
		if !ok || (!strings.HasPrefix(token, "th_agent_") && !strings.HasPrefix(token, agentcredential.RunTokenPrefix)) {
			a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "An Agent identity credential is required")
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
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Expected Agent identity requires one tenant and Agent identifier")
			c.Abort()
			return
		}
		c.Request = c.Request.WithContext(agentcredential.WithExpectedIdentity(c.Request.Context(), tenants[0], agents[0]))
	}

	if isAgentAPI && strings.HasPrefix(token, agentcredential.RunTokenPrefix) {
		signingKey := a.signingKey
		if len(signingKey) == 0 {
			signingKey = agentcredential.RunTokenSigningKeyFromContext(c.Request.Context())
		}
		claims, err := agentcredential.ParseAndVerifyRunToken(token, signingKey, time.Now())
		if err != nil {
			a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "Agent Run Token is invalid or expired")
			c.Abort()
			return
		}
		ctx := messagecreation.WithRunClaim(c.Request.Context(), claims.RunID)
		ctx = agentauth.WithTarget(ctx, claims.ContextKind, claims.ContextID)
		c.Request = c.Request.WithContext(ctx)
		if claims.PolicyMode == agentcredential.PolicyModeReadOnlySweep &&
			!readOnlySweepAllowedRoute(c.Request.Method, c.FullPath(), c.Request.URL.Path) {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Operation is forbidden under read_only_sweep policy")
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
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Specify one Run identifier")
			c.Abort()
			return
		}
		c.Request = c.Request.WithContext(messagecreation.WithRunClaim(c.Request.Context(), runIDs[0]))
	}

	kinds, ids := c.Request.Header.Values("X-TeamHub-Context-Kind"), c.Request.Header.Values("X-TeamHub-Context-Id")
	if len(kinds) == 0 && len(ids) == 0 {
		c.Next()
		return
	}
	if len(kinds) != 1 || len(ids) != 1 || ids[0] == "" || len(ids[0]) > 256 || strings.ContainsAny(ids[0], " ,\t\r\n") {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Specify one business context kind and identifier")
		c.Abort()
		return
	}
	switch kinds[0] {
	case "room", "task", "document", "thread":
		c.Request = c.Request.WithContext(agentauth.WithTarget(c.Request.Context(), kinds[0], ids[0]))
		c.Next()
	default:
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Unsupported business context kind")
		c.Abort()
	}
}

func readOnlySweepAllowedRoute(method, fullPath, rawPath string) bool {
	routePath := fullPath
	if routePath == "" {
		routePath = rawPath
	}
	switch method + " " + routePath {
	case http.MethodGet + " /api/agent/v1/files",
		http.MethodGet + " /api/agent/v1/files/:documentId/content",
		http.MethodGet + " /api/agent/v1/files/:documentId/assets/:assetId/content",
		http.MethodGet + " /api/agent/v1/skills/packages/:manifestId",
		http.MethodGet + " /api/agent/v1/mcp-servers",
		http.MethodGet + " /api/agent/v1/look-around/config",
		http.MethodGet + " /api/agent/v1/look-around/suggestions",
		http.MethodPost + " /api/agent/v1/look-around/suggestions",
		http.MethodGet + " /api/agent/v1/crew/overview",
		http.MethodPost + " /api/agent/v1/crew/dry-run",
		http.MethodPost + " /api/agent/v1/crew/resolve",
		http.MethodGet + " /api/agent/v1/sidebar",
		http.MethodGet + " /api/agent/v1/inbox/needs-you",
		http.MethodPost + " /api/agent/v1/rooms/get",
		http.MethodPost + " /api/agent/v1/messages/pins/list",
		http.MethodPost + " /api/agent/v1/side-chats/list",
		http.MethodPost + " /api/agent/v1/side-chats/compare",
		http.MethodGet + " /api/agent/v1/wiki/status",
		http.MethodGet + " /api/agent/v1/wiki/preview",
		http.MethodGet + " /api/agent/v1/wiki/graph",
		http.MethodPost + " /api/agent/v1/wiki/related",
		http.MethodGet + " /api/agent/v1/wiki/annotations",
		http.MethodGet + " /api/agent/v1/wiki/memory",
		http.MethodPost + " /api/agent/v1/wiki/memory/get",
		http.MethodGet + " /api/agent/v1/studio/snapshot",
		http.MethodGet + " /api/agent/v1/studio/timelapse",
		http.MethodGet + " /api/agent/v1/alchemy/status",
		http.MethodGet + " /api/agent/v1/widgets",
		http.MethodGet + " /api/agent/v1/briefing/asr/status",
		http.MethodGet + " /api/agent/v1/briefing/tts/status",
		http.MethodGet + " /api/agent/v1/computer/local-media/artifacts/:artifactId",
		http.MethodPost + " /api/agent/v1/messages/read",
		http.MethodPost + " /api/agent/v1/messages/search",
		http.MethodPost + " /api/agent/v1/knowledge/read",
		http.MethodPost + " /api/agent/v1/knowledge/search",
		http.MethodPost + " /api/agent/v1/tracking-items/list",
		http.MethodPost + " /api/agent/v1/room-members/query",
		http.MethodPost + " /api/agent/v1/team-md/query",
		http.MethodPost + " /api/agent/v1/routines/query",
		http.MethodPost + " /api/agent/v1/routines/get",
		http.MethodPost + " /api/agent/v1/routines/runs/query",
		http.MethodPost + " /api/agent/v1/agents/get",
		http.MethodPost + " /api/agent/v1/agents/templates",
		http.MethodPost + " /api/agent/v1/available-agents",
		http.MethodPost + " /api/agent/v1/apps/connections",
		http.MethodPost + " /api/agent/v1/apps/tools/search",
		http.MethodPost + " /api/agent/v1/apps/auto-reminders/list",
		http.MethodPost + " /api/agent/v1/personal-profile/query",
		http.MethodPost + " /api/agent/v1/personal-pulse/goals/query",
		http.MethodPost + " /api/agent/v1/account-profile/query",
		http.MethodPost + " /api/agent/v1/computer/permissions/status",
		// callAgentHerdrCore enforces the strict read-only tool allowlist.
		http.MethodPost + " /api/agent/v1/computer/herdr-core/call",
		http.MethodPost + " /api/agent/v1/computer/local-media/models",
		http.MethodPost + " /api/agent/v1/computer/local-media/jobs/:jobId",
		http.MethodPost + " /api/agent/v1/computer/local-ocr",
		http.MethodPost + " /api/agent/v1/proactive/subscriptions/list",
		http.MethodPost + " /api/agent/v1/webhooks/query",
		http.MethodPost + " /api/agent/v1/webhooks/get",
		http.MethodPost + " /api/agent/v1/webhooks/deliveries",
		http.MethodPost + " /api/agent/v1/external-channels/askers/query",
		http.MethodPost + " /api/agent/v1/external-channels/bindings/query",
		http.MethodPost + " /api/agent/v1/external-channels/threads/query",
		http.MethodPost + " /api/agent/v1/document-comments/thread",
		http.MethodPost + " /api/agent/v1/web/backends/query",
		http.MethodPost + " /api/agent/v1/web/search",
		http.MethodPost + " /api/agent/v1/web/open":
		return true
	}
	return false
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
