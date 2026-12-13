package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const testAvatarHTTPInvocationID = "agent-invocation-sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"

type stubAgentAvatarAuthorizer struct {
	auth   agentauth.Authorization
	err    error
	calls  atomic.Int64
	action atomic.Value
}

func (s *stubAgentAvatarAuthorizer) Authorize(_ context.Context, _ string, action string) (agentauth.Authorization, error) {
	s.calls.Add(1)
	s.action.Store(action)
	if s.err != nil {
		return agentauth.Authorization{}, s.err
	}
	return s.auth, nil
}

func (s *stubAgentAvatarAuthorizer) AuthorizeInTx(_ context.Context, _ pgx.Tx, _ string, action string) (agentauth.Authorization, error) {
	s.action.Store(action)
	if s.err != nil {
		return agentauth.Authorization{}, s.err
	}
	return s.auth, nil
}

type avatarCountingBody struct {
	r io.Reader
	n atomic.Int64
}

func (b *avatarCountingBody) Read(p []byte) (int, error) {
	n, err := b.r.Read(p)
	b.n.Add(int64(n))
	return n, err
}

func (b *avatarCountingBody) Close() error { return nil }

func TestUpdateAgentAvatarAuthorizesBeforeReadingBody(t *testing.T) {
	t.Parallel()

	largePayload := `{"invocation_id":"` + testAvatarHTTPInvocationID + `","avatar_image":"data:image/png;base64,` +
		strings.Repeat("A", 6<<20) + `"}`
	oversizedPayload := `{"invocation_id":"` + testAvatarHTTPInvocationID + `","avatar_image":"` +
		strings.Repeat("B", agentregistry.AgentAvatarUploadRequestMaxBytes+1024) + `"}`
	malformedPayload := "{not-valid-json"

	cases := []struct {
		name          string
		authHeader    string
		authorizer    agentauth.Authorizer
		payload       string
		wantStatus    int
		wantCode      api.AgentApiErrorCode
		wantAuthCalls int64
		viaMiddleware bool
	}{
		{
			name:          "missing_bearer_direct",
			authHeader:    "",
			authorizer:    &stubAgentAvatarAuthorizer{err: agentauth.ErrCredentialInvalid},
			payload:       largePayload,
			wantStatus:    http.StatusUnauthorized,
			wantCode:      api.AgentApiErrorCodeAgentCredentialInvalid,
			wantAuthCalls: 0,
		},
		{
			name:          "forged_agent_token_6mib_body",
			authHeader:    "Bearer th_agent_forged_123",
			authorizer:    &stubAgentAvatarAuthorizer{err: agentauth.ErrCredentialInvalid},
			payload:       largePayload,
			wantStatus:    http.StatusUnauthorized,
			wantCode:      api.AgentApiErrorCodeAgentCredentialInvalid,
			wantAuthCalls: 1,
			viaMiddleware: true,
		},
		{
			name:          "forged_agent_token_oversized_body",
			authHeader:    "Bearer th_agent_forged_oversized",
			authorizer:    &stubAgentAvatarAuthorizer{err: agentauth.ErrCredentialInvalid},
			payload:       oversizedPayload,
			wantStatus:    http.StatusUnauthorized,
			wantCode:      api.AgentApiErrorCodeAgentCredentialInvalid,
			wantAuthCalls: 1,
			viaMiddleware: true,
		},
		{
			name:          "forged_agent_token_malformed_json",
			authHeader:    "Bearer th_agent_forged_badjson",
			authorizer:    &stubAgentAvatarAuthorizer{err: agentauth.ErrCredentialInvalid},
			payload:       malformedPayload,
			wantStatus:    http.StatusUnauthorized,
			wantCode:      api.AgentApiErrorCodeAgentCredentialInvalid,
			wantAuthCalls: 1,
			viaMiddleware: true,
		},
		{
			name:          "forbidden_task_context_6mib_body",
			authHeader:    "Bearer th_agent_task_ctx",
			authorizer:    &stubAgentAvatarAuthorizer{err: agentauth.ErrTaskContextForbidden},
			payload:       largePayload,
			wantStatus:    http.StatusForbidden,
			wantCode:      api.AgentApiErrorCodeOperationForbidden,
			wantAuthCalls: 1,
			viaMiddleware: true,
		},
		{
			name:          "forbidden_external_non_owner_6mib_body",
			authHeader:    "Bearer th_agent_external_ctx",
			authorizer:    &stubAgentAvatarAuthorizer{err: agentauth.ErrForbidden},
			payload:       largePayload,
			wantStatus:    http.StatusForbidden,
			wantCode:      api.AgentApiErrorCodeOperationForbidden,
			wantAuthCalls: 1,
			viaMiddleware: true,
		},
		{
			name:          "nil_authorizer_fails_closed",
			authHeader:    "Bearer th_agent_forged_nil_auth",
			authorizer:    nil,
			payload:       largePayload,
			wantStatus:    http.StatusUnauthorized,
			wantCode:      api.AgentApiErrorCodeAgentCredentialInvalid,
			wantAuthCalls: 0,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			application := &App{
				agentAuth: tc.authorizer,
				agents:    &agentregistry.Service{},
			}
			body := &avatarCountingBody{r: strings.NewReader(tc.payload)}
			req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/avatar", body)
			req.Header.Set("Content-Type", "application/json")
			if tc.authHeader != "" {
				req.Header.Set("Authorization", tc.authHeader)
			}
			rec := httptest.NewRecorder()

			if tc.viaMiddleware {
				router := gin.New()
				router.POST("/api/agent/v1/agents/avatar", application.agentAPITarget, application.updateAgentAvatar)
				router.ServeHTTP(rec, req)
			} else {
				c, _ := gin.CreateTestContext(rec)
				c.Request = req
				c.Set("request_id", "req-avatar-preauth-test")
				application.updateAgentAvatar(c)
			}

			if rec.Code != tc.wantStatus {
				t.Fatalf("status=%d want %d; body=%s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			var env api.AgentApiErrorEnvelope
			if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
				t.Fatalf("decode error envelope %q: %v", rec.Body.String(), err)
			}
			if env.Error.Code != tc.wantCode {
				t.Fatalf("error code=%q want %q; body=%s", env.Error.Code, tc.wantCode, rec.Body.String())
			}
			if readBytes := body.n.Load(); readBytes != 0 {
				t.Fatalf("unauthenticated/forbidden request read %d body bytes before auth, want 0", readBytes)
			}
			if stub, ok := tc.authorizer.(*stubAgentAvatarAuthorizer); ok {
				if stub.calls.Load() != tc.wantAuthCalls {
					t.Fatalf("Authorize calls=%d, want %d", stub.calls.Load(), tc.wantAuthCalls)
				}
				if tc.wantAuthCalls > 0 {
					if action, _ := stub.action.Load().(string); action != "update_agent_avatar" {
						t.Fatalf("Authorize action=%q, want update_agent_avatar", action)
					}
				}
			}
		})
	}
}

func TestUpdateAgentAvatarAuthenticatedValidationAndLimitsPreserved(t *testing.T) {
	t.Parallel()

	validAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentID:        "agent_1",
			AgentActorID:   "actor_1",
			AgentType:      "general",
			SponsorActorID: "actor_sponsor_1",
		},
	}

	htmlAsPNG := "data:image/png;base64," + base64.StdEncoding.EncodeToString([]byte("<html><script>alert(1)</script></html>"))
	// > 5 MiB raw bytes base64-encoded (~6.7 MiB), still inside the 7 MiB HTTP JSON envelope.
	oversizedRawImage := "data:image/png;base64," + strings.Repeat("A", ((agentregistry.AgentAvatarUploadMaxRawBytes+1024)/3+1)*4)

	cases := []struct {
		name       string
		payload    string
		wantStatus int
		wantSubstr string
	}{
		{
			name:       "malformed_json",
			payload:    "{bad-json",
			wantStatus: http.StatusBadRequest,
			wantSubstr: string(api.AgentApiErrorCodeInvalidRequest),
		},
		{
			name:       "execution_claim_rejected",
			payload:    `{"invocation_id":"` + testAvatarHTTPInvocationID + `","execution_run_ref":"forged"}`,
			wantStatus: http.StatusBadRequest,
			wantSubstr: "execution_run_ref",
		},
		{
			name:       "body_exceeds_7mib_limit",
			payload:    `{"invocation_id":"` + testAvatarHTTPInvocationID + `","avatar_image":"` + strings.Repeat("A", agentregistry.AgentAvatarUploadRequestMaxBytes+512) + `"}`,
			wantStatus: http.StatusRequestEntityTooLarge,
			wantSubstr: string(api.AgentApiErrorCodePayloadTooLarge),
		},
		{
			name:       "invalid_image_rejected_after_auth",
			payload:    `{"invocation_id":"` + testAvatarHTTPInvocationID + `","avatar_image":"` + htmlAsPNG + `"}`,
			wantStatus: http.StatusBadRequest,
			wantSubstr: string(api.AgentApiErrorCodeInvalidRequest),
		},
		{
			name:       "oversized_image_rejected_after_auth",
			payload:    `{"invocation_id":"` + testAvatarHTTPInvocationID + `","avatar_image":"` + oversizedRawImage + `"}`,
			wantStatus: http.StatusRequestEntityTooLarge,
			wantSubstr: string(api.AgentApiErrorCodePayloadTooLarge),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			application := &App{
				agentAuth: &stubAgentAvatarAuthorizer{auth: validAuth},
				agents:    &agentregistry.Service{},
			}
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/agents/avatar", strings.NewReader(tc.payload))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer th_agent_valid")
			c.Request = req
			c.Set("request_id", "req-avatar-valid-auth-test")

			application.updateAgentAvatar(c)

			if rec.Code != tc.wantStatus {
				t.Fatalf("status=%d want %d; body=%s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), tc.wantSubstr) {
				t.Fatalf("body=%s missing %q", rec.Body.String(), tc.wantSubstr)
			}
		})
	}
}
