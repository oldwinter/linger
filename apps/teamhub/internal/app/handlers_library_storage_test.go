package app

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestGetTenantStorageSummaryRejectsInvalidTenantID(t *testing.T) {
	t.Parallel()
	a := &App{documents: document.New(nil)}

	for _, tenantID := range []string{"", " ten_1 ", "ten/bad", "-leading-dash"} {
		t.Run("tenant_"+tenantID, func(t *testing.T) {
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Set("request_id", "test-req")
			c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acc_1", HumanTenantID: "ten_1"}})
			c.Params = gin.Params{{Key: "tenantId", Value: tenantID}}
			c.Request = httptest.NewRequest(http.MethodGet, "/v0/tenants/invalid/storage/summary", nil)
			a.getTenantStorageSummary(c)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("tenantId=%q status=%d want 400 body=%s", tenantID, rec.Code, rec.Body.String())
			}
		})
	}
}
