package localmodels

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
)

func TestByokPathProxyWithAirlockReversiblyPseudonymizes(t *testing.T) {
	var upstreamSeen string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read upstream body: %v", err)
			http.Error(w, "read error", http.StatusInternalServerError)
			return
		}
		upstreamSeen = string(body)

		// Extract the pseudonym placeholder the cloud model saw and echo it back.
		var req map[string]any
		_ = json.Unmarshal(body, &req)
		reply := "Acknowledged request"
		if msgs, ok := req["messages"].([]any); ok && len(msgs) > 0 {
			if m, ok := msgs[0].(map[string]any); ok {
				if content, ok := m["content"].(string); ok {
					reply = "Echo: " + content
				}
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{"message": map[string]any{"role": "assistant", "content": reply}},
			},
		})
	}))
	defer upstream.Close()

	vault := privacy.NewVault(privacy.VaultConfig{})
	detector := privacy.NewHybridDetector(privacy.DetectorConfig{
		EnableHighEntropy: false,
		Glossary: []privacy.GlossaryEntry{
			{Term: "Project Orion", Category: privacy.CategoryCustomTerm},
		},
	})
	policy := privacy.NewPolicyEngine(privacy.DefaultPolicyConfig())

	proxy, err := startByokPathProxyWithAirlock(
		ByokCredentials{
			Protocol: "openai-chat",
			BaseURL:  upstream.URL,
			Path:     "/v1",
			Endpoint: "/chat/completions",
		},
		upstream.Client().Transport,
		&privacy.AirlockConfig{
			Detector: detector,
			Policy:   policy,
			Vault:    vault,
		},
	)
	if err != nil {
		t.Fatalf("startByokPathProxyWithAirlock: %v", err)
	}
	defer proxy.Close()

	payload := `{"model":"cloud-smart","messages":[{"role":"user","content":"Email alice@corp.example about Project Orion"}]}`
	req, err := http.NewRequest(http.MethodPost, proxy.GatewayURL()+"/v1/chat/completions", bytes.NewBufferString(payload))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(privacy.HeaderSessionID, "sess-byok-airlock-1")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("proxy request: %v", err)
	}
	defer resp.Body.Close()

	rawResp, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.StatusCode, string(rawResp))
	}
	if strings.Contains(upstreamSeen, "alice@corp.example") || strings.Contains(upstreamSeen, "Project Orion") {
		t.Fatalf("upstream saw unredacted PII/term: %s", upstreamSeen)
	}
	if !strings.Contains(string(rawResp), "alice@corp.example") || !strings.Contains(string(rawResp), "Project Orion") {
		t.Fatalf("client response was not rehydrated: %s", string(rawResp))
	}
}
