package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
)

type staticAirlockProvider struct {
	active bool
	cfg    *privacy.AirlockConfig
}

func (s staticAirlockProvider) AirlockActive() bool                   { return s.active }
func (s staticAirlockProvider) AirlockConfig() *privacy.AirlockConfig { return s.cfg }

func TestExternalGatewayM1BQueryWhitelistAndCaseInsensitiveKind(t *testing.T) {
	var lastPath, lastQuery string
	var lastHeaders http.Header
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastPath = r.URL.Path
		lastQuery = r.URL.RawQuery
		lastHeaders = r.Header.Clone()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"data":[],"content":[]}`))
	}))
	defer upstream.Close()
	_, portStr, _ := net.SplitHostPort(upstream.Listener.Addr().String())
	port, _ := strconv.Atoi(portStr)

	proxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{UpstreamPort: port})
	if err != nil {
		t.Fatalf("StartExternalGatewayProxy: %v", err)
	}
	defer proxy.Close()

	lease, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{ShortAgentID: "bot-alpha"})
	if err != nil {
		t.Fatalf("RegisterOperation: %v", err)
	}
	defer lease.Revoke()

	// 1. Case-insensitive ?KIND=all / ?Kind=image rejected 403.
	for _, q := range []string{"?KIND=all", "?Kind=image", "?kInD=video,embedding"} {
		resp, err := http.Get(lease.AnthropicBaseURL() + "/v1/models" + q)
		if err != nil {
			t.Fatalf("GET /v1/models%s: %v", q, err)
		}
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(body), ExternalGatewayErrEndpointForbidden) {
			t.Fatalf("GET /v1/models%s = %d %s, want 403 EXTGW_ENDPOINT_FORBIDDEN", q, resp.StatusCode, body)
		}
	}

	// 2. Arbitrary query parameters on GET /v1/models are stripped to empty.
	resp, err := http.Get(lease.AnthropicBaseURL() + "/v1/models?kind=chat&extra=dropme")
	if err != nil {
		t.Fatalf("GET /v1/models?kind=chat: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || lastQuery != "" {
		t.Fatalf("GET /v1/models status=%d query=%q, want 200 empty query", resp.StatusCode, lastQuery)
	}

	// 3. POST /v1/messages preserves exact ?beta=true only and drops other params.
	for _, tc := range []struct {
		url       string
		wantPath  string
		wantQuery string
	}{
		{lease.AnthropicBaseURL() + "/v1/messages?beta=true", "/v1/messages", "beta=true"},
		{lease.AnthropicBaseURL() + "/v1/messages?beta=true&evil=1", "/v1/messages", "beta=true"},
		{lease.AnthropicBaseURL() + "/v1/messages/count_tokens?beta=true", "/v1/messages/count_tokens", "beta=true"},
		{lease.AnthropicBaseURL() + "/v1/messages?beta=false", "/v1/messages", ""},
		{lease.AnthropicBaseURL() + "/v1/messages?BETA=true", "/v1/messages", ""},
		{lease.AnthropicBaseURL() + "/v1/messages?foo=bar", "/v1/messages", ""},
		{lease.OpenAIBaseURL() + "/chat/completions?beta=true", "/v1/chat/completions", ""},
	} {
		req, _ := http.NewRequest(http.MethodPost, tc.url, strings.NewReader(`{}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Cookie", "sid=leaked")
		req.Header.Set("Proxy-Authorization", "Basic leaked")
		req.Header.Set("X-Goog-Api-Key", "AIza-leaked")
		req.Header.Set("Api-Key", "azure-leaked")
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", tc.url, err)
		}
		_ = r.Body.Close()
		if r.StatusCode != http.StatusOK || lastPath != tc.wantPath || lastQuery != tc.wantQuery {
			t.Fatalf("POST %s -> status=%d path=%q query=%q, want 200 %q %q", tc.url, r.StatusCode, lastPath, lastQuery, tc.wantPath, tc.wantQuery)
		}
		for _, stripped := range []string{"Cookie", "Proxy-Authorization", "X-Goog-Api-Key", "Api-Key"} {
			if got := lastHeaders.Get(stripped); got != "" {
				t.Fatalf("header %s was not stripped: %q", stripped, got)
			}
		}
	}

	// 4. Non-cors Sec-Fetch-Mode (browser no-cors/navigate/websocket) and
	// Sec-Fetch-Mode: cors paired with any browser fetch metadata are rejected 403,
	// while a lone Node.js undici "Sec-Fetch-Mode: cors" header is allowed and
	// stripped before reaching upstream.
	for _, tc := range []struct {
		name    string
		headers map[string]string
	}{
		{"no-cors", map[string]string{"Sec-Fetch-Mode": "no-cors"}},
		{"navigate", map[string]string{"Sec-Fetch-Mode": "navigate"}},
		{"same-origin", map[string]string{"Sec-Fetch-Mode": "same-origin"}},
		{"websocket", map[string]string{"Sec-Fetch-Mode": "websocket"}},
		{"cors-with-site", map[string]string{"Sec-Fetch-Mode": "cors", "Sec-Fetch-Site": "cross-site"}},
		{"cors-with-dest", map[string]string{"Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty"}},
		{"cors-with-origin", map[string]string{"Sec-Fetch-Mode": "cors", "Origin": "https://evil.example"}},
		{"cors-with-referer", map[string]string{"Sec-Fetch-Mode": "cors", "Referer": "https://evil.example/page"}},
	} {
		req, _ := http.NewRequest(http.MethodGet, lease.OpenAIBaseURL()+"/models", nil)
		for k, v := range tc.headers {
			req.Header.Set(k, v)
		}
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s request: %v", tc.name, err)
		}
		body, _ := io.ReadAll(r.Body)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusForbidden || !strings.Contains(string(body), ExternalGatewayErrEndpointForbidden) {
			t.Fatalf("%s status=%d body=%s, want 403 EXTGW_ENDPOINT_FORBIDDEN", tc.name, r.StatusCode, body)
		}
	}

	undiciReq, _ := http.NewRequest(http.MethodGet, lease.OpenAIBaseURL()+"/models", nil)
	undiciReq.Header.Set("Sec-Fetch-Mode", "cors")
	undiciReq.Header.Set("Accept-Language", "*")
	undiciResp, err := http.DefaultClient.Do(undiciReq)
	if err != nil {
		t.Fatalf("lone Sec-Fetch-Mode: cors request: %v", err)
	}
	_ = undiciResp.Body.Close()
	if undiciResp.StatusCode != http.StatusOK {
		t.Fatalf("lone Sec-Fetch-Mode: cors status=%d, want 200", undiciResp.StatusCode)
	}
	if got := lastHeaders.Get("Sec-Fetch-Mode"); got != "" {
		t.Fatalf("Sec-Fetch-Mode header leaked upstream: %q", got)
	}
}

func TestExternalGatewayM1BVaultPurgeAuditIDDedupNilGuardAndSelfLoop(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`))
	}))
	defer upstream.Close()
	_, portStr, _ := net.SplitHostPort(upstream.Listener.Addr().String())
	port, _ := strconv.Atoi(portStr)

	frozen := time.Date(2026, 12, 8, 1, 30, 0, 0, time.UTC)
	vault := privacy.NewVault(privacy.VaultConfig{})
	audit := privacy.NewAuditStore(50)
	policyCfg := privacy.DefaultPolicyConfig()
	policyCfg.Mode = privacy.PolicyModeStandard
	cfg := &privacy.AirlockConfig{
		Detector:  privacy.NewHybridDetector(privacy.DetectorConfig{}),
		Policy:    privacy.NewPolicyEngine(policyCfg),
		Vault:     vault,
		AuditSink: audit,
		Clock:     func() time.Time { return frozen },
	}
	proxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
		UpstreamPort: port,
		Airlock:      staticAirlockProvider{active: true, cfg: cfg},
	})
	if err != nil {
		t.Fatalf("StartExternalGatewayProxy: %v", err)
	}

	// Reject self-loop against bound listening port.
	_, boundPortStr, _ := net.SplitHostPort(proxy.Addr())
	boundPort, _ := strconv.Atoi(boundPortStr)
	if err := proxy.SetUpstreamPort(boundPort); !errors.Is(err, ErrExternalGatewaySelfLoop) {
		t.Fatalf("SetUpstreamPort(self) = %v, want ErrExternalGatewaySelfLoop", err)
	}

	lease1, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{ShortAgentID: "bot-a"})
	if err != nil {
		t.Fatalf("RegisterOperation: %v", err)
	}
	// Send two requests under the exact same frozen millisecond clock.
	for range 2 {
		req, _ := http.NewRequest(http.MethodPost, lease1.OpenAIBaseURL()+"/chat/completions",
			strings.NewReader(`{"model":"m","messages":[{"role":"user","content":"contact alice@example.com"}]}`))
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST chat/completions: %v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("status=%d, want 200", resp.StatusCode)
		}
	}
	records := audit.Recent(10)
	if len(records) < 2 {
		t.Fatalf("expected >=2 audit records, got %d", len(records))
	}
	if records[0].ID == records[1].ID {
		t.Fatalf("expected distinct audit record IDs under frozen clock, both were %q", records[0].ID)
	}

	// Vault session must be purged immediately upon lease Revoke().
	if !vault.HasSession(lease1.VaultSessionID()) {
		t.Fatalf("expected vault session %s to exist before Revoke", lease1.VaultSessionID())
	}
	lease1.Revoke()
	if vault.HasSession(lease1.VaultSessionID()) {
		t.Fatalf("expected vault session %s to be purged on Revoke", lease1.VaultSessionID())
	}

	// Close() must also purge all remaining active lease Vault sessions.
	lease2, _ := proxy.RegisterOperation(ExternalGatewayOperationSpec{ShortAgentID: "bot-b"})
	vault.GetOrCreatePlaceholder(lease2.VaultSessionID(), privacy.CategoryEmail, "bob@example.com")
	proxy.Close()
	if vault.HasSession(lease2.VaultSessionID()) {
		t.Fatalf("expected vault session %s to be purged on Close", lease2.VaultSessionID())
	}

	// Incomplete AirlockConfig (nil Policy / Detector / Vault) fails closed with 503.
	for _, tc := range []struct {
		name string
		cfg  *privacy.AirlockConfig
	}{
		{"nil policy", &privacy.AirlockConfig{Detector: cfg.Detector, Vault: vault}},
		{"nil detector", &privacy.AirlockConfig{Policy: cfg.Policy, Vault: vault}},
		{"nil vault", &privacy.AirlockConfig{Detector: cfg.Detector, Policy: cfg.Policy}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
				UpstreamPort: port,
				Airlock:      staticAirlockProvider{active: true, cfg: tc.cfg},
			})
			if err != nil {
				t.Fatalf("start: %v", err)
			}
			defer p.Close()
			l, _ := p.RegisterOperation(ExternalGatewayOperationSpec{ShortAgentID: "bot-c"})
			req, _ := http.NewRequest(http.MethodPost, l.OpenAIBaseURL()+"/chat/completions", strings.NewReader(`{}`))
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("do: %v", err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusServiceUnavailable || !strings.Contains(string(body), ExternalGatewayErrAirlockUnavailable) {
				t.Fatalf("status=%d body=%s, want 503 %s", resp.StatusCode, body, ExternalGatewayErrAirlockUnavailable)
			}
		})
	}
}

func TestExternalGatewayM1BCapabilitiesInstallSpecVersionCapAndModelsCap(t *testing.T) {
	// Version sanitization strips control chars and clips to 64 bytes.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/hello" {
			_, _ = w.Write([]byte(`{"name":"magpie","version":"1.2.3\r\n\u0000-` + strings.Repeat("x", 100) + `"}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	_, portStr, _ := net.SplitHostPort(srv.Listener.Addr().String())
	port, _ := strconv.Atoi(portStr)

	prober := NewExternalGatewayProber(ExternalGatewayProberOptions{PortOverride: port})
	res := prober.ForceProbe(context.Background())
	if !res.Ready || len(res.Version) > ExternalGatewayMaxVersionBytes || strings.ContainsAny(res.Version, "\r\n\x00") {
		t.Fatalf("unexpected sanitized version: ready=%v len=%d ver=%q", res.Ready, len(res.Version), res.Version)
	}

	// ParseExternalGatewayModels caps at 1000 models.
	entries := make([]map[string]any, 1150)
	for i := range entries {
		entries[i] = map[string]any{"id": fmt.Sprintf("vendor/model-%04d", i)}
	}
	payload, _ := json.Marshal(map[string]any{"data": entries})
	models, err := ParseExternalGatewayModels(payload)
	if err != nil {
		t.Fatalf("ParseExternalGatewayModels: %v", err)
	}
	if len(models) != ExternalGatewayMaxListedModels {
		t.Fatalf("len(models) = %d, want %d", len(models), ExternalGatewayMaxListedModels)
	}

	// Classifier alignment: suffix-only "/extgw-magpie" must return false.
	if IsExternalGatewayRuntimeModel("localmodels-lib-foo/extgw-magpie") {
		t.Fatal("suffix-only /extgw-magpie must not match IsExternalGatewayRuntimeModel")
	}

	// Dynamic capability matrix (zero hardcoded 6+2).
	capsOn := ExternalGatewayRuntimeCapabilities(nil, true)
	if len(capsOn) != 9 {
		t.Fatalf("expected 9 runtime capabilities, got %d", len(capsOn))
	}
	eligible := []string{}
	byRT := map[string]ExternalGatewayRuntimeCapability{}
	for _, c := range capsOn {
		byRT[c.Runtime] = c
		if c.TakeoverEligible {
			eligible = append(eligible, c.Runtime)
		}
	}
	if !slices.Equal(eligible, []string{"claude", "codex", "pi", "opencode", "dsh"}) {
		t.Fatalf("eligible runtimes = %v, want [claude codex pi opencode dsh]", eligible)
	}
	if byRT["dsh"].Tier != ExternalGatewayTier1 || !byRT["dsh"].TakeoverEligible || byRT["dsh"].Protocol != "openai-chat" {
		t.Fatalf("unexpected dsh cap: %+v", byRT["dsh"])
	}
	if byRT["gemini"].Status != "paused_unsupported_protocol" || byRT["gemini"].ReasonCode != ExternalGatewayErrAirlockUnsupportedProtocol {
		t.Fatalf("unexpected gemini cap (airlock on): %+v", byRT["gemini"])
	}
	if byRT["hermes"].Status != "direct_only" || byRT["hermes"].Tier != ExternalGatewayTier2 {
		t.Fatalf("unexpected hermes cap: %+v", byRT["hermes"])
	}

	// TakeoverExternalGateway refuses gemini and hermes cleanly.
	stateDir := t.TempDir()
	if _, err := TakeoverExternalGateway(stateDir, 3425, []string{"gemini"}, ""); err == nil {
		t.Fatal("expected TakeoverExternalGateway to reject gemini")
	}
	if _, err := TakeoverExternalGateway(stateDir, 3425, []string{"hermes"}, ""); !errors.Is(err, ErrExternalGatewayInvalidRuntime) {
		t.Fatalf("expected ErrExternalGatewayInvalidRuntime for hermes, got %v", err)
	}

	// Install spec carries hardcoded cask, official releases URL, no shell pipe, 3 disclosures.
	spec := DefaultMagpieInstallSpec()
	if !spec.SponsorConfirmationRequired || spec.ShellPipeAllowed || spec.HomebrewCask != "homebrew/cask/magpie" ||
		spec.ReleasesURL != "https://github.com/yetone/magpie-releases" || len(spec.Disclosures) != 3 {
		t.Fatalf("unexpected install spec: %+v", spec)
	}

	// Windows USERPROFILE fallback.
	if got := resolveUserHomeFromEnv(map[string]string{"USERPROFILE": `C:\Users\alice`}); got != `C:\Users\alice` {
		t.Fatalf("resolveUserHomeFromEnv = %q, want USERPROFILE fallback", got)
	}
}
