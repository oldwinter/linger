package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
)

func TestRelayChainLocalControlAuthLimitsAndInPlaceUpdate(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	chainFile := filepath.Join(dir, "mobile-relay-chain.json")
	key, err := mobilegateway.NewStaticKey([]byte("fedcba9876543210fedcba9876543210"))
	if err != nil {
		t.Fatalf("static key: %v", err)
	}
	newGateway := func() *mobilegateway.Gateway {
		return mobilegateway.New(mobilegateway.Config{
			Key:                    key,
			RelayChainSettingsPath: chainFile,
		}, http.NotFoundHandler(), nil, nil)
	}

	application := &App{mobileGateway: newGateway()}
	application.cfg.TeamHubInternalToken = "relay-chain-host-token"
	router := gin.New()
	application.registerIntranetTunnelControl(router)

	invoke := func(method, path, body string, alter func(*http.Request)) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "http://127.0.0.1:8080"+path, strings.NewReader(body))
		req.RemoteAddr = "127.0.0.1:51234"
		req.Header.Set("Authorization", "Bearer relay-chain-host-token")
		req.Header.Set("Content-Type", "application/json")
		if alter != nil {
			alter(req)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}

	// Host-only auth checks: reject missing/wrong token, Origin header, phone session, and remote IP.
	for _, alter := range []func(*http.Request){
		func(r *http.Request) { r.Header.Del("Authorization") },
		func(r *http.Request) { r.Header.Set("Authorization", "Bearer wrong") },
		func(r *http.Request) { r.Header.Set("Origin", "http://127.0.0.1:8080") },
		func(r *http.Request) { r.Header.Set("Origin", "https://evil.example") },
	} {
		if w := invoke(http.MethodGet, mobilegateway.RelayChainControlPath, "", alter); w.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for untrusted caller, got %d %s", w.Code, w.Body.String())
		}
	}
	for _, alter := range []func(*http.Request){
		func(r *http.Request) {
			*r = *r.WithContext(mobilegateway.WithPhoneSession(r.Context(), []byte("phone-session")))
		},
		func(r *http.Request) { r.Header.Set("X-Linger-Companion-Device-ID", "phone-1") },
		func(r *http.Request) { r.RemoteAddr = "192.168.1.50:4444" },
	} {
		w := invoke(http.MethodGet, mobilegateway.RelayChainControlPath, "", alter)
		if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "RELAY_PRIVATE_FROM_PHONE") {
			t.Fatalf("expected RELAY_PRIVATE_FROM_PHONE, got %d %s", w.Code, w.Body.String())
		}
	}

	// Initial empty state.
	w := invoke(http.MethodGet, mobilegateway.RelayChainControlPath, "", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("initial GET: %d %s", w.Code, w.Body.String())
	}

	// Add 5 enabled relays.
	for i := range mobilegateway.MaxEnabledRelays {
		body := fmt.Sprintf(`{"action":"add","id":"r%d","label":"Relay %d","url":"wss://r%d.example.com","enabled":true,"auth_token":"tok-%d"}`, i+1, i+1, i+1, i+1)
		w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, body, nil)
		if w.Code != http.StatusOK {
			t.Fatalf("add enabled %d: %d %s", i+1, w.Code, w.Body.String())
		}
		if strings.Contains(w.Body.String(), "tok-") {
			t.Fatalf("response leaked auth token: %s", w.Body.String())
		}
	}

	// 6th enabled relay fails with 409 enabled_relay_limit_exceeded.
	w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, `{"action":"add","url":"wss://r6.example.com","enabled":true}`, nil)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "enabled_relay_limit_exceeded") {
		t.Fatalf("expected 409 enabled_relay_limit_exceeded, got %d %s", w.Code, w.Body.String())
	}

	// Add 3 disabled relays -> total 8 stored.
	for i := mobilegateway.MaxEnabledRelays; i < mobilegateway.MaxStoredRelays; i++ {
		body := fmt.Sprintf(`{"action":"add","id":"r%d","url":"https://r%d.example.com","enabled":false}`, i+1, i+1)
		if w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, body, nil); w.Code != http.StatusOK {
			t.Fatalf("add disabled %d: %d %s", i+1, w.Code, w.Body.String())
		}
	}

	// 9th relay fails with 409 relay_limit_exceeded.
	w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, `{"action":"add","url":"wss://r9.example.com","enabled":false}`, nil)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "relay_limit_exceeded") {
		t.Fatalf("expected 409 relay_limit_exceeded, got %d %s", w.Code, w.Body.String())
	}

	// In-place endpoint update preserves relay ID & updates URL + bare-IP pin.
	pin := strings.Repeat("a", 64)
	updateBody := fmt.Sprintf(`{"action":"update_endpoint","id":"r1","url":"https://203.0.113.55:8443","cert_pin_sha256":"%s"}`, pin)
	w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, updateBody, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("in-place update failed: %d %s", w.Code, w.Body.String())
	}
	var updated mobilegateway.RelayChainStatus
	if err := json.Unmarshal(w.Body.Bytes(), &updated); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if updated.Relays[0].ID != "r1" || updated.Relays[0].URL != "https://203.0.113.55:8443" || !updated.Relays[0].BareIP || updated.Relays[0].CertPinSHA256 != pin {
		t.Fatalf("unexpected updated relay: %+v", updated.Relays[0])
	}

	// Reorder & policy toggle persist across gateway restart.
	w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, `{"action":"reorder","ids":["r2","r1","r3","r4","r5","r6","r7","r8"]}`, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("reorder failed: %d %s", w.Code, w.Body.String())
	}
	w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, `{"action":"set_policy","policy":"auto_best_latency"}`, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("set_policy failed: %d %s", w.Code, w.Body.String())
	}

	application.mobileGateway = newGateway()
	w = invoke(http.MethodGet, mobilegateway.RelayChainControlPath, "", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("reload GET failed: %d %s", w.Code, w.Body.String())
	}
	var reloaded mobilegateway.RelayChainStatus
	if err := json.Unmarshal(w.Body.Bytes(), &reloaded); err != nil {
		t.Fatalf("decode reloaded: %v", err)
	}
	if reloaded.SelectionPolicy != mobilegateway.RelaySelectionAutoBestLatency || reloaded.Relays[0].ID != "r2" || reloaded.Relays[1].URL != "https://203.0.113.55:8443" {
		t.Fatalf("reloaded state mismatch: %+v", reloaded)
	}

	// P1-2: Reloaded gateway flags auth_token_needs_reentry until host rehydrates secrets.
	if reloaded.Relays[0].HasAuthToken || !reloaded.Relays[0].AuthTokenNeedsReentry {
		t.Fatalf("expected auth_token_needs_reentry=true before rehydrate, got %+v", reloaded.Relays[0])
	}
	rehydrateBody := `{"action":"rehydrate_secrets","secrets":{"r2":"SECRET_TOKEN_RELAY_A"}}`
	if w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, rehydrateBody, func(r *http.Request) {
		r.Header.Set("Origin", "https://evil.example")
	}); w.Code != http.StatusForbidden {
		t.Fatalf("rehydrate with Origin must fail 403, got %d", w.Code)
	}
	w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, rehydrateBody, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("rehydrate_secrets failed: %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "SECRET_TOKEN_RELAY_A") {
		t.Fatalf("rehydrate response leaked secret token: %s", w.Body.String())
	}
	var hydrated mobilegateway.RelayChainStatus
	if err := json.Unmarshal(w.Body.Bytes(), &hydrated); err != nil {
		t.Fatalf("decode hydrated: %v", err)
	}
	if !hydrated.Relays[0].HasAuthToken || hydrated.Relays[0].AuthTokenNeedsReentry {
		t.Fatalf("expected hydrated relay r2 to have active auth token, got %+v", hydrated.Relays[0])
	}
	activeRelays := application.mobileGateway.ActiveChainRelays()
	foundRestored := false
	for _, relay := range activeRelays {
		if relay.ID == "r2" && relay.AuthToken == "SECRET_TOKEN_RELAY_A" {
			foundRestored = true
		}
	}
	if !foundRestored {
		t.Fatalf("expected r2 AuthToken restored in ActiveChainRelays, got %+v", activeRelays)
	}

	// P1-6: Reject clear_pin on bare IP, domain->unpinned bare IP, and trailing-dot IPv4.
	w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, `{"action":"update_endpoint","id":"r1","url":"https://203.0.113.55:8443","clear_pin":true}`, nil)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "relay_pin_required") {
		t.Fatalf("expected 400 relay_pin_required for clear_pin on bare IP, got %d %s", w.Code, w.Body.String())
	}
	w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, `{"action":"update_endpoint","id":"r2","url":"https://203.0.113.77:8443"}`, nil)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "relay_pin_required") {
		t.Fatalf("expected 400 relay_pin_required for domain->unpinned bare IP, got %d %s", w.Code, w.Body.String())
	}
	w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, `{"action":"update_endpoint","id":"r2","url":"https://203.0.113.10.:8443"}`, nil)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "invalid_relay_chain") {
		t.Fatalf("expected 400 invalid_relay_chain for trailing-dot IPv4 update, got %d %s", w.Code, w.Body.String())
	}
	w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, `{"action":"remove","id":"r8"}`, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("remove r8 failed: %d %s", w.Code, w.Body.String())
	}
	w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, `{"action":"add","url":"https://203.0.113.10.:8443","enabled":false}`, nil)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "invalid_relay_chain") {
		t.Fatalf("expected 400 invalid_relay_chain for trailing-dot IPv4 add, got %d %s", w.Code, w.Body.String())
	}
}
