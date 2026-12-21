package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestActiveExecutingOperationCountExcludesWaitingForHuman(t *testing.T) {
	t.Parallel()

	d := &Daemon{
		activeOperations: make(map[string]*activeOperation),
	}

	var op1Waiting atomic.Bool
	op1Waiting.Store(true)

	// 1. Single operation waiting for human approval -> total active=1, executing=0.
	d.activeOperations["op-approval"] = &activeOperation{
		waitingForHuman: op1Waiting.Load,
	}
	if got := d.ActiveOperationCount(); got != 1 {
		t.Fatalf("ActiveOperationCount() = %d, want 1", got)
	}
	if got := d.ActiveExecutingOperationCount(); got != 0 {
		t.Fatalf("ActiveExecutingOperationCount() = %d, want 0 when sole operation waits for human", got)
	}

	// 2. Concurrent 1 waiting + 1 executing -> total active=2, executing=1.
	d.activeOperations["op-running"] = &activeOperation{}
	if got := d.ActiveOperationCount(); got != 2 {
		t.Fatalf("ActiveOperationCount() = %d, want 2", got)
	}
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("ActiveExecutingOperationCount() = %d, want 1", got)
	}

	// 3. Executing operation completes while waiting operation remains -> executing=0.
	delete(d.activeOperations, "op-running")
	if got := d.ActiveOperationCount(); got != 1 {
		t.Fatalf("ActiveOperationCount() = %d, want 1", got)
	}
	if got := d.ActiveExecutingOperationCount(); got != 0 {
		t.Fatalf("ActiveExecutingOperationCount() = %d, want 0 after executing finishes", got)
	}

	// 4. Waiting operation resumes execution after approval -> executing=1.
	op1Waiting.Store(false)
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("ActiveExecutingOperationCount() = %d, want 1 after human approves", got)
	}
}

type raceTestRuntime struct {
	runSpecCh chan native.RunSpec
	releaseCh chan struct{}
}

func (r *raceTestRuntime) Start(_ context.Context, _ string, spec native.RunSpec) (*native.Run, error) {
	events := make(chan native.Event)
	outcome := make(chan native.Outcome, 1)
	r.runSpecCh <- spec
	go func() {
		<-r.releaseCh
		close(events)
		outcome <- native.Outcome{Status: "completed", Output: "ok"}
		close(outcome)
	}()
	return &native.Run{Events: events, Outcome: outcome}, nil
}

// TestActiveExecutingOperationCountRealExecutorRaceWithPermissionReview reproduces
// P1-B & P1-C under `go test -race` using a real provider.Executor.Start with
// PermissionReview, HumanInteractions, and StopHook enabled while concurrently
// sampling Daemon.ActiveExecutingOperationCount().
func TestActiveExecutingOperationCountRealExecutorRaceWithPermissionReview(t *testing.T) {
	t.Parallel()

	d := &Daemon{
		activeOperations: make(map[string]*activeOperation),
	}

	runSpecCh := make(chan native.RunSpec, 1)
	releaseCh := make(chan struct{})
	emittedReqCh := make(chan string, 8)

	executor := provider.Executor{
		NewBackend: func(string, native.Profile) (native.Runtime, error) {
			return &raceTestRuntime{runSpecCh: runSpecCh, releaseCh: releaseCh}, nil
		},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Start real Claude Executor.Start with PermissionReview + HumanInteractions + StopHook.
	execution, err := executor.Start(ctx, provider.OperationSpec{
		OperationKind:     "run.start",
		Provider:          "claude",
		ExecutablePath:    "/bin/claude",
		WorkingDirectory:  t.TempDir(),
		TaskID:            "race-op-1",
		Prompt:            "hello",
		PermissionReview:  true,
		HumanInteractions: true,
		StopHook:          true,
		Timeout:           10 * time.Second,
	}, func(_ context.Context, event protocol.Event) error {
		var body struct {
			Type    string         `json:"type"`
			Request map[string]any `json:"request"`
		}
		if json.Unmarshal(event.Payload, &body) == nil && body.Type == "human_interaction.requested" {
			if reqID, _ := body.Request["request_id"].(string); reqID != "" {
				emittedReqCh <- reqID
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("executor.Start() error = %v", err)
	}

	// Register execution immediately so concurrent sampling races directly with
	// Executor.Start setting execution.interactions inside its goroutine.
	d.activeMu.Lock()
	d.activeOperations["race-op-1"] = &activeOperation{execution: execution}
	d.activeMu.Unlock()

	// Spawn concurrent samplers hammering ActiveExecutingOperationCount() + WaitingForHuman().
	stopSampling := make(chan struct{})
	var samplerWG sync.WaitGroup
	for range 4 {
		samplerWG.Add(1)
		go func() {
			defer samplerWG.Done()
			for {
				select {
				case <-stopSampling:
					return
				default:
					_ = d.ActiveExecutingOperationCount()
					_ = execution.WaitingForHuman()
					_ = execution.HasActiveMachineInteraction()
				}
			}
		}()
	}

	var runSpec native.RunSpec
	select {
	case runSpec = <-runSpecCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for real Executor.Start to invoke backend")
	}

	// 1. Automated StopHook must keep executing count at 1 (not waiting for human).
	if runSpec.StopHook == nil {
		t.Fatal("expected Executor.Start to wire StopHook")
	}
	stopDone := make(chan native.StopHookDecision, 1)
	go func() {
		stopDone <- runSpec.StopHook(ctx, native.StopHookRequest{Runtime: "pi"})
	}()
	stopReqID := <-emittedReqCh
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("ActiveExecutingOperationCount() during StopHook = %d, want 1", got)
	}
	if err := execution.Respond(ctx, stopReqID, json.RawMessage(`{"action":"allow"}`)); err != nil {
		t.Fatalf("Respond(stop_hook) error = %v", err)
	}
	<-stopDone

	// 2. Machine permission review must keep executing count at 1 until escalated to human.
	if runSpec.PermissionReviewer == nil {
		t.Fatal("expected Executor.Start to wire PermissionReviewer")
	}
	reviewDone := make(chan permission.Verdict, 1)
	go func() {
		reviewDone <- runSpec.PermissionReviewer.Review(ctx, permission.Request{
			Action: permission.Action{
				Runtime: "claude",
				Surface: "shell",
				Tool:    "Bash",
				Command: "git push origin main",
			},
		})
	}()
	reviewReqID := <-emittedReqCh
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("ActiveExecutingOperationCount() during machine permission_review = %d, want 1", got)
	}
	if err := execution.Respond(ctx, reviewReqID, json.RawMessage(`{"decision":"allow"}`)); err != nil {
		t.Fatalf("Respond(permission_review) error = %v", err)
	}
	<-reviewDone

	// 3. Human native_question must drop executing count to 0 while sole op waits on human.
	if runSpec.HumanInteraction == nil {
		t.Fatal("expected Executor.Start to wire HumanInteraction")
	}
	if err := runSpec.HumanInteraction.Request("human-q-1", map[string]any{"kind": "native_question"}, nil); err != nil {
		t.Fatalf("Request(native_question) error = %v", err)
	}
	<-emittedReqCh
	if got := d.ActiveExecutingOperationCount(); got != 0 {
		t.Fatalf("ActiveExecutingOperationCount() during human native_question = %d, want 0", got)
	}
	if err := execution.Respond(ctx, "human-q-1", json.RawMessage(`{"decision":"submit"}`)); err != nil {
		t.Fatalf("Respond(native_question) error = %v", err)
	}
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("ActiveExecutingOperationCount() after human answered = %d, want 1", got)
	}

	close(releaseCh)
	<-execution.Result
	close(stopSampling)
	samplerWG.Wait()
}

// TestActiveExecutingOperationCountPrivacyAirlockBlockingAnswerCancelAndTimeout
// verifies R3 P1-1 under `go test -race` using a real LocalAiController +
// privacy.NewAirlockRoundTripper blocking on human approval:
//   - sole op blocked (bound lease or unbound direct session) -> executing=0
//   - concurrent 1 blocked + 1 actively executing -> executing=1
//   - answer (submit_decision), ctx cancellation, and timeout all cleanly
//     restore executing count via defer with zero leaked waiters.
func TestActiveExecutingOperationCountPrivacyAirlockBlockingAnswerCancelAndTimeout(t *testing.T) {
	t.Parallel()

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`)
	}))
	defer upstream.Close()

	ctrl := NewLocalAiController("comp-airlock-awake")
	ctrl.SetDecisionWaitTimeout(3 * time.Second)
	d := &Daemon{
		activeOperations: make(map[string]*activeOperation),
		localAiControl:   ctrl,
	}
	ctrl.SetHasActiveOperation(func() bool {
		return d.ActiveOperationCount() > 0
	})
	var notifyCount atomic.Int32
	d.SetHumanWaitChangeHook(func() {
		notifyCount.Add(1)
	})

	rt := privacy.NewAirlockRoundTripper(upstream.Client().Transport, *ctrl.AirlockConfig())
	client := &http.Client{Transport: rt}

	pemBody := "-----BEGIN " + "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END " + "PRIVATE KEY-----"
	payload, _ := json.Marshal(map[string]any{
		"model":    "gpt-5",
		"messages": []map[string]any{{"role": "user", "content": pemBody}},
	})

	waitForPending := func(t *testing.T) string {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			status, err := ctrl.Execute("airlock_status", nil)
			if err != nil {
				t.Fatalf("airlock_status: %v", err)
			}
			pending := status["pending_decisions"].([]LocalAiPendingDecision)
			for i := len(pending) - 1; i >= 0; i-- {
				if pending[i].InFlight {
					return pending[i].DecisionID
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("timed out waiting for in-flight Privacy Airlock pending decision")
		return ""
	}

	// Start concurrent race samplers hammering ActiveExecutingOperationCount().
	stopSampling := make(chan struct{})
	var samplerWG sync.WaitGroup
	for range 4 {
		samplerWG.Add(1)
		go func() {
			defer samplerWG.Done()
			for {
				select {
				case <-stopSampling:
					return
				default:
					_ = d.ActiveExecutingOperationCount()
					_ = ctrl.WaitingHumanDecisionSessions()
				}
			}
		}()
	}
	defer func() {
		close(stopSampling)
		samplerWG.Wait()
	}()

	// 1. Sole registered operation bound to lease session blocks on Privacy Airlock -> executing=0.
	d.activeMu.Lock()
	d.activeOperations["op-airlock"] = &activeOperation{airlockSessionID: "extgw-op-lease-1"}
	d.activeMu.Unlock()

	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("before block: ActiveExecutingOperationCount() = %d, want 1", got)
	}

	ansDone := make(chan int, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(privacy.HeaderSessionID, "extgw-op-lease-1")
		resp, err := client.Do(req)
		if err != nil {
			ansDone <- -1
			return
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		ansDone <- resp.StatusCode
	}()

	decisionID := waitForPending(t)
	if got := d.ActiveOperationCount(); got != 1 {
		t.Fatalf("during block: ActiveOperationCount() = %d, want 1", got)
	}
	if got := d.ActiveExecutingOperationCount(); got != 0 {
		t.Fatalf("during block (sole op): ActiveExecutingOperationCount() = %d, want 0", got)
	}
	if notifyCount.Load() == 0 {
		t.Fatal("expected human wait change hook to fire when Airlock waiter blocked")
	}

	// 2. Concurrent 1 blocked + 1 actively executing -> executing=1.
	d.activeMu.Lock()
	d.activeOperations["op-parallel"] = &activeOperation{}
	d.activeMu.Unlock()
	if got := d.ActiveOperationCount(); got != 2 {
		t.Fatalf("with parallel op: ActiveOperationCount() = %d, want 2", got)
	}
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("with parallel op + 1 Airlock block: ActiveExecutingOperationCount() = %d, want 1", got)
	}

	// 3. Owner submits decision -> request resumes and executing count recovers to 2.
	submitPayload, _ := json.Marshal(map[string]any{
		"decision_id": decisionID,
		"choice":      string(privacy.DecisionPseudonymizeAndSend),
	})
	if _, err := ctrl.Execute("submit_decision", submitPayload); err != nil {
		t.Fatalf("submit_decision error = %v", err)
	}
	if code := <-ansDone; code != http.StatusOK {
		t.Fatalf("resumed request status = %d, want 200", code)
	}
	if got := d.ActiveExecutingOperationCount(); got != 2 {
		t.Fatalf("after approval answer: ActiveExecutingOperationCount() = %d, want 2", got)
	}

	// Remove parallel op; leave sole op without airlockSessionID to test unbound direct Airlock session.
	d.activeMu.Lock()
	delete(d.activeOperations, "op-parallel")
	d.activeOperations["op-airlock"].airlockSessionID = ""
	d.activeMu.Unlock()

	// 4. Context cancellation path -> executing drops to 0 while blocked, recovers to 1 on cancel.
	cancelCtx, cancelReq := context.WithCancel(context.Background())
	cancelDone := make(chan error, 1)
	go func() {
		req, _ := http.NewRequestWithContext(cancelCtx, http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(privacy.HeaderSessionID, "direct-unbound-session")
		resp, err := client.Do(req)
		if resp != nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
		}
		cancelDone <- err
	}()

	_ = waitForPending(t)
	if got := d.ActiveExecutingOperationCount(); got != 0 {
		t.Fatalf("during unbound Airlock block: ActiveExecutingOperationCount() = %d, want 0", got)
	}
	cancelReq()
	<-cancelDone
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("after cancel: ActiveExecutingOperationCount() = %d, want 1", got)
	}
	if waiters := ctrl.WaitingHumanDecisionSessions(); len(waiters) != 0 {
		t.Fatalf("leaked waiters after cancel: %+v", waiters)
	}

	// 5. Timeout path -> executing drops to 0 while blocked, recovers to 1 after timeout.
	ctrl.SetDecisionWaitTimeout(120 * time.Millisecond)
	timeoutDone := make(chan int, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(privacy.HeaderSessionID, "timeout-session")
		resp, err := client.Do(req)
		if err != nil {
			timeoutDone <- -1
			return
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		timeoutDone <- resp.StatusCode
	}()

	_ = waitForPending(t)
	if got := d.ActiveExecutingOperationCount(); got != 0 {
		t.Fatalf("during timeout Airlock block: ActiveExecutingOperationCount() = %d, want 0", got)
	}
	if code := <-timeoutDone; code != http.StatusForbidden {
		t.Fatalf("timed-out Airlock request status = %d, want 403", code)
	}
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("after timeout: ActiveExecutingOperationCount() = %d, want 1", got)
	}
	if waiters := ctrl.WaitingHumanDecisionSessions(); len(waiters) != 0 {
		t.Fatalf("leaked waiters after timeout: %+v", waiters)
	}
}
