package app

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companionclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type failingSetAllEnabledRelayStore struct {
	testMobileRelayStore
	setAllErr error
}

func (s *failingSetAllEnabledRelayStore) SetAllEnabled(_ context.Context, _ bool) (bool, error) {
	return s.enabled, s.setAllErr
}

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

		r.GET("/v0/mobile/relays", appWithToken.requireSessionOrLocalControl(), appWithToken.listMobileRelayNodes)
		getReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8080/v0/mobile/relays", nil)
		getReq.RemoteAddr = "127.0.0.1:43211"
		getReq.Header.Set("Authorization", "Bearer desktop-local-secret-token")
		getW := httptest.NewRecorder()
		r.ServeHTTP(getW, getReq)
		if getW.Code != http.StatusOK {
			t.Fatalf("loopback bearer GET = %d %s, want 200", getW.Code, getW.Body.String())
		}
		var getResp httpapi.MobileRelayNodeList
		if err := json.Unmarshal(getW.Body.Bytes(), &getResp); err != nil {
			t.Fatal(err)
		}
		if getResp.ManualVirtualNetHosts == nil || !slices.Equal(*getResp.ManualVirtualNetHosts, []string{"10.126.126.5"}) {
			t.Fatalf("loopback bearer GET ManualVirtualNetHosts = %v", getResp.ManualVirtualNetHosts)
		}
	})

	// 7. GET /v0/mobile/relays and Companion status omit manual_virtual_net_hosts AND strip host-configured
	// manual entries from vpn_addresses / tailscale_addresses for PhoneSession and remote callers.
	t.Run("redacts_manual_virtual_net_hosts_on_phone_and_remote_reads", func(t *testing.T) {
		secret := make([]byte, 32)
		_, _ = rand.Read(secret)
		gwKey, err := mobilegateway.NewStaticKey(secret)
		if err != nil {
			t.Fatal(err)
		}
		gw := mobilegateway.New(mobilegateway.Config{
			Key:          gwKey,
			ComputerName: "StudioMac",
			LANAddress:   ":0",
			InterfaceAddrsFunc: func() []mobilegateway.InterfaceAddrEntry {
				return []mobilegateway.InterfaceAddrEntry{
					{Name: "en0", Address: "192.168.1.42", PrefixBits: 24},
					{Name: "et_0", Address: "10.126.126.2", PrefixBits: 24},
					{Name: "utun4", Address: "100.88.1.2", PrefixBits: 32},
				}
			},
		}, http.NotFoundHandler(), nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
		runCtx, cancel := context.WithCancel(context.Background())
		runDone := make(chan struct{})
		go func() {
			defer close(runDone)
			gw.Run(runCtx)
		}()
		t.Cleanup(func() {
			cancel()
			<-runDone
		})
		for range 100 {
			if len(gw.AutoDirectAddressBuckets().VPN) > 0 {
				break
			}
			// Yield briefly until serveLAN binds the ephemeral port.
			select {
			case <-runDone:
				t.Fatal("gateway exited before binding LAN port")
			default:
			}
			time.Sleep(10 * time.Millisecond)
		}
		if len(gw.AutoDirectAddressBuckets().VPN) == 0 {
			t.Fatal("gateway did not bind ephemeral LAN port in time")
		}
		redactApp := &App{
			mobileRelays:  &testMobileRelayStore{enabled: true},
			mobileGateway: gw,
		}
		if _, err := redactApp.mobileGateway.SetManualVirtualNetHosts([]string{
			"10.126.126.9",
			"easytier.home.arpa",
			"mac-mini.tail123.ts.net",
		}); err != nil {
			t.Fatalf("SetManualVirtualNetHosts: %v", err)
		}

		// Local host GET still sees manual_virtual_net_hosts and merged vpn_addresses.
		lc, lrec := loopbackRelayGinContext(http.MethodGet, "/v0/mobile/relays", "")
		redactApp.listMobileRelayNodes(lc)
		if lrec.Code != http.StatusOK || !strings.Contains(lrec.Body.String(), `"manual_virtual_net_hosts"`) {
			t.Fatalf("local GET = %d %s, want manual_virtual_net_hosts present", lrec.Code, lrec.Body.String())
		}
		var localList httpapi.MobileRelayNodeList
		if err := json.Unmarshal(lrec.Body.Bytes(), &localList); err != nil {
			t.Fatal(err)
		}
		if localList.VpnAddresses == nil || !slices.Contains(*localList.VpnAddresses, "easytier.home.arpa") || !slices.Contains(*localList.VpnAddresses, "10.126.126.2") {
			t.Fatalf("local GET VpnAddresses = %v, want manual + auto VPN", localList.VpnAddresses)
		}

		// Paired Phone session GET must NOT leak manual_virtual_net_hosts OR any manual host string anywhere in response.
		pc, prec := loopbackRelayGinContext(http.MethodGet, "/v0/mobile/relays", "")
		pc.Request = pc.Request.WithContext(mobilegateway.WithPhoneSession(pc.Request.Context(), []byte("phone_digest")))
		redactApp.listMobileRelayNodes(pc)
		if prec.Code != http.StatusOK {
			t.Fatalf("phone GET = %d %s", prec.Code, prec.Body.String())
		}
		phoneBody := prec.Body.String()
		for _, secretHost := range []string{`"manual_virtual_net_hosts"`, "10.126.126.9", "easytier.home.arpa", "mac-mini.tail123.ts.net"} {
			if strings.Contains(phoneBody, secretHost) {
				t.Fatalf("phone GET unexpectedly leaked %s: %s", secretHost, phoneBody)
			}
		}
		var phoneList httpapi.MobileRelayNodeList
		if err := json.Unmarshal(prec.Body.Bytes(), &phoneList); err != nil {
			t.Fatal(err)
		}
		if phoneList.VpnAddresses == nil || !slices.Equal(*phoneList.VpnAddresses, []string{"10.126.126.2"}) {
			t.Fatalf("phone GET VpnAddresses = %v, want only auto-discovered [10.126.126.2]", phoneList.VpnAddresses)
		}
		if phoneList.TailscaleAddresses == nil || !slices.Equal(*phoneList.TailscaleAddresses, []string{"100.88.1.2"}) {
			t.Fatalf("phone GET TailscaleAddresses = %v, want only auto-discovered [100.88.1.2]", phoneList.TailscaleAddresses)
		}

		// Companion status response for PhoneSession must NOT leak manual_virtual_net_hosts or manual hosts in vpn_addresses.
		phoneRelayResp := redactApp.toCompanionRelayStatusResponseForRequest(pc.Request, companionclient.RelayStatusView{Enabled: true})
		if phoneRelayResp.ManualVirtualNetHosts != nil {
			t.Fatalf("phone CompanionRelayStatusResponse leaked ManualVirtualNetHosts = %v", phoneRelayResp.ManualVirtualNetHosts)
		}
		phoneCompanionJSON, err := json.Marshal(phoneRelayResp)
		if err != nil {
			t.Fatal(err)
		}
		for _, secretHost := range []string{`"manual_virtual_net_hosts"`, "10.126.126.9", "easytier.home.arpa", "mac-mini.tail123.ts.net"} {
			if strings.Contains(string(phoneCompanionJSON), secretHost) {
				t.Fatalf("phone CompanionRelayStatusResponse unexpectedly leaked %s: %s", secretHost, string(phoneCompanionJSON))
			}
		}
		if phoneRelayResp.VpnAddresses == nil || !slices.Equal(*phoneRelayResp.VpnAddresses, []string{"10.126.126.2"}) {
			t.Fatalf("phone CompanionRelayStatusResponse.VpnAddresses = %v, want [10.126.126.2]", phoneRelayResp.VpnAddresses)
		}

		// Non-loopback remote GET must NOT leak manual_virtual_net_hosts or manual hosts in vpn_addresses.
		rc, rrec := companionGinContext(http.MethodGet, "/v0/mobile/relays", "")
		rc.Request.RemoteAddr = "192.168.1.99:5555"
		rc.Request.Host = "192.168.1.42:8080"
		redactApp.listMobileRelayNodes(rc)
		if rrec.Code != http.StatusOK {
			t.Fatalf("remote GET = %d %s", rrec.Code, rrec.Body.String())
		}
		remoteBody := rrec.Body.String()
		for _, secretHost := range []string{`"manual_virtual_net_hosts"`, "10.126.126.9", "easytier.home.arpa", "mac-mini.tail123.ts.net"} {
			if strings.Contains(remoteBody, secretHost) {
				t.Fatalf("remote GET unexpectedly leaked %s: %s", secretHost, remoteBody)
			}
		}
		var remoteList httpapi.MobileRelayNodeList
		if err := json.Unmarshal(rrec.Body.Bytes(), &remoteList); err != nil {
			t.Fatal(err)
		}
		if remoteList.VpnAddresses == nil || !slices.Equal(*remoteList.VpnAddresses, []string{"10.126.126.2"}) {
			t.Fatalf("remote GET VpnAddresses = %v, want [10.126.126.2]", remoteList.VpnAddresses)
		}

		// PhoneSession PATCH still returns 403 RELAY_PRIVATE_FROM_PHONE.
		pp, pprec := loopbackRelayGinContext(http.MethodPatch, "/v0/mobile/relays", `{"manual_virtual_net_hosts":["10.126.126.55"]}`)
		pp.Request = pp.Request.WithContext(mobilegateway.WithPhoneSession(pp.Request.Context(), []byte("phone_digest")))
		redactApp.updateMobileRelays(pp)
		if pprec.Code != http.StatusForbidden || !strings.Contains(pprec.Body.String(), "RELAY_PRIVATE_FROM_PHONE") {
			t.Fatalf("phone PATCH = %d %s, want 403 RELAY_PRIVATE_FROM_PHONE", pprec.Code, pprec.Body.String())
		}
	})

	// 8. Atomicity: when DB SetAllEnabled fails, manual_virtual_net_hosts is NOT written to memory or disk.
	t.Run("does_not_persist_manual_hosts_when_set_all_enabled_fails", func(t *testing.T) {
		persistPath := filepath.Join(t.TempDir(), "manual-virtual-net-hosts.json")
		secret := make([]byte, 32)
		_, _ = rand.Read(secret)
		gwKey, err := mobilegateway.NewStaticKey(secret)
		if err != nil {
			t.Fatal(err)
		}
		gw := mobilegateway.New(mobilegateway.Config{
			Key:                       gwKey,
			ComputerName:              "AtomicMac",
			ManualVirtualNetHostsPath: persistPath,
		}, http.NotFoundHandler(), nil, nil)
		if _, err := gw.SetManualVirtualNetHosts([]string{"10.126.126.1"}); err != nil {
			t.Fatal(err)
		}
		atomicApp := &App{
			logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
			mobileGateway: gw,
			mobileRelays: &failingSetAllEnabledRelayStore{
				testMobileRelayStore: testMobileRelayStore{enabled: true},
				setAllErr:            errors.New("db unavailable"),
			},
		}

		fc, frec := loopbackRelayGinContext(
			http.MethodPatch,
			"/v0/mobile/relays",
			`{"enabled":false,"manual_virtual_net_hosts":["10.126.126.9"]}`,
		)
		atomicApp.updateMobileRelays(fc)
		if frec.Code != http.StatusInternalServerError {
			t.Fatalf("PATCH with failing SetAllEnabled = %d %s, want 500", frec.Code, frec.Body.String())
		}
		if got := gw.ManualVirtualNetHosts(); !slices.Equal(got, []string{"10.126.126.1"}) {
			t.Fatalf("ManualVirtualNetHosts mutated on DB error: got %v, want [10.126.126.1]", got)
		}
		// Reload from disk to confirm no half-written file persisted.
		reloaded := mobilegateway.New(mobilegateway.Config{
			Key:                       gwKey,
			ComputerName:              "AtomicMac",
			ManualVirtualNetHostsPath: persistPath,
		}, http.NotFoundHandler(), nil, nil)
		if got := reloaded.ManualVirtualNetHosts(); !slices.Equal(got, []string{"10.126.126.1"}) {
			t.Fatalf("persisted file mutated on DB error: got %v, want [10.126.126.1]", got)
		}
	})
}
