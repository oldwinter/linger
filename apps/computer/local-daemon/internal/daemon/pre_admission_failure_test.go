package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

type preAdmissionFailingResolver struct {
	err error
}

func (r preAdmissionFailingResolver) Resolve(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error) {
	return provider.OperationSpec{}, r.err
}

func TestPreAdmissionRuntimeExecutableReasons(t *testing.T) {
	t.Parallel()
	for err, want := range map[error]string{
		provider.ErrRuntimeExecutableChanged:                     "runtime_executable_changed",
		provider.ErrRuntimeExecutableUnavailable:                 "runtime_executable_unavailable",
		errors.New(provider.ErrRuntimeExecutableChanged.Error()): "resolve_failed",
	} {
		if got := preAdmissionFailureReason(fmt.Errorf("private path: %w", err), "resolve_failed"); got != want {
			t.Fatalf("reason = %q, want %q", got, want)
		}
	}
}

func TestFinishFailurePopulatesStructuredFailureOnlyWhenOptedInAndApplicable(t *testing.T) {
	t.Parallel()
	for _, optIn := range []bool{false, true} {
		name := "without_runtime_failure_detail"
		if optIn {
			name = "with_runtime_failure_detail"
		}
		t.Run(name, func(t *testing.T) {
			stream := &fakeStream{}
			d, err := newTestDaemon(t, Options{
				ComputerID:    "computer-1",
				ControlPlane:  fakeControlPlane{stream: stream},
				IdentityStore: fakeStore{},
				OperationResolver: preAdmissionFailingResolver{
					err: errors.New(`prepare run CLI at D:\Private\Client\secret.txt and \\fileserver\confidential\a.db and /srv/tenant-secret/token with Authorization: Bearer sk-secret1234567890abcdefghij`),
				},
				RuntimeDiagnostics: json.RawMessage(`[{"type":"pi","status":"ready","protocol":"rpc","version":"0.42.1","checked_at":"2026-12-14T00:00:00Z","models":[]}]`),
			})
			if err != nil {
				t.Fatal(err)
			}
			d.runtimeFailureDetail.Store(optIn)

			cmd := daemonOperationStart("pre-admit-exec-"+name, "agent-1")
			cmd.RuntimeType = "pi"
			if err := d.handleOperationStart(t.Context(), stream, cmd); err != nil {
				t.Fatalf("handleOperationStart() error = %v", err)
			}

			events := stream.snapshotEvents()
			if len(events) != 1 || events[0].Type != protocol.EventOperationFailed {
				t.Fatalf("expected single operation.failed before acceptance, got %+v", events)
			}
			var payload struct {
				Code      string                            `json:"code"`
				Message   string                            `json:"message"`
				Retryable bool                              `json:"retryable"`
				Failure   *provider.RuntimeExecutionFailure `json:"failure"`
			}
			if err := json.Unmarshal(events[0].Payload, &payload); err != nil {
				t.Fatalf("unmarshal payload: %v (%s)", err, events[0].Payload)
			}
			if payload.Code != operationCodeExecutionFailed || payload.Retryable {
				t.Fatalf("unexpected error header: %+v", payload)
			}
			if payload.Failure == nil {
				t.Fatal("expected structured failure on non-retryable pre-admission failure")
			}
			if payload.Failure.Code != "execution_failed" || payload.Failure.RuntimeType != "pi" || payload.Failure.RuntimeVersion != "0.42.1" {
				t.Fatalf("unexpected structured failure: %+v", payload.Failure)
			}
			if !optIn {
				var raw struct {
					Failure map[string]any `json:"failure"`
				}
				if err := json.Unmarshal(events[0].Payload, &raw); err != nil {
					t.Fatal(err)
				}
				if _, hasDetail := raw.Failure["detail"]; hasDetail {
					t.Fatalf("expected failure.detail omitted without runtime_failure_detail, got %+v", raw.Failure)
				}
				return
			}
			wantDetail := "stage=operation_resolve; code=RUNTIME_EXECUTION_FAILED; reason=resolve_failed"
			if payload.Failure.Detail != wantDetail {
				t.Fatalf("detail = %q, want %q", payload.Failure.Detail, wantDetail)
			}
			for _, forbidden := range []string{
				`D:\Private\Client\secret.txt`,
				"Private",
				`\\fileserver\confidential\a.db`,
				"fileserver",
				"/srv/tenant-secret/token",
				"tenant-secret",
				"sk-secret1234567890",
				"prepare run CLI",
			} {
				if strings.Contains(payload.Failure.Detail, forbidden) {
					t.Fatalf("detail leaked raw path/message %q: %q", forbidden, payload.Failure.Detail)
				}
			}
		})
	}
}

func TestFinishFailureKeepsDedicatedAdmissionCodesWithoutStructuredExecutionFailure(t *testing.T) {
	t.Parallel()
	for _, code := range []string{operationCodeRunnerStopped, operationCodeRuntimeNotEnabled, cleanupUnconfirmedCode} {
		t.Run(code, func(t *testing.T) {
			stream := &fakeStream{}
			d, err := newTestDaemon(t, Options{
				ComputerID:        "computer-1",
				ControlPlane:      fakeControlPlane{stream: stream},
				IdentityStore:     fakeStore{},
				OperationResolver: fakeOperationResolver{},
			})
			if err != nil {
				t.Fatal(err)
			}
			d.runtimeFailureDetail.Store(true)
			cmd := daemonOperationStart("dedicated-"+code, "agent-1")
			cmd.RuntimeType = "pi"
			if _, err := d.ledger.Begin(t.Context(), operationIdentity(cmd)); err != nil {
				t.Fatal(err)
			}
			if err := d.finishFailure(t.Context(), stream, cmd, code, "refused before execution"); err != nil {
				t.Fatal(err)
			}
			events := stream.snapshotEvents()
			if len(events) != 1 || events[0].Type != protocol.EventOperationFailed {
				t.Fatalf("unexpected events: %+v", events)
			}
			var payload struct {
				Code    string                            `json:"code"`
				Failure *provider.RuntimeExecutionFailure `json:"failure"`
			}
			if err := json.Unmarshal(events[0].Payload, &payload); err != nil {
				t.Fatal(err)
			}
			if payload.Code != code {
				t.Fatalf("code = %q, want %q", payload.Code, code)
			}
			if payload.Failure != nil {
				t.Fatalf("expected failure omitted for %s so Agent Service preserves dedicated classification, got %+v", code, payload.Failure)
			}
		})
	}
}

func TestFinishContextViewFailureStructuredFailureAndRetryableGuard(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name           string
		optIn          bool
		cause          error
		wantCode       string
		wantRetryable  bool
		wantHasFailure bool
		wantDetail     string
	}{
		{
			name:           "non-retryable recovery required attaches structured failure",
			optIn:          true,
			cause:          lingercontext.ErrProjectionRecoveryRequired,
			wantCode:       "CONTEXT_RECOVERY_REQUIRED",
			wantRetryable:  false,
			wantHasFailure: true,
			wantDetail:     "stage=context_view; code=CONTEXT_RECOVERY_REQUIRED; reason=projection_recovery_required",
		},
		{
			name:           "non-retryable context conflict never leaks private paths into public detail",
			optIn:          true,
			cause:          fmt.Errorf(`%w: failed at D:\Private\Client\secret.txt \\fileserver\confidential\a.db /srv/tenant-secret/token`, lingercontext.ErrContextConflict),
			wantCode:       "CONTEXT_VIEW_FAILED",
			wantRetryable:  false,
			wantHasFailure: true,
			wantDetail:     "stage=context_view; code=CONTEXT_VIEW_FAILED; reason=context_conflict",
		},
		{
			name:           "retryable download unavailable omits failure so Agent Service retries",
			optIn:          true,
			cause:          lingercontext.ErrInputDownloadUnavailable,
			wantCode:       "CONTEXT_VIEW_FAILED",
			wantRetryable:  true,
			wantHasFailure: false,
		},
		{
			name:           "non-retryable recovery strips failure.detail without feature opt-in",
			optIn:          false,
			cause:          lingercontext.ErrProjectionRecoveryRequired,
			wantCode:       "CONTEXT_RECOVERY_REQUIRED",
			wantRetryable:  false,
			wantHasFailure: true,
			wantDetail:     "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			stream := &fakeStream{}
			d, err := newTestDaemon(t, Options{
				ComputerID:        "computer-1",
				ControlPlane:      fakeControlPlane{stream: stream},
				IdentityStore:     fakeStore{},
				OperationResolver: fakeOperationResolver{},
			})
			if err != nil {
				t.Fatal(err)
			}
			d.runtimeFailureDetail.Store(tc.optIn)

			cmd := daemonOperationStart("view-fail-"+strings.ReplaceAll(tc.name, " ", "-"), "agent-1")
			cmd.RuntimeType = "pi"
			if _, err := d.ledger.Begin(t.Context(), operationIdentity(cmd)); err != nil {
				t.Fatal(err)
			}
			if err := d.finishContextViewFailure(t.Context(), stream, cmd, tc.cause); err != nil {
				t.Fatalf("finishContextViewFailure() error = %v", err)
			}

			events := stream.snapshotEvents()
			if len(events) != 1 || events[0].Type != protocol.EventOperationFailed {
				t.Fatalf("unexpected events: %+v", events)
			}
			var payload struct {
				Code      string                            `json:"code"`
				Retryable bool                              `json:"retryable"`
				Failure   *provider.RuntimeExecutionFailure `json:"failure"`
			}
			if err := json.Unmarshal(events[0].Payload, &payload); err != nil {
				t.Fatalf("unmarshal payload: %v", err)
			}
			if payload.Code != tc.wantCode || payload.Retryable != tc.wantRetryable {
				t.Fatalf("got (code=%q, retryable=%v), want (%q, %v)", payload.Code, payload.Retryable, tc.wantCode, tc.wantRetryable)
			}
			if !tc.wantHasFailure {
				if payload.Failure != nil {
					t.Fatalf("expected nil failure, got %+v", payload.Failure)
				}
				return
			}
			if payload.Failure == nil {
				t.Fatal("expected structured failure")
			}
			if payload.Failure.Code != "execution_failed" || payload.Failure.RuntimeType != "pi" {
				t.Fatalf("unexpected failure header: %+v", payload.Failure)
			}
			if payload.Failure.Detail != tc.wantDetail {
				t.Fatalf("detail = %q, want %q", payload.Failure.Detail, tc.wantDetail)
			}
			for _, forbidden := range []string{"Private", "fileserver", "tenant-secret"} {
				if strings.Contains(payload.Failure.Detail, forbidden) {
					t.Fatalf("detail leaked private path %q: %q", forbidden, payload.Failure.Detail)
				}
			}
		})
	}
}

func TestReplayRetainedEventsDowngradesFailureDetailForOlderServiceAndRetainsForNewer(t *testing.T) {
	t.Parallel()
	streamA := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID:    "computer-1",
		ControlPlane:  fakeControlPlane{stream: streamA},
		IdentityStore: fakeStore{},
		OperationResolver: preAdmissionFailingResolver{
			err: fmt.Errorf("context resolve failed: %w", os.ErrPermission),
		},
		RuntimeDiagnostics: json.RawMessage(`[{"type":"pi","status":"ready","protocol":"rpc","version":"0.42.1","checked_at":"2026-12-14T00:00:00Z","models":[]}]`),
	})
	if err != nil {
		t.Fatal(err)
	}

	// Connection A supports runtime_failure_detail and quota_limit_metadata.
	d.runtimeFailureDetail.Store(true)
	d.quotaLimitMetadata.Store(true)

	// Record a pre-admission failure without ACK.
	preAdmitCmd := daemonOperationStart("op-replay-preadmit", "agent-1")
	preAdmitCmd.RuntimeType = "pi"
	if err := d.handleOperationStart(t.Context(), streamA, preAdmitCmd); err != nil {
		t.Fatalf("handleOperationStart() error = %v", err)
	}

	// Also record an accepted-operation terminal failure with detail and quota metadata without ACK.
	execCmd := daemonOperationStart("op-replay-exec", "agent-1")
	execCmd.RuntimeType = "pi"
	if _, err := d.ledger.Begin(t.Context(), operationIdentity(execCmd)); err != nil {
		t.Fatal(err)
	}
	_, cancel := context.WithCancelCause(t.Context())
	defer cancel(nil)
	d.activeOperations[execCmd.OperationID] = &activeOperation{identity: operationIdentity(execCmd), cancel: cancel}
	d.operationStream = streamA
	d.finishOperation(t.Context(), execCmd, provider.OperationSpec{
		OperationKind: "run.start",
		Provider:      "pi",
		CodexVersion:  "0.42.1",
	}, provider.Result{
		Status:       "failed",
		FailureCode:  "rate_limited",
		PublicDetail: "Quota exceeded (HTTP 429)",
		QuotaLimit: &provider.QuotaLimitEvent{
			ResetsAt:  time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC),
			ProfileID: "profile-1",
		},
	})

	decodeRawFailure := func(events []protocol.Event, opID string) map[string]any {
		t.Helper()
		for _, event := range events {
			if event.OperationID != opID || event.Type != protocol.EventOperationFailed {
				continue
			}
			var payload struct {
				Failure map[string]any `json:"failure"`
			}
			if err := json.Unmarshal(event.Payload, &payload); err != nil {
				t.Fatalf("unmarshal payload for %s: %v", opID, err)
			}
			if payload.Failure == nil {
				t.Fatalf("missing failure object for %s: %s", opID, event.Payload)
			}
			return payload.Failure
		}
		t.Fatalf("missing operation.failed event for %s in %+v", opID, events)
		return nil
	}

	// Connection A originally saw detail on both operations.
	connAEvents := streamA.snapshotEvents()
	if got := decodeRawFailure(connAEvents, preAdmitCmd.OperationID)["detail"]; got != "stage=operation_resolve; code=RUNTIME_EXECUTION_FAILED; reason=permission_denied" {
		t.Fatalf("connection A pre-admission detail = %v", got)
	}
	if got := decodeRawFailure(connAEvents, execCmd.OperationID)["detail"]; got != "Quota exceeded (HTTP 429)" {
		t.Fatalf("connection A exec detail = %v", got)
	}

	// Disconnect without ACK and reconnect to older Connection B without runtime_failure_detail / quota_limit_metadata.
	streamB := &fakeStream{}
	d.runtimeFailureDetail.Store(false)
	d.quotaLimitMetadata.Store(false)
	if err := d.replayRetainedEvents(t.Context(), streamB, []string{preAdmitCmd.OperationID, execCmd.OperationID}); err != nil {
		t.Fatalf("replayRetainedEvents(B) error = %v", err)
	}
	connBEvents := streamB.snapshotEvents()
	for _, opID := range []string{preAdmitCmd.OperationID, execCmd.OperationID} {
		failure := decodeRawFailure(connBEvents, opID)
		if _, hasDetail := failure["detail"]; hasDetail {
			t.Fatalf("connection B replay for %s must strip failure.detail, got %+v", opID, failure)
		}
		if _, hasReset := failure["quota_resets_at"]; hasReset {
			t.Fatalf("connection B replay for %s must strip quota_resets_at, got %+v", opID, failure)
		}
		if _, hasProfile := failure["profile_id"]; hasProfile {
			t.Fatalf("connection B replay for %s must strip profile_id, got %+v", opID, failure)
		}
		if failure["runtime_type"] != "pi" {
			t.Fatalf("connection B replay for %s lost runtime_type: %+v", opID, failure)
		}
	}

	// Reconnect to newer Connection C supporting runtime_failure_detail and quota_limit_metadata: canonical detail is preserved.
	streamC := &fakeStream{}
	d.runtimeFailureDetail.Store(true)
	d.quotaLimitMetadata.Store(true)
	if err := d.replayRetainedEvents(t.Context(), streamC, []string{preAdmitCmd.OperationID, execCmd.OperationID}); err != nil {
		t.Fatalf("replayRetainedEvents(C) error = %v", err)
	}
	connCEvents := streamC.snapshotEvents()
	if got := decodeRawFailure(connCEvents, preAdmitCmd.OperationID)["detail"]; got != "stage=operation_resolve; code=RUNTIME_EXECUTION_FAILED; reason=permission_denied" {
		t.Fatalf("connection C pre-admission detail = %v", got)
	}
	execFailureC := decodeRawFailure(connCEvents, execCmd.OperationID)
	if execFailureC["detail"] != "Quota exceeded (HTTP 429)" || execFailureC["profile_id"] != "profile-1" {
		t.Fatalf("connection C exec failure lost detail/quota metadata: %+v", execFailureC)
	}
}

func TestLedgerRetainsCanonicalFailureWhenRecordedDisconnectedOrOnOlderConnection(t *testing.T) {
	t.Parallel()
	oldStream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID:    "computer-1",
		ControlPlane:  fakeControlPlane{stream: oldStream},
		IdentityStore: fakeStore{},
		OperationResolver: preAdmissionFailingResolver{
			err: fmt.Errorf("resolve failed: %w", os.ErrPermission),
		},
		RuntimeDiagnostics: json.RawMessage(`[{"type":"pi","status":"ready","protocol":"rpc","version":"0.42.1","checked_at":"2026-12-14T00:00:00Z","models":[]}]`),
	})
	if err != nil {
		t.Fatal(err)
	}

	decodeRawFailure := func(events []protocol.Event, opID string) map[string]any {
		t.Helper()
		for _, event := range events {
			if event.OperationID != opID || event.Type != protocol.EventOperationFailed {
				continue
			}
			var payload struct {
				Failure map[string]any `json:"failure"`
			}
			if err := json.Unmarshal(event.Payload, &payload); err != nil {
				t.Fatalf("unmarshal payload for %s: %v", opID, err)
			}
			if payload.Failure == nil {
				t.Fatalf("missing failure object for %s: %s", opID, event.Payload)
			}
			return payload.Failure
		}
		t.Fatalf("missing operation.failed event for %s in %+v", opID, events)
		return nil
	}

	// Simulate an older connection (or disconnected state) where both feature flags are false.
	d.runtimeFailureDetail.Store(false)
	d.quotaLimitMetadata.Store(false)

	// 1. Pre-admission failure recorded while connected to an older service.
	preAdmitCmd := daemonOperationStart("op-old-preadmit", "agent-1")
	preAdmitCmd.RuntimeType = "pi"
	if err := d.handleOperationStart(t.Context(), oldStream, preAdmitCmd); err != nil {
		t.Fatalf("handleOperationStart() error = %v", err)
	}
	oldPreAdmitFailure := decodeRawFailure(oldStream.snapshotEvents(), preAdmitCmd.OperationID)
	if _, hasDetail := oldPreAdmitFailure["detail"]; hasDetail {
		t.Fatalf("older live delivery must strip pre-admission failure.detail, got %+v", oldPreAdmitFailure)
	}

	// 2. Accepted operation finishes while disconnected (operationStream == nil and flags == false).
	disconnectedExecCmd := daemonOperationStart("op-disconnected-exec", "agent-1")
	disconnectedExecCmd.RuntimeType = "pi"
	if _, err := d.ledger.Begin(t.Context(), operationIdentity(disconnectedExecCmd)); err != nil {
		t.Fatal(err)
	}
	_, cancelDisconnected := context.WithCancelCause(t.Context())
	defer cancelDisconnected(nil)
	d.activeOperations[disconnectedExecCmd.OperationID] = &activeOperation{
		identity: operationIdentity(disconnectedExecCmd),
		cancel:   cancelDisconnected,
	}
	d.operationStream = nil
	resetAt := time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC)
	d.finishOperation(t.Context(), disconnectedExecCmd, provider.OperationSpec{
		OperationKind: "run.start",
		Provider:      "pi",
		CodexVersion:  "0.42.1",
	}, provider.Result{
		Status:       "failed",
		FailureCode:  "rate_limited",
		PublicDetail: "Quota exceeded (HTTP 429)",
		QuotaLimit: &provider.QuotaLimitEvent{
			ResetsAt:  resetAt,
			ProfileID: "profile-disconnected",
		},
	})

	// 3. Accepted operation finishes on an older live connection (flags == false).
	oldExecCmd := daemonOperationStart("op-old-exec", "agent-1")
	oldExecCmd.RuntimeType = "pi"
	if _, err := d.ledger.Begin(t.Context(), operationIdentity(oldExecCmd)); err != nil {
		t.Fatal(err)
	}
	_, cancelOld := context.WithCancelCause(t.Context())
	defer cancelOld(nil)
	d.activeOperations[oldExecCmd.OperationID] = &activeOperation{
		identity: operationIdentity(oldExecCmd),
		cancel:   cancelOld,
	}
	d.operationStream = oldStream
	d.finishOperation(t.Context(), oldExecCmd, provider.OperationSpec{
		OperationKind: "run.start",
		Provider:      "pi",
		CodexVersion:  "0.42.1",
	}, provider.Result{
		Status:       "failed",
		FailureCode:  "rate_limited",
		PublicDetail: "Quota exceeded (HTTP 429)",
		QuotaLimit: &provider.QuotaLimitEvent{
			ResetsAt:  resetAt,
			ProfileID: "profile-old",
		},
	})
	oldLiveExecFailure := decodeRawFailure(oldStream.snapshotEvents(), oldExecCmd.OperationID)
	for _, strippedKey := range []string{"detail", "quota_resets_at", "profile_id"} {
		if _, present := oldLiveExecFailure[strippedKey]; present {
			t.Fatalf("older live delivery must strip %s, got %+v", strippedKey, oldLiveExecFailure)
		}
	}

	opIDs := []string{preAdmitCmd.OperationID, disconnectedExecCmd.OperationID, oldExecCmd.OperationID}

	// Reconnect to a newer Agent Service: every canonical field recorded while disconnected
	// or on an older connection must replay intact.
	newerStream := &fakeStream{}
	d.runtimeFailureDetail.Store(true)
	d.quotaLimitMetadata.Store(true)
	if err := d.replayRetainedEvents(t.Context(), newerStream, opIDs); err != nil {
		t.Fatalf("replayRetainedEvents(newer) error = %v", err)
	}
	newerEvents := newerStream.snapshotEvents()
	if got := decodeRawFailure(newerEvents, preAdmitCmd.OperationID)["detail"]; got != "stage=operation_resolve; code=RUNTIME_EXECUTION_FAILED; reason=permission_denied" {
		t.Fatalf("newer replay lost pre-admission detail: %v", got)
	}
	for _, tc := range []struct {
		opID      string
		profileID string
	}{
		{disconnectedExecCmd.OperationID, "profile-disconnected"},
		{oldExecCmd.OperationID, "profile-old"},
	} {
		f := decodeRawFailure(newerEvents, tc.opID)
		if f["detail"] != "Quota exceeded (HTTP 429)" || f["profile_id"] != tc.profileID || f["quota_resets_at"] != resetAt.Format(time.RFC3339) {
			t.Fatalf("newer replay for %s lost canonical failure fields: %+v", tc.opID, f)
		}
	}

	// Reconnect to an older Agent Service again: detail and quota metadata must still be stripped.
	olderReplayStream := &fakeStream{}
	d.runtimeFailureDetail.Store(false)
	d.quotaLimitMetadata.Store(false)
	if err := d.replayRetainedEvents(t.Context(), olderReplayStream, opIDs); err != nil {
		t.Fatalf("replayRetainedEvents(older) error = %v", err)
	}
	olderReplayEvents := olderReplayStream.snapshotEvents()
	for _, opID := range opIDs {
		f := decodeRawFailure(olderReplayEvents, opID)
		for _, strippedKey := range []string{"detail", "quota_resets_at", "profile_id"} {
			if _, present := f[strippedKey]; present {
				t.Fatalf("older replay for %s must strip %s, got %+v", opID, strippedKey, f)
			}
		}
		if f["runtime_type"] != "pi" {
			t.Fatalf("older replay for %s lost runtime_type: %+v", opID, f)
		}
	}
}

func TestPreAdmissionOperationFailedMessageBoundsMatchEnvelopeSchema(t *testing.T) {
	t.Parallel()
	schemaBytes, err := os.ReadFile(runnerGatewayEnvelopeSchemaPath)
	if err != nil {
		t.Fatalf("read envelope schema: %v", err)
	}
	var schema struct {
		Defs struct {
			OperationFailed struct {
				AllOf []struct {
					Properties struct {
						Error struct {
							Properties struct {
								Message struct {
									MinLength int `json:"minLength"`
									MaxLength int `json:"maxLength"`
								} `json:"message"`
							} `json:"properties"`
						} `json:"error"`
					} `json:"properties"`
				} `json:"allOf"`
			} `json:"OperationFailed"`
			RuntimeExecutionFailure struct {
				Properties struct {
					RuntimeType struct {
						Enum []string `json:"enum"`
					} `json:"runtime_type"`
					Detail struct {
						MinLength int `json:"minLength"`
						MaxLength int `json:"maxLength"`
					} `json:"detail"`
				} `json:"properties"`
			} `json:"RuntimeExecutionFailure"`
		} `json:"$defs"`
	}
	if err := json.Unmarshal(schemaBytes, &schema); err != nil {
		t.Fatalf("parse envelope schema: %v", err)
	}
	runtimes := schema.Defs.RuntimeExecutionFailure.Properties.RuntimeType.Enum
	if len(runtimes) != len(supportedWireRuntimeTypes) {
		t.Fatalf("pre-admission runtimes %v differ from envelope %v", supportedWireRuntimeTypes, runtimes)
	}
	for _, runtimeType := range runtimes {
		failure, ok := (&Daemon{}).preAdmissionFailure(runtimeType, "operation_resolve", operationCodeExecutionFailed, "resolve_failed")
		if !ok || failure.RuntimeType != runtimeType || failure.Detail == "" {
			t.Fatalf("missing structured pre-admission detail for %s: %+v", runtimeType, failure)
		}
	}
	var minMsgLen, maxMsgLen int
	for _, entry := range schema.Defs.OperationFailed.AllOf {
		if entry.Properties.Error.Properties.Message.MaxLength > 0 {
			minMsgLen = entry.Properties.Error.Properties.Message.MinLength
			maxMsgLen = entry.Properties.Error.Properties.Message.MaxLength
		}
	}
	if minMsgLen != 1 || maxMsgLen != 4000 {
		t.Fatalf("unexpected schema message bounds: [%d, %d]", minMsgLen, maxMsgLen)
	}
	maxDetailLen := schema.Defs.RuntimeExecutionFailure.Properties.Detail.MaxLength
	if maxDetailLen <= 0 {
		t.Fatalf("missing schema detail maxLength: %d", maxDetailLen)
	}

	assertValidOperationFailedFrame := func(t *testing.T, event protocol.Event) {
		t.Helper()
		if event.Type != protocol.EventOperationFailed {
			t.Fatalf("event.Type = %q, want operation.failed", event.Type)
		}
		var raw map[string]json.RawMessage
		if err := json.Unmarshal(event.Payload, &raw); err != nil {
			t.Fatalf("unmarshal payload: %v", err)
		}
		allowedKeys := map[string]bool{"code": true, "message": true, "retryable": true, "failure": true, "diagnostics": true}
		for k := range raw {
			if !allowedKeys[k] {
				t.Fatalf("unexpected key %q in operation.failed error payload", k)
			}
		}
		var body struct {
			Code      string                            `json:"code"`
			Message   string                            `json:"message"`
			Retryable bool                              `json:"retryable"`
			Failure   *provider.RuntimeExecutionFailure `json:"failure"`
		}
		if err := json.Unmarshal(event.Payload, &body); err != nil {
			t.Fatalf("decode payload: %v", err)
		}
		if body.Code == "" {
			t.Fatal("operation.failed code must be non-empty")
		}
		msgLen := utf8.RuneCountInString(body.Message)
		if msgLen < minMsgLen || msgLen > maxMsgLen {
			t.Fatalf("message rune length %d outside schema bounds [%d, %d]", msgLen, minMsgLen, maxMsgLen)
		}
		if body.Failure != nil && utf8.RuneCountInString(body.Failure.Detail) > maxDetailLen {
			t.Fatalf("failure.detail rune length %d exceeds schema maxLength %d", utf8.RuneCountInString(body.Failure.Detail), maxDetailLen)
		}
	}

	t.Run("oversized Content-Type from skillPackageArchive stays within schema limits", func(t *testing.T) {
		hugeContentType := "text/html; boundary=" + strings.Repeat("x", 6000)
		resp := &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{hugeContentType}},
			Body:       io.NopCloser(strings.NewReader("<html>spa</html>")),
		}
		_, archiveErr := skillPackageArchive("https://teamhub.example/api/agent/v1/skills/packages/m1", resp)
		if archiveErr == nil {
			t.Fatal("expected skillPackageArchive error for non-zip 200 response")
		}
		stream := &fakeStream{}
		d, err := newTestDaemon(t, Options{
			ComputerID:        "computer-1",
			ControlPlane:      fakeControlPlane{stream: stream},
			IdentityStore:     fakeStore{},
			OperationResolver: fakeOperationResolver{},
		})
		if err != nil {
			t.Fatal(err)
		}
		d.runtimeFailureDetail.Store(true)
		cmd := daemonOperationStart("op-huge-ct", "agent-1")
		cmd.RuntimeType = "pi"
		if _, err := d.ledger.Begin(t.Context(), operationIdentity(cmd)); err != nil {
			t.Fatal(err)
		}
		if err := d.finishContextViewFailure(t.Context(), stream, cmd, archiveErr); err != nil {
			t.Fatalf("finishContextViewFailure() error = %v", err)
		}
		events := stream.snapshotEvents()
		if len(events) != 1 {
			t.Fatalf("expected 1 event, got %d", len(events))
		}
		assertValidOperationFailedFrame(t, events[0])
	})

	t.Run("oversized and empty error messages in finishFailure stay within 1..4000 runes", func(t *testing.T) {
		for _, tc := range []struct {
			name    string
			message string
		}{
			{"oversized_6000_runes", strings.Repeat("e", 6000)},
			{"empty_message", "   \n\t  "},
		} {
			t.Run(tc.name, func(t *testing.T) {
				stream := &fakeStream{}
				d, err := newTestDaemon(t, Options{
					ComputerID:        "computer-1",
					ControlPlane:      fakeControlPlane{stream: stream},
					IdentityStore:     fakeStore{},
					OperationResolver: fakeOperationResolver{},
				})
				if err != nil {
					t.Fatal(err)
				}
				d.runtimeFailureDetail.Store(true)
				cmd := daemonOperationStart("op-bound-"+tc.name, "agent-1")
				cmd.RuntimeType = "pi"
				if _, err := d.ledger.Begin(t.Context(), operationIdentity(cmd)); err != nil {
					t.Fatal(err)
				}
				if err := d.finishFailure(t.Context(), stream, cmd, operationCodeExecutionFailed, tc.message); err != nil {
					t.Fatalf("finishFailure() error = %v", err)
				}
				events := stream.snapshotEvents()
				if len(events) != 1 {
					t.Fatalf("expected 1 event, got %d", len(events))
				}
				assertValidOperationFailedFrame(t, events[0])
			})
		}
	})
}

func TestPreAdmissionFailureLogsStructuredEventWithRedaction(t *testing.T) {
	var buf bytes.Buffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	stream := &fakeStream{}
	permErr := fmt.Errorf("TeamHub CLI configuration path is invalid: %w", os.ErrPermission)
	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{},
		OperationResolver: preAdmissionFailingResolver{err: permErr},
		RuntimeDiagnostics: json.RawMessage(
			`[{"type":"pi","status":"ready","protocol":"rpc","version":"1.5.2","checked_at":"2026-12-28T00:00:00Z","models":[]}]`,
		),
	})
	if err != nil {
		t.Fatal(err)
	}
	d.runtimeFailureDetail.Store(true)

	cmd := daemonOperationStart("op-log-perm", "agent-1")
	cmd.RuntimeType = "pi"
	if err := d.handleOperationStart(t.Context(), stream, cmd); err != nil {
		t.Fatalf("handleOperationStart() error = %v", err)
	}

	events := stream.snapshotEvents()
	if len(events) != 1 || events[0].Type != protocol.EventOperationFailed {
		t.Fatalf("expected single operation.failed event, got %+v", events)
	}
	if events[0].Stage != "operation_admission" {
		t.Fatalf("event.Stage = %q, want operation_admission", events[0].Stage)
	}
	var payload struct {
		Failure *provider.RuntimeExecutionFailure `json:"failure"`
	}
	if err := json.Unmarshal(events[0].Payload, &payload); err != nil {
		t.Fatal(err)
	}
	wantDetail := "stage=operation_resolve; code=RUNTIME_EXECUTION_FAILED; reason=permission_denied"
	if payload.Failure == nil || payload.Failure.Detail != wantDetail {
		t.Fatalf("failure = %+v, want detail %q", payload.Failure, wantDetail)
	}

	// Verify finishFailureWithDetail emits deterministic fixed public messages
	// and never leaks raw paths (including parentheses + spaces) or secrets in
	// daemon logs or wire payloads.
	secretCmd := daemonOperationStart("op-log-secret", "agent-1")
	secretCmd.RuntimeType = "pi"
	if _, err := d.ledger.Begin(t.Context(), operationIdentity(secretCmd)); err != nil {
		t.Fatal(err)
	}
	pathErr := &os.PathError{Op: "open", Path: `C:\Program Files (x86)\example-owned\config.json`, Err: os.ErrPermission}
	if err := d.finishFailureWithDetail(
		t.Context(),
		stream,
		secretCmd,
		operationCodeExecutionFailed,
		"resolve failed: "+pathErr.Error()+" Authorization: Bearer sk-secret1234567890abcdefghij",
		"operation_resolve",
		"permission_denied",
	); err != nil {
		t.Fatalf("finishFailureWithDetail() error = %v", err)
	}

	// Verify finishContextViewFailure also emits deterministic fixed public
	// messages without leaking local paths (with parentheses/spaces) into wire
	// payload or runner.operation.pre_admission_failed log.
	cvCmd := daemonOperationStart("op-log-cv", "agent-1")
	cvCmd.RuntimeType = "pi"
	if _, err := d.ledger.Begin(t.Context(), operationIdentity(cvCmd)); err != nil {
		t.Fatal(err)
	}
	cvPathErr := fmt.Errorf("%w: %w", lingercontext.ErrContextConflict, &os.PathError{
		Op:   "stat",
		Path: `C:\Program Files (x86)\Private Tenant Dir\view\manifest.json`,
		Err:  os.ErrPermission,
	})
	if err := d.finishContextViewFailure(t.Context(), stream, cvCmd, cvPathErr); err != nil {
		t.Fatalf("finishContextViewFailure() error = %v", err)
	}

	// Verify provider_prepare does not leak synthetic *os.PathError local paths
	// into runner.provider.prepared reason.
	pathLeakDaemon, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      fakeControlPlane{stream: &fakeStream{}},
		IdentityStore:     fakeStore{},
		OperationResolver: preAdmissionFailingResolver{err: pathErr},
	})
	if err != nil {
		t.Fatal(err)
	}
	prepCmd := daemonOperationStart("op-prep-path", "agent-1")
	prepCmd.RuntimeType = "pi"
	_, prepOutcome, prepReason := pathLeakDaemon.resolveProviderPrepareSpec(
		t.Context(),
		prepCmd,
		providerPrepareRequest{
			PrepareID: "prep-path-leak",
			Runtime:   json.RawMessage(`{"type":"pi"}`),
			Session:   json.RawMessage(`{"provider":"pi","sessionId":"s-1","lingerMaterialized":true}`),
		},
		false,
	)
	if prepOutcome != "not_eligible" {
		t.Fatalf("resolveProviderPrepareSpec outcome = %q, want not_eligible", prepOutcome)
	}
	if prepReason != "Operation resolve failed: permission_denied" {
		t.Fatalf("resolveProviderPrepareSpec reason = %q, want structured path-free reason", prepReason)
	}

	// Verify PrepareProvider backend failures containing raw local paths with
	// parentheses never leak into runner.provider.prepared wire receipt or logs.
	backendLeakErr := fmt.Errorf(
		"prepare Operation temp base: private path has an unsafe ancestor (%s): %w",
		`C:\Program Files (x86)\secret-temp-dir\file.tmp`,
		os.ErrPermission,
	)
	prepBackend := &providerPrepareBackend{failWith: backendLeakErr}
	prepStream := &fakeStream{}
	prepDaemon, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      fakeControlPlane{stream: prepStream},
		IdentityStore:     fakeStore{},
		OperationResolver: blankRoomResolver{provider: "codex", executable: "/bin/codex"},
		Executor: provider.Executor{
			NewBackend: func(string, native.Profile) (native.Runtime, error) {
				return prepBackend, nil
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	prepDaemon.touchParkedResident = func(string, string) bool { return false }
	backendPrepCmd := providerPrepareCommand("prep-backend-leak")
	if err := prepDaemon.handleProviderPrepare(t.Context(), prepStream, backendPrepCmd); err != nil {
		t.Fatalf("handleProviderPrepare() error = %v", err)
	}
	receipt := waitForProviderPrepared(t, prepStream, "prep-backend-leak")
	receiptReasonStr, _ := receipt["reason"].(string)
	if receipt["outcome"] != "failed" || !strings.HasPrefix(receiptReasonStr, "Provider preparation failed: ") {
		t.Fatalf("provider.prepared receipt = %v, want fixed structured reason", receipt)
	}
	for _, forbidden := range []string{"Program Files", "x86", "secret-temp-dir", "file.tmp", `C:\`} {
		if strings.Contains(receiptReasonStr, forbidden) {
			t.Fatalf("provider.prepared receipt reason leaked %q: %q", forbidden, receiptReasonStr)
		}
	}

	// Verify wire operation.failed payloads for secretCmd and cvCmd contain ZERO
	// leaked secrets or local filesystem paths.
	allEvents := stream.snapshotEvents()
	if len(allEvents) != 3 {
		t.Fatalf("expected 3 operation.failed events, got %d", len(allEvents))
	}
	forbiddenTokens := []string{
		"sk-secret1234567890abcdefghij",
		"Program Files",
		"x86",
		"example-owned",
		"config.json",
		"Private Tenant Dir",
		"manifest.json",
		"secret-temp-dir",
		"file.tmp",
		`C:\`,
	}
	for _, ev := range allEvents {
		wireJSON := string(ev.Payload)
		for _, forbidden := range forbiddenTokens {
			if strings.Contains(wireJSON, forbidden) {
				t.Fatalf("sensitive text %q leaked into wire operation.failed payload for %s: %s", forbidden, ev.OperationID, wireJSON)
			}
		}
	}

	logged := buf.String()
	var foundResolve, foundSecret, foundContextView, foundProviderPrepare bool
	for _, line := range strings.Split(strings.TrimSpace(logged), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var rec map[string]any
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			continue
		}
		if rec["msg"] == "runner.operation.pre_admission_failed" || rec["msg"] == "runner.provider.prepare" {
			for _, forbidden := range forbiddenTokens {
				if strings.Contains(line, forbidden) {
					t.Fatalf("sensitive text %q leaked into %v log: %s", forbidden, rec["msg"], line)
				}
			}
		}
		if rec["msg"] == "runner.provider.prepare" && rec["prepare_id"] == "prep-backend-leak" && rec["phase"] == "failed" {
			foundProviderPrepare = true
			continue
		}
		if rec["msg"] != "runner.operation.pre_admission_failed" {
			continue
		}
		switch rec["operation_id"] {
		case "op-log-perm":
			if rec["stage"] == "operation_resolve" &&
				rec["code"] == operationCodeExecutionFailed &&
				rec["reason"] == "permission_denied" &&
				rec["runtime_type"] == "pi" &&
				rec["error"] == "Operation resolve failed: permission_denied" {
				foundResolve = true
			}
		case "op-log-secret":
			if rec["stage"] == "operation_resolve" &&
				rec["reason"] == "permission_denied" &&
				rec["error"] == "Operation resolve failed: permission_denied" {
				foundSecret = true
			}
		case "op-log-cv":
			if rec["stage"] == "context_view" &&
				rec["reason"] == "context_conflict" &&
				rec["error"] == "Context View unavailable: context_conflict" {
				foundContextView = true
			}
		}
	}
	if !foundResolve || !foundSecret || !foundContextView || !foundProviderPrepare {
		t.Fatalf("missing expected pre-admission logs (resolve=%v secret=%v cv=%v prepare=%v):\n%s",
			foundResolve, foundSecret, foundContextView, foundProviderPrepare, logged)
	}
}
