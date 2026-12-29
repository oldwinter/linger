package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
)

// OMLXBenchStartRequest configures a bounded local oMLX micro-benchmark run.
type OMLXBenchStartRequest struct {
	ModelID      string `json:"model_id"`
	PromptTokens int    `json:"prompt_tokens,omitempty"`
	OutputTokens int    `json:"output_tokens,omitempty"`
	Runs         int    `json:"runs,omitempty"`
}

// OMLXBenchEvent is one sanitized progress or terminal event produced by a
// local oMLX benchmark stream. Raw prompt/completion text is never included.
type OMLXBenchEvent struct {
	BenchID      string  `json:"bench_id"`
	ModelID      string  `json:"model_id"`
	Phase        string  `json:"phase"`
	Progress     float64 `json:"progress"`
	Run          int     `json:"run,omitempty"`
	TotalRuns    int     `json:"total_runs,omitempty"`
	PrefillTokS  float64 `json:"prefill_tok_s,omitempty"`
	DecodeTokS   float64 `json:"decode_tok_s,omitempty"`
	TTFTMs       float64 `json:"ttft_ms,omitempty"`
	PromptTokens int     `json:"prompt_tokens,omitempty"`
	OutputTokens int     `json:"output_tokens,omitempty"`
	Status       string  `json:"status"`
	ErrorCode    string  `json:"error_code,omitempty"`
	ObservedAt   string  `json:"observed_at,omitempty"`
}

// OMLXBenchResult summarizes a completed, cancelled, failed, or unsupported
// local benchmark invocation for non-SSE callers and final status reporting.
type OMLXBenchResult struct {
	Supported     bool             `json:"supported"`
	Reason        string           `json:"reason,omitempty"`
	BenchID       string           `json:"bench_id,omitempty"`
	ModelID       string           `json:"model_id,omitempty"`
	Status        string           `json:"status,omitempty"`
	ErrorCode     string           `json:"error_code,omitempty"`
	PromptTokens  int              `json:"prompt_tokens,omitempty"`
	OutputTokens  int              `json:"output_tokens,omitempty"`
	Runs          int              `json:"runs,omitempty"`
	ClampedParams []string         `json:"clamped_params,omitempty"`
	PrefillTokS   float64          `json:"prefill_tok_s,omitempty"`
	DecodeTokS    float64          `json:"decode_tok_s,omitempty"`
	TTFTMs        float64          `json:"ttft_ms,omitempty"`
	Events        []OMLXBenchEvent `json:"events,omitempty"`
	ObservedAt    string           `json:"observed_at,omitempty"`
}

// OMLXBenchCancelRequest carries an optional bench_id to cancel.
type OMLXBenchCancelRequest struct {
	BenchID string `json:"bench_id,omitempty"`
}

// OMLXBenchCancelResult reports the outcome of POST /v1/local-models/omlx/bench/cancel.
type OMLXBenchCancelResult struct {
	Supported  bool   `json:"supported"`
	Reason     string `json:"reason,omitempty"`
	Cancelled  bool   `json:"cancelled"`
	BenchID    string `json:"bench_id,omitempty"`
	Status     string `json:"status"`
	ObservedAt string `json:"observed_at,omitempty"`
}

// OMLXBenchRunOptions customizes foreground-chat gating and bounded duration
// caps for StartBench (used both in production wiring and deterministic tests).
type OMLXBenchRunOptions struct {
	Library                   *Library
	ActiveForegroundChatCount func() int
	MaxDuration               time.Duration
	HeaderTimeout             time.Duration
	CancelTimeout             time.Duration
	OnStreamOpen              func(benchID string)
	OnEvent                   func(OMLXBenchEvent) error
	// testAfterActivityProbe is an internal test-only barrier hook invoked
	// after /admin/api/activity completes and before atomic admission commit.
	testAfterActivityProbe func()
}

// StartBench starts a single-flight, foreground-chat-exclusive local benchmark
// against a managed loopback oMLX instance via POST /admin/api/bench/start.
//
// Core safety invariants:
//  1. External read-only engines fail closed with ErrReadOnlyExternalEngine.
//  2. Any active foreground chat/inference lease or live oMLX activity fails
//     closed immediately with ErrOMLXBusyActiveChat without interrupting chat.
//  3. Concurrent second benchmarks fail closed with ErrOMLXBenchAlreadyRunning.
//  4. Cancellation, client disconnect, errors, and normal completion always
//     release the exclusive lock, notify upstream /admin/api/bench/cancel on
//     interruption, and leave zero leaked goroutines or HTTP transports.
func (b *OMLXBackend) StartBench(
	ctx context.Context,
	req OMLXBenchStartRequest,
	opts OMLXBenchRunOptions,
) (OMLXBenchResult, error) {
	normReq, clamped, valErr := ValidateAndClampOMLXBenchRequest(req)
	if valErr != nil {
		return OMLXBenchResult{}, valErr
	}
	if b == nil {
		return OMLXBenchResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			ModelID:   normReq.ModelID,
		}, nil
	}
	if !b.CanAdminWrite() {
		return OMLXBenchResult{
			Supported: false,
			Reason:    OMLXDegradeReasonReadOnlyExternalEngine,
			ModelID:   normReq.ModelID,
		}, ErrReadOnlyExternalEngine
	}
	if b.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(b.currentBaseURL()) == "" {
		return OMLXBenchResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			ModelID:   normReq.ModelID,
		}, nil
	}

	activeChatBusy := func() bool {
		return opts.ActiveForegroundChatCount != nil && opts.ActiveForegroundChatCount() > 0
	}

	// Atomically reserve the single benchmark slot and enforce Layer 1
	// foreground-chat exclusivity before issuing any upstream network probe.
	coord := b.benchCoordinator()
	benchID := newOMLXBenchID()
	served := b.resolveServedModelID(normReq.ModelID)
	if !ValidOMLXServedModelPathSegment(served) {
		served = normReq.ModelID
	}

	maxDuration := opts.MaxDuration
	if maxDuration <= 0 || maxDuration > defaultOMLXBenchMaxDuration {
		maxDuration = defaultOMLXBenchMaxDuration
	}
	headerTimeout := opts.HeaderTimeout
	if headerTimeout <= 0 || headerTimeout > defaultOMLXBenchHeaderWait {
		headerTimeout = min(defaultOMLXBenchHeaderWait, maxDuration)
	}
	cancelTimeout := opts.CancelTimeout
	if cancelTimeout <= 0 || cancelTimeout > defaultOMLXBenchCancelWait {
		cancelTimeout = defaultOMLXBenchCancelWait
	}

	parent := ctx
	if parent == nil {
		parent = context.Background()
	}
	benchCtx, benchCancel := context.WithTimeout(parent, maxDuration)

	session := &omlxActiveBench{
		id:       benchID,
		modelID:  normReq.ModelID,
		servedID: served,
		cancel:   benchCancel,
		done:     make(chan struct{}),
	}

	if activeChatBusy() {
		benchCancel()
		close(session.done)
		return omlxBenchBusyActiveChatResult(normReq.ModelID, ""), ErrOMLXBusyActiveChat
	}

	coord.mu.Lock()
	if coord.active != nil {
		coord.mu.Unlock()
		benchCancel()
		close(session.done)
		return OMLXBenchResult{
			Supported: true,
			Reason:    OMLXDegradeReasonBenchAlreadyRunning,
			ModelID:   normReq.ModelID,
			Status:    "rejected",
			ErrorCode: OMLXDegradeReasonBenchAlreadyRunning,
		}, ErrOMLXBenchAlreadyRunning
	}
	coord.active = session
	coord.mu.Unlock()

	var reservation *omlxBenchReservation
	upstreamStarted := false
	interrupted := false
	var cancelBaseURL string
	defer func() {
		benchCancel()
		if upstreamStarted && interrupted && cancelBaseURL != "" {
			sendOMLXBenchCancelLoopback(cancelBaseURL, b.apiKey, benchID, served, b.client, cancelTimeout)
		}
		opts.Library.releaseOMLXBenchAdmission(reservation)
		coord.mu.Lock()
		if coord.active == session {
			coord.active = nil
		}
		coord.mu.Unlock()
		close(session.done)
	}()

	var admErr error
	reservation, admErr = opts.Library.reserveOMLXBenchAdmission(b, benchID, benchCancel)
	if admErr != nil {
		if errors.Is(admErr, ErrOMLXBusyActiveChat) {
			return omlxBenchBusyActiveChatResult(normReq.ModelID, ""), ErrOMLXBusyActiveChat
		}
		if errors.Is(admErr, ErrOMLXBenchAlreadyRunning) {
			return OMLXBenchResult{
				Supported: true,
				Reason:    OMLXDegradeReasonBenchAlreadyRunning,
				ModelID:   normReq.ModelID,
				Status:    "rejected",
				ErrorCode: OMLXDegradeReasonBenchAlreadyRunning,
			}, ErrOMLXBenchAlreadyRunning
		}
		return OMLXBenchResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			ModelID:   normReq.ModelID,
		}, nil
	}

	reqCtx, expectGen, exited, rawBaseURL, doneGen, genErr := b.beginCurrentManagedRequest(benchCtx)
	if genErr != nil {
		if reservation.wasPreemptedByForeground() {
			return omlxBenchBusyActiveChatResult(normReq.ModelID, ""), ErrOMLXBusyActiveChat
		}
		if errors.Is(genErr, errOMLXBackendClosed) || errors.Is(genErr, errOMLXDeliberateStop) || errors.Is(genErr, errOMLXProcessExited) {
			return OMLXBenchResult{
				Supported: false,
				Reason:    OMLXDegradeReasonNotRunning,
				ModelID:   normReq.ModelID,
			}, nil
		}
		return OMLXBenchResult{ModelID: normReq.ModelID}, genErr
	}
	defer doneGen()

	publishedBaseURL := omlxPublishedOpenAIBaseURL(rawBaseURL)
	normalizedBase := validatedLoopbackURL(publishedBaseURL)
	if normalizedBase == "" {
		return OMLXBenchResult{ModelID: normReq.ModelID}, errors.New("omlx bench requires a loopback HTTP URL with an explicit port")
	}
	normalizedBase = strings.TrimSuffix(normalizedBase, "/v1")

	cancelBaseURL = normalizedBase
	coord.mu.Lock()
	session.baseURL = normalizedBase
	coord.mu.Unlock()

	// Layer 2: live upstream oMLX /admin/api/activity foreground-request check.
	upstreamBusy, actErr := b.probeUpstreamActiveRequests(reqCtx, normalizedBase)
	if reservation.wasPreemptedByForeground() {
		return omlxBenchBusyActiveChatResult(normReq.ModelID, ""), ErrOMLXBusyActiveChat
	}
	if actErr != nil {
		if errors.Is(actErr, ErrOMLXRedirectBlocked) {
			return OMLXBenchResult{ModelID: normReq.ModelID}, actErr
		}
		if reqCtx.Err() != nil {
			return OMLXBenchResult{
				Supported:     true,
				BenchID:       benchID,
				ModelID:       normReq.ModelID,
				Status:        "cancelled",
				ErrorCode:     "bench_cancelled",
				PromptTokens:  normReq.PromptTokens,
				OutputTokens:  normReq.OutputTokens,
				Runs:          normReq.Runs,
				ClampedParams: clamped,
				ObservedAt:    time.Now().UTC().Format(time.RFC3339),
			}, reqCtx.Err()
		}
		return OMLXBenchResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			ModelID:   normReq.ModelID,
		}, nil
	}
	if upstreamBusy || activeChatBusy() {
		return omlxBenchBusyActiveChatResult(normReq.ModelID, ""), ErrOMLXBusyActiveChat
	}
	if opts.testAfterActivityProbe != nil {
		opts.testAfterActivityProbe()
	}

	// Atomically commit dispatch under Library.mu right before calling Do() so
	// any foreground chat lease acquired during or after /admin/api/activity
	// deterministically blocks /admin/api/bench/start without blocking chat.
	if activeChatBusy() {
		return omlxBenchBusyActiveChatResult(normReq.ModelID, ""), ErrOMLXBusyActiveChat
	}
	if commitErr := opts.Library.commitOMLXBenchDispatch(reservation); commitErr != nil {
		if errors.Is(commitErr, ErrOMLXBusyActiveChat) {
			return omlxBenchBusyActiveChatResult(normReq.ModelID, ""), ErrOMLXBusyActiveChat
		}
		return OMLXBenchResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			ModelID:   normReq.ModelID,
		}, nil
	}
	if reservation.wasPreemptedByForeground() {
		return omlxBenchBusyActiveChatResult(normReq.ModelID, ""), ErrOMLXBusyActiveChat
	}
	if reqCtx.Err() != nil {
		return OMLXBenchResult{
			Supported:     true,
			BenchID:       benchID,
			ModelID:       normReq.ModelID,
			Status:        "cancelled",
			ErrorCode:     "bench_cancelled",
			PromptTokens:  normReq.PromptTokens,
			OutputTokens:  normReq.OutputTokens,
			Runs:          normReq.Runs,
			ClampedParams: clamped,
			ObservedAt:    time.Now().UTC().Format(time.RFC3339),
		}, reqCtx.Err()
	}

	payload := map[string]any{
		"bench_id":      benchID,
		"model_id":      served,
		"model":         served,
		"prompt_tokens": normReq.PromptTokens,
		"output_tokens": normReq.OutputTokens,
		"runs":          normReq.Runs,
		"stream":        true,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return OMLXBenchResult{ModelID: normReq.ModelID}, errors.New("failed to encode omlx bench start request")
	}

	endpoint := normalizedBase + "/admin/api/bench/start"
	if validatedLoopbackURL(endpoint) == "" {
		return OMLXBenchResult{ModelID: normReq.ModelID}, errors.New("refusing non-loopback omlx bench request")
	}

	streamClient := wrapOneShotDirectLoopbackStreamClient(b.client, headerTimeout)
	defer closeOwnedHTTPTransport(streamClient)

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, bytes.NewReader(encoded))
	if err != nil {
		return OMLXBenchResult{ModelID: normReq.ModelID}, errors.New("failed to construct omlx bench request")
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "text/event-stream, application/json")
	if key := strings.TrimSpace(b.apiKey); key != "" {
		httpReq.Header.Set("Authorization", "Bearer "+key)
	}
	ApplyOMLXCacheOffHeader(httpReq.Header)
	ApplyOMLXCacheStoreOffHeader(httpReq.Header)

	// Mark upstream dispatch intent BEFORE Do() so any header timeout, cancel,
	// preemption, or transport error after dispatch synchronously issues one
	// bounded POST /admin/api/bench/cancel before releasing the local slot.
	upstreamStarted = true
	resp, err := streamClient.Do(httpReq)
	if err != nil {
		interrupted = true
		if reservation.wasPreemptedByForeground() {
			return omlxBenchBusyActiveChatResult(normReq.ModelID, benchID), ErrOMLXBusyActiveChat
		}
		if cause := b.terminationCauseForBaseURL(expectGen, exited, rawBaseURL); cause != nil {
			return OMLXBenchResult{ModelID: normReq.ModelID}, cause
		}
		if reqCtx.Err() != nil {
			errorCode := "bench_cancelled"
			if errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
				errorCode = "bench_timeout"
			}
			return OMLXBenchResult{
				Supported:     true,
				BenchID:       benchID,
				ModelID:       normReq.ModelID,
				Status:        "cancelled",
				ErrorCode:     errorCode,
				PromptTokens:  normReq.PromptTokens,
				OutputTokens:  normReq.OutputTokens,
				Runs:          normReq.Runs,
				ClampedParams: clamped,
				ObservedAt:    time.Now().UTC().Format(time.RFC3339),
			}, reqCtx.Err()
		}
		var netErr net.Error
		if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &netErr) && netErr.Timeout()) {
			return OMLXBenchResult{
				Supported:     true,
				BenchID:       benchID,
				ModelID:       normReq.ModelID,
				Status:        "failed",
				ErrorCode:     "bench_timeout",
				PromptTokens:  normReq.PromptTokens,
				OutputTokens:  normReq.OutputTokens,
				Runs:          normReq.Runs,
				ClampedParams: clamped,
				ObservedAt:    time.Now().UTC().Format(time.RFC3339),
			}, err
		}
		return OMLXBenchResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			ModelID:   normReq.ModelID,
		}, nil
	}
	defer func() {
		if !interrupted && reqCtx.Err() == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		}
		_ = resp.Body.Close()
	}()

	if isOMLXBenchExplicitRejectStatus(resp.StatusCode) {
		// Upstream explicitly rejected bench/start without admitting a run.
		upstreamStarted = false
		if resp.StatusCode >= 300 && resp.StatusCode < 400 {
			return OMLXBenchResult{ModelID: normReq.ModelID}, ErrOMLXRedirectBlocked
		}
		if isOMLXWave2UnsupportedStatus(resp.StatusCode) {
			return OMLXBenchResult{
				Supported: false,
				Reason:    OMLXDegradeReasonEndpointUnsupported,
				ModelID:   normReq.ModelID,
			}, nil
		}
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			return OMLXBenchResult{
				Supported: false,
				Reason:    OMLXDegradeReasonAdminAuthRequired,
				ModelID:   normReq.ModelID,
			}, nil
		}
		if resp.StatusCode == http.StatusConflict {
			return OMLXBenchResult{
				Supported: true,
				Reason:    OMLXDegradeReasonBenchAlreadyRunning,
				ModelID:   normReq.ModelID,
				Status:    "rejected",
				ErrorCode: OMLXDegradeReasonBenchAlreadyRunning,
			}, ErrOMLXBenchAlreadyRunning
		}
		return OMLXBenchResult{ModelID: normReq.ModelID}, &omlxHTTPStatusError{op: "bench/start", statusCode: resp.StatusCode}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		interrupted = true
		return OMLXBenchResult{ModelID: normReq.ModelID}, &omlxHTTPStatusError{op: "bench/start", statusCode: resp.StatusCode}
	}

	if opts.OnStreamOpen != nil {
		opts.OnStreamOpen(benchID)
	}
	res := OMLXBenchResult{
		Supported:     true,
		BenchID:       benchID,
		ModelID:       normReq.ModelID,
		Status:        "completed",
		PromptTokens:  normReq.PromptTokens,
		OutputTokens:  normReq.OutputTokens,
		Runs:          normReq.Runs,
		ClampedParams: clamped,
	}

	contentType := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Type")))
	if strings.Contains(contentType, "text/event-stream") {
		streamErr := readOMLXBenchSSEStream(resp.Body, benchID, normReq, func(ev OMLXBenchEvent) error {
			res.Events = append(res.Events, ev)
			if ev.PrefillTokS > 0 {
				res.PrefillTokS = ev.PrefillTokS
			}
			if ev.DecodeTokS > 0 {
				res.DecodeTokS = ev.DecodeTokS
			}
			if ev.TTFTMs > 0 {
				res.TTFTMs = ev.TTFTMs
			}
			if ev.Status != "" {
				res.Status = ev.Status
			}
			if ev.ErrorCode != "" {
				res.ErrorCode = ev.ErrorCode
			}
			if opts.OnEvent != nil {
				return opts.OnEvent(ev)
			}
			return nil
		})
		if cause := b.terminationCauseForBaseURL(expectGen, exited, rawBaseURL); cause != nil {
			interrupted = true
			return res, cause
		}
		if streamErr != nil {
			interrupted = true
			if reservation.wasPreemptedByForeground() {
				res.Status = "cancelled"
				res.ErrorCode = OMLXDegradeReasonBusyActiveChat
				res.ObservedAt = time.Now().UTC().Format(time.RFC3339)
				return res, ErrOMLXBusyActiveChat
			}
			if errors.Is(streamErr, context.Canceled) || errors.Is(streamErr, context.DeadlineExceeded) || reqCtx.Err() != nil {
				res.Status = "cancelled"
				res.ErrorCode = "bench_cancelled"
				if errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
					res.ErrorCode = "bench_timeout"
				}
			} else if errors.Is(streamErr, ErrOMLXBenchStreamOverflow) {
				res.Status = "failed"
				res.ErrorCode = "bench_stream_overflow"
			} else {
				res.Status = "failed"
				res.ErrorCode = "bench_stream_error"
			}
			res.ObservedAt = time.Now().UTC().Format(time.RFC3339)
			return res, streamErr
		}
		if res.Status == "" || res.Status == "running" {
			res.Status = "completed"
		}
		res.ObservedAt = time.Now().UTC().Format(time.RFC3339)
		return res, nil
	}

	// Non-SSE JSON response (single-shot benchmark completion).
	rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, maxOMLXWave2ResponseBytes+1))
	if readErr != nil {
		interrupted = true
		if reservation.wasPreemptedByForeground() {
			res.Status = "cancelled"
			res.ErrorCode = OMLXDegradeReasonBusyActiveChat
			res.ObservedAt = time.Now().UTC().Format(time.RFC3339)
			return res, ErrOMLXBusyActiveChat
		}
		return res, errors.New("failed reading omlx bench response")
	}
	if int64(len(rawBody)) > maxOMLXWave2ResponseBytes {
		interrupted = true
		return res, ErrOMLXBenchStreamOverflow
	}
	ev, parseErr := ParseOMLXBenchEventPayload(rawBody, benchID, normReq, time.Now().UTC())
	if parseErr != nil {
		interrupted = true
		res.Status = "failed"
		res.ErrorCode = "bench_parse_error"
		res.ObservedAt = time.Now().UTC().Format(time.RFC3339)
		return res, parseErr
	}
	if ev.Status == "" || ev.Status == "running" {
		ev.Status = "completed"
	}
	if ev.Phase == "" {
		ev.Phase = "completed"
	}
	if ev.Progress == 0 && ev.Status == "completed" {
		ev.Progress = 1
	}
	res.Events = append(res.Events, ev)
	res.PrefillTokS = ev.PrefillTokS
	res.DecodeTokS = ev.DecodeTokS
	res.TTFTMs = ev.TTFTMs
	res.Status = ev.Status
	res.ErrorCode = ev.ErrorCode
	res.ObservedAt = ev.ObservedAt
	if opts.OnEvent != nil {
		if cbErr := opts.OnEvent(ev); cbErr != nil {
			interrupted = true
			return res, cbErr
		}
	}
	return res, nil
}
