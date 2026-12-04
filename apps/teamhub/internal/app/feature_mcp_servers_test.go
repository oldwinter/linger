package app

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

func TestResolveAgentMcpServerCredentialsRequiresAgentServiceBearer(t *testing.T) {
	t.Parallel()

	t.Run("fails closed 503 when internal token is unconfigured", func(t *testing.T) {
		t.Parallel()
		a := &App{}
		router := gin.New()
		router.POST("/internal/agents/:agentId/mcp-servers/resolve-credentials", a.resolveAgentMcpServerCredentials)

		req := httptest.NewRequest(http.MethodPost, "/internal/agents/agent-1/mcp-servers/resolve-credentials", nil)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("status=%d, want 503 body=%s", rec.Code, rec.Body.String())
		}
	})

	t.Run("rejects missing or invalid bearer token with 401", func(t *testing.T) {
		t.Parallel()
		a := &App{
			cfg: config.Config{
				TeamHubInternalToken: "expected-agent-service-token",
			},
		}
		router := gin.New()
		router.POST("/internal/agents/:agentId/mcp-servers/resolve-credentials", a.resolveAgentMcpServerCredentials)

		for _, authHeader := range []string{
			"",
			"Basic dXNlcjpwYXNz",
			"Bearer wrong-token",
			"Bearer expected-agent-service-token extra",
		} {
			req := httptest.NewRequest(http.MethodPost, "/internal/agents/agent-1/mcp-servers/resolve-credentials", nil)
			if authHeader != "" {
				req.Header.Set("Authorization", authHeader)
			}
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			if rec.Code != http.StatusUnauthorized {
				t.Errorf("Authorization=%q status=%d, want 401 body=%s", authHeader, rec.Code, rec.Body.String())
			}
		}
	})
}
