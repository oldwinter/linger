package daemon

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestDSHForwardCompatGatesHelloDiagnosticsRegistrationsAndUsage(t *testing.T) {
	t.Parallel()

	rawDiags, err := json.Marshal([]provider.RuntimeDiagnostic{
		{Type: "codex", Status: "not_installed"},
		{Type: "dsh", Status: "ready", Version: "0.3.0-rc.4"},
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Pre-welcome hello filtering must strip dsh from runtimes, diagnostics,
	// registrations, and agent_runners so older Gateways never reject hello.
	filteredRuntimes := filterGatewayRuntimes([]string{"codex", "dsh"}, false, false)
	if slices.Contains(filteredRuntimes, "dsh") || !slices.Equal(filteredRuntimes, []string{"codex"}) {
		t.Fatalf("filterGatewayRuntimes(allowDSH=false) = %v, want [codex]", filteredRuntimes)
	}
	if got := filterGatewayRuntimes([]string{"codex", "dsh"}, true, false); !slices.Equal(got, []string{"codex", "dsh"}) {
		t.Fatalf("filterGatewayRuntimes(allowDSH=true) = %v, want [codex dsh]", got)
	}

	legacy := diagnosticGates{dynamicEfforts: true, availableVersion: true, byokConcurrency: true, runtimeIdentity: true, runtimeHealth: true}
	current := legacy
	current.dshRuntime = true
	filteredDiags, changed := filterGatewayDiagnosticsJSON(rawDiags, legacy)
	if !changed {
		t.Fatal("expected filterGatewayDiagnosticsJSON(allowDSH=false) to report changed=true")
	}
	var decoded []provider.RuntimeDiagnostic
	if err := json.Unmarshal(filteredDiags, &decoded); err != nil {
		t.Fatal(err)
	}
	if len(decoded) != 1 || decoded[0].Type != "codex" {
		t.Fatalf("expected only codex diagnostic before dsh_runtime welcome, got %+v", decoded)
	}

	allowedDiags, changedAllowed := filterGatewayDiagnosticsJSON(rawDiags, current)
	if changedAllowed {
		t.Fatal("expected filterGatewayDiagnosticsJSON(allowDSH=true) to leave diagnostics unchanged")
	}
	if err := json.Unmarshal(allowedDiags, &decoded); err != nil {
		t.Fatal(err)
	}
	if len(decoded) != 2 || decoded[1].Type != "dsh" {
		t.Fatalf("expected dsh diagnostic preserved after dsh_runtime welcome, got %+v", decoded)
	}

	obs := []transport.RegistrationObservation{
		{TenantID: "t-1", ProviderType: "codex"},
		{TenantID: "t-1", ProviderType: "dsh"},
	}
	filteredObs := filterGatewayRegistrationObservations(obs, legacy)
	if len(filteredObs) != 1 || filteredObs[0].ProviderType != "codex" {
		t.Fatalf("expected dsh registration observation stripped when allowDSH=false, got %+v", filteredObs)
	}
	allowedObs := filterGatewayRegistrationObservations(obs, current)
	if len(allowedObs) != 2 {
		t.Fatalf("expected dsh registration observation kept when allowDSH=true, got %+v", allowedObs)
	}

	runners := []assignment.Record{
		{AgentID: "a-codex", Runtime: json.RawMessage(`{"type":"codex"}`)},
		{AgentID: "a-dsh", Runtime: json.RawMessage(`{"type":"dsh"}`)},
	}
	filteredRunners := filterGatewayAgentRunners(runners, false, false)
	if len(filteredRunners) != 1 || filteredRunners[0].AgentID != "a-codex" {
		t.Fatalf("expected dsh agent_runner stripped when allowDSH=false, got %+v", filteredRunners)
	}

	// 2. Usage provider downgrade must gate "dsh" on dsh_runtime (not legacy byor_usage_provider).
	ev := protocol.Event{
		Type:        protocol.EventOperationCompleted,
		RuntimeType: "dsh",
		Payload: json.RawMessage(`{
			"usage":[{"provider":"dsh","model":"deepseek-official/deepseek-chat","tokens":{"input":10,"output":5}}],
			"result":{"usage":[{"provider":"dsh","model":"deepseek-official/deepseek-chat","tokens":{"input":10,"output":5}}]}
		}`),
	}
	downgraded := downgradeUnsupportedUsageProviders(ev, usageProviderFeatures{byor: true, dsh: false})
	var top struct {
		Usage  []struct{ Provider string } `json:"usage"`
		Result struct {
			Usage []struct{ Provider string } `json:"usage"`
		} `json:"result"`
	}
	if err := json.Unmarshal(downgraded.Payload, &top); err != nil {
		t.Fatal(err)
	}
	if len(top.Usage) != 1 || top.Usage[0].Provider != "unknown" || len(top.Result.Usage) != 1 || top.Result.Usage[0].Provider != "unknown" {
		t.Fatalf("expected dsh usage downgraded to unknown when dsh=false (even if byor=true), got %s", downgraded.Payload)
	}

	kept := downgradeUnsupportedUsageProviders(ev, usageProviderFeatures{byor: true, dsh: true})
	if err := json.Unmarshal(kept.Payload, &top); err != nil {
		t.Fatal(err)
	}
	if len(top.Usage) != 1 || top.Usage[0].Provider != "dsh" {
		t.Fatalf("expected dsh usage preserved when dsh=true, got %s", kept.Payload)
	}
}

func TestDSHTerminalRunPayloadUsesCanonicalThreadId(t *testing.T) {
	t.Parallel()

	payload := terminalPayloadFor(
		provider.OperationSpec{Provider: "dsh", OperationKind: "run.start"},
		provider.Result{Status: "completed", Output: "done", SessionID: "dsh-sess-42"},
		false,
		canonicalUsageProviderFeatures,
	)
	var decoded struct {
		Session map[string]any `json:"session"`
	}
	if err := json.Unmarshal(payload, &decoded); err != nil {
		t.Fatalf("unmarshal terminalPayload: %v", err)
	}
	if decoded.Session["threadId"] != "dsh-sess-42" {
		t.Fatalf("expected canonical threadId=dsh-sess-42, got %+v", decoded.Session)
	}
	if _, hasLegacy := decoded.Session["thread_id"]; hasLegacy {
		t.Fatalf("unexpected legacy snake_case thread_id in %+v", decoded.Session)
	}
	_ = context.Background()
}

func TestDSHForwardCompatOnlyDSHActiveOpsReplayAndModelSource(t *testing.T) {
	t.Parallel()

	// 1. DSH-only diagnostics must filter down to nil (omitted, never "[]" and never leaking "dsh").
	onlyDSH, err := json.Marshal([]provider.RuntimeDiagnostic{
		{Type: "dsh", Status: "ready", Version: "0.3.0-rc.4"},
	})
	if err != nil {
		t.Fatal(err)
	}
	filteredOnlyDSH, changed := filterGatewayDiagnosticsJSON(onlyDSH, diagnosticGates{dynamicEfforts: true, availableVersion: true, byokConcurrency: true, runtimeIdentity: true, runtimeHealth: true})
	if !changed || len(filteredOnlyDSH) != 0 {
		t.Fatalf("expected DSH-only diagnostics stripped to nil when allowDSH=false, got changed=%v raw=%s", changed, string(filteredOnlyDSH))
	}

	// 2. ActiveOperations in runner.hello must strip runtime_type="dsh" before welcome.
	activeOps := json.RawMessage(`[
		{"operation_id":"op-codex","runtime_type":"codex","kind":"run.start"},
		{"operation_id":"op-dsh","runtime_type":"dsh","kind":"run.start"}
	]`)
	filteredOps := filterGatewayActiveOperations(activeOps, false, false)
	var decodedOps []map[string]any
	if err := json.Unmarshal(filteredOps, &decodedOps); err != nil {
		t.Fatal(err)
	}
	if len(decodedOps) != 1 || decodedOps[0]["operation_id"] != "op-codex" {
		t.Fatalf("expected only non-dsh active operations when allowDSH=false, got %s", string(filteredOps))
	}

	// 3. DSH-only live diagnostics update, reconnect replay, and live delivery
	// must NOT emit runtime_type="dsh" frames when dsh_runtime is not negotiated.
	stream := &browserEventStream{}
	ledger := NewMemoryLedger()
	dshIdentity := OperationIdentity{
		ProtocolVersion: protocol.Version,
		TenantID:        "tenant-1",
		RegistrationID:  "reg-1",
		RunnerID:        "comp-1",
		AgentID:         "agent-1",
		OperationID:     "op-dsh-1",
		RuntimeType:     "dsh",
		OperationKind:   "run.start",
	}
	if _, err := ledger.Begin(t.Context(), dshIdentity); err != nil {
		t.Fatal(err)
	}
	if _, err := ledger.Append(t.Context(), dshIdentity, protocol.Event{
		Type:        protocol.EventOperationAccepted,
		OperationID: "op-dsh-1",
		RuntimeType: "dsh",
		Payload:     json.RawMessage(`{"command_id":"cmd-1"}`),
	}); err != nil {
		t.Fatal(err)
	}
	d := &Daemon{
		computerID:        "comp-1",
		protocolVersion:   protocol.Version,
		ledger:            ledger,
		diagnosticsStream: stream,
		operationStream:   stream,
		owners:            []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		modelSource: &fakeModelSourceManager{
			status: &wire.ModelSourceStatus{Mode: "subscription", Runtime: "dsh"},
		},
	}

	// UpdateRuntimeInventory with DSH-only diagnostics must skip sending while dshRuntime=false.
	if err := d.UpdateRuntimeInventory(t.Context(), []string{"dsh"}, onlyDSH, nil); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 0 {
		t.Fatalf("expected 0 diagnostics frames for DSH-only computer without dsh_runtime, got %+v", stream.events)
	}

	// Replay & live delivery must skip runtime_type="dsh" while dshRuntime=false.
	if err := d.replayRetainedEvents(t.Context(), stream, []string{"op-dsh-1"}); err != nil {
		t.Fatal(err)
	}
	d.deliverRecordedOperationEvent(t.Context(), protocol.Event{
		Type:        protocol.EventOperationCompleted,
		OperationID: "op-dsh-1",
		RuntimeType: "dsh",
		Payload:     json.RawMessage(`{"status":"completed"}`),
	})
	if len(stream.events) != 0 {
		t.Fatalf("expected 0 dsh operation frames delivered without dsh_runtime, got %+v", stream.events)
	}

	// 4. model_source status & apply must refuse runtime="dsh" when dshRuntime=false.
	expires := time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano)
	statusCmd, _ := json.Marshal(wire.CapabilityModelSource{
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-ms-status",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: 1,
		ExpiresAt:       expires,
		Type:            wire.TypeExecute,
		Kind:            wire.KindModelSource,
		Action:          "status",
	})
	if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-ms-status", RunnerID: "comp-1", ConnectionEpoch: 1, Payload: statusCmd,
	}); err != nil {
		t.Fatal(err)
	}
	applyCmd, _ := json.Marshal(wire.CapabilityModelSource{
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-ms-apply",
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: 1,
		ExpiresAt:       expires,
		Type:            wire.TypeExecute,
		Kind:            wire.KindModelSource,
		Action:          "apply",
		Mode:            "subscription",
		Runtime:         "dsh",
	})
	if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-ms-apply", RunnerID: "comp-1", ConnectionEpoch: 1, Payload: applyCmd,
	}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 2 {
		t.Fatalf("expected 2 model_source failed events, got %+v", stream.events)
	}
	for i, ev := range stream.events {
		if ev.Type != protocol.EventCapabilityModelSourceFailed {
			t.Fatalf("event[%d].Type = %q, want failed", i, ev.Type)
		}
		var failed wire.CapabilityModelSourceFailed
		if err := json.Unmarshal(ev.Payload, &failed); err != nil {
			t.Fatalf("unmarshal failed event[%d]: %v", i, err)
		}
		if failed.Error.Code != "MODEL_SOURCE_UNSUPPORTED" {
			t.Fatalf("event[%d] error code = %q, want MODEL_SOURCE_UNSUPPORTED", i, failed.Error.Code)
		}
	}

	// 5. Once dsh_runtime is negotiated, replay and model_source status both succeed.
	d.dshRuntime.Store(true)
	stream.events = nil
	if err := d.replayRetainedEvents(t.Context(), stream, []string{"op-dsh-1"}); err != nil {
		t.Fatal(err)
	}
	if len(stream.events) != 1 || stream.events[0].RuntimeType != "dsh" {
		t.Fatalf("expected replayed dsh event once dsh_runtime=true, got %+v", stream.events)
	}
	if err := d.handleModelSourceCommand(t.Context(), stream, protocol.Command{
		Type: protocol.CommandCapabilityModelSource, CommandID: "cmd-ms-status", RunnerID: "comp-1", ConnectionEpoch: 1, Payload: statusCmd,
	}); err != nil {
		t.Fatal(err)
	}
	if stream.events[len(stream.events)-1].Type != protocol.EventCapabilityModelSourceSucceeded {
		t.Fatalf("expected model_source status succeeded once dsh_runtime=true, got %+v", stream.events[len(stream.events)-1])
	}
}

func TestDSHOnlyConnectionHelloEmitsSchemaValidLegacyDiagnosticWithoutDSH(t *testing.T) {
	t.Parallel()

	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	checkedAt := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	onlyDSH, err := json.Marshal([]provider.RuntimeDiagnostic{
		{
			Type:      "dsh",
			Status:    "ready",
			Protocol:  "acp",
			Version:   "0.3.0-rc.4",
			CheckedAt: checkedAt,
			Models:    []provider.RuntimeModel{{ID: "deepseek-official/deepseek-chat", Label: "DeepSeek Chat", IsDefault: true}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	assignments := assignment.NewMemoryStore()
	if _, err := assignments.Apply(t.Context(), assignment.Command{
		Type:               "agent_runner.ensure",
		CommandID:          "cmd-assign-dsh",
		RunnerID:           "comp-dsh-only",
		TenantID:           "tenant-1",
		AgentID:            "agent-dsh",
		RunnerRevision:     3,
		RegistrationID:     "reg-1",
		AssignmentRevision: 1,
		WorkspaceGrantID:   "grant-1",
		Runtime:            json.RawMessage(`{"type":"dsh","model":"deepseek-official/deepseek-chat"}`),
	}, 100); err != nil {
		t.Fatal(err)
	}
	ledger := NewMemoryLedger()
	dshIdentity := OperationIdentity{
		ProtocolVersion: protocol.Version,
		TenantID:        "tenant-1",
		RegistrationID:  "reg-1",
		RunnerID:        "comp-dsh-only",
		AgentID:         "agent-dsh",
		OperationID:     "op-dsh-only",
		RuntimeType:     "dsh",
		OperationKind:   "run.start",
	}
	if _, err := ledger.Begin(t.Context(), dshIdentity); err != nil {
		t.Fatal(err)
	}
	d := &Daemon{
		computerID:         "comp-dsh-only",
		protocolVersion:    protocol.Version,
		registrations:      registration.NewMemoryStore(),
		assignments:        assignments,
		ledger:             ledger,
		runtimes:           []string{"dsh"},
		runtimeDiagnostics: onlyDSH,
	}

	hello, _, err := d.connectionHello(t.Context(), device)
	if err != nil {
		t.Fatalf("connectionHello: %v", err)
	}
	if len(hello.Runtimes) != 0 {
		t.Fatalf("expected empty hello.Runtimes for DSH-only computer, got %v", hello.Runtimes)
	}
	var diags []provider.RuntimeDiagnostic
	if err := json.Unmarshal(hello.RuntimeDiagnostics, &diags); err != nil {
		t.Fatalf("unmarshal hello.RuntimeDiagnostics: %v", err)
	}
	// Must NEVER encode empty [] (violates envelope.schema.json minItems: 1) and must never leak "dsh".
	if len(diags) != 1 || diags[0].Type != "codex" || diags[0].Status != "not_installed" || diags[0].Protocol != "app-server" {
		t.Fatalf("unexpected DSH-only legacy hello diagnostics: %+v", diags)
	}
	if strings.Contains(string(hello.RuntimeDiagnostics), `"dsh"`) ||
		strings.Contains(string(hello.AgentRunners), `"dsh"`) ||
		strings.Contains(string(hello.ActiveOperations), `"dsh"`) {
		t.Fatalf("runner.hello leaked dsh enum before welcome negotiation: diag=%s runners=%s ops=%s",
			hello.RuntimeDiagnostics, hello.AgentRunners, hello.ActiveOperations)
	}
}

func TestDSHMixedReconnectReplaysOfflineCompletionBeforePostWelcomeSyncBarrier(t *testing.T) {
	t.Parallel()

	checkedAt := time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC)
	mixedDiags, err := json.Marshal([]provider.RuntimeDiagnostic{
		{
			Type:      "codex",
			Status:    "ready",
			Protocol:  "app-server",
			CheckedAt: checkedAt,
			Models:    []provider.RuntimeModel{{ID: "gpt-5.4", Label: "GPT-5.4", IsDefault: true}},
		},
		{
			Type:      "dsh",
			Status:    "ready",
			Protocol:  "acp",
			Version:   "0.3.0-rc.4",
			CheckedAt: checkedAt,
			Models:    []provider.RuntimeModel{{ID: "deepseek-official/deepseek-chat", Label: "DeepSeek Chat", IsDefault: true}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	assignments := assignment.NewMemoryStore()
	if _, err := assignments.Apply(t.Context(), assignment.Command{
		Type:               "agent_runner.ensure",
		CommandID:          "cmd-assign-mixed",
		RunnerID:           "comp-mixed",
		TenantID:           "tenant-1",
		AgentID:            "agent-dsh",
		RunnerRevision:     5,
		RegistrationID:     "reg-dsh",
		AssignmentRevision: 1,
		WorkspaceGrantID:   "grant-1",
		Runtime:            json.RawMessage(`{"type":"dsh","model":"deepseek-official/deepseek-chat"}`),
	}, 100); err != nil {
		t.Fatal(err)
	}
	ledger := NewMemoryLedger()
	liveIdentity := OperationIdentity{
		ProtocolVersion: protocol.Version,
		TenantID:        "tenant-1",
		RegistrationID:  "reg-dsh",
		RunnerID:        "comp-mixed",
		AgentID:         "agent-dsh",
		OperationID:     "op-dsh-live",
		RuntimeType:     "dsh",
		OperationKind:   "run.start",
	}
	if _, err := ledger.Begin(t.Context(), liveIdentity); err != nil {
		t.Fatal(err)
	}
	if _, err := ledger.Append(t.Context(), liveIdentity, protocol.Event{
		Type:        protocol.EventOperationAccepted,
		OperationID: "op-dsh-live",
		RuntimeType: "dsh",
		Payload:     json.RawMessage(`{"command_id":"cmd-1"}`),
	}); err != nil {
		t.Fatal(err)
	}

	// Second DSH operation finished WHILE DISCONNECTED (no longer in ledger.Active()).
	offlineDoneIdentity := OperationIdentity{
		ProtocolVersion: protocol.Version,
		TenantID:        "tenant-1",
		RegistrationID:  "reg-dsh",
		RunnerID:        "comp-mixed",
		AgentID:         "agent-dsh",
		OperationID:     "op-dsh-offline-done",
		RuntimeType:     "dsh",
		OperationKind:   "run.start",
	}
	if _, err := ledger.Begin(t.Context(), offlineDoneIdentity); err != nil {
		t.Fatal(err)
	}
	if _, err := ledger.Complete(t.Context(), offlineDoneIdentity, protocol.Event{
		Type:        protocol.EventOperationCompleted,
		OperationID: "op-dsh-offline-done",
		RuntimeType: "dsh",
		Payload:     json.RawMessage(`{"status":"completed"}`),
	}); err != nil {
		t.Fatal(err)
	}

	// Third DSH operation completed on an earlier connection whose ACK was lost
	// on the wire (NOT in this reconnect's reconcile_operation_ids): MUST NOT
	// be replayed or falsely reported active in post-welcome ActiveOperations.
	lostAckOldIdentity := OperationIdentity{
		ProtocolVersion: protocol.Version,
		TenantID:        "tenant-1",
		RegistrationID:  "reg-dsh",
		RunnerID:        "comp-mixed",
		AgentID:         "agent-dsh",
		OperationID:     "op-dsh-lost-ack-old",
		RuntimeType:     "dsh",
		OperationKind:   "run.start",
	}
	if _, err := ledger.Begin(t.Context(), lostAckOldIdentity); err != nil {
		t.Fatal(err)
	}
	if _, err := ledger.Complete(t.Context(), lostAckOldIdentity, protocol.Event{
		Type:        protocol.EventOperationCompleted,
		OperationID: "op-dsh-lost-ack-old",
		RuntimeType: "dsh",
		Payload:     json.RawMessage(`{"status":"completed"}`),
	}); err != nil {
		t.Fatal(err)
	}

	stream := &browserEventStream{}
	d := &Daemon{
		computerID:          "comp-mixed",
		protocolVersion:     protocol.Version,
		registrations:       registration.NewMemoryStore(),
		assignments:         assignments,
		ledger:              ledger,
		runtimes:            []string{"codex", "dsh"},
		runtimeDiagnostics:  mixedDiags,
		diagnosticsRevision: 1,
	}
	d.dshRuntime.Store(true)

	if err := d.activateStreamAndReplay(t.Context(), stream, []string{"op-dsh-offline-done", "op-dsh-live"}, false, 1); err != nil {
		t.Fatalf("activateStreamAndReplay: %v", err)
	}
	if len(stream.events) != 3 {
		t.Fatalf("expected 2 replayed events followed by 1 post-welcome diagnostics barrier, got %d: %+v", len(stream.events), stream.events)
	}
	if stream.events[0].Type != protocol.EventOperationCompleted || stream.events[0].OperationID != "op-dsh-offline-done" {
		t.Fatalf("expected offline-completed DSH terminal replayed FIRST before sync barrier, got %+v", stream.events[0])
	}
	if stream.events[1].Type != protocol.EventOperationAccepted || stream.events[1].OperationID != "op-dsh-live" {
		t.Fatalf("expected retained live DSH event replayed before sync barrier, got %+v", stream.events[1])
	}
	syncEv := stream.events[2]
	if syncEv.Type != protocol.EventRuntimeDiagnostics {
		t.Fatalf("final post-welcome barrier event = %q, want %q", syncEv.Type, protocol.EventRuntimeDiagnostics)
	}
	if !strings.Contains(string(syncEv.Payload), `"dsh"`) {
		t.Fatalf("post-welcome diagnostics missing dsh catalog: %s", syncEv.Payload)
	}
	if !strings.Contains(string(syncEv.ActiveOperations), `"op-dsh-live"`) {
		t.Fatalf("post-welcome diagnostics missing still-running op-dsh-live: %s", syncEv.ActiveOperations)
	}
	if strings.Contains(string(syncEv.ActiveOperations), `"op-dsh-offline-done"`) {
		t.Fatalf("already-replayed offline terminal op-dsh-offline-done must not be re-listed in ActiveOperations: %s", syncEv.ActiveOperations)
	}
	if strings.Contains(string(syncEv.ActiveOperations), `"op-dsh-lost-ack-old"`) {
		t.Fatalf("unreconciled lost-ACK terminal op-dsh-lost-ack-old must not be falsely reported active: %s", syncEv.ActiveOperations)
	}
	if !strings.Contains(string(syncEv.AgentRunners), `"agent-dsh"`) {
		t.Fatalf("post-welcome diagnostics missing agent_runners agent-dsh: %s", syncEv.AgentRunners)
	}

	// ActiveOrPendingReplay includes a reconciled terminal op whose terminal
	// sequence exceeds maxReplayedSeq (concurrent completion after replay read),
	// while excluding unreconciled lost-ACK terminals not in reconciledIDs.
	reconciledIDs := map[string]struct{}{
		"op-dsh-offline-done": {},
		"op-dsh-live":         {},
	}
	pendingJSON, err := ledger.ActiveOrPendingReplay(t.Context(), reconciledIDs, map[string]uint64{})
	if err != nil {
		t.Fatalf("ActiveOrPendingReplay: %v", err)
	}
	if !strings.Contains(string(pendingJSON), `"op-dsh-offline-done"`) {
		t.Fatalf("expected reconciled un-replayed terminal op included by ActiveOrPendingReplay, got %s", pendingJSON)
	}
	if strings.Contains(string(pendingJSON), `"op-dsh-lost-ack-old"`) {
		t.Fatalf("expected unreconciled lost-ACK terminal excluded by ActiveOrPendingReplay, got %s", pendingJSON)
	}
}
