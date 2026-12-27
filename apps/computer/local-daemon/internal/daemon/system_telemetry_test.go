package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type telemetryTestStream struct {
	events []protocol.Event
}

func (s *telemetryTestStream) Send(_ context.Context, event protocol.Event) error {
	s.events = append(s.events, event)
	return nil
}

func (s *telemetryTestStream) Receive(ctx context.Context) (protocol.Command, error) {
	<-ctx.Done()
	return protocol.Command{}, ctx.Err()
}

func (s *telemetryTestStream) Close() error { return nil }

var _ transport.Stream = (*telemetryTestStream)(nil)

type fakeSystemTelemetry struct {
	snapshot wire.SystemTelemetrySnapshot
	err      error
	calls    int
}

func (f *fakeSystemTelemetry) Sample(_ context.Context) (wire.SystemTelemetrySnapshot, error) {
	f.calls++
	return f.snapshot, f.err
}

func TestHandleSystemTelemetryCommand(t *testing.T) {
	t.Parallel()
	provider := &fakeSystemTelemetry{
		snapshot: wire.SystemTelemetrySnapshot{
			ObservedAt: "2026-11-27T01:00:00Z",
			Hardware: wire.SystemTelemetryHardware{
				Architecture: "uma",
				Platform:     "darwin",
				Arch:         "arm64",
				Hostname:     "mac-mini",
				ChipName:     "Apple M6",
				OsLabel:      "macOS 27.2",
				Memory:       wire.SystemTelemetryMemory{TotalBytes: 24 << 30, SystemRamTotalBytes: 24 << 30},
				Bandwidth:    wire.SystemTelemetryBandwidth{Source: "unavailable"},
				Cpu:          wire.SystemTelemetryCpu{TotalCores: 12, Clusters: []wire.SystemTelemetryCpuCluster{}},
			},
			Inference: wire.SystemTelemetryInference{
				LoadedModels: []wire.SystemTelemetryLoadedModel{},
				Slots:        []wire.SystemTelemetrySlot{},
				Requests:     []wire.SystemTelemetryRequest{},
				Bottleneck:   wire.SystemTelemetryBottleneck{Kind: "idle", Severity: "info", ReasonCode: "no_active_inference"},
			},
		},
	}

	d := &Daemon{
		computerID:      "comp-1",
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "actor-1"}},
		systemTelemetry: provider,
	}
	stream := &telemetryTestStream{}
	expires := time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano)
	payload, err := json.Marshal(wire.CapabilitySystemTelemetry{
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-tel-1",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "actor-1",
		ConnectionEpoch: 1,
		ExpiresAt:       expires,
		Type:            wire.TypeExecute,
		Kind:            wire.KindSystemTelemetry,
		Action:          "snapshot",
	})
	if err != nil {
		t.Fatal(err)
	}

	if err := d.handleSystemTelemetryCommand(context.Background(), stream, protocol.Command{
		Type:            protocol.CommandCapabilitySystemTelemetry,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-tel-1",
		RunnerID:        "comp-1",
		ConnectionEpoch: 1,
		Payload:         payload,
	}); err != nil {
		t.Fatalf("handleSystemTelemetryCommand failed: %v", err)
	}
	if len(stream.events) != 1 || stream.events[0].Type != protocol.EventCapabilitySystemTelemetrySucceeded || provider.calls != 1 {
		t.Fatalf("unexpected events=%v calls=%d", stream.events, provider.calls)
	}

	// Non-owner must be rejected without calling sampler.
	intruderPayload, _ := json.Marshal(wire.CapabilitySystemTelemetry{
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-tel-2",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "intruder",
		ConnectionEpoch: 1,
		ExpiresAt:       expires,
		Type:            wire.TypeExecute,
		Kind:            wire.KindSystemTelemetry,
		Action:          "snapshot",
	})
	if err := d.handleSystemTelemetryCommand(context.Background(), stream, protocol.Command{
		Type:            protocol.CommandCapabilitySystemTelemetry,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-tel-2",
		RunnerID:        "comp-1",
		ConnectionEpoch: 1,
		Payload:         intruderPayload,
	}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 2 || stream.events[1].Type != protocol.EventCapabilitySystemTelemetryFailed || provider.calls != 1 {
		t.Fatalf("expected non-owner rejection, events=%v calls=%d", stream.events, provider.calls)
	}

	// Sampler error returns failed frame.
	provider.err = errors.New("probe failed")
	if err := d.handleSystemTelemetryCommand(context.Background(), stream, protocol.Command{
		Type:            protocol.CommandCapabilitySystemTelemetry,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-tel-3",
		RunnerID:        "comp-1",
		ConnectionEpoch: 1,
		Payload:         payload,
	}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 3 || stream.events[2].Type != protocol.EventCapabilitySystemTelemetryFailed {
		t.Fatalf("expected failed frame on error, got %+v", stream.events)
	}
}

type stubModelInvoker struct {
	result provider.ModelInvokeResult
}

func (s *stubModelInvoker) Invoke(_ context.Context, _ provider.ModelInvokeRequest) provider.ModelInvokeResult {
	return s.result
}

func (s *stubModelInvoker) Close() {}

func TestObserveOperationTelemetryComputesContextUsedPctAndCacheWrite(t *testing.T) {
	t.Parallel()
	tracker := telemetry.NewTracker(func() time.Time { return time.UnixMilli(10_000) })
	d := &Daemon{
		telemetryTracker: tracker,
		runtimeDiagnostics: json.RawMessage(`[
			{"type":"claude","status":"ready","models":[
				{"id":"claude-sonnet-4-6","label":"Claude Sonnet 4.6","link":"subscription"},
				{"id":"claude-opus-4-6[1m]","label":"Claude Opus 4.6 1M","link":"subscription"}
			]},
			{"type":"pi","status":"ready","models":[
				{"id":"localmodels-lib-qwen3/Qwen3-32B","label":"Qwen3 32B","context_window":32768}
			]}
		]`),
	}

	payload := mustJSON(map[string]any{
		"type":                  "model.responded",
		"model":                 "claude-sonnet-4-6",
		"started_at_unix_ms":    1_000,
		"first_item_at_unix_ms": 1_500,
		"responded_at_unix_ms":  2_500,
		"usage": map[string]any{
			"input":       2_000,
			"cache_read":  30_000,
			"cache_write": 6_000,
			"output":      2_000,
		},
	})

	d.observeOperationTelemetry(protocol.Command{
		OperationID: "op-ctx-1",
		RuntimeType: "claude",
	}, payload)

	summary := tracker.Summary()
	if len(summary.Requests) != 1 {
		t.Fatalf("requests len = %d, want 1", len(summary.Requests))
	}
	req := summary.Requests[0]
	// Total prompt tokens = 2,000 + 30,000 + 6,000 = 38,000; total with output = 40,000 / 200,000 = 20.0%.
	if req.PromptTokens != 38_000 {
		t.Fatalf("PromptTokens = %d, want 38000", req.PromptTokens)
	}
	if req.CachedPromptTokens != 30_000 {
		t.Fatalf("CachedPromptTokens = %d, want 30000", req.CachedPromptTokens)
	}
	if req.DecodedTokens != 2_000 {
		t.Fatalf("DecodedTokens = %d, want 2000", req.DecodedTokens)
	}
	if req.ContextUsedPct == nil || *req.ContextUsedPct != 20.0 {
		t.Fatalf("ContextUsedPct = %v, want 20.0", req.ContextUsedPct)
	}

	if got := d.resolveTelemetryContextWindow("claude", "claude-opus-4-6[1m]"); got != 1_000_000 {
		t.Fatalf("1m subscription window = %d, want 1000000", got)
	}
	if got := d.resolveTelemetryContextWindow("pi", "localmodels-library/localmodels-lib-qwen3/Qwen3-32B"); got != 32768 {
		t.Fatalf("pi normalized window = %d, want 32768", got)
	}
}

func TestRunModelInvokeTelemetryUsesResolvedContextWindow(t *testing.T) {
	t.Parallel()
	tracker := telemetry.NewTracker(func() time.Time { return time.UnixMilli(20_000) })
	d := &Daemon{
		computerID:       "comp-1",
		telemetryTracker: tracker,
		modelInvokes:     map[string]*modelInvoke{},
		runtimeDiagnostics: json.RawMessage(`[
			{"type":"codex","status":"ready","models":[
				{"id":"gpt-5.4","label":"GPT-5.4","context_window":100000}
			]}
		]`),
		modelInvoker: &stubModelInvoker{
			result: provider.ModelInvokeResult{
				Outcome: provider.ModelInvokeCompleted,
				Text:    "ok",
				Model:   "gpt-5.4",
				Usage: &provider.ModelInvokeUsage{
					InputTokens:           25_000,
					CachedInputTokens:     20_000,
					CacheWriteInputTokens: 5_000,
					OutputTokens:          5_000,
				},
			},
		},
	}

	stream := &telemetryTestStream{}
	ctx, cancel := context.WithCancel(context.Background())
	entry := &modelInvoke{id: "inv-1", cancel: cancel}
	d.modelInvokes[entry.id] = entry

	d.runModelInvoke(ctx, stream, protocol.Command{
		CommandID:       "cmd-1",
		RunnerID:        "comp-1",
		RuntimeType:     "codex",
		ProtocolVersion: protocol.Version,
	}, modelInvokeRequest{
		InvokeID:        "inv-1",
		Model:           "gpt-5.4",
		Mode:            provider.ModelInvokeText,
		ReasoningEffort: "low",
		Input:           "hello",
		TimeoutMS:       5000,
	}, entry, time.UnixMilli(19_000))

	summary := tracker.Summary()
	if len(summary.Requests) != 1 {
		t.Fatalf("requests len = %d, want 1", len(summary.Requests))
	}
	req := summary.Requests[0]
	// (25,000 + 5,000) / 100,000 = 30.0%
	if req.PromptTokens != 25_000 || req.ContextUsedPct == nil || *req.ContextUsedPct != 30.0 {
		t.Fatalf("req = %+v, want prompt=25000 context_used_pct=30.0", req)
	}
}

func TestTelemetryTrackerOmitsContextUsedPctForOverWindowAggregate(t *testing.T) {
	t.Parallel()
	now := time.UnixMilli(30_000)
	tracker := telemetry.NewTracker(func() time.Time { return now })

	// 13.5M aggregate prompt on a 1M context window must not fabricate 100%.
	tracker.RecordModelResponse("op-over", "Antigravity", "gemini-4-neon", "gemini-4-neon", now.Add(-time.Second), now, now, 13_489_000, 13_000_000, 47_400, 0, 1_000_000)
	// Genuine full 1 MiB single step on a 1M decimal window stays 100.0%.
	tracker.RecordModelResponse("op-full", "Antigravity", "gemini-4-neon", "gemini-4-neon", now.Add(-time.Second), now, now, 1_048_576, 900_000, 4_000, 0, 1_000_000)

	summary := tracker.Summary()
	if len(summary.Requests) != 2 {
		t.Fatalf("requests len = %d, want 2", len(summary.Requests))
	}
	if summary.Requests[0].ContextUsedPct == nil || *summary.Requests[0].ContextUsedPct != 100.0 {
		t.Fatalf("full single step ContextUsedPct = %v, want 100.0", summary.Requests[0].ContextUsedPct)
	}
	if summary.Requests[1].ContextUsedPct != nil {
		t.Fatalf("over-window aggregate ContextUsedPct = %v, want nil", summary.Requests[1].ContextUsedPct)
	}
}

func TestRunModelInvokeUsesLastUsageForContextOccupancyPct(t *testing.T) {
	t.Parallel()
	tracker := telemetry.NewTracker(func() time.Time { return time.UnixMilli(40_000) })
	d := &Daemon{
		computerID:       "comp-1",
		telemetryTracker: tracker,
		modelInvokes:     map[string]*modelInvoke{},
		runtimeDiagnostics: json.RawMessage(`[
			{"type":"antigravity","status":"ready","models":[
				{"id":"gemini-4-neon","label":"Gemini 4 Neon","context_window":100000}
			]}
		]`),
		modelInvoker: &stubModelInvoker{
			result: provider.ModelInvokeResult{
				Outcome: provider.ModelInvokeCompleted,
				Model:   "gemini-4-neon",
				Text:    "done",
				// Multi-step cumulative billing total = 23,100 (22,400 prompt + 700 output).
				Usage: &provider.ModelInvokeUsage{
					InputTokens:       22_400,
					CachedInputTokens: 10_400,
					OutputTokens:      700,
					ReasoningTokens:   150,
				},
				// Final single-step context footprint = 12,700 (12,400 prompt + 300 output).
				LastUsage: &provider.ModelInvokeUsage{
					InputTokens:       12_400,
					CachedInputTokens: 10_400,
					OutputTokens:      300,
					ReasoningTokens:   50,
				},
			},
		},
	}

	stream := &telemetryTestStream{}
	ctx, cancel := context.WithCancel(context.Background())
	entry := &modelInvoke{id: "inv-agy-multistep", cancel: cancel}
	d.modelInvokes[entry.id] = entry

	d.runModelInvoke(ctx, stream, protocol.Command{
		CommandID:       "cmd-agy-1",
		RunnerID:        "comp-1",
		RuntimeType:     "antigravity",
		ProtocolVersion: protocol.Version,
	}, modelInvokeRequest{
		InvokeID:        "inv-agy-multistep",
		Model:           "gemini-4-neon",
		Mode:            provider.ModelInvokeText,
		ReasoningEffort: "low",
		Input:           "hello",
		TimeoutMS:       5000,
	}, entry, time.UnixMilli(39_000))

	summary := tracker.Summary()
	if len(summary.Requests) != 1 {
		t.Fatalf("requests len = %d, want 1", len(summary.Requests))
	}
	req := summary.Requests[0]
	// ContextUsedPct must reflect final step 12,700 / 100,000 = 12.7%, NOT cumulative 23.1%.
	if req.ContextUsedPct == nil || *req.ContextUsedPct != 12.7 {
		t.Fatalf("ContextUsedPct = %v, want 12.7 (must use LastUsage 12,700, not cumulative 23,100)", req.ContextUsedPct)
	}
	// Cumulative totals stay preserved for session totals and billing.
	if summary.TotalTokensSession != 23_100 {
		t.Fatalf("TotalTokensSession = %d, want 23100", summary.TotalTokensSession)
	}
	if req.PromptTokens != 22_400 || req.DecodedTokens != 700 {
		t.Fatalf("req prompt/decoded = (%d, %d), want (22400, 700)", req.PromptTokens, req.DecodedTokens)
	}
}

func TestOperationTerminalTelemetryCreditsCumulativeTokensWhenModelResponseOmitted(t *testing.T) {
	t.Parallel()
	now := time.UnixMilli(50_000)
	tracker := telemetry.NewTracker(func() time.Time { return now })
	d := &Daemon{
		computerID:       "comp-1",
		telemetryTracker: tracker,
		activeOperations: map[string]*activeOperation{},
		runtimeDiagnostics: json.RawMessage(`[
			{"type":"antigravity","status":"ready","models":[
				{"id":"gemini-4-neon","label":"Gemini 4 Neon","context_window":1000000}
			]}
		]`),
	}

	// 1. Multi-step ACP turn omits EventModelResponse and LastUsage: terminal telemetry
	// must credit full 13,536,400 cumulative tokens to TotalTokensSession while omitting ContextUsedPct.
	cmdOmitted := protocol.Command{OperationID: "op-omitted", RuntimeType: "antigravity"}
	d.activeOperations["op-omitted"] = &activeOperation{}
	d.observeOperationTelemetry(cmdOmitted, json.RawMessage(`{"type":"run.started"}`))
	d.recordOperationTerminalTelemetry(
		cmdOmitted,
		provider.OperationSpec{Provider: "antigravity", Model: "gemini-4-neon"},
		provider.Result{
			Status: "completed",
			Usage: map[string]native.TokenCount{
				"gemini-4-neon": {Input: 489_000, CacheRead: 13_000_000, Output: 47_400},
			},
		},
		0, 0, now.Add(-time.Second),
	)

	summary := tracker.Summary()
	if summary.TotalTokensSession != 13_536_400 {
		t.Fatalf("TotalTokensSession = %d, want 13536400", summary.TotalTokensSession)
	}
	if len(summary.Requests) != 1 || summary.Requests[0].ContextUsedPct != nil {
		t.Fatalf("expected 1 request with nil ContextUsedPct, got %+v", summary.Requests)
	}

	// 2. Multi-step ACP turn emitted only single-step usage_update.used (220K) while cumulative
	// Usage is 13,536,400: terminal telemetry tops up the missing 13,316,400 tokens.
	cmdUsed := protocol.Command{OperationID: "op-used-only", RuntimeType: "antigravity"}
	d.activeOperations["op-used-only"] = &activeOperation{}
	d.observeOperationTelemetry(cmdUsed, json.RawMessage(`{"type":"run.started"}`))
	d.observeOperationTelemetry(cmdUsed, json.RawMessage(`{
		"type":"model.responded",
		"model":"gemini-4-neon",
		"started_at_unix_ms":49000,
		"responded_at_unix_ms":50000,
		"usage":{"input":220000,"cache_read":0,"cache_write":0,"output":0}
	}`))
	activeUsed := d.activeOperations["op-used-only"]
	d.recordOperationTerminalTelemetry(
		cmdUsed,
		provider.OperationSpec{Provider: "antigravity", Model: "gemini-4-neon"},
		provider.Result{
			Status: "completed",
			Usage: map[string]native.TokenCount{
				"gemini-4-neon": {Input: 489_000, CacheRead: 13_000_000, Output: 47_400},
			},
			LastUsage: map[string]native.TokenCount{
				"gemini-4-neon": {Input: 220_000},
			},
		},
		activeUsed.telemetryModelResponses,
		activeUsed.telemetryRecordedTokens,
		activeUsed.telemetryStartedAt,
	)

	summary2 := tracker.Summary()
	wantTotal := uint64(13_536_400 + 13_536_400)
	if summary2.TotalTokensSession != wantTotal {
		t.Fatalf("TotalTokensSession after used-only topup = %d, want %d", summary2.TotalTokensSession, wantTotal)
	}
	if summary2.Requests[0].ContextUsedPct == nil || *summary2.Requests[0].ContextUsedPct != 22.0 {
		t.Fatalf("used-only ContextUsedPct = %v, want 22.0", summary2.Requests[0].ContextUsedPct)
	}
}

func TestRunModelInvokeCreditsTotalsWhenLastUsageUnavailable(t *testing.T) {
	t.Parallel()
	tracker := telemetry.NewTracker(func() time.Time { return time.UnixMilli(60_000) })
	d := &Daemon{
		computerID:       "comp-1",
		telemetryTracker: tracker,
		modelInvokes:     map[string]*modelInvoke{},
		runtimeDiagnostics: json.RawMessage(`[
			{"type":"antigravity","status":"ready","models":[
				{"id":"gemini-4-neon","label":"Gemini 4 Neon","context_window":100000}
			]}
		]`),
		modelInvoker: &stubModelInvoker{
			result: provider.ModelInvokeResult{
				Outcome: provider.ModelInvokeCompleted,
				Model:   "gemini-4-neon",
				Text:    "done",
				Usage: &provider.ModelInvokeUsage{
					InputTokens:       22_400,
					CachedInputTokens: 10_400,
					OutputTokens:      700,
				},
				LastUsageUnavailable: true,
			},
		},
	}

	stream := &telemetryTestStream{}
	ctx, cancel := context.WithCancel(context.Background())
	entry := &modelInvoke{id: "inv-sparse-multistep", cancel: cancel}
	d.modelInvokes[entry.id] = entry

	d.runModelInvoke(ctx, stream, protocol.Command{
		CommandID:       "cmd-agy-sparse",
		RunnerID:        "comp-1",
		RuntimeType:     "antigravity",
		ProtocolVersion: protocol.Version,
	}, modelInvokeRequest{
		InvokeID:        "inv-sparse-multistep",
		Model:           "gemini-4-neon",
		Mode:            provider.ModelInvokeText,
		ReasoningEffort: "low",
		Input:           "hello",
		TimeoutMS:       5000,
	}, entry, time.UnixMilli(59_000))

	summary := tracker.Summary()
	if summary.TotalTokensSession != 23_100 {
		t.Fatalf("TotalTokensSession = %d, want 23100", summary.TotalTokensSession)
	}
	if len(summary.Requests) != 1 || summary.Requests[0].ContextUsedPct != nil {
		t.Fatalf("expected 1 request with nil ContextUsedPct when LastUsageUnavailable=true, got %+v", summary.Requests)
	}
}

func TestHandleSystemTelemetryCommandNegotiatesPinnedRetrievalSource(t *testing.T) {
	t.Parallel()
	pinned := uint64(750_000_000)
	provider := &fakeSystemTelemetry{
		snapshot: wire.SystemTelemetrySnapshot{
			ObservedAt: "2026-12-22T12:00:00Z",
			Hardware: wire.SystemTelemetryHardware{
				Architecture: "uma",
				Platform:     "darwin",
				Arch:         "arm64",
				Hostname:     "mac-studio",
				ChipName:     "Apple M4",
				OsLabel:      "macOS 26",
				Memory: wire.SystemTelemetryMemory{
					TotalBytes:            24 << 30,
					SystemRamTotalBytes:   24 << 30,
					PinnedRetrievalBytes:  &pinned,
					PinnedRetrievalSource: "measured",
				},
				Bandwidth: wire.SystemTelemetryBandwidth{Source: "unavailable"},
				Cpu:       wire.SystemTelemetryCpu{TotalCores: 12, Clusters: []wire.SystemTelemetryCpuCluster{}},
			},
			Inference: wire.SystemTelemetryInference{
				LoadedModels: []wire.SystemTelemetryLoadedModel{},
				Slots:        []wire.SystemTelemetrySlot{},
				Requests:     []wire.SystemTelemetryRequest{},
				Bottleneck:   wire.SystemTelemetryBottleneck{Kind: "idle", Severity: "info", ReasonCode: "no_active_inference"},
			},
		},
	}

	makeCmd := func(id string) protocol.Command {
		expires := time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano)
		payload, err := json.Marshal(wire.CapabilitySystemTelemetry{
			ProtocolVersion: protocol.Version,
			CommandID:       id,
			RunnerID:        "comp-1",
			TenantID:        "tenant-1",
			OwnerActorID:    "actor-1",
			ConnectionEpoch: 1,
			ExpiresAt:       expires,
			Type:            wire.TypeExecute,
			Kind:            wire.KindSystemTelemetry,
			Action:          "snapshot",
		})
		if err != nil {
			t.Fatal(err)
		}
		return protocol.Command{
			Type:            protocol.CommandCapabilitySystemTelemetry,
			ProtocolVersion: protocol.Version,
			CommandID:       id,
			RunnerID:        "comp-1",
			ConnectionEpoch: 1,
			Payload:         payload,
		}
	}

	extractRawMemory := func(t *testing.T, ev protocol.Event) map[string]any {
		t.Helper()
		var raw map[string]any
		if err := json.Unmarshal(ev.Payload, &raw); err != nil {
			t.Fatalf("unmarshal payload: %v", err)
		}
		telemetryMap := raw["telemetry"].(map[string]any)
		hardwareMap := telemetryMap["hardware"].(map[string]any)
		return hardwareMap["memory"].(map[string]any)
	}

	d := &Daemon{
		computerID:      "comp-1",
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "actor-1"}},
		systemTelemetry: provider,
	}

	// 1. Legacy Runner Gateway (feature not negotiated): pinned_retrieval_source
	// MUST be omitted from the wire JSON so older gateways never close WS 1002.
	legacyStream := &telemetryTestStream{}
	if err := d.handleSystemTelemetryCommand(context.Background(), legacyStream, makeCmd("cmd-legacy")); err != nil {
		t.Fatalf("legacy handleSystemTelemetryCommand: %v", err)
	}
	legacyMem := extractRawMemory(t, legacyStream.events[0])
	if _, exists := legacyMem["pinned_retrieval_source"]; exists {
		t.Fatalf("expected pinned_retrieval_source omitted for legacy peer, got %+v", legacyMem)
	}
	if legacyMem["pinned_retrieval_bytes"] != float64(pinned) {
		t.Fatalf("expected pinned_retrieval_bytes preserved for legacy peer, got %v", legacyMem["pinned_retrieval_bytes"])
	}

	// 2. Modern Runner Gateway (system_telemetry_pinned_source negotiated):
	// pinned_retrieval_source is preserved intact.
	d.systemTelemetryPinnedSource.Store(true)
	modernStream := &telemetryTestStream{}
	if err := d.handleSystemTelemetryCommand(context.Background(), modernStream, makeCmd("cmd-modern")); err != nil {
		t.Fatalf("modern handleSystemTelemetryCommand: %v", err)
	}
	modernMem := extractRawMemory(t, modernStream.events[0])
	if modernMem["pinned_retrieval_source"] != "measured" {
		t.Fatalf("expected pinned_retrieval_source=measured for modern peer, got %v", modernMem["pinned_retrieval_source"])
	}

	// 3. Clearing the connection resets negotiation so a subsequent legacy peer
	// never receives pinned_retrieval_source.
	d.diagnosticsStream = modernStream
	d.clearDiagnosticsStream(modernStream)
	if d.systemTelemetryPinnedSource.Load() {
		t.Fatalf("expected systemTelemetryPinnedSource reset on clearDiagnosticsStream")
	}
	afterResetStream := &telemetryTestStream{}
	if err := d.handleSystemTelemetryCommand(context.Background(), afterResetStream, makeCmd("cmd-after-reset")); err != nil {
		t.Fatalf("afterReset handleSystemTelemetryCommand: %v", err)
	}
	afterResetMem := extractRawMemory(t, afterResetStream.events[0])
	if _, exists := afterResetMem["pinned_retrieval_source"]; exists {
		t.Fatalf("expected pinned_retrieval_source stripped after disconnect reset, got %+v", afterResetMem)
	}
}

func TestObserveOperationTelemetryPropagatesStructuredEngineToPerfRollup(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 25, 18, 0, 0, 0, time.UTC)
	collector := telemetry.NewCollector(telemetry.Options{
		Now:            func() time.Time { return now },
		PerfRollupPath: t.TempDir() + "/perf-rollup.sqlite",
		SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{
						ID:      "localmodels-lib-spark-x2-6-4b",
						PiModel: "localmodels-lib-spark-x2-6-4b/Spark-X2",
						Engine:  "llama.cpp",
					},
				},
			}
		},
	})
	defer collector.Close()

	d := &Daemon{
		telemetryTracker: collector.Tracker(),
		activeOperations: map[string]*activeOperation{},
	}

	// 1. Antigravity occupancy-only model.responded (output=0) must record engine=antigravity and no prefill spike.
	d.observeOperationTelemetry(protocol.Command{
		OperationID: "op-agy-zero",
		RuntimeType: "antigravity",
	}, mustJSON(map[string]any{
		"type":                  "model.responded",
		"model":                 "gemini-4-neon",
		"engine":                "antigravity",
		"started_at_unix_ms":    now.Add(-5 * time.Second).UnixMilli(),
		"first_item_at_unix_ms": now.Add(-200 * time.Millisecond).UnixMilli(),
		"responded_at_unix_ms":  now.UnixMilli(),
		"usage":                 map[string]any{"input": 220_000, "cache_read": 0, "cache_write": 0, "output": 0},
	}))

	// 2. Codex model.responded.
	d.observeOperationTelemetry(protocol.Command{
		OperationID: "op-codex-1",
		RuntimeType: "codex",
	}, mustJSON(map[string]any{
		"type":                  "model.responded",
		"model":                 "codex/gpt-6.3-astra",
		"engine":                "codex",
		"started_at_unix_ms":    now.Add(-2 * time.Second).UnixMilli(),
		"first_item_at_unix_ms": now.Add(-1500 * time.Millisecond).UnixMilli(),
		"responded_at_unix_ms":  now.UnixMilli(),
		"usage":                 map[string]any{"input": 1_500, "cache_read": 500, "cache_write": 0, "output": 150},
	}))

	// 3. Claude Code model.responded (without explicit engine field; RuntimeType classifies as claude).
	d.observeOperationTelemetry(protocol.Command{
		OperationID: "op-claude-1",
		RuntimeType: "claude",
	}, mustJSON(map[string]any{
		"type":                  "model.responded",
		"model":                 "claude-sonnet-4-6",
		"started_at_unix_ms":    now.Add(-2 * time.Second).UnixMilli(),
		"first_item_at_unix_ms": now.Add(-1500 * time.Millisecond).UnixMilli(),
		"responded_at_unix_ms":  now.UnixMilli(),
		"usage":                 map[string]any{"input": 2_000, "cache_read": 1_000, "cache_write": 0, "output": 200},
	}))

	// 4. Pi + Magpie proxy model without explicit engine must classify as proxy (never local).
	d.observeOperationTelemetry(protocol.Command{
		OperationID: "op-pi-proxy",
		RuntimeType: "pi",
	}, mustJSON(map[string]any{
		"type":                  "model.responded",
		"model":                 "auto/deepseek-v4.1-flash[1m]",
		"started_at_unix_ms":    now.Add(-2 * time.Second).UnixMilli(),
		"first_item_at_unix_ms": now.Add(-1500 * time.Millisecond).UnixMilli(),
		"responded_at_unix_ms":  now.UnixMilli(),
		"usage":                 map[string]any{"input": 1_000, "cache_read": 200, "cache_write": 0, "output": 100},
	}))

	// 5. Pi + genuine local model with legacy localmodels-library/ prefix must match llama.cpp from snapshot.
	d.observeOperationTelemetry(protocol.Command{
		OperationID: "op-pi-local",
		RuntimeType: "pi",
	}, mustJSON(map[string]any{
		"type":                  "model.responded",
		"model":                 "localmodels-library/localmodels-lib-spark-x2-6-4b/Spark-X2",
		"started_at_unix_ms":    now.Add(-2 * time.Second).UnixMilli(),
		"first_item_at_unix_ms": now.Add(-1500 * time.Millisecond).UnixMilli(),
		"responded_at_unix_ms":  now.UnixMilli(),
		"usage":                 map[string]any{"input": 800, "cache_read": 300, "cache_write": 0, "output": 90},
	}))

	// 6. Custom BYOR ACP runtime propagates explicit engine.
	d.observeOperationTelemetry(protocol.Command{
		OperationID: "op-byor-1",
		RuntimeType: "opencode",
	}, mustJSON(map[string]any{
		"type":                  "model.responded",
		"model":                 "deepseek-r2",
		"engine":                "opencode",
		"started_at_unix_ms":    now.Add(-2 * time.Second).UnixMilli(),
		"first_item_at_unix_ms": now.Add(-1500 * time.Millisecond).UnixMilli(),
		"responded_at_unix_ms":  now.UnixMilli(),
		"usage":                 map[string]any{"input": 500, "cache_read": 0, "cache_write": 0, "output": 100},
	}))

	// 7. Terminal fallback telemetry for Antigravity must also stamp engine=antigravity.
	d.recordOperationTerminalTelemetry(
		protocol.Command{OperationID: "op-term-agy", RuntimeType: "antigravity"},
		provider.OperationSpec{Provider: "antigravity", Model: "gemini-helium"},
		provider.Result{
			Status: "completed",
			Usage: map[string]native.TokenCount{
				"gemini-helium": {Input: 1_000, Output: 100},
			},
			LastUsage: map[string]native.TokenCount{
				"gemini-helium": {Input: 1_000, Output: 100},
			},
		},
		0, 0, now.Add(-2*time.Second),
	)

	summary, err := collector.PerfRollupSummary(7)
	if err != nil {
		t.Fatalf("PerfRollupSummary: %v", err)
	}
	byModel := make(map[string]telemetry.ModelPerfRollup, len(summary.Models))
	for _, m := range summary.Models {
		if m.Engine == "local" {
			t.Fatalf("unexpected engine='local' in rollup: %+v", m)
		}
		byModel[m.ModelID] = m
	}

	want := map[string]string{
		"gemini-4-neon":                "antigravity",
		"gemini-helium":                "antigravity",
		"codex/gpt-6.3-astra":          "codex",
		"claude-sonnet-4-6":            "claude",
		"auto/deepseek-v4.1-flash[1m]": "proxy",
		"localmodels-library/localmodels-lib-spark-x2-6-4b/Spark-X2": "llama.cpp",
		"deepseek-r2": "opencode",
	}
	for modelID, wantEngine := range want {
		row, ok := byModel[modelID]
		if !ok {
			t.Fatalf("missing rollup row for %q", modelID)
		}
		if row.Engine != wantEngine {
			t.Fatalf("model %q engine = %q, want %q", modelID, row.Engine, wantEngine)
		}
	}
	if neon := byModel["gemini-4-neon"]; neon.PrefillTokSAvg != nil || neon.DecodeTokSAvg != nil {
		t.Fatalf("zero-completion gemini-4-neon must omit throughput rates, got %+v", neon)
	}
	if spark := byModel["localmodels-library/localmodels-lib-spark-x2-6-4b/Spark-X2"]; spark.DecodeTokSAvg == nil || *spark.DecodeTokSAvg != 60.0 || spark.PrefillTokSAvg == nil || *spark.PrefillTokSAvg != 1600.0 {
		t.Fatalf("local spark rates = (decode=%v, prefill=%v), want (60.0, 1600.0)", spark.DecodeTokSAvg, spark.PrefillTokSAvg)
	}

	// 8. Generic/malformed frame.Engine ("cloud", "weird!!/bad") must never shadow
	// structured RuntimeType or local-library classification.
	if got := d.resolveTelemetryRollupEngine("codex", "gpt-5.4", "cloud"); got != "codex" {
		t.Fatalf("resolveTelemetryRollupEngine(codex, gpt-5.4, cloud) = %q, want codex", got)
	}
	if got := d.resolveTelemetryRollupEngine("pi", "localmodels-lib/foo", "cloud"); got != "" {
		t.Fatalf("resolveTelemetryRollupEngine(pi, localmodels-lib/foo, cloud) = %q, want empty (defer to local catalog/prefix)", got)
	}
	if got := d.resolveTelemetryRollupEngine("antigravity", "gemini-4-neon", "weird!!/bad"); got != "antigravity" {
		t.Fatalf("resolveTelemetryRollupEngine(antigravity, gemini-4-neon, weird!!/bad) = %q, want antigravity", got)
	}

	// 9. Conflicting concrete local engine tokens on reserved cloud/BYOR namespaces must
	// resolve to the cloud/BYOR provider engine, never llama.cpp / omlx.
	d.observeOperationTelemetry(protocol.Command{
		OperationID: "op-codex-conflict",
		RuntimeType: "pi",
	}, mustJSON(map[string]any{
		"type":                  "model.responded",
		"model":                 "codex/gpt-6.3-astra",
		"engine":                "llama.cpp",
		"started_at_unix_ms":    now.Add(-2 * time.Second).UnixMilli(),
		"first_item_at_unix_ms": now.Add(-1500 * time.Millisecond).UnixMilli(),
		"responded_at_unix_ms":  now.UnixMilli(),
		"usage":                 map[string]any{"input": 1_000, "cache_read": 0, "cache_write": 0, "output": 100},
	}))
	d.observeOperationTelemetry(protocol.Command{
		OperationID: "op-openai-conflict",
		RuntimeType: "pi",
	}, mustJSON(map[string]any{
		"type":                  "model.responded",
		"model":                 "openai/gpt-4o",
		"engine":                "omlx",
		"started_at_unix_ms":    now.Add(-2 * time.Second).UnixMilli(),
		"first_item_at_unix_ms": now.Add(-1500 * time.Millisecond).UnixMilli(),
		"responded_at_unix_ms":  now.UnixMilli(),
		"usage":                 map[string]any{"input": 1_000, "cache_read": 0, "cache_write": 0, "output": 100},
	}))

	afterConflict, err := collector.PerfRollupSummary(7)
	if err != nil {
		t.Fatalf("PerfRollupSummary(afterConflict): %v", err)
	}
	conflictByModel := make(map[string]telemetry.ModelPerfRollup, len(afterConflict.Models))
	for _, m := range afterConflict.Models {
		if m.ModelID == "codex/gpt-6.3-astra" && m.Engine != "codex" {
			t.Fatalf("conflicted codex row leaked non-codex engine: %+v", m)
		}
		if m.ModelID == "openai/gpt-4o" && m.Engine != "openai" {
			t.Fatalf("conflicted openai row leaked non-openai engine: %+v", m)
		}
		conflictByModel[m.ModelID] = m
	}
	if openaiRow, ok := conflictByModel["openai/gpt-4o"]; !ok || openaiRow.Engine != "openai" || openaiRow.RequestCount != 1 {
		t.Fatalf("openai/gpt-4o row = %+v (ok=%v), want engine=openai req=1", openaiRow, ok)
	}
	if codexRow := conflictByModel["codex/gpt-6.3-astra"]; codexRow.Engine != "codex" || codexRow.RequestCount != 2 {
		t.Fatalf("codex/gpt-6.3-astra row = %+v, want engine=codex req=2", codexRow)
	}
}
