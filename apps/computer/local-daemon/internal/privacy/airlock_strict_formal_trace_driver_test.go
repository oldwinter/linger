//go:build formal_trace

package privacy

import (
	"bytes"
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

type observedIncomingReq struct {
	session          string
	kind             string
	protocol         string
	defect           string
	secret           string
	opaque           string
	wireHasRawSecret bool
}

// observeIncomingRequest derives RequestArrive attributes exclusively from the actual
// *http.Request, actual serialized wire bytes, and armed trailer transport state
// (zero fields copied from airlockReqPlan).
func observeIncomingRequest(
	req *http.Request,
	wireBody []byte,
	earlyTrailerArmed bool,
	lateTrailerArmed bool,
) observedIncomingReq {
	sess := trustedSessionFromCtx(req)
	path := ""
	rawQuery := ""
	if req.URL != nil {
		path = req.URL.Path
		rawQuery = req.URL.RawQuery
	}

	var kind, proto string
	switch {
	case strings.HasSuffix(path, "/v1/messages"):
		kind, proto = "inference", "anthropic"
	case strings.HasSuffix(path, "/v1/chat/completions"), strings.HasSuffix(path, "/v1/responses"):
		kind, proto = "inference", "openai"
	case strings.Contains(path, "/v1beta/"):
		kind, proto = "unsupported_proto", "none"
	default:
		kind, proto = "readonly", "none"
	}

	defect := "none"
	ctVals := req.Header.Values("Content-Type")
	switch {
	case len(req.Header.Values("Upgrade")) > 0 || len(req.Header.Values("Trailer")) > 0:
		defect = "boundary_transport"
	case kind == "inference" && req.Method != http.MethodPost:
		defect = "boundary_transport"
	case kind == "readonly" && (req.ContentLength > 0 || len(wireBody) > 0 || hasNonEmptyContentEncoding(req.Header)):
		defect = "boundary_transport"
	case containsAnyRawSecret(path) || rawQuery != "":
		defect = "boundary_meta"
	case hasSensitiveOrDisallowedHeader(req.Header, kind == "readonly"):
		defect = "boundary_meta"
	case kind == "inference" && (hasNonEmptyContentEncoding(req.Header) ||
		len(ctVals) != 1 || !isJSONContentType(ctVals[0]) ||
		req.Body == nil || int64(len(wireBody)) > formalMaxPayloadBytes):
		defect = "framing_reject"
	case kind == "inference" && isMalformedJSONObject(wireBody):
		defect = "framing_reject"
	case earlyTrailerArmed:
		defect = "early_trailer"
	case lateTrailerArmed:
		defect = "late_trailer"
	}

	secret := "none"
	opaque := "none"
	if kind == "inference" && (defect == "none" || defect == "early_trailer" || defect == "late_trailer") {
		switch {
		case bytes.Contains(wireBody, []byte("data:text/plain;base64,")):
			secret = "unrewritable"
		case bytes.Contains(wireBody, []byte(sessionHighSecret(sess))):
			secret = "mutable_high"
		case bytes.Contains(wireBody, []byte(sessionMedSecret(sess))):
			secret = "mutable_med"
		}
		other := otherSessionID(sess)
		switch {
		case bytes.Contains(wireBody, []byte(sessionOpaqueK1(other))) || bytes.Contains(wireBody, []byte(sessionOpaqueK2(other))):
			opaque = "tok_other"
		case bytes.Contains(wireBody, []byte(`"signature":`)) &&
			(bytes.Contains(wireBody, []byte(sessionOpaqueK2(sess))) || bytes.Contains(wireBody, []byte(sessionOpaqueK1(sess)))):
			opaque = "tok_self_k2"
		case bytes.Contains(wireBody, []byte(sessionOpaqueK1(sess))):
			opaque = "tok_self_k1"
		case bytes.Contains(wireBody, []byte("data:image/png;base64,")) ||
			bytes.Contains(wireBody, []byte("image_generation_call")) ||
			bytes.Contains(wireBody, []byte(`"extra_blob"`)) ||
			bytes.Contains(wireBody, []byte(`\"wrap\"`)):
			opaque = "opaque_payload"
		}
	}

	return observedIncomingReq{
		session:          sess,
		kind:             kind,
		protocol:         proto,
		defect:           defect,
		secret:           secret,
		opaque:           opaque,
		wireHasRawSecret: secret != "none",
	}
}

func hasSensitiveOrDisallowedHeader(hdr http.Header, isReadOnly bool) bool {
	if isReadOnly && len(hdr.Values("Content-Type")) > 1 {
		return true
	}
	for _, ct := range hdr.Values("Content-Type") {
		if hasDisallowedHeaderContentTypeParams(ct) {
			return true
		}
	}
	for name, vals := range hdr {
		if isSkippedAirlockRequestHeader(strings.ToLower(name)) {
			continue
		}
		for _, v := range vals {
			if containsAnyRawSecret(v) {
				return true
			}
		}
	}
	return false
}

func isMalformedJSONObject(raw []byte) bool {
	if len(raw) == 0 {
		return true
	}
	doc, _, err := decodeStrictJSONObject(raw)
	return err != nil || doc == nil
}

func observeEchoKeyFromWire(rawResp string) string {
	switch {
	case strings.Contains(rawResp, "{{EMAIL_1}}"):
		return "email_1"
	case strings.Contains(rawResp, "{{SECRET_1}}"):
		return "secret_1"
	case strings.Contains(rawResp, "{{EMAIL_99}}"):
		return "unknown"
	default:
		return "none"
	}
}

func isOpaqueTokenRejectionReason(reason string) bool {
	switch reason {
	case "opaque_multimodal:redacted_thinking.data",
		"opaque_multimodal:encrypted_content",
		"opaque_multimodal:encrypted_index",
		"opaque_multimodal:signature",
		"opaque_multimodal:thought_signature":
		return true
	default:
		return false
	}
}

func (h *airlockTraceHarness) clearRequestToIdle(outcome string) {
	h.reqPhase = "idle"
	h.reqSession = "none"
	h.reqKind = "none"
	h.reqProtocol = "none"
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

// emitInspectPass derives ready_to_send action and wire/rewrite flags strictly from
// live Vault access/key observations and actual upstream wire bytes (zero airlockReqPlan reads).
func (h *airlockTraceHarness) emitInspectPass(scanSnap, readySnap airlockSnapshot, wireBody string, hasWire bool) {
	h.reqPhase = "ready_to_send"
	h.opaqueValidated = true

	if hasWire {
		actualHasRaw := containsAnyRawSecret(wireBody)
		hasEmailPH := strings.Contains(wireBody, "{{EMAIL_1}}")
		hasSecretPH := strings.Contains(wireBody, "{{SECRET_1}}")
		h.wireHasRawSecret = actualHasRaw
		h.rewrittenClean = !actualHasRaw && (hasEmailPH || hasSecretPH)
		switch {
		case hasSecretPH:
			h.recordAt("InspectOwnerOverrideMask", readySnap)
		case hasEmailPH:
			h.recordAt("InspectPseudonymizeMedium", readySnap)
		default:
			h.recordAt("InspectAllowClean", readySnap)
		}
		return
	}

	// Pre-dispatch checkpoint (L763 late_trailer or preSendHook before L790): derive strictly
	// from live Vault.accessSeq increment, live Vault keys, and live DecisionResolver state.
	vaultMutated := readySnap.vaultAccessSeq > scanSnap.vaultAccessSeq
	switch {
	case vaultMutated && h.resolverInvoked && containsString(readySnap.vaultKeys[h.reqSession], "secret_1"):
		h.rewrittenClean = true
		h.wireHasRawSecret = false
		h.recordAt("InspectOwnerOverrideMask", readySnap)
	case vaultMutated && containsString(readySnap.vaultKeys[h.reqSession], "email_1"):
		h.rewrittenClean = true
		h.wireHasRawSecret = false
		h.recordAt("InspectPseudonymizeMedium", readySnap)
	default:
		h.rewrittenClean = false
		h.recordAt("InspectAllowClean", readySnap)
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
	configuredChoice := p.decisionChoice
	act := &activeReqRuntime{
		plan:         p,
		usingHandler: p.useHandler,
		resolveChoiceFn: func(_ context.Context, _ string, _ PolicyDecision) DecisionChoice {
			return configuredChoice
		},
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
		cancel()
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
	}()

	req, wireReqBody, earlyArmed, lateArmed := h.buildHTTPRequest(ctx, p, act)
	obs := observeIncomingRequest(req, wireReqBody, earlyArmed, lateArmed)
	if obs.session != p.session || obs.kind != p.kind || obs.defect != p.defect ||
		obs.secret != p.secret || obs.opaque != p.opaque {
		h.t.Fatalf("observed incoming HTTP request %+v does not match fixture plan %+v", obs, p)
	}
	preSnap := h.captureSnapshot()

	h.downgradeAttempted = false
	h.reqCount++
	h.reqPhase = "inspecting"
	h.reqSession = obs.session
	h.reqKind = obs.kind
	h.reqProtocol = obs.protocol
	h.reqDefect = obs.defect
	h.reqSecret = obs.secret
	h.reqOpaque = obs.opaque
	h.scanDone = false
	h.rewrittenClean = false
	h.wireHasRawSecret = obs.wireHasRawSecret
	h.opaqueValidated = false
	h.resolverInvoked = false
	h.resolverChoice = "none"
	h.ssePending = "none"
	h.sseOpaquePending = "none"
	h.clearStepWitnesses()
	h.recordStep(airlockTraceStep{
		Action:   "RequestArrive",
		Session:  obs.session,
		Kind:     obs.kind,
		Protocol: obs.protocol,
		Defect:   obs.defect,
		Secret:   obs.secret,
		Opaque:   obs.opaque,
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
		if strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "text/event-stream") &&
			resp.StatusCode == http.StatusOK {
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
			if ev.sessionID != h.reqSession {
				h.t.Fatalf("DecisionResolver session mismatch: got %q, want %q", ev.sessionID, h.reqSession)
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
			ss := act.scanSnap
			rs := act.readySnap
			act.mu.Unlock()
			if !readyEmitted {
				h.emitInspectPass(ss, rs, "", false)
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
	if h.upstreamHasRaw.Load() || containsAnyRawSecret(arr.body) {
		h.t.Fatalf("CRITICAL: raw secret leaked to upstream wire body: %q", arr.body)
	}
	if h.reqSecret == "mutable_med" && !strings.Contains(arr.body, "{{EMAIL_1}}") {
		h.t.Fatalf("expected masked placeholder {{EMAIL_1}} in upstream wire body, got: %q", arr.body)
	}
	if h.reqSecret == "mutable_high" && !strings.Contains(arr.body, "{{SECRET_1}}") {
		h.t.Fatalf("expected masked placeholder {{SECRET_1}} in upstream wire body, got: %q", arr.body)
	}

	if !readyEmitted {
		act.mu.Lock()
		hasReady := act.readyObserved
		ss := act.scanSnap
		rs := act.readySnap
		act.mu.Unlock()
		if !hasReady {
			h.t.Fatalf("missing genuine ready_to_send observation before upstream dispatch")
		}
		h.emitInspectPass(ss, rs, arr.body, true)
	} else {
		// Re-verify pre-send observation against actual upstream wire bytes.
		h.wireHasRawSecret = containsAnyRawSecret(arr.body)
	}

	h.reqPhase = "upstream_inflight"
	h.record("DispatchUpstream")

	if p.inFlightHook != nil {
		p.inFlightHook(h)
	}
	preRespSeq := h.captureSnapshot().opaqueAccessSeq
	arr.release()

	if arr.sseWriter != nil {
		if handlerPW != nil {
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
		if out.err != nil || out.resp == nil || out.status != http.StatusOK {
			h.t.Fatalf("RoundTrip SSE failed: status=%d err=%v resp=%v", out.status, out.err, out.resp)
		}
		h.driveSSEScript(p, arr.sseWriter, out.resp.Body, true)
		return
	}

	var out formalCallOutcome
	select {
	case out = <-done:
	case <-time.After(formalChanTimeout):
		h.t.Fatalf("timed out waiting for upstream response")
	}
	if out.err != nil {
		h.t.Fatalf("unexpected transport/read error: %v", out.err)
	}

	sent := act.getUpstreamSent()
	obsEchoKey := observeEchoKeyFromWire(sent.body)
	rehydSess, rehydKey := detectRehydrated(out.body)
	if rehydSess == "multi_invalid" {
		h.t.Fatalf("CRITICAL: multiple secrets appeared in response: %q", out.body)
	}
	postSnap := h.captureSnapshot()
	obsCaptureKind := observeCapturedTokenKind(preRespSeq, postSnap, h.reqSession)

	switch {
	case out.status < 200 || out.status >= 300:
		if out.status != http.StatusInternalServerError {
			h.t.Fatalf("non2xx expected HTTP 500, got %d", out.status)
		}
		if obsCaptureKind != "none" || postSnap.opaqueAccessSeq != preRespSeq {
			h.t.Fatalf("CRITICAL: non-2xx response mutated opaqueTokenStore (seq %d->%d kind=%q)",
				preRespSeq, postSnap.opaqueAccessSeq, obsCaptureKind)
		}
		if rehydSess != "none" && rehydSess != h.reqSession {
			h.t.Fatalf("CRITICAL: non-2xx cross-session rehydration: got %s for %s", rehydSess, h.reqSession)
		}
		h.lastRehydratedFrom = rehydSess
		h.lastRehydratedKey = rehydKey
		h.lastCapturedToken = "none"
		switch obsEchoKey {
		case "none":
			h.lastEchoKind = "none"
		case "unknown":
			h.lastEchoKind = "forged"
		default:
			h.lastEchoKind = "self"
		}
		outcome := "upstream_error"
		if rehydSess != "none" {
			outcome = "upstream_error_rehydrated"
		}
		h.clearRequestToIdle(outcome)
		h.recordStep(airlockTraceStep{Action: "UpstreamNon2xx", EchoKey: obsEchoKey}, postSnap)

	case int64(len(sent.body)) > formalMaxPayloadBytes:
		if rehydSess != "none" {
			h.t.Fatalf("oversized JSON unexpectedly rehydrated %s/%s", rehydSess, rehydKey)
		}
		if obsCaptureKind != "none" || postSnap.opaqueAccessSeq != preRespSeq {
			h.t.Fatalf("oversized JSON unexpectedly captured opaque token (seq %d->%d)", preRespSeq, postSnap.opaqueAccessSeq)
		}
		h.lastRehydratedFrom = "none"
		h.lastRehydratedKey = "none"
		h.lastCapturedToken = "none"
		h.lastEchoKind = "none"
		h.clearRequestToIdle("resp_json_oversized")
		h.recordAt("UpstreamJsonOversized", postSnap)

	default:
		if out.status != http.StatusOK {
			h.t.Fatalf("json response expected HTTP 200, got %d (body=%q)", out.status, out.body)
		}
		if rehydSess != "none" && rehydSess != h.reqSession {
			h.t.Fatalf("CRITICAL: cross-session rehydration: got %s/%s for %s", rehydSess, rehydKey, h.reqSession)
		}
		if obsCaptureKind != p.captureKind {
			h.t.Fatalf("observed opaque capture kind = %q, test expected %q (seq %d->%d)",
				obsCaptureKind, p.captureKind, preRespSeq, postSnap.opaqueAccessSeq)
		}
		if obsEchoKey != p.echoKey {
			h.t.Fatalf("observed echoed placeholder key = %q, test expected %q", obsEchoKey, p.echoKey)
		}
		h.lastRehydratedFrom = rehydSess
		h.lastRehydratedKey = rehydKey
		h.lastCapturedToken = obsCaptureKind
		var outcome string
		switch {
		case obsEchoKey == "none":
			h.lastEchoKind = "none"
			outcome = "resp_json_clean"
		case rehydSess != "none":
			h.lastEchoKind = "self"
			outcome = "resp_json_rehydrated"
		default:
			if obsEchoKey == "unknown" {
				h.lastEchoKind = "forged"
			} else {
				h.lastEchoKind = "self"
			}
			outcome = "resp_json_opaque"
		}
		h.clearRequestToIdle(outcome)
		h.recordStep(airlockTraceStep{
			Action:      "UpstreamJsonResponse",
			EchoKey:     obsEchoKey,
			CaptureKind: obsCaptureKind,
		}, postSnap)
	}
}

func (h *airlockTraceHarness) assertExactRejection(
	p airlockReqPlan,
	out formalCallOutcome,
	wantStatus int,
	wantReason string,
	wantClose bool,
) AuditRecord {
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
	return lastAudit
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
	postSnap := h.captureSnapshot()

	if out.status == http.StatusOK && postSnap.upstreamCount == preSnap.upstreamCount+1 {
		h.clearRequestToIdle("passthrough_ok")
		h.recordAt("ReadOnlyPassthrough", postSnap)
		return
	}

	if postSnap.upstreamCount != preSnap.upstreamCount {
		h.t.Fatalf("CRITICAL: rejected/blocked request incremented upstreamCount (%d -> %d)",
			preSnap.upstreamCount, postSnap.upstreamCount)
	}

	reason := out.header.Get("X-Linger-Privacy-Msg")
	switch {
	case reason == "upgrade_not_allowed":
		h.assertExactRejection(p, out, http.StatusForbidden, "upgrade_not_allowed", true)
		h.clearRequestToIdle("rejected_boundary")
		h.recordAt("BoundaryRejectTransport", postSnap)
	case reason == "inference_method_not_allowed":
		h.assertExactRejection(p, out, http.StatusMethodNotAllowed, "inference_method_not_allowed", false)
		h.clearRequestToIdle("rejected_boundary")
		h.recordAt("BoundaryRejectTransport", postSnap)
	case reason == "readonly_method_body_not_allowed":
		h.assertExactRejection(p, out, http.StatusForbidden, "readonly_method_body_not_allowed", false)
		h.clearRequestToIdle("rejected_boundary")
		h.recordAt("BoundaryRejectTransport", postSnap)
	case reason == "unsupported_content_encoding" && h.reqKind == "readonly":
		h.assertExactRejection(p, out, http.StatusUnsupportedMediaType, "unsupported_content_encoding", false)
		h.clearRequestToIdle("rejected_boundary")
		h.recordAt("BoundaryRejectTransport", postSnap)
	case reason == "trailer_not_allowed" && !act.bodyDrained.Load():
		h.assertExactRejection(p, out, http.StatusForbidden, "trailer_not_allowed", true)
		h.clearRequestToIdle("rejected_boundary")
		h.recordAt("BoundaryRejectTransport", postSnap)

	case reason == "sensitive_request_path":
		h.assertExactRejection(p, out, http.StatusForbidden, "sensitive_request_path", false)
		h.clearRequestToIdle("rejected_boundary")
		h.recordAt("BoundaryRejectMeta", postSnap)
	case reason == "sensitive_query_string":
		h.assertExactRejection(p, out, http.StatusForbidden, "sensitive_query_string", false)
		h.clearRequestToIdle("rejected_boundary")
		h.recordAt("BoundaryRejectMeta", postSnap)
	case reason == "invalid_query_encoding":
		h.assertExactRejection(p, out, http.StatusBadRequest, "invalid_query_encoding", false)
		h.clearRequestToIdle("rejected_boundary")
		h.recordAt("BoundaryRejectMeta", postSnap)
	case reason == "sensitive_request_header":
		h.assertExactRejection(p, out, http.StatusForbidden, "sensitive_request_header", false)
		h.clearRequestToIdle("rejected_boundary")
		h.recordAt("BoundaryRejectMeta", postSnap)

	case strings.HasPrefix(reason, "unsupported_protocol"):
		h.assertExactRejection(p, out, http.StatusForbidden, "unsupported_protocol_gemini", false)
		h.clearRequestToIdle("rejected_proto")
		h.recordAt("RejectUnsupportedProto", postSnap)

	case reason == "unsupported_content_encoding":
		h.assertExactRejection(p, out, http.StatusUnsupportedMediaType, "unsupported_content_encoding", false)
		h.clearRequestToIdle("rejected_framing")
		h.recordAt("FramingReject", postSnap)
	case reason == "duplicate_content_type":
		h.assertExactRejection(p, out, http.StatusForbidden, "duplicate_content_type", true)
		h.clearRequestToIdle("rejected_framing")
		h.recordAt("FramingReject", postSnap)
	case reason == "unsupported_content_type":
		h.assertExactRejection(p, out, http.StatusUnsupportedMediaType, "unsupported_content_type", false)
		h.clearRequestToIdle("rejected_framing")
		h.recordAt("FramingReject", postSnap)
	case reason == "payload_too_large":
		h.assertExactRejection(p, out, http.StatusRequestEntityTooLarge, "payload_too_large", false)
		h.clearRequestToIdle("rejected_framing")
		h.recordAt("FramingReject", postSnap)
	case reason == "invalid_json":
		h.assertExactRejection(p, out, http.StatusBadRequest, "invalid_json", false)
		h.clearRequestToIdle("rejected_framing")
		h.recordAt("FramingReject", postSnap)

	case reason == "trailer_not_allowed" && !act.scanObserved:
		h.assertExactRejection(p, out, http.StatusForbidden, "trailer_not_allowed", true)
		if postSnap.vaultState[h.reqSession] != preSnap.vaultState[h.reqSession] ||
			len(postSnap.vaultKeys[h.reqSession]) != len(preSnap.vaultKeys[h.reqSession]) {
			h.t.Fatalf("CRITICAL: early_trailer mutated Vault before rejection")
		}
		h.clearRequestToIdle("rejected_early_trailer")
		h.recordAt("EarlyTrailerReject", postSnap)

	case reason == "trailer_not_allowed" && act.scanObserved:
		h.assertExactRejection(p, out, http.StatusForbidden, "trailer_not_allowed", true)
		if !readyEmitted {
			act.mu.Lock()
			ss := act.scanSnap
			act.mu.Unlock()
			h.emitInspectPass(ss, postSnap, "", false)
		}
		h.clearRequestToIdle("rejected_late_trailer")
		h.recordAt("LateTrailerReject", postSnap)

	case reason == "unrewritable_sensitive_content":
		h.assertExactRejection(p, out, http.StatusForbidden, "unrewritable_sensitive_content", false)
		if postSnap.vaultState[h.reqSession] != preSnap.vaultState[h.reqSession] {
			h.t.Fatalf("CRITICAL: unrewritable slot mutated Vault before blocking")
		}
		h.clearRequestToIdle("blocked_unrewritable")
		h.recordAt("PolicyBlockUnrewritable", postSnap)

	case reason == ReasonOrgCloudOverrideDisallowed:
		h.assertExactRejection(p, out, http.StatusForbidden, ReasonOrgCloudOverrideDisallowed, false)
		h.clearRequestToIdle("blocked_org_override")
		h.recordAt("PolicyOrgRejectOverride", postSnap)

	case strings.HasPrefix(reason, "opaque_multimodal:"):
		h.assertExactRejection(p, out, http.StatusForbidden, "opaque_multimodal:", false)
		if isOpaqueTokenRejectionReason(reason) {
			h.clearRequestToIdle("rejected_untrusted_token")
			h.recordAt("StrictRejectUntrustedToken", postSnap)
		} else {
			h.clearRequestToIdle("rejected_opaque")
			h.recordAt("StrictRejectOpaquePayload", postSnap)
		}

	case act.resolverObserved && h.resolverChoice != "override_mask":
		wantStatus := http.StatusForbidden
		if h.resolverChoice == "fallback_local" {
			wantStatus = http.StatusPreconditionRequired
		}
		rec := h.assertExactRejection(p, out, wantStatus, "", false)
		if h.resolverChoice == "fallback_local" && rec.DecisionChoice != DecisionFallbackLocal {
			h.t.Fatalf("expected AuditRecord.DecisionChoice=%q, got %q", DecisionFallbackLocal, rec.DecisionChoice)
		}
		if h.resolverChoice == "abort" && rec.DecisionChoice != DecisionAbort {
			h.t.Fatalf("expected AuditRecord.DecisionChoice=%q, got %q", DecisionAbort, rec.DecisionChoice)
		}
		h.clearRequestToIdle("blocked_policy")
		h.recordAt("PolicyBlockHighRisk", postSnap)

	default:
		h.t.Fatalf("unhandled real Airlock rejection: status=%d reason=%q scan=%v resolver=%v/%q body=%q",
			out.status, reason, act.scanObserved, act.resolverObserved, h.resolverChoice, out.body)
	}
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
