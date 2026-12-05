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
	router.GET("/v0/tenants/:tenantId/voice-companion/briefing-context", a.getVoiceCompanionBriefingContext)
	router.POST("/v0/tenants/:tenantId/voice-companion/barge-in", a.submitVoiceCompanionBargeIn)
	router.GET("/v0/tenants/:tenantId/studio/snapshot", a.getLiveStudioSnapshot)
	router.GET(
		"/v0/tenants/:tenantId/studio/timelapse",
		bindContractParams(reflect.TypeOf(httpapi.GetLiveStudioTimelapseParams{}), a.writeContractParamError),
		a.getLiveStudioTimelapse,
	)
	router.PUT("/v0/me/phone/live-activity-grant", a.requireMobileEnabled, a.putPhoneLiveActivityGrant)
	router.DELETE(
		"/v0/me/phone/live-activity-grant",
		bindContractParams(reflect.TypeOf(httpapi.DeletePhoneLiveActivityGrantParams{}), a.writeContractParamError),
		a.requireMobileEnabled,
		a.deletePhoneLiveActivityGrant,
	)
	router.POST("/v0/me/desktop/handoff-state", a.reportDesktopHandoffState)
	router.POST("/v0/tenants/:tenantId/quick-ask", a.submitTenantQuickAsk)

	notImplementedCases := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/v0/tenants/ten_1/voice-companion/briefing-context"},
		{http.MethodPost, "/v0/tenants/ten_1/voice-companion/barge-in"},
		{http.MethodGet, "/v0/tenants/ten_1/studio/snapshot"},
		{http.MethodGet, "/v0/tenants/ten_1/studio/timelapse?from=2026-12-05T00:00:00Z&to=2026-12-05T08:00:00Z&redact=true"},
		{http.MethodPut, "/v0/me/phone/live-activity-grant"},
		{http.MethodDelete, "/v0/me/phone/live-activity-grant?token_kind=push_to_start"},
		{http.MethodPost, "/v0/me/desktop/handoff-state"},
		{http.MethodPost, "/v0/tenants/ten_1/quick-ask"},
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

	// Invalid token_kind on DELETE live-activity-grant returns 400 INVALID_REQUEST.
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/v0/me/phone/live-activity-grant?token_kind=bogus", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid token_kind status=%d want 400 (body=%s)", rec.Code, rec.Body.String())
	}

	// When mobile is disabled, live-activity-grant routes return 503 MOBILE_NOT_AVAILABLE.
	a.mobileEnabled = false
	for _, method := range []string{http.MethodPut, http.MethodDelete} {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(method, "/v0/me/phone/live-activity-grant", nil))
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s live-activity-grant when disabled status=%d want 503", method, rec.Code)
		}
	}
}
