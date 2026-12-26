package worldradio

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	gatewayDirName               = "world-radio"
	gatewayFileName              = "gateway.json"
	defaultBindAddr              = "127.0.0.1:0"
	defaultProbeTimeoutMs        = 3000
	minProbeTimeoutMs            = 500
	maxProbeTimeoutMs            = 5000
	probeVerifyBytes             = 512
	defaultStreamStatsInterval   = 2 * time.Second
	sseKeepaliveInterval         = 15 * time.Second
	streamCopyChunkBytes         = 8 * 1024
	maxProbeJSONBodyBytes        = 64 << 10
	maxAITuneJSONBodyBytes       = 32 << 10
	maxTTSJSONBodyBytes          = 16 << 10
	maxTranslateWAVBytes         = 2 << 20
	maxTranslateJSONBodyBytes    = 3 << 20
	maxTTSWhisperChars           = 300
	maxSessionOrStationIDLen     = 128
	localLLMTranslateTimeout     = 10 * time.Second
	localLLMTuneTimeout          = 6 * time.Second
	defaultFallbackBitrateKbps   = 128
	defaultFallbackAudioMimeType = "audio/mpeg"
	safeFallbackBinaryMimeType   = "application/octet-stream"
	streamContentSecurityPolicy  = "default-src 'none'; sandbox"
)

var allowedStreamMimeTypes = map[string]struct{}{
	"audio/mpeg":                    {},
	"audio/mp3":                     {},
	"audio/aac":                     {},
	"audio/aacp":                    {},
	"audio/mp4":                     {},
	"audio/x-m4a":                   {},
	"audio/ogg":                     {},
	"audio/opus":                    {},
	"audio/webm":                    {},
	"audio/flac":                    {},
	"audio/x-flac":                  {},
	"audio/wav":                     {},
	"audio/x-wav":                   {},
	"audio/mpegurl":                 {},
	"audio/x-mpegurl":               {},
	"audio/x-scpls":                 {},
	"application/ogg":               {},
	"application/vnd.apple.mpegurl": {},
	"application/x-mpegurl":         {},
	"application/octet-stream":      {},
}

var (
	// ErrLocalASRUnavailable indicates no on-device ASR engine/model is ready.
	ErrLocalASRUnavailable = errors.New("local ASR is unavailable")
	// ErrLocalTTSUnavailable indicates no on-device TTS engine/model is ready.
	ErrLocalTTSUnavailable = errors.New("local TTS is unavailable")
	// ErrLocalLLMUnavailable indicates no already-loaded loopback LLM is available.
	ErrLocalLLMUnavailable = errors.New("hot loopback local LLM is unavailable")
)

// GatewayDescriptor records the live loopback endpoint and Bearer token written
// to <StateDirectory>/world-radio/gateway.json (mode 0600).
type GatewayDescriptor struct {
	BaseURL   string `json:"base_url"`
	Token     string `json:"token"`
	PID       int    `json:"pid"`
	UpdatedAt string `json:"updated_at"`
}

// NetworkRecorder receives World Radio network activity accounting events.
type NetworkRecorder interface {
	RecordWorldRadioDownstream(host string, receivedBytes int64, state string)
	RecordWorldRadioBlocked(host string)
}

// ASRRequest carries a 16 kHz mono WAV clip for on-device transcription.
type ASRRequest struct {
	AudioWavBase64 string
	Language       string
}

// ASRResult carries an on-device transcription outcome.
type ASRResult struct {
	Text     string
	Language string
	Duration *float64
	Model    string
}

// LocalASR abstracts on-device speech-to-text transcription.
type LocalASR interface {
	Available() bool
	Transcribe(ctx context.Context, req ASRRequest) (ASRResult, error)
}

// TTSRequest carries short text for on-device speech synthesis.
type TTSRequest struct {
	Text     string
	Voice    string
	Speed    *float64
	Language string
}

// TTSResult carries on-device synthesized WAV audio.
type TTSResult struct {
	AudioWavBase64  string
	ContentType     string
	SampleRate      int
	DurationSeconds float64
	Model           string
	Voice           string
}

// LocalTTS abstracts on-device text-to-speech synthesis.
type LocalTTS interface {
	Available() bool
	Synthesize(ctx context.Context, req TTSRequest) (TTSResult, error)
}

// LLMCompletionRequest is a loopback-only chat completion request for a hot local LLM.
type LLMCompletionRequest struct {
	SystemPrompt string
	UserPrompt   string
	JSONSchema   map[string]any
}

// LLMCompletionResult holds one loopback local LLM completion response.
type LLMCompletionResult struct {
	Content string
	Model   string
}

// LocalLLM abstracts an already-loaded ("hot") loopback local LLM without ever
// cold-loading models into unified memory.
type LocalLLM interface {
	Available() bool
	Complete(ctx context.Context, req LLMCompletionRequest) (LLMCompletionResult, error)
}

// GatewayOptions configures a World Radio loopback HTTP/SSE Gateway.
type GatewayOptions struct {
	StateDirectory string
	ListenAddress  string
	BearerToken    string
	AllowedOrigins []string
	AirGap         *AirGapController
	AirGapChecker  AirGapChecker
	UpstreamGuard  *UpstreamGuard
	Recorder       NetworkRecorder
	LocalASR       LocalASR
	LocalTTS       LocalTTS
	LocalLLM       LocalLLM
	StatsInterval  time.Duration
	Now            func() time.Time
}

type activeStreamSession struct {
	id            string
	stationID     string
	host          string
	icyMetaInt    atomic.Int32
	bitrateKbps   atomic.Int32
	bytesReceived atomic.Int64
	airGapCut     atomic.Bool
	ringBuf       *RingBuffer
	cancel        context.CancelFunc
}

// Gateway serves the loopback World Radio HTTP/SSE API.
type Gateway struct {
	stateDirectory string
	listenAddress  string
	bearerToken    string
	allowedOrigins map[string]struct{}
	airGapCtrl     *AirGapController
	airGapChecker  AirGapChecker
	guard          *UpstreamGuard
	httpClient     *http.Client
	recorder       NetworkRecorder
	localASR       LocalASR
	localTTS       LocalTTS
	localLLM       LocalLLM
	hub            *SessionEventHub
	statsInterval  time.Duration
	now            func() time.Time

	baseCtx    context.Context
	baseCancel context.CancelFunc

	mu             sync.Mutex
	closed         bool
	listener       net.Listener
	server         *http.Server
	baseURL        string
	descriptorPath string

	sessionMu sync.Mutex
	active    *activeStreamSession
}

// NewGateway constructs a World Radio loopback HTTP/SSE gateway with strict
// SSRF, CORS, constant-time Bearer token, and Air-Gap protections.
func NewGateway(opts GatewayOptions) (*Gateway, error) {
	listenAddr := strings.TrimSpace(opts.ListenAddress)
	if listenAddr == "" {
		listenAddr = defaultBindAddr
	}
	if err := validateLoopbackBindAddr(listenAddr); err != nil {
		return nil, err
	}
	token := strings.TrimSpace(opts.BearerToken)
	if token == "" {
		generated, err := randomHexToken(32)
		if err != nil {
			return nil, fmt.Errorf("generate world radio gateway token: %w", err)
		}
		token = generated
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	statsInterval := opts.StatsInterval
	if statsInterval <= 0 {
		statsInterval = defaultStreamStatsInterval
	}

	airGapCtrl := opts.AirGap
	airGapChecker := opts.AirGapChecker
	if airGapCtrl == nil && airGapChecker == nil {
		airGapCtrl = NewAirGapController(AirGapOptions{
			StateDirectory: opts.StateDirectory,
		})
	}
	if airGapChecker == nil {
		airGapChecker = airGapCtrl
	}

	guard := opts.UpstreamGuard
	if guard == nil {
		guard = NewUpstreamGuard(SSRFClientOptions{
			AirGap: airGapChecker,
		})
	} else if guard.airGap == nil {
		guard.airGap = airGapChecker
	}

	recorder := opts.Recorder
	if recorder == nil {
		recorder = &networkactivity.Device
	}

	allowed := make(map[string]struct{}, len(opts.AllowedOrigins))
	for _, rawOrigin := range opts.AllowedOrigins {
		if canonical, ok := normalizeAllowedOrigin(rawOrigin); ok {
			allowed[canonical] = struct{}{}
		}
	}

	baseCtx, baseCancel := context.WithCancel(context.Background())
	gw := &Gateway{
		stateDirectory: strings.TrimSpace(opts.StateDirectory),
		listenAddress:  listenAddr,
		bearerToken:    token,
		allowedOrigins: allowed,
		airGapCtrl:     airGapCtrl,
		airGapChecker:  airGapChecker,
		guard:          guard,
		httpClient:     guard.NewHTTPClient(),
		recorder:       recorder,
		localASR:       opts.LocalASR,
		localTTS:       opts.LocalTTS,
		localLLM:       opts.LocalLLM,
		hub:            NewSessionEventHub(nowFn),
		statsInterval:  statsInterval,
		now:            nowFn,
		baseCtx:        baseCtx,
		baseCancel:     baseCancel,
	}
	if gw.airGapCtrl != nil {
		gw.airGapCtrl.OnEnabled(gw.cutActiveSessionForAirGap)
	}
	return gw, nil
}

// Start binds the loopback HTTP listener and writes gateway.json (mode 0600)
// when StateDirectory is configured. Calling Start when already started is a no-op.
func (g *Gateway) Start() error {
	if g == nil {
		return nil
	}
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return errors.New("world radio gateway is closed")
	}
	if g.listener != nil {
		g.mu.Unlock()
		return nil
	}
	ln, err := net.Listen("tcp", g.listenAddress)
	if err != nil {
		g.mu.Unlock()
		return fmt.Errorf("listen world radio gateway on %s: %w", g.listenAddress, err)
	}
	baseURL := "http://" + ln.Addr().String()
	srv := &http.Server{
		Handler:           g.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	g.listener = ln
	g.server = srv
	g.baseURL = baseURL
	g.mu.Unlock()

	if g.stateDirectory != "" {
		if err := g.writeGatewayDescriptor(baseURL); err != nil {
			g.mu.Lock()
			g.listener = nil
			g.server = nil
			g.baseURL = ""
			g.mu.Unlock()
			_ = ln.Close()
			return fmt.Errorf("write world radio gateway descriptor: %w", err)
		}
	}

	go func() {
		serveErr := srv.Serve(ln)
		if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			slog.Warn("world_radio.gateway_stopped", "error", serveErr)
		}
	}()
	return nil
}

// BaseURL returns the active loopback base URL, or empty if not started.
func (g *Gateway) BaseURL() string {
	if g == nil {
		return ""
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.baseURL
}

// BearerToken returns the per-process loopback Bearer token.
func (g *Gateway) BearerToken() string {
	if g == nil {
		return ""
	}
	return g.bearerToken
}

// SetAirGapped updates the runtime air-gap toggle. Enabling it immediately
// cancels any active radio stream and zeroes its volatile RAM buffer.
func (g *Gateway) SetAirGapped(enabled bool) {
	if g == nil {
		return
	}
	if g.airGapCtrl != nil {
		g.airGapCtrl.SetAirGapped(enabled)
	} else if enabled {
		g.cutActiveSessionForAirGap()
	}
}

// IsAirGapped reports whether Air-Gapped enforcement is currently active.
func (g *Gateway) IsAirGapped() bool {
	if g == nil || g.airGapChecker == nil {
		return false
	}
	return g.airGapChecker.IsAirGapped()
}

// Close cancels active radio streams, zeroes volatile RAM buffers, shuts down
// the loopback HTTP server, and removes gateway.json.
func (g *Gateway) Close(ctx context.Context) error {
	if g == nil {
		return nil
	}
	g.mu.Lock()
	g.closed = true
	srv := g.server
	descPath := g.descriptorPath
	g.server = nil
	g.listener = nil
	g.baseURL = ""
	g.descriptorPath = ""
	g.mu.Unlock()

	g.baseCancel()
	g.stopActiveSession()

	var errs []error
	if srv != nil {
		shutdownErr := srv.Shutdown(ctx)
		if shutdownErr != nil && !errors.Is(shutdownErr, http.ErrServerClosed) {
			errs = append(errs, shutdownErr)
		}
	}
	g.httpClient.CloseIdleConnections()
	if descPath != "" {
		_ = os.Remove(descPath)
	}
	return errors.Join(errs...)
}

// Handler returns the HTTP handler enforcing loopback Host checks, allowlisted
// CORS, constant-time Bearer token auth, and all 7 frozen World Radio routes.
func (g *Gateway) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/v0/world-radio/health", g.handleHealth)
	mux.HandleFunc("/v0/world-radio/probe", g.handleProbe)
	mux.HandleFunc("/v0/world-radio/stream", g.handleStream)
	mux.HandleFunc("/v0/world-radio/icy-events", g.handleICYEvents)
	mux.HandleFunc("/v0/world-radio/translate-recent", g.handleTranslateRecent)
	mux.HandleFunc("/v0/world-radio/ai-tune", g.handleAITune)
	mux.HandleFunc("/v0/world-radio/tts-whisper", g.handleTTSWhisper)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "" && !isLoopbackRequestHost(r.Host) {
			writeGatewayError(w, http.StatusForbidden, "FORBIDDEN_HOST", "World Radio gateway accepts loopback Host headers only.")
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			canonicalOrigin, ok := parseCanonicalHTTPOrigin(origin)
			if !ok || !g.isAllowedOrigin(canonicalOrigin) {
				writeGatewayError(w, http.StatusForbidden, "FORBIDDEN_ORIGIN", "Cross-origin request is not permitted for the World Radio gateway.")
				return
			}
			setCORSHeaders(w, canonicalOrigin)
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		allowQueryToken := r.URL.Path == "/v0/world-radio/stream" || r.URL.Path == "/v0/world-radio/icy-events"
		if !g.authorizeRequest(r, allowQueryToken) {
			writeGatewayError(w, http.StatusUnauthorized, "UNAUTHENTICATED", "Valid World Radio gateway Bearer token is required.")
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func (g *Gateway) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeGatewayError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use GET for World Radio health.")
		return
	}
	g.sessionMu.Lock()
	cur := g.active
	g.sessionMu.Unlock()

	activeID := ""
	bufferSeconds := 0.0
	if cur != nil {
		activeID = cur.id
		bitrate := int(cur.bitrateKbps.Load())
		if bitrate <= 0 {
			bitrate = defaultFallbackBitrateKbps
		}
		bufferSeconds = cur.ringBuf.DurationSeconds(bitrate)
	}

	writeGatewayJSON(w, http.StatusOK, map[string]any{
		"ok":                  true,
		"air_gapped":          g.IsAirGapped(),
		"active_session_id":   activeID,
		"buffer_seconds":      bufferSeconds,
		"local_asr_available": g.localASR != nil && g.localASR.Available(),
		"local_tts_available": g.localTTS != nil && g.localTTS.Available(),
		"local_llm_available": g.localLLM != nil && g.localLLM.Available(),
	})
}

type probeRequest struct {
	URL       string `json:"url"`
	TimeoutMs int    `json:"timeout_ms,omitempty"`
}

type probeResponse struct {
	OK          bool   `json:"ok"`
	ResolvedURL string `json:"resolved_url"`
	ContentType string `json:"content_type"`
	BitrateKbps int    `json:"bitrate_kbps"`
	ICYName     string `json:"icy_name"`
	ICYMetaInt  int    `json:"icy_metaint"`
	LatencyMs   int64  `json:"latency_ms"`
	ErrorCode   string `json:"error_code,omitempty"`
	Code        string `json:"code,omitempty"`
	Message     string `json:"message,omitempty"`
}

func (g *Gateway) handleProbe(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeGatewayError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use POST for World Radio probe.")
		return
	}
	rawBody, err := readBoundedBody(r.Body, maxProbeJSONBodyBytes)
	if err != nil {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", err.Error())
		return
	}
	var req probeRequest
	if err := json.Unmarshal(rawBody, &req); err != nil {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "Invalid JSON probe body.")
		return
	}
	targetURL := strings.TrimSpace(req.URL)
	if targetURL == "" {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "url is required.")
		return
	}

	if g.IsAirGapped() {
		g.recorder.RecordWorldRadioBlocked(targetURL)
		writeGatewayJSON(w, http.StatusForbidden, probeResponse{
			OK:        false,
			Code:      "AIR_GAPPED",
			ErrorCode: "AIR_GAPPED",
			Message:   "World Radio outbound streaming is disabled in Air-Gapped mode.",
		})
		return
	}

	parsedURL, err := g.guard.ValidateURL(targetURL)
	if err != nil {
		if errors.Is(err, ErrSSRFBlocked) || errors.Is(err, ErrDisallowedScheme) {
			g.recorder.RecordWorldRadioBlocked(targetURL)
			writeGatewayJSON(w, http.StatusForbidden, probeResponse{
				OK:        false,
				Code:      "SSRF_BLOCKED",
				ErrorCode: "SSRF_BLOCKED",
				Message:   "Stream URL is blocked by public-IP SSRF policy.",
			})
			return
		}
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "Invalid radio stream URL.")
		return
	}

	timeoutMs := req.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = defaultProbeTimeoutMs
	}
	if timeoutMs < minProbeTimeoutMs {
		timeoutMs = minProbeTimeoutMs
	}
	if timeoutMs > maxProbeTimeoutMs {
		timeoutMs = maxProbeTimeoutMs
	}

	probeCtx, cancel := context.WithTimeout(r.Context(), time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()

	start := g.now()
	upReq, err := http.NewRequestWithContext(probeCtx, http.MethodGet, parsedURL.String(), nil)
	if err != nil {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "Failed to build probe request.")
		return
	}
	upReq.Header["Icy-MetaData"] = []string{"1"}
	upReq.Header.Set("Accept", "*/*")

	resp, err := g.httpClient.Do(upReq)
	latencyMs := max(int64(0), g.now().Sub(start).Milliseconds())
	if err != nil {
		if errors.Is(err, ErrAirGapped) {
			g.recorder.RecordWorldRadioBlocked(targetURL)
			writeGatewayJSON(w, http.StatusForbidden, probeResponse{
				OK:        false,
				LatencyMs: latencyMs,
				Code:      "AIR_GAPPED",
				ErrorCode: "AIR_GAPPED",
				Message:   "World Radio outbound streaming is disabled in Air-Gapped mode.",
			})
			return
		}
		if errors.Is(err, ErrSSRFBlocked) || errors.Is(err, ErrDisallowedScheme) {
			g.recorder.RecordWorldRadioBlocked(targetURL)
			writeGatewayJSON(w, http.StatusForbidden, probeResponse{
				OK:        false,
				LatencyMs: latencyMs,
				Code:      "SSRF_BLOCKED",
				ErrorCode: "SSRF_BLOCKED",
				Message:   "Stream redirect target is blocked by public-IP SSRF policy.",
			})
			return
		}
		errCode := "UPSTREAM_UNREACHABLE"
		switch {
		case errors.Is(err, ErrTooManyRedirects):
			errCode = "TOO_MANY_REDIRECTS"
		case errors.Is(err, context.DeadlineExceeded) || probeCtx.Err() == context.DeadlineExceeded:
			errCode = "TIMEOUT"
		}
		writeGatewayJSON(w, http.StatusOK, probeResponse{
			OK:        false,
			LatencyMs: latencyMs,
			ErrorCode: errCode,
		})
		return
	}
	defer func() {
		cancel()
		_ = resp.Body.Close()
	}()

	resolvedURL := parsedURL.String()
	finalHost := parsedURL.Host
	if resp.Request != nil && resp.Request.URL != nil {
		resolvedURL = resp.Request.URL.String()
		finalHost = resp.Request.URL.Host
	}
	contentType := strings.TrimSpace(resp.Header.Get("Content-Type"))
	metaInt, bitrateKbps, icyName := ParseICYHeaders(resp.Header)

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		g.recorder.RecordWorldRadioDownstream(finalHost, 0, "error")
		writeGatewayJSON(w, http.StatusOK, probeResponse{
			OK:          false,
			ResolvedURL: resolvedURL,
			ContentType: contentType,
			BitrateKbps: bitrateKbps,
			ICYName:     icyName,
			ICYMetaInt:  metaInt,
			LatencyMs:   latencyMs,
			ErrorCode:   "UPSTREAM_HTTP_ERROR",
		})
		return
	}

	var sample [probeVerifyBytes]byte
	totalRead := 0
	var readErr error
	for totalRead < len(sample) {
		n, rErr := resp.Body.Read(sample[totalRead:])
		totalRead += n
		if rErr != nil {
			readErr = rErr
			break
		}
	}
	cancel()
	latencyMs = max(int64(0), g.now().Sub(start).Milliseconds())

	if totalRead == 0 {
		g.recorder.RecordWorldRadioDownstream(finalHost, 0, "error")
		errCode := "EMPTY_STREAM"
		if errors.Is(readErr, context.DeadlineExceeded) || probeCtx.Err() == context.DeadlineExceeded {
			errCode = "TIMEOUT"
		}
		writeGatewayJSON(w, http.StatusOK, probeResponse{
			OK:          false,
			ResolvedURL: resolvedURL,
			ContentType: contentType,
			BitrateKbps: bitrateKbps,
			ICYName:     icyName,
			ICYMetaInt:  metaInt,
			LatencyMs:   latencyMs,
			ErrorCode:   errCode,
		})
		return
	}

	g.recorder.RecordWorldRadioDownstream(finalHost, int64(totalRead), "done")
	writeGatewayJSON(w, http.StatusOK, probeResponse{
		OK:          true,
		ResolvedURL: resolvedURL,
		ContentType: contentType,
		BitrateKbps: bitrateKbps,
		ICYName:     icyName,
		ICYMetaInt:  metaInt,
		LatencyMs:   latencyMs,
	})
}

func (g *Gateway) handleStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeGatewayError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use GET for World Radio stream.")
		return
	}
	q := r.URL.Query()
	rawURL := strings.TrimSpace(q.Get("url"))
	if rawURL == "" {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "url query parameter is required.")
		return
	}
	stationID := sanitizeShortID(q.Get("station_id"))
	sessionID := sanitizeShortID(q.Get("session_id"))
	if sessionID == "" {
		var err error
		sessionID, err = randomHexToken(12)
		if err != nil {
			writeGatewayError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "Failed to allocate session ID.")
			return
		}
	}

	if g.IsAirGapped() {
		g.recorder.RecordWorldRadioBlocked(rawURL)
		g.hub.PublishStreamError(sessionID, "AIR_GAPPED", "World Radio outbound streaming is disabled in Air-Gapped mode.")
		writeGatewayError(w, http.StatusForbidden, "AIR_GAPPED", "World Radio outbound streaming is disabled in Air-Gapped mode.")
		return
	}

	parsedURL, err := g.guard.ValidateURL(rawURL)
	if err != nil {
		if errors.Is(err, ErrSSRFBlocked) || errors.Is(err, ErrDisallowedScheme) {
			g.recorder.RecordWorldRadioBlocked(rawURL)
			g.hub.PublishStreamError(sessionID, "SSRF_BLOCKED", "Stream URL is blocked by public-IP SSRF policy.")
			writeGatewayError(w, http.StatusForbidden, "SSRF_BLOCKED", "Stream URL is blocked by public-IP SSRF policy.")
			return
		}
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "Invalid radio stream URL.")
		return
	}

	streamCtx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stopBaseWatch := context.AfterFunc(g.baseCtx, cancel)
	defer stopBaseWatch()

	sess := &activeStreamSession{
		id:        sessionID,
		stationID: stationID,
		host:      parsedURL.Host,
		ringBuf:   NewRingBuffer(DefaultRingBufferMaxBytes),
		cancel:    cancel,
	}

	// Switching sessions cancels any prior active session and zeroes its RAM buffer.
	g.replaceActiveSession(sess)
	defer func() {
		sess.ringBuf.ZeroAndReset()
		g.clearActiveSessionIfCurrent(sess)
		g.hub.ClearSession(sessionID)
	}()

	upReq, err := http.NewRequestWithContext(streamCtx, http.MethodGet, parsedURL.String(), nil)
	if err != nil {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "Failed to construct upstream stream request.")
		return
	}
	upReq.Header["Icy-MetaData"] = []string{"1"}
	upReq.Header.Set("Accept", "*/*")

	resp, err := g.httpClient.Do(upReq)
	if err != nil {
		if errors.Is(err, ErrAirGapped) || sess.airGapCut.Load() || g.IsAirGapped() {
			g.recorder.RecordWorldRadioBlocked(rawURL)
			g.hub.PublishStreamError(sessionID, "AIR_GAPPED", "World Radio outbound streaming is disabled in Air-Gapped mode.")
			writeGatewayError(w, http.StatusForbidden, "AIR_GAPPED", "World Radio outbound streaming is disabled in Air-Gapped mode.")
			return
		}
		if errors.Is(err, ErrSSRFBlocked) || errors.Is(err, ErrDisallowedScheme) {
			g.recorder.RecordWorldRadioBlocked(rawURL)
			g.hub.PublishStreamError(sessionID, "SSRF_BLOCKED", "Stream redirect target is blocked by public-IP SSRF policy.")
			writeGatewayError(w, http.StatusForbidden, "SSRF_BLOCKED", "Stream redirect target is blocked by public-IP SSRF policy.")
			return
		}
		g.recorder.RecordWorldRadioDownstream(parsedURL.Host, 0, "error")
		g.hub.PublishStreamError(sessionID, "UPSTREAM_FAILED", "Failed to connect to upstream radio stream.")
		writeGatewayError(w, http.StatusBadGateway, "UPSTREAM_FAILED", "Failed to connect to upstream radio stream.")
		return
	}
	defer func() { _ = resp.Body.Close() }()

	finalHost := parsedURL.Host
	if resp.Request != nil && resp.Request.URL != nil && resp.Request.URL.Host != "" {
		finalHost = resp.Request.URL.Host
	}
	sess.host = finalHost

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		g.recorder.RecordWorldRadioDownstream(finalHost, 0, "error")
		g.hub.PublishStreamError(sessionID, "UPSTREAM_HTTP_ERROR", fmt.Sprintf("Upstream radio stream returned HTTP %d.", resp.StatusCode))
		writeGatewayError(w, http.StatusBadGateway, "UPSTREAM_HTTP_ERROR", fmt.Sprintf("Upstream radio stream returned HTTP %d.", resp.StatusCode))
		return
	}

	metaInt, bitrateKbps, _ := ParseICYHeaders(resp.Header)
	if metaInt < 0 || metaInt > math.MaxInt32 {
		metaInt = 0
	}
	if bitrateKbps < 0 || bitrateKbps > math.MaxInt32 {
		bitrateKbps = 0
	}
	sess.icyMetaInt.Store(int32(metaInt))
	sess.bitrateKbps.Store(int32(bitrateKbps))
	if bitrateKbps > 0 {
		sess.ringBuf.ConfigureBitrate(bitrateKbps)
	}

	contentType := sanitizeStreamContentType(resp.Header.Get("Content-Type"))
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", streamContentSecurityPolicy)
	w.Header().Set("X-World-Radio-Icy-MetaInt", strconv.Itoa(metaInt))
	if stationID != "" {
		w.Header().Set("X-World-Radio-Station-Id", stationID)
	}
	w.WriteHeader(http.StatusOK)
	flusher, _ := w.(http.Flusher)
	if flusher != nil {
		flusher.Flush()
	}

	var flushMu sync.Mutex
	var reportedBytes int64
	flushNetworkActivity := func(state string, force bool) {
		flushMu.Lock()
		defer flushMu.Unlock()
		total := sess.bytesReceived.Load()
		delta := total - reportedBytes
		if delta < 0 {
			delta = 0
		}
		if delta > 0 || force {
			reportedBytes += delta
			g.recorder.RecordWorldRadioDownstream(finalHost, delta, state)
		}
	}

	stopTicker := make(chan struct{})
	tickerDone := make(chan struct{})
	go func() {
		defer close(tickerDone)
		ticker := time.NewTicker(g.statsInterval)
		defer ticker.Stop()
		for {
			select {
			case <-stopTicker:
				return
			case <-streamCtx.Done():
				return
			case <-ticker.C:
				if g.IsAirGapped() {
					if sess.airGapCut.CompareAndSwap(false, true) {
						sess.ringBuf.ZeroAndReset()
						g.hub.PublishStreamError(sessionID, "AIR_GAPPED", "World Radio stream terminated by Air-Gapped mode.")
					}
					cancel()
					return
				}
				flushNetworkActivity("active", false)
				effBitrate := bitrateKbps
				if effBitrate <= 0 {
					effBitrate = defaultFallbackBitrateKbps
				}
				g.hub.PublishStreamStats(StreamStatsPayload{
					SessionID:     sessionID,
					StationID:     stationID,
					Host:          finalHost,
					BytesReceived: sess.bytesReceived.Load(),
					BitrateKbps:   bitrateKbps,
					BufferSeconds: sess.ringBuf.DurationSeconds(effBitrate),
					ICYMetaInt:    metaInt,
				})
			}
		}
	}()

	countingSrc := &atomicCountingReader{
		src:   resp.Body,
		total: &sess.bytesReceived,
	}
	demux := NewICYDemuxReader(countingSrc, metaInt, func(meta ICYMetadata) {
		g.hub.PublishICYTitle(sessionID, meta)
	})

	// Closing resp.Body when streamCtx cancels guarantees Read unblocks immediately.
	stopBodyClose := context.AfterFunc(streamCtx, func() {
		_ = resp.Body.Close()
	})
	defer stopBodyClose()

	buf := make([]byte, streamCopyChunkBytes)
	finalState := "done"
	for {
		n, readErr := demux.Read(buf)
		if n > 0 {
			if g.IsAirGapped() || sess.airGapCut.Load() {
				if sess.airGapCut.CompareAndSwap(false, true) {
					sess.ringBuf.ZeroAndReset()
					g.hub.PublishStreamError(sessionID, "AIR_GAPPED", "World Radio stream terminated by Air-Gapped mode.")
				}
				cancel()
				break
			}
			_, _ = sess.ringBuf.Write(buf[:n])
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				break
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
		if readErr != nil {
			if !errors.Is(readErr, io.EOF) && streamCtx.Err() == nil && !sess.airGapCut.Load() {
				finalState = "error"
				g.hub.PublishStreamError(sessionID, "UPSTREAM_READ_ERROR", "Upstream radio stream ended unexpectedly.")
			}
			break
		}
	}

	close(stopTicker)
	<-tickerDone
	flushNetworkActivity(finalState, true)
}

func (g *Gateway) handleICYEvents(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeGatewayError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Use GET for World Radio ICY events.")
		return
	}
	sessionID := sanitizeShortID(r.URL.Query().Get("session_id"))
	if sessionID == "" {
		writeGatewayError(w, http.StatusBadRequest, "INVALID_INPUT", "session_id query parameter is required.")
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeGatewayError(w, http.StatusInternalServerError, "STREAMING_UNSUPPORTED", "Response writer does not support SSE flushing.")
		return
	}

	// A client can start and finish a short stream as soon as it sees the
	// response. Subscribe first so clearing the session cache cannot lose titles.
	events, initial, unsub := g.hub.Subscribe(sessionID)
	defer unsub()

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", streamContentSecurityPolicy)
	w.WriteHeader(http.StatusOK)

	_, _ = io.WriteString(w, ": connected\n\n")
	flusher.Flush()

	writeEvent := func(ev SSEEvent) bool {
		if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.Event, ev.Data); err != nil {
			return false
		}
		flusher.Flush()
		return true
	}

	if initial != nil {
		if !writeEvent(*initial) {
			return
		}
	}

	keepalive := time.NewTicker(sseKeepaliveInterval)
	defer keepalive.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-g.baseCtx.Done():
			return
		case ev := <-events:
			if !writeEvent(ev) {
				return
			}
		case <-keepalive.C:
			if _, err := io.WriteString(w, ": keepalive\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func (g *Gateway) replaceActiveSession(next *activeStreamSession) {
	g.sessionMu.Lock()
	prev := g.active
	g.active = next
	g.sessionMu.Unlock()
	if prev != nil {
		prev.cancel()
		prev.ringBuf.ZeroAndReset()
		g.hub.ClearSession(prev.id)
	}
}

func (g *Gateway) clearActiveSessionIfCurrent(sess *activeStreamSession) {
	g.sessionMu.Lock()
	if g.active == sess {
		g.active = nil
	}
	g.sessionMu.Unlock()
}

func (g *Gateway) stopActiveSession() {
	g.sessionMu.Lock()
	prev := g.active
	g.active = nil
	g.sessionMu.Unlock()
	if prev != nil {
		prev.cancel()
		prev.ringBuf.ZeroAndReset()
		g.hub.ClearSession(prev.id)
	}
}

func (g *Gateway) cutActiveSessionForAirGap() {
	g.sessionMu.Lock()
	cur := g.active
	g.active = nil
	g.sessionMu.Unlock()
	if cur != nil {
		if cur.airGapCut.CompareAndSwap(false, true) {
			cur.ringBuf.ZeroAndReset()
			g.hub.PublishStreamError(cur.id, "AIR_GAPPED", "World Radio stream terminated by Air-Gapped mode.")
		}
		cur.cancel()
		g.hub.ClearSession(cur.id)
	}
}

func (g *Gateway) authorizeRequest(r *http.Request, allowQueryToken bool) bool {
	if g.bearerToken == "" {
		return false
	}
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if strings.HasPrefix(auth, "Bearer ") {
		got := strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
		if got != "" && subtle.ConstantTimeCompare([]byte(got), []byte(g.bearerToken)) == 1 {
			return true
		}
	}
	if allowQueryToken {
		got := strings.TrimSpace(r.URL.Query().Get("token"))
		if got != "" && subtle.ConstantTimeCompare([]byte(got), []byte(g.bearerToken)) == 1 {
			return true
		}
	}
	return false
}

func (g *Gateway) isAllowedOrigin(canonicalOrigin string) bool {
	if _, ok := g.allowedOrigins[canonicalOrigin]; ok {
		return true
	}
	parsed, err := url.Parse(canonicalOrigin)
	if err != nil || parsed.Scheme != "http" {
		return false
	}
	host := strings.ToLower(parsed.Hostname())
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}

func setCORSHeaders(w http.ResponseWriter, origin string) {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", origin)
	h.Add("Vary", "Origin")
	h.Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
	h.Set("Access-Control-Expose-Headers", "X-World-Radio-Icy-MetaInt, X-World-Radio-Station-Id, Content-Type")
}

func normalizeAllowedOrigin(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "null" {
		return "", false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" || parsed.User != nil {
		return "", false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	host := strings.ToLower(parsed.Host)
	if (scheme == "http" && strings.HasSuffix(host, ":80")) || (scheme == "https" && strings.HasSuffix(host, ":443")) {
		if h, _, splitErr := net.SplitHostPort(host); splitErr == nil {
			if strings.Contains(h, ":") {
				host = "[" + h + "]"
			} else {
				host = h
			}
		}
	}
	return scheme + "://" + host, true
}

func parseCanonicalHTTPOrigin(raw string) (string, bool) {
	if raw == "" || raw == "null" {
		return "", false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] <= 0x20 || raw[i] == 0x7f {
			return "", false
		}
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" || parsed.User != nil {
		return "", false
	}
	if parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", false
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	canonical := scheme + "://" + strings.ToLower(parsed.Host)
	if strings.ToLower(raw) != canonical {
		return "", false
	}
	return canonical, true
}

func (g *Gateway) writeGatewayDescriptor(baseURL string) error {
	dir := filepath.Join(g.stateDirectory, gatewayDirName)
	if info, err := os.Lstat(dir); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("world radio gateway directory %q is a symlink or non-directory", dir)
		}
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if runtime.GOOS != "windows" {
		//nolint:gosec // G302: owner-only directory requires execute bit (0o700) to traverse.
		if err := os.Chmod(dir, 0o700); err != nil {
			return err
		}
	}
	target := filepath.Join(dir, gatewayFileName)
	targetInfo, targetErr := os.Lstat(target)
	if targetErr == nil && targetInfo.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("world radio gateway descriptor %q is a symlink", target)
	}
	desc := GatewayDescriptor{
		BaseURL:   baseURL,
		Token:     g.bearerToken,
		PID:       os.Getpid(),
		UpdatedAt: g.now().UTC().Format(time.RFC3339),
	}
	data, err := json.MarshalIndent(desc, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp, err := os.CreateTemp(dir, "gateway-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	g.mu.Lock()
	g.descriptorPath = target
	g.mu.Unlock()
	return nil
}

type gatewayAPIError struct {
	status  int
	code    string
	message string
}

func (e *gatewayAPIError) Error() string { return e.message }

type atomicCountingReader struct {
	src   io.Reader
	total *atomic.Int64
}

func (r *atomicCountingReader) Read(p []byte) (int, error) {
	n, err := r.src.Read(p)
	if n > 0 {
		r.total.Add(int64(n))
	}
	return n, err
}

func readBoundedBody(body io.Reader, limit int64) ([]byte, error) {
	raw, err := io.ReadAll(io.LimitReader(body, limit+1))
	if err != nil {
		return nil, errors.New("failed to read JSON request body")
	}
	if int64(len(raw)) > limit {
		return nil, errors.New("JSON request body exceeds size limit")
	}
	return raw, nil
}

func sanitizeShortID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if len(trimmed) > maxSessionOrStationIDLen {
		trimmed = trimmed[:maxSessionOrStationIDLen]
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < 0x20 || trimmed[i] == 0x7f {
			return ""
		}
	}
	return trimmed
}

func isLoopbackRequestHost(requestHost string) bool {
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

func validateLoopbackBindAddr(addr string) error {
	host, portStr, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return fmt.Errorf("world radio gateway bind address %q must be host:port", addr)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 0 || port > 65535 {
		return fmt.Errorf("world radio gateway port %q is invalid", portStr)
	}
	if !strings.EqualFold(host, "localhost") {
		ip := net.ParseIP(strings.TrimPrefix(strings.TrimSuffix(host, "]"), "["))
		if ip == nil || !ip.IsLoopback() {
			return fmt.Errorf("world radio gateway bind host %q must be a loopback address", host)
		}
	}
	return nil
}

func randomHexToken(numBytes int) (string, error) {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func sanitizeStreamContentType(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return defaultFallbackAudioMimeType
	}
	mediaType, _, err := mime.ParseMediaType(trimmed)
	if err != nil {
		return safeFallbackBinaryMimeType
	}
	if _, ok := allowedStreamMimeTypes[mediaType]; ok {
		return mediaType
	}
	return safeFallbackBinaryMimeType
}

func writeGatewayJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeGatewayError(w http.ResponseWriter, status int, code, message string) {
	writeGatewayJSON(w, status, map[string]any{
		"code":    code,
		"message": message,
	})
}
