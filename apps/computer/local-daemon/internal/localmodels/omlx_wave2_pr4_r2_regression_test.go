package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func newLoadedOMLXTestLibrary(t *testing.T, backend *OMLXBackend, modelID, piModel, baseURL string) *Library {
	t.Helper()
	lib := New(Options{
		StateDirectory: t.TempDir(),
		Backends:       []LocalModelBackend{backend},
	})
	t.Cleanup(lib.Close)
	lib.mu.Lock()
	lib.current = &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{
				ID:      modelID,
				PiModel: piModel,
				State:   "loaded",
				Endpoint: &wire.LocalModelEndpoint{
					BaseURL: strings.TrimSuffix(baseURL, "/") + "/v1",
				},
			},
		},
	}
	lib.mu.Unlock()
	return lib
}

func TestOM6R2F1BenchAdmissionTOCTOUBarrierAndForegroundPreemption(t *testing.T) {
	const (
		modelID = "qwen3-8b:4bit"
		piModel = "localmodels-library/qwen3-8b:4bit"
	)

	t.Run("pre_dispatch_barrier_foreground_chat_wins_without_blocking", func(t *testing.T) {
		var benchStartHits atomic.Int32
		var cancelHits atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0,"waiting":0,"prefilling":0,"generating":0}`))
			case "/admin/api/bench/start":
				_, _ = io.Copy(io.Discard, r.Body)
				benchStartHits.Add(1)
				w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
				_, _ = fmt.Fprint(w, `data: {"phase":"completed","progress":1,"prefill_tok_s":700,"decode_tok_s":62,"status":"completed"}`+"\n\n")
			case "/admin/api/bench/cancel":
				_, _ = io.Copy(io.Discard, r.Body)
				cancelHits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"cancelled":true}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		backend := newManagedTestOMLXBackend(t, srv)
		lib := newLoadedOMLXTestLibrary(t, backend, modelID, piModel, srv.URL)

		afterActivityReached := make(chan struct{})
		releaseAfterActivity := make(chan struct{})

		type benchOutcome struct {
			res OMLXBenchResult
			err error
		}
		benchDone := make(chan benchOutcome, 1)
		go func() {
			res, err := backend.StartBench(context.Background(), OMLXBenchStartRequest{ModelID: modelID}, OMLXBenchRunOptions{
				Library: lib,
				testAfterActivityProbe: func() {
					close(afterActivityReached)
					<-releaseAfterActivity
				},
			})
			benchDone <- benchOutcome{res: res, err: err}
		}()

		select {
		case <-afterActivityReached:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for StartBench to finish /admin/api/activity")
		}

		// Acquire a real foreground chat lease while StartBench is paused after
		// /admin/api/activity and before /admin/api/bench/start. Foreground chat
		// must succeed immediately without blocking on the parked benchmark.
		leaseDone := make(chan struct{})
		var (
			leased   string
			release  func()
			leaseErr error
		)
		go func() {
			defer close(leaseDone)
			leased, release, leaseErr = lib.AcquireUseCheckedWithError(piModel)
		}()

		select {
		case <-leaseDone:
		case <-time.After(2 * time.Second):
			close(releaseAfterActivity)
			t.Fatal("AcquireUseCheckedWithError blocked on parked benchmark reservation")
		}
		if leaseErr != nil || leased != piModel {
			close(releaseAfterActivity)
			t.Fatalf("AcquireUseCheckedWithError = (%q, %v), want (%q, nil)", leased, leaseErr, piModel)
		}
		if got := lib.ActiveInferenceLeaseCount(); got != 1 {
			release()
			close(releaseAfterActivity)
			t.Fatalf("ActiveInferenceLeaseCount = %d, want 1", got)
		}

		// Release the parked benchmark goroutine; it must deterministically abort
		// with busy_active_chat and dispatch ZERO upstream /admin/api/bench/start calls.
		close(releaseAfterActivity)
		var out benchOutcome
		select {
		case out = <-benchDone:
		case <-time.After(3 * time.Second):
			release()
			t.Fatal("StartBench did not exit promptly after foreground preemption")
		}
		if !errors.Is(out.err, ErrOMLXBusyActiveChat) {
			release()
			t.Fatalf("StartBench err = %v, want ErrOMLXBusyActiveChat", out.err)
		}
		if out.res.ErrorCode != OMLXDegradeReasonBusyActiveChat {
			release()
			t.Fatalf("StartBench error_code = %q, want %q", out.res.ErrorCode, OMLXDegradeReasonBusyActiveChat)
		}
		if got := benchStartHits.Load(); got != 0 {
			release()
			t.Fatalf("upstream /admin/api/bench/start hits = %d, want 0", got)
		}
		if got := cancelHits.Load(); got != 0 {
			release()
			t.Fatalf("unexpected upstream /admin/api/bench/cancel hits = %d, want 0", got)
		}
		if backend.HasActiveBench() {
			release()
			t.Fatal("exclusive bench slot must be released after preemption")
		}

		// Once foreground chat finishes, a new benchmark runs cleanly.
		release()
		if got := lib.ActiveInferenceLeaseCount(); got != 0 {
			t.Fatalf("ActiveInferenceLeaseCount after release = %d, want 0", got)
		}
		res2, err2 := backend.StartBench(context.Background(), OMLXBenchStartRequest{ModelID: modelID}, OMLXBenchRunOptions{
			Library: lib,
		})
		if err2 != nil || res2.Status != "completed" {
			t.Fatalf("retry StartBench after foreground release: res=%+v err=%v", res2, err2)
		}
		if got := benchStartHits.Load(); got != 1 {
			t.Fatalf("upstream /admin/api/bench/start hits after retry = %d, want 1", got)
		}
	})

	t.Run("in_flight_bench_preempted_immediately_by_foreground_chat", func(t *testing.T) {
		var cancelHits atomic.Int32
		streamOpened := make(chan struct{})
		var openOnce sync.Once

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0}`))
			case "/admin/api/bench/start":
				_, _ = io.Copy(io.Discard, r.Body)
				w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
				flusher, _ := w.(http.Flusher)
				_, _ = fmt.Fprint(w, `data: {"phase":"prefill","progress":0.2,"status":"running"}`+"\n\n")
				if flusher != nil {
					flusher.Flush()
				}
				<-r.Context().Done()
			case "/admin/api/bench/cancel":
				_, _ = io.Copy(io.Discard, r.Body)
				cancelHits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"cancelled":true}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		backend := newManagedTestOMLXBackend(t, srv)
		lib := newLoadedOMLXTestLibrary(t, backend, modelID, piModel, srv.URL)

		errCh := make(chan error, 1)
		go func() {
			_, err := backend.StartBench(context.Background(), OMLXBenchStartRequest{ModelID: modelID}, OMLXBenchRunOptions{
				Library: lib,
				OnStreamOpen: func(string) {
					openOnce.Do(func() { close(streamOpened) })
				},
			})
			errCh <- err
		}()

		select {
		case <-streamOpened:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for in-flight SSE bench stream")
		}

		leased, release, leaseErr := lib.AcquireUseCheckedWithError(piModel)
		if leaseErr != nil || leased != piModel {
			t.Fatalf("foreground AcquireUseCheckedWithError = (%q, %v)", leased, leaseErr)
		}
		defer release()

		select {
		case err := <-errCh:
			if !errors.Is(err, ErrOMLXBusyActiveChat) {
				t.Fatalf("in-flight bench err = %v, want ErrOMLXBusyActiveChat", err)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("in-flight bench did not abort promptly on foreground preemption")
		}
		if got := cancelHits.Load(); got != 1 {
			t.Fatalf("upstream /admin/api/bench/cancel hits = %d, want 1", got)
		}
		if backend.HasActiveBench() {
			t.Fatal("exclusive bench slot must be released after in-flight preemption")
		}
	})
}

func TestOM6R2F2HeaderTimeoutAndNonSSEParseFailureCancelBeforeSlotRelease(t *testing.T) {
	t.Run("header_timeout_cancels_once_before_slot_release_and_allows_retry", func(t *testing.T) {
		var startAttempt atomic.Int32
		var cancelHits atomic.Int32
		var slotHeldDuringCancel atomic.Bool
		unblockDelayedStart := make(chan struct{})
		defer close(unblockDelayedStart)

		var backend *OMLXBackend
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0}`))
			case "/admin/api/bench/start":
				_, _ = io.Copy(io.Discard, r.Body)
				if startAttempt.Add(1) == 1 {
					// Accept request body but stall before sending response headers
					// so ResponseHeaderTimeout fires while upstream holds the job.
					select {
					case <-r.Context().Done():
					case <-unblockDelayedStart:
					}
					return
				}
				w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
				_, _ = fmt.Fprint(w, `data: {"phase":"completed","progress":1,"prefill_tok_s":850,"decode_tok_s":72.5,"ttft_ms":79,"status":"completed"}`+"\n\n")
			case "/admin/api/bench/cancel":
				_, _ = io.Copy(io.Discard, r.Body)
				if backend != nil && backend.HasActiveBench() {
					slotHeldDuringCancel.Store(true)
				}
				cancelHits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"cancelled":true}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		backend = newManagedTestOMLXBackend(t, srv)

		res1, err1 := backend.StartBench(context.Background(), OMLXBenchStartRequest{ModelID: "qwen3-8b:4bit"}, OMLXBenchRunOptions{
			HeaderTimeout: 80 * time.Millisecond,
			CancelTimeout: time.Second,
		})
		if err1 == nil {
			t.Fatalf("expected header timeout error, got nil (res=%+v)", res1)
		}
		if res1.ErrorCode != "bench_timeout" {
			t.Fatalf("res1.ErrorCode = %q, want bench_timeout", res1.ErrorCode)
		}
		if got := cancelHits.Load(); got != 1 {
			t.Fatalf("header timeout cancel hits = %d, want strictly 1", got)
		}
		if !slotHeldDuringCancel.Load() {
			t.Fatal("exclusive bench slot was released before upstream /admin/api/bench/cancel completed")
		}
		if backend.HasActiveBench() {
			t.Fatal("exclusive bench slot must be released after StartBench returns")
		}

		// Subsequent benchmark must succeed cleanly.
		res2, err2 := backend.StartBench(context.Background(), OMLXBenchStartRequest{ModelID: "qwen3-8b:4bit"}, OMLXBenchRunOptions{})
		if err2 != nil || res2.Status != "completed" || res2.DecodeTokS != 72.5 {
			t.Fatalf("second StartBench after header timeout: res=%+v err=%v", res2, err2)
		}
		if backend.HasActiveBench() {
			t.Fatal("exclusive bench slot must be released after second StartBench")
		}
	})

	t.Run("non_sse_malformed_json_cancels_once_before_slot_release_and_allows_retry", func(t *testing.T) {
		var startAttempt atomic.Int32
		var cancelHits atomic.Int32
		var slotHeldDuringCancel atomic.Bool

		var backend *OMLXBackend
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0}`))
			case "/admin/api/bench/start":
				_, _ = io.Copy(io.Discard, r.Body)
				w.Header().Set("Content-Type", "application/json")
				if startAttempt.Add(1) == 1 {
					_, _ = w.Write([]byte(`{"phase":"broken"`))
					return
				}
				_, _ = w.Write([]byte(`{"phase":"completed","progress":1,"prefill_tok_s":780,"decode_tok_s":66.5,"ttft_ms":85,"status":"completed"}`))
			case "/admin/api/bench/cancel":
				_, _ = io.Copy(io.Discard, r.Body)
				if backend != nil && backend.HasActiveBench() {
					slotHeldDuringCancel.Store(true)
				}
				cancelHits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"cancelled":true}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		backend = newManagedTestOMLXBackend(t, srv)

		res1, err1 := backend.StartBench(context.Background(), OMLXBenchStartRequest{ModelID: "qwen3-8b:4bit"}, OMLXBenchRunOptions{
			CancelTimeout: time.Second,
		})
		if err1 == nil {
			t.Fatalf("expected non-SSE JSON parse error, got nil (res=%+v)", res1)
		}
		if res1.ErrorCode != "bench_parse_error" {
			t.Fatalf("res1.ErrorCode = %q, want bench_parse_error", res1.ErrorCode)
		}
		if got := cancelHits.Load(); got != 1 {
			t.Fatalf("malformed non-SSE JSON cancel hits = %d, want strictly 1", got)
		}
		if !slotHeldDuringCancel.Load() {
			t.Fatal("exclusive bench slot was released before upstream /admin/api/bench/cancel completed")
		}
		if backend.HasActiveBench() {
			t.Fatal("exclusive bench slot must be released after parse error returns")
		}

		res2, err2 := backend.StartBench(context.Background(), OMLXBenchStartRequest{ModelID: "qwen3-8b:4bit"}, OMLXBenchRunOptions{})
		if err2 != nil || res2.Status != "completed" || res2.DecodeTokS != 66.5 {
			t.Fatalf("second StartBench after parse failure: res=%+v err=%v", res2, err2)
		}
		if backend.HasActiveBench() {
			t.Fatal("exclusive bench slot must be released after second StartBench")
		}
	})

	t.Run("explicit_404_and_422_rejections_send_zero_cancels_and_release_slot", func(t *testing.T) {
		for _, rejectStatus := range []int{http.StatusNotFound, http.StatusUnprocessableEntity} {
			var cancelHits atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/admin/api/activity":
					w.WriteHeader(http.StatusNotFound)
				case "/admin/api/bench/start":
					_, _ = io.Copy(io.Discard, r.Body)
					w.WriteHeader(rejectStatus)
				case "/admin/api/bench/cancel":
					_, _ = io.Copy(io.Discard, r.Body)
					cancelHits.Add(1)
					w.WriteHeader(http.StatusOK)
				default:
					http.NotFound(w, r)
				}
			}))

			backend := newManagedTestOMLXBackend(t, srv)
			res, err := backend.StartBench(context.Background(), OMLXBenchStartRequest{ModelID: "qwen3-8b:4bit"}, OMLXBenchRunOptions{})
			srv.Close()
			if err != nil {
				t.Fatalf("status %d err = %v, want graceful nil", rejectStatus, err)
			}
			if res.Supported || res.Reason != OMLXDegradeReasonEndpointUnsupported {
				t.Fatalf("status %d res = %+v, want supported=false reason=%q", rejectStatus, res, OMLXDegradeReasonEndpointUnsupported)
			}
			if got := cancelHits.Load(); got != 0 {
				t.Fatalf("status %d triggered %d cancel calls, want 0", rejectStatus, got)
			}
			if backend.HasActiveBench() {
				t.Fatalf("status %d left bench slot held", rejectStatus)
			}
		}
	})
}

func TestOM6R2F3UsageQueryStrictAllowlistAndDuplicateKeyRejection(t *testing.T) {
	var upstreamHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/admin/api/usage" {
			http.NotFound(w, r)
			return
		}
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"window":"24h","total_requests":3,"total_prompt_tokens":120,"total_completion_tokens":40}`))
	}))
	defer srv.Close()

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		StandaloneBackend: newReadOnlyAttachedTestOMLXBackend(t, srv),
		HostPlatform:      "darwin",
		HostArch:          "arm64",
	})

	const secretParamValue = "SECRET_PROMPT_VALUE_SHOULD_NOT_ECHO"
	invalidQueries := []struct {
		name  string
		query string
	}{
		{"unknown_prompt_key", "window=24h&prompt=" + secretParamValue},
		{"unknown_only_key", "debug=1"},
		{"duplicate_limit", "limit=10&limit=20"},
		{"duplicate_window", "window=1h&window=24h"},
		{"duplicate_model_id", "model_id=qwen3-8b:4bit&model_id=llama3-8b:4bit"},
		{"malformed_percent_escape", "window=24h%ZZ"},
	}
	for _, tc := range invalidQueries {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/usage?"+tc.query, nil)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("query %q: status=%d body=%s, want 400", tc.query, rec.Code, rec.Body.String())
			}
			var env struct {
				OK    bool `json:"ok"`
				Error struct {
					Code    string `json:"code"`
					Message string `json:"message"`
				} `json:"error"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
				t.Fatalf("decode error envelope: %v", err)
			}
			if env.OK || env.Error.Code != "invalid_usage_query" {
				t.Fatalf("query %q: got code=%q, want invalid_usage_query", tc.query, env.Error.Code)
			}
			if strings.Contains(rec.Body.String(), secretParamValue) {
				t.Fatalf("query %q echoed secret query value in response: %s", tc.query, rec.Body.String())
			}
		})
	}
	if got := upstreamHits.Load(); got != 0 {
		t.Fatalf("invalid usage queries reached upstream %d times, want 0", got)
	}

	// Valid allowlisted combinations succeed normally.
	validQueries := []string{
		"",
		"?window=24h",
		"?window=7d&limit=25&model_id=qwen3-8b:4bit",
	}
	for _, qs := range validQueries {
		req := httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/usage"+qs, nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"supported":true`) {
			t.Fatalf("valid query %q: status=%d body=%s", qs, rec.Code, rec.Body.String())
		}
	}
	if got := upstreamHits.Load(); got != int32(len(validQueries)) {
		t.Fatalf("valid usage queries hit upstream %d times, want %d", got, len(validQueries))
	}
}

func TestOM6R3N1SupplementalForegroundChatBarrierAndIdempotentRelease(t *testing.T) {
	const modelID = "qwen3-8b:4bit"

	t.Run("pre_dispatch_barrier_enter_foreground_chat_wins_without_blocking", func(t *testing.T) {
		var benchStartHits atomic.Int32
		var cancelHits atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0,"waiting":0,"prefilling":0,"generating":0}`))
			case "/admin/api/bench/start":
				_, _ = io.Copy(io.Discard, r.Body)
				benchStartHits.Add(1)
				w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
				_, _ = fmt.Fprint(w, `data: {"phase":"completed","progress":1,"prefill_tok_s":740,"decode_tok_s":65.5,"status":"completed"}`+"\n\n")
			case "/admin/api/bench/cancel":
				_, _ = io.Copy(io.Discard, r.Body)
				cancelHits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"cancelled":true}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		backend := newManagedTestOMLXBackend(t, srv)
		// Deliberately no loaded model inference lease; tests supplemental foreground
		// chat coordination purely through Library.EnterForegroundChat() under Library.mu.
		lib := New(Options{
			StateDirectory: t.TempDir(),
			Backends:       []LocalModelBackend{backend},
		})
		t.Cleanup(lib.Close)

		afterActivityReached := make(chan struct{})
		releaseAfterActivity := make(chan struct{})

		type benchOutcome struct {
			res OMLXBenchResult
			err error
		}
		benchDone := make(chan benchOutcome, 1)
		go func() {
			res, err := backend.StartBench(context.Background(), OMLXBenchStartRequest{ModelID: modelID}, OMLXBenchRunOptions{
				Library: lib,
				testAfterActivityProbe: func() {
					close(afterActivityReached)
					<-releaseAfterActivity
				},
			})
			benchDone <- benchOutcome{res: res, err: err}
		}()

		select {
		case <-afterActivityReached:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for StartBench to complete /admin/api/activity")
		}

		// Enter a supplemental foreground chat session while StartBench is parked
		// right before commitOMLXBenchDispatch. Must return immediately without blocking.
		enterDone := make(chan func(), 1)
		go func() {
			enterDone <- lib.EnterForegroundChat()
		}()

		var releaseChat func()
		select {
		case releaseChat = <-enterDone:
		case <-time.After(2 * time.Second):
			close(releaseAfterActivity)
			t.Fatal("EnterForegroundChat blocked on parked benchmark reservation")
		}

		close(releaseAfterActivity)
		var out benchOutcome
		select {
		case out = <-benchDone:
		case <-time.After(3 * time.Second):
			releaseChat()
			t.Fatal("StartBench did not exit promptly after EnterForegroundChat preemption")
		}

		if !errors.Is(out.err, ErrOMLXBusyActiveChat) {
			releaseChat()
			t.Fatalf("StartBench err = %v, want ErrOMLXBusyActiveChat", out.err)
		}
		if out.res.ErrorCode != OMLXDegradeReasonBusyActiveChat {
			releaseChat()
			t.Fatalf("StartBench error_code = %q, want %q", out.res.ErrorCode, OMLXDegradeReasonBusyActiveChat)
		}
		if got := benchStartHits.Load(); got != 0 {
			releaseChat()
			t.Fatalf("upstream /admin/api/bench/start hits = %d, want 0", got)
		}
		if got := cancelHits.Load(); got != 0 {
			releaseChat()
			t.Fatalf("unexpected upstream /admin/api/bench/cancel hits = %d, want 0", got)
		}
		if backend.HasActiveBench() {
			releaseChat()
			t.Fatal("exclusive bench slot must be released after supplemental foreground chat preemption")
		}

		// Verify idempotent double-release does not underflow and subsequent bench succeeds.
		releaseChat()
		releaseChat()
		res2, err2 := backend.StartBench(context.Background(), OMLXBenchStartRequest{ModelID: modelID}, OMLXBenchRunOptions{
			Library: lib,
		})
		if err2 != nil || res2.Status != "completed" || res2.DecodeTokS != 65.5 {
			t.Fatalf("retry StartBench after EnterForegroundChat release: res=%+v err=%v", res2, err2)
		}
		if got := benchStartHits.Load(); got != 1 {
			t.Fatalf("upstream /admin/api/bench/start hits after retry = %d, want 1", got)
		}
	})

	t.Run("in_flight_bench_preempted_by_enter_foreground_chat", func(t *testing.T) {
		var cancelHits atomic.Int32
		streamOpened := make(chan struct{})
		var openOnce sync.Once

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0}`))
			case "/admin/api/bench/start":
				_, _ = io.Copy(io.Discard, r.Body)
				w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
				flusher, _ := w.(http.Flusher)
				_, _ = fmt.Fprint(w, `data: {"phase":"prefill","progress":0.3,"status":"running"}`+"\n\n")
				if flusher != nil {
					flusher.Flush()
				}
				<-r.Context().Done()
			case "/admin/api/bench/cancel":
				_, _ = io.Copy(io.Discard, r.Body)
				cancelHits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"cancelled":true}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		backend := newManagedTestOMLXBackend(t, srv)
		lib := New(Options{
			StateDirectory: t.TempDir(),
			Backends:       []LocalModelBackend{backend},
		})
		t.Cleanup(lib.Close)

		errCh := make(chan error, 1)
		go func() {
			_, err := backend.StartBench(context.Background(), OMLXBenchStartRequest{ModelID: modelID}, OMLXBenchRunOptions{
				Library: lib,
				OnStreamOpen: func(string) {
					openOnce.Do(func() { close(streamOpened) })
				},
			})
			errCh <- err
		}()

		select {
		case <-streamOpened:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for SSE bench stream open")
		}

		releaseChat := lib.EnterForegroundChat()
		defer releaseChat()

		select {
		case err := <-errCh:
			if !errors.Is(err, ErrOMLXBusyActiveChat) {
				t.Fatalf("in-flight bench err = %v, want ErrOMLXBusyActiveChat", err)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("in-flight bench did not abort promptly on EnterForegroundChat")
		}
		if got := cancelHits.Load(); got != 1 {
			t.Fatalf("upstream /admin/api/bench/cancel hits = %d, want 1", got)
		}
		if backend.HasActiveBench() {
			t.Fatal("exclusive bench slot must be released after in-flight preemption")
		}
	})
}

func TestRound2OverflowNaNAndNormalPrecision(t *testing.T) {
	normalCases := []struct {
		in   float64
		want float64
	}{
		{0, 0},
		{0.004, 0},
		{0.005, 0.01},
		{12.345, 12.35},
		{64.25, 64.25},
		{715.2, 715.2},
		{912.5, 912.5},
		{1e12, 1e12},
	}
	for _, tc := range normalCases {
		if got := round2(tc.in); got != tc.want {
			t.Fatalf("round2(%v) = %v, want %v", tc.in, got, tc.want)
		}
	}

	sanitizedZeroCases := []float64{
		math.Copysign(0, -1),
		-0.01,
		-42.5,
		math.NaN(),
		math.Inf(1),
		math.Inf(-1),
		math.MaxFloat64 / 100,
		math.MaxFloat64 / 10,
		1e308,
		math.MaxFloat64,
	}
	for _, in := range sanitizedZeroCases {
		got := round2(in)
		if math.IsNaN(got) || math.IsInf(got, 0) || got != 0 || math.Signbit(got) {
			t.Fatalf("round2(%v) = %v (signbit=%v), want +0", in, got, math.Signbit(got))
		}
		if _, err := json.Marshal(got); err != nil {
			t.Fatalf("json.Marshal(round2(%v)) failed: %v", in, err)
		}
	}
}

func TestParseOMLXBenchAndUsageExtremeFloatsAndNegativeRuns(t *testing.T) {
	t.Run("usage_1e308_returns_valid_non_empty_json_http_200", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/admin/api/usage" {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"window": "24h",
				"total_requests": 7,
				"total_prompt_tokens": 512,
				"total_completion_tokens": 128,
				"avg_prefill_tok_s": 1e308,
				"avg_decode_tok_s": 61.25,
				"avg_ttft_ms": 1e308,
				"models": [
					{"model_id":"qwen3-8b:4bit","requests":7,"prompt_tokens":512,"completion_tokens":128,"avg_prefill_tok_s":1e308,"avg_decode_tok_s":61.25,"avg_ttft_ms":1e308}
				],
				"buckets": [
					{"timestamp":"2026-12-30T00:00:00Z","model_id":"qwen3-8b:4bit","requests":7,"prompt_tokens":512,"completion_tokens":128,"avg_prefill_tok_s":1e308,"avg_decode_tok_s":61.25,"avg_ttft_ms":1e308}
				]
			}`))
		}))
		defer srv.Close()

		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			StandaloneBackend: newReadOnlyAttachedTestOMLXBackend(t, srv),
			HostPlatform:      "darwin",
			HostArch:          "arm64",
		})

		req := httptest.NewRequest(http.MethodGet, "/v1/local-models/omlx/usage?window=24h", nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%q, want 200", rec.Code, rec.Body.String())
		}
		if rec.Body.Len() == 0 {
			t.Fatal("handleOMLXUsage wrote 0-byte HTTP 200 body on 1e308 metric")
		}
		var env struct {
			OK   bool            `json:"ok"`
			Data OMLXUsageResult `json:"data"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
			t.Fatalf("decode usage JSON %q: %v", rec.Body.String(), err)
		}
		if !env.OK || !env.Data.Supported || env.Data.TotalRequests != 7 || env.Data.AvgDecodeTokS != 61.25 {
			t.Fatalf("unexpected usage envelope: %+v", env)
		}
		if env.Data.AvgPrefillTokS != 0 || env.Data.AvgTTFTMs != 0 {
			t.Fatalf("expected overflowed usage metrics sanitized to 0, got prefill=%v ttft=%v", env.Data.AvgPrefillTokS, env.Data.AvgTTFTMs)
		}

		// Direct defense-in-depth proof: buffered control response encoder never
		// commits HTTP 200 headers when JSON marshaling fails.
		badRec := httptest.NewRecorder()
		writeBufferedOMLXWave2ControlOK(badRec, map[string]any{"bad": math.Inf(1)})
		if badRec.Code != http.StatusInternalServerError || badRec.Body.Len() == 0 {
			t.Fatalf("expected 500 non-empty JSON error on unmarshalable payload, got status=%d body=%q", badRec.Code, badRec.Body.String())
		}
	})

	t.Run("bench_sse_ttft_s_1e304_encodes_cleanly_with_zero_cancels", func(t *testing.T) {
		var cancelHits atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0}`))
			case "/admin/api/bench/start":
				_, _ = io.Copy(io.Discard, r.Body)
				w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
				flusher, _ := w.(http.Flusher)
				_, _ = fmt.Fprint(w, `data: {"phase":"prefill","progress":0.5,"run":-3,"total_runs":-1,"ttft_s":1e304,"prefill_tok_s":1e308,"status":"running"}`+"\n\n")
				if flusher != nil {
					flusher.Flush()
				}
				_, _ = fmt.Fprint(w, `data: {"phase":"completed","progress":1.0,"run":2,"total_runs":2,"ttft_s":1e304,"decode_tok_s":68.4,"status":"completed"}`+"\n\n")
				if flusher != nil {
					flusher.Flush()
				}
			case "/admin/api/bench/cancel":
				_, _ = io.Copy(io.Discard, r.Body)
				cancelHits.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"cancelled":true}`))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		backend := newManagedTestOMLXBackend(t, srv)
		handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			StandaloneBackend: backend,
			HostPlatform:      "darwin",
			HostArch:          "arm64",
		})

		req := httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/bench/start", strings.NewReader(`{"model_id":"qwen3-8b:4bit","runs":2}`))
		req.Header.Set("Accept", "text/event-stream")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s, want 200", rec.Code, rec.Body.String())
		}
		body := rec.Body.String()
		if strings.Contains(body, "bench_stream_error") || strings.Contains(body, "event: error") {
			t.Fatalf("unexpected bench_stream_error on ttft_s=1e304 SSE: %s", body)
		}
		if !strings.Contains(body, "event: progress") || !strings.Contains(body, "event: done") {
			t.Fatalf("expected progress and done SSE frames, got: %s", body)
		}
		if got := cancelHits.Load(); got != 0 {
			t.Fatalf("cancelHits = %d, want 0", got)
		}

		var decodedEvents []OMLXBenchEvent
		for _, line := range strings.Split(body, "\n") {
			if after, ok := strings.CutPrefix(line, "data: "); ok {
				var ev OMLXBenchEvent
				if err := json.Unmarshal([]byte(after), &ev); err != nil {
					t.Fatalf("unmarshal SSE data frame %q: %v", after, err)
				}
				decodedEvents = append(decodedEvents, ev)
			}
		}
		if len(decodedEvents) != 2 {
			t.Fatalf("decoded SSE events = %d, want 2 (%+v)", len(decodedEvents), decodedEvents)
		}
		if decodedEvents[0].Run != 0 || decodedEvents[0].TotalRuns != 0 || decodedEvents[0].TTFTMs != 0 || decodedEvents[0].PrefillTokS != 0 {
			t.Fatalf("first event not sanitized: %+v", decodedEvents[0])
		}
		if decodedEvents[1].Status != "completed" || decodedEvents[1].DecodeTokS != 68.4 || decodedEvents[1].TTFTMs != 0 {
			t.Fatalf("second event unexpected: %+v", decodedEvents[1])
		}
	})

	t.Run("negative_run_and_total_runs_clamp_to_zero", func(t *testing.T) {
		now := time.Date(2026, 12, 30, 0, 0, 0, 0, time.UTC)
		for _, payload := range []string{
			`{"phase":"prefill","run":-3,"total_runs":-1,"status":"running"}`,
			`{"phase":"prefill","run":-3,"current_run":-2,"total_runs":-1,"runs":-4,"prompt_tokens":-16,"output_tokens":-8,"status":"running"}`,
		} {
			ev, err := ParseOMLXBenchEventPayload([]byte(payload), "bench-neg", OMLXBenchStartRequest{
				ModelID:      "qwen3-8b:4bit",
				PromptTokens: -32,
				OutputTokens: -16,
				Runs:         3,
			}, now)
			if err != nil {
				t.Fatalf("ParseOMLXBenchEventPayload(%s): %v", payload, err)
			}
			if ev.Run != 0 || ev.TotalRuns != 0 || ev.PromptTokens != 0 || ev.OutputTokens != 0 {
				t.Fatalf("negative counters leaked for %s: %+v", payload, ev)
			}
		}
	})
}
