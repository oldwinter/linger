// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package app

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestLibraryGalleryRoutesRequireSession(t *testing.T) {
	a := &App{cfg: config.ForTest(func(c *config.Config) {
		c.CookieName = "teamhub_session"
	})}
	engine := gin.New()
	engine.Use(gin.Recovery())
	engine.Use(func(c *gin.Context) { c.Set("request_id", "request-gallery-auth") })
	a.registerContractRoutes(engine)

	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/v0/tenants/ten_1/library/gallery"},
		{http.MethodDelete, "/v0/tenants/ten_1/library/gallery/doc_ver_1"},
		{http.MethodPost, "/v0/tenants/ten_1/library/gallery/clear"},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s status=%d want 401 body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func TestClearLibraryGalleryValidationRejectsBadBodies(t *testing.T) {
	a := &App{}
	cases := []struct {
		name string
		body string
	}{
		{name: "invalid json", body: "{bad"},
		{name: "unknown field", body: `{"origin":"all","extra":true}`},
		{name: "null origin", body: `{"origin":null}`},
		{name: "null room_id", body: `{"room_id":null}`},
		{name: "empty room_id", body: `{"room_id":""}`},
		{name: "trailing token", body: `{}{}`},
		{name: "non-object json", body: `[]`},
		{name: "oversized body", body: `{"origin":"` + strings.Repeat("a", (1<<16)+8) + `"}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Request = httptest.NewRequest(http.MethodPost, "/v0/tenants/ten_1/library/gallery/clear", strings.NewReader(tc.body))
			c.Params = gin.Params{{Key: "tenantId", Value: "ten_1"}}
			c.Set("request_id", "req-gallery-clear")
			c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acc_1", HumanTenantID: "ten_1"}})
			a.clearLibraryGalleryImages(c)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("case=%s status=%d want 400 body=%s", tc.name, rec.Code, rec.Body.String())
			}
		})
	}
}
