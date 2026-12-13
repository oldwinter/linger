package localhealth

import (
	"encoding/json"
	"log/slog"
	"strings"
	"sync"
	"time"
)

// ResponseSample captures numeric inference telemetry for one completed model turn.
type ResponseSample struct {
	Timestamp        time.Time
	ModelID          string
	Engine           string
	WorkloadGroup    string
	PromptTokens     int64
	CachedTokens     int64
	CompletionTokens int64
	ReasoningTokens  int64
	DecodeTokS       *float64
	PrefillTokS      *float64
	TTFTMs           *float64
	QueueWaitMs      *uint64
	YieldRequested   bool
	IsProbeOrWarmup  bool
	KVDegradedReason string
}

// TerminalSample captures terminal outcome metrics for an Operation or model_invoke.
type TerminalSample struct {
	Timestamp      time.Time
	ModelID        string
	Engine         string
	WorkloadGroup  string
	Failed         bool
	UserCanceled   bool
	YieldRequested bool
}

// IncidentSample captures a durable edge-triggered anomaly event.
type IncidentSample struct {
	Timestamp time.Time
	Kind      string
	Severity  string
	ModelID   string
	Engine    string
	Detail    map[string]any
}

type recorderWork struct {
	delta    *HourlyBucket
	sample   *TurnSample
	incident *IncidentRecord
	flushCh  chan struct{}
}

// Recorder is a thread-safe, non-blocking hourly bucket writer and incident
// persister backed by Store. Calls never block the inference hot path.
type Recorder struct {
	store          *Store
	now            func() time.Time
	onCriticalEdge func(kind string)

	mu              sync.Mutex
	closed          bool
	ch              chan recorderWork
	done            chan struct{}
	lastIncidentKey map[string]time.Time
}

// NewRecorder creates and starts a background single-writer Recorder goroutine.
func NewRecorder(store *Store, now func() time.Time, onCriticalEdge func(kind string)) *Recorder {
	if now == nil {
		now = time.Now
	}
	r := &Recorder{
		store:           store,
		now:             now,
		onCriticalEdge:  onCriticalEdge,
		ch:              make(chan recorderWork, 512),
		done:            make(chan struct{}),
		lastIncidentKey: make(map[string]time.Time),
	}
	go r.run()
	return r
}

func (r *Recorder) run() {
	defer close(r.done)
	for item := range r.ch {
		if item.flushCh != nil {
			close(item.flushCh)
			continue
		}
		if item.delta != nil && r.store != nil {
			if err := r.store.AddHourlyDelta(*item.delta, item.sample); err != nil {
				slog.Debug("localhealth.recorder.hourly_write_failed", "error", err)
			}
		}
		if item.incident != nil && r.store != nil {
			if err := r.store.InsertIncident(*item.incident); err != nil {
				slog.Debug("localhealth.recorder.incident_write_failed", "error", err)
			}
		}
	}
}

// Flush waits until all previously enqueued items have been written to SQLite.
func (r *Recorder) Flush() {
	if r == nil {
		return
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	ch := make(chan struct{})
	r.ch <- recorderWork{flushCh: ch}
	r.mu.Unlock()
	<-ch
}

// Close flushes pending writes and stops the background writer goroutine.
func (r *Recorder) Close() {
	if r == nil {
		return
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	r.closed = true
	close(r.ch)
	r.mu.Unlock()
	<-r.done
}

func (r *Recorder) enqueue(item recorderWork) {
	if r == nil {
		return
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	select {
	case r.ch <- item:
	default:
		slog.Debug("localhealth.recorder.queue_full_dropped")
	}
	r.mu.Unlock()
}

// IsValidHealthTurn applies the smoke/probe and scheduler-yield exclusion rules.
func IsValidHealthTurn(promptTokens, completionTokens int64, yieldRequested, isProbeOrWarmup bool) bool {
	if yieldRequested || isProbeOrWarmup {
		return false
	}
	if promptTokens < smokeMinPromptTokens && completionTokens < smokeMinCompletionTokens {
		return false
	}
	return true
}

// RecordResponse records one completed model turn into model_perf_hourly.
func (r *Recorder) RecordResponse(s ResponseSample) {
	if r == nil {
		return
	}
	ts := s.Timestamp
	if ts.IsZero() {
		ts = r.now()
	}
	valid := IsValidHealthTurn(s.PromptTokens, s.CompletionTokens, s.YieldRequested, s.IsProbeOrWarmup)
	inTok := max(s.PromptTokens, 0)
	cacheTok := min(max(s.CachedTokens, 0), inTok)
	outTok := max(s.CompletionTokens, 0)
	reasonTok := max(s.ReasoningTokens, 0)

	delta := HourlyBucket{
		ModelID:       strings.TrimSpace(s.ModelID),
		Engine:        strings.TrimSpace(s.Engine),
		WorkloadGroup: normalizeWorkloadGroup(s.WorkloadGroup),
		HourEpoch:     floorHourEpoch(ts),
		RequestCount:  1,
		UpdatedAtMs:   ts.UnixMilli(),
	}
	sample := TurnSample{
		TsMs:             ts.UnixMilli(),
		Valid:            valid,
		PromptTokens:     inTok,
		CachedTokens:     cacheTok,
		CompletionTokens: outTok,
		ReasoningTokens:  reasonTok,
	}
	if valid {
		delta.ValidTurnCount = 1
		if inTok >= longPromptThresholdTokens {
			delta.LongPromptTurnCount = 1
		}
		delta.PromptTokens = inTok
		delta.CachedTokens = cacheTok
		delta.CompletionTokens = outTok
		delta.ReasoningTokens = reasonTok
		if reasonTok > 0 {
			delta.ThinkingTurnCount = 1
		}
		if s.DecodeTokS != nil && *s.DecodeTokS > 0 {
			delta.DecodeTokSSum = *s.DecodeTokS
			delta.DecodeTokSCount = 1
			sample.DecodeTokS = *s.DecodeTokS
		}
		if s.PrefillTokS != nil && *s.PrefillTokS > 0 {
			delta.PrefillTokSSum = *s.PrefillTokS
			delta.PrefillTokSCount = 1
			sample.PrefillTokS = *s.PrefillTokS
		}
		if s.TTFTMs != nil && *s.TTFTMs > 0 {
			delta.TTFTMsSum = *s.TTFTMs
			delta.TTFTMsCount = 1
			sample.TTFTMs = *s.TTFTMs
		}
	}
	if s.QueueWaitMs != nil {
		q := int64(*s.QueueWaitMs)
		delta.QueuedMsSum = float64(q)
		delta.QueuedMsMax = q
		delta.QueuedCount = 1
		sample.QueuedMs = q
		sample.HasQueued = true
	}
	if s.YieldRequested {
		delta.QueueYieldCount = 1
		sample.IsQueueYield = true
	}
	kvReason := strings.TrimSpace(s.KVDegradedReason)
	if kvReason != "" {
		delta.KVDegradedCount = 1
		sample.IsKVDegraded = true
	}
	r.enqueue(recorderWork{delta: &delta, sample: &sample})
	if kvReason != "" {
		r.RecordIncident(IncidentSample{
			Timestamp: ts,
			Kind:      IncidentKVDegraded,
			Severity:  "warn",
			ModelID:   s.ModelID,
			Engine:    s.Engine,
			Detail:    map[string]any{"reason": kvReason},
		})
	}
}

// RecordTerminal records error or user-initiated cancellation counts (excluding yieldRequested).
func (r *Recorder) RecordTerminal(s TerminalSample) {
	if r == nil || s.YieldRequested || (!s.Failed && !s.UserCanceled) {
		return
	}
	ts := s.Timestamp
	if ts.IsZero() {
		ts = r.now()
	}
	delta := HourlyBucket{
		ModelID:       strings.TrimSpace(s.ModelID),
		Engine:        strings.TrimSpace(s.Engine),
		WorkloadGroup: normalizeWorkloadGroup(s.WorkloadGroup),
		HourEpoch:     floorHourEpoch(ts),
		UpdatedAtMs:   ts.UnixMilli(),
	}
	sample := TurnSample{TsMs: ts.UnixMilli()}
	if s.Failed {
		delta.ErrorCount = 1
		delta.RequestCount = 1
		sample.IsError = true
	}
	if s.UserCanceled {
		delta.UserCancelCount = 1
		sample.IsUserCancel = true
	}
	r.enqueue(recorderWork{delta: &delta, sample: &sample})
}

// RecordColdLoad records one local model cold-load duration and optional failure.
func (r *Recorder) RecordColdLoad(modelID, engine string, duration time.Duration, failed bool, ts time.Time) {
	if r == nil {
		return
	}
	if ts.IsZero() {
		ts = r.now()
	}
	ms := max(duration.Milliseconds(), 0)
	delta := HourlyBucket{
		ModelID:       strings.TrimSpace(modelID),
		Engine:        strings.TrimSpace(engine),
		WorkloadGroup: WorkloadAll,
		HourEpoch:     floorHourEpoch(ts),
		ColdLoadCount: 1,
		ColdLoadMsSum: ms,
		UpdatedAtMs:   ts.UnixMilli(),
	}
	sample := TurnSample{
		TsMs:           ts.UnixMilli(),
		IsColdLoad:     true,
		ColdLoadMs:     ms,
		IsColdLoadFail: failed,
	}
	if failed {
		delta.ColdLoadFailCount = 1
	}
	r.enqueue(recorderWork{delta: &delta, sample: &sample})
	if failed {
		r.RecordIncident(IncidentSample{
			Timestamp: ts,
			Kind:      IncidentColdLoadFail,
			Severity:  "error",
			ModelID:   modelID,
			Engine:    engine,
			Detail:    map[string]any{"duration_ms": ms},
		})
	}
}

// RecordStandbyReject records one background invocation refused because the local model was on standby.
func (r *Recorder) RecordStandbyReject(modelID, engine, workloadGroup string, ts time.Time) {
	if r == nil {
		return
	}
	if ts.IsZero() {
		ts = r.now()
	}
	delta := HourlyBucket{
		ModelID:            strings.TrimSpace(modelID),
		Engine:             strings.TrimSpace(engine),
		WorkloadGroup:      normalizeWorkloadGroup(workloadGroup),
		HourEpoch:          floorHourEpoch(ts),
		RequestCount:       1,
		StandbyRejectCount: 1,
		UpdatedAtMs:        ts.UnixMilli(),
	}
	sample := TurnSample{
		TsMs:            ts.UnixMilli(),
		IsStandbyReject: true,
	}
	r.enqueue(recorderWork{delta: &delta, sample: &sample})
	r.RecordIncident(IncidentSample{
		Timestamp: ts,
		Kind:      IncidentStandbyReject,
		Severity:  "warn",
		ModelID:   modelID,
		Engine:    engine,
		Detail:    map[string]any{"workload_group": normalizeWorkloadGroup(workloadGroup)},
	})
}

// RecordMemoryPressureHour marks that the current hour experienced host memory pressure or high swap.
func (r *Recorder) RecordMemoryPressureHour(modelID, engine string, ts time.Time) {
	if r == nil {
		return
	}
	if ts.IsZero() {
		ts = r.now()
	}
	delta := HourlyBucket{
		ModelID:         strings.TrimSpace(modelID),
		Engine:          strings.TrimSpace(engine),
		WorkloadGroup:   WorkloadAll,
		HourEpoch:       floorHourEpoch(ts),
		MemPressureWarn: 1,
		UpdatedAtMs:     ts.UnixMilli(),
	}
	r.enqueue(recorderWork{delta: &delta})
}

// RecordIncident persists a structured health incident with short burst deduplication
// and triggers critical-edge notifications for critical-eligible anomalies.
func (r *Recorder) RecordIncident(s IncidentSample) {
	if r == nil || strings.TrimSpace(s.Kind) == "" {
		return
	}
	ts := s.Timestamp
	if ts.IsZero() {
		ts = r.now()
	}
	kind := strings.TrimSpace(s.Kind)
	modelID := strings.TrimSpace(s.ModelID)

	// Deduplicate identical incidents arriving within 1 second (e.g. duplicate callbacks).
	r.mu.Lock()
	dedupKey := kind + "|" + modelID
	if prev, ok := r.lastIncidentKey[dedupKey]; ok && ts.Sub(prev) >= 0 && ts.Sub(prev) < time.Second {
		r.mu.Unlock()
		return
	}
	r.lastIncidentKey[dedupKey] = ts
	r.mu.Unlock()

	detailJSON := "{}"
	if len(s.Detail) > 0 {
		if encoded, err := json.Marshal(s.Detail); err == nil {
			detailJSON = string(encoded)
		}
	}
	rec := IncidentRecord{
		TsMs:       ts.UnixMilli(),
		Kind:       kind,
		Severity:   strings.TrimSpace(s.Severity),
		ModelID:    modelID,
		Engine:     strings.TrimSpace(s.Engine),
		DetailJSON: detailJSON,
	}
	var delta *HourlyBucket
	var sample *TurnSample
	if kind == IncidentOOMStepdown || kind == IncidentForcedOvercommit {
		d := HourlyBucket{
			ModelID:       modelID,
			Engine:        strings.TrimSpace(s.Engine),
			WorkloadGroup: WorkloadAll,
			HourEpoch:     floorHourEpoch(ts),
			EvictionCount: 1,
			UpdatedAtMs:   ts.UnixMilli(),
		}
		sm := TurnSample{TsMs: ts.UnixMilli(), IsEviction: true}
		delta = &d
		sample = &sm
	}
	r.enqueue(recorderWork{delta: delta, sample: sample, incident: &rec})

	if r.onCriticalEdge != nil {
		switch kind {
		case IncidentOOMStepdown, IncidentForcedOvercommit, IncidentOMLXStall, IncidentStandbyReject, IncidentThermalThrottle:
			r.onCriticalEdge(kind)
		}
	}
}
