package app

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"pgregory.net/rapid"
)

func propAssertAgentAPIError(t *rapid.T, rec *httptest.ResponseRecorder, wantCode api.AgentApiErrorCode) {
	t.Helper()
	var env api.AgentApiErrorEnvelope
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode agent API error body %q: %v", rec.Body.String(), err)
	}
	if env.Error.Code != wantCode {
		t.Fatalf("agent API error code=%q want %q (body=%s)", env.Error.Code, wantCode, rec.Body.String())
	}
}

func propReadOnlyAllowlistSet() map[string]struct{} {
	routes := []string{
		http.MethodGet + " /api/agent/v1/files",
		http.MethodGet + " /api/agent/v1/files/:documentId/content",
		http.MethodGet + " /api/agent/v1/files/:documentId/assets/:assetId/content",
		http.MethodGet + " /api/agent/v1/skills/packages/:manifestId",
		http.MethodGet + " /api/agent/v1/mcp-servers",
		http.MethodGet + " /api/agent/v1/look-around/config",
		http.MethodGet + " /api/agent/v1/look-around/suggestions",
		http.MethodPost + " /api/agent/v1/look-around/suggestions",
		http.MethodGet + " /api/agent/v1/computer/local-media/artifacts/:artifactId",
		http.MethodPost + " /api/agent/v1/messages/read",
		http.MethodPost + " /api/agent/v1/messages/search",
		http.MethodPost + " /api/agent/v1/knowledge/read",
		http.MethodPost + " /api/agent/v1/knowledge/search",
		http.MethodPost + " /api/agent/v1/tracking-items/list",
		http.MethodPost + " /api/agent/v1/room-members/query",
		http.MethodPost + " /api/agent/v1/team-md/query",
		http.MethodPost + " /api/agent/v1/routines/query",
		http.MethodPost + " /api/agent/v1/agents/get",
		http.MethodPost + " /api/agent/v1/agents/templates",
		http.MethodPost + " /api/agent/v1/available-agents",
		http.MethodPost + " /api/agent/v1/apps/connections",
		http.MethodPost + " /api/agent/v1/apps/tools/search",
		http.MethodPost + " /api/agent/v1/apps/auto-reminders/list",
		http.MethodPost + " /api/agent/v1/personal-profile/query",
		http.MethodPost + " /api/agent/v1/account-profile/query",
		http.MethodPost + " /api/agent/v1/computer/permissions/status",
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
		http.MethodPost + " /api/agent/v1/web/open",
	}
	routes = append(append(append(append(append(append(routes, crewReadOnlyAllowlistRoutes...), sidebarReadOnlyAllowlistRoutes...), roomInboxPinsReadOnlyAllowlistRoutes...), wikiPersonalReadOnlyAllowlistRoutes...), append(studioAlchemyWidgetsReadOnlyAllowlistRoutes, http.MethodPost+" /api/agent/v1/routines/runs/query")...), briefingReadOnlyAllowlistRoutes...)
	set := make(map[string]struct{}, len(routes))
	for _, r := range routes {
		set[r] = struct{}{}
	}
	return set
}

// Regression commits: f23c1e169
func TestPropertyAgentAPIAuthBeforeDecodeAndExecutionClaims(t *testing.T) {
	forbiddenSet := make(map[string]struct{}, len(agentExecutionClaimKeys))
	for _, k := range agentExecutionClaimKeys {
		forbiddenSet[k] = struct{}{}
	}

	t.Run("execution_claim_detection_and_decode_error", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			benignCount := rapid.IntRange(0, 6).Draw(t, "benignCount")
			fields := make(map[string]json.RawMessage, benignCount+2)
			for i := range benignCount {
				key := rapid.StringMatching(`[a-z][a-z0-9_]{0,16}`).Draw(t, fmt.Sprintf("benignKey_%d", i))
				if _, isForbidden := forbiddenSet[key]; isForbidden {
					key = "benign_" + key
				}
				fields[key] = json.RawMessage(`"ok"`)
			}

			if got := agentExecutionClaim(fields); got != "" {
				t.Fatalf("benign fields %v flagged forbidden key %q", fields, got)
			}

			includeForbidden := rapid.Bool().Draw(t, "includeForbidden")
			if includeForbidden {
				forbiddenKey := rapid.SampledFrom(agentExecutionClaimKeys).Draw(t, "forbiddenKey")
				fields[forbiddenKey] = json.RawMessage(`"claimed"`)
				detected := agentExecutionClaim(fields)
				if detected == "" {
					t.Fatalf("agentExecutionClaim missed forbidden key %q", forbiddenKey)
				}
				if _, ok := forbiddenSet[detected]; !ok {
					t.Fatalf("agentExecutionClaim returned non-forbidden key %q", detected)
				}

				// Verify decodeStrictJSON + agentExecutionClaimFromDecodeError detect the forbidden key
				// alongside known benign fields of a target struct.
				type targetPayload struct {
					Text string `json:"text"`
					Flag bool   `json:"flag"`
				}
				rawObj := map[string]any{
					"text":       rapid.StringMatching(`[A-Za-z0-9 ]{0,32}`).Draw(t, "text"),
					"flag":       rapid.Bool().Draw(t, "flag"),
					forbiddenKey: "forged",
				}
				encoded, err := json.Marshal(rawObj)
				if err != nil {
					t.Fatalf("marshal payload: %v", err)
				}
				var dst targetPayload
				decodeErr := decodeStrictJSON(bytes.NewReader(encoded), &dst, "multiple")
				var claimErr agentExecutionClaimError
				if !errors.As(decodeErr, &claimErr) || claimErr.Key != forbiddenKey {
					t.Fatalf("decodeStrictJSON err=%v, want agentExecutionClaimError(%q)", decodeErr, forbiddenKey)
				}

				// Direct error parsing check.
				rawDecodeErr := fmt.Errorf(`json: unknown field "%s"`, forbiddenKey)
				if got := agentExecutionClaimFromDecodeError(rawDecodeErr); got != forbiddenKey {
					t.Fatalf("agentExecutionClaimFromDecodeError(%v)=%q want %q", rawDecodeErr, got, forbiddenKey)
				}
			} else {
				benignUnknown := rapid.StringMatching(`[a-z]{1,12}_benign`).Draw(t, "benignUnknown")
				rawErr := fmt.Errorf(`json: unknown field "%s"`, benignUnknown)
				if got := agentExecutionClaimFromDecodeError(rawErr); got != "" {
					t.Fatalf("benign unknown field error flagged as %q", got)
				}
				if got := agentExecutionClaimFromDecodeError(nil); got != "" {
					t.Fatalf("nil error flagged as %q", got)
				}
			}
		})
	})

	t.Run("agentAPITarget_and_connector_bodies_never_read_before_auth", func(t *testing.T) {
		signingKey := []byte("0123456789abcdef0123456789abcdef")
		authSvc := &fakeMcpContextService{
			authorize: func(context.Context, string, string) (agentauth.Authorization, error) {
				return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
			},
		}
		application := &App{
			signingKey: signingKey,
			agentAuth:  authSvc,
			logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		}
		router := newAgentAPITargetRouter()
		router.POST("/api/agent/v1/messages", application.agentAPITarget, func(c *gin.Context) {
			c.Status(http.StatusNoContent)
		})
		router.POST("/api/agent/v1/apps/mail-body", application.agentAPITarget, application.prepareConnectorMailBody)
		router.POST("/api/agent/v1/apps/notion-body", application.agentAPITarget, application.prepareConnectorNotionBody)

		rapid.Check(t, func(t *rapid.T) {
			route := rapid.SampledFrom([]string{
				"/api/agent/v1/messages",
				"/api/agent/v1/apps/mail-body",
				"/api/agent/v1/apps/notion-body",
			}).Draw(t, "route")
			payloadSize := rapid.IntRange(1, 64<<10).Draw(t, "payloadSize")
			payload := strings.Repeat("a", payloadSize)
			if rapid.Bool().Draw(t, "withClaimJSON") {
				claimKey := rapid.SampledFrom(agentExecutionClaimKeys).Draw(t, "claimKey")
				payload = fmt.Sprintf(`{%q:"forged","pad":%q}`, claimKey, payload)
			}

			tokenKind := rapid.IntRange(0, 3).Draw(t, "tokenKind")
			var authHeader string
			switch tokenKind {
			case 0:
				authHeader = ""
			case 1:
				authHeader = "Bearer " + rapid.StringMatching(`[A-Za-z0-9_-]{1,24}`).Draw(t, "nonAgentTok")
			case 2:
				authHeader = "Bearer th_run_" + rapid.StringMatching(`[A-Za-z0-9._-]{1,24}`).Draw(t, "badRunTok")
			case 3:
				// For mail-body / notion-body, th_agent_ reaches handler auth (which rejects with 401 before decode).
				if route == "/api/agent/v1/messages" {
					authHeader = "Bearer mcp_ctx_" + rapid.StringMatching(`[A-Za-z0-9]{10,20}`).Draw(t, "mcpTok")
				} else {
					authHeader = "Bearer th_agent_" + rapid.StringMatching(`[A-Za-z0-9]{10,20}`).Draw(t, "badAgentTok")
				}
			}

			body := &countingReadCloser{r: strings.NewReader(payload)}
			req := httptest.NewRequest(http.MethodPost, route, body)
			req.Header.Set("Content-Type", "application/json")
			if authHeader != "" {
				req.Header.Set("Authorization", authHeader)
			}
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)

			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("route=%s tokenKind=%d status=%d want 401; body=%s", route, tokenKind, rec.Code, rec.Body.String())
			}
			if readBytes := body.n.Load(); readBytes != 0 {
				t.Fatalf("route=%s unauthenticated request read %d body bytes, want 0", route, readBytes)
			}
		})
	})

	t.Run("rejectEmptyAgentBodyExecutionClaims_bounds_and_rejects_claims", func(t *testing.T) {
		application := &App{}
		rapid.Check(t, func(t *rapid.T) {
			mode := rapid.IntRange(0, 3).Draw(t, "mode")
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Set("request_id", "prop-empty-body-check")

			switch mode {
			case 0:
				// Forbidden claim within agentEmptyBodyCheckMaxBytes -> rejected with HTTP 400.
				claimKey := rapid.SampledFrom(agentExecutionClaimKeys).Draw(t, "claimKey")
				valLen := rapid.IntRange(0, 256).Draw(t, "valLen")
				raw := fmt.Sprintf(`{%q:%q}`, claimKey, strings.Repeat("x", valLen))
				body := &countingReadCloser{r: strings.NewReader(raw)}
				req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/test", body)
				req.Header.Set("Content-Type", "application/json")
				c.Request = req
				ok := application.rejectEmptyAgentBodyExecutionClaims(c)
				if ok {
					t.Fatalf("expected forbidden claim %q to be rejected", claimKey)
				}
				if rec.Code != http.StatusBadRequest {
					t.Fatalf("status=%d want 400; body=%s", rec.Code, rec.Body.String())
				}
				if !strings.Contains(rec.Body.String(), claimKey) {
					t.Fatalf("error body %q missing claim key %q", rec.Body.String(), claimKey)
				}
			case 1:
				// Empty body or empty JSON object -> allowed.
				raw := rapid.SampledFrom([]string{"", "{}", "   {}  "}).Draw(t, "emptyRaw")
				req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/test", strings.NewReader(raw))
				req.Header.Set("Content-Type", "application/json")
				c.Request = req
				if !application.rejectEmptyAgentBodyExecutionClaims(c) {
					t.Fatalf("expected empty JSON %q to be allowed; status=%d body=%s", raw, rec.Code, rec.Body.String())
				}
			case 2:
				// Oversized JSON body (> agentEmptyBodyCheckMaxBytes) -> inspection bounded at agentEmptyBodyCheckMaxBytes+1.
				extra := rapid.IntRange(64, 16<<10).Draw(t, "extraBytes")
				raw := `{"pad":"` + strings.Repeat("z", agentEmptyBodyCheckMaxBytes+extra) + `"}`
				body := &countingReadCloser{r: strings.NewReader(raw)}
				req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/test", body)
				req.Header.Set("Content-Type", "application/json")
				c.Request = req
				_ = application.rejectEmptyAgentBodyExecutionClaims(c)
				if readBytes := body.n.Load(); readBytes > agentEmptyBodyCheckMaxBytes+1 {
					t.Fatalf("read %d bytes exceeding MaxBytesReader bound %d+1", readBytes, agentEmptyBodyCheckMaxBytes)
				}
			case 3:
				// Non-JSON content type -> body is never read and returns true.
				raw := `{"execution_run_ref":"ignored"}`
				body := &countingReadCloser{r: strings.NewReader(raw)}
				req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/test", body)
				req.Header.Set("Content-Type", "text/plain")
				c.Request = req
				if !application.rejectEmptyAgentBodyExecutionClaims(c) {
					t.Fatalf("non-JSON request rejected")
				}
				if body.n.Load() != 0 {
					t.Fatalf("non-JSON body read %d bytes, want 0", body.n.Load())
				}
			}
		})
	})
}

// Regression commits: 1ca578d95
func TestPropertyAgentAPIRunTokenBindingAndReadOnlySweepRoutes(t *testing.T) {
	allowlist := propReadOnlyAllowlistSet()
	allowedRouteList := make([]string, 0, len(allowlist))
	for k := range allowlist {
		allowedRouteList = append(allowedRouteList, k)
	}

	t.Run("readOnlySweepAllowedRoute_exact_allowlist_and_fullPath_precedence", func(t *testing.T) {
		methods := []string{
			http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodHead, http.MethodOptions,
		}
		disallowedPaths := []string{
			"/api/agent/v1/messages",
			"/api/agent/v1/direct-messages",
			"/api/agent/v1/documents",
			"/api/agent/v1/files/:documentId/body",
			"/api/agent/v1/rooms",
			"/api/agent/v1/tasks",
			"/api/agent/v1/routines/update",
			"/api/agent/v1/connectors/execute",
			"/api/agent/v1/skills/publish",
			"/api/agent/v1/agents/package/export",
			"/api/agent/v1/agents/package/import",
			"/api/agent/v1/computer/local-media/images/generations",
		}

		rapid.Check(t, func(t *rapid.T) {
			method := rapid.SampledFrom(methods).Draw(t, "method")
			var fullPath, rawPath string
			if rapid.Bool().Draw(t, "useAllowedFullPath") {
				pair := rapid.SampledFrom(allowedRouteList).Draw(t, "allowedPair")
				_, path, _ := strings.Cut(pair, " ")
				fullPath = path
			} else if rapid.Bool().Draw(t, "emptyFullPath") {
				fullPath = ""
			} else {
				fullPath = rapid.SampledFrom(disallowedPaths).Draw(t, "disallowedFull")
			}

			if rapid.Bool().Draw(t, "useAllowedRawPath") {
				pair := rapid.SampledFrom(allowedRouteList).Draw(t, "allowedRawPair")
				_, path, _ := strings.Cut(pair, " ")
				rawPath = path
			} else {
				rawPath = rapid.SampledFrom(disallowedPaths).Draw(t, "disallowedRaw")
			}

			got := readOnlySweepAllowedRoute(method, fullPath, rawPath)
			effectivePath := fullPath
			if effectivePath == "" {
				effectivePath = rawPath
			}
			_, want := allowlist[method+" "+effectivePath]
			if method != http.MethodGet && method != http.MethodPost && got {
				t.Fatalf("method %s must never be allowed in read_only_sweep (full=%q raw=%q)", method, fullPath, rawPath)
			}
			if got != want {
				t.Fatalf("readOnlySweepAllowedRoute(%q, %q, %q) = %v, want %v", method, fullPath, rawPath, got, want)
			}
		})
	})

	t.Run("signed_run_token_binds_context_ignores_spoofed_headers_and_enforces_read_only_sweep", func(t *testing.T) {
		signingKey := []byte("prop-test-run-token-signing-key!")
		wrongKey := []byte("wrong-run-token-signing-key-9999")
		application := &App{signingKey: signingKey}

		rapid.Check(t, func(t *rapid.T) {
			now := time.Now().UTC()
			policyMode := rapid.SampledFrom([]string{
				agentcredential.PolicyModeDefault,
				agentcredential.PolicyModeReadOnlySweep,
			}).Draw(t, "policyMode")

			var contextKind string
			if policyMode == agentcredential.PolicyModeReadOnlySweep {
				contextKind = rapid.SampledFrom([]string{
					agentcredential.ContextKindRoom,
					agentcredential.ContextKindTask,
					agentcredential.ContextKindDocument,
					agentcredential.ContextKindLookAround,
				}).Draw(t, "contextKind")
			} else {
				contextKind = rapid.SampledFrom([]string{
					agentcredential.ContextKindRoom,
					agentcredential.ContextKindTask,
					agentcredential.ContextKindDocument,
				}).Draw(t, "contextKind")
			}

			runID := "run_" + rapid.StringMatching(`[a-z0-9]{4,12}`).Draw(t, "runID")
			ctxID := "ctx_" + rapid.StringMatching(`[a-z0-9]{4,12}`).Draw(t, "ctxID")
			participantTaskID := ""
			if contextKind == agentcredential.ContextKindTask {
				participantTaskID = ctxID
			}

			claims := agentcredential.RunTokenClaims{
				JTI:                "run_token_" + rapid.StringMatching(`[a-z0-9]{6,12}`).Draw(t, "jti"),
				TenantID:           "tenant_" + rapid.StringMatching(`[a-z0-9]{3,8}`).Draw(t, "tenant"),
				AgentActorID:       "actor_" + rapid.StringMatching(`[a-z0-9]{3,8}`).Draw(t, "actor"),
				AgentID:            "agent_" + rapid.StringMatching(`[a-z0-9]{3,8}`).Draw(t, "agent"),
				RunID:              runID,
				ContextKind:        contextKind,
				ContextID:          ctxID,
				ParticipantTaskID:  participantTaskID,
				PolicyMode:         policyMode,
				ExternalNonOwner:   rapid.Bool().Draw(t, "externalNonOwner"),
				AssignmentRevision: rapid.Int64Range(0, 100).Draw(t, "rev"),
				IAT:                now.Unix(),
				EXP:                now.Add(10 * time.Minute).Unix(),
			}

			tokenValidity := rapid.IntRange(0, 3).Draw(t, "tokenValidity")
			var token string
			var err error
			switch tokenValidity {
			case 0:
				token, err = agentcredential.SignRunToken(signingKey, claims)
			case 1:
				claims.IAT = now.Add(-20 * time.Minute).Unix()
				claims.EXP = now.Add(-2 * time.Minute).Unix()
				token, err = agentcredential.SignRunToken(signingKey, claims)
			case 2:
				token, err = agentcredential.SignRunToken(wrongKey, claims)
			case 3:
				token = agentcredential.RunTokenPrefix + rapid.StringMatching(`[A-Za-z0-9._-]{1,32}`).Draw(t, "garbage")
			}
			if err != nil {
				t.Fatalf("SignRunToken: %v", err)
			}

			isAllowedRoute := rapid.Bool().Draw(t, "isAllowedRoute")
			var method, pattern, reqPath string
			if isAllowedRoute {
				chosen := rapid.SampledFrom([]struct{ m, p, u string }{
					{http.MethodGet, "/api/agent/v1/files", "/api/agent/v1/files"},
					{http.MethodPost, "/api/agent/v1/look-around/suggestions", "/api/agent/v1/look-around/suggestions"},
					{http.MethodPost, "/api/agent/v1/computer/herdr-core/call", "/api/agent/v1/computer/herdr-core/call"},
					{http.MethodPost, "/api/agent/v1/messages/read", "/api/agent/v1/messages/read"},
					{http.MethodGet, "/api/agent/v1/files/:documentId/content", "/api/agent/v1/files/doc_1/content"},
				}).Draw(t, "allowedRoute")
				method, pattern, reqPath = chosen.m, chosen.p, chosen.u
			} else {
				chosen := rapid.SampledFrom([]struct{ m, p, u string }{
					{http.MethodPost, "/api/agent/v1/messages", "/api/agent/v1/messages"},
					{http.MethodPost, "/api/agent/v1/documents", "/api/agent/v1/documents"},
					{http.MethodPut, "/api/agent/v1/look-around/config", "/api/agent/v1/look-around/config"},
					{http.MethodDelete, "/api/agent/v1/files/:documentId/content", "/api/agent/v1/files/doc_1/content"},
					{http.MethodPost, "/api/agent/v1/connectors/execute", "/api/agent/v1/connectors/execute"},
				}).Draw(t, "disallowedRoute")
				method, pattern, reqPath = chosen.m, chosen.p, chosen.u
			}

			handlerReached := false
			var observedTarget agentauth.Target
			var observedRunClaim string
			router := newAgentAPITargetRouter()
			router.Handle(method, pattern, application.agentAPITarget, func(c *gin.Context) {
				handlerReached = true
				observedTarget = agentauth.TargetFromContext(c.Request.Context())
				observedRunClaim = messagecreation.RunClaim(c.Request.Context())
				c.Status(http.StatusNoContent)
			})

			body := &countingReadCloser{r: strings.NewReader(`{"text":"hello"}`)}
			req := httptest.NewRequest(method, reqPath, body)
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+token)

			// Attach arbitrary spoofed headers (including malformed values) to prove they are ignored.
			if rapid.Bool().Draw(t, "spoofHeaders") {
				req.Header.Set("X-TeamHub-Context-Kind", rapid.SampledFrom([]string{"room", "task", "agent", "evil", ""}).Draw(t, "spoofKind"))
				req.Header.Set("X-TeamHub-Context-Id", rapid.StringMatching(`[a-z0-9 _]{0,20}`).Draw(t, "spoofCtxID"))
				req.Header.Set("X-TeamHub-Run-Id", rapid.StringMatching(`[a-z0-9 _]{0,20}`).Draw(t, "spoofRunID"))
			}

			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)

			if body.n.Load() != 0 {
				t.Fatalf("agentAPITarget consumed %d body bytes, want 0", body.n.Load())
			}

			if tokenValidity != 0 {
				if rec.Code != http.StatusUnauthorized || handlerReached {
					t.Fatalf("invalid run token (kind=%d): status=%d reached=%v, want 401 & false", tokenValidity, rec.Code, handlerReached)
				}
				return
			}

			if policyMode == agentcredential.PolicyModeReadOnlySweep && !isAllowedRoute {
				if rec.Code != http.StatusForbidden || handlerReached {
					t.Fatalf("disallowed read_only_sweep route %s %s: status=%d reached=%v, want 403 & false", method, pattern, rec.Code, handlerReached)
				}
				return
			}

			if rec.Code != http.StatusNoContent || !handlerReached {
				t.Fatalf("valid run token on %s %s (policy=%s): status=%d reached=%v body=%s", method, pattern, policyMode, rec.Code, handlerReached, rec.Body.String())
			}
			wantTarget := agentauth.Target{Kind: contextKind, ID: ctxID}
			if observedTarget != wantTarget {
				t.Fatalf("target=%+v want %+v", observedTarget, wantTarget)
			}
			if observedRunClaim != runID {
				t.Fatalf("runClaim=%q want %q", observedRunClaim, runID)
			}
		})
	})
}

// Regression commits: f23c1e169
func TestPropertyLocalAiLabJSONBoundsAndGlossaryValidation(t *testing.T) {

	// Shared 1 MiB + 16 KiB base buffer to avoid per-iteration megabyte allocations.
	bigPad := strings.Repeat("a", (1<<20)+16384)
	application := newLocalAiLabTestApp("", "")
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_1": {
			ComputerID: "comp_1",
			Status:     "offline",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	t.Run("decodeLocalAiLabJSON_413_vs_400_determinism", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			kind := rapid.IntRange(0, 3).Draw(t, "kind")
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Set("request_id", "prop-local-ai-json")

			var dst struct {
				Enabled bool   `json:"enabled"`
				Label   string `json:"label"`
			}

			switch kind {
			case 0:
				// Oversized JSON (> 1 MiB) -> HTTP 413 PAYLOAD_TOO_LARGE.
				extra := rapid.IntRange(1, 8192).Draw(t, "extra")
				body := `{"label":"` + bigPad[:(1<<20)+extra] + `"}`
				c.Request = httptest.NewRequest(http.MethodPut, "/v0/local-computers/comp_1/compute-mesh/game-mode", strings.NewReader(body))
				c.Request.Header.Set("Content-Type", "application/json")
				if application.decodeLocalAiLabJSON(c, &dst, "bad json") {
					t.Fatal("oversized body unexpectedly accepted")
				}
				if rec.Code != http.StatusRequestEntityTooLarge {
					t.Fatalf("oversized status=%d want 413; body=%s", rec.Code, rec.Body.String())
				}
				if !strings.Contains(rec.Body.String(), `"PAYLOAD_TOO_LARGE"`) {
					t.Fatalf("oversized body=%s missing PAYLOAD_TOO_LARGE", rec.Body.String())
				}
			case 1:
				// Malformed JSON, unknown field, trailing tokens, or nil body -> HTTP 400 INVALID_REQUEST.
				malformed := rapid.SampledFrom([]string{
					"",
					"{",
					`{"enabled":true}{"enabled":false}`,
					`{"unknown_field":1}`,
					`{"enabled":"not_a_bool"}`,
					`[]`,
				}).Draw(t, "malformed")
				var reader io.Reader
				if malformed != "" {
					reader = strings.NewReader(malformed)
				}
				req := httptest.NewRequest(http.MethodPut, "/v0/local-computers/comp_1/compute-mesh/game-mode", reader)
				if malformed == "" {
					req.Body = nil
				}
				c.Request = req
				if application.decodeLocalAiLabJSON(c, &dst, "bad json") {
					t.Fatalf("malformed body %q unexpectedly accepted", malformed)
				}
				if rec.Code != http.StatusBadRequest {
					t.Fatalf("malformed status=%d want 400; body=%s", rec.Code, rec.Body.String())
				}
				if !strings.Contains(rec.Body.String(), `"INVALID_REQUEST"`) {
					t.Fatalf("malformed body=%s missing INVALID_REQUEST", rec.Body.String())
				}
			case 2:
				// Valid JSON within limit -> succeeds.
				wantEnabled := rapid.Bool().Draw(t, "enabled")
				wantLabel := rapid.StringMatching(`[A-Za-z0-9 _-]{0,64}`).Draw(t, "label")
				raw, err := json.Marshal(map[string]any{"enabled": wantEnabled, "label": wantLabel})
				if err != nil {
					t.Fatal(err)
				}
				c.Request = httptest.NewRequest(http.MethodPut, "/v0/local-computers/comp_1/compute-mesh/game-mode", bytes.NewReader(raw))
				if !application.decodeLocalAiLabJSON(c, &dst, "bad json") {
					t.Fatalf("valid JSON rejected: status=%d body=%s", rec.Code, rec.Body.String())
				}
				if dst.Enabled != wantEnabled || dst.Label != wantLabel {
					t.Fatalf("decoded=%+v want enabled=%v label=%q", dst, wantEnabled, wantLabel)
				}
			case 3:
				// writeLocalAiLabSaveError maps wrapped ErrInvalidInput -> 400 INVALID_REQUEST, other errors -> 500.
				isInvalid := rapid.Bool().Draw(t, "isInvalid")
				detail := rapid.StringMatching(`[a-z0-9 ]{1,32}`).Draw(t, "detail")
				c.Request = httptest.NewRequest(http.MethodPut, "/v0/test", nil)
				if isInvalid {
					application.writeLocalAiLabSaveError(c, "save test", fmt.Errorf("%w: %s", localailab.ErrInvalidInput, detail))
					if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), `"INVALID_REQUEST"`) {
						t.Fatalf("ErrInvalidInput status=%d body=%s, want 400 INVALID_REQUEST", rec.Code, rec.Body.String())
					}
				} else {
					application.writeLocalAiLabSaveError(c, "save test", errors.New(detail))
					if rec.Code != http.StatusInternalServerError || !strings.Contains(rec.Body.String(), `"INTERNAL_ERROR"`) {
						t.Fatalf("other err status=%d body=%s, want 500 INTERNAL_ERROR", rec.Code, rec.Body.String())
					}
				}
			}
		})
	})

	t.Run("updatePrivacyRouterGlossary_count_and_input_validation_never_500", func(t *testing.T) {
		prParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_1"}}
		rapid.Check(t, func(t *rapid.T) {
			scenario := rapid.IntRange(0, 2).Draw(t, "scenario")
			var entries []map[string]any
			switch scenario {
			case 0:
				// Exceeds localailab.MaxGlossaryEntries (stays well under 1 MiB JSON).
				count := localailab.MaxGlossaryEntries + rapid.IntRange(1, 64).Draw(t, "excess")
				entries = make([]map[string]any, count)
				for i := range count {
					entries[i] = map[string]any{"term": "t", "category": "CUSTOM"}
				}
			case 1:
				// Within count limit but violates localailab.SavePrivacyRouterConfig validation (empty term/category or >256 term).
				count := rapid.IntRange(1, 5).Draw(t, "badCount")
				entries = make([]map[string]any, count)
				for i := range count {
					entries[i] = map[string]any{"term": "valid", "category": "CUSTOM"}
				}
				badIdx := rapid.IntRange(0, count-1).Draw(t, "badIdx")
				switch rapid.IntRange(0, 2).Draw(t, "badKind") {
				case 0:
					entries[badIdx]["term"] = "   "
				case 1:
					entries[badIdx]["category"] = ""
				case 2:
					entries[badIdx]["term"] = strings.Repeat("x", 260)
				}
			case 2:
				// Valid glossary entries -> 200 OK.
				count := rapid.IntRange(0, 8).Draw(t, "validCount")
				entries = make([]map[string]any, count)
				for i := range count {
					entries[i] = map[string]any{
						"term":     "Term_" + strconv.Itoa(i),
						"category": "PROJECT_CODENAME",
					}
				}
			}

			c, rec := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_1/privacy-router/glossary", map[string]any{"entries": entries}, prParams)
			application.updatePrivacyRouterGlossary(c)
			if scenario == 2 {
				if rec.Code != http.StatusOK {
					t.Fatalf("valid glossary status=%d want 200; body=%s", rec.Code, rec.Body.String())
				}
				return
			}
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("invalid glossary (scenario=%d) status=%d want 400 (never 500); body=%s", scenario, rec.Code, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), `"INVALID_REQUEST"`) {
				t.Fatalf("invalid glossary body=%s missing INVALID_REQUEST", rec.Body.String())
			}
		})
	})
}

// Regression commits: a8b03f40c
func TestPropertyLocalAiLabAudioProxyNoSniffAndByteCap(t *testing.T) {

	const maxProxyAudioBytes = 24 << 20

	var mu sync.Mutex
	var nextContentType string
	var nextDeclaredLen int64
	var nextBody []byte
	var nextStatus int
	var nextChunkedOverCap bool

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		ct := nextContentType
		declLen := nextDeclaredLen
		body := nextBody
		status := nextStatus
		chunkedOverCap := nextChunkedOverCap
		mu.Unlock()

		w.Header().Set("Content-Type", ct)
		if chunkedOverCap {
			w.WriteHeader(http.StatusOK)
			flusher, _ := w.(http.Flusher)
			chunk := bytes.Repeat([]byte{0x5a}, 64<<10)
			written := 0
			target := maxProxyAudioBytes + (128 << 10)
			for written < target {
				n, err := w.Write(chunk)
				written += n
				if err != nil {
					return
				}
				if flusher != nil && written%(1<<20) == 0 {
					flusher.Flush()
				}
			}
			return
		}
		if declLen > 0 {
			w.Header().Set("Content-Length", strconv.FormatInt(declLen, 10))
			w.WriteHeader(status)
			return
		}
		w.WriteHeader(status)
		_, _ = w.Write(body)
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "audio-proxy-secret")
	engine := gin.New()
	engine.Use(func(c *gin.Context) {
		c.Set("request_id", "prop-audio-proxy")
		c.Next()
	})
	engine.GET("/v1/voice-companion/*rest", func(c *gin.Context) {
		application.proxyNodeServicesPath(c, "/v1/voice-companion", "/v1/voice-companion", 5*time.Second)
	})

	audioTypes := []string{
		"audio/wav",
		"audio/mpeg",
		"audio/ogg",
		"AUDIO/FLAC",
		"  audio/webm; codecs=opus ",
		"application/octet-stream",
		"Application/Octet-Stream",
	}

	rapid.Check(t, func(t *rapid.T) {
		ct := rapid.SampledFrom(audioTypes).Draw(t, "contentType")
		oversized := rapid.Bool().Draw(t, "oversized")
		status := rapid.SampledFrom([]int{http.StatusOK, http.StatusPartialContent}).Draw(t, "status")
		var payload []byte
		var declLen int64
		if oversized {
			declLen = int64(maxProxyAudioBytes) + rapid.Int64Range(1, 32<<20).Draw(t, "excessBytes")
		} else {
			payload = rapid.SliceOfN(rapid.Byte(), 0, 2048).Draw(t, "payload")
		}

		mu.Lock()
		nextContentType = ct
		nextDeclaredLen = declLen
		nextBody = payload
		nextStatus = status
		nextChunkedOverCap = false
		mu.Unlock()

		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/v1/voice-companion/briefings/b1/audio", nil)
		engine.ServeHTTP(rec, req)

		if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
			t.Fatalf("X-Content-Type-Options=%q want nosniff (oversized=%v ct=%q)", got, oversized, ct)
		}
		if oversized {
			if rec.Code != http.StatusBadGateway {
				t.Fatalf("oversized Content-Length=%d status=%d want 502; body=%s", declLen, rec.Code, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), `"UPSTREAM_PAYLOAD_TOO_LARGE"`) {
				t.Fatalf("oversized body=%s missing UPSTREAM_PAYLOAD_TOO_LARGE", rec.Body.String())
			}
			return
		}
		if rec.Code != status {
			t.Fatalf("audio proxy status=%d want %d", rec.Code, status)
		}
		if !bytes.Equal(rec.Body.Bytes(), payload) {
			t.Fatalf("audio payload mismatch: got %d bytes want %d bytes", rec.Body.Len(), len(payload))
		}
	})

	// Verify chunked (unknown Content-Length) upstream audio stream is hard-capped at 24 MiB.
	mu.Lock()
	nextContentType = "audio/wav"
	nextDeclaredLen = 0
	nextBody = nil
	nextStatus = http.StatusOK
	nextChunkedOverCap = true
	mu.Unlock()

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/v1/voice-companion/briefings/chunked/audio", nil)
	engine.ServeHTTP(rec, req)
	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("chunked X-Content-Type-Options=%q want nosniff", got)
	}
	if rec.Body.Len() > maxProxyAudioBytes {
		t.Fatalf("chunked audio streamed %d bytes, exceeding hard cap %d", rec.Body.Len(), maxProxyAudioBytes)
	}
}

// Regression commits: b17cca3ad
func TestPropertyLocalAiLabUpstreamURLGuardAndNoRedirects(t *testing.T) {
	t.Run("isSafeLocalAiPathSegment_exact_character_and_traversal_rules", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			var seg string
			switch rapid.IntRange(0, 3).Draw(t, "kind") {
			case 0:
				seg = rapid.String().Draw(t, "arbitrary")
			case 1:
				seg = rapid.SampledFrom([]string{"", ".", "..", "a..b", "..hidden", "a/b", `a\b`, "a?b", "a#b", "a\x00b", "a\x1fb", "a\x7fb"}).Draw(t, "knownBad")
			case 2:
				seg = rapid.StringMatching(`[A-Za-z0-9_-]{1,32}`).Draw(t, "knownSafe")
			case 3:
				prefix := rapid.StringMatching(`[a-z]{0,8}`).Draw(t, "p")
				badByte := rapid.SampledFrom([]byte{0x00, 0x0a, 0x0d, 0x1f, 0x7f, '?', '#', '\\', '/'}).Draw(t, "badByte")
				suffix := rapid.StringMatching(`[a-z]{0,8}`).Draw(t, "s")
				seg = prefix + string([]byte{badByte}) + suffix
			}

			got := isSafeLocalAiPathSegment(seg)
			want := seg != "" && seg != "." && seg != ".." && !strings.Contains(seg, "..")
			for i := 0; want && i < len(seg); i++ {
				ch := seg[i]
				if ch < 0x20 || ch == 0x7f || ch == '?' || ch == '#' || ch == '\\' || ch == '/' {
					want = false
				}
			}
			if got != want {
				t.Fatalf("isSafeLocalAiPathSegment(%q) = %v, want %v", seg, got, want)
			}
		})
	})

	t.Run("buildSafeNodeServicesURL_blocks_encoded_traversal_delimiters_and_keeps_prefix", func(t *testing.T) {
		baseURL := "http://127.0.0.1:8090"
		publicPrefix := "/v0/local-arena"
		upstreamPrefix := "/internal/v1/local-arena"

		badEncodings := []string{
			"%2e", "%2E", "%2f", "%2F", "%5c", "%5C", "%3f", "%3F", "%23",
			"%00", "%0a", "%0A", "%0d", "%0D", "%1f", "%1F", "%7f", "%7F",
		}

		rapid.Check(t, func(t *rapid.T) {
			mode := rapid.IntRange(0, 5).Draw(t, "mode")
			switch mode {
			case 0:
				// Valid segments and safe query stay strictly under baseURL + upstreamPrefix.
				segCount := rapid.IntRange(0, 4).Draw(t, "segCount")
				segs := make([]string, segCount)
				for i := range segCount {
					segs[i] = rapid.StringMatching(`[A-Za-z0-9_-]{1,16}`).Draw(t, fmt.Sprintf("seg_%d", i))
				}
				suffix := ""
				if len(segs) > 0 {
					suffix = "/" + strings.Join(segs, "/")
				}
				q := ""
				if rapid.Bool().Draw(t, "withQuery") {
					q = "k=" + rapid.StringMatching(`[A-Za-z0-9_-]{1,12}`).Draw(t, "qval")
				}
				reqURL := publicPrefix + suffix
				if q != "" {
					reqURL += "?" + q
				}
				req := httptest.NewRequest(http.MethodGet, reqURL, nil)
				out, err := buildSafeNodeServicesURL(baseURL, publicPrefix, upstreamPrefix, req)
				if err != nil {
					t.Fatalf("valid path %q rejected: %v", reqURL, err)
				}
				parsed, err := url.Parse(out)
				if err != nil {
					t.Fatalf("parse output %q: %v", out, err)
				}
				if parsed.Scheme != "http" || parsed.Host != "127.0.0.1:8090" {
					t.Fatalf("unexpected scheme/host in %q", out)
				}
				if parsed.Path != upstreamPrefix && !strings.HasPrefix(parsed.Path, upstreamPrefix+"/") {
					t.Fatalf("output path %q escaped prefix %q", parsed.Path, upstreamPrefix)
				}
				if parsed.RawQuery != q {
					t.Fatalf("query mismatch: got %q want %q", parsed.RawQuery, q)
				}
			case 1:
				// Percent-encoded traversal/delimiter/control byte in RequestURI or RawPath must fail.
				enc := rapid.SampledFrom(badEncodings).Draw(t, "enc")
				stem := rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, "stem")
				req := &http.Request{
					Method:     http.MethodGet,
					RequestURI: publicPrefix + "/" + stem + enc + "tail",
					URL: &url.URL{
						Path:    publicPrefix + "/" + stem + "x",
						RawPath: publicPrefix + "/" + stem + enc + "tail",
					},
				}
				if out, err := buildSafeNodeServicesURL(baseURL, publicPrefix, upstreamPrefix, req); err == nil {
					t.Fatalf("encoded payload %q accepted -> %q", req.RequestURI, out)
				}
			case 2:
				// Raw traversal segments '.', '..', backslash, or double slash must fail.
				badSuffix := rapid.SampledFrom([]string{
					"/.",
					"/..",
					"/a/../b",
					"/a//b",
					`/a\b`,
					"/a..b",
					"/a#frag",
				}).Draw(t, "badSuffix")
				req := &http.Request{
					Method: http.MethodGet,
					URL:    &url.URL{Path: publicPrefix + badSuffix},
				}
				if out, err := buildSafeNodeServicesURL(baseURL, publicPrefix, upstreamPrefix, req); err == nil {
					t.Fatalf("unsafe suffix %q accepted -> %q", badSuffix, out)
				}
			case 3:
				// Prefix mismatch (including sibling prefix like /v0/local-arena-evil) must fail.
				badPath := rapid.SampledFrom([]string{
					"/v0/local-arena-evil/x",
					"/v0/other/x",
					"/internal/v1/local-arena",
					"/",
					"",
				}).Draw(t, "badPath")
				req := &http.Request{
					Method: http.MethodGet,
					URL:    &url.URL{Path: badPath},
				}
				if out, err := buildSafeNodeServicesURL(baseURL, publicPrefix, upstreamPrefix, req); err == nil {
					t.Fatalf("mismatched prefix %q accepted -> %q", badPath, out)
				}
			case 4:
				// Unsafe base URL (non-http/https, userinfo, query, fragment, empty host) must fail.
				badBase := rapid.SampledFrom([]string{
					"",
					"ftp://127.0.0.1:8090",
					"http://user:pass@127.0.0.1:8090",
					"http://127.0.0.1:8090?a=1",
					"http://127.0.0.1:8090#frag",
					"http://",
				}).Draw(t, "badBase")
				req := httptest.NewRequest(http.MethodGet, publicPrefix+"/ok", nil)
				if out, err := buildSafeNodeServicesURL(badBase, publicPrefix, upstreamPrefix, req); err == nil {
					t.Fatalf("invalid baseURL %q accepted -> %q", badBase, out)
				}
			case 5:
				// Control character or '#' in RawQuery must fail.
				badQChar := rapid.SampledFrom([]byte{0x00, 0x0a, 0x0d, 0x1f, 0x7f, '#'}).Draw(t, "badQChar")
				req := &http.Request{
					Method: http.MethodGet,
					URL: &url.URL{
						Path:     publicPrefix + "/ok",
						RawQuery: "a=1" + string([]byte{badQChar}) + "2",
					},
				}
				if out, err := buildSafeNodeServicesURL(baseURL, publicPrefix, upstreamPrefix, req); err == nil {
					t.Fatalf("unsafe RawQuery accepted -> %q", out)
				}
			}
		})
	})

	t.Run("newLocalAiHTTPClient_always_refuses_redirects", func(t *testing.T) {
		var targetHits atomic.Int32
		targetSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			targetHits.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		defer targetSrv.Close()

		var redirectCode atomic.Int32
		redirectCode.Store(http.StatusFound)
		redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, targetSrv.URL+"/exfil", int(redirectCode.Load()))
		}))
		defer redirectSrv.Close()

		rapid.Check(t, func(t *rapid.T) {
			timeout := time.Duration(rapid.IntRange(100, 5000).Draw(t, "timeoutMs")) * time.Millisecond
			client := newLocalAiHTTPClient(timeout)
			if client.CheckRedirect == nil {
				t.Fatal("CheckRedirect must not be nil")
			}
			// Direct CheckRedirect invariant for arbitrary request URLs.
			dummyReq := httptest.NewRequest(http.MethodGet, "http://example.invalid/"+rapid.StringMatching(`[a-z]{1,8}`).Draw(t, "p"), nil)
			if err := client.CheckRedirect(dummyReq, nil); !errors.Is(err, errLocalAiRedirectsDisabled) {
				t.Fatalf("CheckRedirect err=%v want %v", err, errLocalAiRedirectsDisabled)
			}

			// Real HTTP redirect refusal across 301/302/303/307/308.
			code := rapid.SampledFrom([]int{
				http.StatusMovedPermanently,
				http.StatusFound,
				http.StatusSeeOther,
				http.StatusTemporaryRedirect,
				http.StatusPermanentRedirect,
			}).Draw(t, "redirectCode")
			redirectCode.Store(int32(code))
			resp, err := client.Get(redirectSrv.URL + "/probe")
			if resp != nil && resp.Body != nil {
				_ = resp.Body.Close()
			}
			if !errors.Is(err, errLocalAiRedirectsDisabled) {
				t.Fatalf("redirect %d err=%v want %v", code, err, errLocalAiRedirectsDisabled)
			}
			if hits := targetHits.Load(); hits != 0 {
				t.Fatalf("redirect target hit %d times, want 0", hits)
			}
		})
	})
}

// Regression commits: b17cca3ad
func TestPropertyLocalAiLabHostOwnerAndComputerOwnershipAuthz(t *testing.T) {

	application := newLocalAiLabTestApp("", "")
	var computers map[string]agentruntimestate.LocalComputer
	var ownerAccountID string
	var ownerLookupErr error

	prevComp := lookupLocalAiComputer
	prevOwner := lookupLocalAiHostOwnerAccount
	lookupLocalAiComputer = func(_ context.Context, _ *App, computerID string) (agentruntimestate.LocalComputer, error) {
		if computers == nil {
			return agentruntimestate.LocalComputer{}, errLocalAiComputersUnavailable
		}
		comp, ok := computers[computerID]
		if !ok {
			return agentruntimestate.LocalComputer{}, agentruntimestate.ErrNotFound
		}
		return comp, nil
	}
	lookupLocalAiHostOwnerAccount = func(_ context.Context, _ *App) (string, error) {
		if ownerLookupErr != nil {
			return "", ownerLookupErr
		}
		return ownerAccountID, nil
	}
	t.Cleanup(func() {
		lookupLocalAiComputer = prevComp
		lookupLocalAiHostOwnerAccount = prevOwner
	})

	t.Run("isLocalAiLabHostOwner_and_requireLocalAiLabHostOwner", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			ownerAccountID = rapid.SampledFrom([]string{"", "acct_owner", "acct_other", rapid.StringMatching(`acct_[a-z0-9]{1,12}`).Draw(t, "ownerRand")}).Draw(t, "ownerAcct")
			callerAcct := rapid.SampledFrom([]string{"", ownerAccountID, "acct_attacker", ownerAccountID + "x"}).Draw(t, "callerAcct")
			callerActor := rapid.SampledFrom([]string{"", "actor_1"}).Draw(t, "callerActor")
			callerTenant := rapid.SampledFrom([]string{"", "tenant_1"}).Draw(t, "callerTenant")
			errKind := rapid.IntRange(0, 3).Draw(t, "errKind")
			switch errKind {
			case 0:
				ownerLookupErr = nil
			case 1:
				ownerLookupErr = errLocalAiHostOwnerUnavailable
			case 2:
				ownerLookupErr = pgx.ErrNoRows
			case 3:
				ownerLookupErr = errors.New("unexpected db error")
			}

			sess := localAiTestSessionFor(callerAcct, callerActor, callerTenant)
			c1, _ := localAiTestContextWithSession(http.MethodGet, "/v0/test", nil, nil, sess)
			isOwner, err := application.isLocalAiLabHostOwner(c1)

			sessionComplete := callerAcct != "" && callerActor != "" && callerTenant != ""
			if !sessionComplete {
				if isOwner || err != nil {
					t.Fatalf("incomplete session got (%v, %v), want (false, nil)", isOwner, err)
				}
			} else if ownerLookupErr != nil {
				if isOwner || !errors.Is(err, ownerLookupErr) {
					t.Fatalf("lookup err got (%v, %v), want (false, %v)", isOwner, err, ownerLookupErr)
				}
			} else {
				wantOwner := ownerAccountID != "" && callerAcct == ownerAccountID
				if err != nil || isOwner != wantOwner {
					t.Fatalf("caller=%q owner=%q got (%v, %v), want (%v, nil)", callerAcct, ownerAccountID, isOwner, err, wantOwner)
				}
			}

			c2, rec2 := localAiTestContextWithSession(http.MethodGet, "/v0/test", nil, nil, sess)
			allowed := application.requireLocalAiLabHostOwner(c2)
			switch {
			case !sessionComplete:
				if allowed || rec2.Code != http.StatusUnauthorized {
					t.Fatalf("incomplete session: allowed=%v status=%d want false & 401", allowed, rec2.Code)
				}
			case errKind == 3:
				if allowed || rec2.Code != http.StatusInternalServerError {
					t.Fatalf("unexpected err: allowed=%v status=%d want false & 500", allowed, rec2.Code)
				}
			case errKind == 1 || errKind == 2 || ownerAccountID == "" || callerAcct != ownerAccountID:
				if allowed || rec2.Code != http.StatusForbidden {
					t.Fatalf("non-owner/unavailable: allowed=%v status=%d want false & 403", allowed, rec2.Code)
				}
			default:
				if !allowed {
					t.Fatalf("host owner denied: status=%d body=%s", rec2.Code, rec2.Body.String())
				}
			}
		})
	})

	t.Run("authorizeOwnedLocalComputer_fails_closed", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			callerTenant := rapid.SampledFrom([]string{"", "tenant_a", "tenant_b"}).Draw(t, "callerTenant")
			callerActor := rapid.SampledFrom([]string{"", "actor_a", "actor_b"}).Draw(t, "callerActor")
			paramTenant := rapid.SampledFrom([]string{"", callerTenant, "tenant_other"}).Draw(t, "paramTenant")
			compID := rapid.SampledFrom([]string{"", "  ", "..", "a/b", "comp_ok", "comp_missing", "comp_removed", "comp_other_tenant", "comp_other_owner"}).Draw(t, "compID")

			now := time.Now()
			computers = map[string]agentruntimestate.LocalComputer{
				"comp_ok": {
					ComputerID: "comp_ok",
					Status:     "online",
					LastSeenAt: &now,
					Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_a", OwnerActorID: "actor_a"},
				},
				"comp_removed": {
					ComputerID: "comp_removed",
					Status:     "removed",
					Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_a", OwnerActorID: "actor_a"},
				},
				"comp_other_tenant": {
					ComputerID: "comp_other_tenant",
					Status:     "online",
					Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_b", OwnerActorID: "actor_a"},
				},
				"comp_other_owner": {
					ComputerID: "comp_other_owner",
					Status:     "online",
					Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_a", OwnerActorID: "actor_b"},
				},
			}
			if rapid.Bool().Draw(t, "computersUnavailable") {
				computers = nil
			}

			sess := localAiTestSessionFor("acct_1", callerActor, callerTenant)
			c, rec := localAiTestContextWithSession(http.MethodGet, "/v0/test", nil, nil, sess)
			gotComp, _, ok := application.authorizeOwnedLocalComputer(c, paramTenant, compID)

			trimmedID := strings.TrimSpace(compID)
			expectedTenant := paramTenant
			if expectedTenant == "" {
				expectedTenant = callerTenant
			}

			shouldSucceed := isSafeLocalAiPathSegment(trimmedID) &&
				callerActor != "" && callerTenant != "" &&
				expectedTenant == callerTenant &&
				computers != nil
			if shouldSucceed {
				comp, exists := computers[trimmedID]
				shouldSucceed = exists && comp.Status != "removed" &&
					comp.Owner.TenantID == expectedTenant &&
					comp.Owner.OwnerActorID == callerActor
			}

			if ok != shouldSucceed {
				t.Fatalf("authorizeOwnedLocalComputer(tenant=%q comp=%q caller=%s/%s unavail=%v) ok=%v status=%d want %v",
					paramTenant, compID, callerTenant, callerActor, computers == nil, ok, rec.Code, shouldSucceed)
			}
			if ok && gotComp.ComputerID != trimmedID {
				t.Fatalf("returned ComputerID=%q want %q", gotComp.ComputerID, trimmedID)
			}
			if !ok && rec.Code < 400 {
				t.Fatalf("failed authorization wrote non-error status %d", rec.Code)
			}
		})
	})
}

// Regression commits: a3ac379f7
func TestPropertyAgentCLIPackageSelfExportAndExternalNonOwnerGate(t *testing.T) {

	built, err := agentpackage.BuildArchive(agentpackage.ExportSource{
		Name:         "Self Export Bot",
		SoulMarkdown: "Export only self.",
	})
	if err != nil {
		t.Fatalf("BuildArchive: %v", err)
	}

	t.Run("rejectExternalNonOwnerAgentContext_fails_closed", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			resolverErr := rapid.Bool().Draw(t, "resolverErr")
			extNonOwner := rapid.Bool().Draw(t, "extNonOwner")

			var stubErr error
			if resolverErr {
				stubErr = errors.New(rapid.StringMatching(`[a-z ]{1,24}`).Draw(t, "errMsg"))
			}
			application := &App{
				logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
				externalAttribution: stubExternalAttribution{
					attr: agentconnectedapps.ExternalAttribution{ExternalNonOwner: extNonOwner},
					err:  stubErr,
				},
			}
			auth := agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:     "tenant_1",
					AgentActorID: "actor_agent_1",
				},
				RoomID: "room_1",
			}

			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Set("request_id", "prop-ext-attr")
			c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/package/export", nil)

			rejected := application.rejectExternalNonOwnerAgentContext(c, auth, exportAgentPackageAction)
			switch {
			case resolverErr:
				if !rejected || rec.Code != http.StatusServiceUnavailable {
					t.Fatalf("resolver error: rejected=%v status=%d want true & 503", rejected, rec.Code)
				}
			case extNonOwner:
				if !rejected || rec.Code != http.StatusForbidden {
					t.Fatalf("external non-owner: rejected=%v status=%d want true & 403", rejected, rec.Code)
				}
			default:
				if rejected {
					t.Fatalf("clean attribution rejected: status=%d body=%s", rec.Code, rec.Body.String())
				}
			}
		})
	})

	t.Run("exportAgentCliPackage_self_only_and_external_isolation", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			callerActorID := "actor_" + rapid.StringMatching(`[a-z0-9]{3,10}`).Draw(t, "callerActor")
			tokenTainted := rapid.Bool().Draw(t, "tokenTainted")
			resolverTainted := rapid.Bool().Draw(t, "resolverTainted")
			resolverFailed := rapid.Bool().Draw(t, "resolverFailed")

			actorChoice := rapid.IntRange(0, 3).Draw(t, "actorChoice")
			var reqPayload map[string]any
			var requestedActor string
			switch actorChoice {
			case 0:
				reqPayload = map[string]any{}
			case 1:
				spaces := strings.Repeat(" ", rapid.IntRange(0, 4).Draw(t, "spaces"))
				reqPayload = map[string]any{"actor_id": spaces}
			case 2:
				pad := strings.Repeat(" ", rapid.IntRange(0, 3).Draw(t, "selfPad"))
				requestedActor = callerActorID
				reqPayload = map[string]any{"actor_id": pad + callerActorID + pad}
			case 3:
				other := "actor_" + rapid.StringMatching(`[a-z0-9]{3,10}`).Draw(t, "otherActor")
				if other == callerActorID {
					other += "_peer"
				}
				pad := strings.Repeat(" ", rapid.IntRange(0, 3).Draw(t, "otherPad"))
				requestedActor = other
				reqPayload = map[string]any{"actor_id": pad + other + pad}
			}

			var stubErr error
			if resolverFailed {
				stubErr = errors.New("resolver down")
			}
			pkgSvc := &stubAgentPackageService{exportResult: built}
			auth := agentauth.Authorization{
				Principal: &agentcredential.Principal{
					TenantID:       "tenant_1",
					AgentID:        "agent_1",
					AgentActorID:   callerActorID,
					AgentType:      "general",
					SponsorActorID: "actor_sponsor_1",
				},
				RoomID: "room_1",
				ExternalAttribution: agentauth.ExternalAttribution{
					ExternalNonOwner: tokenTainted,
				},
			}
			application := &App{
				logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
				agentAuth:     stubConnectorAuthorizer{auth: auth},
				agentPackages: pkgSvc,
				externalAttribution: stubExternalAttribution{
					attr: agentconnectedapps.ExternalAttribution{ExternalNonOwner: resolverTainted},
					err:  stubErr,
				},
			}

			encoded, err := json.Marshal(reqPayload)
			if err != nil {
				t.Fatal(err)
			}
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Set("request_id", "prop-export-self")
			req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/package/export", bytes.NewReader(encoded))
			req.Header.Set("Authorization", "Bearer th_agent_test")
			req.Header.Set("Content-Type", "application/json")
			c.Request = req

			application.exportAgentCliPackage(c)

			switch {
			case tokenTainted:
				if rec.Code != http.StatusForbidden || len(pkgSvc.exportCalls) != 0 {
					t.Fatalf("tokenTainted: status=%d calls=%v want 403 & 0 calls", rec.Code, pkgSvc.exportCalls)
				}
				propAssertAgentAPIError(t, rec, api.AgentApiErrorCodeOperationForbidden)
			case resolverFailed:
				if rec.Code != http.StatusServiceUnavailable || len(pkgSvc.exportCalls) != 0 {
					t.Fatalf("resolverFailed: status=%d calls=%v want 503 & 0 calls", rec.Code, pkgSvc.exportCalls)
				}
				propAssertAgentAPIError(t, rec, api.AgentApiErrorCodeDependencyUnavailable)
			case resolverTainted:
				if rec.Code != http.StatusForbidden || len(pkgSvc.exportCalls) != 0 {
					t.Fatalf("resolverTainted: status=%d calls=%v want 403 & 0 calls", rec.Code, pkgSvc.exportCalls)
				}
				propAssertAgentAPIError(t, rec, api.AgentApiErrorCodeOperationForbidden)
			case requestedActor != "" && requestedActor != callerActorID:
				if rec.Code != http.StatusForbidden || len(pkgSvc.exportCalls) != 0 {
					t.Fatalf("cross-agent actor=%q caller=%q: status=%d calls=%v want 403 & 0 calls", requestedActor, callerActorID, rec.Code, pkgSvc.exportCalls)
				}
				propAssertAgentAPIError(t, rec, api.AgentApiErrorCodeForbidden)
			default:
				if rec.Code != http.StatusOK || len(pkgSvc.exportCalls) != 1 || pkgSvc.exportCalls[0] != callerActorID {
					t.Fatalf("self-export failed: status=%d calls=%v want 200 & [%s]", rec.Code, pkgSvc.exportCalls, callerActorID)
				}
			}
		})
	})
}

// Regression commits: d86243563
func TestPropertyDirectGoogleActiveAnotherMeOnlyGate(t *testing.T) {
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)

	repo := directgoogle.NewMemoryRepository()
	repo.GrantMember("tenant_prop", "acct_owner")

	rawKey := make([]byte, 32)
	for i := range rawKey {
		rawKey[i] = byte(i + 41)
	}
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(rawKey))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}
	directSvc := directgoogle.NewWithRepository(repo, box, nil, slog.New(slog.DiscardHandler))
	directSvc.SetClock(func() time.Time { return fixedNow })

	transport := directgoogle.NewHTTPTransport("http://127.0.0.1:1", "tok", http.DefaultClient, slog.New(slog.DiscardHandler))
	resolver := staticDirectGoogleResolver{
		target: directgoogle.ComputerTarget{TenantID: "tenant_prop", OwnerActorID: "actor_owner", ComputerID: "comp_1"},
	}
	directSvc.SetRPCBridge(directgoogle.NewRPCBridge(directSvc, resolver, transport, slog.New(slog.DiscardHandler)))

	secret := "direct-google-prop-secret"
	statusConnected := httpapi.GoogleDirectOAuthStatusConnected
	email := "owner@example.test"
	expiresAt := fixedNow.Add(time.Hour)
	if _, err := directSvc.SaveConfig(ctx, "tenant_prop", "acct_owner", httpapi.GoogleDirectOAuthConfigPutRequest{
		ClientId:       "111222333444-prop.apps.googleusercontent.com",
		ClientSecret:   &secret,
		Status:         &statusConnected,
		AccountEmail:   &email,
		TokenExpiresAt: &expiresAt,
		Scopes: []httpapi.GoogleDirectOAuthScope{
			httpapi.GoogleDirectOAuthScopeGmailReadonly,
			httpapi.GoogleDirectOAuthScopeCalendarReadonly,
			httpapi.GoogleDirectOAuthScopeDriveReadonly,
		},
	}); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}

	rapid.Check(t, func(t *rapid.T) {
		nilPrincipal := rapid.Bool().Draw(t, "nilPrincipal")
		agentType := rapid.SampledFrom([]string{
			"anotherme",
			"AnotherMe",
			"  ANOTHERME \t",
			"general",
			"GENERAL",
			"another_me",
			"another-me",
			"anotherme_extra",
			"",
			"   ",
			rapid.String().Draw(t, "randomAgentType"),
		}).Draw(t, "agentType")

		appKey := rapid.SampledFrom([]string{
			"gmail",
			"google_calendar",
			"googledrive",
			"slack",
			"notion",
			"GMAIL",
			"",
			rapid.StringMatching(`[a-z_]{1,12}`).Draw(t, "randomApp"),
		}).Draw(t, "appKey")

		var p *agentcredential.Principal
		if !nilPrincipal {
			p = &agentcredential.Principal{
				TenantID:       "tenant_prop",
				AgentID:        "agent_1",
				AgentActorID:   "actor_agent_1",
				AgentType:      agentType,
				SponsorActorID: "actor_owner",
			}
		}

		application := &App{
			googleDirect: directSvc,
			agentAuth: stubConnectorAuthorizer{
				auth: agentauth.Authorization{
					Principal:        p,
					RoomID:           "room_1",
					SponsorAccountID: "acct_owner",
				},
			},
			logger: slog.New(slog.DiscardHandler),
		}

		active, err := application.directGoogleActiveForToken(ctx, "th_agent_prop", appKey)
		if err != nil {
			t.Fatalf("unexpected err for nilPrincipal=%v agentType=%q appKey=%q: %v", nilPrincipal, agentType, appKey, err)
		}

		isAnotherMe := !nilPrincipal && strings.EqualFold(strings.TrimSpace(agentType), "anotherme")
		wantActive := isAnotherMe && isDirectGoogleAppKey(appKey)
		if active != wantActive {
			t.Fatalf("directGoogleActiveForToken(nil=%v, agentType=%q, appKey=%q) = %v, want %v",
				nilPrincipal, agentType, appKey, active, wantActive)
		}
	})
}

// Regression commits: d239cd036
func TestPropertyCORSExplicitCanonicalOriginAllowlist(t *testing.T) {

	originGen := rapid.Custom(func(t *rapid.T) string {
		scheme := rapid.SampledFrom([]string{"http", "https", "HTTP", "HTTPS"}).Draw(t, "scheme")
		host := rapid.SampledFrom([]string{
			"localhost",
			"LOCALHOST",
			"127.0.0.1",
			"127.0.0.2",
			"[::1]",
			"10.0.0.5",
			"10.1.2.3",
			"172.16.1.5",
			"192.168.1.99",
			"app.example.com",
			"App.Example.COM",
			"evil.example.net",
		}).Draw(t, "host")
		port := rapid.SampledFrom([]string{"", ":3000", ":5173", ":8080", ":8443", ":4317"}).Draw(t, "port")
		return scheme + "://" + host + port
	})

	rapid.Check(t, func(t *rapid.T) {
		configuredCount := rapid.IntRange(0, 4).Draw(t, "configuredCount")
		configured := make([]string, 0, configuredCount+1)
		expectedAllowedSet := make(map[string]struct{})
		for i := range configuredCount {
			raw := originGen.Draw(t, fmt.Sprintf("cfg_%d", i))
			configured = append(configured, raw)
			if canon, err := config.ParseCORSAllowedOrigins(raw); err == nil {
				for _, c := range canon {
					expectedAllowedSet[c] = struct{}{}
				}
			}
		}
		if rapid.Bool().Draw(t, "addInvalidConfigEntry") {
			configured = append(configured, rapid.SampledFrom([]string{"*", "http://user:pass@localhost:3000", "http://localhost:3000/path", "not-a-url"}).Draw(t, "invalidCfg"))
		}

		application := &App{cfg: config.ForTest(func(c *config.Config) {
			c.CORSAllowedOrigins = configured
		})}
		engine := gin.New()
		engine.Use(application.cors())
		downstreamRan := false
		engine.GET("/v0/session", func(c *gin.Context) {
			downstreamRan = true
			c.Status(http.StatusOK)
		})
		engine.OPTIONS("/v0/session", func(c *gin.Context) {
			downstreamRan = true
			c.Status(http.StatusOK)
		})

		var reqOrigin string
		switch rapid.IntRange(0, 4).Draw(t, "reqOriginKind") {
		case 0:
			reqOrigin = ""
		case 1:
			reqOrigin = originGen.Draw(t, "genReqOrigin")
		case 2:
			// Exact configured origin (or case variant) when available.
			if len(configured) > 0 {
				reqOrigin = configured[rapid.IntRange(0, len(configured)-1).Draw(t, "pickCfg")]
			}
		case 3:
			// Adversarial origins: wildcards, multi-origin comma lists, paths, userinfo.
			reqOrigin = rapid.SampledFrom([]string{
				"*",
				"null",
				"http://localhost:3000,http://127.0.0.1:3000",
				"http://localhost:3000/evil",
				"http://user@localhost:3000",
				"http://localhost:3000?x=1",
				"http://localhost:3000#frag",
			}).Draw(t, "advOrigin")
		case 4:
			// Guaranteed unconfigured loopback / RFC1918 private network origin.
			reqOrigin = rapid.SampledFrom([]string{
				"http://127.0.0.99:9999",
				"http://localhost:61234",
				"http://10.99.88.77:3000",
				"http://172.31.9.9:8080",
				"http://192.168.254.254:5173",
			}).Draw(t, "privateOrigin")
		}

		method := rapid.SampledFrom([]string{http.MethodGet, http.MethodOptions}).Draw(t, "method")
		req := httptest.NewRequest(method, "/v0/session", nil)
		if reqOrigin != "" {
			req.Header.Set("Origin", reqOrigin)
		}
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)

		var expectedAllowed bool
		if reqOrigin != "" {
			if canon, err := config.ParseCORSAllowedOrigins(reqOrigin); err == nil && len(canon) == 1 {
				_, expectedAllowed = expectedAllowedSet[canon[0]]
			}
		}

		gotACAO := rec.Header().Get("Access-Control-Allow-Origin")
		gotCreds := rec.Header().Get("Access-Control-Allow-Credentials")
		gotVary := rec.Header().Get("Vary")

		if gotACAO == "*" {
			t.Fatalf("CORS emitted wildcard Access-Control-Allow-Origin '*' for origin %q", reqOrigin)
		}
		if expectedAllowed {
			if gotACAO != reqOrigin {
				t.Fatalf("allowed origin %q: ACAO=%q want %q", reqOrigin, gotACAO, reqOrigin)
			}
			if gotCreds != "true" {
				t.Fatalf("allowed origin %q: ACAC=%q want true", reqOrigin, gotCreds)
			}
			if gotVary != "Origin" {
				t.Fatalf("allowed origin %q: Vary=%q want Origin", reqOrigin, gotVary)
			}
			if method == http.MethodOptions && (rec.Code != http.StatusNoContent || downstreamRan) {
				t.Fatalf("allowed preflight %q: status=%d downstreamRan=%v want 204 & false", reqOrigin, rec.Code, downstreamRan)
			}
		} else {
			if gotACAO != "" || gotCreds != "" {
				t.Fatalf("disallowed origin %q (configured=%v): leaked ACAO=%q ACAC=%q", reqOrigin, configured, gotACAO, gotCreds)
			}
		}
	})
}
