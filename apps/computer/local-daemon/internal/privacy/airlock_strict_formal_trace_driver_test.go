//go:build formal_trace

package privacy

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func (h *airlockTraceHarness) clearRequestToIdle(outcome string) {
	h.reqPhase = "idle"
	h.reqSession = "none"
	h.reqKind = "none"
	h.reqDefect = "none"
	h.reqSecret = "none"
	h.reqOpaque = "none"
	h.scanDone = false
	h.rewrittenClean = false
	h.wireHasRawSecret = false
	h.opaqueValidated = false
	h.resolverInvoked = false
	h.resolverChoice = "none"
	h.ssePending = "none"
	h.sseOpaquePending = "none"
	h.lastOutcome = outcome
}

func detectRehydrated(respBody string) (session string, key string) {
	hasS1Med := strings.Contains(respBody, formalSecretMedS1)
	hasS1High := strings.Contains(respBody, formalSecretHighS1)
	hasS2Med := strings.Contains(respBody, formalSecretMedS2)
	hasS2High := strings.Contains(respBody, formalSecretHighS2)
	hits := 0
	for _, ok := range []bool{hasS1Med, hasS1High, hasS2Med, hasS2High} {
		if ok {
			hits++
		}
	}
	if hits > 1 {
		return "multi_invalid", "multi_invalid"
	}
	switch {
	case hasS1Med:
		return "s1", "email_1"
	case hasS1High:
		return "s1", "secret_1"
	case hasS2Med:
		return "s2", "email_1"
	case hasS2High:
		return "s2", "secret_1"
	default:
		return "none", "none"
	}
}

func containsString(items []string, target string) bool {
	for _, s := range items {
		if s == target {
			return true
		}
	}
	return false
}

func (h *airlockTraceHarness) emitInspectPass(p airlockReqPlan, readySnap airlockSnapshot) {
	h.reqPhase = "ready_to_send"
	h.opaqueValidated = true
	switch p.secret {
	case "none":
		h.recordAt("InspectAllowClean", readySnap)
	case "mutable_med":
		if !containsString(readySnap.vaultKeys[p.session], "email_1") {
			h.t.Fatalf("expected vault[%s] to hold email_1 at ready_to_send, got %v", p.session, readySnap.vaultKeys[p.session])
		}
		h.rewrittenClean = true
		h.wireHasRawSecret = false
		h.recordAt("InspectPseudonymizeMedium", readySnap)
	case "mutable_high":
		if !h.resolverInvoked || h.resolverChoice != "override_mask" {
			h.t.Fatalf("CRITICAL: mutable_high reached ready_to_send without override_mask consent (invoked=%v choice=%q)",
				h.resolverInvoked, h.resolverChoice)
		}
		if !containsString(readySnap.vaultKeys[p.session], "secret_1") {
			h.t.Fatalf("expected vault[%s] to hold secret_1 at ready_to_send, got %v", p.session, readySnap.vaultKeys[p.session])
		}
		h.rewrittenClean = true
		h.wireHasRawSecret = false
		h.recordAt("InspectOwnerOverrideMask", readySnap)
	default:
		h.t.Fatalf("unexpected secret %q reaching ready_to_send", p.secret)
	}
}

func (h *airlockTraceHarness) runRequest(p airlockReqPlan) {
	h.t.Helper()
	if p.defect == "" {
		p.defect = "none"
	}
	if p.secret == "" {
		p.secret = "none"
	}
	if p.opaque == "" {
		p.opaque = "none"
	}
	if p.echoKey == "" {
		p.echoKey = "none"
	}
	if p.captureKind == "" {
		p.captureKind = "none"
	}

	h.auditObs.take()
	ctx, cancel := context.WithTimeout(context.Background(), formalChanTimeout)
	act := &activeReqRuntime{
		plan:          p,
		readyToSendCh: make(chan struct{}, 1),
		readyResumeCh: make(chan struct{}),
		scanCh:        make(chan airlockSnapshot, 1),
		scanResumeCh:  make(chan struct{}),
		resolveCh:     make(chan resolverEvent, 1),
		resolveResume: make(chan struct{}),
		cancelCtx:     cancel,
	}
	h.mu.Lock()
	h.active = act
	h.mu.Unlock()

	done := make(chan formalCallOutcome, 1)
	reqExited := make(chan struct{})
	var handlerPW *pipeFlushingResponseWriter
	var handlerPR *io.PipeReader
	if p.useHandler && p.upstreamMode == "sse" {
		handlerPW, handlerPR = newPipeFlushingResponseWriter()
	}

	var latestArrival *upstreamArrival
	defer func() {
		act.releaseAll()
		if latestArrival != nil {
			latestArrival.release()
			if latestArrival.sseWriter != nil {
				_ = latestArrival.sseWriter.Close()
			}
		}
		if handlerPR != nil {
			_ = handlerPR.Close()
		}
		select {
		case <-reqExited:
		case <-time.After(formalChanTimeout):
			h.t.Errorf("timed out joining request goroutine for %+v", p)
		}
		h.mu.Lock()
		if h.active == act {
			h.active = nil
		}
		h.mu.Unlock()
		cancel()
	}()

	req := h.buildHTTPRequest(ctx, p, act)
	preSnap := h.captureSnapshot()

	h.downgradeAttempted = false
	h.reqCount++
	h.reqPhase = "inspecting"
	h.reqSession = p.session
	h.reqKind = p.kind
	h.reqDefect = p.defect
	h.reqSecret = p.secret
	h.reqOpaque = p.opaque
	h.scanDone = false
	h.rewrittenClean = false
	h.wireHasRawSecret = p.secret != "none"
	h.opaqueValidated = false
	h.resolverInvoked = false
	h.resolverChoice = "none"
	h.ssePending = "none"
	h.sseOpaquePending = "none"
	h.clearStepWitnesses()
	h.recordStep(airlockTraceStep{
		Action:  "RequestArrive",
		Session: p.session,
		Kind:    p.kind,
		Defect:  p.defect,
		Secret:  p.secret,
		Opaque:  p.opaque,
	}, preSnap)

	go func() {
		defer close(reqExited)
		if p.useHandler {
			if handlerPW != nil {
				defer handlerPW.closeWriter()
				h.handler.ServeHTTP(handlerPW, req)
				done <- formalCallOutcome{status: handlerPW.status, header: handlerPW.header}
				return
			}
			rec := httptest.NewRecorder()
			h.handler.ServeHTTP(rec, req)
			res := rec.Result()
			b, readErr := io.ReadAll(res.Body)
			_ = res.Body.Close()
			done <- formalCallOutcome{status: res.StatusCode, header: res.Header, body: string(b), err: readErr}
			return
		}
		resp, err := h.rt.RoundTrip(req)
		if err != nil {
			done <- formalCallOutcome{err: err}
			return
		}
		if p.upstreamMode == "sse" && resp.StatusCode == http.StatusOK &&
			strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "text/event-stream") {
			done <- formalCallOutcome{status: resp.StatusCode, header: resp.Header, resp: resp}
			return
		}
		b, readErr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		done <- formalCallOutcome{status: resp.StatusCode, header: resp.Header, body: string(b), err: readErr}
	}()

	readyEmitted := false
	deadline := time.NewTimer(formalChanTimeout)
	defer deadline.Stop()

	for {
		select {
		case scanSnap := <-act.scanCh:
			h.reqPhase = "policy_eval"
			h.scanDone = true
			h.recordAt("DecodeAndScanPass", scanSnap)
			act.scanDoneOnce.Do(func() { close(act.scanResumeCh) })

		case ev := <-act.resolveCh:
			if ev.sessionID != p.session {
				h.t.Fatalf("DecisionResolver session mismatch: got %q, want %q", ev.sessionID, p.session)
			}
			if ev.decision.Action != ActionBlock {
				h.t.Fatalf("DecisionResolver invoked for non-block action %q", ev.decision.Action)
			}
			h.resolverInvoked = true
			h.resolverChoice = ev.choice
			h.recordStep(airlockTraceStep{Action: "PolicyResolveDecision", Choice: ev.choice}, ev.snap)
			act.resolveOnce.Do(func() { close(act.resolveResume) })

		case <-act.readyToSendCh:
			act.mu.Lock()
			rs := act.readySnap
			act.mu.Unlock()
			if !readyEmitted {
				h.emitInspectPass(p, rs)
				readyEmitted = true
			}
			if p.preSendHook != nil {
				p.preSendHook(h)
			}
			act.readyDoneOnce.Do(func() { close(act.readyResumeCh) })

		case arr := <-h.upstreamArrived:
			arrCopy := arr
			latestArrival = &arrCopy
			h.handleUpstreamDispatched(p, act, readyEmitted, &arrCopy, done, handlerPW, handlerPR)
			return

		case out := <-done:
			h.handleDirectSettlement(p, act, preSnap, readyEmitted, out)
			return

		case <-deadline.C:
			h.t.Fatalf("timed out waiting for request %+v", p)
		}
	}
}

func (h *airlockTraceHarness) handleUpstreamDispatched(
	p airlockReqPlan,
	act *activeReqRuntime,
	readyEmitted bool,
	arr *upstreamArrival,
	done <-chan formalCallOutcome,
	handlerPW *pipeFlushingResponseWriter,
	handlerPR *io.PipeReader,
) {
	if h.upstreamHasRaw.Load() {
		h.t.Fatalf("CRITICAL: raw secret leaked to upstream wire body: %q", arr.body)
	}
	if p.secret == "mutable_med" && !strings.Contains(arr.body, "{{EMAIL_1}}") {
		h.t.Fatalf("expected masked placeholder {{EMAIL_1}} in upstream wire body, got: %q", arr.body)
	}
	if p.secret == "mutable_high" && !strings.Contains(arr.body, "{{SECRET_1}}") {
		h.t.Fatalf("expected masked placeholder {{SECRET_1}} in upstream wire body, got: %q", arr.body)
	}

	if !readyEmitted {
		act.mu.Lock()
		hasReady := act.readyObserved
		rs := act.readySnap
		act.mu.Unlock()
		if !hasReady {
			h.t.Fatalf("missing genuine ready_to_send observation before upstream dispatch for %+v", p)
		}
		h.emitInspectPass(p, rs)
	}

	h.reqPhase = "upstream_inflight"
	h.record("DispatchUpstream")

	if p.inFlightHook != nil {
		p.inFlightHook(h)
	}
	preRespSeq := h.captureSnapshot().opaqueAccessSeq
	arr.release()

	if p.upstreamMode == "sse" {
		if arr.sseWriter == nil {
			h.t.Fatal("expected live SSE pipe writer")
		}
		if p.useHandler {
			select {
			case <-handlerPW.headerCh:
			case <-time.After(formalChanTimeout):
				h.t.Fatal("timed out waiting for AirlockHandler SSE response headers")
			}
			if handlerPW.status != http.StatusOK {
				h.t.Fatalf("AirlockHandler SSE status = %d, want 200", handlerPW.status)
			}
			h.driveSSEScript(p, arr.sseWriter, handlerPR, false)
			select {
			case out := <-done:
				if out.err != nil {
					h.t.Fatalf("handler SSE error: %v", out.err)
				}
			case <-time.After(formalChanTimeout):
				h.t.Fatal("timed out joining AirlockHandler SSE outcome")
			}
			return
		}
		var out formalCallOutcome
		select {
		case out = <-done:
		case <-time.After(formalChanTimeout):
			h.t.Fatal("timed out waiting for RoundTrip SSE response headers")
		}
		if out.err != nil || out.resp == nil {
			h.t.Fatalf("RoundTrip SSE failed: err=%v resp=%v", out.err, out.resp)
		}
		if out.status != http.StatusOK {
			h.t.Fatalf("RoundTrip SSE status = %d, want 200", out.status)
		}
		h.driveSSEScript(p, arr.sseWriter, out.resp.Body, true)
		return
	}

	var out formalCallOutcome
	select {
	case out = <-done:
	case <-time.After(formalChanTimeout):
		h.t.Fatalf("timed out waiting for upstream response on %+v", p)
	}
	if out.err != nil {
		h.t.Fatalf("unexpected transport/read error: %v", out.err)
	}

	rehydSess, rehydKey := detectRehydrated(out.body)
	if rehydSess == "multi_invalid" {
		h.t.Fatalf("CRITICAL: multiple secrets appeared in response: %q", out.body)
	}
	postSnap := h.captureSnapshot()

	switch p.upstreamMode {
	case "non2xx":
		if out.status != http.StatusInternalServerError {
			h.t.Fatalf("non2xx expected HTTP 500, got %d", out.status)
		}
		if postSnap.opaqueAccessSeq != preRespSeq {
			h.t.Fatalf("CRITICAL: non-2xx response mutated opaqueTokenStore (seq %d -> %d)", preRespSeq, postSnap.opaqueAccessSeq)
		}
		if rehydSess != "none" && rehydSess != p.session {
			h.t.Fatalf("CRITICAL: non-2xx cross-session rehydration: got %s for %s", rehydSess, p.session)
		}
		h.lastRehydratedFrom = rehydSess
		h.lastRehydratedKey = rehydKey
		h.lastCapturedToken = "none"
		if p.echoKey == "none" {
			h.lastEchoKind = "none"
		} else if p.echoKey == "unknown" {
			h.lastEchoKind = "forged"
		} else {
			h.lastEchoKind = "self"
		}
		outcome := "upstream_error"
		if rehydSess != "none" {
			outcome = "upstream_error_rehydrated"
		}
		h.clearRequestToIdle(outcome)
		h.recordStep(airlockTraceStep{Action: "UpstreamNon2xx", EchoKey: p.echoKey}, postSnap)

	case "json_oversized":
		if out.status != http.StatusOK {
			h.t.Fatalf("json_oversized expected HTTP 200, got %d", out.status)
		}
		if rehydSess != "none" {
			h.t.Fatalf("oversized JSON unexpectedly rehydrated %s/%s", rehydSess, rehydKey)
		}
		if postSnap.opaqueAccessSeq != preRespSeq {
			h.t.Fatalf("oversized JSON unexpectedly captured opaque token (seq %d -> %d)", preRespSeq, postSnap.opaqueAccessSeq)
		}
		h.lastRehydratedFrom = "none"
		h.lastRehydratedKey = "none"
		h.lastCapturedToken = "none"
		h.lastEchoKind = "none"
		h.clearRequestToIdle("resp_json_oversized")
		h.recordAt("UpstreamJsonOversized", postSnap)

	case "json", "":
		if out.status != http.StatusOK {
			h.t.Fatalf("json response expected HTTP 200, got %d (body=%q)", out.status, out.body)
		}
		if rehydSess != "none" && rehydSess != p.session {
			h.t.Fatalf("CRITICAL: cross-session rehydration: got %s/%s for %s", rehydSess, rehydKey, p.session)
		}
		if p.captureKind != "none" {
			if postSnap.opaqueAccessSeq <= preRespSeq || !containsString(postSnap.opaqueTokSet[p.session], p.captureKind) {
				h.t.Fatalf("expected opaque token %q recorded in %s (seq %d->%d, set=%v)",
					p.captureKind, p.session, preRespSeq, postSnap.opaqueAccessSeq, postSnap.opaqueTokSet[p.session])
			}
		} else if postSnap.opaqueAccessSeq != preRespSeq {
			h.t.Fatalf("unexpected opaqueTokenStore capture when captureKind=none (seq %d->%d)", preRespSeq, postSnap.opaqueAccessSeq)
		}
		h.lastRehydratedFrom = rehydSess
		h.lastRehydratedKey = rehydKey
		h.lastCapturedToken = p.captureKind
		var outcome string
		switch {
		case p.echoKey == "none":
			h.lastEchoKind = "none"
			outcome = "resp_json_clean"
		case rehydSess != "none":
			h.lastEchoKind = "self"
			outcome = "resp_json_rehydrated"
		default:
			if p.echoKey == "unknown" {
				h.lastEchoKind = "forged"
			} else {
				h.lastEchoKind = "self"
			}
			outcome = "resp_json_opaque"
		}
		h.clearRequestToIdle(outcome)
		h.recordStep(airlockTraceStep{
			Action:      "UpstreamJsonResponse",
			EchoKey:     p.echoKey,
			CaptureKind: p.captureKind,
		}, postSnap)

	default:
		h.t.Fatalf("unhandled upstreamMode %q", p.upstreamMode)
	}
}

func (h *airlockTraceHarness) assertExactRejection(p airlockReqPlan, out formalCallOutcome, wantStatus int, wantReason string, wantClose bool) {
	h.t.Helper()
	if out.status != wantStatus {
		h.t.Fatalf("%s/%s: HTTP status = %d, want %d (reason=%q body=%q)",
			p.defect, p.defectVariant, out.status, wantStatus, out.header.Get("X-Linger-Privacy-Msg"), out.body)
	}
	gotReason := out.header.Get("X-Linger-Privacy-Msg")
	if wantReason != "" {
		if strings.HasSuffix(wantReason, ":") {
			if !strings.HasPrefix(gotReason, wantReason) {
				h.t.Fatalf("%s/%s: X-Linger-Privacy-Msg = %q, want prefix %q", p.defect, p.defectVariant, gotReason, wantReason)
			}
		} else if gotReason != wantReason {
			h.t.Fatalf("%s/%s: X-Linger-Privacy-Msg = %q, want %q", p.defect, p.defectVariant, gotReason, wantReason)
		}
	}
	if wantClose && !strings.EqualFold(out.header.Get("Connection"), "close") {
		h.t.Fatalf("%s/%s: missing Connection: close header (got %q)", p.defect, p.defectVariant, out.header.Get("Connection"))
	}
	audits := h.auditObs.take()
	if len(audits) == 0 {
		h.t.Fatalf("%s/%s: expected AuditRecord emitted on rejection", p.defect, p.defectVariant)
	}
	lastAudit := audits[len(audits)-1]
	if lastAudit.Action != ActionBlock {
		h.t.Fatalf("%s/%s: AuditRecord.Action = %q, want block", p.defect, p.defectVariant, lastAudit.Action)
	}
	if wantReason != "" {
		if strings.HasSuffix(wantReason, ":") {
			if !strings.HasPrefix(lastAudit.BlockedReason, wantReason) {
				h.t.Fatalf("%s/%s: AuditRecord.BlockedReason = %q, want prefix %q", p.defect, p.defectVariant, lastAudit.BlockedReason, wantReason)
			}
		} else if lastAudit.BlockedReason != wantReason {
			h.t.Fatalf("%s/%s: AuditRecord.BlockedReason = %q, want %q", p.defect, p.defectVariant, lastAudit.BlockedReason, wantReason)
		}
	}
}

func (h *airlockTraceHarness) handleDirectSettlement(
	p airlockReqPlan,
	act *activeReqRuntime,
	preSnap airlockSnapshot,
	readyEmitted bool,
	out formalCallOutcome,
) {
	if out.err != nil {
		h.t.Fatalf("unexpected direct settlement error: %v", out.err)
	}
	if p.kind == "readonly" && p.defect == "none" {
		if out.status != http.StatusOK {
			h.t.Fatalf("readonly passthrough status = %d, want 200", out.status)
		}
		if int(h.upstreamCount.Load()) != preSnap.upstreamCount+1 {
			h.t.Fatalf("readonly passthrough did not reach upstream")
		}
		h.clearRequestToIdle("passthrough_ok")
		h.record("ReadOnlyPassthrough")
		return
	}

	if int(h.upstreamCount.Load()) != preSnap.upstreamCount {
		h.t.Fatalf("CRITICAL: rejected/blocked request incremented upstreamCount (%d -> %d)",
			preSnap.upstreamCount, h.upstreamCount.Load())
	}

	switch p.defect {
	case "boundary_transport":
		switch p.defectVariant {
		case "upgrade":
			h.assertExactRejection(p, out, http.StatusForbidden, "upgrade_not_allowed", true)
		case "declared_trailer":
			h.assertExactRejection(p, out, http.StatusForbidden, "trailer_not_allowed", true)
		case "readonly_body":
			h.assertExactRejection(p, out, http.StatusForbidden, "readonly_method_body_not_allowed", false)
		case "readonly_encoding":
			h.assertExactRejection(p, out, http.StatusUnsupportedMediaType, "unsupported_content_encoding", false)
		case "method_not_allowed":
			h.assertExactRejection(p, out, http.StatusMethodNotAllowed, "inference_method_not_allowed", false)
		default:
			h.assertExactRejection(p, out, http.StatusForbidden, "upgrade_not_allowed", true)
		}
		if act.scanObserved {
			h.t.Fatalf("boundary_transport unexpectedly reached Classifier.Classify")
		}
		h.clearRequestToIdle("rejected_boundary")
		h.record("BoundaryRejectTransport")
		return

	case "boundary_meta":
		switch p.defectVariant {
		case "sensitive_path":
			h.assertExactRejection(p, out, http.StatusForbidden, "sensitive_request_path", false)
		case "query_dup_base64":
			h.assertExactRejection(p, out, http.StatusBadRequest, "invalid_query_encoding", false)
		case "query_depth", "sensitive_query":
			h.assertExactRejection(p, out, http.StatusForbidden, "sensitive_query_string", false)
		case "sensitive_header", "disallowed_ct_param", "readonly_dup_ct", "origin_secret":
			h.assertExactRejection(p, out, http.StatusForbidden, "sensitive_request_header", false)
		default:
			h.assertExactRejection(p, out, http.StatusForbidden, "sensitive_request_header", false)
		}
		if act.scanObserved {
			h.t.Fatalf("boundary_meta unexpectedly reached body Classifier.Classify")
		}
		h.clearRequestToIdle("rejected_boundary")
		h.record("BoundaryRejectMeta")
		return
	}

	if p.kind == "unsupported_proto" {
		h.assertExactRejection(p, out, http.StatusForbidden, "unsupported_protocol_gemini", false)
		h.clearRequestToIdle("rejected_proto")
		h.record("RejectUnsupportedProto")
		return
	}

	switch p.defect {
	case "framing_reject":
		switch p.defectVariant {
		case "content_encoding":
			h.assertExactRejection(p, out, http.StatusUnsupportedMediaType, "unsupported_content_encoding", false)
		case "dup_content_type":
			h.assertExactRejection(p, out, http.StatusForbidden, "duplicate_content_type", true)
		case "non_json_ct":
			h.assertExactRejection(p, out, http.StatusUnsupportedMediaType, "unsupported_content_type", false)
		case "oversized":
			h.assertExactRejection(p, out, http.StatusRequestEntityTooLarge, "payload_too_large", false)
		case "malformed_json", "nil_body":
			h.assertExactRejection(p, out, http.StatusBadRequest, "invalid_json", false)
		default:
			h.assertExactRejection(p, out, http.StatusUnsupportedMediaType, "unsupported_content_type", false)
		}
		if act.scanObserved {
			h.t.Fatalf("framing_reject unexpectedly reached Classifier.Classify")
		}
		h.clearRequestToIdle("rejected_framing")
		h.record("FramingReject")
		return

	case "early_trailer":
		h.assertExactRejection(p, out, http.StatusForbidden, "trailer_not_allowed", true)
		if act.scanObserved {
			h.t.Fatalf("early_trailer unexpectedly ran Classifier.Classify (should fail at L383)")
		}
		postSnap := h.captureSnapshot()
		if postSnap.vaultState[p.session] != preSnap.vaultState[p.session] ||
			len(postSnap.vaultKeys[p.session]) != len(preSnap.vaultKeys[p.session]) {
			h.t.Fatalf("CRITICAL: early_trailer mutated Vault before rejection: before=%v/%v after=%v/%v",
				preSnap.vaultState, preSnap.vaultKeys, postSnap.vaultState, postSnap.vaultKeys)
		}
		h.clearRequestToIdle("rejected_early_trailer")
		h.recordAt("EarlyTrailerReject", postSnap)
		return

	case "late_trailer":
		h.assertExactRejection(p, out, http.StatusForbidden, "trailer_not_allowed", true)
		if !act.scanObserved {
			h.t.Fatalf("late_trailer expected real DecodeAndScanPass before L763 rejection")
		}
		postSnap := h.captureSnapshot()
		if !readyEmitted {
			if p.defectVariant == "inbound_h2_late" {
				h.t.Fatalf("inbound_h2_late expected L763 ready_to_send callback before rejection")
			}
			h.emitInspectPass(p, postSnap)
		}
		if p.secret == "mutable_med" && !containsString(postSnap.vaultKeys[p.session], "email_1") {
			h.t.Fatalf("expected late_trailer+mutable_med to have minted email_1 before L763 rejection")
		}
		h.clearRequestToIdle("rejected_late_trailer")
		h.recordAt("LateTrailerReject", postSnap)
		return
	}

	if !act.scanObserved {
		h.t.Fatalf("expected DecodeAndScanPass observation before policy/strict rejection for %+v", p)
	}

	if p.secret == "unrewritable" {
		h.assertExactRejection(p, out, http.StatusForbidden, "unrewritable_sensitive_content", false)
		postSnap := h.captureSnapshot()
		if postSnap.vaultState[p.session] != preSnap.vaultState[p.session] {
			h.t.Fatalf("CRITICAL: unrewritable slot mutated Vault before blocking")
		}
		h.clearRequestToIdle("blocked_unrewritable")
		h.recordAt("PolicyBlockUnrewritable", postSnap)
		return
	}

	if p.secret == "mutable_high" && h.resolverChoice != "override_mask" {
		wantStatus := http.StatusForbidden
		if p.decisionChoice == DecisionFallbackLocal {
			wantStatus = http.StatusPreconditionRequired
		}
		h.assertExactRejection(p, out, wantStatus, "", false)
		h.clearRequestToIdle("blocked_policy")
		h.record("PolicyBlockHighRisk")
		return
	}

	if p.secret == "mutable_high" && h.resolverChoice == "override_mask" && preSnap.orgDisallowOverride {
		h.assertExactRejection(p, out, http.StatusForbidden, ReasonOrgCloudOverrideDisallowed, false)
		h.clearRequestToIdle("blocked_org_override")
		h.record("PolicyOrgRejectOverride")
		return
	}

	h.assertExactRejection(p, out, http.StatusForbidden, "opaque_multimodal:", false)
	postSnap := h.captureSnapshot()
	if p.secret == "mutable_med" && !containsString(postSnap.vaultKeys[p.session], "email_1") {
		h.t.Fatalf("expected vault[%s] populated with email_1 before strict opaque check", p.session)
	}
	if p.secret == "mutable_high" && !containsString(postSnap.vaultKeys[p.session], "secret_1") {
		h.t.Fatalf("expected vault[%s] populated with secret_1 before strict opaque check", p.session)
	}
	if p.opaque == "opaque_payload" {
		h.clearRequestToIdle("rejected_opaque")
		h.recordAt("StrictRejectOpaquePayload", postSnap)
		return
	}
	h.clearRequestToIdle("rejected_untrusted_token")
	h.recordAt("StrictRejectUntrustedToken", postSnap)
}

func (h *airlockTraceHarness) writeJSONL(dir, name string) {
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
