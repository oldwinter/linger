package native

import (
	"encoding/json"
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
