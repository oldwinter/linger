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
			defer releaseCall()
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
			var unblockOnce sync.Once
			releaseServer := func() { unblockOnce.Do(func() { close(unblock) }) }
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

			op, _, call := newTestCodexCommOperation(t, hub.URL)
			done := make(chan runToolResult, 1)
			workerJoined := false
			defer func() {
				op.cancelStream(nil)
				releaseServer()
				if !workerJoined {
					timer := time.NewTimer(5 * time.Second)
					defer timer.Stop()
					select {
					case <-done:
					case <-timer.C:
						t.Error("timed out joining in-flight runToolResult worker during cleanup")
					}
				}
				hub.Close()
			}()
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
				workerJoined = true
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
		func() {
			unblock := make(chan struct{})
			var unblockOnce sync.Once
			releaseServer := func() { unblockOnce.Do(func() { close(unblock) }) }
			hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				select {
				case <-r.Context().Done():
				case <-unblock:
					w.WriteHeader(http.StatusServiceUnavailable)
				}
			}))
			defer func() {
				releaseServer()
				hub.Close()
			}()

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
					_ = op.canDispatchRunTool(call)
					_ = op.liveRunCall(call)
				}
			}()

			go func() {
				defer wg.Done()
				<-start
				switch iter % 4 {
				case 0:
					op.admit("turn/completed", "turn", "")
				case 1:
					n := &codexNotification{}
					n.Turn.ID, n.Turn.Status = "turn", "completed"
					op.turnFinished(n)
				case 2:
					op.item("item/completed", &codexItem{
						ID:      "cli-stress",
						Type:    "commandExecution",
						Status:  "declined",
						Command: json.RawMessage(`"teamhub message send --content stress"`),
					})
				default:
					op.errorNotification(&codexNotification{Message: "fatal protocol error", WillRetry: false})
				}
				releaseServer()
			}()

			close(start)
			joined := make(chan struct{})
			go func() {
				wg.Wait()
				close(joined)
			}()
			timer := time.NewTimer(10 * time.Second)
			defer timer.Stop()
			select {
			case <-joined:
			case <-timer.C:
				op.cancelStream(nil)
				releaseServer()
				t.Fatalf("iter %d: timed out waiting for stress workers", iter)
			}

			if op.streamCtx.Err() != nil {
				t.Fatalf("iter %d: parent streamCtx canceled unexpectedly: %v", iter, op.streamCtx.Err())
			}
			assertNoLeakedRunToolCancels(t, op)
			if _, _, ok := op.beginRunToolCall(call); ok {
				t.Fatalf("iter %d: beginRunToolCall succeeded after close/decline", iter)
			}
			if op.canDispatchRunTool(call) {
				t.Fatalf("iter %d: canDispatchRunTool succeeded after close/decline", iter)
			}
			if res := op.runToolResult(call); res.state != runcommunication.Denied {
				t.Fatalf("iter %d: post-trigger runToolResult = %q, want denied", iter, res.state)
			}
			assertNoLeakedRunToolCancels(t, op)
		}()
	}
}

type blockingReviewRequester struct {
	entered chan func(json.RawMessage) error
}

func (r *blockingReviewRequester) Request(_ string, _ map[string]any, respond func(json.RawMessage) error) error {
	r.entered <- respond
	return nil
}
func (*blockingReviewRequester) Forget(string) {}

func TestCodexRunToolPermanentFenceOnFinishAndNonRetryFailure(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name               string
		expectRunToolClose bool
		trigger            func(*codexOperation)
	}{
		{
			name:               "non_retry_error_notification",
			expectRunToolClose: true,
			trigger: func(op *codexOperation) {
				op.errorNotification(&codexNotification{Message: "fatal protocol error", WillRetry: false})
			},
		},
		{
			name:               "timeout_failure_before_retirement",
			expectRunToolClose: true,
			trigger: func(op *codexOperation) {
				_ = op.timeoutFailure(CodexSemanticInactivityMarker, time.Second)
			},
		},
		{
			name:               "finish_retirement_fence",
			expectRunToolClose: true,
			trigger: func(op *codexOperation) {
				op.proc.mu.Lock()
				op.proc.confirmed = true
				op.proc.mu.Unlock()
				_ = op.finish(op.streamCtx, codexFailure{status: statusFailed, err: "disconnect"})
			},
		},
		{
			name:               "transport_dead_before_wait_turn_consumes_dead",
			expectRunToolClose: false,
			trigger: func(op *codexOperation) {
				op.proc.transport.fail(errCodexChildGone)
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
			transport := &codexTransport{pending: map[int64]*codexPending{}, dead: make(chan struct{})}
			proc := &codexProcess{threadID: "thread", transport: transport}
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

			call := codexRunCall{
				CallID:    "call-delayed-allow",
				ThreadID:  "thread",
				TurnID:    "turn",
				Tool:      "teamhub_run_reply",
				Arguments: json.RawMessage(`{"text":"Delayed answer"}`),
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
					t.Errorf("timed out joining runToolResult worker during cleanup")
				}
			}()

			var respond func(json.RawMessage) error
			select {
			case respond = <-requester.entered:
			case <-time.After(10 * time.Second):
				t.Fatal("timed out waiting for review entry")
			}

			tc.trigger(op)
			// Cleanup notices for the active turn must still pass op.admit while run tools are fenced.
			if !op.admit("item/completed", "turn", "") {
				t.Fatal("run-tool fence must preserve turn cleanup notice admission")
			}
			if op.streamCtx.Err() != nil {
				t.Fatalf("parent streamCtx should remain live during retirement, got %v", op.streamCtx.Err())
			}
			op.mu.Lock()
			closedFlag := op.runToolClosed
			op.mu.Unlock()
			if tc.expectRunToolClose && !closedFlag {
				t.Fatal("expected permanent runToolClosed fence to be set")
			}
			if op.runToolDenied.Load() {
				t.Fatal("fence/transport death must reject independently of runToolDenied")
			}
			if op.liveRunCall(call) || op.canDispatchRunTool(call) {
				t.Fatal("liveRunCall/canDispatchRunTool must reject once fenced or transport dead")
			}
			if _, _, ok := op.beginRunToolCall(call); ok {
				t.Fatal("beginRunToolCall must reject once fenced or transport dead")
			}

			// Deliver delayed Allow after fence/disconnect is active.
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
					t.Fatalf("delayed Allow after fence = %q, want denied", res.state)
				}
			case <-time.After(10 * time.Second):
				t.Fatal("timed out waiting for runToolResult")
			}

			// Queued caller arriving after the fence must also be rejected before transport.
			queued := call
			queued.CallID = "call-queued-after-fence"
			if res := op.runToolResult(queued); res.state != runcommunication.Denied {
				t.Fatalf("queued caller after fence = %q, want denied", res.state)
			}
			if hits.Load() != 0 {
				t.Fatalf("HTTP hits = %d, want 0", hits.Load())
			}
			if op.runWriteUncertain {
				t.Fatal("pre-transport fence rejection must not latch runWriteUncertain")
			}
			assertNoLeakedRunToolCancels(t, op)
		})
	}
}

func TestCodexRunToolClosedFenceAndTransportDeadIndependentOfDeniedLatch(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name    string
		trigger func(*codexOperation, *codexTransport)
	}{
		{
			name: "non_retry_error_sets_runToolClosed_without_denied_latch",
			trigger: func(op *codexOperation, _ *codexTransport) {
				op.errorNotification(&codexNotification{Message: "fatal", WillRetry: false})
			},
		},
		{
			name: "transport_dead_blocks_without_wait_turn_or_denied_latch",
			trigger: func(_ *codexOperation, tr *codexTransport) {
				tr.fail(errCodexChildGone)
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

			op, _, call := newTestCodexCommOperation(t, hub.URL)
			tr := &codexTransport{pending: map[int64]*codexPending{}, dead: make(chan struct{})}
			tr.setDeadHook(func() {
				if current := op.proc.currentOp(); current != nil {
					current.closeRunTools()
				}
			})
			op.proc.transport = tr

			// Register an active derived callCtx to confirm transport death / fence cancels it immediately.
			activeCtx, releaseActive, ok := op.beginRunToolCall(call)
			if !ok {
				t.Fatal("expected initial beginRunToolCall to succeed")
			}
			defer releaseActive()

			tc.trigger(op, tr)

			if !errors.Is(activeCtx.Err(), context.Canceled) {
				t.Fatalf("active callCtx err = %v, want context.Canceled", activeCtx.Err())
			}
			if op.streamCtx.Err() != nil {
				t.Fatalf("parent streamCtx must remain live, got %v", op.streamCtx.Err())
			}
			if op.runToolDenied.Load() {
				t.Fatal("runToolDenied must stay false before any tool refusal")
			}
			if op.liveRunCall(call) || op.canDispatchRunTool(call) {
				t.Fatal("liveRunCall/canDispatchRunTool must reject with runToolDenied=false")
			}
			if _, _, ok := op.beginRunToolCall(call); ok {
				t.Fatal("beginRunToolCall must reject with runToolDenied=false")
			}
			// Admission rejection returns Denied early without latching runToolDenied or hitting HTTP.
			if res := op.runToolResult(call); res.state != runcommunication.Denied {
				t.Fatalf("runToolResult = %q, want denied", res.state)
			}
			if op.runToolDenied.Load() {
				t.Fatal("admission rejection on closed fence must not require or latch runToolDenied")
			}
			if hits.Load() != 0 {
				t.Fatalf("HTTP hits = %d, want 0", hits.Load())
			}
			if !op.admit("item/completed", "turn", "") {
				t.Fatal("cleanup notices must still be admitted")
			}
			assertNoLeakedRunToolCancels(t, op)
		})
	}
}

func TestCodexRunToolPreHandoffCancelAvoidsUncertainLatch(t *testing.T) {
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
	// Verify op.runToolResult itself settles a pre-transport Denied outcome without latching runWriteUncertain.
	if res := op.runToolResult(call); res.state != runcommunication.Denied {
		t.Fatalf("runToolResult after pre-handoff decline = %q, want denied", res.state)
	}
	if hits.Load() != 0 {
		t.Fatalf("HTTP hits = %d, want 0", hits.Load())
	}
	if op.runWriteUncertain {
		t.Fatal("pre-handoff cancellation must not latch runWriteUncertain")
	}
	assertNoLeakedRunToolCancels(t, op)
}
