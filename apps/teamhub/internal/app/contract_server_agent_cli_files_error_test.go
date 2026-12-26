package app

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

func TestAgentCLIFileErrorReportsOutagesWithoutRetryHint(t *testing.T) {
	t.Parallel()
	for _, scenario := range []struct {
		name string
		err  error
	}{
		{"object service outage", document.ErrObjectStoreUnavailable},
		{"serialization exhausted", &pgconn.PgError{Code: "40001", Message: "private-body-token"}},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			response := httptest.NewRecorder()
			ctx, _ := gin.CreateTestContext(response)
			ctx.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/files/document_a/content", nil)
			a := &App{logger: slog.New(slog.NewJSONHandler(&bytes.Buffer{}, nil))}
			if !a.writeAgentCLIFileError(ctx, scenario.err) || response.Code != http.StatusServiceUnavailable {
				t.Fatalf("response status=%d body=%s", response.Code, response.Body)
			}
			var envelope struct {
				Error struct{ Code, Message string }
			}
			if err := json.Unmarshal(response.Body.Bytes(), &envelope); err != nil || envelope.Error.Code != "unavailable" {
				t.Fatalf("response error=%v envelope=%+v", err, envelope)
			}
			if response.Header().Get("Retry-After") != "" || strings.Contains(response.Body.String(), "private-body-token") {
				t.Fatalf("outage response header=%v body=%s", response.Header(), response.Body)
			}
		})
	}
}

func TestLatestDownloadErrorsAreRetryableWithoutContent(t *testing.T) {
	t.Parallel()
	for _, human := range []bool{true, false} {
		response := httptest.NewRecorder()
		ctx, _ := gin.CreateTestContext(response)
		ctx.Request = httptest.NewRequest(http.MethodGet, "/downloads", nil)
		ctx.Set("request_id", "latest-request")
		a := &App{logger: slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil))}
		if human {
			a.writeUnifiedDocumentError(ctx, "download latest", document.ErrLatestProjectionNotReady)
		} else {
			a.writeAgentCLIFileError(ctx, document.ErrLatestProjectionNotReady)
		}
		if response.Code != http.StatusAccepted || response.Header().Get("Retry-After") != "1" || response.Header().Get("Cache-Control") != "private, no-store" {
			t.Fatalf("human=%t status=%d headers=%v body=%s", human, response.Code, response.Header(), response.Body)
		}
		if !strings.Contains(response.Body.String(), "retry") || strings.Contains(response.Body.String(), "sharing_conflict") || response.Header().Get("X-Content-Sha256") != "" {
			t.Fatalf("latest response=%s headers=%v", response.Body, response.Header())
		}
	}
}

func TestPublicAgentFileAndAssetRoutesEnforceAgentAuthAndExternalNonOwner(t *testing.T) {
	t.Parallel()

	type routeSpec struct {
		name       string
		wantAction string
		invoke     func(a *App, c *gin.Context)
	}
	routes := []routeSpec{
		{
			name:       "list_files",
			wantAction: "list_agent_files",
			invoke: func(a *App, c *gin.Context) {
				c.Set(contractParamsKey, teamhubagentapi.PublicListAgentCLIFilesParams{})
				a.publicListAgentCLIFiles(c)
			},
		},
		{
			name:       "download_file",
			wantAction: "download_agent_file",
			invoke: func(a *App, c *gin.Context) {
				c.Params = gin.Params{{Key: "documentId", Value: "doc_secret_1"}}
				c.Set(contractParamsKey, teamhubagentapi.PublicDownloadAgentCLIFileParams{})
				a.publicDownloadAgentCLIFile(c)
			},
		},
		{
			name:       "replace_document_body",
			wantAction: "replace_agent_document_body",
			invoke: func(a *App, c *gin.Context) {
				c.Params = gin.Params{{Key: "documentId", Value: "doc_secret_1"}}
				c.Set(contractParamsKey, teamhubagentapi.PublicReplaceAgentCLIDocumentBodyParams{})
				a.publicReplaceAgentCLIDocumentBody(c)
			},
		},
		{
			name:       "download_asset",
			wantAction: "download_agent_document_asset",
			invoke: func(a *App, c *gin.Context) {
				c.Params = gin.Params{{Key: "documentId", Value: "doc_secret_1"}, {Key: "assetId", Value: "asset_1"}}
				a.publicDownloadAgentCLIDocumentAsset(c)
			},
		},
		{
			name:       "upload_asset",
			wantAction: "upload_agent_document_asset",
			invoke: func(a *App, c *gin.Context) {
				c.Params = gin.Params{{Key: "documentId", Value: "doc_secret_1"}}
				c.Set(contractParamsKey, teamhubagentapi.PublicUploadAgentCLIDocumentAssetParams{})
				a.publicUploadAgentCLIDocumentAsset(c)
			},
		},
		{
			name:       "read_messages",
			wantAction: "read_agent_messages",
			invoke: func(a *App, c *gin.Context) {
				a.readAgentHistoryMessages(c)
			},
		},
		{
			name:       "search_messages",
			wantAction: "search_agent_messages",
			invoke: func(a *App, c *gin.Context) {
				a.searchAgentHistoryMessages(c)
			},
		},
		{
			name:       "publish_skill_package",
			wantAction: "publish_agent_skill_package",
			invoke: func(a *App, c *gin.Context) {
				a.publishAgentSkillPackage(c)
			},
		},
		{
			name:       "get_skill_package",
			wantAction: "get_agent_skill_package",
			invoke: func(a *App, c *gin.Context) {
				c.Params = gin.Params{{Key: "manifestId", Value: "skill_manifest_1"}}
				a.getAgentSkillPackage(c)
			},
		},
	}

	errCases := []struct {
		name       string
		authErr    error
		wantStatus int
	}{
		{"external_non_owner", agentauth.ErrExternalNonOwnerForbidden, http.StatusForbidden},
		{"read_only_sweep", agentauth.ErrReadOnlySweepForbidden, http.StatusForbidden},
		{"forbidden", agentauth.ErrForbidden, http.StatusForbidden},
		{"credential_invalid", agentauth.ErrCredentialInvalid, http.StatusUnauthorized},
	}

	for _, route := range routes {
		for _, ec := range errCases {
			t.Run(route.name+"/"+ec.name, func(t *testing.T) {
				t.Parallel()
				var seenAction string
				a := &App{
					logger: slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)),
					agentAuth: &fakeMcpContextService{
						authorize: func(_ context.Context, _ string, action string) (agentauth.Authorization, error) {
							seenAction = action
							return agentauth.Authorization{}, ec.authErr
						},
					},
				}
				rec := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(rec)
				c.Set("request_id", "req_test")
				c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/files", nil)
				c.Request.Header.Set("Authorization", "Bearer th_run_tainted_token")
				route.invoke(a, c)
				if seenAction != route.wantAction {
					t.Fatalf("authorized action = %q, want %q", seenAction, route.wantAction)
				}
				if rec.Code != ec.wantStatus {
					t.Fatalf("status = %d, want %d; body=%s", rec.Code, ec.wantStatus, rec.Body.String())
				}
			})
		}
	}
}
