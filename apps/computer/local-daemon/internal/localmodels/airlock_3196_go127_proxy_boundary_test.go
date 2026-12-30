package localmodels

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
)

func TestAirlockIssue3196Go127StalledChunkedAndFixedPostEarlyRejectsAndKeepAliveReuse(t *testing.T) {
	t.Parallel()

	awsKey := testProxy3187SyntheticAWSKey()
	cleanChat := `{"model":"gpt-5","messages":[{"role":"user","content":"hello world"}]}`

	type proxyTarget struct {
		name     string
		addr     string
		prefix   string
		calls    *atomic.Int32
		lastBody *atomic.Value
		cleanup  func()
	}

	startTargets := func(t *testing.T, maxPayloadBytes int64) []proxyTarget {
		t.Helper()

		var byokCalls atomic.Int32
		var byokBody atomic.Value
		byokUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			byokCalls.Add(1)
			b, _ := io.ReadAll(r.Body)
			byokBody.Store(string(b))
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			if r.Method != http.MethodHead {
				_, _ = io.WriteString(w, `{"ok":true}`)
			}
		}))

		byokCfg := makeR9StrictAirlockConfig()
		byokCfg.MaxPayloadBytes = maxPayloadBytes
		byokProxy, err := startByokPathProxyWithAirlock(ByokCredentials{
			Protocol: "openai-chat",
			BaseURL:  byokUp.URL,
			Path:     "/v1",
			Endpoint: "/chat/completions",
			APIKey:   "sk-test-byok-3196",
			ModelID:  "gpt-5",
		}, nil, byokCfg)
		if err != nil {
			byokUp.Close()
			t.Fatalf("startByokPathProxyWithAirlock: %v", err)
		}

		var extCalls atomic.Int32
		var extBody atomic.Value
		extUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			extCalls.Add(1)
			b, _ := io.ReadAll(r.Body)
			extBody.Store(string(b))
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			if r.Method != http.MethodHead {
				_, _ = io.WriteString(w, `{"ok":true}`)
			}
		}))

		extCfg := makeR9StrictAirlockConfig()
		extCfg.MaxPayloadBytes = maxPayloadBytes
		extProxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
			UpstreamPort: serverPort(t, extUp),
			Airlock:      &extgwStubAirlockProvider{active: true, cfg: extCfg},
		})
		if err != nil {
			byokProxy.Close()
			byokUp.Close()
			extUp.Close()
			t.Fatalf("StartExternalGatewayProxy: %v", err)
		}
		lease, err := extProxy.RegisterOperation(ExternalGatewayOperationSpec{
			ShortAgentID:          "dsh-3196-go127",
			ConversationSessionID: "conv-3196-go127",
		})
		if err != nil {
			extProxy.Close()
			extUp.Close()
			byokProxy.Close()
			byokUp.Close()
			t.Fatalf("RegisterOperation: %v", err)
		}

		return []proxyTarget{
			{
				name:     "byok",
				addr:     byokProxy.addr,
				prefix:   "/p/" + byokProxy.capabilityToken,
				calls:    &byokCalls,
				lastBody: &byokBody,
				cleanup: func() {
					byokProxy.Close()
					byokUp.Close()
				},
			},
			{
				name:     "extgw",
				addr:     extProxy.Addr(),
				prefix:   "/p/" + lease.CapabilityToken(),
				calls:    &extCalls,
				lastBody: &extBody,
				cleanup: func() {
					lease.Revoke()
					extProxy.Close()
					extUp.Close()
				},
			},
		}
	}

	targets := startTargets(t, 256)
	for _, tgt := range targets {
		defer tgt.cleanup()
	}

	oversizedChunk := strings.Repeat("x", 300)

	for _, tgt := range targets {
		t.Run(tgt.name+"/stalled_early_rejections", func(t *testing.T) {
			cases := []struct {
				name       string
				wire       string
				wantStatus int
				wantCode   string
			}{
				{
					name: "stalled_chunked_bad_content_type_415",
					wire: fmt.Sprintf(
						"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n",
						tgt.prefix, tgt.addr,
					),
					wantStatus: http.StatusUnsupportedMediaType,
					wantCode:   "PRIVACY_AIRLOCK_UNSUPPORTED_MEDIA_TYPE",
				},
				{
					name: "stalled_chunked_gzip_encoding_415",
					wire: fmt.Sprintf(
						"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nTransfer-Encoding: chunked\r\n\r\n",
						tgt.prefix, tgt.addr,
					),
					wantStatus: http.StatusUnsupportedMediaType,
					wantCode:   "PRIVACY_AIRLOCK_UNSUPPORTED_ENCODING",
				},
				{
					name: "stalled_chunked_duplicate_content_type_403",
					wire: fmt.Sprintf(
						"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n",
						tgt.prefix, tgt.addr,
					),
					wantStatus: http.StatusForbidden,
					wantCode:   "PRIVACY_AIRLOCK_HEADER_BLOCKED",
				},
				{
					name: "stalled_chunked_header_secret_403",
					wire: fmt.Sprintf(
						"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nUser-Agent: Probe/%s\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n",
						tgt.prefix, tgt.addr, awsKey,
					),
					wantStatus: http.StatusForbidden,
					wantCode:   "PRIVACY_AIRLOCK_HEADER_BLOCKED",
				},
				{
					name: "stalled_fixed_content_length_bad_ct_415",
					wire: fmt.Sprintf(
						"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: text/plain\r\nContent-Length: 128\r\n\r\n",
						tgt.prefix, tgt.addr,
					),
					wantStatus: http.StatusUnsupportedMediaType,
					wantCode:   "PRIVACY_AIRLOCK_UNSUPPORTED_MEDIA_TYPE",
				},
				{
					name: "stalled_expect_100_continue_bad_ct_415",
					wire: fmt.Sprintf(
						"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nExpect: 100-continue\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n",
						tgt.prefix, tgt.addr,
					),
					wantStatus: http.StatusUnsupportedMediaType,
					wantCode:   "PRIVACY_AIRLOCK_UNSUPPORTED_MEDIA_TYPE",
				},
				{
					name: "stalled_oversized_chunked_413",
					wire: fmt.Sprintf(
						"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n%x\r\n%s\r\n",
						tgt.prefix, tgt.addr, len(oversizedChunk), oversizedChunk,
					),
					wantStatus: http.StatusRequestEntityTooLarge,
					wantCode:   "PRIVACY_AIRLOCK_PAYLOAD_TOO_LARGE",
				},
			}

			for _, tc := range cases {
				resp, body, elapsed := sendRawLoopbackRequest(t, tgt.addr, http.MethodPost, tc.wire)
				if resp.StatusCode != tc.wantStatus || !resp.Close || elapsed >= 200*time.Millisecond {
					t.Fatalf("%s/%s: status=%d close=%v elapsed=%v body=%q, want %d/true/<200ms",
						tgt.name, tc.name, resp.StatusCode, resp.Close, elapsed, body, tc.wantStatus)
				}
				if !strings.Contains(body, tc.wantCode) {
					t.Fatalf("%s/%s: body=%q missing %q", tgt.name, tc.name, body, tc.wantCode)
				}
				if strings.Contains(body, awsKey) {
					t.Fatalf("%s/%s leaked secret in error body", tgt.name, tc.name)
				}
			}
			if tgt.calls.Load() != 0 {
				t.Fatalf("%s stalled rejections reached upstream %d times, want 0", tgt.name, tgt.calls.Load())
			}
		})

		t.Run(tgt.name+"/benign_chunked_post_and_keepalive_get_reuse", func(t *testing.T) {
			conn, err := net.DialTimeout("tcp", tgt.addr, time.Second)
			if err != nil {
				t.Fatalf("%s dial: %v", tgt.name, err)
			}
			defer func() { _ = conn.Close() }()
			br := bufio.NewReader(conn)

			// 1. Complete benign chunked POST over persistent HTTP/1.1 connection.
			postWire := fmt.Sprintf(
				"POST %s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n%x\r\n%s\r\n0\r\n\r\n",
				tgt.prefix, tgt.addr, len(cleanChat), cleanChat,
			)
			if _, err := io.WriteString(conn, postWire); err != nil {
				t.Fatalf("%s write chunked POST: %v", tgt.name, err)
			}
			_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			resp1, err := http.ReadResponse(br, &http.Request{Method: http.MethodPost})
			if err != nil {
				t.Fatalf("%s read chunked POST resp: %v", tgt.name, err)
			}
			body1, _ := io.ReadAll(resp1.Body)
			_ = resp1.Body.Close()
			if resp1.StatusCode != http.StatusOK || resp1.Close {
				t.Fatalf("%s chunked POST: status=%d close=%v body=%q, want 200/false",
					tgt.name, resp1.StatusCode, resp1.Close, string(body1))
			}
			if gotPostBody, _ := tgt.lastBody.Load().(string); !strings.Contains(gotPostBody, "hello world") {
				t.Fatalf("%s chunked POST upstream body=%q missing expected prompt text", tgt.name, gotPostBody)
			}

			// 2. Reuse the exact same TCP connection for a benign GET /v1/models.
			getWire := fmt.Sprintf(
				"GET %s/v1/models HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n",
				tgt.prefix, tgt.addr,
			)
			if _, err := io.WriteString(conn, getWire); err != nil {
				t.Fatalf("%s write keepalive GET: %v", tgt.name, err)
			}
			_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			resp2, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
			if err != nil {
				t.Fatalf("%s read keepalive GET resp: %v", tgt.name, err)
			}
			body2, _ := io.ReadAll(resp2.Body)
			_ = resp2.Body.Close()
			if resp2.StatusCode != http.StatusOK {
				t.Fatalf("%s keepalive GET: status=%d body=%q, want 200", tgt.name, resp2.StatusCode, string(body2))
			}

			if tgt.calls.Load() != 2 {
				t.Fatalf("%s benign chunked POST + GET upstreamCalls=%d, want 2", tgt.name, tgt.calls.Load())
			}
			if gotBody, _ := tgt.lastBody.Load().(string); gotBody != "" {
				// Second request was GET (empty body); verify POST was already observed cleanly.
				t.Fatalf("%s expected empty body on GET, got %q", tgt.name, gotBody)
			}
		})
	}

	t.Run("extgw_airlock_unavailable_stalled_chunked_post_503_immediate", func(t *testing.T) {
		t.Parallel()
		var upCalls atomic.Int32
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upCalls.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		defer up.Close()

		proxy, err := StartExternalGatewayProxy(ExternalGatewayProxyOptions{
			UpstreamPort: serverPort(t, up),
			Airlock:      &extgwStubAirlockProvider{active: true, cfg: nil},
		})
		if err != nil {
			t.Fatalf("StartExternalGatewayProxy: %v", err)
		}
		defer proxy.Close()

		lease, err := proxy.RegisterOperation(ExternalGatewayOperationSpec{
			ShortAgentID:          "dsh-3196-unavail",
			ConversationSessionID: "conv-3196-unavail",
		})
		if err != nil {
			t.Fatalf("RegisterOperation: %v", err)
		}
		defer lease.Revoke()

		wire := fmt.Sprintf(
			"POST /p/%s/v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n",
			lease.CapabilityToken(), proxy.Addr(),
		)
		resp, body, elapsed := sendRawLoopbackRequest(t, proxy.Addr(), http.MethodPost, wire)
		if resp.StatusCode != http.StatusServiceUnavailable || !resp.Close || elapsed >= 200*time.Millisecond {
			t.Fatalf("extgw unavailable stalled chunked POST: status=%d close=%v elapsed=%v body=%q, want 503/true/<200ms",
				resp.StatusCode, resp.Close, elapsed, body)
		}
		if resp.Header.Get(privacy.HeaderAirlockAction) != string(privacy.ActionBlock) ||
			!strings.Contains(body, ExternalGatewayErrAirlockUnavailable) ||
			upCalls.Load() != 0 {
			t.Fatalf("extgw unavailable stalled chunked POST: hdr=%q body=%q upCalls=%d",
				resp.Header.Get(privacy.HeaderAirlockAction), body, upCalls.Load())
		}
	})
}
