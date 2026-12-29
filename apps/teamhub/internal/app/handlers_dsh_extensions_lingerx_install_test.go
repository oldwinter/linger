package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

func TestDshExtensionsInstallErrors(t *testing.T) {
	now := time.Now().UTC()
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_dsh": {
			ComputerID: "comp_dsh", Status: "online", LastSeenAt: &now,
			Owner: agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")
	params := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_dsh"}}
	for _, tc := range []struct {
		code           string
		upstream, want int
	}{
		{"INSTALL_TIMEOUT", http.StatusBadGateway, http.StatusGatewayTimeout},
		{"INSTALL_TIMEOUT", http.StatusBadRequest, http.StatusGatewayTimeout},
		{"REGISTRY_NETWORK_ERROR", http.StatusBadGateway, http.StatusBadGateway},
		{"REGISTRY_NETWORK_ERROR", http.StatusBadRequest, http.StatusBadGateway},
		{"EXTENSION_INSTALL_FAILED", http.StatusBadGateway, http.StatusBadGateway},
		{"INVALID_PACKAGE_SPEC", http.StatusBadRequest, http.StatusBadRequest},
		{"BUILD_SCRIPTS_BLOCKED", http.StatusConflict, http.StatusConflict},
		{"AIRGAP_BLOCKED", http.StatusForbidden, http.StatusForbidden},
		{"LEGACY_INSTALL_ERROR", http.StatusInternalServerError, http.StatusBadGateway},
	} {
		t.Run(tc.code+"/"+http.StatusText(tc.upstream), func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.upstream)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]string{"code": tc.code, "message": "fixture-only /private/path ETIMEDOUT"},
				})
			}))
			defer upstream.Close()
			application := newLocalAiLabTestApp(upstream.URL, "fixture")
			c, rec := localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions/install",
				map[string]any{"package_name": "@deepseek-ai/dsh-feishu"}, params)
			application.installLocalComputerDshExtension(c)
			var body struct {
				Error struct{ Code, Message string }
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || rec.Code != tc.want || body.Error.Code != tc.code {
				t.Fatalf("expected %d %s, got %d %s", tc.want, tc.code, rec.Code, rec.Body)
			}
			if body.Error.Message == "" || strings.Contains(rec.Body.String(), "fixture-only") {
				t.Fatalf("unsafe or empty error response: %s", rec.Body)
			}
		})
	}
}

func TestDshExtensionsInstallTransportErrors(t *testing.T) {
	for _, tc := range []struct {
		err    error
		status int
		code   string
	}{
		{fmt.Errorf("fixture-only: %w", context.DeadlineExceeded), http.StatusGatewayTimeout, "DAEMON_REQUEST_TIMEOUT"},
		{errors.New("fixture-only connection failure"), http.StatusBadGateway, "DAEMON_REQUEST_FAILED"},
		{&nodeServicesStatusError{StatusCode: http.StatusServiceUnavailable, Message: "fixture-only"}, http.StatusServiceUnavailable, "COMPUTER_OFFLINE"},
	} {
		t.Run(tc.code, func(t *testing.T) {
			c, rec := localAiTestContext(http.MethodPost, "/", nil, nil)
			newLocalAiLabTestApp("", "").writeDshExtensionInstallError(c, tc.err)
			var body struct {
				Error struct{ Code, Message string }
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || rec.Code != tc.status || body.Error.Code != tc.code ||
				body.Error.Message == "" || strings.Contains(rec.Body.String(), "fixture-only") {
				t.Fatalf("expected safe %d %s, got %d %s", tc.status, tc.code, rec.Code, rec.Body)
			}
		})
	}
}
