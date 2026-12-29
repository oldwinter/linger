package native

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
)

func TestCodexRunToolsOnlyAcceptExplicitBoundActions(t *testing.T) {
	t.Parallel()
	if len(runToolSpecs()) != 4 {
		t.Fatal("wrong native tool count")
	}
	for _, tc := range []struct {
		action, payload string
		valid           bool
	}{
		{"reply", `{"text":"Answer"}`, true},
		{"progress", `{"text":"Update"}`, true},
		{"decision", `{"text":"Choose","options":["Yes","No"]}`, true},
		{"status", `{"receipt":"reply"}`, true},
		{"status", `{"receipt":"progress","text":"private"}`, false},
		{"reply", `{"text":" NO_REPLY "}`, false},
		{"reply", `{"text":"","draft":"private"}`, false},
		{"reply", `{"room_id":"other","text":"Answer"}`, false},
		{"reply", `{"threadId":"other","text":"Answer"}`, false},
		{"progress", `{"text":"Update","action":"reply"}`, false},
		{"decision", `{"text":"Choose","options":["One"]}`, false},
		{"status", `{"receipt":"other"}`, false},
		{"shell", `{"text":"command"}`, false},
	} {
		call := codexRunCall{CallID: "call", ThreadID: "thread", TurnID: "turn", Tool: "teamhub_run_" + tc.action, Arguments: json.RawMessage(tc.payload)}
		if r, ok := call.request(); ok != tc.valid || ok && r.Action != tc.action {
			t.Errorf("%s valid=%v want %v", tc.action, ok, tc.valid)
		}
		call.Namespace = "other"
		if _, ok := call.request(); ok {
			t.Fatal("foreign namespace")
		}
	}
}

type runCommunicationReviewer struct {
	verdict permission.Decision
	message string
	count   int
}

func (review *runCommunicationReviewer) Request(_ string, _ map[string]any, respond func(json.RawMessage) error) error {
	review.count++
	value, err := json.Marshal(permission.Verdict{Decision: review.verdict, Message: review.message})
	if err != nil {
		return err
	}
	return respond(value)
}
func (*runCommunicationReviewer) Forget(string) {}

func TestCodexRunToolUsesLiveReviewedOperationOnly(t *testing.T) {
	t.Parallel()
	var deliveries atomic.Int32
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		deliveries.Add(1)
		var request runcommunication.Request
		if json.NewDecoder(r.Body).Decode(&request) != nil || request.Action != "reply" || request.Text != "Explicit answer" {
			t.Error("unexpected request")
		}
		_, _ = w.Write([]byte(`{"state":"confirmed"}`))
	}))
	defer hub.Close()
	client := runcommunication.New(
		clicredential.RunTokenRequest{TenantID: "tenant", AgentID: "agent", RunID: "run", ContextKind: "room", ContextID: "room", PolicyMode: "default"},
		clicredential.IssuedRunToken{CommunicationGrant: "synthetic-grant", AccessToken: "th_run_synthetic.fixture", RunID: "run", ContextKind: "room", ContextID: "room", PolicyMode: "default", ExpiresAt: time.Now().Add(time.Minute), Profile: clicredential.Profile{TenantID: "tenant", AgentID: "agent", URL: hub.URL}},
	)
	if client == nil {
		t.Fatal("invalid fixture")
	}
	review := &runCommunicationReviewer{verdict: permission.Allow}
	reviewer := &permission.Reviewer{Requester: review, Environment: permission.Environment{RuntimeVersion: "0.179.0"}}
	spec := RunSpec{Communication: client, PermissionReviewer: reviewer, CodexPermissionHook: &permission.CodexHook{ReviewPermissions: true}}
	proc := &codexProcess{threadID: "thread"}
	operation := func() *codexOperation {
		op := newCodexOperation(proc, Profile{}, spec, "", 1, false, true, slog.Default())
		op.streamCtx, op.steerable, op.gateArmed = t.Context(), true, true
		op.gateTurn, op.turnID, op.answer = "turn", "turn", "Private assistant draft"
		proc.op = op
		return op
	}
	op := operation()
	call := codexRunCall{CallID: "call", ThreadID: "thread", TurnID: "turn", Tool: "teamhub_run_reply", Arguments: json.RawMessage(`{"text":"Explicit answer"}`)}
	for _, change := range []func(*codexRunCall){
		func(c *codexRunCall) { c.TurnID = "late" },
		func(c *codexRunCall) { c.ThreadID = "other" },
		func(c *codexRunCall) { c.Arguments = json.RawMessage(`{"text":"NO_REPLY"}`) },
	} {
		invalid := call
		change(&invalid)
		if op.runTool(invalid) != runcommunication.Denied {
			t.Error("invalid call was admitted")
		}
	}
	op = operation()
	reviewer.Mode = permission.PolicyModeReadOnlySweep
	if op.supportsRunTools() || op.runTool(call) != runcommunication.Denied {
		t.Fatal("read-only tool available")
	}
	op = operation()
	reviewer.Mode = permission.PolicyModeDefault
	reviewer.Environment.RuntimeVersion = "unknown"
	if op.supportsRunTools() {
		t.Fatal("unverified runtime enabled")
	}
	reviewer.Environment.RuntimeVersion = "0.179.0"
	if review.count != 0 || deliveries.Load() != 0 {
		t.Fatal("rejected calls reached a reviewer or TeamHub")
	}
	// An empty prepared thread has no dynamic tools. It must not be adopted
	// for the first negotiated Run. No authority or Run secret enters the key.
	prepared := op.spec
	prepared.Communication = nil
	prepared.PrepareOnly = true
	if codexBindingFingerprint("home", "", "", nil, prepared) == codexBindingFingerprint("home", "", "", nil, op.spec) {
		t.Fatal("a prepared thread without tools could mask an authorized Run")
	}
	// This is an unrelated synthetic process failure. No command is run,
	// interpreted as a reply or copied into the reviewed native action.
	exit := float64(71)
	op.item("item/completed", &codexItem{Type: "commandExecution", Status: "failed", ExitCode: &exit})
	if got := op.runTool(call); got != runcommunication.Confirmed || deliveries.Load() != 1 || review.count != 1 {
		t.Fatalf("reviewed action %q", got)
	}
	review.verdict = permission.Deny
	call.Arguments = json.RawMessage(`{"text":"Not allowed"}`)
	for range 2 {
		if op.runTool(call) != runcommunication.Denied {
			t.Fatal("declined call admitted")
		}
	}
	if review.count != 2 || deliveries.Load() != 1 {
		t.Fatal("an explicitly declined call was retried")
	}
	other := operation()
	review.verdict = permission.Unavailable
	if got := other.runTool(call); got != runcommunication.Unknown {
		t.Fatalf("unavailable review: %q", got)
	}
	review.verdict = permission.Allow
	if got := other.runTool(call); got != runcommunication.Unknown || deliveries.Load() != 1 || review.count != 3 {
		t.Fatal("uncertain write entered review or delivery again")
	}
	missing := operation()
	missing.spec.PermissionReviewer = nil
	missing.spec.CodexVersion = "0.179.0"
	missing.spec.CodexPermissionHook = &permission.CodexHook{StopHook: true}
	if missing.supportsRunTools() || missing.runTool(call) != runcommunication.Denied {
		t.Fatal("review grant accepted without its reviewer")
	}
	declined := operation()
	declined.item("item/completed", &codexItem{Type: "commandExecution", Status: "declined", Command: json.RawMessage(`"teamhub message send --content rejected"`)})
	if got := declined.runTool(call); got != runcommunication.Denied || deliveries.Load() != 1 || review.count != 3 {
		t.Fatal("an explicit rejection was followed by native delivery")
	}
	declinedArray := operation()
	declinedArray.item("item/completed", &codexItem{
		Type:    "commandExecution",
		Status:  "declined",
		Command: json.RawMessage(`["C:\\Program Files\\Linger\\teamhub.cmd", "--json", "message", "emoji"]`),
	})
	if got := declinedArray.runTool(call); got != runcommunication.Denied || deliveries.Load() != 1 || review.count != 3 {
		t.Fatal("an array-shaped native message rejection was followed by native delivery")
	}
	unrelated := operation()
	unrelated.item("item/completed", &codexItem{
		Type:    "commandExecution",
		Status:  "declined",
		Command: json.RawMessage(`["/bin/zsh", "-lc", "echo 'hint; teamhub message send --content done'"]`),
	})
	review.verdict = permission.Allow
	call.Arguments = json.RawMessage(`{"text":"Explicit answer"}`)
	if got := unrelated.runTool(call); got != runcommunication.Confirmed || deliveries.Load() != 2 || review.count != 4 {
		t.Fatalf("unrelated command rejection blocked native delivery: state=%q deliveries=%d reviews=%d", got, deliveries.Load(), review.count)
	}
}

func TestCodexRunToolNeedsApprovalPreservesMessageWithoutPoisoningWrites(t *testing.T) {
	t.Parallel()
	var deliveries atomic.Int32
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		deliveries.Add(1)
		_, _ = w.Write([]byte(`{"state":"confirmed"}`))
	}))
	defer hub.Close()
	client := runcommunication.New(
		clicredential.RunTokenRequest{TenantID: "tenant", AgentID: "agent", RunID: "run", ContextKind: "room", ContextID: "room", PolicyMode: "default"},
		clicredential.IssuedRunToken{CommunicationGrant: "synthetic-grant", AccessToken: "th_run_synthetic.fixture", RunID: "run", ContextKind: "room", ContextID: "room", PolicyMode: "default", ExpiresAt: time.Now().Add(time.Minute), Profile: clicredential.Profile{TenantID: "tenant", AgentID: "agent", URL: hub.URL}},
	)
	review := &runCommunicationReviewer{verdict: permission.NeedsApproval, message: "Approval card sent, retry after approval"}
	proc := &codexProcess{threadID: "thread"}
	spec := RunSpec{Communication: client, PermissionReviewer: &permission.Reviewer{Requester: review, Environment: permission.Environment{RuntimeVersion: "0.179.0"}}, CodexPermissionHook: &permission.CodexHook{ReviewPermissions: true}}
	op := newCodexOperation(proc, Profile{}, spec, "", 1, false, true, slog.Default())
	op.streamCtx, op.steerable, op.gateArmed = t.Context(), true, true
	op.gateTurn, op.turnID = "turn", "turn"
	proc.op = op
	call := codexRunCall{CallID: "call", ThreadID: "thread", TurnID: "turn", Tool: "teamhub_run_reply", Arguments: json.RawMessage(`{"text":"Answer"}`)}
	result := op.runToolResult(call)
	if result.state != runcommunication.Denied || !result.needsApproval || result.message != review.message {
		t.Fatalf("needs approval result = %+v", result)
	}
	if op.runWriteUncertain || op.runToolDenied.Load() || deliveries.Load() != 0 {
		t.Fatalf("needs approval poisoned operation: uncertain=%v denied=%v deliveries=%d", op.runWriteUncertain, op.runToolDenied.Load(), deliveries.Load())
	}
}

func newTestCodexCommOperation(t *testing.T, hubURL string) (*codexOperation, *runcommunication.Client, codexRunCall) {
	t.Helper()
	client := runcommunication.New(
		clicredential.RunTokenRequest{TenantID: "tenant", AgentID: "agent", RunID: "run", ContextKind: "room", ContextID: "room", PolicyMode: "default"},
		clicredential.IssuedRunToken{
			CommunicationStandard: true,
			CommunicationGrant:    "synthetic-grant",
			AccessToken:           "th_run_synthetic.fixture",
			RunID:                 "run",
			ContextKind:           "room",
			ContextID:             "room",
			PolicyMode:            "default",
			ExpiresAt:             time.Now().Add(time.Minute),
			Profile:               clicredential.Profile{TenantID: "tenant", AgentID: "agent", URL: hubURL},
		},
	)
	if client == nil {
		t.Fatal("failed to construct runcommunication.Client fixture")
	}
	proc := &codexProcess{threadID: "thread"}
	spec := RunSpec{
		Communication:       client,
		CodexVersion:        "0.179.0",
		CodexPermissionHook: &permission.CodexHook{StopHook: true},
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
	t.Cleanup(func() {
		op.cancelStream(nil)
		op.closeStream()
	})
	call := codexRunCall{
		CallID:    "call-w2-w3",
		ThreadID:  "thread",
		TurnID:    "turn",
		Tool:      "teamhub_run_reply",
		Arguments: json.RawMessage(`{"text":"Explicit answer"}`),
	}
	return op, client, call
}

func assertNoLeakedRunToolCancels(t *testing.T, op *codexOperation) {
	t.Helper()
	op.mu.Lock()
	remaining := len(op.runToolCancels)
	op.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("leaked %d active run-tool cancel registrations", remaining)
	}
}

func TestCodexRunToolDerivedContextClosesW2AndW3BeforeTransport(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name           string
		trigger        func(*codexOperation)
		expectCanceled bool
		expectState    runcommunication.State
		expectHits     int32
		expectDenied   bool
	}{
		{
			name: "W2_admit_turn_completed",
			trigger: func(op *codexOperation) {
				if !op.admit("turn/completed", "turn", "") {
					t.Error("expected turn/completed admission")
				}
			},
			expectCanceled: true,
			expectState:    runcommunication.Denied,
			expectHits:     0,
		},
		{
			name: "W2_turn_finished_direct",
			trigger: func(op *codexOperation) {
				n := &codexNotification{}
				n.Turn.ID, n.Turn.Status = "turn", "completed"
				op.turnFinished(n)
			},
			expectCanceled: true,
			expectState:    runcommunication.Denied,
			expectHits:     0,
		},
		{
			name: "W3_cli_decline_latch",
			trigger: func(op *codexOperation) {
				op.item("item/completed", &codexItem{
					ID:      "cli-declined",
					Type:    "commandExecution",
					Status:  "declined",
					Command: json.RawMessage(`"teamhub message send --content rejected"`),
				})
			},
			expectCanceled: true,
			expectState:    runcommunication.Denied,
			expectHits:     0,
			expectDenied:   true,
		},
		{
			name: "non_interference_foreign_turn_and_unrelated_cli",
			trigger: func(op *codexOperation) {
				if op.admit("turn/completed", "foreign-turn", "") {
					t.Error("foreign turn/completed must not be admitted")
				}
				op.item("item/completed", &codexItem{
					ID:      "cli-unrelated",
					Type:    "commandExecution",
					Status:  "declined",
					Command: json.RawMessage(`["/bin/zsh", "-lc", "echo 'teamhub message send'"]`),
				})
			},
			expectCanceled: false,
			expectState:    runcommunication.Confirmed,
			expectHits:     1,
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

			op, client, call := newTestCodexCommOperation(t, hub.URL)
			req, ok := call.request()
			if !ok {
				t.Fatal("invalid fixture call")
			}

			// Simulate exact post-unlock window between beginRunToolCall (op.mu unlocked)
			// and Client.Execute entering Client.once.
			callCtx, releaseCall, ok := op.beginRunToolCall(call)
			if !ok {
				t.Fatal("expected beginRunToolCall to succeed while gate is live")
			}
			tc.trigger(op)
			if op.streamCtx.Err() != nil {
				t.Fatalf("parent streamCtx must stay active, got %v", op.streamCtx.Err())
			}
			if tc.expectCanceled {
				if !errors.Is(callCtx.Err(), context.Canceled) {
					t.Fatalf("derived callCtx err = %v, want context.Canceled", callCtx.Err())
				}
			} else if callCtx.Err() != nil {
				t.Fatalf("derived callCtx unexpectedly canceled: %v", callCtx.Err())
			}
			if got := client.Execute(callCtx, req); got != tc.expectState {
				t.Fatalf("client.Execute state = %q, want %q", got, tc.expectState)
			}
			if gotHits := hits.Load(); gotHits != tc.expectHits {
				t.Fatalf("HTTP hits = %d, want %d", gotHits, tc.expectHits)
			}
			if tc.expectDenied && !op.runToolDenied.Load() {
				t.Fatal("expected runToolDenied latch to be set")
			}
			releaseCall()
			if !errors.Is(callCtx.Err(), context.Canceled) {
				t.Fatalf("releaseCall must cancel derived context, got %v", callCtx.Err())
			}
			assertNoLeakedRunToolCancels(t, op)
		})
	}
}

func TestCodexRunToolDerivedContextCancelsInFlightRequestOnGateCloseAndCliDecline(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name         string
		trigger      func(*codexOperation)
		expectDenied bool
	}{
		{
			name: "W2_admit_turn_completed",
			trigger: func(op *codexOperation) {
				if !op.admit("turn/completed", "turn", "") {
					t.Error("expected turn/completed admission")
				}
			},
		},
		{
			name: "W2_turn_finished",
			trigger: func(op *codexOperation) {
				n := &codexNotification{}
				n.Turn.ID, n.Turn.Status = "turn", "completed"
				op.turnFinished(n)
			},
		},
		{
			name: "W3_cli_decline_latch",
			trigger: func(op *codexOperation) {
				op.item("item/completed", &codexItem{
					ID:      "cli-declined-inflight",
					Type:    "commandExecution",
					Status:  "declined",
					Command: json.RawMessage(`"teamhub message send --content blocked"`),
				})
			},
			expectDenied: true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var writes, receipts atomic.Int32
			arrived := make(chan struct{})
			ctxObservedCanceled := make(chan struct{})
			unblock := make(chan struct{})
			hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var req runcommunication.Request
				if json.NewDecoder(r.Body).Decode(&req) != nil {
					t.Error("invalid communication payload")
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				if req.Action == "status" {
					receipts.Add(1)
					_, _ = w.Write([]byte(`{"state":"unknown"}`))
					return
				}
				writes.Add(1)
				close(arrived)
				select {
				case <-r.Context().Done():
					close(ctxObservedCanceled)
				case <-unblock:
					w.WriteHeader(http.StatusServiceUnavailable)
				}
			}))
			defer func() {
				close(unblock)
				hub.Close()
			}()

			op, _, call := newTestCodexCommOperation(t, hub.URL)
			done := make(chan runToolResult, 1)
			go func() {
				done <- op.runToolResult(call)
			}()

			select {
			case <-arrived:
			case <-time.After(10 * time.Second):
				t.Fatal("timed out waiting for in-flight HTTP write to reach TeamHub")
			}

			tc.trigger(op)

			select {
			case <-ctxObservedCanceled:
			case <-time.After(10 * time.Second):
				t.Fatal("in-flight HTTP request context was not canceled promptly")
			}

			var res runToolResult
			select {
			case res = <-done:
			case <-time.After(10 * time.Second):
				t.Fatal("timed out waiting for runToolResult to abort after cancellation")
			}

			if res.state != runcommunication.Unknown {
				t.Fatalf("aborted in-flight write state = %q, want unknown", res.state)
			}
			if writes.Load() != 1 || receipts.Load() != 0 {
				t.Fatalf("writes=%d receipts=%d, want writes=1 receipts=0 (auto-receipt must be skipped)", writes.Load(), receipts.Load())
			}
			if op.streamCtx.Err() != nil {
				t.Fatalf("parent streamCtx must remain active, got %v", op.streamCtx.Err())
			}
			if tc.expectDenied && !op.runToolDenied.Load() {
				t.Fatal("expected runToolDenied latch to be set")
			}
			if !op.runWriteUncertain {
				t.Fatal("expected aborted in-flight write to latch runWriteUncertain")
			}
			assertNoLeakedRunToolCancels(t, op)

			// Subsequent write and status calls must fail closed before transport.
			if got := op.runToolResult(call); got.state != runcommunication.Denied {
				t.Fatalf("follow-up write state = %q, want denied", got.state)
			}
			statusCall := codexRunCall{
				CallID:    "call-status-after",
				ThreadID:  "thread",
				TurnID:    "turn",
				Tool:      "teamhub_run_status",
				Arguments: json.RawMessage(`{"receipt":"reply"}`),
			}
			if got := op.runToolResult(statusCall); got.state != runcommunication.Denied {
				t.Fatalf("follow-up status state = %q, want denied", got.state)
			}
			if writes.Load() != 1 || receipts.Load() != 0 {
				t.Fatalf("follow-up calls reached transport: writes=%d receipts=%d", writes.Load(), receipts.Load())
			}
			assertNoLeakedRunToolCancels(t, op)
		})
	}
}

func TestCodexRunToolDerivedContextConcurrentStress(t *testing.T) {
	t.Parallel()
	const iterations = 32
	for iter := range iterations {
		unblock := make(chan struct{})
		hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-r.Context().Done():
			case <-unblock:
				w.WriteHeader(http.StatusServiceUnavailable)
			}
		}))

		op, _, call := newTestCodexCommOperation(t, hub.URL)
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(3)

		go func() {
			defer wg.Done()
			<-start
			_ = op.runToolResult(call)
		}()

		go func() {
			defer wg.Done()
			<-start
			for range 16 {
				ctx, release, ok := op.beginRunToolCall(call)
				if ok {
					_ = ctx.Err()
					release()
				}
				_ = op.liveRunCall(call)
			}
		}()

		go func() {
			defer wg.Done()
			<-start
			switch iter % 3 {
			case 0:
				op.admit("turn/completed", "turn", "")
			case 1:
				n := &codexNotification{}
				n.Turn.ID, n.Turn.Status = "turn", "completed"
				op.turnFinished(n)
			default:
				op.item("item/completed", &codexItem{
					ID:      "cli-stress",
					Type:    "commandExecution",
					Status:  "declined",
					Command: json.RawMessage(`"teamhub message send --content stress"`),
				})
			}
			close(unblock)
		}()

		close(start)
		wg.Wait()
		hub.Close()

		if op.streamCtx.Err() != nil {
			t.Fatalf("iter %d: parent streamCtx canceled unexpectedly: %v", iter, op.streamCtx.Err())
		}
		assertNoLeakedRunToolCancels(t, op)
		if _, _, ok := op.beginRunToolCall(call); ok {
			t.Fatalf("iter %d: beginRunToolCall succeeded after close/decline", iter)
		}
		if res := op.runToolResult(call); res.state != runcommunication.Denied {
			t.Fatalf("iter %d: post-trigger runToolResult = %q, want denied", iter, res.state)
		}
		assertNoLeakedRunToolCancels(t, op)
	}
}
