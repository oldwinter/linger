package localmodels

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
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
	ActiveForegroundChatCount func() int
	MaxDuration               time.Duration
	HeaderTimeout             time.Duration
	CancelTimeout             time.Duration
	OnStreamOpen              func(benchID string)
	OnEvent                   func(OMLXBenchEvent) error
}

type omlxActiveBench struct {
	id       string
	modelID  string
	servedID string
	baseURL  string
	cancel   context.CancelFunc
	done     chan struct{}
	canceled bool
}

type omlxBenchCoordinator struct {
	mu     sync.Mutex
	active *omlxActiveBench
}

func (b *OMLXBackend) benchCoordinator() *omlxBenchCoordinator {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.bench == nil {
		b.bench = &omlxBenchCoordinator{}
	}
	return b.bench
}

// ValidateAndClampOMLXBenchRequest strictly validates model_id and numeric
// bounds for a local benchmark request, rejecting negative values or illegal
// model identifiers and clamping positive values into safe runtime bounds.
func ValidateAndClampOMLXBenchRequest(req OMLXBenchStartRequest) (OMLXBenchStartRequest, []string, error) {
	if !ValidOMLXServedModelPathSegment(req.ModelID) {
		return OMLXBenchStartRequest{}, nil, ErrInvalidOMLXModelPathSegment
	}
	if req.PromptTokens < 0 || req.OutputTokens < 0 || req.Runs < 0 {
		return OMLXBenchStartRequest{}, nil, ErrInvalidOMLXBenchParams
	}
	var clamped []string
	out := OMLXBenchStartRequest{
		ModelID:      req.ModelID,
		PromptTokens: req.PromptTokens,
		OutputTokens: req.OutputTokens,
		Runs:         req.Runs,
	}
	if out.PromptTokens == 0 {
		out.PromptTokens = DefaultOMLXBenchPromptTokens
	} else if out.PromptTokens < MinOMLXBenchPromptTokens {
		out.PromptTokens = MinOMLXBenchPromptTokens
		clamped = append(clamped, "prompt_tokens")
	} else if out.PromptTokens > MaxOMLXBenchPromptTokens {
		out.PromptTokens = MaxOMLXBenchPromptTokens
		clamped = append(clamped, "prompt_tokens")
	}

	if out.OutputTokens == 0 {
		out.OutputTokens = DefaultOMLXBenchOutputTokens
	} else if out.OutputTokens < MinOMLXBenchOutputTokens {
		out.OutputTokens = MinOMLXBenchOutputTokens
		clamped = append(clamped, "output_tokens")
	} else if out.OutputTokens > MaxOMLXBenchOutputTokens {
		out.OutputTokens = MaxOMLXBenchOutputTokens
		clamped = append(clamped, "output_tokens")
	}

	if out.Runs == 0 {
		out.Runs = DefaultOMLXBenchRuns
	} else if out.Runs < MinOMLXBenchRuns {
		out.Runs = MinOMLXBenchRuns
		clamped = append(clamped, "runs")
	} else if out.Runs > MaxOMLXBenchRuns {
		out.Runs = MaxOMLXBenchRuns
		clamped = append(clamped, "runs")
	}

	return out, clamped, nil
}

func newOMLXBenchID() string {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return fmt.Sprintf("bench-%d", time.Now().UTC().UnixNano())
	}
	return "bench-" + hex.EncodeToString(raw[:])
}

func validateOMLXBenchID(id string) bool {
	if id == "" {
		return true
	}
	if len(id) > 64 || id != strings.TrimSpace(id) {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '-' && c != '_' {
			return false
		}
	}
	return true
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
	if activeChatBusy() {
		coord.mu.Unlock()
		benchCancel()
		close(session.done)
		return OMLXBenchResult{
			Supported: true,
			Reason:    OMLXDegradeReasonBusyActiveChat,
			ModelID:   normReq.ModelID,
			Status:    "rejected",
			ErrorCode: OMLXDegradeReasonBusyActiveChat,
		}, ErrOMLXBusyActiveChat
	}
	coord.active = session
	coord.mu.Unlock()

	upstreamStarted := false
	interrupted := false
	var cancelBaseURL string
	defer func() {
		benchCancel()
		if upstreamStarted && interrupted && cancelBaseURL != "" {
			sendOMLXBenchCancelLoopback(cancelBaseURL, b.apiKey, benchID, served, b.client, cancelTimeout)
		}
		coord.mu.Lock()
		if coord.active == session {
			coord.active = nil
		}
		coord.mu.Unlock()
		close(session.done)
	}()

	reqCtx, expectGen, exited, rawBaseURL, doneGen, genErr := b.beginCurrentManagedRequest(benchCtx)
	if genErr != nil {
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
		return OMLXBenchResult{
			Supported: true,
			Reason:    OMLXDegradeReasonBusyActiveChat,
			ModelID:   normReq.ModelID,
			Status:    "rejected",
			ErrorCode: OMLXDegradeReasonBusyActiveChat,
		}, ErrOMLXBusyActiveChat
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

	// Mark upstream dispatch intent BEFORE Do() so a cancel racing between
	// upstream request admission and response header receipt still notifies
	// POST /admin/api/bench/cancel cleanly.
	upstreamStarted = true
	resp, err := streamClient.Do(httpReq)
	if err != nil {
		if cause := b.terminationCauseForBaseURL(expectGen, exited, rawBaseURL); cause != nil {
			interrupted = true
			return OMLXBenchResult{ModelID: normReq.ModelID}, cause
		}
		if reqCtx.Err() != nil {
			interrupted = true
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
		upstreamStarted = false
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

	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		upstreamStarted = false
		return OMLXBenchResult{ModelID: normReq.ModelID}, ErrOMLXRedirectBlocked
	}
	if isOMLXWave2UnsupportedStatus(resp.StatusCode) {
		upstreamStarted = false
		return OMLXBenchResult{
			Supported: false,
			Reason:    OMLXDegradeReasonEndpointUnsupported,
			ModelID:   normReq.ModelID,
		}, nil
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		upstreamStarted = false
		return OMLXBenchResult{
			Supported: false,
			Reason:    OMLXDegradeReasonAdminAuthRequired,
			ModelID:   normReq.ModelID,
		}, nil
	}
	if resp.StatusCode == http.StatusConflict {
		upstreamStarted = false
		return OMLXBenchResult{
			Supported: true,
			Reason:    OMLXDegradeReasonBenchAlreadyRunning,
			ModelID:   normReq.ModelID,
			Status:    "rejected",
			ErrorCode: OMLXDegradeReasonBenchAlreadyRunning,
		}, ErrOMLXBenchAlreadyRunning
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		upstreamStarted = false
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
		return res, errors.New("failed reading omlx bench response")
	}
	if int64(len(rawBody)) > maxOMLXWave2ResponseBytes {
		interrupted = true
		return res, ErrOMLXBenchStreamOverflow
	}
	ev, parseErr := ParseOMLXBenchEventPayload(rawBody, benchID, normReq, time.Now().UTC())
	if parseErr != nil {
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

// CancelBench cancels the currently active benchmark on this managed oMLX
// backend, waits boundedly for the exclusive lock to release, and notifies
// upstream POST /admin/api/bench/cancel.
func (b *OMLXBackend) CancelBench(ctx context.Context, benchID string) (OMLXBenchCancelResult, error) {
	trimmedID := strings.TrimSpace(benchID)
	if !validateOMLXBenchID(trimmedID) {
		return OMLXBenchCancelResult{}, ErrInvalidOMLXBenchParams
	}
	if b == nil {
		return OMLXBenchCancelResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			Status:    "idle",
		}, nil
	}
	if !b.CanAdminWrite() {
		return OMLXBenchCancelResult{
			Supported: false,
			Reason:    OMLXDegradeReasonReadOnlyExternalEngine,
			Status:    "rejected",
		}, ErrReadOnlyExternalEngine
	}
	if b.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(b.currentBaseURL()) == "" {
		return OMLXBenchCancelResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			Status:    "idle",
		}, nil
	}

	coord := b.benchCoordinator()
	coord.mu.Lock()
	active := coord.active
	if active == nil || (trimmedID != "" && active.id != trimmedID) {
		coord.mu.Unlock()
		return OMLXBenchCancelResult{
			Supported:  true,
			Cancelled:  false,
			BenchID:    trimmedID,
			Status:     "idle",
			ObservedAt: time.Now().UTC().Format(time.RFC3339),
		}, nil
	}
	active.canceled = true
	activeID := active.id
	activeBaseURL := active.baseURL
	activeServed := active.servedID
	cancelFn := active.cancel
	doneCh := active.done
	coord.mu.Unlock()

	cancelFn()

	// Wait boundedly for StartBench's deferred cleanup (including upstream cancel
	// and lock release) so lock release is guaranteed before CancelBench returns.
	if ctx == nil {
		ctx = context.Background()
	}
	waitTimeout := defaultOMLXBenchCancelWait + 500*time.Millisecond
	waitCtx, waitCancel := context.WithTimeout(ctx, waitTimeout)
	defer waitCancel()
	select {
	case <-doneCh:
	case <-waitCtx.Done():
		if activeBaseURL != "" {
			sendOMLXBenchCancelLoopback(activeBaseURL, b.apiKey, activeID, activeServed, b.client, defaultOMLXBenchCancelWait)
		}
	}
	return OMLXBenchCancelResult{
		Supported:  true,
		Cancelled:  true,
		BenchID:    activeID,
		Status:     "cancelled",
		ObservedAt: time.Now().UTC().Format(time.RFC3339),
	}, nil
}

// HasActiveBench reports whether a benchmark currently holds the exclusive
// lock on this backend.
func (b *OMLXBackend) HasActiveBench() bool {
	if b == nil {
		return false
	}
	coord := b.benchCoordinator()
	coord.mu.Lock()
	defer coord.mu.Unlock()
	return coord.active != nil
}
