package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultOMLXTelemetryTimeout  = 2 * time.Second
	defaultOMLXStallTimeout      = 60 * time.Second
	maxOMLXAdminResponseBytes    = 256 << 10
	maxOMLXPrefillEntries        = 64
	maxOMLXTrackedPrefillEntries = maxOMLXPrefillEntries * 4
	maxOMLXTrackedGeneratingIDs  = maxOMLXPrefillEntries * 4
	maxOMLXOverflowPrefillSets   = 32
	maxOMLXActivityTokenCount    = int64(9007199254740991)

	// UnifiedMemory24GiBSafeRedlineBytes is the 15.5 GiB unified-memory safety
	// redline on 24 GiB Apple Silicon Macs, leaving ~8.5 GiB for macOS,
	// LingerX Desktop, and PostgreSQL/pgvector without Swap thrashing.
	UnifiedMemory24GiBSafeRedlineBytes uint64 = (15 << 30) + (512 << 20)
)

// Closed reason codes emitted by OMLXHealthAssessment. Raw upstream bodies and
// credentials are never placed into reason fields or errors.
const (
	OMLXHealthReasonOK              = "ok"
	OMLXHealthReasonInvalidEndpoint = "invalid_endpoint"
	OMLXHealthReasonUnreachable     = "unreachable"
	OMLXHealthReasonHTTPError       = "http_error"
	OMLXHealthReasonActivityStalled = "activity_stalled"
	OMLXHealthReasonMicroProbeFail  = "micro_probe_failed"
)

// OMLXStatsSnapshot holds sanitized numeric metrics decoded from oMLX's
// GET /admin/api/stats and GET /api/status endpoints. Raw admin JSON is never
// preserved or forwarded.
type OMLXStatsSnapshot struct {
	CacheEfficiency        float64   `json:"cache_efficiency"`
	AvgPrefillTPS          float64   `json:"avg_prefill_tps"`
	AvgGenerationTPS       float64   `json:"avg_generation_tps"`
	PreflightRejections    uint64    `json:"preflight_rejections"`
	LoadedModelCount       int       `json:"loaded_model_count"`
	NativeKernelActive     *bool     `json:"native_kernel_active,omitempty"`
	CustomKernelsAvailable int       `json:"custom_kernels_available,omitempty"`
	CustomKernelsTotal     int       `json:"custom_kernels_total,omitempty"`
	ANEPrefillAvailable    *bool     `json:"ane_prefill_available,omitempty"`
	ANEPrefillEnabled      *bool     `json:"ane_prefill_enabled,omitempty"`
	NativeINT8NAXSupported *bool     `json:"native_int8_nax_supported,omitempty"`
	HotCacheUsedBytes      uint64    `json:"hot_cache_used_bytes,omitempty"`
	HotCacheMaxBytes       uint64    `json:"hot_cache_max_bytes,omitempty"`
	PagedSSDCacheUsedBytes uint64    `json:"paged_ssd_cache_used_bytes,omitempty"`
	PagedSSDCacheMaxBytes  uint64    `json:"paged_ssd_cache_max_bytes,omitempty"`
	MemoryGuardMode        string    `json:"memory_guard_mode,omitempty"`
	MemoryGuardGB          int       `json:"memory_guard_gb,omitempty"`
	Version                string    `json:"version,omitempty"`
	ObservedAt             time.Time `json:"observed_at"`
}

// OMLXPrefillEntry holds sanitized per-request prefill progress decoded from
// oMLX v0.8.6+ GET /admin/api/activity active_models.models[].prefilling[].
type OMLXPrefillEntry struct {
	RequestID string  `json:"request_id"`
	ModelID   string  `json:"model_id,omitempty"`
	Processed int64   `json:"processed"`
	Total     int64   `json:"total"`
	Speed     float64 `json:"speed,omitempty"`
	Phase     string  `json:"phase,omitempty"`
}

// OMLXActivitySnapshot holds sanitized active-request counters and per-request
// prefill telemetry decoded from oMLX's GET /admin/api/activity endpoint for
// secondary stall detection.
//
// OldestActiveSeconds preserves display/telemetry compatibility and may reflect
// wall-clock elapsed request duration or waiting-queue age when oMLX does not
// report idle time. ExecutingOldestActiveSeconds isolates executing-request age
// from waiting-queue entries for rollover detection when per-request buckets or
// entries are present. LastActivityAgeSeconds is populated strictly when oMLX
// explicitly reports idle time since the last token/activity for an executing
// request (never from elapsed_seconds, duration_s, or waiting-queue entries).
type OMLXActivitySnapshot struct {
	WaitingRequests              int                `json:"waiting_requests"`
	PrefillingRequests           int                `json:"prefilling_requests"`
	GeneratingRequests           int                `json:"generating_requests"`
	ActiveRequests               int                `json:"active_requests"`
	OldestActiveSeconds          float64            `json:"oldest_active_seconds"`
	ExecutingOldestActiveSeconds *float64           `json:"-"`
	LastActivityAgeSeconds       *float64           `json:"last_activity_age_seconds,omitempty"`
	CompletedRequests            uint64             `json:"completed_requests"`
	TotalGeneratedTokens         uint64             `json:"total_generated_tokens"`
	ModelMemoryUsed              uint64             `json:"model_memory_used,omitempty"`
	ModelMemoryMax               uint64             `json:"model_memory_max,omitempty"`
	MemorySoftBytes              uint64             `json:"memory_soft_bytes,omitempty"`
	MemoryHardBytes              uint64             `json:"memory_hard_bytes,omitempty"`
	MemoryPressureLevel          string             `json:"memory_pressure_level,omitempty"`
	PrefillEntries               []OMLXPrefillEntry `json:"prefill_entries,omitempty"`
	ObservedAt                   time.Time          `json:"observed_at"`

	// Unexported telemetry populated by decodeOMLXActivity (copied by
	// cloneOMLXActivitySnapshot) for per-request stall detection without
	// expanding the exported JSON surface.
	generatingEntries           []omlxGeneratingEntry
	generatingIDsComplete       bool
	prefillExtraEntries         []OMLXPrefillEntry
	prefillAllCount             int
	prefillAllSetDigest         uint64
	prefillAllProcessedSum      uint64
	prefillOverflowCount        int
	prefillOverflowSetDigest    uint64
	prefillOverflowProcessedSum uint64
	prefillOverflowEntries      []omlxPrefillOverflowItem
}

// FindPrefill returns the sanitized per-request prefill entry matching
// requestID, or (zero, false) when absent.
func (s OMLXActivitySnapshot) FindPrefill(requestID string) (OMLXPrefillEntry, bool) {
	target := strings.TrimSpace(requestID)
	if target == "" {
		return OMLXPrefillEntry{}, false
	}
	for _, entry := range s.PrefillEntries {
		if entry.RequestID == target {
			return entry, true
		}
	}
	return OMLXPrefillEntry{}, false
}

// OMLXHealthAssessment is the result of a two-level health evaluation combining
// GET /health with secondary GET /admin/api/activity stall detection.
type OMLXHealthAssessment struct {
	Healthy          bool                  `json:"healthy"`
	HealthEndpointOK bool                  `json:"health_endpoint_ok"`
	ActivityChecked  bool                  `json:"activity_checked"`
	Stalled          bool                  `json:"stalled"`
	StallDuration    time.Duration         `json:"stall_duration"`
	Reason           string                `json:"reason"`
	Activity         *OMLXActivitySnapshot `json:"activity,omitempty"`
	Stats            *OMLXStatsSnapshot    `json:"stats,omitempty"`
	ObservedAt       time.Time             `json:"observed_at"`
}

// OMLXTelemetryOptions configures an OMLXTelemetryClient.
type OMLXTelemetryOptions struct {
	BaseURL      string
	APIKey       string
	HTTPClient   *http.Client
	Timeout      time.Duration
	StallTimeout time.Duration
	Now          func() time.Time
}

const omlxRolloverOldestDropThresholdSeconds = 1.0

type omlxGeneratingEntry struct {
	requestID string
	generated uint64
}

type omlxPrefillTrackEntry struct {
	maxProcessed int64
	lastSeenSeq  uint64
	advanced     bool
	regressed    bool
	handedOff    bool
}

type omlxGeneratingTrackEntry struct {
	maxGenerated uint64
	minRegressed uint64
	lastSeenSeq  uint64
	advanced     bool
	regressed    bool
}

type omlxGeneratingObservation struct {
	advanced                 bool
	hasRegressed             bool
	newPositive              bool
	exitedPrevNonRegressed   bool
	freshTokens              uint64
	exitedNonRegressedTokens uint64
	regressedRecovery        uint64
	watermarkRecovery        uint64
}

type omlxPrefillOverflowKey struct {
	count  int
	digest uint64
}

type omlxPrefillOverflowItem struct {
	requestID string
	processed int64
}

type omlxPrefillOverflowEntry struct {
	maxSum      uint64
	lastSeenSeq uint64
	advanced    bool
	regressed   bool
}

// OMLXStallDetector tracks consecutive /admin/api/activity polls to detect
// wedged inference loops where /health still returns HTTP 200.
type OMLXStallDetector struct {
	mu                            sync.Mutex
	stallTimeout                  time.Duration
	stalledElapsed                time.Duration
	lastObserved                  time.Time
	lastCompletedRequests         uint64
	lastGeneratedTokens           uint64
	prevRawGeneratedTokens        uint64
	watermarkGeneratingTokens     map[string]uint64
	lastOldestActiveSeconds       float64
	highestPhaseStage             int
	hasProgressWatermark          bool
	rolloverArmed                 bool
	handoffRebaseUsed             bool
	handoffRearmBlocked           bool
	preRolloverTokens             uint64
	postRolloverMonotoneIncreases int
	observeSeq                    uint64
	lastPrefillProcessed          map[string]omlxPrefillTrackEntry
	trackedPrefillPeaks           map[string]omlxPrefillTrackEntry
	trackedGenerating             map[string]omlxGeneratingTrackEntry
	prevGeneratingIDs             map[string]uint64
	overflowPrefillPeaks          map[omlxPrefillOverflowKey]omlxPrefillOverflowEntry
	overflowPrefillTailPeaks      map[omlxPrefillOverflowKey]omlxPrefillOverflowEntry
	hasPrevOverflowAll            bool
	prevOverflowAllKey            omlxPrefillOverflowKey
	hasPrevOverflowTail           bool
	prevOverflowTailKey           omlxPrefillOverflowKey
	overflowTailReentryBlocked    bool
}

// NewOMLXStallDetector returns a detector that flags an inference loop as
// stalled once active requests make no progress for stallTimeout.
func NewOMLXStallDetector(stallTimeout time.Duration) *OMLXStallDetector {
	if stallTimeout <= 0 {
		stallTimeout = defaultOMLXStallTimeout
	}
	return &OMLXStallDetector{
		stallTimeout:  stallTimeout,
		rolloverArmed: true,
	}
}

// sanitizeReportedIdleDuration converts an explicit idle-since-last-activity
// sample in seconds into a non-negative time.Duration, rejecting nil, NaN,
// Inf, and negative values and clamping huge finite values against int64 overflow.
func sanitizeReportedIdleDuration(raw *float64) (time.Duration, bool) {
	if raw == nil {
		return 0, false
	}
	v := *raw
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0, false
	}
	const maxSafeIdleSeconds = float64(math.MaxInt64/4) / float64(time.Second)
	if v >= maxSafeIdleSeconds {
		return time.Duration(math.MaxInt64 / 4), true
	}
	return time.Duration(v * float64(time.Second)), true
}

func addClampedDuration(base, delta time.Duration) time.Duration {
	if delta <= 0 {
		return base
	}
	const maxSafe = time.Duration(math.MaxInt64 / 4)
	if base >= maxSafe || delta >= maxSafe-base {
		return maxSafe
	}
	return base + delta
}

func isOMLXActivityExplicitlyStalled(activity OMLXActivitySnapshot, stallTimeout time.Duration) bool {
	if activity.ActiveRequests <= 0 {
		return false
	}
	if stallTimeout <= 0 {
		stallTimeout = defaultOMLXStallTimeout
	}
	reportedIdle, ok := sanitizeReportedIdleDuration(activity.LastActivityAgeSeconds)
	return ok && reportedIdle >= stallTimeout
}

func cloneOMLXActivitySnapshot(src *OMLXActivitySnapshot) *OMLXActivitySnapshot {
	if src == nil {
		return nil
	}
	copied := *src
	if src.ExecutingOldestActiveSeconds != nil {
		v := *src.ExecutingOldestActiveSeconds
		copied.ExecutingOldestActiveSeconds = &v
	}
	if src.LastActivityAgeSeconds != nil {
		v := *src.LastActivityAgeSeconds
		copied.LastActivityAgeSeconds = &v
	}
	if len(src.PrefillEntries) > 0 {
		copied.PrefillEntries = append([]OMLXPrefillEntry(nil), src.PrefillEntries...)
	} else if src.PrefillEntries != nil {
		copied.PrefillEntries = []OMLXPrefillEntry{}
	}
	if len(src.generatingEntries) > 0 {
		copied.generatingEntries = append([]omlxGeneratingEntry(nil), src.generatingEntries...)
	} else if src.generatingEntries != nil {
		copied.generatingEntries = []omlxGeneratingEntry{}
	}
	if len(src.prefillExtraEntries) > 0 {
		copied.prefillExtraEntries = append([]OMLXPrefillEntry(nil), src.prefillExtraEntries...)
	} else if src.prefillExtraEntries != nil {
		copied.prefillExtraEntries = []OMLXPrefillEntry{}
	}
	if len(src.prefillOverflowEntries) > 0 {
		copied.prefillOverflowEntries = append([]omlxPrefillOverflowItem(nil), src.prefillOverflowEntries...)
	} else if src.prefillOverflowEntries != nil {
		copied.prefillOverflowEntries = []omlxPrefillOverflowItem{}
	}
	return &copied
}

func isWaitingOnlyOMLXActivity(activity OMLXActivitySnapshot) bool {
	return activity.WaitingRequests > 0 &&
		activity.PrefillingRequests == 0 &&
		activity.GeneratingRequests == 0 &&
		activity.ActiveRequests <= activity.WaitingRequests
}

func omlxActivityPhaseStage(activity OMLXActivitySnapshot) int {
	switch {
	case activity.GeneratingRequests > 0:
		return 2
	case activity.PrefillingRequests > 0:
		return 1
	default:
		return 0
	}
}

func omlxExecutingOldestActiveSeconds(activity OMLXActivitySnapshot, stage int) float64 {
	if stage <= 0 {
		return 0
	}
	if activity.ExecutingOldestActiveSeconds != nil {
		return sanitizeNonNegativeFloat(*activity.ExecutingOldestActiveSeconds)
	}
	return sanitizeNonNegativeFloat(activity.OldestActiveSeconds)
}

func (d *OMLXStallDetector) syncClockLocked(now time.Time) {
	if d.lastObserved.IsZero() || now.After(d.lastObserved) {
		d.lastObserved = now
	}
}

func (d *OMLXStallDetector) resetTimerLocked(now time.Time) {
	d.stalledElapsed = 0
	d.syncClockLocked(now)
}

func (d *OMLXStallDetector) advanceClockLocked(now time.Time) {
	if d.lastObserved.IsZero() {
		d.lastObserved = now
		return
	}
	if now.After(d.lastObserved) {
		d.stalledElapsed = addClampedDuration(d.stalledElapsed, now.Sub(d.lastObserved))
		d.lastObserved = now
	}
}

func addClampedUint64(a, b uint64) uint64 {
	if b > math.MaxUint64-a {
		return math.MaxUint64
	}
	return a + b
}

func adjustOMLXGeneratedTokens(total, regressedRecovery uint64) uint64 {
	if total > regressedRecovery {
		return total - regressedRecovery
	}
	return 0
}

func cloneOMLXGeneratingTokenMap(src map[string]uint64) map[string]uint64 {
	if len(src) == 0 {
		return nil
	}
	dst := make(map[string]uint64, len(src))
	for reqID, tok := range src {
		dst[reqID] = tok
	}
	return dst
}

func (d *OMLXStallDetector) setGeneratedTokenWatermarkLocked(total uint64, current map[string]uint64, complete bool) {
	d.lastGeneratedTokens = total
	if complete {
		d.watermarkGeneratingTokens = cloneOMLXGeneratingTokenMap(current)
	} else {
		d.watermarkGeneratingTokens = nil
	}
}

func sanitizeOMLXTokenCount(raw *float64) (uint64, bool) {
	if raw == nil {
		return 0, false
	}
	v := *raw
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0, false
	}
	if v >= float64(math.MaxUint64) {
		return math.MaxUint64, true
	}
	return uint64(v), true
}

func hashOMLXPrefillID(reqID string) uint64 {
	h := fnv.New64a()
	_, _ = h.Write([]byte(reqID))
	x := h.Sum64()
	// SplitMix64 avalanche avoids linear XOR/sum cancellation across similar IDs.
	x ^= x >> 30
	x *= 0xbf58476d1ce4e5b9
	x ^= x >> 27
	x *= 0x94d049bb133111eb
	x ^= x >> 31
	return x
}

func singleOMLXPrefillDigest(reqID string) uint64 {
	hv := hashOMLXPrefillID(reqID)
	return hv ^ (hv * 0x9e3779b97f4a7c15)
}

func summarizeOMLXPrefillMap(seen map[string]int64) (count int, digest, sum uint64) {
	if len(seen) == 0 {
		return 0, 0, 0
	}
	var xorAcc, sumAcc uint64
	for reqID, processed := range seen {
		hv := hashOMLXPrefillID(reqID)
		xorAcc ^= hv
		sumAcc += hv
		if processed > 0 {
			sum = addClampedUint64(sum, uint64(processed))
		}
	}
	return len(seen), xorAcc ^ (sumAcc * 0x9e3779b97f4a7c15), sum
}

func summarizeOMLXPrefillTailMap(all map[string]int64, excluded map[string]struct{}) (count int, digest, sum uint64) {
	if len(all) == 0 || len(all) <= len(excluded) {
		return 0, 0, 0
	}
	var xorAcc, sumAcc uint64
	for reqID, processed := range all {
		if _, skip := excluded[reqID]; skip {
			continue
		}
		count++
		hv := hashOMLXPrefillID(reqID)
		xorAcc ^= hv
		sumAcc += hv
		if processed > 0 {
			sum = addClampedUint64(sum, uint64(processed))
		}
	}
	if count == 0 {
		return 0, 0, 0
	}
	return count, xorAcc ^ (sumAcc * 0x9e3779b97f4a7c15), sum
}

func summarizeOMLXPrefillEntries(entries []OMLXPrefillEntry) (count int, digest, sum uint64) {
	if len(entries) == 0 {
		return 0, 0, 0
	}
	seen := make(map[string]int64, len(entries))
	for _, entry := range entries {
		reqID := strings.TrimSpace(entry.RequestID)
		if reqID == "" || entry.Processed < 0 || entry.Total < 0 {
			continue
		}
		processed := entry.Processed
		if entry.Total > 0 && processed > entry.Total {
			processed = entry.Total
		}
		if prev, ok := seen[reqID]; !ok || processed > prev {
			seen[reqID] = processed
		}
	}
	return summarizeOMLXPrefillMap(seen)
}

func summarizeOMLXPrefillTailEntries(entries []OMLXPrefillEntry, tracked map[string]int64) (count int, digest, sum uint64, overflow []omlxPrefillOverflowItem) {
	if len(entries) == 0 || len(entries) <= len(tracked) {
		return 0, 0, 0, nil
	}
	var tail map[string]int64
	var order []string
	for _, entry := range entries {
		reqID := strings.TrimSpace(entry.RequestID)
		if reqID == "" || entry.Processed < 0 || entry.Total < 0 {
			continue
		}
		if _, inTracked := tracked[reqID]; inTracked {
			continue
		}
		processed := entry.Processed
		if entry.Total > 0 && processed > entry.Total {
			processed = entry.Total
		}
		if tail == nil {
			tail = make(map[string]int64, len(entries)-len(tracked))
			order = make([]string, 0, len(entries)-len(tracked))
		}
		if prev, ok := tail[reqID]; !ok {
			tail[reqID] = processed
			order = append(order, reqID)
		} else if processed > prev {
			tail[reqID] = processed
		}
	}
	if len(order) > 0 {
		overflow = make([]omlxPrefillOverflowItem, 0, len(order))
		for _, reqID := range order {
			overflow = append(overflow, omlxPrefillOverflowItem{
				requestID: reqID,
				processed: tail[reqID],
			})
		}
	}
	count, digest, sum = summarizeOMLXPrefillMap(tail)
	return count, digest, sum, overflow
}

func collectOMLXPrefillProcessed(primary, extra []OMLXPrefillEntry) map[string]int64 {
	if len(primary) == 0 && len(extra) == 0 {
		return nil
	}
	var current map[string]int64
	ingest := func(entries []OMLXPrefillEntry) {
		for _, entry := range entries {
			reqID := strings.TrimSpace(entry.RequestID)
			if reqID == "" || entry.Processed < 0 || entry.Total < 0 {
				continue
			}
			processed := entry.Processed
			if entry.Total > 0 && processed > entry.Total {
				processed = entry.Total
			}
			if current == nil {
				current = make(map[string]int64, min(len(primary)+len(extra), maxOMLXTrackedPrefillEntries))
			}
			if prev, ok := current[reqID]; ok {
				if processed > prev {
					current[reqID] = processed
				}
				continue
			}
			if len(current) >= maxOMLXTrackedPrefillEntries {
				continue
			}
			current[reqID] = processed
		}
	}
	ingest(primary)
	ingest(extra)
	return current
}

func collectOMLXGeneratingTokens(entries []omlxGeneratingEntry) map[string]uint64 {
	if len(entries) == 0 {
		return nil
	}
	var current map[string]uint64
	for _, entry := range entries {
		reqID := strings.TrimSpace(entry.requestID)
		if reqID == "" {
			continue
		}
		if current == nil {
			current = make(map[string]uint64, min(len(entries), maxOMLXTrackedGeneratingIDs))
		}
		if prev, ok := current[reqID]; ok {
			if entry.generated > prev {
				current[reqID] = entry.generated
			}
			continue
		}
		if len(current) >= maxOMLXTrackedGeneratingIDs {
			continue
		}
		current[reqID] = entry.generated
	}
	return current
}

func selectOMLXPrefillEvictionVictim(
	tracked map[string]omlxPrefillTrackEntry,
	activeSeq uint64,
	tailTracked map[string]struct{},
	candidateProcessed int64,
) string {
	tier1ID := ""
	var tier1Seq uint64
	tier2ID := ""
	var tier2Seq uint64
	tier3ID := ""
	var tier3Max int64
	var tier3InTail bool
	var tier3Seq uint64
	for trackedID, entry := range tracked {
		protected := entry.advanced || entry.regressed || entry.handedOff
		if entry.lastSeenSeq != activeSeq {
			if !protected {
				if tier1ID == "" || entry.lastSeenSeq < tier1Seq ||
					(entry.lastSeenSeq == tier1Seq && trackedID < tier1ID) {
					tier1ID = trackedID
					tier1Seq = entry.lastSeenSeq
				}
				continue
			}
			if tier2ID == "" || entry.lastSeenSeq < tier2Seq ||
				(entry.lastSeenSeq == tier2Seq && trackedID < tier2ID) {
				tier2ID = trackedID
				tier2Seq = entry.lastSeenSeq
			}
			continue
		}
		if protected || len(tailTracked) == 0 {
			continue
		}
		_, inTail := tailTracked[trackedID]
		// When overflow tail tracking occupies slots, prefer displacing the
		// lowest-watermark unprotected active entry (preferring tail over head
		// on equal watermarks, and requiring strictly lower watermark for head
		// displacement) so higher-peak tail IDs keep their remembered peak.
		eligible := (inTail && entry.maxProcessed <= candidateProcessed) ||
			(!inTail && entry.maxProcessed < candidateProcessed)
		if !eligible {
			continue
		}
		better := tier3ID == "" ||
			entry.maxProcessed < tier3Max ||
			(entry.maxProcessed == tier3Max && inTail && !tier3InTail) ||
			(entry.maxProcessed == tier3Max && inTail == tier3InTail &&
				(entry.lastSeenSeq < tier3Seq || (entry.lastSeenSeq == tier3Seq && trackedID < tier3ID)))
		if better {
			tier3ID = trackedID
			tier3Max = entry.maxProcessed
			tier3InTail = inTail
			tier3Seq = entry.lastSeenSeq
		}
	}
	if tier1ID != "" {
		return tier1ID
	}
	if tier2ID != "" {
		return tier2ID
	}
	return tier3ID
}

func selectOMLXGeneratingEvictionVictim(tracked map[string]omlxGeneratingTrackEntry, activeSeq uint64) string {
	tier1ID := ""
	var tier1Seq uint64
	tier2ID := ""
	var tier2Seq uint64
	for trackedID, entry := range tracked {
		if entry.lastSeenSeq == activeSeq {
			continue
		}
		protected := entry.advanced || entry.regressed
		if !protected {
			if tier1ID == "" || entry.lastSeenSeq < tier1Seq ||
				(entry.lastSeenSeq == tier1Seq && trackedID < tier1ID) {
				tier1ID = trackedID
				tier1Seq = entry.lastSeenSeq
			}
			continue
		}
		if tier2ID == "" || entry.lastSeenSeq < tier2Seq ||
			(entry.lastSeenSeq == tier2Seq && trackedID < tier2ID) {
			tier2ID = trackedID
			tier2Seq = entry.lastSeenSeq
		}
	}
	if tier1ID != "" {
		return tier1ID
	}
	return tier2ID
}

func selectOMLXOverflowEvictionVictim(tracked map[omlxPrefillOverflowKey]omlxPrefillOverflowEntry, activeSeq uint64) (omlxPrefillOverflowKey, bool) {
	var tier1Key, tier2Key omlxPrefillOverflowKey
	var tier1Seq, tier2Seq uint64
	hasTier1, hasTier2 := false, false
	keyLess := func(a, b omlxPrefillOverflowKey) bool {
		if a.count != b.count {
			return a.count < b.count
		}
		return a.digest < b.digest
	}
	for k, entry := range tracked {
		if entry.lastSeenSeq == activeSeq {
			continue
		}
		protected := entry.advanced || entry.regressed
		if !protected {
			if !hasTier1 || entry.lastSeenSeq < tier1Seq ||
				(entry.lastSeenSeq == tier1Seq && keyLess(k, tier1Key)) {
				tier1Key = k
				tier1Seq = entry.lastSeenSeq
				hasTier1 = true
			}
			continue
		}
		if !hasTier2 || entry.lastSeenSeq < tier2Seq ||
			(entry.lastSeenSeq == tier2Seq && keyLess(k, tier2Key)) {
			tier2Key = k
			tier2Seq = entry.lastSeenSeq
			hasTier2 = true
		}
	}
	if hasTier1 {
		return tier1Key, true
	}
	return tier2Key, hasTier2
}

func omlxPrefillEntryTier(entry omlxPrefillTrackEntry, activeSeq uint64) int {
	if entry.lastSeenSeq == activeSeq {
		return 3
	}
	if entry.advanced || entry.regressed || entry.handedOff {
		return 2
	}
	return 1
}

func selectOMLXPrefillPeakEvictionVictim(
	peaks map[string]omlxPrefillTrackEntry,
	activeSeq uint64,
	candidateProcessed int64,
) string {
	tier1ID := ""
	var tier1Seq uint64
	var tier1Max int64
	tier2ID := ""
	var tier2Seq uint64
	var tier2Max int64
	tier3ID := ""
	var tier3Max int64
	for reqID, entry := range peaks {
		protected := entry.advanced || entry.regressed || entry.handedOff
		if entry.lastSeenSeq != activeSeq {
			if !protected {
				// Evict lowest-peak then oldest-unseen inactive entries first so
				// high-peak crossing IDs outlive flat rotating tail peers.
				if tier1ID == "" || entry.maxProcessed < tier1Max ||
					(entry.maxProcessed == tier1Max && (entry.lastSeenSeq < tier1Seq || (entry.lastSeenSeq == tier1Seq && reqID < tier1ID))) {
					tier1ID = reqID
					tier1Seq = entry.lastSeenSeq
					tier1Max = entry.maxProcessed
				}
				continue
			}
			if tier2ID == "" || entry.maxProcessed < tier2Max ||
				(entry.maxProcessed == tier2Max && (entry.lastSeenSeq < tier2Seq || (entry.lastSeenSeq == tier2Seq && reqID < tier2ID))) {
				tier2ID = reqID
				tier2Seq = entry.lastSeenSeq
				tier2Max = entry.maxProcessed
			}
			continue
		}
		if protected || entry.maxProcessed >= candidateProcessed {
			continue
		}
		if tier3ID == "" || entry.maxProcessed < tier3Max || (entry.maxProcessed == tier3Max && reqID < tier3ID) {
			tier3ID = reqID
			tier3Max = entry.maxProcessed
		}
	}
	if tier1ID != "" {
		return tier1ID
	}
	if tier2ID != "" {
		return tier2ID
	}
	return tier3ID
}

func (d *OMLXStallDetector) recordPrefillPeakSpilloverLocked(reqID string, candidate omlxPrefillTrackEntry, activeSeq uint64) bool {
	if reqID == "" {
		return false
	}
	if d.trackedPrefillPeaks == nil {
		d.trackedPrefillPeaks = make(map[string]omlxPrefillTrackEntry, 4)
	}
	if prev, existed := d.trackedPrefillPeaks[reqID]; existed {
		if candidate.maxProcessed > prev.maxProcessed {
			prev.maxProcessed = candidate.maxProcessed
			prev.regressed = candidate.regressed
		} else if candidate.regressed {
			prev.regressed = true
		}
		if candidate.lastSeenSeq > prev.lastSeenSeq {
			prev.lastSeenSeq = candidate.lastSeenSeq
		}
		prev.advanced = prev.advanced || candidate.advanced
		prev.handedOff = prev.handedOff || candidate.handedOff
		d.trackedPrefillPeaks[reqID] = prev
		return true
	}
	if len(d.trackedPrefillPeaks) < maxOMLXTrackedPrefillEntries {
		d.trackedPrefillPeaks[reqID] = candidate
		return true
	}
	victimID := selectOMLXPrefillPeakEvictionVictim(d.trackedPrefillPeaks, activeSeq, candidate.maxProcessed)
	if victimID == "" {
		return false
	}
	victim := d.trackedPrefillPeaks[victimID]
	candTier := omlxPrefillEntryTier(candidate, activeSeq)
	victimTier := omlxPrefillEntryTier(victim, activeSeq)
	replace := false
	switch {
	case candTier > victimTier:
		replace = true
	case candTier == victimTier && candTier < 3:
		replace = candidate.maxProcessed > victim.maxProcessed ||
			(candidate.maxProcessed == victim.maxProcessed && candidate.lastSeenSeq > victim.lastSeenSeq)
	case candTier == 3 && victimTier == 3:
		victimProtected := victim.advanced || victim.regressed || victim.handedOff
		replace = !victimProtected && candidate.maxProcessed > victim.maxProcessed
	}
	if !replace {
		return false
	}
	delete(d.trackedPrefillPeaks, victimID)
	d.trackedPrefillPeaks[reqID] = candidate
	return true
}

func updateOMLXPrefillTrackEntry(
	entry omlxPrefillTrackEntry,
	processed int64,
	seq uint64,
	allowProgress bool,
) (updated omlxPrefillTrackEntry, advanced, regressed bool, deficit uint64) {
	entry.lastSeenSeq = seq
	switch {
	case processed > entry.maxProcessed:
		entry.maxProcessed = processed
		entry.advanced = true
		entry.regressed = false
		if allowProgress {
			advanced = true
		}
	case processed < entry.maxProcessed:
		entry.regressed = true
		regressed = true
		deficit = uint64(entry.maxProcessed - processed)
	default:
		if entry.regressed {
			regressed = true
		}
	}
	return entry, advanced, regressed, deficit
}

// updateTrackedPrefillEntryLocked runs one unified per-ID peak update across
// both primary head tracking and bounded spillover/tail peak tracking so
// head<->tail boundary crossings propagate advances and clamp below-peak
// replays identically regardless of where the entry is stored.
func (d *OMLXStallDetector) updateTrackedPrefillEntryLocked(
	reqID string,
	processed int64,
	seq uint64,
	allowProgress bool,
) (found, inPrimary, advanced, regressed bool, deficit uint64) {
	if entry, existed := d.lastPrefillProcessed[reqID]; existed {
		updated, idAdv, idReg, idDeficit := updateOMLXPrefillTrackEntry(entry, processed, seq, allowProgress)
		d.lastPrefillProcessed[reqID] = updated
		return true, true, idAdv, idReg, idDeficit
	}
	if entry, existed := d.trackedPrefillPeaks[reqID]; existed {
		updated, idAdv, idReg, idDeficit := updateOMLXPrefillTrackEntry(entry, processed, seq, allowProgress)
		d.trackedPrefillPeaks[reqID] = updated
		return true, false, idAdv, idReg, idDeficit
	}
	return false, false, false, false, 0
}

func (d *OMLXStallDetector) observePrefillProgressLocked(
	current map[string]int64,
	overflow []omlxPrefillOverflowItem,
	seq uint64,
	allowProgress bool,
) (advanced, hasRegressed bool, headDeficit, tailDeficit uint64) {
	if len(current) == 0 && len(overflow) == 0 {
		return false, false, 0, 0
	}
	if d.lastPrefillProcessed == nil {
		d.lastPrefillProcessed = make(map[string]omlxPrefillTrackEntry, len(current))
	}

	// Pass 1a: refresh recency and high-water marks for already-tracked head IDs
	// across both primary tracking and spillover/tail peak tracking before
	// admission so promotions propagate advances and Pass 2 never evicts an
	// active protected entry.
	for reqID, processed := range current {
		found, _, idAdv, idReg, deficit := d.updateTrackedPrefillEntryLocked(reqID, processed, seq, allowProgress)
		if !found {
			continue
		}
		if idAdv {
			advanced = true
		}
		if idReg {
			hasRegressed = true
		}
		headDeficit = addClampedUint64(headDeficit, deficit)
	}

	// Pass 1b: refresh already-tracked IDs (including spillover and tail peaks)
	// currently in the overflow tail so remembered peaks clamp below-peak
	// replays while genuine advances above peak propagate progress even when
	// rotating tail siblings alter the tail set digest.
	var tailTracked map[string]struct{}
	for _, item := range overflow {
		if _, inHead := current[item.requestID]; inHead {
			continue
		}
		found, inPrimary, idAdv, idReg, deficit := d.updateTrackedPrefillEntryLocked(item.requestID, item.processed, seq, allowProgress)
		if !found {
			continue
		}
		if inPrimary {
			if tailTracked == nil {
				tailTracked = make(map[string]struct{}, 4)
			}
			tailTracked[item.requestID] = struct{}{}
		}
		if idAdv {
			advanced = true
		}
		if idReg {
			hasRegressed = true
		}
		tailDeficit = addClampedUint64(tailDeficit, deficit)
	}

	// Pass 2a: admit newly active head prefill IDs (or promote tracked
	// spillover entries into primary storage) while keeping primary and
	// spillover maps bounded via protected tiered eviction.
	for reqID, processed := range current {
		if _, existed := d.lastPrefillProcessed[reqID]; existed {
			continue
		}
		candidate := omlxPrefillTrackEntry{
			maxProcessed: processed,
			lastSeenSeq:  seq,
		}
		fromSpill := false
		if spillEntry, existed := d.trackedPrefillPeaks[reqID]; existed {
			candidate = spillEntry
			fromSpill = true
		} else if tailEntry, ok := d.overflowPrefillTailPeaks[omlxPrefillOverflowKey{
			count:  1,
			digest: singleOMLXPrefillDigest(reqID),
		}]; ok && processed >= 0 {
			// Fallback when a sole tail ID was evicted from trackedPrefillPeaks
			// before promoting into the head: run the same unified peak update.
			remembered := int64(min(tailEntry.maxSum, uint64(maxOMLXActivityTokenCount)))
			updated, idAdv, idReg, deficit := updateOMLXPrefillTrackEntry(
				omlxPrefillTrackEntry{maxProcessed: remembered},
				processed,
				seq,
				allowProgress,
			)
			candidate = updated
			if idAdv {
				advanced = true
			}
			if idReg {
				hasRegressed = true
			}
			headDeficit = addClampedUint64(headDeficit, deficit)
		}
		if len(d.lastPrefillProcessed) >= maxOMLXTrackedPrefillEntries {
			evictID := selectOMLXPrefillEvictionVictim(d.lastPrefillProcessed, seq, tailTracked, candidate.maxProcessed)
			if evictID == "" {
				if !fromSpill {
					d.recordPrefillPeakSpilloverLocked(reqID, candidate, seq)
				}
				continue
			}
			evictedEntry := d.lastPrefillProcessed[evictID]
			delete(d.lastPrefillProcessed, evictID)
			delete(tailTracked, evictID)
			if fromSpill {
				delete(d.trackedPrefillPeaks, reqID)
			}
			d.recordPrefillPeakSpilloverLocked(evictID, evictedEntry, seq)
		} else if fromSpill {
			delete(d.trackedPrefillPeaks, reqID)
		}
		d.lastPrefillProcessed[reqID] = candidate
	}

	// Pass 2b: admit newly seen tail IDs (both sole-item and multi-item tails)
	// into the bounded spillover peak map so high-peak tail IDs retain their
	// peak across head<->tail crossings and sole-tail promotions advance cleanly.
	noTailPeakEvictAtOrBelow := int64(-1)
	for _, item := range overflow {
		if item.requestID == "" {
			continue
		}
		if _, inHead := current[item.requestID]; inHead {
			continue
		}
		if _, inPrimary := d.lastPrefillProcessed[item.requestID]; inPrimary {
			continue
		}
		if _, inSpill := d.trackedPrefillPeaks[item.requestID]; inSpill {
			continue
		}
		if noTailPeakEvictAtOrBelow >= 0 && item.processed <= noTailPeakEvictAtOrBelow {
			continue
		}
		admitted := d.recordPrefillPeakSpilloverLocked(item.requestID, omlxPrefillTrackEntry{
			maxProcessed: item.processed,
			lastSeenSeq:  seq,
		}, seq)
		if !admitted && item.processed > noTailPeakEvictAtOrBelow {
			noTailPeakEvictAtOrBelow = item.processed
		}
	}
	return advanced, hasRegressed, headDeficit, tailDeficit
}

func observeOMLXPrefillSummaryMapLocked(
	peaks *map[omlxPrefillOverflowKey]omlxPrefillOverflowEntry,
	count int,
	digest, rawSum, sum uint64,
	seq uint64,
	continuous, allowProgress bool,
) (advanced, hasRegressed bool) {
	if count <= 0 {
		return false, false
	}
	if *peaks == nil {
		*peaks = make(map[omlxPrefillOverflowKey]omlxPrefillOverflowEntry, 4)
	}
	key := omlxPrefillOverflowKey{count: count, digest: digest}
	if entry, existed := (*peaks)[key]; existed {
		prevMax := entry.maxSum
		entry.lastSeenSeq = seq
		switch {
		case sum > prevMax:
			entry.maxSum = sum
			if continuous || rawSum > prevMax {
				entry.advanced = true
				entry.regressed = false
				if allowProgress {
					advanced = true
				}
			} else {
				// Non-continuous set whose clamped sum only rose because of a
				// per-ID regression deficit: raise the stored ceiling without
				// counting the deficit adjustment as forward progress.
				entry.regressed = true
				hasRegressed = true
			}
		case sum < prevMax:
			entry.regressed = true
			hasRegressed = true
		default:
			if entry.regressed {
				hasRegressed = true
			}
		}
		(*peaks)[key] = entry
		return advanced, hasRegressed
	}
	if len(*peaks) >= maxOMLXOverflowPrefillSets {
		if evictKey, ok := selectOMLXOverflowEvictionVictim(*peaks, seq); ok {
			delete(*peaks, evictKey)
		}
	}
	(*peaks)[key] = omlxPrefillOverflowEntry{
		maxSum:      sum,
		lastSeenSeq: seq,
	}
	return false, false
}

func (d *OMLXStallDetector) observeOverflowPrefillProgressLocked(
	tailCount int,
	tailDigest, tailRawSum, tailSum uint64,
	allCount int,
	allDigest, allRawSum, allSum uint64,
	seq uint64,
	allowProgress bool,
) (advanced, hasRegressed bool) {
	var tailAdv, tailHasReg bool
	var tailKey omlxPrefillOverflowKey
	tailContinuous := false
	if tailCount > 0 {
		tailKey = omlxPrefillOverflowKey{count: tailCount, digest: tailDigest}
		tailContinuous = d.hasPrevOverflowTail && d.prevOverflowTailKey == tailKey
		tailAdv, tailHasReg = observeOMLXPrefillSummaryMapLocked(
			&d.overflowPrefillTailPeaks,
			tailCount,
			tailDigest,
			tailRawSum,
			tailSum,
			seq,
			tailContinuous,
			allowProgress,
		)
		// Clamp any regressed overflow tail deficit against its remembered
		// tail peak before evaluating the full-set sum so replacing a head ID
		// cannot manufacture a spurious full-set advance while the tail replays.
		if entry, ok := d.overflowPrefillTailPeaks[tailKey]; ok && entry.maxSum > tailSum {
			allSum = addClampedUint64(allSum, entry.maxSum-tailSum)
		}
	}
	var allAdv, allHasReg bool
	if allCount > maxOMLXTrackedPrefillEntries {
		allKey := omlxPrefillOverflowKey{count: allCount, digest: allDigest}
		allContinuous := d.hasPrevOverflowAll && d.prevOverflowAllKey == allKey
		allAdv, allHasReg = observeOMLXPrefillSummaryMapLocked(
			&d.overflowPrefillPeaks,
			allCount,
			allDigest,
			allRawSum,
			allSum,
			seq,
			allContinuous,
			allowProgress,
		)
		d.hasPrevOverflowAll = true
		d.prevOverflowAllKey = allKey
	} else {
		d.hasPrevOverflowAll = false
		d.prevOverflowAllKey = omlxPrefillOverflowKey{}
	}

	if tailCount <= 0 {
		d.hasPrevOverflowTail = false
		d.prevOverflowTailKey = omlxPrefillOverflowKey{}
		d.overflowTailReentryBlocked = false
	} else {
		switch {
		case allAdv:
			d.overflowTailReentryBlocked = false
		case !tailContinuous:
			d.overflowTailReentryBlocked = allHasReg
		}
		d.hasPrevOverflowTail = true
		d.prevOverflowTailKey = tailKey
	}

	// Honor a continuously identical advancing untracked overflow tail even when
	// head-only regression makes allHasReg true, while suppressing stale tail
	// peak advances across boundary crossings or after a regressed re-entry.
	if !tailContinuous || d.overflowTailReentryBlocked {
		tailAdv = false
	}
	return tailAdv || allAdv, tailHasReg || allHasReg
}

func (d *OMLXStallDetector) observeGeneratingProgressLocked(current map[string]uint64, seq uint64, allowProgress bool) omlxGeneratingObservation {
	if len(current) == 0 {
		d.prevGeneratingIDs = nil
		return omlxGeneratingObservation{}
	}
	if d.trackedGenerating == nil {
		d.trackedGenerating = make(map[string]omlxGeneratingTrackEntry, len(current))
	}

	var obs omlxGeneratingObservation

	// Pass 1: refresh recency and high-water marks for already-tracked IDs.
	for reqID, generated := range current {
		entry, existed := d.trackedGenerating[reqID]
		if !existed {
			continue
		}
		entry.lastSeenSeq = seq
		switch {
		case generated > entry.maxGenerated:
			entry.maxGenerated = generated
			entry.minRegressed = 0
			entry.advanced = true
			entry.regressed = false
			if allowProgress {
				obs.advanced = true
			}
		case generated < entry.maxGenerated:
			if !entry.regressed || generated < entry.minRegressed {
				entry.minRegressed = generated
			}
			entry.regressed = true
			obs.hasRegressed = true
		default:
			if entry.regressed {
				obs.hasRegressed = true
			}
		}
		if entry.regressed {
			watermarkTok := d.watermarkGeneratingTokens[reqID]
			floor := min(entry.minRegressed, watermarkTok)
			if generated > floor {
				obs.regressedRecovery = addClampedUint64(obs.regressedRecovery, generated-floor)
			}
			if watermarkTok > floor {
				obs.watermarkRecovery = addClampedUint64(obs.watermarkRecovery, watermarkTok-floor)
			}
		}
		d.trackedGenerating[reqID] = entry
	}

	for prevID, prevTok := range d.prevGeneratingIDs {
		if _, stillPresent := current[prevID]; stillPresent {
			continue
		}
		entry, existed := d.trackedGenerating[prevID]
		if !existed || entry.regressed {
			continue
		}
		obs.exitedPrevNonRegressed = true
		obs.exitedNonRegressedTokens = addClampedUint64(obs.exitedNonRegressedTokens, prevTok)
	}

	// Pass 2: admit newly active generating IDs with protected tiered eviction.
	for reqID, generated := range current {
		if _, existed := d.trackedGenerating[reqID]; existed {
			continue
		}
		if len(d.trackedGenerating) >= maxOMLXTrackedGeneratingIDs {
			evictID := selectOMLXGeneratingEvictionVictim(d.trackedGenerating, seq)
			if evictID == "" {
				break
			}
			delete(d.trackedGenerating, evictID)
		}
		if generated > 0 {
			obs.newPositive = true
		}
		obs.freshTokens = addClampedUint64(obs.freshTokens, generated)
		d.trackedGenerating[reqID] = omlxGeneratingTrackEntry{
			maxGenerated: generated,
			lastSeenSeq:  seq,
		}
	}

	nextPrev := make(map[string]uint64, len(current))
	for reqID, generated := range current {
		nextPrev[reqID] = generated
	}
	d.prevGeneratingIDs = nextPrev
	return obs
}

func (d *OMLXStallDetector) consumePrefillHandoffLocked(prevSeq uint64, currentPrefill map[string]int64) bool {
	if prevSeq == 0 || (len(d.lastPrefillProcessed) == 0 && len(d.trackedPrefillPeaks) == 0) {
		return false
	}
	handedOff := false
	markMap := func(m map[string]omlxPrefillTrackEntry) {
		for reqID, entry := range m {
			if entry.lastSeenSeq != prevSeq || entry.handedOff || entry.regressed {
				continue
			}
			if _, stillPrefilling := currentPrefill[reqID]; stillPrefilling {
				continue
			}
			entry.handedOff = true
			m[reqID] = entry
			handedOff = true
		}
	}
	markMap(d.lastPrefillProcessed)
	markMap(d.trackedPrefillPeaks)
	return handedOff
}

func (d *OMLXStallDetector) resetLocked() {
	d.stalledElapsed = 0
	d.lastObserved = time.Time{}
	d.lastCompletedRequests = 0
	d.lastGeneratedTokens = 0
	d.prevRawGeneratedTokens = 0
	d.watermarkGeneratingTokens = nil
	d.lastOldestActiveSeconds = 0
	d.highestPhaseStage = 0
	d.hasProgressWatermark = false
	d.rolloverArmed = true
	d.handoffRebaseUsed = false
	d.handoffRearmBlocked = false
	d.preRolloverTokens = 0
	d.postRolloverMonotoneIncreases = 0
	d.observeSeq = 0
	d.lastPrefillProcessed = nil
	d.trackedPrefillPeaks = nil
	d.trackedGenerating = nil
	d.prevGeneratingIDs = nil
	d.overflowPrefillPeaks = nil
	d.overflowPrefillTailPeaks = nil
	d.hasPrevOverflowAll = false
	d.prevOverflowAllKey = omlxPrefillOverflowKey{}
	d.hasPrevOverflowTail = false
	d.prevOverflowTailKey = omlxPrefillOverflowKey{}
	d.overflowTailReentryBlocked = false
}

// Observe updates stall tracking with a fresh activity sample and reports
// whether the engine appears stalled along with the observed stall duration.
func (d *OMLXStallDetector) Observe(activity OMLXActivitySnapshot, now time.Time) (stalled bool, duration time.Duration) {
	if d == nil {
		return false, 0
	}
	if now.IsZero() {
		now = time.Now()
	}
	d.mu.Lock()
	defer d.mu.Unlock()

	stallTimeout := d.stallTimeout
	if stallTimeout <= 0 {
		stallTimeout = defaultOMLXStallTimeout
	}

	if activity.ActiveRequests <= 0 {
		d.resetLocked()
		return false, 0
	}

	reportedIdle, hasIdleAge := sanitizeReportedIdleDuration(activity.LastActivityAgeSeconds)
	stage := omlxActivityPhaseStage(activity)
	curExecOldest := omlxExecutingOldestActiveSeconds(activity, stage)
	waitingOnly := isWaitingOnlyOMLXActivity(activity)
	currentPrefill := collectOMLXPrefillProcessed(activity.PrefillEntries, activity.prefillExtraEntries)
	currentGenerating := collectOMLXGeneratingTokens(activity.generatingEntries)

	allOverflowCount := activity.prefillAllCount
	allOverflowDigest := activity.prefillAllSetDigest
	allOverflowSum := activity.prefillAllProcessedSum
	tailOverflowCount := activity.prefillOverflowCount
	tailOverflowDigest := activity.prefillOverflowSetDigest
	tailOverflowSum := activity.prefillOverflowProcessedSum
	overflowTailEntries := activity.prefillOverflowEntries
	if allOverflowCount == 0 && tailOverflowCount == 0 && len(activity.PrefillEntries) > maxOMLXTrackedPrefillEntries {
		allOverflowCount, allOverflowDigest, allOverflowSum = summarizeOMLXPrefillEntries(activity.PrefillEntries)
		tailOverflowCount, tailOverflowDigest, tailOverflowSum, overflowTailEntries = summarizeOMLXPrefillTailEntries(activity.PrefillEntries, currentPrefill)
	}
	overflowTruncated := allOverflowCount > maxOMLXTrackedPrefillEntries || tailOverflowCount > 0

	if !d.hasProgressWatermark {
		d.hasProgressWatermark = true
		d.rolloverArmed = true
		d.handoffRebaseUsed = false
		d.handoffRearmBlocked = false
		d.preRolloverTokens = 0
		d.postRolloverMonotoneIncreases = 0
		d.lastCompletedRequests = activity.CompletedRequests
		d.setGeneratedTokenWatermarkLocked(activity.TotalGeneratedTokens, currentGenerating, !waitingOnly && activity.generatingIDsComplete)
		if !waitingOnly {
			d.prevRawGeneratedTokens = activity.TotalGeneratedTokens
		} else {
			d.prevRawGeneratedTokens = 0
		}
		d.lastOldestActiveSeconds = curExecOldest
		d.highestPhaseStage = stage
		d.lastObserved = now
		d.observeSeq = 1
		d.lastPrefillProcessed = nil
		d.trackedPrefillPeaks = nil
		d.trackedGenerating = nil
		d.prevGeneratingIDs = nil
		d.overflowPrefillPeaks = nil
		d.overflowPrefillTailPeaks = nil
		d.hasPrevOverflowAll = false
		d.prevOverflowAllKey = omlxPrefillOverflowKey{}
		d.hasPrevOverflowTail = false
		d.prevOverflowTailKey = omlxPrefillOverflowKey{}
		d.overflowTailReentryBlocked = false
		if !waitingOnly {
			d.observePrefillProgressLocked(currentPrefill, overflowTailEntries, d.observeSeq, false)
			d.observeOverflowPrefillProgressLocked(
				tailOverflowCount, tailOverflowDigest, tailOverflowSum, tailOverflowSum,
				allOverflowCount, allOverflowDigest, allOverflowSum, allOverflowSum,
				d.observeSeq, false,
			)
			d.observeGeneratingProgressLocked(currentGenerating, d.observeSeq, false)
		}
		// Only explicit idle age since last token/activity may trigger stall
		// on the first poll; wall-clock OldestActiveSeconds must never false-kill
		// a healthy long-running generation.
		if hasIdleAge {
			d.stalledElapsed = reportedIdle
			return reportedIdle >= stallTimeout, reportedIdle
		}
		d.stalledElapsed = 0
		return false, 0
	}

	prevSeq := d.observeSeq
	d.observeSeq++
	seq := d.observeSeq

	// Detect genuine work or bounded back-to-back turn rollover across polls:
	// - CompletedRequests strictly increases (unambiguous completion; re-arms rollover)
	// - Per-ID generating progress (when generating request_ids are present) or
	//   aggregate TotalGeneratedTokens strictly increases while executing
	// - PrefillEntries per-request Processed tokens (or overflow stable-set sum
	//   beyond 256 concurrent prefill entries) strictly advance above their
	//   monotonic high-water mark
	// - Bounded turn rollover (token drop when not waiting-only and no tracked ID
	//   regressed, or executing oldest-active drop by >1s while stage > 0) is
	//   accepted at most once while rolloverArmed is true.
	var (
		prefillIDAdvanced, prefillIDHasRegressed      bool
		prefillHeadDeficit, prefillTailDeficit        uint64
		overflowPrefillAdvanced, overflowHasRegressed bool
		genObs                                        omlxGeneratingObservation
	)
	if !waitingOnly {
		prefillIDAdvanced, prefillIDHasRegressed, prefillHeadDeficit, prefillTailDeficit =
			d.observePrefillProgressLocked(currentPrefill, overflowTailEntries, seq, true)
		effectiveTailSum := addClampedUint64(tailOverflowSum, prefillTailDeficit)
		effectiveAllSum := addClampedUint64(allOverflowSum, addClampedUint64(prefillHeadDeficit, prefillTailDeficit))
		overflowPrefillAdvanced, overflowHasRegressed = d.observeOverflowPrefillProgressLocked(
			tailOverflowCount, tailOverflowDigest, tailOverflowSum, effectiveTailSum,
			allOverflowCount, allOverflowDigest, allOverflowSum, effectiveAllSum,
			seq, true,
		)
		genObs = d.observeGeneratingProgressLocked(currentGenerating, seq, true)
	} else {
		d.prevGeneratingIDs = nil
		d.hasPrevOverflowAll = false
		d.prevOverflowAllKey = omlxPrefillOverflowKey{}
		d.hasPrevOverflowTail = false
		d.prevOverflowTailKey = omlxPrefillOverflowKey{}
		d.overflowTailReentryBlocked = false
	}

	prefillAdvanced := prefillIDAdvanced || overflowPrefillAdvanced
	prefillHasRegressed := prefillIDHasRegressed || overflowHasRegressed
	adjustedGeneratedTokens := adjustOMLXGeneratedTokens(activity.TotalGeneratedTokens, genObs.regressedRecovery)
	adjustedWatermarkTokens := adjustOMLXGeneratedTokens(d.lastGeneratedTokens, genObs.watermarkRecovery)
	generatingComplete := !waitingOnly && activity.generatingIDsComplete

	completedIncreased := activity.CompletedRequests > d.lastCompletedRequests
	var tokensIncreased bool
	if !waitingOnly {
		if activity.generatingIDsComplete {
			// Scope generating turnover regression checks strictly to departing
			// and incoming turnover IDs, compare the raw rise against the
			// immediately preceding full sample, and normalize both current and
			// watermark totals to the same per-sibling regression floor so
			// gradual sibling recovery neither masks a stall nor falsely stalls
			// rising fresh turnover after a rejected drop.
			genTurnover := genObs.exitedPrevNonRegressed &&
				genObs.newPositive &&
				genObs.freshTokens > genObs.exitedNonRegressedTokens &&
				activity.TotalGeneratedTokens > d.prevRawGeneratedTokens &&
				adjustedGeneratedTokens > adjustedWatermarkTokens
			tokensIncreased = genObs.advanced || genTurnover
		} else {
			tokensIncreased = genObs.advanced || activity.TotalGeneratedTokens > d.lastGeneratedTokens
		}
		d.prevRawGeneratedTokens = activity.TotalGeneratedTokens
	} else {
		d.prevRawGeneratedTokens = 0
	}
	tokensDropped := !waitingOnly && d.lastGeneratedTokens > 0 && activity.TotalGeneratedTokens < d.lastGeneratedTokens
	oldestDropped := stage > 0 && curExecOldest > 0 && d.lastOldestActiveSeconds > 0 &&
		curExecOldest+omlxRolloverOldestDropThresholdSeconds < d.lastOldestActiveSeconds

	genuineWork := completedIncreased || tokensIncreased || prefillAdvanced
	rawRollover := !genuineWork && !prefillHasRegressed && !genObs.hasRegressed && (tokensDropped || oldestDropped)
	acceptedRollover := rawRollover && d.rolloverArmed

	progressReset := false
	switch {
	case completedIncreased:
		d.lastCompletedRequests = activity.CompletedRequests
		d.setGeneratedTokenWatermarkLocked(activity.TotalGeneratedTokens, currentGenerating, generatingComplete)
		d.lastOldestActiveSeconds = curExecOldest
		d.highestPhaseStage = stage
		d.rolloverArmed = true
		d.handoffRebaseUsed = false
		d.handoffRearmBlocked = false
		d.preRolloverTokens = 0
		d.postRolloverMonotoneIncreases = 0
		progressReset = true

	case tokensIncreased:
		if tokensDropped {
			if d.rolloverArmed {
				d.rolloverArmed = false
				d.preRolloverTokens = d.lastGeneratedTokens
				if !overflowTruncated && d.consumePrefillHandoffLocked(prevSeq, currentPrefill) {
					d.handoffRearmBlocked = true
				}
			} else {
				if d.lastGeneratedTokens > d.preRolloverTokens {
					d.preRolloverTokens = d.lastGeneratedTokens
				}
				if !overflowTruncated {
					_ = d.consumePrefillHandoffLocked(prevSeq, currentPrefill)
				}
				d.handoffRearmBlocked = true
			}
			d.postRolloverMonotoneIncreases = 0
			d.setGeneratedTokenWatermarkLocked(activity.TotalGeneratedTokens, currentGenerating, generatingComplete)
		} else {
			prevTokens := d.lastGeneratedTokens
			d.setGeneratedTokenWatermarkLocked(activity.TotalGeneratedTokens, currentGenerating, generatingComplete)
			if !d.rolloverArmed {
				if activity.TotalGeneratedTokens > d.preRolloverTokens {
					d.rolloverArmed = true
					d.handoffRebaseUsed = false
					d.handoffRearmBlocked = false
					d.preRolloverTokens = 0
					d.postRolloverMonotoneIncreases = 0
				} else {
					if prevTokens == 0 && d.preRolloverTokens > 0 && !overflowTruncated && d.consumePrefillHandoffLocked(prevSeq, currentPrefill) {
						d.handoffRearmBlocked = true
					}
					if !prefillHasRegressed && !genObs.hasRegressed {
						d.postRolloverMonotoneIncreases++
						if !d.handoffRearmBlocked && d.postRolloverMonotoneIncreases >= 2 && activity.TotalGeneratedTokens < d.preRolloverTokens {
							d.rolloverArmed = true
							d.handoffRebaseUsed = false
							d.preRolloverTokens = 0
							d.postRolloverMonotoneIncreases = 0
						}
					}
				}
			}
		}
		if d.rolloverArmed {
			if curExecOldest > 0 {
				d.lastOldestActiveSeconds = curExecOldest
			}
		} else if curExecOldest > d.lastOldestActiveSeconds {
			d.lastOldestActiveSeconds = curExecOldest
		}
		d.highestPhaseStage = stage
		progressReset = true

	case prefillAdvanced:
		if tokensDropped {
			if d.rolloverArmed {
				d.rolloverArmed = false
				d.preRolloverTokens = d.lastGeneratedTokens
				if !overflowTruncated && d.consumePrefillHandoffLocked(prevSeq, currentPrefill) {
					d.handoffRearmBlocked = true
				}
			} else {
				if d.lastGeneratedTokens > d.preRolloverTokens {
					d.preRolloverTokens = d.lastGeneratedTokens
				}
				if !overflowTruncated {
					_ = d.consumePrefillHandoffLocked(prevSeq, currentPrefill)
				}
				d.handoffRearmBlocked = true
			}
			// Never carry a prior monotone increase streak across a token drop,
			// and rebase lastGeneratedTokens to the current count without
			// granting a fresh rollover arm so a prefilling request entering
			// generation after consecutive sibling exits is tracked cleanly.
			d.postRolloverMonotoneIncreases = 0
			d.setGeneratedTokenWatermarkLocked(activity.TotalGeneratedTokens, currentGenerating, generatingComplete)
		} else if !d.rolloverArmed &&
			d.lastGeneratedTokens == 0 && d.preRolloverTokens > 0 &&
			!overflowTruncated &&
			d.consumePrefillHandoffLocked(prevSeq, currentPrefill) {
			// Consume a disarmed zero-token prefill handoff even when an
			// unrelated sibling prefill entry advances on the same poll.
			d.handoffRearmBlocked = true
		}
		if d.rolloverArmed && curExecOldest > 0 {
			d.lastOldestActiveSeconds = curExecOldest
		} else if curExecOldest > d.lastOldestActiveSeconds {
			d.lastOldestActiveSeconds = curExecOldest
		}
		d.highestPhaseStage = stage
		progressReset = true

	case acceptedRollover:
		d.rolloverArmed = false
		d.preRolloverTokens = d.lastGeneratedTokens
		d.postRolloverMonotoneIncreases = 0
		d.setGeneratedTokenWatermarkLocked(activity.TotalGeneratedTokens, currentGenerating, generatingComplete)
		d.lastOldestActiveSeconds = curExecOldest
		d.highestPhaseStage = stage
		if d.preRolloverTokens > 0 && !overflowTruncated && d.consumePrefillHandoffLocked(prevSeq, currentPrefill) {
			d.handoffRearmBlocked = true
		}
		progressReset = true

	default:
		if rawRollover || oldestDropped || activity.TotalGeneratedTokens < d.lastGeneratedTokens {
			// Rejected drop while disarmed (or regression / waiting-only drop):
			// preserve token and age high-water marks so jumping back up cannot
			// trigger a spurious increase, and clear any monotone streak.
			d.postRolloverMonotoneIncreases = 0
		}
		// Confirmed per-ID generating handoff (one-shot per disarmed window): a
		// brand-new generating request_id appeared with generated_tokens > 0 after
		// a prior non-regressed generating ID exited on the previous poll and
		// total tokens dropped. Rebase lastGeneratedTokens and reset timer without
		// re-arming rollover or allowing monotone re-arm below preRolloverTokens.
		if !waitingOnly && !d.rolloverArmed && !d.handoffRebaseUsed &&
			!prefillHasRegressed && !genObs.hasRegressed &&
			tokensDropped && genObs.newPositive && genObs.exitedPrevNonRegressed {
			if d.lastGeneratedTokens > d.preRolloverTokens {
				d.preRolloverTokens = d.lastGeneratedTokens
			}
			d.handoffRebaseUsed = true
			d.handoffRearmBlocked = true
			d.setGeneratedTokenWatermarkLocked(activity.TotalGeneratedTokens, currentGenerating, generatingComplete)
			d.postRolloverMonotoneIncreases = 0
			d.highestPhaseStage = stage
			progressReset = true
		} else if !waitingOnly && !d.rolloverArmed && !d.handoffRebaseUsed &&
			!prefillHasRegressed && !genObs.hasRegressed &&
			(activity.GeneratingRequests > 0 || activity.TotalGeneratedTokens > 0) &&
			activity.TotalGeneratedTokens < d.lastGeneratedTokens &&
			!overflowTruncated &&
			d.consumePrefillHandoffLocked(prevSeq, currentPrefill) {
			// One-shot prefill-to-generating handoff rebase while rollover is
			// disarmed: if a previously active non-regressed prefill ID exits
			// prefill while execution continues below the stale sibling token
			// watermark, rebase lastGeneratedTokens once without re-arming rollover
			// or resetting the stall timer so actual new generation tokens advance.
			if d.lastGeneratedTokens > d.preRolloverTokens {
				d.preRolloverTokens = d.lastGeneratedTokens
			}
			d.handoffRebaseUsed = true
			d.handoffRearmBlocked = true
			d.setGeneratedTokenWatermarkLocked(activity.TotalGeneratedTokens, currentGenerating, generatingComplete)
			d.postRolloverMonotoneIncreases = 0
		} else if !d.rolloverArmed &&
			d.lastGeneratedTokens == 0 && d.preRolloverTokens > 0 &&
			!overflowTruncated &&
			d.consumePrefillHandoffLocked(prevSeq, currentPrefill) {
			d.handoffRearmBlocked = true
		}
		if curExecOldest > d.lastOldestActiveSeconds {
			d.lastOldestActiveSeconds = curExecOldest
		}
		// Monotonic forward phase-stage ratchet (waiting=0 -> prefilling=1 ->
		// generating=2): each higher stage resets the timer at most once per
		// active window until token emission, completion, or an accepted rollover
		// resets the window.
		if stage > d.highestPhaseStage {
			d.highestPhaseStage = stage
			progressReset = true
		}
	}

	if hasIdleAge {
		// Explicit executing-request idle age takes precedence over aggregate
		// token/phase counters so healthy concurrent traffic cannot mask a
		// wedged sibling request. Sync the clock so subsequent polls without
		// last_activity_age_seconds continue seamlessly from reportedIdle.
		d.stalledElapsed = reportedIdle
		d.syncClockLocked(now)
		return reportedIdle >= stallTimeout, reportedIdle
	}

	if progressReset {
		d.resetTimerLocked(now)
		return false, 0
	}

	d.advanceClockLocked(now)
	return d.stalledElapsed >= stallTimeout, d.stalledElapsed
}

// Reset clears accumulated stall state.
func (d *OMLXStallDetector) Reset() {
	if d == nil {
		return
	}
	d.mu.Lock()
	d.resetLocked()
	d.mu.Unlock()
}

// OMLXTelemetryClient reads sanitized health, activity, and stats telemetry
// from a loopback oMLX instance without exposing raw admin payloads or keys.
type OMLXTelemetryClient struct {
	baseURL  string
	apiKey   string
	client   *http.Client
	timeout  time.Duration
	now      func() time.Time
	detector *OMLXStallDetector
}

var errOMLXAdminNotSupported = errors.New("omlx admin endpoint not supported")

// NewOMLXTelemetryClient constructs a loopback-only oMLX telemetry client.
func NewOMLXTelemetryClient(opts OMLXTelemetryOptions) (*OMLXTelemetryClient, error) {
	normalized := validatedLoopbackURL(opts.BaseURL)
	if normalized == "" {
		return nil, errors.New("omlx telemetry requires a loopback HTTP URL with an explicit port")
	}
	normalized = strings.TrimSuffix(normalized, "/v1")
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = defaultOMLXTelemetryTimeout
	}
	httpClient := wrapDirectLoopbackHTTPClient(opts.HTTPClient, timeout)
	nowFunc := opts.Now
	if nowFunc == nil {
		nowFunc = time.Now
	}
	return &OMLXTelemetryClient{
		baseURL:  normalized,
		apiKey:   strings.TrimSpace(opts.APIKey),
		client:   httpClient,
		timeout:  timeout,
		now:      nowFunc,
		detector: NewOMLXStallDetector(opts.StallTimeout),
	}, nil
}

// BaseURL returns the normalized loopback root URL without trailing slash or /v1.
func (c *OMLXTelemetryClient) BaseURL() string {
	if c == nil {
		return ""
	}
	return c.baseURL
}

// FetchStatus retrieves and sanitizes GET /api/status from oMLX, which carries
// custom_kernels, ane_prefill, models_loaded, and aggregate TPS/cache metrics.
// Note: when oMLX v0.8.5 is launched with --api-key, /api/status also requires
// Authorization: Bearer <key> (attached automatically by getLoopback); callers
// tolerate HTTP 401 cleanly when unauthenticated.
func (c *OMLXTelemetryClient) FetchStatus(ctx context.Context) (OMLXStatsSnapshot, error) {
	if c == nil {
		return OMLXStatsSnapshot{}, errors.New("omlx telemetry client is nil")
	}
	body, statusCode, err := c.getLoopback(ctx, c.baseURL+"/api/status")
	if err != nil {
		return OMLXStatsSnapshot{}, err
	}
	if statusCode == http.StatusNotFound || statusCode == http.StatusNotImplemented {
		return OMLXStatsSnapshot{}, errOMLXAdminNotSupported
	}
	if statusCode != http.StatusOK {
		return OMLXStatsSnapshot{}, fmt.Errorf("omlx status request returned HTTP %d", statusCode)
	}
	return decodeOMLXStats(body, c.now().UTC())
}

// FetchStats retrieves and sanitizes GET /admin/api/stats from oMLX, falling
// back to GET /api/status when admin auth is unavailable (CD-01) and enriching
// custom_kernels / ane_prefill from GET /api/status when absent in /admin/api/stats (CD-04).
func (c *OMLXTelemetryClient) FetchStats(ctx context.Context) (OMLXStatsSnapshot, error) {
	if c == nil {
		return OMLXStatsSnapshot{}, errors.New("omlx telemetry client is nil")
	}
	body, statusCode, err := c.getLoopback(ctx, c.baseURL+"/admin/api/stats")
	if err != nil {
		return OMLXStatsSnapshot{}, err
	}
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden ||
		statusCode == http.StatusNotFound || statusCode == http.StatusNotImplemented {
		if statusSnap, statusErr := c.FetchStatus(ctx); statusErr == nil {
			return statusSnap, nil
		}
		if statusCode == http.StatusNotFound || statusCode == http.StatusNotImplemented {
			return OMLXStatsSnapshot{}, errOMLXAdminNotSupported
		}
		return OMLXStatsSnapshot{}, fmt.Errorf("omlx stats request returned HTTP %d", statusCode)
	}
	if statusCode != http.StatusOK {
		return OMLXStatsSnapshot{}, fmt.Errorf("omlx stats request returned HTTP %d", statusCode)
	}
	snap, err := decodeOMLXStats(body, c.now().UTC())
	if err != nil {
		return OMLXStatsSnapshot{}, err
	}
	if snap.NativeKernelActive == nil || snap.ANEPrefillAvailable == nil || snap.CustomKernelsTotal == 0 {
		if statusSnap, statusErr := c.FetchStatus(ctx); statusErr == nil {
			mergeOMLXStatusIntoStats(&snap, statusSnap)
		}
	}
	return snap, nil
}

func mergeOMLXStatusIntoStats(dst *OMLXStatsSnapshot, statusSnap OMLXStatsSnapshot) {
	if dst == nil {
		return
	}
	if dst.NativeKernelActive == nil && statusSnap.NativeKernelActive != nil {
		v := *statusSnap.NativeKernelActive
		dst.NativeKernelActive = &v
	}
	if dst.CustomKernelsTotal == 0 && statusSnap.CustomKernelsTotal > 0 {
		dst.CustomKernelsAvailable = statusSnap.CustomKernelsAvailable
		dst.CustomKernelsTotal = statusSnap.CustomKernelsTotal
	}
	if dst.ANEPrefillAvailable == nil && statusSnap.ANEPrefillAvailable != nil {
		v := *statusSnap.ANEPrefillAvailable
		dst.ANEPrefillAvailable = &v
	}
	if dst.ANEPrefillEnabled == nil && statusSnap.ANEPrefillEnabled != nil {
		v := *statusSnap.ANEPrefillEnabled
		dst.ANEPrefillEnabled = &v
	}
	if dst.NativeINT8NAXSupported == nil && statusSnap.NativeINT8NAXSupported != nil {
		v := *statusSnap.NativeINT8NAXSupported
		dst.NativeINT8NAXSupported = &v
	}
	if dst.Version == "" && statusSnap.Version != "" {
		dst.Version = statusSnap.Version
	}
	if dst.LoadedModelCount == 0 && statusSnap.LoadedModelCount > 0 {
		dst.LoadedModelCount = statusSnap.LoadedModelCount
	}
	if dst.CacheEfficiency == 0 && statusSnap.CacheEfficiency > 0 {
		dst.CacheEfficiency = statusSnap.CacheEfficiency
	}
	if dst.AvgPrefillTPS == 0 && statusSnap.AvgPrefillTPS > 0 {
		dst.AvgPrefillTPS = statusSnap.AvgPrefillTPS
	}
	if dst.AvgGenerationTPS == 0 && statusSnap.AvgGenerationTPS > 0 {
		dst.AvgGenerationTPS = statusSnap.AvgGenerationTPS
	}
	if dst.HotCacheUsedBytes == 0 && statusSnap.HotCacheUsedBytes > 0 {
		dst.HotCacheUsedBytes = statusSnap.HotCacheUsedBytes
	}
	if dst.HotCacheMaxBytes == 0 && statusSnap.HotCacheMaxBytes > 0 {
		dst.HotCacheMaxBytes = statusSnap.HotCacheMaxBytes
	}
	if dst.PagedSSDCacheUsedBytes == 0 && statusSnap.PagedSSDCacheUsedBytes > 0 {
		dst.PagedSSDCacheUsedBytes = statusSnap.PagedSSDCacheUsedBytes
	}
	if dst.PagedSSDCacheMaxBytes == 0 && statusSnap.PagedSSDCacheMaxBytes > 0 {
		dst.PagedSSDCacheMaxBytes = statusSnap.PagedSSDCacheMaxBytes
	}
	if dst.MemoryGuardMode == "" && statusSnap.MemoryGuardMode != "" {
		dst.MemoryGuardMode = statusSnap.MemoryGuardMode
	}
	if dst.MemoryGuardGB == 0 && statusSnap.MemoryGuardGB > 0 {
		dst.MemoryGuardGB = statusSnap.MemoryGuardGB
	}
}

// FetchActivity retrieves and sanitizes GET /admin/api/activity from oMLX.
func (c *OMLXTelemetryClient) FetchActivity(ctx context.Context) (OMLXActivitySnapshot, error) {
	if c == nil {
		return OMLXActivitySnapshot{}, errors.New("omlx telemetry client is nil")
	}
	body, statusCode, err := c.getLoopback(ctx, c.baseURL+"/admin/api/activity")
	if err != nil {
		return OMLXActivitySnapshot{}, err
	}
	if statusCode == http.StatusNotFound || statusCode == http.StatusNotImplemented {
		return OMLXActivitySnapshot{}, errOMLXAdminNotSupported
	}
	if statusCode != http.StatusOK {
		return OMLXActivitySnapshot{}, &omlxHTTPStatusError{op: "activity request", statusCode: statusCode}
	}
	return decodeOMLXActivity(body, c.now().UTC())
}

// IsOMLXAdminPermanentError reports whether err indicates an unsupported or
// unauthorized oMLX admin endpoint (HTTP 401/403/404/405/501) so polling loops
// stop cleanly without log or network spam on older or external instances.
func IsOMLXAdminPermanentError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, errOMLXAdminNotSupported) {
		return true
	}
	var statusErr *omlxHTTPStatusError
	if !errors.As(err, &statusErr) {
		return false
	}
	switch statusErr.statusCode {
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented:
		return true
	default:
		return false
	}
}

// AssessHealth runs a two-level health probe: GET /health followed by secondary
// stall detection via GET /admin/api/activity. If /admin/api/activity is absent
// (HTTP 404/501), /health 200 remains authoritative; if activity indicates a
// stalled inference loop, AssessHealth reports Healthy=false and Stalled=true.
func (c *OMLXTelemetryClient) AssessHealth(ctx context.Context) OMLXHealthAssessment {
	rawNow := time.Now()
	if c != nil && c.now != nil {
		rawNow = c.now()
	}
	observedAt := rawNow.UTC()
	if c == nil {
		return OMLXHealthAssessment{
			Healthy:    false,
			Reason:     OMLXHealthReasonInvalidEndpoint,
			ObservedAt: observedAt,
		}
	}
	_, statusCode, err := c.getLoopback(ctx, c.baseURL+"/health")
	if err != nil {
		c.detector.Reset()
		return OMLXHealthAssessment{
			Healthy:    false,
			Reason:     OMLXHealthReasonUnreachable,
			ObservedAt: observedAt,
		}
	}
	if statusCode != http.StatusOK {
		c.detector.Reset()
		return OMLXHealthAssessment{
			Healthy:    false,
			Reason:     OMLXHealthReasonHTTPError,
			ObservedAt: observedAt,
		}
	}

	assessment := OMLXHealthAssessment{
		Healthy:          true,
		HealthEndpointOK: true,
		Reason:           OMLXHealthReasonOK,
		ObservedAt:       observedAt,
	}

	activity, actErr := c.FetchActivity(ctx)
	if actErr == nil {
		assessment.ActivityChecked = true
		assessment.Activity = &activity
		stalled, stallDur := c.detector.Observe(activity, rawNow)
		if stalled {
			assessment.Healthy = false
			assessment.Stalled = true
			assessment.StallDuration = stallDur
			assessment.Reason = OMLXHealthReasonActivityStalled
		}
	}
	return assessment
}

// ResetStallDetector clears the internal stall watermark.
func (c *OMLXTelemetryClient) ResetStallDetector() {
	if c != nil && c.detector != nil {
		c.detector.Reset()
	}
}

func (c *OMLXTelemetryClient) getLoopback(ctx context.Context, rawURL string) ([]byte, int, error) {
	if validatedLoopbackURL(rawURL) == "" {
		return nil, 0, errors.New("refusing non-loopback omlx telemetry request")
	}
	reqCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, 0, errors.New("failed to construct omlx telemetry request")
	}
	if c.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.apiKey)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := c.client.Do(req)
	if err != nil {
		// Never wrap raw transport error strings that might echo credentials or headers.
		return nil, 0, errors.New("omlx telemetry endpoint unreachable")
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOMLXAdminResponseBytes+1))
	if err != nil {
		return nil, resp.StatusCode, errors.New("failed reading omlx telemetry response")
	}
	if len(body) > maxOMLXAdminResponseBytes {
		return nil, resp.StatusCode, errors.New("omlx telemetry response exceeded size cap")
	}
	return body, resp.StatusCode, nil
}

func decodeOMLXStats(body []byte, now time.Time) (OMLXStatsSnapshot, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return OMLXStatsSnapshot{}, errors.New("invalid omlx stats payload")
	}
	var raw struct {
		Version             string          `json:"version"`
		CacheEfficiency     *float64        `json:"cache_efficiency"`
		CacheHitRatio       *float64        `json:"cache_hit_ratio"`
		AvgPrefillTPS       *float64        `json:"avg_prefill_tps"`
		AvgGenerationTPS    *float64        `json:"avg_generation_tps"`
		PreflightRejections *float64        `json:"preflight_rejections"`
		LoadedModels        json.RawMessage `json:"loaded_models"`
		LoadedModelCount    *int            `json:"loaded_model_count"`
		ModelsLoaded        *int            `json:"models_loaded"`
		ActiveModels        *struct {
			Models []json.RawMessage `json:"models"`
		} `json:"active_models"`
		NativeKernelStatus *struct {
			Available *bool `json:"available"`
			Enabled   *bool `json:"enabled"`
		} `json:"native_kernel_status"`
		CustomKernels map[string]struct {
			Available *bool `json:"available"`
		} `json:"custom_kernels"`
		ANEPrefill *struct {
			PatchAvailable *bool `json:"patch_available"`
			Enabled        *bool `json:"enabled"`
		} `json:"ane_prefill"`
		Qwen35ANEPrefillEnabled *bool `json:"qwen35_ane_prefill_enabled"`
		NAXSupported            *bool `json:"nax_supported"`
		INT8NAXSupported        *bool `json:"int8_nax_supported"`
		NativeINT8Supported     *bool `json:"native_int8_supported"`
		A8PrefillSupported      *bool `json:"a8_prefill_supported"`
		INT8NAX                 *bool `json:"int8_nax"`
		Hardware                *struct {
			NAX                 *bool `json:"nax"`
			NAXSupported        *bool `json:"nax_supported"`
			INT8NAX             *bool `json:"int8_nax"`
			INT8NAXSupported    *bool `json:"int8_nax_supported"`
			NativeINT8          *bool `json:"native_int8"`
			NativeINT8Supported *bool `json:"native_int8_supported"`
			A8PrefillSupported  *bool `json:"a8_prefill_supported"`
		} `json:"hardware"`
		Capabilities *struct {
			NAX                 *bool `json:"nax"`
			NAXSupported        *bool `json:"nax_supported"`
			INT8NAX             *bool `json:"int8_nax"`
			INT8NAXSupported    *bool `json:"int8_nax_supported"`
			NativeINT8          *bool `json:"native_int8"`
			NativeINT8Supported *bool `json:"native_int8_supported"`
			A8PrefillSupported  *bool `json:"a8_prefill_supported"`
		} `json:"capabilities"`
		Metal *struct {
			NAX                 *bool `json:"nax"`
			NAXSupported        *bool `json:"nax_supported"`
			INT8NAX             *bool `json:"int8_nax"`
			INT8NAXSupported    *bool `json:"int8_nax_supported"`
			NativeINT8          *bool `json:"native_int8"`
			NativeINT8Supported *bool `json:"native_int8_supported"`
			A8PrefillSupported  *bool `json:"a8_prefill_supported"`
		} `json:"metal"`
		HotCacheUsedBytes      json.RawMessage `json:"hot_cache_used_bytes"`
		HotCacheUsed           json.RawMessage `json:"hot_cache_used"`
		HotCacheSize           json.RawMessage `json:"hot_cache_size"`
		HotCacheMaxBytes       json.RawMessage `json:"hot_cache_max_bytes"`
		HotCacheMaxSize        json.RawMessage `json:"hot_cache_max_size"`
		PagedSSDCacheUsedBytes json.RawMessage `json:"paged_ssd_cache_used_bytes"`
		PagedSSDCacheUsed      json.RawMessage `json:"paged_ssd_cache_used"`
		SSDCacheUsedBytes      json.RawMessage `json:"ssd_cache_used_bytes"`
		PagedSSDCacheMaxBytes  json.RawMessage `json:"paged_ssd_cache_max_bytes"`
		PagedSSDCacheMaxSize   json.RawMessage `json:"paged_ssd_cache_max_size"`
		SSDCacheMaxBytes       json.RawMessage `json:"ssd_cache_max_bytes"`
		MemoryGuardMode        string          `json:"memory_guard_mode"`
		MemoryGuardGB          *int            `json:"memory_guard_gb"`
		Cache                  *struct {
			HotUsedBytes      json.RawMessage `json:"hot_used_bytes"`
			HotMaxBytes       json.RawMessage `json:"hot_max_bytes"`
			HotCacheUsedBytes json.RawMessage `json:"hot_cache_used_bytes"`
			HotCacheMaxSize   json.RawMessage `json:"hot_cache_max_size"`
			SSDUsedBytes      json.RawMessage `json:"ssd_used_bytes"`
			SSDMaxBytes       json.RawMessage `json:"ssd_max_bytes"`
			PagedSSDUsedBytes json.RawMessage `json:"paged_ssd_cache_used_bytes"`
			PagedSSDMaxSize   json.RawMessage `json:"paged_ssd_cache_max_size"`
		} `json:"cache"`
	}
	if err := json.Unmarshal(trimmed, &raw); err != nil {
		return OMLXStatsSnapshot{}, errors.New("invalid omlx stats payload")
	}
	snap := OMLXStatsSnapshot{
		Version:    clip(strings.TrimSpace(raw.Version), 64),
		ObservedAt: now,
	}
	if raw.CacheEfficiency != nil {
		snap.CacheEfficiency = clampUnitFloat(*raw.CacheEfficiency)
	} else if raw.CacheHitRatio != nil {
		snap.CacheEfficiency = clampUnitFloat(*raw.CacheHitRatio)
	}
	if raw.AvgPrefillTPS != nil {
		snap.AvgPrefillTPS = sanitizeNonNegativeFloat(*raw.AvgPrefillTPS)
	}
	if raw.AvgGenerationTPS != nil {
		snap.AvgGenerationTPS = sanitizeNonNegativeFloat(*raw.AvgGenerationTPS)
	}
	if raw.PreflightRejections != nil && !math.IsNaN(*raw.PreflightRejections) && !math.IsInf(*raw.PreflightRejections, 0) && *raw.PreflightRejections > 0 {
		snap.PreflightRejections = uint64(*raw.PreflightRejections)
	}
	if raw.LoadedModelCount != nil && *raw.LoadedModelCount >= 0 {
		snap.LoadedModelCount = *raw.LoadedModelCount
	} else if raw.ModelsLoaded != nil && *raw.ModelsLoaded >= 0 {
		snap.LoadedModelCount = *raw.ModelsLoaded
	} else if len(bytes.TrimSpace(raw.LoadedModels)) > 0 {
		var loadedInt int
		if err := json.Unmarshal(raw.LoadedModels, &loadedInt); err == nil && loadedInt >= 0 {
			snap.LoadedModelCount = loadedInt
		} else {
			var loadedList []json.RawMessage
			if err := json.Unmarshal(raw.LoadedModels, &loadedList); err == nil {
				snap.LoadedModelCount = len(loadedList)
			}
		}
	}
	if snap.LoadedModelCount == 0 && raw.ActiveModels != nil && len(raw.ActiveModels.Models) > 0 {
		snap.LoadedModelCount = len(raw.ActiveModels.Models)
	}
	if raw.NativeKernelStatus != nil {
		if raw.NativeKernelStatus.Enabled != nil {
			v := *raw.NativeKernelStatus.Enabled
			snap.NativeKernelActive = &v
		} else if raw.NativeKernelStatus.Available != nil {
			v := *raw.NativeKernelStatus.Available
			snap.NativeKernelActive = &v
		}
	}
	if len(raw.CustomKernels) > 0 {
		total := len(raw.CustomKernels)
		avail := 0
		for name, k := range raw.CustomKernels {
			if k.Available != nil && *k.Available {
				avail++
			}
			if k.Available != nil && isOMLXINT8NAXKernelKey(name) {
				v := *k.Available
				if snap.NativeINT8NAXSupported == nil || v {
					snap.NativeINT8NAXSupported = &v
				}
			}
		}
		snap.CustomKernelsTotal = total
		snap.CustomKernelsAvailable = avail
		if snap.NativeKernelActive == nil {
			v := avail > 0
			snap.NativeKernelActive = &v
		}
	}
	if raw.ANEPrefill != nil {
		if raw.ANEPrefill.PatchAvailable != nil {
			v := *raw.ANEPrefill.PatchAvailable
			snap.ANEPrefillAvailable = &v
		}
		if raw.ANEPrefill.Enabled != nil {
			v := *raw.ANEPrefill.Enabled
			snap.ANEPrefillEnabled = &v
		}
	}
	if raw.Qwen35ANEPrefillEnabled != nil {
		v := *raw.Qwen35ANEPrefillEnabled
		snap.ANEPrefillEnabled = &v
	}
	for _, flag := range []*bool{
		raw.NAXSupported,
		raw.INT8NAXSupported,
		raw.NativeINT8Supported,
		raw.A8PrefillSupported,
		raw.INT8NAX,
	} {
		if flag != nil {
			v := *flag
			if snap.NativeINT8NAXSupported == nil || v {
				snap.NativeINT8NAXSupported = &v
			}
		}
	}
	for _, group := range []struct {
		nax, naxSup, int8NAX, int8NAXSup, nativeINT8, nativeINT8Sup, a8Sup *bool
	}{
		func() (out struct{ nax, naxSup, int8NAX, int8NAXSup, nativeINT8, nativeINT8Sup, a8Sup *bool }) {
			if raw.Hardware != nil {
				out.nax = raw.Hardware.NAX
				out.naxSup = raw.Hardware.NAXSupported
				out.int8NAX = raw.Hardware.INT8NAX
				out.int8NAXSup = raw.Hardware.INT8NAXSupported
				out.nativeINT8 = raw.Hardware.NativeINT8
				out.nativeINT8Sup = raw.Hardware.NativeINT8Supported
				out.a8Sup = raw.Hardware.A8PrefillSupported
			}
			return out
		}(),
		func() (out struct{ nax, naxSup, int8NAX, int8NAXSup, nativeINT8, nativeINT8Sup, a8Sup *bool }) {
			if raw.Capabilities != nil {
				out.nax = raw.Capabilities.NAX
				out.naxSup = raw.Capabilities.NAXSupported
				out.int8NAX = raw.Capabilities.INT8NAX
				out.int8NAXSup = raw.Capabilities.INT8NAXSupported
				out.nativeINT8 = raw.Capabilities.NativeINT8
				out.nativeINT8Sup = raw.Capabilities.NativeINT8Supported
				out.a8Sup = raw.Capabilities.A8PrefillSupported
			}
			return out
		}(),
		func() (out struct{ nax, naxSup, int8NAX, int8NAXSup, nativeINT8, nativeINT8Sup, a8Sup *bool }) {
			if raw.Metal != nil {
				out.nax = raw.Metal.NAX
				out.naxSup = raw.Metal.NAXSupported
				out.int8NAX = raw.Metal.INT8NAX
				out.int8NAXSup = raw.Metal.INT8NAXSupported
				out.nativeINT8 = raw.Metal.NativeINT8
				out.nativeINT8Sup = raw.Metal.NativeINT8Supported
				out.a8Sup = raw.Metal.A8PrefillSupported
			}
			return out
		}(),
	} {
		for _, flag := range []*bool{group.nax, group.naxSup, group.int8NAX, group.int8NAXSup, group.nativeINT8, group.nativeINT8Sup, group.a8Sup} {
			if flag != nil {
				v := *flag
				if snap.NativeINT8NAXSupported == nil || v {
					snap.NativeINT8NAXSupported = &v
				}
			}
		}
	}
	snap.HotCacheUsedBytes = firstOMLXByteSize(raw.HotCacheUsedBytes, raw.HotCacheUsed, raw.HotCacheSize)
	snap.HotCacheMaxBytes = firstOMLXByteSize(raw.HotCacheMaxBytes, raw.HotCacheMaxSize)
	snap.PagedSSDCacheUsedBytes = firstOMLXByteSize(raw.PagedSSDCacheUsedBytes, raw.PagedSSDCacheUsed, raw.SSDCacheUsedBytes)
	snap.PagedSSDCacheMaxBytes = firstOMLXByteSize(raw.PagedSSDCacheMaxBytes, raw.PagedSSDCacheMaxSize, raw.SSDCacheMaxBytes)
	if raw.Cache != nil {
		if snap.HotCacheUsedBytes == 0 {
			snap.HotCacheUsedBytes = firstOMLXByteSize(raw.Cache.HotCacheUsedBytes, raw.Cache.HotUsedBytes)
		}
		if snap.HotCacheMaxBytes == 0 {
			snap.HotCacheMaxBytes = firstOMLXByteSize(raw.Cache.HotMaxBytes, raw.Cache.HotCacheMaxSize)
		}
		if snap.PagedSSDCacheUsedBytes == 0 {
			snap.PagedSSDCacheUsedBytes = firstOMLXByteSize(raw.Cache.PagedSSDUsedBytes, raw.Cache.SSDUsedBytes)
		}
		if snap.PagedSSDCacheMaxBytes == 0 {
			snap.PagedSSDCacheMaxBytes = firstOMLXByteSize(raw.Cache.SSDMaxBytes, raw.Cache.PagedSSDMaxSize)
		}
	}
	if mode := strings.ToLower(strings.TrimSpace(raw.MemoryGuardMode)); mode != "" {
		snap.MemoryGuardMode = clip(mode, 32)
	}
	if raw.MemoryGuardGB != nil && *raw.MemoryGuardGB > 0 {
		snap.MemoryGuardGB = *raw.MemoryGuardGB
	}
	return snap, nil
}

// ParseByteSizeString parses compact human byte strings such as "1GB", "512MB",
// "32GiB", or raw decimal byte strings into unsigned byte counts.
func ParseByteSizeString(raw string) uint64 {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0
	}
	if n, err := strconv.ParseUint(s, 10, 64); err == nil {
		return n
	}
	upper := strings.ToUpper(s)
	suffixes := []struct {
		suffix string
		mult   float64
	}{
		{"TIB", float64(uint64(1) << 40)},
		{"TB", float64(uint64(1) << 40)},
		{"GIB", float64(uint64(1) << 30)},
		{"GB", float64(uint64(1) << 30)},
		{"MIB", float64(uint64(1) << 20)},
		{"MB", float64(uint64(1) << 20)},
		{"KIB", float64(uint64(1) << 10)},
		{"KB", float64(uint64(1) << 10)},
		{"B", 1},
	}
	for _, item := range suffixes {
		if strings.HasSuffix(upper, item.suffix) {
			numPart := strings.TrimSpace(upper[:len(upper)-len(item.suffix)])
			v, err := strconv.ParseFloat(numPart, 64)
			if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 {
				return 0
			}
			scaled := v * item.mult
			if scaled >= float64(math.MaxUint64) {
				return math.MaxUint64
			}
			return uint64(math.Round(scaled))
		}
	}
	return 0
}

func firstOMLXByteSize(candidates ...json.RawMessage) uint64 {
	for _, raw := range candidates {
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) == 0 || string(trimmed) == "null" {
			continue
		}
		var num float64
		if err := json.Unmarshal(trimmed, &num); err == nil {
			if !math.IsNaN(num) && !math.IsInf(num, 0) && num > 0 {
				if num >= float64(math.MaxUint64) {
					return math.MaxUint64
				}
				return uint64(num)
			}
			continue
		}
		var str string
		if err := json.Unmarshal(trimmed, &str); err == nil {
			if parsed := ParseByteSizeString(str); parsed > 0 {
				return parsed
			}
		}
	}
	return 0
}

type omlxActivityInFlightItem struct {
	RequestID              string   `json:"request_id"`
	ElapsedSeconds         *float64 `json:"elapsed_seconds"`
	DurationS              *float64 `json:"duration_s"`
	LastActivityAgeSeconds *float64 `json:"last_activity_age_seconds"`
	GeneratedTokens        *float64 `json:"generated_tokens"`
	Processed              *float64 `json:"processed"`
	ProcessedTokens        *float64 `json:"processed_tokens"`
	Total                  *float64 `json:"total"`
	TotalTokens            *float64 `json:"total_tokens"`
	Speed                  *float64 `json:"speed"`
	TokensPerSecond        *float64 `json:"tokens_per_second"`
	Phase                  string   `json:"phase"`
}

func isOMLXINT8NAXKernelKey(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" {
		return false
	}
	return lower == "nax" ||
		strings.Contains(lower, "int8_nax") ||
		strings.Contains(lower, "nax_int8") ||
		strings.Contains(lower, "a8_prefill") ||
		strings.Contains(lower, "int8_prefill") ||
		strings.Contains(lower, "native_int8")
}

func sanitizeOMLXPrefillEntry(modelID string, item omlxActivityInFlightItem) (OMLXPrefillEntry, bool) {
	reqID := strings.TrimSpace(item.RequestID)
	if !isValidOMLXRequestID(reqID) {
		return OMLXPrefillEntry{}, false
	}
	rawTotal := item.Total
	if rawTotal == nil {
		rawTotal = item.TotalTokens
	}
	rawProcessed := item.Processed
	if rawProcessed == nil {
		rawProcessed = item.ProcessedTokens
	}
	if rawTotal == nil || rawProcessed == nil {
		return OMLXPrefillEntry{}, false
	}
	totalVal := *rawTotal
	procVal := *rawProcessed
	if math.IsNaN(totalVal) || math.IsInf(totalVal, 0) || totalVal <= 0 || totalVal > float64(maxOMLXActivityTokenCount) {
		return OMLXPrefillEntry{}, false
	}
	if math.IsNaN(procVal) || math.IsInf(procVal, 0) || procVal < 0 || procVal > float64(maxOMLXActivityTokenCount) {
		return OMLXPrefillEntry{}, false
	}
	total := int64(totalVal)
	processed := int64(procVal)
	if total <= 0 {
		return OMLXPrefillEntry{}, false
	}
	if processed > total {
		processed = total
	}
	var speed float64
	if item.Speed != nil {
		speed = sanitizeNonNegativeFloat(*item.Speed)
	} else if item.TokensPerSecond != nil {
		speed = sanitizeNonNegativeFloat(*item.TokensPerSecond)
	}
	return OMLXPrefillEntry{
		RequestID: reqID,
		ModelID:   clip(strings.TrimSpace(modelID), 256),
		Processed: processed,
		Total:     total,
		Speed:     speed,
		Phase:     clip(strings.ToLower(strings.TrimSpace(item.Phase)), 32),
	}, true
}

type omlxFlatRequestKind int

const (
	omlxFlatRequestUnknown omlxFlatRequestKind = iota
	omlxFlatRequestWaiting
	omlxFlatRequestPrefilling
	omlxFlatRequestGenerating
)

// classifyOMLXFlatRequest inspects all populated status fields (state, status,
// phase) so any waiting/queued/pending indicator takes precedence over generic
// active/running labels and prevents waiting-queue ages from leaking into
// executing-request stall telemetry.
func classifyOMLXFlatRequest(state, status, phase string) (omlxFlatRequestKind, bool) {
	fields := [3]string{
		strings.ToLower(strings.TrimSpace(state)),
		strings.ToLower(strings.TrimSpace(status)),
		strings.ToLower(strings.TrimSpace(phase)),
	}
	for _, f := range fields {
		switch f {
		case "waiting", "queued", "pending":
			return omlxFlatRequestWaiting, false
		}
	}
	hasRunning := false
	for _, f := range fields {
		switch f {
		case "generating", "decoding", "streaming":
			return omlxFlatRequestGenerating, true
		case "prefilling", "prefill":
			return omlxFlatRequestPrefilling, true
		case "running":
			hasRunning = true
		}
	}
	if hasRunning {
		return omlxFlatRequestGenerating, true
	}
	return omlxFlatRequestUnknown, true
}

func decodeOMLXCountOrItems(raw json.RawMessage) (int, []omlxActivityInFlightItem, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return 0, nil, nil
	}
	if trimmed[0] == '[' {
		var items []omlxActivityInFlightItem
		if err := json.Unmarshal(trimmed, &items); err != nil {
			return 0, nil, err
		}
		return len(items), items, nil
	}
	var count int
	if err := json.Unmarshal(trimmed, &count); err != nil {
		return 0, nil, err
	}
	return max(count, 0), nil, nil
}

func sanitizeOMLXPrefillProcessedOnly(item omlxActivityInFlightItem) (string, int64, bool) {
	if item.Total != nil || item.TotalTokens != nil {
		return "", 0, false
	}
	reqID := strings.TrimSpace(item.RequestID)
	if !isValidOMLXRequestID(reqID) {
		return "", 0, false
	}
	rawProcessed := item.Processed
	if rawProcessed == nil {
		rawProcessed = item.ProcessedTokens
	}
	if rawProcessed == nil {
		return "", 0, false
	}
	procVal := *rawProcessed
	if math.IsNaN(procVal) || math.IsInf(procVal, 0) || procVal < 0 || procVal > float64(maxOMLXActivityTokenCount) {
		return "", 0, false
	}
	return reqID, int64(procVal), true
}

func decodeOMLXActivity(body []byte, now time.Time) (OMLXActivitySnapshot, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return OMLXActivitySnapshot{}, errors.New("invalid omlx activity payload")
	}
	var raw struct {
		Waiting                json.RawMessage `json:"waiting"`
		WaitingRequests        int             `json:"waiting_requests"`
		Queued                 json.RawMessage `json:"queued"`
		QueuedRequests         int             `json:"queued_requests"`
		Prefilling             json.RawMessage `json:"prefilling"`
		PrefillingRequests     int             `json:"prefilling_requests"`
		Generating             json.RawMessage `json:"generating"`
		GeneratingRequests     int             `json:"generating_requests"`
		Running                json.RawMessage `json:"running"`
		RunningRequests        int             `json:"running_requests"`
		ActiveRequests         int             `json:"active_requests"`
		OldestActiveSeconds    *float64        `json:"oldest_active_seconds"`
		LastActivityAgeSeconds *float64        `json:"last_activity_age_seconds"`
		CompletedRequests      *float64        `json:"completed_requests"`
		TotalGeneratedTokens   *float64        `json:"total_generated_tokens"`
		Requests               []struct {
			RequestID              string   `json:"request_id"`
			State                  string   `json:"state"`
			Status                 string   `json:"status"`
			Phase                  string   `json:"phase"`
			ElapsedSeconds         *float64 `json:"elapsed_seconds"`
			DurationS              *float64 `json:"duration_s"`
			LastActivityAgeSeconds *float64 `json:"last_activity_age_seconds"`
			Tokens                 *float64 `json:"generated_tokens"`
			Processed              *float64 `json:"processed"`
			ProcessedTokens        *float64 `json:"processed_tokens"`
			Total                  *float64 `json:"total"`
			TotalTokens            *float64 `json:"total_tokens"`
			Speed                  *float64 `json:"speed"`
			TokensPerSecond        *float64 `json:"tokens_per_second"`
		} `json:"requests"`
		ActiveModels *struct {
			Models []struct {
				ID              string                     `json:"id"`
				ActiveRequests  int                        `json:"active_requests"`
				WaitingRequests int                        `json:"waiting_requests"`
				QueuedRequests  int                        `json:"queued_requests"`
				Waiting         []omlxActivityInFlightItem `json:"waiting"`
				Queued          []omlxActivityInFlightItem `json:"queued"`
				Prefilling      []omlxActivityInFlightItem `json:"prefilling"`
				Generating      []omlxActivityInFlightItem `json:"generating"`
				Running         []omlxActivityInFlightItem `json:"running"`
			} `json:"models"`
			ModelMemoryUsed      *float64 `json:"model_memory_used"`
			ModelMemoryMax       *float64 `json:"model_memory_max"`
			TotalActiveRequests  int      `json:"total_active_requests"`
			TotalWaitingRequests int      `json:"total_waiting_requests"`
			MemoryPressure       *struct {
				CurrentBytes  *float64 `json:"current_bytes"`
				SoftBytes     *float64 `json:"soft_bytes"`
				HardBytes     *float64 `json:"hard_bytes"`
				PressureLevel string   `json:"pressure_level"`
			} `json:"memory_pressure"`
		} `json:"active_models"`
	}
	if err := json.Unmarshal(trimmed, &raw); err != nil {
		return OMLXActivitySnapshot{}, errors.New("invalid omlx activity payload")
	}

	topWaitingCount, topWaitingItems, err := decodeOMLXCountOrItems(raw.Waiting)
	if err != nil {
		return OMLXActivitySnapshot{}, errors.New("invalid omlx activity payload")
	}
	topQueuedCount, topQueuedItems, err := decodeOMLXCountOrItems(raw.Queued)
	if err != nil {
		return OMLXActivitySnapshot{}, errors.New("invalid omlx activity payload")
	}
	topPrefillingCount, topPrefillingItems, err := decodeOMLXCountOrItems(raw.Prefilling)
	if err != nil {
		return OMLXActivitySnapshot{}, errors.New("invalid omlx activity payload")
	}
	topGeneratingCount, topGeneratingItems, err := decodeOMLXCountOrItems(raw.Generating)
	if err != nil {
		return OMLXActivitySnapshot{}, errors.New("invalid omlx activity payload")
	}
	topRunningCount, topRunningItems, err := decodeOMLXCountOrItems(raw.Running)
	if err != nil {
		return OMLXActivitySnapshot{}, errors.New("invalid omlx activity payload")
	}

	topGenerating := max(topGeneratingCount, raw.GeneratingRequests, 0)
	if len(topGeneratingItems) > 0 || len(topRunningItems) > 0 {
		topGenerating = max(topGenerating, len(topGeneratingItems)+len(topRunningItems))
	} else if topGenerating == 0 {
		topGenerating = max(topRunningCount, raw.RunningRequests, 0)
	}
	snap := OMLXActivitySnapshot{
		WaitingRequests:    max(topWaitingCount, raw.WaitingRequests, topQueuedCount, raw.QueuedRequests, len(topWaitingItems)+len(topQueuedItems), 0),
		PrefillingRequests: max(topPrefillingCount, raw.PrefillingRequests, 0),
		GeneratingRequests: topGenerating,
		ObservedAt:         now,
	}
	var (
		hasExecIdleAge         bool
		maxExecIdleAge         float64
		hasTopIdleAge          bool
		topIdleAge             float64
		hasExecOldestAge       bool
		maxExecOldestAge       float64
		hasItemOldestAge       bool
		publicPrefillMax       map[string]int64
		allPrefillProcessed    map[string]int64
		allPrefillOrder        []string
		extraPrefillOrder      []string
		seenGenerating         map[string]uint64
		generatingOrder        []string
		generatingItemCount    int
		generatingTokensSum    uint64
		generatingUnidentified bool
	)
	recordExecIdleAge := func(rawVal *float64) {
		if rawVal == nil {
			return
		}
		v := *rawVal
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
			return
		}
		if !hasExecIdleAge || v > maxExecIdleAge {
			maxExecIdleAge = v
			hasExecIdleAge = true
		}
	}
	recordExecOldestAge := func(v float64) {
		if !hasExecOldestAge || v > maxExecOldestAge {
			maxExecOldestAge = v
			hasExecOldestAge = true
		}
	}
	observeItemAge := func(lastAge, elapsed, durationS *float64, executing bool) {
		// Record explicit last_activity_age_seconds and executing-request ages
		// separately from waiting-queue entries so a queued request waiting
		// behind a healthy generation never triggers a false stall or rollover.
		if lastAge != nil && !math.IsNaN(*lastAge) && !math.IsInf(*lastAge, 0) && *lastAge >= 0 {
			hasItemOldestAge = true
			if executing {
				recordExecIdleAge(lastAge)
				recordExecOldestAge(*lastAge)
			}
			if *lastAge > snap.OldestActiveSeconds {
				snap.OldestActiveSeconds = *lastAge
			}
			return
		}
		if elapsed != nil {
			v := sanitizeNonNegativeFloat(*elapsed)
			hasItemOldestAge = true
			if executing {
				recordExecOldestAge(v)
			}
			if v > snap.OldestActiveSeconds {
				snap.OldestActiveSeconds = v
			}
		}
		if durationS != nil {
			v := sanitizeNonNegativeFloat(*durationS)
			hasItemOldestAge = true
			if executing {
				recordExecOldestAge(v)
			}
			if v > snap.OldestActiveSeconds {
				snap.OldestActiveSeconds = v
			}
		}
	}
	recordPrefillEntry := func(modelID string, item omlxActivityInFlightItem) {
		var reqID string
		var processed int64
		if entry, ok := sanitizeOMLXPrefillEntry(modelID, item); ok {
			reqID = entry.RequestID
			processed = entry.Processed
			if len(snap.PrefillEntries) < maxOMLXPrefillEntries {
				snap.PrefillEntries = append(snap.PrefillEntries, entry)
				if publicPrefillMax == nil {
					publicPrefillMax = make(map[string]int64, 8)
				}
				if prev, exists := publicPrefillMax[reqID]; !exists || processed > prev {
					publicPrefillMax[reqID] = processed
				}
			}
		} else if id, proc, ok := sanitizeOMLXPrefillProcessedOnly(item); ok {
			reqID = id
			processed = proc
		} else {
			return
		}
		if allPrefillProcessed == nil {
			allPrefillProcessed = make(map[string]int64, 8)
		}
		if prev, exists := allPrefillProcessed[reqID]; exists {
			if processed > prev {
				allPrefillProcessed[reqID] = processed
			}
		} else {
			allPrefillProcessed[reqID] = processed
			allPrefillOrder = append(allPrefillOrder, reqID)
			if _, inPublic := publicPrefillMax[reqID]; !inPublic && len(extraPrefillOrder) < maxOMLXTrackedPrefillEntries {
				extraPrefillOrder = append(extraPrefillOrder, reqID)
			}
		}
	}
	recordGeneratingItem := func(reqID string, rawTokens *float64) {
		generatingItemCount++
		tok, tokOK := sanitizeOMLXTokenCount(rawTokens)
		if tokOK && tok > 0 {
			generatingTokensSum = addClampedUint64(generatingTokensSum, tok)
		}
		trimmedID := strings.TrimSpace(reqID)
		if !isValidOMLXRequestID(trimmedID) {
			generatingUnidentified = true
			return
		}
		if seenGenerating == nil {
			seenGenerating = make(map[string]uint64, 4)
		}
		if prev, exists := seenGenerating[trimmedID]; exists {
			if tok > prev {
				seenGenerating[trimmedID] = tok
			}
			return
		}
		if len(seenGenerating) >= maxOMLXTrackedGeneratingIDs {
			generatingUnidentified = true
			return
		}
		seenGenerating[trimmedID] = tok
		generatingOrder = append(generatingOrder, trimmedID)
	}

	if raw.OldestActiveSeconds != nil {
		snap.OldestActiveSeconds = sanitizeNonNegativeFloat(*raw.OldestActiveSeconds)
	}
	if raw.LastActivityAgeSeconds != nil {
		v := *raw.LastActivityAgeSeconds
		if !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 {
			hasTopIdleAge = true
			topIdleAge = v
			if raw.OldestActiveSeconds == nil && v > snap.OldestActiveSeconds {
				snap.OldestActiveSeconds = v
			}
		}
	}
	if raw.CompletedRequests != nil && !math.IsNaN(*raw.CompletedRequests) && !math.IsInf(*raw.CompletedRequests, 0) && *raw.CompletedRequests > 0 {
		snap.CompletedRequests = uint64(*raw.CompletedRequests)
	}
	if topTok, ok := sanitizeOMLXTokenCount(raw.TotalGeneratedTokens); ok && topTok > 0 {
		snap.TotalGeneratedTokens = topTok
	}

	// Top-level array buckets (flat queue schema). Waiting/queued items only
	// contribute to WaitingRequests and display ages, never to generated tokens
	// or active prefill/generating tracking.
	var topArrayTokens uint64
	for _, item := range topWaitingItems {
		observeItemAge(item.LastActivityAgeSeconds, item.ElapsedSeconds, item.DurationS, false)
	}
	for _, item := range topQueuedItems {
		observeItemAge(item.LastActivityAgeSeconds, item.ElapsedSeconds, item.DurationS, false)
	}
	for _, item := range topPrefillingItems {
		observeItemAge(item.LastActivityAgeSeconds, item.ElapsedSeconds, item.DurationS, true)
		recordPrefillEntry("", item)
		if tok, ok := sanitizeOMLXTokenCount(item.GeneratedTokens); ok && tok > 0 {
			topArrayTokens = addClampedUint64(topArrayTokens, tok)
			generatingUnidentified = true
		}
	}
	for _, item := range topGeneratingItems {
		observeItemAge(item.LastActivityAgeSeconds, item.ElapsedSeconds, item.DurationS, true)
		if tok, ok := sanitizeOMLXTokenCount(item.GeneratedTokens); ok && tok > 0 {
			topArrayTokens = addClampedUint64(topArrayTokens, tok)
		}
		recordGeneratingItem(item.RequestID, item.GeneratedTokens)
	}
	for _, item := range topRunningItems {
		observeItemAge(item.LastActivityAgeSeconds, item.ElapsedSeconds, item.DurationS, true)
		if tok, ok := sanitizeOMLXTokenCount(item.GeneratedTokens); ok && tok > 0 {
			topArrayTokens = addClampedUint64(topArrayTokens, tok)
		}
		recordGeneratingItem(item.RequestID, item.GeneratedTokens)
	}
	if snap.TotalGeneratedTokens == 0 && topArrayTokens > 0 {
		snap.TotalGeneratedTokens = topArrayTokens
	}

	var listTokens uint64
	if len(raw.Requests) > 0 {
		listWaiting, listPrefilling, listGenerating := 0, 0, 0
		for _, item := range raw.Requests {
			kind, executing := classifyOMLXFlatRequest(item.State, item.Status, item.Phase)
			switch kind {
			case omlxFlatRequestWaiting:
				listWaiting++
			case omlxFlatRequestPrefilling:
				listPrefilling++
			case omlxFlatRequestGenerating:
				listGenerating++
			}
			observeItemAge(item.LastActivityAgeSeconds, item.ElapsedSeconds, item.DurationS, executing)
			if !executing {
				continue
			}
			if tok, ok := sanitizeOMLXTokenCount(item.Tokens); ok && tok > 0 {
				listTokens = addClampedUint64(listTokens, tok)
			}
			switch kind {
			case omlxFlatRequestPrefilling:
				recordPrefillEntry("", omlxActivityInFlightItem{
					RequestID:       item.RequestID,
					Processed:       item.Processed,
					ProcessedTokens: item.ProcessedTokens,
					Total:           item.Total,
					TotalTokens:     item.TotalTokens,
					Speed:           item.Speed,
					TokensPerSecond: item.TokensPerSecond,
					Phase:           item.Phase,
				})
				if tok, ok := sanitizeOMLXTokenCount(item.Tokens); ok && tok > 0 {
					generatingUnidentified = true
				}
			case omlxFlatRequestGenerating:
				recordGeneratingItem(item.RequestID, item.Tokens)
			case omlxFlatRequestUnknown:
				if item.Tokens != nil || strings.TrimSpace(item.RequestID) != "" {
					recordGeneratingItem(item.RequestID, item.Tokens)
				}
			}
		}
		if snap.WaitingRequests == 0 {
			snap.WaitingRequests = listWaiting
		}
		if snap.PrefillingRequests == 0 {
			snap.PrefillingRequests = listPrefilling
		}
		if snap.GeneratingRequests == 0 {
			snap.GeneratingRequests = listGenerating
		}
		if snap.TotalGeneratedTokens == 0 && listTokens > 0 {
			snap.TotalGeneratedTokens = listTokens
		}
	}

	// Real oMLX v0.8.5 nested schema: {"active_models": {"models": [...], ...}} (CD-03).
	var nestedActive int
	if am := raw.ActiveModels; am != nil {
		var nestedWaiting, nestedPrefilling, nestedGenerating int
		var nestedTokens uint64
		for _, m := range am.Models {
			modelWaiting := max(m.WaitingRequests, len(m.Waiting), m.QueuedRequests, len(m.Queued), len(m.Waiting)+len(m.Queued))
			nestedWaiting += modelWaiting
			nestedPrefilling += len(m.Prefilling)
			nestedGenerating += len(m.Generating) + len(m.Running)
			modelActive := max(m.ActiveRequests, modelWaiting+len(m.Prefilling)+len(m.Generating)+len(m.Running))
			nestedActive += modelActive
			for _, item := range m.Waiting {
				observeItemAge(item.LastActivityAgeSeconds, item.ElapsedSeconds, item.DurationS, false)
			}
			for _, item := range m.Queued {
				observeItemAge(item.LastActivityAgeSeconds, item.ElapsedSeconds, item.DurationS, false)
			}
			for _, item := range m.Prefilling {
				observeItemAge(item.LastActivityAgeSeconds, item.ElapsedSeconds, item.DurationS, true)
				recordPrefillEntry(m.ID, item)
				if tok, ok := sanitizeOMLXTokenCount(item.GeneratedTokens); ok && tok > 0 {
					nestedTokens = addClampedUint64(nestedTokens, tok)
					generatingUnidentified = true
				}
			}
			for _, item := range m.Generating {
				observeItemAge(item.LastActivityAgeSeconds, item.ElapsedSeconds, item.DurationS, true)
				if tok, ok := sanitizeOMLXTokenCount(item.GeneratedTokens); ok && tok > 0 {
					nestedTokens = addClampedUint64(nestedTokens, tok)
				}
				recordGeneratingItem(item.RequestID, item.GeneratedTokens)
			}
			for _, item := range m.Running {
				observeItemAge(item.LastActivityAgeSeconds, item.ElapsedSeconds, item.DurationS, true)
				if tok, ok := sanitizeOMLXTokenCount(item.GeneratedTokens); ok && tok > 0 {
					nestedTokens = addClampedUint64(nestedTokens, tok)
				}
				recordGeneratingItem(item.RequestID, item.GeneratedTokens)
			}
		}
		if am.TotalWaitingRequests > nestedWaiting {
			nestedWaiting = am.TotalWaitingRequests
		}
		if am.TotalActiveRequests > nestedActive {
			nestedActive = am.TotalActiveRequests
		}
		if snap.WaitingRequests == 0 {
			snap.WaitingRequests = nestedWaiting
		}
		if snap.PrefillingRequests == 0 {
			snap.PrefillingRequests = nestedPrefilling
		}
		if snap.GeneratingRequests == 0 {
			snap.GeneratingRequests = nestedGenerating
		}
		if snap.TotalGeneratedTokens == 0 && nestedTokens > 0 {
			snap.TotalGeneratedTokens = nestedTokens
		}
		if am.ModelMemoryUsed != nil && !math.IsNaN(*am.ModelMemoryUsed) && !math.IsInf(*am.ModelMemoryUsed, 0) && *am.ModelMemoryUsed > 0 {
			snap.ModelMemoryUsed = uint64(*am.ModelMemoryUsed)
		}
		if am.ModelMemoryMax != nil && !math.IsNaN(*am.ModelMemoryMax) && !math.IsInf(*am.ModelMemoryMax, 0) && *am.ModelMemoryMax > 0 {
			snap.ModelMemoryMax = uint64(*am.ModelMemoryMax)
		}
		if am.MemoryPressure != nil {
			if am.MemoryPressure.CurrentBytes != nil && !math.IsNaN(*am.MemoryPressure.CurrentBytes) && !math.IsInf(*am.MemoryPressure.CurrentBytes, 0) && *am.MemoryPressure.CurrentBytes > 0 {
				if uint64(*am.MemoryPressure.CurrentBytes) > snap.ModelMemoryUsed {
					snap.ModelMemoryUsed = uint64(*am.MemoryPressure.CurrentBytes)
				}
			}
			if am.MemoryPressure.SoftBytes != nil && !math.IsNaN(*am.MemoryPressure.SoftBytes) && !math.IsInf(*am.MemoryPressure.SoftBytes, 0) && *am.MemoryPressure.SoftBytes > 0 {
				snap.MemorySoftBytes = uint64(*am.MemoryPressure.SoftBytes)
			}
			if am.MemoryPressure.HardBytes != nil && !math.IsNaN(*am.MemoryPressure.HardBytes) && !math.IsInf(*am.MemoryPressure.HardBytes, 0) && *am.MemoryPressure.HardBytes > 0 {
				snap.MemoryHardBytes = uint64(*am.MemoryPressure.HardBytes)
				if snap.ModelMemoryMax == 0 {
					snap.ModelMemoryMax = snap.MemoryHardBytes
				}
			}
			if level := strings.ToLower(strings.TrimSpace(am.MemoryPressure.PressureLevel)); level != "" {
				snap.MemoryPressureLevel = clip(level, 32)
			}
		}
	}

	if len(allPrefillProcessed) > 0 {
		snap.prefillAllCount, snap.prefillAllSetDigest, snap.prefillAllProcessedSum = summarizeOMLXPrefillMap(allPrefillProcessed)
		extraBudget := max(maxOMLXTrackedPrefillEntries-len(publicPrefillMax), 0)
		for _, reqID := range extraPrefillOrder {
			if len(snap.prefillExtraEntries) >= extraBudget {
				break
			}
			snap.prefillExtraEntries = append(snap.prefillExtraEntries, OMLXPrefillEntry{
				RequestID: reqID,
				Processed: allPrefillProcessed[reqID],
			})
		}
		if len(allPrefillProcessed) > maxOMLXTrackedPrefillEntries {
			trackedPrefillIDs := make(map[string]struct{}, len(publicPrefillMax)+len(snap.prefillExtraEntries))
			for reqID := range publicPrefillMax {
				trackedPrefillIDs[reqID] = struct{}{}
			}
			for _, entry := range snap.prefillExtraEntries {
				trackedPrefillIDs[entry.RequestID] = struct{}{}
			}
			tailCount := len(allPrefillProcessed) - len(trackedPrefillIDs)
			if tailCount > 0 {
				snap.prefillOverflowEntries = make([]omlxPrefillOverflowItem, 0, tailCount)
				for _, reqID := range allPrefillOrder {
					if _, tracked := trackedPrefillIDs[reqID]; tracked {
						continue
					}
					snap.prefillOverflowEntries = append(snap.prefillOverflowEntries, omlxPrefillOverflowItem{
						requestID: reqID,
						processed: allPrefillProcessed[reqID],
					})
				}
			}
			snap.prefillOverflowCount, snap.prefillOverflowSetDigest, snap.prefillOverflowProcessedSum =
				summarizeOMLXPrefillTailMap(allPrefillProcessed, trackedPrefillIDs)
		}
		// If a duplicate request_id appeared after the 64-entry public cap with a
		// higher processed count, carry the updated maximum so per-ID tracking sees it.
		for reqID, pubMax := range publicPrefillMax {
			if fullMax := allPrefillProcessed[reqID]; fullMax > pubMax {
				snap.prefillExtraEntries = append(snap.prefillExtraEntries, OMLXPrefillEntry{
					RequestID: reqID,
					Processed: fullMax,
				})
			}
		}
	}

	if len(generatingOrder) > 0 {
		snap.generatingEntries = make([]omlxGeneratingEntry, 0, len(generatingOrder))
		for _, reqID := range generatingOrder {
			snap.generatingEntries = append(snap.generatingEntries, omlxGeneratingEntry{
				requestID: reqID,
				generated: seenGenerating[reqID],
			})
		}
	}

	sumActive := snap.WaitingRequests + snap.PrefillingRequests + snap.GeneratingRequests
	snap.ActiveRequests = max(raw.ActiveRequests, nestedActive, sumActive, len(raw.Requests), 0)

	if len(snap.generatingEntries) > 0 && !generatingUnidentified &&
		generatingItemCount >= snap.GeneratingRequests &&
		snap.TotalGeneratedTokens == generatingTokensSum {
		snap.generatingIDsComplete = true
	}

	waitingOnly := isWaitingOnlyOMLXActivity(snap)

	switch {
	case hasExecOldestAge:
		v := maxExecOldestAge
		snap.ExecutingOldestActiveSeconds = &v
	case hasItemOldestAge:
		zero := 0.0
		snap.ExecutingOldestActiveSeconds = &zero
	}

	switch {
	case hasExecIdleAge:
		v := maxExecIdleAge
		snap.LastActivityAgeSeconds = &v
	case hasTopIdleAge && !waitingOnly:
		v := topIdleAge
		snap.LastActivityAgeSeconds = &v
	}
	return snap, nil
}

func sanitizeNonNegativeFloat(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	return v
}

func clampUnitFloat(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	if v > 1 && v <= 100 {
		return v / 100
	}
	if v > 1 {
		return 1
	}
	return v
}

// computeUnifiedMemorySafeRedlineBytes computes the Apple Silicon unified-memory
// safety redline in bytes: 15.5 GiB on 24 GiB Macs (capped by 90% of Metal's
// recommendedMaxWorkingSetSize when lower), matching MemoryArbiter's budget.
func computeUnifiedMemorySafeRedlineBytes(totalBytes, metalWorkingSetBytes uint64) uint64 {
	if totalBytes == 0 {
		return 0
	}
	switch {
	case totalBytes <= UnifiedMemory16GiBThresholdBytes:
		return ComputeUnifiedMemoryBudget(totalBytes, metalWorkingSetBytes).SafeCeiling
	case totalBytes <= UnifiedMemory24GiBThresholdBytes:
		safe := UnifiedMemory24GiBSafeRedlineBytes
		if metalWorkingSetBytes > 0 {
			metalBound := (metalWorkingSetBytes * 90) / 100
			if metalBound > 0 && metalBound < safe {
				safe = metalBound
			}
		}
		return safe
	default:
		return ComputeUnifiedMemoryBudget(totalBytes, metalWorkingSetBytes).SafeCeiling
	}
}

func dialDirectLoopbackWithTimeout(timeout time.Duration) func(ctx context.Context, network, address string) (net.Conn, error) {
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	dialer := &net.Dialer{Timeout: timeout}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, fmt.Errorf("invalid loopback dial target %q: %w", address, err)
		}
		if !isLoopbackHost(host) {
			return nil, fmt.Errorf("refusing non-loopback dial target %q", host)
		}
		if ip := net.ParseIP(strings.TrimPrefix(strings.TrimSuffix(host, "]"), "[")); ip != nil {
			return dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		}
		ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
		if err != nil {
			return nil, err
		}
		for _, resolved := range ips {
			if resolved.IP != nil && resolved.IP.IsLoopback() {
				return dialer.DialContext(ctx, network, net.JoinHostPort(resolved.IP.String(), port))
			}
		}
		return nil, fmt.Errorf("loopback host %q resolved to non-loopback address", host)
	}
}

func newDirectLoopbackHTTPClient(timeout time.Duration) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.ResponseHeaderTimeout = timeout
	transport.DialContext = dialDirectLoopbackWithTimeout(timeout)
	return &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func wrapDirectLoopbackHTTPClient(base *http.Client, timeout time.Duration) *http.Client {
	if base == nil {
		return newDirectLoopbackHTTPClient(timeout)
	}
	cloned := *base
	if timeout > 0 && (cloned.Timeout == 0 || cloned.Timeout > timeout) {
		cloned.Timeout = timeout
	}
	if tr, ok := base.Transport.(*http.Transport); ok && tr != nil {
		trClone := tr.Clone()
		trClone.Proxy = nil
		if timeout > 0 && (trClone.ResponseHeaderTimeout == 0 || trClone.ResponseHeaderTimeout > timeout) {
			trClone.ResponseHeaderTimeout = timeout
		}
		if trClone.DialContext == nil {
			trClone.DialContext = dialDirectLoopbackWithTimeout(timeout)
		}
		cloned.Transport = trClone
	} else if base.Transport == nil {
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.Proxy = nil
		transport.ResponseHeaderTimeout = timeout
		transport.DialContext = dialDirectLoopbackWithTimeout(timeout)
		cloned.Transport = transport
	}
	cloned.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &cloned
}
