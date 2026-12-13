package app

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestEnterpriseHandlersPersonalModeZeroImpact(t *testing.T) {
	gin.SetMode(gin.TestMode)
	application := &App{
		cfg:    config.Default(),
		logger: slog.New(slog.DiscardHandler),
	}

	t.Run("public SSO discovery returns empty list when enterprise mode is off", func(t *testing.T) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/v0/enterprise/sso/providers", nil)
		c.Set("request_id", "req_sso_off")
		application.listPublicEnterpriseSSOProviders(c)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		var body httpapi.PublicEnterpriseSSOProviderListResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if body.EnterpriseMode || len(body.Providers) != 0 {
			t.Fatalf("unexpected response: %+v", body)
		}
	})

	t.Run("tenant enterprise license returns 404 ENTERPRISE_MODE_DISABLED when mode is off", func(t *testing.T) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/v0/tenants/t1/enterprise/license", nil)
		c.Set("request_id", "req_lic_off")
		application.getEnterpriseLicense(c)
		if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "ENTERPRISE_MODE_DISABLED") {
			t.Fatalf("status=%d body=%s, want 404 ENTERPRISE_MODE_DISABLED", rec.Code, rec.Body.String())
		}
	})
}

func TestEnterpriseHandlersCommunityAndSignedLicense(t *testing.T) {
	gin.SetMode(gin.TestMode)

	t.Run("enterprise mode without license defaults to 5-seat community tier", func(t *testing.T) {
		cfg := config.Default()
		cfg.Enterprise.Mode = true
		application := &App{cfg: cfg, logger: slog.New(slog.DiscardHandler)}

		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/v0/tenants/t1/enterprise/license", nil)
		c.Set("request_id", "req_lic_comm")
		application.getEnterpriseLicense(c)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		var body httpapi.EnterpriseLicenseResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if body.Decision.State != httpapi.EnterpriseLicenseStateUnlicensed || body.Decision.EffectiveSeatCap != 5 {
			t.Fatalf("unexpected community decision: %+v", body.Decision)
		}
	})

	t.Run("enterprise mode with signed offline license file returns active decision", func(t *testing.T) {
		pub, priv, err := license.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		now := time.Now().UTC()
		_, raw, err := license.SignPayload("handler-test-k1", priv, license.Payload{
			Schema:            license.PayloadSchemaV1,
			LicenseID:         "lic_handler_01",
			CustomerName:      "Handler Test Org",
			CustomerOrgID:     "org_handler_01",
			Edition:           license.EditionEnterprise,
			SeatCap:           42,
			MaxInferenceNodes: 6,
			IssuedAt:          now.Add(-time.Hour),
			NotBefore:         now.Add(-time.Hour),
			ExpiresAt:         now.Add(30 * 24 * time.Hour),
			GracePeriodDays:   14,
			Modules:           license.AllModules(),
		})
		if err != nil {
			t.Fatal(err)
		}
		licPath := filepath.Join(t.TempDir(), "active.lingerx-license")
		if err := os.WriteFile(licPath, raw, 0o600); err != nil {
			t.Fatal(err)
		}

		cfg := config.Default()
		cfg.Enterprise.Mode = true
		cfg.Enterprise.LicenseFile = licPath
		cfg.Enterprise.LicensePublicKey = license.EncodePublicKey(pub)
		application := &App{cfg: cfg, logger: slog.New(slog.DiscardHandler)}

		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/v0/tenants/t1/enterprise/status", nil)
		c.Set("request_id", "req_status_active")
		application.getEnterpriseStatus(c)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		var body httpapi.EnterpriseStatusResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if !body.EnterpriseMode || body.License.State != httpapi.EnterpriseLicenseStateActive || body.License.EffectiveSeatCap != 42 || !body.License.EffectiveModules.SharedInferencePool {
			t.Fatalf("unexpected active status response: %+v", body)
		}
	})
}
