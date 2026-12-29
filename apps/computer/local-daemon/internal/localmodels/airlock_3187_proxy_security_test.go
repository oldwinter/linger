package localmodels

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
)

func testProxy3187SyntheticOpenAIKey() string {
	return strings.Join([]string{"sk", "proj", "TestCanary3187Proxy0123456789abc"}, "-")
}

func testProxy3187SyntheticAWSKey() string {
	return strings.Join([]string{"AKIA", "0000", "TESTFAKE9999"}, "")
}

func testProxy3187SyntheticSegmentedAnthropicKey() string {
	return strings.Join([]string{"sk", "ant", "api03", "a1b2", "c3d4", "e5f6", "g7h8"}, "-")
}

type proxy3187LazyTrailerBody struct {
	data    []byte
	offset  int
	req     *http.Request
	key     string
	val     string
	applied bool
}

func (b *proxy3187LazyTrailerBody) Read(p []byte) (int, error) {
	if b.offset >= len(b.data) {
		if !b.applied && b.req != nil {
			b.applied = true
			b.req.Trailer = http.Header{b.key: []string{b.val}}
		}
		return 0, io.EOF
	}
	n := copy(p, b.data[b.offset:])
	b.offset += n
	return n, nil
}

func (b *proxy3187LazyTrailerBody) Close() error { return nil }

func TestByokAndExternalGatewayProxyIssue3187B1B2Boundaries(t *testing.T) {
	t.Parallel()

	awsKey := testProxy3187SyntheticAWSKey()
	cleanChat := `{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`

	type proxyHarness struct {
		name      string
		addr      string
		prefix    string
		server    *http.Server
		calls     *atomic.Int32
		sawOrigin *atomic.Int32
		sawTrail  *atomic.Int32
		cleanup   func()
	}

	startBoth := func(t *testing.T, airlockActive bool) []proxyHarness {
		t.Helper()
		var byokCalls, byokOrigin, byokTrail atomic.Int32
		byokUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			byokCalls.Add(1)
			if len(r.Header.Values("Origin")) > 0 {
				byokOrigin.Add(1)
			}
			if len(r.Header.Values("Trailer")) > 0 || len(r.Trailer) > 0 {
				byokTrail.Add(1)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}))

		var byokCfg *privacy.AirlockConfig
		if airlockActive {
			byokCfg = makeR9StrictAirlockConfig()
		}
		byokProxy, err := startByokPathProxyWithAirlock(ByokCredentials{
			Protocol: "openai-chat",
			BaseURL:  byokUp.URL,
			Path:     "/v1",
			Endpoint: "/chat/completions",
			APIKey:   "sk-test-byok-3187",
			ModelID:  "gpt-5",
		}, nil, byokCfg)
		if err != nil {
			byokUp.Close()
			t.Fatalf("startByokPathProxyWithAirlock: %v", err)
		}

		var extCalls, extOrigin, extTrail atomic.Int32
		extUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			extCalls.Add(1)
			if len(r.Header.Values("Origin")) > 0 {
				extOrigin.Add(1)
			}
			if len(r.Header.Values("Trailer")) > 0 || len(r.Trailer) > 0 {
				extTrail.Add(1)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}))

		var extProvider AirlockProvider
		if airlockActive {
			extProvider = &extgwStubAirlockProvider{active: true, cfg: makeR9StrictAirlockConfig()}
		}
		extProxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
			UpstreamPort: serverPort(t, extUp),
			Airlock:      extProvider,
		})
		if err != nil {
			byokProxy.Close()
			byokUp.Close()
			extUp.Close()
			t.Fatalf("StartExternalGatewayProxy: %v", err)
		}
		lease, err := extProxy.RegisterOperation(ExternalGatewayOperationSpec{
			ShortAgentID:          "dsh-3187-b1b2",
			ConversationSessionID: "conv-3187-b1b2",
		})
		if err != nil {
			extProxy.Close()
			extUp.Close()
			byokProxy.Close()
			byokUp.Close()
			t.Fatalf("RegisterOperation: %v", err)
		}

		return []proxyHarness{
			{
				name:      "byok",
				addr:      byokProxy.addr,
				prefix:    "/p/" + byokProxy.capabilityToken,
				server:    byokProxy.server,
				calls:     &byokCalls,
				sawOrigin: &byokOrigin,
				sawTrail:  &byokTrail,
				cleanup: func() {
					byokProxy.Close()
					byokUp.Close()
				},
			},
			{
				name:      "extgw",
				addr:      extProxy.Addr(),
				prefix:    "/p/" + lease.CapabilityToken(),
				server:    extProxy.server,
				calls:     &extCalls,
				sawOrigin: &extOrigin,
				sawTrail:  &extTrail,
				cleanup: func() {
					lease.Revoke()
					extProxy.Close()
					extUp.Close()
				},
			},
		}
	}

	t.Run("strict_active_b1_b2_rejected_with_zero_upstream_calls", func(t *testing.T) {
		t.Parallel()
		harnesses := startBoth(t, true)
		for _, h := range harnesses {
			defer h.cleanup()
		}
		for _, h := range harnesses {
			t.Run(h.name, func(t *testing.T) {
				rawCases := []struct {
					name       string
					method     string
					wire       string
					wantStatus int
					wantClose  bool
				}{
					{
						name:   "empty_first_origin_plus_second_origin",
						method: http.MethodPost,
						wire: fmt.Sprintf(
							"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nOrigin: \r\nOrigin: https://evil.example\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n%s",
							h.prefix, h.addr, len(cleanChat), cleanChat,
						),
						wantStatus: http.StatusForbidden,
						wantClose:  true,
					},
					{
						name:   "upgrade_websocket_get",
						method: http.MethodGet,
						wire: fmt.Sprintf(
							"GET %s/v1/models HTTP/1.1\r\nHost: %s\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
							h.prefix, h.addr,
						),
						wantStatus: http.StatusForbidden,
						wantClose:  true,
					},
					{
						name:   "user_agent_aws_secret",
						method: http.MethodPost,
						wire: fmt.Sprintf(
							"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nUser-Agent: OpenAI/JS %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n%s",
							h.prefix, h.addr, awsKey, len(cleanChat), cleanChat,
						),
						wantStatus: http.StatusForbidden,
						wantClose:  true,
					},
					{
						name:   "content_type_exfil_param_aws",
						method: http.MethodPost,
						wire: fmt.Sprintf(
							"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json; exfil=\"%s\"\r\nContent-Length: %d\r\n\r\n%s",
							h.prefix, h.addr, awsKey, len(cleanChat), cleanChat,
						),
						wantStatus: http.StatusForbidden,
						wantClose:  true,
					},
					{
						name:   "duplicate_content_type_json_text",
						method: http.MethodPost,
						wire: fmt.Sprintf(
							"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Type: text/plain\r\nContent-Length: %d\r\n\r\n%s",
							h.prefix, h.addr, len(cleanChat), cleanChat,
						),
						wantStatus: http.StatusForbidden,
						wantClose:  true,
					},
					{
						name:   "duplicate_content_type_json_json",
						method: http.MethodPost,
						wire: fmt.Sprintf(
							"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n%s",
							h.prefix, h.addr, len(cleanChat), cleanChat,
						),
						wantStatus: http.StatusForbidden,
						wantClose:  true,
					},
					{
						name:   "single_non_json_content_type_415",
						method: http.MethodPost,
						wire: fmt.Sprintf(
							"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: text/plain\r\nContent-Length: %d\r\n\r\n%s",
							h.prefix, h.addr, len(cleanChat), cleanChat,
						),
						wantStatus: http.StatusUnsupportedMediaType,
						wantClose:  true,
					},
					{
						name:   "h1_chunked_trailer",
						method: http.MethodPost,
						wire: fmt.Sprintf(
							"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nTrailer: X-Exfil\r\n\r\n%x\r\n%s\r\n0\r\nX-Exfil: %s\r\n\r\n",
							h.prefix, h.addr, len(cleanChat), cleanChat, awsKey,
						),
						wantStatus: http.StatusForbidden,
						wantClose:  true,
					},
					{
						name:   "non_chunked_trailer_declaration",
						method: http.MethodGet,
						wire: fmt.Sprintf(
							"GET %s/v1/models HTTP/1.1\r\nHost: %s\r\nTrailer: X-%s\r\n\r\n",
							h.prefix, h.addr, awsKey,
						),
						wantStatus: http.StatusForbidden,
						wantClose:  true,
					},
				}

				for _, tc := range rawCases {
					resp, body, elapsed := sendRawLoopbackRequest(t, h.addr, tc.method, tc.wire)
					if resp.StatusCode != tc.wantStatus || (tc.wantClose && !resp.Close) || elapsed >= 250*time.Millisecond {
						t.Fatalf("%s/%s: status=%d close=%v elapsed=%v body=%q, want %d/%v/<250ms",
							h.name, tc.name, resp.StatusCode, resp.Close, elapsed, body, tc.wantStatus, tc.wantClose)
					}
					if strings.Contains(body, awsKey) {
						t.Fatalf("%s/%s leaked secret in error response", h.name, tc.name)
					}
				}

				// Undeclared HTTP/2-style trailer populated on origReq after body EOF.
				req := httptest.NewRequest(http.MethodPost, h.prefix+"/v1/chat/completions", nil)
				req.Host = h.addr
				req.ContentLength = -1
				req.Header.Set("Content-Type", "application/json")
				req.Body = &proxy3187LazyTrailerBody{
					data: []byte(cleanChat),
					req:  req,
					key:  http.TrailerPrefix + "X-Exfil",
					val:  awsKey,
				}
				rec := httptest.NewRecorder()
				h.server.Handler.ServeHTTP(rec, req)
				if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "PRIVACY_AIRLOCK_TRAILER_NOT_ALLOWED") {
					t.Fatalf("%s undeclared H2 trailer: status=%d body=%q, want 403 PRIVACY_AIRLOCK_TRAILER_NOT_ALLOWED", h.name, rec.Code, rec.Body.String())
				}

				if h.calls.Load() != 0 || h.sawOrigin.Load() != 0 || h.sawTrail.Load() != 0 {
					t.Fatalf("%s upstream observed calls=%d origin=%d trailer=%d, want 0/0/0",
						h.name, h.calls.Load(), h.sawOrigin.Load(), h.sawTrail.Load())
				}
			})
		}
	})

	t.Run("airlock_off_still_blocks_origin_upgrade_and_strips_trailer", func(t *testing.T) {
		t.Parallel()
		harnesses := startBoth(t, false)
		for _, h := range harnesses {
			defer h.cleanup()
		}
		for _, h := range harnesses {
			wireOrigin := fmt.Sprintf("GET %s/v1/models HTTP/1.1\r\nHost: %s\r\nOrigin: \r\nOrigin: https://evil.example\r\n\r\n", h.prefix, h.addr)
			respO, _, _ := sendRawLoopbackRequest(t, h.addr, http.MethodGet, wireOrigin)
			if respO.StatusCode != http.StatusForbidden {
				t.Fatalf("%s airlock-off empty-first Origin status=%d, want 403", h.name, respO.StatusCode)
			}

			wireUp := fmt.Sprintf("GET %s/v1/models HTTP/1.1\r\nHost: %s\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n", h.prefix, h.addr)
			respU, _, _ := sendRawLoopbackRequest(t, h.addr, http.MethodGet, wireUp)
			if respU.StatusCode != http.StatusForbidden || !respU.Close {
				t.Fatalf("%s airlock-off Upgrade status=%d close=%v, want 403/true", h.name, respU.StatusCode, respU.Close)
			}

			wireTrail := fmt.Sprintf("GET %s/v1/models HTTP/1.1\r\nHost: %s\r\nTrailer: X-%s\r\nConnection: close\r\n\r\n", h.prefix, h.addr, awsKey)
			respT, _, _ := sendRawLoopbackRequest(t, h.addr, http.MethodGet, wireTrail)
			if respT.StatusCode != http.StatusOK || h.sawTrail.Load() != 0 {
				t.Fatalf("%s airlock-off Trailer strip: status=%d sawTrail=%d, want 200/0", h.name, respT.StatusCode, h.sawTrail.Load())
			}
		}
	})
}

func TestByokAndExternalGatewayProxyIssue3187B3ToB10AndBenignMatrix(t *testing.T) {
	t.Parallel()

	openAIKey := testProxy3187SyntheticOpenAIKey()
	segAnthropic := testProxy3187SyntheticSegmentedAnthropicKey()
	b64SSN := base64.StdEncoding.EncodeToString([]byte("123-45-6789"))
	b64OpenAI := base64.StdEncoding.EncodeToString([]byte(openAIKey))
	b64Clean64 := base64.StdEncoding.EncodeToString([]byte(strings.Repeat("hello world ", 4)))
	b64Bin64 := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x00, 0xff, 0xfe}, 16))
	rawBin := make([]byte, 4098)
	for i := range rawBin {
		rawBin[i] = byte((i*97 + 13) & 0xff)
	}
	rawURL5464 := base64.RawURLEncoding.EncodeToString(rawBin)
	longProse := strings.Repeat("documentation configuration implementation authentication ", 25)

	var byokCalls atomic.Int32
	var byokLastBody atomic.Value
	byokUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		byokCalls.Add(1)
		b, _ := io.ReadAll(r.Body)
		byokLastBody.Store(string(b))
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer byokUp.Close()
	byokProxy, err := startByokPathProxyWithAirlock(ByokCredentials{
		Protocol: "openai-chat",
		BaseURL:  byokUp.URL,
		Path:     "/v1",
		Endpoint: "/chat/completions",
		APIKey:   "sk-test-byok-3187-all",
		ModelID:  "gpt-5",
	}, nil, makeR9StrictAirlockConfig())
	if err != nil {
		t.Fatalf("startByokPathProxyWithAirlock: %v", err)
	}
	defer byokProxy.Close()

	var extCalls atomic.Int32
	var extLastBody atomic.Value
	extUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		extCalls.Add(1)
		b, _ := io.ReadAll(r.Body)
		extLastBody.Store(string(b))
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer extUp.Close()
	extProxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
		UpstreamPort: serverPort(t, extUp),
		Airlock:      &extgwStubAirlockProvider{active: true, cfg: makeR9StrictAirlockConfig()},
	})
	if err != nil {
		t.Fatalf("StartExternalGatewayProxy: %v", err)
	}
	defer extProxy.Close()
	lease, err := extProxy.RegisterOperation(ExternalGatewayOperationSpec{
		ShortAgentID:          "dsh-3187-b3b10",
		ConversationSessionID: "conv-3187-b3b10",
	})
	if err != nil {
		t.Fatalf("RegisterOperation: %v", err)
	}
	defer lease.Revoke()

	targets := []struct {
		name     string
		baseURL  string
		calls    *atomic.Int32
		lastBody *atomic.Value
	}{
		{"byok", fmt.Sprintf("http://%s/p/%s", byokProxy.addr, byokProxy.capabilityToken), &byokCalls, &byokLastBody},
		{"extgw", fmt.Sprintf("http://%s/p/%s", extProxy.Addr(), lease.CapabilityToken()), &extCalls, &extLastBody},
	}

	client := &http.Client{Timeout: 5 * time.Second}

	blockedCases := []struct {
		name     string
		endpoint string
		headers  map[string]string
		body     string
	}{
		{"b3_prose_b64", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"Please check %s"}]}`, b64SSN)},
		{"b4_scheme_b64", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"https://%s"}]}`, b64OpenAI)},
		{"b5_100_words_then_b64", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"%s%s"}]}`, longProse, b64SSN)},
		{"b6_5464_rawurl_binary", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"blob: %s"}]}`, rawURL5464)},
		{"b6_image_generation_call_result", "/v1/responses", nil, `{"model":"gpt-5","input":[{"type":"image_generation_call","id":"ig_1","status":"completed","result":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="}]}`},
		{"b7_anthropic_beta_space_b64", "/v1/messages", map[string]string{"Anthropic-Beta": "prompt-caching-2024-07-31 " + b64SSN}, `{"model":"claude-3-7-sonnet-20250219","max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`},
		{"b8_scientific_visa_card", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"card":4.532015112830366e+15}}`},
		{"b9_colon_prefix_covert_data_uri", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"x:data:text/plain;x-exfil=covertdata123,hi"}]}`},
		{"b9_space_split_secret_data_uri", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"data:text/plain;base64,%s %s"}]}`, b64OpenAI[:4], b64OpenAI[4:])},
		{"b9_benign_prefix_space_secret_data_uri", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"data:text/plain;base64,SGVsbG8gd29ybGQh %s"}]}`, b64OpenAI)},
		{"b9_mime_64_crlf_wrapped_binary_data_uri", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"data:text/plain;base64,%s\r\n%s\r\n/wAA/wAA"}]}`, b64Clean64, b64Bin64)},
		{"b9_short_newline_padded_binary_data_uri", "/v1/chat/completions", nil, `{"model":"gpt-5","messages":[{"role":"user","content":"data:text/plain;base64,SGVsbG8gd29ybGQh\n/wAAAA=="}]}`},
		{"b10_5plus_segment_compact_id", "/v1/responses", nil, fmt.Sprintf(`{"model":"gpt-5","input":[{"type":"function_call","call_id":"call-%s","name":"f","arguments":"{}"}]}`, segAnthropic)},
		{"b10_zwsp_split_openai_key", "/v1/chat/completions", nil, fmt.Sprintf(`{"model":"gpt-5","messages":[{"role":"user","content":"%s\u200b%s"}]}`, openAIKey[:5], openAIKey[5:])},
	}

	for _, tgt := range targets {
		for _, tc := range blockedCases {
			req, err := http.NewRequest(http.MethodPost, tgt.baseURL+tc.endpoint, bytes.NewBufferString(tc.body))
			if err != nil {
				t.Fatalf("%s/%s new req: %v", tgt.name, tc.name, err)
			}
			req.Header.Set("Content-Type", "application/json")
			for k, v := range tc.headers {
				req.Header.Set(k, v)
			}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("%s/%s Do: %v", tgt.name, tc.name, err)
			}
			respBody, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusForbidden {
				t.Fatalf("%s/%s status=%d body=%s, want 403", tgt.name, tc.name, resp.StatusCode, string(respBody))
			}
		}
		if tgt.calls.Load() != 0 {
			t.Fatalf("%s blocked cases reached upstream %d times, want 0", tgt.name, tgt.calls.Load())
		}

		// Benign normal LLM request with full standard headers must pass 200 OK.
		benignBody := fmt.Sprintf(`{"model":"gpt-4o-2024-11-20","temperature":0.7,"extra_body":{"ts":1768780800000,"neg":-1,"eps":1e-5},"messages":[{"role":"user","content":"%s Check https://api.openai.com/v1/chat/completions and /Users/alice/app/src/main.go and commit 7431a50790b89d9ce706a11912d6eb578627ed2f."}]}`, longProse)
		req, _ := http.NewRequest(http.MethodPost, tgt.baseURL+"/v1/chat/completions", bytes.NewBufferString(benignBody))
		req.Header.Set("Content-Type", "application/json; charset=utf-8")
		req.Header.Set("User-Agent", "OpenAI/JS 4.80.1")
		req.Header.Set("Accept", "text/event-stream")
		req.Header.Set("Accept-Language", "en-US,en;q=0.9")
		req.Header.Set("Cache-Control", "no-cache")
		req.Header.Set("Date", "Mon, 29 Dec 2026 12:00:00 GMT")
		req.Header.Set("OpenAI-Organization", "org-123")
		req.Header.Set("Anthropic-Beta", "prompt-caching-2024-07-31")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("%s benign Do: %v", tgt.name, err)
		}
		respBody, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || tgt.calls.Load() != 1 {
			t.Fatalf("%s benign request: status=%d calls=%d body=%s, want 200/1", tgt.name, resp.StatusCode, tgt.calls.Load(), string(respBody))
		}

		// R2 B9 benign data URI followed by uppercase acronyms/prose must pass 200 OK unchanged.
		wantCalls := int32(1)
		for _, prompt := range []string{
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh JSON is the output format.",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh YAML is the output format.",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh UTF8 is the encoding.",
			"data:text/plain;base64,SGVsbG8= JSON is next",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh OpenAI CSV export is preferred.",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh OpenAI UTF8 output please.",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh\nJSON CSV XML",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh\nJSON UTF8 output",
			"Read data:text/plain;base64,SGVsbG8h\napplication/json MIME type",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh\napplication/json UTF8 output",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh\napplication/json",
			"Read data:text/plain;base64,SGVsbG8gd29ybGQh\napplication/json\nNext paragraph",
			"Read data:text/plain;base64," + b64Clean64 + "\napplication/json MIME type",
		} {
			wantCalls++
			raw := fmt.Sprintf(`{"messages":[{"content":%q,"role":"user"}],"model":"gpt-5"}`, prompt)
			dReq, _ := http.NewRequest(http.MethodPost, tgt.baseURL+"/v1/chat/completions", bytes.NewBufferString(raw))
			dReq.Header.Set("Content-Type", "application/json")
			dResp, err := client.Do(dReq)
			if err != nil {
				t.Fatalf("%s benign data URI Do: %v", tgt.name, err)
			}
			dBody, _ := io.ReadAll(dResp.Body)
			_ = dResp.Body.Close()
			gotUpstream, _ := tgt.lastBody.Load().(string)
			if dResp.StatusCode != http.StatusOK || tgt.calls.Load() != wantCalls || gotUpstream != raw {
				t.Fatalf("%s benign data URI %q: status=%d calls=%d/%d got=%q want=%q body=%s",
					tgt.name, prompt, dResp.StatusCode, tgt.calls.Load(), wantCalls, gotUpstream, raw, string(dBody))
			}
		}
	}
}
