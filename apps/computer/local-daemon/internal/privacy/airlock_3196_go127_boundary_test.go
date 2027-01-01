package privacy

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestAirlockIssue3196DetachServerProxyRequestBodyInvariants(t *testing.T) {
	t.Parallel()

	if DetachServerProxyRequestBody(nil) != nil {
		t.Fatal("nil request must return nil")
	}

	emptyReq := httptest.NewRequest(http.MethodGet, "/v1/models", nil)
	if DetachServerProxyRequestBody(emptyReq) != emptyReq {
		t.Fatal("nil/NoBody zero-length request should be returned unchanged")
	}

	cl0Body := &r3ReadDoneTracker{ReadCloser: io.NopCloser(strings.NewReader(""))}
	cl0Req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", cl0Body)
	cl0Req.ContentLength = 0
	if DetachServerProxyRequestBody(cl0Req) != cl0Req {
		t.Fatal("CL==0 unframed request should be returned unchanged")
	}

	origBody := &r3ReadDoneTracker{ReadCloser: io.NopCloser(strings.NewReader("payload"))}
	origReq := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", origBody)
	origReq.ContentLength = -1
	origReq.TransferEncoding = []string{"chunked"}

	detached := DetachServerProxyRequestBody(origReq)
	if detached == origReq {
		t.Fatal("chunked request must return shallow clone with detached body")
	}
	if origReq.Body != origBody {
		t.Fatal("caller request Body must not be mutated")
	}
	if DetachServerProxyRequestBody(detached) != detached {
		t.Fatal("DetachServerProxyRequestBody must be idempotent")
	}

	var buf [4]byte
	n, err := detached.Body.Read(buf[:])
	if err != nil || string(buf[:n]) != "payl" {
		t.Fatalf("read before close: n=%d data=%q err=%v", n, string(buf[:n]), err)
	}
	if err := detached.Body.Close(); err != nil {
		t.Fatalf("detached Close: %v", err)
	}
	if err := detached.Body.Close(); err != nil {
		t.Fatalf("second detached Close: %v", err)
	}
	if origBody.closed.Load() != 0 {
		t.Fatalf("underlying server body Close called %d times, want 0", origBody.closed.Load())
	}
	if _, err := detached.Body.Read(buf[:]); !errors.Is(err, http.ErrBodyReadAfterClose) {
		t.Fatalf("read after close err=%v, want http.ErrBodyReadAfterClose", err)
	}
}

func TestAirlockIssue3196ReverseProxyStalledPipeFailClosedNoGoroutineLeak(t *testing.T) {
	// Not t.Parallel so runtime.NumGoroutine delta stays tight and deterministic.
	targetURL, err := url.Parse("http://upstream.example.invalid")
	if err != nil {
		t.Fatalf("parse target: %v", err)
	}

	newRP := func(upstreamCalls *atomic.Int32) *httputil.ReverseProxy {
		rt := NewAirlockRoundTripper(roundTripFunc(func(r *http.Request) (*http.Response, error) {
			upstreamCalls.Add(1)
			if r.Body != nil {
				_ = r.Body.Close()
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
			}, nil
		}), AirlockConfig{
			Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:    NewVault(VaultConfig{}),
		})
		return &httputil.ReverseProxy{
			Transport: rt,
			Rewrite:   func(pr *httputil.ProxyRequest) { pr.SetURL(targetURL) },
		}
	}

	runtime.GC()
	baselineGoroutines := runtime.NumGoroutine()

	for _, reqSource := range []string{"httptest_server_req", "http_new_request_unknown_len"} {
		for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
			t.Run(reqSource+"/"+method, func(t *testing.T) {
				var upstreamCalls atomic.Int32
				rp := newRP(&upstreamCalls)

				pr, pw := io.Pipe()
				defer func() { _ = pw.Close() }()
				tracker := &r3ReadDoneTracker{ReadCloser: pr}

				ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
				defer cancel()

				var req *http.Request
				if reqSource == "httptest_server_req" {
					req = httptest.NewRequest(method, "http://proxy.local/v1/models", tracker).WithContext(ctx)
				} else {
					var reqErr error
					req, reqErr = http.NewRequestWithContext(ctx, method, "http://proxy.local/v1/models", tracker)
					if reqErr != nil {
						t.Fatalf("NewRequestWithContext: %v", reqErr)
					}
					req.ContentLength = -1
				}

				rec := httptest.NewRecorder()
				start := time.Now()
				rp.ServeHTTP(rec, req)
				elapsed := time.Since(start)

				if rec.Code != http.StatusForbidden {
					t.Fatalf("%s/%s: status=%d body=%q, want 403 (must never degrade to 502)",
						reqSource, method, rec.Code, rec.Body.String())
				}
				if elapsed >= 100*time.Millisecond {
					t.Fatalf("%s/%s: elapsed=%v, want < 100ms", reqSource, method, elapsed)
				}
				if tracker.readsStarted.Load() != 0 || tracker.inRead.Load() != 0 || upstreamCalls.Load() != 0 {
					t.Fatalf("%s/%s: reads=%d active=%d upstream=%d, want 0/0/0",
						reqSource, method, tracker.readsStarted.Load(), tracker.inRead.Load(), upstreamCalls.Load())
				}

				// Benign empty request with ContentLength==0 succeeds 200 OK.
				var okCalls atomic.Int32
				okRec := httptest.NewRecorder()
				newRP(&okCalls).ServeHTTP(okRec, httptest.NewRequest(method, "http://proxy.local/v1/models", nil))
				if okRec.Code != http.StatusOK || okCalls.Load() != 1 {
					t.Fatalf("%s/%s benign empty: status=%d upstream=%d, want 200/1",
						reqSource, method, okRec.Code, okCalls.Load())
				}
			})
		}
	}

	// Verify direct RoundTripper with httptest.NewRequest zero-length reader still passes 200 OK.
	var directCalls atomic.Int32
	directRT := NewAirlockRoundTripper(roundTripFunc(func(r *http.Request) (*http.Response, error) {
		directCalls.Add(1)
		if r.Body != http.NoBody {
			return nil, fmt.Errorf("expected http.NoBody, got %T", r.Body)
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
		}, nil
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
		Vault:    NewVault(VaultConfig{}),
	})
	zeroReq := httptest.NewRequest(http.MethodGet, "https://api.example.com/v1/models", bytes.NewReader(nil))
	zeroResp, err := directRT.RoundTrip(zeroReq)
	if err != nil {
		t.Fatalf("direct zero-length GET RoundTrip: %v", err)
	}
	_, _ = io.ReadAll(zeroResp.Body)
	_ = zeroResp.Body.Close()
	if zeroResp.StatusCode != http.StatusOK || directCalls.Load() != 1 {
		t.Fatalf("direct zero-length GET: status=%d calls=%d, want 200/1", zeroResp.StatusCode, directCalls.Load())
	}

	// Confirm no leaked peek goroutines remain.
	deadline := time.Now().Add(200 * time.Millisecond)
	for time.Now().Before(deadline) {
		runtime.GC()
		if runtime.NumGoroutine() <= baselineGoroutines+2 {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("goroutine count grew from %d to %d (possible leaked peek goroutine)",
		baselineGoroutines, runtime.NumGoroutine())
}

func TestAirlockIssue3196AirlockHandlerStalledOversizedChunkedPost413Immediate(t *testing.T) {
	t.Parallel()

	var upstreamCalls atomic.Int32
	airlock := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		upstreamCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}), AirlockConfig{
		Detector:        NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:          NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
		Vault:           NewVault(VaultConfig{}),
		MaxPayloadBytes: 64,
	})

	srv := httptest.NewUnstartedServer(airlock)
	srv.Config.ReadTimeout = 5 * time.Second
	srv.Start()
	defer srv.Close()

	conn, err := net.DialTimeout("tcp", srv.Listener.Addr().String(), time.Second)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() { _ = conn.Close() }()

	// Send one chunk of 70 bytes (> MaxPayloadBytes=64) and intentionally stall
	// without sending the final 0-length chunk terminator.
	chunk := strings.Repeat("a", 70)
	wire := fmt.Sprintf(
		"POST /v1/chat/completions HTTP/1.1\r\nHost: %s\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n%x\r\n%s\r\n",
		srv.Listener.Addr().String(), len(chunk), chunk,
	)
	start := time.Now()
	if _, err := io.WriteString(conn, wire); err != nil {
		t.Fatalf("write wire request: %v", err)
	}

	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodPost})
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("ReadResponse after %v: %v", elapsed, err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusRequestEntityTooLarge || !resp.Close || elapsed >= 200*time.Millisecond {
		t.Fatalf("stalled oversized chunked POST: status=%d close=%v elapsed=%v body=%q, want 413/true/<200ms",
			resp.StatusCode, resp.Close, elapsed, string(body))
	}
	if !strings.Contains(string(body), "PRIVACY_AIRLOCK_PAYLOAD_TOO_LARGE") || upstreamCalls.Load() != 0 {
		t.Fatalf("stalled oversized chunked POST: body=%q upstream=%d", string(body), upstreamCalls.Load())
	}
}
