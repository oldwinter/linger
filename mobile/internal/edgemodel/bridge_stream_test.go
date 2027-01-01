package edgemodel_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
)

func TestBridgeStreamText_IncrementalOpenAISSEAndUnixSocket(t *testing.T) {
	t.Parallel()

	chunk1Observed := make(chan struct{})
	allowChunk2 := make(chan struct{})
	var sawStreamFlag atomic.Bool
	var sawAcceptHeader atomic.Value

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			http.NotFound(w, r)
			return
		}
		sawAcceptHeader.Store(r.Header.Get("Accept"))
		var payload struct {
			Model  string   `json:"model"`
			Stream bool     `json:"stream"`
			Stop   []string `json:"stop"`
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		sawStreamFlag.Store(payload.Stream)

		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		flusher, ok := w.(http.Flusher)
		if !ok {
			t.Error("expected http.Flusher")
			return
		}

		// Emit SSE comment, metadata lines, and first token immediately.
		_, _ = fmt.Fprint(w, ": loopback heartbeat\r\nid: 1\r\nretry: 500\r\n")
		_, _ = fmt.Fprint(w, "data: {\"model\":\"qwen2.5-1.5b\",\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"Offline \"}}]}\r\n\r\n")
		flusher.Flush()

		// Block until client callback proves incremental delivery before EOF.
		select {
		case <-chunk1Observed:
		case <-r.Context().Done():
			return
		}
		select {
		case <-allowChunk2:
		case <-r.Context().Done():
			return
		}

		// Multi-line JSON SSE event + CRLF framing + final [DONE].
		_, _ = fmt.Fprint(w, "data: {\n")
		_, _ = fmt.Fprint(w, "data: \"model\":\"qwen2.5-1.5b\",\n")
		_, _ = fmt.Fprint(w, "data: \"choices\":[{\"delta\":{\"content\":\"ready.\"},\"finish_reason\":\"stop\"}]\n")
		_, _ = fmt.Fprint(w, "data: }\n\n")
		_, _ = fmt.Fprint(w, "data: [DONE]\r\n\r\n")
		flusher.Flush()
	}))
	defer srv.Close()

	eng, err := edgemodel.NewLocalBridgeEngine(edgemodel.BackendMLXSwift, srv.URL)
	if err != nil {
		t.Fatalf("NewLocalBridgeEngine: %v", err)
	}
	defer eng.Close()

	var deltas []edgemodel.TextStreamDelta
	resp, err := eng.StreamText(context.Background(), edgemodel.TextRequest{
		Model:        edgemodel.ModelEdgeChat15B,
		SystemPrompt: "Be concise.",
		Prompt:       "Status?",
	}, func(d edgemodel.TextStreamDelta) error {
		deltas = append(deltas, d)
		if len(deltas) == 1 {
			if d.Delta != "Offline " || d.Done {
				t.Errorf("unexpected first delta: %+v", d)
			}
			close(chunk1Observed)
			close(allowChunk2)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("StreamText failed: %v", err)
	}
	if !sawStreamFlag.Load() {
		t.Fatal("expected stream:true in request body")
	}
	if gotAccept, _ := sawAcceptHeader.Load().(string); !strings.Contains(gotAccept, "text/event-stream") {
		t.Fatalf("expected Accept header to include text/event-stream, got %q", gotAccept)
	}
	if resp.Text != "Offline ready." || resp.Model != "qwen2.5-1.5b" || resp.Backend != edgemodel.BackendMLXSwift {
		t.Fatalf("unexpected StreamText response: %+v", resp)
	}
	if len(deltas) != 3 || deltas[0].Delta != "Offline " || deltas[1].Delta != "ready." || !deltas[2].Done || deltas[2].FinishReason != "stop" {
		t.Fatalf("unexpected incremental delta sequence: %+v", deltas)
	}

	// Verify unix:// App Group socket streaming with Bearer authentication.
	sockDir, err := os.MkdirTemp("/tmp", "le-sse-*")
	if err != nil {
		sockDir = t.TempDir()
	} else {
		t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	}
	sockPath := filepath.Join(sockDir, "edge.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	defer ln.Close()

	const token = "unix-stream-secret-42"
	unixSrv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer "+token {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, "data: {\"model\":\"apple-fm\",\"choices\":[{\"delta\":{\"content\":\"Unix IPC OK\"}}]}\n\ndata: [DONE]\n")
		}),
	}
	go func() { _ = unixSrv.Serve(ln) }()
	defer unixSrv.Close()

	unixEng, err := edgemodel.NewLocalBridgeEngineWithToken(edgemodel.BackendAppleFM, "unix://"+sockPath, token)
	if err != nil {
		t.Fatalf("NewLocalBridgeEngineWithToken(unix): %v", err)
	}
	defer unixEng.Close()

	var unixText strings.Builder
	unixResp, err := unixEng.StreamText(context.Background(), edgemodel.TextRequest{
		Model:  edgemodel.ModelTinyText05B,
		Prompt: "ping",
	}, func(d edgemodel.TextStreamDelta) error {
		unixText.WriteString(d.Delta)
		return nil
	})
	if err != nil {
		t.Fatalf("unix StreamText: %v", err)
	}
	if unixResp.Text != "Unix IPC OK" || unixText.String() != "Unix IPC OK" {
		t.Fatalf("unexpected unix stream result: resp=%+v got=%q", unixResp, unixText.String())
	}
}

func TestBridgeStreamText_BoundedPerLine256KiBCapAndTotalCap(t *testing.T) {
	t.Parallel()

	t.Run("Exact256KiBLineSucceedsAnd256KiBPlusOneFailsImmediately", func(t *testing.T) {
		t.Parallel()
		var mode atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/models":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "llama_cpp",
					"data": []map[string]any{
						{"id": string(edgemodel.ModelEdgeChat15B), "memory_mb": 512, "status": "loaded"},
					},
				})
				return
			case "/v1/chat/completions":
			default:
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, _ := w.(http.Flusher)

			switch mode.Load() {
			case 0:
				// Build an SSE comment line of exact MaxBridgeSSELineBytes (256 KiB) followed by \r\n.
				exactComment := ":" + strings.Repeat("a", edgemodel.MaxBridgeSSELineBytes-1) + "\r\n"
				_, _ = w.Write([]byte(exactComment))
				_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"bounded-ok\"}}]}\r\n\r\ndata: [DONE]\r\n\r\n")
				if flusher != nil {
					flusher.Flush()
				}
			case 1:
				// 256 KiB + 1 byte without a newline -> must fail closed with ErrBridgeSSELineTooLarge.
				overLine := "data: " + strings.Repeat("x", edgemodel.MaxBridgeSSELineBytes-5)
				_, _ = w.Write([]byte(overLine))
				if flusher != nil {
					flusher.Flush()
				}
			case 2:
				// Runaway multi-megabyte single line without newline -> must stop early without OOM.
				chunk := bytes.Repeat([]byte("R"), 32*1024)
				for i := 0; i < 64; i++ {
					if _, wErr := w.Write(chunk); wErr != nil {
						return
					}
					if flusher != nil {
						flusher.Flush()
					}
				}
			}
		}))
		defer srv.Close()

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:     true,
			Backend:     "auto",
			BridgeURL:   srv.URL,
			MaxMemoryMB: 1024,
		})
		if st := em.ProbeBridge(context.Background()); !st.BridgeReachable {
			t.Fatalf("expected reachable bridge: %+v", st)
		}

		// Mode 0: exact 256 KiB line passes.
		resp, err := em.StreamText(context.Background(), edgemodel.TextRequest{
			Model:  edgemodel.ModelEdgeChat15B,
			Prompt: "check exact cap",
		}, nil)
		if err != nil || resp.Text != "bounded-ok" {
			t.Fatalf("expected exact 256 KiB line to pass, got resp=%+v err=%v", resp, err)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected 0 reserved bytes after stream, got %d", got)
		}

		// Mode 1: 256 KiB + 1 byte fails with ErrBridgeSSELineTooLarge and releases lease.
		mode.Store(1)
		_, err = em.StreamText(context.Background(), edgemodel.TextRequest{
			Model:  edgemodel.ModelEdgeChat15B,
			Prompt: "check +1 cap",
		}, nil)
		if !errors.Is(err, edgemodel.ErrBridgeSSELineTooLarge) {
			t.Fatalf("expected ErrBridgeSSELineTooLarge on 256KiB+1 line, got %v", err)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("leaked reserved bytes after oversized SSE line: %d", got)
		}

		// Mode 2: multi-MiB runaway line aborts cleanly with ErrBridgeSSELineTooLarge.
		mode.Store(2)
		_, err = em.StreamText(context.Background(), edgemodel.TextRequest{
			Model:  edgemodel.ModelEdgeChat15B,
			Prompt: "check runaway cap",
		}, nil)
		if !errors.Is(err, edgemodel.ErrBridgeSSELineTooLarge) {
			t.Fatalf("expected ErrBridgeSSELineTooLarge on runaway stream, got %v", err)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("leaked reserved bytes after runaway SSE line: %d", got)
		}
	})

	t.Run("CumulativeTotalBytesCapBlocksEndlessShortLines", func(t *testing.T) {
		t.Parallel()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			line := []byte(": " + strings.Repeat("p", 4096) + "\n")
			for i := 0; i < 2200; i++ {
				if _, err := w.Write(line); err != nil {
					return
				}
			}
		}))
		defer srv.Close()

		eng, err := edgemodel.NewLocalBridgeEngine(edgemodel.BackendLlamaCpp, srv.URL)
		if err != nil {
			t.Fatalf("NewLocalBridgeEngine: %v", err)
		}
		defer eng.Close()

		_, err = eng.StreamText(context.Background(), edgemodel.TextRequest{
			Model:  edgemodel.ModelTinyText05B,
			Prompt: "flood",
		}, nil)
		if !errors.Is(err, edgemodel.ErrBridgeSSEResponseTooLarge) {
			t.Fatalf("expected ErrBridgeSSEResponseTooLarge, got %v", err)
		}
	})
}

func TestBridgeStreamText_TruncatedMissingDoneAndInBandErrorsAlwaysFail(t *testing.T) {
	t.Parallel()
	const secret = "sse-inband-secret-token-777"

	cases := []struct {
		name      string
		handler   func(w http.ResponseWriter)
		wantIsErr error
		noLeak    string
	}{
		{
			name: "EmptyEOFWithoutDone",
			handler: func(w http.ResponseWriter) {
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
			},
			wantIsErr: edgemodel.ErrBridgeSSEIncomplete,
		},
		{
			name: "ValidChunksWithFinishReasonStopButMissingDoneOnDrop",
			handler: func(w http.ResponseWriter) {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"Partial answer\"}}]}\n\n")
				_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
				// Connection closes here WITHOUT "data: [DONE]".
			},
			wantIsErr: edgemodel.ErrBridgeSSEIncomplete,
		},
		{
			name: "TruncatedMidJSONBeforeEOF",
			handler: func(w http.ResponseWriter) {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\n")
				_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"trunc")
			},
			wantIsErr: edgemodel.ErrBridgeSSEIncomplete,
		},
		{
			name: "AbruptTCPCloseMidChunkedStream",
			handler: func(w http.ResponseWriter) {
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
				if f, ok := w.(http.Flusher); ok {
					_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"half\"}}]}\n\n")
					f.Flush()
				}
				if hj, ok := w.(http.Hijacker); ok {
					conn, _, err := hj.Hijack()
					if err == nil {
						_ = conn.Close()
					}
				}
			},
			wantIsErr: edgemodel.ErrBridgeSSEIncomplete,
		},
		{
			name: "InBandSSEErrorFrameScrubsBearerToken",
			handler: func(w http.ResponseWriter) {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"starting \"}}]}\n\n")
				_, _ = fmt.Fprintf(w, "event: error\ndata: {\"error\":{\"code\":\"thermal_abort\",\"message\":\"aborted auth %s\"}}\n\n", secret)
			},
			wantIsErr: edgemodel.ErrBridgeStreamAborted,
			noLeak:    secret,
		},
		{
			name: "DoneWithWhitespaceOnlyContentFailsEmptyCompletion",
			handler: func(w http.ResponseWriter) {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"   \"}}]}\n\ndata: [DONE]\n\n")
			},
			wantIsErr: edgemodel.ErrBridgeEmptyCompletion,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/models":
					_ = json.NewEncoder(w).Encode(map[string]any{
						"backend": "mlx_swift",
						"data": []map[string]any{
							{"id": string(edgemodel.ModelEdgeChat15B), "memory_mb": 640, "status": "loaded"},
						},
					})
					return
				case "/v1/chat/completions":
					tc.handler(w)
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()

			em := edgemodel.New(config.EdgeAIPreferences{
				Enabled:     true,
				Backend:     "auto",
				BridgeURL:   srv.URL,
				MaxMemoryMB: 1024,
			})
			if err := em.SetBridgeBearerToken(secret); err != nil {
				t.Fatalf("SetBridgeBearerToken: %v", err)
			}
			_ = em.ProbeBridge(context.Background())

			_, err := em.StreamText(context.Background(), edgemodel.TextRequest{
				Model:  edgemodel.ModelEdgeChat15B,
				Prompt: "test truncation",
			}, nil)
			if err == nil {
				t.Fatalf("expected non-nil error for %s, got nil", tc.name)
			}
			if !errors.Is(err, tc.wantIsErr) {
				t.Fatalf("expected error wrapping %v, got %v", tc.wantIsErr, err)
			}
			if tc.noLeak != "" && strings.Contains(err.Error(), tc.noLeak) {
				t.Fatalf("bearer token leaked in error string: %q", err.Error())
			}
			if got := em.ReservedMemoryBytes(); got != 0 {
				t.Fatalf("expected 0 reserved bytes after error, got %d", got)
			}
		})
	}
}

func TestEdgeModelStreamText_MidStreamCancelAndZeroReservationLeakUnderRace(t *testing.T) {
	t.Parallel()

	firstDeltaReady := make(chan struct{})
	serverSawCancel := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"backend": "mlx_swift",
				"data": []map[string]any{
					{"id": string(edgemodel.ModelEdgeChat15B), "memory_mb": 650, "status": "ready"},
					{"id": string(edgemodel.ModelTinyText05B), "memory_mb": 480, "status": "ready"},
				},
			})
		case "/v1/chat/completions":
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, _ := w.(http.Flusher)
			_, _ = fmt.Fprint(w, "data: {\"model\":\"edge-chat-1.5b\",\"choices\":[{\"delta\":{\"content\":\"First \"}}]}\n\n")
			if flusher != nil {
				flusher.Flush()
			}
			// Hold stream open until client cancels context mid-stream.
			<-r.Context().Done()
			close(serverSawCancel)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	em := edgemodel.New(config.EdgeAIPreferences{
		Enabled:     true,
		Backend:     "auto",
		BridgeURL:   srv.URL,
		MaxMemoryMB: 1024,
	})
	em.SetTelemetryProvider(fixedTelemetry{tel: edgemodel.DeviceTelemetry{
		BatteryPercent:    90,
		AvailableMemoryMB: 4096,
		Thermal:           edgemodel.ThermalNominal,
	}})
	if st := em.ProbeBridge(context.Background()); !st.BridgeReachable {
		t.Fatalf("expected reachable bridge: %+v", st)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	errCh := make(chan error, 1)
	var once sync.Once
	go func() {
		_, err := em.StreamText(ctx, edgemodel.TextRequest{
			Model:  edgemodel.ModelEdgeChat15B,
			Prompt: "long running stream",
		}, func(d edgemodel.TextStreamDelta) error {
			if d.Delta != "" {
				once.Do(func() { close(firstDeltaReady) })
			}
			return nil
		})
		errCh <- err
	}()

	<-firstDeltaReady

	// While ModelEdgeChat15B (650 MB) is actively streaming, its lease is charged
	// in ReservedMemoryBytes and blocks loading ModelTinyText05B (650 + 480 > 1024 MB).
	const wantLeaseBytes = 650 * 1024 * 1024
	if got := em.ReservedMemoryBytes(); got != wantLeaseBytes {
		t.Fatalf("expected %d reserved bytes mid-stream, got %d", wantLeaseBytes, got)
	}
	if loadErr := em.LoadModel(edgemodel.ModelTinyText05B); !errors.Is(loadErr, edgemodel.ErrMemoryBudgetExceeded) {
		t.Fatalf("expected cumulative memory cap to block concurrent load during active stream, got %v", loadErr)
	}

	// Cancel context mid-stream: request cancels, body closes, and reservation drops to 0.
	cancel()

	select {
	case err := <-errCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled from mid-stream cancellation, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for StreamText to exit after context cancellation")
	}

	if got := em.ReservedMemoryBytes(); got != 0 {
		t.Fatalf("leaked inFlightLeases bytes after mid-stream cancel: %d", got)
	}

	select {
	case <-serverSawCancel:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream HTTP handler did not observe request cancellation")
	}

	// Subsequent load of ModelTinyText05B succeeds now that the stream lease was released.
	if err := em.LoadModel(edgemodel.ModelTinyText05B); err != nil {
		t.Fatalf("expected LoadModel to succeed after stream lease release, got %v", err)
	}
	_ = em.UnloadModel(edgemodel.ModelTinyText05B)

	// Concurrent race storm across StreamText completions, mid-stream cancels,
	// callback aborts, and missing-[DONE] drops: 0 leaked bytes at quiescence.
	var reqSeq atomic.Int64
	stormSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"backend": "llama_cpp",
				"data": []map[string]any{
					{"id": string(edgemodel.ModelTinyText05B), "memory_mb": 300, "status": "ready"},
					{"id": string(edgemodel.ModelEdgeChat15B), "memory_mb": 500, "status": "ready"},
				},
			})
			return
		case "/v1/chat/completions":
		default:
			http.NotFound(w, r)
			return
		}
		n := reqSeq.Add(1)
		switch n % 4 {
		case 0:
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"tok1 \"}}]}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"tok2\"}}]}\n\ndata: [DONE]\n\n")
		case 1:
			// Truncated without [DONE].
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"cut\"}}]}\n\n")
		case 2:
			// Slow stream cancelled by caller.
			w.Header().Set("Content-Type", "text/event-stream")
			if f, ok := w.(http.Flusher); ok {
				_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"wait\"}}]}\n\n")
				f.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-time.After(150 * time.Millisecond):
			}
		default:
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"busy","message":"runner busy"}}`))
		}
	}))
	defer stormSrv.Close()

	emStorm := edgemodel.New(config.EdgeAIPreferences{
		Enabled:     true,
		Backend:     "auto",
		BridgeURL:   stormSrv.URL,
		MaxMemoryMB: 1024,
	})
	emStorm.SetTelemetryProvider(fixedTelemetry{tel: edgemodel.DeviceTelemetry{
		BatteryPercent:    95,
		AvailableMemoryMB: 4096,
		Thermal:           edgemodel.ThermalNominal,
	}})
	_ = emStorm.ProbeBridge(context.Background())

	var wg sync.WaitGroup
	errAbort := errors.New("caller callback stop")
	for g := 0; g < 24; g++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for iter := 0; iter < 6; iter++ {
				cCtx, cCancel := context.WithTimeout(context.Background(), 35*time.Millisecond)
				model := edgemodel.ModelTinyText05B
				if (worker+iter)%2 == 1 {
					model = edgemodel.ModelEdgeChat15B
				}
				_, _ = emStorm.StreamText(cCtx, edgemodel.TextRequest{
					Model:  model,
					Prompt: "race storm",
				}, func(d edgemodel.TextStreamDelta) error {
					if worker%5 == 0 && d.Delta != "" {
						return errAbort
					}
					return nil
				})
				cCancel()
			}
		}(g)
	}
	wg.Wait()

	if got := emStorm.ReservedMemoryBytes(); got != 0 {
		t.Fatalf("expected 0 reserved bytes after concurrent stream race storm, got %d", got)
	}
}

func TestBridgeStreamText_Non2xxScrubsBearerTokenAndNeverHangsOnOpenErrorBody(t *testing.T) {
	t.Parallel()
	const secretToken = "bridge-secret-bearer-token-999111"

	releaseHandlers := make(chan struct{})
	defer close(releaseHandlers)

	var statusCode atomic.Int32
	statusCode.Store(http.StatusUnauthorized)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"backend": "litert",
				"data": []map[string]any{
					{"id": string(edgemodel.ModelTinyText05B), "memory_mb": 420, "status": "loaded"},
				},
			})
			return
		case "/v1/chat/completions":
		default:
			http.NotFound(w, r)
			return
		}
		code := int(statusCode.Load())
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		_, _ = fmt.Fprintf(w, `{"error":{"code":"err_%s","message":"failed auth Bearer %s"}}`, secretToken, secretToken)
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		// Deliberately keep the error response body open without closing so any
		// unbounded io.ReadAll would hang until releaseHandlers closes!
		select {
		case <-r.Context().Done():
		case <-releaseHandlers:
		}
	}))
	defer srv.Close()

	em := edgemodel.New(config.EdgeAIPreferences{
		Enabled:     true,
		Backend:     "auto",
		BridgeURL:   srv.URL,
		MaxMemoryMB: 1024,
	})
	if err := em.SetBridgeBearerToken(secretToken); err != nil {
		t.Fatalf("SetBridgeBearerToken: %v", err)
	}
	_ = em.ProbeBridge(context.Background())

	for _, tc := range []struct {
		code   int32
		wantIs error
	}{
		{http.StatusUnauthorized, edgemodel.ErrBridgeUnauthorized},
		{http.StatusForbidden, edgemodel.ErrBridgeUnauthorized},
		{http.StatusServiceUnavailable, edgemodel.ErrBridgeUnavailable},
		{http.StatusInternalServerError, nil},
	} {
		statusCode.Store(tc.code)
		start := time.Now()
		_, err := em.StreamText(context.Background(), edgemodel.TextRequest{
			Model:  edgemodel.ModelTinyText05B,
			Prompt: "check non-2xx open body",
		}, nil)
		elapsed := time.Since(start)
		if err == nil {
			t.Fatalf("HTTP %d: expected error, got nil", tc.code)
		}
		if elapsed > 1500*time.Millisecond {
			t.Fatalf("HTTP %d: StreamText hung on open error body for %v", tc.code, elapsed)
		}
		if tc.wantIs != nil && !errors.Is(err, tc.wantIs) {
			t.Fatalf("HTTP %d: expected errors.Is(%v), got %v", tc.code, tc.wantIs, err)
		}
		var httpErr *edgemodel.BridgeHTTPError
		if !errors.As(err, &httpErr) || httpErr.StatusCode != int(tc.code) {
			t.Fatalf("HTTP %d: expected *BridgeHTTPError, got %T (%v)", tc.code, err, err)
		}
		if strings.Contains(err.Error(), secretToken) || strings.Contains(httpErr.Code, secretToken) || strings.Contains(httpErr.Message, secretToken) {
			t.Fatalf("HTTP %d: bearer token leaked in error: err=%q code=%q msg=%q", tc.code, err.Error(), httpErr.Code, httpErr.Message)
		}
		if !strings.Contains(httpErr.Code, "[REDACTED]") || !strings.Contains(httpErr.Message, "[REDACTED]") {
			t.Fatalf("HTTP %d: expected [REDACTED] marker in scrubbed fields: %+v", tc.code, httpErr)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("HTTP %d: leaked reserved memory bytes: %d", tc.code, got)
		}
	}
}

func TestBridgeStreamText_JSONFallbackStopFilterIdleTimeoutAndPausedDegrade(t *testing.T) {
	t.Parallel()

	var mode atomic.Int32
	var lastStreamField atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"backend": "litert",
				"data": []map[string]any{
					{"id": string(edgemodel.ModelEdgeChat15B), "memory_mb": 600, "status": "loaded"},
				},
			})
			return
		case "/v1/chat/completions":
		default:
			http.NotFound(w, r)
			return
		}
		var body struct {
			Stream bool `json:"stream"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		lastStreamField.Store(body.Stream)

		switch mode.Load() {
		case 0:
			// Bridge responds with application/json despite stream:true (native LiteRT/Swift bridge compatibility).
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"model": "litert-gemma",
				"choices": []map[string]any{
					{"message": map[string]string{"content": "JSON fallback answer<|im_end|>ignored"}, "finish_reason": "stop"},
				},
			})
		case 1:
			// SSE stream with a stop token split across two chunk boundaries ("<|im" + "_end|>")
			// plus a non-stop partial "<3" right before [DONE].
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, "data: {\"model\":\"qwen-1.5b\",\"choices\":[{\"delta\":{\"content\":\"Fast \"}}]}\n\n")
			_, _ = fmt.Fprint(w, "data: {\"model\":\"qwen-1.5b\",\"choices\":[{\"delta\":{\"content\":\"math < 3 <|im\"}}]}\n\n")
			_, _ = fmt.Fprint(w, "data: {\"model\":\"qwen-1.5b\",\"choices\":[{\"delta\":{\"content\":\"_end|>GARBAGE_AFTER_STOP\"}}]}\n\n")
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		case 2:
			// Non-stop partial prefix "<" right at end of stream flushed cleanly upon [DONE].
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprint(w, "data: {\"model\":\"qwen-1.5b\",\"choices\":[{\"delta\":{\"content\":\"trailing <\"}}]}\n\n")
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		case 3:
			// Hung SSE stream after headers to test idle timeout.
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			<-r.Context().Done()
		}
	}))
	defer srv.Close()

	eng, err := edgemodel.NewLocalBridgeEngine(edgemodel.BackendLiteRT, srv.URL)
	if err != nil {
		t.Fatalf("NewLocalBridgeEngine: %v", err)
	}
	defer eng.Close()

	// 1. JSON fallback when server returns application/json on stream:true.
	var cbCount int
	resp, err := eng.StreamText(context.Background(), edgemodel.TextRequest{
		Model:  edgemodel.ModelEdgeChat15B,
		Prompt: "fallback check",
	}, func(d edgemodel.TextStreamDelta) error {
		cbCount++
		if !d.Done || d.Delta != "JSON fallback answer" {
			t.Errorf("unexpected JSON fallback delta: %+v", d)
		}
		return nil
	})
	if err != nil || !lastStreamField.Load() || cbCount != 1 || resp.Text != "JSON fallback answer" {
		t.Fatalf("unexpected JSON fallback outcome: resp=%+v cbCount=%d err=%v", resp, cbCount, err)
	}

	// 2. DisableStream:true sends stream:false in request body.
	resp, err = eng.StreamText(context.Background(), edgemodel.TextRequest{
		Model:         edgemodel.ModelEdgeChat15B,
		Prompt:        "disable stream check",
		DisableStream: true,
	}, nil)
	if err != nil || lastStreamField.Load() || resp.Text != "JSON fallback answer" {
		t.Fatalf("expected stream:false when DisableStream=true, got stream=%v resp=%+v err=%v", lastStreamField.Load(), resp, err)
	}

	// 3. Cross-chunk stop sequence ("<|im" + "_end|>") never leaks stop token or trailing text.
	mode.Store(1)
	var streamed strings.Builder
	resp, err = eng.StreamText(context.Background(), edgemodel.TextRequest{
		Model:  edgemodel.ModelEdgeChat15B,
		Prompt: "stop split check",
	}, func(d edgemodel.TextStreamDelta) error {
		streamed.WriteString(d.Delta)
		return nil
	})
	if err != nil || resp.Text != "Fast math < 3" || streamed.String() != "Fast math < 3 " {
		t.Fatalf("unexpected cross-chunk stop filter output: resp=%q streamed=%q err=%v", resp.Text, streamed.String(), err)
	}

	// 4. Non-stop trailing "<" flushes cleanly when [DONE] arrives.
	mode.Store(2)
	streamed.Reset()
	resp, err = eng.StreamText(context.Background(), edgemodel.TextRequest{
		Model:  edgemodel.ModelEdgeChat15B,
		Prompt: "trailing prefix check",
	}, func(d edgemodel.TextStreamDelta) error {
		streamed.WriteString(d.Delta)
		return nil
	})
	if err != nil || resp.Text != "trailing <" || streamed.String() != "trailing <" {
		t.Fatalf("expected trailing '<' flushed at [DONE], got resp=%q streamed=%q err=%v", resp.Text, streamed.String(), err)
	}

	// 5. Idle stream timeout aborts hung SSE socket cleanly.
	mode.Store(3)
	eng.SetStreamIdleTimeout(60 * time.Millisecond)
	_, err = eng.StreamText(context.Background(), edgemodel.TextRequest{
		Model:  edgemodel.ModelEdgeChat15B,
		Prompt: "hang",
	}, nil)
	if !errors.Is(err, edgemodel.ErrBridgeStreamIdleTimeout) {
		t.Fatalf("expected ErrBridgeStreamIdleTimeout, got %v", err)
	}

	// 6. When thermal guardrail pauses loaded bridge models (ModelStatePaused),
	// EdgeModel.StreamText degrades cleanly to BuiltinEngine without calling the hung bridge.
	em := edgemodel.New(config.EdgeAIPreferences{
		Enabled:      true,
		Backend:      "auto",
		BridgeURL:    srv.URL,
		MaxMemoryMB:  1024,
		ThermalGuard: "balanced",
	})
	_ = em.ProbeBridge(context.Background())
	em.SetTelemetryProvider(fixedTelemetry{tel: edgemodel.DeviceTelemetry{
		BatteryPercent:    85,
		AvailableMemoryMB: 4096,
		Thermal:           edgemodel.ThermalSerious,
	}})
	st := em.Status()
	foundPaused := false
	for _, m := range st.Models {
		if m.ID == edgemodel.ModelEdgeChat15B && m.State == edgemodel.ModelStatePaused {
			foundPaused = true
		}
	}
	if !foundPaused {
		t.Fatalf("expected ModelEdgeChat15B in ModelStatePaused under ThermalSerious, got %+v", st.Models)
	}
	fbResp, err := em.StreamText(context.Background(), edgemodel.TextRequest{
		Model:  edgemodel.ModelEdgeChat15B,
		Prompt: "offline degraded fallback",
	}, nil)
	if err != nil || fbResp.Backend != edgemodel.BackendBuiltin || fbResp.Text != "offline degraded fallback" {
		t.Fatalf("expected BuiltinEngine fallback while paused, got resp=%+v err=%v", fbResp, err)
	}
}

func TestBridgeStreamText_OmittedAndAmbiguousContentTypeEnforcesIdleTimeout(t *testing.T) {
	t.Parallel()

	releaseHandlers := make(chan struct{})

	var mode atomic.Int32
	var serverCanceled atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"backend": "llama_cpp",
				"data": []map[string]any{
					{"id": string(edgemodel.ModelEdgeChat15B), "memory_mb": 512, "status": "loaded"},
				},
			})
			return
		case "/v1/chat/completions":
		default:
			http.NotFound(w, r)
			return
		}

		flusher, _ := w.(http.Flusher)
		switch mode.Load() {
		case 0:
			// Omitted Content-Type: write status 200 and flush headers, then send zero body bytes.
			w.Header().Del("Content-Type")
			w.WriteHeader(http.StatusOK)
			if flusher != nil {
				flusher.Flush()
			}
			select {
			case <-r.Context().Done():
				serverCanceled.Add(1)
			case <-releaseHandlers:
			}
		case 1:
			// Ambiguous Content-Type with leading whitespace followed by indefinite stall.
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("   \r\n\t"))
			if flusher != nil {
				flusher.Flush()
			}
			select {
			case <-r.Context().Done():
				serverCanceled.Add(1)
			case <-releaseHandlers:
			}
		case 2:
			// Omitted Content-Type with runaway non-newline leading whitespace (> 256 KiB).
			w.Header().Del("Content-Type")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(bytes.Repeat([]byte(" "), edgemodel.MaxBridgeSSELineBytes+16))
			if flusher != nil {
				flusher.Flush()
			}
		case 3:
			// Omitted Content-Type streaming valid SSE frames.
			w.Header().Del("Content-Type")
			w.WriteHeader(http.StatusOK)
			if flusher != nil {
				flusher.Flush()
			}
			_, _ = fmt.Fprint(w, "data: {\"model\":\"qwen-1.5b\",\"choices\":[{\"delta\":{\"content\":\"Untyped \"}}]}\n\n")
			_, _ = fmt.Fprint(w, "data: {\"model\":\"qwen-1.5b\",\"choices\":[{\"delta\":{\"content\":\"SSE OK\"}}]}\n\n")
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		case 4:
			// Omitted Content-Type returning valid non-streaming JSON body.
			w.Header().Del("Content-Type")
			w.WriteHeader(http.StatusOK)
			if flusher != nil {
				flusher.Flush()
			}
			_, _ = w.Write([]byte("  \n{\"model\":\"qwen-1.5b\",\"choices\":[{\"message\":{\"content\":\"Untyped JSON OK\"}}]}"))
		}
	}))
	defer srv.Close()
	defer close(releaseHandlers)

	eng, err := edgemodel.NewLocalBridgeEngine(edgemodel.BackendLlamaCpp, srv.URL)
	if err != nil {
		t.Fatalf("NewLocalBridgeEngine: %v", err)
	}
	defer eng.Close()
	eng.SetStreamIdleTimeout(80 * time.Millisecond)

	runBounded := func(name string, req edgemodel.TextRequest) (edgemodel.TextResponse, error) {
		t.Helper()
		type outcome struct {
			resp edgemodel.TextResponse
			err  error
		}
		ch := make(chan outcome, 1)
		go func() {
			resp, sErr := eng.StreamText(context.Background(), req, nil)
			ch <- outcome{resp: resp, err: sErr}
		}()
		select {
		case out := <-ch:
			return out.resp, out.err
		case <-time.After(1500 * time.Millisecond):
			t.Fatalf("%s: StreamText hung past configured idle timeout with live context.Background()", name)
			return edgemodel.TextResponse{}, nil
		}
	}

	// 1. Minimal R1 P2 repro: omitted Content-Type + 200 header flush + zero body bytes.
	mode.Store(0)
	_, err = runBounded("omitted Content-Type zero bytes", edgemodel.TextRequest{
		Model:  edgemodel.ModelEdgeChat15B,
		Prompt: "hang without content-type",
	})
	if !errors.Is(err, edgemodel.ErrBridgeStreamIdleTimeout) {
		t.Fatalf("expected ErrBridgeStreamIdleTimeout on omitted Content-Type hang, got %v", err)
	}

	// 2. Ambiguous Content-Type ("text/plain") stalling after leading whitespace.
	mode.Store(1)
	_, err = runBounded("text/plain leading whitespace hang", edgemodel.TextRequest{
		Model:  edgemodel.ModelEdgeChat15B,
		Prompt: "hang after whitespace",
	})
	if !errors.Is(err, edgemodel.ErrBridgeStreamIdleTimeout) {
		t.Fatalf("expected ErrBridgeStreamIdleTimeout after leading whitespace stall, got %v", err)
	}

	// 3. Omitted Content-Type with DisableStream:true also enforces idle timeout.
	mode.Store(0)
	_, err = runBounded("omitted Content-Type DisableStream=true hang", edgemodel.TextRequest{
		Model:         edgemodel.ModelEdgeChat15B,
		Prompt:        "hang non-stream without content-type",
		DisableStream: true,
	})
	if !errors.Is(err, edgemodel.ErrBridgeStreamIdleTimeout) {
		t.Fatalf("expected ErrBridgeStreamIdleTimeout when DisableStream=true, got %v", err)
	}

	// 4. Omitted Content-Type with runaway non-newline leading spaces fails closed.
	mode.Store(2)
	_, err = runBounded("omitted Content-Type runaway leading spaces", edgemodel.TextRequest{
		Model:  edgemodel.ModelEdgeChat15B,
		Prompt: "runaway spaces",
	})
	if !errors.Is(err, edgemodel.ErrBridgeSSELineTooLarge) {
		t.Fatalf("expected ErrBridgeSSELineTooLarge on runaway leading spaces, got %v", err)
	}

	// 5. Omitted Content-Type with valid SSE and valid JSON still succeed cleanly.
	mode.Store(3)
	sseResp, err := runBounded("omitted Content-Type valid SSE", edgemodel.TextRequest{
		Model:  edgemodel.ModelEdgeChat15B,
		Prompt: "untyped sse",
	})
	if err != nil || sseResp.Text != "Untyped SSE OK" {
		t.Fatalf("expected untyped SSE success, got resp=%+v err=%v", sseResp, err)
	}

	mode.Store(4)
	jsonResp, err := runBounded("omitted Content-Type valid JSON", edgemodel.TextRequest{
		Model:  edgemodel.ModelEdgeChat15B,
		Prompt: "untyped json",
	})
	if err != nil || jsonResp.Text != "Untyped JSON OK" {
		t.Fatalf("expected untyped JSON success, got resp=%+v err=%v", jsonResp, err)
	}

	// 6. EdgeModel.StreamText releases 100% of inFlightLeases when omitted-Content-Type bridge idles out.
	em := edgemodel.New(config.EdgeAIPreferences{
		Enabled:     true,
		Backend:     "auto",
		BridgeURL:   srv.URL,
		MaxMemoryMB: 1024,
	})
	em.SetBridgeEngine(eng)
	if st := em.ProbeBridge(context.Background()); !st.BridgeReachable {
		t.Fatalf("expected reachable bridge: %+v", st)
	}
	mode.Store(0)
	_, err = em.StreamText(context.Background(), edgemodel.TextRequest{
		Model:  edgemodel.ModelEdgeChat15B,
		Prompt: "edgemodel wrapper omitted content-type hang",
	}, nil)
	if !errors.Is(err, edgemodel.ErrBridgeStreamIdleTimeout) {
		t.Fatalf("expected ErrBridgeStreamIdleTimeout from EdgeModel.StreamText, got %v", err)
	}
	if got := em.ReservedMemoryBytes(); got != 0 {
		t.Fatalf("leaked reserved memory bytes after idle timeout: %d", got)
	}
}
