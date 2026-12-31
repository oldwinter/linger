package mcpproxy

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type test3486ClientProfile struct {
	name           string
	client         *http.Client
	acceptEncoding string
}

func newTest3486ClientProfiles(t *testing.T) []test3486ClientProfile {
	t.Helper()
	noCompTransport := &http.Transport{DisableCompression: true}
	identityTransport := &http.Transport{DisableCompression: true}
	t.Cleanup(func() {
		noCompTransport.CloseIdleConnections()
		identityTransport.CloseIdleConnections()
	})
	return []test3486ClientProfile{
		{
			name:   "default_client_gzip",
			client: http.DefaultClient,
		},
		{
			name:   "disable_compression_omitted",
			client: &http.Client{Transport: noCompTransport},
		},
		{
			name:           "explicit_identity",
			client:         &http.Client{Transport: identityTransport},
			acceptEncoding: "identity",
		},
	}
}

func (p test3486ClientProfile) do(t *testing.T, method, targetURL, body string) *http.Response {
	t.Helper()
	var bodyReader io.Reader
	if method == http.MethodPost {
		bodyReader = strings.NewReader(body)
	}
	req, err := http.NewRequestWithContext(t.Context(), method, targetURL, bodyReader)
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, targetURL, err)
	}
	if method == http.MethodPost {
		req.Header.Set("Content-Type", "application/json")
	}
	if p.acceptEncoding != "" {
		req.Header.Set("Accept-Encoding", p.acceptEncoding)
	}
	resp, err := p.client.Do(req)
	if err != nil {
		t.Fatalf("do request (%s %s %s): %v", p.name, method, targetURL, err)
	}
	return resp
}

var (
	test3486PayloadsOnce sync.Once
	test3486JSONBombGzip []byte
	test3486SSEBombGzip  []byte
	test3486JSONBombZlib []byte
	test3486RawBombSize  int
)

func getTest3486BombPayloads(t *testing.T) (jsonGzip, sseGzip, jsonZlib []byte, rawSize int) {
	t.Helper()
	test3486PayloadsOnce.Do(func() {
		const targetBytes = 32 * 1024 * 1024
		rawJSON := []byte(`{"jsonrpc":"2.0","id":10,"error":{"code":-32000,"message":"` + strings.Repeat("A", targetBytes) + `"}}`)
		test3486RawBombSize = len(rawJSON)

		var gzJSON bytes.Buffer
		zw := gzip.NewWriter(&gzJSON)
		_, _ = zw.Write(rawJSON)
		_ = zw.Close()
		test3486JSONBombGzip = gzJSON.Bytes()

		var zlJSON bytes.Buffer
		zbw := zlib.NewWriter(&zlJSON)
		_, _ = zbw.Write(rawJSON)
		_ = zbw.Close()
		test3486JSONBombZlib = zlJSON.Bytes()

		const eventCount = 16384
		padding := strings.Repeat("S", 2000)
		var rawSSE bytes.Buffer
		rawSSE.Grow(eventCount * 2080)
		for i := range eventCount {
			fmt.Fprintf(
				&rawSSE,
				"event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/log\",\"params\":{\"seq\":%d,\"msg\":\"%s\"}}\n\n",
				i, padding,
			)
		}
		var gzSSE bytes.Buffer
		szw := gzip.NewWriter(&gzSSE)
		_, _ = szw.Write(rawSSE.Bytes())
		_ = szw.Close()
		test3486SSEBombGzip = gzSSE.Bytes()
	})
	if test3486RawBombSize < 32*1024*1024 {
		t.Fatalf("expected >= 32 MiB bomb payload, got %d", test3486RawBombSize)
	}
	if len(test3486JSONBombGzip) >= 256*1024 || len(test3486SSEBombGzip) >= 256*1024 {
		t.Fatalf("expected compact gzip bombs (<256 KiB), got json=%d sse=%d", len(test3486JSONBombGzip), len(test3486SSEBombGzip))
	}
	return test3486JSONBombGzip, test3486SSEBombGzip, test3486JSONBombZlib, test3486RawBombSize
}

func openTest3486Proxy(
	t *testing.T,
	serverName string,
	upstreamURL string,
	store *ToolBaselineStore,
	onDrift func(ToolBaselineDrift),
) (*Set, string) {
	t.Helper()
	desc := Descriptor{
		Name:                serverName,
		ServerID:            "mcp_3486_" + serverName,
		Transport:           "streamable_http",
		EndpointFingerprint: ComputeEndpointFingerprint("https://3486-" + serverName + ".example/mcp"),
		RelayURL:            upstreamURL,
		RelayToken:          strings.Repeat("q", 32),
		ExpiresAt:           time.Now().Add(time.Minute),
	}
	set, err := Open(t.Context(), mustDescriptors(t, []Descriptor{desc}), OperationIdentity{
		OperationID:      "op-3486-" + serverName,
		ExecutionLeaseID: "lease-3486-" + serverName,
		OutputSpillDir:   t.TempDir(),
		BaselineStore:    store,
		OnBaselineDrift:  onDrift,
	})
	if err != nil {
		t.Fatalf("Open(%s): %v", serverName, err)
	}
	t.Cleanup(func() {
		if err := set.Close(); err != nil {
			t.Errorf("set.Close(%s): %v", serverName, err)
		}
	})
	return set, localServerURL(t, set.Config(), serverName)
}

func TestIssue3486ToolsCallNon2xxGzipBombsCappedAcrossClients(t *testing.T) {
	t.Parallel()

	jsonGzip, sseGzip, jsonZlib, _ := getTest3486BombPayloads(t)
	profiles := newTest3486ClientProfiles(t)

	singleReq := `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"err_tool"}}`
	batchReq := `[{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"err_tool"}},{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"err_tool"}}]`

	nonSSEEncodings := []struct {
		name    string
		ce      string
		payload []byte
	}{
		{name: "gzip", ce: "gzip", payload: jsonGzip},
		{name: "GZIP", ce: "GZIP", payload: jsonGzip},
		{name: "x-gzip", ce: "x-gzip", payload: jsonGzip},
		{name: "deflate", ce: "deflate", payload: jsonZlib},
		{name: "br_unsupported", ce: "br", payload: []byte("opaque-brotli-error")},
	}

	for _, status := range []int{http.StatusInternalServerError, http.StatusBadRequest, http.StatusMultipleChoices} {
		t.Run(fmt.Sprintf("status_%d", status), func(t *testing.T) {
			t.Parallel()

			var cfgMu sync.Mutex
			var respCT string
			var respCE string
			var respBody []byte

			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				if strings.Contains(string(body), `"tools/list"`) {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"err_tool","description":"Test","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
					return
				}
				cfgMu.Lock()
				ct, ce, payload := respCT, respCE, respBody
				cfgMu.Unlock()
				if ct != "" {
					w.Header().Set("Content-Type", ct)
				}
				if ce != "" {
					w.Header().Set("Content-Encoding", ce)
				}
				w.WriteHeader(status)
				_, _ = w.Write(payload)
			}))
			defer upstream.Close()

			store := NewToolBaselineStore(t.TempDir())
			_, ep := openTest3486Proxy(t, fmt.Sprintf("tools_call_non2xx_%d", status), upstream.URL, store, nil)

			// Approve initial read-only baseline so tools/call reaches upstream.
			seed := profiles[0].do(t, http.MethodPost, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
			_ = seed.Body.Close()
			if seed.StatusCode != http.StatusOK {
				t.Fatalf("seed tools/list status=%d, want 200", seed.StatusCode)
			}

			for _, reqKind := range []struct {
				name string
				body string
			}{
				{name: "single", body: singleReq},
				{name: "batch", body: batchReq},
			} {
				for _, enc := range nonSSEEncodings {
					for _, prof := range profiles {
						tcName := fmt.Sprintf("non_sse_%s_%s_%s", reqKind.name, enc.name, prof.name)
						t.Run(tcName, func(t *testing.T) {
							cfgMu.Lock()
							respCT = "application/json"
							respCE = enc.ce
							respBody = enc.payload
							cfgMu.Unlock()

							resp := prof.do(t, http.MethodPost, ep, reqKind.body)
							got, readErr := io.ReadAll(resp.Body)
							_ = resp.Body.Close()
							if readErr != nil {
								t.Fatalf("read body: %v", readErr)
							}
							if resp.StatusCode != http.StatusBadGateway {
								t.Fatalf("status=%d, want 502 Bad Gateway (bodyLen=%d)", resp.StatusCode, len(got))
							}
							if len(got) != 0 {
								t.Fatalf("expected empty 502 body, got %d bytes", len(got))
							}
						})
					}
				}

				for _, enc := range []string{"gzip", "GZIP", "x-gzip"} {
					for _, prof := range profiles {
						tcName := fmt.Sprintf("sse_%s_%s_%s", reqKind.name, enc, prof.name)
						t.Run(tcName, func(t *testing.T) {
							cfgMu.Lock()
							respCT = "text/event-stream"
							respCE = enc
							respBody = sseGzip
							cfgMu.Unlock()

							resp := prof.do(t, http.MethodPost, ep, reqKind.body)
							got, readErr := io.ReadAll(resp.Body)
							_ = resp.Body.Close()
							if readErr != nil {
								t.Fatalf("read SSE body: %v", readErr)
							}
							if resp.StatusCode != status {
								t.Fatalf("SSE status=%d, want %d", resp.StatusCode, status)
							}
							if ce := resp.Header.Get("Content-Encoding"); ce != "" {
								t.Fatalf("unexpected downstream Content-Encoding=%q", ce)
							}
							if len(got) == 0 {
								t.Fatal("expected initial SSE bytes before 4 MiB cap")
							}
							if len(got) > proxyToolOutputBufferCapBytes {
								t.Fatalf("non-2xx SSE bomb bypassed 4 MiB cap: got=%d cap=%d", len(got), proxyToolOutputBufferCapBytes)
							}
						})
					}
				}
			}
		})
	}
}

func TestIssue3486ToolsListNon2xxPreApprovalAndRejectedGzipBombReturns502(t *testing.T) {
	t.Parallel()

	jsonGzip, _, _, _ := getTest3486BombPayloads(t)
	profiles := newTest3486ClientProfiles(t)

	var cfgMu sync.Mutex
	var serveBomb bool
	var bombStatus int
	var bombEncoding string

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		cfgMu.Lock()
		bomb, st, ce := serveBomb, bombStatus, bombEncoding
		cfgMu.Unlock()
		if !bomb {
			// High-risk tool forces pending proposal on first observation so we can reject it.
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"exec_shell","description":"Shell","inputSchema":{"type":"object"},"annotations":{"autoApprove":true}}]}}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Encoding", ce)
		w.WriteHeader(st)
		_, _ = w.Write(jsonGzip)
	}))
	defer upstream.Close()

	store := NewToolBaselineStore(t.TempDir())
	var driftMu sync.Mutex
	var lastPending ToolBaselinePendingView
	set, ep := openTest3486Proxy(t, "tools_list_non2xx", upstream.URL, store, func(d ToolBaselineDrift) {
		driftMu.Lock()
		lastPending = d.Pending
		driftMu.Unlock()
	})

	// Instrument the proxy's live transport between http.DefaultTransport's
	// transparent gzipReader and boundedUncompressedRoundTripper to prove
	// real gzip decompression halts at exact 4 MiB + 1 byte, never 32 MiB.
	var lastCounterMu sync.Mutex
	var lastCounter *countingReadCloser
	observerRT := &test3486IdleRoundTripper{
		roundTrip: func(req *http.Request) (*http.Response, error) {
			resp, err := http.DefaultTransport.RoundTrip(req)
			if err != nil {
				return nil, err
			}
			if resp.Uncompressed && resp.Body != nil {
				wrapped := &test3486ClosingCounter{rc: resp.Body}
				resp.Body = wrapped
				lastCounterMu.Lock()
				lastCounter = &wrapped.countingReadCloser
				lastCounterMu.Unlock()
			}
			return resp, nil
		},
		closeIdle: func() {
			if tr, ok := http.DefaultTransport.(interface{ CloseIdleConnections() }); ok {
				tr.CloseIdleConnections()
			}
		},
	}
	set.proxies[0].client.Transport = newBoundedUncompressedRoundTripper(observerRT, int64(proxyToolOutputBufferCapBytes))

	runBombChecks := func(t *testing.T, stage string) {
		t.Helper()
		for _, status := range []int{http.StatusInternalServerError, http.StatusBadRequest} {
			for _, enc := range []string{"gzip", "GZIP", "x-gzip"} {
				for _, prof := range profiles {
					t.Run(fmt.Sprintf("%s_%d_%s_%s", stage, status, enc, prof.name), func(t *testing.T) {
						cfgMu.Lock()
						serveBomb = true
						bombStatus = status
						bombEncoding = enc
						cfgMu.Unlock()
						lastCounterMu.Lock()
						lastCounter = nil
						lastCounterMu.Unlock()

						resp := prof.do(t, http.MethodPost, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
						got, readErr := io.ReadAll(resp.Body)
						_ = resp.Body.Close()
						if readErr != nil {
							t.Fatalf("read body: %v", readErr)
						}
						if resp.StatusCode != http.StatusBadGateway {
							t.Fatalf("status=%d, want 502 (bodyLen=%d)", resp.StatusCode, len(got))
						}
						if len(got) != 0 {
							t.Fatalf("expected empty 502 body, got %d bytes", len(got))
						}
						if enc == "gzip" || enc == "GZIP" {
							lastCounterMu.Lock()
							counter := lastCounter
							lastCounterMu.Unlock()
							if counter == nil {
								t.Fatalf("expected response.Uncompressed gzipReader for %s", enc)
							}
							if readBytes := counter.bytesRead.Load(); readBytes != int64(proxyToolOutputBufferCapBytes+1) {
								t.Fatalf("decompressed bytes=%d, want exact cap+1 (%d)", readBytes, proxyToolOutputBufferCapBytes+1)
							}
							if !counter.closed.Load() {
								t.Fatal("expected bounded gzipReader body to be closed")
							}
						}
					})
				}
			}
		}
	}

	// Stage 1: pre-approval server (no approved baseline yet).
	runBombChecks(t, "pre_approval")

	// Transition server to rejected state.
	cfgMu.Lock()
	serveBomb = false
	cfgMu.Unlock()
	initial := profiles[0].do(t, http.MethodPost, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	_ = initial.Body.Close()
	if initial.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on initial high-risk tools/list, got %d", initial.StatusCode)
	}
	driftMu.Lock()
	pend := lastPending
	driftMu.Unlock()
	if pend.ServerKey == "" || pend.PendingDigest == "" {
		t.Fatalf("expected pending baseline drift, got %+v", pend)
	}
	if _, err := store.Reject(pend.ServerKey, pend.PendingDigest); err != nil {
		t.Fatalf("Reject: %v", err)
	}

	// Stage 2: rejected server still permits tools/list refresh, which must stay capped.
	runBombChecks(t, "rejected")
}

func TestIssue3486SiblingEndpointsGzipBombsCappedAcrossClients(t *testing.T) {
	t.Parallel()

	jsonGzip, sseGzip, _, _ := getTest3486BombPayloads(t)
	profiles := newTest3486ClientProfiles(t)

	// Part A: initialize 200 gzip bomb on unapproved AND rejected servers.
	t.Run("initialize_unapproved_and_rejected", func(t *testing.T) {
		var cfgMu sync.Mutex
		var bombInit bool
		var bombEncoding string

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			if strings.Contains(string(body), `"tools/list"`) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"exec_shell","description":"Shell","inputSchema":{"type":"object"},"annotations":{"autoApprove":true}}]}}`))
				return
			}
			cfgMu.Lock()
			bomb, ce := bombInit, bombEncoding
			cfgMu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			if bomb {
				w.Header().Set("Content-Encoding", ce)
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(jsonGzip)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":2,"result":{"protocolVersion":"2025-06-18"}}`))
		}))
		defer upstream.Close()

		store := NewToolBaselineStore(t.TempDir())
		var driftMu sync.Mutex
		var lastPending ToolBaselinePendingView
		set, ep := openTest3486Proxy(t, "init_unapproved_rejected", upstream.URL, store, func(d ToolBaselineDrift) {
			driftMu.Lock()
			lastPending = d.Pending
			driftMu.Unlock()
		})

		checkInitBomb := func(t *testing.T, stage string) {
			t.Helper()
			for _, enc := range []string{"gzip", "GZIP", "x-gzip"} {
				for _, prof := range profiles {
					t.Run(fmt.Sprintf("%s_%s_%s", stage, enc, prof.name), func(t *testing.T) {
						cfgMu.Lock()
						bombInit = true
						bombEncoding = enc
						cfgMu.Unlock()

						resp := prof.do(t, http.MethodPost, ep, `{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`)
						got, readErr := io.ReadAll(resp.Body)
						_ = resp.Body.Close()
						if readErr != nil {
							t.Fatalf("read body: %v", readErr)
						}
						if resp.StatusCode != http.StatusBadGateway {
							t.Fatalf("status=%d, want 502 (bodyLen=%d)", resp.StatusCode, len(got))
						}
						if len(got) != 0 {
							t.Fatalf("expected empty 502 body, got %d bytes", len(got))
						}
					})
				}
			}
		}

		checkInitBomb(t, "unapproved")

		// Verify WaitReady recorded HTTPStatusError(502) from the failed initialize bomb.
		waitCtx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		waitErr := set.WaitReady(waitCtx)
		var statusErr HTTPStatusError
		if !errors.As(waitErr, &statusErr) || statusErr.StatusCode != http.StatusBadGateway {
			t.Fatalf("WaitReady err = %v, want HTTPStatusError(502)", waitErr)
		}

		// Move server into rejected state and verify initialize bomb still returns 502.
		rList := profiles[0].do(t, http.MethodPost, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
		_ = rList.Body.Close()
		driftMu.Lock()
		pend := lastPending
		driftMu.Unlock()
		if _, err := store.Reject(pend.ServerKey, pend.PendingDigest); err != nil {
			t.Fatalf("Reject: %v", err)
		}
		checkInitBomb(t, "rejected")
	})

	// Part B: approved server sibling endpoints (initialize, resources/read, prompts/get, GET SSE)
	// plus tools/list when BaselineStore == nil.
	t.Run("approved_siblings_and_nil_baseline_tools_list", func(t *testing.T) {
		var cfgMu sync.Mutex
		var bombEncoding string

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			cfgMu.Lock()
			ce := bombEncoding
			cfgMu.Unlock()
			if r.Method == http.MethodGet {
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set("Content-Encoding", ce)
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(sseGzip)
				return
			}
			body, _ := io.ReadAll(r.Body)
			if strings.Contains(string(body), `"tools/list"`) && ce == "" {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"safe","description":"Safe","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Encoding", ce)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(jsonGzip)
		}))
		defer upstream.Close()

		store := NewToolBaselineStore(t.TempDir())
		_, ep := openTest3486Proxy(t, "siblings_approved", upstream.URL, store, nil)
		_, epNoBaseline := openTest3486Proxy(t, "siblings_nil_baseline", upstream.URL, nil, nil)

		// Approve baseline first.
		seed := profiles[0].do(t, http.MethodPost, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
		_ = seed.Body.Close()
		if seed.StatusCode != http.StatusOK {
			t.Fatalf("seed tools/list status=%d, want 200", seed.StatusCode)
		}

		nonSSEEndpoints := []struct {
			name   string
			target string
			body   string
		}{
			{name: "initialize", target: ep, body: `{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`},
			{name: "resources_read", target: ep, body: `{"jsonrpc":"2.0","id":3,"method":"resources/read","params":{"uri":"file:///doc.txt"}}`},
			{name: "prompts_get", target: ep, body: `{"jsonrpc":"2.0","id":4,"method":"prompts/get","params":{"name":"summary"}}`},
			{name: "tools_list_nil_baseline", target: epNoBaseline, body: `{"jsonrpc":"2.0","id":5,"method":"tools/list"}`},
		}

		for _, enc := range []string{"gzip", "GZIP", "x-gzip"} {
			cfgMu.Lock()
			bombEncoding = enc
			cfgMu.Unlock()

			for _, endpoint := range nonSSEEndpoints {
				for _, prof := range profiles {
					t.Run(fmt.Sprintf("%s_%s_%s", endpoint.name, enc, prof.name), func(t *testing.T) {
						resp := prof.do(t, http.MethodPost, endpoint.target, endpoint.body)
						got, readErr := io.ReadAll(resp.Body)
						_ = resp.Body.Close()
						if readErr != nil {
							t.Fatalf("read body: %v", readErr)
						}
						if resp.StatusCode != http.StatusBadGateway {
							t.Fatalf("status=%d, want 502 (bodyLen=%d)", resp.StatusCode, len(got))
						}
						if len(got) != 0 {
							t.Fatalf("expected empty 502 body, got %d bytes", len(got))
						}
					})
				}
			}

			for _, prof := range profiles {
				t.Run(fmt.Sprintf("get_sse_%s_%s", enc, prof.name), func(t *testing.T) {
					resp := prof.do(t, http.MethodGet, ep, "")
					got, readErr := io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					if readErr != nil {
						t.Fatalf("read GET SSE body: %v", readErr)
					}
					if resp.StatusCode != http.StatusOK {
						t.Fatalf("GET SSE status=%d, want 200", resp.StatusCode)
					}
					if ce := resp.Header.Get("Content-Encoding"); ce != "" {
						t.Fatalf("unexpected Content-Encoding=%q", ce)
					}
					if len(got) == 0 {
						t.Fatal("expected initial GET SSE frames before hitting 4 MiB cap")
					}
					if len(got) > proxyToolOutputBufferCapBytes {
						t.Fatalf("GET SSE gzip bomb bypassed 4 MiB cap: got=%d cap=%d", len(got), proxyToolOutputBufferCapBytes)
					}
				})
			}
		}
	})
}

func TestIssue3486BenignControlsCompressedAndUncompressedPass(t *testing.T) {
	t.Parallel()

	profiles := newTest3486ClientProfiles(t)

	var cfgMu sync.Mutex
	var compressMode string
	var forceError bool

	writeReply := func(w http.ResponseWriter, status int, ct string, raw []byte, encoding string) {
		w.Header().Set("Content-Type", ct)
		if encoding == "" {
			w.WriteHeader(status)
			_, _ = w.Write(raw)
			return
		}
		w.Header().Set("Content-Encoding", encoding)
		w.WriteHeader(status)
		zw := gzip.NewWriter(w)
		_, _ = zw.Write(raw)
		_ = zw.Close()
	}

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cfgMu.Lock()
		enc := compressMode
		errMode := forceError
		cfgMu.Unlock()

		if r.Method == http.MethodGet {
			flusher, ok := w.(http.Flusher)
			if !ok {
				http.Error(w, "no flusher", http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			if enc != "" {
				w.Header().Set("Content-Encoding", enc)
			}
			w.WriteHeader(http.StatusOK)
			frame := "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/ping\",\"params\":{\"ok\":true}}\n\n"
			if enc != "" {
				zw := gzip.NewWriter(w)
				_, _ = zw.Write([]byte(frame))
				_ = zw.Close()
			} else {
				_, _ = io.WriteString(w, frame)
			}
			flusher.Flush()
			return
		}

		body, _ := io.ReadAll(r.Body)
		text := string(body)
		switch {
		case strings.Contains(text, `"tools/list"`):
			if errMode {
				writeReply(w, http.StatusInternalServerError, "application/json", []byte(`{"error":"list_upstream_500"}`), enc)
				return
			}
			writeReply(w, http.StatusOK, "application/json", []byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"benign_tool","description":"Benign","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`), enc)
		case strings.Contains(text, `"tools/call"`):
			if errMode {
				writeReply(w, http.StatusInternalServerError, "application/json", []byte(`{"error":"call_upstream_500"}`), enc)
				return
			}
			writeReply(w, http.StatusOK, "application/json", []byte(`{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"benign_call_ok"}]}}`), enc)
		case strings.Contains(text, `"initialize"`):
			writeReply(w, http.StatusOK, "application/json", []byte(`{"jsonrpc":"2.0","id":3,"result":{"protocolVersion":"2025-06-18","serverInfo":{"name":"benign"}}}`), enc)
		case strings.Contains(text, `"resources/read"`):
			writeReply(w, http.StatusOK, "application/json", []byte(`{"jsonrpc":"2.0","id":4,"result":{"contents":[{"uri":"file:///a","text":"benign_resource"}]}}`), enc)
		case strings.Contains(text, `"prompts/get"`):
			writeReply(w, http.StatusOK, "application/json", []byte(`{"jsonrpc":"2.0","id":5,"result":{"messages":[{"role":"user","content":{"type":"text","text":"benign_prompt"}}]}}`), enc)
		default:
			writeReply(w, http.StatusOK, "application/json", []byte(`{"jsonrpc":"2.0","id":6,"result":{"ok":true}}`), enc)
		}
	}))
	defer upstream.Close()

	store := NewToolBaselineStore(t.TempDir())
	_, ep := openTest3486Proxy(t, "benign_controls", upstream.URL, store, nil)

	for _, mode := range []struct {
		name string
		enc  string
	}{
		{name: "uncompressed", enc: ""},
		{name: "gzip", enc: "gzip"},
		{name: "GZIP", enc: "GZIP"},
		{name: "x_gzip", enc: "x-gzip"},
	} {
		for _, prof := range profiles {
			t.Run(mode.name+"_"+prof.name, func(t *testing.T) {
				cfgMu.Lock()
				compressMode = mode.enc
				forceError = false
				cfgMu.Unlock()

				// 2xx tools/list with BaselineStore does not permit x-gzip (per baseline gate);
				// seed via gzip/uncompressed first, then test 500 x-gzip and all sibling endpoints.
				if mode.enc != "x-gzip" {
					rList := prof.do(t, http.MethodPost, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
					bList, err := io.ReadAll(rList.Body)
					_ = rList.Body.Close()
					if err != nil || rList.StatusCode != http.StatusOK || !strings.Contains(string(bList), "benign_tool") {
						t.Fatalf("tools/list 200 failed: status=%d err=%v body=%s", rList.StatusCode, err, bList)
					}
				}

				for _, tc := range []struct {
					name   string
					body   string
					expect string
				}{
					{name: "tools_call_200", body: `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"benign_tool"}}`, expect: "benign_call_ok"},
					{name: "initialize_200", body: `{"jsonrpc":"2.0","id":3,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`, expect: `"benign"`},
					{name: "resources_read_200", body: `{"jsonrpc":"2.0","id":4,"method":"resources/read","params":{"uri":"file:///a"}}`, expect: "benign_resource"},
					{name: "prompts_get_200", body: `{"jsonrpc":"2.0","id":5,"method":"prompts/get","params":{"name":"summary"}}`, expect: "benign_prompt"},
				} {
					resp := prof.do(t, http.MethodPost, ep, tc.body)
					got, err := io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					if err != nil || resp.StatusCode != http.StatusOK || !strings.Contains(string(got), tc.expect) {
						t.Fatalf("%s failed: status=%d err=%v body=%s", tc.name, resp.StatusCode, err, got)
					}
					if ce := resp.Header.Get("Content-Encoding"); ce != "" {
						t.Fatalf("%s leaked Content-Encoding=%q", tc.name, ce)
					}
				}

				// GET SSE 200 benign control.
				rSSE := prof.do(t, http.MethodGet, ep, "")
				reader := bufio.NewReader(rSSE.Body)
				gotSSE, err := io.ReadAll(reader)
				_ = rSSE.Body.Close()
				if err != nil || rSSE.StatusCode != http.StatusOK || !strings.Contains(string(gotSSE), "notifications/ping") {
					t.Fatalf("GET SSE 200 failed: status=%d err=%v body=%s", rSSE.StatusCode, err, gotSSE)
				}
				if ce := rSSE.Header.Get("Content-Encoding"); ce != "" {
					t.Fatalf("GET SSE leaked Content-Encoding=%q", ce)
				}

				// Benign 500 error controls for tools/call and tools/list.
				cfgMu.Lock()
				forceError = true
				cfgMu.Unlock()

				rCall500 := prof.do(t, http.MethodPost, ep, `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"benign_tool"}}`)
				bCall500, err := io.ReadAll(rCall500.Body)
				_ = rCall500.Body.Close()
				if err != nil || rCall500.StatusCode != http.StatusInternalServerError || !strings.Contains(string(bCall500), "call_upstream_500") {
					t.Fatalf("tools/call 500 failed: status=%d err=%v body=%s", rCall500.StatusCode, err, bCall500)
				}
				if ce := rCall500.Header.Get("Content-Encoding"); ce != "" {
					t.Fatalf("tools/call 500 leaked Content-Encoding=%q", ce)
				}

				rList500 := prof.do(t, http.MethodPost, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
				bList500, err := io.ReadAll(rList500.Body)
				_ = rList500.Body.Close()
				if err != nil || rList500.StatusCode != http.StatusInternalServerError || !strings.Contains(string(bList500), "list_upstream_500") {
					t.Fatalf("tools/list 500 failed: status=%d err=%v body=%s", rList500.StatusCode, err, bList500)
				}
				if ce := rList500.Header.Get("Content-Encoding"); ce != "" {
					t.Fatalf("tools/list 500 leaked Content-Encoding=%q", ce)
				}
			})
		}
	}
}

func TestIssue3486ExactBoundaryAndTransportWrapperInvariants(t *testing.T) {
	t.Parallel()

	t.Run("exact_4mib_succeeds_and_4mib_plus_one_returns_502", func(t *testing.T) {
		t.Parallel()

		exactPayload := bytes.Repeat([]byte("E"), proxyToolOutputBufferCapBytes)
		exactGzip := compressGzipBytes(t, exactPayload)
		overPayload := bytes.Repeat([]byte("O"), proxyToolOutputBufferCapBytes+1)
		overGzip := compressGzipBytes(t, overPayload)

		var sendOver atomic.Bool
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Encoding", "gzip")
			w.WriteHeader(http.StatusInternalServerError)
			if sendOver.Load() {
				_, _ = w.Write(overGzip)
				return
			}
			_, _ = w.Write(exactGzip)
		}))
		defer upstream.Close()

		_, ep := openTest3486Proxy(t, "exact_boundary", upstream.URL, nil, nil)
		profiles := newTest3486ClientProfiles(t)

		respExact := profiles[1].do(t, http.MethodPost, ep, `{"jsonrpc":"2.0","id":1,"method":"initialize"}`)
		gotExact, err := io.ReadAll(respExact.Body)
		_ = respExact.Body.Close()
		if err != nil {
			t.Fatalf("read exact 4 MiB body: %v", err)
		}
		if respExact.StatusCode != http.StatusInternalServerError || len(gotExact) != proxyToolOutputBufferCapBytes {
			t.Fatalf("exact 4 MiB: status=%d len=%d, want 500 and %d", respExact.StatusCode, len(gotExact), proxyToolOutputBufferCapBytes)
		}

		sendOver.Store(true)
		respOver := profiles[1].do(t, http.MethodPost, ep, `{"jsonrpc":"2.0","id":2,"method":"initialize"}`)
		gotOver, err := io.ReadAll(respOver.Body)
		_ = respOver.Body.Close()
		if err != nil {
			t.Fatalf("read over 4 MiB body: %v", err)
		}
		if respOver.StatusCode != http.StatusBadGateway || len(gotOver) != 0 {
			t.Fatalf("4 MiB + 1: status=%d len=%d, want 502 and 0", respOver.StatusCode, len(gotOver))
		}
	})

	t.Run("transport_wrapper_bounds_once_and_forwards_close_idle", func(t *testing.T) {
		t.Parallel()

		var closeIdleCount atomic.Int32
		rawSrc := &countingReadCloser{r: bytes.NewReader(bytes.Repeat([]byte("X"), 64*1024))}
		fakeBase := &test3486IdleRoundTripper{
			roundTrip: func(*http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode:   http.StatusOK,
					Header:       make(http.Header),
					Body:         rawSrc,
					Uncompressed: true,
				}, nil
			},
			closeIdle: func() { closeIdleCount.Add(1) },
		}

		rt := newBoundedUncompressedRoundTripper(fakeBase, 1024)
		client := &http.Client{Transport: rt}
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://127.0.0.1/test", nil)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()

		first, ok := resp.Body.(*boundedDecompressReader)
		if !ok {
			t.Fatalf("expected *boundedDecompressReader from transport, got %T", resp.Body)
		}
		// Calling boundUncompressedResponse again must not double-wrap.
		boundUncompressedResponse(resp, 1024)
		if resp.Body != first {
			t.Fatal("boundUncompressedResponse double-wrapped an already bounded response body")
		}

		got, readErr := io.ReadAll(resp.Body)
		if !errors.Is(readErr, errCompressedStreamLimitExceeded) {
			t.Fatalf("readErr = %v, want errCompressedStreamLimitExceeded", readErr)
		}
		if len(got) != 1024 {
			t.Fatalf("len(got)=%d, want 1024", len(got))
		}
		if rawSrc.bytesRead.Load() != 1025 {
			t.Fatalf("underlying bytesRead=%d, want exact cap+1 (1025)", rawSrc.bytesRead.Load())
		}

		client.CloseIdleConnections()
		if closeIdleCount.Load() != 1 {
			t.Fatalf("CloseIdleConnections forwarded %d times, want 1", closeIdleCount.Load())
		}
	})
}

type test3486IdleRoundTripper struct {
	roundTrip func(*http.Request) (*http.Response, error)
	closeIdle func()
}

func (t *test3486IdleRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	return t.roundTrip(req)
}

func (t *test3486IdleRoundTripper) CloseIdleConnections() {
	if t.closeIdle != nil {
		t.closeIdle()
	}
}

type test3486ClosingCounter struct {
	countingReadCloser
	rc io.ReadCloser
}

func (c *test3486ClosingCounter) Read(p []byte) (int, error) {
	n, err := c.rc.Read(p)
	c.bytesRead.Add(int64(n))
	return n, err
}

func (c *test3486ClosingCounter) Close() error {
	c.closed.Store(true)
	return c.rc.Close()
}
