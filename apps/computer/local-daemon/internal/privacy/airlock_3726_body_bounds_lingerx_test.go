package privacy

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"log"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/iotest"
	"time"
)

type lockedBuffer3726 struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer3726) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer3726) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type truncatedErrReader3726 struct {
	data []byte
	pos  int
	err  error
}

func (r *truncatedErrReader3726) Read(p []byte) (int, error) {
	if r.pos < len(r.data) {
		n := copy(p, r.data[r.pos:])
		r.pos += n
		return n, nil
	}
	return 0, r.err
}

type zeroThenDataReader3726 struct {
	zeroLeft int
	inner    io.Reader
}

func (r *zeroThenDataReader3726) Read(p []byte) (int, error) {
	if r.zeroLeft > 0 {
		r.zeroLeft--
		return 0, nil
	}
	return r.inner.Read(p)
}

func sendRawTruncatedPOST3726(t *testing.T, addr string, contentLengthHeader string, body string) *http.Response {
	t.Helper()
	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial %s: %v", addr, err)
	}
	defer func() { _ = conn.Close() }()

	wire := fmt.Sprintf(
		"POST /v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nContent-Length: %s\r\n\r\n%s",
		addr, contentLengthHeader, body,
	)
	if _, err := io.WriteString(conn, wire); err != nil {
		t.Fatalf("write wire request: %v", err)
	}
	if tcpConn, ok := conn.(*net.TCPConn); ok {
		if err := tcpConn.CloseWrite(); err != nil {
			t.Fatalf("CloseWrite: %v", err)
		}
	}
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodPost})
	if err != nil {
		t.Fatalf("ReadResponse: %v", err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	return resp
}

func TestAirlockIssue3726ReadBoundedRequestBodyBoundaries(t *testing.T) {
	t.Parallel()

	// Explicit regression check: math.MaxInt64 Content-Length must never overflow or panic.
	got, err := readBoundedRequestBody3668(strings.NewReader("abc"), math.MaxInt64, 2*1024*1024)
	if err != nil {
		t.Fatalf("direct MaxInt64 call: unexpected err=%v", err)
	}
	if string(got) != "abc" {
		t.Fatalf("direct MaxInt64 call: got=%q, want %q", string(got), "abc")
	}

	// Exhaustive matrix over boundary contentLength and maxPayloadBytes values.
	sample := bytes.Repeat([]byte("airlock-3726-"), 200) // 2600 bytes
	maxVals := []int64{
		math.MinInt64,
		-1,
		0,
		1,
		16,
		1024,
		int64(len(sample)),
		int64(len(sample)) + 1,
		2 * 1024 * 1024,
		math.MaxInt64 - 1,
		math.MaxInt64,
	}
	for _, maxBytes := range maxVals {
		clVals := []int64{
			math.MinInt64,
			-1,
			0,
			1,
			1024,
			maxBytes,
			math.MaxInt64 - 1,
			math.MaxInt64,
		}
		if maxBytes < math.MaxInt64 {
			clVals = append(clVals, maxBytes+1)
		}
		for _, cl := range clVals {
			limit := boundedPayloadReadLimit3668(maxBytes)
			want, wantErr := io.ReadAll(io.LimitReader(bytes.NewReader(sample), limit))
			out, outErr := readBoundedRequestBody3668(bytes.NewReader(sample), cl, maxBytes)
			if (outErr != nil) != (wantErr != nil) {
				t.Fatalf("cl=%d max=%d: err=%v wantErr=%v", cl, maxBytes, outErr, wantErr)
			}
			if !bytes.Equal(out, want) {
				t.Fatalf("cl=%d max=%d: len=%d want=%d", cl, maxBytes, len(out), len(want))
			}
		}
	}

	// Exact over-limit detection across small, buffer-boundary, and multi-step limits.
	for _, maxBytes := range []int64{0, 1, 16, 512, initialBoundedReadCap3668, initialBoundedReadCap3668 * 2} {
		exact := bytes.Repeat([]byte{'a'}, int(maxBytes))
		overOne := bytes.Repeat([]byte{'b'}, int(maxBytes)+1)
		overMany := bytes.Repeat([]byte{'c'}, int(maxBytes)+128)

		for _, cl := range []int64{-1, 0, maxBytes, maxBytes + 1, math.MaxInt64} {
			gotExact, err := readBoundedRequestBody3668(bytes.NewReader(exact), cl, maxBytes)
			if err != nil {
				t.Fatalf("exact max=%d cl=%d: unexpected err=%v", maxBytes, cl, err)
			}
			if int64(len(gotExact)) != maxBytes || !bytes.Equal(gotExact, exact) {
				t.Fatalf("exact max=%d cl=%d: len=%d want=%d", maxBytes, cl, len(gotExact), maxBytes)
			}

			gotOverOne, err := readBoundedRequestBody3668(bytes.NewReader(overOne), cl, maxBytes)
			if err != nil {
				t.Fatalf("overOne max=%d cl=%d: unexpected err=%v", maxBytes, cl, err)
			}
			if int64(len(gotOverOne)) != maxBytes+1 || !bytes.Equal(gotOverOne, overOne) {
				t.Fatalf("overOne max=%d cl=%d: len=%d want=%d", maxBytes, cl, len(gotOverOne), maxBytes+1)
			}

			gotOverMany, err := readBoundedRequestBody3668(bytes.NewReader(overMany), cl, maxBytes)
			if err != nil {
				t.Fatalf("overMany max=%d cl=%d: unexpected err=%v", maxBytes, cl, err)
			}
			if int64(len(gotOverMany)) != maxBytes+1 || !bytes.Equal(gotOverMany, overMany[:maxBytes+1]) {
				t.Fatalf("overMany max=%d cl=%d: len=%d want=%d", maxBytes, cl, len(gotOverMany), maxBytes+1)
			}
		}
	}

	// Error propagation mid-buffer and at exact initialBoundedReadCap3668 probe boundary.
	for _, prefixLen := range []int{0, 16, initialBoundedReadCap3668, initialBoundedReadCap3668 + 1} {
		prefix := bytes.Repeat([]byte{'x'}, prefixLen)
		r := &truncatedErrReader3726{data: prefix, err: io.ErrUnexpectedEOF}
		out, err := readBoundedRequestBody3668(r, math.MaxInt64, 2*1024*1024)
		if !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Fatalf("prefixLen=%d: err=%v, want io.ErrUnexpectedEOF", prefixLen, err)
		}
		if !bytes.Equal(out, prefix) {
			t.Fatalf("prefixLen=%d: len=%d want=%d", prefixLen, len(out), len(prefix))
		}
	}

	// One-byte-at-a-time and zero-read-before-data streams preserve byte-for-byte parity.
	multiStep := bytes.Repeat([]byte("chunk-parity-3726-"), 1200)
	gotOneByte, err := readBoundedRequestBody3668(iotest.OneByteReader(bytes.NewReader(multiStep)), int64(len(multiStep)), 2*1024*1024)
	if err != nil || !bytes.Equal(gotOneByte, multiStep) {
		t.Fatalf("OneByteReader: err=%v len=%d want=%d", err, len(gotOneByte), len(multiStep))
	}
	gotZeroLead, err := readBoundedRequestBody3668(
		&zeroThenDataReader3726{zeroLeft: 3, inner: bytes.NewReader(multiStep)},
		math.MaxInt64,
		2*1024*1024,
	)
	if err != nil || !bytes.Equal(gotZeroLead, multiStep) {
		t.Fatalf("zeroThenDataReader: err=%v len=%d want=%d", err, len(gotZeroLead), len(multiStep))
	}

	// Sibling MaxPayloadBytes == math.MaxInt64 guard in newAirlockCore / AirlockRoundTripper JSON response path.
	rt := NewAirlockRoundTripper(roundTripFunc(func(_ *http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"choices":[{"message":{"content":"ok"}}]}`)),
		}, nil
	}), AirlockConfig{
		Detector:        NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:          NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
		Vault:           NewVault(VaultConfig{}),
		Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
		MaxPayloadBytes: math.MaxInt64,
	})
	req := httptest.NewRequest(http.MethodPost, "https://api.example.com/v1/chat/completions", strings.NewReader(`{"messages":[{"role":"user","content":"hello"}]}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := rt.RoundTrip(req)
	if err != nil {
		t.Fatalf("MaxInt64 MaxPayloadBytes RoundTrip: unexpected err=%v", err)
	}
	respBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(respBody), `"content":"ok"`) {
		t.Fatalf("MaxInt64 MaxPayloadBytes RoundTrip: status=%d body=%q", resp.StatusCode, string(respBody))
	}
}

func TestAirlockIssue3726MaxInt64ContentLengthLiveTCP(t *testing.T) {
	t.Parallel()

	t.Run("AirlockHandler_returns_400_with_zero_panics", func(t *testing.T) {
		t.Parallel()

		var upstreamCalls atomic.Int32
		handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}), AirlockConfig{
			Detector:        NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:          NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:           NewVault(VaultConfig{}),
			Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
			MaxPayloadBytes: 2 * 1024 * 1024,
		})

		var srvLog lockedBuffer3726
		srv := httptest.NewUnstartedServer(handler)
		srv.Config.ErrorLog = log.New(&srvLog, "", 0)
		srv.Config.ReadTimeout = 5 * time.Second
		srv.Start()
		defer srv.Close()

		resp := sendRawTruncatedPOST3726(t, srv.Listener.Addr().String(), "9223372036854775807", `{"model":"gpt5"}`)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("AirlockHandler MaxInt64 Content-Length: status=%d, want 400", resp.StatusCode)
		}
		if upstreamCalls.Load() != 0 {
			t.Fatalf("AirlockHandler MaxInt64 Content-Length: upstreamCalls=%d, want 0", upstreamCalls.Load())
		}
		if errOut := srvLog.String(); errOut != "" {
			t.Fatalf("AirlockHandler MaxInt64 Content-Length: unexpected server ErrorLog=%q", errOut)
		}

		// Confirm the server continues serving valid requests cleanly.
		okReq, err := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"messages":[{"role":"user","content":"ping"}]}`))
		if err != nil {
			t.Fatalf("new follow-up request: %v", err)
		}
		okReq.Header.Set("Content-Type", "application/json")
		okResp, err := srv.Client().Do(okReq)
		if err != nil {
			t.Fatalf("follow-up request: %v", err)
		}
		_, _ = io.Copy(io.Discard, okResp.Body)
		_ = okResp.Body.Close()
		if okResp.StatusCode != http.StatusOK || upstreamCalls.Load() != 1 {
			t.Fatalf("follow-up request: status=%d upstreamCalls=%d, want 200/1", okResp.StatusCode, upstreamCalls.Load())
		}
	})

	t.Run("AirlockRoundTripper_ReverseProxy_returns_502_with_zero_panics", func(t *testing.T) {
		t.Parallel()

		var upstreamCalls atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}))
		defer upstream.Close()

		targetURL, err := url.Parse(upstream.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}

		var proxyLog lockedBuffer3726
		airlockRT := NewAirlockRoundTripper(http.DefaultTransport, AirlockConfig{
			Detector:        NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:          NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:           NewVault(VaultConfig{}),
			Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
			MaxPayloadBytes: 2 * 1024 * 1024,
		})
		proxy := &httputil.ReverseProxy{
			Rewrite: func(pr *httputil.ProxyRequest) {
				pr.SetURL(targetURL)
			},
			Transport: airlockRT,
			ErrorLog:  log.New(&proxyLog, "", 0),
		}

		var srvLog lockedBuffer3726
		srv := httptest.NewUnstartedServer(proxy)
		srv.Config.ErrorLog = log.New(&srvLog, "", 0)
		srv.Config.ReadTimeout = 5 * time.Second
		srv.Start()
		defer srv.Close()

		resp := sendRawTruncatedPOST3726(t, srv.Listener.Addr().String(), "9223372036854775807", `{"model":"gpt5"}`)
		if resp.StatusCode != http.StatusBadGateway {
			t.Fatalf("ReverseProxy+AirlockRoundTripper MaxInt64 Content-Length: status=%d, want 502", resp.StatusCode)
		}
		if upstreamCalls.Load() != 0 {
			t.Fatalf("ReverseProxy+AirlockRoundTripper MaxInt64 Content-Length: upstreamCalls=%d, want 0", upstreamCalls.Load())
		}
		if errOut := srvLog.String(); errOut != "" {
			t.Fatalf("ReverseProxy+AirlockRoundTripper MaxInt64 Content-Length: unexpected server ErrorLog=%q", errOut)
		}
		if pOut := proxyLog.String(); strings.Contains(strings.ToLower(pOut), "panic") {
			t.Fatalf("ReverseProxy+AirlockRoundTripper MaxInt64 Content-Length: panic in proxy log=%q", pOut)
		}

		// Confirm valid traffic still succeeds through the proxy after the malformed request.
		okReq, err := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", strings.NewReader(`{"messages":[{"role":"user","content":"ping"}]}`))
		if err != nil {
			t.Fatalf("new follow-up request: %v", err)
		}
		okReq.Header.Set("Content-Type", "application/json")
		okResp, err := srv.Client().Do(okReq)
		if err != nil {
			t.Fatalf("follow-up request: %v", err)
		}
		_, _ = io.Copy(io.Discard, okResp.Body)
		_ = okResp.Body.Close()
		if okResp.StatusCode != http.StatusOK || upstreamCalls.Load() != 1 {
			t.Fatalf("follow-up request: status=%d upstreamCalls=%d, want 200/1", okResp.StatusCode, upstreamCalls.Load())
		}
	})
}

// Non-parallel so runtime.MemStats.TotalAlloc reflects only this test's requests.
func TestAirlockIssue3726ForgedContentLengthHeapAmplificationLiveTCP(t *testing.T) {
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}), AirlockConfig{
		Detector:        NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:          NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
		Vault:           NewVault(VaultConfig{}),
		Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
		MaxPayloadBytes: 2 * 1024 * 1024,
	})

	var srvLog lockedBuffer3726
	srv := httptest.NewUnstartedServer(handler)
	srv.Config.ErrorLog = log.New(&srvLog, "", 0)
	srv.Config.ReadTimeout = 5 * time.Second
	srv.Start()
	defer srv.Close()

	const (
		warmupReqs     = 3
		measuredReqs   = 50
		maxLiveTCPBReq = 48 * 1024 // <= 48 KiB/req (well below 64 KiB/req vs 2,109 KiB/req pre-fix)
		maxDirectBReq  = 16 * 1024 // <= 16 KiB/call direct
	)
	addr := srv.Listener.Addr().String()
	truncatedBody := `{"model":"gpt5"}`

	for _, clHeader := range []string{"1073741824", "2097152"} {
		t.Run("live_tcp_CL_"+clHeader, func(t *testing.T) {
			for i := 0; i < warmupReqs; i++ {
				resp := sendRawTruncatedPOST3726(t, addr, clHeader, truncatedBody)
				if resp.StatusCode != http.StatusBadRequest {
					t.Fatalf("warmup %d: status=%d, want 400", i, resp.StatusCode)
				}
			}

			runtime.GC()
			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			for i := 0; i < measuredReqs; i++ {
				resp := sendRawTruncatedPOST3726(t, addr, clHeader, truncatedBody)
				if resp.StatusCode != http.StatusBadRequest {
					t.Fatalf("req %d: status=%d, want 400", i, resp.StatusCode)
				}
			}
			runtime.ReadMemStats(&after)

			bytesPerReq := float64(after.TotalAlloc-before.TotalAlloc) / float64(measuredReqs)
			t.Logf("live TCP CL=%s (%d reqs): %.2f KiB/req (total=%d B)", clHeader, measuredReqs, bytesPerReq/1024.0, after.TotalAlloc-before.TotalAlloc)
			if bytesPerReq > maxLiveTCPBReq {
				t.Fatalf("live TCP CL=%s heap amplification too high: %.2f KiB/req > %.2f KiB/req",
					clHeader, bytesPerReq/1024.0, float64(maxLiveTCPBReq)/1024.0)
			}
			if errOut := srvLog.String(); errOut != "" {
				t.Fatalf("live TCP CL=%s: unexpected server ErrorLog=%q", clHeader, errOut)
			}
		})
	}

	t.Run("direct_readBoundedRequestBody3668_forged_CL", func(t *testing.T) {
		shortData := []byte(truncatedBody)
		for _, cl := range []int64{1073741824, 2097152, math.MaxInt64} {
			// Warm up once before measuring.
			_, _ = readBoundedRequestBody3668(&truncatedErrReader3726{data: shortData, err: io.ErrUnexpectedEOF}, cl, 2*1024*1024)

			var r truncatedErrReader3726
			r.data = shortData
			r.err = io.ErrUnexpectedEOF

			const runs = 100
			runtime.GC()
			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			for i := 0; i < runs; i++ {
				r.pos = 0
				out, err := readBoundedRequestBody3668(&r, cl, 2*1024*1024)
				if !errors.Is(err, io.ErrUnexpectedEOF) || len(out) != len(shortData) {
					t.Fatalf("direct cl=%d: len=%d err=%v", cl, len(out), err)
				}
			}
			runtime.ReadMemStats(&after)

			bytesPerCall := float64(after.TotalAlloc-before.TotalAlloc) / float64(runs)
			allocsPerRun := testing.AllocsPerRun(50, func() {
				r.pos = 0
				_, _ = readBoundedRequestBody3668(&r, cl, 2*1024*1024)
			})
			t.Logf("direct CL=%d: %.2f KiB/call, %.1f allocs/call", cl, bytesPerCall/1024.0, allocsPerRun)
			if bytesPerCall > maxDirectBReq {
				t.Fatalf("direct CL=%d heap allocation too high: %.2f KiB/call > %.2f KiB/call",
					cl, bytesPerCall/1024.0, float64(maxDirectBReq)/1024.0)
			}
			if allocsPerRun > 2 {
				t.Fatalf("direct CL=%d alloc count too high: %.1f > 2", cl, allocsPerRun)
			}
		}

		// Verify progressive growth stays O(N) (never jumping to 2 MiB) for a 20 KiB truncated body.
		midData := bytes.Repeat([]byte{'m'}, 20*1024)
		const runs = 50
		runtime.GC()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		for i := 0; i < runs; i++ {
			out, err := readBoundedRequestBody3668(&truncatedErrReader3726{data: midData, err: io.ErrUnexpectedEOF}, 1073741824, 2*1024*1024)
			if !errors.Is(err, io.ErrUnexpectedEOF) || len(out) != len(midData) {
				t.Fatalf("direct 20KiB forged CL: len=%d err=%v", len(out), err)
			}
		}
		runtime.ReadMemStats(&after)
		midBytesPerCall := float64(after.TotalAlloc-before.TotalAlloc) / float64(runs)
		t.Logf("direct 20KiB body with forged 1GiB CL: %.2f KiB/call", midBytesPerCall/1024.0)
		if midBytesPerCall > 128*1024 {
			t.Fatalf("direct 20KiB body with forged 1GiB CL allocated %.2f KiB/call, want <= 128 KiB/call", midBytesPerCall/1024.0)
		}
	})
}

func TestAirlockIssue3726LegitimateLargeBodyParity(t *testing.T) {
	t.Parallel()

	const maxPayload = 2 * 1024 * 1024
	for _, size := range []int{512 * 1024, maxPayload} {
		payload := bytes.Repeat([]byte("0123456789abcdef"), size/16)
		for _, tc := range []struct {
			name string
			cl   int64
		}{
			{"exact_cl", int64(size)},
			{"unknown_cl", -1},
			{"underreported_cl", 1024},
			{"overreported_cl", maxPayload + 4096},
		} {
			got, err := readBoundedRequestBody3668(bytes.NewReader(payload), tc.cl, maxPayload)
			if err != nil {
				t.Fatalf("size=%d %s: unexpected err=%v", size, tc.name, err)
			}
			if !bytes.Equal(got, payload) {
				t.Fatalf("size=%d %s: content mismatch (len=%d want=%d)", size, tc.name, len(got), len(payload))
			}
		}
	}

	// 2 MiB + 1 byte must be capped cleanly at maxPayload+1 so caller rejects with 413.
	overLimit := bytes.Repeat([]byte{'z'}, maxPayload+64)
	gotOver, err := readBoundedRequestBody3668(bytes.NewReader(overLimit), int64(len(overLimit)), maxPayload)
	if err != nil {
		t.Fatalf("overLimit: unexpected err=%v", err)
	}
	if len(gotOver) != maxPayload+1 || !bytes.Equal(gotOver, overLimit[:maxPayload+1]) {
		t.Fatalf("overLimit: len=%d, want %d", len(gotOver), maxPayload+1)
	}

	// Live loopback AirlockHandler parity for legitimate 512 KiB JSON and oversized 2 MiB+1 JSON.
	var receivedBody atomic.Value
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		receivedBody.Store(string(b))
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}), AirlockConfig{
		Detector:        NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:          NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
		Vault:           NewVault(VaultConfig{}),
		Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
		MaxPayloadBytes: maxPayload,
	})
	srv := httptest.NewServer(handler)
	defer srv.Close()

	largePrompt := strings.Repeat("hello world ", (512*1024)/12)
	validJSON, err := encodeCanonicalJSON(chatMessagesBody(map[string]any{
		"role":    "user",
		"content": largePrompt,
	}))
	if err != nil {
		t.Fatalf("encode validJSON: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", bytes.NewReader(validJSON))
	if err != nil {
		t.Fatalf("new 512KiB req: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("512KiB POST: %v", err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("512KiB POST: status=%d, want 200", resp.StatusCode)
	}
	if got, _ := receivedBody.Load().(string); got != string(validJSON) {
		t.Fatalf("512KiB POST: upstream received %dB, want exact %dB", len(got), len(validJSON))
	}

	oversizedJSON := []byte(`{"messages":[{"role":"user","content":"` + strings.Repeat("a", maxPayload) + `"}]}`)
	overReq, err := http.NewRequest(http.MethodPost, srv.URL+"/v1/chat/completions", bytes.NewReader(oversizedJSON))
	if err != nil {
		t.Fatalf("new oversized req: %v", err)
	}
	overReq.Header.Set("Content-Type", "application/json")
	overResp, err := srv.Client().Do(overReq)
	if err != nil {
		t.Fatalf("oversized POST: %v", err)
	}
	overBody, _ := io.ReadAll(overResp.Body)
	_ = overResp.Body.Close()
	if overResp.StatusCode != http.StatusRequestEntityTooLarge || !strings.Contains(string(overBody), "PRIVACY_AIRLOCK_PAYLOAD_TOO_LARGE") {
		t.Fatalf("oversized POST: status=%d body=%q, want 413 PRIVACY_AIRLOCK_PAYLOAD_TOO_LARGE", overResp.StatusCode, string(overBody))
	}
}
