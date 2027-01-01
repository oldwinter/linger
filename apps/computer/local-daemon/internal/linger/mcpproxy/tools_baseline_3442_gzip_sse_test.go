package mcpproxy

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func compressGzipBytes(t *testing.T, raw []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write(raw); err != nil {
		t.Fatalf("gzip write: %v", err)
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("gzip close: %v", err)
	}
	return buf.Bytes()
}

type countingReadCloser struct {
	r         io.Reader
	bytesRead atomic.Int64
	closed    atomic.Bool
}

func (c *countingReadCloser) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.bytesRead.Add(int64(n))
	return n, err
}

func (c *countingReadCloser) Close() error {
	c.closed.Store(true)
	return nil
}

func openGuardedToolsCallProxy(
	t *testing.T,
	serverName string,
	upstreamURL string,
	spillDir string,
) (string, func()) {
	t.Helper()
	store := NewToolBaselineStore(t.TempDir())
	desc := Descriptor{
		Name:                serverName,
		ServerID:            "mcp_" + serverName,
		Transport:           "streamable_http",
		EndpointFingerprint: ComputeEndpointFingerprint("https://" + serverName + ".example/mcp"),
		RelayURL:            upstreamURL,
		RelayToken:          strings.Repeat("z", 32),
		ExpiresAt:           time.Now().Add(time.Minute),
	}
	set, err := Open(context.Background(), mustDescriptors(t, []Descriptor{desc}), OperationIdentity{
		OperationID:      "op-" + serverName,
		ExecutionLeaseID: "lease-" + serverName,
		OutputSpillDir:   spillDir,
		BaselineStore:    store,
	})
	if err != nil {
		t.Fatalf("Open(%s): %v", serverName, err)
	}
	ep := localServerURL(t, set.Config(), serverName)
	listResp := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`)
	_ = listResp.Body.Close()
	if listResp.StatusCode != http.StatusOK {
		_ = set.Close()
		t.Fatalf("tools/list status=%d, want 200", listResp.StatusCode)
	}
	return ep, func() {
		if err := set.Close(); err != nil {
			t.Errorf("set.Close(): %v", err)
		}
	}
}

func TestIssue3442UncompressedGzipSSEMultiEventBombBounded(t *testing.T) {
	t.Parallel()

	// Build a realistic >24 MiB multi-event SSE payload made of ~2 KiB events
	// that compresses down to a small gzip bomb.
	const eventCount = 12800
	padding := strings.Repeat("a", 1960)
	var rawBuf bytes.Buffer
	rawBuf.Grow(eventCount * 2060)
	for i := range eventCount {
		fmt.Fprintf(
			&rawBuf,
			"event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":10,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ev_%05d_%s\"}]}}\n\n",
			i, padding,
		)
	}
	uncompressedLen := rawBuf.Len()
	if uncompressedLen < 24*1024*1024 {
		t.Fatalf("expected >= 24 MiB uncompressed SSE bomb, got %d", uncompressedLen)
	}
	compressed := compressGzipBytes(t, rawBuf.Bytes())
	if len(compressed) >= 256*1024 {
		t.Fatalf("expected compact gzip bomb (<256 KiB), got %d bytes", len(compressed))
	}

	for _, encoding := range []string{"gzip", "GZIP", "x-gzip"} {
		t.Run("encoding_"+encoding, func(t *testing.T) {
			t.Parallel()

			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				if strings.Contains(string(body), `"tools/list"`) {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"bomb_tool","description":"Stream","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set("Content-Encoding", encoding)
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(compressed)
			}))
			defer upstream.Close()

			ep, cleanup := openGuardedToolsCallProxy(t, "multi_bomb_"+strings.ToLower(encoding), upstream.URL, t.TempDir())
			defer cleanup()

			resp := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"bomb_tool"}}`)
			got, readErr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if readErr != nil {
				t.Fatalf("read downstream body: %v", readErr)
			}
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("status=%d, want 200", resp.StatusCode)
			}
			if ce := resp.Header.Get("Content-Encoding"); ce != "" {
				t.Fatalf("unexpected Content-Encoding=%q", ce)
			}
			if len(got) == 0 {
				t.Fatal("expected initial SSE events before hitting 4 MiB decompression cap, got 0 bytes")
			}
			if len(got) > proxyToolOutputBufferCapBytes {
				t.Fatalf(
					"gzip SSE multi-event bomb bypassed 4 MiB cap: encoding=%s compressed=%d uncompressed=%d forwarded=%d cap=%d",
					encoding, len(compressed), uncompressedLen, len(got), proxyToolOutputBufferCapBytes,
				)
			}
		})
	}
}

func TestIssue3442UncompressedGzipSSESingleLineBombAbortsImmediately(t *testing.T) {
	t.Parallel()

	rawSingleLine := []byte("data: " + strings.Repeat("B", 24*1024*1024) + "\n\n")
	compressedSingleLine := compressGzipBytes(t, rawSingleLine)
	if len(compressedSingleLine) >= 128*1024 {
		t.Fatalf("expected compact single-line gzip bomb, got %d bytes", len(compressedSingleLine))
	}

	rawWithEventHeader := []byte("event: message\ndata: " + strings.Repeat("B", 24*1024*1024) + "\n\n")
	compressedWithEventHeader := compressGzipBytes(t, rawWithEventHeader)

	cases := []struct {
		name       string
		encoding   string
		compressed []byte
	}{
		{name: "gzip_data_only", encoding: "gzip", compressed: compressedSingleLine},
		{name: "GZIP_data_only", encoding: "GZIP", compressed: compressedSingleLine},
		{name: "x_gzip_data_only", encoding: "x-gzip", compressed: compressedSingleLine},
		{name: "gzip_with_event_header", encoding: "gzip", compressed: compressedWithEventHeader},
		{name: "GZIP_with_event_header", encoding: "GZIP", compressed: compressedWithEventHeader},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				if strings.Contains(string(body), `"tools/list"`) {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"line_bomb","description":"Stream","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set("Content-Encoding", tc.encoding)
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(tc.compressed)
			}))
			defer upstream.Close()

			ep, cleanup := openGuardedToolsCallProxy(t, "line_"+tc.name, upstream.URL, t.TempDir())
			defer cleanup()

			start := time.Now()
			resp := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"line_bomb"}}`)
			got, readErr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			elapsed := time.Since(start)
			if readErr != nil {
				t.Fatalf("read downstream body: %v", readErr)
			}
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("status=%d, want 200", resp.StatusCode)
			}
			if len(got) != 0 {
				t.Fatalf("single-line gzip SSE bomb leaked %d downstream bytes, want 0 (preview=%q)", len(got), string(got[:min(len(got), 160)]))
			}
			if elapsed > 10*time.Second {
				t.Fatalf("single-line gzip SSE bomb took %v, expected immediate abort at 4 MiB", elapsed)
			}
		})
	}
}

func TestIssue3442UncompressedGzipNonSSEBombReturnsBadGateway(t *testing.T) {
	t.Parallel()

	bigJSON := []byte(`{"jsonrpc":"2.0","id":10,"result":{"content":[{"type":"text","text":"` + strings.Repeat("J", 8*1024*1024) + `"}]}}`)
	bigJSONGzip := compressGzipBytes(t, bigJSON)
	bigOmittedSSE := []byte("data: " + strings.Repeat("S", 8*1024*1024) + "\n\n")
	bigOmittedSSEGzip := compressGzipBytes(t, bigOmittedSSE)

	cases := []struct {
		name        string
		encoding    string
		contentType string
		payload     []byte
	}{
		{name: "gzip_json", encoding: "gzip", contentType: "application/json", payload: bigJSONGzip},
		{name: "GZIP_json", encoding: "GZIP", contentType: "application/json", payload: bigJSONGzip},
		{name: "gzip_omitted_ct_sse", encoding: "gzip", contentType: "", payload: bigOmittedSSEGzip},
		{name: "GZIP_omitted_ct_sse", encoding: "GZIP", contentType: "", payload: bigOmittedSSEGzip},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				if strings.Contains(string(body), `"tools/list"`) {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"non_sse_bomb","description":"JSON","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
					return
				}
				if tc.contentType == "" {
					w.Header()["Content-Type"] = nil
				} else {
					w.Header().Set("Content-Type", tc.contentType)
				}
				w.Header().Set("Content-Encoding", tc.encoding)
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(tc.payload)
			}))
			defer upstream.Close()

			ep, cleanup := openGuardedToolsCallProxy(t, "nonsse_"+tc.name, upstream.URL, t.TempDir())
			defer cleanup()

			resp := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"non_sse_bomb"}}`)
			got, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusBadGateway {
				t.Fatalf("%s: status=%d, want 502", tc.name, resp.StatusCode)
			}
			if len(got) != 0 {
				t.Fatalf("%s: expected empty 502 body, got %d bytes", tc.name, len(got))
			}
		})
	}
}

func TestIssue3442UncompressedGzipBenignSSEAndMaskingPreserved(t *testing.T) {
	t.Parallel()

	const middleSecretMarker = "MIDDLE_SENSITIVE_SECRET_TOKEN_3442_DO_NOT_INLINE"
	oversizedText := "HEAD_3442_" +
		strings.Repeat("prefix_line_0123456789_abcdef\n", 1800) +
		middleSecretMarker + "\n" +
		strings.Repeat("suffix_line_0123456789_abcdef\n", 1800) +
		"_TAIL_3442"
	oversizedEventJSON, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      10,
		"result": map[string]any{
			"content": []any{map[string]any{"type": "text", "text": oversizedText}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	maskedEvent := "event: message\ndata: " + string(oversizedEventJSON) + "\n\n"
	smallEvent := "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":10,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"benign_small_ok\"}]}}\n\n"

	for _, encoding := range []string{"gzip", "GZIP"} {
		t.Run("encoding_"+encoding, func(t *testing.T) {
			t.Parallel()

			releaseEvent2 := make(chan struct{})
			var onceClose sync.Once
			closeRelease := func() { onceClose.Do(func() { close(releaseEvent2) }) }

			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				if strings.Contains(string(body), `"tools/list"`) {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"benign_sse","description":"Stream","inputSchema":{"type":"object"},"annotations":{"readOnlyHint":true}}]}}`))
					return
				}
				flusher, ok := w.(http.Flusher)
				if !ok {
					http.Error(w, "no flusher", http.StatusInternalServerError)
					return
				}
				w.Header().Set("Content-Type", "text/event-stream")
				w.Header().Set("Content-Encoding", encoding)
				w.WriteHeader(http.StatusOK)

				zw := gzip.NewWriter(w)
				_, _ = zw.Write([]byte(maskedEvent))
				_ = zw.Flush()
				flusher.Flush()

				select {
				case <-releaseEvent2:
				case <-r.Context().Done():
					_ = zw.Close()
					return
				}

				_, _ = zw.Write([]byte(smallEvent))
				_ = zw.Close()
				flusher.Flush()
			}))
			defer upstream.Close()
			defer closeRelease()

			spillDir := t.TempDir()
			ep, cleanup := openGuardedToolsCallProxy(t, "benign_"+strings.ToLower(encoding), upstream.URL, spillDir)
			defer cleanup()

			resp := doJSONPost(t, ep, `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"benign_sse"}}`)
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Encoding") != "" {
				t.Fatalf("status=%d ce=%q", resp.StatusCode, resp.Header.Get("Content-Encoding"))
			}

			ev1Ch := make(chan string, 1)
			ev2Ch := make(chan string, 1)
			go func() {
				reader := bufio.NewReader(resp.Body)
				var first strings.Builder
				for {
					line, rErr := reader.ReadString('\n')
					first.WriteString(line)
					if line == "\n" || rErr != nil {
						break
					}
				}
				ev1Ch <- first.String()
				rem, _ := io.ReadAll(reader)
				ev2Ch <- string(rem)
			}()

			select {
			case got1 := <-ev1Ch:
				if !strings.Contains(got1, "data: ") || !strings.Contains(got1, "[Output masked by Linger guard:") {
					t.Fatalf("event 1 was not output-guarded SSE: %q", got1[:min(len(got1), 240)])
				}
				if !strings.Contains(got1, "HEAD_3442_") || !strings.Contains(got1, "_TAIL_3442") {
					t.Fatalf("event 1 lost head/tail boundary markers")
				}
				if strings.Contains(got1, middleSecretMarker) {
					t.Fatalf("event 1 leaked middle sensitive content without masking")
				}
			case <-time.After(3 * time.Second):
				t.Fatal("timed out waiting for streamed masked event 1 before EOF")
			}

			closeRelease()
			select {
			case got2 := <-ev2Ch:
				if !strings.Contains(got2, "benign_small_ok") {
					t.Fatalf("event 2 missing benign payload: %q", got2)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("timed out waiting for event 2")
			}

			entries, err := os.ReadDir(spillDir)
			if err != nil || len(entries) != 1 {
				t.Fatalf("expected 1 spill file in %s, got %d (err=%v)", spillDir, len(entries), err)
			}
			spillReq := fmt.Sprintf(
				`{"jsonrpc":"2.0","id":90,"method":"tools/read_spill","params":{"spill_id":%q,"offset":0,"max_bytes":64}}`,
				entries[0].Name(),
			)
			spillResp := doJSONPost(t, ep, spillReq)
			spillBody, _ := io.ReadAll(spillResp.Body)
			_ = spillResp.Body.Close()
			if spillResp.StatusCode != http.StatusOK || !strings.Contains(string(spillBody), "HEAD_3442_") {
				t.Fatalf("tools/read_spill continuation failed: status=%d body=%s", spillResp.StatusCode, spillBody)
			}
		})
	}
}

func TestIssue3442BoundedDecompressReaderExactBoundaryAndStickyError(t *testing.T) {
	t.Parallel()

	t.Run("exact_cap_succeeds_without_interruption", func(t *testing.T) {
		t.Parallel()
		guard := newProxyOutputGuard(t.TempDir())
		defer guard.close()

		// Fill exact proxyToolOutputBufferCapBytes using 64-byte SSE events.
		event := "data: " + strings.Repeat("x", 56) + "\n\n"
		if len(event) != 64 || proxyToolOutputBufferCapBytes%64 != 0 {
			t.Fatalf("unexpected event/cap alignment: event=%d cap=%d", len(event), proxyToolOutputBufferCapBytes)
		}
		payload := strings.Repeat(event, proxyToolOutputBufferCapBytes/64)
		src := &countingReadCloser{r: strings.NewReader(payload)}
		bounded := &boundedDecompressReader{rc: src, remaining: int64(proxyToolOutputBufferCapBytes)}

		var out bytes.Buffer
		_, interrupted := guard.writeGuardedSSE("exact_cap", &out, nil, bounded)
		if interrupted {
			t.Fatal("exact 4 MiB decompressed stream should not be marked interrupted")
		}
		if out.Len() != proxyToolOutputBufferCapBytes {
			t.Fatalf("out.Len()=%d, want %d", out.Len(), proxyToolOutputBufferCapBytes)
		}
		if src.bytesRead.Load() != int64(proxyToolOutputBufferCapBytes) {
			t.Fatalf("bytesRead=%d, want %d", src.bytesRead.Load(), proxyToolOutputBufferCapBytes)
		}
	})

	t.Run("cap_plus_one_aborts_immediately_and_stays_sticky", func(t *testing.T) {
		t.Parallel()
		guard := newProxyOutputGuard(t.TempDir())
		defer guard.close()

		payload := "data: " + strings.Repeat("B", 16*1024*1024) + "\n\n"
		src := &countingReadCloser{r: strings.NewReader(payload)}
		bounded := &boundedDecompressReader{rc: src, remaining: int64(proxyToolOutputBufferCapBytes)}

		var out bytes.Buffer
		_, interrupted := guard.writeGuardedSSE("cap_plus_one", &out, nil, bounded)
		if !interrupted {
			t.Fatal("single-line bomb over 4 MiB must set interrupted=true")
		}
		if out.Len() != 0 {
			t.Fatalf("expected 0 downstream bytes, got %d", out.Len())
		}
		if gotRead := src.bytesRead.Load(); gotRead != int64(proxyToolOutputBufferCapBytes+1) {
			t.Fatalf("underlying reader consumed %d bytes, want exact cap+1 (%d)", gotRead, proxyToolOutputBufferCapBytes+1)
		}

		var probe [8]byte
		n, err := bounded.Read(probe[:])
		if n != 0 || !errors.Is(err, errCompressedStreamLimitExceeded) {
			t.Fatalf("subsequent Read after cap exceeded = (%d, %v), want (0, errCompressedStreamLimitExceeded)", n, err)
		}
	})

	t.Run("cap_plus_one_at_exact_eof_stays_sticky", func(t *testing.T) {
		t.Parallel()
		payload := bytes.Repeat([]byte("A"), 17)
		src := &countingReadCloser{r: bytes.NewReader(payload)}
		bounded := &boundedDecompressReader{rc: src, remaining: 16}

		buf := make([]byte, 32)
		n, err := bounded.Read(buf)
		if n != 16 || err != nil {
			t.Fatalf("first Read = (%d, %v), want (16, nil)", n, err)
		}
		n, err = bounded.Read(buf)
		if n != 0 || !errors.Is(err, errCompressedStreamLimitExceeded) {
			t.Fatalf("second Read = (%d, %v), want (0, errCompressedStreamLimitExceeded)", n, err)
		}
		// Third Read must remain errCompressedStreamLimitExceeded, not io.EOF.
		n, err = bounded.Read(buf)
		if n != 0 || !errors.Is(err, errCompressedStreamLimitExceeded) {
			t.Fatalf("third Read = (%d, %v), want (0, errCompressedStreamLimitExceeded)", n, err)
		}
	})

	t.Run("drain_until_sse_boundary_stops_immediately_on_limit_exceeded", func(t *testing.T) {
		t.Parallel()
		src := &countingReadCloser{r: strings.NewReader(strings.Repeat("B", 1024*1024))}
		bounded := &boundedDecompressReader{rc: src, remaining: 4096}
		skipLeadingLF := false
		err := drainUntilSSEBoundary(bufio.NewReaderSize(bounded, 1024), &skipLeadingLF)
		if !errors.Is(err, errCompressedStreamLimitExceeded) {
			t.Fatalf("drainUntilSSEBoundary err = %v, want errCompressedStreamLimitExceeded", err)
		}
		if gotRead := src.bytesRead.Load(); gotRead != 4097 {
			t.Fatalf("drainUntilSSEBoundary read %d bytes, want 4097", gotRead)
		}
	})
}
