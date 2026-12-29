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
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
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

func seedTestMLXAudioFixturesAndSavedSelection(t *testing.T, stateDir, baseDir, toolsDir string) {
	t.Helper()
	binSub := "bin"
	pyName := "python"
	if runtime.GOOS == "windows" {
		binSub = "Scripts"
		pyName = "python.exe"
	}
	for _, name := range []string{pyName, "mlx_audio.stt.generate", "mlx_audio.tts.generate"} {
		cand := name
		if runtime.GOOS == "windows" && name != pyName {
			cand = name + ".exe"
		}
		p := filepath.Join(toolsDir, "multimodal", multimodal.EngineMLXAudio, "venv", binSub, cand)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, dirName := range []string{"Qwen3-ASR-1.7B-8bit", "Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit"} {
		modelDir := filepath.Join(baseDir, "multimodal", multimodal.EngineMLXAudio, dirName)
		if err := os.MkdirAll(modelDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(modelDir, "config.json"), []byte(`{"model_type":"qwen3"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(modelDir, "model.safetensors"), []byte("stub-mlx-weights"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	cfgDir := filepath.Join(stateDir, "multimodal")
	if err := os.MkdirAll(cfgDir, 0o700); err != nil {
		t.Fatal(err)
	}
	savedCfg, err := json.Marshal(map[string]any{
		"speech_model_id":         multimodal.ModelIDQwen3ASR8Bit,
		"speech_language":         "auto",
		"speech_keep_loaded_secs": 900,
		"tts_model_id":            multimodal.ModelIDQwen3TTSCustomVoice,
		"tts_voice":               "vivian",
		"tts_speed":               1.0,
		"tts_language":            "auto",
		"tts_keep_loaded_secs":    600,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cfgDir, "audio_voice_config.json"), savedCfg, 0o600); err != nil {
		t.Fatal(err)
	}
}

func makeR12TinyWav() []byte {
	// Valid 48-byte 16 kHz mono PCM16 RIFF WAV buffer (44-byte header + 2 samples).
	return []byte{
		'R', 'I', 'F', 'F', 40, 0, 0, 0, 'W', 'A', 'V', 'E',
		'f', 'm', 't', ' ', 16, 0, 0, 0, 1, 0, 1, 0,
		0x80, 0x3e, 0, 0, 0x00, 0x7d, 0, 0, 2, 0, 16, 0,
		'd', 'a', 't', 'a', 4, 0, 0, 0, 1, 0, 2, 0,
	}
}

func TestR12_P2_RemoteKitAudioBypassesSavedLocalMLXSelectionAndArbiter(t *testing.T) {
	t.Parallel()

	const (
		remoteChatModel = "qwen3-4b:Q4_K_M"
		remoteAsrModel  = "qwen3-asr-0.6b"
		remoteTtsModel  = "kokoro-v1.0-int8"
	)
	token := strings.Repeat("k", 43)
	wav := makeR12TinyWav()
	wavB64 := base64.StdEncoding.EncodeToString(wav)

	var asrPosts atomic.Int32
	var ttsBatchPosts atomic.Int32
	var ttsStreamPosts atomic.Int32

	kitSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/v1/runtimes", "/v1/runtimes/" + remoteChatModel:
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{
				"schema":"localmodels.runtimes/v1",
				"audio":true,
				"models":[{
					"schema":"localmodels.model-runtime/v1",
					"model_id":%q,
					"instance_id":"1234567890abcdef1234567890abcdef",
					"state":"loaded",
					"resources":{"effective_context_window":32768,"degraded":false,"effective_concurrency":2},
					"inference":{"protocol":"openai-chat","reasoning_efforts":["low","medium","high"],"vision":false,"json_schema":"supported_streaming"},
					"optimizations":{"prefix_warmup":false,"room_warmup":true,"conversation_cache":true,"prefill_progress":false},
					"revision":"f5cd3f8f801762a4"
				}]
			}`, remoteChatModel)
		case "/v1/audio/transcriptions/status":
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{
				"schema":"localmodels.speech-status/v1",
				"tool_version":"0.2.10",
				"observed_at":"2026-12-29T00:00:00Z",
				"config":{"model_id":%q,"use_gpu":true,"keep_loaded_seconds":900,"language":"auto"},
				"runtime":{"running":true,"state":"loaded","active_model":%q,"engine":"sherpa-onnx","requested_device":"gpu","effective_device":"metal","keep_loaded_seconds":900},
				"models":[{"id":%q,"name":"Remote Qwen3 ASR","engine":"sherpa-onnx","languages":["en","zh"],"language_count":2,"quality_rating":"fast-cjk","license":"Apache-2.0","disk_size_bytes":1024,"ram_estimate_bytes":1024,"gpu_supported":true,"state":"loaded","active":true}]
			}`, remoteAsrModel, remoteAsrModel, remoteAsrModel)
		case "/v1/audio/speech/status":
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{
				"schema":"localmodels.tts-status/v1",
				"tool_version":"0.2.10",
				"observed_at":"2026-12-29T00:00:00Z",
				"config":{"model_id":%q,"voice":"zf_001","speed":1.0,"response_format":"wav","use_gpu":true,"keep_loaded_seconds":600,"language":"auto"},
				"runtime":{"running":true,"state":"loaded","active_model":%q,"default_voice":"zf_001","engine":"sherpa-onnx","requested_device":"gpu","effective_device":"metal","keep_loaded_seconds":600},
				"models":[{"id":%q,"name":"Remote Kokoro TTS","engine":"sherpa-onnx","languages":["en","zh"],"language_count":2,"license":"Apache-2.0","disk_size_bytes":1024,"ram_estimate_bytes":1024,"gpu_supported":true,"streaming":true,"sample_rate":22050,"default_voice":"zf_001","voice_count":1,"state":"loaded","active":true}]
			}`, remoteTtsModel, remoteTtsModel, remoteTtsModel)
		case "/v1/audio/voices":
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprint(w, `{"schema":"localmodels.tts-voices/v1","ok":true,"voices":[{"id":"zf_001","name":"ZF 001","languages":["zh","en"]}]}`)
		case "/v1/audio/transcriptions":
			asrPosts.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"text":"remote kit transcript","model":%q,"segments":[]}`, remoteAsrModel)
		case "/v1/audio/speech":
			var reqBody struct {
				Stream bool   `json:"stream"`
				Input  string `json:"input"`
			}
			_ = json.NewDecoder(r.Body).Decode(&reqBody)
			w.Header().Set("X-Audio-Sample-Rate", "22050")
			w.Header().Set("X-TTS-Voice", "zf_001")
			if reqBody.Stream {
				ttsStreamPosts.Add(1)
				w.Header().Set("Content-Type", "audio/pcm")
				_, _ = w.Write([]byte{1, 2, 3, 4})
				if fl, ok := w.(http.Flusher); ok {
					fl.Flush()
				}
			} else {
				ttsBatchPosts.Add(1)
				w.Header().Set("Content-Type", "audio/wav")
				_, _ = w.Write(wav)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer kitSrv.Close()

	daemonStateDir := t.TempDir()
	lmStateDir := t.TempDir()
	baseDir := t.TempDir()
	toolsDir := t.TempDir()
	seedTestMLXAudioFixturesAndSavedSelection(t, daemonStateDir, baseDir, toolsDir)

	// Constrained 2 GiB safe budget with 1 GiB pinned so any local MLX ASR (3.4 GB)
	// or TTS (2.8 GB) admission fails with MEMORY_ARBITER_INSUFFICIENT_HEADROOM.
	arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      2 << 30,
		PinnedBytes:          1 << 30,
	})
	t.Cleanup(arb.Close)

	audioProv, err := multimodal.NewAudioProvider(multimodal.AudioProviderConfig{
		StateDirectory: daemonStateDir,
		BaseDirectory:  baseDir,
		ToolsDirectory: toolsDir,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		Arbiter:        arb,
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() { _ = audioProv.Close(context.Background()) })
	if audioProv.ActiveSpeechModelID() != multimodal.ModelIDQwen3ASR8Bit ||
		audioProv.ActiveTtsModelID() != multimodal.ModelIDQwen3TTSCustomVoice {
		t.Fatalf("saved local MLX selections not loaded: speech=%q tts=%q",
			audioProv.ActiveSpeechModelID(), audioProv.ActiveTtsModelID())
	}

	localMedia, err := NewLocalMediaService(LocalMediaOptions{
		Arbiter:        arb,
		StateDirectory: daemonStateDir,
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	t.Cleanup(func() { _ = localMedia.Close(context.Background()) })

	lib := localmodels.New(localmodels.Options{
		StateDirectory: lmStateDir,
		IdleUnloadTTL:  -1,
	})
	t.Cleanup(lib.Close)

	source := localmodels.NewModelSource(localmodels.ModelSourceOptions{
		StateDirectory: lmStateDir,
		Library:        lib,
	})
	t.Cleanup(source.Close)

	var d *Daemon
	speech := localmodels.NewSpeech(localmodels.SpeechOptions{
		Library:      lib,
		JobDirectory: filepath.Join(daemonStateDir, "local-speech", "jobs"),
		Publish:      func(snap wire.LocalSpeechSnapshot) { d.PublishLocalSpeech(snap) },
	})
	t.Cleanup(speech.Close)
	tts := localmodels.NewTts(localmodels.TtsOptions{
		Library:      lib,
		JobDirectory: filepath.Join(daemonStateDir, "local-tts", "jobs"),
		Publish:      func(snap wire.LocalTtsSnapshot) { d.PublishLocalTts(snap) },
	})
	t.Cleanup(tts.Close)

	stream := &captureEventStream{}
	d, err = newTestDaemon(t, Options{
		ComputerID:          "comp-r12-p2",
		StateDirectory:      daemonStateDir,
		LocalModelsStateDir: lmStateDir,
		ControlPlane:        fakeControlPlane{stream: &fakeStream{}},
		IdentityStore:       fakeStore{},
		OperationResolver:   prepareOperationResolver{workingDirectory: t.TempDir()},
		Owners:              []ComputerOwner{{TenantID: "ten_1", OwnerActorID: "act_1"}},
		LocalModels:         lib,
		LocalSpeech:         speech,
		LocalTts:            tts,
		LocalMedia:          localMedia,
		AudioProvider:       audioProv,
		ModelSource:         source,
	})
	if err != nil {
		t.Fatalf("newTestDaemon: %v", err)
	}
	d.localSpeechStream = stream
	d.localTtsStream = stream
	d.localSpeechForwardCompat.Store(true)
	d.remoteAudioMetadata.Store(true)

	// Enable remote Kit with RemoteAudio: true (without clearing saved local MLX selection).
	hosted := wire.ByokConfigInput{
		Protocol: "openai-chat",
		BaseURL:  kitSrv.URL,
		APIKey:   token,
		Path:     "/v1",
		Endpoint: "/chat/completions",
		ModelID:  remoteChatModel,
	}
	if _, err := source.Apply(context.Background(), localmodels.ModelSourceApply{
		Mode:        "local",
		SelfHosted:  &hosted,
		RemoteAudio: true,
	}); err != nil {
		t.Fatalf("ModelSource.Apply(RemoteAudio=true): %v", err)
	}
	if lib.RemoteAudioSelector() == "" {
		t.Fatal("expected non-empty RemoteAudioSelector after enabling remote Kit audio")
	}

	// Refresh and publish remote speech + TTS catalogs as main.go does on model-source switch.
	speech.Refresh(context.Background())
	tts.Refresh(context.Background())

	var pubSpeech *wire.RunnerLocalSpeech
	var pubTts *wire.RunnerLocalTts
	for _, ev := range stream.events {
		switch ev.Type {
		case protocol.EventLocalSpeech:
			var f wire.RunnerLocalSpeech
			if err := json.Unmarshal(ev.Payload, &f); err != nil {
				t.Fatalf("unmarshal speech frame: %v", err)
			}
			pubSpeech = &f
		case protocol.EventLocalTts:
			var f wire.RunnerLocalTts
			if err := json.Unmarshal(ev.Payload, &f); err != nil {
				t.Fatalf("unmarshal tts frame: %v", err)
			}
			pubTts = &f
		}
	}
	if pubSpeech == nil || pubSpeech.LocalSpeech.Remote == nil || !*pubSpeech.LocalSpeech.Remote {
		t.Errorf("published speech snapshot missing remote=true: %+v", pubSpeech)
	} else {
		if pubSpeech.LocalSpeech.Config == nil || pubSpeech.LocalSpeech.Config.ModelID != remoteAsrModel {
			t.Errorf("published remote speech Config.ModelID = %+v, want %q (must not be overridden by saved local %q)",
				pubSpeech.LocalSpeech.Config, remoteAsrModel, multimodal.ModelIDQwen3ASR8Bit)
		}
		for _, m := range pubSpeech.LocalSpeech.Models {
			if m.ID == multimodal.ModelIDQwen3ASR8Bit {
				t.Errorf("remote speech snapshot leaked local AudioProvider row %q", m.ID)
			}
			if m.ID == remoteAsrModel && !m.Active {
				t.Errorf("remote speech row %q lost active=true", m.ID)
			}
		}
	}
	if pubTts == nil || pubTts.LocalTts.Remote == nil || !*pubTts.LocalTts.Remote {
		t.Errorf("published tts snapshot missing remote=true: %+v", pubTts)
	} else {
		if pubTts.LocalTts.Config == nil || pubTts.LocalTts.Config.ModelID != remoteTtsModel {
			t.Errorf("published remote tts Config.ModelID = %+v, want %q (must not be overridden by saved local %q)",
				pubTts.LocalTts.Config, remoteTtsModel, multimodal.ModelIDQwen3TTSCustomVoice)
		}
		for _, m := range pubTts.LocalTts.Models {
			if m.ID == multimodal.ModelIDQwen3TTSCustomVoice {
				t.Errorf("remote tts snapshot leaked local AudioProvider row %q", m.ID)
			}
			if m.ID == remoteTtsModel && !m.Active {
				t.Errorf("remote tts row %q lost active=true", m.ID)
			}
		}
	}

	expiresAt := time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano)

	// 1. Omitted-ID ASR must route to remote Kit (1 POST, 0 local arbiter refusals).
	asrOut := &captureEventStream{}
	d.localSpeechStream = asrOut
	asrPayload, _ := json.Marshal(wire.CapabilityLocalAsrTranscribeExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalAsrTranscribe,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd_r12_asr_default",
		RunnerID:        "comp-r12-p2",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       expiresAt,
		ModelID:         "",
		AudioWavBase64:  wavB64,
	})
	if err := d.handleLocalAsrTranscribeCommand(context.Background(), asrOut, protocol.Command{
		Type: protocol.CommandCapabilityLocalAsrTranscribe, ProtocolVersion: protocol.Version,
		CommandID: "cmd_r12_asr_default", RunnerID: "comp-r12-p2", ConnectionEpoch: 1, Payload: asrPayload,
	}); err != nil {
		t.Fatalf("handleLocalAsrTranscribeCommand(omitted ID): %v", err)
	}
	if len(asrOut.events) != 1 || asrOut.events[0].Type != protocol.EventCapabilityLocalAsrTranscribeSucceeded {
		t.Errorf("omitted-ID remote ASR did not succeed: events=%+v payload=%s",
			asrOut.events, firstPayloadString(asrOut.events))
	}
	if got := asrPosts.Load(); got != 1 {
		t.Errorf("remote Kit ASR POST count = %d, want 1", got)
	}

	// 2. Omitted-ID batch TTS must route to remote Kit (1 POST, 0 local arbiter refusals).
	ttsOut := &captureEventStream{}
	d.localTtsStream = ttsOut
	ttsPayload, _ := json.Marshal(wire.CapabilityLocalTtsSynthesizeExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalTtsSynthesize,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd_r12_tts_default",
		RunnerID:        "comp-r12-p2",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       expiresAt,
		ModelID:         "",
		Input:           "hello remote kit",
	})
	if err := d.handleLocalTtsSynthesizeCommand(context.Background(), ttsOut, protocol.Command{
		Type: protocol.CommandCapabilityLocalTtsSynthesize, ProtocolVersion: protocol.Version,
		CommandID: "cmd_r12_tts_default", RunnerID: "comp-r12-p2", ConnectionEpoch: 1, Payload: ttsPayload,
	}); err != nil {
		t.Fatalf("handleLocalTtsSynthesizeCommand(omitted ID): %v", err)
	}
	if len(ttsOut.events) != 1 || ttsOut.events[0].Type != protocol.EventCapabilityLocalTtsSynthesizeSucceeded {
		t.Errorf("omitted-ID remote batch TTS did not succeed: events=%+v payload=%s",
			ttsOut.events, firstPayloadString(ttsOut.events))
	}
	if got := ttsBatchPosts.Load(); got != 1 {
		t.Errorf("remote Kit batch TTS POST count = %d, want 1", got)
	}

	// 3. Omitted-ID streaming TTS must route to remote Kit (1 POST, >=1 PCM chunk, succeeded).
	ttsStreamOut := &captureEventStream{}
	d.localTtsStream = ttsStreamOut
	ttsStreamPayload, _ := json.Marshal(wire.CapabilityLocalTtsStreamExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalTtsStream,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd_r12_tts_stream_default",
		RunnerID:        "comp-r12-p2",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       expiresAt,
		ModelID:         "",
		Input:           "hello remote stream",
	})
	if err := d.handleLocalTtsStreamCommand(context.Background(), context.Background(), ttsStreamOut, protocol.Command{
		Type: protocol.CommandCapabilityLocalTtsStream, ProtocolVersion: protocol.Version,
		CommandID: "cmd_r12_tts_stream_default", RunnerID: "comp-r12-p2", ConnectionEpoch: 1, Payload: ttsStreamPayload,
	}); err != nil {
		t.Fatalf("handleLocalTtsStreamCommand(omitted ID): %v", err)
	}
	if len(ttsStreamOut.events) < 2 ||
		ttsStreamOut.events[0].Type != protocol.EventCapabilityLocalTtsStreamChunk ||
		ttsStreamOut.events[len(ttsStreamOut.events)-1].Type != protocol.EventCapabilityLocalTtsStreamSucceeded {
		t.Errorf("omitted-ID remote streaming TTS did not emit chunk+succeeded: events=%+v payload=%s",
			ttsStreamOut.events, firstPayloadString(ttsStreamOut.events))
	}
	if got := ttsStreamPosts.Load(); got != 1 {
		t.Errorf("remote Kit streaming TTS POST count = %d, want 1", got)
	}
	if t.Failed() {
		return
	}

	// Explicit remote Kit model IDs also succeed, while remote lifecycle mutations
	// targeting local lx-* IDs are refused without mutating saved local selection.
	explicitAsrOut := &captureEventStream{}
	d.localSpeechStream = explicitAsrOut
	explicitAsrPayload, _ := json.Marshal(wire.CapabilityLocalAsrTranscribeExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalAsrTranscribe,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd_r12_asr_explicit",
		RunnerID:        "comp-r12-p2",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       expiresAt,
		ModelID:         remoteAsrModel,
		AudioWavBase64:  wavB64,
	})
	if err := d.handleLocalAsrTranscribeCommand(context.Background(), explicitAsrOut, protocol.Command{
		Type: protocol.CommandCapabilityLocalAsrTranscribe, ProtocolVersion: protocol.Version,
		CommandID: "cmd_r12_asr_explicit", RunnerID: "comp-r12-p2", ConnectionEpoch: 1, Payload: explicitAsrPayload,
	}); err != nil {
		t.Fatalf("handleLocalAsrTranscribeCommand(explicit Kit ID): %v", err)
	}
	if len(explicitAsrOut.events) != 1 || explicitAsrOut.events[0].Type != protocol.EventCapabilityLocalAsrTranscribeSucceeded || asrPosts.Load() != 2 {
		t.Fatalf("explicit remote Kit ASR failed: events=%+v posts=%d", explicitAsrOut.events, asrPosts.Load())
	}

	actOut := &captureEventStream{}
	d.localSpeechStream = actOut
	actPayload, _ := json.Marshal(wire.CapabilityLocalSpeechActionExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalSpeechAction,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd_r12_remote_lx_act",
		RunnerID:        "comp-r12-p2",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       expiresAt,
		Action:          localmodels.SpeechActionUnload,
		ModelID:         multimodal.ModelIDQwen3ASR8Bit,
	})
	if err := d.handleLocalSpeechActionCommand(context.Background(), actOut, protocol.Command{
		Type: protocol.CommandCapabilityLocalSpeechAction, ProtocolVersion: protocol.Version,
		CommandID: "cmd_r12_remote_lx_act", RunnerID: "comp-r12-p2", ConnectionEpoch: 1, Payload: actPayload,
	}); err != nil {
		t.Fatalf("handleLocalSpeechActionCommand(remote unload lx): %v", err)
	}
	if len(actOut.events) != 1 || actOut.events[0].Type != protocol.EventCapabilityLocalSpeechActionRefused {
		t.Fatalf("expected remote audio deployment to refuse local lx-* lifecycle action, got %+v", actOut.events)
	}

	// 4. Reapply without RemoteAudio (chat-only remote Kit): local saved MLX selection
	// and local MemoryArbiter admission immediately resume governing omitted-ID audio.
	hosted.APIKey = ""
	hosted.ReuseSavedKey = new(true)
	if _, err := source.Apply(context.Background(), localmodels.ModelSourceApply{
		Mode:        "local",
		SelfHosted:  &hosted,
		RemoteAudio: false,
	}); err != nil {
		t.Fatalf("ModelSource.Apply(RemoteAudio=false): %v", err)
	}
	if lib.RemoteAudioSelector() != "" {
		t.Fatalf("expected empty RemoteAudioSelector after disabling remote audio, got %q", lib.RemoteAudioSelector())
	}

	localAsrOut := &captureEventStream{}
	d.localSpeechStream = localAsrOut
	if err := d.handleLocalAsrTranscribeCommand(context.Background(), localAsrOut, protocol.Command{
		Type: protocol.CommandCapabilityLocalAsrTranscribe, ProtocolVersion: protocol.Version,
		CommandID: "cmd_r12_asr_local_again", RunnerID: "comp-r12-p2", ConnectionEpoch: 1, Payload: asrPayload,
	}); err != nil {
		t.Fatalf("handleLocalAsrTranscribeCommand(local restored): %v", err)
	}
	if len(localAsrOut.events) != 1 || localAsrOut.events[0].Type != protocol.EventCapabilityLocalAsrTranscribeFailed {
		t.Fatalf("expected local MLX headroom refusal after disabling remote audio, got %+v", localAsrOut.events)
	}
	var asrFail wire.CapabilityLocalAsrTranscribeFailed
	if err := json.Unmarshal(localAsrOut.events[0].Payload, &asrFail); err != nil {
		t.Fatal(err)
	}
	if asrFail.ErrorCode != localmodels.CodeMemoryArbiterInsufficientHeadroom || asrFail.Retryable == nil || !*asrFail.Retryable {
		t.Fatalf("restored local MLX ASR failure = %+v, want retryable %s", asrFail, localmodels.CodeMemoryArbiterInsufficientHeadroom)
	}
	if asrPosts.Load() != 2 {
		t.Fatalf("remote Kit received unexpected ASR POST after RemoteAudio disabled: count=%d, want 2", asrPosts.Load())
	}
}

func firstPayloadString(events []protocol.Event) string {
	if len(events) == 0 {
		return ""
	}
	return string(events[len(events)-1].Payload)
}

func TestR12_P3_RemoteKitRoomPrefixWarmupExemptFromLocalArbiterContention(t *testing.T) {
	t.Parallel()

	const remoteChatModel = "qwen3-4b:Q4_K_M"
	token := strings.Repeat("r", 43)

	kitSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/v1/runtimes", "/v1/runtimes/" + remoteChatModel:
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{
				"schema":"localmodels.runtimes/v1",
				"audio":false,
				"models":[{
					"schema":"localmodels.model-runtime/v1",
					"model_id":%q,
					"instance_id":"abcdef1234567890abcdef1234567890",
					"state":"loaded",
					"resources":{"effective_context_window":32768,"degraded":false,"effective_concurrency":2},
					"inference":{"protocol":"openai-chat","reasoning_efforts":["low","medium","high"],"vision":false,"json_schema":"supported_streaming"},
					"optimizations":{"prefix_warmup":false,"room_warmup":true,"conversation_cache":true,"prefill_progress":false},
					"revision":"abcdef0123456789"
				}]
			}`, remoteChatModel)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer kitSrv.Close()

	lmStateDir := t.TempDir()
	lib := localmodels.New(localmodels.Options{
		StateDirectory: lmStateDir,
		IdleUnloadTTL:  -1,
	})
	t.Cleanup(lib.Close)

	source := localmodels.NewModelSource(localmodels.ModelSourceOptions{
		StateDirectory: lmStateDir,
		Library:        lib,
	})
	t.Cleanup(source.Close)

	hosted := wire.ByokConfigInput{
		Protocol: "openai-chat",
		BaseURL:  kitSrv.URL,
		APIKey:   token,
		Path:     "/v1",
		Endpoint: "/chat/completions",
		ModelID:  remoteChatModel,
	}
	applied, err := source.Apply(context.Background(), localmodels.ModelSourceApply{
		Mode:       "local",
		SelfHosted: &hosted,
	})
	if err != nil {
		t.Fatalf("ModelSource.Apply: %v", err)
	}
	remoteSelector := applied.RuntimeModel
	if !localmodels.IsRemoteKitModel(remoteSelector) {
		t.Fatalf("applied RuntimeModel = %q, want remote Kit selector", remoteSelector)
	}
	if err := lib.EnsureLoaded(context.Background(), remoteSelector); err != nil {
		t.Fatalf("EnsureLoaded(remoteSelector): %v", err)
	}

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

	warmedCh := make(chan RoomPrefixWarmupRequest, 4)
	workDir := t.TempDir()
	d, err := newTestDaemon(t, Options{
		ComputerID:        "comp-r12-p3",
		ControlPlane:      fakeControlPlane{stream: &fakeStream{}},
		IdentityStore:     fakeStore{},
		Executor:          provider.Executor{RuntimeHomeRoot: t.TempDir()},
		OperationResolver: prepareOperationResolver{workingDirectory: workDir},
		LocalModels:       lib,
		LocalMedia:        localMedia,
		ProbeRoomWarmupCapabilities: func(_ context.Context, model string) localmodels.RoomWarmupPlan {
			return localmodels.RoomWarmupPlan{
				Probed:  true,
				Request: &native.PiWarmupRequest{},
			}
		},
		WarmupRoomPrefix: func(_ context.Context, req RoomPrefixWarmupRequest) (int, error) {
			warmedCh <- req
			return 512, nil
		},
	})
	if err != nil {
		t.Fatalf("newTestDaemon: %v", err)
	}
	d.roomWarmupDebounce = 10 * time.Millisecond

	makeCmdAndSpec := func(roomID, modelSelector string) (protocol.Command, provider.OperationSpec) {
		ctxKey := fmt.Sprintf(`["meta","agent-1","room",%q]`, roomID)
		cmd := protocol.Command{
			Type:                protocol.CommandProviderPrepare,
			RuntimeType:         "pi",
			ExecutionContextKey: ctxKey,
			Payload:             json.RawMessage(`{"warm_prefix":true}`),
		}
		spec := provider.OperationSpec{
			OperationKind:           "run.start",
			Provider:                "pi",
			Model:                   modelSelector,
			TenantID:                "ten_1",
			OwnerActorID:            "act_1",
			AgentID:                 "agent-1",
			ScopeID:                 ctxKey,
			WorkingDirectory:        workDir,
			SystemPrompt:            "You are a helpful assistant.",
			CreateProviderSessionID: "sess-" + roomID,
		}
		return cmd, spec
	}

	// 1. Before local exclusive lease: remote Kit target passes prepareRoomPrefixWarmupTarget.
	cmdBefore, specBefore := makeCmdAndSpec("room-before", remoteSelector)
	if _, ok := d.prepareRoomPrefixWarmupTarget(cmdBefore, specBefore); !ok {
		t.Fatal("prepareRoomPrefixWarmupTarget(remote Kit) failed before exclusive lease")
	}

	// 2. Acquire local exclusive video lease: remote Kit target MUST STILL pass
	// initial prepareRoomPrefixWarmupTarget AND both delayed checks in runRoomPrefixWarmup!
	exLease, err := arb.AcquireExclusive(context.Background(), multimodal.LeaseRequest{
		Modality:           multimodal.ModalityVideo,
		ModelID:            multimodal.PresetWan21T2V13BID,
		EstimatedPeakBytes: 13 << 30,
	})
	if err != nil {
		t.Fatalf("AcquireExclusive: %v", err)
	}
	defer exLease.Release()

	// Confirm local arbiter contention IS active for local models while exempting remote Kit models.
	if !d.hasArbiterWarmupContention() || !d.hasActiveRoomWarmupBlockerForModel("agent-1", "localmodels-omlx/qwen3-8b") {
		t.Fatal("expected local arbiter contention to block local models during ExclusiveLease")
	}
	if d.hasArbiterWarmupContentionForModel(remoteSelector) || d.hasActiveRoomWarmupBlockerForModel("agent-1", remoteSelector) {
		t.Fatal("expected remote Kit selector to be exempt from local arbiter warmup contention")
	}

	cmdDuring, specDuring := makeCmdAndSpec("room-during", remoteSelector)
	if _, ok := d.prepareRoomPrefixWarmupTarget(cmdDuring, specDuring); !ok {
		t.Fatal("prepareRoomPrefixWarmupTarget suppressed remote Kit warm-up during local ExclusiveLease")
	}

	epoch, composeSeq := d.recordRoomPresencePrepare(cmdDuring.ExecutionContextKey, "pi", remoteSelector, true, 0)
	d.maybeScheduleRoomPrefixWarmup(cmdDuring, specDuring, epoch, composeSeq)

	select {
	case got := <-warmedCh:
		if got.Model != remoteSelector {
			t.Fatalf("warmed model = %q, want %q", got.Model, remoteSelector)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("runRoomPrefixWarmup suppressed remote Kit warm-up during local ExclusiveLease")
	}

	// Non-arbiter daemon blockers (such as draining) MUST still block remote Kit warm-up.
	d.admissionMu.Lock()
	d.draining = true
	d.admissionMu.Unlock()
	cmdDraining, specDraining := makeCmdAndSpec("room-draining", remoteSelector)
	if _, ok := d.prepareRoomPrefixWarmupTarget(cmdDraining, specDraining); ok {
		d.admissionMu.Lock()
		d.draining = false
		d.admissionMu.Unlock()
		t.Fatal("prepareRoomPrefixWarmupTarget allowed remote Kit warm-up while daemon was draining")
	}
	d.admissionMu.Lock()
	d.draining = false
	d.admissionMu.Unlock()

	// 3. After releasing local exclusive lease: remote Kit target continues to pass.
	exLease.Release()
	cmdAfter, specAfter := makeCmdAndSpec("room-after", remoteSelector)
	if _, ok := d.prepareRoomPrefixWarmupTarget(cmdAfter, specAfter); !ok {
		t.Fatal("prepareRoomPrefixWarmupTarget(remote Kit) failed after releasing exclusive lease")
	}
}

func TestR13_P2_2_StaleDaemonDirectoryRemoteOverlayDoesNotVetoLocalAudioOrCatalogs(t *testing.T) {
	t.Parallel()

	const (
		remoteChatModel = "qwen3-4b:Q4_K_M"
		remoteAsrModel  = "qwen3-asr-0.6b"
		remoteTtsModel  = "kokoro-v1.0-int8"
	)
	token := strings.Repeat("s", 43)
	wav := makeR12TinyWav()
	wavB64 := base64.StdEncoding.EncodeToString(wav)

	var asrPosts atomic.Int32
	var ttsBatchPosts atomic.Int32
	var ttsStreamPosts atomic.Int32

	kitSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/v1/runtimes", "/v1/runtimes/" + remoteChatModel:
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{
				"schema":"localmodels.runtimes/v1",
				"audio":true,
				"models":[{
					"schema":"localmodels.model-runtime/v1",
					"model_id":%q,
					"instance_id":"1234567890abcdef1234567890abcdef",
					"state":"loaded",
					"resources":{"effective_context_window":32768,"degraded":false,"effective_concurrency":2},
					"inference":{"protocol":"openai-chat","reasoning_efforts":["low","medium","high"],"vision":false,"json_schema":"supported_streaming"},
					"optimizations":{"prefix_warmup":false,"room_warmup":true,"conversation_cache":true,"prefill_progress":false},
					"revision":"f5cd3f8f801762a4"
				}]
			}`, remoteChatModel)
		case "/v1/audio/transcriptions/status":
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{
				"schema":"localmodels.speech-status/v1",
				"tool_version":"0.2.10",
				"observed_at":"2026-12-29T00:00:00Z",
				"config":{"model_id":%q,"use_gpu":true,"keep_loaded_seconds":900,"language":"auto"},
				"runtime":{"running":true,"state":"loaded","active_model":%q,"engine":"sherpa-onnx","requested_device":"gpu","effective_device":"metal","keep_loaded_seconds":900},
				"models":[{"id":%q,"name":"Remote Qwen3 ASR","engine":"sherpa-onnx","languages":["en","zh"],"language_count":2,"quality_rating":"fast-cjk","license":"Apache-2.0","disk_size_bytes":1024,"ram_estimate_bytes":1024,"gpu_supported":true,"state":"loaded","active":true}]
			}`, remoteAsrModel, remoteAsrModel, remoteAsrModel)
		case "/v1/audio/speech/status":
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{
				"schema":"localmodels.tts-status/v1",
				"tool_version":"0.2.10",
				"observed_at":"2026-12-29T00:00:00Z",
				"config":{"model_id":%q,"voice":"zf_001","speed":1.0,"response_format":"wav","use_gpu":true,"keep_loaded_seconds":600,"language":"auto"},
				"runtime":{"running":true,"state":"loaded","active_model":%q,"default_voice":"zf_001","engine":"sherpa-onnx","requested_device":"gpu","effective_device":"metal","keep_loaded_seconds":600},
				"models":[{"id":%q,"name":"Remote Kokoro TTS","engine":"sherpa-onnx","languages":["en","zh"],"language_count":2,"license":"Apache-2.0","disk_size_bytes":1024,"ram_estimate_bytes":1024,"gpu_supported":true,"streaming":true,"sample_rate":22050,"default_voice":"zf_001","voice_count":1,"state":"loaded","active":true}]
			}`, remoteTtsModel, remoteTtsModel, remoteTtsModel)
		case "/v1/audio/voices":
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprint(w, `{"schema":"localmodels.tts-voices/v1","ok":true,"voices":[{"id":"zf_001","name":"ZF 001","languages":["zh","en"]}]}`)
		case "/v1/audio/transcriptions":
			asrPosts.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"text":"remote kit transcript","model":%q,"segments":[]}`, remoteAsrModel)
		case "/v1/audio/speech":
			var reqBody struct {
				Stream bool   `json:"stream"`
				Input  string `json:"input"`
			}
			_ = json.NewDecoder(r.Body).Decode(&reqBody)
			w.Header().Set("X-Audio-Sample-Rate", "22050")
			w.Header().Set("X-TTS-Voice", "zf_001")
			if reqBody.Stream {
				ttsStreamPosts.Add(1)
				w.Header().Set("Content-Type", "audio/pcm")
				_, _ = w.Write([]byte{1, 2, 3, 4})
				if fl, ok := w.(http.Flusher); ok {
					fl.Flush()
				}
			} else {
				ttsBatchPosts.Add(1)
				w.Header().Set("Content-Type", "audio/wav")
				_, _ = w.Write(wav)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer kitSrv.Close()

	daemonStateDir := t.TempDir()
	lmStateDir := t.TempDir()
	baseDir := t.TempDir()
	toolsDir := t.TempDir()
	seedTestMLXAudioFixturesAndSavedSelection(t, daemonStateDir, baseDir, toolsDir)

	// Persist a stale RemoteAudio=true overlay in daemonStateDir (from a prior state directory layout).
	staleLib := localmodels.New(localmodels.Options{StateDirectory: daemonStateDir, IdleUnloadTTL: -1})
	staleSource := localmodels.NewModelSource(localmodels.ModelSourceOptions{
		StateDirectory: daemonStateDir,
		Library:        staleLib,
	})
	hosted := wire.ByokConfigInput{
		Protocol: "openai-chat",
		BaseURL:  kitSrv.URL,
		APIKey:   token,
		Path:     "/v1",
		Endpoint: "/chat/completions",
		ModelID:  remoteChatModel,
	}
	if _, err := staleSource.Apply(context.Background(), localmodels.ModelSourceApply{
		Mode:        "local",
		SelfHosted:  &hosted,
		RemoteAudio: true,
	}); err != nil {
		t.Fatalf("staleSource.Apply(RemoteAudio=true): %v", err)
	}
	staleSource.Close()
	staleLib.Close()
	if staleOverlay := localmodels.ReadOverlay(daemonStateDir); staleOverlay == nil || !staleOverlay.RemoteAudio {
		t.Fatalf("expected stale RemoteAudio=true overlay in daemonStateDir, got %+v", staleOverlay)
	}

	// Constrained 2 GiB safe budget with 1 GiB pinned so local MLX ASR/TTS
	// admission deterministically refuses with MEMORY_ARBITER_INSUFFICIENT_HEADROOM.
	arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      2 << 30,
		PinnedBytes:          1 << 30,
	})
	t.Cleanup(arb.Close)

	audioProv, err := multimodal.NewAudioProvider(multimodal.AudioProviderConfig{
		StateDirectory: daemonStateDir,
		BaseDirectory:  baseDir,
		ToolsDirectory: toolsDir,
		HostGOOS:       "darwin",
		HostGOARCH:     "arm64",
		Arbiter:        arb,
	})
	if err != nil {
		t.Fatalf("NewAudioProvider: %v", err)
	}
	t.Cleanup(func() { _ = audioProv.Close(context.Background()) })

	lib := localmodels.New(localmodels.Options{
		StateDirectory: lmStateDir,
		IdleUnloadTTL:  -1,
	})
	t.Cleanup(lib.Close)
	source := localmodels.NewModelSource(localmodels.ModelSourceOptions{
		StateDirectory: lmStateDir,
		Library:        lib,
	})
	t.Cleanup(source.Close)

	if _, err := source.Apply(context.Background(), localmodels.ModelSourceApply{
		Mode:        "local",
		SelfHosted:  &hosted,
		RemoteAudio: false,
	}); err != nil {
		t.Fatalf("source.Apply(RemoteAudio=false): %v", err)
	}
	if got := lib.RemoteAudioSelector(); got != "" {
		t.Fatalf("expected empty active RemoteAudioSelector, got %q", got)
	}

	var d *Daemon
	speech := localmodels.NewSpeech(localmodels.SpeechOptions{
		Library:      lib,
		JobDirectory: filepath.Join(daemonStateDir, "local-speech", "jobs"),
		Publish:      func(snap wire.LocalSpeechSnapshot) { d.PublishLocalSpeech(snap) },
	})
	t.Cleanup(speech.Close)
	tts := localmodels.NewTts(localmodels.TtsOptions{
		Library:      lib,
		JobDirectory: filepath.Join(daemonStateDir, "local-tts", "jobs"),
		Publish:      func(snap wire.LocalTtsSnapshot) { d.PublishLocalTts(snap) },
	})
	t.Cleanup(tts.Close)

	d, err = newTestDaemon(t, Options{
		ComputerID:          "comp-r13-p2-2",
		StateDirectory:      daemonStateDir,
		LocalModelsStateDir: lmStateDir,
		ControlPlane:        fakeControlPlane{stream: &fakeStream{}},
		IdentityStore:       fakeStore{},
		OperationResolver:   prepareOperationResolver{workingDirectory: t.TempDir()},
		Owners:              []ComputerOwner{{TenantID: "ten_1", OwnerActorID: "act_1"}},
		LocalModels:         lib,
		LocalSpeech:         speech,
		LocalTts:            tts,
		AudioProvider:       audioProv,
		ModelSource:         source,
	})
	if err != nil {
		t.Fatalf("newTestDaemon: %v", err)
	}
	d.localSpeechForwardCompat.Store(true)
	d.remoteAudioMetadata.Store(true)

	expiresAt := time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano)
	asrPayload, err := json.Marshal(wire.CapabilityLocalAsrTranscribeExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalAsrTranscribe,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd_r13_asr",
		RunnerID:        "comp-r13-p2-2",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       expiresAt,
		ModelID:         "",
		AudioWavBase64:  wavB64,
	})
	if err != nil {
		t.Fatal(err)
	}
	ttsPayload, err := json.Marshal(wire.CapabilityLocalTtsSynthesizeExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalTtsSynthesize,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd_r13_tts",
		RunnerID:        "comp-r13-p2-2",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       expiresAt,
		ModelID:         "",
		Input:           "hello local audio",
	})
	if err != nil {
		t.Fatal(err)
	}
	ttsStreamPayload, err := json.Marshal(wire.CapabilityLocalTtsStreamExecute{
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalTtsStream,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd_r13_tts_stream",
		RunnerID:        "comp-r13-p2-2",
		TenantID:        "ten_1",
		OwnerActorID:    "act_1",
		ConnectionEpoch: 1,
		ExpiresAt:       expiresAt,
		ModelID:         "",
		Input:           "hello local stream",
	})
	if err != nil {
		t.Fatal(err)
	}

	assertLocalAudioActive := func(phase string) {
		t.Helper()
		if !audioProv.ShouldHandleSpeechTranscribe("") {
			t.Fatalf("%s: ShouldHandleSpeechTranscribe(\"\") = false, want true", phase)
		}
		if !audioProv.ShouldHandleTtsSynthesize("") {
			t.Fatalf("%s: ShouldHandleTtsSynthesize(\"\") = false, want true", phase)
		}
		mergedSpeech := audioProv.MergeSpeechSnapshot(context.Background(), wire.LocalSpeechSnapshot{})
		if len(mergedSpeech.Models) != 2 || mergedSpeech.Config == nil || mergedSpeech.Config.ModelID != multimodal.ModelIDQwen3ASR8Bit {
			t.Fatalf("%s: MergeSpeechSnapshot rows=%d config=%+v, want 2 rows with active %s",
				phase, len(mergedSpeech.Models), mergedSpeech.Config, multimodal.ModelIDQwen3ASR8Bit)
		}
		mergedTts := audioProv.MergeTtsSnapshot(context.Background(), wire.LocalTtsSnapshot{})
		if len(mergedTts.Models) != 2 || mergedTts.Config == nil || mergedTts.Config.ModelID != multimodal.ModelIDQwen3TTSCustomVoice {
			t.Fatalf("%s: MergeTtsSnapshot rows=%d config=%+v, want 2 rows with active %s",
				phase, len(mergedTts.Models), mergedTts.Config, multimodal.ModelIDQwen3TTSCustomVoice)
		}

		pubStream := &captureEventStream{}
		d.localSpeechStream = pubStream
		d.localTtsStream = pubStream
		speech.Refresh(context.Background())
		tts.Refresh(context.Background())
		var gotSpeechRows, gotTtsRows int
		for _, ev := range pubStream.events {
			switch ev.Type {
			case protocol.EventLocalSpeech:
				var f wire.RunnerLocalSpeech
				if uErr := json.Unmarshal(ev.Payload, &f); uErr != nil {
					t.Fatal(uErr)
				}
				gotSpeechRows = len(f.LocalSpeech.Models)
			case protocol.EventLocalTts:
				var f wire.RunnerLocalTts
				if uErr := json.Unmarshal(ev.Payload, &f); uErr != nil {
					t.Fatal(uErr)
				}
				gotTtsRows = len(f.LocalTts.Models)
			}
		}
		if gotSpeechRows != 2 || gotTtsRows != 2 {
			t.Fatalf("%s: published catalog rows speech=%d tts=%d, want 2 and 2", phase, gotSpeechRows, gotTtsRows)
		}

		asrOut := &captureEventStream{}
		d.localSpeechStream = asrOut
		if hErr := d.handleLocalAsrTranscribeCommand(context.Background(), asrOut, protocol.Command{
			Type: protocol.CommandCapabilityLocalAsrTranscribe, ProtocolVersion: protocol.Version,
			CommandID: "cmd_r13_asr", RunnerID: "comp-r13-p2-2", ConnectionEpoch: 1, Payload: asrPayload,
		}); hErr != nil {
			t.Fatalf("%s: handleLocalAsrTranscribeCommand: %v", phase, hErr)
		}
		if len(asrOut.events) != 1 || asrOut.events[0].Type != protocol.EventCapabilityLocalAsrTranscribeFailed {
			t.Fatalf("%s: unexpected ASR events: %+v", phase, asrOut.events)
		}
		var asrFail wire.CapabilityLocalAsrTranscribeFailed
		if uErr := json.Unmarshal(asrOut.events[0].Payload, &asrFail); uErr != nil {
			t.Fatal(uErr)
		}
		if asrFail.ErrorCode != localmodels.CodeMemoryArbiterInsufficientHeadroom {
			t.Fatalf("%s: omitted-ID ASR ErrorCode = %q, want %q", phase, asrFail.ErrorCode, localmodels.CodeMemoryArbiterInsufficientHeadroom)
		}

		ttsOut := &captureEventStream{}
		d.localTtsStream = ttsOut
		if hErr := d.handleLocalTtsSynthesizeCommand(context.Background(), ttsOut, protocol.Command{
			Type: protocol.CommandCapabilityLocalTtsSynthesize, ProtocolVersion: protocol.Version,
			CommandID: "cmd_r13_tts", RunnerID: "comp-r13-p2-2", ConnectionEpoch: 1, Payload: ttsPayload,
		}); hErr != nil {
			t.Fatalf("%s: handleLocalTtsSynthesizeCommand: %v", phase, hErr)
		}
		if len(ttsOut.events) != 1 || ttsOut.events[0].Type != protocol.EventCapabilityLocalTtsSynthesizeFailed {
			t.Fatalf("%s: unexpected batch TTS events: %+v", phase, ttsOut.events)
		}
		var ttsFail wire.CapabilityLocalTtsSynthesizeFailed
		if uErr := json.Unmarshal(ttsOut.events[0].Payload, &ttsFail); uErr != nil {
			t.Fatal(uErr)
		}
		if ttsFail.ErrorCode != localmodels.CodeMemoryArbiterInsufficientHeadroom {
			t.Fatalf("%s: omitted-ID batch TTS ErrorCode = %q, want %q", phase, ttsFail.ErrorCode, localmodels.CodeMemoryArbiterInsufficientHeadroom)
		}

		streamOut := &captureEventStream{}
		d.localTtsStream = streamOut
		if hErr := d.handleLocalTtsStreamCommand(context.Background(), context.Background(), streamOut, protocol.Command{
			Type: protocol.CommandCapabilityLocalTtsStream, ProtocolVersion: protocol.Version,
			CommandID: "cmd_r13_tts_stream", RunnerID: "comp-r13-p2-2", ConnectionEpoch: 1, Payload: ttsStreamPayload,
		}); hErr != nil {
			t.Fatalf("%s: handleLocalTtsStreamCommand: %v", phase, hErr)
		}
		if len(streamOut.events) != 1 || streamOut.events[0].Type != protocol.EventCapabilityLocalTtsStreamFailed {
			t.Fatalf("%s: unexpected streaming TTS events: %+v", phase, streamOut.events)
		}
		var streamFail wire.CapabilityLocalTtsStreamFailed
		if uErr := json.Unmarshal(streamOut.events[0].Payload, &streamFail); uErr != nil {
			t.Fatal(uErr)
		}
		if streamFail.ErrorCode != localmodels.CodeMemoryArbiterInsufficientHeadroom {
			t.Fatalf("%s: omitted-ID streaming TTS ErrorCode = %q, want %q", phase, streamFail.ErrorCode, localmodels.CodeMemoryArbiterInsufficientHeadroom)
		}
	}

	// Case A: Stale daemonStateDir overlay MUST NOT veto active local ASR/TTS or hide catalogs.
	assertLocalAudioActive("stale-overlay-with-local-active")
	if asrPosts.Load() != 0 || ttsBatchPosts.Load() != 0 || ttsStreamPosts.Load() != 0 {
		t.Fatalf("unexpected remote Kit POSTs while local audio active: asr=%d batch=%d stream=%d",
			asrPosts.Load(), ttsBatchPosts.Load(), ttsStreamPosts.Load())
	}

	// Case B: Genuine active remote Kit audio on lmStateDir MUST take priority and bypass local MLX arbiter.
	hostedReuse := hosted
	hostedReuse.APIKey = ""
	hostedReuse.ReuseSavedKey = new(true)
	if _, err := source.Apply(context.Background(), localmodels.ModelSourceApply{
		Mode:        "local",
		SelfHosted:  &hostedReuse,
		RemoteAudio: true,
	}); err != nil {
		t.Fatalf("source.Apply(RemoteAudio=true): %v", err)
	}
	if lib.RemoteAudioSelector() == "" {
		t.Fatal("expected non-empty RemoteAudioSelector when remote Kit audio is genuinely active")
	}
	if audioProv.ShouldHandleSpeechTranscribe("") || audioProv.ShouldHandleTtsSynthesize("") {
		t.Fatal("expected AudioProvider ShouldHandle* == false when remote Kit audio is genuinely active")
	}
	if got := len(audioProv.MergeSpeechSnapshot(context.Background(), wire.LocalSpeechSnapshot{}).Models); got != 0 {
		t.Fatalf("MergeSpeechSnapshot leaked %d local rows while remote audio active", got)
	}
	if got := len(audioProv.MergeTtsSnapshot(context.Background(), wire.LocalTtsSnapshot{}).Models); got != 0 {
		t.Fatalf("MergeTtsSnapshot leaked %d local rows while remote audio active", got)
	}

	remoteAsrOut := &captureEventStream{}
	d.localSpeechStream = remoteAsrOut
	if err := d.handleLocalAsrTranscribeCommand(context.Background(), remoteAsrOut, protocol.Command{
		Type: protocol.CommandCapabilityLocalAsrTranscribe, ProtocolVersion: protocol.Version,
		CommandID: "cmd_r13_asr", RunnerID: "comp-r13-p2-2", ConnectionEpoch: 1, Payload: asrPayload,
	}); err != nil {
		t.Fatal(err)
	}
	if len(remoteAsrOut.events) != 1 || remoteAsrOut.events[0].Type != protocol.EventCapabilityLocalAsrTranscribeSucceeded || asrPosts.Load() != 1 {
		t.Fatalf("genuine remote Kit ASR failed: events=%+v posts=%d", remoteAsrOut.events, asrPosts.Load())
	}

	remoteTtsOut := &captureEventStream{}
	d.localTtsStream = remoteTtsOut
	if err := d.handleLocalTtsSynthesizeCommand(context.Background(), remoteTtsOut, protocol.Command{
		Type: protocol.CommandCapabilityLocalTtsSynthesize, ProtocolVersion: protocol.Version,
		CommandID: "cmd_r13_tts", RunnerID: "comp-r13-p2-2", ConnectionEpoch: 1, Payload: ttsPayload,
	}); err != nil {
		t.Fatal(err)
	}
	if len(remoteTtsOut.events) != 1 || remoteTtsOut.events[0].Type != protocol.EventCapabilityLocalTtsSynthesizeSucceeded || ttsBatchPosts.Load() != 1 {
		t.Fatalf("genuine remote Kit batch TTS failed: events=%+v posts=%d", remoteTtsOut.events, ttsBatchPosts.Load())
	}

	remoteStreamOut := &captureEventStream{}
	d.localTtsStream = remoteStreamOut
	if err := d.handleLocalTtsStreamCommand(context.Background(), context.Background(), remoteStreamOut, protocol.Command{
		Type: protocol.CommandCapabilityLocalTtsStream, ProtocolVersion: protocol.Version,
		CommandID: "cmd_r13_tts_stream", RunnerID: "comp-r13-p2-2", ConnectionEpoch: 1, Payload: ttsStreamPayload,
	}); err != nil {
		t.Fatal(err)
	}
	if len(remoteStreamOut.events) < 2 ||
		remoteStreamOut.events[0].Type != protocol.EventCapabilityLocalTtsStreamChunk ||
		remoteStreamOut.events[len(remoteStreamOut.events)-1].Type != protocol.EventCapabilityLocalTtsStreamSucceeded ||
		ttsStreamPosts.Load() != 1 {
		t.Fatalf("genuine remote Kit streaming TTS failed: events=%+v posts=%d", remoteStreamOut.events, ttsStreamPosts.Load())
	}

	// Switching active lmStateDir back to RemoteAudio=false (with stale daemonStateDir overlay still on disk)
	// immediately restores local AudioProvider routing, catalogs, and arbiter admission.
	if _, err := source.Apply(context.Background(), localmodels.ModelSourceApply{
		Mode:        "local",
		SelfHosted:  &hostedReuse,
		RemoteAudio: false,
	}); err != nil {
		t.Fatalf("source.Apply(RemoteAudio=false restore): %v", err)
	}
	assertLocalAudioActive("restored-local-with-stale-overlay-still-present")
	if asrPosts.Load() != 1 || ttsBatchPosts.Load() != 1 || ttsStreamPosts.Load() != 1 {
		t.Fatalf("remote Kit received unexpected POSTs after restoring local audio: asr=%d batch=%d stream=%d",
			asrPosts.Load(), ttsBatchPosts.Load(), ttsStreamPosts.Load())
	}
}
