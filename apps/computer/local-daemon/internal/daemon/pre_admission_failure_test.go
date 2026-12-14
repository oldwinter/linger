package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

type preAdmissionFailingResolver struct {
	err error
}

func (r preAdmissionFailingResolver) Resolve(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error) {
	return provider.OperationSpec{}, r.err
}

func TestFinishFailurePopulatesStructuredFailureOnlyWhenOptedInAndApplicable(t *testing.T) {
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
					err: errors.New(`prepare run CLI at C:\Users\alice\work\.teamhub\cli\token with Authorization: Bearer sk-secret1234567890abcdefghij`),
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
			if !optIn {
				if payload.Failure != nil {
					t.Fatalf("expected failure omitted without runtime_failure_detail, got %+v", payload.Failure)
				}
				return
			}
			if payload.Failure == nil {
				t.Fatal("expected structured failure with runtime_failure_detail opt-in")
			}
			if payload.Failure.Code != "execution_failed" || payload.Failure.RuntimeType != "pi" || payload.Failure.RuntimeVersion != "0.42.1" {
				t.Fatalf("unexpected structured failure: %+v", payload.Failure)
			}
			if !strings.Contains(payload.Failure.Detail, `prepare run CLI at ~\work\.teamhub\cli\token`) {
				t.Fatalf("detail lost actionable context or failed home redaction: %q", payload.Failure.Detail)
			}
			if strings.Contains(payload.Failure.Detail, "alice") || strings.Contains(payload.Failure.Detail, "sk-secret1234567890") {
				t.Fatalf("detail leaked home path or secret: %q", payload.Failure.Detail)
			}
		})
	}
}

func TestFinishFailureKeepsDedicatedAdmissionCodesWithoutStructuredExecutionFailure(t *testing.T) {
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
	cases := []struct {
		name           string
		optIn          bool
		cause          error
		wantCode       string
		wantRetryable  bool
		wantHasFailure bool
		wantDetailPart string
	}{
		{
			name:           "non-retryable recovery required attaches structured failure",
			optIn:          true,
			cause:          lingercontext.ErrProjectionRecoveryRequired,
			wantCode:       "CONTEXT_RECOVERY_REQUIRED",
			wantRetryable:  false,
			wantHasFailure: true,
			wantDetailPart: "CONTEXT_RECOVERY_REQUIRED:",
		},
		{
			name:           "non-retryable context conflict attaches redacted failure",
			optIn:          true,
			cause:          fmt.Errorf("%w: failed at /Users/alice/workspace/notes.md", lingercontext.ErrContextConflict),
			wantCode:       "CONTEXT_VIEW_FAILED",
			wantRetryable:  false,
			wantHasFailure: true,
			wantDetailPart: "CONTEXT_VIEW_FAILED:",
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
			name:           "non-retryable recovery omits failure without feature opt-in",
			optIn:          false,
			cause:          lingercontext.ErrProjectionRecoveryRequired,
			wantCode:       "CONTEXT_RECOVERY_REQUIRED",
			wantRetryable:  false,
			wantHasFailure: false,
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
			if !strings.Contains(payload.Failure.Detail, tc.wantDetailPart) {
				t.Fatalf("detail = %q, want substring %q", payload.Failure.Detail, tc.wantDetailPart)
			}
			if strings.Contains(payload.Failure.Detail, "/Users/alice") {
				t.Fatalf("detail leaked home path: %q", payload.Failure.Detail)
			}
		})
	}
}
