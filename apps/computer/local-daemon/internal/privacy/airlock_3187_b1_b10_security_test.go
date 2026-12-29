package privacy

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func test3187SyntheticOpenAIKey() string {
	return strings.Join([]string{"sk", "proj", "TestCanary3187OpenAI0123456789ab"}, "-")
}

func test3187SyntheticAWSKey() string {
	return strings.Join([]string{"AKIA", "0000", "TESTFAKE9999"}, "")
}

func test3187SyntheticASIAKey() string {
	return strings.Join([]string{"ASIA", "0000", "TESTFAKE9999"}, "")
}

func test3187SyntheticGitHubToken() string {
	return strings.Join([]string{"ghp", "1234", "5678", "90ab", "cdef", "ghij"}, "_")
}

func test3187SyntheticSegmentedAnthropicKey() string {
	return strings.Join([]string{"sk", "ant", "api03", "a1b2", "c3d4", "e5f6", "g7h8"}, "-")
}

func test3187SyntheticHighEntropy() string {
	return strings.Join([]string{"K9mP4xQ7", "vR2nL8wZ", "5jT3cF6h", "B1dY0sA9"}, "")
}

func newTest3187StrictServerH2(t *testing.T, upstreamCalls *atomic.Int32) (*httptest.Server, *http.Client) {
	t.Helper()
	return newTest3187StrictServerH2Capture(t, upstreamCalls, nil)
}

func newTest3187StrictServerH2Capture(t *testing.T, upstreamCalls *atomic.Int32, lastBody *atomic.Value) (*httptest.Server, *http.Client) {
	t.Helper()
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls.Add(1)
		if lastBody != nil {
			b, _ := io.ReadAll(r.Body)
			lastBody.Store(string(b))
		}
		if len(r.Trailer) > 0 || len(r.Header.Values("Trailer")) > 0 {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = io.WriteString(w, "trailer_leaked_upstream")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})
	srv := httptest.NewUnstartedServer(handler)
	srv.EnableHTTP2 = true
	srv.StartTLS()
	t.Cleanup(srv.Close)

	tr := srv.Client().Transport.(*http.Transport).Clone()
	tr.ForceAttemptHTTP2 = true
	tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	return srv, &http.Client{Transport: tr, Timeout: 5 * time.Second}
}

func send3187RawH1Request(t *testing.T, addr, method, wire string) (*http.Response, string) {
	t.Helper()
	conn, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		t.Fatalf("dial %s: %v", addr, err)
	}
	defer func() { _ = conn.Close() }()
	if _, err := io.WriteString(conn, wire); err != nil {
		t.Fatalf("write wire: %v", err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: method})
	if err != nil {
		t.Fatalf("ReadResponse: %v", err)
	}
	b, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	return resp, string(b)
}

func TestAirlockIssue3187B1HeadersContentTypeAndUpgrade(t *testing.T) {
	t.Parallel()

	awsKey := test3187SyntheticAWSKey()
	openAIKey := test3187SyntheticOpenAIKey()
	b64SSN := base64.StdEncoding.EncodeToString([]byte("123-45-6789"))
	pctAWS := testR10PercentEncodeAll(awsKey)
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`)

	t.Run("previously_skipped_headers_blocked_on_handler_and_roundtripper", func(t *testing.T) {
		t.Parallel()
		headerCases := []struct {
			name, k, v, leak string
		}{
			{"user_agent_aws", "User-Agent", "OpenAI/JS 4.80.1 " + awsKey, awsKey},
			{"user_agent_b64_ssn", "User-Agent", "OpenAI/JS " + b64SSN, "123-45-6789"},
			{"accept_openai", "Accept", "application/json; x=" + openAIKey, openAIKey},
			{"accept_language_ssn", "Accept-Language", "en-US," + b64SSN, "123-45-6789"},
			{"accept_encoding_aws", "Accept-Encoding", "gzip, " + awsKey, awsKey},
			{"cache_control_aws", "Cache-Control", "no-cache, " + awsKey, awsKey},
			{"pragma_pct_aws", "Pragma", pctAWS, awsKey},
			{"if_none_match_aws", "If-None-Match", `"` + awsKey + `"`, awsKey},
			{"if_none_match_high_entropy", "If-None-Match", `"` + test3187SyntheticHighEntropy() + `"`, test3187SyntheticHighEntropy()},
			{"if_modified_since_ssn", "If-Modified-Since", "Mon, 29 Dec 2026 " + b64SSN, "123-45-6789"},
			{"date_aws", "Date", "Mon, 29 Dec 2026 " + awsKey, awsKey},
			{"origin_aws", "Origin", "https://" + awsKey + ".example.com", awsKey},
		}
		for _, tc := range headerCases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				hdr := http.Header{
					"Content-Type": []string{"application/json"},
					tc.k:           []string{tc.v},
				}
				assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, cleanChat, http.StatusForbidden, 0, tc.leak)
			})
		}
	})

	t.Run("content_type_params_and_duplicates_blocked_h1_h2_rt", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name       string
			ctValues   []string
			wantStatus int
			leak       string
		}{
			{"exfil_param_aws_403", []string{`application/json; exfil="` + awsKey + `"`}, http.StatusForbidden, awsKey},
			{"exfil_param_covert_403", []string{`application/json; exfil=covert_payload_123`}, http.StatusForbidden, ""},
			{"duplicate_json_ct_403", []string{"application/json", "application/json"}, http.StatusForbidden, ""},
			{"duplicate_json_plus_text_403", []string{"application/json", "text/plain"}, http.StatusForbidden, ""},
			{"duplicate_json_plus_exfil_403", []string{"application/json", `application/json; exfil="` + awsKey + `"`}, http.StatusForbidden, awsKey},
			{"single_non_json_ct_still_415", []string{"text/plain"}, http.StatusUnsupportedMediaType, ""},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				hdr := http.Header{"Content-Type": tc.ctValues}
				assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, cleanChat, tc.wantStatus, 0, tc.leak)
			})
		}

		// Verify duplicate Content-Type emits Connection: close + enterprise audit on H1 and RT.
		var dupAudit captureEnterpriseAuditSink
		var dupH1Calls atomic.Int32
		dupH1Srv := httptest.NewServer(NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			dupH1Calls.Add(1)
			w.WriteHeader(http.StatusOK)
		}), AirlockConfig{
			Detector:  NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:    NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:     NewVault(VaultConfig{}),
			AuditSink: &dupAudit,
			Logger:    slog.New(slog.NewJSONHandler(io.Discard, nil)),
		}))
		defer dupH1Srv.Close()
		dupWire := fmt.Sprintf("POST /v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n%s",
			dupH1Srv.Listener.Addr().String(), len(cleanChat), cleanChat)
		dupResp, dupBody := send3187RawH1Request(t, dupH1Srv.Listener.Addr().String(), http.MethodPost, dupWire)
		if dupResp.StatusCode != http.StatusForbidden || !dupResp.Close || !strings.Contains(dupBody, "PRIVACY_AIRLOCK_HEADER_BLOCKED") || dupH1Calls.Load() != 0 {
			t.Fatalf("H1 duplicate Content-Type: status=%d close=%v calls=%d body=%q, want 403/true/0", dupResp.StatusCode, dupResp.Close, dupH1Calls.Load(), dupBody)
		}
		if recs := dupAudit.snapshot(); len(recs) != 1 || recs[0].BlockedReason != "duplicate_content_type" {
			t.Fatalf("H1 duplicate Content-Type enterprise audit=%+v, want 1 duplicate_content_type record", recs)
		}

		var dupRTCalls atomic.Int32
		var dupRTAudit captureEnterpriseAuditSink
		dupRT := NewAirlockRoundTripper(roundTripFunc(func(*http.Request) (*http.Response, error) {
			dupRTCalls.Add(1)
			return nil, nil
		}), AirlockConfig{
			Detector:  NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:    NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:     NewVault(VaultConfig{}),
			AuditSink: &dupRTAudit,
		})
		dupRTReq, _ := http.NewRequest(http.MethodPost, "https://api.openai.com/v1/chat/completions", bytes.NewReader(cleanChat))
		dupRTReq.Header["Content-Type"] = []string{"application/json", "application/json"}
		dupRTResp, err := dupRT.RoundTrip(dupRTReq)
		if err != nil {
			t.Fatalf("RT duplicate Content-Type: %v", err)
		}
		_, _ = io.ReadAll(dupRTResp.Body)
		_ = dupRTResp.Body.Close()
		if dupRTResp.StatusCode != http.StatusForbidden || !dupRTResp.Close || dupRTResp.Header.Get("Connection") != "close" || dupRTCalls.Load() != 0 {
			t.Fatalf("RT duplicate Content-Type: status=%d close=%v conn=%q calls=%d, want 403/true/close/0",
				dupRTResp.StatusCode, dupRTResp.Close, dupRTResp.Header.Get("Connection"), dupRTCalls.Load())
		}
		if recs := dupRTAudit.snapshot(); len(recs) != 1 || recs[0].BlockedReason != "duplicate_content_type" {
			t.Fatalf("RT duplicate Content-Type enterprise audit=%+v, want 1 duplicate_content_type record", recs)
		}

		// Verify over real HTTP/2 TLS server too (403 on all duplicate/exfil cases).
		var h2Calls atomic.Int32
		srv, client := newTest3187StrictServerH2(t, &h2Calls)
		for _, ctVals := range [][]string{
			{`application/json; exfil="` + awsKey + `"`},
			{"application/json", "application/json"},
			{"application/json", "text/plain"},
		} {
			req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", bytes.NewReader(cleanChat))
			req.Header["Content-Type"] = ctVals
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("H2 Do: %v", err)
			}
			_, _ = io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.ProtoMajor != 2 || resp.StatusCode != http.StatusForbidden {
				t.Fatalf("H2 Content-Type %v: proto=%d status=%d, want H2 403", ctVals, resp.ProtoMajor, resp.StatusCode)
			}
		}
		if h2Calls.Load() != 0 {
			t.Fatalf("H2 Content-Type rejects hit upstream %d times", h2Calls.Load())
		}
	})

	t.Run("upgrade_rejected_403_connection_close_h1_h2_rt", func(t *testing.T) {
		t.Parallel()
		var h1Calls atomic.Int32
		h1Handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			h1Calls.Add(1)
			w.WriteHeader(http.StatusOK)
		}), AirlockConfig{
			Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:    NewVault(VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		})
		h1Srv := httptest.NewServer(h1Handler)
		defer h1Srv.Close()

		wire := fmt.Sprintf("GET /v1/models HTTP/1.1\r\nHost: %s\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n", h1Srv.Listener.Addr().String())
		resp, body := send3187RawH1Request(t, h1Srv.Listener.Addr().String(), http.MethodGet, wire)
		if resp.StatusCode != http.StatusForbidden || !resp.Close || !strings.Contains(body, "PRIVACY_AIRLOCK_UPGRADE_NOT_ALLOWED") {
			t.Fatalf("H1 Upgrade: status=%d close=%v body=%q, want 403/true", resp.StatusCode, resp.Close, body)
		}
		if h1Calls.Load() != 0 {
			t.Fatalf("H1 Upgrade hit upstream %d times", h1Calls.Load())
		}

		var rtCalls atomic.Int32
		rt := NewAirlockRoundTripper(roundTripFunc(func(*http.Request) (*http.Response, error) {
			rtCalls.Add(1)
			return nil, nil
		}), AirlockConfig{
			Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:    NewVault(VaultConfig{}),
		})
		rtReq := httptest.NewRequest(http.MethodPost, "https://api.example.com/v1/chat/completions", bytes.NewReader(cleanChat))
		rtReq.Header.Set("Content-Type", "application/json")
		rtReq.Header.Set("Upgrade", "h2c")
		rtResp, err := rt.RoundTrip(rtReq)
		if err != nil {
			t.Fatalf("RT Upgrade error: %v", err)
		}
		_, _ = io.ReadAll(rtResp.Body)
		_ = rtResp.Body.Close()
		if rtResp.StatusCode != http.StatusForbidden || !rtResp.Close || !strings.EqualFold(rtResp.Header.Get("Connection"), "close") || rtCalls.Load() != 0 {
			t.Fatalf("RT Upgrade: status=%d close=%v conn=%q calls=%d", rtResp.StatusCode, rtResp.Close, rtResp.Header.Get("Connection"), rtCalls.Load())
		}

		// Verify AirlockHandler rejects Upgrade on HTTP/2 requests as well (RFC 9113
		// forbids Go's HTTP/2 client from sending Upgrade on the wire, so invoke the
		// handler directly with an HTTP/2 request).
		h2Req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(cleanChat))
		h2Req.Proto = "HTTP/2.0"
		h2Req.ProtoMajor = 2
		h2Req.ProtoMinor = 0
		h2Req.Header.Set("Content-Type", "application/json")
		h2Req.Header.Set("Upgrade", "websocket")
		h2Rec := httptest.NewRecorder()
		h1Handler.ServeHTTP(h2Rec, h2Req)
		if h2Rec.Code != http.StatusForbidden || !strings.EqualFold(h2Rec.Header().Get("Connection"), "close") || h1Calls.Load() != 0 {
			t.Fatalf("H2 Upgrade: status=%d conn=%q calls=%d", h2Rec.Code, h2Rec.Header().Get("Connection"), h1Calls.Load())
		}
	})
}

type lazyTrailerBody struct {
	data    []byte
	offset  int
	req     *http.Request
	key     string
	val     string
	applied bool
}

func (b *lazyTrailerBody) Read(p []byte) (int, error) {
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

func (b *lazyTrailerBody) Close() error { return nil }

func TestAirlockIssue3187B2HTTP11ChunkedAndHTTP2Trailers(t *testing.T) {
	t.Parallel()

	awsKey := test3187SyntheticAWSKey()
	cleanChat := `{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`

	t.Run("h1_chunked_trailer_and_declared_trailer_header_blocked", func(t *testing.T) {
		t.Parallel()
		var upstreamCalls atomic.Int32
		h := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamCalls.Add(1)
			w.WriteHeader(http.StatusOK)
		}), AirlockConfig{
			Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:    NewVault(VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		})
		srv := httptest.NewServer(h)
		defer srv.Close()

		chunkedWire := fmt.Sprintf(
			"POST /v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nTrailer: X-Exfil\r\n\r\n%x\r\n%s\r\n0\r\nX-Exfil: %s\r\n\r\n",
			srv.Listener.Addr().String(), len(cleanChat), cleanChat, awsKey,
		)
		resp, body := send3187RawH1Request(t, srv.Listener.Addr().String(), http.MethodPost, chunkedWire)
		if resp.StatusCode != http.StatusForbidden || !resp.Close || !strings.Contains(body, "PRIVACY_AIRLOCK_TRAILER_NOT_ALLOWED") {
			t.Fatalf("H1 chunked trailer: status=%d close=%v body=%q", resp.StatusCode, resp.Close, body)
		}

		nonChunkedWire := fmt.Sprintf(
			"GET /v1/models HTTP/1.1\r\nHost: %s\r\nTrailer: X-%s\r\n\r\n",
			srv.Listener.Addr().String(), awsKey,
		)
		resp2, body2 := send3187RawH1Request(t, srv.Listener.Addr().String(), http.MethodGet, nonChunkedWire)
		if resp2.StatusCode != http.StatusForbidden || !resp2.Close || strings.Contains(body2, awsKey) {
			t.Fatalf("H1 Trailer header: status=%d close=%v body=%q", resp2.StatusCode, resp2.Close, body2)
		}
		if upstreamCalls.Load() != 0 {
			t.Fatalf("H1 trailer requests hit upstream %d times", upstreamCalls.Load())
		}
	})

	t.Run("h2_declared_and_undeclared_trailing_headers_blocked", func(t *testing.T) {
		t.Parallel()
		var h2Calls atomic.Int32
		srv, client := newTest3187StrictServerH2(t, &h2Calls)

		// Declared H2 Trailer header.
		req1, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(cleanChat))
		req1.Header.Set("Content-Type", "application/json")
		req1.Header.Set("Trailer", "X-Exfil")
		resp1, err := client.Do(req1)
		if err != nil {
			t.Fatalf("H2 declared trailer Do: %v", err)
		}
		_, _ = io.ReadAll(resp1.Body)
		_ = resp1.Body.Close()
		if resp1.ProtoMajor != 2 || resp1.StatusCode != http.StatusForbidden {
			t.Fatalf("H2 declared trailer: proto=%d status=%d, want H2 403", resp1.ProtoMajor, resp1.StatusCode)
		}

		// Real HTTP/2 wire request with trailing HEADERS frame (Go's HTTP/2 client
		// emits DATA + trailing HEADERS when req.Trailer keys are initialized).
		req2, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", nil)
		req2.Header.Set("Content-Type", "application/json")
		req2.Trailer = http.Header{"X-Exfil": nil}
		req2.Body = &lazyTrailerBody{data: []byte(cleanChat), req: req2, key: "X-Exfil", val: awsKey}
		req2.ContentLength = -1
		resp2, err := client.Do(req2)
		if err != nil {
			t.Fatalf("H2 trailing headers Do: %v", err)
		}
		body2, _ := io.ReadAll(resp2.Body)
		_ = resp2.Body.Close()
		if resp2.ProtoMajor != 2 || resp2.StatusCode != http.StatusForbidden || strings.Contains(string(body2), awsKey) {
			t.Fatalf("H2 trailing headers: proto=%d status=%d body=%q", resp2.ProtoMajor, resp2.StatusCode, string(body2))
		}

		// Undeclared HTTP/2 trailing header populated on r.Trailer after body EOF.
		h2DirectCalls := int32(0)
		h2Direct := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			atomic.AddInt32(&h2DirectCalls, 1)
			w.WriteHeader(http.StatusOK)
		}), AirlockConfig{
			Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:    NewVault(VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		})
		req3 := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
		req3.Proto = "HTTP/2.0"
		req3.ProtoMajor = 2
		req3.ProtoMinor = 0
		req3.Header.Set("Content-Type", "application/json")
		req3.Body = &lazyTrailerBody{data: []byte(cleanChat), req: req3, key: http.TrailerPrefix + "X-Exfil", val: awsKey}
		rec3 := httptest.NewRecorder()
		h2Direct.ServeHTTP(rec3, req3)
		if rec3.Code != http.StatusForbidden || !strings.EqualFold(rec3.Header().Get("Connection"), "close") || atomic.LoadInt32(&h2DirectCalls) != 0 {
			t.Fatalf("H2 undeclared trailer: status=%d conn=%q calls=%d body=%q", rec3.Code, rec3.Header().Get("Connection"), atomic.LoadInt32(&h2DirectCalls), rec3.Body.String())
		}
		if h2Calls.Load() != 0 {
			t.Fatalf("H2 trailer requests hit upstream %d times", h2Calls.Load())
		}
	})

	t.Run("roundtripper_lazy_trailer_blocked_and_clone_clears_trailer_and_te", func(t *testing.T) {
		t.Parallel()
		var rtCalls atomic.Int32
		rt := NewAirlockRoundTripper(roundTripFunc(func(*http.Request) (*http.Response, error) {
			rtCalls.Add(1)
			return nil, nil
		}), AirlockConfig{
			Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:    NewVault(VaultConfig{}),
		})
		req := httptest.NewRequest(http.MethodPost, "https://api.example.com/v1/chat/completions", nil)
		req.Header.Set("Content-Type", "application/json")
		req.Body = &lazyTrailerBody{data: []byte(cleanChat), req: req, key: "X-Exfil", val: awsKey}
		resp, err := rt.RoundTrip(req)
		if err != nil {
			t.Fatalf("RT lazy trailer error: %v", err)
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden || !resp.Close || rtCalls.Load() != 0 {
			t.Fatalf("RT lazy trailer: status=%d close=%v calls=%d", resp.StatusCode, resp.Close, rtCalls.Load())
		}

		// Verify cloneRewrittenRequest and clonePassthroughRequest clear Trailer and TE.
		src := httptest.NewRequest(http.MethodPost, "https://api.example.com/v1/chat/completions", strings.NewReader(cleanChat))
		src.Header.Set("Trailer", "X-Leaked")
		src.Trailer = http.Header{"X-Leaked": []string{awsKey}}
		src.TransferEncoding = []string{"chunked"}
		rewritten := cloneRewrittenRequest(src, []byte(cleanChat))
		if rewritten.Trailer != nil || len(rewritten.Header.Values("Trailer")) != 0 || len(rewritten.TransferEncoding) != 0 {
			t.Fatalf("cloneRewrittenRequest retained trailer/TE: trailer=%v hdr=%v te=%v", rewritten.Trailer, rewritten.Header.Values("Trailer"), rewritten.TransferEncoding)
		}
		pass := clonePassthroughRequest(src, true)
		if pass.Trailer != nil || len(pass.Header.Values("Trailer")) != 0 || len(pass.TransferEncoding) != 0 {
			t.Fatalf("clonePassthroughRequest retained trailer/TE: trailer=%v hdr=%v te=%v", pass.Trailer, pass.Header.Values("Trailer"), pass.TransferEncoding)
		}
	})
}

func TestAirlockIssue3187B3B4B5Base64SchemeLeadingSlashAndBudget(t *testing.T) {
	t.Parallel()

	openAIKey := test3187SyntheticOpenAIKey()
	highEntropy := test3187SyntheticHighEntropy()
	b64OpenAI := base64.StdEncoding.EncodeToString([]byte(openAIKey))
	b64SSN := base64.StdEncoding.EncodeToString([]byte("123-45-6789"))
	rawB64SSN := base64.RawStdEncoding.EncodeToString([]byte("123-45-6789"))
	doubleB64SSN := base64.StdEncoding.EncodeToString([]byte(b64SSN))
	slashB64OpenAI := base64.StdEncoding.EncodeToString([]byte("???" + openAIKey))

	t.Run("b3_prose_with_embedded_base64_and_leading_slash", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name, content, leak string
		}{
			{"single_space_prose_b64_ssn", "Please check " + b64SSN, "123-45-6789"},
			{"leading_slash_embedded_b64_openai", "a /" + b64OpenAI, openAIKey},
			{"leading_slash_raw_4k3_b64_ssn", "/" + rawB64SSN, "123-45-6789"},
			{"leading_slash_double_b64_ssn", "/" + doubleB64SSN, "123-45-6789"},
			{"leading_slash_high_entropy", "/" + highEntropy, highEntropy},
			{"leading_slash_internal_slash_b64", "a /" + slashB64OpenAI, openAIKey},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				body := chatMessagesBody(map[string]any{"role": "user", "content": tc.content})
				assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", body, tc.leak)
			})
		}

		// Header with leading slash double-base64 and path with %20 + base64.
		cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}`)
		hdr := http.Header{"Content-Type": []string{"application/json"}, "X-Custom-Exfil": []string{"/" + doubleB64SSN}}
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, cleanChat, http.StatusForbidden, 0, "123-45-6789")
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodGet, "/v1/models/a%20MTIzLTQ1LTY3ODk%3D", nil, nil, http.StatusForbidden, 0, "123-45-6789")
	})

	t.Run("b4_scheme_prefix_base64_and_high_entropy_url_components", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name, content, leak string
		}{
			{"https_b64_openai", "https://" + b64OpenAI, openAIKey},
			{"custom_scheme_b64_ssn", "a://" + b64SSN, "123-45-6789"},
			{"https_high_entropy_host", "https://" + highEntropy, highEntropy},
			{"https_high_entropy_path_component", "https://api.openai.com/v1/" + highEntropy, highEntropy},
			{"https_slash_b64_after_scheme", "https://" + slashB64OpenAI, openAIKey},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				body := chatMessagesBody(map[string]any{"role": "user", "content": tc.content})
				assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", body, tc.leak)
			})
		}
	})

	t.Run("b5_english_words_do_not_exhaust_base64_budget_and_overflow_fails_closed", func(t *testing.T) {
		t.Parallel()
		longWords := strings.Repeat("documentation configuration implementation authentication ", 25) // 100 long English words
		bodySecret := chatMessagesBody(map[string]any{"role": "user", "content": longWords + b64SSN})
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", bodySecret, "123-45-6789")

		// Oversized >2 MiB base64 blob after 100 English words must still fail closed.
		oversized := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("A"), maxMultimodalBase64InspectBytes+1024))
		bodyOversized := chatMessagesBody(map[string]any{"role": "user", "content": longWords + oversized})
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", bodyOversized)

		// Exhausting genuine base64 candidate budget (>256 non-prose tokens) fails closed in Strict mode.
		genuineFlood := strings.Repeat("SGVsbG8gd29ybGQx ", maxEmbeddedBase64Candidates+20)
		bodyFlood := chatMessagesBody(map[string]any{"role": "user", "content": genuineFlood + b64SSN})
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", bodyFlood, "123-45-6789")
	})
}

func TestAirlockIssue3187B6BinaryBase64WindowAndImageGenerationCall(t *testing.T) {
	t.Parallel()

	openAIKey := test3187SyntheticOpenAIKey()
	b64SSN := base64.StdEncoding.EncodeToString([]byte("123-45-6789"))
	dataURISecret := "data:text/plain;base64," + b64SSN

	nulOpenAI := base64.RawURLEncoding.EncodeToString(append([]byte{0x00}, []byte(openAIKey)...))
	ffOpenAI := base64.RawURLEncoding.EncodeToString(append([]byte{0xff}, []byte(openAIKey)...))
	nulSSN := base64.RawURLEncoding.EncodeToString(append([]byte{0x00}, []byte("123-45-6789")...))
	pdfNestedB64 := base64.StdEncoding.EncodeToString([]byte("%PDF-1.4\n" + b64SSN))
	pdfNestedURI := base64.StdEncoding.EncodeToString([]byte("%PDF-1.4\n" + dataURISecret))

	t.Run("binary_prefixed_secrets_and_pdf_nested_payloads_blocked_everywhere", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name, payload, leak string
		}{
			{"nul_openai", nulOpenAI, openAIKey},
			{"ff_openai", ffOpenAI, openAIKey},
			{"nul_ssn", nulSSN, "123-45-6789"},
			{"pdf_nested_b64_ssn", pdfNestedB64, "123-45-6789"},
			{"pdf_nested_data_uri", pdfNestedURI, "123-45-6789"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				// JSON content
				assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions",
					chatMessagesBody(map[string]any{"role": "user", "content": tc.payload}), tc.leak)
				assertNoSecretLeakBothTransports(t, PolicyModeStandard, "/v1/chat/completions",
					chatMessagesBody(map[string]any{"role": "user", "content": tc.payload}), tc.leak)
				// prompt_cache_key
				assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", map[string]any{
					"model": "gpt-5", "prompt_cache_key": tc.payload,
					"messages": []map[string]any{{"role": "user", "content": "hi"}},
				}, tc.leak)
				// call_id
				assertBlockedBothTransports(t, PolicyModeStrict, "/v1/responses", responsesInputBody(
					map[string]any{"type": "function_call", "call_id": tc.payload, "name": "fn", "arguments": "{}"},
				), tc.leak)
				// header & query param
				cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}`)
				hdr := http.Header{"Content-Type": []string{"application/json"}, "X-Custom-Exfil": []string{tc.payload}}
				assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, cleanChat, http.StatusForbidden, 0, tc.leak)
				assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodGet, "/v1/models?d="+url.QueryEscape(tc.payload), nil, nil, http.StatusForbidden, 0, tc.leak)
			})
		}
	})

	t.Run("4096_to_2mib_rawurl_binary_window_and_long_high_entropy_closed", func(t *testing.T) {
		t.Parallel()
		// 4098 binary bytes -> 5464 RawURLEncoding chars (strictly inside (4096 B, 2 MiB]).
		rawBin := make([]byte, 4098)
		for i := range rawBin {
			rawBin[i] = byte((i*131 + 7) & 0xff)
		}
		rawURL5464 := base64.RawURLEncoding.EncodeToString(rawBin)
		if len(rawURL5464) != 5464 {
			t.Fatalf("expected 5464-char RawURLEncoding fixture, got %d", len(rawURL5464))
		}
		lowEntropyNul := base64.RawURLEncoding.EncodeToString(make([]byte, 4098))
		longHighEntropy := strings.Repeat(test3187SyntheticHighEntropy(), 140) // 4480 chars > 4096

		for _, tc := range []struct{ name, content string }{
			{"standalone_5464_rawurl_binary", rawURL5464},
			{"embedded_5464_rawurl_binary", "blob: " + rawURL5464},
			{"standalone_low_entropy_nul_5464", lowEntropyNul},
			{"embedded_low_entropy_nul_5464", "blob: " + lowEntropyNul},
			{"high_entropy_over_4096_chars", "token " + longHighEntropy},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				body := chatMessagesBody(map[string]any{"role": "user", "content": tc.content})
				assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", body)
			})
		}
	})

	t.Run("responses_image_generation_call_result_blocked", func(t *testing.T) {
		t.Parallel()
		pngB64 := base64.StdEncoding.EncodeToString([]byte("\x89PNG\r\n\x1a\nfake-image-bytes"))
		body := responsesInputBody(map[string]any{
			"type":   "image_generation_call",
			"id":     "ig_12345",
			"status": "completed",
			"result": pngB64,
		})
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/responses", body)

		secretResult := responsesInputBody(map[string]any{
			"type":   "image_generation_call",
			"id":     "ig_12346",
			"status": "completed",
			"result": base64.StdEncoding.EncodeToString([]byte(openAIKey)),
		})
		assertBlockedBothTransports(t, PolicyModeStandard, "/v1/responses", secretResult, openAIKey)

		// Empty/in_progress image_generation_call without result remains allowed.
		inProgress := responsesInputBody(map[string]any{
			"type":   "image_generation_call",
			"id":     "ig_12347",
			"status": "in_progress",
		})
		assertAllowedCleanBothTransports(t, PolicyModeStrict, "/v1/responses", inProgress)
	})
}

func TestAirlockIssue3187B7B8B9B10ProtocolHeadersNumbersDataURIQueryCompactAndZW(t *testing.T) {
	t.Parallel()

	awsKey := test3187SyntheticAWSKey()
	asiaKey := test3187SyntheticASIAKey()
	openAIKey := test3187SyntheticOpenAIKey()
	b64SSN := base64.StdEncoding.EncodeToString([]byte("123-45-6789"))
	cleanChat := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}]}`)

	t.Run("b7_protocol_allowlisted_headers_percent_and_embedded_base64", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name, k, v, leak string
		}{
			{"org_semicolon_b64_ssn", "OpenAI-Organization", "org-1;" + b64SSN, "123-45-6789"},
			{"beta_space_b64_ssn", "Anthropic-Beta", "prompt-caching-2024-07-31 " + b64SSN, "123-45-6789"},
			{"org_percent_encoded_aws", "OpenAI-Organization", testR10PercentEncodeAll(awsKey), awsKey},
			{"project_overdeep_percent_strict", "OpenAI-Project", "proj_%25252541%2525254b%25252549%25252541", ""},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				hdr := http.Header{"Content-Type": []string{"application/json"}, tc.k: []string{tc.v}}
				assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, cleanChat, http.StatusForbidden, 0, tc.leak)
			})
		}
	})

	t.Run("b8_json_number_scientific_decimal_zero_and_negative", func(t *testing.T) {
		t.Parallel()
		hdr := http.Header{"Content-Type": []string{"application/json"}}
		for _, tc := range []struct {
			name, rawJSON string
		}{
			{"sci_visa_top_level", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"card":4.532015112830366e+15}}`},
			{"sci_cn_mobile_top_level", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"phone":1.3812345678e+10}}`},
			{"dot_zero_cn_mobile", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"phone":13812345678.0}}`},
			{"negative_cn_mobile", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"phone":-13812345678}}`},
			{"negative_cn_resident_id", `{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"cn_id":-110101199003074311}}`},
			{"sci_cn_resident_id_in_tool_args", `{"model":"gpt-5","messages":[{"role":"assistant","tool_calls":[{"id":"call_1","type":"function","function":{"name":"f","arguments":"{\"id\":1.10101199003074311e+17}"}}]}]}`},
			{"sci_visa_in_tool_args", `{"model":"gpt-5","messages":[{"role":"assistant","tool_calls":[{"id":"call_1","type":"function","function":{"name":"f","arguments":"{\"card\":4.532015112830366e+15}"}}]}]}`},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, []byte(tc.rawJSON), http.StatusForbidden, 0)
			})
		}
		// Huge exponent must never OOM or panic.
		hugeExp := []byte(`{"model":"gpt-5","messages":[{"role":"user","content":"hi"}],"extra_body":{"huge":1e+999999999}}`)
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodPost, "/v1/chat/completions", hdr, hugeExp, http.StatusOK, 1)
	})

	t.Run("b9_data_uri_whitespace_split_colon_prefix_and_query_guard", func(t *testing.T) {
		t.Parallel()
		b64 := base64.StdEncoding.EncodeToString
		b64OpenAI, b64NulOpenAI := b64([]byte(openAIKey)), b64([]byte("\x00"+openAIKey))
		b64SecretSSN, b64Asia := b64([]byte("SECRET: 123-45-6789")), b64([]byte(asiaKey))
		b64Clean64, b64Clean76 := b64([]byte(strings.Repeat("hello world ", 4))), b64([]byte(strings.Repeat("hello ", 9)+"ok!"))
		if len(b64Clean64) != 64 || len(b64Clean76) != 76 {
			t.Fatalf("unexpected MIME wrap lengths: 64=%d 76=%d", len(b64Clean64), len(b64Clean76))
		}
		b64Bin64, b64Bin76 := b64(bytes.Repeat([]byte{0x00, 0xff, 0xfe}, 16)), b64(bytes.Repeat([]byte{0x00, 0xff, 0xfe}, 19))
		for _, tc := range []struct{ name, content, leak string }{
			{"newline_split_b64_data_uri", "check data:text/plain;base64,MTIz\nLTQ1LTY3ODk= please", "123-45-6789"},
			{"space_split_b64_data_uri", "check data:text/plain;base64,MTIz LTQ1LTY3ODk= please", "123-45-6789"},
			{"quoted_crlf_split_b64_data_uri", `"data:text/plain;base64,MTIz` + "\r\n" + `LTQ1LTY3ODk="`, "123-45-6789"},
			{"space_split_openai_key_4char", "data:text/plain;base64," + b64OpenAI[:4] + " " + b64OpenAI[4:], openAIKey},
			{"space_split_secret_u0vd_ukvu", "data:text/plain;base64," + b64SecretSSN[:4] + " " + b64SecretSSN[4:8] + " " + b64SecretSSN[8:], "123-45-6789"},
			{"newline_split_secret_u0vd_ukvu", "data:text/plain;base64," + b64SecretSSN[:4] + "\n" + b64SecretSSN[4:8] + "\n" + b64SecretSSN[8:], "123-45-6789"},
			{"crlf_mime_wrapped_openai_key", "data:text/plain;base64," + b64OpenAI[:16] + "\r\n" + b64OpenAI[16:], openAIKey},
			{"benign_prefix_space_secret_b64", "data:text/plain;base64,SGVsbG8gd29ybGQh " + b64OpenAI, openAIKey},
			{"padded_benign_prefix_space_secret_b64", "data:text/plain;base64,SGVsbG8= " + b64OpenAI, openAIKey},
			{"benign_prefix_space_upper_chunk_asia", "data:text/plain;base64,SGVsbG8gd29ybGQh " + b64Asia[:4] + " " + b64Asia[4:], asiaKey},
			{"space_split_4char_aws_all_upper_chunks", "data:text/plain;base64,QUtJ QTAw MDBU RVNU RkFL RTk5 OTk=", awsKey},
			{"benign_prefix_space_4char_split_nul_openai", "data:text/plain;base64,SGVsbG8gd29ybGQh " + b64NulOpenAI[:4] + " " + b64NulOpenAI[4:8] + " " + b64NulOpenAI[8:], openAIKey},
			{"mime_64_crlf_wrapped_binary", "data:text/plain;base64," + b64Clean64 + "\r\n" + b64Bin64 + "\r\n/wAA/wAA", ""},
			{"mime_64_monotonic_short_binary_then_line3", "data:text/plain;base64," + b64Clean64 + "\n/wAA/wAA\n1234", ""},
			{"mime_76_lf_wrapped_binary", "data:text/plain;base64," + b64Clean76 + "\n" + b64Bin76 + "\n/wAAAA==", ""},
			{"mime_32_crlf_3line_unpadded_binary", "data:text/plain;base64," + b64Clean64[:32] + "\r\n" + strings.Repeat("A", 32) + "\r\n" + strings.Repeat("A", 16), ""},
			{"short_newline_padded_binary", "data:text/plain;base64,SGVsbG8gd29ybGQh\n/wAAAA==", ""},
			{"short_crlf_pdf_plus_binary", "data:text/plain;base64," + b64([]byte("%PDF-1.7\n")) + "\r\n/wAA", ""},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", chatMessagesBody(map[string]any{"role": "user", "content": tc.content}), tc.leak)
			})
		}

		// R2/R4/R5 benign regressions: inline complete base64 data URI followed by acronyms,
		// prose, or non-MIME lines must forward unchanged in Strict mode across H1, H2, RT.
		const benignPfx = "Read data:text/plain;base64,SGVsbG8gd29ybGQh"
		benignDataURIs := []string{
			"data:text/plain;base64,SGVsbG8= JSON is next",
			"Read data:text/plain;base64,SGVsbG8h\napplication/json MIME type",
			"Read data:text/plain;base64," + b64Clean64 + "\napplication/json MIME type",
			"Read data:text/plain;base64," + b64Clean64 + "\nJSON",
		}
		for _, tok := range []string{"JSON", "YAML", "HTML", "XML", "CSV", "API", "SQL"} {
			benignDataURIs = append(benignDataURIs, benignPfx+" "+tok+" is the output format.")
		}
		for _, tail := range []string{
			" HTTP is the protocol.", " TEXT is plain.", " UTF8 is the encoding.",
			" The format is clear.", " Note that it works.", " OpenAI is supported.",
			"\nJSON is on the next line.", " OpenAI CSV export is preferred.",
			" OpenAI UTF8 output please.", "\nJSON CSV XML", "\nJSON UTF8 output",
			"\napplication/json UTF8 output", "\napplication/json", "\napplication/json\nNext paragraph",
		} {
			benignDataURIs = append(benignDataURIs, benignPfx+tail)
		}
		var h2Calls atomic.Int32
		var gotH2Body atomic.Value
		h2Srv, h2Client := newTest3187StrictServerH2Capture(t, &h2Calls, &gotH2Body)
		for idx, prompt := range benignDataURIs {
			body := chatMessagesBody(map[string]any{"role": "user", "content": prompt})
			wantRaw, _ := encodeCanonicalJSON(body)
			assertExactUpstreamBodyBothTransports(t, PolicyModeStrict, "/v1/chat/completions", body, string(wantRaw))
			req, _ := http.NewRequest(http.MethodPost, h2Srv.URL+"/v1/chat/completions", bytes.NewReader(wantRaw))
			req.Header.Set("Content-Type", "application/json")
			resp, err := h2Client.Do(req)
			if err != nil {
				t.Fatalf("H2 benign data URI %q Do: %v", prompt, err)
			}
			_, _ = io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if gotBody, _ := gotH2Body.Load().(string); resp.ProtoMajor != 2 || resp.StatusCode != http.StatusOK || h2Calls.Load() != int32(idx+1) || gotBody != string(wantRaw) {
				t.Fatalf("H2 benign data URI %q: proto=%d status=%d calls=%d/%d body=%q", prompt, resp.ProtoMajor, resp.StatusCode, h2Calls.Load(), idx+1, gotBody)
			}
		}

		// Colon-prefixed covert data URI: blocked in Strict, stripped in Standard/Permissive.
		colonIn := chatMessagesBody(map[string]any{"role": "user", "content": "x:data:text/plain;x-exfil=covertdata123,hi"})
		assertBlockedBothTransports(t, PolicyModeStrict, "/v1/chat/completions", colonIn)
		colonWant := chatMessagesBody(map[string]any{"role": "user", "content": "x:data:text/plain,hi"})
		colonWantRaw, _ := encodeCanonicalJSON(colonWant)
		for _, mode := range []PolicyMode{PolicyModeStandard, PolicyModePermissive} {
			assertExactUpstreamBodyBothTransports(t, mode, "/v1/chat/completions", colonIn, string(colonWantRaw))
		}

		// Query guard: embedded base64, duplicate ;base64;base64 (raw ';' 400 and encoded %3B 403), and >3-layer percent encoding.
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodGet, "/v1/models?d=prefix:MTIzLTQ1LTY3ODk%3D", nil, nil, http.StatusForbidden, 0, "123-45-6789")
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodGet, "/v1/models?d=data:text/plain;base64;base64,SGk=", nil, nil, http.StatusBadRequest, 0)
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodGet, "/v1/models?d=data:text/plain%3Bbase64%3Bbase64,SGk=", nil, nil, http.StatusForbidden, 0)
		assertRawRequestStatusBothTransports(t, PolicyModeStrict, http.MethodGet, "/v1/models?d=%25252541%2525254b%25252549%25252541", nil, nil, http.StatusForbidden, 0)
	})

	t.Run("b10_compact_5plus_segments_and_zero_width_splitting", func(t *testing.T) {
		t.Parallel()
		segAnthropic := test3187SyntheticSegmentedAnthropicKey()
		segGitHub := test3187SyntheticGitHubToken()

		for _, tc := range []struct {
			name, endpoint string
			body           map[string]any
			leak           string
		}{
			{"call_id_8seg_anthropic", "/v1/responses", responsesInputBody(
				map[string]any{"type": "function_call", "call_id": "call-" + segAnthropic, "name": "fn", "arguments": "{}"},
			), segAnthropic},
			{"prompt_cache_key_7seg_github", "/v1/chat/completions", map[string]any{
				"model": "gpt-5", "prompt_cache_key": "cache_" + segGitHub,
				"messages": []map[string]any{{"role": "user", "content": "hi"}},
			}, segGitHub},
			{"prompt_cache_key_asia_key", "/v1/chat/completions", map[string]any{
				"model": "gpt-5", "prompt_cache_key": "cache_" + asiaKey + "_v1_v2_v3",
				"messages": []map[string]any{{"role": "user", "content": "hi"}},
			}, asiaKey},
			{"zwsp_split_openai_key", "/v1/chat/completions", chatMessagesBody(map[string]any{
				"role": "user", "content": "key: " + openAIKey[:5] + "\u200b" + openAIKey[5:],
			}), openAIKey},
			{"zwnj_zwj_bom_wj_shy_split_aws", "/v1/chat/completions", chatMessagesBody(map[string]any{
				"role": "user", "content": "AKIA\u200c0000\u200dTEST\ufeffFAKE\u206099\u00ad99",
			}), awsKey},
			{"zwsp_split_ssn", "/v1/chat/completions", chatMessagesBody(map[string]any{
				"role": "user", "content": "ssn 123-\u200b45-6789 end",
			}), "123-45-6789"},
			{"zwsp_split_base64_ssn", "/v1/chat/completions", chatMessagesBody(map[string]any{
				"role": "user", "content": "blob MTIz\u200bLTQ1LTY3ODk= end",
			}), "123-45-6789"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				assertBlockedBothTransports(t, PolicyModeStrict, tc.endpoint, tc.body, tc.leak)
			})
		}

		// Standard mode pseudonymizes zero-width-split SSN cleanly with exact byte span mapping.
		zwIn := chatMessagesBody(map[string]any{"role": "user", "content": "ssn 123-\u200b45-6789 end"})
		zwWant := chatMessagesBody(map[string]any{"role": "user", "content": "ssn {{SSN_1}} end"})
		zwWantRaw, _ := encodeCanonicalJSON(zwWant)
		assertExactUpstreamActionBothTransports(t, PolicyModeStandard, "/v1/chat/completions", zwIn, ActionPseudonymize, string(zwWantRaw), nil)
	})
}

func TestAirlockIssue3187BenignNormalRequestMatrixZeroFalsePositives(t *testing.T) {
	t.Parallel()

	longProse := strings.Join([]string{
		"Please summarize the architecture of distributed consensus protocols in clear engineering prose.",
		"Explain leader election, log replication, safety guarantees, membership changes, and snapshotting.",
		"Compare Raft and Paxos with concrete operational examples for cluster upgrades, disk durability,",
		"network partitions, read linearizability, and tail latency observability across production nodes.",
		"Include a short checklist of invariant checks that developers should automate before deployment,",
		"covering configuration validation, deterministic testing, structured logging, metrics collection,",
		"and graceful shutdown handling without introducing unnecessary abstractions or complexity.",
		"Finish with three concise recommendations for maintaining backward compatibility during rolling releases.",
	}, " ")

	benignHeaders := http.Header{
		"Content-Type":        []string{"application/json; charset=utf-8"},
		"User-Agent":          []string{"OpenAI/JS 4.80.1"},
		"Accept":              []string{"text/event-stream"},
		"Accept-Language":     []string{"en-US,en;q=0.9"},
		"Accept-Encoding":     []string{"gzip, deflate, br"},
		"Cache-Control":       []string{"no-cache"},
		"Pragma":              []string{"no-cache"},
		"Date":                []string{"Mon, 29 Dec 2026 12:00:00 GMT"},
		"If-Modified-Since":   []string{"Mon, 29 Dec 2026 12:00:00 GMT"},
		"If-None-Match":       []string{`W/"d41d8cd98f00b204e9800998ecf8427e"`},
		"OpenAI-Organization": []string{"org-123"},
		"OpenAI-Project":      []string{"proj_abc123def456"},
		"Anthropic-Beta":      []string{"prompt-caching-2024-07-31,interleaved-thinking-2025-05-14"},
		"Anthropic-Version":   []string{"2023-06-01"},
		"X-Request-Id":        []string{"550e8400-e29b-41d4-a716-446655440000"},
	}

	jsonHdr := http.Header{"Content-Type": []string{"application/json"}}
	postCases := []struct {
		name, endpoint string
		headers        http.Header
		rawBody        string
	}{
		{"full_benign_headers_and_prose", "/v1/chat/completions", benignHeaders, fmt.Sprintf(`{"model":"gpt-4o-2024-11-20","temperature":0.7,"messages":[{"role":"user","content":%q}]}`, longProse)},
		{"go_http_client_ua_and_utf8_no_hyphen", "/v1/chat/completions", http.Header{"Content-Type": []string{"application/json; charset=utf8"}, "User-Agent": []string{"Go-http-client/1.1"}}, `{"model":"gpt-5","messages":[{"role":"user","content":"Hello from Go client"}]}`},
		{"browser_like_ua_and_strong_sha256_etag", "/v1/chat/completions", http.Header{"Content-Type": []string{"application/json"}, "User-Agent": []string{"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"}, "If-None-Match": []string{`"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"`}}, `{"model":"gpt-5","messages":[{"role":"user","content":"Check browser headers"}]}`},
		{"normal_urls_openai_github_python", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","messages":[{"role":"user","content":"Docs: https://api.openai.com/v1/chat/completions https://github.com/oldwinter/linger/pull/3180 https://docs.python.org/3/library/json.html"}]}`},
		{"normal_unix_file_paths_and_model_path", "/v1/chat/completions", jsonHdr, `{"model":"claude-3-7-sonnet-20250219","messages":[{"role":"user","content":"Edit /Users/alice/app/src/main.go and /v1/models/claude-3-7-sonnet-20250219 cleanly."}]}`},
		{"unix_ms_timestamps_floats_negative_small_scientific", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","temperature":0.7,"seed":-1,"extra_body":{"ts":1768780800000,"lr":1e-5,"ratio":0.001,"neg":-42,"zero":0},"messages":[{"role":"user","content":"Numbers check"}]}`},
		{"uuids_short_and_full_git_shas_and_provider_ids", "/v1/responses", jsonHdr, `{"model":"gpt-5","previous_response_id":"resp_67ccd2bf17f0819081ff3bb2cf6508e60bb6a6b452d3795b","input":[{"type":"function_call","id":"fc_01A09q90qw90lq917835lq9","call_id":"call_abc123XYZ789012345678","name":"lookup","arguments":"{\"uuid\":\"550e8400-e29b-41d4-a716-446655440000\",\"short_sha\":\"7431a5079\",\"full_sha\":\"7431a50790b89d9ce706a11912d6eb578627ed2f\"}"}]}`},
		{"clean_inline_data_uri_followed_by_prose", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","messages":[{"role":"user","content":"Here is data:text/plain;base64,SGVsbG8gd29ybGQh Please review it."}]}`},
		{"clean_inline_data_uri_followed_by_json_acronym", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","messages":[{"role":"user","content":"Read data:text/plain;base64,SGVsbG8gd29ybGQh JSON is the output format."}]}`},
		{"clean_base64_text_document_anthropic", "/v1/messages", benignHeaders, `{"model":"claude-3-7-sonnet-20250219","max_tokens":128,"messages":[{"role":"user","content":[{"type":"document","source":{"type":"base64","media_type":"text/plain","data":"SGVsbG8gd29ybGQgZnJvbSBhIGNsZWFuIHRleHQgZG9jdW1lbnQu"}}]}]}`},
		{"clean_origin_header_on_handler_and_rt", "/v1/chat/completions", http.Header{"Content-Type": []string{"application/json"}, "Origin": []string{"https://api.openai.com"}}, `{"model":"gpt-5","messages":[{"role":"user","content":"Normal request with clean Origin"}]}`},
		{"sse_stream_chat_request", "/v1/chat/completions", http.Header{"Content-Type": []string{"application/json; charset=utf-8"}, "Accept": []string{"text/event-stream"}, "Cache-Control": []string{"no-store, max-age=0"}}, `{"model":"gpt-4o-mini","stream":true,"messages":[{"role":"user","content":"Stream a haiku about compilers."}]}`},
		{"openai_json_schema_response_format", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","response_format":{"type":"json_schema","json_schema":{"name":"summary","schema":{"type":"object","properties":{"result":{"type":"string"},"file_id":{"type":"string"}},"required":["result"]}}},"messages":[{"role":"user","content":"Summarize release notes"}]}`},
		{"anthropic_messages_with_tools_and_beta", "/v1/messages", http.Header{"Content-Type": []string{"application/json"}, "Anthropic-Beta": []string{"prompt-caching-2024-07-31"}, "Anthropic-Version": []string{"2023-06-01"}}, `{"model":"claude-3-7-sonnet-20250219","max_tokens":256,"system":"You are a careful software engineer.","tools":[{"name":"read_doc","input_schema":{"type":"object","properties":{"path":{"type":"string"}}}}],"messages":[{"role":"user","content":"Inspect docs/README.md"}]}`},
		{"anthropic_count_tokens_endpoint", "/v1/messages/count_tokens", http.Header{"Content-Type": []string{"application/json"}, "Anthropic-Version": []string{"2023-06-01"}}, `{"model":"claude-3-7-sonnet-20250219","messages":[{"role":"user","content":"Count tokens for this short sentence."}]}`},
		{"responses_with_instructions_and_reasoning", "/v1/responses", http.Header{"Content-Type": []string{"application/json"}, "OpenAI-Organization": []string{"org-AbCdEf1234567890GhIjKl"}}, `{"model":"gpt-5","instructions":"Be concise.","reasoning":{"effort":"medium"},"input":"Compare B-trees and LSM-trees."}`},
		{"sdk_stainless_and_w3c_traceparent_headers", "/v1/chat/completions", http.Header{"Content-Type": []string{"application/json"}, "X-Stainless-Lang": []string{"js"}, "X-Stainless-Runtime": []string{"node"}, "Traceparent": []string{"00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"}, "Idempotency-Key": []string{"550e8400-e29b-41d4-a716-446655440000"}, "Accept-Language": []string{"zh-CN,zh;q=0.9,en;q=0.8"}, "If-None-Match": []string{`"etag-v1"`}}, `{"model":"gpt-5","messages":[{"role":"user","content":"Check SDK headers"}]}`},
		{"code_snippet_camelcase_upper_snake_and_public_ip", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","messages":[{"role":"user","content":"func handleHTTPRequest() { const DEFAULT_MAX_RETRIES_FOR_UPSTREAM_HEALTH_PROBE_CONFIG_LIMIT_EXCEEDED_THRESHOLD_V2 = 3; dns := \"8.8.8.8\" }"}]}`},
		{"github_commit_url_with_40_char_sha", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","messages":[{"role":"user","content":"Review https://github.com/oldwinter/linger/commit/7431a50790b89d9ce706a11912d6eb578627ed2f please."}]}`},
		{"problem_plus_json_utf8_content_type", "/v1/chat/completions", http.Header{"Content-Type": []string{"application/problem+json; charset=utf-8"}}, `{"model":"gpt-5","messages":[{"role":"user","content":"Verify +json subtype"}]}`},
		{"nested_relative_paths_and_dated_slugs", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","messages":[{"role":"user","content":"Compare ./apps/computer/local-daemon/internal/privacy/airlock_proxy.go with https://example.com/2026-12-29/release-notes-v1.2.3.html"}]}`},
		{"anthropic_cache_control_ephemeral_5m", "/v1/messages", jsonHdr, `{"model":"claude-3-7-sonnet-20250219","max_tokens":64,"messages":[{"role":"user","content":[{"type":"text","text":"Cached prompt block","cache_control":{"type":"ephemeral","ttl":"5m"}}]}]}`},
		{"openai_metadata_source_and_tool_schema", "/v1/chat/completions", jsonHdr, `{"model":"gpt-5","metadata":{"source":"web","env":"dev"},"messages":[{"role":"user","content":"Describe HTTP/2 multiplexing."}]}`},
	}

	for _, mode := range []PolicyMode{PolicyModeStrict, PolicyModeStandard, PolicyModePermissive} {
		for _, tc := range postCases {
			t.Run(string(mode)+"/"+tc.name, func(t *testing.T) {
				t.Parallel()
				assertRawRequestStatusBothTransports(t, mode, http.MethodPost, tc.endpoint, tc.headers, []byte(tc.rawBody), http.StatusOK, 1)
			})
		}
		for _, getTarget := range []string{
			"/v1/models",
			"/v1/models/claude-3-7-sonnet-20250219",
			"/v1/models/gpt-4o-2024-11-20",
			"/v1/models/gemini-2.5-pro-preview-05-06",
			"/v1/models?beta=true",
		} {
			t.Run(string(mode)+"/GET_"+getTarget, func(t *testing.T) {
				t.Parallel()
				assertRawRequestStatusBothTransports(t, mode, http.MethodGet, getTarget, http.Header{
					"User-Agent":      []string{"OpenAI/JS 4.80.1"},
					"Accept":          []string{"application/json"},
					"Accept-Language": []string{"en-US,en;q=0.9"},
					"Cache-Control":   []string{"no-cache"},
				}, nil, http.StatusOK, 1)
			})
		}
	}
}

func TestAirlockIssue3187AdversarialReDoSAnd600DeepJSONBounds(t *testing.T) {
	t.Parallel()

	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})

	runTimed := func(t *testing.T, name string, rawBody []byte, extraHdr http.Header, wantNon5xx bool) int {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", bytes.NewReader(rawBody))
		req.Header.Set("Content-Type", "application/json")
		for k, vals := range extraHdr {
			req.Header[k] = append([]string(nil), vals...)
		}
		rec := httptest.NewRecorder()
		start := time.Now()
		handler.ServeHTTP(rec, req)
		elapsed := time.Since(start)
		if elapsed >= time.Second {
			t.Fatalf("%s took %v, want < 1s", name, elapsed)
		}
		if wantNon5xx && rec.Code >= 500 {
			t.Fatalf("%s unexpected 5xx: %d body=%s", name, rec.Code, rec.Body.String())
		}
		return rec.Code
	}

	makeChatBody := func(content string) []byte {
		b, _ := json.Marshal(chatMessagesBody(map[string]any{"role": "user", "content": content}))
		return b
	}

	// 100 KiB adversarial payloads across all B1-B10 parsers.
	cases := []struct {
		name string
		body []byte
	}{
		{"100kib_english_prose", makeChatBody(strings.Repeat("documentation ", 7500))},
		{"100kib_genuine_b64_flood", makeChatBody(strings.Repeat("SGVsbG8gd29ybGQx ", 6000))},
		{"100kib_slashes_and_schemes", makeChatBody(strings.Repeat("https://a/b/c/d/e/f/g/h ", 4200))},
		{"100kib_compact_sk_segments", makeChatBody(strings.Repeat("sk-a-", 20000))},
		{"100kib_zwsp_interleaved", makeChatBody(strings.Repeat("a\u200bb\u200cc\u200d", 10000))},
		{"100kib_whitespace_split_data_uri", makeChatBody("data:text/plain;base64," + strings.Repeat("AAAA ", 20000))},
		{"100kib_colon_data_uris", makeChatBody(strings.Repeat("x:data:text/plain,a ", 5000))},
		{"100kib_percent_sequences", makeChatBody(strings.Repeat("%25", 34000))},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			runTimed(t, tc.name, tc.body, nil, true)
		})
	}

	// 600-deep nested JSON must fail closed with 400 in < 1s (0 panic, 0 OOM).
	deepJSON := []byte(strings.Repeat(`{"a":`, 600) + `"x"` + strings.Repeat(`}`, 600))
	if code := runTimed(t, "600_deep_json", deepJSON, nil, true); code != http.StatusBadRequest {
		t.Fatalf("600-deep JSON status=%d, want 400", code)
	}
}
