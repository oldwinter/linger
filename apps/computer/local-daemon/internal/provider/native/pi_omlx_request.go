package native

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"time"
)

// piOMLXRequestStatusKey names the fire-and-forget extension status update
// carrying the active loopback oMLX X-oMLX-Request-ID lifecycle from Pi.
const piOMLXRequestStatusKey = "linger.omlx_request"

// ErrOMLXAdminUnsupported indicates that the target oMLX server does not
// support or authorize admin activity polling (HTTP 401/403/404/405/501), so
// per-request prefill polling should stop cleanly without retry spam.
var ErrOMLXAdminUnsupported = errors.New("omlx admin endpoint unsupported")

var (
	omlxPrefillPollInterval       = 500 * time.Millisecond
	omlxPrefillPollRequestTimeout = 1 * time.Second
	omlxAbortRequestTimeout       = 2 * time.Second
)

// OMLXPrefillSample holds one sanitized prefill progress reading for an
// in-flight local oMLX request.
type OMLXPrefillSample struct {
	RequestID string
	Processed int64
	Total     int64
	Speed     float64
	Phase     string
}

// OMLXRequestController connects a managed loopback oMLX backend into native Pi
// turns for per-request prefill telemetry polling and single-request abort.
type OMLXRequestController interface {
	// PollPrefill reads GET /admin/api/activity on the loopback oMLX server and
	// returns the sanitized entry matching requestID, or (zero, false, nil)
	// when absent. Return ErrOMLXAdminUnsupported to stop polling for the turn.
	PollPrefill(ctx context.Context, baseURL, requestID string) (OMLXPrefillSample, bool, error)
	// AbortRequest fires a bounded loopback POST
	// /admin/api/models/{servedID}/requests/{requestID}/abort without unloading
	// the model or affecting concurrent requests.
	AbortRequest(ctx context.Context, baseURL, servedID, requestID string) error
}

type piOMLXRequestMeta struct {
	State     string `json:"state"`
	RequestID string `json:"requestId"`
	Model     string `json:"model"`
	BaseURL   string `json:"baseUrl"`
}

type piOMLXActiveRequest struct {
	baseURL     string
	servedModel string
	requestID   string

	abortOnce sync.Once
	stopAfter func() bool
}

func (r *piOMLXActiveRequest) triggerAbort(parent context.Context, ctrl OMLXRequestController, logger *slog.Logger) {
	if r == nil || ctrl == nil {
		return
	}
	if r.servedModel == "" || !isValidPiOMLXRequestID(r.requestID) {
		return
	}
	r.abortOnce.Do(func() {
		if parent == nil {
			parent = context.Background()
		}
		timeout := omlxAbortRequestTimeout
		if timeout <= 0 {
			timeout = 2 * time.Second
		}
		go func() {
			abortCtx, cancel := context.WithTimeout(context.WithoutCancel(parent), timeout)
			defer cancel()
			if err := ctrl.AbortRequest(abortCtx, r.baseURL, r.servedModel, r.requestID); err != nil && logger != nil {
				logger.Debug("pi.omlx.abort_degraded", "error", err)
			}
		}()
	})
}

func isValidPiOMLXRequestID(requestID string) bool {
	trimmed := strings.TrimSpace(requestID)
	if trimmed == "" || len(trimmed) > 256 || trimmed == "." || trimmed == ".." || trimmed != requestID {
		return false
	}
	if strings.Contains(trimmed, "..") {
		return false
	}
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '.' && c != '_' && c != ':' && c != '-' {
			return false
		}
	}
	return true
}

func (t *piTurn) emitContext(ctx context.Context, event Event) {
	t.emitMu.RLock()
	defer t.emitMu.RUnlock()
	if t.eventsClosed || t.runCtx.Err() != nil || ctx.Err() != nil {
		return
	}
	select {
	case t.events <- event:
	case <-ctx.Done():
	case <-t.runCtx.Done():
	}
}

func (t *piTurn) observeOMLXRequest(payload string) {
	if len(payload) == 0 || len(payload) > 2048 {
		return
	}
	var meta piOMLXRequestMeta
	if json.Unmarshal([]byte(payload), &meta) != nil {
		return
	}
	state := strings.ToLower(strings.TrimSpace(meta.State))
	reqID := strings.TrimSpace(meta.RequestID)
	switch state {
	case "started":
		if !isValidPiOMLXRequestID(reqID) {
			return
		}
		baseURL := strings.TrimSpace(meta.BaseURL)
		if _, ok := piParseLoopbackURL(baseURL); !ok {
			return
		}
		servedModel := strings.TrimSpace(meta.Model)
		if servedModel == "" {
			_, servedModel = piSplitProviderModel("", t.pinnedModel(), "")
		}
		t.mu.Lock()
		if !t.active || t.stopping {
			t.mu.Unlock()
			return
		}
		prevReq := t.activeOMLXReq
		ctrl := t.omlxController
		logger := t.logger
		runCtx := t.runCtx
		req := &piOMLXActiveRequest{
			baseURL:     baseURL,
			servedModel: servedModel,
			requestID:   reqID,
		}
		if ctrl != nil && runCtx != nil && servedModel != "" {
			req.stopAfter = context.AfterFunc(runCtx, func() {
				t.stopOMLXPrefillPoll()
				req.triggerAbort(runCtx, ctrl, logger)
			})
		}
		t.activeOMLXReq = req
		canPoll := ctrl != nil &&
			t.omlxPrefillEnabled &&
			t.prefillPending &&
			len(t.openExecutions) == 0 &&
			!t.strataPinActive &&
			IsOMLXLocalEngine(t.localEngine)
		var prevCancel context.CancelFunc
		var pollCtx context.Context
		if canPoll {
			prevCancel = t.omlxPollCancel
			var cancel context.CancelFunc
			pollCtx, cancel = context.WithCancel(t.runCtx)
			t.omlxPollCancel = cancel
			t.omlxPollWG.Add(1)
		}
		t.mu.Unlock()
		if prevReq != nil && prevReq.stopAfter != nil && (runCtx == nil || runCtx.Err() == nil) {
			prevReq.stopAfter()
		}
		if prevCancel != nil {
			prevCancel()
		}
		if canPoll {
			go t.runOMLXPrefillPoll(pollCtx, ctrl, baseURL, reqID)
		}
	case "first_token":
		t.stopOMLXPrefillPollIfMatch(reqID)
	case "ended":
		t.clearActiveOMLXRequestIfMatch(reqID)
	}
}

func (t *piTurn) runOMLXPrefillPoll(pollCtx context.Context, ctrl OMLXRequestController, baseURL, requestID string) {
	defer t.omlxPollWG.Done()
	interval := omlxPrefillPollInterval
	if interval <= 0 {
		interval = 500 * time.Millisecond
	}
	reqTimeout := omlxPrefillPollRequestTimeout
	if reqTimeout <= 0 || reqTimeout > interval {
		reqTimeout = min(interval, time.Second)
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	var (
		lastTotal          int64
		highWaterProcessed int64
	)
	for {
		select {
		case <-pollCtx.Done():
			return
		case <-ticker.C:
		}
		if pollCtx.Err() != nil {
			return
		}
		reqCtx, cancel := context.WithTimeout(pollCtx, reqTimeout)
		sample, found, err := ctrl.PollPrefill(reqCtx, baseURL, requestID)
		cancel()
		if pollCtx.Err() != nil || err != nil {
			// Stop polling immediately on the first error (transport, HTTP
			// non-2xx, decode, or ErrOMLXAdminUnsupported) without retries.
			return
		}
		if !found || sample.Total <= 0 || sample.Total > maxPrefillProgressCounter || sample.Processed < 0 {
			continue
		}
		if sample.Total != lastTotal {
			lastTotal = sample.Total
			highWaterProcessed = 0
		}
		doneTokens := min(sample.Processed, sample.Total)
		if doneTokens < highWaterProcessed {
			doneTokens = highWaterProcessed
		} else {
			highWaterProcessed = doneTokens
		}
		pct := int(min(99, max(0, (doneTokens*100)/sample.Total)))

		t.mu.Lock()
		eligible := t.active && !t.stopping && t.prefillPending && len(t.openExecutions) == 0 && !t.strataPinActive
		if eligible {
			t.prefillActive = true
		}
		t.mu.Unlock()
		if !eligible {
			return
		}
		t.emitContext(pollCtx, Event{
			Kind: EventPrefillProgress,
			PrefillProgress: &PrefillProgress{
				Stage:   "prefilling",
				Done:    doneTokens,
				Total:   sample.Total,
				Percent: &pct,
			},
			ObservedAt: time.Now(),
		})
	}
}

func (t *piTurn) stopOMLXPrefillPoll() {
	if t == nil {
		return
	}
	t.mu.Lock()
	cancel := t.omlxPollCancel
	t.omlxPollCancel = nil
	t.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (t *piTurn) stopAndWaitOMLXPrefillPoll() {
	if t == nil {
		return
	}
	t.stopOMLXPrefillPoll()
	t.omlxPollWG.Wait()
}

func (t *piTurn) stopOMLXPrefillPollIfMatch(reqID string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	if reqID != "" && (t.activeOMLXReq == nil || t.activeOMLXReq.requestID != reqID) {
		t.mu.Unlock()
		return
	}
	cancel := t.omlxPollCancel
	t.omlxPollCancel = nil
	t.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (t *piTurn) clearActiveOMLXRequest() {
	t.clearActiveOMLXRequestIfMatch("")
}

func (t *piTurn) clearActiveOMLXRequestIfMatch(reqID string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	req := t.activeOMLXReq
	matched := req != nil && (reqID == "" || req.requestID == reqID)
	var pollCancel context.CancelFunc
	if matched {
		t.activeOMLXReq = nil
		pollCancel = t.omlxPollCancel
		t.omlxPollCancel = nil
	} else if reqID == "" {
		pollCancel = t.omlxPollCancel
		t.omlxPollCancel = nil
		req = nil
	} else {
		// Stale out-of-order "ended" for an older request ID: leave the newer
		// active request and its prefill poller completely undisturbed.
		t.mu.Unlock()
		return
	}
	ctrl := t.omlxController
	logger := t.logger
	runCtx := t.runCtx
	t.mu.Unlock()
	if pollCancel != nil {
		pollCancel()
	}
	if req == nil {
		return
	}
	// If runCtx is already cancelled when agent_end / agent_settled / ended
	// arrives, do NOT suppress abort: dispatch through the shared sync.Once
	// guard so cancellation never loses the single-request /abort race.
	if runCtx != nil && runCtx.Err() != nil {
		if req.stopAfter != nil {
			_ = req.stopAfter()
		}
		req.triggerAbort(runCtx, ctrl, logger)
		return
	}
	if req.stopAfter != nil && !req.stopAfter() {
		// runCtx cancelled concurrently before stopAfter could disarm the
		// AfterFunc registration; invoke via the shared sync.Once guard.
		req.triggerAbort(runCtx, ctrl, logger)
	}
}

// abortActiveOMLXRequest fires a single bounded, detached loopback admin abort
// request for the currently active oMLX request (if any) without blocking
// stream teardown or unloading the model. Shares a sync.Once guard with the
// context.AfterFunc cancellation hook so abort runs at most once.
func (t *piTurn) abortActiveOMLXRequest() {
	if t == nil {
		return
	}
	t.stopOMLXPrefillPoll()
	t.mu.Lock()
	req := t.activeOMLXReq
	t.activeOMLXReq = nil
	ctrl := t.omlxController
	logger := t.logger
	runCtx := t.runCtx
	t.mu.Unlock()
	if req == nil || ctrl == nil {
		return
	}
	if req.stopAfter != nil {
		_ = req.stopAfter()
	}
	req.triggerAbort(runCtx, ctrl, logger)
}
