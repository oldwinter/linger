//go:build formal_trace

package native

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"testing/synctest"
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

// observedCallDigest returns the canonical digest label ("d1"/"d2") only when
// call.request() parses a valid write payload; invalid payloads and status
// calls report "none" (never a fabricated default digest).
func (h *formalTraceHarness) observedCallDigest(call codexRunCall, act string) (runcommunication.Request, bool, string) {
	req, ok := call.request()
	if !ok || act != "write" {
		return req, ok, "none"
	}
	raw, err := json.Marshal(req)
	if err != nil {
		return req, false, "none"
	}
	sum := sha256.Sum256(raw)
	label, found := h.digestByCanonicalHex[hex.EncodeToString(sum[:])]
	if !found {
		h.t.Fatalf("unexpected valid write digest for %+v", req)
	}
	return req, true, label
}

// verifyReviewEntry binds the real permission.Requester input payload observed
// at Reviewer.Review (reviewer.go:328) directly against the admitted call.
func (h *formalTraceHarness) verifyReviewEntry(entry formalReviewEntry, call codexRunCall, expectedReq runcommunication.Request, callDigest string) {
	h.t.Helper()
	if entry.id == "" {
		h.t.Fatal("permission review entry missing review id")
	}
	if entry.payload["kind"] != "permission_review" {
		h.t.Fatalf("unexpected review payload kind: %v", entry.payload["kind"])
	}
	actionObj, ok := entry.payload["action"].(map[string]any)
	if !ok {
		h.t.Fatalf("review payload missing action object: %+v", entry.payload)
	}
	if actionObj["runtime"] != "codex" || actionObj["surface"] != "connected_app" || actionObj["tool"] != call.Tool {
		h.t.Fatalf("review action metadata mismatch: got %+v, want tool=%q", actionObj, call.Tool)
	}
	rawInput, ok := actionObj["input"].(string)
	if !ok {
		h.t.Fatalf("review action input is not a JSON string: %T", actionObj["input"])
	}
	var gotReq runcommunication.Request
	if err := json.Unmarshal([]byte(rawInput), &gotReq); err != nil {
		h.t.Fatalf("unmarshal review action input: %v", err)
	}
	if gotReq.Action != expectedReq.Action || gotReq.Text != expectedReq.Text ||
		gotReq.Receipt != expectedReq.Receipt || gotReq.Digest != expectedReq.Digest ||
		!slices.Equal(gotReq.Options, expectedReq.Options) {
		h.t.Fatalf("review request input mismatch: got %+v, want %+v", gotReq, expectedReq)
	}
	if callDigest != "none" {
		sum := sha256.Sum256([]byte(rawInput))
		if hex.EncodeToString(sum[:]) != h.canonicalHexByDigest[callDigest] {
			h.t.Fatalf("review input digest mismatch for %s", callDigest)
		}
	}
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
	expectedReq, reqValid, callDigest := h.observedCallDigest(call, stepAction)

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

	timer := time.NewTimer(formalChanTimeout)
	defer timer.Stop()
	select {
	case entry := <-reviewCh:
		if ev, ok := h.tryPopToolCallEvent(); !ok || ev.Kind != EventToolCall {
			h.t.Fatal("expected EventToolCall before Requester.Request")
		}
		h.verifyReviewEntry(entry, call, expectedReq, callDigest)
		h.recordAdmit(stepAction, callDigest, preCall)
		h.callPhase = "review_entering"
		h.recordAtSnapshot("ExecPreReviewPass", "", "", nil, "", preCall)
		h.callPhase = "review_dispatching"
		h.recordAtSnapshot("ExecReviewCtxCheckPass", "", "", nil, "", preCall)
		h.callPhase = "reviewing"
		h.record("ReviewerDispatch", "", "", nil, "")
		return h.observeReviewing(p, call, expectedReq, entry, done)

	case arr := <-h.httpArrived:
		if ev, ok := h.tryPopToolCallEvent(); !ok || ev.Kind != EventToolCall {
			h.t.Fatal("expected EventToolCall before HTTP request")
		}
		h.recordAdmit(stepAction, callDigest, preCall)
		h.callPhase = "post_review"
		h.recordAtSnapshot("ExecStandardToPostCheck", "", "", nil, "", preCall)
		h.callPhase = "client_entering"
		h.recordAtSnapshot("PostCheckPass", "", "", nil, "", preCall)
		h.activeSnapGrantHeader = arr.reqGrantHeader
		h.callPhase = "client_dispatching"
		acqSnap := preCall
		acqSnap.snapGrant = h.snapGrantForHeader(arr.reqGrantHeader, preCall.liveGrant, preCall.grantState, arr.observedAt)
		h.recordAtSnapshot("ClientAcquireGrant", "", "", nil, "", acqSnap)
		return h.observeHTTPDispatched(p, expectedReq, arr, done)

	case res := <-done:
		_, emittedCall := h.tryPopToolCallEvent()
		h.drainToolOutputIfAny()
		if !emittedCall && res.state == runcommunication.Unknown && h.op.streamCtx.Err() != nil {
			// Real op.emit(EventToolCall) overflowed op.queue and cancelled streamCtx
			// between L138 (liveRunCall) and L189 (reviewer.Review -> reviewer.go:315).
			h.recordAdmit(stepAction, callDigest, preCall)
			postCancel := h.captureSnapshot()
			postCancel.denied = preCall.denied
			postCancel.uncertain = preCall.uncertain
			h.recordAtSnapshot("StreamCancel", "", "", nil, "", postCancel)
			h.callPhase = "review_entering"
			h.recordAtSnapshot("ExecPreReviewPass", "", "", nil, "", postCancel)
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
				h.callPhase = "client_entering"
				h.recordAtSnapshot("PostCheckPass", "", "", nil, "", preCall)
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
	h.activeSnapGrantHeader = ""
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

func (h *formalTraceHarness) observeReviewing(p callPlan, call codexRunCall, expectedReq runcommunication.Request, entry formalReviewEntry, done <-chan runToolResult) runToolResult {
	stepAction, callDigest := h.callAction, h.callDigest
	if p.reviewHold != nil {
		p.reviewHold(h)
	}
	if p.reviewVerdict == "" || h.op.streamCtx.Err() != nil {
		forgotID := recvWithin(h.t, h.requester.forgotten, "Reviewer.Forget on timeout or stream cancel")
		if forgotID != entry.id {
			h.t.Fatalf("Reviewer.Forget id mismatch: got %q, want %q", forgotID, entry.id)
		}
		res := recvWithin(h.t, done, "runToolResult after review timeout/cancel")
		h.drainToolOutputIfAny()
		if res.state != runcommunication.Unknown {
			h.t.Fatalf("expected Unknown after review Forget, got %+v", res)
		}
		h.settleIdleFromResult(res, stepAction, callDigest, "ReviewResolveUnavailable")
		return res
	}

	preResolve := h.captureSnapshot()
	sentMsg := fmt.Sprintf("verdict:%s:%s", p.reviewVerdict, entry.id)
	verdict := permission.Verdict{Decision: p.reviewVerdict, Message: sentMsg}
	raw, err := json.Marshal(verdict)
	if err != nil {
		h.t.Fatalf("marshal verdict: %v", err)
	}
	if err := entry.respond(raw); err != nil {
		h.t.Fatalf("respond verdict: %v", err)
	}

	// Wait strictly on real runtime outcomes (either HTTP arrival after Allow, or runToolResult settlement).
	timer := time.NewTimer(formalChanTimeout)
	defer timer.Stop()
	select {
	case arr := <-h.httpArrived:
		if verdict.Decision != permission.Allow {
			h.t.Fatalf("unexpected HTTP dispatch after non-Allow verdict %q", verdict.Decision)
		}
		h.callPhase = "post_review"
		h.recordAtSnapshot("ReviewResolveAllow", "", "", nil, "", preResolve)
		h.callPhase = "client_entering"
		h.recordAtSnapshot("PostCheckPass", "", "", nil, "", preResolve)
		h.activeSnapGrantHeader = arr.reqGrantHeader
		h.callPhase = "client_dispatching"
		acqSnap := preResolve
		acqSnap.snapGrant = h.snapGrantForHeader(arr.reqGrantHeader, preResolve.liveGrant, preResolve.grantState, arr.observedAt)
		h.recordAtSnapshot("ClientAcquireGrant", "", "", nil, "", acqSnap)
		return h.observeHTTPDispatched(p, expectedReq, arr, done)

	case res := <-done:
		h.drainToolOutputIfAny()
		if verdict.Decision != permission.Allow {
			if res.message != sentMsg {
				h.t.Fatalf("review verdict message not preserved in runToolResult: got %q, want %q", res.message, sentMsg)
			}
			switch {
			case verdict.Decision == permission.NeedsApproval && res.state == runcommunication.Denied && res.needsApproval:
				h.settleIdleFromResult(res, stepAction, callDigest, "ReviewResolveNeedsApproval")
			case verdict.Decision == permission.Deny && res.state == runcommunication.Denied && !res.needsApproval:
				h.settleIdleFromResult(res, stepAction, callDigest, "ReviewResolveDeny")
			case verdict.Decision == permission.Unavailable && res.state == runcommunication.Unknown:
				h.settleIdleFromResult(res, stepAction, callDigest, "ReviewResolveUnavailable")
			default:
				h.t.Fatalf("runToolResult %+v disagreed with delivered verdict %q", res, verdict.Decision)
			}
			return res
		}
		// Verdict was Allow, yet no HTTP request left -> rejected at L202 or Client.once L115.
		if res.state != runcommunication.Denied {
			h.t.Fatalf("post-review rejection expected Denied, got %+v", res)
		}
		h.callPhase = "post_review"
		h.recordAtSnapshot("ReviewResolveAllow", "", "", nil, "", preResolve)
		if !preResolve.gateLive || preResolve.streamCancelled || preResolve.denied {
			h.settleIdleFromResult(res, stepAction, callDigest, "PostCheckRejectGateOrDenied")
		} else {
			h.callPhase = "client_entering"
			h.recordAtSnapshot("PostCheckPass", "", "", nil, "", preResolve)
			h.settleIdleFromResult(res, stepAction, callDigest, "ClientRejectGrantInvalid")
		}
		return res

	case <-timer.C:
		h.t.Fatal("timed out waiting for HTTP arrival or runToolResult after verdict")
		return runToolResult{}
	}
}

func (h *formalTraceHarness) observeHTTPDispatched(p callPlan, expectedReq runcommunication.Request, arr formalHTTPArrival, done <-chan runToolResult) runToolResult {
	stepAction, callDigest := h.callAction, h.callDigest
	if arr.reqAction != expectedReq.Action {
		h.t.Fatalf("HTTP request action mismatch: got %q, want %q", arr.reqAction, expectedReq.Action)
	}
	if arr.kind == "write" {
		if arr.reqDigestLabel != callDigest || arr.reqDigestHex != h.canonicalHexByDigest[callDigest] {
			h.t.Fatalf("write HTTP digest mismatch: got label=%q hex=%q, want label=%q", arr.reqDigestLabel, arr.reqDigestHex, callDigest)
		}
		h.lastWriteGrantGen = arr.reqGrantGen
		h.callPhase = "write_inflight"
	} else {
		if arr.kind != "status" || arr.reqReceipt != expectedReq.Receipt || arr.reqDigestHex != "" {
			h.t.Fatalf("explicit status HTTP mismatch: got kind=%q receipt=%q digest=%q, want receipt=%q",
				arr.kind, arr.reqReceipt, arr.reqDigestHex, expectedReq.Receipt)
		}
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
		switch {
		case obs.statusCode == http.StatusOK && obs.respState == "confirmed" && res.state == runcommunication.Confirmed:
			h.settleIdleFromResult(res, "status", "none", "StatusHttpConfirmed")
		case isHTTPDeniedStatus(obs.statusCode) && res.state == runcommunication.Denied:
			h.settleIdleFromResult(res, "status", "none", "StatusHttpDenied")
		case obs.statusCode == http.StatusConflict && res.state == runcommunication.Conflict:
			h.callPhase, h.callAction, h.callDigest = "idle", "none", "none"
			h.activeSnapGrantHeader = ""
			h.lastResult, h.lastResultAction, h.lastWriteDigest = "conflict", "status", "none"
			h.record("StatusHttpNonConfirm", "", "", nil, "conflict")
		case isHTTPUncertainStatus(obs.statusCode, obs.respState) && res.state == runcommunication.Unknown:
			h.callPhase, h.callAction, h.callDigest = "idle", "none", "none"
			h.activeSnapGrantHeader = ""
			h.lastResult, h.lastResultAction, h.lastWriteDigest = "unknown", "status", "none"
			h.record("StatusHttpNonConfirm", "", "", nil, "unknown")
		default:
			h.t.Fatalf("status HTTP observation %+v disagreed with result %+v", obs, res)
		}
		return res
	}

	// Write HTTP finished on server; observe whether Client.Execute settles directly
	// or issues a real digest-bound receipt HTTP POST.
	timer := time.NewTimer(formalChanTimeout)
	defer timer.Stop()
	select {
	case recArr := <-h.httpArrived:
		if recArr.kind != "receipt" || recArr.reqAction != "status" ||
			recArr.reqReceipt != arr.reqAction || recArr.reqDigestHex != arr.reqDigestHex ||
			recArr.reqDigestLabel != arr.reqDigestLabel {
			h.t.Fatalf("automatic receipt lookup mismatch: got %+v, want receipt=%q digest=%q (%q)",
				recArr, arr.reqAction, arr.reqDigestHex, arr.reqDigestLabel)
		}
		if !isHTTPUncertainStatus(obs.statusCode, obs.respState) {
			h.t.Fatalf("unexpected automatic receipt after definitive write HTTP (status=%d respState=%q): %+v",
				obs.statusCode, obs.respState, obs)
		}
		committed := obs.committed
		if !committed && obs.slotAfter == "none" {
			h.inflightWriteDigest = callDigest
		} else if committed {
			h.inflightWriteDigest = "none"
		}
		h.activeSnapGrantHeader = ""
		preReceipt := h.captureSnapshot()
		preReceipt.receipts = int(h.httpReceipts.Load()) - 1
		h.callPhase = "write_receipt_check"
		h.recordAtSnapshot("WriteHttpUncertain", "", "", &committed, "", preReceipt)
		h.activeSnapGrantHeader = recArr.reqGrantHeader
		h.lastReceiptGrantGen = recArr.reqGrantGen
		h.callPhase = "receipt_dispatching"
		recAcqSnap := preReceipt
		recAcqSnap.snapGrant = h.snapGrantForHeader(recArr.reqGrantHeader, preReceipt.liveGrant, preReceipt.grantState, recArr.observedAt)
		h.recordAtSnapshot("ReceiptAcquireGrant", "", "", nil, "", recAcqSnap)
		h.callPhase = "receipt_inflight"
		h.record("ReceiptSendHttp", "", "", nil, "")

		if p.receiptFn != nil {
			p.receiptFn(h)
		}
		close(recArr.unblock)
		recObs := recvWithin(h.t, recArr.done, "TeamHub receipt handler completion")
		res := recvWithin(h.t, done, "runToolResult after receipt HTTP")
		h.drainToolOutputIfAny()

		switch {
		case recObs.statusCode == http.StatusOK && recObs.respState == "confirmed" &&
			recObs.slotBefore == recObs.reqDigestLabel && res.state == runcommunication.Confirmed:
			h.settleIdleFromResult(res, stepAction, callDigest, "ReceiptHttpConfirmed")
		case recObs.statusCode == http.StatusOK && recObs.respState == "unknown" &&
			recObs.slotBefore != recObs.reqDigestLabel && res.state == runcommunication.Unknown:
			h.settleIdleFromResult(res, stepAction, callDigest, "ReceiptHttpMismatchOrEmpty")
		case recObs.statusCode != http.StatusOK && res.state == runcommunication.Unknown:
			h.settleIdleFromResult(res, stepAction, callDigest, "ReceiptHttpTransportError")
		default:
			h.t.Fatalf("receipt HTTP observation %+v disagreed with result %+v", recObs, res)
		}
		return res

	case res := <-done:
		h.drainToolOutputIfAny()
		switch {
		case obs.statusCode == http.StatusOK && obs.respState == "confirmed" &&
			obs.committed && res.state == runcommunication.Confirmed:
			if h.inflightWriteDigest == callDigest {
				h.inflightWriteDigest = "none"
			}
			h.settleIdleFromResult(res, stepAction, callDigest, "WriteHttpConfirmed")
		case isHTTPDeniedStatus(obs.statusCode) && res.state == runcommunication.Denied:
			h.settleIdleFromResult(res, stepAction, callDigest, "WriteHttpDenied")
		case obs.statusCode == http.StatusConflict && res.state == runcommunication.Conflict:
			h.settleIdleFromResult(res, stepAction, callDigest, "WriteHttpConflict")
		case isHTTPUncertainStatus(obs.statusCode, obs.respState) && res.state == runcommunication.Unknown:
			committed := obs.committed
			if !committed && obs.slotAfter == "none" {
				h.inflightWriteDigest = callDigest
			} else if committed {
				h.inflightWriteDigest = "none"
			}
			h.callPhase = "write_receipt_check"
			h.activeSnapGrantHeader = ""
			h.record("WriteHttpUncertain", "", "", &committed, "")
			h.settleIdleFromResult(res, stepAction, callDigest, "ReceiptSkipInvalidCtxOrGrant")
		default:
			h.t.Fatalf("write HTTP observation %+v disagreed with result %+v", obs, res)
		}
		return res

	case <-timer.C:
		h.t.Fatal("timed out waiting for receipt HTTP arrival or write completion")
		return runToolResult{}
	}
}

// All modeled writes and status checks target the single "reply" write-action slot,
// matching RunCommunicationSafety.tla and agentauth/run_communication.go:91-106
// (where TeamHub isolates slots per action: "reply", "progress", "decision").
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
	}
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", outDir, err)
	}

	curated := []struct {
		name string
		fn   func(*testing.T) []formalTraceStep
	}{
		{"01_reviewed_write_d1_confirmed", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			h.record("Quiescent", "", "", nil, "")
			return h.steps
		}},
		{"02_standard_write_d2_confirmed", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			h.record("Quiescent", "", "", nil, "")
			return h.steps
		}},
		{"03_reviewed_deny_latches", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d1", permission.Deny, "confirmed", false, "match"))
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			h.runCall(sCall(permission.Allow, "match"))
			return h.steps
		}},
		{"04_cli_decline_vs_unrelated_decline", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.unrelatedCliDecline()
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			h.cliDecline()
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			return h.steps
		}},
		{"05_toctou_cli_decline_in_review", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall("d1", permission.Allow, "confirmed", false, "match")
			c.reviewHold = (*formalTraceHarness).cliDecline
			h.runCall(c)
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			return h.steps
		}},
		{"06_toctou_gate_close_in_review", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall("d1", permission.Allow, "confirmed", false, "match")
			c.reviewHold = (*formalTraceHarness).gateClose
			h.runCall(c)
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			return h.steps
		}},
		{"07_toctou_stream_cancel_in_review", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall("d1", permission.Allow, "confirmed", false, "match")
			c.reviewHold = (*formalTraceHarness).streamCancel
			h.runCall(c)
			h.runCall(sCall(permission.Allow, "match"))
			return h.steps
		}},
		{"08_toctou_grant_expire_in_review", func(t *testing.T) []formalTraceStep {
			var steps []formalTraceStep
			synctest.Test(t, func(t *testing.T) {
				h := newFormalTraceHarnessSynctest(t, "reviewed", 10*time.Minute, time.Minute)
				c := wCall("d1", permission.Allow, "confirmed", false, "match")
				c.reviewHold = (*formalTraceHarness).grantExpire
				h.runCall(c)
				steps = h.steps
			})
			return steps
		}},
		{"09_toctou_renew_fail_in_review", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall("d1", permission.Allow, "confirmed", false, "match")
			c.reviewHold = func(h *formalTraceHarness) { h.renewFail(0) }
			h.runCall(c)
			return h.steps
		}},
		{"10_renew_fail_then_success", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.renewFail(1)
			h.renewSuccess()
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h.steps
		}},
		{"11_needs_approval_retry_confirmed", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d1", permission.NeedsApproval, "confirmed", false, "match"))
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h.steps
		}},
		{"12_needs_approval_then_deny", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d1", permission.NeedsApproval, "confirmed", false, "match"))
			h.runCall(wCall("d2", permission.Deny, "confirmed", false, "match"))
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h.steps
		}},
		{"13_reviewer_timeout_uncertain", func(t *testing.T) []formalTraceStep {
			var steps []formalTraceStep
			synctest.Test(t, func(t *testing.T) {
				h := newFormalTraceHarnessSynctest(t, "reviewed", 10*time.Second, time.Hour)
				h.runCall(wCall("d1", "", "confirmed", false, "match"))
				h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
				steps = h.steps
			})
			return steps
		}},
		{"14_write_503_committed_d2_digest_ok", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d2", permission.Allow, "503", true, "match"))
			return h.steps
		}},
		{"15_write_307_no_replay_empty_mismatch", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d1", permission.Allow, "307", false, "match"))
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h.steps
		}},
		{"16_competing_d2_blocks_d1_digest_receipt", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			h.competingCommit("d2")
			h.runCall(wCall("d1", permission.Allow, "truncated", false, "match"))
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h.steps
		}},
		{"17_write_d1_then_d2_conflict_and_status", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			h.runCall(sCall(permission.Allow, "match"))
			return h.steps
		}},
		{"18_write_503_committed_receipt_503_error", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d1", permission.Allow, "503", true, "503"))
			h.runCall(sCall(permission.Allow, "match"))
			return h.steps
		}},
		{"19_write_503_late_commit_status", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			h.runCall(wCall("d1", permission.Allow, "503", false, "match"))
			h.lateCommit()
			h.runCall(sCall(permission.Allow, "match"))
			return h.steps
		}},
		{"20_uncertain_skip_receipt_renew_fail", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			c := wCall("d1", permission.Allow, "503", true, "match")
			c.inFlight = func(h *formalTraceHarness) { h.renewFail(2) }
			h.runCall(c)
			h.renewSuccess()
			h.runCall(sCall(permission.Allow, "match"))
			return h.steps
		}},
		{"21_uncertain_skip_receipt_cancel", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall("d1", permission.Allow, "503", false, "match")
			c.inFlight = (*formalTraceHarness).streamCancel
			h.runCall(c)
			return h.steps
		}},
		{"22_write_403_denied_latches", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			h.runCall(wCall("d1", permission.Allow, "denied", false, "match"))
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			h.runCall(sCall(permission.Allow, "match"))
			return h.steps
		}},
		{"23_invalid_payload_latches", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(callPlan{tool: "teamhub_run_reply", arguments: `{"text":"NO_REPLY"}`})
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h.steps
		}},
		{"24_gate_closed_early_reject", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.gateClose()
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			h.runCall(sCall(permission.Allow, "match"))
			return h.steps
		}},
		{"25_standard_grant_expire_and_renew", func(t *testing.T) []formalTraceStep {
			var steps []formalTraceStep
			synctest.Test(t, func(t *testing.T) {
				h := newFormalTraceHarnessSynctest(t, "standard", 0, time.Minute)
				h.grantExpire()
				h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
				h.renewSuccess()
				h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
				steps = h.steps
			})
			return steps
		}},
		{"26_status_403_denied_latches", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(sCall(permission.Allow, "denied"))
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h.steps
		}},
		{"27_emit_overflow_cancels_before_review", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall("d1", permission.Allow, "confirmed", false, "match")
			c.overflowQueueOnAdmit = true
			h.runCall(c)
			return h.steps
		}},
		{"28_standard_status_nonconfirm", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			h.runCall(sCall(permission.Allow, "unknown"))
			h.runCall(sCall(permission.Allow, "conflict"))
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h.steps
		}},
		{"29_review_unavailable_then_status", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall("d1", permission.Unavailable, "confirmed", false, "match"))
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			h.runCall(sCall(permission.Allow, "match"))
			return h.steps
		}},
		{"30_invalid_status_payload_latches", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			h.runCall(callPlan{tool: "teamhub_run_status", arguments: `{"receipt":"invalid"}`})
			h.runCall(wCall("d1", permission.Allow, "confirmed", false, "match"))
			return h.steps
		}},
		{"31_w2_gate_close_inflight_cancels_call_ctx", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall("d1", permission.Allow, "503", false, "match")
			c.inFlight = (*formalTraceHarness).gateClose
			h.runCall(c)
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			return h.steps
		}},
		{"32_w3_cli_decline_inflight_cancels_call_ctx", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			c := wCall("d1", permission.Allow, "503", false, "match")
			c.inFlight = (*formalTraceHarness).cliDecline
			h.runCall(c)
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			return h.steps
		}},
		{"33_valid_to_valid_half_ttl_renewal", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			// Half-TTL valid-to-valid renewal advances live grant from gen-1 to gen-2.
			h.renewSuccess()
			c := wCall("d1", permission.Allow, "503", true, "match")
			// Second valid-to-valid renewal while write (carrying gen-2) is in flight advances live grant to gen-3.
			c.inFlight = (*formalTraceHarness).renewSuccess
			res := h.runCall(c)
			if res.state != runcommunication.Confirmed {
				t.Fatalf("valid-to-valid renewal receipt = %q, want confirmed", res.state)
			}
			if h.lastWriteGrantGen != 2 || h.lastReceiptGrantGen != 3 {
				t.Fatalf("observed grant generations write=%d receipt=%d, want write=2 receipt=3", h.lastWriteGrantGen, h.lastReceiptGrantGen)
			}
			return h.steps
		}},
		{"34_transport_dead_then_deadhook_close", func(t *testing.T) []formalTraceStep {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			hookEntered := make(chan struct{})
			releaseHook := make(chan struct{})
			hookDone := make(chan struct{})
			tr := &codexTransport{pending: map[int64]*codexPending{}, dead: make(chan struct{})}
			tr.setDeadHook(func() {
				close(hookEntered)
				<-releaseHook
				if current := h.proc.currentOp(); current != nil {
					current.closeRunTools()
				}
				close(hookDone)
			})
			h.proc.transport = tr
			c := wCall("d1", permission.Allow, "503", false, "match")
			c.inFlight = func(h *formalTraceHarness) {
				// Register a real derived child callCtx via beginRunToolCall so
				// captureSnapshot observes childCtx.Err() directly rather than inferring flags.
				childCtx, releaseChild, ok := h.op.beginRunToolCall(h.probeCall())
				if !ok {
					t.Fatal("expected beginRunToolCall for active child context observer")
				}
				h.observedChildCtx = childCtx
				defer func() {
					h.observedChildCtx = nil
					releaseChild()
				}()

				failDone := make(chan struct{})
				hookReleased := false
				defer func() {
					if !hookReleased {
						close(releaseHook)
					}
					recvWithin(t, failDone, "codexTransport.fail cleanup")
				}()
				go func() {
					tr.fail(errCodexChildGone)
					close(failDone)
				}()

				// Phase 1: codexTransport.fail closed t.dead and entered the installed deadHook,
				// paused strictly before closeRunTools() runs.
				recvWithin(t, hookEntered, "installed deadHook entry")
				if h.op.liveRunCall(h.probeCall()) {
					t.Fatal("expected liveRunCall=false immediately after close(t.dead)")
				}
				if childCtx.Err() != nil {
					t.Fatalf("expected active child callCtx still live before deadHook runs closeRunTools, got %v", childCtx.Err())
				}
				h.record("GateClose", "", "", nil, "")

				// Phase 2: release the installed deadHook so it invokes op.closeRunTools(),
				// cancelling the real derived child callCtx while leaving parent streamCtx live.
				hookReleased = true
				close(releaseHook)
				recvWithin(t, hookDone, "installed deadHook completion")
				recvWithin(t, failDone, "codexTransport.fail return")
				if !errors.Is(childCtx.Err(), context.Canceled) {
					t.Fatalf("expected installed deadHook closeRunTools to cancel child callCtx, got %v", childCtx.Err())
				}
				if h.op.streamCtx.Err() != nil {
					t.Fatalf("parent streamCtx must remain live, got %v", h.op.streamCtx.Err())
				}
				h.record("GateClose", "", "", nil, "")
			}
			h.runCall(c)
			h.runCall(wCall("d2", permission.Allow, "confirmed", false, "match"))
			return h.steps
		}},
	}
	for _, tc := range curated {
		t.Run(tc.name, func(t *testing.T) {
			steps := tc.fn(t)
			writeStepsJSONL(t, outDir, tc.name, steps)
		})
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

func writeStepsJSONL(t *testing.T, dir, name string, steps []formalTraceStep) {
	t.Helper()
	f, err := os.Create(filepath.Join(dir, name+".jsonl"))
	if err != nil {
		t.Fatalf("create trace %s: %v", name, err)
	}
	defer f.Close()
	enc := json.NewEncoder(f)
	for _, s := range steps {
		if err := enc.Encode(s); err != nil {
			t.Fatalf("encode %s: %v", name, err)
		}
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
