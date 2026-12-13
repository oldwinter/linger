package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/worldradio"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	worldRadioLocalLLMTimeout      = 10 * time.Second
	maxWorldRadioLocalLLMBodyBytes = 1 << 20
)

type localSpeechSnapshotProvider interface {
	Snapshot() *wire.LocalSpeechSnapshot
}

type localTtsSnapshotProvider interface {
	Snapshot() *wire.LocalTtsSnapshot
}

type daemonWorldRadioASR struct {
	speech LocalSpeechLibrary
}

func (a daemonWorldRadioASR) Available() bool {
	if a.speech == nil {
		return false
	}
	if sp, ok := a.speech.(localSpeechSnapshotProvider); ok {
		snap := sp.Snapshot()
		return snap != nil && snap.Available
	}
	return true
}

func (a daemonWorldRadioASR) Transcribe(ctx context.Context, req worldradio.ASRRequest) (worldradio.ASRResult, error) {
	if a.speech == nil {
		return worldradio.ASRResult{}, worldradio.ErrLocalASRUnavailable
	}
	res, err := a.speech.Transcribe(ctx, localmodels.SpeechTranscribeRequest{
		AudioWavBase64: req.AudioWavBase64,
		Language:       req.Language,
	})
	if err != nil {
		var speechErr *localmodels.SpeechTranscribeError
		if errors.As(err, &speechErr) && isSpeechUnavailableCode(speechErr.Code) {
			return worldradio.ASRResult{}, fmt.Errorf("%w: %v", worldradio.ErrLocalASRUnavailable, err)
		}
		return worldradio.ASRResult{}, err
	}
	return worldradio.ASRResult{
		Text:     res.Text,
		Language: res.Language,
		Duration: res.Duration,
		Model:    res.Model,
	}, nil
}

func isSpeechUnavailableCode(code string) bool {
	switch strings.ToUpper(strings.TrimSpace(code)) {
	case localmodels.CodeToolNotInstalled,
		localmodels.CodeSpeechUnsupported,
		"MODEL_FILES_MISSING",
		"ENGINE_NOT_INSTALLED",
		"NO_MODEL_LOADED",
		"SPEECH_UNAVAILABLE":
		return true
	default:
		return false
	}
}

type daemonWorldRadioTTS struct {
	tts LocalTtsLibrary
}

func (t daemonWorldRadioTTS) Available() bool {
	if t.tts == nil {
		return false
	}
	if tp, ok := t.tts.(localTtsSnapshotProvider); ok {
		snap := tp.Snapshot()
		return snap != nil && snap.Available
	}
	return true
}

func (t daemonWorldRadioTTS) Synthesize(ctx context.Context, req worldradio.TTSRequest) (worldradio.TTSResult, error) {
	if t.tts == nil {
		return worldradio.TTSResult{}, worldradio.ErrLocalTTSUnavailable
	}
	res, err := t.tts.Synthesize(ctx, localmodels.TtsSynthesizeRequest{
		Input:          req.Text,
		Voice:          req.Voice,
		Speed:          req.Speed,
		ResponseFormat: "wav",
	})
	if err != nil {
		var ttsErr *localmodels.TtsSynthesizeError
		if errors.As(err, &ttsErr) && isTTSUnavailableCode(ttsErr.Code) {
			return worldradio.TTSResult{}, fmt.Errorf("%w: %v", worldradio.ErrLocalTTSUnavailable, err)
		}
		return worldradio.TTSResult{}, err
	}
	return worldradio.TTSResult{
		AudioWavBase64:  res.AudioWavBase64,
		ContentType:     res.ContentType,
		SampleRate:      int(res.SampleRate),
		DurationSeconds: res.DurationSeconds,
		Model:           res.Model,
		Voice:           res.Voice,
	}, nil
}

func isTTSUnavailableCode(code string) bool {
	switch strings.ToUpper(strings.TrimSpace(code)) {
	case localmodels.CodeToolNotInstalled,
		localmodels.CodeTtsUnsupported,
		"MODEL_FILES_MISSING",
		"ENGINE_NOT_INSTALLED",
		"NO_MODEL_LOADED",
		"TTS_UNAVAILABLE":
		return true
	default:
		return false
	}
}

// daemonWorldRadioLLM invokes ONLY an already-loaded ("hot") loopback local LLM
// (reusing selectHotLoopbackClassifierModel / servedModelNameForRow /
// resolveHotClassifierAuth) so World Radio never triggers a cold model load on
// 24 GiB unified memory hosts.
type daemonWorldRadioLLM struct {
	daemon *Daemon
	client *http.Client
}

func newDaemonWorldRadioLLM(d *Daemon) *daemonWorldRadioLLM {
	baseTransport, ok := http.DefaultTransport.(*http.Transport)
	var tr *http.Transport
	if ok && baseTransport != nil {
		tr = baseTransport.Clone()
	} else {
		tr = &http.Transport{}
	}
	tr.Proxy = nil
	tr.DialContext = loopbackOnlyDialContext(5 * time.Second)
	return &daemonWorldRadioLLM{
		daemon: d,
		client: &http.Client{
			Transport: tr,
			Timeout:   worldRadioLocalLLMTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
}

func (l *daemonWorldRadioLLM) resolveHotTarget() (baseURL, servedModel, apiKey string, ok bool) {
	if l == nil || l.daemon == nil {
		return "", "", "", false
	}
	var snap *wire.LocalModelsSnapshot
	var authFn func(model wire.LocalModel, baseURL string) (servedModel, apiKey string, ok bool)
	var explicitDescPath string
	extGateway := l.daemon.externalGateway
	stateDir := l.daemon.stateDirectory

	if l.daemon.localAiControl != nil {
		l.daemon.localAiControl.mu.RLock()
		snapFn := l.daemon.localAiControl.localModelsSnapshot
		authFn = l.daemon.localAiControl.localModelAuthLookup
		explicitDescPath = l.daemon.localAiControl.omlxDescriptorPath
		if l.daemon.localAiControl.externalGateway != nil {
			extGateway = l.daemon.localAiControl.externalGateway
		}
		if l.daemon.localAiControl.stateDir != "" {
			stateDir = l.daemon.localAiControl.stateDir
		}
		l.daemon.localAiControl.mu.RUnlock()
		if snapFn != nil {
			snap = snapFn()
		}
	}
	if snap == nil {
		if sp, hasSnap := l.daemon.localModels.(localModelSnapshotProvider); hasSnap {
			snap = sp.Snapshot()
		}
	}
	if authFn == nil {
		if authProv, hasAuth := l.daemon.localModels.(localmodels.BackendAuthProvider); hasAuth {
			authFn = authProv.LookupProbeAuth
		}
	}

	row, rawBaseURL, modelName, found := selectHotLoopbackClassifierModel(snap)
	if !found || !isLoopbackEndpointURL(rawBaseURL) {
		return "", "", "", false
	}
	served, key := resolveHotClassifierAuth(row, rawBaseURL, modelName, authFn, explicitDescPath, extGateway, stateDir)
	return rawBaseURL, served, key, true
}

func (l *daemonWorldRadioLLM) Available() bool {
	_, _, _, ok := l.resolveHotTarget()
	return ok
}

func (l *daemonWorldRadioLLM) Complete(ctx context.Context, req worldradio.LLMCompletionRequest) (worldradio.LLMCompletionResult, error) {
	baseURL, servedModel, apiKey, ok := l.resolveHotTarget()
	if !ok {
		return worldradio.LLMCompletionResult{}, worldradio.ErrLocalLLMUnavailable
	}
	endpointURL := strings.TrimRight(baseURL, "/")
	if !strings.HasSuffix(endpointURL, "/chat/completions") {
		if strings.HasSuffix(endpointURL, "/v1") {
			endpointURL += "/chat/completions"
		} else {
			endpointURL += "/v1/chat/completions"
		}
	}

	bodyObj := map[string]any{
		"model":       servedModel,
		"temperature": 0,
		"messages": []map[string]string{
			{"role": "system", "content": req.SystemPrompt},
			{"role": "user", "content": req.UserPrompt},
		},
	}
	if req.JSONSchema != nil {
		bodyObj["response_format"] = map[string]any{
			"type":        "json_schema",
			"json_schema": req.JSONSchema,
		}
	}
	reqBytes, err := json.Marshal(bodyObj)
	if err != nil {
		return worldradio.LLMCompletionResult{}, err
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpointURL, bytes.NewReader(reqBytes))
	if err != nil {
		return worldradio.LLMCompletionResult{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set(privacy.HeaderOMLXCacheStore, "off")
	if apiKey != "" {
		httpReq.Header.Set("Authorization", "Bearer "+apiKey)
	}

	resp, err := l.client.Do(httpReq)
	if err != nil {
		return worldradio.LLMCompletionResult{}, err
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return worldradio.LLMCompletionResult{}, fmt.Errorf("hot loopback LLM returned HTTP %d", resp.StatusCode)
	}
	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, maxWorldRadioLocalLLMBodyBytes+1))
	if err != nil {
		return worldradio.LLMCompletionResult{}, err
	}
	if len(rawBody) > maxWorldRadioLocalLLMBodyBytes {
		return worldradio.LLMCompletionResult{}, errors.New("hot loopback LLM response exceeded size limit")
	}

	var completion struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(rawBody, &completion); err != nil {
		return worldradio.LLMCompletionResult{}, err
	}
	if len(completion.Choices) == 0 {
		return worldradio.LLMCompletionResult{}, errors.New("hot loopback LLM returned no choices")
	}
	return worldradio.LLMCompletionResult{
		Content: strings.TrimSpace(completion.Choices[0].Message.Content),
		Model:   servedModel,
	}, nil
}

func loopbackOnlyDialContext(timeout time.Duration) func(ctx context.Context, network, address string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: timeout}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		clean := strings.TrimPrefix(strings.TrimSuffix(strings.TrimRight(strings.ToLower(strings.TrimSpace(host)), "."), "]"), "[")
		if ip, parseErr := netip.ParseAddr(clean); parseErr == nil {
			if !ip.Unmap().IsLoopback() {
				return nil, fmt.Errorf("refusing non-loopback local LLM dial to %s", ip.String())
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
		}
		if clean != "localhost" {
			return nil, fmt.Errorf("refusing non-loopback local LLM host %q", host)
		}
		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil {
			return nil, err
		}
		for _, ip := range ips {
			if !ip.Unmap().IsLoopback() {
				return nil, fmt.Errorf("refusing non-loopback resolved IP %s", ip.String())
			}
		}
		for _, ip := range ips {
			conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
			if dialErr == nil {
				return conn, nil
			}
		}
		return nil, fmt.Errorf("failed to connect to loopback LLM at %s", address)
	}
}

func resolveDefaultWorldRadio(d *Daemon, explicit *worldradio.Gateway, extraAllowedOrigins []string) *worldradio.Gateway {
	if explicit != nil {
		return explicit
	}
	if d == nil || strings.TrimSpace(d.stateDirectory) == "" {
		return nil
	}
	allowed := make([]string, 0, len(extraAllowedOrigins)+1)
	if origin := strings.TrimSpace(d.gatewayOrigin); origin != "" {
		if parsed, err := url.Parse(origin); err == nil && parsed.Host != "" {
			allowed = append(allowed, origin)
		}
	}
	allowed = append(allowed, extraAllowedOrigins...)

	gw, err := worldradio.NewGateway(worldradio.GatewayOptions{
		StateDirectory: d.stateDirectory,
		AllowedOrigins: allowed,
		LocalASR:       daemonWorldRadioASR{speech: d.localSpeech},
		LocalTTS:       daemonWorldRadioTTS{tts: d.localTts},
		LocalLLM:       newDaemonWorldRadioLLM(d),
	})
	if err != nil {
		slog.Warn("world_radio.init_failed", "error", err)
		return nil
	}
	return gw
}

// WorldRadio exposes the Daemon's loopback World Radio gateway, or nil when disabled.
func (d *Daemon) WorldRadio() *worldradio.Gateway {
	if d == nil {
		return nil
	}
	return d.worldRadio
}

// WorldRadioGatewayURL returns the active loopback base URL of the World Radio
// gateway, or empty if not started.
func (d *Daemon) WorldRadioGatewayURL() string {
	if d == nil || d.worldRadio == nil {
		return ""
	}
	return d.worldRadio.BaseURL()
}

// SetWorldRadioAirGapped toggles runtime Air-Gapped enforcement on the World
// Radio gateway. Enabling it immediately terminates any active upstream radio
// stream and zeroes its volatile RAM audio ring buffer.
func (d *Daemon) SetWorldRadioAirGapped(enabled bool) {
	if d == nil || d.worldRadio == nil {
		return
	}
	d.worldRadio.SetAirGapped(enabled)
}
