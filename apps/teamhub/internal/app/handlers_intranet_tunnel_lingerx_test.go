// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companionclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pairedphone"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestIntranetTunnelRejectsForeignAndInactiveSession(t *testing.T) {
	t.Parallel()
	a := &App{sessions: &account.Sessions{}, pairedPhones: &pairedphone.Service{}}
	a.hostOwnerAccountResolver = func(context.Context) (string, error) { return "owner", nil }
	a.streamSessionChecker = func(_ context.Context, digest []byte) (store.GetActiveSessionRow, error) {
		if string(digest) == "inactive" {
			return store.GetActiveSessionRow{}, errors.New("expired")
		}
		return store.GetActiveSessionRow{ID: "session", AccountID: "collaborator"}, nil
	}
	for _, digest := range []string{"inactive", "foreign"} {
		if owner := a.intranetTunnelOwner(t.Context(), mobilegateway.Phone{ID: "phone", SessionDigest: []byte(digest)}); owner != "" {
			t.Fatal("unauthorized owner")
		}
	}
}

func TestIntranetTunnelLocalControl(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	file := filepath.Join(dir, "tunnel.json")
	newGateway := func() *mobilegateway.Gateway {
		return mobilegateway.New(mobilegateway.Config{TunnelSettingsPath: file}, http.NotFoundHandler(), nil, nil)
	}
	app := &App{mobileGateway: newGateway()}
	app.cfg.TeamHubInternalToken = "test-host-control"
	routes := gin.New()
	app.registerIntranetTunnelControl(routes)
	invoke := func(method, body string, alter func(*http.Request)) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "http://127.0.0.1:8080"+mobilegateway.TunnelControlPath, strings.NewReader(body))
		r.RemoteAddr = "127.0.0.1:50123"
		r.Header.Set("Authorization", "Bearer test-host-control")
		r.Header.Set("Content-Type", "application/json")
		if alter != nil {
			alter(r)
		}
		w := httptest.NewRecorder()
		routes.ServeHTTP(w, r)
		return w
	}
	if got := invoke("GET", "", nil); got.Code != 200 || got.Body.String() != `{"enabled":false,"allowlist":[]}` {
		t.Fatalf("%d %s", got.Code, got.Body)
	}
	const on = `{"enabled":true,"allowlist":["NAS.local:7000"]}`
	for _, alter := range []func(*http.Request){
		func(r *http.Request) { r.Header.Del("Authorization") },
		func(r *http.Request) { r.Header.Set("Authorization", "Bearer wrong") },
		func(r *http.Request) { r.Header.Add("Authorization", "Bearer test-host-control") },
		func(r *http.Request) { r.Header.Set("Origin", "https://evil.com") },
		func(r *http.Request) { r.Header.Set("Origin", "http://127.0.0.1:8080") },
	} {
		if w := invoke("PUT", on, alter); w.Code != 403 {
			t.Fatalf("untrusted write: %d", w.Code)
		}
	}
	for _, alter := range []func(*http.Request){
		func(r *http.Request) {
			*r = *r.WithContext(mobilegateway.WithPhoneSession(r.Context(), []byte("phone")))
		},
		func(r *http.Request) { *r = *r.WithContext(mobilegateway.WithPhoneID(r.Context(), "phone")) },
		func(r *http.Request) { r.Header.Set("X-Linger-Companion-Device-ID", "phone") },
		func(r *http.Request) { r.Header.Set("X-Linger-Remote-Forwarded", "true") },
		func(r *http.Request) { r.RemoteAddr = "192.168.1.20:1234" },
	} {
		w := invoke("PUT", on, alter)
		if w.Code != 403 || !strings.Contains(w.Body.String(), "RELAY_PRIVATE_FROM_PHONE") {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
	}
	for _, body := range []string{
		`{"enabled":true}`, `{"enabled":true,"allowlist":null}`, on + on,
		`{"enabled":true,"allowlist":["192.168.1.1:22"]}`,
		`{"enabled":true,"allowlist":["127.0.0.1:8080"]}`,
		`{"enabled":true,"allowlist":["nas.local:7000","NAS.LOCAL:7000"]}`,
		`{"enabled":true,"allowlist":[],"override":true}`,
	} {
		if w := invoke("PUT", body, nil); w.Code != 400 {
			t.Fatalf("bad body: %d %s", w.Code, w.Body)
		}
	}
	if app.mobileGateway.IntranetTunnel().Enabled {
		t.Fatal("rejected changes applied")
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatal("rejected request touched settings")
	}
	if w := invoke("PUT", on, nil); w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	remote := httptest.NewRequest(http.MethodGet, "http://mobile.invalid/", nil)
	status := app.toCompanionStatusResponseForRequest(remote, companionclient.StatusView{})
	raw, err := json.Marshal(status)
	if err != nil || !strings.Contains(string(raw), `"intranet_tunnel_enabled":true`) || strings.Contains(string(raw), "nas.local") {
		t.Fatal("remote status must contain only the enabled bit for this feature")
	}
	app.mobileGateway = newGateway()
	if got := invoke("GET", "", nil); got.Code != 200 || got.Body.String() != `{"enabled":true,"allowlist":["nas.local:7000"]}` {
		t.Fatalf("reload: %d %s", got.Code, got.Body)
	}
	if w := invoke("PUT", `{"enabled":false,"allowlist":[]}`, nil); w.Code != 200 || newGateway().IntranetTunnel().Enabled {
		t.Fatal("disable did not persist")
	}
	if err := os.WriteFile(file, []byte("corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	if newGateway().IntranetTunnel().Enabled {
		t.Fatal("corrupt policy enabled the tunnel")
	}
}
