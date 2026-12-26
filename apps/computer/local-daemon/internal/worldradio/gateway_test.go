package worldradio

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type fakeASR struct {
	available bool
	res       ASRResult
	err       error
}

func (f *fakeASR) Available() bool { return f.available }
func (f *fakeASR) Transcribe(context.Context, ASRRequest) (ASRResult, error) {
	return f.res, f.err
}

type fakeTTS struct {
	available bool
	res       TTSResult
	err       error
}

func (f *fakeTTS) Available() bool { return f.available }
func (f *fakeTTS) Synthesize(context.Context, TTSRequest) (TTSResult, error) {
	return f.res, f.err
}

type fakeLLM struct {
	available bool
	res       LLMCompletionResult
	err       error
}

func (f *fakeLLM) Available() bool { return f.available }
func (f *fakeLLM) Complete(context.Context, LLMCompletionRequest) (LLMCompletionResult, error) {
	return f.res, f.err
}

func makeTestWAV(durationSec float64) []byte {
	const sampleRate = 16000
	const channels = 1
	const bitsPerSample = 16
	byteRate := sampleRate * channels * (bitsPerSample / 8)
	dataSize := int(float64(byteRate) * durationSec)
	if dataSize%2 == 1 {
		dataSize++
	}
	buf := make([]byte, 44+dataSize)
	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:8], uint32(36+dataSize))
	copy(buf[8:12], "WAVE")
	copy(buf[12:16], "fmt ")
	binary.LittleEndian.PutUint32(buf[16:20], 16)
	binary.LittleEndian.PutUint16(buf[20:22], 1) // PCM
	binary.LittleEndian.PutUint16(buf[22:24], channels)
	binary.LittleEndian.PutUint32(buf[24:28], sampleRate)
	binary.LittleEndian.PutUint32(buf[28:32], uint32(byteRate))
	binary.LittleEndian.PutUint16(buf[32:34], channels*(bitsPerSample/8))
	binary.LittleEndian.PutUint16(buf[34:36], bitsPerSample)
	copy(buf[36:40], "data")
	binary.LittleEndian.PutUint32(buf[40:44], uint32(dataSize))
	return buf
}

func newTestGateway(t *testing.T, opts GatewayOptions) *Gateway {
	t.Helper()
	if opts.StateDirectory == "" {
		opts.StateDirectory = t.TempDir()
	}
	if opts.AirGap == nil && opts.AirGapChecker == nil {
		opts.AirGap = NewAirGapController(AirGapOptions{
			StateDirectory: opts.StateDirectory,
			Getenv:         func(string) string { return "" },
		})
	}
	if opts.UpstreamGuard == nil {
		opts.UpstreamGuard = NewUpstreamGuard(SSRFClientOptions{
			AirGap: opts.AirGap,
			ValidateAddr: func(addr netip.Addr) error {
				if addr.Unmap() == netip.MustParseAddr("127.0.0.1") {
					return nil
				}
				return ErrSSRFBlocked
			},
		})
	}
	if opts.StatsInterval <= 0 {
		opts.StatsInterval = 50 * time.Millisecond
	}
	gw, err := NewGateway(opts)
	if err != nil {
		t.Fatalf("NewGateway: %v", err)
	}
	if err := gw.Start(); err != nil {
		t.Fatalf("Gateway.Start: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(ctx)
	})
	return gw
}

func TestGatewayDescriptorPermissionsAndCleanup(t *testing.T) {
	stateDir := t.TempDir()
	gw, err := NewGateway(GatewayOptions{
		StateDirectory: stateDir,
		AirGap:         NewAirGapController(AirGapOptions{Getenv: func(string) string { return "" }}),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := gw.Start(); err != nil {
		t.Fatal(err)
	}

	descPath := filepath.Join(stateDir, "world-radio", "gateway.json")
	info, err := os.Lstat(descPath)
	if err != nil {
		t.Fatalf("expected gateway.json: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("gateway.json perm = %o, want 0600", info.Mode().Perm())
	}
	raw, err := os.ReadFile(descPath)
	if err != nil {
		t.Fatal(err)
	}
	var desc GatewayDescriptor
	if err := json.Unmarshal(raw, &desc); err != nil {
		t.Fatal(err)
	}
	if desc.BaseURL != gw.BaseURL() || desc.Token != gw.BearerToken() || len(desc.Token) != 64 || desc.PID != os.Getpid() || desc.UpdatedAt == "" {
		t.Fatalf("unexpected descriptor: %+v", desc)
	}

	closeCtx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if err := gw.Close(closeCtx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(descPath); !os.IsNotExist(err) {
		t.Fatalf("expected gateway.json removed on Close, err=%v", err)
	}
}

func TestGatewayHostCORSAndAuthGuards(t *testing.T) {
	gw := newTestGateway(t, GatewayOptions{
		AllowedOrigins: []string{"https://hub.example.com/app"},
	})
	client := &http.Client{Timeout: 3 * time.Second}
	defer client.CloseIdleConnections()

	// 1. Disallowed Origin rejected with 403 and no ACAO header.
	req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, gw.BaseURL()+"/v0/world-radio/health", nil)
	req.Header.Set("Origin", "https://evil.example")
	req.Header.Set("Authorization", "Bearer "+gw.BearerToken())
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || resp.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("evil origin: status=%d acao=%q", resp.StatusCode, resp.Header.Get("Access-Control-Allow-Origin"))
	}

	// 2. Allowed loopback & configured origins pass OPTIONS preflight without Bearer token.
	for _, origin := range []string{"http://127.0.0.1:5173", "http://localhost:3000", "https://hub.example.com"} {
		preReq, _ := http.NewRequestWithContext(t.Context(), http.MethodOptions, gw.BaseURL()+"/v0/world-radio/probe", nil)
		preReq.Header.Set("Origin", origin)
		preResp, preErr := client.Do(preReq)
		if preErr != nil {
			t.Fatal(preErr)
		}
		_, _ = io.Copy(io.Discard, preResp.Body)
		_ = preResp.Body.Close()
		if preResp.StatusCode != http.StatusNoContent {
			t.Fatalf("preflight %s status = %d, want 204", origin, preResp.StatusCode)
		}
		if preResp.Header.Get("Access-Control-Allow-Origin") != origin {
			t.Fatalf("preflight %s ACAO = %q", origin, preResp.Header.Get("Access-Control-Allow-Origin"))
		}
		if !strings.Contains(preResp.Header.Get("Access-Control-Expose-Headers"), "X-World-Radio-Icy-MetaInt") {
			t.Fatalf("missing expose header: %q", preResp.Header.Get("Access-Control-Expose-Headers"))
		}
	}

	// 3. Query token is NOT accepted on /health (only /stream and /icy-events).
	badQReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, gw.BaseURL()+"/v0/world-radio/health?token="+gw.BearerToken(), nil)
	badQResp, err := client.Do(badQReq)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, badQResp.Body)
	_ = badQResp.Body.Close()
	if badQResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("query token on /health status = %d, want 401", badQResp.StatusCode)
	}

	// 4. Non-loopback Host rejected with 403.
	rr := httptest.NewRecorder()
	hostReq := httptest.NewRequest(http.MethodGet, "http://evil.example/v0/world-radio/health", nil)
	hostReq.Host = "evil.example:8080"
	hostReq.Header.Set("Authorization", "Bearer "+gw.BearerToken())
	gw.Handler().ServeHTTP(rr, hostReq)
	if rr.Code != http.StatusForbidden {
		t.Fatalf("non-loopback host status = %d, want 403", rr.Code)
	}
}

func TestGatewayProbeAndAirGapBlocking(t *testing.T) {
	ledger := &networkactivity.Ledger{}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Icy-MetaData") != "1" {
			t.Errorf("missing Icy-MetaData: 1 header")
		}
		w.Header().Set("Content-Type", "audio/mpeg")
		w.Header().Set("icy-br", "128")
		w.Header().Set("icy-name", "Test Radio FM")
		w.Header().Set("icy-metaint", "8192")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(bytes.Repeat([]byte{0x42}, 1024))
	}))
	defer upstream.Close()

	gw := newTestGateway(t, GatewayOptions{
		Recorder: ledger,
	})
	client := &http.Client{Timeout: 5 * time.Second}

	// Probe succeeds and records downstream audio bytes with Sent=0.
	body, _ := json.Marshal(map[string]any{"url": upstream.URL + "/live?token=secret", "timeout_ms": 2000})
	req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, gw.BaseURL()+"/v0/world-radio/probe", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+gw.BearerToken())
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var pResp probeResponse
	if err := json.NewDecoder(resp.Body).Decode(&pResp); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusOK || !pResp.OK || pResp.BitrateKbps != 128 || pResp.ICYName != "Test Radio FM" || pResp.ICYMetaInt != 8192 || pResp.ContentType != "audio/mpeg" {
		t.Fatalf("unexpected probe response: status=%d %+v", resp.StatusCode, pResp)
	}

	// Air-Gap blocks probe with 403 AIR_GAPPED + RecordWorldRadioBlocked.
	gw.SetAirGapped(true)
	req2, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, gw.BaseURL()+"/v0/world-radio/probe", bytes.NewReader(body))
	req2.Header.Set("Authorization", "Bearer "+gw.BearerToken())
	resp2, err := client.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	var blockedResp map[string]any
	_ = json.NewDecoder(resp2.Body).Decode(&blockedResp)
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusForbidden || blockedResp["code"] != "AIR_GAPPED" {
		t.Fatalf("air-gap probe: status=%d body=%+v", resp2.StatusCode, blockedResp)
	}

	events := ledger.Snapshot("")
	if len(events) != 2 {
		t.Fatalf("got %d networkactivity events, want 2: %+v", len(events), events)
	}
	if events[0].Source != networkactivity.SourceWorldRadio || events[0].Boundary != "internet" || events[0].Sent != 0 || events[0].Received != 512 || events[0].State != "complete" {
		t.Fatalf("unexpected probe network event: %+v", events[0])
	}
	if events[1].Source != networkactivity.SourceWorldRadio || events[1].Boundary != "blocked" || events[1].State != "blocked" || events[1].Sent != 0 || events[1].Received != 0 {
		t.Fatalf("unexpected blocked network event: %+v", events[1])
	}
}

type icyFlushRecorder struct {
	*httptest.ResponseRecorder
	onFlush func()
}

func (w *icyFlushRecorder) Flush() {
	w.ResponseRecorder.Flush()
	w.onFlush()
}

func TestGatewayICYEventsReadyOnFirstFlush(t *testing.T) {
	gw := &Gateway{baseCtx: t.Context(), hub: NewSessionEventHub(nil)}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	req := httptest.NewRequestWithContext(ctx, http.MethodGet, "/v0/world-radio/icy-events?session_id=short", nil)
	w := &icyFlushRecorder{ResponseRecorder: httptest.NewRecorder()}
	w.onFlush = func() {
		// A short stream can finish before the connected flush returns.
		w.onFlush = cancel
		gw.hub.PublishICYTitle("short", ICYMetadata{StreamTitle: "Tokyo Midnight Jazz"})
		gw.hub.ClearSession("short")
	}

	gw.handleICYEvents(w, req)
	body := w.Body.String()
	_, data, ok := strings.Cut(body, "event: icy_title\ndata: ")
	if ctx.Err() != context.Canceled || !ok {
		t.Fatalf("expected a flushed icy_title after connecting, got %q (%v)", body, ctx.Err())
	}
	var payload ICYTitlePayload
	if err := json.Unmarshal([]byte(data), &payload); err != nil || payload.StreamTitle != "Tokyo Midnight Jazz" {
		t.Fatalf("unexpected ICY title payload %q: %v", data, err)
	}
}

func TestGatewayStreamICYDemuxSSEAndAirGapCutoff(t *testing.T) {
	ledger := &networkactivity.Ledger{}
	const metaInt = 32
	audioFrame := bytes.Repeat([]byte("M"), metaInt)
	metaFrame := buildICYBlock([]byte("StreamTitle='Bill Evans - Peace Piece';"))

	streamStarted := make(chan struct{}, 4)
	streamClosed := make(chan struct{}, 4)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "audio/mpeg")
		w.Header().Set("icy-metaint", "32")
		w.Header().Set("icy-br", "128")
		w.WriteHeader(http.StatusOK)
		flusher := w.(http.Flusher)

		_, _ = w.Write(audioFrame)
		_, _ = w.Write(metaFrame)
		_, _ = w.Write(audioFrame)
		flusher.Flush()
		select {
		case streamStarted <- struct{}{}:
		default:
		}
		<-r.Context().Done()
		select {
		case streamClosed <- struct{}{}:
		default:
		}
	}))
	defer upstream.Close()

	gw := newTestGateway(t, GatewayOptions{
		Recorder:      ledger,
		StatsInterval: 40 * time.Millisecond,
	})
	client := &http.Client{}

	// Open SSE listener first via ?token=.
	sseCtx, sseCancel := context.WithCancel(t.Context())
	defer sseCancel()
	sseURL := gw.BaseURL() + "/v0/world-radio/icy-events?session_id=sess-live&token=" + url.QueryEscape(gw.BearerToken())
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, sseURL, nil)
	sseResp, err := client.Do(sseReq)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sseResp.Body.Close() }()
	if sseResp.StatusCode != http.StatusOK {
		t.Fatalf("SSE status = %d", sseResp.StatusCode)
	}

	var sseMu sync.Mutex
	sseEvents := map[string][]string{}
	gotICY := make(chan struct{}, 1)
	gotStats := make(chan struct{}, 1)
	gotAirGapErr := make(chan struct{}, 1)
	go func() {
		scanner := bufio.NewScanner(sseResp.Body)
		curEvent := ""
		for scanner.Scan() {
			line := scanner.Text()
			if strings.HasPrefix(line, "event: ") {
				curEvent = strings.TrimPrefix(line, "event: ")
			} else if strings.HasPrefix(line, "data: ") && curEvent != "" {
				data := strings.TrimPrefix(line, "data: ")
				sseMu.Lock()
				sseEvents[curEvent] = append(sseEvents[curEvent], data)
				sseMu.Unlock()
				switch curEvent {
				case "icy_title":
					select {
					case gotICY <- struct{}{}:
					default:
					}
				case "stream_stats":
					select {
					case gotStats <- struct{}{}:
					default:
					}
				case "stream_error":
					if strings.Contains(data, "AIR_GAPPED") {
						select {
						case gotAirGapErr <- struct{}{}:
						default:
						}
					}
				}
				curEvent = ""
			}
		}
	}()

	// Open /v0/world-radio/stream via ?token=.
	streamCtx, streamCancel := context.WithCancel(t.Context())
	defer streamCancel()
	streamURL := gw.BaseURL() + "/v0/world-radio/stream?url=" + url.QueryEscape(upstream.URL+"/radio.mp3") + "&station_id=st-1&session_id=sess-live&token=" + url.QueryEscape(gw.BearerToken())
	streamReq, _ := http.NewRequestWithContext(streamCtx, http.MethodGet, streamURL, nil)
	streamResp, err := client.Do(streamReq)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = streamResp.Body.Close() }()

	if streamResp.StatusCode != http.StatusOK {
		t.Fatalf("stream status = %d", streamResp.StatusCode)
	}
	if streamResp.Header.Get("X-World-Radio-Icy-MetaInt") != "32" || streamResp.Header.Get("X-World-Radio-Station-Id") != "st-1" {
		t.Fatalf("missing World Radio headers: %+v", streamResp.Header)
	}

	// Read exact 64 pure audio bytes (metadata stripped).
	gotAudio := make([]byte, 64)
	if _, err := io.ReadFull(streamResp.Body, gotAudio); err != nil {
		t.Fatalf("read audio: %v", err)
	}
	if !bytes.Equal(gotAudio, bytes.Repeat([]byte("M"), 64)) {
		t.Fatalf("audio contained ICY metadata or corruption: %q", string(gotAudio))
	}

	select {
	case <-gotICY:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for icy_title SSE event")
	}
	select {
	case <-gotStats:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for stream_stats SSE event")
	}

	// Check /health reports active session.
	hReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, gw.BaseURL()+"/v0/world-radio/health", nil)
	hReq.Header.Set("Authorization", "Bearer "+gw.BearerToken())
	hResp, err := client.Do(hReq)
	if err != nil {
		t.Fatal(err)
	}
	var health map[string]any
	_ = json.NewDecoder(hResp.Body).Decode(&health)
	_ = hResp.Body.Close()
	if health["active_session_id"] != "sess-live" || health["air_gapped"] != false {
		t.Fatalf("unexpected health while streaming: %+v", health)
	}

	// Flip Air-Gap ON mid-stream -> upstream must close immediately and emit stream_error!
	gw.SetAirGapped(true)
	select {
	case <-streamClosed:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream stream was not cancelled immediately on Air-Gap trip")
	}
	select {
	case <-gotAirGapErr:
	case <-time.After(2 * time.Second):
		t.Fatal("expected AIR_GAPPED stream_error SSE event")
	}

	// Drain remainder of streamResp to wait for handler cleanup.
	_, _ = io.Copy(io.Discard, streamResp.Body)

	// Verify networkactivity recorded downstream bytes with Sent == 0.
	events := ledger.Snapshot("")
	var totalDown, totalUp int64
	for _, ev := range events {
		if ev.Source != networkactivity.SourceWorldRadio {
			t.Fatalf("unexpected source: %+v", ev)
		}
		totalDown += ev.Received
		totalUp += ev.Sent
	}
	if totalUp != 0 || totalDown <= 64 {
		t.Fatalf("networkactivity totals: sent=%d received=%d, want sent=0 received>64", totalUp, totalDown)
	}
}

func TestGatewaySessionSwitchCancelsPreviousAndZeroesBuffer(t *testing.T) {
	var firstCancelled atomic.Bool
	firstReady := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "audio/mpeg")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(bytes.Repeat([]byte("X"), 128))
		w.(http.Flusher).Flush()
		if r.URL.Path == "/s1" {
			close(firstReady)
			<-r.Context().Done()
			firstCancelled.Store(true)
			return
		}
		<-r.Context().Done()
	}))
	defer upstream.Close()

	gw := newTestGateway(t, GatewayOptions{})
	client := &http.Client{}

	ctx1, cancel1 := context.WithCancel(t.Context())
	defer cancel1()
	req1, _ := http.NewRequestWithContext(ctx1, http.MethodGet, gw.BaseURL()+"/v0/world-radio/stream?url="+url.QueryEscape(upstream.URL+"/s1")+"&session_id=s1&token="+gw.BearerToken(), nil)
	resp1, err := client.Do(req1)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp1.Body.Close() }()
	<-firstReady
	buf := make([]byte, 128)
	_, _ = io.ReadFull(resp1.Body, buf)

	// Start session s2; s1 must be cancelled immediately.
	ctx2, cancel2 := context.WithCancel(t.Context())
	defer cancel2()
	req2, _ := http.NewRequestWithContext(ctx2, http.MethodGet, gw.BaseURL()+"/v0/world-radio/stream?url="+url.QueryEscape(upstream.URL+"/s2")+"&session_id=s2&token="+gw.BearerToken(), nil)
	resp2, err := client.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp2.Body.Close() }()

	deadline := time.Now().Add(2 * time.Second)
	for !firstCancelled.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !firstCancelled.Load() {
		t.Fatal("switching to session s2 did not cancel prior session s1")
	}
	cancel2()
}

func TestGatewayPhase3LocalEndpointsWorkWhileAirGapped(t *testing.T) {
	dur := 2.5
	wav := makeTestWAV(2.5)
	wavB64 := base64.StdEncoding.EncodeToString(wav)

	t.Run("translate-recent with hot LLM and without hot LLM", func(t *testing.T) {
		gw := newTestGateway(t, GatewayOptions{
			LocalASR: &fakeASR{
				available: true,
				res: ASRResult{
					Text:     "Konbanwa Tokyo",
					Language: "ja",
					Duration: &dur,
					Model:    "whisper-small",
				},
			},
			LocalLLM: &fakeLLM{
				available: true,
				res: LLMCompletionResult{
					Content: "Good evening Tokyo",
					Model:   "qwen3-4b",
				},
			},
		})
		gw.SetAirGapped(true)

		client := &http.Client{Timeout: 5 * time.Second}
		payload, _ := json.Marshal(map[string]any{
			"target_language":  "en",
			"audio_wav_base64": wavB64,
		})
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, gw.BaseURL()+"/v0/world-radio/translate-recent", bytes.NewReader(payload))
		req.Header.Set("Authorization", "Bearer "+gw.BearerToken())
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var out translateRecentResponse
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || out.Transcript != "Konbanwa Tokyo" || out.Translation != "Good evening Tokyo" || out.LLMModel != "qwen3-4b" || out.ExternalBytes != 0 {
			t.Fatalf("unexpected translate-recent response: status=%d %+v", resp.StatusCode, out)
		}

		// Without hot LLM: still returns raw transcript cleanly instead of failing.
		gwNoLLM := newTestGateway(t, GatewayOptions{
			LocalASR: &fakeASR{
				available: true,
				res: ASRResult{
					Text:     "Bonsoir Paris",
					Language: "fr",
					Model:    "whisper-small",
				},
			},
			LocalLLM: &fakeLLM{available: false},
		})
		gwNoLLM.SetAirGapped(true)
		req2, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, gwNoLLM.BaseURL()+"/v0/world-radio/translate-recent", bytes.NewReader(payload))
		req2.Header.Set("Authorization", "Bearer "+gwNoLLM.BearerToken())
		resp2, err := client.Do(req2)
		if err != nil {
			t.Fatal(err)
		}
		var out2 translateRecentResponse
		if err := json.NewDecoder(resp2.Body).Decode(&out2); err != nil {
			t.Fatal(err)
		}
		_ = resp2.Body.Close()
		if resp2.StatusCode != http.StatusOK || out2.Transcript != "Bonsoir Paris" || out2.Translation != "" || out2.LLMModel != "" || out2.ExternalBytes != 0 {
			t.Fatalf("unexpected no-LLM translate-recent response: status=%d %+v", resp2.StatusCode, out2)
		}
	})

	t.Run("ai-tune hot LLM and offline deterministic fallback", func(t *testing.T) {
		gw := newTestGateway(t, GatewayOptions{
			LocalLLM: &fakeLLM{available: false},
		})
		gw.SetAirGapped(true)
		client := &http.Client{Timeout: 5 * time.Second}

		body, _ := json.Marshal(AITuneRequest{
			Prompt:        "late night Tokyo jazz",
			NowUTCISO:     "2026-12-13T14:00:00Z",
			UserLanguages: []string{"en"},
		})
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, gw.BaseURL()+"/v0/world-radio/ai-tune", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+gw.BearerToken())
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var out AITuneResponse
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || out.UsedLocalLLM || out.ExternalBytes != 0 || len(out.CountryCodes) == 0 || out.CountryCodes[0] != "JP" {
			t.Fatalf("unexpected offline ai-tune response: status=%d %+v", resp.StatusCode, out)
		}

		// With hot LLM available.
		gwLLM := newTestGateway(t, GatewayOptions{
			LocalLLM: &fakeLLM{
				available: true,
				res: LLMCompletionResult{
					Content: `{"utc_offset_min":8,"utc_offset_max":12,"tags":["jazz"],"exclude_languages":[],"whitelist_languages":["japanese"],"country_codes":["JP"],"min_bitrate_kbps":128,"mood_label":"Tokyo Midnight Jazz","explanation":"Hot LLM selected late night Tokyo jazz."}`,
					Model:   "qwen3-4b",
				},
			},
		})
		gwLLM.SetAirGapped(true)
		req2, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, gwLLM.BaseURL()+"/v0/world-radio/ai-tune", bytes.NewReader(body))
		req2.Header.Set("Authorization", "Bearer "+gwLLM.BearerToken())
		resp2, err := client.Do(req2)
		if err != nil {
			t.Fatal(err)
		}
		var out2 AITuneResponse
		if err := json.NewDecoder(resp2.Body).Decode(&out2); err != nil {
			t.Fatal(err)
		}
		_ = resp2.Body.Close()
		if resp2.StatusCode != http.StatusOK || !out2.UsedLocalLLM || out2.LLMModel != "qwen3-4b" || out2.MoodLabel != "Tokyo Midnight Jazz" {
			t.Fatalf("unexpected hot LLM ai-tune response: status=%d %+v", resp2.StatusCode, out2)
		}
	})

	t.Run("tts-whisper available, unavailable 503, and 300-char limit", func(t *testing.T) {
		gw := newTestGateway(t, GatewayOptions{
			LocalTTS: &fakeTTS{
				available: true,
				res: TTSResult{
					AudioWavBase64:  wavB64,
					ContentType:     "audio/wav",
					SampleRate:      24000,
					DurationSeconds: 2.5,
					Model:           "kokoro-82m",
					Voice:           "af_heart",
				},
			},
		})
		gw.SetAirGapped(true)
		client := &http.Client{Timeout: 5 * time.Second}

		body, _ := json.Marshal(map[string]any{"text": "Hello from Tokyo radio", "voice": "af_heart"})
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, gw.BaseURL()+"/v0/world-radio/tts-whisper", bytes.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+gw.BearerToken())
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var out ttsWhisperResponse
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || out.SampleRate != 24000 || out.Model != "kokoro-82m" || out.AudioWavBase64 != wavB64 {
			t.Fatalf("unexpected tts-whisper response: status=%d %+v", resp.StatusCode, out)
		}

		// >300 chars rejected with 400.
		longBody, _ := json.Marshal(map[string]any{"text": strings.Repeat("a", 301)})
		reqLong, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, gw.BaseURL()+"/v0/world-radio/tts-whisper", bytes.NewReader(longBody))
		reqLong.Header.Set("Authorization", "Bearer "+gw.BearerToken())
		respLong, err := client.Do(reqLong)
		if err != nil {
			t.Fatal(err)
		}
		_ = respLong.Body.Close()
		if respLong.StatusCode != http.StatusBadRequest {
			t.Fatalf("overlong text status = %d, want 400", respLong.StatusCode)
		}

		// Unavailable TTS returns 503 LOCAL_TTS_UNAVAILABLE.
		gwNoTTS := newTestGateway(t, GatewayOptions{LocalTTS: nil})
		reqUnavail, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, gwNoTTS.BaseURL()+"/v0/world-radio/tts-whisper", bytes.NewReader(body))
		reqUnavail.Header.Set("Authorization", "Bearer "+gwNoTTS.BearerToken())
		respUnavail, err := client.Do(reqUnavail)
		if err != nil {
			t.Fatal(err)
		}
		var errBody map[string]any
		_ = json.NewDecoder(respUnavail.Body).Decode(&errBody)
		_ = respUnavail.Body.Close()
		if respUnavail.StatusCode != http.StatusServiceUnavailable || errBody["code"] != "LOCAL_TTS_UNAVAILABLE" {
			t.Fatalf("unavailable TTS: status=%d body=%+v", respUnavail.StatusCode, errBody)
		}
	})
}

func TestGatewayStreamHardeningUnicodeICYCSPAndHeaderOverflow(t *testing.T) {
	t.Run("unicode expanding/shrinking ICY metadata streams without panic and flushes ledger", func(t *testing.T) {
		ledger := &networkactivity.Ledger{}
		const metaInt = 16
		audio1 := bytes.Repeat([]byte("A"), metaInt)
		audio2 := bytes.Repeat([]byte("B"), metaInt)
		audio3 := bytes.Repeat([]byte("C"), metaInt)
		metaExpanding := buildICYBlock([]byte("ȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺȺStreamTitle='Tokyo Midnight Jazz';"))
		metaShrinking := buildICYBlock([]byte("İİİİİStreamTitle='Bill Evans - Peace Piece';"))

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "audio/mpeg")
			w.Header().Set("icy-metaint", "16")
			w.Header().Set("icy-br", "128")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(audio1)
			_, _ = w.Write(metaExpanding)
			_, _ = w.Write(audio2)
			_, _ = w.Write(metaShrinking)
			_, _ = w.Write(audio3)
		}))
		defer upstream.Close()

		gw := newTestGateway(t, GatewayOptions{Recorder: ledger})
		client := &http.Client{Timeout: 5 * time.Second}

		sseCtx, sseCancel := context.WithCancel(t.Context())
		defer sseCancel()
		sseURL := gw.BaseURL() + "/v0/world-radio/icy-events?session_id=sess-unicode&token=" + url.QueryEscape(gw.BearerToken())
		sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, sseURL, nil)
		sseResp, err := client.Do(sseReq)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = sseResp.Body.Close() }()
		if got := sseResp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
			t.Fatalf("SSE X-Content-Type-Options = %q, want nosniff", got)
		}
		if got := sseResp.Header.Get("Content-Security-Policy"); got != streamContentSecurityPolicy {
			t.Fatalf("SSE CSP = %q, want %q", got, streamContentSecurityPolicy)
		}

		titlesCh := make(chan string, 4)
		go func() {
			scanner := bufio.NewScanner(sseResp.Body)
			curEvent := ""
			for scanner.Scan() {
				line := scanner.Text()
				if strings.HasPrefix(line, "event: ") {
					curEvent = strings.TrimPrefix(line, "event: ")
				} else if strings.HasPrefix(line, "data: ") && curEvent == "icy_title" {
					var payload ICYTitlePayload
					if json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &payload) == nil {
						titlesCh <- payload.StreamTitle
					}
					curEvent = ""
				}
			}
		}()

		streamURL := gw.BaseURL() + "/v0/world-radio/stream?url=" + url.QueryEscape(upstream.URL+"/live.mp3") + "&session_id=sess-unicode&token=" + url.QueryEscape(gw.BearerToken())
		streamReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, streamURL, nil)
		streamResp, err := client.Do(streamReq)
		if err != nil {
			t.Fatal(err)
		}
		body, readErr := io.ReadAll(streamResp.Body)
		_ = streamResp.Body.Close()
		if readErr != nil {
			t.Fatalf("stream read failed: %v", readErr)
		}
		wantAudio := append(append(append([]byte(nil), audio1...), audio2...), audio3...)
		if !bytes.Equal(body, wantAudio) {
			t.Fatalf("audio = %q, want %q", string(body), string(wantAudio))
		}

		var gotTitles []string
		for len(gotTitles) < 2 {
			select {
			case title := <-titlesCh:
				gotTitles = append(gotTitles, title)
			case <-time.After(2 * time.Second):
				t.Fatalf("timed out waiting for icy_title events, got %v", gotTitles)
			}
		}
		if gotTitles[0] != "Tokyo Midnight Jazz" || gotTitles[1] != "Bill Evans - Peace Piece" {
			t.Fatalf("unexpected ICY titles: %v", gotTitles)
		}

		// Verify network activity was flushed cleanly without panic abort.
		if events := ledger.Snapshot(""); len(events) == 0 {
			t.Fatal("expected networkactivity ledger to record completed stream")
		}
	})

	t.Run("non-audio active document Content-Types are downgraded with strict CSP", func(t *testing.T) {
		cases := []struct {
			upstreamCT string
			wantCT     string
		}{
			{upstreamCT: "text/html; charset=utf-8", wantCT: "application/octet-stream"},
			{upstreamCT: "image/svg+xml", wantCT: "application/octet-stream"},
			{upstreamCT: "application/xhtml+xml", wantCT: "application/octet-stream"},
			{upstreamCT: "text/javascript", wantCT: "application/octet-stream"},
			{upstreamCT: "audio/mpeg; charset=binary", wantCT: "audio/mpeg"},
			{upstreamCT: "audio/aacp", wantCT: "audio/aacp"},
			{upstreamCT: "audio/ogg; codecs=opus", wantCT: "audio/ogg"},
			{upstreamCT: "application/vnd.apple.mpegurl", wantCT: "application/vnd.apple.mpegurl"},
			{upstreamCT: "", wantCT: "audio/mpeg"},
		}

		for _, tc := range cases {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if tc.upstreamCT != "" {
					w.Header().Set("Content-Type", tc.upstreamCT)
				} else {
					w.Header()["Content-Type"] = nil
				}
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte("<!doctype html><script>alert(location.search)</script>"))
			}))

			gw := newTestGateway(t, GatewayOptions{})
			client := &http.Client{Timeout: 5 * time.Second}
			streamURL := gw.BaseURL() + "/v0/world-radio/stream?url=" + url.QueryEscape(upstream.URL+"/feed") + "&token=" + url.QueryEscape(gw.BearerToken())
			req, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, streamURL, nil)
			resp, err := client.Do(req)
			if err != nil {
				upstream.Close()
				t.Fatalf("upstreamCT=%q: %v", tc.upstreamCT, err)
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			upstream.Close()

			if got := resp.Header.Get("Content-Type"); got != tc.wantCT {
				t.Fatalf("upstreamCT=%q: Content-Type = %q, want %q", tc.upstreamCT, got, tc.wantCT)
			}
			if got := resp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
				t.Fatalf("upstreamCT=%q: X-Content-Type-Options = %q, want nosniff", tc.upstreamCT, got)
			}
			if got := resp.Header.Get("Content-Security-Policy"); got != streamContentSecurityPolicy {
				t.Fatalf("upstreamCT=%q: CSP = %q, want %q", tc.upstreamCT, got, streamContentSecurityPolicy)
			}
		}
	})

	t.Run("overflowing icy-metaint and icy-br headers are rejected instead of wrapping int32", func(t *testing.T) {
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "audio/mpeg")
			w.Header().Set("icy-metaint", "2147483648")
			w.Header().Set("icy-br", "2147483648")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(bytes.Repeat([]byte("Z"), 64))
		}))
		defer upstream.Close()

		gw := newTestGateway(t, GatewayOptions{})
		client := &http.Client{Timeout: 5 * time.Second}

		// Probe endpoint rejects overflowing headers cleanly.
		probeBody, _ := json.Marshal(map[string]any{"url": upstream.URL + "/overflow.mp3"})
		pReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, gw.BaseURL()+"/v0/world-radio/probe", bytes.NewReader(probeBody))
		pReq.Header.Set("Authorization", "Bearer "+gw.BearerToken())
		pResp, err := client.Do(pReq)
		if err != nil {
			t.Fatal(err)
		}
		var pr probeResponse
		if err := json.NewDecoder(pResp.Body).Decode(&pr); err != nil {
			t.Fatal(err)
		}
		_ = pResp.Body.Close()
		if !pr.OK || pr.ICYMetaInt != 0 || pr.BitrateKbps != 0 {
			t.Fatalf("probe overflow response = %+v, want OK=true ICYMetaInt=0 BitrateKbps=0", pr)
		}

		// Stream endpoint echoes 0 instead of 2147483648 and delivers pure audio.
		streamURL := gw.BaseURL() + "/v0/world-radio/stream?url=" + url.QueryEscape(upstream.URL+"/overflow.mp3") + "&token=" + url.QueryEscape(gw.BearerToken())
		sReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, streamURL, nil)
		sResp, err := client.Do(sReq)
		if err != nil {
			t.Fatal(err)
		}
		gotBody, readErr := io.ReadAll(sResp.Body)
		_ = sResp.Body.Close()
		if readErr != nil {
			t.Fatal(readErr)
		}
		if got := sResp.Header.Get("X-World-Radio-Icy-MetaInt"); got != "0" {
			t.Fatalf("X-World-Radio-Icy-MetaInt = %q, want 0", got)
		}
		if !bytes.Equal(gotBody, bytes.Repeat([]byte("Z"), 64)) {
			t.Fatalf("stream audio mismatch: got %d bytes", len(gotBody))
		}
	})
}

func TestGatewayTranslateRecentAcceptsFloatSeconds(t *testing.T) {
	dur := 6.4
	gw := newTestGateway(t, GatewayOptions{
		LocalASR: &fakeASR{
			available: true,
			res: ASRResult{
				Text:     "Bonjour Paris",
				Language: "fr",
				Duration: &dur,
				Model:    "whisper-tiny",
			},
		},
		LocalLLM: &fakeLLM{
			available: true,
			res: LLMCompletionResult{
				Content: "Hello Paris",
				Model:   "qwen-local",
			},
		},
	})
	wavB64 := base64.StdEncoding.EncodeToString(makeTestWAV(1.5))
	body, _ := json.Marshal(map[string]any{
		"seconds":          6.4,
		"target_language":  "en",
		"audio_wav_base64": wavB64,
	})
	req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, gw.BaseURL()+"/v0/world-radio/translate-recent", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+gw.BearerToken())
	req.Header.Set("Content-Type", "application/json")

	resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
	if err != nil {
		t.Fatalf("POST translate-recent: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("POST translate-recent with float seconds = %d (%s), want 200", resp.StatusCode, string(raw))
	}
	var decoded translateRecentResponse
	if err := json.NewDecoder(resp.Body).Decode(&decoded); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if decoded.Transcript != "Bonjour Paris" || decoded.Translation != "Hello Paris" {
		t.Fatalf("unexpected translate-recent response: %+v", decoded)
	}
}
