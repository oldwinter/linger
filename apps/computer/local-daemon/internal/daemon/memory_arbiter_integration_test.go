package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type panicEnsureLocalModels struct {
	mu           sync.Mutex
	activeLeases int
	releases     int
}

func (p *panicEnsureLocalModels) ResolvePiModel(string) localmodels.PiModelBinding {
	return localmodels.PiModelBinding{}
}
func (p *panicEnsureLocalModels) Act(context.Context, localmodels.Action, time.Time) (*wire.LocalModelActionRefusal, bool) {
	return nil, true
}
func (p *panicEnsureLocalModels) Refresh(context.Context) wire.LocalModelsSnapshot {
	return wire.LocalModelsSnapshot{Available: true}
}
func (p *panicEnsureLocalModels) EnsureLoaded(context.Context, string) error {
	panic("simulated EnsureLoaded panic")
}
func (p *panicEnsureLocalModels) IsStandbyModel(string) bool                   { return false }
func (p *panicEnsureLocalModels) WillLoad(string) bool                         { return false }
func (p *panicEnsureLocalModels) IsLoadedHealthy(context.Context, string) bool { return true }
func (p *panicEnsureLocalModels) AcquireUse(piModel string) func() {
	_, rel, _ := p.AcquireUseChecked(piModel)
	return rel
}
func (p *panicEnsureLocalModels) HasPendingUnload() bool                   { return false }
func (p *panicEnsureLocalModels) WaitPendingUnloads(context.Context) error { return nil }
func (p *panicEnsureLocalModels) RequiresUseLease(string) bool             { return true }
func (p *panicEnsureLocalModels) IsModelLoadedReady(string) bool           { return true }
func (p *panicEnsureLocalModels) ResolveDefaultLocalPiModel() string {
	return "localmodels-omlx/chat-8b"
}
func (p *panicEnsureLocalModels) AcquireUseChecked(piModel string) (string, func(), bool) {
	p.mu.Lock()
	p.activeLeases++
	p.mu.Unlock()
	var once sync.Once
	return piModel, func() {
		once.Do(func() {
			p.mu.Lock()
			p.activeLeases--
			p.releases++
			p.mu.Unlock()
		})
	}, true
}

type piOperationResolver struct {
	workingDirectory string
	model            string
}

func (r piOperationResolver) Resolve(_ context.Context, _ protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
	return provider.OperationSpec{
		Provider:         "pi",
		Model:            r.model,
		WorkingDirectory: r.workingDirectory,
	}, nil
}

type arbiterDeniedLocalModels struct {
	err error
}

func (a *arbiterDeniedLocalModels) ResolvePiModel(string) localmodels.PiModelBinding {
	return localmodels.PiModelBinding{}
}
func (a *arbiterDeniedLocalModels) Act(context.Context, localmodels.Action, time.Time) (*wire.LocalModelActionRefusal, bool) {
	return nil, true
}
func (a *arbiterDeniedLocalModels) Refresh(context.Context) wire.LocalModelsSnapshot {
	return wire.LocalModelsSnapshot{Available: true}
}
func (a *arbiterDeniedLocalModels) EnsureLoaded(context.Context, string) error   { return a.err }
func (a *arbiterDeniedLocalModels) IsStandbyModel(string) bool                   { return false }
func (a *arbiterDeniedLocalModels) WillLoad(string) bool                         { return true }
func (a *arbiterDeniedLocalModels) IsLoadedHealthy(context.Context, string) bool { return false }
func (a *arbiterDeniedLocalModels) AcquireUse(string) func()                     { return func() {} }
func (a *arbiterDeniedLocalModels) HasPendingUnload() bool                       { return false }
func (a *arbiterDeniedLocalModels) WaitPendingUnloads(context.Context) error     { return nil }
func (a *arbiterDeniedLocalModels) RequiresUseLease(string) bool                 { return true }
func (a *arbiterDeniedLocalModels) IsModelLoadedReady(string) bool               { return false }
func (a *arbiterDeniedLocalModels) ResolveDefaultLocalPiModel() string {
	return "localmodels-omlx/chat-8b"
}
func (a *arbiterDeniedLocalModels) AcquireUseChecked(string) (string, func(), bool) {
	return "", func() {}, false
}
func (a *arbiterDeniedLocalModels) CheckModelExecutionAllowed(string) error { return a.err }

func TestDaemonNewWiresLocalMediaArbiterIntoLibraryAndWarmupSkipsOnContention(t *testing.T) {
	t.Parallel()

	lib := localmodels.New(localmodels.Options{
		StateDirectory: t.TempDir(),
		IdleUnloadTTL:  -1,
	})
	t.Cleanup(lib.Close)

	arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      15*1024*1024*1024 + 512*1024*1024,
		PinnedBytes:          1 << 30,
	})
	t.Cleanup(arb.Close)

	localMedia, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arb,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	t.Cleanup(func() { _ = localMedia.Close(context.Background()) })

	stream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-arb-wire",
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{},
		OperationResolver: prepareOperationResolver{workingDirectory: t.TempDir()},
		LocalModels:       lib,
		LocalMedia:        localMedia,
	})
	if err != nil {
		t.Fatalf("newTestDaemon: %v", err)
	}

	// P1-1: Daemon.New MUST automatically wire LocalMedia's shared arbiter into Library.
	if !lib.HasMemoryArbiter() {
		t.Fatal("Daemon.New did not wire shared MemoryArbiter into LocalModels Library")
	}

	// P1-2: Layer-2 room prefix warm-up reports contention while ExclusiveLease or
	// SoftYield/Coexist lease is active and clears immediately on release.
	if d.hasArbiterWarmupContention() {
		t.Fatal("hasArbiterWarmupContention = true while arbiter is idle")
	}
	exLease, err := arb.AcquireExclusive(context.Background(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityVideo,
		ModelID:            multimodal.PresetWan21T2V13BID,
		EstimatedPeakBytes: 13 << 30,
	})
	if err != nil {
		t.Fatalf("AcquireExclusive: %v", err)
	}
	if !d.hasArbiterWarmupContention() || !d.hasActiveRoomWarmupBlocker("agent-1") {
		exLease.Release()
		t.Fatal("Layer-2 room prefix warmup failed to detect active arbiter contention")
	}
	exLease.Release()
	if d.hasArbiterWarmupContention() {
		t.Fatal("hasArbiterWarmupContention remained true after ExclusiveLease release")
	}
}

func TestLocalMediaStatusPayloadConsistentSingleGeneration(t *testing.T) {
	t.Parallel()

	arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      16 << 30,
		PinnedBytes:          1 << 30,
	})
	t.Cleanup(arb.Close)

	svc, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arb,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	// Register both ONNX and Audio ResidentProviders after NewLocalMediaService
	// initializes its default ONNXAdapter so Status() produces all breakdown
	// fields from one consistent snapshot generation.
	arb.RegisterResidentProvider(multimodal.ONNXResidentProviderName, multimodal.ResidentProvider{
		Modality: multimodal.ModalityONNX,
		Snapshot: func() (string, uint64, []string) {
			total := uint64(750_000_000 + 512*(1<<20))
			return multimodal.ONNXEngineID, total, []string{multimodal.ONNXModelEmbeddingID, multimodal.ONNXModelOCRID}
		},
	})
	arb.RegisterResidentProvider("audio_provider_mlx", multimodal.ResidentProvider{
		Modality: multimodal.ModalityAudio,
		Snapshot: func() (string, uint64, []string) {
			return multimodal.ModelIDQwen3ASR8Bit, 3_400_000_000, []string{multimodal.ModelIDQwen3ASR8Bit}
		},
	})

	// Set a deliberately stale/conflicting out-of-band audio probe to prove
	// statusPayloadWithManagerStatus trusts the single-generation arbiter snapshot
	// rather than overwriting AudioResidentBytes out of band!
	svc.SetAudioMemoryProbe(func() (uint64, []string) {
		return 999_999_999, []string{"stale-out-of-band-audio"}
	})

	payload := svc.StatusPayloadContext(context.Background())
	gotArb, ok := payload["arbiter"].(multimodal.ArbiterStatus)
	if !ok {
		t.Fatalf("arbiter payload type = %T, want multimodal.ArbiterStatus", payload["arbiter"])
	}
	wantONNX := uint64(750_000_000 + 512*(1<<20))
	if gotArb.ONNXResidentBytes != wantONNX ||
		gotArb.ONNXRetrievalResidentBytes != 750_000_000 ||
		gotArb.ONNXResidentBytes-gotArb.ONNXRetrievalResidentBytes != 512*(1<<20) {
		t.Fatalf("ONNX breakdown inconsistent: %+v", gotArb)
	}
	if gotArb.AudioResidentBytes != 3_400_000_000 || len(gotArb.AudioActiveModels) != 1 || gotArb.AudioActiveModels[0] != multimodal.ModelIDQwen3ASR8Bit {
		t.Fatalf("AudioResidentBytes overwritten by stale out-of-band probe: %+v", gotArb)
	}
	wantTotal := uint64(1<<30) + wantONNX + 3_400_000_000
	if gotArb.TotalResidentBytes != wantTotal {
		t.Fatalf("TotalResidentBytes = %d, want %d (status=%+v)", gotArb.TotalResidentBytes, wantTotal, gotArb)
	}
}

func TestEnsureAndAcquireLocalModelUsePanicSafePerRoundDefer(t *testing.T) {
	t.Parallel()

	lm := &panicEnsureLocalModels{}
	stream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-panic-lease",
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{},
		OperationResolver: prepareOperationResolver{workingDirectory: t.TempDir()},
		LocalModels:       lm,
	})
	if err != nil {
		t.Fatalf("newTestDaemon: %v", err)
	}

	panicked := false
	func() {
		defer func() {
			if recover() != nil {
				panicked = true
			}
		}()
		_, _, _, _ = d.ensureAndAcquireLocalModelUse(context.Background(), "pi", "localmodels-omlx/chat-8b")
	}()
	if !panicked {
		t.Fatal("expected EnsureLoaded panic to propagate")
	}

	lm.mu.Lock()
	active := lm.activeLeases
	releases := lm.releases
	lm.mu.Unlock()
	if active != 0 || releases != 1 {
		t.Fatalf("panic leaked local model use lease: active=%d releases=%d (want 0, 1)", active, releases)
	}
}

func TestDaemonArbiterDenialSafeErrorsRetryableAndNotStandby(t *testing.T) {
	t.Parallel()

	secretModelAndBytes := "internal-secret-model-70b requested 14123456789 bytes vs wan2.1 13987654321 bytes"
	arbErr := &localmodels.LocalModelLoadError{
		Code:      localmodels.CodeMemoryArbiterExclusiveLeaseActive,
		ModelID:   "localmodels-omlx/secret-model-70b",
		Retryable: true,
		Cause:     fmt.Errorf("%s", secretModelAndBytes),
	}

	// 1. operations.go + operation_start_prepare.go: emits retryable=true and sanitized
	// failure.detail without leaking internal model names or byte numbers.
	t.Run("OperationStartEmitsRetryableAndSafeDetail", func(t *testing.T) {
		t.Parallel()
		stream := &fakeStream{}
		d, err := newTestDaemon(t, Options{
			ComputerID:        "computer-1",
			ControlPlane:      fakeControlPlane{stream: stream},
			IdentityStore:     fakeStore{},
			OperationResolver: piOperationResolver{workingDirectory: t.TempDir(), model: "localmodels-omlx/secret-model-70b"},
			LocalModels:       &arbiterDeniedLocalModels{err: arbErr},
		})
		if err != nil {
			t.Fatalf("newTestDaemon: %v", err)
		}
		d.runtimeFailureDetail.Store(true)
		d.operationStream = stream
		t.Cleanup(d.WaitForOperations)

		start := daemonOperationStart("op-arb-retryable", "agent-1")
		start.RuntimeType = "pi"
		start.Payload = mustJSON(map[string]any{
			"kind":    "run.start",
			"runtime": map[string]any{"type": "pi", "model": "localmodels-omlx/secret-model-70b"},
			"input":   map[string]any{"type": "text", "text": "hello"},
		})
		if err := d.handleOperationStart(context.Background(), stream, start); err != nil {
			t.Fatalf("handleOperationStart: %v", err)
		}
		d.WaitForOperations()

		var failedEvent *protocol.Event
		for _, ev := range stream.snapshotEvents() {
			if ev.Type == protocol.EventOperationFailed && ev.OperationID == "op-arb-retryable" {
				cp := ev
				failedEvent = &cp
				break
			}
		}
		if failedEvent == nil {
			t.Fatalf("missing operation.failed event; events=%+v", stream.snapshotEvents())
		}
		rawPayload := string(failedEvent.Payload)
		if strings.Contains(rawPayload, "internal-secret-model-70b") || strings.Contains(rawPayload, "14123456789") || strings.Contains(rawPayload, "13987654321") {
			t.Fatalf("operation.failed leaked internal arbiter details: %s", rawPayload)
		}
		var doc struct {
			Retryable bool `json:"retryable"`
			Failure   struct {
				Detail string `json:"detail"`
			} `json:"failure"`
		}
		if err := json.Unmarshal(failedEvent.Payload, &doc); err != nil {
			t.Fatalf("unmarshal operation.failed payload: %v", err)
		}
		if !doc.Retryable {
			t.Fatalf("operation.failed retryable = false, want true (payload=%s)", rawPayload)
		}
		wantSafe := localmodels.MemoryArbiterSafeMessage(localmodels.CodeMemoryArbiterExclusiveLeaseActive)
		if doc.Failure.Detail != wantSafe {
			t.Fatalf("operation.failed failure.detail = %q, want %q", doc.Failure.Detail, wantSafe)
		}
	})

	// 2. model_invoke.go (!wake branch): arbiter denial emits failure_code="runtime_unavailable"
	// (NOT "local_model_standby"), does NOT increment standby reject counter, and sanitizes reason.
	t.Run("ModelInvokeNonWakeDistinguishesArbiterFromStandby", func(t *testing.T) {
		t.Parallel()
		invoker := newFakeModelInvoker()
		close(invoker.release)
		stream := &fakeStream{}
		d, err := newTestDaemon(t, Options{
			ComputerID:        "computer-arb-invoke",
			ControlPlane:      fakeControlPlane{stream: stream},
			IdentityStore:     fakeStore{},
			OperationResolver: prepareOperationResolver{workingDirectory: t.TempDir()},
			ModelInvoker:      invoker,
			LocalModels:       &arbiterDeniedLocalModels{err: arbErr},
		})
		if err != nil {
			t.Fatalf("newTestDaemon: %v", err)
		}
		d.dialNetwork = func(context.Context, string, string) error { return nil }
		d.modelInvokeFailureCode.Store(true)
		t.Cleanup(d.WaitForOperations)

		cmd := modelInvokeCommand("inv-arb-nowake", map[string]any{
			"model":            "localmodels-omlx/secret-model-70b",
			"wake_local_model": false,
		})
		cmd.RuntimeType = "pi"
		if err := d.handleModelInvoke(context.Background(), stream, cmd); err != nil {
			t.Fatalf("handleModelInvoke: %v", err)
		}
		d.WaitForOperations()

		var invokedEvent *protocol.Event
		for _, ev := range stream.snapshotEvents() {
			if ev.Type == protocol.EventModelInvoked {
				cp := ev
				invokedEvent = &cp
				break
			}
		}
		if invokedEvent == nil {
			t.Fatalf("missing model.invoked event; events=%+v", stream.snapshotEvents())
		}
		rawPayload := string(invokedEvent.Payload)
		if strings.Contains(rawPayload, "internal-secret-model-70b") || strings.Contains(rawPayload, "14123456789") {
			t.Fatalf("model_invoke leaked internal arbiter details: %s", rawPayload)
		}
		var doc struct {
			Outcome     string `json:"outcome"`
			FailureCode string `json:"failure_code"`
			Reason      string `json:"reason"`
		}
		if err := json.Unmarshal(invokedEvent.Payload, &doc); err != nil {
			t.Fatalf("unmarshal model_invoke payload: %v", err)
		}
		if doc.FailureCode != "runtime_unavailable" {
			t.Fatalf("model_invoke failure_code = %q, want runtime_unavailable (not local_model_standby)", doc.FailureCode)
		}
		if doc.Outcome != string(provider.ModelInvokeRuntimeUnavailable) {
			t.Fatalf("model_invoke outcome = %q, want %s", doc.Outcome, provider.ModelInvokeRuntimeUnavailable)
		}
		wantReasonPrefix := localmodels.MemoryArbiterSafeMessage(localmodels.CodeMemoryArbiterExclusiveLeaseActive)
		if !strings.HasPrefix(doc.Reason, wantReasonPrefix) {
			t.Fatalf("model_invoke reason = %q, want prefix %q", doc.Reason, wantReasonPrefix)
		}
		if invoker.calls() != 0 {
			t.Fatalf("ModelInvoker invoked %d times while blocked by arbiter, want 0", invoker.calls())
		}
	})

	// 3. local_media.go OCR HTTP endpoint returns safe HTTP 503 on arbiter denial.
	t.Run("LocalMediaOCRReturnsSafeHTTP503OnArbiterDenial", func(t *testing.T) {
		t.Parallel()
		stateDir, baseDir, toolsDir, modDir, pyPath := setupDaemonONNXStub(t)
		// Seed PP-OCRv6 files so ONNXAdapter passes installed check and hits MemoryArbiter.
		ocrDir := filepath.Join(baseDir, "onnx", "pp-ocrv6-medium")
		for _, rel := range []string{
			filepath.Join("det", "inference.onnx"),
			filepath.Join("det", "inference.yml"),
			filepath.Join("rec", "inference.onnx"),
			filepath.Join("rec", "inference.yml"),
		} {
			full := filepath.Join(ocrDir, rel)
			if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
				t.Fatalf("mkdir ocr dir: %v", err)
			}
			if err := os.WriteFile(full, []byte("stub-weight"), 0o600); err != nil {
				t.Fatalf("write stub ocr file: %v", err)
			}
		}

		arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
			HostTotalMemoryBytes: 24 << 30,
			SafeBudgetBytes:      15*1024*1024*1024 + 512*1024*1024,
			PinnedBytes:          1 << 30,
		})
		t.Cleanup(arb.Close)

		onnxAdapter, err := multimodal.NewONNXAdapter(multimodal.ONNXConfig{
			StateDirectory:  stateDir,
			BaseDirectory:   baseDir,
			ToolsDirectory:  toolsDir,
			PythonPath:      pyPath,
			ModuleDirectory: modDir,
			Arbiter:         arb,
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		t.Cleanup(func() { _ = onnxAdapter.Close(context.Background()) })

		svc, err := NewLocalMediaService(LocalMediaOptions{
			Arbiter:        arb,
			ONNX:           onnxAdapter,
			StateDirectory: stateDir,
		})
		if err != nil {
			t.Fatalf("NewLocalMediaService: %v", err)
		}
		if err := svc.Start(); err != nil {
			t.Fatalf("svc.Start: %v", err)
		}
		t.Cleanup(func() { _ = svc.Close(context.Background()) })

		exLease, err := arb.AcquireExclusive(context.Background(), multimodal.LeaseRequest{
			Modality:           multimodal.ModalityVideo,
			ModelID:            multimodal.PresetWan21T2V13BID,
			EstimatedPeakBytes: 13 << 30,
		})
		if err != nil {
			t.Fatalf("AcquireExclusive: %v", err)
		}
		defer exLease.Release()

		req, _ := http.NewRequestWithContext(context.Background(), http.MethodPost, svc.GatewayURL()+"/v1/local-media/ocr", bytes.NewReader(testPNGBytes))
		req.Header.Set("Authorization", "Bearer "+svc.BearerToken())
		req.Header.Set("Content-Type", "image/png")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST /v1/local-media/ocr: %v", err)
		}
		rawBody, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("OCR HTTP status during ExclusiveLease = %d, want 503; body=%s", resp.StatusCode, string(rawBody))
		}
		if strings.Contains(string(rawBody), "wan2.1") || strings.Contains(string(rawBody), "13958643712") {
			t.Fatalf("OCR HTTP error leaked internal arbiter details: %s", string(rawBody))
		}
		var errDoc struct {
			Error struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if err := json.Unmarshal(rawBody, &errDoc); err != nil {
			t.Fatalf("decode OCR error JSON: %v (body=%s)", err, string(rawBody))
		}
		if errDoc.Error.Code != localmodels.CodeMemoryArbiterExclusiveLeaseActive {
			t.Fatalf("OCR error code = %q, want %s", errDoc.Error.Code, localmodels.CodeMemoryArbiterExclusiveLeaseActive)
		}
	})
}

type arbiterDeniedSpeechLibrary struct {
	err error
}

func (s arbiterDeniedSpeechLibrary) Act(context.Context, localmodels.SpeechAction, time.Time) (*wire.LocalSpeechActionRefusal, bool) {
	return nil, true
}
func (s arbiterDeniedSpeechLibrary) Refresh(context.Context) wire.LocalSpeechSnapshot {
	return wire.LocalSpeechSnapshot{Available: true}
}
func (s arbiterDeniedSpeechLibrary) Transcribe(context.Context, localmodels.SpeechTranscribeRequest) (localmodels.SpeechTranscribeResult, error) {
	return localmodels.SpeechTranscribeResult{}, s.err
}

type arbiterDeniedTtsLibrary struct {
	err error
}

func (s arbiterDeniedTtsLibrary) Act(context.Context, localmodels.TtsAction, time.Time) (*wire.LocalTtsActionRefusal, bool) {
	return nil, true
}
func (s arbiterDeniedTtsLibrary) Refresh(context.Context) wire.LocalTtsSnapshot {
	return wire.LocalTtsSnapshot{Available: true}
}
func (s arbiterDeniedTtsLibrary) Synthesize(context.Context, localmodels.TtsSynthesizeRequest) (localmodels.TtsSynthesizeResult, error) {
	return localmodels.TtsSynthesizeResult{}, s.err
}
func (s arbiterDeniedTtsLibrary) SynthesizeStream(context.Context, localmodels.TtsSynthesizeRequest, func(localmodels.TtsStreamMeta, []byte) error) (localmodels.TtsStreamResult, error) {
	return localmodels.TtsStreamResult{}, s.err
}

func TestP2_3_P2_4_DaemonModelSourceSpeechTtsAndMediaArbiterErrors(t *testing.T) {
	t.Parallel()

	secretLeak := "secret-internal-model-70b requested=14500000000 active_model=wan2.1-t2v-1.3b /Users/alice/private"

	// 1. Daemon handleModelSourceCommand emits retryable=true and sanitized message
	// even when ModelSource.Apply returns a raw or wrapped arbiter error.
	t.Run("ModelSourceCommandEmitsRetryableAndSafeMessage", func(t *testing.T) {
		t.Parallel()
		stream := &fakeStream{}
		manager := &fakeModelSourceManager{
			applyErr: &localmodels.ModelSourceError{
				Code:      localmodels.CodeMemoryArbiterInsufficientHeadroom,
				Message:   secretLeak,
				Retryable: false,
			},
		}
		d, err := newTestDaemon(t, Options{
			ComputerID:        "computer-1",
			ControlPlane:      fakeControlPlane{stream: stream},
			IdentityStore:     fakeStore{},
			OperationResolver: prepareOperationResolver{workingDirectory: t.TempDir()},
			ModelSource:       manager,
		})
		if err != nil {
			t.Fatalf("newTestDaemon: %v", err)
		}
		d.owners = []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "actor-1"}}

		cmdPayload := mustJSON(wire.CapabilityModelSource{
			ProtocolVersion: protocol.Version,
			CommandID:       "cmd-ms-arb-1",
			RunnerID:        "computer-1",
			TenantID:        "tenant-1",
			OwnerActorID:    "actor-1",
			ConnectionEpoch: 1,
			ExpiresAt:       time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano),
			Action:          "apply",
			Mode:            "local",
			Runtime:         "pi",
			LocalModelID:    "secret-internal-model-70b",
		})
		if err := d.handleModelSourceCommand(context.Background(), stream, protocol.Command{
			ProtocolVersion: protocol.Version,
			CommandID:       "cmd-ms-arb-1",
			RunnerID:        "computer-1",
			ConnectionEpoch: 1,
			Payload:         cmdPayload,
		}); err != nil {
			t.Fatalf("handleModelSourceCommand: %v", err)
		}

		events := stream.snapshotEvents()
		if len(events) != 1 || events[0].Type != protocol.EventCapabilityModelSourceFailed {
			t.Fatalf("expected 1 model_source failed event, got %+v", events)
		}
		raw := string(events[0].Payload)
		for _, secret := range []string{"secret-internal-model-70b", "14500000000", "wan2.1", "/Users/alice"} {
			if strings.Contains(raw, secret) {
				t.Fatalf("model_source failed payload leaked %q: %s", secret, raw)
			}
		}
		var failed wire.CapabilityModelSourceFailed
		if err := json.Unmarshal(events[0].Payload, &failed); err != nil {
			t.Fatalf("unmarshal failed event: %v", err)
		}
		if !failed.Error.Retryable || failed.Error.Code != localmodels.CodeMemoryArbiterInsufficientHeadroom {
			t.Fatalf("model_source failed error = %+v, want retryable=true code=%s", failed.Error, localmodels.CodeMemoryArbiterInsufficientHeadroom)
		}
		if failed.Error.Message != localmodels.MemoryArbiterSafeMessage(localmodels.CodeMemoryArbiterInsufficientHeadroom) {
			t.Fatalf("model_source failed message = %q, want safe message", failed.Error.Message)
		}
	})

	// 2. Daemon speech/TTS command handlers and safeLocalMediaError preserve
	// retryable=true and sanitized messages with zero internal detail leakage.
	t.Run("AudioCommandsAndLocalMediaEmitRetryableAndSafeMessage", func(t *testing.T) {
		t.Parallel()
		stream := &fakeStream{}
		speechArbErr := &localmodels.SpeechTranscribeError{
			Code:      localmodels.CodeMemoryArbiterExclusiveLeaseActive,
			Message:   secretLeak,
			Retryable: false,
		}
		ttsArbErr := &localmodels.TtsSynthesizeError{
			Code:      localmodels.CodeMemoryArbiterExclusiveLeaseActive,
			Message:   secretLeak,
			Retryable: false,
		}
		d, err := newTestDaemon(t, Options{
			ComputerID:        "computer-1",
			ControlPlane:      fakeControlPlane{stream: stream},
			IdentityStore:     fakeStore{},
			OperationResolver: prepareOperationResolver{workingDirectory: t.TempDir()},
			LocalSpeech:       arbiterDeniedSpeechLibrary{err: speechArbErr},
			LocalTts:          arbiterDeniedTtsLibrary{err: ttsArbErr},
		})
		if err != nil {
			t.Fatalf("newTestDaemon: %v", err)
		}
		d.owners = []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "actor-1"}}
		d.localSpeechStream = stream
		d.localTtsStream = stream

		expires := time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano)
		if err := d.handleLocalAsrTranscribeCommand(context.Background(), stream, protocol.Command{
			ProtocolVersion: protocol.Version,
			CommandID:       "cmd-asr-arb-1",
			RunnerID:        "computer-1",
			ConnectionEpoch: 1,
			Payload: mustJSON(wire.CapabilityLocalAsrTranscribeExecute{
				ProtocolVersion: protocol.Version,
				CommandID:       "cmd-asr-arb-1",
				RunnerID:        "computer-1",
				TenantID:        "tenant-1",
				OwnerActorID:    "actor-1",
				ConnectionEpoch: 1,
				ExpiresAt:       expires,
				AudioWavBase64:  base64.StdEncoding.EncodeToString([]byte("RIFF\x24\x00\x00\x00WAVEfmt ")),
			}),
		}); err != nil {
			t.Fatalf("handleLocalAsrTranscribeCommand: %v", err)
		}
		if err := d.handleLocalTtsSynthesizeCommand(context.Background(), stream, protocol.Command{
			ProtocolVersion: protocol.Version,
			CommandID:       "cmd-tts-arb-1",
			RunnerID:        "computer-1",
			ConnectionEpoch: 1,
			Payload: mustJSON(wire.CapabilityLocalTtsSynthesizeExecute{
				ProtocolVersion: protocol.Version,
				CommandID:       "cmd-tts-arb-1",
				RunnerID:        "computer-1",
				TenantID:        "tenant-1",
				OwnerActorID:    "actor-1",
				ConnectionEpoch: 1,
				ExpiresAt:       expires,
				Input:           "hello world",
			}),
		}); err != nil {
			t.Fatalf("handleLocalTtsSynthesizeCommand: %v", err)
		}
		if err := d.handleLocalTtsStreamCommand(context.Background(), context.Background(), stream, protocol.Command{
			ProtocolVersion: protocol.Version,
			CommandID:       "cmd-tts-stream-arb-1",
			RunnerID:        "computer-1",
			ConnectionEpoch: 1,
			Payload: mustJSON(wire.CapabilityLocalTtsStreamExecute{
				ProtocolVersion: protocol.Version,
				CommandID:       "cmd-tts-stream-arb-1",
				RunnerID:        "computer-1",
				TenantID:        "tenant-1",
				OwnerActorID:    "actor-1",
				ConnectionEpoch: 1,
				ExpiresAt:       expires,
				Input:           "hello stream",
			}),
		}); err != nil {
			t.Fatalf("handleLocalTtsStreamCommand: %v", err)
		}

		events := stream.snapshotEvents()
		if len(events) != 3 {
			t.Fatalf("expected 3 failed audio events, got %d (%+v)", len(events), events)
		}
		wantSafe := localmodels.MemoryArbiterSafeMessage(localmodels.CodeMemoryArbiterExclusiveLeaseActive)
		for _, ev := range events {
			raw := string(ev.Payload)
			for _, secret := range []string{"secret-internal-model-70b", "14500000000", "wan2.1", "/Users/alice"} {
				if strings.Contains(raw, secret) {
					t.Fatalf("audio event %s leaked %q: %s", ev.Type, secret, raw)
				}
			}
			var doc struct {
				ErrorCode    string `json:"error_code"`
				ErrorMessage string `json:"error_message"`
				Retryable    *bool  `json:"retryable"`
			}
			if err := json.Unmarshal(ev.Payload, &doc); err != nil {
				t.Fatalf("unmarshal %s: %v", ev.Type, err)
			}
			if doc.ErrorCode != localmodels.CodeMemoryArbiterExclusiveLeaseActive || doc.ErrorMessage != wantSafe || doc.Retryable == nil || !*doc.Retryable {
				t.Fatalf("event %s got %+v, want retryable=true code=%s safe message", ev.Type, doc, localmodels.CodeMemoryArbiterExclusiveLeaseActive)
			}
		}

		// Verify safeLocalMediaError maps arbiter budget denials to typed 503 and strips raw byte counts.
		status, code, safeMsg := safeLocalMediaError(fmt.Errorf("%w: pinned=1395864371 + requested=14500000000 exceeds safe_budget=16642998272", multimodal.ErrExceedsMemoryBudget))
		if status != http.StatusServiceUnavailable || code != localmodels.CodeMemoryArbiterInsufficientHeadroom || strings.Contains(safeMsg, "1395864371") || strings.Contains(safeMsg, "14500000000") {
			t.Fatalf("safeLocalMediaError(ErrExceedsMemoryBudget) = (%d, %q, %q)", status, code, safeMsg)
		}
		status2, code2, safeMsg2 := safeLocalMediaError(&localmodels.LocalModelLoadError{
			Code:      localmodels.CodeMemoryArbiterExclusiveLeaseActive,
			ModelID:   "secret-internal-model-70b",
			Retryable: true,
			Cause:     fmt.Errorf("%s", secretLeak),
		})
		if status2 != http.StatusServiceUnavailable || code2 != localmodels.CodeMemoryArbiterExclusiveLeaseActive || safeMsg2 != wantSafe {
			t.Fatalf("safeLocalMediaError(arbiter) = (%d, %q, %q)", status2, code2, safeMsg2)
		}
	})
}

func TestR3_P2_11_LocalMediaOCRAndArbiter503IncludeRetryAfterAndRetryable(t *testing.T) {
	t.Parallel()

	// 1. Direct writeLocalMediaError verification for arbiter 503s and SOFT_YIELD_FAILED.
	for _, code := range []string{
		localmodels.CodeMemoryArbiterExclusiveLeaseActive,
		localmodels.CodeMemoryArbiterInsufficientHeadroom,
		"SOFT_YIELD_FAILED",
	} {
		rec := httptest.NewRecorder()
		writeLocalMediaError(rec, http.StatusServiceUnavailable, code, localmodels.MemoryArbiterSafeMessage(code))
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("code=%s status=%d, want 503", code, rec.Code)
		}
		if rec.Header().Get("Retry-After") == "" {
			t.Fatalf("code=%s missing Retry-After header", code)
		}
		var doc struct {
			Error struct {
				Code      string `json:"code"`
				Message   string `json:"message"`
				Retryable bool   `json:"retryable"`
			} `json:"error"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &doc); err != nil {
			t.Fatalf("code=%s decode error JSON: %v", code, err)
		}
		if !doc.Error.Retryable || doc.Error.Code != code {
			t.Fatalf("code=%s error=%+v, want retryable=true", code, doc.Error)
		}
	}

	// 2. End-to-end POST /v1/local-media/ocr under active ExclusiveLease -> HTTP 503 + Retry-After + retryable=true.
	stateDir := t.TempDir()
	baseDir := t.TempDir()
	ocrDir := filepath.Join(baseDir, "multimodal", multimodal.ONNXEngineID, "PP-OCRv6-medium-ONNX")
	detDir := filepath.Join(ocrDir, "det")
	recDir := filepath.Join(ocrDir, "rec")
	if err := os.MkdirAll(detDir, 0o700); err != nil {
		t.Fatalf("mkdir det: %v", err)
	}
	if err := os.MkdirAll(recDir, 0o700); err != nil {
		t.Fatalf("mkdir rec: %v", err)
	}
	files := map[string][]byte{
		filepath.Join(detDir, "inference.onnx"): []byte("det-weights"),
		filepath.Join(detDir, "inference.yml"):  []byte("Global:\n  model_name: PP-OCRv6_medium_det\n"),
		filepath.Join(recDir, "inference.onnx"): []byte("rec-weights"),
		filepath.Join(recDir, "inference.yml"):  []byte("PostProcess:\n  character_dict:\n  - A\n"),
	}
	sha := func(p string) (string, int) {
		b := files[p]
		sum := sha256.Sum256(b)
		return hex.EncodeToString(sum[:]), len(b)
	}
	for f, content := range files {
		if err := os.WriteFile(f, content, 0o600); err != nil {
			t.Fatalf("write %s: %v", f, err)
		}
	}
	detOnnxSHA, detOnnxSize := sha(filepath.Join(detDir, "inference.onnx"))
	detYmlSHA, detYmlSize := sha(filepath.Join(detDir, "inference.yml"))
	recOnnxSHA, recOnnxSize := sha(filepath.Join(recDir, "inference.onnx"))
	recYmlSHA, recYmlSize := sha(filepath.Join(recDir, "inference.yml"))
	detBytes := detOnnxSize + detYmlSize
	recBytes := recOnnxSize + recYmlSize
	manifestBytes, err := json.Marshal(map[string]any{
		"schema_version": 2,
		"file_count":     4,
		"bytes_total":    detBytes + recBytes,
		"artifacts": []map[string]any{
			{
				"repo_id":     "PaddlePaddle/PP-OCRv6_medium_det_onnx",
				"subdir":      "det",
				"revision":    "main",
				"file_count":  2,
				"bytes_total": detBytes,
				"files": []map[string]any{
					{"path": "inference.onnx", "size": detOnnxSize, "sha256": detOnnxSHA},
					{"path": "inference.yml", "size": detYmlSize, "sha256": detYmlSHA},
				},
			},
			{
				"repo_id":     "PaddlePaddle/PP-OCRv6_medium_rec_onnx",
				"subdir":      "rec",
				"revision":    "main",
				"file_count":  2,
				"bytes_total": recBytes,
				"files": []map[string]any{
					{"path": "inference.onnx", "size": recOnnxSize, "sha256": recOnnxSHA},
					{"path": "inference.yml", "size": recYmlSize, "sha256": recYmlSHA},
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("marshal manifest: %v", err)
	}
	if err := os.WriteFile(filepath.Join(ocrDir, ".complete.json"), manifestBytes, 0o600); err != nil {
		t.Fatalf("write manifest: %v", err)
	}

	arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      15*1024*1024*1024 + 512*1024*1024,
		PinnedBytes:          1 << 30,
	})
	t.Cleanup(arb.Close)

	onnxAdapter, err := multimodal.NewONNXAdapter(multimodal.ONNXConfig{
		StateDirectory: stateDir,
		BaseDirectory:  baseDir,
		PythonPath:     "python3",
		Arbiter:        arb,
	})
	if err != nil {
		t.Fatalf("NewONNXAdapter: %v", err)
	}
	t.Cleanup(func() { _ = onnxAdapter.Close(context.Background()) })

	svc, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arb,
		ONNX:           onnxAdapter,
		StateDirectory: stateDir,
		BaseDirectory:  baseDir,
		BearerToken:    "tok-ocr-503-test-1234567890",
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close(context.Background()) })

	exLease, err := arb.AcquireExclusive(context.Background(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityVideo,
		ModelID:            multimodal.PresetWan21T2V13BID,
		EstimatedPeakBytes: 13 << 30,
	})
	if err != nil {
		t.Fatalf("AcquireExclusive: %v", err)
	}
	defer exLease.Release()

	png1x1 := []byte{
		0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 'I', 'H', 'D', 'R',
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
		0x00, 0x00, 0x00, 0x0c, 'I', 'D', 'A', 'T',
		0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00,
		0x18, 0xdd, 0x8d, 0xb0,
		0x00, 0x00, 0x00, 0x00, 'I', 'E', 'N', 'D', 0xae, 0x42, 0x60, 0x82,
	}
	body := fmt.Sprintf(`{"image_base64":%q}`, base64.StdEncoding.EncodeToString(png1x1))
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/v1/local-media/ocr", strings.NewReader(body))
	req.Host = "127.0.0.1"
	req.Header.Set("Authorization", "Bearer tok-ocr-503-test-1234567890")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	svc.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("POST /v1/local-media/ocr status = %d, want 503; body=%s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Retry-After") == "" {
		t.Fatal("POST /v1/local-media/ocr 503 missing Retry-After header")
	}
	var doc struct {
		Error struct {
			Code      string `json:"code"`
			Message   string `json:"message"`
			Retryable bool   `json:"retryable"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &doc); err != nil {
		t.Fatalf("decode OCR 503 JSON: %v (body=%s)", err, rec.Body.String())
	}
	if !doc.Error.Retryable || doc.Error.Code != localmodels.CodeMemoryArbiterExclusiveLeaseActive {
		t.Fatalf("OCR 503 error = %+v, want retryable=true code=%s", doc.Error, localmodels.CodeMemoryArbiterExclusiveLeaseActive)
	}
	if doc.Error.Message != localmodels.MemoryArbiterSafeMessage(localmodels.CodeMemoryArbiterExclusiveLeaseActive) {
		t.Fatalf("OCR 503 message = %q, want safe message", doc.Error.Message)
	}
}

func TestR4_P2_7_LocalMediaHTTPBudgetAndDisallowedYieldReturnTyped503(t *testing.T) {
	t.Parallel()

	mockMFlux := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write([]byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a})
		}
	}))
	defer mockMFlux.Close()

	assertTyped503 := func(t *testing.T, label string, rec *httptest.ResponseRecorder, wantCode string) {
		t.Helper()
		raw := rec.Body.String()
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s status = %d, want 503 (never 409); body=%s", label, rec.Code, raw)
		}
		if rec.Header().Get("Retry-After") == "" {
			t.Fatalf("%s missing Retry-After header", label)
		}
		var doc struct {
			Error struct {
				Code      string `json:"code"`
				Message   string `json:"message"`
				Retryable bool   `json:"retryable"`
			} `json:"error"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &doc); err != nil {
			t.Fatalf("%s decode JSON: %v (body=%s)", label, err, raw)
		}
		if doc.Error.Code != wantCode || !doc.Error.Retryable {
			t.Fatalf("%s error = %+v, want code=%s retryable=true", label, doc.Error, wantCode)
		}
		if doc.Error.Message != localmodels.MemoryArbiterSafeMessage(wantCode) {
			t.Fatalf("%s message = %q, want safe message %q", label, doc.Error.Message, localmodels.MemoryArbiterSafeMessage(wantCode))
		}
		for _, leak := range []string{"safe_budget", "pinned=", "requested=", "2147483648", "10737418240", "secret-llm"} {
			if strings.Contains(raw, leak) {
				t.Fatalf("%s leaked raw diagnostic token %q in body: %s", label, leak, raw)
			}
		}
	}

	t.Run("ImageBudgetRefusalReturnsTyped503", func(t *testing.T) {
		t.Parallel()
		arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
			HostTotalMemoryBytes: 24 << 30,
			SafeBudgetBytes:      2 << 30, // Smaller than z-image-turbo peak.
			PinnedBytes:          1 << 30,
		})
		t.Cleanup(arb.Close)

		mflux, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
			BaseURL:    mockMFlux.URL,
			HTTPClient: mockMFlux.Client(),
			Arbiter:    arb,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		svc, err := NewLocalMediaService(LocalMediaOptions{
			Arbiter:        arb,
			MFlux:          mflux,
			StateDirectory: t.TempDir(),
			BearerToken:    "tok-budget-503-test-1234567890",
		})
		if err != nil {
			t.Fatalf("NewLocalMediaService: %v", err)
		}
		t.Cleanup(func() { _ = svc.Close(context.Background()) })

		req := httptest.NewRequest(
			http.MethodPost,
			"http://127.0.0.1/v1/local-media/images/generations",
			strings.NewReader(`{"model":"z-image-turbo","prompt":"mountain sunrise"}`),
		)
		req.Host = "127.0.0.1"
		req.Header.Set("Authorization", "Bearer tok-budget-503-test-1234567890")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		svc.Handler().ServeHTTP(rec, req)

		assertTyped503(t, "image budget refusal", rec, localmodels.CodeMemoryArbiterInsufficientHeadroom)
	})

	t.Run("DisallowedSoftYieldReturnsTyped503", func(t *testing.T) {
		t.Parallel()
		snapCtrl := multimodal.NewSnapshotLLMController(
			func() *wire.LocalModelsSnapshot {
				return &wire.LocalModelsSnapshot{
					Available: true,
					Models: []wire.LocalModel{
						{
							ID:          "secret-llm-8gb",
							Engine:      localmodels.EngineOMLX,
							State:       "loaded",
							MemoryBytes: 8 << 30,
						},
					},
				}
			},
			func(context.Context, string) error { return nil },
		)
		arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
			HostTotalMemoryBytes: 24 << 30,
			SafeBudgetBytes:      10 << 30, // Fits z-image-turbo alone, requires SoftYield with 8 GiB LLM loaded.
			PinnedBytes:          1 << 30,
			LLM:                  snapCtrl,
		})
		t.Cleanup(arb.Close)

		mflux, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
			BaseURL:    mockMFlux.URL,
			HTTPClient: mockMFlux.Client(),
			Arbiter:    arb,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		svc, err := NewLocalMediaService(LocalMediaOptions{
			Arbiter:        arb,
			MFlux:          mflux,
			StateDirectory: t.TempDir(),
			BearerToken:    "tok-yield-503-test-1234567890",
		})
		if err != nil {
			t.Fatalf("NewLocalMediaService: %v", err)
		}
		t.Cleanup(func() { _ = svc.Close(context.Background()) })

		req := httptest.NewRequest(
			http.MethodPost,
			"http://127.0.0.1/v1/local-media/images/generations",
			strings.NewReader(`{"model":"z-image-turbo","prompt":"mountain sunrise","disallow_soft_yield":true}`),
		)
		req.Host = "127.0.0.1"
		req.Header.Set("Authorization", "Bearer tok-yield-503-test-1234567890")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		svc.Handler().ServeHTTP(rec, req)

		assertTyped503(t, "disallowed soft yield refusal", rec, localmodels.CodeMemoryArbiterInsufficientHeadroom)
	})
}
