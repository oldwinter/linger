package privacy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

// abortAndCloseLocalFallbackBody cancels the upstream local request context,
// releases the active-use local model lease immediately, and closes body
// without draining unread error/redirect bytes so a hung or slow-drip HTTP 500
// response body can never hold the fallback lease open.
func abortAndCloseLocalFallbackBody(body io.ReadCloser, abortAndRelease func()) {
	if abortAndRelease != nil {
		abortAndRelease()
	}
	if body != nil {
		_ = body.Close()
	}
}

func (c *airlockCore) buildLocalFallbackFailedResponse(
	req *http.Request,
	inspected *inspectedRequest,
	reason string,
) *http.Response {
	c.fallbackMetrics.failedClosed.Add(1)
	inspected.resolved.Reason = reason
	c.emitAudit(inspected, 0, 0)

	payload := map[string]any{
		"error": map[string]any{
			"code":    CodeAirlockFallbackLocalUnavailable,
			"message": "Privacy Airlock blocked cloud egress and the local loopback model runtime is unavailable; failing closed.",
			"details": map[string]any{
				"session_id":    inspected.sessionID,
				"reason":        reason,
				"entity_counts": inspected.decision.CategoryCounts,
			},
		},
	}
	raw, _ := json.Marshal(payload)
	headers := map[string]string{
		"Content-Type":         "application/json",
		HeaderAirlockAction:    string(ActionBlock),
		HeaderAirlockFallback:  AirlockFallbackValueFailedClosed,
		HeaderSessionID:        inspected.sessionID,
		"X-Linger-Privacy-Msg": reason,
	}
	return buildSyntheticResponse(req, http.StatusServiceUnavailable, raw, headers)
}

func (c *airlockCore) roundTripLocalFallback(
	req *http.Request,
	inspected *inspectedRequest,
) (*http.Response, error) {
	c.fallbackMetrics.attempted.Add(1)
	ctx := req.Context()
	if err := ctx.Err(); err != nil {
		c.fallbackMetrics.failedClosed.Add(1)
		inspected.resolved.Reason = "local_fallback_canceled"
		c.emitAudit(inspected, 0, 0)
		return nil, err
	}

	target, ok, resolveErr := c.localFallbackResolver(ctx, inspected.protocol)
	var (
		releaseOnce    sync.Once
		cancelLocalReq context.CancelFunc
	)
	releaseTarget := func() {
		releaseOnce.Do(func() {
			if cancelLocalReq != nil {
				cancelLocalReq()
			}
			if target.Release != nil {
				target.Release()
			}
		})
	}
	handedLeaseToBody := false
	defer func() {
		if !handedLeaseToBody {
			releaseTarget()
		}
	}()

	if err := ctx.Err(); err != nil {
		c.fallbackMetrics.failedClosed.Add(1)
		inspected.resolved.Reason = "local_fallback_canceled"
		c.emitAudit(inspected, 0, 0)
		return nil, err
	}
	if resolveErr != nil || !ok {
		return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_unavailable"), nil
	}

	endpointURL, localHost, failReason, valid := validateAndBuildLocalFallbackURL(target, inspected.protocol, inspected.endpoint)
	if !valid {
		return c.buildLocalFallbackFailedResponse(req, inspected, failReason), nil
	}
	if inspected.fallbackDoc == nil {
		return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_missing_payload"), nil
	}

	if trimmedModel := strings.TrimSpace(target.ModelID); trimmedModel != "" {
		inspected.fallbackDoc["model"] = trimmedModel
	}
	localBody, encErr := encodeCanonicalJSON(inspected.fallbackDoc)
	if encErr != nil {
		return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_encode_failed"), nil
	}

	parsedTarget, parseErr := url.Parse(endpointURL)
	if parseErr != nil {
		return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_invalid_url"), nil
	}
	localCtx, cancelFn := context.WithCancel(ctx)
	cancelLocalReq = cancelFn
	localReq, reqErr := http.NewRequestWithContext(localCtx, http.MethodPost, endpointURL, bytes.NewReader(localBody))
	if reqErr != nil {
		return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_invalid_url"), nil
	}
	localReq.Host = parsedTarget.Host
	localReq.ContentLength = int64(len(localBody))
	localReq.Header = buildSafeLocalFallbackHeaders(req.Header, inspected.protocol, target.APIKey, len(localBody))

	resp, rtErr := c.localFallbackTransport.RoundTrip(localReq)
	if rtErr != nil {
		if err := ctx.Err(); err != nil {
			c.fallbackMetrics.failedClosed.Add(1)
			inspected.resolved.Reason = "local_fallback_canceled"
			c.emitAudit(inspected, 0, 0)
			return nil, err
		}
		return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_unreachable"), nil
	}

	// Never follow or expose redirects from a local endpoint; fail closed immediately.
	if (resp.StatusCode >= http.StatusMultipleChoices && resp.StatusCode < http.StatusBadRequest) ||
		strings.TrimSpace(resp.Header.Get("Location")) != "" {
		abortAndCloseLocalFallbackBody(resp.Body, releaseTarget)
		return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_redirect_blocked"), nil
	}
	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		statusCode := resp.StatusCode
		abortAndCloseLocalFallbackBody(resp.Body, releaseTarget)
		return c.buildLocalFallbackFailedResponse(req, inspected, fmt.Sprintf("local_fallback_upstream_http_%d", statusCode)), nil
	}

	inspected.targetHost = localHost
	inspected.domainClass = DomainClassLoopback
	inspected.bytesSent = int64(len(localBody))

	sanitizeLocalFallbackResponseHeaders(resp.Header)
	resp.Header.Set(HeaderAirlockAction, string(DecisionFallbackLocal))
	resp.Header.Set(HeaderAirlockFallback, AirlockFallbackValueLocal)
	resp.Header.Set(HeaderSessionID, inspected.sessionID)
	resp.Header.Set(HeaderAirlockMaskedCount, "0")
	if safeModel := sanitizeHeaderToken(target.ModelID); safeModel != "" {
		resp.Header.Set(HeaderAirlockFallbackModel, safeModel)
	} else {
		resp.Header.Del(HeaderAirlockFallbackModel)
	}

	rawBody := resp.Body
	if rawBody == nil {
		rawBody = http.NoBody
	}
	guardedBody := newAirlockCancelClosingBody(ctx, rawBody, releaseTarget)
	handedLeaseToBody = true

	needsRehydration := c.vault != nil && c.vault.HasSession(inspected.sessionID)
	ct := strings.ToLower(resp.Header.Get("Content-Type"))

	if strings.Contains(ct, "text/event-stream") {
		c.fallbackMetrics.succeeded.Add(1)
		c.logLocalFallbackRouted(inspected, target)
		resp.Header.Del("Content-Length")
		resp.ContentLength = -1
		if needsRehydration {
			countedBody := &countingReadCloser{src: guardedBody}
			var auditOnce sync.Once
			emitOnce := func(rehydrated int) {
				auditOnce.Do(func() {
					c.emitAudit(inspected, rehydrated, countedBody.Count())
				})
			}
			sseReader := NewRehydratingSSEReader(
				countedBody,
				c.vault,
				inspected.sessionID,
				inspected.protocol,
				emitOnce,
			)
			resp.Body = &callbackOnCloseReadCloser{
				ReadCloser: sseReader,
				onClose:    func() { emitOnce(0) },
			}
			return resp, nil
		}
		resp.Body = newAuditCountingReadCloser(guardedBody, func(bytesRead int64) {
			c.emitAudit(inspected, 0, bytesRead)
		})
		return resp, nil
	}

	if strings.Contains(ct, "application/json") || isJSONContentType(ct) {
		rawResp, readErr := io.ReadAll(io.LimitReader(guardedBody, boundedPayloadReadLimit3668(c.maxPayloadBytes)))
		if readErr != nil {
			_ = guardedBody.Close()
			if err := ctx.Err(); err != nil {
				c.fallbackMetrics.failedClosed.Add(1)
				inspected.resolved.Reason = "local_fallback_canceled"
				c.emitAudit(inspected, 0, 0)
				return nil, err
			}
			return c.buildLocalFallbackFailedResponse(req, inspected, "local_fallback_read_failed"), nil
		}
		if int64(len(rawResp)) > c.maxPayloadBytes {
			c.fallbackMetrics.succeeded.Add(1)
			c.logLocalFallbackRouted(inspected, target)
			streamed := newAuditCountingReadCloser(
				&multiReadCloser{
					Reader: io.MultiReader(bytes.NewReader(rawResp), guardedBody),
					closer: guardedBody,
				},
				func(bytesRead int64) {
					c.emitAudit(inspected, 0, bytesRead)
				},
			)
			resp.Body = streamed
			return resp, nil
		}
		_ = guardedBody.Close()
		rehydrated := rawResp
		rehydratedCount := 0
		if needsRehydration {
			rehydrated, rehydratedCount = c.rehydrateJSONBody(inspected.sessionID, inspected.protocol, rawResp)
		}
		c.fallbackMetrics.succeeded.Add(1)
		c.logLocalFallbackRouted(inspected, target)
		resp.Body = io.NopCloser(bytes.NewReader(rehydrated))
		resp.ContentLength = int64(len(rehydrated))
		resp.Header.Set("Content-Length", strconv.Itoa(len(rehydrated)))
		c.emitAudit(inspected, rehydratedCount, int64(len(rawResp)))
		return resp, nil
	}

	c.fallbackMetrics.succeeded.Add(1)
	c.logLocalFallbackRouted(inspected, target)
	resp.Body = newAuditCountingReadCloser(guardedBody, func(bytesRead int64) {
		c.emitAudit(inspected, 0, bytesRead)
	})
	return resp, nil
}

func (c *airlockCore) logLocalFallbackRouted(inspected *inspectedRequest, target LocalFallbackTarget) {
	c.logger.Info(
		"privacy.airlock_local_fallback_routed",
		"session_id", inspected.sessionID,
		"protocol", string(inspected.protocol),
		"endpoint", inspected.endpoint,
		"local_host", inspected.targetHost,
		"local_engine", strings.TrimSpace(target.Engine),
		"local_model", sanitizeHeaderToken(target.ModelID),
	)
}

func (c *airlockCore) serveLocalFallbackHTTP(
	w http.ResponseWriter,
	r *http.Request,
	inspected *inspectedRequest,
) {
	resp, err := c.roundTripLocalFallback(r, inspected)
	if err != nil || resp == nil {
		w.Header().Set("Connection", "close")
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set(HeaderAirlockAction, string(ActionBlock))
		w.Header().Set(HeaderAirlockFallback, AirlockFallbackValueFailedClosed)
		w.Header().Set(HeaderSessionID, inspected.sessionID)
		w.WriteHeader(http.StatusRequestTimeout)
		_, _ = io.WriteString(w, `{"error":{"code":"PRIVACY_AIRLOCK_FALLBACK_LOCAL_CANCELED","message":"Local fallback request was canceled before completion."}}`)
		return
	}
	defer func() { _ = resp.Body.Close() }()

	copyHeaders(w.Header(), resp.Header)
	w.WriteHeader(resp.StatusCode)
	flusher, canFlush := w.(http.Flusher)
	isStream := strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "text/event-stream")
	if isStream && canFlush {
		flusher.Flush()
	}

	buf := make([]byte, 32*1024)
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				return
			}
			if isStream && canFlush {
				flusher.Flush()
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return
			}
			_ = resp.Body.Close()
			panic(http.ErrAbortHandler)
		}
	}
}

func (c *airlockCore) closeIdleLocalConnections() {
	if c == nil || c.localFallbackTransport == nil {
		return
	}
	if idler, ok := c.localFallbackTransport.(closeIdler); ok {
		idler.CloseIdleConnections()
	}
}

type airlockCancelClosingBody struct {
	ctx       context.Context
	body      io.ReadCloser
	onClose   func()
	closeOnce sync.Once
	closeErr  error
	stopWatch func() bool
	errMu     sync.Mutex
	stickyErr error
}

func newAirlockCancelClosingBody(ctx context.Context, body io.ReadCloser, onClose func()) *airlockCancelClosingBody {
	b := &airlockCancelClosingBody{
		ctx:     ctx,
		body:    body,
		onClose: onClose,
	}
	b.stopWatch = context.AfterFunc(ctx, func() {
		_ = b.closeUnderlying()
	})
	return b
}

func (b *airlockCancelClosingBody) closeUnderlying() error {
	b.closeOnce.Do(func() {
		if b.body != nil {
			b.closeErr = b.body.Close()
		}
		if b.onClose != nil {
			b.onClose()
		}
	})
	return b.closeErr
}

func (b *airlockCancelClosingBody) Read(p []byte) (int, error) {
	b.errMu.Lock()
	priorErr := b.stickyErr
	b.errMu.Unlock()
	if priorErr != nil {
		return 0, priorErr
	}
	if err := b.ctx.Err(); err != nil {
		_ = b.closeUnderlying()
		return 0, err
	}
	n, err := b.body.Read(p)
	if err != nil {
		if ctxErr := b.ctx.Err(); ctxErr != nil {
			_ = b.closeUnderlying()
			err = ctxErr
		}
		if !errors.Is(err, io.EOF) {
			b.errMu.Lock()
			if b.stickyErr == nil {
				b.stickyErr = err
			}
			b.errMu.Unlock()
		}
	}
	return n, err
}

func (b *airlockCancelClosingBody) Close() error {
	if b.stopWatch != nil {
		b.stopWatch()
	}
	return b.closeUnderlying()
}

type callbackOnCloseReadCloser struct {
	io.ReadCloser
	once    sync.Once
	onClose func()
}

func (c *callbackOnCloseReadCloser) Close() error {
	err := c.ReadCloser.Close()
	c.once.Do(func() {
		if c.onClose != nil {
			c.onClose()
		}
	})
	return err
}

type auditCountingReadCloser struct {
	src     io.ReadCloser
	bytes   atomic.Int64
	once    sync.Once
	onAudit func(bytesRead int64)
}

func newAuditCountingReadCloser(src io.ReadCloser, onAudit func(bytesRead int64)) *auditCountingReadCloser {
	return &auditCountingReadCloser{
		src:     src,
		onAudit: onAudit,
	}
}

func (r *auditCountingReadCloser) emitOnce() {
	r.once.Do(func() {
		if r.onAudit != nil {
			r.onAudit(r.bytes.Load())
		}
	})
}

func (r *auditCountingReadCloser) Read(p []byte) (int, error) {
	n, err := r.src.Read(p)
	if n > 0 {
		r.bytes.Add(int64(n))
	}
	if err != nil {
		r.emitOnce()
	}
	return n, err
}

func (r *auditCountingReadCloser) Close() error {
	err := r.src.Close()
	r.emitOnce()
	return err
}
