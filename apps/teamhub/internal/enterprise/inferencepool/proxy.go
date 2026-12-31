package inferencepool

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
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
			releaseCtx, cancelRelease := detachedCommitContext(ctx)
			defer cancelRelease()
			_ = p.quotaStore.ReleaseReservation(releaseCtx, reservation)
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
		var guard *upstreamStreamGuard
		reqCtx := ctx
		if stream {
			guard = newUpstreamStreamGuard(ctx, defaultStreamUsageDrainTimeout)
			reqCtx = guard.Context()
		}
		resp, reqErr := p.sendUpstreamChatRequest(reqCtx, lease, forwardBody, stream)
		if reqErr != nil {
			guard.Close()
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
			guard.Close()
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
			usage, ttft, wroteClient, streamErr := p.streamSSEResponseWithAccounting(ctx, guard, resp, w, lease.nodeID, dispatchStart, int64(len(forwardBody)))
			_ = resp.Body.Close()
			guard.Close()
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
			p.commitStreamCompletion(ctx, reservation, &lease, metrics)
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
		guard.Close()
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
		p.commitBufferedCompletion(ctx, reservation, &lease, resp, respBody, w, metrics)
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

func (p *Pool) commitStreamCompletion(ctx context.Context, reservation QuotaReservation, lease **slotLease, metrics CompletionMetrics) {
	commitCtx, cancelCommit := detachedCommitContext(ctx)
	defer cancelCommit()

	_ = p.quotaStore.CommitUsage(commitCtx, reservation, metrics.Usage)
	if lease != nil && *lease != nil {
		p.releaseSlot(*lease)
		*lease = nil
	}
	if p.cfg.UsageCallback != nil {
		p.cfg.UsageCallback(commitCtx, metrics)
	}
}

func (p *Pool) commitBufferedCompletion(ctx context.Context, reservation QuotaReservation, lease **slotLease, resp *http.Response, respBody []byte, w http.ResponseWriter, metrics CompletionMetrics) {
	commitCtx, cancelCommit := detachedCommitContext(ctx)
	defer cancelCommit()

	_ = p.quotaStore.CommitUsage(commitCtx, reservation, metrics.Usage)

	if ct := resp.Header.Get("Content-Type"); ct != "" {
		w.Header().Set("Content-Type", ct)
	} else {
		w.Header().Set("Content-Type", "application/json")
	}
	w.Header().Set("X-Linger-Pool-Node", metrics.NodeID)
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(respBody)

	if lease != nil && *lease != nil {
		p.releaseSlot(*lease)
		*lease = nil
	}
	if p.cfg.UsageCallback != nil {
		p.cfg.UsageCallback(commitCtx, metrics)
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
