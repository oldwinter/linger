package daemon

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/worldradio"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type wrFakeResolver struct{}

func (wrFakeResolver) Resolve(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error) {
	return provider.OperationSpec{}, nil
}

type wrFakeSpeech struct {
	available bool
	res       localmodels.SpeechTranscribeResult
	err       error
}

func (f *wrFakeSpeech) Act(context.Context, localmodels.SpeechAction, time.Time) (*wire.LocalSpeechActionRefusal, bool) {
	return nil, true
}
func (f *wrFakeSpeech) Refresh(context.Context) wire.LocalSpeechSnapshot {
	return wire.LocalSpeechSnapshot{Available: f.available}
}
func (f *wrFakeSpeech) Snapshot() *wire.LocalSpeechSnapshot {
	return &wire.LocalSpeechSnapshot{Available: f.available}
}
func (f *wrFakeSpeech) Transcribe(context.Context, localmodels.SpeechTranscribeRequest) (localmodels.SpeechTranscribeResult, error) {
	return f.res, f.err
}

type wrFakeTTS struct {
	available bool
	res       localmodels.TtsSynthesizeResult
	err       error
}

func (f *wrFakeTTS) Act(context.Context, localmodels.TtsAction, time.Time) (*wire.LocalTtsActionRefusal, bool) {
	return nil, true
}
func (f *wrFakeTTS) Refresh(context.Context) wire.LocalTtsSnapshot {
	return wire.LocalTtsSnapshot{Available: f.available}
}
func (f *wrFakeTTS) Snapshot() *wire.LocalTtsSnapshot {
	return &wire.LocalTtsSnapshot{Available: f.available}
}
func (f *wrFakeTTS) Synthesize(context.Context, localmodels.TtsSynthesizeRequest) (localmodels.TtsSynthesizeResult, error) {
	return f.res, f.err
}

type wrFakeModels struct {
	mu   sync.RWMutex
	snap *wire.LocalModelsSnapshot
}

func (f *wrFakeModels) ResolvePiModel(string) localmodels.PiModelBinding {
	return localmodels.PiModelBinding{}
}

func (f *wrFakeModels) Act(context.Context, localmodels.Action, time.Time) (*wire.LocalModelActionRefusal, bool) {
	return nil, true
}
func (f *wrFakeModels) Refresh(context.Context) wire.LocalModelsSnapshot {
	snap := f.Snapshot()
	if snap == nil {
		return wire.LocalModelsSnapshot{}
	}
	return *snap
}
func (f *wrFakeModels) EnsureLoaded(context.Context, string) error   { return nil }
func (f *wrFakeModels) WillLoad(string) bool                         { return false }
func (f *wrFakeModels) IsStandbyModel(string) bool                   { return false }
func (f *wrFakeModels) IsLoadedHealthy(context.Context, string) bool { return false }
func (f *wrFakeModels) AcquireUse(string) func()                     { return func() {} }
func (f *wrFakeModels) PiModelContextWindow(string) int              { return 0 }
func (f *wrFakeModels) PiModelEffectiveContextWindow(string) int     { return 0 }
func (f *wrFakeModels) Snapshot() *wire.LocalModelsSnapshot {
	f.mu.RLock()
	defer f.mu.RUnlock()
	if f.snap == nil {
		return nil
	}
	cp := *f.snap
	cp.Models = append([]wire.LocalModel(nil), f.snap.Models...)
	return &cp
}
func (f *wrFakeModels) setState(idx int, state string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.snap.Models[idx].State = state
}

func makeDaemonTestWAV() []byte {
	const dataSize = 32000 // 1s at 16 kHz mono 16-bit
	buf := make([]byte, 44+dataSize)
	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:8], uint32(36+dataSize))
	copy(buf[8:12], "WAVE")
	copy(buf[12:16], "fmt ")
	binary.LittleEndian.PutUint32(buf[16:20], 16)
	binary.LittleEndian.PutUint16(buf[20:22], 1)
	binary.LittleEndian.PutUint16(buf[22:24], 1)
	binary.LittleEndian.PutUint32(buf[24:28], 16000)
	binary.LittleEndian.PutUint32(buf[28:32], 32000)
	binary.LittleEndian.PutUint16(buf[32:34], 2)
	binary.LittleEndian.PutUint16(buf[34:36], 16)
	copy(buf[36:40], "data")
	binary.LittleEndian.PutUint32(buf[40:44], uint32(dataSize))
	return buf
}

func TestDaemonWorldRadioWiringAndHotLLMAuth(t *testing.T) {
	t.Parallel()
	var llmAuthHeader atomic.Value
	var llmCacheStore atomic.Value
	mockLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		llmAuthHeader.Store(r.Header.Get("Authorization"))
		llmCacheStore.Store(r.Header.Get(privacy.HeaderOMLXCacheStore))
		var reqBody struct {
			Messages []struct {
				Role    string `json:"role"`
				Content string `json:"content"`
			} `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&reqBody)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{"message": map[string]string{"content": "Good evening from Tokyo"}},
			},
		})
	}))
	defer mockLLM.Close()

	stateDir := t.TempDir()
	wavB64 := base64.StdEncoding.EncodeToString(makeDaemonTestWAV())
	dur := 1.0
	models := &wrFakeModels{
		snap: &wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{
					ID:     "mlx-community--Qwen3-4B",
					Name:   "mlx-community/Qwen3-4B",
					Engine: localmodels.EngineOMLX,
					State:  "loaded",
					Endpoint: &wire.LocalModelEndpoint{
						BaseURL: mockLLM.URL,
					},
				},
			},
		},
	}

	d, err := newTestDaemon(t, Options{
		ControlPlane:      transport.GatewayControlPlane{URL: "wss://hub.example.com/ws/runner", BearerToken: "gw-tok"},
		IdentityStore:     transport.IdentityFileStore{Path: filepath.Join(stateDir, "daemon-identity.json")},
		ComputerID:        "comp-wr-1",
		OperationResolver: wrFakeResolver{},
		StateDirectory:    stateDir,
		LocalModels:       models,
		LocalSpeech: &wrFakeSpeech{
			available: true,
			res: localmodels.SpeechTranscribeResult{
				Text:     "Konbanwa Tokyo",
				Language: "ja",
				Duration: &dur,
				Model:    "whisper-small",
			},
		},
		LocalTts: &wrFakeTTS{
			available: true,
			res: localmodels.TtsSynthesizeResult{
				AudioWavBase64:  wavB64,
				ContentType:     "audio/wav",
				SampleRate:      24000,
				DurationSeconds: 1.0,
				Model:           "kokoro-82m",
				Voice:           "af_heart",
			},
		},
	})
	if err != nil {
		t.Fatalf("newTestDaemon: %v", err)
	}
	d.LocalAiControl().SetLocalModelAuthResolver(func(_ wire.LocalModel, _ string) (string, string, bool) {
		return "Qwen3-4B-served", "omlx-secret-key", true
	})

	gw := d.WorldRadio()
	if gw == nil {
		t.Fatal("expected Daemon to initialize default WorldRadio gateway")
	}
	if err := gw.Start(); err != nil {
		t.Fatalf("gw.Start: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(ctx)
	}()

	// Descriptor file written at <StateDirectory>/world-radio/gateway.json.
	descPath := filepath.Join(stateDir, "world-radio", "gateway.json")
	rawDesc, err := os.ReadFile(descPath)
	if err != nil {
		t.Fatalf("read gateway.json: %v", err)
	}
	var desc worldradio.GatewayDescriptor
	if err := json.Unmarshal(rawDesc, &desc); err != nil {
		t.Fatal(err)
	}
	if desc.BaseURL != d.WorldRadioGatewayURL() || desc.Token != gw.BearerToken() {
		t.Fatalf("unexpected descriptor: %+v", desc)
	}

	client := &http.Client{Timeout: 5 * time.Second}
	defer client.CloseIdleConnections()

	// 1. CORS allows the Hub origin derived from ControlPlane GatewayURL.
	healthReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, desc.BaseURL+"/v0/world-radio/health", nil)
	healthReq.Header.Set("Authorization", "Bearer "+desc.Token)
	healthReq.Header.Set("Origin", "https://hub.example.com")
	healthResp, err := client.Do(healthReq)
	if err != nil {
		t.Fatal(err)
	}
	var health map[string]any
	_ = json.NewDecoder(healthResp.Body).Decode(&health)
	_ = healthResp.Body.Close()
	if healthResp.StatusCode != http.StatusOK || healthResp.Header.Get("Access-Control-Allow-Origin") != "https://hub.example.com" {
		t.Fatalf("health CORS: status=%d acao=%q", healthResp.StatusCode, healthResp.Header.Get("Access-Control-Allow-Origin"))
	}
	if health["local_asr_available"] != true || health["local_tts_available"] != true || health["local_llm_available"] != true {
		t.Fatalf("expected all local capabilities available: %+v", health)
	}

	// 2. translate-recent invokes Daemon.localSpeech + hot loopback oMLX LLM with resolved auth.
	trPayload, _ := json.Marshal(map[string]any{
		"target_language":  "en",
		"audio_wav_base64": wavB64,
	})
	trReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, desc.BaseURL+"/v0/world-radio/translate-recent", bytes.NewReader(trPayload))
	trReq.Header.Set("Authorization", "Bearer "+desc.Token)
	trResp, err := client.Do(trReq)
	if err != nil {
		t.Fatal(err)
	}
	var trOut map[string]any
	_ = json.NewDecoder(trResp.Body).Decode(&trOut)
	_ = trResp.Body.Close()
	if trResp.StatusCode != http.StatusOK || trOut["translation"] != "Good evening from Tokyo" || trOut["llm_model"] != "Qwen3-4B-served" {
		t.Fatalf("unexpected translate-recent: status=%d body=%+v", trResp.StatusCode, trOut)
	}
	if got, _ := llmAuthHeader.Load().(string); got != "Bearer omlx-secret-key" {
		t.Fatalf("hot LLM auth header = %q, want Bearer omlx-secret-key", got)
	}
	if got, _ := llmCacheStore.Load().(string); got != "off" {
		t.Fatalf("hot LLM X-OMLX-Cache-Store = %q, want off", got)
	}

	// 3. tts-whisper invokes Daemon.localTts.
	ttsPayload, _ := json.Marshal(map[string]any{"text": "Hello radio"})
	ttsReq, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, desc.BaseURL+"/v0/world-radio/tts-whisper", bytes.NewReader(ttsPayload))
	ttsReq.Header.Set("Authorization", "Bearer "+desc.Token)
	ttsResp, err := client.Do(ttsReq)
	if err != nil {
		t.Fatal(err)
	}
	var ttsOut map[string]any
	_ = json.NewDecoder(ttsResp.Body).Decode(&ttsOut)
	_ = ttsResp.Body.Close()
	if ttsResp.StatusCode != http.StatusOK || ttsOut["model"] != "kokoro-82m" || ttsOut["sample_rate"] != float64(24000) {
		t.Fatalf("unexpected tts-whisper: status=%d body=%+v", ttsResp.StatusCode, ttsOut)
	}

	// 4. When model state is "idle" (not loaded), hot LLM refuses cold load and reports unavailable.
	models.setState(0, "idle")
	healthReq2, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, desc.BaseURL+"/v0/world-radio/health", nil)
	healthReq2.Header.Set("Authorization", "Bearer "+desc.Token)
	healthResp2, err := client.Do(healthReq2)
	if err != nil {
		t.Fatal(err)
	}
	var health2 map[string]any
	_ = json.NewDecoder(healthResp2.Body).Decode(&health2)
	_ = healthResp2.Body.Close()
	if health2["local_llm_available"] != false {
		t.Fatalf("idle model must not be treated as hot LLM: %+v", health2)
	}

	// 5. Daemon.SetWorldRadioAirGapped toggles air-gap state live.
	d.SetWorldRadioAirGapped(true)
	if !gw.IsAirGapped() {
		t.Fatal("expected gw.IsAirGapped() == true after SetWorldRadioAirGapped(true)")
	}
	d.SetWorldRadioAirGapped(false)
	if gw.IsAirGapped() {
		t.Fatal("expected gw.IsAirGapped() == false after SetWorldRadioAirGapped(false)")
	}
}

func TestDaemonWorldRadioTTSUnavailableMapsTo503(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	d, err := newTestDaemon(t, Options{
		ControlPlane:      transport.GatewayControlPlane{URL: "ws://127.0.0.1:4100/ws", BearerToken: "gw-tok"},
		IdentityStore:     transport.IdentityFileStore{Path: filepath.Join(stateDir, "daemon-identity.json")},
		ComputerID:        "comp-wr-2",
		OperationResolver: wrFakeResolver{},
		StateDirectory:    stateDir,
		LocalTts: &wrFakeTTS{
			available: false,
			err: &localmodels.TtsSynthesizeError{
				Code:    localmodels.CodeToolNotInstalled,
				Message: "localmodels is not installed",
			},
		},
	})
	if err != nil {
		t.Fatalf("newTestDaemon: %v", err)
	}
	gw := d.WorldRadio()
	if err := gw.Start(); err != nil {
		t.Fatalf("gw.Start: %v", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = gw.Close(ctx)
	}()

	client := &http.Client{Timeout: 5 * time.Second}
	defer client.CloseIdleConnections()
	req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, gw.BaseURL()+"/v0/world-radio/tts-whisper", strings.NewReader(`{"text":"hello"}`))
	req.Header.Set("Authorization", "Bearer "+gw.BearerToken())
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable || !strings.Contains(string(body), "LOCAL_TTS_UNAVAILABLE") {
		t.Fatalf("status=%d body=%s, want 503 LOCAL_TTS_UNAVAILABLE", resp.StatusCode, string(body))
	}
}
