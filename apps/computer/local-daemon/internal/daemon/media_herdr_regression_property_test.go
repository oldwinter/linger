package daemon

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"pgregory.net/rapid"
)

func propIsLoopbackHostSpec(requestHost string) bool {
	trimmed := strings.TrimSpace(requestHost)
	if trimmed == "" {
		return false
	}
	host, _, err := net.SplitHostPort(trimmed)
	if err != nil {
		host = trimmed
	}
	host = strings.TrimRight(strings.ToLower(strings.TrimSpace(host)), ".")
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(strings.TrimPrefix(strings.TrimSuffix(host, "]"), "["))
	return ip != nil && ip.IsLoopback()
}

// TestPropertyLocalMediaLoopbackHostAndOriginGuard_3f68fbe16 covers bug class
// "local-media-loopback-host-and-origin-guard" (commit 3f68fbe16).
func TestPropertyLocalMediaLoopbackHostAndOriginGuard_3f68fbe16(t *testing.T) {
	t.Run("IsLoopbackRequestHostClassification", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(rt *rapid.T) {
			kind := rapid.IntRange(0, 9).Draw(rt, "host_kind")
			var host string
			var want bool
			switch kind {
			case 0:
				// localhost case variations, trailing dots, optional port
				base := rapid.SampledFrom([]string{"localhost", "LOCALHOST", "LocalHost", "localhost.", "LOCALHOST.."}).Draw(rt, "lh")
				if rapid.Bool().Draw(rt, "port") {
					host = fmt.Sprintf("%s:%d", base, rapid.IntRange(1, 65535).Draw(rt, "p"))
				} else {
					host = base
				}
				want = true
			case 1:
				// IPv4 127.0.0.0/8 loopback with optional port
				a := rapid.IntRange(0, 255).Draw(rt, "a")
				b := rapid.IntRange(0, 255).Draw(rt, "b")
				c := rapid.IntRange(0, 255).Draw(rt, "c")
				ip := fmt.Sprintf("127.%d.%d.%d", a, b, c)
				if rapid.Bool().Draw(rt, "port") {
					host = fmt.Sprintf("%s:%d", ip, rapid.IntRange(1, 65535).Draw(rt, "p"))
				} else {
					host = ip
				}
				want = true
			case 2:
				// IPv6 ::1 with/without brackets and optional port
				host = rapid.SampledFrom([]string{"::1", "[::1]", "[::1]:8080", "[::1]:443", " [::1]:9000 "}).Draw(rt, "v6")
				want = true
			case 3:
				// Non-loopback IPv4 (first octet != 127)
				first := rapid.OneOf(rapid.IntRange(0, 126), rapid.IntRange(128, 255)).Draw(rt, "first")
				ip := fmt.Sprintf("%d.%d.%d.%d", first, rapid.IntRange(0, 255).Draw(rt, "b"), rapid.IntRange(0, 255).Draw(rt, "c"), rapid.IntRange(0, 255).Draw(rt, "d"))
				if rapid.Bool().Draw(rt, "port") {
					host = fmt.Sprintf("%s:%d", ip, rapid.IntRange(1, 65535).Draw(rt, "p"))
				} else {
					host = ip
				}
				want = false
			case 4:
				// DNS rebinding / lookalike hostnames
				host = rapid.SampledFrom([]string{
					"evil.example",
					"evil.example:8080",
					"localhost.evil.example",
					"evil-localhost",
					"127.0.0.1.nip.io:8080",
					"0.0.0.0:8080",
					"[::]:8080",
					"[fe80::1]:8080",
					"[2001:db8::1]",
				}).Draw(rt, "rebind")
				want = false
			case 5:
				// Empty / whitespace
				host = rapid.SampledFrom([]string{"", " ", "\t", "  \n "}).Draw(rt, "ws")
				want = false
			default:
				// Arbitrary generated strings checked against the spec oracle
				host = rapid.String().Draw(rt, "arb")
				want = propIsLoopbackHostSpec(host)
			}

			if got := isLoopbackRequestHost(host); got != want {
				rt.Fatalf("isLoopbackRequestHost(%q) = %v, want %v", host, got, want)
			}
		})
	})

	t.Run("HandlerRejectsBadHostAndAnyOriginBeforeAuth", func(t *testing.T) {
		t.Parallel()
		svc, err := NewLocalMediaService(LocalMediaOptions{
			BearerToken: "test-loopback-secret-token",
		})
		if err != nil {
			t.Fatalf("NewLocalMediaService: %v", err)
		}
		t.Cleanup(func() {
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			_ = svc.Close(ctx)
		})
		handler := svc.Handler()

		rapid.Check(t, func(rt *rapid.T) {
			scenario := rapid.IntRange(0, 3).Draw(rt, "scenario")
			req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18080/v1/local-media/models", nil)

			switch scenario {
			case 0:
				// Non-loopback Host must fail with 403 FORBIDDEN_HOST BEFORE auth (even with missing/bad token).
				badHost := rapid.OneOf(
					rapid.Just("evil.example:8080"),
					rapid.Just("localhost.attacker.test"),
					rapid.Just("192.168.1.5:18080"),
					rapid.Just("0.0.0.0:18080"),
					rapid.StringMatching(`[a-z]{3,10}\.[a-z]{2,6}:[0-9]{2,5}`),
				).Draw(rt, "bad_host")
				req.Host = badHost
				if rapid.Bool().Draw(rt, "also_origin") {
					req.Header.Set("Origin", "https://evil.example")
				}
				if rapid.Bool().Draw(rt, "has_valid_auth") {
					req.Header.Set("Authorization", "Bearer "+svc.BearerToken())
				}
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)
				if rec.Code != http.StatusForbidden {
					rt.Fatalf("non-loopback Host %q status = %d, want 403", badHost, rec.Code)
				}
				if !strings.Contains(rec.Body.String(), `"FORBIDDEN_HOST"`) {
					rt.Fatalf("non-loopback Host %q body = %s, want FORBIDDEN_HOST", badHost, rec.Body.String())
				}

			case 1:
				// Any non-empty Origin header on loopback Host must fail with 403 FORBIDDEN_ORIGIN BEFORE auth.
				req.Host = rapid.SampledFrom([]string{"127.0.0.1:18080", "localhost:18080", "[::1]:18080", ""}).Draw(rt, "good_host")
				origin := rapid.OneOf(
					rapid.Just("https://evil.example"),
					rapid.Just("http://127.0.0.1:18080"),
					rapid.Just("null"),
					rapid.StringMatching(`https://[a-z]{3,10}\.example`),
				).Draw(rt, "origin")
				req.Header.Set("Origin", origin)
				if rapid.Bool().Draw(rt, "has_valid_auth") {
					req.Header.Set("Authorization", "Bearer "+svc.BearerToken())
				}
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)
				if rec.Code != http.StatusForbidden {
					rt.Fatalf("Origin %q status = %d, want 403", origin, rec.Code)
				}
				if !strings.Contains(rec.Body.String(), `"FORBIDDEN_ORIGIN"`) {
					rt.Fatalf("Origin %q body = %s, want FORBIDDEN_ORIGIN", origin, rec.Body.String())
				}

			case 2:
				// Loopback Host + no Origin + invalid/missing auth -> 401 UNAUTHENTICATED.
				req.Host = rapid.SampledFrom([]string{"127.0.0.1:18080", "localhost:18080", "[::1]:18080"}).Draw(rt, "good_host")
				if rapid.Bool().Draw(rt, "wrong_token") {
					req.Header.Set("Authorization", "Bearer wrong-"+rapid.StringMatching(`[a-z0-9]{4,8}`).Draw(rt, "wt"))
				}
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)
				if rec.Code != http.StatusUnauthorized || !strings.Contains(rec.Body.String(), `"UNAUTHENTICATED"`) {
					rt.Fatalf("unauthenticated loopback request got status=%d body=%s, want 401 UNAUTHENTICATED", rec.Code, rec.Body.String())
				}

			default:
				// Loopback Host + no Origin + valid auth -> 200 OK.
				req.Host = rapid.SampledFrom([]string{"127.0.0.1:18080", "LOCALHOST.:18080", "[::1]:18080"}).Draw(rt, "good_host")
				req.Header.Set("Authorization", "Bearer "+svc.BearerToken())
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)
				if rec.Code != http.StatusOK {
					rt.Fatalf("valid loopback request got status=%d body=%s, want 200", rec.Code, rec.Body.String())
				}
			}
		})
	})
}

// TestPropertyLocalMediaJobCacheEvictionAndVideoCap_3f68fbe16 covers bug class
// "local-media-job-cache-eviction-and-video-cap" (commit 3f68fbe16).
func TestPropertyLocalMediaJobCacheEvictionAndVideoCap_3f68fbe16(t *testing.T) {
	t.Run("UpsertJobLockedPreservesActiveJobsAndOrderIntegrity", func(t *testing.T) {
		t.Parallel()
		statuses := []string{"queued", "running", "completed", "failed"}
		rapid.Check(t, func(rt *rapid.T) {
			svc := &LocalMediaService{
				jobs: make(map[string]LocalMediaJobRecord),
			}
			steps := rapid.IntRange(localMediaMaxCachedItems+5, localMediaMaxCachedItems+40).Draw(rt, "steps")
			nextNewID := 0

			for step := range steps {
				// Snapshot active (queued/running) and terminal counts before upsert.
				activeBefore := make(map[string]bool)
				terminalBefore := 0
				for id, rec := range svc.jobs {
					if rec.Status == "queued" || rec.Status == "running" {
						activeBefore[id] = true
					} else {
						terminalBefore++
					}
				}

				var jobID string
				isNew := true
				if len(svc.jobOrder) > 0 && rapid.IntRange(0, 4).Draw(rt, "update_existing") == 0 {
					jobID = svc.jobOrder[rapid.IntRange(0, len(svc.jobOrder)-1).Draw(rt, "existing_idx")]
					isNew = false
				} else {
					jobID = fmt.Sprintf("job_%04d", nextNewID)
					nextNewID++
				}
				status := rapid.SampledFrom(statuses).Draw(rt, "status")
				svc.upsertJobLocked(LocalMediaJobRecord{
					RequestID: jobID,
					Status:    status,
					Model:     "test-model",
				})

				// Invariant 1: len(jobs) == len(jobOrder) with unique IDs matching map keys.
				if len(svc.jobs) != len(svc.jobOrder) {
					rt.Fatalf("step %d: len(jobs)=%d != len(jobOrder)=%d", step, len(svc.jobs), len(svc.jobOrder))
				}
				seen := make(map[string]bool, len(svc.jobOrder))
				for _, id := range svc.jobOrder {
					if seen[id] {
						rt.Fatalf("step %d: duplicate ID %q in jobOrder", step, id)
					}
					seen[id] = true
					if _, ok := svc.jobs[id]; !ok {
						rt.Fatalf("step %d: jobOrder ID %q missing from jobs map", step, id)
					}
				}

				// Invariant 2: No previously active (queued/running) job was evicted.
				for activeID := range activeBefore {
					if _, ok := svc.jobs[activeID]; !ok {
						rt.Fatalf("step %d: active job %q was evicted (terminalBefore=%d)", step, activeID, terminalBefore)
					}
				}

				// Invariant 3: On a new job insertion that triggers eviction (len > cap),
				// all terminal jobs must have been evicted before leaving len > cap.
				if isNew && len(svc.jobOrder) > localMediaMaxCachedItems {
					for id, rec := range svc.jobs {
						if rec.Status != "queued" && rec.Status != "running" {
							rt.Fatalf("step %d: cache size %d > %d after new insert still contains terminal job %q (status=%s)",
								step, len(svc.jobOrder), localMediaMaxCachedItems, id, rec.Status)
						}
					}
				}
			}
		})
	})

	t.Run("ConcurrentHandleGenerateVideoRespectsPendingCap", func(t *testing.T) {
		t.Parallel()
		var releaseMu sync.Mutex
		releaseCh := make(chan struct{})
		mockWan := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			releaseMu.Lock()
			ch := releaseCh
			releaseMu.Unlock()
			select {
			case <-ch:
			case <-r.Context().Done():
				return
			}
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(testMP4Bytes)
		}))
		t.Cleanup(func() {
			releaseMu.Lock()
			select {
			case <-releaseCh:
			default:
				close(releaseCh)
			}
			releaseMu.Unlock()
			mockWan.Close()
		})

		rapid.Check(t, func(rt *rapid.T) {
			releaseMu.Lock()
			releaseCh = make(chan struct{})
			ch := releaseCh
			releaseMu.Unlock()

			maxPending := rapid.IntRange(1, 4).Draw(rt, "max_pending")
			extra := rapid.IntRange(1, 5).Draw(rt, "extra_requests")
			totalReqs := maxPending + extra

			wan, err := multimodal.NewWanVideoAdapter(multimodal.WanVideoConfig{
				BaseURL:    mockWan.URL,
				HTTPClient: mockWan.Client(),
			})
			if err != nil {
				rt.Fatalf("NewWanVideoAdapter: %v", err)
			}
			svc, err := NewLocalMediaService(LocalMediaOptions{
				WanVideo:            wan,
				MaxPendingVideoJobs: maxPending,
			})
			if err != nil {
				rt.Fatalf("NewLocalMediaService: %v", err)
			}

			var accepted atomic.Int32
			var busy atomic.Int32
			var other atomic.Int32
			var maxObservedPending atomic.Int32

			var wg sync.WaitGroup
			startBarrier := make(chan struct{})
			for i := range totalReqs {
				wg.Add(1)
				go func(idx int) {
					defer wg.Done()
					<-startBarrier
					body := fmt.Sprintf(`{"model":"wan2.1-t2v-1.3b","prompt":"clip %d"}`, idx)
					req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18080/v1/local-media/videos/generations", strings.NewReader(body))
					req.Header.Set("Content-Type", "application/json")
					rec := httptest.NewRecorder()
					svc.handleGenerateVideo(rec, req)

					svc.mu.Lock()
					p := int32(svc.pendingVideoJobs)
					svc.mu.Unlock()
					for {
						cur := maxObservedPending.Load()
						if p <= cur || maxObservedPending.CompareAndSwap(cur, p) {
							break
						}
					}

					switch rec.Code {
					case http.StatusAccepted:
						accepted.Add(1)
					case http.StatusTooManyRequests:
						if strings.Contains(rec.Body.String(), `"LOCAL_MEDIA_BUSY"`) {
							busy.Add(1)
						} else {
							other.Add(1)
						}
					default:
						other.Add(1)
					}
				}(i)
			}
			close(startBarrier)
			wg.Wait()

			close(ch)
			closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = svc.Close(closeCtx)
			cancel()

			if other.Load() != 0 {
				rt.Fatalf("unexpected non-202/429 responses: other=%d accepted=%d busy=%d", other.Load(), accepted.Load(), busy.Load())
			}
			if int(maxObservedPending.Load()) > maxPending {
				rt.Fatalf("pendingVideoJobs peaked at %d > maxPending=%d", maxObservedPending.Load(), maxPending)
			}
			if int(accepted.Load()) != maxPending || int(busy.Load()) != extra {
				rt.Fatalf("accepted=%d busy=%d, want accepted=%d busy=%d", accepted.Load(), busy.Load(), maxPending, extra)
			}
		})
	})
}

// TestPropertyLocalMediaMultipartAndBase64RequestBounds_3f68fbe16 covers bug class
// "local-media-multipart-and-base64-request-bounds" (commit 3f68fbe16).
func TestPropertyLocalMediaMultipartAndBase64RequestBounds_3f68fbe16(t *testing.T) {
	t.Run("MultipartPartCountCap", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(rt *rapid.T) {
			partCount := rapid.OneOf(
				rapid.IntRange(1, localMediaMaxMultipartParts),
				rapid.IntRange(localMediaMaxMultipartParts+1, localMediaMaxMultipartParts+16),
			).Draw(rt, "part_count")

			var buf bytes.Buffer
			mw := multipart.NewWriter(&buf)
			_ = mw.WriteField("prompt", "hello world")
			for i := 1; i < partCount; i++ {
				_ = mw.WriteField(fmt.Sprintf("extra_%d", i), "v")
			}
			_ = mw.Close()

			req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18080/v1/local-media/images/generations", &buf)
			req.Header.Set("Content-Type", mw.FormDataContentType())
			rec := httptest.NewRecorder()

			parsed, err := parseGenerateImageHTTPRequest(rec, req)
			if partCount > localMediaMaxMultipartParts {
				if err == nil {
					rt.Fatalf("expected error for %d multipart parts (> %d)", partCount, localMediaMaxMultipartParts)
				}
			} else {
				if err != nil {
					rt.Fatalf("unexpected error for %d multipart parts (<= %d): %v", partCount, localMediaMaxMultipartParts, err)
				}
				if parsed.Prompt != "hello world" {
					rt.Fatalf("parsed prompt = %q, want %q", parsed.Prompt, "hello world")
				}
			}
		})
	})

	t.Run("OversizedBase64RejectedBeforeDecoding", func(t *testing.T) {
		t.Parallel()
		// Pre-allocate ONE reusable invalid-base64 buffer to keep rapid fast under -race.
		// Choose lengths where DecodedLen(n) > MaxReferenceImageBytes+3 AND total JSON <= localMediaMaxJSONBodyBytes.
		minOversizedB64 := ((multimodal.MaxReferenceImageBytes+4)/3 + 2) * 4
		maxOversizedB64 := minOversizedB64 + 4096
		if maxOversizedB64+128 >= localMediaMaxJSONBodyBytes {
			t.Fatalf("unexpected size relationship: maxOversizedB64=%d maxJSON=%d", maxOversizedB64, localMediaMaxJSONBodyBytes)
		}
		invalidB64Buf := bytes.Repeat([]byte{'!'}, maxOversizedB64)
		var fullParseRuns int

		rapid.Check(t, func(rt *rapid.T) {
			b64Len := rapid.IntRange(minOversizedB64, maxOversizedB64).Draw(rt, "b64_len")
			if base64.StdEncoding.DecodedLen(b64Len) <= multimodal.MaxReferenceImageBytes+3 {
				b64Len += 8
			}
			// JSON-escaped whitespace around the base64 value so JSON syntax stays valid.
			padLeft := rapid.SampledFrom([]string{"", " ", "  ", `\t`}).Draw(rt, "pad_l")
			padRight := rapid.SampledFrom([]string{"", " ", `\t`, `\n`}).Draw(rt, "pad_r")

			if base64.StdEncoding.DecodedLen(b64Len) <= multimodal.MaxReferenceImageBytes+3 {
				rt.Fatalf("generated b64Len=%d did not exceed DecodedLen threshold", b64Len)
			}
			// Execute full 22 MiB HTTP JSON parse on a bounded sample of rapid draws to keep
			// -race runtime under 1s while still checking arbitrary lengths and padding.
			if fullParseRuns >= 2 {
				return
			}
			fullParseRuns++

			var body bytes.Buffer
			body.Grow(b64Len + 128)
			body.WriteString(`{"model":"flux2-klein-4b","prompt":"edit","reference_image_base64":"`)
			body.WriteString(padLeft)
			body.Write(invalidB64Buf[:b64Len])
			body.WriteString(padRight)
			body.WriteString(`"}`)

			req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18080/v1/local-media/images/generations", &body)
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()

			_, err := parseGenerateImageHTTPRequest(rec, req)
			if err == nil {
				rt.Fatalf("expected error for oversized base64 len=%d", b64Len)
			}
			// Because invalidB64Buf contains '!', seeing "exceeds size limit" (not "valid standard base64")
			// proves the size cap ran BEFORE base64 decoding.
			if !strings.Contains(err.Error(), "exceeds size limit") {
				rt.Fatalf("oversized base64 len=%d failed with %q, want size-limit error before decode", b64Len, err.Error())
			}
		})
	})
}

// TestPropertyHerdrBridgeWriteSemaphoreAndClosingGate_6b73e87b5 covers bug class
// "daemon-herdr-bridge-write-semaphore-and-closing-gate" (commit 6b73e87b5).
func TestPropertyHerdrBridgeWriteSemaphoreAndClosingGate_6b73e87b5(t *testing.T) {
	t.Run("SequentialAcquireReleaseAndIdempotentClosing", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(rt *rapid.T) {
			b := &herdrCoreAttachBridge{
				wsWriteSem: make(chan struct{}, 1),
				closing:    make(chan struct{}),
			}
			held := false
			closed := false

			steps := rapid.IntRange(10, 40).Draw(rt, "steps")
			for range steps {
				op := rapid.IntRange(0, 3).Draw(rt, "op")
				switch op {
				case 0, 1:
					if held {
						// Release before trying another sequential acquire to avoid single-goroutine self-deadlock.
						b.releaseWrite()
						held = false
					}
					ok := b.acquireWrite()
					if closed {
						if ok {
							rt.Fatalf("acquireWrite returned true after signalClosing")
						}
						if len(b.wsWriteSem) != 0 {
							rt.Fatalf("acquireWrite leaked wsWriteSem after signalClosing: len=%d", len(b.wsWriteSem))
						}
					} else {
						if !ok {
							rt.Fatalf("acquireWrite returned false before signalClosing")
						}
						if len(b.wsWriteSem) != 1 {
							rt.Fatalf("wsWriteSem len=%d while held, want 1", len(b.wsWriteSem))
						}
						held = true
					}
				case 2:
					if held {
						b.releaseWrite()
						held = false
						if len(b.wsWriteSem) != 0 {
							rt.Fatalf("wsWriteSem len=%d after releaseWrite, want 0", len(b.wsWriteSem))
						}
					}
				default:
					// signalClosing must be idempotent even when called repeatedly while held or idle.
					repeats := rapid.IntRange(1, 3).Draw(rt, "close_repeats")
					for range repeats {
						b.signalClosing()
					}
					closed = true
				}
			}
			if held {
				b.releaseWrite()
			}
			if len(b.wsWriteSem) != 0 {
				rt.Fatalf("wsWriteSem leaked at end of sequence: len=%d", len(b.wsWriteSem))
			}
			if closed && b.acquireWrite() {
				rt.Fatalf("final acquireWrite succeeded after signalClosing")
			}
			if len(b.wsWriteSem) != 0 {
				rt.Fatalf("wsWriteSem occupied after post-close acquireWrite: len=%d", len(b.wsWriteSem))
			}
		})
	})

	t.Run("ConcurrentWritersMutualExclusionAndClosingUnblock", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(rt *rapid.T) {
			b := &herdrCoreAttachBridge{
				wsWriteSem: make(chan struct{}, 1),
				closing:    make(chan struct{}),
			}
			writers := rapid.IntRange(2, 6).Draw(rt, "writers")
			closeAfter := rapid.IntRange(1, 5).Draw(rt, "close_after")

			var active atomic.Int32
			var maxActive atomic.Int32
			var acquires atomic.Int32
			var wg sync.WaitGroup
			var closeWG sync.WaitGroup

			for range writers {
				wg.Add(1)
				go func() {
					defer wg.Done()
					for range 20 {
						if !b.acquireWrite() {
							return
						}
						cur := active.Add(1)
						for {
							prev := maxActive.Load()
							if cur <= prev || maxActive.CompareAndSwap(prev, cur) {
								break
							}
						}
						if int(acquires.Add(1)) == closeAfter {
							closeWG.Add(1)
							go func() {
								defer closeWG.Done()
								b.signalClosing()
								b.signalClosing()
							}()
						}
						active.Add(-1)
						b.releaseWrite()
					}
				}()
			}
			closeWG.Add(1)
			go func() {
				defer closeWG.Done()
				b.signalClosing()
			}()
			wg.Wait()
			closeWG.Wait()
			// Ensure closing is guaranteed signaled even if all goroutines finished early.
			b.signalClosing()

			if maxActive.Load() > 1 {
				rt.Fatalf("wsWriteSem allowed %d concurrent writers, want <= 1", maxActive.Load())
			}
			if len(b.wsWriteSem) != 0 {
				rt.Fatalf("wsWriteSem leaked after concurrent shutdown: len=%d", len(b.wsWriteSem))
			}
			if b.acquireWrite() || len(b.wsWriteSem) != 0 {
				rt.Fatalf("acquireWrite succeeded or leaked after concurrent shutdown")
			}
		})
	})
}

type propMediaStubHerdrClient struct {
	HerdrCoreClient
	mu             sync.Mutex
	putCalls       int
	fileWriteCalls int
	lastWrite      herdrcore.FileWriteParams
	readResult     herdrcore.FileReadResult
}

func (c *propMediaStubHerdrClient) TerminalPut(context.Context, herdrcore.TerminalPutParams) (herdrcore.PutResult, error) {
	c.mu.Lock()
	c.putCalls++
	c.mu.Unlock()
	return herdrcore.PutResult{Path: "/tmp/ok", Bytes: 1}, nil
}

func (c *propMediaStubHerdrClient) FileRead(context.Context, herdrcore.FileReadParams) (herdrcore.FileReadResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.readResult, nil
}

func (c *propMediaStubHerdrClient) FileWrite(_ context.Context, params herdrcore.FileWriteParams) (herdrcore.FileResult, error) {
	c.mu.Lock()
	c.fileWriteCalls++
	c.lastWrite = params
	c.mu.Unlock()
	raw, _ := base64.StdEncoding.DecodeString(params.Data)
	return herdrcore.FileResult{Path: params.Path, Bytes: uint(len(raw))}, nil
}

func propValidPutFilenameSpec(name string) bool {
	if name == "" || len(name) > 255 || name == "." || name == ".." {
		return false
	}
	if strings.ContainsAny(name, `/\`) || strings.ContainsFunc(name, unicode.IsControl) {
		return false
	}
	return true
}

// TestPropertyHerdrCorePutFilenameAndBase64Cap_2a2764530 covers bug class
// "daemon-herdr-core-put-filename-and-base64-cap" (commit 2a2764530).
func TestPropertyHerdrCorePutFilenameAndBase64Cap_2a2764530(t *testing.T) {
	t.Run("ValidHerdrCorePutFilenameUniversalSpec", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(rt *rapid.T) {
			kind := rapid.IntRange(0, 8).Draw(rt, "name_kind")
			var name string
			switch kind {
			case 0:
				name = ""
			case 1:
				name = rapid.SampledFrom([]string{".", ".."}).Draw(rt, "dots")
			case 2:
				// Path traversal with slash or backslash
				sep := rapid.SampledFrom([]string{"/", `\`, "../", `..\`}).Draw(rt, "sep")
				name = rapid.StringMatching(`[a-z]{0,5}`).Draw(rt, "pre") + sep + rapid.StringMatching(`[a-z]{1,5}`).Draw(rt, "suf")
			case 3:
				// Control runes including NUL, LF, CR, DEL, C1 control
				ctrl := rapid.SampledFrom([]string{"\x00", "\x07", "\n", "\r", "\x1b", "\x7f", "\u0085"}).Draw(rt, "ctrl")
				name = "file" + ctrl + ".txt"
			case 4:
				// Exact 255 vs >255 byte boundary
				n := rapid.IntRange(250, 270).Draw(rt, "len")
				name = strings.Repeat("a", n)
			case 5:
				// Safe Unicode filename (non-ASCII via escapes)
				name = "\u6587\u6863-" + rapid.StringMatching(`[a-z0-9._-]{1,12}`).Draw(rt, "uni") + ".txt"
			default:
				name = rapid.String().Draw(rt, "arb")
			}

			got := validHerdrCorePutFilename(name)
			want := propValidPutFilenameSpec(name)
			if got != want {
				rt.Fatalf("validHerdrCorePutFilename(%q) = %v, want %v", name, got, want)
			}
		})
	})

	t.Run("Base64EncodedLenBoundAndOversizedRPCGuard", func(t *testing.T) {
		t.Parallel()
		// Pre-allocate ONE reusable invalid-base64 oversized buffer to keep rapid fast under -race.
		oversizedMax := herdrCoreMaxPutBase64Bytes + 1024
		oversizedInvalid := bytes.Repeat([]byte{'!'}, oversizedMax)
		var largeJSONRuns int

		rapid.Check(t, func(rt *rapid.T) {
			// Verify EncodedLen(n) <= herdrCoreMaxPutBase64Bytes for all raw lengths <= herdrCoreMaxPutBytes.
			rawLen := rapid.OneOf(
				rapid.IntRange(0, 64),
				rapid.IntRange(herdrCoreMaxPutBytes-16, herdrCoreMaxPutBytes),
				rapid.IntRange(0, herdrCoreMaxPutBytes),
			).Draw(rt, "raw_len")
			if encLen := base64.StdEncoding.EncodedLen(rawLen); encLen > herdrCoreMaxPutBase64Bytes {
				rt.Fatalf("EncodedLen(%d) = %d > herdrCoreMaxPutBase64Bytes (%d)", rawLen, encLen, herdrCoreMaxPutBase64Bytes)
			}

			stub := &propMediaStubHerdrClient{}
			d := &Daemon{herdrCore: stub}

			// Unsafe filename on herdrCorePut rejected before upstream RPC on every rapid iteration.
			badName := rapid.SampledFrom([]string{"", ".", "..", "../escape", `dir\file`, "bad\x00name", strings.Repeat("x", 256)}).Draw(rt, "bad_name")
			badNameArgs, _ := json.Marshal(map[string]any{
				"address":     "local/t1",
				"name":        badName,
				"data_base64": base64.StdEncoding.EncodeToString([]byte("hi")),
			})
			badNameRes := d.herdrCorePut(context.Background(), badNameArgs)
			if badNameRes["status"] != "invalid_arguments" {
				rt.Fatalf("herdrCorePut unsafe filename %q status = %v, want invalid_arguments", badName, badNameRes["status"])
			}

			// Run full 11.2 MiB JSON decode guard for both herdrCorePut and herdrCoreFileWrite across a bounded
			// sample of rapid-generated lengths and field names so -race runtime stays well under 1s.
			overLen := herdrCoreMaxPutBase64Bytes + rapid.IntRange(1, 1024).Draw(rt, "over_delta")
			field := rapid.SampledFrom([]string{"data_base64", "data"}).Draw(rt, "b64_field")
			if largeJSONRuns < 2 {
				largeJSONRuns++
				var putBuf bytes.Buffer
				putBuf.Grow(overLen + 96)
				putBuf.WriteString(`{"address":"local/t1","name":"safe.bin","`)
				putBuf.WriteString(field)
				putBuf.WriteString(`":"`)
				putBuf.Write(oversizedInvalid[:overLen])
				putBuf.WriteString(`"}`)
				putRes := d.herdrCorePut(context.Background(), putBuf.Bytes())
				if putRes["status"] != "invalid_arguments" {
					rt.Fatalf("herdrCorePut oversized(%d) status = %v, want invalid_arguments", overLen, putRes["status"])
				}

				var writeBuf bytes.Buffer
				writeBuf.Grow(overLen + 96)
				writeBuf.WriteString(`{"path":"/tmp/out.bin","`)
				writeBuf.WriteString(field)
				writeBuf.WriteString(`":"`)
				writeBuf.Write(oversizedInvalid[:overLen])
				writeBuf.WriteString(`"}`)
				writeRes := d.herdrCoreFileWrite(context.Background(), writeBuf.Bytes())
				if writeRes["status"] != "invalid_arguments" {
					rt.Fatalf("herdrCoreFileWrite oversized(%d) status = %v, want invalid_arguments", overLen, writeRes["status"])
				}
			}

			stub.mu.Lock()
			puts := stub.putCalls
			writes := stub.fileWriteCalls
			stub.mu.Unlock()
			if puts != 0 || writes != 0 {
				rt.Fatalf("upstream RPC called despite invalid/oversized payload: puts=%d writes=%d", puts, writes)
			}
		})
	})
}

// TestPropertyHerdrCoreFileEditPartialWindowGuard_2a2764530 covers bug class
// "daemon-herdr-core-file-edit-partial-window-guard" (commit 2a2764530).
func TestPropertyHerdrCoreFileEditPartialWindowGuard_2a2764530(t *testing.T) {
	rapid.Check(t, func(rt *rapid.T) {
		lines := rapid.OneOf(
			rapid.Just(uint(0)),
			rapid.UintRange(1, 500),
		).Draw(rt, "lines")
		var first, last uint
		if lines == 0 {
			first = rapid.UintRange(0, 10).Draw(rt, "first_zero")
			last = rapid.UintRange(0, 10).Draw(rt, "last_zero")
		} else {
			complete := rapid.Bool().Draw(rt, "complete_window")
			if complete {
				first = rapid.UintRange(0, 1).Draw(rt, "first_ok")
				last = rapid.UintRange(lines, lines+10).Draw(rt, "last_ok")
			} else {
				first = rapid.UintRange(0, lines+5).Draw(rt, "first_any")
				last = rapid.UintRange(0, lines+5).Draw(rt, "last_any")
			}
		}

		oldTok := "OLD_" + rapid.StringMatching(`[A-Z0-9]{2,6}`).Draw(rt, "old_tok")
		newTok := "NEW_" + rapid.StringMatching(`[A-Z0-9]{2,6}`).Draw(rt, "new_tok")
		content := fmt.Sprintf("header %s middle %s footer", oldTok, oldTok)

		stub := &propMediaStubHerdrClient{
			readResult: herdrcore.FileReadResult{
				Text:  content,
				Lines: lines,
				First: first,
				Last:  last,
			},
		}
		d := &Daemon{herdrCore: stub}
		args, _ := json.Marshal(map[string]any{
			"path":        "/tmp/file.txt",
			"old":         oldTok,
			"new":         newTok,
			"replace_all": true,
		})

		res := d.herdrCoreFileEdit(context.Background(), args)
		isPartial := lines > 0 && (first > 1 || last < lines)

		stub.mu.Lock()
		writes := stub.fileWriteCalls
		written := stub.lastWrite
		stub.mu.Unlock()

		if isPartial {
			if res["status"] != "conflict" {
				rt.Fatalf("partial window (lines=%d first=%d last=%d) status = %v, want conflict", lines, first, last, res["status"])
			}
			if writes != 0 {
				rt.Fatalf("partial window (lines=%d first=%d last=%d) invoked FileWrite %d times, want 0", lines, first, last, writes)
			}
			return
		}

		if res["status"] != nil {
			rt.Fatalf("complete window (lines=%d first=%d last=%d) returned error status %v", lines, first, last, res)
		}
		if writes != 1 {
			rt.Fatalf("complete window (lines=%d first=%d last=%d) FileWrite calls = %d, want 1", lines, first, last, writes)
		}
		decoded, err := base64.StdEncoding.DecodeString(written.Data)
		if err != nil {
			rt.Fatalf("decode FileWrite data: %v", err)
		}
		wantText := strings.ReplaceAll(content, oldTok, newTok)
		if string(decoded) != wantText {
			rt.Fatalf("FileWrite content = %q, want %q", string(decoded), wantText)
		}
	})
}

// TestPropertyHerdrCoreStreamReservationDrainAndModeGate_2a2764530 covers bug class
// "daemon-herdr-core-stream-reservation-drain-and-mode-gate" (commit 2a2764530).
func TestPropertyHerdrCoreStreamReservationDrainAndModeGate_2a2764530(t *testing.T) {
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, nil)))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	t.Run("SlotReservationsConflictsActiveCountAndCloseGen", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(rt *rapid.T) {
			d := &Daemon{
				herdrCoreStreams: make(map[string]*herdrCoreAttachBridge),
				herdrCoreStreamTarget: HerdrCoreStreamTarget{
					URL:         "ws://127.0.0.1:1/v1/runner-gateway/ws",
					BearerToken: "tok",
				},
			}
			d.herdrCoreStream.Store(true)

			model := make(map[string]*herdrCoreAttachBridge)
			var historical []*herdrCoreAttachBridge
			var histIDs []string
			var wantCloseGen uint64
			idCounter := 0

			steps := rapid.IntRange(10, 40).Draw(rt, "steps")
			for range steps {
				op := rapid.IntRange(0, 5).Draw(rt, "op")
				switch op {
				case 0:
					// Reserve a new nil slot (respecting cap).
					id := fmt.Sprintf("sess-%d", idCounter)
					idCounter++
					d.herdrCoreStreamsMu.Lock()
					if len(d.herdrCoreStreams) < herdrCoreStreamMaxSessions {
						d.herdrCoreStreams[id] = nil
						model[id] = nil
					}
					d.herdrCoreStreamsMu.Unlock()
				case 1:
					// Promote an existing nil reservation to a non-nil bridge (no live WS needed when testing map state).
					for id, b := range model {
						if b == nil {
							ctx, cancel := context.WithCancel(context.Background())
							bridge := &herdrCoreAttachBridge{
								daemon:     d,
								sessionID:  id,
								ctx:        ctx,
								cancel:     cancel,
								wsWriteSem: make(chan struct{}, 1),
								closing:    make(chan struct{}),
								closed:     true, // alreadyClosed so teardown won't touch nil ws
							}
							bridge.closedSent.Store(true)
							d.herdrCoreStreamsMu.Lock()
							d.herdrCoreStreams[id] = bridge
							d.herdrCoreStreamsMu.Unlock()
							model[id] = bridge
							historical = append(historical, bridge)
							histIDs = append(histIDs, id)
							break
						}
					}
				case 2:
					// Attempt duplicate attachHerdrCoreStream on any existing (reserved nil OR active non-nil) ID -> must return "conflict".
					for existingID := range model {
						args, _ := json.Marshal(map[string]any{
							"session_id":  existingID,
							"stream_path": "/v1/herdr-core/attach",
							"address":     "local/t1",
							"cols":        80,
							"rows":        24,
						})
						res := d.attachHerdrCoreStream(context.Background(), context.Background(), 1, args)
						if len(model) >= herdrCoreStreamMaxSessions {
							if res["status"] != "busy" {
								rt.Fatalf("full table attach status = %v, want busy", res["status"])
							}
						} else if res["status"] != "conflict" {
							rt.Fatalf("duplicate session_id %q (reserved=%v) status = %v, want conflict", existingID, model[existingID] == nil, res["status"])
						}
						break
					}
				case 3:
					// releaseHerdrCoreStreamReservation must only delete nil reservations, never non-nil bridges.
					for id, b := range model {
						d.releaseHerdrCoreStreamReservation(id)
						if b == nil {
							delete(model, id)
						}
						break
					}
				case 4:
					// unregisterHerdrCoreStream on a historical bridge (may already be removed or replaced).
					if len(historical) > 0 {
						idx := rapid.IntRange(0, len(historical)-1).Draw(rt, "hist_idx")
						id := histIDs[idx]
						b := historical[idx]
						d.unregisterHerdrCoreStream(id, b)
						if cur, ok := model[id]; ok && cur == b {
							delete(model, id)
						}
					}
				default:
					// closeHerdrCoreStreams must never panic on nil reservations and must bump closeGen.
					d.closeHerdrCoreStreams("prop_close")
					wantCloseGen++
					d.herdrCoreStreamsMu.Lock()
					gotGen := d.herdrCoreStreamsCloseGen
					d.herdrCoreStreamsMu.Unlock()
					if gotGen != wantCloseGen {
						rt.Fatalf("herdrCoreStreamsCloseGen = %d, want %d", gotGen, wantCloseGen)
					}
				}

				// Invariants after every step.
				d.herdrCoreStreamsMu.Lock()
				totalSlots := len(d.herdrCoreStreams)
				d.herdrCoreStreamsMu.Unlock()
				if totalSlots > herdrCoreStreamMaxSessions {
					rt.Fatalf("herdrCoreStreams size %d exceeded max %d", totalSlots, herdrCoreStreamMaxSessions)
				}
				wantActive := 0
				for _, b := range model {
					if b != nil {
						wantActive++
					}
				}
				if gotActive := d.ActiveHerdrCoreStreamCount(); gotActive != wantActive {
					rt.Fatalf("ActiveHerdrCoreStreamCount() = %d, want %d (totalSlots=%d)", gotActive, wantActive, totalSlots)
				}
			}

			// Verify cap enforcement at exactly herdrCoreStreamMaxSessions.
			d.herdrCoreStreamsMu.Lock()
			for len(d.herdrCoreStreams) < herdrCoreStreamMaxSessions {
				d.herdrCoreStreams[fmt.Sprintf("cap-%d", idCounter)] = nil
				idCounter++
			}
			d.herdrCoreStreamsMu.Unlock()
			capArgs, _ := json.Marshal(map[string]any{
				"session_id":  "over-cap",
				"stream_path": "/v1/herdr-core/attach",
				"address":     "local/t1",
				"cols":        80,
				"rows":        24,
			})
			if res := d.attachHerdrCoreStream(context.Background(), context.Background(), 1, capArgs); res["status"] != "busy" {
				rt.Fatalf("attach at max sessions returned %+v, want busy", res)
			}
			d.herdrCoreStreamsMu.Lock()
			if len(d.herdrCoreStreams) != herdrCoreStreamMaxSessions {
				d.herdrCoreStreamsMu.Unlock()
				rt.Fatalf("cap enforcement changed slot count to %d", len(d.herdrCoreStreams))
			}
			d.herdrCoreStreamsMu.Unlock()
		})
	})

	t.Run("AttachGateBlocksPTYDeliveryUntilClosedAndPutRejectsUnsafeNames", func(t *testing.T) {
		t.Parallel()
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		serverConns := make(chan *websocket.Conn, 1)
		wsSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			c, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			serverConns <- c
		}))
		t.Cleanup(wsSrv.Close)

		// Verify attachGate blocks pumpPTYToWS until switchMode clears and closes attachGate.
		hcSrv := newFakeHerdrCoreServer(t)
		hcSrv.terminals["local/t1"] = herdrcore.Terminal{
			Address: "local/t1",
			State:   herdrcore.TerminalStateLive,
			Cols:    80,
			Rows:    24,
		}
		attachSess, err := hcSrv.client().AttachWithOptions(context.Background(), herdrcore.TerminalAttachParams{
			Terminal: "local/t1",
			Cols:     80,
			Rows:     24,
		}, herdrcore.AttachOptions{ManualCredit: true})
		if err != nil {
			t.Fatalf("AttachWithOptions: %v", err)
		}
		t.Cleanup(func() { _ = attachSess.Close() })

		clientWS, resp, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(wsSrv.URL, "http"), nil)
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if err != nil {
			t.Fatalf("dial ws: %v", err)
		}
		t.Cleanup(func() { _ = clientWS.Close() })
		serverWS := <-serverConns
		t.Cleanup(func() { _ = serverWS.Close() })

		stub := &propMediaStubHerdrClient{}
		d := &Daemon{herdrCore: stub}
		bridgeCtx, bridgeCancel := context.WithCancel(context.Background())
		t.Cleanup(bridgeCancel)

		gate := make(chan struct{})
		bridge := &herdrCoreAttachBridge{
			daemon:     d,
			sessionID:  "sess-gate",
			address:    "local/t1",
			ws:         clientWS,
			ctx:        bridgeCtx,
			cancel:     bridgeCancel,
			wsWriteSem: make(chan struct{}, 1),
			closing:    make(chan struct{}),
			attach:     attachSess,
			attachGate: gate,
		}

		// Verify currentAttachAndGate returns non-nil gate while open.
		gotSess, gotGate := bridge.currentAttachAndGate()
		if gotSess != attachSess || gotGate != gate {
			t.Fatalf("currentAttachAndGate() = (%p, %p), want (%p, %p)", gotSess, gotGate, attachSess, gate)
		}

		// Read from serverWS in a dedicated goroutine because gorilla/websocket permanently
		// fails a connection after a read-deadline timeout.
		type wsFrame struct {
			msgType int
			data    []byte
		}
		frames := make(chan wsFrame, 8)
		readerDone := make(chan struct{})
		go func() {
			defer close(readerDone)
			for {
				mt, data, readErr := serverWS.ReadMessage()
				if readErr != nil {
					return
				}
				frames <- wsFrame{msgType: mt, data: data}
			}
		}()

		// Start pumpPTYToWS and enqueue PTY data while gate is open: no binary frame may arrive yet.
		pumpDone := make(chan struct{})
		go func() {
			defer close(pumpDone)
			bridge.pumpPTYToWS()
		}()
		t.Cleanup(func() {
			bridgeCancel()
			_ = attachSess.Close()
			_ = serverWS.Close()
			<-pumpDone
			<-readerDone
		})

		latest := hcSrv.latestAttach()
		if err := latest.Conn.sendFrame(herdrcore.FrameData, []byte("GATED_PAYLOAD")); err != nil {
			t.Fatalf("sendFrame: %v", err)
		}

		// While gate is open, serverWS must NOT receive the binary PTY payload.
		select {
		case f := <-frames:
			t.Fatalf("PTY data delivered ahead of mode-switch gate close: type=%d data=%q", f.msgType, string(f.data))
		case <-time.After(40 * time.Millisecond):
		}

		// Simulate switchMode clearing and closing attachGate after sending the attached ack.
		bridge.mu.Lock()
		bridge.attachGate = nil
		bridge.mu.Unlock()
		close(gate)

		select {
		case f := <-frames:
			if f.msgType != websocket.BinaryMessage || string(f.data) != "GATED_PAYLOAD" {
				t.Fatalf("unexpected gated PTY payload after gate closed: type=%d data=%q", f.msgType, string(f.data))
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for gated PTY payload after attachGate closed")
		}

		// Stop pump before exercising handlePutControl on a fresh WebSocket.
		bridgeCancel()
		_ = attachSess.Close()
		_ = serverWS.Close()
		<-pumpDone
		<-readerDone

		// Re-open fresh WS for rapid handlePutControl checks on unsafe filenames.
		putClientWS, putResp, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(wsSrv.URL, "http"), nil)
		if putResp != nil && putResp.Body != nil {
			_ = putResp.Body.Close()
		}
		if err != nil {
			t.Fatalf("dial put ws: %v", err)
		}
		t.Cleanup(func() { _ = putClientWS.Close() })
		putServerWS := <-serverConns
		t.Cleanup(func() { _ = putServerWS.Close() })

		putBridge := &herdrCoreAttachBridge{
			daemon:     d,
			sessionID:  "sess-put",
			address:    "local/t1",
			ws:         putClientWS,
			ctx:        context.Background(),
			cancel:     func() {},
			wsWriteSem: make(chan struct{}, 1),
			closing:    make(chan struct{}),
		}
		validB64 := base64.StdEncoding.EncodeToString([]byte("ok"))

		rapid.Check(t, func(rt *rapid.T) {
			unsafeName := rapid.OneOf(
				rapid.Just(""),
				rapid.Just("   "),
				rapid.Just("."),
				rapid.Just(".."),
				rapid.Just("../secret"),
				rapid.Just(`a\b`),
				rapid.Just("foo/bar"),
				rapid.Just("bad\x00file"),
				rapid.Just("bad\nfile"),
				rapid.Just(strings.Repeat("a", 256)),
				rapid.String().Filter(func(s string) bool {
					return !validHerdrCorePutFilename(strings.TrimSpace(s))
				}),
			).Draw(rt, "unsafe_name")

			stub.mu.Lock()
			putsBefore := stub.putCalls
			stub.mu.Unlock()

			putBridge.handlePutControl(unsafeName, validB64)

			_ = putServerWS.SetReadDeadline(time.Now().Add(time.Second))
			_, msg, readErr := putServerWS.ReadMessage()
			if readErr != nil {
				rt.Fatalf("read put_result: %v", readErr)
			}
			var res map[string]any
			if err := json.Unmarshal(msg, &res); err != nil {
				rt.Fatalf("unmarshal put_result: %v", err)
			}
			if res["type"] != "put_result" || res["ok"] != false {
				rt.Fatalf("handlePutControl(%q) sent %+v, want put_result ok=false", unsafeName, res)
			}
			stub.mu.Lock()
			putsAfter := stub.putCalls
			stub.mu.Unlock()
			if putsAfter != putsBefore {
				rt.Fatalf("handlePutControl(%q) called TerminalPut despite invalid filename", unsafeName)
			}
		})
	})
}
