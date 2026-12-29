package privacy

import (
	"bufio"
	"context"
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
				airlock.ServeHTTP(&r5OpaqueResponseWriter{dst: w}, r)
			}))
			defer srv.Close()

			for _, explicitZeroCL := range []bool{false, true} {
				req, err := http.NewRequestWithContext(context.Background(), method, srv.URL+"/v1/models", http.NoBody)
				if err != nil {
					t.Fatalf("new req: %v", err)
				}
				if explicitZeroCL {
					req.Header.Set("Content-Length", "0")
				}
				resp, err := srv.Client().Do(req)
				if err != nil {
					t.Fatalf("%s empty behind opaque wrapper (zeroCL=%v): %v", method, explicitZeroCL, err)
				}
				_, _ = io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusOK {
					t.Fatalf("%s empty behind opaque wrapper (zeroCL=%v): status=%d, want 200", method, explicitZeroCL, resp.StatusCode)
				}
			}
			if upstreamCalls.Load() != 2 {
				t.Fatalf("%s empty behind opaque wrapper: upstreamCalls=%d, want 2", method, upstreamCalls.Load())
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
