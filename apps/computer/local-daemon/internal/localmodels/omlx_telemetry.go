package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
	omlxPrefillOverflowRows      = 3
	omlxPrefillOverflowBuckets   = 512
	omlxPrefillBucketCap         = 16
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
	generatingEntries     []omlxGeneratingEntry
	generatingIDsComplete bool
	prefillExtraItems     []omlxPrefillItem
	activeCountConfirmed  bool
}

func (s OMLXActivitySnapshot) confirmedIdle() bool {
	return s.activeCountConfirmed && s.ActiveRequests == 0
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

type omlxPrefillItem struct {
	requestID string
	processed int64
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
	effNamedTokens           uint64
	effPerID                 map[string]uint64
}

type omlxPrefillBucketKey struct {
	count  int
	digest uint64
}

type omlxPrefillBucketSlot struct {
	key         omlxPrefillBucketKey
	maxSum      uint64
	lastSeenSeq uint64
	advanced    bool
	regressed   bool
	protected   bool
}

type omlxPrefillOverflowTable struct {
	buckets [omlxPrefillOverflowRows][omlxPrefillOverflowBuckets][]omlxPrefillBucketSlot
}

var omlxPrefillRowSalts = [omlxPrefillOverflowRows]uint64{
	0x9e3779b97f4a7c15,
	0xbf58476d1ce4e5b9,
	0x94d049bb133111eb,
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
	watermarkAnonTokens           uint64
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
	overflowPrefillBuckets        *omlxPrefillOverflowTable
	trackedGenerating             map[string]omlxGeneratingTrackEntry
	prevGeneratingIDs             map[string]uint64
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
	if len(src.prefillExtraItems) > 0 {
		copied.prefillExtraItems = append([]omlxPrefillItem(nil), src.prefillExtraItems...)
	} else if src.prefillExtraItems != nil {
		copied.prefillExtraItems = []omlxPrefillItem{}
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

func cloneOMLXGeneratingTokenMap(src map[string]uint64) map[string]uint64 {
	if len(src) == 0 {
		return nil
	}
	var dst map[string]uint64
	for reqID, tok := range src {
		if tok == 0 {
			continue
		}
		if dst == nil {
			dst = make(map[string]uint64, len(src))
		}
		dst[reqID] = tok
	}
	return dst
}

func (d *OMLXStallDetector) setGeneratedTokenWatermarkLocked(total, anon uint64, perID map[string]uint64) {
	d.lastGeneratedTokens = total
	d.watermarkAnonTokens = anon
	d.watermarkGeneratingTokens = cloneOMLXGeneratingTokenMap(perID)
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

func fnv64aString(s string) uint64 {
	const (
		offset64 = 14695981039346656037
		prime64  = 1099511628211
	)
	h := uint64(offset64)
	for i := range len(s) {
		h ^= uint64(s[i])
		h *= prime64
	}
	return h
}

func mixOMLXHashForRow(baseHash uint64, row int) uint64 {
	x := baseHash ^ omlxPrefillRowSalts[row]
	// SplitMix64 avalanche prevents linear cancellation across similar IDs.
	x ^= x >> 30
	x *= 0xbf58476d1ce4e5b9
	x ^= x >> 27
	x *= 0x94d049bb133111eb
	x ^= x >> 31
	return x
}

func collectOMLXPrefillItems(primary []OMLXPrefillEntry, extra []omlxPrefillItem) []omlxPrefillItem {
	if len(primary) == 0 && len(extra) == 0 {
		return nil
	}
	indexByID := make(map[string]int, len(primary)+len(extra))
	items := make([]omlxPrefillItem, 0, len(primary)+len(extra))
	add := func(rawID string, processed, total int64) {
		reqID := strings.TrimSpace(rawID)
		if reqID == "" || processed < 0 || total < 0 {
			return
		}
		if total > 0 && processed > total {
			processed = total
		}
		if idx, exists := indexByID[reqID]; exists {
			if processed > items[idx].processed {
				items[idx].processed = processed
			}
			return
		}
		indexByID[reqID] = len(items)
		items = append(items, omlxPrefillItem{
			requestID: reqID,
			processed: processed,
		})
	}
	for _, entry := range primary {
		add(entry.RequestID, entry.Processed, entry.Total)
	}
	for _, item := range extra {
		add(item.requestID, item.processed, 0)
	}
	return items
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

func selectOMLXPrefillEvictionVictim(tracked map[string]omlxPrefillTrackEntry, activeSeq uint64) string {
	tier1ID := ""
	var tier1Seq uint64
	tier2ID := ""
	var tier2Seq uint64
	for trackedID, entry := range tracked {
		if entry.lastSeenSeq == activeSeq {
			continue
		}
		protected := entry.advanced || entry.regressed || entry.handedOff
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

func insertOMLXPrefillBucketSlot(slots []omlxPrefillBucketSlot, candidate omlxPrefillBucketSlot, activeSeq uint64) []omlxPrefillBucketSlot {
	if len(slots) < omlxPrefillBucketCap {
		return append(slots, candidate)
	}
	victimIdx := -1
	for i, s := range slots {
		if s.lastSeenSeq == activeSeq {
			continue
		}
		if victimIdx < 0 {
			victimIdx = i
			continue
		}
		v := slots[victimIdx]
		// Prefer evicting unprotected slots before protected slots; within each
		// tier evict the lowest-sum (then oldest-unseen) entry so high-peak
		// crossing IDs outlive flat rotating peers.
		if !s.protected && v.protected {
			victimIdx = i
			continue
		}
		if s.protected != v.protected {
			continue
		}
		if s.maxSum < v.maxSum || (s.maxSum == v.maxSum && s.lastSeenSeq < v.lastSeenSeq) {
			victimIdx = i
		}
	}
	if victimIdx < 0 {
		for i, s := range slots {
			if s.protected && !candidate.protected {
				continue
			}
			if !candidate.protected && s.maxSum >= candidate.maxSum {
				continue
			}
			if victimIdx < 0 || s.maxSum < slots[victimIdx].maxSum {
				victimIdx = i
			}
		}
	}
	if victimIdx >= 0 {
		slots[victimIdx] = candidate
	}
	return slots
}

func (t *omlxPrefillOverflowTable) pushSingleton(reqID string, entry omlxPrefillTrackEntry, activeSeq uint64) {
	if t == nil || reqID == "" || entry.maxProcessed < 0 {
		return
	}
	baseHash := fnv64aString(reqID)
	protected := entry.advanced || entry.regressed || entry.handedOff
	maxSum := uint64(entry.maxProcessed)
	for row := range omlxPrefillOverflowRows {
		hv := mixOMLXHashForRow(baseHash, row)
		bIdx := int(hv & (omlxPrefillOverflowBuckets - 1))
		key := omlxPrefillBucketKey{
			count:  1,
			digest: hv ^ (hv * 0x9e3779b97f4a7c15),
		}
		slots := t.buckets[row][bIdx]
		matched := false
		for i := range slots {
			if slots[i].key != key {
				continue
			}
			if maxSum > slots[i].maxSum {
				slots[i].maxSum = maxSum
			}
			if entry.lastSeenSeq > slots[i].lastSeenSeq {
				slots[i].lastSeenSeq = entry.lastSeenSeq
			}
			slots[i].advanced = slots[i].advanced || entry.advanced
			slots[i].regressed = slots[i].regressed || entry.regressed
			slots[i].protected = slots[i].protected || protected
			matched = true
			break
		}
		if matched {
			continue
		}
		t.buckets[row][bIdx] = insertOMLXPrefillBucketSlot(slots, omlxPrefillBucketSlot{
			key:         key,
			maxSum:      maxSum,
			lastSeenSeq: entry.lastSeenSeq,
			advanced:    entry.advanced,
			regressed:   entry.regressed,
			protected:   protected,
		}, activeSeq)
	}
}

func (t *omlxPrefillOverflowTable) popSingleton(reqID string) (peak int64, advanced, regressed, found bool) {
	if t == nil || reqID == "" {
		return 0, false, false, false
	}
	baseHash := fnv64aString(reqID)
	var maxSum uint64
	for row := range omlxPrefillOverflowRows {
		hv := mixOMLXHashForRow(baseHash, row)
		bIdx := int(hv & (omlxPrefillOverflowBuckets - 1))
		key := omlxPrefillBucketKey{
			count:  1,
			digest: hv ^ (hv * 0x9e3779b97f4a7c15),
		}
		slots := t.buckets[row][bIdx]
		for i := range slots {
			if slots[i].key != key {
				continue
			}
			if !found || slots[i].maxSum > maxSum {
				maxSum = slots[i].maxSum
			}
			advanced = advanced || slots[i].advanced
			regressed = regressed || slots[i].regressed
			found = true
			last := len(slots) - 1
			slots[i] = slots[last]
			slots[last] = omlxPrefillBucketSlot{}
			t.buckets[row][bIdx] = slots[:last]
			break
		}
	}
	if !found {
		return 0, false, false, false
	}
	return int64(min(maxSum, uint64(maxOMLXActivityTokenCount))), advanced, regressed, true
}

func (t *omlxPrefillOverflowTable) peekSingleton(reqID string) (peak int64, found bool) {
	if t == nil || reqID == "" {
		return 0, false
	}
	baseHash := fnv64aString(reqID)
	var maxSum uint64
	for row := range omlxPrefillOverflowRows {
		hv := mixOMLXHashForRow(baseHash, row)
		bIdx := int(hv & (omlxPrefillOverflowBuckets - 1))
		key := omlxPrefillBucketKey{
			count:  1,
			digest: hv ^ (hv * 0x9e3779b97f4a7c15),
		}
		for _, slot := range t.buckets[row][bIdx] {
			if slot.key != key {
				continue
			}
			if !found || slot.maxSum > maxSum {
				maxSum = slot.maxSum
			}
			found = true
			break
		}
	}
	if !found {
		return 0, false
	}
	return int64(min(maxSum, uint64(maxOMLXActivityTokenCount))), true
}

func (t *omlxPrefillOverflowTable) observe(untracked []omlxPrefillItem, seq uint64, allowProgress bool) (advanced, hasRegressed bool) {
	if t == nil || len(untracked) == 0 {
		return false, false
	}
	type bucketAgg struct {
		count  int
		xorAcc uint64
		sumAcc uint64
		sum    uint64
	}
	var agg [omlxPrefillOverflowRows][omlxPrefillOverflowBuckets]bucketAgg
	itemBuckets := make([][omlxPrefillOverflowRows]uint16, len(untracked))

	for i, item := range untracked {
		baseHash := fnv64aString(item.requestID)
		proc := uint64(max(item.processed, 0))
		for row := range agg {
			hv := mixOMLXHashForRow(baseHash, row)
			bIdx := int(hv & (omlxPrefillOverflowBuckets - 1))
			itemBuckets[i][row] = uint16(bIdx)
			b := &agg[row][bIdx]
			b.count++
			b.xorAcc ^= hv
			b.sumAcc += hv
			b.sum = addClampedUint64(b.sum, proc)
		}
	}

	var advancedBuckets [omlxPrefillOverflowRows][omlxPrefillOverflowBuckets]bool
	for row := range agg {
		for bIdx, b := range agg[row] {
			if b.count == 0 {
				continue
			}
			key := omlxPrefillBucketKey{
				count:  b.count,
				digest: b.xorAcc ^ (b.sumAcc * 0x9e3779b97f4a7c15),
			}
			slots := t.buckets[row][bIdx]
			matchIdx := -1
			for i := range slots {
				if slots[i].key == key {
					matchIdx = i
					break
				}
			}
			if matchIdx >= 0 {
				slot := &slots[matchIdx]
				slot.lastSeenSeq = seq
				switch {
				case b.sum > slot.maxSum:
					slot.maxSum = b.sum
					slot.advanced = true
					slot.regressed = false
					slot.protected = true
					advancedBuckets[row][bIdx] = true
				case b.sum < slot.maxSum:
					slot.regressed = true
					slot.protected = true
					hasRegressed = true
				default:
					if slot.regressed {
						hasRegressed = true
					}
				}
				continue
			}
			t.buckets[row][bIdx] = insertOMLXPrefillBucketSlot(slots, omlxPrefillBucketSlot{
				key:         key,
				maxSum:      b.sum,
				lastSeenSeq: seq,
			}, seq)
		}
	}

	if !allowProgress {
		return false, hasRegressed
	}
	// Require a 2-of-3 quorum of independent hash partitions to witness an
	// untracked item advancing, so single-row peer churn cannot hide real
	// progress and a single perturbed row cannot turn a regressed crawl or
	// flat bystander into a spurious reset.
	for i := range itemBuckets {
		advCount := 0
		for row := range advancedBuckets {
			if bIdx := int(itemBuckets[i][row]); bIdx < len(advancedBuckets[row]) && advancedBuckets[row][bIdx] {
				advCount++
			}
		}
		if advCount >= 2 {
			advanced = true
			break
		}
	}
	return advanced, hasRegressed
}

func updateOMLXPrefillTrackEntry(
	entry omlxPrefillTrackEntry,
	processed int64,
	seq uint64,
	allowProgress bool,
) (updated omlxPrefillTrackEntry, advanced, regressed bool) {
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
	default:
		if entry.regressed {
			regressed = true
		}
	}
	return entry, advanced, regressed
}

// observePrefillProgressLocked tracks all active prefill items order-independently
// across two strictly disjoint structures: a bounded per-ID map (cap 256) and a
// lazily allocated fixed-size multi-row hash bucket table for untracked overflow
// items. Every singleton ID peak lives in at most one structure at a time.
func (d *OMLXStallDetector) observePrefillProgressLocked(
	items []omlxPrefillItem,
	seq uint64,
	allowProgress bool,
) (advanced, hasRegressed bool) {
	if len(items) == 0 {
		return false, false
	}
	if d.lastPrefillProcessed == nil {
		d.lastPrefillProcessed = make(map[string]omlxPrefillTrackEntry, min(len(items), maxOMLXTrackedPrefillEntries))
	}

	// Pass 1: refresh every active item already tracked in lastPrefillProcessed
	// regardless of slice position so ordering changes never evict active IDs.
	var remaining []omlxPrefillItem
	for _, item := range items {
		entry, existed := d.lastPrefillProcessed[item.requestID]
		if !existed {
			remaining = append(remaining, item)
			continue
		}
		updated, idAdv, idReg := updateOMLXPrefillTrackEntry(entry, item.processed, seq, allowProgress)
		d.lastPrefillProcessed[item.requestID] = updated
		if idAdv {
			advanced = true
		}
		if idReg {
			hasRegressed = true
		}
	}

	// Pass 2: admit remaining active items into lastPrefillProcessed while space
	// or absent eviction victims exist; spill evicted peaks into overflow buckets
	// and pop any remembered singleton peak on admission.
	var untracked []omlxPrefillItem
	for _, item := range remaining {
		if len(d.lastPrefillProcessed) >= maxOMLXTrackedPrefillEntries {
			evictID := selectOMLXPrefillEvictionVictim(d.lastPrefillProcessed, seq)
			if evictID == "" {
				untracked = append(untracked, item)
				continue
			}
			victim := d.lastPrefillProcessed[evictID]
			delete(d.lastPrefillProcessed, evictID)
			if d.overflowPrefillBuckets != nil || victim.advanced || victim.regressed || victim.handedOff {
				if d.overflowPrefillBuckets == nil {
					d.overflowPrefillBuckets = &omlxPrefillOverflowTable{}
				}
				d.overflowPrefillBuckets.pushSingleton(evictID, victim, seq)
			}
		}
		candidate := omlxPrefillTrackEntry{
			maxProcessed: item.processed,
			lastSeenSeq:  seq,
		}
		if d.overflowPrefillBuckets != nil {
			if peak, prevAdv, prevReg, found := d.overflowPrefillBuckets.popSingleton(item.requestID); found {
				updated, idAdv, idReg := updateOMLXPrefillTrackEntry(omlxPrefillTrackEntry{
					maxProcessed: peak,
					advanced:     prevAdv,
					regressed:    prevReg,
				}, item.processed, seq, allowProgress)
				candidate = updated
				if idAdv {
					advanced = true
				}
				if idReg {
					hasRegressed = true
				}
			}
		}
		d.lastPrefillProcessed[item.requestID] = candidate
	}

	// Pass 3: observe untracked overflow items through the fixed-size multi-row
	// bucket partition.
	if len(untracked) > 0 {
		if d.overflowPrefillBuckets == nil {
			d.overflowPrefillBuckets = &omlxPrefillOverflowTable{}
		}
		ovAdv, ovReg := d.overflowPrefillBuckets.observe(untracked, seq, allowProgress)
		if ovAdv {
			advanced = true
		}
		if ovReg {
			hasRegressed = true
		}
	}
	return advanced, hasRegressed
}

func (d *OMLXStallDetector) observeGeneratingProgressLocked(current map[string]uint64, seq uint64, allowProgress bool) omlxGeneratingObservation {
	if len(current) == 0 {
		d.prevGeneratingIDs = nil
		return omlxGeneratingObservation{}
	}
	if d.trackedGenerating == nil {
		d.trackedGenerating = make(map[string]omlxGeneratingTrackEntry, len(current))
	}

	obs := omlxGeneratingObservation{
		effPerID: make(map[string]uint64, len(current)),
	}

	// Pass 1: refresh already-tracked IDs. An ID that strictly exceeds its peak
	// contributes its new count; an ID at or below its peak contributes only its
	// prior watermark share (0 if absent when the watermark was set), isolating
	// fresh turnover and anonymous rows from regressed sibling oscillation.
	for reqID, generated := range current {
		entry, existed := d.trackedGenerating[reqID]
		if !existed {
			continue
		}
		entry.lastSeenSeq = seq
		var eff uint64
		switch {
		case generated > entry.maxGenerated:
			entry.maxGenerated = generated
			entry.advanced = true
			entry.regressed = false
			if allowProgress {
				obs.advanced = true
			}
			eff = generated
		case generated < entry.maxGenerated:
			entry.regressed = true
			obs.hasRegressed = true
			eff = d.watermarkGeneratingTokens[reqID]
		default:
			if entry.regressed {
				obs.hasRegressed = true
			}
			eff = d.watermarkGeneratingTokens[reqID]
		}
		d.trackedGenerating[reqID] = entry
		obs.effNamedTokens = addClampedUint64(obs.effNamedTokens, eff)
		if eff > 0 {
			obs.effPerID[reqID] = eff
		}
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
			obs.effPerID[reqID] = generated
		}
		obs.freshTokens = addClampedUint64(obs.freshTokens, generated)
		obs.effNamedTokens = addClampedUint64(obs.effNamedTokens, generated)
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

func (d *OMLXStallDetector) consumePrefillHandoffLocked(prevSeq uint64, currentItems []omlxPrefillItem) bool {
	if prevSeq == 0 || len(d.lastPrefillProcessed) == 0 {
		return false
	}
	var currentSet map[string]struct{}
	if len(currentItems) > 0 {
		currentSet = make(map[string]struct{}, len(currentItems))
		for _, item := range currentItems {
			currentSet[item.requestID] = struct{}{}
		}
	}
	handedOff := false
	for reqID, entry := range d.lastPrefillProcessed {
		if entry.lastSeenSeq != prevSeq || entry.handedOff || entry.regressed {
			continue
		}
		if _, stillPrefilling := currentSet[reqID]; stillPrefilling {
			continue
		}
		entry.handedOff = true
		d.lastPrefillProcessed[reqID] = entry
		handedOff = true
	}
	return handedOff
}

func (d *OMLXStallDetector) resetLocked() {
	d.stalledElapsed = 0
	d.lastObserved = time.Time{}
	d.lastCompletedRequests = 0
	d.lastGeneratedTokens = 0
	d.prevRawGeneratedTokens = 0
	d.watermarkAnonTokens = 0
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
	d.overflowPrefillBuckets = nil
	d.trackedGenerating = nil
	d.prevGeneratingIDs = nil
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
	allPrefill := collectOMLXPrefillItems(activity.PrefillEntries, activity.prefillExtraItems)
	currentGenerating := collectOMLXGeneratingTokens(activity.generatingEntries)
	overflowTruncated := len(allPrefill) > maxOMLXTrackedPrefillEntries

	var knownGenSum uint64
	for _, generated := range currentGenerating {
		knownGenSum = addClampedUint64(knownGenSum, generated)
	}
	var curAnonTokens uint64
	if activity.TotalGeneratedTokens > knownGenSum {
		curAnonTokens = activity.TotalGeneratedTokens - knownGenSum
	}
	rebaseTotal := addClampedUint64(knownGenSum, curAnonTokens)

	if !d.hasProgressWatermark {
		d.hasProgressWatermark = true
		d.rolloverArmed = true
		d.handoffRebaseUsed = false
		d.handoffRearmBlocked = false
		d.preRolloverTokens = 0
		d.postRolloverMonotoneIncreases = 0
		d.lastCompletedRequests = activity.CompletedRequests
		d.lastOldestActiveSeconds = curExecOldest
		d.highestPhaseStage = stage
		d.lastObserved = now
		d.observeSeq = 1
		d.lastPrefillProcessed = nil
		d.overflowPrefillBuckets = nil
		d.trackedGenerating = nil
		d.prevGeneratingIDs = nil
		if !waitingOnly {
			d.observePrefillProgressLocked(allPrefill, d.observeSeq, false)
			d.observeGeneratingProgressLocked(currentGenerating, d.observeSeq, false)
			d.setGeneratedTokenWatermarkLocked(rebaseTotal, curAnonTokens, currentGenerating)
			d.prevRawGeneratedTokens = activity.TotalGeneratedTokens
		} else {
			d.setGeneratedTokenWatermarkLocked(activity.TotalGeneratedTokens, activity.TotalGeneratedTokens, nil)
			d.prevRawGeneratedTokens = 0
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

	var (
		prefillAdvanced, prefillHasRegressed bool
		genObs                               omlxGeneratingObservation
	)
	if !waitingOnly {
		prefillAdvanced, prefillHasRegressed = d.observePrefillProgressLocked(allPrefill, seq, true)
		genObs = d.observeGeneratingProgressLocked(currentGenerating, seq, true)
	} else {
		d.prevGeneratingIDs = nil
	}

	effTotal := addClampedUint64(genObs.effNamedTokens, curAnonTokens)
	completedIncreased := activity.CompletedRequests > d.lastCompletedRequests
	var tokensIncreased bool
	if !waitingOnly {
		genTurnover := genObs.exitedPrevNonRegressed &&
			genObs.newPositive &&
			genObs.freshTokens > genObs.exitedNonRegressedTokens &&
			effTotal > d.lastGeneratedTokens
		anonIncreased := !activity.generatingIDsComplete &&
			curAnonTokens > d.watermarkAnonTokens &&
			effTotal > d.lastGeneratedTokens &&
			(len(currentGenerating) == 0 || activity.TotalGeneratedTokens > d.prevRawGeneratedTokens)
		tokensIncreased = genObs.advanced || genTurnover || anonIncreased
		d.prevRawGeneratedTokens = activity.TotalGeneratedTokens
	} else {
		d.prevRawGeneratedTokens = 0
	}
	tokensDropped := !waitingOnly && d.lastGeneratedTokens > 0 &&
		activity.TotalGeneratedTokens < d.lastGeneratedTokens &&
		effTotal < d.lastGeneratedTokens
	oldestDropped := stage > 0 && curExecOldest > 0 && d.lastOldestActiveSeconds > 0 &&
		curExecOldest+omlxRolloverOldestDropThresholdSeconds < d.lastOldestActiveSeconds

	genuineWork := completedIncreased || tokensIncreased || prefillAdvanced
	rawRollover := !genuineWork && !prefillHasRegressed && !genObs.hasRegressed && (tokensDropped || oldestDropped)
	acceptedRollover := rawRollover && d.rolloverArmed

	progressReset := false
	switch {
	case completedIncreased:
		d.lastCompletedRequests = activity.CompletedRequests
		if !waitingOnly {
			d.setGeneratedTokenWatermarkLocked(rebaseTotal, curAnonTokens, currentGenerating)
		} else {
			d.setGeneratedTokenWatermarkLocked(activity.TotalGeneratedTokens, activity.TotalGeneratedTokens, nil)
		}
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
				if !overflowTruncated && d.consumePrefillHandoffLocked(prevSeq, allPrefill) {
					d.handoffRearmBlocked = true
				}
			} else {
				if d.lastGeneratedTokens > d.preRolloverTokens {
					d.preRolloverTokens = d.lastGeneratedTokens
				}
				if !overflowTruncated {
					_ = d.consumePrefillHandoffLocked(prevSeq, allPrefill)
				}
				d.handoffRearmBlocked = true
			}
			d.postRolloverMonotoneIncreases = 0
			d.setGeneratedTokenWatermarkLocked(effTotal, curAnonTokens, genObs.effPerID)
		} else {
			prevTokens := d.lastGeneratedTokens
			d.setGeneratedTokenWatermarkLocked(effTotal, curAnonTokens, genObs.effPerID)
			if !d.rolloverArmed {
				if effTotal > d.preRolloverTokens {
					d.rolloverArmed = true
					d.handoffRebaseUsed = false
					d.handoffRearmBlocked = false
					d.preRolloverTokens = 0
					d.postRolloverMonotoneIncreases = 0
				} else {
					if prevTokens == 0 && d.preRolloverTokens > 0 && !overflowTruncated && d.consumePrefillHandoffLocked(prevSeq, allPrefill) {
						d.handoffRearmBlocked = true
					}
					if !prefillHasRegressed && !genObs.hasRegressed {
						d.postRolloverMonotoneIncreases++
						if !d.handoffRearmBlocked && d.postRolloverMonotoneIncreases >= 2 && effTotal < d.preRolloverTokens {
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
				if !overflowTruncated && d.consumePrefillHandoffLocked(prevSeq, allPrefill) {
					d.handoffRearmBlocked = true
				}
			} else {
				if d.lastGeneratedTokens > d.preRolloverTokens {
					d.preRolloverTokens = d.lastGeneratedTokens
				}
				if !overflowTruncated {
					_ = d.consumePrefillHandoffLocked(prevSeq, allPrefill)
				}
				d.handoffRearmBlocked = true
			}
			d.postRolloverMonotoneIncreases = 0
			d.setGeneratedTokenWatermarkLocked(effTotal, curAnonTokens, genObs.effPerID)
		} else if !d.rolloverArmed &&
			d.lastGeneratedTokens == 0 && d.preRolloverTokens > 0 &&
			!overflowTruncated &&
			d.consumePrefillHandoffLocked(prevSeq, allPrefill) {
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
		d.setGeneratedTokenWatermarkLocked(rebaseTotal, curAnonTokens, currentGenerating)
		d.lastOldestActiveSeconds = curExecOldest
		d.highestPhaseStage = stage
		if d.preRolloverTokens > 0 && !overflowTruncated && d.consumePrefillHandoffLocked(prevSeq, allPrefill) {
			d.handoffRearmBlocked = true
		}
		progressReset = true

	default:
		if rawRollover || oldestDropped || activity.TotalGeneratedTokens < d.lastGeneratedTokens || effTotal < d.lastGeneratedTokens {
			d.postRolloverMonotoneIncreases = 0
		}
		if !waitingOnly && !d.rolloverArmed && !d.handoffRebaseUsed &&
			!prefillHasRegressed && !genObs.hasRegressed &&
			tokensDropped && genObs.newPositive && genObs.exitedPrevNonRegressed {
			if d.lastGeneratedTokens > d.preRolloverTokens {
				d.preRolloverTokens = d.lastGeneratedTokens
			}
			d.handoffRebaseUsed = true
			d.handoffRearmBlocked = true
			d.setGeneratedTokenWatermarkLocked(rebaseTotal, curAnonTokens, currentGenerating)
			d.postRolloverMonotoneIncreases = 0
			d.highestPhaseStage = stage
			progressReset = true
		} else if !waitingOnly && !d.rolloverArmed && !d.handoffRebaseUsed &&
			!prefillHasRegressed && !genObs.hasRegressed &&
			(activity.GeneratingRequests > 0 || activity.TotalGeneratedTokens > 0) &&
			tokensDropped &&
			!overflowTruncated &&
			d.consumePrefillHandoffLocked(prevSeq, allPrefill) {
			if d.lastGeneratedTokens > d.preRolloverTokens {
				d.preRolloverTokens = d.lastGeneratedTokens
			}
			d.handoffRebaseUsed = true
			d.handoffRearmBlocked = true
			d.setGeneratedTokenWatermarkLocked(rebaseTotal, curAnonTokens, currentGenerating)
			d.postRolloverMonotoneIncreases = 0
		} else if !d.rolloverArmed &&
			d.lastGeneratedTokens == 0 && d.preRolloverTokens > 0 &&
			!overflowTruncated &&
			d.consumePrefillHandoffLocked(prevSeq, allPrefill) {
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
	return c.fetchActivityWithClient(ctx, c.client, c.timeout)
}

func (c *OMLXTelemetryClient) fetchActivityWithClient(ctx context.Context, client *http.Client, timeout time.Duration) (OMLXActivitySnapshot, error) {
	body, statusCode, err := c.getLoopbackWithClient(ctx, client, timeout, c.baseURL+"/admin/api/activity")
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
	if c == nil {
		return OMLXHealthAssessment{Healthy: false, Reason: OMLXHealthReasonInvalidEndpoint, ObservedAt: time.Now().UTC()}
	}
	return c.assessHealthWithClient(ctx, c.client, c.timeout)
}

func (c *OMLXTelemetryClient) assessHealthWithClient(ctx context.Context, client *http.Client, timeout time.Duration) OMLXHealthAssessment {
	rawNow := time.Now()
	if c != nil && c.now != nil {
		rawNow = c.now()
	}
	observedAt := rawNow.UTC()
	if c == nil || client == nil {
		return OMLXHealthAssessment{Healthy: false, Reason: OMLXHealthReasonInvalidEndpoint, ObservedAt: observedAt}
	}
	_, statusCode, err := c.getLoopbackWithClient(ctx, client, timeout, c.baseURL+"/health")
	if err != nil {
		c.detector.Reset()
		return OMLXHealthAssessment{Healthy: false, Reason: OMLXHealthReasonUnreachable, ObservedAt: observedAt}
	}
	if statusCode != http.StatusOK {
		c.detector.Reset()
		return OMLXHealthAssessment{Healthy: false, Reason: OMLXHealthReasonHTTPError, ObservedAt: observedAt}
	}
	assessment := OMLXHealthAssessment{Healthy: true, HealthEndpointOK: true, Reason: OMLXHealthReasonOK, ObservedAt: observedAt}
	if activity, actErr := c.fetchActivityWithClient(ctx, client, timeout); actErr == nil {
		assessment.ActivityChecked = true
		assessment.Activity = &activity
		if stalled, stallDur := c.detector.Observe(activity, rawNow); stalled {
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

// CloseIdleConnections closes any idle keep-alive connections held by an HTTP
// transport cloned for this telemetry client.
func (c *OMLXTelemetryClient) CloseIdleConnections() {
	if c == nil {
		return
	}
	closeOwnedHTTPTransport(c.client)
}

func (c *OMLXTelemetryClient) getLoopback(ctx context.Context, rawURL string) ([]byte, int, error) {
	return c.getLoopbackWithClient(ctx, c.client, c.timeout, rawURL)
}

func (c *OMLXTelemetryClient) getLoopbackWithClient(ctx context.Context, client *http.Client, timeout time.Duration, rawURL string) ([]byte, int, error) {
	if validatedLoopbackURL(rawURL) == "" {
		return nil, 0, errors.New("refusing non-loopback omlx telemetry request")
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, 0, errors.New("failed to construct omlx telemetry request")
	}
	if c.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.apiKey)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := client.Do(req)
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

func decodeOMLXCountOrItems(raw json.RawMessage) (int, []omlxActivityInFlightItem, bool, bool, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return 0, nil, false, false, nil
	}
	if trimmed[0] == '[' {
		var items []omlxActivityInFlightItem
		if err := json.Unmarshal(trimmed, &items); err != nil {
			return 0, nil, false, false, err
		}
		return len(items), items, true, false, nil
	}
	var count int
	if err := json.Unmarshal(trimmed, &count); err != nil {
		return 0, nil, false, false, err
	}
	if count < 0 {
		return 0, nil, true, true, nil
	}
	return count, nil, true, false, nil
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
		WaitingRequests        *int            `json:"waiting_requests"`
		Queued                 json.RawMessage `json:"queued"`
		QueuedRequests         *int            `json:"queued_requests"`
		Prefilling             json.RawMessage `json:"prefilling"`
		PrefillingRequests     *int            `json:"prefilling_requests"`
		Generating             json.RawMessage `json:"generating"`
		GeneratingRequests     *int            `json:"generating_requests"`
		Running                json.RawMessage `json:"running"`
		RunningRequests        *int            `json:"running_requests"`
		ActiveRequests         *int            `json:"active_requests"`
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
				ActiveRequests  *int                       `json:"active_requests"`
				WaitingRequests *int                       `json:"waiting_requests"`
				QueuedRequests  *int                       `json:"queued_requests"`
				Waiting         []omlxActivityInFlightItem `json:"waiting"`
				Queued          []omlxActivityInFlightItem `json:"queued"`
				Prefilling      []omlxActivityInFlightItem `json:"prefilling"`
				Generating      []omlxActivityInFlightItem `json:"generating"`
				Running         []omlxActivityInFlightItem `json:"running"`
			} `json:"models"`
			ModelMemoryUsed      *float64 `json:"model_memory_used"`
			ModelMemoryMax       *float64 `json:"model_memory_max"`
			TotalActiveRequests  *int     `json:"total_active_requests"`
			TotalWaitingRequests *int     `json:"total_waiting_requests"`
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

	hasNegativeCount := false
	readCount := func(v *int) int {
		if v == nil {
			return 0
		}
		if *v < 0 {
			hasNegativeCount = true
			return 0
		}
		return *v
	}
	decodeField := func(rawField json.RawMessage) (int, []omlxActivityInFlightItem, bool, error) {
		cnt, items, pres, neg, decErr := decodeOMLXCountOrItems(rawField)
		hasNegativeCount = hasNegativeCount || neg
		return cnt, items, pres, decErr
	}
	topWaitingCount, topWaitingItems, topWaitingPres, err := decodeField(raw.Waiting)
	if err != nil {
		return OMLXActivitySnapshot{}, errors.New("invalid omlx activity payload")
	}
	topQueuedCount, topQueuedItems, topQueuedPres, err := decodeField(raw.Queued)
	if err != nil {
		return OMLXActivitySnapshot{}, errors.New("invalid omlx activity payload")
	}
	topPrefillingCount, topPrefillingItems, topPrefillingPres, err := decodeField(raw.Prefilling)
	if err != nil {
		return OMLXActivitySnapshot{}, errors.New("invalid omlx activity payload")
	}
	topGeneratingCount, topGeneratingItems, topGeneratingPres, err := decodeField(raw.Generating)
	if err != nil {
		return OMLXActivitySnapshot{}, errors.New("invalid omlx activity payload")
	}
	topRunningCount, topRunningItems, topRunningPres, err := decodeField(raw.Running)
	if err != nil {
		return OMLXActivitySnapshot{}, errors.New("invalid omlx activity payload")
	}
	rawWaitingReq := readCount(raw.WaitingRequests)
	rawQueuedReq := readCount(raw.QueuedRequests)
	rawPrefillingReq := readCount(raw.PrefillingRequests)
	rawGeneratingReq := readCount(raw.GeneratingRequests)
	rawRunningReq := readCount(raw.RunningRequests)
	rawActiveReq := readCount(raw.ActiveRequests)
	hasTopPhases := (topWaitingPres || raw.WaitingRequests != nil || topQueuedPres || raw.QueuedRequests != nil) &&
		(topPrefillingPres || raw.PrefillingRequests != nil) &&
		(topGeneratingPres || raw.GeneratingRequests != nil || topRunningPres || raw.RunningRequests != nil)
	hasCompleteActivity := raw.ActiveRequests != nil || raw.Requests != nil || hasTopPhases

	topGenerating := max(topGeneratingCount, rawGeneratingReq, 0)
	if len(topGeneratingItems) > 0 || len(topRunningItems) > 0 {
		topGenerating = max(topGenerating, len(topGeneratingItems)+len(topRunningItems))
	} else if topGenerating == 0 {
		topGenerating = max(topRunningCount, rawRunningReq, 0)
	}
	snap := OMLXActivitySnapshot{
		WaitingRequests:    max(topWaitingCount, rawWaitingReq, topQueuedCount, rawQueuedReq, len(topWaitingItems)+len(topQueuedItems), 0),
		PrefillingRequests: max(topPrefillingCount, rawPrefillingReq, 0),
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
		allModelsComplete := am.Models != nil
		var nestedWaiting, nestedPrefilling, nestedGenerating int
		var nestedTokens uint64
		for _, m := range am.Models {
			mWait := readCount(m.WaitingRequests)
			mQueue := readCount(m.QueuedRequests)
			mAct := readCount(m.ActiveRequests)
			mHasWait := m.WaitingRequests != nil || m.QueuedRequests != nil || m.Waiting != nil || m.Queued != nil
			mHasGen := m.Generating != nil || m.Running != nil
			if m.ActiveRequests == nil && !(mHasWait && m.Prefilling != nil && mHasGen) {
				allModelsComplete = false
			}
			modelWaiting := max(mWait, len(m.Waiting), mQueue, len(m.Queued), len(m.Waiting)+len(m.Queued))
			nestedWaiting += modelWaiting
			nestedPrefilling += len(m.Prefilling)
			nestedGenerating += len(m.Generating) + len(m.Running)
			modelActive := max(mAct, modelWaiting+len(m.Prefilling)+len(m.Generating)+len(m.Running))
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
		if amWait := readCount(am.TotalWaitingRequests); amWait > nestedWaiting {
			nestedWaiting = amWait
		}
		if amAct := readCount(am.TotalActiveRequests); amAct > nestedActive {
			nestedActive = amAct
		}
		if am.TotalActiveRequests != nil || allModelsComplete {
			hasCompleteActivity = true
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

	if len(allPrefillOrder) > 0 {
		for _, reqID := range allPrefillOrder {
			fullMax := allPrefillProcessed[reqID]
			if pubMax, inPublic := publicPrefillMax[reqID]; inPublic && fullMax <= pubMax {
				continue
			}
			snap.prefillExtraItems = append(snap.prefillExtraItems, omlxPrefillItem{
				requestID: reqID,
				processed: fullMax,
			})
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
	snap.ActiveRequests = max(rawActiveReq, nestedActive, sumActive, len(raw.Requests), 0)
	snap.activeCountConfirmed = hasCompleteActivity && !hasNegativeCount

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

// wrapOneShotDirectLoopbackHTTPClient wraps base for a single bounded loopback
// call without pooling keep-alive connections across discarded transports.
func wrapOneShotDirectLoopbackHTTPClient(base *http.Client, timeout time.Duration) *http.Client {
	client := wrapDirectLoopbackHTTPClient(base, timeout)
	if tr, ok := client.Transport.(*http.Transport); ok && tr != nil {
		tr.DisableKeepAlives = true
	}
	return client
}

// closeOwnedHTTPTransport closes idle connections on a concrete *http.Transport
// allocated or cloned by a loopback wrapper without touching caller-supplied
// custom RoundTripper implementations.
func closeOwnedHTTPTransport(client *http.Client) {
	if client == nil {
		return
	}
	if tr, ok := client.Transport.(*http.Transport); ok && tr != nil {
		tr.CloseIdleConnections()
	}
}
