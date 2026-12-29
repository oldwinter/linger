//go:build formal_trace

package privacy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"
)

func inspectSSEBodyState(body io.ReadCloser) (hasPending bool, pendingBlocks int, taintedBlocks int, hasObserver bool) {
	if rr, ok := body.(*RehydratingSSEReader); ok && rr != nil {
		if rr.rehydrator != nil {
			for _, sr := range rr.rehydrator.streams {
				if sr.HasPending() {
					hasPending = true
					break
				}
			}
		}
		if cc, ok := rr.src.(*countingReadCloser); ok && cc != nil {
			if obsRC, ok := cc.src.(*opaqueTokenCaptureReadCloser); ok && obsRC != nil && obsRC.observer != nil {
				hasObserver = true
				pendingBlocks = len(obsRC.observer.pendingBlocks)
				taintedBlocks = len(obsRC.observer.taintedBlocks)
			}
		}
		return
	}
	if obsRC, ok := body.(*opaqueTokenCaptureReadCloser); ok && obsRC != nil && obsRC.observer != nil {
		hasObserver = true
		pendingBlocks = len(obsRC.observer.pendingBlocks)
		taintedBlocks = len(obsRC.observer.taintedBlocks)
	}
	return
}

func extractSSEDeltaText(raw string) string {
	var out strings.Builder
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		payload := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if payload == "" || payload == "[DONE]" || payload[0] != '{' {
			continue
		}
		var obj map[string]any
		if err := json.Unmarshal([]byte(payload), &obj); err != nil {
			continue
		}
		if choices, ok := obj["choices"].([]any); ok {
			for _, ch := range choices {
				cm, _ := ch.(map[string]any)
				dm, _ := cm["delta"].(map[string]any)
				if s, ok := dm["content"].(string); ok {
					out.WriteString(s)
				}
			}
		}
		if dm, ok := obj["delta"].(map[string]any); ok {
			if s, ok := dm["text"].(string); ok {
				out.WriteString(s)
			}
		}
	}
	return out.String()
}

func readSSEEventBounded(t *testing.T, r io.ReadCloser, pw *io.PipeWriter, needle string) string {
	t.Helper()
	type res struct {
		data string
		err  error
	}
	ch := make(chan res, 1)
	go func() {
		var buf bytes.Buffer
		tmp := make([]byte, 8192)
		for {
			n, err := r.Read(tmp)
			if n > 0 {
				buf.Write(tmp[:n])
				s := buf.String()
				if strings.Contains(s, needle) && strings.HasSuffix(s, "\n\n") {
					ch <- res{data: s}
					return
				}
			}
			if err != nil {
				if errors.Is(err, io.EOF) {
					ch <- res{data: buf.String()}
					return
				}
				ch <- res{data: buf.String(), err: err}
				return
			}
		}
	}()
	select {
	case out := <-ch:
		if out.err != nil {
			t.Fatalf("bounded SSE read waiting for %q failed: %v (got %d bytes)", needle, out.err, len(out.data))
		}
		return out.data
	case <-time.After(formalChanTimeout):
		_ = pw.CloseWithError(context.DeadlineExceeded)
		_ = r.Close()
		<-ch
		t.Fatalf("timed out waiting for SSE event marker %q", needle)
		return ""
	}
}

func readAllBounded(t *testing.T, r io.ReadCloser, pw *io.PipeWriter) (string, error) {
	t.Helper()
	type res struct {
		data string
		err  error
	}
	ch := make(chan res, 1)
	go func() {
		b, err := io.ReadAll(r)
		ch <- res{data: string(b), err: err}
	}()
	select {
	case out := <-ch:
		return out.data, out.err
	case <-time.After(formalChanTimeout):
		_ = pw.CloseWithError(context.DeadlineExceeded)
		_ = r.Close()
		<-ch
		t.Fatalf("timed out draining SSE body to EOF")
		return "", context.DeadlineExceeded
	}
}

func writeSSEBounded(t *testing.T, pw *io.PipeWriter, payload string) func() {
	t.Helper()
	ch := make(chan error, 1)
	go func() {
		_, err := io.WriteString(pw, payload)
		ch <- err
	}()
	return func() {
		select {
		case err := <-ch:
			if err != nil {
				t.Fatalf("write SSE payload failed: %v", err)
			}
		case <-time.After(formalChanTimeout):
			_ = pw.CloseWithError(context.DeadlineExceeded)
			writeErr := <-ch
			t.Fatalf("timed out writing SSE payload (%d bytes, writeErr=%v)", len(payload), writeErr)
		}
	}
}

func observeSSECompletedKey(sentPrefix, sentSuffix, decoded string) string {
	full := sentPrefix + sentSuffix
	switch {
	case strings.Contains(full, "{{EMAIL_1}}") || strings.Contains(decoded, formalSecretMedS1) || strings.Contains(decoded, formalSecretMedS2):
		return "email_1"
	case strings.Contains(full, "{{SECRET_1}}") || strings.Contains(decoded, formalSecretHighS1) || strings.Contains(decoded, formalSecretHighS2):
		return "secret_1"
	default:
		return "unknown"
	}
}

func (h *airlockTraceHarness) driveSSEScript(p airlockReqPlan, pw *io.PipeWriter, body io.ReadCloser, inspectInternal bool) {
	defer func() {
		_ = pw.Close()
		_ = body.Close()
	}()

	sess := h.reqSession
	h.reqPhase = "sse_streaming"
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
	h.sseLastOutput = "none"
	h.lastCapturedToken = "none"
	h.record("UpstreamSseStart")

	proto := p.protocol
	if proto == "" {
		proto = ProtocolAnthropicMessages
	}
	var sentPendingPrefix string

	for _, op := range p.sseOps {
		switch op.kind {
		case sseOpPartial:
			sentPendingPrefix = "{{EMAIL_"
			var frame string
			if proto == ProtocolOpenAIChat {
				frame = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi {{EMAIL_\"}}]}\n\n"
			} else {
				frame = "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"hi {{EMAIL_\"}}\n\n"
			}
			joinWrite := writeSSEBounded(h.t, pw, frame)
			emitted := readSSEEventBounded(h.t, body, pw, "hi ")
			joinWrite()
			decoded := extractSSEDeltaText(emitted)
			if decoded != "hi " {
				h.t.Fatalf("partial SSE decoded delta = %q, want %q (raw=%q)", decoded, "hi ", emitted)
			}
			if inspectInternal {
				hasPending, _, _, _ := inspectSSEBodyState(body)
				if !hasPending {
					h.t.Fatalf("expected RehydratingSSEReader to hold pending partial placeholder")
				}
			}
			h.ssePending = "partial"
			h.sseLastOutput = "prefix_held"
			h.lastRehydratedFrom = "none"
			h.lastRehydratedKey = "none"
			h.lastCapturedToken = "none"
			h.lastEchoKind = "none"
			h.record("SseChunkPartialPlaceholder")

		case sseOpCompleteEmail, sseOpCompleteSecret, sseOpCompleteForged:
			suffix := "99}}"
			if op.kind == sseOpCompleteEmail || op.kind == sseOpCompleteSecret {
				suffix = "1}}"
			}
			var frame string
			if proto == ProtocolOpenAIChat {
				frame = fmt.Sprintf("data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"%s ok\"}}]}\n\n", suffix)
			} else {
				frame = fmt.Sprintf("event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"%s ok\"}}\n\n", suffix)
			}
			joinWrite := writeSSEBounded(h.t, pw, frame)
			emitted := readSSEEventBounded(h.t, body, pw, " ok")
			joinWrite()
			decoded := extractSSEDeltaText(emitted)
			obsEchoKey := observeSSECompletedKey(sentPendingPrefix, suffix, decoded)
			rehydSess, rehydKey := detectRehydrated(decoded)
			if rehydSess == "multi_invalid" || (rehydSess != "none" && rehydSess != sess) {
				h.t.Fatalf("CRITICAL: cross-session SSE leak: decoded=%q session=%s", decoded, sess)
			}
			if rehydSess != "none" {
				wantDecoded := sessionMedSecret(sess) + " ok"
				if rehydKey == "secret_1" {
					wantDecoded = sessionHighSecret(sess) + " ok"
				}
				if decoded != wantDecoded {
					h.t.Fatalf("SSE rehydrated delta = %q, want %q", decoded, wantDecoded)
				}
				h.sseLastOutput = "rehydrated"
			} else {
				wantLiteral := sentPendingPrefix + suffix + " ok"
				if decoded != wantLiteral {
					h.t.Fatalf("SSE literal opaque delta = %q, want %q", decoded, wantLiteral)
				}
				h.sseLastOutput = "literal_placeholder"
			}
			if inspectInternal {
				hasPending, _, _, _ := inspectSSEBodyState(body)
				if hasPending {
					h.t.Fatalf("expected RehydratingSSEReader pending buffer cleared after completion")
				}
			}
			sentPendingPrefix = ""
			h.ssePending = "none"
			h.lastCapturedToken = "none"
			h.lastRehydratedFrom = rehydSess
			h.lastRehydratedKey = rehydKey
			if obsEchoKey == "unknown" {
				h.lastEchoKind = "forged"
			} else {
				h.lastEchoKind = "self"
			}
			h.recordStep(airlockTraceStep{Action: "SseChunkCompletePlaceholder", EchoKey: obsEchoKey}, h.captureSnapshot())

		case sseOpPurgeSecret, sseOpPurgeOpaque:
			h.vaultPurge(sess, nil)

		case sseOpExpireSecret:
			h.vaultExpireWithDelta(sess, "secret", formalSessionTTL+time.Second)

		case sseOpOpaqueDirect:
			tok := sessionOpaqueK1(sess)
			preSeq := h.captureSnapshot().opaqueAccessSeq
			var frame string
			if proto == ProtocolOpenAIResponses {
				frame = fmt.Sprintf("event: response.output_item.done\ndata: {\"type\":\"response.output_item.done\",\"item\":{\"type\":\"reasoning\",\"encrypted_content\":%q}}\n\n", tok)
			} else {
				frame = fmt.Sprintf("data: {\"choices\":[{\"index\":0,\"delta\":{\"extra_content\":{\"google\":{\"thought_signature\":%q}}}}]}\n\n", tok)
			}
			joinWrite := writeSSEBounded(h.t, pw, frame)
			_ = readSSEEventBounded(h.t, body, pw, tok)
			joinWrite()
			postSnap := h.captureSnapshot()
			obsCap := observeCapturedTokenKind(preSeq, postSnap, sess)
			if obsCap != "k1" {
				h.t.Fatalf("expected OpenAI SSE direct capture of k1 in %s, observed %q (seq %d->%d)",
					sess, obsCap, preSeq, postSnap.opaqueAccessSeq)
			}
			h.lastCapturedToken = obsCap
			h.sseLastOutput = "none"
			h.lastRehydratedFrom = "none"
			h.lastRehydratedKey = "none"
			h.lastEchoKind = "none"
			h.recordAt("SseOpaqueDirectCapture", postSnap)

		case sseOpOpaqueBuffer:
			tok := sessionOpaqueK2(sess)
			frame := "event: content_block_start\n" +
				"data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}\n\n" +
				fmt.Sprintf("event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":%q}}\n\n", tok)
			joinWrite := writeSSEBounded(h.t, pw, frame)
			_ = readSSEEventBounded(h.t, body, pw, tok)
			joinWrite()
			if h.vault.hasOpaqueToken(sess, opaqueTokenSignature, tok) {
				h.t.Fatalf("CRITICAL: uncommitted signature_delta recorded before content_block_stop")
			}
			if inspectInternal {
				_, pb, tb, hasObs := inspectSSEBodyState(body)
				if !hasObs || pb == 0 || tb != 0 {
					h.t.Fatalf("expected observer pendingBlocks>0 taintedBlocks=0, got hasObs=%v pb=%d tb=%d", hasObs, pb, tb)
				}
			}
			h.sseOpaquePending = "buffered"
			h.sseLastOutput = "none"
			h.lastRehydratedFrom = "none"
			h.lastRehydratedKey = "none"
			h.lastCapturedToken = "none"
			h.lastEchoKind = "none"
			h.record("SseOpaqueDeltaBuffer")

		case sseOpOpaqueTaint:
			oversizedSig := strings.Repeat("a", maxOpaqueSignatureAccumBytes+64)
			frame := fmt.Sprintf("event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":%q}}\n\n", oversizedSig)
			joinWrite := writeSSEBounded(h.t, pw, frame)
			_ = readSSEEventBounded(h.t, body, pw, "signature_delta")
			joinWrite()
			if inspectInternal {
				_, _, tb, hasObs := inspectSSEBodyState(body)
				if !hasObs || tb == 0 {
					h.t.Fatalf("expected observer taintedBlocks>0 after oversized signature_delta, got hasObs=%v tb=%d", hasObs, tb)
				}
			}
			h.sseOpaquePending = "tainted"
			h.sseLastOutput = "none"
			h.lastRehydratedFrom = "none"
			h.lastRehydratedKey = "none"
			h.lastCapturedToken = "none"
			h.lastEchoKind = "none"
			h.record("SseOpaqueBlockTaint")

		case sseOpOpaqueStop:
			wasBuffered := h.sseOpaquePending == "buffered"
			preSeq := h.captureSnapshot().opaqueAccessSeq
			frame := "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n"
			joinWrite := writeSSEBounded(h.t, pw, frame)
			_ = readSSEEventBounded(h.t, body, pw, "content_block_stop")
			joinWrite()
			postSnap := h.captureSnapshot()
			obsCap := observeCapturedTokenKind(preSeq, postSnap, sess)
			if wasBuffered && obsCap != "k2" {
				h.t.Fatalf("expected untainted signature block committed k2 on content_block_stop, observed %q", obsCap)
			}
			if !wasBuffered && obsCap != "none" {
				h.t.Fatalf("CRITICAL: tainted signature block committed %q on content_block_stop", obsCap)
			}
			h.sseOpaquePending = "none"
			h.sseLastOutput = "none"
			h.lastRehydratedFrom = "none"
			h.lastRehydratedKey = "none"
			h.lastEchoKind = "none"
			h.lastCapturedToken = obsCap
			h.recordAt("SseOpaqueBlockStopCommit", postSnap)

		case sseOpTrailingOpenAI:
			tok := sessionOpaqueK1(sess)
			trailing := fmt.Sprintf("data: {\"choices\":[{\"index\":0,\"delta\":{\"extra_content\":{\"google\":{\"thought_signature\":%q}}}}]}", tok)
			joinWrite := writeSSEBounded(h.t, pw, trailing)
			readDone := make(chan error, 1)
			go func() {
				tmp := make([]byte, 4096)
				_, err := body.Read(tmp)
				readDone <- err
			}()
			joinWrite()
			select {
			case err := <-readDone:
				if err != nil {
					h.t.Fatalf("read trailing OpenAI chunk failed: %v", err)
				}
			case <-time.After(formalChanTimeout):
				_ = pw.CloseWithError(context.DeadlineExceeded)
				_ = body.Close()
				drainErr := <-readDone
				h.t.Fatalf("timed out reading trailing OpenAI SSE chunk (drainErr=%v)", drainErr)
			}
			if h.vault.hasOpaqueToken(sess, opaqueTokenThoughtSignature, tok) {
				h.t.Fatalf("trailing unterminated OpenAI SSE event unexpectedly recorded before EOF")
			}
		}
	}

	wasPartial := h.ssePending == "partial"
	preFinishSeq := h.captureSnapshot().opaqueAccessSeq
	if p.sseCleanEOF {
		_ = pw.Close()
	} else {
		_ = pw.CloseWithError(io.ErrUnexpectedEOF)
	}
	rest, readErr := readAllBounded(h.t, body, pw)
	_ = body.Close()

	// Derive cleanEOF, flushed literal witness, and flushDirectTok strictly from real I/O & store outputs.
	var obsCleanEOF bool
	switch {
	case readErr == nil:
		obsCleanEOF = true
	case errors.Is(readErr, io.ErrUnexpectedEOF):
		obsCleanEOF = false
	default:
		h.t.Fatalf("unexpected SSE finish error: %v", readErr)
	}
	if obsCleanEOF != p.sseCleanEOF {
		h.t.Fatalf("observed SSE cleanEOF=%v, expected %v (err=%v)", obsCleanEOF, p.sseCleanEOF, readErr)
	}

	postSnap := h.captureSnapshot()
	obsCap := observeCapturedTokenKind(preFinishSeq, postSnap, sess)
	obsFlushDirect := obsCap == "k1"
	if obsFlushDirect != p.sseFlushDirectTok {
		h.t.Fatalf("observed SSE EOF flushDirectTok=%v (cap=%q), expected %v", obsFlushDirect, obsCap, p.sseFlushDirectTok)
	}
	if !obsCleanEOF && obsCap != "none" {
		h.t.Fatalf("CRITICAL: aborted SSE stream captured opaque token %q", obsCap)
	}
	if obsCap == "k2" {
		h.t.Fatalf("CRITICAL: SSE EOF committed uncommitted Anthropic k2 block")
	}

	if rehydS, _ := detectRehydrated(rest); rehydS != "none" {
		h.t.Fatalf("CRITICAL: SSE EOF flush rehydrated truncated partial: %q", rest)
	}
	if obsCleanEOF && wasPartial {
		if strings.Contains(rest, sentPendingPrefix) {
			h.sseLastOutput = "flushed_literal"
		} else {
			h.sseLastOutput = "dropped"
			h.t.Fatalf("CRITICAL: SSE clean EOF dropped buffered partial prefix %q (rest=%q)", sentPendingPrefix, rest)
		}
	} else {
		h.sseLastOutput = "none"
	}

	h.lastRehydratedFrom = "none"
	h.lastRehydratedKey = "none"
	h.lastEchoKind = "none"
	h.lastCapturedToken = obsCap
	if obsCleanEOF {
		h.clearRequestToIdle("resp_sse_done")
	} else {
		h.clearRequestToIdle("resp_sse_aborted")
	}
	h.recordStep(airlockTraceStep{
		Action:         "SseFinish",
		CleanEOF:       &obsCleanEOF,
		FlushDirectTok: &obsFlushDirect,
	}, postSnap)
}
