package app

import (
	"bytes"
	"context"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestUploadAgentSkillPackageRejectsAgentPrincipalAndBearerTokenFailClosed(t *testing.T) {
	t.Parallel()

	application := &App{cfg: config.Config{CookieName: "teamhub_session"}}
	router := gin.New()
	router.POST(
		"/v0/tenants/:tenantId/agents/:agentId/skill-packages",
		application.forbidAgentCredentialOnHumanRoute(),
		application.uploadAgentSkillPackage,
	)

	t.Run("agent bearer token rejected with 403", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/v0/tenants/tenant_1/agents/agent_1/skill-packages", bytes.NewReader([]byte("zip")))
		req.Header.Set("Authorization", "Bearer th_agent_secret_token")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden {
			t.Fatalf("agent bearer status = %d body=%s, want %d", rec.Code, rec.Body.String(), http.StatusForbidden)
		}
		if !strings.Contains(rec.Body.String(), "owner-confirmed Agent Skill publish endpoint") {
			t.Fatalf("expected bypass guidance in body, got %s", rec.Body.String())
		}
	})

	t.Run("agent principal in context rejected with 403 even with human session", func(t *testing.T) {
		directRouter := gin.New()
		directRouter.POST("/v0/tenants/:tenantId/agents/:agentId/skill-packages", func(c *gin.Context) {
			c.Set(principalKey, principal{
				Session: store.GetActiveSessionRow{
					AccountID:     "acct_human_1",
					HumanActorID:  "actor_human_1",
					HumanTenantID: "tenant_1",
				},
			})
			c.Request = c.Request.WithContext(agentcredential.WithPrincipal(c.Request.Context(), agentcredential.Principal{
				CredentialID: "cred_agent_1",
				TenantID:     "tenant_1",
				AgentID:      "agent_mgmt_1",
			}))
			application.uploadAgentSkillPackage(c)
		})

		req := httptest.NewRequest(http.MethodPost, "/v0/tenants/tenant_1/agents/agent_1/skill-packages", bytes.NewReader([]byte("zip")))
		rec := httptest.NewRecorder()
		directRouter.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden {
			t.Fatalf("agent context principal status = %d body=%s, want %d", rec.Code, rec.Body.String(), http.StatusForbidden)
		}
	})

	t.Run("missing human session principal fails closed with 403", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/v0/tenants/tenant_1/agents/agent_1/skill-packages", bytes.NewReader([]byte("zip")))
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden {
			t.Fatalf("missing human session status = %d body=%s, want %d", rec.Code, rec.Body.String(), http.StatusForbidden)
		}
	})

	t.Run("multiple Authorization headers with Basic then Bearer rejected with 403 even alongside valid human session cookie", func(t *testing.T) {
		rawToken := bytes.Repeat([]byte{0x43}, 32)
		cookieVal := hex.EncodeToString(rawToken)
		handlerReached := false
		appWithSession := &App{
			cfg: config.Config{CookieName: "teamhub_session"},
			sessionLoaderOverride: func(_ context.Context, _ []byte) (store.GetActiveSessionRow, error) {
				return store.GetActiveSessionRow{
					AccountID:     "acct_sponsor_1",
					HumanActorID:  "actor_sponsor_1",
					HumanTenantID: "tenant_1",
				}, nil
			},
		}

		// 1. Full middleware stack rejects multi-header bypass with 403 before session/handler runs.
		r := gin.New()
		r.POST(
			"/v0/tenants/:tenantId/agents/:agentId/skill-packages",
			appWithSession.forbidAgentCredentialOnHumanRoute(),
			appWithSession.requireSession(),
			func(c *gin.Context) {
				handlerReached = true
				appWithSession.uploadAgentSkillPackage(c)
			},
		)
		req := httptest.NewRequest(http.MethodPost, "/v0/tenants/tenant_1/agents/agent_1/skill-packages", bytes.NewReader([]byte("zip")))
		req.Header.Add("Authorization", "Basic human-placeholder")
		req.Header.Add("Authorization", "Bearer th_agent_valid")
		req.AddCookie(&http.Cookie{Name: "teamhub_session", Value: cookieVal})
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden {
			t.Fatalf("multi-header middleware status = %d body=%s, want %d", rec.Code, rec.Body.String(), http.StatusForbidden)
		}
		if handlerReached {
			t.Fatal("upload handler must not execute when multiple Authorization headers are sent")
		}

		// 2. Direct handler defense-in-depth ALSO rejects multi-header request with 403.
		direct := gin.New()
		direct.POST("/v0/tenants/:tenantId/agents/:agentId/skill-packages", func(c *gin.Context) {
			c.Set(principalKey, principal{
				Session: store.GetActiveSessionRow{
					AccountID:     "acct_sponsor_1",
					HumanActorID:  "actor_sponsor_1",
					HumanTenantID: "tenant_1",
				},
			})
			appWithSession.uploadAgentSkillPackage(c)
		})
		directReq := httptest.NewRequest(http.MethodPost, "/v0/tenants/tenant_1/agents/agent_1/skill-packages", bytes.NewReader([]byte("zip")))
		directReq.Header.Add("Authorization", "Basic human-placeholder")
		directReq.Header.Add("Authorization", "Bearer th_agent_valid")
		directReq.AddCookie(&http.Cookie{Name: "teamhub_session", Value: cookieVal})
		directRec := httptest.NewRecorder()
		direct.ServeHTTP(directRec, directReq)

		if directRec.Code != http.StatusForbidden {
			t.Fatalf("multi-header direct handler status = %d body=%s, want %d", directRec.Code, directRec.Body.String(), http.StatusForbidden)
		}
	})
}

func TestUploadAgentSkillPackageAllowsAuthenticatedHumanSponsor(t *testing.T) {
	t.Parallel()

	rawToken := bytes.Repeat([]byte{0x42}, 32)
	cookieVal := hex.EncodeToString(rawToken)
	application := &App{
		cfg: config.Config{CookieName: "teamhub_session"},
		sessionLoaderOverride: func(_ context.Context, _ []byte) (store.GetActiveSessionRow, error) {
			return store.GetActiveSessionRow{
				AccountID:     "acct_sponsor_1",
				HumanActorID:  "actor_sponsor_1",
				HumanTenantID: "tenant_1",
			}, nil
		},
	}

	var resolvedAccountID string
	router := gin.New()
	router.POST(
		"/v0/tenants/:tenantId/agents/:agentId/skill-packages",
		application.forbidAgentCredentialOnHumanRoute(),
		application.requireSession(),
		func(c *gin.Context) {
			acctID, ok := application.requireHumanSkillUploadSponsor(c)
			if !ok {
				return
			}
			resolvedAccountID = acctID
			c.Status(http.StatusOK)
		},
	)

	req := httptest.NewRequest(http.MethodPost, "/v0/tenants/tenant_1/agents/agent_1/skill-packages", nil)
	req.AddCookie(&http.Cookie{Name: "teamhub_session", Value: cookieVal})
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("human sponsor status = %d body=%s, want %d", rec.Code, rec.Body.String(), http.StatusOK)
	}
	if resolvedAccountID != "acct_sponsor_1" {
		t.Fatalf("resolvedAccountID = %q, want %q", resolvedAccountID, "acct_sponsor_1")
	}
}
