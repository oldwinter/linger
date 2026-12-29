package privacy

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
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
		name           string
		wrapKind       string
		preCancelCtx   bool
		wantStatus     int
		wantReadsStart int32 // -1 means >= 1
	}
	variants := []serverVariant{
		{"unwrapped_with_30ms_cleanup", "none", false, http.StatusRequestTimeout, -1},
		{"unwrapping_middleware_with_30ms_cleanup", "unwrap", false, http.StatusRequestTimeout, -1},
		{"opaque_wrapper_fail_closed_403_no_read", "opaque", false, http.StatusForbidden, 0},
		{"opaque_wrapper_precanceled_408_no_read", "opaque", true, http.StatusRequestTimeout, 0},
	}

	for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
		t.Run(method, func(t *testing.T) {
			t.Parallel()
			for _, v := range variants {
				t.Run(v.name, func(t *testing.T) {
					t.Parallel()

					var upstreamCalls atomic.Int32
					var handlerDurNs atomic.Int64
					readDone := make(chan struct{})
					var readsStarted atomic.Int32
					var activeReads atomic.Int32
					var readDoneAtReturn atomic.Bool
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
						start := time.Now()
						ctx, cancel := context.WithTimeout(r.Context(), 30*time.Millisecond)
						if v.preCancelCtx {
							cancel()
						} else {
							defer cancel()
						}
						tracker := &r3ReadDoneTracker{ReadCloser: r.Body, readDone: readDone}
						if v.wrapKind != "opaque" {
							tracker.postUnblockDelay = 30 * time.Millisecond
						}
						wrappedReq := r.WithContext(ctx)
						wrappedReq.Body = tracker
						targetW := w
						switch v.wrapKind {
						case "opaque":
							targetW = &r5OpaqueResponseWriter{dst: w}
						case "unwrap":
							targetW = &r6UnwrappingResponseWriter{dst: w}
						}
						airlock.ServeHTTP(targetW, wrappedReq)
						readsStarted.Store(tracker.readsStarted.Load())
						activeReads.Store(tracker.inRead.Load())
						syncClosed.Store(tracker.closed.Load())
						select {
						case <-readDone:
							readDoneAtReturn.Store(true)
						default:
						}
						handlerDurNs.Store(time.Since(start).Nanoseconds())
					}))
					defer srv.Close()

					conn, err := net.DialTimeout("tcp", srv.Listener.Addr().String(), time.Second)
					if err != nil {
						t.Fatalf("dial server: %v", err)
					}
					defer func() { _ = conn.Close() }()

					rawReq := fmt.Sprintf("%s /v1/models HTTP/1.1\r\nHost: %s\r\nTransfer-Encoding: chunked\r\n\r\n",
						method, srv.Listener.Addr().String())
					start := time.Now()
					if _, err := io.WriteString(conn, rawReq); err != nil {
						t.Fatalf("write headers: %v", err)
					}

					// Delay the chunked EOF well past the 30ms server deadline so any
					// synchronous server r.Body.Close() drain would stall for ~320ms.
					stopEOF := make(chan struct{})
					eofDone := make(chan struct{})
					go func() {
						defer close(eofDone)
						timer := time.NewTimer(350 * time.Millisecond)
						defer timer.Stop()
						select {
						case <-timer.C:
							_, _ = io.WriteString(conn, "0\r\n\r\n")
						case <-stopEOF:
						}
					}()
					defer func() {
						close(stopEOF)
						<-eofDone
					}()

					_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
					resp, readErr := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: method})
					elapsed := time.Since(start)
					if readErr != nil {
						t.Fatalf("HTTP/1.1 %s/%s ReadResponse error after %v: %v", method, v.name, elapsed, readErr)
					}
					_, _ = io.ReadAll(resp.Body)
					_ = resp.Body.Close()

					if resp.StatusCode != v.wantStatus {
						t.Fatalf("HTTP/1.1 %s/%s status=%d, want %d", method, v.name, resp.StatusCode, v.wantStatus)
					}
					if !resp.Close {
						t.Fatalf("HTTP/1.1 %s/%s resp.Close=false (Connection=%q), want true", method, v.name, resp.Header.Get("Connection"))
					}
					if elapsed >= 150*time.Millisecond {
						t.Fatalf("HTTP/1.1 %s/%s took %v (want < 150ms, well before 350ms EOF)", method, v.name, elapsed)
					}
					if hDur := time.Duration(handlerDurNs.Load()); hDur >= 150*time.Millisecond {
						t.Fatalf("HTTP/1.1 %s/%s ServeHTTP took %v (want < 150ms)", method, v.name, hDur)
					}
					if syncClosed.Load() != 0 {
						t.Fatalf("HTTP/1.1 %s/%s syncClosed=%d, want 0 (must not call synchronous r.Body.Close on net/http.Server)", method, v.name, syncClosed.Load())
					}
					if activeReads.Load() != 0 {
						t.Fatalf("HTTP/1.1 %s/%s activeReads=%d immediately at ServeHTTP return, want 0", method, v.name, activeReads.Load())
					}
					if v.wantReadsStart == 0 {
						if readsStarted.Load() != 0 {
							t.Fatalf("HTTP/1.1 %s/%s readsStarted=%d, want 0 (no peek goroutine behind opaque wrapper)", method, v.name, readsStarted.Load())
						}
					} else {
						if readsStarted.Load() < 1 || !readDoneAtReturn.Load() {
							t.Fatalf("HTTP/1.1 %s/%s readsStarted=%d readDoneAtReturn=%v, want >=1/true", method, v.name, readsStarted.Load(), readDoneAtReturn.Load())
						}
					}
					if upstreamCalls.Load() != 0 {
						t.Fatalf("HTTP/1.1 %s/%s upstreamCalls=%d, want 0", method, v.name, upstreamCalls.Load())
					}
					t.Logf("HTTP/1.1 %s/%s status=%d arrived in %v (handler=%v, resp.Close=%v, reads=%d, activeAtReturn=%d)",
						method, v.name, resp.StatusCode, elapsed, time.Duration(handlerDurNs.Load()), resp.Close, readsStarted.Load(), activeReads.Load())
				})
			}
		})
	}

	t.Run("normal_empty_readonly_behind_opaque_wrapper_returns_200", func(t *testing.T) {
		t.Parallel()
		for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
			var upstreamCalls atomic.Int32
			var observedZeroCL atomic.Int32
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
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Content-Length") == "0" && r.ContentLength == 0 {
					observedZeroCL.Add(1)
				}
				airlock.ServeHTTP(&r5OpaqueResponseWriter{dst: w}, r)
			}))
			defer srv.Close()

			for _, explicitZeroCL := range []bool{false, true} {
				conn, err := net.DialTimeout("tcp", srv.Listener.Addr().String(), time.Second)
				if err != nil {
					t.Fatalf("%s dial (zeroCL=%v): %v", method, explicitZeroCL, err)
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
					t.Fatalf("%s write wire request (zeroCL=%v): %v", method, explicitZeroCL, err)
				}
				_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
				resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: method})
				if err != nil {
					_ = conn.Close()
					t.Fatalf("%s empty behind opaque wrapper (zeroCL=%v): %v", method, explicitZeroCL, err)
				}
				_, _ = io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				_ = conn.Close()
				if resp.StatusCode != http.StatusOK {
					t.Fatalf("%s empty behind opaque wrapper (zeroCL=%v): status=%d, want 200", method, explicitZeroCL, resp.StatusCode)
				}
			}
			if upstreamCalls.Load() != 2 || observedZeroCL.Load() != 1 {
				t.Fatalf("%s empty behind opaque wrapper: upstreamCalls=%d observedZeroCL=%d, want 2/1",
					method, upstreamCalls.Load(), observedZeroCL.Load())
			}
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

type r7CyclicWriter struct {
	next http.ResponseWriter
}

func (w *r7CyclicWriter) Header() http.Header         { return make(http.Header) }
func (w *r7CyclicWriter) Write(p []byte) (int, error) { return len(p), nil }
func (w *r7CyclicWriter) WriteHeader(int)             {}
func (w *r7CyclicWriter) Unwrap() http.ResponseWriter { return w.next }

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

func TestAirlockIssue3120R7ReadDeadlineProbeNoMutationFailingServerAndSyntheticNoop(t *testing.T) {
	t.Parallel()

	t.Run("cyclic_unwrap_terminates_false", func(t *testing.T) {
		t.Parallel()
		a := &r7CyclicWriter{}
		b := &r7CyclicWriter{next: a}
		a.next = b
		if supportsReadDeadline(a) {
			t.Fatalf("cyclic Unwrap writer unexpectedly reported SetReadDeadline support")
		}
	})

	t.Run("zero_set_read_deadline_calls_on_non_timeout_chunked_readonly", func(t *testing.T) {
		t.Parallel()
		for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
			var upstreamCalls atomic.Int32
			var deadlineCalls atomic.Int32
			airlock := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				upstreamCalls.Add(1)
				w.WriteHeader(http.StatusOK)
			}), AirlockConfig{
				Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
				Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
				Vault:    NewVault(VaultConfig{}),
			})
			srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				rw := &r7RecordingDeadlineWriter{dst: w}
				airlock.ServeHTTP(rw, r)
				deadlineCalls.Add(rw.calls.Load())
			}))
			srv.Config.ReadTimeout = time.Second
			srv.Start()
			defer srv.Close()

			conn, err := net.DialTimeout("tcp", srv.Listener.Addr().String(), time.Second)
			if err != nil {
				t.Fatalf("%s dial: %v", method, err)
			}
			rawReq := fmt.Sprintf("%s /v1/models HTTP/1.1\r\nHost: %s\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n",
				method, srv.Listener.Addr().String())
			if _, err := io.WriteString(conn, rawReq); err != nil {
				_ = conn.Close()
				t.Fatalf("%s write: %v", method, err)
			}
			_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: method})
			if err != nil {
				_ = conn.Close()
				t.Fatalf("%s read response: %v", method, err)
			}
			_, _ = io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			_ = conn.Close()

			if resp.StatusCode != http.StatusOK || upstreamCalls.Load() != 1 || deadlineCalls.Load() != 0 {
				t.Fatalf("%s fast chunked EOF: status=%d upstreamCalls=%d deadlineCalls=%d, want 200/1/0",
					method, resp.StatusCode, upstreamCalls.Load(), deadlineCalls.Load())
			}
		}
	})

	t.Run("real_server_failing_set_read_deadline_still_joins_peek_before_return", func(t *testing.T) {
		t.Parallel()
		for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
			t.Run(method, func(t *testing.T) {
				t.Parallel()
				var upstreamCalls atomic.Int32
				var deadlineCalls atomic.Int32
				var activeReads atomic.Int32
				var syncClosed atomic.Int32
				var readDoneAtReturn atomic.Bool
				readDone := make(chan struct{})

				airlock := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					upstreamCalls.Add(1)
					w.WriteHeader(http.StatusOK)
				}), AirlockConfig{
					Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
					Policy:   NewPolicyEngine(makePolicyForMode(PolicyModeStrict)),
					Vault:    NewVault(VaultConfig{}),
				})
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					ctx, cancel := context.WithTimeout(r.Context(), 30*time.Millisecond)
					defer cancel()
					tracker := &r3ReadDoneTracker{ReadCloser: r.Body, postUnblockDelay: 20 * time.Millisecond, readDone: readDone}
					wrappedReq := r.WithContext(ctx)
					wrappedReq.Body = tracker
					rw := &r7RecordingDeadlineWriter{dst: w, err: errors.New("deadline failed")}
					airlock.ServeHTTP(rw, wrappedReq)
					deadlineCalls.Store(rw.calls.Load())
					activeReads.Store(tracker.inRead.Load())
					syncClosed.Store(tracker.closed.Load())
					select {
					case <-readDone:
						readDoneAtReturn.Store(true)
					default:
					}
				}))
				defer srv.Close()

				conn, err := net.DialTimeout("tcp", srv.Listener.Addr().String(), time.Second)
				if err != nil {
					t.Fatalf("dial: %v", err)
				}
				defer func() { _ = conn.Close() }()

				rawReq := fmt.Sprintf("%s /v1/models HTTP/1.1\r\nHost: %s\r\nTransfer-Encoding: chunked\r\n\r\n",
					method, srv.Listener.Addr().String())
				if _, err := io.WriteString(conn, rawReq); err != nil {
					t.Fatalf("write headers: %v", err)
				}
				go func() {
					time.Sleep(80 * time.Millisecond)
					_, _ = io.WriteString(conn, "0\r\n\r\n")
				}()

				_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
				resp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: method})
				if err != nil {
					t.Fatalf("ReadResponse: %v", err)
				}
				_, _ = io.ReadAll(resp.Body)
				_ = resp.Body.Close()

				if resp.StatusCode != http.StatusRequestTimeout || !resp.Close {
					t.Fatalf("%s failing SetReadDeadline: status=%d resp.Close=%v, want 408/true", method, resp.StatusCode, resp.Close)
				}
				if deadlineCalls.Load() != 1 || syncClosed.Load() != 1 || !readDoneAtReturn.Load() || activeReads.Load() != 0 || upstreamCalls.Load() != 0 {
					t.Fatalf("%s failing SetReadDeadline: deadlineCalls=%d syncClosed=%d readDoneAtReturn=%v activeReads=%d upstreamCalls=%d, want 1/1/true/0/0",
						method, deadlineCalls.Load(), syncClosed.Load(), readDoneAtReturn.Load(), activeReads.Load(), upstreamCalls.Load())
				}
			})
		}
	})

	t.Run("synthetic_noop_set_read_deadline_still_closes_body_promptly", func(t *testing.T) {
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
	})
}
