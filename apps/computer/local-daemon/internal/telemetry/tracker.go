package telemetry

import (
	"math"
	"slices"
	"strings"
	"sync"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	ttftRingCapacity              = 64
	recentRequestsCapacity        = 24
	minThroughputWindowMs         = 5.0
	defaultTrackerActivityIdleTTL = 24 * time.Hour
)

// ModelResponseRecord carries structured timing, token, and optional engine
// metadata for one finalized model inference request.
type ModelResponseRecord struct {
	ID                  string
	Client              string
	ModelID             string
	ModelName           string
	Engine              string
	StartedAt           time.Time
	FirstItemAt         time.Time
	CompletedAt         time.Time
	PromptTokens        int64
	CachedTokens        int64
	OutputTokens        int64
	ContextPromptTokens int64
	ContextOutputTokens int64
	GatewayMs           float64
	ContextWindow       uint64
}

type trackedRequest struct {
	id                 string
	client             string
	modelID            string
	modelName          string
	stage              string
	slotID             *uint64
	promptTokens       uint64
	promptProcessed    uint64
	cachedPromptTokens uint64
	decodedTokens      uint64
	ttftMs             *float64
	gatewayMs          float64
	prefillMs          float64
	decodeMs           float64
	liveDecodeTokS     *float64
	contextUsedPct     *float64
	startedAt          time.Time
	firstTokenAt       time.Time
	completedAt        *time.Time
}

// Tracker records privacy-safe numeric lifecycle metadata for local inference
// requests flowing through the Daemon: in-flight stages, rolling TTFT p50/p95,
// session token odometer, and per-model last-activity timestamps. Prompt and
// completion text never enter this type.
type Tracker struct {
	mu                 sync.Mutex
	now                func() time.Time
	inFlight           map[string]*trackedRequest
	completed          []*trackedRequest
	ttftRing           []float64
	ttftNext           int
	ttftLiveMs         *float64
	totalTokensSession uint64
	trackedModelTokens map[string]uint64
	lastModelActivity  map[string]time.Time
	onRequestCompleted func(CompletedRequestMetric)
	idleUnloadTTL      func() time.Duration
}

// SetIdleUnloadTTLProvider injects the live Library idle-unload TTL getter so
// keep-alive countdowns match real auto-unload behavior instead of a fixed constant.
func (t *Tracker) SetIdleUnloadTTLProvider(fn func() time.Duration) {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.idleUnloadTTL = fn
	t.mu.Unlock()
}

// IdleUnloadTTL returns the live idle-unload TTL reported by the provider, or 0.
func (t *Tracker) IdleUnloadTTL() time.Duration {
	if t == nil {
		return 0
	}
	t.mu.Lock()
	fn := t.idleUnloadTTL
	t.mu.Unlock()
	if fn == nil {
		return 0
	}
	d := fn()
	if d < 0 {
		return 0
	}
	return d
}

// KeepAliveRemainingSec computes remaining idle seconds before auto-unload for
// modelID, or nil when idle unload is disabled (TTL == 0) or no activity exists.
func (t *Tracker) KeepAliveRemainingSec(modelID string) *uint64 {
	if t == nil {
		return nil
	}
	ttl := t.IdleUnloadTTL()
	if ttl <= 0 {
		return nil
	}
	ttlSec := uint64(ttl / time.Second)
	if ttlSec == 0 {
		return nil
	}
	now := t.now()
	t.mu.Lock()
	lastAct, ok := t.lastModelActivity[strings.TrimSpace(modelID)]
	t.mu.Unlock()
	if !ok {
		return nil
	}
	elapsed := uint64(max(now.Sub(lastAct).Seconds(), 0))
	rem := uint64(0)
	if elapsed < ttlSec {
		rem = ttlSec - elapsed
	}
	return &rem
}

// SetOnRequestCompleted registers an optional callback invoked off-lock when a
// model response is finalized (used to persist per-model local perf rollups).
func (t *Tracker) SetOnRequestCompleted(fn func(CompletedRequestMetric)) {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.onRequestCompleted = fn
	t.mu.Unlock()
}

// NewTracker constructs an empty Tracker.
func NewTracker(now func() time.Time) *Tracker {
	if now == nil {
		now = time.Now
	}
	return &Tracker{
		now:                now,
		inFlight:           make(map[string]*trackedRequest),
		ttftRing:           make([]float64, 0, ttftRingCapacity),
		trackedModelTokens: make(map[string]uint64),
		lastModelActivity:  make(map[string]time.Time),
	}
}

// BeginRequest registers a newly admitted inference call as prefilling.
func (t *Tracker) BeginRequest(id, client, modelID, modelName string, gatewayMs float64) {
	if t == nil || strings.TrimSpace(id) == "" {
		return
	}
	now := t.now()
	if client == "" {
		client = "Local Agent"
	}
	if modelID == "" {
		modelID = "local-model"
	}
	if modelName == "" {
		modelName = modelID
	}
	if gatewayMs < 0 {
		gatewayMs = 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.inFlight[id] = &trackedRequest{
		id:        clipTelemetryString(id, 128),
		client:    clipTelemetryString(client, 120),
		modelID:   clipTelemetryString(modelID, 160),
		modelName: clipTelemetryString(modelName, 200),
		stage:     "prefilling",
		gatewayMs: round1(gatewayMs),
		startedAt: now,
	}
	t.lastModelActivity[modelID] = now
}

// MarkFirstToken transitions an in-flight call into decoding and records live TTFT.
func (t *Tracker) MarkFirstToken(id string, at time.Time) {
	if t == nil || strings.TrimSpace(id) == "" {
		return
	}
	if at.IsZero() {
		at = t.now()
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	req := t.inFlight[id]
	if req == nil || !req.firstTokenAt.IsZero() {
		return
	}
	req.firstTokenAt = at
	req.stage = "decoding"
	ttft := float64(max(at.Sub(req.startedAt).Milliseconds(), 0))
	prefill := max(ttft-req.gatewayMs, 0)
	req.ttftMs = &ttft
	req.prefillMs = round1(prefill)
	t.recordTTFTLocked(ttft)
}

// RecordModelResponse records a completed model request (such as Pi or
// model_invoke completion) with exact timings and token counts.
func (t *Tracker) RecordModelResponse(
	id, client, modelID, modelName string,
	startedAt, firstItemAt, completedAt time.Time,
	promptTokens, cachedTokens, outputTokens int64,
	gatewayMs float64,
	contextWindow uint64,
) {
	t.RecordModelResponseWithContextUsage(
		id, client, modelID, modelName,
		startedAt, firstItemAt, completedAt,
		promptTokens, cachedTokens, outputTokens,
		promptTokens, outputTokens,
		gatewayMs, contextWindow,
	)
}

// RecordModelResponseWithContextUsage records a completed model request where
// cumulative billing/throughput totals (promptTokens, outputTokens) differ from
// the final single-step context occupancy footprint (contextPromptTokens,
// contextOutputTokens).
func (t *Tracker) RecordModelResponseWithContextUsage(
	id, client, modelID, modelName string,
	startedAt, firstItemAt, completedAt time.Time,
	promptTokens, cachedTokens, outputTokens int64,
	contextPromptTokens, contextOutputTokens int64,
	gatewayMs float64,
	contextWindow uint64,
) {
	t.RecordModelResponseDetail(ModelResponseRecord{
		ID:                  id,
		Client:              client,
		ModelID:             modelID,
		ModelName:           modelName,
		StartedAt:           startedAt,
		FirstItemAt:         firstItemAt,
		CompletedAt:         completedAt,
		PromptTokens:        promptTokens,
		CachedTokens:        cachedTokens,
		OutputTokens:        outputTokens,
		ContextPromptTokens: contextPromptTokens,
		ContextOutputTokens: contextOutputTokens,
		GatewayMs:           gatewayMs,
		ContextWindow:       contextWindow,
	})
}

// RecordModelResponseDetail records a completed model request with optional
// structured engine metadata for persistent rollup attribution.
func (t *Tracker) RecordModelResponseDetail(rec ModelResponseRecord) {
	if t == nil {
		return
	}
	id := rec.ID
	client := rec.Client
	modelID := rec.ModelID
	modelName := rec.ModelName
	startedAt := rec.StartedAt
	firstItemAt := rec.FirstItemAt
	completedAt := rec.CompletedAt
	promptTokens := rec.PromptTokens
	cachedTokens := rec.CachedTokens
	outputTokens := rec.OutputTokens
	contextPromptTokens := rec.ContextPromptTokens
	contextOutputTokens := rec.ContextOutputTokens
	gatewayMs := rec.GatewayMs
	contextWindow := rec.ContextWindow

	now := t.now()
	if completedAt.IsZero() {
		completedAt = now
	}
	callerStartedZero := startedAt.IsZero()
	if startedAt.IsZero() || startedAt.After(completedAt) {
		startedAt = completedAt
	}
	if client == "" {
		client = "Local Agent"
	}
	if modelID == "" {
		modelID = "local-model"
	}
	if modelName == "" {
		modelName = modelID
	}
	if math.IsNaN(gatewayMs) || math.IsInf(gatewayMs, 0) || gatewayMs < 0 {
		gatewayMs = 0
	}
	inTok := uint64(max(promptTokens, 0))
	cacheTok := min(uint64(max(cachedTokens, 0)), inTok)
	outTok := uint64(max(outputTokens, 0))
	ctxInTok := uint64(max(contextPromptTokens, 0))
	ctxOutTok := uint64(max(contextOutputTokens, 0))

	totalMs := float64(max(completedAt.Sub(startedAt).Milliseconds(), 0))
	var ttftMs *float64
	prefillMs := 0.0
	var decodeMs float64
	if !firstItemAt.IsZero() && !firstItemAt.Before(startedAt) && !firstItemAt.After(completedAt) {
		v := round1(float64(firstItemAt.Sub(startedAt).Milliseconds()))
		ttftMs = &v
		prefillMs = round1(max(v-gatewayMs, 0))
		decodeMs = round1(max(float64(completedAt.Sub(firstItemAt).Milliseconds()), 0))
	} else {
		decodeMs = round1(max(totalMs-gatewayMs, 0))
	}
	var ctxPct *float64
	if contextWindow > 0 && (ctxInTok+ctxOutTok) > 0 {
		promptLimit := contextWindow + max(contextWindow/20, 4096)
		totalLimit := contextWindow + max(contextWindow/5, 16384)
		if ctxInTok <= promptLimit && (ctxInTok+ctxOutTok) <= totalLimit {
			pct := round1(clampFloat((float64(ctxInTok+ctxOutTok)/float64(contextWindow))*100, 0, 100))
			ctxPct = &pct
		}
	}

	t.mu.Lock()
	if existing, ok := t.inFlight[id]; ok {
		delete(t.inFlight, id)
		if gatewayMs == 0 {
			gatewayMs = existing.gatewayMs
		}
		if callerStartedZero && !existing.startedAt.IsZero() && !existing.startedAt.After(completedAt) {
			startedAt = existing.startedAt
			totalMs = float64(max(completedAt.Sub(startedAt).Milliseconds(), 0))
			if ttftMs == nil && existing.ttftMs == nil {
				decodeMs = round1(max(totalMs-gatewayMs, 0))
			}
		}
		if ttftMs == nil && existing.ttftMs != nil {
			ttftMs = existing.ttftMs
			prefillMs = existing.prefillMs
			decodeMs = round1(max(totalMs-*ttftMs, 0))
		}
	}
	isCumulativePrompt := (ctxInTok > 0 && inTok > ctxInTok) ||
		(contextWindow > 0 && inTok > contextWindow+max(contextWindow/20, 4096))
	isCumulativeOutput := ctxOutTok > 0 && outTok > ctxOutTok
	var decodeTokS *float64
	if !isCumulativeOutput {
		decodeTokS = computeBoundedTokS(outTok, decodeMs, maxRollupDecodeTokS)
	}
	if ttftMs != nil {
		t.recordTTFTLocked(*ttftMs)
	}
	totalTracked := inTok + outTok
	t.totalTokensSession += totalTracked
	if totalTracked > 0 {
		if t.trackedModelTokens == nil {
			t.trackedModelTokens = make(map[string]uint64)
		}
		if key := normalizeTelemetryModelKey(modelID); key != "" {
			t.trackedModelTokens[key] += totalTracked
		}
	}
	t.lastModelActivity[modelID] = completedAt

	doneAt := completedAt
	entry := &trackedRequest{
		id:                 clipTelemetryString(id, 128),
		client:             clipTelemetryString(client, 120),
		modelID:            clipTelemetryString(modelID, 160),
		modelName:          clipTelemetryString(modelName, 200),
		stage:              "completed",
		promptTokens:       inTok,
		promptProcessed:    inTok,
		cachedPromptTokens: cacheTok,
		decodedTokens:      outTok,
		ttftMs:             ttftMs,
		gatewayMs:          round1(gatewayMs),
		prefillMs:          prefillMs,
		decodeMs:           decodeMs,
		liveDecodeTokS:     decodeTokS,
		contextUsedPct:     ctxPct,
		startedAt:          startedAt,
		completedAt:        &doneAt,
	}
	t.completed = append([]*trackedRequest{entry}, t.completed...)
	if len(t.completed) > recentRequestsCapacity {
		t.completed = t.completed[:recentRequestsCapacity]
	}
	onCompleted := t.onRequestCompleted
	t.mu.Unlock()

	if onCompleted != nil {
		var prefillTokS *float64
		// Subtract cached prompt tokens even on a 100% cache hit (cacheTok == inTok -> 0 fresh tokens),
		// and omit prefill rate when no output tokens were decoded or prompt tokens are cumulative.
		freshPrompt := inTok - cacheTok
		if outTok > 0 && !isCumulativePrompt {
			prefillTokS = computeBoundedTokS(freshPrompt, prefillMs, maxRollupPrefillTokS)
		}
		onCompleted(CompletedRequestMetric{
			ModelID:          entry.modelID,
			Engine:           strings.TrimSpace(rec.Engine),
			Client:           entry.client,
			Timestamp:        completedAt,
			PromptTokens:     inTok,
			CompletionTokens: outTok,
			CachedTokens:     cacheTok,
			DecodeTokS:       cloneFloatPtr(decodeTokS),
			PrefillTokS:      prefillTokS,
			TTFTMs:           cloneFloatPtr(ttftMs),
		})
	}
}

func computeBoundedTokS(tokens uint64, durationMs, maxRate float64) *float64 {
	if tokens == 0 || durationMs < minThroughputWindowMs || math.IsNaN(durationMs) || math.IsInf(durationMs, 0) {
		return nil
	}
	rate := round1(float64(tokens) / (durationMs / 1000.0))
	if math.IsNaN(rate) || math.IsInf(rate, 0) || rate <= 0 || rate > maxRate {
		return nil
	}
	return &rate
}

// FinishRequest removes an in-flight call that ended without emitting a model response.
func (t *Tracker) FinishRequest(id string) {
	if t == nil || id == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.inFlight, id)
}

// SweepIdle removes stale keys from lastModelActivity whose last observed
// activity is at least maxIdle old (defaulting to 24 hours), preserving any
// model with an active in-flight request, and returns the count removed.
func (t *Tracker) SweepIdle(maxIdle time.Duration) int {
	if t == nil {
		return 0
	}
	if maxIdle <= 0 {
		maxIdle = defaultTrackerActivityIdleTTL
	}
	now := t.now()
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.lastModelActivity) == 0 {
		return 0
	}
	activeModels := make(map[string]struct{}, len(t.inFlight))
	for _, req := range t.inFlight {
		if req != nil && req.modelID != "" {
			activeModels[req.modelID] = struct{}{}
		}
	}
	evicted := 0
	for modelID, lastAt := range t.lastModelActivity {
		if _, active := activeModels[modelID]; active {
			continue
		}
		if now.Sub(lastAt) >= maxIdle {
			delete(t.lastModelActivity, modelID)
			evicted++
		}
	}
	return evicted
}

// AddSessionTokens adds externally measured tokens (e.g. llama-server /metrics
// counter deltas from requests bypassing the Daemon's model-response hook).
func (t *Tracker) AddSessionTokens(tokens uint64) {
	if t == nil || tokens == 0 {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.totalTokensSession += tokens
}

// AddTrackedModelTokens adds Daemon-attributed tokens for modelID (e.g.
// terminal usage topups) so per-model backend sampling can deduplicate them
// against loopback server counters.
func (t *Tracker) AddTrackedModelTokens(modelID string, tokens uint64) {
	if t == nil || tokens == 0 {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.totalTokensSession += tokens
	if key := normalizeTelemetryModelKey(modelID); key != "" {
		if t.trackedModelTokens == nil {
			t.trackedModelTokens = make(map[string]uint64)
		}
		t.trackedModelTokens[key] += tokens
	}
}

func normalizeTelemetryModelKey(modelID string) string {
	key := strings.ToLower(strings.TrimSpace(modelID))
	if rest, ok := strings.CutPrefix(key, "localmodels-library/"); ok && strings.HasPrefix(rest, "localmodels-lib-") {
		return rest
	}
	return key
}

// TrackerSummary summarizes current tracker state without mutating history.
type TrackerSummary struct {
	TTFTLiveMs            *float64
	TTFTP50Ms             *float64
	TTFTP95Ms             *float64
	TotalTokensSession    uint64
	TrackedModelTokens    map[string]uint64
	ActiveCount           uint64
	ActiveModelIDs        []string
	Requests              []wire.SystemTelemetryRequest
	LastModelActivity     map[string]time.Time
	KeepAliveRemainingSec map[string]uint64
}

// Summary returns a point-in-time view of tracked requests and TTFT percentiles.
func (t *Tracker) Summary() TrackerSummary {
	if t == nil {
		return TrackerSummary{
			TrackedModelTokens: map[string]uint64{},
			Requests:           []wire.SystemTelemetryRequest{},
			LastModelActivity:  map[string]time.Time{},
		}
	}
	now := t.now()
	t.mu.Lock()
	defer t.mu.Unlock()

	p50, p95 := ttftPercentiles(t.ttftRing)
	var liveCopy *float64
	if t.ttftLiveMs != nil {
		v := *t.ttftLiveMs
		liveCopy = &v
	}

	inFlightList := make([]*trackedRequest, 0, len(t.inFlight))
	for _, req := range t.inFlight {
		inFlightList = append(inFlightList, req)
	}
	slices.SortFunc(inFlightList, func(a, b *trackedRequest) int {
		if a.startedAt.After(b.startedAt) {
			return -1
		}
		if a.startedAt.Before(b.startedAt) {
			return 1
		}
		return strings.Compare(a.id, b.id)
	})

	requests := make([]wire.SystemTelemetryRequest, 0, min(len(inFlightList)+len(t.completed), recentRequestsCapacity))
	for _, req := range inFlightList {
		elapsedMs := float64(max(now.Sub(req.startedAt).Milliseconds(), 0))
		prefillMs := req.prefillMs
		decodeMs := req.decodeMs
		if req.stage == "prefilling" {
			prefillMs = round1(max(elapsedMs-req.gatewayMs, 0))
		} else if req.stage == "decoding" && !req.firstTokenAt.IsZero() {
			decodeMs = round1(float64(max(now.Sub(req.firstTokenAt).Milliseconds(), 0)))
		}
		requests = append(requests, wire.SystemTelemetryRequest{
			ID:                 req.id,
			Client:             req.client,
			ModelID:            req.modelID,
			ModelName:          req.modelName,
			Stage:              req.stage,
			SlotID:             req.slotID,
			PromptTokens:       req.promptTokens,
			PromptProcessed:    req.promptProcessed,
			CachedPromptTokens: req.cachedPromptTokens,
			DecodedTokens:      req.decodedTokens,
			TtftMs:             cloneFloatPtr(req.ttftMs),
			GatewayMs:          req.gatewayMs,
			PrefillMs:          prefillMs,
			DecodeMs:           decodeMs,
			LiveDecodeTokS:     cloneFloatPtr(req.liveDecodeTokS),
			ContextUsedPct:     cloneFloatPtr(req.contextUsedPct),
			StartedAtMs:        uint64(max(req.startedAt.UnixMilli(), 0)),
		})
		if len(requests) >= recentRequestsCapacity {
			break
		}
	}
	for _, req := range t.completed {
		if len(requests) >= recentRequestsCapacity {
			break
		}
		var completedMs *uint64
		if req.completedAt != nil {
			ms := uint64(max(req.completedAt.UnixMilli(), 0))
			completedMs = &ms
		}
		requests = append(requests, wire.SystemTelemetryRequest{
			ID:                 req.id,
			Client:             req.client,
			ModelID:            req.modelID,
			ModelName:          req.modelName,
			Stage:              req.stage,
			SlotID:             req.slotID,
			PromptTokens:       req.promptTokens,
			PromptProcessed:    req.promptProcessed,
			CachedPromptTokens: req.cachedPromptTokens,
			DecodedTokens:      req.decodedTokens,
			TtftMs:             cloneFloatPtr(req.ttftMs),
			GatewayMs:          req.gatewayMs,
			PrefillMs:          req.prefillMs,
			DecodeMs:           req.decodeMs,
			LiveDecodeTokS:     cloneFloatPtr(req.liveDecodeTokS),
			ContextUsedPct:     cloneFloatPtr(req.contextUsedPct),
			StartedAtMs:        uint64(max(req.startedAt.UnixMilli(), 0)),
			CompletedAtMs:      completedMs,
		})
	}

	activity := make(map[string]time.Time, len(t.lastModelActivity))
	keepAliveMap := make(map[string]uint64, len(t.lastModelActivity))
	ttlFn := t.idleUnloadTTL
	var ttlSec uint64
	if ttlFn != nil {
		if d := ttlFn(); d > 0 {
			ttlSec = uint64(d / time.Second)
		}
	}
	for k, v := range t.lastModelActivity {
		activity[k] = v
		if ttlSec > 0 {
			elapsed := uint64(max(now.Sub(v).Seconds(), 0))
			rem := uint64(0)
			if elapsed < ttlSec {
				rem = ttlSec - elapsed
			}
			keepAliveMap[k] = rem
		}
	}

	trackedTokens := make(map[string]uint64, len(t.trackedModelTokens))
	for k, v := range t.trackedModelTokens {
		trackedTokens[k] = v
	}
	activeModelIDs := make([]string, 0, len(t.inFlight))
	for _, req := range inFlightList {
		if key := normalizeTelemetryModelKey(req.modelID); key != "" {
			activeModelIDs = append(activeModelIDs, key)
		}
	}

	return TrackerSummary{
		TTFTLiveMs:            liveCopy,
		TTFTP50Ms:             p50,
		TTFTP95Ms:             p95,
		TotalTokensSession:    t.totalTokensSession,
		TrackedModelTokens:    trackedTokens,
		ActiveCount:           uint64(len(t.inFlight)),
		ActiveModelIDs:        activeModelIDs,
		Requests:              requests,
		LastModelActivity:     activity,
		KeepAliveRemainingSec: keepAliveMap,
	}
}

func (t *Tracker) recordTTFTLocked(ms float64) {
	if math.IsNaN(ms) || math.IsInf(ms, 0) || ms < 0 {
		return
	}
	v := round1(ms)
	t.ttftLiveMs = &v
	if len(t.ttftRing) < ttftRingCapacity {
		t.ttftRing = append(t.ttftRing, v)
	} else {
		t.ttftRing[t.ttftNext] = v
		t.ttftNext = (t.ttftNext + 1) % ttftRingCapacity
	}
}

func ttftPercentiles(samples []float64) (p50, p95 *float64) {
	if len(samples) == 0 {
		return nil, nil
	}
	sorted := append([]float64(nil), samples...)
	slices.Sort(sorted)
	v50 := round1(percentile(sorted, 0.50))
	v95 := round1(percentile(sorted, 0.95))
	return &v50, &v95
}

func percentile(sorted []float64, p float64) float64 {
	if len(sorted) == 1 {
		return sorted[0]
	}
	idx := p * float64(len(sorted)-1)
	low := int(math.Floor(idx))
	high := int(math.Ceil(idx))
	if low == high {
		return sorted[low]
	}
	frac := idx - float64(low)
	return sorted[low] + frac*(sorted[high]-sorted[low])
}

func cloneFloatPtr(v *float64) *float64 {
	if v == nil {
		return nil
	}
	copied := *v
	return &copied
}

func clipTelemetryString(s string, maxLen int) string {
	trimmed := strings.TrimSpace(s)
	if len(trimmed) <= maxLen {
		return trimmed
	}
	return trimmed[:maxLen]
}
