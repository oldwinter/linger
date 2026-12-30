package inferencepool

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/inferencepool/quotamath"
)

const (
	defaultHealthProbeInterval = 15 * time.Second
	defaultHealthProbeTimeout  = 5 * time.Second
	defaultCircuitThreshold    = 3
	defaultCircuitOpenCooldown = 30 * time.Second
	defaultQueueTimeout        = 30 * time.Second
	defaultMaxQueueSize        = 256
	defaultMaxFailoverAttempts = 3
	defaultLatencyWeight       = 0.25
	defaultProxyRequestTimeout = 5 * time.Minute
	defaultSSEWriteTimeout     = 15 * time.Second
	maxChatRequestBytes        = 16 << 20
	maxChatResponseBytes       = 32 << 20
	maxSSELineBytes            = 4 << 20
	sseReaderBufferSize        = 32 * 1024
)

var (
	// ErrSSELineTooLarge indicates an upstream SSE node emitted a single line
	// exceeding maxSSELineBytes without a newline delimiter.
	ErrSSELineTooLarge = errors.New("inferencepool: upstream SSE line exceeds size limit")

	sseReaderPool = sync.Pool{
		New: func() any {
			return bufio.NewReaderSize(nil, sseReaderBufferSize)
		},
	}
)

type clientWriteError struct {
	err error
}

func (e *clientWriteError) Error() string {
	if e == nil || e.err == nil {
		return "downstream SSE write failed"
	}
	return e.err.Error()
}

func (e *clientWriteError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.err
}

func isClientWriteError(err error) bool {
	var cwErr *clientWriteError
	return errors.As(err, &cwErr)
}

// CallerContext identifies the member making an inference request.
type CallerContext struct {
	AccountID        string
	Role             string
	PriorityOverride PriorityTier
}

// CompletionMetrics records per-request routing, latency, and token accounting
// delivered to UsageCallback after a proxied completion finishes.
type CompletionMetrics struct {
	AccountID        string
	Role             string
	NodeID           string
	NodeKind         NodeKind
	Model            string
	Stream           bool
	StatusCode       int
	QueueWait        time.Duration
	TTFT             time.Duration
	TotalDuration    time.Duration
	FailoverAttempts int
	Usage            TokenUsage
}

// Config configures an enterprise LAN shared inference Pool.
type Config struct {
	HealthProbeInterval     time.Duration
	HealthProbeTimeout      time.Duration
	CircuitFailureThreshold int
	CircuitOpenCooldown     time.Duration
	QueueTimeout            time.Duration
	MaxQueueSize            int
	MaxFailoverAttempts     int
	LatencyWeight           float64
	RequestTimeout          time.Duration
	SSEWriteTimeout         time.Duration

	QuotaPolicies   QuotaPolicies
	QuotaStore      QuotaStore
	CallerExtractor func(r *http.Request) (CallerContext, error)
	UsageCallback   func(ctx context.Context, metrics CompletionMetrics)

	Clock     func() time.Time
	Resolver  IPResolver
	TLSConfig *tls.Config
}

// Pool coordinates inference node registration, health probing, circuit
// breaking, weighted routing, priority-fair concurrency scheduling, atomic
// quota enforcement, and OpenAI-compatible transparent proxying.
type Pool struct {
	cfg         Config
	now         func() time.Time
	probeClient *http.Client
	proxyClient *http.Client
	quotaStore  QuotaStore

	mu           sync.Mutex
	nodes        map[string]*nodeState
	memberActive map[string]int
	waiters      []*queueWaiter
	nextSeq      uint64
	policies     QuotaPolicies

	probeLifecycleMu sync.Mutex
	probeCancel      context.CancelFunc
	probeWG          sync.WaitGroup
}

// NewPool creates a new enterprise shared inference Pool with IMDS-hardened
// probe and proxy HTTP clients.
func NewPool(cfg Config) *Pool {
	if cfg.HealthProbeInterval <= 0 {
		cfg.HealthProbeInterval = defaultHealthProbeInterval
	}
	if cfg.HealthProbeTimeout <= 0 {
		cfg.HealthProbeTimeout = defaultHealthProbeTimeout
	}
	if cfg.CircuitFailureThreshold <= 0 {
		cfg.CircuitFailureThreshold = defaultCircuitThreshold
	}
	if cfg.CircuitOpenCooldown <= 0 {
		cfg.CircuitOpenCooldown = defaultCircuitOpenCooldown
	}
	if cfg.QueueTimeout <= 0 {
		cfg.QueueTimeout = defaultQueueTimeout
	}
	if cfg.MaxQueueSize <= 0 {
		cfg.MaxQueueSize = defaultMaxQueueSize
	}
	if cfg.MaxFailoverAttempts <= 0 {
		cfg.MaxFailoverAttempts = defaultMaxFailoverAttempts
	}
	if cfg.LatencyWeight <= 0 {
		cfg.LatencyWeight = defaultLatencyWeight
	}
	if cfg.RequestTimeout <= 0 {
		cfg.RequestTimeout = defaultProxyRequestTimeout
	}
	if cfg.SSEWriteTimeout <= 0 {
		cfg.SSEWriteTimeout = defaultSSEWriteTimeout
	}
	nowFn := cfg.Clock
	if nowFn == nil {
		nowFn = time.Now
	}
	quotaStore := cfg.QuotaStore
	if quotaStore == nil {
		quotaStore = NewMemoryQuotaStore(nowFn)
	}

	return &Pool{
		cfg:          cfg,
		now:          nowFn,
		probeClient:  newSafeNodeHTTPClient(cfg.HealthProbeTimeout, cfg.Resolver, cfg.TLSConfig),
		proxyClient:  newSafeNodeHTTPClient(cfg.RequestTimeout, cfg.Resolver, cfg.TLSConfig),
		quotaStore:   quotaStore,
		nodes:        make(map[string]*nodeState),
		memberActive: make(map[string]int),
		policies:     cfg.QuotaPolicies,
	}
}

// SetQuotaPolicies atomically replaces the pool's quota policy hierarchy.
func (p *Pool) SetQuotaPolicies(policies QuotaPolicies) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.policies = policies
}

// EffectiveQuota computes the effective quota for accountID and role using
// account > role > org_default precedence.
func (p *Pool) EffectiveQuota(accountID, role string) EffectiveQuota {
	p.mu.Lock()
	policies := p.policies
	p.mu.Unlock()
	return ResolveEffectiveQuota(policies, accountID, role)
}

// QuotaStore returns the underlying QuotaStore used by the pool.
func (p *Pool) QuotaStore() QuotaStore {
	return p.quotaStore
}

// Handler returns an http.Handler serving GET /v1/models and POST
// /v1/chat/completions for OpenAI-compatible clients.
func (p *Pool) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/models", p.HandleModels)
	mux.HandleFunc("/v1/chat/completions", p.HandleChatCompletions)
	return mux
}

// HandleModels serves GET /v1/models by aggregating models across all enabled
// healthy nodes in standard OpenAI list format.
func (p *Pool) HandleModels(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		WriteJSONError(w, &PoolError{
			Code:       ErrCodeInvalidRequest,
			Message:    "method not allowed",
			HTTPStatus: http.StatusMethodNotAllowed,
			Err:        ErrInvalidRequest,
		})
		return
	}
	models := p.ListAggregatedModels()
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"object": "list",
		"data":   models,
	})
}

// HandleChatCompletions serves POST /v1/chat/completions using the configured
// CallerExtractor (or default request headers) and ProxyChatCompletions.
func (p *Pool) HandleChatCompletions(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		WriteJSONError(w, &PoolError{
			Code:       ErrCodeInvalidRequest,
			Message:    "method not allowed",
			HTTPStatus: http.StatusMethodNotAllowed,
			Err:        ErrInvalidRequest,
		})
		return
	}
	caller, err := p.extractCaller(r)
	if err != nil {
		WriteJSONError(w, err)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxChatRequestBytes+1))
	if err != nil {
		WriteJSONError(w, &PoolError{
			Code:       ErrCodeInvalidRequest,
			Message:    "failed to read request body",
			HTTPStatus: http.StatusBadRequest,
			Err:        ErrInvalidRequest,
		})
		return
	}
	if len(body) > maxChatRequestBytes {
		WriteJSONError(w, &PoolError{
			Code:       ErrCodeInvalidRequest,
			Message:    fmt.Sprintf("request body exceeds %d bytes", maxChatRequestBytes),
			HTTPStatus: http.StatusRequestEntityTooLarge,
			Err:        ErrInvalidRequest,
		})
		return
	}

	metrics, err := p.ProxyChatCompletions(r.Context(), caller, body, w)
	if err != nil {
		if metrics.StatusCode != 0 {
			// Response headers/body have already been committed to w (mid-stream failure).
			return
		}
		var poolErr *PoolError
		if errors.As(err, &poolErr) {
			WriteJSONError(w, poolErr)
			return
		}
		if isContextError(err) {
			WriteJSONError(w, &PoolError{
				Code:       ErrCodePoolBusy,
				Message:    err.Error(),
				HTTPStatus: http.StatusGatewayTimeout,
				Err:        err,
			})
			return
		}
		WriteJSONError(w, &PoolError{
			Code:       ErrCodeUpstreamFailed,
			Message:    err.Error(),
			HTTPStatus: http.StatusBadGateway,
			Err:        err,
		})
	}
}

// ProxyChatCompletions enforces quotas and priority-fair concurrency limits,
// routes to the optimal node for the requested model, automatically fails over
// to backup nodes on pre-first-byte errors, transparently streams SSE (with
// stream_options.include_usage injected), and records exact token usage.
func (p *Pool) ProxyChatCompletions(ctx context.Context, caller CallerContext, rawBody []byte, w http.ResponseWriter) (CompletionMetrics, error) {
	model, stream, forwardBody, err := prepareChatRequest(rawBody)
	if err != nil {
		return CompletionMetrics{}, err
	}
	accountID := strings.TrimSpace(caller.AccountID)
	if accountID == "" {
		accountID = "anonymous"
	}

	effective := p.EffectiveQuota(accountID, caller.Role)
	priority := effective.PriorityTier
	if caller.PriorityOverride != 0 {
		priority = NormalizePriority(caller.PriorityOverride)
	}

	requestStart := p.now()
	reservation, err := p.quotaStore.CheckAndReserve(ctx, accountID, effective, 0)
	if err != nil {
		return CompletionMetrics{}, err
	}
	committed := false
	defer func() {
		if !committed {
			_ = p.quotaStore.ReleaseReservation(context.Background(), reservation)
		}
	}()

	excluded := make(map[string]bool)
	lease, err := p.acquireSlot(ctx, accountID, model, effective.MaxConcurrency, priority, excluded)
	if err != nil {
		return CompletionMetrics{}, err
	}
	defer func() {
		if lease != nil {
			p.releaseSlot(lease)
		}
	}()

	queueWait := p.now().Sub(requestStart)
	maxAttempts := max(p.cfg.MaxFailoverAttempts, 1)
	var lastErr error

	for attempt := 0; attempt < maxAttempts; attempt++ {
		dispatchStart := p.now()
		resp, reqErr := p.sendUpstreamChatRequest(ctx, lease, forwardBody, stream)
		if reqErr != nil {
			if ctx.Err() != nil {
				return CompletionMetrics{}, ctx.Err()
			}
			lastErr = reqErr
			p.recordNodeFailure(lease.nodeID, lease.halfOpen, reqErr)
			excluded[lease.nodeID] = true
			if attempt+1 >= maxAttempts {
				break
			}
			nextLease, fErr := p.failoverLease(ctx, lease, model, effective.MaxConcurrency, priority, excluded)
			if fErr != nil {
				lease = nil
				break
			}
			lease = nextLease
			continue
		}

		if resp.StatusCode >= http.StatusInternalServerError {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			lastErr = fmt.Errorf("upstream node %q returned HTTP %d", lease.nodeID, resp.StatusCode)
			p.recordNodeFailure(lease.nodeID, lease.halfOpen, lastErr)
			excluded[lease.nodeID] = true
			if attempt+1 >= maxAttempts {
				break
			}
			nextLease, fErr := p.failoverLease(ctx, lease, model, effective.MaxConcurrency, priority, excluded)
			if fErr != nil {
				lease = nil
				break
			}
			lease = nextLease
			continue
		}

		if stream && resp.StatusCode >= 200 && resp.StatusCode < 300 {
			usage, ttft, wroteClient, streamErr := p.streamSSEResponse(resp, w, lease.nodeID, dispatchStart)
			_ = resp.Body.Close()
			if !wroteClient && streamErr != nil {
				if ctx.Err() != nil {
					return CompletionMetrics{}, ctx.Err()
				}
				lastErr = streamErr
				p.recordNodeFailure(lease.nodeID, lease.halfOpen, streamErr)
				excluded[lease.nodeID] = true
				if attempt+1 >= maxAttempts {
					break
				}
				nextLease, fErr := p.failoverLease(ctx, lease, model, effective.MaxConcurrency, priority, excluded)
				if fErr != nil {
					lease = nil
					break
				}
				lease = nextLease
				continue
			}

			committed = true
			switch {
			case streamErr == nil:
				p.recordNodeSuccess(lease.nodeID, lease.halfOpen, ttft)
			case ctx.Err() != nil || isClientWriteError(streamErr):
				// Downstream client canceled or stalled past SSE write deadline:
				// do not penalize or falsely promote upstream node health.
			default:
				// Upstream stream errored mid-stream (e.g., reset or oversized SSE line):
				// record node failure rather than falsely recording success.
				p.recordNodeFailure(lease.nodeID, lease.halfOpen, streamErr)
			}
			_ = p.quotaStore.CommitUsage(ctx, reservation, usage)

			metrics := CompletionMetrics{
				AccountID:        accountID,
				Role:             caller.Role,
				NodeID:           lease.nodeID,
				NodeKind:         lease.nodeKind,
				Model:            model,
				Stream:           true,
				StatusCode:       resp.StatusCode,
				QueueWait:        queueWait,
				TTFT:             ttft,
				TotalDuration:    p.now().Sub(requestStart),
				FailoverAttempts: attempt,
				Usage:            usage,
			}
			p.releaseSlot(lease)
			lease = nil
			if p.cfg.UsageCallback != nil {
				p.cfg.UsageCallback(ctx, metrics)
			}
			if streamErr != nil {
				if ctx.Err() != nil {
					return metrics, ctx.Err()
				}
				return metrics, streamErr
			}
			return metrics, nil
		}

		// Non-streaming or 4xx response: buffer fully before committing to the
		// downstream writer so transport resets before delivery can still fail over.
		respBody, readErr := io.ReadAll(io.LimitReader(resp.Body, maxChatResponseBytes+1))
		_ = resp.Body.Close()
		if readErr != nil {
			if ctx.Err() != nil {
				return CompletionMetrics{}, ctx.Err()
			}
			lastErr = readErr
			p.recordNodeFailure(lease.nodeID, lease.halfOpen, readErr)
			excluded[lease.nodeID] = true
			if attempt+1 >= maxAttempts {
				break
			}
			nextLease, fErr := p.failoverLease(ctx, lease, model, effective.MaxConcurrency, priority, excluded)
			if fErr != nil {
				lease = nil
				break
			}
			lease = nextLease
			continue
		}
		if len(respBody) > maxChatResponseBytes {
			return CompletionMetrics{}, &PoolError{
				Code:       ErrCodeUpstreamFailed,
				Message:    fmt.Sprintf("upstream response exceeds %d bytes", maxChatResponseBytes),
				HTTPStatus: http.StatusBadGateway,
				Err:        ErrUpstreamFailed,
			}
		}

		ttft := p.now().Sub(dispatchStart)
		usage := extractUsageFromJSON(respBody)
		committed = true
		p.recordNodeSuccess(lease.nodeID, lease.halfOpen, ttft)
		_ = p.quotaStore.CommitUsage(ctx, reservation, usage)

		if ct := resp.Header.Get("Content-Type"); ct != "" {
			w.Header().Set("Content-Type", ct)
		} else {
			w.Header().Set("Content-Type", "application/json")
		}
		w.Header().Set("X-Linger-Pool-Node", lease.nodeID)
		w.WriteHeader(resp.StatusCode)
		_, _ = w.Write(respBody)

		metrics := CompletionMetrics{
			AccountID:        accountID,
			Role:             caller.Role,
			NodeID:           lease.nodeID,
			NodeKind:         lease.nodeKind,
			Model:            model,
			Stream:           false,
			StatusCode:       resp.StatusCode,
			QueueWait:        queueWait,
			TTFT:             ttft,
			TotalDuration:    p.now().Sub(requestStart),
			FailoverAttempts: attempt,
			Usage:            usage,
		}
		p.releaseSlot(lease)
		lease = nil
		if p.cfg.UsageCallback != nil {
			p.cfg.UsageCallback(ctx, metrics)
		}
		return metrics, nil
	}

	if lastErr == nil {
		lastErr = ErrUpstreamFailed
	}
	return CompletionMetrics{}, &PoolError{
		Code:       ErrCodeUpstreamFailed,
		Message:    lastErr.Error(),
		HTTPStatus: http.StatusBadGateway,
		Err:        fmt.Errorf("%w: %w", ErrUpstreamFailed, lastErr),
	}
}

func (p *Pool) sendUpstreamChatRequest(ctx context.Context, lease *slotLease, body []byte, stream bool) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, lease.baseURL+"/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if stream {
		req.Header.Set("Accept", "text/event-stream")
	} else {
		req.Header.Set("Accept", "application/json")
	}
	if lease.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+lease.apiKey)
	}
	for k, v := range lease.headers {
		req.Header.Set(k, v)
	}
	return p.proxyClient.Do(req)
}

func readBoundedSSELine(reader *bufio.Reader, maxBytes int) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = maxSSELineBytes
	}
	frag, err := reader.ReadSlice('\n')
	if !errors.Is(err, bufio.ErrBufferFull) {
		if len(frag) > maxBytes {
			return nil, fmt.Errorf("%w (%d bytes)", ErrSSELineTooLarge, maxBytes)
		}
		return frag, err
	}
	if len(frag) > maxBytes {
		return nil, fmt.Errorf("%w (%d bytes)", ErrSSELineTooLarge, maxBytes)
	}
	buf := make([]byte, 0, min(len(frag)*2, maxBytes))
	buf = append(buf, frag...)
	for {
		frag, err = reader.ReadSlice('\n')
		if len(buf)+len(frag) > maxBytes {
			return nil, fmt.Errorf("%w (%d bytes)", ErrSSELineTooLarge, maxBytes)
		}
		buf = append(buf, frag...)
		if !errors.Is(err, bufio.ErrBufferFull) {
			return buf, err
		}
	}
}

func (p *Pool) streamSSEResponse(resp *http.Response, w http.ResponseWriter, nodeID string, dispatchStart time.Time) (TokenUsage, time.Duration, bool, error) {
	reader := sseReaderPool.Get().(*bufio.Reader)
	reader.Reset(resp.Body)
	defer func() {
		reader.Reset(nil)
		sseReaderPool.Put(reader)
	}()

	// Read the first SSE line/chunk before committing response headers so an
	// upstream crash or oversized line before the first byte can still trigger clean failover.
	firstChunk, firstErr := readBoundedSSELine(reader, maxSSELineBytes)
	if len(firstChunk) == 0 && firstErr != nil {
		return TokenUsage{}, 0, false, firstErr
	}

	ttft := p.now().Sub(dispatchStart)
	ct := resp.Header.Get("Content-Type")
	if ct == "" {
		ct = "text/event-stream"
	}

	rc := http.NewResponseController(w)
	writeTimeout := p.cfg.SSEWriteTimeout
	if writeTimeout <= 0 {
		writeTimeout = defaultSSEWriteTimeout
	}
	deadlineSupported := true
	setWriteDeadline := func() error {
		if !deadlineSupported {
			return nil
		}
		if err := rc.SetWriteDeadline(time.Now().Add(writeTimeout)); err != nil {
			if errors.Is(err, http.ErrNotSupported) {
				deadlineSupported = false
				return nil
			}
			return &clientWriteError{err: err}
		}
		return nil
	}

	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("X-Linger-Pool-Node", nodeID)
	if err := setWriteDeadline(); err != nil {
		return TokenUsage{}, ttft, false, err
	}
	w.WriteHeader(resp.StatusCode)
	defer func() {
		if deadlineSupported {
			_ = rc.SetWriteDeadline(time.Time{})
		}
	}()

	flusher, canFlush := w.(http.Flusher)
	var usage TokenUsage

	processChunk := func(chunk []byte) error {
		if len(chunk) == 0 {
			return nil
		}
		if parsed, ok := parseSSEUsageLine(chunk); ok {
			usage = parsed
		}
		if err := setWriteDeadline(); err != nil {
			return err
		}
		if _, err := w.Write(chunk); err != nil {
			return &clientWriteError{err: err}
		}
		if canFlush {
			flusher.Flush()
		}
		return nil
	}

	if err := processChunk(firstChunk); err != nil {
		return usage, ttft, true, err
	}
	if errors.Is(firstErr, io.EOF) {
		return usage, ttft, true, nil
	}
	if firstErr != nil {
		return usage, ttft, true, firstErr
	}

	for {
		chunk, err := readBoundedSSELine(reader, maxSSELineBytes)
		if len(chunk) > 0 {
			if writeErr := processChunk(chunk); writeErr != nil {
				return usage, ttft, true, writeErr
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				return usage, ttft, true, nil
			}
			return usage, ttft, true, err
		}
	}
}

func (p *Pool) extractCaller(r *http.Request) (CallerContext, error) {
	if p.cfg.CallerExtractor != nil {
		return p.cfg.CallerExtractor(r)
	}
	var prio PriorityTier
	if rawPrio := strings.TrimSpace(r.Header.Get("X-Linger-Priority")); rawPrio != "" {
		if v, err := strconv.Atoi(rawPrio); err == nil {
			prio = PriorityTier(v)
		}
	}
	return CallerContext{
		AccountID:        strings.TrimSpace(r.Header.Get("X-Linger-Account-ID")),
		Role:             strings.TrimSpace(r.Header.Get("X-Linger-Role")),
		PriorityOverride: prio,
	}, nil
}

func prepareChatRequest(rawBody []byte) (model string, stream bool, forwardBody []byte, err error) {
	var payload map[string]json.RawMessage
	if unmarshalErr := json.Unmarshal(rawBody, &payload); unmarshalErr != nil {
		return "", false, nil, &PoolError{
			Code:       ErrCodeInvalidRequest,
			Message:    fmt.Sprintf("invalid JSON body: %v", unmarshalErr),
			HTTPStatus: http.StatusBadRequest,
			Err:        ErrInvalidRequest,
		}
	}
	if payload == nil {
		return "", false, nil, &PoolError{
			Code:       ErrCodeInvalidRequest,
			Message:    "model field is required",
			HTTPStatus: http.StatusBadRequest,
			Err:        ErrInvalidRequest,
		}
	}
	var rawModel string
	if modelJSON, ok := payload["model"]; !ok || json.Unmarshal(modelJSON, &rawModel) != nil || strings.TrimSpace(rawModel) == "" {
		return "", false, nil, &PoolError{
			Code:       ErrCodeInvalidRequest,
			Message:    "model field is required",
			HTTPStatus: http.StatusBadRequest,
			Err:        ErrInvalidRequest,
		}
	}
	model = strings.TrimSpace(rawModel)
	if rawStreamJSON, exists := payload["stream"]; exists {
		var b bool
		if json.Unmarshal(rawStreamJSON, &b) == nil {
			stream = b
		}
	}
	if !stream {
		return model, false, rawBody, nil
	}

	// Ensure stream_options.include_usage is enabled so upstream servers emit
	// exact token usage in the final SSE chunk while preserving caller options
	// and forwarding heavy nested fields (messages, tools, attachments) as raw JSON.
	var streamOpts map[string]json.RawMessage
	if optsJSON, exists := payload["stream_options"]; exists {
		if json.Unmarshal(optsJSON, &streamOpts) == nil && streamOpts != nil {
			if incJSON, ok := streamOpts["include_usage"]; ok {
				var inc bool
				if json.Unmarshal(incJSON, &inc) == nil && inc {
					return model, true, rawBody, nil
				}
			}
		}
	}
	if streamOpts == nil {
		streamOpts = make(map[string]json.RawMessage, 1)
	}
	streamOpts["include_usage"] = json.RawMessage("true")
	encodedOpts, marshalErr := json.Marshal(streamOpts)
	if marshalErr != nil {
		return "", false, nil, &PoolError{
			Code:       ErrCodeInvalidRequest,
			Message:    fmt.Sprintf("re-encode streaming request: %v", marshalErr),
			HTTPStatus: http.StatusBadRequest,
			Err:        ErrInvalidRequest,
		}
	}
	payload["stream_options"] = json.RawMessage(encodedOpts)

	encoded, marshalErr := marshalRawJSONObject(payload)
	if marshalErr != nil {
		return "", false, nil, &PoolError{
			Code:       ErrCodeInvalidRequest,
			Message:    fmt.Sprintf("re-encode streaming request: %v", marshalErr),
			HTTPStatus: http.StatusBadRequest,
			Err:        ErrInvalidRequest,
		}
	}
	return model, true, encoded, nil
}

// marshalRawJSONObject encodes a map of already-validated json.RawMessage values
// into a single pre-sized buffer without re-parsing or compacting large nested
// values such as messages, tools, or base64 attachments.
func marshalRawJSONObject(payload map[string]json.RawMessage) ([]byte, error) {
	keys := make([]string, 0, len(payload))
	total := 2 // '{' and '}'
	for k, v := range payload {
		keys = append(keys, k)
		total += len(k) + len(v) + 4 // '"', '"', ':', ','
	}
	slices.Sort(keys)

	buf := make([]byte, 0, total)
	buf = append(buf, '{')
	for i, k := range keys {
		if i > 0 {
			buf = append(buf, ',')
		}
		var err error
		buf, err = appendJSONKey(buf, k)
		if err != nil {
			return nil, err
		}
		buf = append(buf, ':')
		buf = append(buf, payload[k]...)
	}
	buf = append(buf, '}')
	return buf, nil
}

func appendJSONKey(buf []byte, s string) ([]byte, error) {
	simple := true
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x20 || c >= 0x7f || c == '"' || c == '\\' || c == '<' || c == '>' || c == '&' {
			simple = false
			break
		}
	}
	if simple {
		buf = append(buf, '"')
		buf = append(buf, s...)
		buf = append(buf, '"')
		return buf, nil
	}
	encoded, err := json.Marshal(s)
	if err != nil {
		return nil, err
	}
	return append(buf, encoded...), nil
}

type usagePayloadJSON struct {
	Usage *TokenUsage `json:"usage"`
}

func isContextError(err error) bool {
	if errors.Is(err, context.Canceled) {
		return true
	}
	return errors.Is(err, context.DeadlineExceeded)
}

func extractUsageFromJSON(body []byte) TokenUsage {
	var parsed usagePayloadJSON
	if err := json.Unmarshal(body, &parsed); err != nil || parsed.Usage == nil {
		return TokenUsage{}
	}
	u := *parsed.Usage
	if u.TotalTokens == 0 {
		u.TotalTokens = quotamath.EffectiveTokenTotal(u.PromptTokens, u.CompletionTokens, 0)
	}
	return u
}

func parseSSEUsageLine(line []byte) (TokenUsage, bool) {
	trimmed := bytes.TrimSpace(line)
	if !bytes.HasPrefix(trimmed, []byte("data:")) {
		return TokenUsage{}, false
	}
	data := bytes.TrimSpace(bytes.TrimPrefix(trimmed, []byte("data:")))
	if len(data) == 0 || bytes.Equal(data, []byte("[DONE]")) {
		return TokenUsage{}, false
	}
	if !bytes.Contains(data, []byte(`"usage"`)) {
		return TokenUsage{}, false
	}
	var parsed usagePayloadJSON
	if err := json.Unmarshal(data, &parsed); err != nil || parsed.Usage == nil {
		return TokenUsage{}, false
	}
	u := *parsed.Usage
	if u.TotalTokens == 0 {
		u.TotalTokens = quotamath.EffectiveTokenTotal(u.PromptTokens, u.CompletionTokens, 0)
	}
	if u.EffectiveTotal() <= 0 && u.PromptTokens == 0 && u.CompletionTokens == 0 {
		return TokenUsage{}, false
	}
	return u, true
}
