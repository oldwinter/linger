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

type airlockTestSessionKey struct{}

func withTrustedAirlockSession(ctx context.Context, sessionID string) context.Context {
	return context.WithValue(ctx, airlockTestSessionKey{}, sessionID)
}

// TestActiveExecutingOperationCountPrivacyAirlockBlockingAnswerCancelAndTimeout
// verifies R3 P1-1 and R4 P1-1 under `go test -race` using a real
// LocalAiController + privacy.NewAirlockRoundTripper with a trusted
// SessionIDFunc (never client headers):
//  1. Session A 1 Airlock waiter + independent executing op B -> executing=1
//     (and sole op A blocked -> executing=0)
//  2. Session A 2 concurrent Airlock waiters + independent executing op B ->
//     executing=1 (strictly per-operation; never overflows to 0)
//  3. Unrelated session C Airlock waiter + independent executing op B ->
//     executing=1 (unrelated session never deducts op B)
//  4. Session A already waiting on HumanInteractionBridge AND blocked on
//     Airlock + independent executing op B -> executing=1 (no double deduction)
//  5. Answer (submit_decision), ctx cancellation, and timeout all cleanly
//     restore executing count via defer with zero leaked waiters.
func TestActiveExecutingOperationCountPrivacyAirlockBlockingAnswerCancelAndTimeout(t *testing.T) {
	t.Parallel()

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`)
	}))
	defer upstream.Close()

	ctrl := NewLocalAiController("comp-airlock-awake")
	ctrl.SetDecisionWaitTimeout(5 * time.Second)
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

	// Wire a real trusted SessionIDFunc matching production ExternalGatewayProxy
	// (which derives the vault session from request context, ignoring client headers).
	airlockCfg := *ctrl.AirlockConfig()
	airlockCfg.SessionIDFunc = func(r *http.Request) string {
		if r == nil {
			return ""
		}
		if sid, ok := r.Context().Value(airlockTestSessionKey{}).(string); ok && sid != "" {
			return sid
		}
		return ""
	}
	rt := privacy.NewAirlockRoundTripper(upstream.Client().Transport, airlockCfg)
	client := &http.Client{Transport: rt}

	pemBody := "-----BEGIN " + "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END " + "PRIVATE KEY-----"
	payload, _ := json.Marshal(map[string]any{
		"model":    "gpt-5",
		"messages": []map[string]any{{"role": "user", "content": pemBody}},
	})

	waitForSessionWaiters := func(t *testing.T, sessionID string, wantCount int) []string {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			waiters := ctrl.WaitingHumanDecisionSessions()
			if waiters[sessionID] >= wantCount {
				status, err := ctrl.Execute("airlock_status", nil)
				if err != nil {
					t.Fatalf("airlock_status: %v", err)
				}
				pending := status["pending_decisions"].([]LocalAiPendingDecision)
				var ids []string
				for _, p := range pending {
					if p.InFlight {
						ids = append(ids, p.DecisionID)
					}
				}
				if len(ids) >= wantCount {
					return ids
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for session %q to reach %d Airlock waiters (got %+v)", sessionID, wantCount, ctrl.WaitingHumanDecisionSessions())
		return nil
	}

	startAirlockRequest := func(ctx context.Context, sessionID string) <-chan int {
		done := make(chan int, 1)
		go func() {
			req, _ := http.NewRequestWithContext(
				withTrustedAirlockSession(ctx, sessionID),
				http.MethodPost,
				upstream.URL+"/v1/chat/completions",
				bytes.NewReader(payload),
			)
			req.Header.Set("Content-Type", "application/json")
			resp, err := client.Do(req)
			if err != nil {
				done <- -1
				return
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			done <- resp.StatusCode
		}()
		return done
	}

	// Start a real provider.Execution for op-a so Case 4 tests real
	// HumanInteractionBridge waiting + Airlock blocking simultaneously.
	opARunSpecCh := make(chan native.RunSpec, 1)
	opARelease := make(chan struct{})
	opAEmitCh := make(chan string, 4)
	opAExecutor := provider.Executor{
		NewBackend: func(string, native.Profile) (native.Runtime, error) {
			return &raceTestRuntime{runSpecCh: opARunSpecCh, releaseCh: opARelease}, nil
		},
	}
	opACtx, opACancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer opACancel()
	opAExecution, err := opAExecutor.Start(opACtx, provider.OperationSpec{
		OperationKind:     "run.start",
		Provider:          "codex",
		ExecutablePath:    "/bin/codex",
		WorkingDirectory:  t.TempDir(),
		TaskID:            "op-a-airlock-bridge",
		Prompt:            "hello",
		HumanInteractions: true,
		Timeout:           10 * time.Second,
	}, func(_ context.Context, event protocol.Event) error {
		var body struct {
			Type    string         `json:"type"`
			Request map[string]any `json:"request"`
		}
		if json.Unmarshal(event.Payload, &body) == nil && body.Type == "human_interaction.requested" {
			if reqID, _ := body.Request["request_id"].(string); reqID != "" {
				opAEmitCh <- reqID
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("opAExecutor.Start(op-a) error = %v", err)
	}
	var opARunSpec native.RunSpec
	select {
	case opARunSpec = <-opARunSpecCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for op-a backend start")
	}
	defer func() {
		close(opARelease)
		<-opAExecution.Result
	}()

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

	// Case 1a: Sole op A bound to trusted session "sess-a" blocks on Airlock -> executing=0.
	d.activeMu.Lock()
	d.activeOperations["op-a"] = &activeOperation{
		execution:        opAExecution,
		airlockSessionID: "sess-a",
	}
	d.activeMu.Unlock()

	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("before block: ActiveExecutingOperationCount() = %d, want 1", got)
	}

	reqACtx1, cancelA1 := context.WithCancel(context.Background())
	defer cancelA1()
	reqA1Done := startAirlockRequest(reqACtx1, "sess-a")
	idsA1 := waitForSessionWaiters(t, "sess-a", 1)
	if got := d.ActiveOperationCount(); got != 1 {
		t.Fatalf("sole op A blocked: ActiveOperationCount() = %d, want 1", got)
	}
	if got := d.ActiveExecutingOperationCount(); got != 0 {
		t.Fatalf("sole op A blocked: ActiveExecutingOperationCount() = %d, want 0", got)
	}
	if notifyCount.Load() == 0 {
		t.Fatal("expected human wait change hook to fire when Airlock waiter blocked")
	}

	// Case 1b: Session A (1 Airlock waiter) + independent executing op B -> executing=1.
	d.activeMu.Lock()
	d.activeOperations["op-b"] = &activeOperation{airlockSessionID: "sess-b"}
	d.activeMu.Unlock()
	if got := d.ActiveOperationCount(); got != 2 {
		t.Fatalf("case 1b: ActiveOperationCount() = %d, want 2", got)
	}
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("case 1b (sess-a 1 waiter + op-b): ActiveExecutingOperationCount() = %d, want 1", got)
	}

	// Case 2: Session A gets a 2nd concurrent Airlock waiter + independent executing op B -> executing MUST stay 1!
	reqACtx2, cancelA2 := context.WithCancel(context.Background())
	defer cancelA2()
	reqA2Done := startAirlockRequest(reqACtx2, "sess-a")
	_ = waitForSessionWaiters(t, "sess-a", 2)
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("case 2 (sess-a 2 concurrent waiters + op-b): ActiveExecutingOperationCount() = %d, want 1", got)
	}

	// Case 3: Unrelated session C blocks on Airlock + independent executing op B -> executing MUST stay 1!
	reqCCtx, cancelC := context.WithCancel(context.Background())
	defer cancelC()
	reqCDone := startAirlockRequest(reqCCtx, "sess-c")
	_ = waitForSessionWaiters(t, "sess-c", 1)
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("case 3 (unrelated sess-c waiter + op-b): ActiveExecutingOperationCount() = %d, want 1", got)
	}

	// Case 4: Session A ALSO waits on HumanInteractionBridge (native_question) while still
	// holding Airlock waiters on sess-a + independent executing op B -> executing MUST stay 1!
	if err := opARunSpec.HumanInteraction.Request("op-a-q-1", map[string]any{"kind": "native_question"}, nil); err != nil {
		t.Fatalf("Request(op-a-q-1) error = %v", err)
	}
	<-opAEmitCh
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("case 4 (op-a bridge + airlock + op-b): ActiveExecutingOperationCount() = %d, want 1", got)
	}

	// Answer op-a's native_question, cancel A2 and C, and approve A1 via submit_decision -> executing recovers to 2!
	if err := opAExecution.Respond(context.Background(), "op-a-q-1", json.RawMessage(`{"decision":"submit"}`)); err != nil {
		t.Fatalf("Respond(op-a-q-1) error = %v", err)
	}
	cancelA2()
	<-reqA2Done
	cancelC()
	<-reqCDone
	submitPayload, _ := json.Marshal(map[string]any{
		"decision_id": idsA1[0],
		"choice":      string(privacy.DecisionPseudonymizeAndSend),
	})
	if _, err := ctrl.Execute("submit_decision", submitPayload); err != nil {
		t.Fatalf("submit_decision error = %v", err)
	}
	if code := <-reqA1Done; code != http.StatusOK {
		t.Fatalf("approved request status = %d, want 200", code)
	}
	if got := d.ActiveExecutingOperationCount(); got != 2 {
		t.Fatalf("after resolving all waiters: ActiveExecutingOperationCount() = %d, want 2", got)
	}
	if waiters := ctrl.WaitingHumanDecisionSessions(); len(waiters) != 0 {
		t.Fatalf("leaked waiters after resolution: %+v", waiters)
	}

	// Case 3b: Unrelated session C alone while ONLY op B (unbound airlockSessionID="") is running -> executing=1.
	d.activeMu.Lock()
	delete(d.activeOperations, "op-a")
	d.activeOperations["op-b"].airlockSessionID = ""
	d.activeMu.Unlock()
	reqCCtx2, cancelC2 := context.WithCancel(context.Background())
	reqCDone2 := startAirlockRequest(reqCCtx2, "sess-c")
	_ = waitForSessionWaiters(t, "sess-c", 1)
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("case 3b (unrelated sess-c + unbound op-b): ActiveExecutingOperationCount() = %d, want 1", got)
	}
	cancelC2()
	<-reqCDone2
	if waiters := ctrl.WaitingHumanDecisionSessions(); len(waiters) != 0 {
		t.Fatalf("leaked waiters after sess-c cancel: %+v", waiters)
	}

	// Case 5a: Context cancellation path on bound sole op -> drops to 0 while blocked, recovers to 1 on cancel.
	d.activeMu.Lock()
	d.activeOperations["op-b"].airlockSessionID = "sess-cancel"
	d.activeMu.Unlock()
	cancelCtx, cancelReq := context.WithCancel(context.Background())
	cancelDone := startAirlockRequest(cancelCtx, "sess-cancel")
	_ = waitForSessionWaiters(t, "sess-cancel", 1)
	if got := d.ActiveExecutingOperationCount(); got != 0 {
		t.Fatalf("during cancel-path Airlock block: ActiveExecutingOperationCount() = %d, want 0", got)
	}
	cancelReq()
	<-cancelDone
	if got := d.ActiveExecutingOperationCount(); got != 1 {
		t.Fatalf("after cancel: ActiveExecutingOperationCount() = %d, want 1", got)
	}
	if waiters := ctrl.WaitingHumanDecisionSessions(); len(waiters) != 0 {
		t.Fatalf("leaked waiters after cancel: %+v", waiters)
	}

	// Case 5b: Timeout path on bound sole op -> drops to 0 while blocked, recovers to 1 after timeout.
	d.activeMu.Lock()
	d.activeOperations["op-b"].airlockSessionID = "sess-timeout"
	d.activeMu.Unlock()
	ctrl.SetDecisionWaitTimeout(120 * time.Millisecond)
	timeoutDone := startAirlockRequest(context.Background(), "sess-timeout")
	_ = waitForSessionWaiters(t, "sess-timeout", 1)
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
