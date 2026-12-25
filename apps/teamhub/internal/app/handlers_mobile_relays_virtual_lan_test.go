package app

import (
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companionclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func loopbackRelayGinContext(method, targetURL, body string) (*gin.Context, *httptest.ResponseRecorder) {
	c, rec := companionGinContext(method, targetURL, body)
	c.Request.RemoteAddr = "127.0.0.1:51234"
	c.Request.Host = "127.0.0.1:8080"
	return c, rec
}

func TestUpdateMobileRelaysManualVirtualNetHostsSecurityAndValidation(t *testing.T) {
	t.Parallel()

	a, _ := newTestCompanionApp(t, companionclient.Options{})
	a.mobileRelays = &testMobileRelayStore{enabled: true}

	// 1. Local host computer succeeds and merges Tailscale vs VPN buckets.
	c, rec := loopbackRelayGinContext(
		http.MethodPatch,
		"/v0/mobile/relays",
		`{"manual_virtual_net_hosts":["10.126.126.9","easytier.home.arpa","100.88.9.9","mac-mini.tail123.ts.net"]}`,
	)
	a.updateMobileRelays(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("local host PATCH /v0/mobile/relays = %d %s", rec.Code, rec.Body.String())
	}
	var listResp httpapi.MobileRelayNodeList
	if err := json.Unmarshal(rec.Body.Bytes(), &listResp); err != nil {
		t.Fatal(err)
	}
	if listResp.ManualVirtualNetHosts == nil || !slices.Equal(*listResp.ManualVirtualNetHosts, []string{
		"10.126.126.9",
		"easytier.home.arpa",
		"100.88.9.9",
		"mac-mini.tail123.ts.net",
	}) {
		t.Fatalf("ManualVirtualNetHosts = %v", listResp.ManualVirtualNetHosts)
	}
	if listResp.VpnAddresses == nil || !slices.Equal(*listResp.VpnAddresses, []string{"10.126.126.9", "easytier.home.arpa"}) {
		t.Fatalf("VpnAddresses = %v", listResp.VpnAddresses)
	}
	if listResp.TailscaleAddresses == nil || !slices.Equal(*listResp.TailscaleAddresses, []string{"100.88.9.9", "mac-mini.tail123.ts.net"}) {
		t.Fatalf("TailscaleAddresses = %v", listResp.TailscaleAddresses)
	}

	// Companion status reflects the same vpn_addresses and manual_virtual_net_hosts.
	statusResp := a.toCompanionRelayStatusResponse(companionclient.RelayStatusView{Enabled: true})
	if statusResp.VpnAddresses == nil || !slices.Equal(*statusResp.VpnAddresses, []string{"10.126.126.9", "easytier.home.arpa"}) {
		t.Fatalf("CompanionRelayStatusResponse.VpnAddresses = %v", statusResp.VpnAddresses)
	}
	if statusResp.ManualVirtualNetHosts == nil || len(*statusResp.ManualVirtualNetHosts) != 4 {
		t.Fatalf("CompanionRelayStatusResponse.ManualVirtualNetHosts = %v", statusResp.ManualVirtualNetHosts)
	}

	// 2. Permission red line: Paired Phone over Noise_XK MUST receive 403 RELAY_PRIVATE_FROM_PHONE.
	t.Run("rejects_paired_phone_session_with_403_RELAY_PRIVATE_FROM_PHONE", func(t *testing.T) {
		pc, prec := loopbackRelayGinContext(
			http.MethodPatch,
			"/v0/mobile/relays",
			`{"manual_virtual_net_hosts":["10.126.126.99"]}`,
		)
		pc.Request = pc.Request.WithContext(mobilegateway.WithPhoneSession(pc.Request.Context(), []byte("phone_digest")))
		a.updateMobileRelays(pc)
		if prec.Code != http.StatusForbidden || !strings.Contains(prec.Body.String(), "RELAY_PRIVATE_FROM_PHONE") {
			t.Fatalf("phone session PATCH = %d %s, want 403 RELAY_PRIVATE_FROM_PHONE", prec.Code, prec.Body.String())
		}
		if slices.Contains(a.mobileGateway.ManualVirtualNetHosts(), "10.126.126.99") {
			t.Fatal("phone mutation unexpectedly modified gateway manual hosts")
		}
	})

	// 3. Companion Gateway phone headers MUST receive 403 RELAY_PRIVATE_FROM_PHONE.
	t.Run("rejects_companion_phone_headers_with_403_RELAY_PRIVATE_FROM_PHONE", func(t *testing.T) {
		cc, crec := loopbackRelayGinContext(
			http.MethodPatch,
			"/v0/mobile/relays",
			`{"manual_virtual_net_hosts":["10.126.126.88"]}`,
		)
		cc.Request.Header.Set("X-Linger-Companion-Device-Id", "phone-device-1")
		a.updateMobileRelays(cc)
		if crec.Code != http.StatusForbidden || !strings.Contains(crec.Body.String(), "RELAY_PRIVATE_FROM_PHONE") {
			t.Fatalf("companion phone PATCH = %d %s, want 403 RELAY_PRIVATE_FROM_PHONE", crec.Code, crec.Body.String())
		}
	})

	// 4. Mesh-forwarded or non-loopback remote caller MUST receive 403 RELAY_PRIVATE_FROM_PHONE.
	t.Run("rejects_mesh_forwarded_and_remote_callers_with_403_RELAY_PRIVATE_FROM_PHONE", func(t *testing.T) {
		mc, mrec := loopbackRelayGinContext(
			http.MethodPatch,
			"/v0/mobile/relays",
			`{"manual_virtual_net_hosts":["10.126.126.77"]}`,
		)
		mc.Request.Header.Set("X-Linger-Mesh-Forwarded", "1")
		a.updateMobileRelays(mc)
		if mrec.Code != http.StatusForbidden || !strings.Contains(mrec.Body.String(), "RELAY_PRIVATE_FROM_PHONE") {
			t.Fatalf("mesh forwarded PATCH = %d %s, want 403 RELAY_PRIVATE_FROM_PHONE", mrec.Code, mrec.Body.String())
		}

		rc, rrec := companionGinContext(
			http.MethodPatch,
			"/v0/mobile/relays",
			`{"manual_virtual_net_hosts":["10.126.126.66"]}`,
		)
		rc.Request.RemoteAddr = "192.168.1.99:5555"
		rc.Request.Host = "192.168.1.42:8080"
		a.updateMobileRelays(rc)
		if rrec.Code != http.StatusForbidden || !strings.Contains(rrec.Body.String(), "RELAY_PRIVATE_FROM_PHONE") {
			t.Fatalf("remote caller PATCH = %d %s, want 403 RELAY_PRIVATE_FROM_PHONE", rrec.Code, rrec.Body.String())
		}
	})

	// 5. Validation failures return 400 and do not mutate stored hosts.
	t.Run("rejects_invalid_hosts_and_over_limit", func(t *testing.T) {
		for _, body := range []string{
			`{}`,
			`{"manual_virtual_net_hosts":["http://10.126.126.2"]}`,
			`{"manual_virtual_net_hosts":["10.126.126.2:39081"]}`,
			`{"manual_virtual_net_hosts":["10.126.126.2/path"]}`,
			`{"manual_virtual_net_hosts":["user@10.126.126.2"]}`,
			`{"manual_virtual_net_hosts":["*.easytier.local"]}`,
			`{"manual_virtual_net_hosts":["198.18.0.1"]}`,
			`{"manual_virtual_net_hosts":["127.0.0.1"]}`,
			`{"manual_virtual_net_hosts":["10.1.1.1","10.1.1.2","10.1.1.3","10.1.1.4","10.1.1.5","10.1.1.6","10.1.1.7","10.1.1.8","10.1.1.9"]}`,
		} {
			vc, vrec := loopbackRelayGinContext(http.MethodPatch, "/v0/mobile/relays", body)
			a.updateMobileRelays(vc)
			if vrec.Code != http.StatusBadRequest {
				t.Errorf("PATCH %s = %d %s, want 400", body, vrec.Code, vrec.Body.String())
			}
		}
	})

	// 6. Desktop loopback internal bearer token authorizes PATCH /v0/mobile/relays.
	t.Run("desktop_loopback_bearer_token_authorizes_manual_virtual_net_sync", func(t *testing.T) {
		gin.SetMode(gin.TestMode)
		secret := make([]byte, 32)
		_, _ = rand.Read(secret)
		gwKey, err := mobilegateway.NewStaticKey(secret)
		if err != nil {
			t.Fatal(err)
		}
		appWithToken := &App{}
		appWithToken.cfg.TeamHubInternalToken = "desktop-local-secret-token"
		appWithToken.mobileRelays = &testMobileRelayStore{enabled: true}
		appWithToken.mobileGateway = mobilegateway.New(mobilegateway.Config{
			Key:          gwKey,
			ComputerName: "DesktopMac",
		}, http.NotFoundHandler(), nil, nil)

		r := gin.New()
		r.PATCH("/v0/mobile/relays", appWithToken.requireSessionOrLocalControl(), appWithToken.updateMobileRelays)

		req := httptest.NewRequest(http.MethodPatch, "http://127.0.0.1:8080/v0/mobile/relays", strings.NewReader(`{"manual_virtual_net_hosts":["10.126.126.5"]}`))
		req.RemoteAddr = "127.0.0.1:43210"
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer desktop-local-secret-token")
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("loopback bearer PATCH = %d %s, want 200", w.Code, w.Body.String())
		}
		if !slices.Equal(appWithToken.mobileGateway.ManualVirtualNetHosts(), []string{"10.126.126.5"}) {
			t.Fatalf("ManualVirtualNetHosts = %v", appWithToken.mobileGateway.ManualVirtualNetHosts())
		}
	})
}
