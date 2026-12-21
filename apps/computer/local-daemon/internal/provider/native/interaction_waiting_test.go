package native

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestHumanInteractionBridgeClassifiesMachineVsHumanWait(t *testing.T) {
	t.Parallel()

	emitted := make(chan Event, 8)
	bridge := NewHumanInteractionBridge(func(event Event) {
		emitted <- event
	})

	// 1. Pi automated stop_hook (kind="runtime_hook", hook="stop"):
	// keeps bridge.Waiting() true for silence timeout suspension, but
	// MUST NOT classify as WaitingForHuman().
	stopHook := NewBridgeStopHook(bridge, "pi", nil, nil)
	stopDone := make(chan StopHookDecision, 1)
	go func() {
		stopDone <- stopHook(context.Background(), StopHookRequest{Runtime: "pi"})
	}()

	var stopReq Event
	select {
	case stopReq = <-emitted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for stop_hook request")
	}
	if !bridge.Waiting() {
		t.Fatal("bridge.Waiting() = false while stop_hook is pending, want true")
	}
	if bridge.WaitingForHuman() {
		t.Fatal("bridge.WaitingForHuman() = true during automated Pi stop_hook, want false")
	}
	if !bridge.HasActiveMachineRequest() {
		t.Fatal("bridge.HasActiveMachineRequest() = false during automated Pi stop_hook, want true")
	}
	if err := bridge.Respond(stopReq.InvocationID, json.RawMessage(`{"action":"allow"}`)); err != nil {
		t.Fatalf("Respond(stop_hook) error = %v", err)
	}
	<-stopDone
	if bridge.Waiting() || bridge.WaitingForHuman() || bridge.HasActiveMachineRequest() {
		t.Fatal("bridge still reported pending state after stop_hook completed")
	}

	// 2. Machine permission_review vs escalated human approval (false -> true):
	reviewer := &permission.Reviewer{
		Requester:   bridge,
		Timeout:     5 * time.Second,
		Environment: permission.Environment{Workspace: t.TempDir()},
	}
	reviewDone := make(chan permission.Verdict, 1)
	go func() {
		reviewDone <- reviewer.Review(context.Background(), permission.Request{
			Action: permission.Action{
				Runtime: "claude",
				Surface: "shell",
				Tool:    "Bash",
				Command: "git push origin main",
			},
		})
	}()

	var reviewReq Event
	select {
	case reviewReq = <-emitted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for permission_review request")
	}
	if !bridge.Waiting() {
		t.Fatal("bridge.Waiting() = false while permission_review is pending, want true")
	}
	if bridge.WaitingForHuman() {
		t.Fatal("bridge.WaitingForHuman() = true during automated machine permission_review, want false")
	}
	if !bridge.HasActiveMachineRequest() {
		t.Fatal("bridge.HasActiveMachineRequest() = false during machine permission_review, want true")
	}

	// Escalate the pending review into human-waiting stage: transitions false -> true.
	if !bridge.MarkWaitingForHuman(reviewReq.InvocationID) {
		t.Fatal("MarkWaitingForHuman() = false for pending permission_review, want true")
	}
	if !bridge.WaitingForHuman() {
		t.Fatal("bridge.WaitingForHuman() = false after human escalation, want true")
	}
	if bridge.HasActiveMachineRequest() {
		t.Fatal("bridge.HasActiveMachineRequest() = true after human escalation, want false")
	}
	if err := bridge.Respond(reviewReq.InvocationID, json.RawMessage(`{"decision":"allow"}`)); err != nil {
		t.Fatalf("Respond(permission_review) error = %v", err)
	}
	verdict := <-reviewDone
	if verdict.Decision != permission.Allow {
		t.Fatalf("verdict = %+v, want Allow", verdict)
	}
	if bridge.WaitingForHuman() {
		t.Fatal("bridge.WaitingForHuman() = true after permission_review answered, want false")
	}

	// 3. Codex/Claude native_question waits for human (true), unless a
	// concurrent automated machine request is also in flight (false -> true).
	if err := bridge.Request("q-1", map[string]any{"kind": "native_question"}, nil); err != nil {
		t.Fatalf("Request(native_question) error = %v", err)
	}
	<-emitted
	if !bridge.WaitingForHuman() {
		t.Fatal("bridge.WaitingForHuman() = false during Codex/Claude native_question, want true")
	}

	// Concurrent automated stop_hook/review on same operation means active machine work remains.
	if err := bridge.Request("perm-concurrent", map[string]any{"kind": "permission_review"}, nil); err != nil {
		t.Fatalf("Request(permission_review) error = %v", err)
	}
	<-emitted
	if bridge.WaitingForHuman() {
		t.Fatal("bridge.WaitingForHuman() = true while a concurrent machine permission_review is in flight, want false")
	}
	if !bridge.HasActiveMachineRequest() {
		t.Fatal("bridge.HasActiveMachineRequest() = false with concurrent permission_review, want true")
	}

	// Once machine request completes, the lone native_question returns to WaitingForHuman() == true.
	if err := bridge.Respond("perm-concurrent", json.RawMessage(`{"decision":"allow"}`)); err != nil {
		t.Fatalf("Respond(perm-concurrent) error = %v", err)
	}
	if !bridge.WaitingForHuman() {
		t.Fatal("bridge.WaitingForHuman() = false once only native_question remains, want true")
	}
	if err := bridge.Respond("q-1", json.RawMessage(`{"decision":"submit"}`)); err != nil {
		t.Fatalf("Respond(q-1) error = %v", err)
	}
	if bridge.WaitingForHuman() {
		t.Fatal("bridge.WaitingForHuman() = true after native_question answered, want false")
	}
}
