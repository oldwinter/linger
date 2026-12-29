//go:build formal_trace

package native

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
)

func (h *formalTraceHarness) tryPopToolCallEvent() (Event, bool) {
	for {
		select {
		case q := <-h.op.queue:
			if q.event.Kind == EventToolCall {
				return q.event, true
			}
		default:
			return Event{}, false
		}
	}
}

func (h *formalTraceHarness) drainToolOutputIfAny() {
	for {
		select {
		case q := <-h.op.queue:
			if q.event.Kind == EventToolOutput {
				return
			}
		default:
			return
		}
	}
}

func (h *formalTraceHarness) observedCallDigest(call codexRunCall, act string) string {
	if act != "write" {
		return "none"
	}
	if req, ok := call.request(); ok {
		if raw, err := json.Marshal(req); err == nil {
			sum := sha256.Sum256(raw)
			if label, found := h.digestByCanonicalHex[hex.EncodeToString(sum[:])]; found {
				return label
			}
		}
	}
	// Invalid write payload still carries a canonical digest slot ("d1") for CallAdmit.
	return "d1"
}

func (h *formalTraceHarness) runCall(p callPlan) runToolResult {
	h.nextCallSeq++
	call := codexRunCall{
		CallID: fmt.Sprintf("call-%d", h.nextCallSeq), ThreadID: formalTraceThreadID,
		TurnID: formalTraceTurnID, Tool: p.tool, Arguments: json.RawMessage(p.arguments),
	}
	rawAction := runAction(call.Tool)
	stepAction := "write"
	if rawAction == "status" {
		stepAction = "status"
	}
	_, reqValid := call.request()
	callDigest := h.observedCallDigest(call, stepAction)

	h.srvMu.Lock()
	h.activePlan = p
	h.srvMu.Unlock()

	preCall := h.captureSnapshot()

	// Optionally pre-fill op.queue so real op.emit(EventToolCall) hits queue
	// overflow and calls op.cancelStream(errCodexEventOverflow) between L138 and L189.
	if p.overflowQueueOnAdmit {
		h.op.streamMu.Lock()
		for len(h.op.queue) < cap(h.op.queue) {
			h.op.queue <- &queuedCodexEvent{event: Event{Kind: EventStatus, Status: "working"}, bytes: 1}
			h.op.queuedBytes++
		}
		h.op.streamMu.Unlock()
	}

	done := make(chan runToolResult, 1)
	go func() {
		sendWithin(done, h.op.runToolResult(call), formalChanTimeout)
	}()

	var reviewCh <-chan formalReviewEntry
	if h.requester != nil {
		reviewCh = h.requester.entered
	}

	// Wait strictly on real runtime signals: Requester.Request, httptest arrival, or runToolResult return.
	timer := time.NewTimer(formalChanTimeout)
	defer timer.Stop()
	select {
	case entry := <-reviewCh:
		if ev, ok := h.tryPopToolCallEvent(); !ok || ev.Kind != EventToolCall {
			h.t.Fatal("expected EventToolCall before Requester.Request")
		}
		h.recordAdmit(stepAction, callDigest, preCall)
		h.callPhase = "reviewing"
		h.record("ExecStartReview", "", "", nil, "")
		return h.observeReviewing(p, call, entry, done)

	case arr := <-h.httpArrived:
		if ev, ok := h.tryPopToolCallEvent(); !ok || ev.Kind != EventToolCall {
			h.t.Fatal("expected EventToolCall before HTTP request")
		}
		h.recordAdmit(stepAction, callDigest, preCall)
		h.callPhase = "post_review"
		h.recordAtSnapshot("ExecStandardToPostCheck", "", "", nil, "", preCall)
		return h.observeHTTPDispatched(p, arr, done)

	case res := <-done:
		_, emittedCall := h.tryPopToolCallEvent()
		h.drainToolOutputIfAny()
		if !emittedCall && res.state == runcommunication.Unknown && h.op.streamCtx.Err() != nil {
			// Real op.emit(EventToolCall) overflowed op.queue and cancelled streamCtx
			// between L138 (liveRunCall) and L189 (reviewer.Review -> reviewer.go:315).
			h.callCount++
			h.writesAtCallStart, h.receiptsAtCallStart = preCall.writes, preCall.receipts
			h.callPhase, h.callAction, h.callDigest = "admitted", stepAction, callDigest
			h.lastResult, h.lastResultAction, h.lastWriteDigest = "none", "none", "none"
			h.steps = append(h.steps, formalTraceStep{
				Action: "CallAdmit", StepAction: stepAction, Digest: callDigest,
				ReviewMode: h.reviewMode, GateLive: true, StreamCancelled: false,
				GrantState: h.grantState, RenewCount: h.renewCount,
				SlotDigest: h.slot(), InflightWriteDigest: h.inflightWriteDigest,
				RunToolDenied: preCall.denied, RunWriteUncertain: preCall.uncertain,
				UnrelatedDeclineSeen: h.unrelatedDeclineSeen,
				CallCount:            h.callCount, CallPhase: "admitted", CallAction: stepAction, CallDigest: callDigest,
				HTTPWritePosts: preCall.writes, HTTPReceiptPosts: preCall.receipts,
				ReviewCount: preCall.reviews, WritesAtCallStart: preCall.writes, ReceiptsAtCallStart: preCall.receipts,
				LastResult: "none", LastResultAction: "none", LastWriteDigest: "none",
			})
			h.record("StreamCancel", "", "", nil, "")
			h.settleIdleFromResult(res, stepAction, callDigest, "ExecReviewCtxCancelled")
			return res
		}
		if !emittedCall {
			if res.state != runcommunication.Denied {
				h.t.Fatalf("gate-closed rejection expected Denied, got %+v", res)
			}
			h.callCount++
			h.writesAtCallStart, h.receiptsAtCallStart = preCall.writes, preCall.receipts
			h.lastResult, h.lastResultAction, h.lastWriteDigest = "gate_rejected", stepAction, "none"
			h.record("CallRejectedGateClosed", stepAction, "", nil, "")
			return res
		}
		h.recordAdmit(stepAction, callDigest, preCall)
		switch {
		case res.state == runcommunication.Unknown && stepAction == "write" && preCall.uncertain:
			h.settleIdleFromResult(res, stepAction, callDigest, "ExecBlockUncertainWrite")
		case res.state == runcommunication.Denied && preCall.denied:
			h.settleIdleFromResult(res, stepAction, callDigest, "ExecRejectDeniedLatch")
		case res.state == runcommunication.Denied && !preCall.denied && !reqValid:
			h.settleIdleFromResult(res, stepAction, callDigest, "ExecRejectInvalidPayload")
		case res.state == runcommunication.Denied && h.reviewMode == "standard":
			h.callPhase = "post_review"
			h.recordAtSnapshot("ExecStandardToPostCheck", "", "", nil, "", preCall)
			if !h.op.liveRunCall(call) || preCall.denied {
				h.settleIdleFromResult(res, stepAction, callDigest, "PostCheckRejectGateOrDenied")
			} else {
				h.settleIdleFromResult(res, stepAction, callDigest, "ClientRejectGrantInvalid")
			}
		default:
			h.t.Fatalf("unclassified early return: res=%+v mode=%s denied=%v uncert=%v valid=%v",
				res, h.reviewMode, preCall.denied, preCall.uncertain, reqValid)
		}
		return res

	case <-timer.C:
		h.t.Fatalf("timed out waiting for call %s progress", call.CallID)
		return runToolResult{}
	}
}

func (h *formalTraceHarness) recordAdmit(stepAction, callDigest string, preCall runtimeSnapshot) {
	h.callCount++
	h.callPhase, h.callAction, h.callDigest = "admitted", stepAction, callDigest
	h.writesAtCallStart, h.receiptsAtCallStart = preCall.writes, preCall.receipts
	h.lastResult, h.lastResultAction, h.lastWriteDigest = "none", "none", "none"
	h.recordAtSnapshot("CallAdmit", stepAction, callDigest, nil, "", preCall)
}

func (h *formalTraceHarness) settleIdleFromResult(res runToolResult, stepAction, callDigest, actionName string) {
	h.callPhase, h.callAction, h.callDigest = "idle", "none", "none"
	h.lastResultAction = stepAction
	if stepAction == "write" {
		h.lastWriteDigest = callDigest
	} else {
		h.lastWriteDigest = "none"
	}
	switch {
	case res.state == runcommunication.Confirmed:
		h.lastResult = "confirmed"
	case res.state == runcommunication.Denied && res.needsApproval:
		h.lastResult = "needs_approval"
	case res.state == runcommunication.Denied:
		h.lastResult = "denied"
	case res.state == runcommunication.Conflict:
		h.lastResult = "conflict"
	default:
		h.lastResult = "unknown"
	}
	h.record(actionName, "", "", nil, "")
}

func (h *formalTraceHarness) observeReviewing(p callPlan, call codexRunCall, entry formalReviewEntry, done <-chan runToolResult) runToolResult {
	stepAction, callDigest := h.callAction, h.callDigest
	if p.reviewHold != nil {
		p.reviewHold(h)
	}
	if p.reviewVerdict == "" || h.op.streamCtx.Err() != nil {
		_ = recvWithin(h.t, h.requester.forgotten, "Reviewer.Forget on timeout or stream cancel")
		res := recvWithin(h.t, done, "runToolResult after review timeout/cancel")
		h.drainToolOutputIfAny()
		if res.state != runcommunication.Unknown {
			h.t.Fatalf("expected Unknown after review Forget, got %+v", res)
		}
		h.settleIdleFromResult(res, stepAction, callDigest, "ReviewResolveUnavailable")
		return res
	}

	preResolve := h.captureSnapshot()
	verdict := permission.Verdict{Decision: p.reviewVerdict, Message: string(p.reviewVerdict)}
	raw, err := json.Marshal(verdict)
	if err != nil {
		h.t.Fatalf("marshal verdict: %v", err)
	}
	if err := entry.respond(raw); err != nil {
		h.t.Fatalf("respond verdict: %v", err)
	}

	if verdict.Decision != permission.Allow {
		res := recvWithin(h.t, done, "runToolResult after non-Allow verdict")
		h.drainToolOutputIfAny()
		switch {
		case res.state == runcommunication.Denied && res.needsApproval:
			h.settleIdleFromResult(res, stepAction, callDigest, "ReviewResolveNeedsApproval")
		case res.state == runcommunication.Denied:
			h.settleIdleFromResult(res, stepAction, callDigest, "ReviewResolveDeny")
		default:
			h.settleIdleFromResult(res, stepAction, callDigest, "ReviewResolveUnavailable")
		}
		return res
	}

	// Observed Allow -> transition to post_review, then observe real HTTP dispatch vs post-check rejection.
	h.callPhase = "post_review"
	h.recordAtSnapshot("ReviewResolveAllow", "", "", nil, "", preResolve)

	timer := time.NewTimer(formalChanTimeout)
	defer timer.Stop()
	select {
	case arr := <-h.httpArrived:
		return h.observeHTTPDispatched(p, arr, done)
	case res := <-done:
		h.drainToolOutputIfAny()
		if res.state != runcommunication.Denied {
			h.t.Fatalf("post-review rejection expected Denied, got %+v", res)
		}
		if !h.op.liveRunCall(call) || preResolve.denied {
			h.settleIdleFromResult(res, stepAction, callDigest, "PostCheckRejectGateOrDenied")
		} else {
			h.settleIdleFromResult(res, stepAction, callDigest, "ClientRejectGrantInvalid")
		}
		return res
	case <-timer.C:
		h.t.Fatal("timed out waiting for HTTP arrival or post-review rejection")
		return runToolResult{}
	}
}

func (h *formalTraceHarness) observeHTTPDispatched(p callPlan, arr formalHTTPArrival, done <-chan runToolResult) runToolResult {
	stepAction, callDigest := h.callAction, h.callDigest
	if arr.kind == "write" {
		h.callPhase = "write_inflight"
	} else {
		h.callPhase = "status_inflight"
	}
	h.record("ClientSendHttp", "", "", nil, "")

	if p.inFlight != nil {
		p.inFlight(h)
	}
	close(arr.unblock)
	obs := recvWithin(h.t, arr.done, "TeamHub HTTP handler completion")

	if obs.kind == "status" {
		res := recvWithin(h.t, done, "runToolResult after status HTTP")
		h.drainToolOutputIfAny()
		switch res.state {
		case runcommunication.Confirmed:
			h.settleIdleFromResult(res, "status", "none", "StatusHttpConfirmed")
		case runcommunication.Denied:
			h.settleIdleFromResult(res, "status", "none", "StatusHttpDenied")
		case runcommunication.Conflict:
			h.callPhase, h.callAction, h.callDigest = "idle", "none", "none"
			h.lastResult, h.lastResultAction, h.lastWriteDigest = "conflict", "status", "none"
			h.record("StatusHttpNonConfirm", "", "", nil, "conflict")
		default:
			h.callPhase, h.callAction, h.callDigest = "idle", "none", "none"
			h.lastResult, h.lastResultAction, h.lastWriteDigest = "unknown", "status", "none"
			h.record("StatusHttpNonConfirm", "", "", nil, "unknown")
		}
		return res
	}

	// Write HTTP finished on server; observe whether Client.Execute settles directly
	// or issues a real digest-bound receipt HTTP POST.
	timer := time.NewTimer(formalChanTimeout)
	defer timer.Stop()
	select {
	case recArr := <-h.httpArrived:
		if recArr.kind != "receipt" {
			h.t.Fatalf("expected receipt HTTP POST, got %q", recArr.kind)
		}
		committed := obs.committed
		if !committed && obs.slotAfter == "none" {
			h.inflightWriteDigest = callDigest
		} else if committed {
			h.inflightWriteDigest = "none"
		}
		// Record WriteHttpUncertain using the receipt count immediately prior to recArr,
		// then ReceiptSendHttp with the live counter after recArr arrived.
		preReceipt := h.captureSnapshot()
		preReceipt.receipts = int(h.httpReceipts.Load()) - 1
		h.callPhase = "write_receipt_check"
		h.recordAtSnapshot("WriteHttpUncertain", "", "", &committed, "", preReceipt)
		h.callPhase = "receipt_inflight"
		h.record("ReceiptSendHttp", "", "", nil, "")

		if p.receiptFn != nil {
			p.receiptFn(h)
		}
		close(recArr.unblock)
		recObs := recvWithin(h.t, recArr.done, "TeamHub receipt handler completion")
		res := recvWithin(h.t, done, "runToolResult after receipt HTTP")
		h.drainToolOutputIfAny()

		if res.state == runcommunication.Confirmed {
			h.settleIdleFromResult(res, stepAction, callDigest, "ReceiptHttpConfirmed")
		} else if recObs.slotBefore != recObs.reqDigestLabel {
			h.settleIdleFromResult(res, stepAction, callDigest, "ReceiptHttpMismatchOrEmpty")
		} else {
			h.settleIdleFromResult(res, stepAction, callDigest, "ReceiptHttpTransportError")
		}
		return res

	case res := <-done:
		h.drainToolOutputIfAny()
		switch res.state {
		case runcommunication.Confirmed:
			if h.inflightWriteDigest == callDigest {
				h.inflightWriteDigest = "none"
			}
			h.settleIdleFromResult(res, stepAction, callDigest, "WriteHttpConfirmed")
		case runcommunication.Denied:
			h.settleIdleFromResult(res, stepAction, callDigest, "WriteHttpDenied")
		case runcommunication.Conflict:
			h.settleIdleFromResult(res, stepAction, callDigest, "WriteHttpConflict")
		default:
			committed := obs.committed
			if !committed && obs.slotAfter == "none" {
				h.inflightWriteDigest = callDigest
			} else if committed {
				h.inflightWriteDigest = "none"
			}
			h.callPhase = "write_receipt_check"
			h.record("WriteHttpUncertain", "", "", &committed, "")
			h.settleIdleFromResult(res, stepAction, callDigest, "ReceiptSkipInvalidCtxOrGrant")
		}
		return res

	case <-timer.C:
		h.t.Fatal("timed out waiting for receipt HTTP arrival or write completion")
		return runToolResult{}
	}
}

func wCall(digest string, v permission.Decision, wMode string, commit bool, rMode string) callPlan {
	text := formalTraceTextD1
	if digest == "d2" {
		text = formalTraceTextD2
	}
	return callPlan{
		tool: "teamhub_run_reply", arguments: fmt.Sprintf(`{"text":%q}`, text),
		reviewVerdict: v, wMode: wMode, wCommit: commit, rMode: rMode,
	}
}

func sCall(v permission.Decision, sMode string) callPlan {
	return callPlan{tool: "teamhub_run_status", arguments: `{"receipt":"reply"}`, reviewVerdict: v, sMode: sMode}
}

func (h *formalTraceHarness) writeJSONL(dir, name string) {
	h.t.Helper()
	f, err := os.Create(filepath.Join(dir, name+".jsonl"))
	if err != nil {
		h.t.Fatalf("create trace %s: %v", name, err)
	}
	defer f.Close()
	enc := json.NewEncoder(f)
	for _, s := range h.steps {
		if err := enc.Encode(s); err != nil {
			h.t.Fatalf("encode %s: %v", name, err)
		}
	}
}

func TestRunCommunicationFormalTrace(t *testing.T) {
	outDir := os.Getenv("RUN_COMM_FORMAL_TRACE_DIR")
	if outDir == "" {
		outDir = t.TempDir()
	} else if err := os.MkdirAll(outDir, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", outDir, err)
	}
	curated := []struct {
		name string
		fn   func(*testing.T) *formalTraceHarness
	}{
		{"01_reviewed_write_d1_confirmed", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			h.record("Quiescent", "", "", nil, "")
			return h
		}},
		{"02_standard_write_d2_confirmed", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			h.record("Quiescent", "", "", nil, "")
			return h
		}},
		{"03_reviewed_deny_latches", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d1", permission.Deny, "confirmed", false, "match"))
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"04_cli_decline_vs_unrelated_decline", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.unrelatedCliDecline()
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			h.cliDecline()
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"05_toctou_cli_decline_in_review", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall("d1", permission.Allow, "confirmed", false, "match")
			c.reviewHold = (*formalTraceHarness).cliDecline
			h.runCall(c)
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"06_toctou_gate_close_in_review", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall("d1", permission.Allow, "confirmed", false, "match")
			c.reviewHold = (*formalTraceHarness).gateClose
			h.runCall(c)
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"07_toctou_stream_cancel_in_review", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall("d1", permission.Allow, "confirmed", false, "match")
			c.reviewHold = (*formalTraceHarness).streamCancel
			h.runCall(c)
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"08_toctou_grant_expire_in_review", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 2*time.Millisecond)
			c := wCall("d1", permission.Allow, "confirmed", false, "match")
			c.reviewHold = (*formalTraceHarness).grantExpire
			h.runCall(c)
			return h
		}},
		{"09_toctou_renew_fail_in_review", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall("d1", permission.Allow, "confirmed", false, "match")
			c.reviewHold = func(h *formalTraceHarness) { h.renewFail(0) }
			h.runCall(c)
			return h
		}},
		{"10_renew_fail_then_success", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.renewFail(1)
			h.renewSuccess()
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"11_needs_approval_retry_confirmed", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d1", permission.NeedsApproval, "confirmed", false, "match"))
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"12_needs_approval_then_deny", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d1", permission.NeedsApproval, "confirmed", false, "match"))
			h.runCall(wCall("d2", permission.Deny, "confirmed", false, "match"))
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"13_reviewer_timeout_uncertain", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 5*time.Millisecond, 0)
			c := wCall("d1", "", "confirmed", false, "match")
			h.runCall(c)
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"14_write_503_committed_d2_digest_ok", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d2", permission.Allow, "503", true, "match"))
			return h
		}},
		{"15_write_307_no_replay_empty_mismatch", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d1", permission.Allow, "307", false, "match"))
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"16_competing_d2_blocks_d1_digest_receipt", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			h.competingCommit("d2")
			h.runCall(wCall("d1", permission.Allow, "truncated", false, "match"))
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"17_write_d1_then_d2_conflict_and_status", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"18_write_503_committed_receipt_503_error", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d1", permission.Allow, "503", true, "503"))
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"19_write_503_late_commit_status", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			h.runCall(wCall("d1", permission.Allow, "503", false, "match"))
			h.lateCommit()
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"20_uncertain_skip_receipt_renew_fail", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			c := wCall("d1", permission.Allow, "503", true, "match")
			c.inFlight = func(h *formalTraceHarness) { h.renewFail(2) }
			h.runCall(c)
			h.renewSuccess()
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"21_uncertain_skip_receipt_cancel", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall("d1", permission.Allow, "503", false, "match")
			c.inFlight = (*formalTraceHarness).streamCancel
			h.runCall(c)
			return h
		}},
		{"22_write_403_denied_latches", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			h.runCall(wCall("d1", permission.Allow, "denied", false, "match"))
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"23_invalid_payload_latches", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(callPlan{tool: "teamhub_run_reply", arguments: `{"text":"NO_REPLY"}`})
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"24_gate_closed_early_reject", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.gateClose()
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"25_standard_status_nonconfirm_grant_denied", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "standard", 0, 2*time.Millisecond)
			h.runCall(sCall(permission.Allow, "unknown"))
			h.runCall(sCall(permission.Allow, "conflict"))
			h.grantExpire()
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			h.renewSuccess()
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"26_status_403_denied_latches", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(sCall(permission.Allow, "denied"))
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"27_emit_overflow_cancels_before_review", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall("d1", permission.Allow, "confirmed", false, "match")
			c.overflowQueueOnAdmit = true
			h.runCall(c)
			return h
		}},
	}
	for _, tc := range curated {
		t.Run(tc.name, func(t *testing.T) { tc.fn(t).writeJSONL(outDir, tc.name) })
	}
	for idx := 1; idx <= 16; idx++ {
		name := fmt.Sprintf("%02d_rand_%02d", len(curated)+idx, idx)
		t.Run(name, func(t *testing.T) {
			rng := rand.New(rand.NewPCG(20261229, uint64(idx)))
			mode := "reviewed"
			if rng.IntN(2) == 0 {
				mode = "standard"
			}
			h := newFormalTraceHarness(t, mode, 0, 0)
			for n := 2 + rng.IntN(4); n > 0; n-- {
				maybeRandomEnv(rng, h, false)
				h.runCall(randomPlan(rng, h))
			}
			if rng.IntN(2) == 0 {
				h.record("Quiescent", "", "", nil, "")
			}
			h.writeJSONL(outDir, name)
		})
	}
}

func maybeRandomEnv(rng *rand.Rand, h *formalTraceHarness, inFlight bool) {
	switch rng.IntN(14) {
	case 0:
		if !inFlight || rng.IntN(2) == 0 {
			h.gateClose()
		}
	case 1:
		if !inFlight {
			h.cliDecline()
		}
	case 2:
		if !inFlight {
			h.unrelatedCliDecline()
		}
	case 3:
		h.renewFail(rng.IntN(4))
	case 4:
		if h.renewCount < 3 {
			h.renewSuccess()
		}
	case 5:
		d := "d1"
		if rng.IntN(2) == 0 {
			d = "d2"
		}
		h.competingCommit(d)
	case 6:
		h.lateCommit()
	case 7:
		if inFlight {
			h.streamCancel()
		}
	}
}

func randomPlan(rng *rand.Rand, h *formalTraceHarness) callPlan {
	if rng.IntN(3) == 0 {
		vs := []permission.Decision{permission.Allow, permission.Allow, permission.Deny, permission.NeedsApproval, permission.Unavailable}
		ms := []string{"match", "denied", "conflict", "unknown"}
		p := sCall(vs[rng.IntN(len(vs))], ms[rng.IntN(len(ms))])
		if rng.IntN(8) == 0 {
			p.arguments = `{"receipt":"invalid"}`
		}
		return p
	}
	if rng.IntN(10) == 0 {
		return callPlan{tool: "teamhub_run_reply", arguments: `{"text":"hi","room_id":"tampered"}`}
	}
	digest := "d1"
	if rng.IntN(2) == 0 {
		digest = "d2"
	}
	vs := []permission.Decision{permission.Allow, permission.Allow, permission.NeedsApproval, permission.Deny, permission.Unavailable}
	wms := []string{"confirmed", "denied", "503", "307", "truncated", "badstate"}
	rms := []string{"match", "match", "503", "403"}
	v, wm, rm := vs[rng.IntN(len(vs))], wms[rng.IntN(len(wms))], rms[rng.IntN(len(rms))]
	if s := h.slot(); s != "none" && s != digest && rng.IntN(2) == 0 {
		wm = "conflict"
	}
	p := wCall(digest, v, wm, rng.IntN(2) == 0, rm)
	if h.reviewMode == "reviewed" && v == permission.Allow && rng.IntN(4) == 0 {
		p.reviewHold = func(h *formalTraceHarness) { maybeRandomEnv(rng, h, false) }
	}
	if (wm == "503" || wm == "307") && rng.IntN(4) == 0 {
		p.inFlight = func(h *formalTraceHarness) { maybeRandomEnv(rng, h, true) }
	}
	return p
}
