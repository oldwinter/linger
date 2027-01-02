package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pairedphone"
)

func TestDeviceAuditHostControlInactivitySweepAndRelayImpact(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	chainFile := filepath.Join(dir, "mobile-relay-chain.json")
	auditFile := filepath.Join(dir, "mobile-device-audit-lingerx.jsonl")

	key, err := mobilegateway.NewStaticKey([]byte("0123456789abcdef0123456789abcdef"))
	if err != nil {
		t.Fatalf("static key: %v", err)
	}

	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	nowFn := func() time.Time { return now }

	memPhones := pairedphone.NewInMemoryPhoneStore(nowFn)
	basePaired := now.Add(-150 * 24 * time.Hour)
	memPhones.AddApproved("phone_healthy", "acc_1", "My Phone", "ios", []byte("k1-00000000000000000000000000000"), basePaired, now.Add(-2*24*time.Hour))
	memPhones.AddApproved("phone_warn", "acc_1", "Backup Tablet", "ios", []byte("k2-00000000000000000000000000000"), basePaired, now.Add(-85*24*time.Hour))
	memPhones.AddApproved("phone_unsafe", "acc_1", "../.ssh/id_ed25519", "ios", []byte("k4-00000000000000000000000000000"), basePaired, now.Add(-1*24*time.Hour))
	memPhones.AddApproved("phone_expired", "acc_1", "/Users/alice/stale-phone", "android", []byte("k3-00000000000000000000000000000"), basePaired, now.Add(-91*24*time.Hour))

	gw := mobilegateway.New(mobilegateway.Config{
		Key:                    key,
		RelayChainSettingsPath: chainFile,
	}, http.NotFoundHandler(), memPhones, nil)
	gw.ConfigureDeviceAudit(mobilegateway.NewDeviceAuditStore(auditFile, nowFn))

	inactivityMonitor := pairedphone.NewInactivityMonitor(nil)
	inactivityMonitor.SetClock(nowFn)
	inactivityMonitor.SetBackend(memPhones)

	application := &App{
		mobileGateway:    gw,
		deviceInactivity: inactivityMonitor,
	}
	application.cfg.TeamHubInternalToken = "device-audit-host-token"
	inactivityMonitor.SetAutoRevokeHook(application.onPairedPhoneAutoRevoked)
	gw.AttachPhoneInactivityGuard(inactivityMonitor.EnforceBeforeResume)

	router := gin.New()
	application.registerIntranetTunnelControl(router)

	invoke := func(method, path, body string, alter func(*http.Request)) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "http://127.0.0.1:8080"+path, strings.NewReader(body))
		req.RemoteAddr = "127.0.0.1:52000"
		req.Header.Set("Authorization", "Bearer device-audit-host-token")
		req.Header.Set("Content-Type", "application/json")
		if alter != nil {
			alter(req)
		}
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		return w
	}

	// 1. Host-only auth enforced across all device-audit endpoints.
	for _, endpoint := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, mobilegateway.DeviceAuditControlPath, ""},
		{http.MethodPost, mobilegateway.DeviceAuditSweepPath, ""},
		{http.MethodPost, mobilegateway.DeviceAuditRelayImpactPath, `{"id":"r1","action":"disable"}`},
	} {
		for _, alter := range []func(*http.Request){
			func(r *http.Request) { r.Header.Del("Authorization") },
			func(r *http.Request) { r.Header.Set("Origin", "http://127.0.0.1:8080") },
			func(r *http.Request) {
				*r = *r.WithContext(mobilegateway.WithPhoneSession(r.Context(), []byte("phone-session")))
			},
			func(r *http.Request) { r.RemoteAddr = "192.168.1.90:4321" },
		} {
			if w := invoke(endpoint.method, endpoint.path, endpoint.body, alter); w.Code != http.StatusForbidden {
				t.Fatalf("expected 403 on %s %s, got %d %s", endpoint.method, endpoint.path, w.Code, w.Body.String())
			}
		}
	}

	// 2. Reject unknown/privacy-bearing fields in relay-impact body.
	if w := invoke(http.MethodPost, mobilegateway.DeviceAuditRelayImpactPath, `{"id":"r1","action":"disable","prompt":"secret"}`, nil); w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unknown field on relay-impact, got %d %s", w.Code, w.Body.String())
	}

	// 3. Initial GET /v0/local/device-audit runs lazy 90-day inactivity sweep,
	// auto-revoking phone_expired once and sanitizing its path-like device name.
	w := invoke(http.MethodGet, mobilegateway.DeviceAuditControlPath, "", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("GET device-audit failed: %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "/Users/alice") || strings.Contains(w.Body.String(), "id_ed25519") {
		t.Fatalf("response leaked unsafe device name: %s", w.Body.String())
	}
	var snap deviceAuditSnapshotResponse
	if err := json.Unmarshal(w.Body.Bytes(), &snap); err != nil {
		t.Fatalf("decode device-audit snapshot: %v", err)
	}
	if snap.RetentionDays != 30 || snap.MaxEntries != 500 || snap.InactivityAutoRevokeDays != 90 || snap.InactivityWarningLeadDays != 7 {
		t.Fatalf("unexpected policy constants: %+v", snap)
	}
	if len(snap.Devices) != 3 {
		t.Fatalf("expected 3 remaining active devices after 90d sweep, got %+v", snap.Devices)
	}
	var foundWarn, foundSanitizedUnsafe bool
	for _, dev := range snap.Devices {
		if dev.DeviceID == "phone_warn" {
			foundWarn = true
			if !dev.Warning || dev.InactiveDays != 85 || dev.DaysUntilAutoRevoke != 5 {
				t.Fatalf("unexpected warning device status: %+v", dev)
			}
		}
		if dev.DeviceID == "phone_unsafe" {
			foundSanitizedUnsafe = dev.DeviceName == "Paired Device"
		}
	}
	if !foundWarn || !foundSanitizedUnsafe {
		t.Fatalf("missing expected devices in snapshot: %+v", snap.Devices)
	}
	if len(snap.Entries) != 1 || snap.Entries[0].EventType != mobilegateway.DeviceAuditEventRevokedInactive90d || snap.Entries[0].InactiveDays != 91 || snap.Entries[0].DeviceName != "" {
		t.Fatalf("unexpected audit entries after lazy sweep: %+v", snap.Entries)
	}

	// Backfill sanitized device name on device_connected/device_disconnected when missing.
	gw.RecordDeviceAudit(mobilegateway.DeviceAuditEntry{
		DeviceID:  "phone_healthy",
		EventType: mobilegateway.DeviceAuditEventConnected,
		Outcome:   mobilegateway.DeviceAuditOutcomeOK,
	})
	gw.RecordDeviceAudit(mobilegateway.DeviceAuditEntry{
		DeviceID:  "phone_unsafe",
		EventType: mobilegateway.DeviceAuditEventDisconnected,
		Outcome:   mobilegateway.DeviceAuditOutcomeOK,
	})
	w = invoke(http.MethodGet, mobilegateway.DeviceAuditControlPath, "", nil)
	if w.Code != http.StatusOK || strings.Contains(w.Body.String(), "id_ed25519") {
		t.Fatalf("backfill snapshot check failed: %d %s", w.Code, w.Body.String())
	}
	var backfillSnap deviceAuditSnapshotResponse
	if err := json.Unmarshal(w.Body.Bytes(), &backfillSnap); err != nil {
		t.Fatalf("decode backfill snapshot: %v", err)
	}
	if len(backfillSnap.Entries) != 3 ||
		backfillSnap.Entries[0].EventType != mobilegateway.DeviceAuditEventDisconnected ||
		backfillSnap.Entries[0].DeviceName != "" ||
		backfillSnap.Entries[1].EventType != mobilegateway.DeviceAuditEventConnected ||
		backfillSnap.Entries[1].DeviceName != "My Phone" {
		t.Fatalf("unexpected backfilled entries: %+v", backfillSnap.Entries)
	}

	// Repeat sweep is idempotent (revoked_count=0 and still 3 entries).
	w = invoke(http.MethodPost, mobilegateway.DeviceAuditSweepPath, "", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("POST device-audit sweep failed: %d %s", w.Code, w.Body.String())
	}
	var sweepResp deviceAuditSweepResponse
	if err := json.Unmarshal(w.Body.Bytes(), &sweepResp); err != nil {
		t.Fatalf("decode sweep response: %v", err)
	}
	if sweepResp.RevokedCount != 0 || len(sweepResp.Entries) != 3 {
		t.Fatalf("expected idempotent repeat sweep, got %+v", sweepResp)
	}

	// 4. Add a self-hosted relay, preview disable impact, then disable & remove to verify audit entries.
	if w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, `{"action":"add","id":"r_home","label":"Home Primary","url":"wss://home.example.com","enabled":true}`, nil); w.Code != http.StatusOK {
		t.Fatalf("add relay failed: %d %s", w.Code, w.Body.String())
	}
	w = invoke(http.MethodPost, mobilegateway.DeviceAuditRelayImpactPath, `{"id":"r_home","action":"disable"}`, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("relay impact failed: %d %s", w.Code, w.Body.String())
	}
	if strings.Contains(w.Body.String(), "id_ed25519") {
		t.Fatalf("relay impact response leaked unsafe device name: %s", w.Body.String())
	}
	var impact mobilegateway.RelayImpactPreview
	if err := json.Unmarshal(w.Body.Bytes(), &impact); err != nil {
		t.Fatalf("decode relay impact: %v", err)
	}
	if !impact.WouldLeaveNoEnabledRelays || impact.AffectedCount != 3 || impact.RelayLabel != "Home Primary" {
		t.Fatalf("unexpected relay impact: %+v", impact)
	}

	if w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, `{"action":"set_enabled","id":"r_home","enabled":false}`, nil); w.Code != http.StatusOK {
		t.Fatalf("disable relay failed: %d %s", w.Code, w.Body.String())
	}
	if w = invoke(http.MethodPut, mobilegateway.RelayChainControlPath, `{"action":"remove","id":"r_home"}`, nil); w.Code != http.StatusOK {
		t.Fatalf("remove relay failed: %d %s", w.Code, w.Body.String())
	}

	// Audit log now contains relay_removed (newest), relay_disabled, disconnected, connected, and device_revoked_inactive_90d.
	w = invoke(http.MethodGet, mobilegateway.DeviceAuditControlPath, "", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("final GET device-audit failed: %d %s", w.Code, w.Body.String())
	}
	var finalSnap deviceAuditSnapshotResponse
	if err := json.Unmarshal(w.Body.Bytes(), &finalSnap); err != nil {
		t.Fatalf("decode final snapshot: %v", err)
	}
	if len(finalSnap.Entries) != 5 ||
		finalSnap.Entries[0].EventType != mobilegateway.DeviceAuditEventRelayRemoved ||
		finalSnap.Entries[1].EventType != mobilegateway.DeviceAuditEventRelayDisabled ||
		finalSnap.Entries[4].EventType != mobilegateway.DeviceAuditEventRevokedInactive90d {
		t.Fatalf("unexpected final audit entries: %+v", finalSnap.Entries)
	}

	// Verify on-disk JSONL contains zero URLs or paths and has 0o600 permissions.
	rawDisk, err := os.ReadFile(auditFile)
	if err != nil {
		t.Fatalf("read audit JSONL: %v", err)
	}
	if strings.Contains(string(rawDisk), "wss://") || strings.Contains(string(rawDisk), "/Users/alice") {
		t.Fatalf("on-disk JSONL leaked forbidden URL or path: %s", string(rawDisk))
	}
	st, err := os.Stat(auditFile)
	if err != nil {
		t.Fatalf("stat audit JSONL: %v", err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 on audit JSONL, got %o", st.Mode().Perm())
	}
}
