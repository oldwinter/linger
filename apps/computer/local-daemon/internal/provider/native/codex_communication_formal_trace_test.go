//go:build formal_trace

package native

import (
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

func (h *formalTraceHarness) runCall(p callPlan) runToolResult {
	h.nextCallSeq++
	call := codexRunCall{
		CallID: fmt.Sprintf("call-%d", h.nextCallSeq), ThreadID: formalTraceThreadID,
		TurnID: formalTraceTurnID, Tool: p.tool, Arguments: json.RawMessage(p.arguments),
	}
	h.srvMu.Lock()
	h.activePlan = p
	h.srvMu.Unlock()

	liveEntry, deniedEntry := h.op.liveRunCall(call), h.op.runToolDenied.Load()
	h.syncUncertainIdle()
	uncertEntry := h.runWriteUncertain
	wBefore, rBefore, revBefore := int(h.httpWrites.Load()), int(h.httpReceipts.Load()), h.reviews()

	done := make(chan runToolResult, 1)
	go func() { done <- h.op.runToolResult(call) }()

	if !liveEntry || deniedEntry || p.invalid || (p.stepAction == "write" && uncertEntry) {
		res := <-done
		if h.reviews() != revBefore || int(h.httpWrites.Load()) != wBefore || int(h.httpReceipts.Load()) != rBefore {
			h.t.Fatalf("entry-rejected call hit review or HTTP: res=%+v", res)
		}
		h.callCount++
		h.callWrites, h.callReceipts = 0, 0
		h.lastAction = p.stepAction
		switch {
		case !liveEntry:
			h.lastResult = "gate_rejected"
			h.record("CallRejectedGateClosed", p.stepAction, nil, "")
		case deniedEntry:
			h.lastResult = "denied"
			h.record("CallRejectedDeniedLatch", p.stepAction, nil, "")
		case p.invalid:
			h.lastResult = "denied"
			h.record("CallRejectedInvalidPayload", p.stepAction, nil, "")
		default:
			h.lastResult, h.lastAction = "unknown", "write"
			h.record("CallBlockedWriteUncertain", "", nil, "")
		}
		return res
	}

	if h.reviewMode == "reviewed" {
		respond := <-h.requester.entered
		if deniedEntry {
			h.reviewAfterDenied = true
		}
		if p.stepAction == "write" && uncertEntry {
			h.writeOrReviewAfterUncert = true
		}
		h.callCount++
		h.callPhase, h.callAction = "reviewing", p.stepAction
		h.callWrites, h.callReceipts = 0, 0
		h.record("CallStartReview", p.stepAction, nil, "")
		if p.reviewHold != nil {
			p.reviewHold(h)
		}
		if p.reviewTimeout || h.op.streamCtx.Err() != nil {
			res := <-done
			h.callPhase, h.callAction = "idle", "none"
			h.lastResult, h.lastAction = "unknown", p.stepAction
			h.record("ReviewResolveUnavailable", "", nil, "")
			return res
		}
		deniedBeforeResolve, uncertBeforeResolve := h.op.runToolDenied.Load(), h.runWriteUncertain
		liveBeforeResolve, cancelBeforeResolve, grantBeforeResolve := h.op.liveRunCall(call), h.op.streamCtx.Err() != nil, h.grantState
		raw, _ := json.Marshal(permission.Verdict{Decision: p.reviewVerdict, Message: string(p.reviewVerdict)})
		_ = respond(raw)
		switch p.reviewVerdict {
		case permission.Deny, permission.NeedsApproval, permission.Unavailable:
			res := <-done
			h.callPhase, h.callAction = "idle", "none"
			h.lastAction = p.stepAction
			switch p.reviewVerdict {
			case permission.Deny:
				h.lastResult = "denied"
				h.record("ReviewResolveDeny", "", nil, "")
			case permission.NeedsApproval:
				h.syncUncertainIdle()
				if (!deniedBeforeResolve && h.op.runToolDenied.Load()) || (!uncertBeforeResolve && h.runWriteUncertain) {
					h.needsApprovalPoisoned = true
				}
				h.lastResult = "needs_approval"
				h.record("ReviewResolveNeedsApproval", "", nil, "")
			default:
				h.lastResult = "unknown"
				h.record("ReviewResolveUnavailable", "", nil, "")
			}
			return res
		case permission.Allow:
			if !liveBeforeResolve || deniedBeforeResolve || grantBeforeResolve != "valid" {
				res := <-done
				if int(h.httpWrites.Load()) != wBefore || int(h.httpReceipts.Load()) != rBefore {
					h.t.Fatalf("post-review reject sent HTTP: res=%+v", res)
				}
				h.callPhase, h.callAction = "idle", "none"
				h.lastResult, h.lastAction = "denied", p.stepAction
				h.record("ReviewResolveAllowPostCheckReject", "", nil, "")
				return res
			}
			arr := <-h.httpArrived
			if p.stepAction == "write" {
				h.observeWriteDispatch(liveBeforeResolve, cancelBeforeResolve, deniedBeforeResolve, uncertBeforeResolve, grantBeforeResolve)
				h.callPhase, h.callWrites = "write_inflight", 1
			} else {
				h.callPhase = "status_inflight"
			}
			h.record("ReviewResolveAllowSendHttp", "", nil, "")
			return h.finishHTTP(p, arr, done)
		}
	}

	if h.grantState != "valid" {
		res := <-done
		if int(h.httpWrites.Load()) != wBefore || int(h.httpReceipts.Load()) != rBefore {
			h.t.Fatalf("standard grant-denied sent HTTP: res=%+v", res)
		}
		h.callCount++
		h.callWrites, h.callReceipts = 0, 0
		h.lastResult, h.lastAction = "denied", p.stepAction
		h.record("CallStandardGrantDenied", p.stepAction, nil, "")
		return res
	}
	arr := <-h.httpArrived
	h.callCount++
	h.callAction = p.stepAction
	if p.stepAction == "write" {
		h.observeWriteDispatch(liveEntry, h.op.streamCtx.Err() != nil, deniedEntry, uncertEntry, h.grantState)
		h.callPhase, h.callWrites, h.callReceipts = "write_inflight", 1, 0
	} else {
		h.callPhase, h.callWrites, h.callReceipts = "status_inflight", 0, 0
	}
	h.record("CallStandardSendHttp", p.stepAction, nil, "")
	return h.finishHTTP(p, arr, done)
}

func (h *formalTraceHarness) finishHTTP(p callPlan, arr formalHTTPArrival, done <-chan runToolResult) runToolResult {
	if p.inFlight != nil {
		p.inFlight(h)
	}
	close(arr.unblock)
	<-arr.done
	if p.stepAction == "status" {
		res := <-done
		h.callPhase, h.callAction, h.lastAction = "idle", "none", "status"
		switch res.state {
		case runcommunication.Confirmed:
			h.lastResult = "confirmed"
			h.record("StatusHttpConfirmed", "", nil, "")
		case runcommunication.Denied:
			h.lastResult = "denied"
			h.record("StatusHttpDenied", "", nil, "")
		case runcommunication.Conflict:
			h.lastResult = "conflict"
			h.record("StatusHttpNonConfirm", "", nil, "conflict")
		default:
			h.lastResult = "unknown"
			h.record("StatusHttpNonConfirm", "", nil, "unknown")
		}
		return res
	}
	if h.op.streamCtx.Err() == nil && (p.wMode == "confirmed" || p.wMode == "denied" || p.wMode == "conflict") {
		res := <-done
		h.callPhase, h.callAction, h.lastAction = "idle", "none", "write"
		switch res.state {
		case runcommunication.Confirmed:
			h.lastResult = "confirmed"
			h.record("WriteHttpConfirmed", "", nil, "")
		case runcommunication.Denied:
			h.lastResult = "denied"
			h.record("WriteHttpDenied", "", nil, "")
		case runcommunication.Conflict:
			h.lastResult = "conflict"
			h.record("WriteHttpConflict", "", nil, "")
		default:
			h.t.Fatalf("unexpected terminal write result %+v for mode %s", res, p.wMode)
		}
		return res
	}
	if h.op.streamCtx.Err() != nil || h.grantState != "valid" {
		res := <-done
		committed := h.slot() == "d1"
		h.callPhase, h.callAction, h.lastResult, h.lastAction = "idle", "none", "unknown", "write"
		h.record("WriteHttpUncertainSkipReceipt", "", &committed, "")
		return res
	}
	recArr := <-h.httpArrived
	committed := h.slot() == "d1"
	h.callPhase, h.callReceipts = "receipt_inflight", 1
	h.record("WriteHttpUncertainStartReceipt", "", &committed, "")
	if p.receiptFn != nil {
		p.receiptFn(h)
	}
	close(recArr.unblock)
	<-recArr.done
	res := <-done
	h.callPhase, h.callAction, h.lastAction = "idle", "none", "write"
	if res.state == runcommunication.Confirmed {
		h.lastResult = "confirmed"
		h.record("ReceiptHttpConfirmed", "", nil, "")
	} else {
		h.lastResult = "unknown"
		h.record("ReceiptHttpNotConfirmed", "", nil, "")
	}
	return res
}

func wCall(v permission.Decision, wMode string, commit bool, rMode string) callPlan {
	return callPlan{
		tool: "teamhub_run_reply", arguments: fmt.Sprintf(`{"text":%q}`, formalTraceWriteText),
		stepAction: "write", reviewVerdict: v, wMode: wMode, wCommit: commit, rMode: rMode,
	}
}

func sCall(v permission.Decision, sMode string) callPlan {
	return callPlan{tool: "teamhub_run_status", arguments: `{"receipt":"reply"}`, stepAction: "status", reviewVerdict: v, sMode: sMode}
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
		{"01_reviewed_write_confirmed", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			h.record("Quiescent", "", nil, "")
			return h
		}},
		{"02_standard_write_confirmed", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			h.record("Quiescent", "", nil, "")
			return h
		}},
		{"03_reviewed_deny_latches", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall(permission.Deny, "confirmed", false, "match"))
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"04_cli_decline_latches", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.cliDecline()
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"05_toctou_cli_decline_in_review", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall(permission.Allow, "confirmed", false, "match")
			c.reviewHold = (*formalTraceHarness).cliDecline
			h.runCall(c)
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"06_toctou_gate_close_in_review", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall(permission.Allow, "confirmed", false, "match")
			c.reviewHold = (*formalTraceHarness).gateClose
			h.runCall(c)
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"07_toctou_stream_cancel_in_review", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall(permission.Allow, "confirmed", false, "match")
			c.reviewHold = (*formalTraceHarness).streamCancel
			h.runCall(c)
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"08_toctou_grant_expire_in_review", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 25*time.Millisecond)
			c := wCall(permission.Allow, "confirmed", false, "match")
			c.reviewHold = (*formalTraceHarness).grantExpire
			h.runCall(c)
			return h
		}},
		{"09_toctou_renew_fail_in_review", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall(permission.Allow, "confirmed", false, "match")
			c.reviewHold = func(h *formalTraceHarness) { h.renewFail(0) }
			h.runCall(c)
			return h
		}},
		{"10_renew_fail_then_success", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.renewFail(1)
			h.renewSuccess()
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"11_needs_approval_retry_confirmed", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall(permission.NeedsApproval, "confirmed", false, "match"))
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"12_needs_approval_then_deny", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall(permission.NeedsApproval, "confirmed", false, "match"))
			h.runCall(wCall(permission.Deny, "confirmed", false, "match"))
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"13_reviewer_timeout_uncertain", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 30*time.Millisecond, 0)
			c := wCall(permission.Allow, "confirmed", false, "match")
			c.reviewTimeout = true
			h.runCall(c)
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"14_write_503_committed_digest_ok", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall(permission.Allow, "503", true, "match"))
			return h
		}},
		{"15_write_307_no_replay_unknown", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(wCall(permission.Allow, "307", false, "match"))
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"16_write_truncated_digest_mismatch", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			h.competingCommit()
			h.runCall(wCall(permission.Allow, "truncated", false, "match"))
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"17_write_409_conflict_status_ok", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.competingCommit()
			h.runCall(wCall(permission.Allow, "conflict", false, "match"))
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"18_write_503_late_commit_status", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			h.runCall(wCall(permission.Allow, "503", false, "match"))
			h.lateCommit()
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"19_uncertain_skip_receipt_renew_fail", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			c := wCall(permission.Allow, "503", true, "match")
			c.inFlight = func(h *formalTraceHarness) { h.renewFail(2) }
			h.runCall(c)
			h.renewSuccess()
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"20_uncertain_skip_receipt_cancel", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			c := wCall(permission.Allow, "503", false, "match")
			c.inFlight = (*formalTraceHarness).streamCancel
			h.runCall(c)
			return h
		}},
		{"21_write_403_denied_latches", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "standard", 0, 0)
			h.runCall(wCall(permission.Allow, "denied", false, "match"))
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"22_invalid_payload_latches", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(callPlan{tool: "teamhub_run_reply", arguments: `{"text":"NO_REPLY"}`, stepAction: "write", invalid: true})
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"23_gate_closed_early_reject", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.gateClose()
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			h.runCall(sCall(permission.Allow, "match"))
			return h
		}},
		{"24_standard_status_nonconfirm_grant_denied", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "standard", 0, 25*time.Millisecond)
			h.runCall(sCall(permission.Allow, "unknown"))
			h.runCall(sCall(permission.Allow, "conflict"))
			h.grantExpire()
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			h.renewSuccess()
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
			return h
		}},
		{"25_status_403_denied_latches", func(t *testing.T) *formalTraceHarness {
			h := newFormalTraceHarness(t, "reviewed", 0, 0)
			h.runCall(sCall(permission.Allow, "denied"))
			h.runCall(wCall(permission.Allow, "confirmed", false, "match"))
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
				h.record("Quiescent", "", nil, "")
			}
			h.writeJSONL(outDir, name)
		})
	}
}

func maybeRandomEnv(rng *rand.Rand, h *formalTraceHarness, inFlight bool) {
	switch rng.IntN(12) {
	case 0:
		if !inFlight || rng.IntN(2) == 0 {
			h.gateClose()
		}
	case 1:
		if !inFlight {
			h.cliDecline()
		}
	case 2:
		h.renewFail(rng.IntN(4))
	case 3:
		if h.renewCount < 3 {
			h.renewSuccess()
		}
	case 4:
		h.competingCommit()
	case 5:
		h.lateCommit()
	case 6:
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
			p.arguments, p.invalid = `{"receipt":"invalid"}`, true
		}
		return p
	}
	if rng.IntN(10) == 0 {
		return callPlan{tool: "teamhub_run_reply", arguments: `{"text":"hi","room_id":"tampered"}`, stepAction: "write", invalid: true}
	}
	vs := []permission.Decision{permission.Allow, permission.Allow, permission.NeedsApproval, permission.Deny, permission.Unavailable}
	wms := []string{"confirmed", "denied", "503", "307", "truncated", "badstate"}
	rms := []string{"match", "match", "503", "403"}
	v, wm, rm := vs[rng.IntN(len(vs))], wms[rng.IntN(len(wms))], rms[rng.IntN(len(rms))]
	if h.slot() == "other" && rng.IntN(2) == 0 {
		wm = "conflict"
	}
	p := wCall(v, wm, rng.IntN(2) == 0, rm)
	if h.reviewMode == "reviewed" && v == permission.Allow && rng.IntN(4) == 0 {
		p.reviewHold = func(h *formalTraceHarness) { maybeRandomEnv(rng, h, false) }
	}
	if (wm == "503" || wm == "307") && rng.IntN(4) == 0 {
		p.inFlight = func(h *formalTraceHarness) { maybeRandomEnv(rng, h, true) }
	}
	return p
}
