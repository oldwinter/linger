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
	t.Parallel()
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
		{http.MethodGet, "/v0/tenants/ten_1/library/gallery?hidden_only=true"},
		{http.MethodGet, "/v0/tenants/ten_1/library/gallery?hidden_only=false"},
		{http.MethodDelete, "/v0/tenants/ten_1/library/gallery/doc_ver_1"},
		{http.MethodPost, "/v0/tenants/ten_1/library/gallery/doc_ver_1/restore"},
		{http.MethodPost, "/v0/tenants/ten_1/library/gallery/clear"},
		{http.MethodPost, "/v0/tenants/ten_1/library/gallery/restore-all"},
	} {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s status=%d want 401 body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func TestListLibraryGalleryRejectsInvalidHiddenOnlyQuery(t *testing.T) {
	a := &App{cfg: config.ForTest(func(c *config.Config) {
		c.CookieName = "teamhub_session"
	})}
	engine := gin.New()
	engine.Use(gin.Recovery())
	engine.Use(func(c *gin.Context) { c.Set("request_id", "request-gallery-hidden-only") })
	a.registerContractRoutes(engine)

	for _, raw := range []string{"notabool", "abc", "", "2", "yes"} {
		t.Run("hidden_only="+raw, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/v0/tenants/ten_1/library/gallery?hidden_only="+raw, nil)
			rec := httptest.NewRecorder()
			engine.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("hidden_only=%q status=%d want 400 body=%s", raw, rec.Code, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), `"INVALID_REQUEST"`) {
				t.Fatalf("hidden_only=%q body=%s missing INVALID_REQUEST", raw, rec.Body.String())
			}
		})
	}
}

func TestRestoreLibraryGalleryHandlersRejectInvalidIDs(t *testing.T) {
	a := &App{}

	t.Run("restore single rejects invalid documentVersionId", func(t *testing.T) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodPost, "/v0/tenants/ten_1/library/gallery/bad%20id/restore", nil)
		c.Params = gin.Params{
			{Key: "tenantId", Value: "ten_1"},
			{Key: "documentVersionId", Value: "bad id"},
		}
		c.Set("request_id", "req-gallery-restore-bad-ver")
		c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acc_1", HumanTenantID: "ten_1"}})
		a.restoreLibraryGalleryImage(c)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("status=%d want 400 body=%s", rec.Code, rec.Body.String())
		}
	})

	t.Run("restore all rejects invalid tenantId", func(t *testing.T) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodPost, "/v0/tenants/bad%20tenant/library/gallery/restore-all", nil)
		c.Params = gin.Params{
			{Key: "tenantId", Value: "bad tenant"},
		}
		c.Set("request_id", "req-gallery-restore-all-bad-tenant")
		c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "acc_1", HumanTenantID: "ten_1"}})
		a.restoreAllLibraryGalleryImages(c)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("status=%d want 400 body=%s", rec.Code, rec.Body.String())
		}
	})
}

func TestClearLibraryGalleryValidationRejectsBadBodies(t *testing.T) {
	t.Parallel()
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
