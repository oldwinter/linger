package privacy

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type r3ZeroReadThenTailBody struct {
	emptyReads int
	payload    byte
	hasPayload bool
	reads      int
	closed     atomic.Int32
}

func (b *r3ZeroReadThenTailBody) Read(p []byte) (int, error) {
	if b.reads < b.emptyReads {
		b.reads++
		return 0, nil
	}
	if b.hasPayload {
		b.hasPayload = false
		if len(p) == 0 {
			return 0, nil
		}
		p[0] = b.payload
		return 1, nil
	}
	return 0, io.EOF
}

func (b *r3ZeroReadThenTailBody) Close() error {
	b.closed.Add(1)
	return nil
}

type r3ReadDoneTracker struct {
	io.ReadCloser
	postUnblockDelay time.Duration
	readsStarted     atomic.Int32
	inRead           atomic.Int32
	closed           atomic.Int32
	doneOnce         sync.Once
	readDone         chan struct{}
}

func (b *r3ReadDoneTracker) Read(p []byte) (int, error) {
	b.readsStarted.Add(1)
	b.inRead.Add(1)
	defer func() {
		if b.postUnblockDelay > 0 {
			time.Sleep(b.postUnblockDelay)
		}
		b.inRead.Add(-1)
		if b.readDone != nil {
			b.doneOnce.Do(func() { close(b.readDone) })
		}
	}()
	return b.ReadCloser.Read(p)
}

func (b *r3ReadDoneTracker) Close() error {
	b.closed.Add(1)
	return b.ReadCloser.Close()
}

// r5OpaqueResponseWriter wraps an http.ResponseWriter without exposing
// SetReadDeadline or Unwrap, simulating real-world logging/metrics middleware.
type r5OpaqueResponseWriter struct {
	dst http.ResponseWriter
}

func (w *r5OpaqueResponseWriter) Header() http.Header         { return w.dst.Header() }
func (w *r5OpaqueResponseWriter) Write(p []byte) (int, error) { return w.dst.Write(p) }
func (w *r5OpaqueResponseWriter) WriteHeader(code int)        { w.dst.WriteHeader(code) }

// r6UnwrappingResponseWriter preserves Unwrap() so ResponseController can
// reach net/http's SetReadDeadline cleanly.
type r6UnwrappingResponseWriter struct {
	dst http.ResponseWriter
}

func (w *r6UnwrappingResponseWriter) Header() http.Header         { return w.dst.Header() }
func (w *r6UnwrappingResponseWriter) Write(p []byte) (int, error) { return w.dst.Write(p) }
func (w *r6UnwrappingResponseWriter) WriteHeader(code int)        { w.dst.WriteHeader(code) }
func (w *r6UnwrappingResponseWriter) Unwrap() http.ResponseWriter { return w.dst }

func TestAirlockIssue3120R3HTTP11SlowReadOnlyBody408NoDrainDelay(t *testing.T) {
	t.Parallel()

	type serverVariant struct {
		name         string
		wrapKind     string
		preCancelCtx bool
		fixedCL3     bool
		wantStatus   int
	}
	variants := []serverVariant{
		{"unwrapped_fail_closed_403_no_read", "none", false, false, http.StatusForbidden},
		{"unwrapping_middleware_fail_closed_403_no_read", "unwrap", false, false, http.StatusForbidden},
		{"failing_deadline_middleware_fail_closed_403_no_read", "fail_deadline", false, false, http.StatusForbidden},
		{"opaque_wrapper_fail_closed_403_no_read", "opaque", false, false, http.StatusForbidden},
		{"unwrapped_precanceled_408_no_read", "none", true, false, http.StatusRequestTimeout},
		{"unwrapped_precanceled_cl3_408_no_read", "none", true, true, http.StatusRequestTimeout},
		{"failing_deadline_precanceled_408_no_read", "fail_deadline", true, false, http.StatusRequestTimeout},
		{"opaque_wrapper_precanceled_408_no_read", "opaque", true, false, http.StatusRequestTimeout},
		{"opaque_wrapper_precanceled_cl3_408_no_read", "opaque", true, true, http.StatusRequestTimeout},
	}

	for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
		t.Run(method, func(t *testing.T) {
			t.Parallel()
			for _, v := range variants {
				t.Run(v.name, func(t *testing.T) {
					t.Parallel()

					var upstreamCalls atomic.Int32
					var handlerDurNs atomic.Int64
					var readsStarted atomic.Int32
					var activeReads atomic.Int32
					var syncClosed atomic.Int32
					var deadlineCalls atomic.Int32
					auditStore := NewAuditStore(16)
					airlock := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
						upstreamCalls.Add(1)
						w.WriteHeader(http.StatusOK)
					}), AirlockConfig{
						Detector:  NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
						Policy:    NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
						Vault:     NewVault(VaultConfig{}),
						AuditSink: auditStore,
					})

					srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						start := time.Now()
						ctx, cancel := context.WithTimeout(r.Context(), 30*time.Millisecond)
						if v.preCancelCtx {
							cancel()
						} else {
							defer cancel()
						}
						tracker := &r3ReadDoneTracker{ReadCloser: r.Body}
						wrappedReq := r.WithContext(ctx)
						wrappedReq.Body = tracker
						var recW *r7RecordingDeadlineWriter
						targetW := w
						switch v.wrapKind {
						case "opaque":
							targetW = &r5OpaqueResponseWriter{dst: w}
						case "unwrap":
							targetW = &r6UnwrappingResponseWriter{dst: w}
						case "fail_deadline":
							recW = &r7RecordingDeadlineWriter{dst: w, err: errors.New("deadline failed")}
							targetW = recW
						}
						airlock.ServeHTTP(targetW, wrappedReq)
						readsStarted.Store(tracker.readsStarted.Load())
						activeReads.Store(tracker.inRead.Load())
						syncClosed.Store(tracker.closed.Load())
						if recW != nil {
							deadlineCalls.Store(recW.calls.Load())
						}
						handlerDurNs.Store(time.Since(start).Nanoseconds())
					}))
					srv.Config.ReadTimeout = time.Second
					srv.Start()
					defer srv.Close()

					conn, err := net.DialTimeout("tcp", srv.Listener.Addr().String(), time.Second)
					if err != nil {
						t.Fatalf("dial server: %v", err)
					}
					defer func() { _ = conn.Close() }()

					rawReq := fmt.Sprintf("%s /v1/models HTTP/1.1\r\nHost: %s\r\nTransfer-Encoding: chunked\r\n\r\n",
						method, srv.Listener.Addr().String())
					if v.fixedCL3 {
						rawReq = fmt.Sprintf("%s /v1/models HTTP/1.1\r\nHost: %s\r\nContent-Length: 3\r\n\r\nabc",
							method, srv.Listener.Addr().String())
					}
					start := time.Now()
					if _, err := io.WriteString(conn, rawReq); err != nil {
						t.Fatalf("write headers: %v", err)
					}

					// Peer stays open without sending EOF until after ReadResponse.
					_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
					resp, readErr := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: method})
					elapsed := time.Since(start)
					if readErr != nil {
						t.Fatalf("HTTP/1.1 %s/%s ReadResponse error after %v: %v", method, v.name, elapsed, readErr)
					}
					_, _ = io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					_ = conn.Close()

					wantAudits := 1
					if v.preCancelCtx {
						wantAudits = 0
					}
					if resp.StatusCode != v.wantStatus || !resp.Close || len(auditStore.Recent(10)) != wantAudits {
						t.Fatalf("HTTP/1.1 %s/%s status=%d resp.Close=%v audits=%d, want %d/true/%d",
							method, v.name, resp.StatusCode, resp.Close, len(auditStore.Recent(10)), v.wantStatus, wantAudits)
					}
					if elapsed >= 100*time.Millisecond {
						t.Fatalf("HTTP/1.1 %s/%s took %v (want < 100ms before any peer EOF)", method, v.name, elapsed)
					}
					if hDur := time.Duration(handlerDurNs.Load()); hDur >= 100*time.Millisecond {
						t.Fatalf("HTTP/1.1 %s/%s ServeHTTP took %v (want < 100ms)", method, v.name, hDur)
					}
					if readsStarted.Load() != 0 || activeReads.Load() != 0 || syncClosed.Load() != 0 || deadlineCalls.Load() != 0 || upstreamCalls.Load() != 0 {
						t.Fatalf("HTTP/1.1 %s/%s reads=%d active=%d closed=%d deadlineCalls=%d upstream=%d, want all 0",
							method, v.name, readsStarted.Load(), activeReads.Load(), syncClosed.Load(), deadlineCalls.Load(), upstreamCalls.Load())
					}
					t.Logf("HTTP/1.1 %s/%s status=%d arrived in %v (handler=%v, resp.Close=%v, reads=0, activeAtReturn=0)",
						method, v.name, resp.StatusCode, elapsed, time.Duration(handlerDurNs.Load()), resp.Close)
				})
			}
		})
	}

	t.Run("chunked_and_content_length_nonempty_body_on_real_server_rejected_403", func(t *testing.T) {
		t.Parallel()
		for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
			var upstreamCalls atomic.Int32
			var readsStarted atomic.Int32
			var activeReads atomic.Int32
			var syncClosed atomic.Int32
			airlock := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				upstreamCalls.Add(1)
				w.WriteHeader(http.StatusOK)
			}), AirlockConfig{
				Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
				Vault:    NewVault(VaultConfig{}),
			})
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				tracker := &r3ReadDoneTracker{ReadCloser: r.Body}
				wrappedReq := r.Clone(r.Context())
				wrappedReq.Body = tracker
				airlock.ServeHTTP(w, wrappedReq)
				readsStarted.Add(tracker.readsStarted.Load())
				activeReads.Add(tracker.inRead.Load())
				syncClosed.Add(tracker.closed.Load())
			}))
			defer srv.Close()

			payloads := []struct {
				name string
				wire string
			}{
				{"chunked_secret", fmt.Sprintf("%s /v1/models HTTP/1.1\r\nHost: %s\r\nTransfer-Encoding: chunked\r\n\r\n6\r\nsecret\r\n0\r\n\r\n", method, srv.Listener.Addr().String())},
				{"content_length_secret", fmt.Sprintf("%s /v1/models HTTP/1.1\r\nHost: %s\r\nContent-Length: 6\r\n\r\nsecret", method, srv.Listener.Addr().String())},
				{"content_length_stalled_headers_only", fmt.Sprintf("%s /v1/models HTTP/1.1\r\nHost: %s\r\nContent-Length: 6\r\n\r\n", method, srv.Listener.Addr().String())},
			}
			for _, tc := range payloads {
				conn, err := net.DialTimeout("tcp", srv.Listener.Addr().String(), time.Second)
				if err != nil {
					t.Fatalf("%s/%s dial: %v", method, tc.name, err)
				}
				start := time.Now()
				if _, err := io.WriteString(conn, tc.wire); err != nil {
					_ = conn.Close()
					t.Fatalf("%s/%s write: %v", method, tc.name, err)
				}
				_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
				resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: method})
				elapsed := time.Since(start)
				if err != nil {
					_ = conn.Close()
					t.Fatalf("%s/%s ReadResponse: %v", method, tc.name, err)
				}
				_, _ = io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				_ = conn.Close()
				if resp.StatusCode != http.StatusForbidden || !resp.Close || elapsed >= 100*time.Millisecond {
					t.Fatalf("%s/%s: status=%d resp.Close=%v elapsed=%v, want 403/true/<100ms", method, tc.name, resp.StatusCode, resp.Close, elapsed)
				}
			}
			if upstreamCalls.Load() != 0 || readsStarted.Load() != 0 || activeReads.Load() != 0 || syncClosed.Load() != 0 {
				t.Fatalf("%s nonempty real server: upstream=%d reads=%d active=%d closed=%d, want all 0",
					method, upstreamCalls.Load(), readsStarted.Load(), activeReads.Load(), syncClosed.Load())
			}
		}
	})

	t.Run("normal_empty_readonly_behind_all_wrappers_returns_200_with_zero_deadline_calls", func(t *testing.T) {
		t.Parallel()
		for _, wrapKind := range []string{"none", "recording_deadline", "opaque"} {
			t.Run(wrapKind, func(t *testing.T) {
				t.Parallel()
				for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
					var upstreamCalls atomic.Int32
					var observedZeroCL atomic.Int32
					var deadlineCalls atomic.Int32
					airlock := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
						upstreamCalls.Add(1)
						w.Header().Set("Content-Type", "application/json")
						w.WriteHeader(http.StatusOK)
						if method != http.MethodHead {
							_, _ = io.WriteString(w, `{"ok":true}`)
						}
					}), AirlockConfig{
						Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
						Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
						Vault:    NewVault(VaultConfig{}),
					})
					srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						if r.Header.Get("Content-Length") == "0" && r.ContentLength == 0 {
							observedZeroCL.Add(1)
						}
						switch wrapKind {
						case "opaque":
							airlock.ServeHTTP(&r5OpaqueResponseWriter{dst: w}, r)
						case "recording_deadline":
							rw := &r7RecordingDeadlineWriter{dst: w}
							airlock.ServeHTTP(rw, r)
							deadlineCalls.Add(rw.calls.Load())
						default:
							airlock.ServeHTTP(w, r)
						}
					}))
					srv.Config.ReadTimeout = time.Second
					srv.Start()
					defer srv.Close()

					for _, explicitZeroCL := range []bool{false, true} {
						conn, err := net.DialTimeout("tcp", srv.Listener.Addr().String(), time.Second)
						if err != nil {
							t.Fatalf("%s/%s dial (zeroCL=%v): %v", wrapKind, method, explicitZeroCL, err)
						}
						var rawReq string
						if explicitZeroCL {
							rawReq = fmt.Sprintf("%s /v1/models HTTP/1.1\r\nHost: %s\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
								method, srv.Listener.Addr().String())
						} else {
							rawReq = fmt.Sprintf("%s /v1/models HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n",
								method, srv.Listener.Addr().String())
						}
						if _, err := io.WriteString(conn, rawReq); err != nil {
							_ = conn.Close()
							t.Fatalf("%s/%s write wire request (zeroCL=%v): %v", wrapKind, method, explicitZeroCL, err)
						}
						_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
						resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: method})
						if err != nil {
							_ = conn.Close()
							t.Fatalf("%s/%s empty (zeroCL=%v): %v", wrapKind, method, explicitZeroCL, err)
						}
						_, _ = io.ReadAll(resp.Body)
						_ = resp.Body.Close()
						_ = conn.Close()
						if resp.StatusCode != http.StatusOK {
							t.Fatalf("%s/%s empty (zeroCL=%v): status=%d, want 200", wrapKind, method, explicitZeroCL, resp.StatusCode)
						}
					}
					if upstreamCalls.Load() != 2 || observedZeroCL.Load() != 1 || deadlineCalls.Load() != 0 {
						t.Fatalf("%s/%s empty: upstreamCalls=%d observedZeroCL=%d deadlineCalls=%d, want 2/1/0",
							wrapKind, method, upstreamCalls.Load(), observedZeroCL.Load(), deadlineCalls.Load())
					}
				}
			})
		}
	})
}

func TestAirlockIssue3120R3ConsecutiveEmptyReadsCapMatchesStdlib(t *testing.T) {
	t.Parallel()

	newCfg := func() AirlockConfig {
		return AirlockConfig{
			Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:    NewVault(VaultConfig{}),
		}
	}

	cases := []struct {
		name       string
		emptyReads int
		hasPayload bool
		wantStatus int
		wantCalls  int32
	}{
		{"8_empty_reads_then_eof_200", 8, false, http.StatusOK, 1},
		{"100_empty_reads_then_eof_200", 100, false, http.StatusOK, 1},
		{"101_empty_reads_broken_reader_403", 101, false, http.StatusForbidden, 0},
		{"50_empty_reads_then_byte_403", 50, true, http.StatusForbidden, 0},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
				var hCalls atomic.Int32
				h := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					hCalls.Add(1)
					w.WriteHeader(http.StatusOK)
				}), newCfg())
				hBody := &r3ZeroReadThenTailBody{emptyReads: tc.emptyReads, payload: 'x', hasPayload: tc.hasPayload}
				hReq := httptest.NewRequest(method, "/v1/models", hBody)
				hReq.ContentLength = -1
				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, hReq)
				if rec.Code != tc.wantStatus || hCalls.Load() != tc.wantCalls || hReq.Body != hBody {
					t.Fatalf("handler %s: code=%d calls=%d origBody=%v, want %d/%d/true",
						method, rec.Code, hCalls.Load(), hReq.Body == hBody, tc.wantStatus, tc.wantCalls)
				}

				var rtCalls atomic.Int32
				rt := NewAirlockRoundTripper(roundTripFunc(func(r *http.Request) (*http.Response, error) {
					rtCalls.Add(1)
					if r.Body != nil {
						_ = r.Body.Close()
					}
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(strings.NewReader(`{"ok":true}`)),
					}, nil
				}), newCfg())
				rtBody := &r3ZeroReadThenTailBody{emptyReads: tc.emptyReads, payload: 'x', hasPayload: tc.hasPayload}
				rtReq, err := http.NewRequestWithContext(context.Background(), method, "https://api.example.com/v1/models", rtBody)
				if err != nil {
					t.Fatalf("new RT req: %v", err)
				}
				rtReq.ContentLength = -1
				resp, rtErr := rt.RoundTrip(rtReq)
				if rtErr != nil {
					t.Fatalf("RT %s error: %v", method, rtErr)
				}
				_, _ = io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != tc.wantStatus || rtCalls.Load() != tc.wantCalls || rtReq.Body != rtBody || rtBody.closed.Load() != 1 {
					t.Fatalf("RT %s: status=%d calls=%d origBody=%v closed=%d, want %d/%d/true/1",
						method, resp.StatusCode, rtCalls.Load(), rtReq.Body == rtBody, rtBody.closed.Load(), tc.wantStatus, tc.wantCalls)
				}
			}
		})
	}
}

type r4MinimalResponseWriter struct {
	hdr    http.Header
	status int
}

func (w *r4MinimalResponseWriter) Header() http.Header {
	if w.hdr == nil {
		w.hdr = make(http.Header)
	}
	return w.hdr
}

func (w *r4MinimalResponseWriter) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return len(p), nil
}

func (w *r4MinimalResponseWriter) WriteHeader(code int) {
	w.status = code
}

func TestAirlockIssue3120R4ResponseRecorderPipeReadCancelsBeforeCleanup(t *testing.T) {
	t.Parallel()

	for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
		t.Run(method, func(t *testing.T) {
			t.Parallel()
			for _, writerKind := range []string{"response_recorder", "minimal_custom_writer"} {
				t.Run(writerKind, func(t *testing.T) {
					t.Parallel()
					var upstreamCalls atomic.Int32
					h := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
						upstreamCalls.Add(1)
						w.WriteHeader(http.StatusOK)
					}), AirlockConfig{
						Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
						Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
						Vault:    NewVault(VaultConfig{}),
					})

					pr, pw := io.Pipe()
					readDone := make(chan struct{})
					tracker := &r3ReadDoneTracker{ReadCloser: pr, postUnblockDelay: 30 * time.Millisecond, readDone: readDone}

					ctx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
					defer cancel()
					req := httptest.NewRequest(method, "/v1/models", tracker).WithContext(ctx)
					req.ContentLength = -1

					var status int
					var connHdr string
					start := time.Now()
					if writerKind == "response_recorder" {
						rec := httptest.NewRecorder()
						h.ServeHTTP(rec, req)
						status = rec.Code
						connHdr = rec.Header().Get("Connection")
					} else {
						mw := &r4MinimalResponseWriter{}
						h.ServeHTTP(mw, req)
						status = mw.status
						connHdr = mw.Header().Get("Connection")
					}
					elapsed := time.Since(start)

					// Verify peek cancellation and full post-unblock cleanup completed
					// IMMEDIATELY upon ServeHTTP return (no wait, before closing pw).
					if status != http.StatusRequestTimeout || !strings.EqualFold(connHdr, "close") {
						_ = pw.Close()
						t.Fatalf("%s/%s: status=%d Connection=%q, want 408/close", method, writerKind, status, connHdr)
					}
					if elapsed > 200*time.Millisecond {
						_ = pw.Close()
						t.Fatalf("%s/%s: ServeHTTP took %v, want <= 200ms", method, writerKind, elapsed)
					}
					select {
					case <-readDone:
					default:
						_ = pw.Close()
						t.Fatalf("%s/%s: peek goroutine still active immediately after ServeHTTP returned", method, writerKind)
					}
					if tracker.inRead.Load() != 0 || tracker.closed.Load() != 1 || upstreamCalls.Load() != 0 {
						_ = pw.Close()
						t.Fatalf("%s/%s: inRead=%d closed=%d upstreamCalls=%d, want 0/1/0",
							method, writerKind, tracker.inRead.Load(), tracker.closed.Load(), upstreamCalls.Load())
					}
					_ = pw.Close()
				})
			}
		})
	}
}

type r7RecordingDeadlineWriter struct {
	dst   http.ResponseWriter
	calls atomic.Int32
	err   error
}

func (w *r7RecordingDeadlineWriter) Header() http.Header         { return w.dst.Header() }
func (w *r7RecordingDeadlineWriter) Write(p []byte) (int, error) { return w.dst.Write(p) }
func (w *r7RecordingDeadlineWriter) WriteHeader(code int)        { w.dst.WriteHeader(code) }
func (w *r7RecordingDeadlineWriter) Unwrap() http.ResponseWriter { return w.dst }
func (w *r7RecordingDeadlineWriter) SetReadDeadline(d time.Time) error {
	w.calls.Add(1)
	if w.err != nil {
		return w.err
	}
	return http.NewResponseController(w.dst).SetReadDeadline(d)
}

type r7SyntheticNoopDeadlineWriter struct {
	hdr           http.Header
	status        int
	deadlineCalls atomic.Int32
}

func (w *r7SyntheticNoopDeadlineWriter) Header() http.Header {
	if w.hdr == nil {
		w.hdr = make(http.Header)
	}
	return w.hdr
}

func (w *r7SyntheticNoopDeadlineWriter) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return len(p), nil
}

func (w *r7SyntheticNoopDeadlineWriter) WriteHeader(code int) { w.status = code }
func (w *r7SyntheticNoopDeadlineWriter) SetReadDeadline(time.Time) error {
	w.deadlineCalls.Add(1)
	return nil
}

func TestAirlockIssue3120R7SyntheticNoopSetReadDeadlineClosesBodyPromptly(t *testing.T) {
	t.Parallel()

	for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
		t.Run(method, func(t *testing.T) {
			t.Parallel()
			var upstreamCalls atomic.Int32
			h := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				upstreamCalls.Add(1)
				w.WriteHeader(http.StatusOK)
			}), AirlockConfig{
				Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
				Vault:    NewVault(VaultConfig{}),
			})

			pr, pw := io.Pipe()
			stopRelease := make(chan struct{})
			releaseDone := make(chan struct{})
			go func() {
				defer close(releaseDone)
				timer := time.NewTimer(250 * time.Millisecond)
				defer timer.Stop()
				select {
				case <-timer.C:
				case <-stopRelease:
				}
				_ = pw.Close()
			}()
			defer func() {
				close(stopRelease)
				<-releaseDone
			}()

			readDone := make(chan struct{})
			tracker := &r3ReadDoneTracker{ReadCloser: pr, postUnblockDelay: 20 * time.Millisecond, readDone: readDone}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
			defer cancel()
			req := httptest.NewRequest(method, "/v1/models", tracker).WithContext(ctx)
			req.ContentLength = -1

			nw := &r7SyntheticNoopDeadlineWriter{}
			start := time.Now()
			h.ServeHTTP(nw, req)
			elapsed := time.Since(start)

			if nw.status != http.StatusRequestTimeout || !strings.EqualFold(nw.Header().Get("Connection"), "close") {
				t.Fatalf("%s synthetic noop deadline: status=%d Connection=%q, want 408/close", method, nw.status, nw.Header().Get("Connection"))
			}
			if elapsed >= 150*time.Millisecond {
				t.Fatalf("%s synthetic noop deadline took %v (want < 150ms, must not wait for 250ms external pipe close)", method, elapsed)
			}
			select {
			case <-readDone:
			default:
				t.Fatalf("%s synthetic noop deadline: peek goroutine still active immediately after ServeHTTP return", method)
			}
			if nw.deadlineCalls.Load() != 0 || tracker.closed.Load() != 1 || tracker.inRead.Load() != 0 || upstreamCalls.Load() != 0 {
				t.Fatalf("%s synthetic noop deadline: deadlineCalls=%d closed=%d inRead=%d upstreamCalls=%d, want 0/1/0/0",
					method, nw.deadlineCalls.Load(), tracker.closed.Load(), tracker.inRead.Load(), upstreamCalls.Load())
			}
		})
	}
}

func TestAirlockIssue3120R9EmptyHTTP1AndHTTP2ReadOnlyNormalized(t *testing.T) {
	t.Parallel()

	type variant struct {
		name      string
		useHTTP2  bool
		wrapBody  bool
		wantProto int
	}
	variants := []variant{
		{"http1_unwrapped", false, false, 1},
		{"http1_wrapped_cl0", false, true, 1},
		{"http2_unwrapped_end_stream", true, false, 2},
		{"http2_wrapped_end_stream", true, true, 2},
	}

	for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
		t.Run(method, func(t *testing.T) {
			t.Parallel()
			for _, v := range variants {
				t.Run(v.name, func(t *testing.T) {
					t.Parallel()

					var upstreamCalls atomic.Int32
					var gotProtoMajor atomic.Int32
					var downstreamBodyOK atomic.Bool
					var origBodyPreserved atomic.Bool
					var readsStarted atomic.Int32
					var activeReads atomic.Int32
					var closedCount atomic.Int32

					airlock := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						upstreamCalls.Add(1)
						gotProtoMajor.Store(int32(r.ProtoMajor))
						downstreamBodyOK.Store(r.Body == http.NoBody && r.ContentLength == 0 && r.GetBody == nil)
						w.Header().Set("Content-Type", "application/json")
						w.WriteHeader(http.StatusOK)
						if r.Method != http.MethodHead {
							_, _ = io.WriteString(w, `{"ok":true}`)
						}
					}), AirlockConfig{
						Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
						Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
						Vault:    NewVault(VaultConfig{}),
					})

					srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						targetReq := r
						var tracker *r3ReadDoneTracker
						if v.wrapBody {
							tracker = &r3ReadDoneTracker{ReadCloser: r.Body}
							cp := *r
							cp.Body = tracker
							targetReq = &cp
						}
						origBody := targetReq.Body
						airlock.ServeHTTP(w, targetReq)
						origBodyPreserved.Store(targetReq.Body == origBody)
						if tracker != nil {
							readsStarted.Store(tracker.readsStarted.Load())
							activeReads.Store(tracker.inRead.Load())
							closedCount.Store(tracker.closed.Load())
						}
					}))
					srv.EnableHTTP2 = true
					srv.StartTLS()
					defer srv.Close()

					tr := srv.Client().Transport.(*http.Transport).Clone()
					if v.useHTTP2 {
						tr.ForceAttemptHTTP2 = true
					} else {
						tr.ForceAttemptHTTP2 = false
						tr.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
						if tr.TLSClientConfig != nil {
							tr.TLSClientConfig = tr.TLSClientConfig.Clone()
							tr.TLSClientConfig.NextProtos = []string{"http/1.1"}
						}
					}
					defer tr.CloseIdleConnections()
					client := &http.Client{Transport: tr}

					req, err := http.NewRequest(method, srv.URL+"/v1/models", nil)
					if err != nil {
						t.Fatalf("new req: %v", err)
					}
					resp, err := client.Do(req)
					if err != nil {
						t.Fatalf("client.Do: %v", err)
					}
					_, _ = io.ReadAll(resp.Body)
					_ = resp.Body.Close()

					if resp.StatusCode != http.StatusOK {
						t.Fatalf("%s/%s: status=%d, want 200", method, v.name, resp.StatusCode)
					}
					if int(gotProtoMajor.Load()) != v.wantProto {
						t.Fatalf("%s/%s: ProtoMajor=%d, want %d", method, v.name, gotProtoMajor.Load(), v.wantProto)
					}
					if !downstreamBodyOK.Load() || !origBodyPreserved.Load() || upstreamCalls.Load() != 1 {
						t.Fatalf("%s/%s: downstreamBodyOK=%v origPreserved=%v upstreamCalls=%d, want true/true/1",
							method, v.name, downstreamBodyOK.Load(), origBodyPreserved.Load(), upstreamCalls.Load())
					}
					if readsStarted.Load() != 0 || activeReads.Load() != 0 || closedCount.Load() != 0 {
						t.Fatalf("%s/%s: reads=%d active=%d closed=%d, want 0/0/0",
							method, v.name, readsStarted.Load(), activeReads.Load(), closedCount.Load())
					}
				})
			}
		})
	}

	t.Run("http2_nonempty_and_streaming_readonly_still_blocked_403", func(t *testing.T) {
		t.Parallel()
		var upstreamCalls atomic.Int32
		var readsStarted atomic.Int32
		airlock := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamCalls.Add(1)
			w.WriteHeader(http.StatusOK)
		}), AirlockConfig{
			Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:    NewVault(VaultConfig{}),
		})
		srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			tracker := &r3ReadDoneTracker{ReadCloser: r.Body}
			cp := *r
			cp.Body = tracker
			airlock.ServeHTTP(w, &cp)
			readsStarted.Add(tracker.readsStarted.Load())
		}))
		srv.EnableHTTP2 = true
		srv.StartTLS()
		defer srv.Close()

		tr := srv.Client().Transport.(*http.Transport).Clone()
		tr.ForceAttemptHTTP2 = true
		defer tr.CloseIdleConnections()
		client := &http.Client{Transport: tr}

		req, err := http.NewRequest(http.MethodGet, srv.URL+"/v1/models", strings.NewReader("secret"))
		if err != nil {
			t.Fatalf("new http2 nonempty GET: %v", err)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("http2 nonempty GET: %v", err)
		}
		_, _ = io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden || resp.ProtoMajor != 2 || upstreamCalls.Load() != 0 || readsStarted.Load() != 0 {
			t.Fatalf("http2 nonempty GET: status=%d proto=%d upstream=%d reads=%d, want 403/2/0/0",
				resp.StatusCode, resp.ProtoMajor, upstreamCalls.Load(), readsStarted.Load())
		}
	})
}

func TestAirlockIssue3120R9EarlyRejectionsSetConnectionCloseNoDrainDelay(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name       string
		method     string
		path       string
		extraHdr   string
		wantStatus int
	}{
		{"stalled_chunked_get_inference_405", http.MethodGet, "/v1/chat/completions", "", http.StatusMethodNotAllowed},
		{"stalled_chunked_post_bad_ct_415", http.MethodPost, "/v1/chat/completions", "Content-Type: text/plain\r\n", http.StatusUnsupportedMediaType},
		{"stalled_chunked_post_bad_ce_415", http.MethodPost, "/v1/chat/completions", "Content-Type: application/json\r\nContent-Encoding: gzip\r\n", http.StatusUnsupportedMediaType},
		{"stalled_chunked_post_unknown_403", http.MethodPost, "/v1/unknown", "Content-Type: application/json\r\n", http.StatusForbidden},
		{"stalled_chunked_get_models_403", http.MethodGet, "/v1/models", "", http.StatusForbidden},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			var upstreamCalls atomic.Int32
			var readsStarted atomic.Int32
			var activeReads atomic.Int32
			airlock := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				upstreamCalls.Add(1)
				w.WriteHeader(http.StatusOK)
			}), AirlockConfig{
				Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
				Vault:    NewVault(VaultConfig{}),
			})

			srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				tracker := &r3ReadDoneTracker{ReadCloser: r.Body}
				cp := *r
				cp.Body = tracker
				airlock.ServeHTTP(w, &cp)
				readsStarted.Store(tracker.readsStarted.Load())
				activeReads.Store(tracker.inRead.Load())
			}))
			srv.Config.ReadTimeout = 450 * time.Millisecond
			srv.Start()
			defer srv.Close()

			conn, err := net.DialTimeout("tcp", srv.Listener.Addr().String(), time.Second)
			if err != nil {
				t.Fatalf("dial: %v", err)
			}
			defer func() { _ = conn.Close() }()

			rawReq := fmt.Sprintf("%s %s HTTP/1.1\r\nHost: %s\r\n%sTransfer-Encoding: chunked\r\n\r\n",
				tc.method, tc.path, srv.Listener.Addr().String(), tc.extraHdr)
			start := time.Now()
			if _, err := io.WriteString(conn, rawReq); err != nil {
				t.Fatalf("write request: %v", err)
			}

			_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: tc.method})
			elapsed := time.Since(start)
			if err != nil {
				t.Fatalf("ReadResponse after %v: %v", elapsed, err)
			}
			_, _ = io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			_ = conn.Close()

			if resp.StatusCode != tc.wantStatus || !resp.Close {
				t.Fatalf("%s: status=%d resp.Close=%v (Connection=%q), want %d/true",
					tc.name, resp.StatusCode, resp.Close, resp.Header.Get("Connection"), tc.wantStatus)
			}
			if elapsed >= 100*time.Millisecond {
				t.Fatalf("%s: took %v (want < 100ms with 450ms server ReadTimeout and no peer EOF)", tc.name, elapsed)
			}
			if readsStarted.Load() != 0 || activeReads.Load() != 0 || upstreamCalls.Load() != 0 {
				t.Fatalf("%s: reads=%d active=%d upstream=%d, want 0/0/0",
					tc.name, readsStarted.Load(), activeReads.Load(), upstreamCalls.Load())
			}
		})
	}
}

func TestAirlockIssue3120R9ReverseProxyNoopCloseReaderPipePromptFailClosed(t *testing.T) {
	t.Parallel()

	targetURL, err := url.Parse("http://upstream.example.invalid")
	if err != nil {
		t.Fatalf("parse target: %v", err)
	}
	newRT := func(upstreamCalls *atomic.Int32, audit AuditSink) *AirlockRoundTripper {
		return NewAirlockRoundTripper(roundTripFunc(func(r *http.Request) (*http.Response, error) {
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
			Detector:  NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:    NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
			Vault:     NewVault(VaultConfig{}),
			AuditSink: audit,
		})
	}
	newRP := func(upstreamCalls *atomic.Int32) *httputil.ReverseProxy {
		return &httputil.ReverseProxy{
			Transport: newRT(upstreamCalls, nil),
			Rewrite:   func(pr *httputil.ProxyRequest) { pr.SetURL(targetURL) },
		}
	}

	for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
		t.Run(method, func(t *testing.T) {
			t.Parallel()

			// 1. Stalled io.Pipe with ContentLength=-1 through httputil.ReverseProxy
			// (wrapped in *httputil.noopCloseReader) must fail closed immediately
			// without spawning a peek read or waiting 280ms for external pipe EOF.
			var blockedCalls atomic.Int32
			rp := newRP(&blockedCalls)
			pr, pw := io.Pipe()
			closeTimer := time.AfterFunc(280*time.Millisecond, func() { _ = pw.Close() })
			defer func() {
				closeTimer.Stop()
				_ = pw.Close()
			}()

			tracker := &r3ReadDoneTracker{ReadCloser: pr}
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
			defer cancel()
			req := httptest.NewRequest(method, "http://proxy.local/v1/models", tracker).WithContext(ctx)
			rec := httptest.NewRecorder()
			start := time.Now()
			rp.ServeHTTP(rec, req)
			elapsed := time.Since(start)

			if rec.Code != http.StatusForbidden || elapsed >= 100*time.Millisecond {
				t.Fatalf("%s reverseproxy stalled pipe: status=%d elapsed=%v, want 403/<100ms", method, rec.Code, elapsed)
			}
			if tracker.readsStarted.Load() != 0 || tracker.inRead.Load() != 0 || blockedCalls.Load() != 0 {
				t.Fatalf("%s reverseproxy stalled pipe: reads=%d active=%d upstream=%d, want 0/0/0",
					method, tracker.readsStarted.Load(), tracker.inRead.Load(), blockedCalls.Load())
			}

			// 2. Normal empty read-only request (ContentLength==0) passes 200 OK.
			var okCalls atomic.Int32
			okRec := httptest.NewRecorder()
			newRP(&okCalls).ServeHTTP(okRec, httptest.NewRequest(method, "http://proxy.local/v1/models", nil))
			if okRec.Code != http.StatusOK || okCalls.Load() != 1 {
				t.Fatalf("%s reverseproxy empty: status=%d upstream=%d, want 200/1", method, okRec.Code, okCalls.Load())
			}

			// 3. Pre-canceled fixed-length CL=3 returns context.Canceled consistently
			// on AirlockRoundTripper with 0 reads, 1 close, and 0 audit records.
			var rtCalls atomic.Int32
			rtAudit := NewAuditStore(8)
			rt := newRT(&rtCalls, rtAudit)
			canceledCtx, cancelFn := context.WithCancel(context.Background())
			cancelFn()
			cl3Body := &r3ReadDoneTracker{ReadCloser: io.NopCloser(strings.NewReader("abc"))}
			cl3Req, _ := http.NewRequestWithContext(canceledCtx, method, "https://api.example.com/v1/models", cl3Body)
			cl3Req.ContentLength = 3
			if _, rtErr := rt.RoundTrip(cl3Req); !errors.Is(rtErr, context.Canceled) || cl3Body.readsStarted.Load() != 0 || cl3Body.closed.Load() != 1 || rtCalls.Load() != 0 || len(rtAudit.Recent(8)) != 0 {
				t.Fatalf("%s RT pre-canceled CL=3: err=%v reads=%d closed=%d calls=%d audits=%d",
					method, rtErr, cl3Body.readsStarted.Load(), cl3Body.closed.Load(), rtCalls.Load(), len(rtAudit.Recent(8)))
			}
		})
	}
}
