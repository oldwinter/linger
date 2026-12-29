package native

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
)

func TestCodexRunToolPreHandoffCancelAvoidsUncertainLatch(t *testing.T) {
	t.Parallel()

	t.Run("active_runToolResult_pre_transport_refusal_keeps_runWriteUncertain_false", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name    string
			trigger func(*codexOperation, *runcommunication.Client)
		}{
			{
				name: "w2_turn_completed_during_review_rejected_at_beginRunToolCall",
				trigger: func(op *codexOperation, _ *runcommunication.Client) {
					op.admit("turn/completed", "turn", "")
				},
			},
			{
				name: "w3_cli_decline_during_review_rejected_at_beginRunToolCall",
				trigger: func(op *codexOperation, _ *runcommunication.Client) {
					op.item("item/completed", &codexItem{
						ID:      "cli-pre-transport",
						Type:    "commandExecution",
						Status:  "declined",
						Command: json.RawMessage(`"teamhub message send --content declined"`),
					})
				},
			},
			{
				name: "grant_revoked_during_review_rejected_after_beginRunToolCall_before_transport",
				trigger: func(_ *codexOperation, client *runcommunication.Client) {
					if client.Renew(clicredential.IssuedRunToken{}) {
						t.Error("expected invalid renew to fail")
					}
				},
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				var hits atomic.Int32
				hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					hits.Add(1)
					_, _ = w.Write([]byte(`{"state":"confirmed"}`))
				}))
				defer hub.Close()

				requester := &blockingReviewRequester{entered: make(chan func(json.RawMessage) error, 1)}
				client := runcommunication.New(
					clicredential.RunTokenRequest{TenantID: "tenant", AgentID: "agent", RunID: "run", ContextKind: "room", ContextID: "room", PolicyMode: "default"},
					clicredential.IssuedRunToken{
						CommunicationGrant: "synthetic-grant",
						AccessToken:        "th_run_synthetic.fixture",
						RunID:              "run",
						ContextKind:        "room",
						ContextID:          "room",
						PolicyMode:         "default",
						ExpiresAt:          time.Now().Add(time.Minute),
						Profile:            clicredential.Profile{TenantID: "tenant", AgentID: "agent", URL: hub.URL},
					},
				)
				if client == nil {
					t.Fatal("failed to build client")
				}
				proc := &codexProcess{threadID: "thread"}
				spec := RunSpec{
					Communication:       client,
					PermissionReviewer:  &permission.Reviewer{Requester: requester, Environment: permission.Environment{RuntimeVersion: "0.179.0"}},
					CodexPermissionHook: &permission.CodexHook{ReviewPermissions: true},
				}
				op := newCodexOperation(proc, Profile{}, spec, "", 1, false, true, slog.New(slog.DiscardHandler))
				op.startStream(t.Context())
				op.gateArmed = true
				proc.op = op
				if !op.admit("turn/started", "turn", "") {
					t.Fatal("failed to admit turn/started")
				}
				n := &codexNotification{}
				n.Turn.ID = "turn"
				op.turnStarted(n)
				defer func() {
					op.cancelStream(nil)
					op.closeStream()
				}()

				if op.runToolDenied.Load() || op.runWriteUncertain {
					t.Fatal("expected clean unlatched operation before active call")
				}

				call := codexRunCall{
					CallID:    "call-active-pre-transport",
					ThreadID:  "thread",
					TurnID:    "turn",
					Tool:      "teamhub_run_reply",
					Arguments: json.RawMessage(`{"text":"Pre-transport refusal"}`),
				}
				done := make(chan runToolResult, 1)
				go func() {
					done <- op.runToolResult(call)
				}()
				joined := false
				defer func() {
					if joined {
						return
					}
					op.cancelStream(nil)
					timer := time.NewTimer(5 * time.Second)
					defer timer.Stop()
					select {
					case <-done:
					case <-timer.C:
						t.Errorf("timed out joining active runToolResult goroutine during cleanup")
					}
				}()

				var respond func(json.RawMessage) error
				select {
				case respond = <-requester.entered:
				case <-time.After(10 * time.Second):
					t.Fatal("timed out waiting for review entry")
				}

				// Trigger runs while the active op.runToolResult call is paused inside
				// reviewer.Review (before runToolDenied is latched). After Allow arrives,
				// W2/W3 reject at beginRunToolCall, whereas grant revocation passes
				// beginRunToolCall and rejects in Client.once before transport handoff.
				tc.trigger(op, client)

				allowRaw, err := json.Marshal(permission.Verdict{Decision: permission.Allow})
				if err != nil {
					t.Fatalf("marshal verdict: %v", err)
				}
				if err := respond(allowRaw); err != nil {
					t.Fatalf("respond allow: %v", err)
				}

				select {
				case res := <-done:
					joined = true
					if res.state != runcommunication.Denied {
						t.Fatalf("active runToolResult = %q, want denied", res.state)
					}
				case <-time.After(10 * time.Second):
					t.Fatal("timed out waiting for active runToolResult")
				}

				if hits.Load() != 0 {
					t.Fatalf("HTTP hits = %d, want 0", hits.Load())
				}
				if !op.runToolDenied.Load() {
					t.Fatal("hard pre-transport Denied settlement must latch runToolDenied")
				}
				if op.runWriteUncertain {
					t.Fatal("pre-transport refusal during active runToolResult must not latch runWriteUncertain")
				}
				assertNoLeakedRunToolCancels(t, op)
			})
		}
	})

	t.Run("executeGuarded_w3_at_handoff_cancels_derived_ctx_without_http", func(t *testing.T) {
		t.Parallel()
		var hits atomic.Int32
		hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			hits.Add(1)
			_, _ = w.Write([]byte(`{"state":"confirmed"}`))
		}))
		defer hub.Close()

		op, client, call := newTestCodexCommOperation(t, hub.URL)
		req, ok := call.request()
		if !ok {
			t.Fatal("invalid fixture call")
		}

		// Register callCtx under op.mu, then trigger W3 inside allowSend right at transport handoff
		// (after Client.once grant check passed, before base.RoundTrip runs).
		callCtx, releaseCall, ok := op.beginRunToolCall(call)
		if !ok {
			t.Fatal("expected beginRunToolCall to succeed")
		}
		defer releaseCall()

		state := client.ExecuteGuarded(callCtx, req, func() bool {
			op.item("item/completed", &codexItem{
				ID:      "cli-handoff-race",
				Type:    "commandExecution",
				Status:  "declined",
				Command: json.RawMessage(`"teamhub message send --content handoff"`),
			})
			return op.canDispatchRunTool(call)
		})
		if state != runcommunication.Denied {
			t.Fatalf("pre-handoff cancel state = %q, want denied", state)
		}
		if !errors.Is(callCtx.Err(), context.Canceled) {
			t.Fatalf("derived callCtx err = %v, want context.Canceled", callCtx.Err())
		}
		if hits.Load() != 0 {
			t.Fatalf("HTTP hits = %d, want 0", hits.Load())
		}
		assertNoLeakedRunToolCancels(t, op)
	})
}
