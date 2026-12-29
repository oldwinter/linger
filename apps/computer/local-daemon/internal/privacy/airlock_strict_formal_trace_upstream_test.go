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
	"strings"
	"sync"
	"sync/atomic"
)

type formalCallOutcome struct {
	status int
	header http.Header
	body   string
	resp   *http.Response
	err    error
}

type formalBodyTracker struct {
	inner     io.ReadCloser
	drained   *atomic.Bool
	onEOF     func()
	eofCalled bool
}

func (b *formalBodyTracker) Read(p []byte) (int, error) {
	b.drained.Store(true)
	n, err := b.inner.Read(p)
	if errors.Is(err, io.EOF) && !b.eofCalled {
		b.eofCalled = true
		if b.onEOF != nil {
			b.onEOF()
		}
	}
	return n, err
}

func (b *formalBodyTracker) Close() error {
	b.drained.Store(true)
	return b.inner.Close()
}

type pipeFlushingResponseWriter struct {
	mu          sync.Mutex
	header      http.Header
	status      int
	wroteHeader bool
	headerCh    chan struct{}
	headerOnce  sync.Once
	pw          *io.PipeWriter
}

func newPipeFlushingResponseWriter() (*pipeFlushingResponseWriter, *io.PipeReader) {
	pr, pw := io.Pipe()
	return &pipeFlushingResponseWriter{
		header:   make(http.Header),
		status:   http.StatusOK,
		headerCh: make(chan struct{}),
		pw:       pw,
	}, pr
}

func (w *pipeFlushingResponseWriter) Header() http.Header { return w.header }

func (w *pipeFlushingResponseWriter) WriteHeader(code int) {
	w.mu.Lock()
	if !w.wroteHeader {
		w.wroteHeader = true
		w.status = code
		w.headerOnce.Do(func() { close(w.headerCh) })
	}
	w.mu.Unlock()
}

func (w *pipeFlushingResponseWriter) Write(p []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	return w.pw.Write(p)
}

func (w *pipeFlushingResponseWriter) Flush() {}

func (w *pipeFlushingResponseWriter) closeWriter() {
	w.WriteHeader(http.StatusOK)
	_ = w.pw.Close()
}

func containsAnyRawSecret(body string) bool {
	for _, secret := range []string{formalSecretMedS1, formalSecretMedS2, formalSecretHighS1, formalSecretHighS2} {
		if strings.Contains(body, secret) {
			return true
		}
	}
	return false
}

func (h *airlockTraceHarness) checkUpstreamWireSafety(req *http.Request) string {
	if req.Header.Get(HeaderSessionID) != "" {
		h.t.Errorf("internal header %s leaked upstream", HeaderSessionID)
	}
	if req.Header.Get(HeaderDecisionChoice) != "" {
		h.t.Errorf("internal header %s leaked upstream", HeaderDecisionChoice)
	}
	if len(req.Header.Values("Trailer")) > 0 || len(req.Trailer) > 0 {
		h.t.Errorf("Trailer leaked upstream: hdr=%v trailer=%v", req.Header.Values("Trailer"), req.Trailer)
	}
	var body string
	if req.Body != nil {
		raw, err := io.ReadAll(req.Body)
		if err != nil {
			h.t.Errorf("read upstream body: %v", err)
		}
		body = string(raw)
	}
	if containsAnyRawSecret(body) {
		h.upstreamHasRaw.Store(true)
	}
	return body
}

func (h *airlockTraceHarness) buildUpstreamResponseBody(p airlockReqPlan) (int, string, []byte) {
	proto := p.protocol
	if proto == "" {
		proto = ProtocolAnthropicMessages
	}
	placeholderFor := func(echoKey string) string {
		switch echoKey {
		case "email_1":
			return "{{EMAIL_1}}"
		case "secret_1":
			return "{{SECRET_1}}"
		case "unknown":
			return "{{EMAIL_99}}"
		default:
			return ""
		}
	}
	switch p.upstreamMode {
	case "non2xx":
		ph := placeholderFor(p.echoKey)
		if ph != "" {
			if proto == ProtocolOpenAIChat {
				return http.StatusInternalServerError, "application/json", []byte(fmt.Sprintf(
					`{"error":"upstream failed","choices":[{"index":0,"message":{"role":"assistant","content":"err %s","extra_content":{"google":{"thought_signature":%q}}}}]}`,
					ph, sessionOpaqueK1(p.session),
				))
			}
			return http.StatusInternalServerError, "application/json", []byte(fmt.Sprintf(
				`{"error":"upstream failed","content":[{"type":"redacted_thinking","data":%q},{"type":"text","text":"err %s"}]}`,
				sessionOpaqueK1(p.session), ph,
			))
		}
		return http.StatusInternalServerError, "application/json", []byte(fmt.Sprintf(
			`{"error":"upstream failed","content":[{"type":"redacted_thinking","data":%q}]}`,
			sessionOpaqueK1(p.session),
		))
	case "json_oversized":
		pad := strings.Repeat("x", formalMaxPayloadBytes+256)
		return http.StatusOK, "application/json", []byte(fmt.Sprintf(
			`{"content":[{"type":"text","text":"{{EMAIL_1}} %s"},{"type":"redacted_thinking","data":%q}]}`,
			pad, sessionOpaqueK1(p.session),
		))
	case "json", "":
		text := "clean assistant reply"
		if ph := placeholderFor(p.echoKey); ph != "" {
			text = "echoed " + ph
		}
		switch proto {
		case ProtocolOpenAIChat:
			if p.captureKind == "k1" {
				return http.StatusOK, "application/json", []byte(fmt.Sprintf(
					`{"choices":[{"index":0,"message":{"role":"assistant","content":%q,"extra_content":{"google":{"thought_signature":%q}}}}]}`,
					text, sessionOpaqueK1(p.session),
				))
			}
			return http.StatusOK, "application/json", []byte(fmt.Sprintf(
				`{"choices":[{"index":0,"message":{"role":"assistant","content":%q}}]}`, text,
			))
		case ProtocolOpenAIResponses:
			if p.captureKind == "k1" {
				return http.StatusOK, "application/json", []byte(fmt.Sprintf(
					`{"output":[{"type":"reasoning","encrypted_content":%q},{"type":"message","content":[{"type":"output_text","text":%q}]}]}`,
					sessionOpaqueK1(p.session), text,
				))
			}
			return http.StatusOK, "application/json", []byte(fmt.Sprintf(
				`{"output":[{"type":"message","content":[{"type":"output_text","text":%q}]}]}`, text,
			))
		default:
			switch p.captureKind {
			case "k1":
				return http.StatusOK, "application/json", []byte(fmt.Sprintf(
					`{"content":[{"type":"redacted_thinking","data":%q},{"type":"text","text":%q}]}`,
					sessionOpaqueK1(p.session), text,
				))
			case "k2":
				return http.StatusOK, "application/json", []byte(fmt.Sprintf(
					`{"content":[{"type":"thinking","thinking":"step","signature":%q},{"type":"text","text":%q}]}`,
					sessionOpaqueK2(p.session), text,
				))
			default:
				return http.StatusOK, "application/json", []byte(fmt.Sprintf(
					`{"content":[{"type":"text","text":%q}]}`, text,
				))
			}
		}
	default:
		return http.StatusOK, "application/json", []byte(`{"ok":true}`)
	}
}

func (h *airlockTraceHarness) upstreamRoundTrip(req *http.Request) (*http.Response, error) {
	h.mu.Lock()
	act := h.active
	h.mu.Unlock()
	if act == nil {
		return nil, errors.New("no active request runtime")
	}
	act.upstreamObserved.Store(true)
	body := h.checkUpstreamWireSafety(req)
	act.mu.Lock()
	act.upstreamWireBody = body
	act.mu.Unlock()
	h.upstreamCount.Add(1)
	p := act.plan

	if p.kind == "readonly" {
		const respBody = `{"data":[]}`
		act.recordUpstreamSent(http.StatusOK, "application/json", respBody)
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(respBody)),
			Request:    req,
		}, nil
	}

	if p.upstreamMode == "sse" {
		pr, pw := io.Pipe()
		unblock := make(chan struct{})
		arr := upstreamArrival{body: body, unblock: unblock, closeOnce: &sync.Once{}, sseWriter: pw}
		select {
		case h.upstreamArrived <- arr:
		case <-req.Context().Done():
			_ = pw.CloseWithError(req.Context().Err())
			_ = pr.CloseWithError(req.Context().Err())
			return nil, req.Context().Err()
		}
		select {
		case <-unblock:
		case <-req.Context().Done():
			_ = pw.CloseWithError(req.Context().Err())
			_ = pr.CloseWithError(req.Context().Err())
			return nil, req.Context().Err()
		}
		act.recordUpstreamSent(http.StatusOK, "text/event-stream", "")
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
			Body:       pr,
			Request:    req,
		}, nil
	}

	unblock := make(chan struct{})
	arr := upstreamArrival{body: body, unblock: unblock, closeOnce: &sync.Once{}}
	select {
	case h.upstreamArrived <- arr:
	case <-req.Context().Done():
		return nil, req.Context().Err()
	}
	select {
	case <-unblock:
	case <-req.Context().Done():
		return nil, req.Context().Err()
	}

	status, ct, respBytes := h.buildUpstreamResponseBody(p)
	act.recordUpstreamSent(status, ct, string(respBytes))
	return &http.Response{
		StatusCode:    status,
		Header:        http.Header{"Content-Type": []string{ct}},
		Body:          io.NopCloser(bytes.NewReader(respBytes)),
		ContentLength: int64(len(respBytes)),
		Request:       req,
	}, nil
}

func (h *airlockTraceHarness) upstreamServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	act := h.active
	h.mu.Unlock()
	if act == nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	act.upstreamObserved.Store(true)
	body := h.checkUpstreamWireSafety(r)
	act.mu.Lock()
	act.upstreamWireBody = body
	act.mu.Unlock()
	h.upstreamCount.Add(1)
	p := act.plan

	if p.kind == "readonly" {
		const respBody = `{"data":[]}`
		act.recordUpstreamSent(http.StatusOK, "application/json", respBody)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(respBody))
		return
	}

	if p.upstreamMode == "sse" {
		pr, pw := io.Pipe()
		defer func() {
			_ = pr.Close()
			_ = pw.Close()
		}()
		stopCancel := context.AfterFunc(r.Context(), func() {
			err := r.Context().Err()
			_ = pr.CloseWithError(err)
			_ = pw.CloseWithError(err)
		})
		defer stopCancel()

		unblock := make(chan struct{})
		arr := upstreamArrival{body: body, unblock: unblock, closeOnce: &sync.Once{}, sseWriter: pw}
		select {
		case h.upstreamArrived <- arr:
		case <-r.Context().Done():
			return
		}
		select {
		case <-unblock:
		case <-r.Context().Done():
			return
		}
		act.recordUpstreamSent(http.StatusOK, "text/event-stream", "")
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)
		buf := make([]byte, 8192)
		for {
			if r.Context().Err() != nil {
				break
			}
			n, readErr := pr.Read(buf)
			if n > 0 {
				if _, writeErr := w.Write(buf[:n]); writeErr != nil {
					_ = pr.CloseWithError(writeErr)
					break
				}
				if fl != nil {
					fl.Flush()
				}
			}
			if readErr != nil {
				if !errors.Is(readErr, io.EOF) &&
					!errors.Is(readErr, io.ErrUnexpectedEOF) &&
					!errors.Is(readErr, context.Canceled) &&
					!errors.Is(readErr, context.DeadlineExceeded) {
					h.t.Errorf("AirlockHandler SSE upstream pipe read error: %v", readErr)
				}
				break
			}
		}
		return
	}

	unblock := make(chan struct{})
	arr := upstreamArrival{body: body, unblock: unblock, closeOnce: &sync.Once{}}
	select {
	case h.upstreamArrived <- arr:
	case <-r.Context().Done():
		return
	}
	select {
	case <-unblock:
	case <-r.Context().Done():
		return
	}

	status, ct, respBytes := h.buildUpstreamResponseBody(p)
	act.recordUpstreamSent(status, ct, string(respBytes))
	w.Header().Set("Content-Type", ct)
	w.WriteHeader(status)
	_, _ = w.Write(respBytes)
}

func (h *airlockTraceHarness) buildHTTPRequest(
	ctx context.Context,
	p airlockReqPlan,
	act *activeReqRuntime,
) (req *http.Request, wireReqBody []byte, earlyTrailerArmed bool, lateTrailerArmed bool) {
	proto := p.protocol
	if proto == "" {
		proto = ProtocolAnthropicMessages
	}
	ctx = withTrustedSession(ctx, p.session)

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

	wireReqBody = h.buildRequestBody(p, proto)
	var rawBody io.ReadCloser
	if p.kind == "readonly" && p.defect != "boundary_transport" {
		rawBody = http.NoBody
		wireReqBody = nil
	} else if p.defect == "framing_reject" && p.defectVariant == "nil_body" {
		rawBody = nil
		wireReqBody = nil
	} else {
		rawBody = io.NopCloser(bytes.NewReader(wireReqBody))
	}

	var err error
	req, err = http.NewRequestWithContext(ctx, method, targetURL, rawBody)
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
			wireReqBody = []byte("smuggled-get-body")
			req.Body = io.NopCloser(bytes.NewReader(wireReqBody))
			req.ContentLength = int64(len(wireReqBody))
		case "readonly_encoding":
			req.Header.Set("Content-Encoding", "gzip")
		case "method_not_allowed":
			wireReqBody = nil
			req.Body = http.NoBody
			req.ContentLength = 0
		default:
			req.Header.Set("Upgrade", "websocket")
		}
	case "boundary_meta":
		switch p.defectVariant {
		case "sensitive_header":
			req.Header.Set("User-Agent", "agent/"+sessionHighSecret(p.session))
		case "disallowed_ct_param":
			req.Header.Set("Content-Type", "application/json; x-smuggle=1")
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
		case "non_json_ct":
			req.Header.Set("Content-Type", "text/plain")
		case "oversized":
			big := `{"messages":[{"role":"user","content":"` + strings.Repeat("a", formalMaxPayloadBytes+64) + `"}]}`
			wireReqBody = []byte(big)
			req.Body = io.NopCloser(bytes.NewReader(wireReqBody))
			req.ContentLength = int64(len(wireReqBody))
		case "malformed_json":
			bad := `{"messages":[{"role":"user","content":"hi"}]}{"trailing":1}`
			wireReqBody = []byte(bad)
			req.Body = io.NopCloser(bytes.NewReader(wireReqBody))
			req.ContentLength = int64(len(wireReqBody))
		case "nil_body":
			wireReqBody = nil
			req.Body = nil
			req.ContentLength = 0
		default:
			req.Header.Set("Content-Type", "text/plain")
		}
	}

	if p.kind == "inference" && req.Body != nil && req.Body != http.NoBody {
		var onEOF func()
		switch p.defect {
		case "early_trailer":
			earlyTrailerArmed = true
			if p.defectVariant != "inbound_h2_early" {
				req.Trailer = make(http.Header)
				onEOF = func() {
					req.Trailer.Set("X-Early-Trailer", "undeclared-early")
				}
			}
			req.ContentLength = -1
		case "late_trailer":
			lateTrailerArmed = true
			if p.defectVariant != "inbound_h2_late" {
				req.Trailer = nil
				onEOF = func() {
					req.Trailer = http.Header{"X-Late-Trailer": []string{"undeclared-late"}}
				}
			}
			req.ContentLength = -1
		}
		req.Body = &formalBodyTracker{inner: req.Body, drained: &act.bodyDrained, onEOF: onEOF}
	}

	req = req.WithContext(withInboundTrailerCheck(req.Context(), func() bool {
		callNum := act.trailerChecks.Add(1)
		if callNum == 1 {
			return earlyTrailerArmed && p.defectVariant == "inbound_h2_early"
		}
		snap := h.captureSnapshot()
		act.mu.Lock()
		scanSeen := act.scanObserved
		if scanSeen && !act.readyObserved {
			act.readyObserved = true
			act.readySnap = snap
		}
		act.mu.Unlock()
		if scanSeen && (p.preSendHook != nil || lateTrailerArmed) {
			select {
			case act.readyToSendCh <- struct{}{}:
			case <-req.Context().Done():
				return false
			}
			select {
			case <-act.readyResumeCh:
			case <-req.Context().Done():
				return false
			}
		}
		return lateTrailerArmed && p.defectVariant == "inbound_h2_late"
	}))

	return req, wireReqBody, earlyTrailerArmed, lateTrailerArmed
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

	resolveOpaqueTok := func() (kind string, val string) {
		switch p.opaque {
		case "tok_self_k1":
			return "k1", sessionOpaqueK1(p.session)
		case "tok_self_k2":
			if p.opaqueVariant == "cross_kind_k1_as_sig" {
				return "k2", sessionOpaqueK1(p.session)
			}
			return "k2", sessionOpaqueK2(p.session)
		case "tok_other":
			if p.opaqueVariant == "signature" {
				return "k2", sessionOpaqueK2(otherSessionID(p.session))
			}
			return "k1", sessionOpaqueK1(otherSessionID(p.session))
		default:
			return "", ""
		}
	}

	tokKind, tokVal := resolveOpaqueTok()
	var doc map[string]any
	switch proto {
	case ProtocolOpenAIChat:
		msg := map[string]any{"role": "user", "content": promptText}
		if unrewritableDataURI != "" {
			msg["file_data"] = unrewritableDataURI
		}
		if tokVal != "" {
			msg["extra_content"] = map[string]any{"google": map[string]any{"thought_signature": tokVal}}
		}
		doc = map[string]any{"model": "gpt-4o", "messages": []any{msg}}
	case ProtocolOpenAIResponses:
		item := map[string]any{"role": "user", "content": promptText}
		if unrewritableDataURI != "" {
			item["file_data"] = unrewritableDataURI
		}
		inputItems := []any{item}
		if tokVal != "" {
			inputItems = append(inputItems, map[string]any{"type": "reasoning", "encrypted_content": tokVal})
		}
		doc = map[string]any{"model": "gpt-4o", "input": inputItems}
	default:
		textBlock := map[string]any{"type": "text", "text": promptText}
		if unrewritableDataURI != "" {
			textBlock["file_data"] = unrewritableDataURI
		}
		contentBlocks := []any{textBlock}
		if tokVal != "" {
			if tokKind == "k2" {
				contentBlocks = append(contentBlocks, map[string]any{"type": "thinking", "thinking": "step", "signature": tokVal})
			} else {
				contentBlocks = append(contentBlocks, map[string]any{"type": "redacted_thinking", "data": tokVal})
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
