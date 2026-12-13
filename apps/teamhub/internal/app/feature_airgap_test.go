package app

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/urlpreview"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicekey"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestLocalAirgapEndpointGuardsRemoteAndSyncsNodeServices(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	airgap.ResetBlockedCount()
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
		airgap.ResetBlockedCount()
	})

	var nodeEnabled atomic.Bool
	var nodeSyncCalls atomic.Int32
	nodeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-internal-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/internal/v1/local/airgap" {
			if r.Method == http.MethodPut {
				var body struct {
					Enabled bool `json:"enabled"`
				}
				_ = json.NewDecoder(r.Body).Decode(&body)
				nodeEnabled.Store(body.Enabled)
				nodeSyncCalls.Add(1)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"enabled":       nodeEnabled.Load(),
				"blocked_count": 2,
				"events":        []any{},
			})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer nodeSrv.Close()

	home := t.TempDir()
	airgap.InitFromEnvOrFile(home)
	a := &App{
		cfg: config.Config{
			AirgapHome:                home,
			NodeServicesURL:           nodeSrv.URL,
			NodeServicesInternalToken: "test-internal-token",
		},
	}

	r := gin.New()
	r.Use(func(c *gin.Context) {
		c.Set("request_id", "test-request-id")
		c.Next()
	})
	r.GET("/v0/local/airgap", a.getLocalAirgapStatus)
	r.PUT("/v0/local/airgap", a.setLocalAirgapStatus)
	r.GET("/v0/local/runtime-modules", a.getLocalRuntimeModules)
	r.PUT("/v0/local/runtime-modules", a.setLocalRuntimeModules)

	// 1. Non-loopback caller (or Companion header) MUST receive 403 FORBIDDEN.
	remoteReq := httptest.NewRequest(http.MethodPut, "http://127.0.0.1:8080/v0/local/airgap", bytes.NewBufferString(`{"enabled":true}`))
	remoteReq.RemoteAddr = "192.168.1.50:5555"
	remoteRec := httptest.NewRecorder()
	r.ServeHTTP(remoteRec, remoteReq)
	if remoteRec.Code != http.StatusForbidden {
		t.Fatalf("remote PUT status = %d, want 403", remoteRec.Code)
	}
	if airgap.Enabled() {
		t.Fatal("remote caller must not enable Air-Gapped Mode")
	}

	// 2. Local loopback caller toggles Air-Gapped Mode ON -> syncs Node Services & persists.
	localReq := httptest.NewRequest(http.MethodPut, "http://127.0.0.1:8080/v0/local/airgap", bytes.NewBufferString(`{"enabled":true,"source":"cli"}`))
	localReq.RemoteAddr = "127.0.0.1:54321"
	localRec := httptest.NewRecorder()
	r.ServeHTTP(localRec, localReq)
	if localRec.Code != http.StatusOK {
		t.Fatalf("local PUT status = %d, body=%s", localRec.Code, localRec.Body.String())
	}
	var status api.AirgapStatus
	if err := json.Unmarshal(localRec.Body.Bytes(), &status); err != nil {
		t.Fatalf("decode AirgapStatus: %v", err)
	}
	if !status.Enabled || status.Enforcement.Teamhub != api.AirgapEnforcementStatusActive || status.Enforcement.NodeServices != api.AirgapEnforcementStatusActive {
		t.Fatalf("unexpected AirgapStatus: %+v", status)
	}
	if status.BlockedCount != 2 || nodeSyncCalls.Load() != 1 {
		t.Fatalf("expected node blocked count=2 and 1 sync call, got count=%d calls=%d", status.BlockedCount, nodeSyncCalls.Load())
	}

	// 3. Runtime modules toggle updates local paused state without DB mutation.
	modReq := httptest.NewRequest(http.MethodPut, "http://127.0.0.1:8080/v0/local/runtime-modules", bytes.NewBufferString(`{"disabled_ids":["routines-proactive"]}`))
	modReq.RemoteAddr = "127.0.0.1:54321"
	modRec := httptest.NewRecorder()
	r.ServeHTTP(modRec, modReq)
	if modRec.Code != http.StatusOK {
		t.Fatalf("runtime-modules PUT status = %d", modRec.Code)
	}
	if !a.runtimeModules.isDisabled("routines-proactive") {
		t.Fatal("expected routines-proactive to be marked disabled")
	}
}

func TestTeamHubAirgapZeroByteOutboundBlock(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	// Enable Air-Gapped Mode and verify TeamHub outbound clients (URL preview,
	// cloud voice-key checker, and default transport) refuse off-device hosts
	// with 0 bytes sent and record blocked_by_airgap events.
	if _, err := airgap.SetEnabled(true, "test", false); err != nil {
		t.Fatalf("enable airgap: %v", err)
	}

	prober := urlpreview.New()
	framing, err := prober.Probe(context.Background(), "https://example.com/article", "http")
	if err != nil || framing != urlpreview.Unknown {
		t.Fatalf("expected urlpreview.Probe to return Unknown with 0 network I/O under Air-Gapped Mode, got framing=%q err=%v", framing, err)
	}

	checker := voicekey.NewHTTPChecker()
	if err := checker.Check(context.Background(), voicekey.Soniox, "test-key"); err == nil {
		t.Fatal("expected cloud voicekey.Check to fail closed under Air-Gapped Mode")
	}

	events := networkactivity.Device.Snapshot("")
	foundAirgapBlock := false
	for _, ev := range events {
		if ev.Reason == networkactivity.ReasonBlockedByAirgap && ev.Sent == 0 && ev.Received == 0 {
			foundAirgapBlock = true
			break
		}
	}
	if !foundAirgapBlock {
		t.Fatalf("expected blocked_by_airgap 0-byte event in networkactivity.Device, got %+v", events)
	}
}
