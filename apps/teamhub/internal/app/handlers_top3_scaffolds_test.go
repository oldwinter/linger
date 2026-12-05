package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestTop3ScaffoldHandlersReturnNotImplementedAndValidateContractParams(t *testing.T) {
	a := &App{mobileEnabled: true}

	router := gin.New()
	router.Use(func(c *gin.Context) {
		c.Set("request_id", "req_top3_scaffold")
		c.Next()
	})
	router.GET("/v0/tenants/:tenantId/studio/snapshot", a.getLiveStudioSnapshot)
	router.GET(
		"/v0/tenants/:tenantId/studio/timelapse",
		bindContractParams(reflect.TypeOf(httpapi.GetLiveStudioTimelapseParams{}), a.writeContractParamError),
		a.getLiveStudioTimelapse,
	)

	notImplementedCases := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/v0/tenants/ten_1/studio/snapshot"},
		{http.MethodGet, "/v0/tenants/ten_1/studio/timelapse?from=2026-12-05T00:00:00Z&to=2026-12-05T08:00:00Z&redact=true"},
	}

	for _, tc := range notImplementedCases {
		t.Run(tc.method+"_"+tc.path, func(t *testing.T) {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader("{}"))
			router.ServeHTTP(rec, req)
			if rec.Code != http.StatusNotImplemented {
				t.Fatalf("status=%d want 501 (body=%s)", rec.Code, rec.Body.String())
			}
			var payload struct {
				Error struct {
					Code string `json:"code"`
				} `json:"error"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
				t.Fatalf("decode error body: %v", err)
			}
			if payload.Error.Code != "NOT_IMPLEMENTED" {
				t.Fatalf("error.code=%q want NOT_IMPLEMENTED", payload.Error.Code)
			}
		})
	}

	// Malformed timelapse query parameter or inverted window returns 400 INVALID_REQUEST.
	for _, badPath := range []string{
		"/v0/tenants/ten_1/studio/timelapse?from=not-a-timestamp",
		"/v0/tenants/ten_1/studio/timelapse?from=2026-12-05T09:00:00Z&to=2026-12-05T08:00:00Z",
		"/v0/tenants/ten_1/studio/timelapse?redact=maybe",
	} {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, badPath, nil))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("GET %s status=%d want 400 (body=%s)", badPath, rec.Code, rec.Body.String())
		}
	}
}
