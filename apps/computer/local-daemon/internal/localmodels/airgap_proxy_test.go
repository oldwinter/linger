package localmodels

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestExternalGatewayMagpieBlockedZeroBytesUnderAirgap(t *testing.T) {
	var magpieHits atomic.Int64
	mockMagpie := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		magpieHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"id":"should-never-happen"}`))
	}))
	defer mockMagpie.Close()

	parsed, err := url.Parse(mockMagpie.URL)
	if err != nil {
		t.Fatalf("parse mock Magpie URL: %v", err)
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil {
		t.Fatalf("parse port: %v", err)
	}

	proxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
		UpstreamPort: port,
	})
	if err != nil {
		t.Fatalf("NewExternalGatewayProxy: %v", err)
	}
	defer proxy.Close()

	lease, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{
		ShortAgentID:          "agent-airgap-test",
		ConversationSessionID: "sess-1",
	})
	if err != nil {
		t.Fatalf("RegisterOperation: %v", err)
	}
	defer lease.Revoke()

	_, _ = airgap.SetEnabled(true, "test", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(false, "test", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	req, err := http.NewRequest(
		http.MethodPost,
		lease.OpenAIBaseURL()+"/chat/completions",
		strings.NewReader(`{"model":"gpt-5","messages":[{"role":"user","content":"secret"}]}`),
	)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("request to local proxy failed: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("status = %d, want 403 Forbidden", resp.StatusCode)
	}
	var payload struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode error payload: %v", err)
	}
	if payload.Error.Code != airgap.ErrorCodeCloudModelBlocked {
		t.Fatalf("error code = %q, want %q", payload.Error.Code, airgap.ErrorCodeCloudModelBlocked)
	}
	if got := magpieHits.Load(); got != 0 {
		t.Fatalf("mock Magpie received %d requests under Air-Gapped Mode, want 0", got)
	}

	events := networkactivity.Device.Snapshot("")
	foundBlocked := false
	for _, ev := range events {
		if ev.State == "blocked" && ev.Reason == networkactivity.ReasonBlockedByAirgap && ev.Sent == 0 && ev.Received == 0 {
			foundBlocked = true
		}
	}
	if !foundBlocked {
		t.Fatalf("expected blocked_by_airgap event in Device ledger, got %+v", events)
	}

	// Turning Air-Gapped Mode off restores forwarding seamlessly with zero restart.
	_, _ = airgap.SetEnabled(false, "test", false)
	req2, _ := http.NewRequest(http.MethodPost, lease.OpenAIBaseURL()+"/chat/completions", strings.NewReader(`{"model":"gpt-5"}`))
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("post-recovery request failed: %v", err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK || magpieHits.Load() != 1 {
		t.Fatalf("expected recovered forwarding after disabling Air-Gapped Mode, status=%d hits=%d", resp2.StatusCode, magpieHits.Load())
	}
}

func TestByokProxyBlocksCloudAndAllowsLocalLoopbackUnderAirgap(t *testing.T) {
	var localHits atomic.Int64
	localOllama := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		localHits.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"choices":[]}`))
	}))
	defer localOllama.Close()

	_, _ = airgap.SetEnabled(true, "test", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(false, "test", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	// 1. Cloud BYOK must be refused with 403 AIRGAP_CLOUD_MODEL_BLOCKED (0 upstream bytes).
	cloudProxy, err := startByokPathProxy(ByokCredentials{
		BaseURL:  "https://api.openai.com",
		Path:     "/v1",
		Endpoint: "/chat/completions",
		Protocol: "openai-chat",
		APIKey:   "sk-test",
	}, nil)
	if err != nil {
		t.Fatalf("startByokPathProxy(cloud): %v", err)
	}
	defer cloudProxy.Close()

	resp, err := http.Post(cloudProxy.PiBaseURL("openai-chat")+"/chat/completions", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("cloud proxy post: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("cloud BYOK status = %d, want 403", resp.StatusCode)
	}

	// 2. Local loopback BYOK (Ollama on 127.0.0.1) MUST work normally under Air-Gapped Mode!
	localProxy, err := startByokPathProxy(ByokCredentials{
		BaseURL:  localOllama.URL,
		Path:     "/v1",
		Endpoint: "/chat/completions",
		Protocol: "openai-chat",
	}, nil)
	if err != nil {
		t.Fatalf("startByokPathProxy(local): %v", err)
	}
	defer localProxy.Close()

	respLocal, err := http.Post(localProxy.PiBaseURL("openai-chat")+"/chat/completions", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("local BYOK post: %v", err)
	}
	defer respLocal.Body.Close()
	if respLocal.StatusCode != http.StatusOK || localHits.Load() != 1 {
		t.Fatalf("local BYOK failed under Air-Gapped Mode: status=%d hits=%d", respLocal.StatusCode, localHits.Load())
	}
}
