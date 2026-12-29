//go:build formal_trace

package privacy

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type formalCallOutcome struct {
	status int
	header http.Header
	body   string
	resp   *http.Response
	err    error
}

type trailerOnEOFReadCloser struct {
	reader  *bytes.Reader
	req     *http.Request
	inbound *atomic.Bool
	tripped bool
}

func (t *trailerOnEOFReadCloser) Read(p []byte) (int, error) {
	n, err := t.reader.Read(p)
	if errors.Is(err, io.EOF) && !t.tripped {
		t.tripped = true
		if t.inbound != nil {
			t.inbound.Store(true)
			return n, err
		}
		if t.req.Trailer == nil {
			t.req.Trailer = make(http.Header)
		}
		t.req.Trailer.Set("X-Late-Trailer", "undeclared-exfil")
	}
	return n, err
}

func (t *trailerOnEOFReadCloser) Close() error { return nil }

func (h *airlockTraceHarness) buildHTTPRequest(p airlockReqPlan) *http.Request {
	proto := p.protocol
	if proto == "" {
		proto = ProtocolAnthropicMessages
	}
	ctx := withTrustedSession(context.Background(), p.session)

	var method, targetURL string
	switch p.kind {
	case "readonly":
		method = http.MethodGet
		targetURL = "https://api.example.com/v1/models"
	case "unsupported_proto":
		method = http.MethodPost
		targetURL = "https://api.example.com/v1beta/models/gemini-2.5-pro:generateContent"
	default:
		method = http.MethodPost
		switch proto {
		case ProtocolOpenAIChat:
			targetURL = "https://api.example.com/v1/chat/completions"
		case ProtocolOpenAIResponses:
			targetURL = "https://api.example.com/v1/responses"
		default:
			targetURL = "https://api.example.com/v1/messages"
		}
	}

	if p.defect == "boundary_transport" && p.defectVariant == "method_not_allowed" {
		method = http.MethodGet
	}
	if p.defect == "boundary_meta" {
		switch p.defectVariant {
		case "sensitive_path":
			targetURL = "https://api.example.com/v1/models/" + sessionMedSecret(p.session)
		case "query_depth":
			targetURL += "?q=%2525252561"
		case "query_dup_base64":
			targetURL += "?q=data:text/plain;base64;base64,SGVsbG8="
		case "sensitive_query":
			targetURL += "?email=" + sessionMedSecret(p.session)
		}
	}

	bodyBytes := h.buildRequestBody(p, proto)
	var bodyReader io.ReadCloser
	if p.kind == "readonly" && p.defect != "boundary_transport" {
		bodyReader = http.NoBody
	} else if p.defect == "framing_reject" && p.defectVariant == "nil_body" {
		bodyReader = nil
	} else {
		bodyReader = io.NopCloser(bytes.NewReader(bodyBytes))
	}

	req, err := http.NewRequestWithContext(ctx, method, targetURL, bodyReader)
	if err != nil {
		h.t.Fatalf("NewRequest: %v", err)
	}
	if p.kind != "readonly" {
		req.Header.Set("Content-Type", "application/json")
	}
	if p.spoofHeaders {
		req.Header.Set(HeaderSessionID, otherSessionID(p.session))
		req.Header.Set(HeaderDecisionChoice, string(DecisionPseudonymizeAndSend))
	}

	switch p.defect {
	case "boundary_transport":
		switch p.defectVariant {
		case "upgrade":
			req.Header.Set("Upgrade", "websocket")
		case "declared_trailer":
			req.Header.Set("Trailer", "X-Exfil")
		case "readonly_body":
			req.Body = io.NopCloser(strings.NewReader("smuggled-get-body"))
			req.ContentLength = int64(len("smuggled-get-body"))
		case "readonly_encoding":
			req.Header.Set("Content-Encoding", "gzip")
		case "method_not_allowed":
			req.Body = http.NoBody
			req.ContentLength = 0
		default:
			req.Header.Set("Upgrade", "websocket")
		}
	case "boundary_meta":
		switch p.defectVariant {
		case "sensitive_header":
			req.Header.Set("User-Agent", "agent/"+sessionHighSecret(p.session))
		case "readonly_dup_ct":
			req.Header.Add("Content-Type", "application/json")
			req.Header.Add("Content-Type", "text/plain")
		case "sensitive_path", "query_depth", "query_dup_base64", "sensitive_query":
		default:
			req.Header.Set("Origin", "https://evil.example/"+sessionMedSecret(p.session))
		}
	case "framing_reject":
		switch p.defectVariant {
		case "content_encoding":
			req.Header.Set("Content-Encoding", "gzip")
		case "dup_content_type":
			req.Header.Add("Content-Type", "application/json")
		case "disallowed_ct_param":
			req.Header.Set("Content-Type", "application/json; x-smuggle=1")
		case "non_json_ct":
			req.Header.Set("Content-Type", "text/plain")
		case "oversized":
			big := `{"messages":[{"role":"user","content":"` + strings.Repeat("a", formalMaxPayloadBytes+64) + `"}]}`
			req.Body = io.NopCloser(strings.NewReader(big))
			req.ContentLength = int64(len(big))
		case "malformed_json":
			bad := `{"messages":[{"role":"user","content":"hi"}]}{"trailing":1}`
			req.Body = io.NopCloser(strings.NewReader(bad))
			req.ContentLength = int64(len(bad))
		case "nil_body":
			req.Body = nil
			req.ContentLength = 0
		default:
			req.Header.Set("Content-Type", "text/plain")
		}
	case "post_drain_trailer":
		if p.defectVariant == "inbound_h2_trailer" {
			var inbound atomic.Bool
			req.Body = &trailerOnEOFReadCloser{reader: bytes.NewReader(bodyBytes), req: req, inbound: &inbound}
			req = req.WithContext(withInboundTrailerCheck(req.Context(), inbound.Load))
		} else {
			req.Body = &trailerOnEOFReadCloser{reader: bytes.NewReader(bodyBytes), req: req}
		}
		req.ContentLength = -1
	}

	return req
}

func (h *airlockTraceHarness) buildRequestBody(p airlockReqPlan, proto WireProtocol) []byte {
	if p.kind == "readonly" {
		return nil
	}
	if p.kind == "unsupported_proto" {
		return []byte(`{"contents":[{"parts":[{"text":"hello gemini"}]}]}`)
	}

	promptText := "hello clean prompt"
	var unrewritableDataURI string
	switch p.secret {
	case "mutable_med":
		promptText = "contact " + sessionMedSecret(p.session)
	case "mutable_high":
		promptText = "key " + sessionHighSecret(p.session)
	case "unrewritable":
		unrewritableDataURI = "data:text/plain;base64," + base64.StdEncoding.EncodeToString([]byte("reach "+sessionMedSecret(p.session)))
	}

	var doc map[string]any
	switch proto {
	case ProtocolOpenAIChat:
		msg := map[string]any{"role": "user", "content": promptText}
		if unrewritableDataURI != "" {
			msg["file_data"] = unrewritableDataURI
		}
		if p.opaque == "tok_self" || p.opaque == "tok_other" {
			tok := sessionOpaqueToken(p.session)
			if p.opaque == "tok_other" {
				tok = sessionOpaqueToken(otherSessionID(p.session))
			}
			msg["extra_content"] = map[string]any{"google": map[string]any{"thought_signature": tok}}
		}
		doc = map[string]any{"model": "gpt-4o", "messages": []any{msg}}
	case ProtocolOpenAIResponses:
		item := map[string]any{"role": "user", "content": promptText}
		if unrewritableDataURI != "" {
			item["file_data"] = unrewritableDataURI
		}
		inputItems := []any{item}
		if p.opaque == "tok_self" || p.opaque == "tok_other" {
			tok := sessionOpaqueToken(p.session)
			if p.opaque == "tok_other" {
				tok = sessionOpaqueToken(otherSessionID(p.session))
			}
			inputItems = append(inputItems, map[string]any{"type": "reasoning", "encrypted_content": tok})
		}
		doc = map[string]any{"model": "gpt-4o", "input": inputItems}
	default:
		textBlock := map[string]any{"type": "text", "text": promptText}
		if unrewritableDataURI != "" {
			textBlock["file_data"] = unrewritableDataURI
		}
		contentBlocks := []any{textBlock}
		if p.opaque == "tok_self" || p.opaque == "tok_other" {
			tok := sessionOpaqueToken(p.session)
			if p.opaque == "tok_other" {
				tok = sessionOpaqueToken(otherSessionID(p.session))
			}
			if p.opaqueVariant == "signature" {
				contentBlocks = append(contentBlocks, map[string]any{"type": "thinking", "thinking": "step", "signature": tok})
			} else {
				contentBlocks = append(contentBlocks, map[string]any{"type": "redacted_thinking", "data": tok})
			}
		}
		doc = map[string]any{
			"model":    "claude-3-7-sonnet-20250219",
			"messages": []any{map[string]any{"role": "user", "content": contentBlocks}},
		}
	}

	if p.opaque == "opaque_payload" {
		switch p.opaqueVariant {
		case "binary_pdf":
			// 12-byte PDF magic header encodes to 16 base64 chars (< minHighEntropyLen=20)
			// so it hits Strict findOpaqueMultimodalField (opaque_binary_base64) cleanly.
			pdfB64 := base64.StdEncoding.EncodeToString([]byte("%PDF-1.0\x00\x00\x00\x00"))
			doc["extra_blob"] = pdfB64
		case "image_gen_result":
			doc["items"] = []any{map[string]any{"type": "image_generation_call", "result": "iVBORw0KGgo="}}
		case "nested_depth":
			nested := `{"leaf":"ok"}`
			for range 5 {
				b, _ := json.Marshal(map[string]any{"wrap": nested})
				nested = string(b)
			}
			doc["metadata"] = nested
		default:
			doc["image_url"] = map[string]any{"url": "data:image/png;base64,iVBORw0KGgo="}
		}
	}

	raw, err := json.Marshal(doc)
	if err != nil {
		h.t.Fatalf("marshal request body: %v", err)
	}
	return raw
}

func (h *airlockTraceHarness) resetToIdle(outcome string) {
	h.reqPhase = "idle"
	h.reqSession = "none"
	h.reqKind = "none"
	h.reqDefect = "none"
	h.reqSecret = "none"
	h.reqOpaque = "none"
	h.scanDone = false
	h.rewrittenClean = false
	h.ssePending = "none"
	h.sseOpaquePending = "none"
	h.lastOutcome = outcome
}

func detectRehydratedSession(respBody string) string {
	hasS1 := strings.Contains(respBody, formalSecretMedS1) || strings.Contains(respBody, formalSecretHighS1)
	hasS2 := strings.Contains(respBody, formalSecretMedS2) || strings.Contains(respBody, formalSecretHighS2)
	if hasS1 && hasS2 {
		return "both_invalid"
	}
	if hasS1 {
		return "s1"
	}
	if hasS2 {
		return "s2"
	}
	return "none"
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

	h.mu.Lock()
	h.activePlan = p
	h.mu.Unlock()

	req := h.buildHTTPRequest(p)
	preSnap := h.captureSnapshot()

	done := make(chan formalCallOutcome, 1)
	go func() {
		if p.useHandler {
			rec := httptest.NewRecorder()
			h.handler.ServeHTTP(rec, req)
			res := rec.Result()
			b, _ := io.ReadAll(res.Body)
			_ = res.Body.Close()
			done <- formalCallOutcome{status: res.StatusCode, header: res.Header, body: string(b)}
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

	h.reqCount++
	h.reqPhase = "boundary_check"
	h.reqSession = p.session
	h.reqKind = p.kind
	h.reqDefect = p.defect
	h.reqSecret = p.secret
	h.reqOpaque = p.opaque
	h.scanDone = false
	h.rewrittenClean = false
	h.ssePending = "none"
	h.sseOpaquePending = "none"
	h.lastRehydratedFrom = "none"
	h.lastEchoKind = "none"
	h.lastOutcome = "none"
	h.recordStep(airlockTraceStep{
		Action:  "RequestArrive",
		Session: p.session,
		Kind:    p.kind,
		Defect:  p.defect,
		Secret:  p.secret,
		Opaque:  p.opaque,
	}, preSnap)

	timer := time.NewTimer(formalChanTimeout)
	defer timer.Stop()

	select {
	case arr := <-h.upstreamArrived:
		h.observeUpstreamDispatched(p, preSnap, arr, done)
	case out := <-done:
		h.observeDirectSettlement(p, preSnap, out)
	case <-timer.C:
		h.t.Fatalf("timed out waiting for request %+v", p)
	}
}

func (h *airlockTraceHarness) recordPreDispatchSteps(p airlockReqPlan, preSnap airlockSnapshot) airlockSnapshot {
	h.reqPhase = "proto_resolve"
	h.recordAt("BoundaryPass", preSnap)
	h.reqPhase = "framing_decode"
	h.recordAt("ProtoResolvedInference", preSnap)

	scanSnap := preSnap
	scanSnap.opaqueToken = cloneStringMap(preSnap.opaqueToken)
	if (p.opaque == "tok_self" || p.opaque == "tok_other") && scanSnap.opaqueToken[p.session] == "expired" {
		scanSnap.opaqueToken[p.session] = "none"
	}
	h.reqPhase = "policy_eval"
	h.scanDone = true
	h.recordAt("DecodeAndScanPass", scanSnap)

	postPolicySnap := scanSnap
	postPolicySnap.vaultSecret = cloneStringMap(scanSnap.vaultSecret)
	switch p.secret {
	case "none":
		h.reqPhase = "strict_opaque_check"
		h.recordAt("PolicyAllowClean", postPolicySnap)
	case "mutable_med":
		for _, s := range []string{"s1", "s2"} {
			if postPolicySnap.vaultSecret[s] == "expired" {
				postPolicySnap.vaultSecret[s] = "empty"
			}
		}
		postPolicySnap.vaultSecret[p.session] = "live"
		h.rewrittenClean = true
		h.reqPhase = "strict_opaque_check"
		h.recordAt("PolicyPseudonymizeMedium", postPolicySnap)
	case "mutable_high":
		for _, s := range []string{"s1", "s2"} {
			if postPolicySnap.vaultSecret[s] == "expired" {
				postPolicySnap.vaultSecret[s] = "empty"
			}
		}
		postPolicySnap.vaultSecret[p.session] = "live"
		h.rewrittenClean = true
		h.reqPhase = "strict_opaque_check"
		h.recordAt("PolicyOwnerOverrideMask", postPolicySnap)
	default:
		h.t.Fatalf("unexpected secret %q reaching upstream dispatch", p.secret)
	}
	return postPolicySnap
}

func (h *airlockTraceHarness) observeUpstreamDispatched(
	p airlockReqPlan,
	preSnap airlockSnapshot,
	arr upstreamArrival,
	done <-chan formalCallOutcome,
) {
	if h.upstreamHasRaw.Load() {
		h.t.Fatalf("CRITICAL: raw secret reached upstream wire body: %q", arr.body)
	}
	h.recordPreDispatchSteps(p, preSnap)
	h.reqPhase = "upstream_inflight"
	h.record("StrictPassAndDispatch")

	if p.inFlightHook != nil {
		p.inFlightHook(h)
	}
	close(arr.unblock)

	out := <-done
	if out.err != nil {
		h.t.Fatalf("unexpected transport error: %v", out.err)
	}

	if p.upstreamMode == "sse" {
		if out.resp == nil || arr.sseWriter == nil {
			h.t.Fatal("expected live SSE response and pipe writer")
		}
		h.driveSSEScript(p, arr.sseWriter, out.resp.Body)
		return
	}

	rehydSess := detectRehydratedSession(out.body)
	if rehydSess == "both_invalid" {
		h.t.Fatalf("CRITICAL: both sessions' secrets appeared in response: %q", out.body)
	}

	switch p.upstreamMode {
	case "error":
		if out.status != http.StatusInternalServerError {
			h.t.Fatalf("expected 500 error, got %d", out.status)
		}
		h.lastRehydratedFrom = "none"
		h.lastEchoKind = "none"
		h.resetToIdle("upstream_error")
		h.record("UpstreamError")
	case "json_oversized":
		if rehydSess != "none" {
			h.t.Fatalf("oversized JSON unexpectedly rehydrated %s", rehydSess)
		}
		h.lastRehydratedFrom = "none"
		h.lastEchoKind = "none"
		h.resetToIdle("resp_json_oversized")
		h.record("UpstreamJsonOversized")
	case "json_clean", "":
		if rehydSess != "none" {
			h.t.Fatalf("clean JSON unexpectedly rehydrated %s", rehydSess)
		}
		h.lastRehydratedFrom = "none"
		h.lastEchoKind = "none"
		h.resetToIdle("resp_json_clean")
		h.recordBool("UpstreamJsonClean", "captureToken", p.captureToken)
	case "json_echo_self":
		if rehydSess != "none" && rehydSess != p.session {
			h.t.Fatalf("CRITICAL: cross-session rehydration: got %s for %s", rehydSess, p.session)
		}
		h.lastRehydratedFrom = rehydSess
		h.lastEchoKind = "self"
		if rehydSess != "none" {
			h.resetToIdle("resp_json_rehydrated")
		} else {
			h.resetToIdle("resp_json_opaque")
		}
		h.recordBool("UpstreamJsonEchoSelf", "captureToken", p.captureToken)
	case "json_echo_forged":
		if rehydSess != "none" {
			h.t.Fatalf("CRITICAL: forged/cross-session placeholder rehydrated %s in body %q", rehydSess, out.body)
		}
		h.lastRehydratedFrom = "none"
		h.lastEchoKind = "forged"
		h.resetToIdle("resp_json_opaque")
		h.recordBool("UpstreamJsonEchoForged", "captureToken", p.captureToken)
	default:
		h.t.Fatalf("unhandled upstreamMode %q", p.upstreamMode)
	}
}

func (h *airlockTraceHarness) observeDirectSettlement(
	p airlockReqPlan,
	preSnap airlockSnapshot,
	out formalCallOutcome,
) {
	if out.err != nil {
		h.t.Fatalf("unexpected direct settlement error: %v", out.err)
	}
	if p.kind == "readonly" && p.defect == "none" {
		if out.status != http.StatusOK {
			h.t.Fatalf("readonly passthrough status = %d, want 200", out.status)
		}
		h.reqPhase = "proto_resolve"
		h.recordAt("BoundaryPass", preSnap)
		h.resetToIdle("passthrough_ok")
		h.record("ReadOnlyPassthrough")
		return
	}

	if int(h.upstreamCount.Load()) != preSnap.upstreamCount {
		h.t.Fatalf("CRITICAL: rejected/blocked request incremented upstreamCount (%d -> %d)",
			preSnap.upstreamCount, h.upstreamCount.Load())
	}

	switch p.defect {
	case "boundary_transport":
		if out.status < 400 {
			h.t.Fatalf("boundary_transport expected 4xx, got %d", out.status)
		}
		h.resetToIdle("rejected_boundary")
		h.record("BoundaryRejectTransport")
		return
	case "boundary_meta":
		if out.status < 400 {
			h.t.Fatalf("boundary_meta expected 4xx, got %d", out.status)
		}
		h.resetToIdle("rejected_boundary")
		h.record("BoundaryRejectMeta")
		return
	}

	h.reqPhase = "proto_resolve"
	h.recordAt("BoundaryPass", preSnap)

	if p.kind == "unsupported_proto" {
		if out.status != http.StatusForbidden {
			h.t.Fatalf("unsupported_proto expected 403, got %d", out.status)
		}
		h.resetToIdle("rejected_proto")
		h.record("RejectUnsupportedProto")
		return
	}

	h.reqPhase = "framing_decode"
	h.recordAt("ProtoResolvedInference", preSnap)

	switch p.defect {
	case "framing_reject":
		if out.status < 400 {
			h.t.Fatalf("framing_reject expected 4xx, got %d", out.status)
		}
		h.resetToIdle("rejected_framing")
		h.record("FramingReject")
		return
	case "post_drain_trailer":
		if out.status != http.StatusForbidden || out.header.Get("X-Linger-Privacy-Msg") != "trailer_not_allowed" {
			h.t.Fatalf("post_drain_trailer got status=%d reason=%q", out.status, out.header.Get("X-Linger-Privacy-Msg"))
		}
		if out.header.Get("Connection") != "close" {
			h.t.Fatalf("post_drain_trailer missing Connection: close")
		}
		h.resetToIdle("rejected_trailer")
		h.record("PostDrainTrailerReject")
		return
	}

	scanSnap := preSnap
	scanSnap.opaqueToken = cloneStringMap(preSnap.opaqueToken)
	if (p.opaque == "tok_self" || p.opaque == "tok_other") && scanSnap.opaqueToken[p.session] == "expired" {
		scanSnap.opaqueToken[p.session] = "none"
	}
	h.reqPhase = "policy_eval"
	h.scanDone = true
	h.recordAt("DecodeAndScanPass", scanSnap)

	if p.secret == "unrewritable" {
		if out.status != http.StatusForbidden || out.header.Get("X-Linger-Privacy-Msg") != "unrewritable_sensitive_content" {
			h.t.Fatalf("unrewritable got status=%d reason=%q", out.status, out.header.Get("X-Linger-Privacy-Msg"))
		}
		h.resetToIdle("blocked_unrewritable")
		h.record("PolicyBlockUnrewritable")
		return
	}
	if p.secret == "mutable_high" && p.decisionChoice != DecisionPseudonymizeAndSend {
		if out.status != http.StatusForbidden && out.status != http.StatusPreconditionRequired {
			h.t.Fatalf("blocked high risk got status=%d", out.status)
		}
		h.resetToIdle("blocked_policy")
		h.record("PolicyBlockHighRisk")
		return
	}
	if p.secret == "mutable_high" && p.decisionChoice == DecisionPseudonymizeAndSend && preSnap.orgDisallowOverride {
		if out.status != http.StatusForbidden || out.header.Get("X-Linger-Privacy-Msg") != ReasonOrgCloudOverrideDisallowed {
			h.t.Fatalf("org disallow override got status=%d reason=%q", out.status, out.header.Get("X-Linger-Privacy-Msg"))
		}
		h.resetToIdle("blocked_org_override")
		h.record("PolicyOrgRejectOverride")
		return
	}

	postPolicySnap := scanSnap
	postPolicySnap.vaultSecret = cloneStringMap(scanSnap.vaultSecret)
	switch p.secret {
	case "none":
		h.reqPhase = "strict_opaque_check"
		h.recordAt("PolicyAllowClean", postPolicySnap)
	case "mutable_med":
		for _, s := range []string{"s1", "s2"} {
			if postPolicySnap.vaultSecret[s] == "expired" {
				postPolicySnap.vaultSecret[s] = "empty"
			}
		}
		postPolicySnap.vaultSecret[p.session] = "live"
		h.rewrittenClean = true
		h.reqPhase = "strict_opaque_check"
		h.recordAt("PolicyPseudonymizeMedium", postPolicySnap)
	case "mutable_high":
		for _, s := range []string{"s1", "s2"} {
			if postPolicySnap.vaultSecret[s] == "expired" {
				postPolicySnap.vaultSecret[s] = "empty"
			}
		}
		postPolicySnap.vaultSecret[p.session] = "live"
		h.rewrittenClean = true
		h.reqPhase = "strict_opaque_check"
		h.recordAt("PolicyOwnerOverrideMask", postPolicySnap)
	}

	if out.status != http.StatusForbidden {
		h.t.Fatalf("strict opaque rejection got status=%d body=%s", out.status, out.body)
	}
	if !strings.HasPrefix(out.header.Get("X-Linger-Privacy-Msg"), "opaque_multimodal:") {
		h.t.Fatalf("strict opaque rejection unexpected reason %q", out.header.Get("X-Linger-Privacy-Msg"))
	}
	if p.secret == "mutable_med" || p.secret == "mutable_high" {
		if !h.vault.HasSession(p.session) {
			h.t.Fatalf("expected vault session %s populated before strict opaque check", p.session)
		}
	}
	if p.opaque == "opaque_payload" {
		h.resetToIdle("rejected_opaque")
		h.record("StrictRejectOpaquePayload")
		return
	}
	h.resetToIdle("rejected_untrusted_token")
	h.record("StrictRejectUntrustedToken")
}

func readLineFromStream(t *testing.T, r io.Reader, needle string) string {
	t.Helper()
	var buf bytes.Buffer
	tmp := make([]byte, 8192)
	for {
		n, err := r.Read(tmp)
		if n > 0 {
			buf.Write(tmp[:n])
			s := buf.String()
			if strings.Contains(s, needle) && strings.HasSuffix(s, "\n\n") {
				return s
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				return buf.String()
			}
			t.Fatalf("SSE read failed waiting for %q: %v (got %d bytes)", needle, err, buf.Len())
		}
	}
}

func writeAsyncSSE(t *testing.T, pw *io.PipeWriter, payload string) <-chan error {
	t.Helper()
	ch := make(chan error, 1)
	go func() {
		_, err := io.WriteString(pw, payload)
		ch <- err
	}()
	return ch
}

func (h *airlockTraceHarness) driveSSEScript(p airlockReqPlan, pw *io.PipeWriter, body io.ReadCloser) {
	h.reqPhase = "sse_streaming"
	h.ssePending = "none"
	h.sseOpaquePending = "none"
	h.record("UpstreamSseStart")

	proto := p.protocol
	if proto == "" {
		proto = ProtocolAnthropicMessages
	}

	for _, op := range p.sseOps {
		switch op.kind {
		case sseOpPartial:
			var frame string
			if proto == ProtocolOpenAIChat {
				frame = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi {{EMAIL_\"}}]}\n\n"
			} else {
				frame = "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"hi {{EMAIL_\"}}\n\n"
			}
			wErr := writeAsyncSSE(h.t, pw, frame)
			emitted := readLineFromStream(h.t, body, "hi ")
			if err := <-wErr; err != nil {
				h.t.Fatalf("write partial SSE chunk: %v", err)
			}
			if strings.Contains(emitted, "{{EMAIL_") || detectRehydratedSession(emitted) != "none" {
				h.t.Fatalf("partial SSE chunk leaked prefix or secret: %q", emitted)
			}
			h.ssePending = "partial"
			h.record("SseChunkPartialPlaceholder")

		case sseOpCompleteSelf, sseOpCompleteForged:
			isSelf := op.kind == sseOpCompleteSelf
			suffix := "1}}"
			if !isSelf {
				suffix = "99}}"
			}
			var frame string
			if proto == ProtocolOpenAIChat {
				frame = fmt.Sprintf("data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"%s ok\"}}]}\n\n", suffix)
			} else {
				frame = fmt.Sprintf("event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"%s ok\"}}\n\n", suffix)
			}
			wErr := writeAsyncSSE(h.t, pw, frame)
			emitted := readLineFromStream(h.t, body, " ok")
			if err := <-wErr; err != nil {
				h.t.Fatalf("write complete SSE chunk: %v", err)
			}
			rehyd := detectRehydratedSession(emitted)
			if rehyd == "both_invalid" {
				h.t.Fatalf("CRITICAL: cross-session leak in SSE: %q", emitted)
			}
			h.ssePending = "none"
			if isSelf {
				h.lastEchoKind = "self"
			} else {
				h.lastEchoKind = "forged"
			}
			h.lastRehydratedFrom = rehyd
			h.recordBool("SseChunkCompletePlaceholder", "isSelf", isSelf)

		case sseOpPurgeSelf:
			h.vaultPurge(p.session)

		case sseOpExpireSecret:
			h.vaultExpireWithDelta(p.session, "secret", formalSessionTTL+time.Second)

		case sseOpOpaqueBuffer:
			tok := sessionOpaqueToken(p.session)
			frame := "event: content_block_start\n" +
				"data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}\n\n" +
				fmt.Sprintf("event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":%q}}\n\n", tok)
			wErr := writeAsyncSSE(h.t, pw, frame)
			_ = readLineFromStream(h.t, body, tok)
			if err := <-wErr; err != nil {
				h.t.Fatalf("write opaque delta SSE: %v", err)
			}
			if h.vault.hasOpaqueToken(p.session, opaqueTokenSignature, tok) {
				h.t.Fatalf("CRITICAL: uncommitted signature_delta recorded before content_block_stop")
			}
			h.sseOpaquePending = "buffered"
			h.record("SseOpaqueDeltaBuffer")

		case sseOpOpaqueTaint:
			oversizedSig := strings.Repeat("a", maxOpaqueSignatureAccumBytes+64)
			frame := fmt.Sprintf("event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":%q}}\n\n", oversizedSig)
			wErr := writeAsyncSSE(h.t, pw, frame)
			_ = readLineFromStream(h.t, body, "signature_delta")
			if err := <-wErr; err != nil {
				h.t.Fatalf("write taint SSE: %v", err)
			}
			h.sseOpaquePending = "tainted"
			h.record("SseOpaqueBlockTaint")

		case sseOpOpaqueStop:
			wasBuffered := h.sseOpaquePending == "buffered"
			frame := "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n"
			wErr := writeAsyncSSE(h.t, pw, frame)
			_ = readLineFromStream(h.t, body, "content_block_stop")
			if err := <-wErr; err != nil {
				h.t.Fatalf("write stop SSE: %v", err)
			}
			gotCommitted := h.vault.hasOpaqueToken(p.session, opaqueTokenSignature, sessionOpaqueToken(p.session))
			if wasBuffered && !gotCommitted {
				h.t.Fatalf("expected untainted signature block committed on content_block_stop")
			}
			if !wasBuffered && gotCommitted {
				h.t.Fatalf("CRITICAL: tainted signature block committed on content_block_stop")
			}
			h.sseOpaquePending = "none"
			h.record("SseOpaqueBlockStopCommit")
		}
	}

	if p.sseCleanEOF {
		_ = pw.Close()
		rest, _ := io.ReadAll(body)
		_ = body.Close()
		if detectRehydratedSession(string(rest)) != "none" {
			h.t.Fatalf("CRITICAL: SSE EOF flush rehydrated truncated partial: %q", string(rest))
		}
		h.lastRehydratedFrom = "none"
		h.lastEchoKind = "none"
		h.resetToIdle("resp_sse_done")
		h.recordBool("SseFinish", "cleanEOF", true)
		return
	}

	_ = pw.CloseWithError(io.ErrUnexpectedEOF)
	_ = body.Close()
	h.lastRehydratedFrom = "none"
	h.lastEchoKind = "none"
	h.resetToIdle("resp_sse_aborted")
	h.recordBool("SseFinish", "cleanEOF", false)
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
