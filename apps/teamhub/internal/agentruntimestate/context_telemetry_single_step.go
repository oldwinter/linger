package agentruntimestate

import (
	"encoding/json"
	"math"
	"sort"
	"strconv"
	"strings"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// SingleStepContextResolutionInput provides one usage-bearing Run's persisted
// usage JSON, optional latest usage.updated event payload, and model context
// window so Room and Live Studio share the exact same single-step occupancy
// and legacy cumulative degradation rules.
type SingleStepContextResolutionInput struct {
	RuntimeType              string
	ConfiguredModel          string
	RunUsageRaw              []byte
	ContextWindow            int64
	UsageUpdatedRaw          []byte
	UsageUpdatedLookupFailed bool
}

// SingleStepContextResolution holds the resolved single-step occupancy reading
// (or nil when degraded/unavailable) alongside the selected operation metadata.
type SingleStepContextResolution struct {
	Selected SelectedRunContextUsage
	Last     *RunTokenCounts
	Model    string
	Degraded bool
}

// stampRunUsageRecordedAtMs assigns a strictly monotonic server timestamp to
// each entry in usages relative to any operations already stored on the Run so
// random UUIDv4 operation IDs have an unambiguous chronological order.
func stampRunUsageRecordedAtMs(existingRaw []byte, usages []RunUsage, nowMs int64) []RunUsage {
	var maxRecordedAtMs int64
	for _, entries := range decodeRunUsageMap(existingRaw) {
		for _, entry := range entries {
			if entry.RecordedAtMs > maxRecordedAtMs {
				maxRecordedAtMs = entry.RecordedAtMs
			}
		}
	}
	ts := nowMs
	if ts <= maxRecordedAtMs {
		ts = maxRecordedAtMs + 1
	}
	if ts <= 0 {
		ts = 1
	}
	stamped := make([]RunUsage, len(usages))
	copy(stamped, usages)
	for i := range stamped {
		stamped[i].RecordedAtMs = ts
	}
	return stamped
}

func opMaxRecordedAtMs(entries []RunUsage) int64 {
	var maxTs int64
	for _, entry := range entries {
		if entry.RecordedAtMs > maxTs {
			maxTs = entry.RecordedAtMs
		}
	}
	return maxTs
}

func isASCIIHexByte(b byte) bool {
	return strings.IndexByte("0123456789abcdefABCDEF", b) >= 0
}

func parseUUIDVersion(id string) (byte, bool) {
	if len(id) != 36 {
		return 0, false
	}
	for i := 0; i < 36; i++ {
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if id[i] != '-' {
				return 0, false
			}
			continue
		}
		if !isASCIIHexByte(id[i]) {
			return 0, false
		}
	}
	variant := id[19]
	if variant != '8' && variant != '9' && variant != 'a' && variant != 'b' && variant != 'A' && variant != 'B' {
		return 0, false
	}
	return id[14], true
}

func isUUIDv7(id string) bool {
	version, ok := parseUUIDVersion(id)
	return ok && version == '7'
}

func isRandomUUID(id string) bool {
	version, ok := parseUUIDVersion(id)
	return ok && version != '7'
}

func parseNumericOpKey(id string) (string, uint64, bool) {
	if _, isUUID := parseUUIDVersion(id); isUUID {
		return "", 0, false
	}
	cut := len(id)
	for cut > 0 && id[cut-1] >= '0' && id[cut-1] <= '9' {
		cut--
	}
	if cut == len(id) {
		return "", 0, false
	}
	num, err := strconv.ParseUint(id[cut:], 10, 64)
	if err != nil {
		return "", 0, false
	}
	return id[:cut], num, true
}

func compareOpKeys(byOp map[string][]RunUsage, a, b string) int {
	tsA := opMaxRecordedAtMs(byOp[a])
	tsB := opMaxRecordedAtMs(byOp[b])
	if tsA != tsB {
		if tsA < tsB {
			return -1
		}
		return 1
	}
	prefixA, numA, okA := parseNumericOpKey(a)
	prefixB, numB, okB := parseNumericOpKey(b)
	if okA && okB && prefixA == prefixB && numA != numB {
		if numA < numB {
			return -1
		}
		return 1
	}
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}

func sortedUsageKeys(byOp map[string][]RunUsage) []string {
	keys := make([]string, 0, len(byOp))
	for key := range byOp {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool {
		return compareOpKeys(byOp, keys[i], keys[j]) < 0
	})
	return keys
}

type opUsageSelection struct {
	opID         string
	recordedAtMs int64
	last         *RunTokenCounts
	total        RunTokenCounts
	explicit     bool
	compacted    bool
	model        string
	anyModel     string
	provider     string
	anyProvider  string
}

func buildOpUsageSelection(
	opID string,
	entries []RunUsage,
	runtimeType, configuredModel string,
	allowCumulativeFallback bool,
) opUsageSelection {
	var (
		opLast          *RunTokenCounts
		opTotal         RunTokenCounts
		opExplicit      bool
		opCompacted     bool
		opModel         string
		opAnyModel      string
		opProvider      string
		opAnyProvider   string
		opFallbackTotal RunTokenCounts
	)
	for _, entry := range entries {
		if entry.CompactionCount != nil && *entry.CompactionCount > 0 {
			opCompacted = true
			break
		}
	}
	for _, entry := range entries {
		entryModel := strings.TrimSpace(entry.Model)
		entryProvider := strings.TrimSpace(entry.Provider)
		if entryModel != "" && (opAnyModel == "" || sameTelemetryModel(runtimeType, entryModel, configuredModel)) {
			opAnyModel = entryModel
			opAnyProvider = entryProvider
			opFallbackTotal = entry.RunTokenCounts
		} else if opAnyModel == "" && opFallbackTotal == (RunTokenCounts{}) {
			opAnyProvider = entryProvider
			opFallbackTotal = entry.RunTokenCounts
		}
		candidate := entry.Last
		explicit := candidate != nil
		// Never backfill cumulative RunTokenCounts after a compaction in the
		// operation when explicit single-step Last was omitted (e.g., Codex or
		// Claude post-compaction turn with lagging rollout).
		if candidate == nil && allowCumulativeFallback && !opCompacted && (entry.Input > 0 || entry.CacheRead > 0 || entry.CacheWrite > 0 || entry.Output > 0) {
			fallback := entry.RunTokenCounts
			candidate = &fallback
		}
		if candidate != nil && shouldReplaceOpLastCandidate(
			runtimeType,
			opLast, opExplicit, opModel,
			*candidate, explicit, entryModel,
			configuredModel,
		) {
			copied := *candidate
			opLast = &copied
			opTotal = entry.RunTokenCounts
			opExplicit = explicit
			opModel = entryModel
			opProvider = entryProvider
		}
	}
	sel := opUsageSelection{
		opID:         opID,
		recordedAtMs: opMaxRecordedAtMs(entries),
		last:         opLast,
		explicit:     opExplicit,
		compacted:    opCompacted,
		anyModel:     opAnyModel,
		anyProvider:  opAnyProvider,
	}
	if opLast != nil {
		sel.total = opTotal
		sel.model = opModel
		sel.provider = opProvider
	} else {
		sel.total = opFallbackTotal
		sel.model = opAnyModel
		sel.provider = opAnyProvider
	}
	return sel
}

func opGroupHasDeterministicIDOrder(group []opUsageSelection) bool {
	if len(group) <= 1 {
		return true
	}
	allV7 := true
	for _, item := range group {
		if !isUUIDv7(item.opID) {
			allV7 = false
			break
		}
	}
	if allV7 {
		return true
	}
	firstPrefix, prevNum, ok := parseNumericOpKey(group[0].opID)
	if !ok {
		return false
	}
	for i := 1; i < len(group); i++ {
		prefix, num, itemOK := parseNumericOpKey(group[i].opID)
		if !itemOK || prefix != firstPrefix || num <= prevNum {
			return false
		}
		prevNum = num
	}
	return true
}

func opGroupAllAgreeOnLast(group []opUsageSelection) bool {
	if len(group) <= 1 {
		return true
	}
	first := group[0].last
	for i := 1; i < len(group); i++ {
		cur := group[i].last
		if (first == nil) != (cur == nil) {
			return false
		}
		if first != nil && !sameCoreTokenCounts(*first, *cur) {
			return false
		}
	}
	return true
}

func disambiguateOpGroupByUsageUpdated(
	runtimeType string,
	group []opUsageSelection,
	updated persistedUsageUpdatedSnapshot,
) (opUsageSelection, bool) {
	if updated.HasLastUsage && tokenCountSum(updated.LastUsage) > 0 {
		var matched []opUsageSelection
		for _, item := range group {
			if item.last == nil || !sameCoreTokenCounts(*item.last, updated.LastUsage) {
				continue
			}
			itemModel := item.model
			if !isConcreteTelemetryModel(runtimeType, itemModel) {
				itemModel = item.anyModel
			}
			if isConcreteTelemetryModel(runtimeType, updated.Model) &&
				isConcreteTelemetryModel(runtimeType, itemModel) &&
				!sameTelemetryModel(runtimeType, itemModel, updated.Model) {
				continue
			}
			matched = append(matched, item)
		}
		if len(matched) > 0 {
			if updated.HasCumulativeUsage {
				for _, item := range matched {
					if sameCoreTokenCounts(item.total, updated.CumulativeUsage) {
						return item, true
					}
				}
			}
			return matched[len(matched)-1], true
		}
	}
	if updated.HasCumulativeUsage && tokenCountSum(updated.CumulativeUsage) > 0 {
		var matched []opUsageSelection
		for _, item := range group {
			if !sameCoreTokenCounts(item.total, updated.CumulativeUsage) {
				continue
			}
			itemModel := item.model
			if !isConcreteTelemetryModel(runtimeType, itemModel) {
				itemModel = item.anyModel
			}
			if isConcreteTelemetryModel(runtimeType, updated.Model) &&
				isConcreteTelemetryModel(runtimeType, itemModel) &&
				!sameTelemetryModel(runtimeType, itemModel, updated.Model) {
				continue
			}
			matched = append(matched, item)
		}
		if len(matched) == 1 {
			return matched[0], true
		}
	}
	return opUsageSelection{}, false
}

// SelectRunContextUsageWithHint selects the latest operation's single-step
// context occupancy candidate from one Run's persisted usage JSON using
// recorded_at_ms chronology first, usage.updated disambiguation for legacy
// un-timestamped random UUIDv4 operation IDs, and fail-closed degradation when
// un-timestamped random UUIDv4 operations disagree without an ordering signal.
func SelectRunContextUsageWithHint(
	raw []byte,
	runtimeType, configuredModel string,
	updatedRaw []byte,
) SelectedRunContextUsage {
	runtimeType = strings.TrimSpace(runtimeType)
	configuredModel = strings.TrimSpace(configuredModel)
	allowCumulativeFallback := !IsACPRuntimeType(runtimeType)
	byOp := decodeRunUsageMap(raw)
	if len(byOp) == 0 {
		return SelectedRunContextUsage{}
	}

	keys := sortedUsageKeys(byOp)
	candidates := make([]opUsageSelection, 0, len(keys))
	for _, opID := range keys {
		entries := byOp[opID]
		if len(entries) == 0 {
			continue
		}
		candidates = append(candidates, buildOpUsageSelection(
			opID,
			entries,
			runtimeType,
			configuredModel,
			allowCumulativeFallback,
		))
	}
	if len(candidates) == 0 {
		return SelectedRunContextUsage{}
	}

	chosen := candidates[len(candidates)-1]
	ambiguous := false
	if len(candidates) > 1 {
		maxTs := chosen.recordedAtMs
		topStart := len(candidates) - 1
		for topStart > 0 && candidates[topStart-1].recordedAtMs == maxTs {
			topStart--
		}
		topGroup := candidates[topStart:]
		if len(topGroup) > 1 && !opGroupHasDeterministicIDOrder(topGroup) {
			updated := parsePersistedUsageUpdatedSnapshot(updatedRaw)
			if matched, ok := disambiguateOpGroupByUsageUpdated(runtimeType, topGroup, updated); ok {
				chosen = matched
			} else {
				hasRandomUUID := false
				for _, item := range topGroup {
					if isRandomUUID(item.opID) {
						hasRandomUUID = true
						break
					}
				}
				if hasRandomUUID && !opGroupAllAgreeOnLast(topGroup) {
					ambiguous = true
					chosen.last = nil
					chosen.explicit = false
				}
			}
		}
	}

	anyModel := chosen.anyModel
	if anyModel == "" {
		for i := len(candidates) - 1; i >= 0; i-- {
			if candidates[i].anyModel != "" {
				anyModel = candidates[i].anyModel
				break
			}
		}
	}
	provider := chosen.provider
	if provider == "" {
		provider = chosen.anyProvider
	}
	return SelectedRunContextUsage{
		Last:             chosen.last,
		Total:            chosen.total,
		Explicit:         chosen.explicit,
		Model:            chosen.model,
		AnyModel:         anyModel,
		Provider:         provider,
		HasEntries:       true,
		AmbiguousOpOrder: ambiguous,
		Compacted:        chosen.compacted,
	}
}

func isConcreteTelemetryModel(runtimeType, model string) bool {
	trimmed := strings.TrimSpace(model)
	if trimmed == "" || strings.EqualFold(trimmed, "default") {
		return false
	}
	rt := strings.TrimSpace(runtimeType)
	if rt != "" && strings.EqualFold(trimmed, rt+"-default") {
		return false
	}
	return true
}

func normalizeAntigravityModelID(model string) string {
	normalized := strings.ToLower(strings.TrimSpace(model))
	if normalized == "" {
		return ""
	}
	if slash := strings.LastIndexByte(normalized, '/'); slash >= 0 && slash+1 < len(normalized) {
		normalized = normalized[slash+1:]
	}
	normalized = strings.ReplaceAll(normalized, "_", "-")
	normalized = strings.TrimPrefix(normalized, "model-")
	return strings.TrimSpace(normalized)
}

func sameTelemetryModel(runtimeType, a, b string) bool {
	left := strings.TrimSpace(a)
	right := strings.TrimSpace(b)
	if left == "" || right == "" {
		return false
	}
	switch strings.TrimSpace(runtimeType) {
	case "pi":
		left = NormalizeLocalPiModel(left)
		right = NormalizeLocalPiModel(right)
	case "antigravity":
		left = normalizeAntigravityModelID(left)
		right = normalizeAntigravityModelID(right)
	}
	return strings.EqualFold(left, right)
}

func (s persistedUsageUpdatedSnapshot) isVerifiedSingleStepSourceFor(runtimeType string) bool {
	switch s.LastUsageSource {
	case "transcript_step", "context_used":
		return true
	case "native_step":
		return !IsACPRuntimeType(runtimeType)
	default:
		return false
	}
}

func (s persistedUsageUpdatedSnapshot) hasReliableSingleStepLast(
	runtimeType, expectedModel string,
	contextWindow int64,
) bool {
	if !s.HasLastUsage || s.RequestCount <= 0 || tokenCountSum(s.LastUsage) <= 0 {
		return false
	}
	if isConcreteTelemetryModel(runtimeType, s.Model) &&
		isConcreteTelemetryModel(runtimeType, expectedModel) &&
		!sameTelemetryModel(runtimeType, s.Model, expectedModel) {
		return false
	}
	if s.isVerifiedSingleStepSourceFor(runtimeType) {
		return !IsOverWindowContextUsage(s.LastUsage, contextWindow)
	}
	if IsACPRuntimeType(runtimeType) {
		if !isUsedOnlyTokenCounts(s.LastUsage) {
			if s.RequestCount <= 1 || (s.ToolCount > 0 && s.RequestCount <= s.ToolCount) {
				return false
			}
		}
	} else if s.RequestCount <= 1 {
		return false
	}
	return !IsOverWindowContextUsage(s.LastUsage, contextWindow)
}

// isLegacyACPCumulativeAsLast detects persisted historical Antigravity/BYOR
// multi-tool runs (both single-prompt last==total and multi-prompt last!=total,
// and mixed-version runs where RunTimeline scrubbed last_usage to 0) where an
// older daemon copied turn-cumulative PromptResponse usage into RunUsage.Last.
func isLegacyACPCumulativeAsLast(
	runtimeType, expectedModel string,
	lastCounts, runTotalCounts RunTokenCounts,
	updated persistedUsageUpdatedSnapshot,
) bool {
	if !IsACPRuntimeType(runtimeType) {
		return false
	}
	if isUsedOnlyTokenCounts(lastCounts) {
		return false
	}
	if isConcreteTelemetryModel(runtimeType, updated.Model) &&
		isConcreteTelemetryModel(runtimeType, expectedModel) &&
		!sameTelemetryModel(runtimeType, updated.Model, expectedModel) {
		return false
	}
	if updated.isVerifiedSingleStepSourceFor(runtimeType) &&
		updated.HasLastUsage && tokenCountSum(updated.LastUsage) > 0 &&
		sameCoreTokenCounts(updated.LastUsage, lastCounts) {
		return false
	}
	if updated.ToolCount < 2 || updated.RequestCount <= 0 || updated.RequestCount > updated.ToolCount {
		return false
	}
	if updated.HasLastUsage && tokenCountSum(updated.LastUsage) > 0 {
		if sameCoreTokenCounts(updated.LastUsage, lastCounts) {
			return true
		}
		if updated.HasCumulativeUsage &&
			!isUsedOnlyTokenCounts(updated.LastUsage) &&
			sameCoreTokenCounts(updated.CumulativeUsage, runTotalCounts) {
			return true
		}
	}
	if updated.HasCumulativeUsage &&
		(sameCoreTokenCounts(updated.CumulativeUsage, runTotalCounts) ||
			sameCoreTokenCounts(updated.CumulativeUsage, lastCounts)) {
		return true
	}
	return sameCoreTokenCounts(lastCounts, runTotalCounts)
}

// ResolveRunSingleStepContextUsage applies the unified single-step context
// occupancy contract (operation ordering, over-window rejection, legacy ACP
// multi-tool cumulative rejection, fail-closed lookup error handling, and
// safe multi-step recovery) shared by Room telemetry and Live Studio.
func ResolveRunSingleStepContextUsage(in SingleStepContextResolutionInput) SingleStepContextResolution {
	runtimeType := strings.TrimSpace(in.RuntimeType)
	configuredModel := strings.TrimSpace(in.ConfiguredModel)
	selected := SelectRunContextUsageWithHint(in.RunUsageRaw, runtimeType, configuredModel, in.UsageUpdatedRaw)
	if !selected.HasEntries {
		return SingleStepContextResolution{Selected: selected}
	}

	expectedModel := selected.Model
	if !isConcreteTelemetryModel(runtimeType, expectedModel) {
		expectedModel = selected.AnyModel
	}
	if !isConcreteTelemetryModel(runtimeType, expectedModel) {
		expectedModel = configuredModel
	}

	if selected.AmbiguousOpOrder {
		// Un-timestamped random UUIDv4 operations already failed disambiguation
		// against UsageUpdatedRaw; never recover from an unmatched hint.
		return SingleStepContextResolution{
			Selected: selected,
			Last:     nil,
			Model:    expectedModel,
			Degraded: true,
		}
	}

	last := selected.Last
	if in.UsageUpdatedLookupFailed && IsACPRuntimeType(runtimeType) && last != nil && !isUsedOnlyTokenCounts(*last) {
		return SingleStepContextResolution{
			Selected: selected,
			Last:     nil,
			Model:    expectedModel,
			Degraded: true,
		}
	}

	updated := parsePersistedUsageUpdatedSnapshot(in.UsageUpdatedRaw)
	overWindow := last != nil && IsOverWindowContextUsage(*last, in.ContextWindow)
	legacyACPCumulative := last != nil && isLegacyACPCumulativeAsLast(
		runtimeType,
		expectedModel,
		*last,
		selected.Total,
		updated,
	)
	if !selected.Compacted &&
		(overWindow || legacyACPCumulative || !selected.Explicit) &&
		updated.hasReliableSingleStepLast(runtimeType, expectedModel, in.ContextWindow) {
		recovered := updated.LastUsage
		last = &recovered
		overWindow = false
		legacyACPCumulative = false
	}
	if overWindow || legacyACPCumulative {
		last = nil
	}
	return SingleStepContextResolution{
		Selected: selected,
		Last:     last,
		Model:    expectedModel,
		Degraded: overWindow || legacyACPCumulative || selected.AmbiguousOpOrder,
	}
}

func applyPersistedUsageUpdatedKV(
	last *httpapi.RoomContextLastUsage,
	raw []byte,
	runtimeType, expectedModel string,
) {
	if last == nil || len(raw) == 0 {
		return
	}
	var payload struct {
		Model                string   `json:"model"`
		KVHitRatio           *float64 `json:"kv_hit_ratio"`
		CumulativeKVHitRatio *float64 `json:"cumulative_kv_hit_ratio"`
		KVDegradedReason     *string  `json:"kv_degraded_reason"`
	}
	if json.Unmarshal(raw, &payload) != nil {
		return
	}
	if isConcreteTelemetryModel(runtimeType, payload.Model) &&
		isConcreteTelemetryModel(runtimeType, expectedModel) &&
		!sameTelemetryModel(runtimeType, payload.Model, expectedModel) {
		return
	}
	if payload.KVHitRatio != nil && !math.IsNaN(*payload.KVHitRatio) && !math.IsInf(*payload.KVHitRatio, 0) {
		v := clampFloat64(*payload.KVHitRatio, 0, 1)
		last.KvHitRatio = &v
	}
	if payload.CumulativeKVHitRatio != nil && !math.IsNaN(*payload.CumulativeKVHitRatio) && !math.IsInf(*payload.CumulativeKVHitRatio, 0) {
		v := clampFloat64(*payload.CumulativeKVHitRatio, 0, 1)
		last.CumulativeKvHitRatio = &v
	}
	if payload.KVDegradedReason != nil {
		if reason := strings.TrimSpace(*payload.KVDegradedReason); reason != "" && len(reason) <= 64 {
			last.KvDegradedReason = &reason
		}
	}
}
