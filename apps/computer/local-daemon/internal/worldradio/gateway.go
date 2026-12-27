package worldradio

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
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

	lifecycleMu    sync.Mutex
	mu             sync.Mutex
	closed         bool
	baseCtx        context.Context
	baseCancel     context.CancelFunc
	listener       net.Listener
	server         *http.Server
	serveDone      chan struct{}
	baseURL        string
	descriptorPath string

	sessionMu sync.Mutex
	active    *activeStreamSession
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
	stopBaseWatch := context.AfterFunc(g.runContext(), cancel)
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
	runCtx := g.runContext()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-runCtx.Done():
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
