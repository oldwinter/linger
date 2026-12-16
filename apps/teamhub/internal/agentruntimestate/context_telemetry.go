package agentruntimestate

import (
	"encoding/json"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	// minimalInstructionsMaxContextWindow matches MINIMAL_INSTRUCTIONS_MAX_CONTEXT_WINDOW
	// in apps/node-services/src/agent/prompt/instruction-tier.ts.
	minimalInstructionsMaxContextWindow = 64 * 1024
	// compactInstructionsMaxContextWindow matches COMPACT_INSTRUCTIONS_MAX_CONTEXT_WINDOW
	// in apps/node-services/src/agent/prompt/instruction-tier.ts.
	compactInstructionsMaxContextWindow = 128 * 1024

	// Pi compaction thresholds mirrored from apps/computer/local-daemon/internal/provider/native/pi_compaction_settings.go.
	piMinCompactionReserveTokens    = 6144
	piMaxCompactionReserveTokens    = 16384
	piLocalSoftCompactionMinWindow  = 16 * 1024
	piLocalSoftCompactionMaxWindow  = 64 * 1024
	piLocalSoftCompaction32KWindow  = 32 * 1024
	piLocalSoftCompaction32KTrigger = 20 * 1024
	piLocalSoftCompaction64KTrigger = 24 * 1024

	// claudeStandardContextWindow and claudeExtendedContextWindow match
	// claudeSubscriptionWindow in apps/node-services/src/agent/runner-gateway/local-computer-management.ts.
	claudeStandardContextWindow = 200_000
	claudeExtendedContextWindow = 1_000_000

	// sessionCheckpointTolerance avoids flagging a normal post-run checkpoint as post-compaction staleness.
	sessionCheckpointTolerance = 2 * time.Second
)

// LocalModelContextEntry holds the loaded state and context window sizes of one
// Pi local model recorded in local_computer_model_snapshots.
type LocalModelContextEntry struct {
	State                  string
	ContextTokens          int64
	EffectiveContextTokens int64
}

type storedLocalModelsSnapshot struct {
	Available bool `json:"available"`
	Models    []struct {
		PiModel          string `json:"pi_model"`
		State            string `json:"state"`
		ContextTokens    int64  `json:"context_tokens"`
		EffectivePosture *struct {
			ContextTokens int64 `json:"context_tokens"`
		} `json:"effective_posture"`
	} `json:"models"`
}

type storedRuntimeModelDiagnostic struct {
	ID            string `json:"id"`
	IsDefault     bool   `json:"is_default"`
	ContextWindow int64  `json:"context_window"`
	Link          string `json:"link"`
}

type storedRuntimeDiagnosticsEntry struct {
	Type              string                          `json:"type"`
	Models            *[]storedRuntimeModelDiagnostic `json:"models"`
	ModelCatalogError json.RawMessage                 `json:"model_catalog_error"`
}

type storedCompactionState struct {
	SucceededRuns     int32 `json:"succeeded_runs"`
	PeriodStartedAtMs int64 `json:"period_started_at_ms"`
	LastRunAtMs       int64 `json:"last_run_at_ms"`
	NoticePending     bool  `json:"notice_pending"`
}

// NormalizeLocalPiModel strips the legacy Bifrost "localmodels-library/" prefix
// so model IDs match localmodels-lib-<slug>/<served> across snapshots and diagnostics.
func NormalizeLocalPiModel(piModel string) string {
	trimmed := strings.TrimSpace(piModel)
	if rest, ok := strings.CutPrefix(trimmed, "localmodels-library/"); ok && strings.HasPrefix(rest, "localmodels-lib-") {
		return rest
	}
	return trimmed
}

// IsLocalPiModel reports whether modelID targets a local inference model running
// under Pi (direct library, llama.cpp, oMLX, MLX, or local backend behind extgw-magpie).
func IsLocalPiModel(modelID string) bool {
	lower := strings.ToLower(strings.TrimSpace(modelID))
	if lower == "" {
		return false
	}
	if lower == "pi-default" || lower == "localmodels/localmodels-agent" {
		return true
	}
	if inner, ok := strings.CutPrefix(lower, "extgw-magpie/"); ok {
		return strings.HasPrefix(inner, "omlx/") ||
			strings.HasPrefix(inner, "o-mlx/") ||
			strings.HasPrefix(inner, "omlx-server/") ||
			strings.HasPrefix(inner, "omlx-serve/") ||
			strings.HasPrefix(inner, "mlx/") ||
			strings.HasPrefix(inner, "mlx-lm/") ||
			strings.HasPrefix(inner, "mlx-serve/") ||
			strings.HasPrefix(inner, "ollama/") ||
			strings.HasPrefix(inner, "lmstudio/") ||
			strings.HasPrefix(inner, "lm-studio/") ||
			strings.HasPrefix(inner, "local-llama/") ||
			strings.HasPrefix(inner, "llama.cpp/") ||
			strings.HasPrefix(inner, "llamacpp/")
	}
	return strings.HasPrefix(lower, "localmodels-lib-") ||
		strings.HasPrefix(lower, "localmodels-library/") ||
		strings.HasPrefix(lower, "local-llama/") ||
		strings.HasPrefix(lower, "omlx/") ||
		strings.HasPrefix(lower, "omlx-") ||
		strings.HasPrefix(lower, "o-mlx/") ||
		strings.HasPrefix(lower, "o-mlx-") ||
		strings.HasPrefix(lower, "mlx/") ||
		strings.HasPrefix(lower, "mlx-")
}

// ClaudeSubscriptionContextWindow returns Anthropic's subscription context window
// fallback when Claude diagnostics omit context_window.
func ClaudeSubscriptionContextWindow(modelID string) int64 {
	if strings.HasSuffix(strings.TrimSpace(modelID), "[1m]") {
		return claudeExtendedContextWindow
	}
	return claudeStandardContextWindow
}

// ParseLocalModelContextWindows indexes a Computer's stored local_models snapshot
// by normalized Pi model ID.
func ParseLocalModelContextWindows(rawSnapshot []byte) map[string]LocalModelContextEntry {
	if len(rawSnapshot) == 0 {
		return nil
	}
	var snap storedLocalModelsSnapshot
	if json.Unmarshal(rawSnapshot, &snap) != nil || !snap.Available || len(snap.Models) == 0 {
		return nil
	}
	index := make(map[string]LocalModelContextEntry, len(snap.Models))
	for _, model := range snap.Models {
		key := NormalizeLocalPiModel(model.PiModel)
		if key == "" {
			continue
		}
		entry := LocalModelContextEntry{
			State:         strings.TrimSpace(model.State),
			ContextTokens: max(model.ContextTokens, 0),
		}
		if model.EffectivePosture != nil && model.EffectivePosture.ContextTokens > 0 {
			entry.EffectiveContextTokens = model.EffectivePosture.ContextTokens
		}
		index[key] = entry
	}
	return index
}

// ResolveModelContextWindow resolves the effective context window in tokens for
// a Runtime model, preferring Pi loaded effective posture when available and
// applying Anthropic's Claude subscription fallback when context_window is 0.
func ResolveModelContextWindow(
	runtimeType, modelID string,
	reported int64,
	link string,
	localModels map[string]LocalModelContextEntry,
) int64 {
	if runtimeType == "pi" && len(localModels) > 0 {
		if localModel, ok := localModels[NormalizeLocalPiModel(modelID)]; ok {
			if localModel.State == "loaded" {
				if localModel.EffectiveContextTokens > 0 {
					return localModel.EffectiveContextTokens
				}
				if reported > 0 {
					return reported
				}
				if localModel.ContextTokens > 0 {
					return localModel.ContextTokens
				}
			} else if localModel.ContextTokens > 0 {
				return localModel.ContextTokens
			}
		}
	}
	if reported > 0 {
		return reported
	}
	if runtimeType == "claude" && strings.TrimSpace(link) == "subscription" {
		return ClaudeSubscriptionContextWindow(modelID)
	}
	return 0
}

// ResolveModelMetadataFromDiagnostics looks up a model's resolved ID, effective
// context window, link mode, and local-inference flag from stored Computer
// runtime diagnostics and optional local model library snapshot.
func ResolveModelMetadataFromDiagnostics(
	rawDiagnostics, rawLocalSnapshot []byte,
	runtimeType, modelID string,
) (resolvedModelID string, contextWindow int64, link string, isLocal bool) {
	resolvedModelID = strings.TrimSpace(modelID)
	localModels := ParseLocalModelContextWindows(rawLocalSnapshot)

	var matched *storedRuntimeModelDiagnostic
	if len(rawDiagnostics) > 0 {
		if active, err := ActiveLocalRuntimeDiagnostics(rawDiagnostics); err == nil {
			var entries []storedRuntimeDiagnosticsEntry
			if json.Unmarshal(active, &entries) == nil {
				for _, entry := range entries {
					if entry.Type != runtimeType || entry.Models == nil ||
						(len(entry.ModelCatalogError) > 0 && string(entry.ModelCatalogError) != "null") {
						continue
					}
					models := *entry.Models
					normalizedTarget := NormalizeLocalPiModel(resolvedModelID)
					for i := range models {
						candidate := &models[i]
						if candidate.ID == resolvedModelID ||
							(runtimeType == "pi" && normalizedTarget != "" && NormalizeLocalPiModel(candidate.ID) == normalizedTarget) {
							matched = candidate
							break
						}
					}
					if matched == nil && (resolvedModelID == "" || resolvedModelID == runtimeType+"-default") && len(models) > 0 {
						for i := range models {
							if models[i].IsDefault {
								matched = &models[i]
								break
							}
						}
						if matched == nil {
							matched = &models[0]
						}
					}
					break
				}
			}
		}
	}

	var reportedWindow int64
	if matched != nil {
		if resolvedModelID == "" || resolvedModelID == runtimeType+"-default" {
			resolvedModelID = strings.TrimSpace(matched.ID)
		}
		reportedWindow = matched.ContextWindow
		link = strings.TrimSpace(matched.Link)
	}
	contextWindow = ResolveModelContextWindow(runtimeType, resolvedModelID, reportedWindow, link, localModels)
	if runtimeType == "pi" {
		_, inLocalLibrary := localModels[NormalizeLocalPiModel(resolvedModelID)]
		isLocal = inLocalLibrary || IsLocalPiModel(resolvedModelID)
	}
	return resolvedModelID, contextWindow, link, isLocal
}

// PiCompactionThresholdTokens computes the token threshold at which Pi triggers
// auto-compaction for modelID at contextWindow, returning 0 for non-Pi runtimes
// or unknown windows.
func PiCompactionThresholdTokens(runtimeType, modelID string, contextWindow int64) int64 {
	if runtimeType != "pi" || contextWindow <= 0 {
		return 0
	}
	var reserve int64
	if IsLocalPiModel(modelID) && contextWindow > piLocalSoftCompactionMinWindow && contextWindow <= piLocalSoftCompactionMaxWindow {
		var softTrigger int64
		if contextWindow <= piLocalSoftCompaction32KWindow {
			softTrigger = min(piLocalSoftCompaction32KTrigger, max(contextWindow/2, contextWindow-piMinCompactionReserveTokens))
		} else {
			span := int64(piLocalSoftCompactionMaxWindow - piLocalSoftCompaction32KWindow)
			triggerDelta := int64(piLocalSoftCompaction64KTrigger - piLocalSoftCompaction32KTrigger)
			softTrigger = piLocalSoftCompaction32KTrigger + ((contextWindow-piLocalSoftCompaction32KWindow)*triggerDelta)/span
		}
		reserve = contextWindow - softTrigger
		if reserve < piMinCompactionReserveTokens {
			reserve = min(piMinCompactionReserveTokens, contextWindow/2)
		}
	} else {
		reserve = min(max(contextWindow/4, piMinCompactionReserveTokens), piMaxCompactionReserveTokens)
		if half := contextWindow / 2; reserve > half {
			reserve = half
		}
	}
	threshold := contextWindow - reserve
	if threshold <= 0 || threshold >= contextWindow {
		return 0
	}
	return threshold
}

// InstructionTierForContextWindow derives the prompt sizing tier matching
// apps/node-services/src/agent/prompt/instruction-tier.ts.
func InstructionTierForContextWindow(contextWindow int64) httpapi.RoomContextInstructionTier {
	if contextWindow <= 0 {
		return httpapi.RoomContextInstructionTierFull
	}
	if contextWindow <= minimalInstructionsMaxContextWindow {
		return httpapi.RoomContextInstructionTierMinimal
	}
	if contextWindow <= compactInstructionsMaxContextWindow {
		return httpapi.RoomContextInstructionTierCompact
	}
	return httpapi.RoomContextInstructionTierFull
}

// SummarizeRunUsageJSON aggregates persisted agent_local_runs.usage JSONB into
// a compact RoomRunUsageSummary, returning nil when no valid usage exists.
func SummarizeRunUsageJSON(raw []byte) *httpapi.RoomRunUsageSummary {
	byOp := decodeRunUsageMap(raw)
	if len(byOp) == 0 {
		return nil
	}
	opIDs := sortedUsageKeys(byOp)
	var (
		input       int64
		cacheRead   int64
		cacheWrite  int64
		output      int64
		reasoning   int64
		hasReason   bool
		compactions int64
		model       string
		provider    string
		found       bool
	)
	for _, opID := range opIDs {
		for _, entry := range byOp[opID] {
			found = true
			input += max(entry.Input, 0)
			cacheRead += max(entry.CacheRead, 0)
			cacheWrite += max(entry.CacheWrite, 0)
			output += max(entry.Output, 0)
			if entry.Reasoning != nil {
				hasReason = true
				reasoning += max(*entry.Reasoning, 0)
			}
			if entry.CompactionCount != nil && *entry.CompactionCount > 0 {
				compactions += *entry.CompactionCount
			}
			if trimmed := strings.TrimSpace(entry.Model); trimmed != "" {
				model = trimmed
			}
			if trimmed := strings.TrimSpace(entry.Provider); trimmed != "" {
				provider = trimmed
			}
		}
	}
	if !found {
		return nil
	}
	total := input + cacheRead + cacheWrite + output
	summary := &httpapi.RoomRunUsageSummary{
		Input:       input,
		CacheRead:   cacheRead,
		CacheWrite:  cacheWrite,
		Output:      output,
		TotalTokens: total,
	}
	if hasReason {
		summary.Reasoning = &reasoning
	}
	if compactions > 0 {
		summary.CompactionCount = &compactions
	}
	if model != "" {
		summary.Model = &model
	}
	if provider != "" {
		summary.Provider = &provider
	}
	return summary
}

// RoomContextRunUsageRow carries one persisted run's usage JSON and timestamps
// for projecting room-level context telemetry.
type RoomContextRunUsageRow struct {
	RunID                     string
	Status                    string
	Usage                     []byte
	EstimatedContextBreakdown []byte
	CreatedAt                 pgtype.Timestamptz
	FinishedAt                pgtype.Timestamptz
	UpdatedAt                 pgtype.Timestamptz
}

// RoomAgentContextTelemetryInput holds the database facts for one Agent member
// in a Room or Side Chat.
type RoomAgentContextTelemetryInput struct {
	AgentActorID              string
	AgentDisplayName          string
	RuntimeType               string
	RuntimeModel              string
	RuntimeDiagnostics        []byte
	LocalModelSnapshot        []byte
	HasContext                bool
	HasSession                bool
	SessionUpdatedAt          pgtype.Timestamptz
	CompactionState           []byte
	ContextUpdatedAt          pgtype.Timestamptz
	Runs                      []RoomContextRunUsageRow
	LatestUsageUpdatedPayload []byte
	UsageUpdatedByRunID       map[string][]byte
}

// SelectedRunContextUsage captures the latest operation's single-step context
// candidate and cumulative reference totals from one Run's persisted usage map.
type SelectedRunContextUsage struct {
	Last       *RunTokenCounts
	Total      RunTokenCounts
	Explicit   bool
	Model      string
	AnyModel   string
	HasEntries bool
}

// IsACPRuntimeType reports whether runtimeType uses ACP (Antigravity or BYOR),
// where cumulative turn totals must never be treated as single-step occupancy.
func IsACPRuntimeType(runtimeType string) bool {
	trimmed := strings.TrimSpace(runtimeType)
	return trimmed == "antigravity" || isBYORRuntimeType(trimmed)
}

// HasRunUsageEntries reports whether raw persisted run usage JSON contains at
// least one non-empty operation usage entry (ignoring empty arrays such as
// {"op_1":[]}).
func HasRunUsageEntries(raw []byte) bool {
	byOp := decodeRunUsageMap(raw)
	for _, entries := range byOp {
		if len(entries) > 0 {
			return true
		}
	}
	return false
}

// SelectRunContextUsage selects the latest operation's single-step context
// occupancy candidate from one Run's persisted usage JSON, matching Room
// context telemetry rules (no ACP cumulative fallback, latest operation wins
// across compactions, explicit Last and configured model win within an op).
func SelectRunContextUsage(raw []byte, runtimeType, configuredModel string) SelectedRunContextUsage {
	runtimeType = strings.TrimSpace(runtimeType)
	configuredModel = strings.TrimSpace(configuredModel)
	allowCumulativeFallback := !IsACPRuntimeType(runtimeType)
	byOp := decodeRunUsageMap(raw)
	if len(byOp) == 0 {
		return SelectedRunContextUsage{}
	}
	var selected SelectedRunContextUsage
	for _, opID := range sortedUsageKeys(byOp) {
		entries := byOp[opID]
		if len(entries) == 0 {
			continue
		}
		var (
			opLast          *RunTokenCounts
			opTotal         RunTokenCounts
			opExplicit      bool
			opModel         string
			opAnyModel      string
			opFallbackTotal RunTokenCounts
		)
		for _, entry := range entries {
			entryModel := strings.TrimSpace(entry.Model)
			if entryModel != "" && (opAnyModel == "" || sameTelemetryModel(runtimeType, entryModel, configuredModel)) {
				opAnyModel = entryModel
				opFallbackTotal = entry.RunTokenCounts
			} else if opAnyModel == "" && opFallbackTotal == (RunTokenCounts{}) {
				opFallbackTotal = entry.RunTokenCounts
			}
			candidate := entry.Last
			explicit := candidate != nil
			if candidate == nil && allowCumulativeFallback && (entry.Input > 0 || entry.CacheRead > 0 || entry.CacheWrite > 0 || entry.Output > 0) {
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
			}
		}
		selected.HasEntries = true
		selected.Last = opLast
		selected.Explicit = opExplicit
		if opLast != nil {
			selected.Total = opTotal
			selected.Model = opModel
		} else {
			selected.Total = opFallbackTotal
			selected.Model = opAnyModel
		}
		if opAnyModel != "" {
			selected.AnyModel = opAnyModel
		}
	}
	return selected
}

// BuildRoomAgentContextTelemetry projects an Agent's persisted runs, session
// state, compaction state, and model catalog into a public RoomAgentContextTelemetry record.
func BuildRoomAgentContextTelemetry(input RoomAgentContextTelemetryInput) httpapi.RoomAgentContextTelemetry {
	runtimeType := strings.TrimSpace(input.RuntimeType)
	configuredModel := strings.TrimSpace(input.RuntimeModel)

	var (
		sessionInput            int64
		sessionCacheRead        int64
		sessionCacheWrite       int64
		sessionOutput           int64
		sessionReasoning        int64
		sessionRunCount         int32
		compactionTotal         int64
		latestRunID             string
		latestUsageRunID        string
		latestUsage             *RunTokenCounts
		latestUsageTotal        RunTokenCounts
		latestUsageFromExplicit bool
		latestUsageStatus       string
		latestUsageModel        string
		latestUsageRunTime      time.Time
		hasLatestUsageTime      bool
		hasAnyUsageRun          bool
		latestEstimated         *EstimatedContextBreakdown
	)

	for _, run := range input.Runs {
		if runID := strings.TrimSpace(run.RunID); runID != "" {
			latestRunID = runID
		}
		if parsedEst, ok := parseEstimatedContextBreakdown(run.EstimatedContextBreakdown); ok {
			latestEstimated = parsedEst
		}
		byOp := decodeRunUsageMap(run.Usage)
		if len(byOp) == 0 {
			continue
		}
		for _, opID := range sortedUsageKeys(byOp) {
			for _, entry := range byOp[opID] {
				sessionInput += max(entry.Input, 0)
				sessionCacheRead += max(entry.CacheRead, 0)
				sessionCacheWrite += max(entry.CacheWrite, 0)
				sessionOutput += max(entry.Output, 0)
				if entry.Reasoning != nil {
					sessionReasoning += max(*entry.Reasoning, 0)
				}
				if entry.CompactionCount != nil && *entry.CompactionCount > 0 {
					compactionTotal += *entry.CompactionCount
				}
			}
		}
		selected := SelectRunContextUsage(run.Usage, runtimeType, configuredModel)
		if !selected.HasEntries {
			continue
		}
		sessionRunCount++
		hasAnyUsageRun = true
		latestUsageRunID = strings.TrimSpace(run.RunID)
		latestUsage = selected.Last
		latestUsageTotal = selected.Total
		latestUsageFromExplicit = selected.Explicit
		latestUsageStatus = strings.TrimSpace(run.Status)
		if selected.Model != "" {
			latestUsageModel = selected.Model
		} else if selected.AnyModel != "" {
			latestUsageModel = selected.AnyModel
		}
		if runTime, ok := runEffectiveTime(run); ok {
			latestUsageRunTime = runTime
			hasLatestUsageTime = true
		}
	}

	// Prefer the configured model when resolving diagnostics, or fall back to
	// the model reported by the latest usage entry when configuration is empty
	// or uses a legacy "<runtime>-default" alias.
	lookupModel := configuredModel
	if (lookupModel == "" || lookupModel == runtimeType+"-default") && latestUsageModel != "" {
		lookupModel = latestUsageModel
	}
	resolvedModel, contextWindow, link, isLocal := ResolveModelMetadataFromDiagnostics(
		input.RuntimeDiagnostics,
		input.LocalModelSnapshot,
		runtimeType,
		lookupModel,
	)
	// If the runtime reported usage for a different concrete model ID (for
	// example an alias resolved to a concrete model with catalog metadata), try
	// resolving contextWindow from latestUsageModel when still 0.
	if contextWindow == 0 && latestUsageModel != "" && latestUsageModel != lookupModel {
		_, altWindow, altLink, altLocal := ResolveModelMetadataFromDiagnostics(
			input.RuntimeDiagnostics,
			input.LocalModelSnapshot,
			runtimeType,
			latestUsageModel,
		)
		if altWindow > 0 {
			contextWindow = altWindow
		}
		if link == "" && altLink != "" {
			link = altLink
		}
		isLocal = isLocal || altLocal
	}
	displayModel := resolvedModel
	if displayModel == "" {
		displayModel = latestUsageModel
	}

	var parsedCompaction *storedCompactionState
	if len(input.CompactionState) > 0 {
		var cs storedCompactionState
		if json.Unmarshal(input.CompactionState, &cs) == nil {
			parsedCompaction = &cs
		}
	}

	var selectedUsageUpdatedPayload []byte
	if input.UsageUpdatedByRunID != nil {
		if latestUsageRunID != "" {
			selectedUsageUpdatedPayload = input.UsageUpdatedByRunID[latestUsageRunID]
		}
	} else if len(input.LatestUsageUpdatedPayload) > 0 &&
		(latestUsageRunID == "" || latestRunID == "" || latestUsageRunID == latestRunID) {
		selectedUsageUpdatedPayload = input.LatestUsageUpdatedPayload
	}

	latestUsageUpdated := parsePersistedUsageUpdatedSnapshot(selectedUsageUpdatedPayload)
	overWindow := latestUsage != nil && IsOverWindowContextUsage(*latestUsage, contextWindow)
	legacyACPCumulative := latestUsage != nil && isLegacyACPCumulativeAsLast(
		runtimeType,
		latestUsageStatus,
		latestUsageModel,
		*latestUsage,
		latestUsageTotal,
		latestUsageUpdated,
	)
	if hasAnyUsageRun && (overWindow || legacyACPCumulative || !latestUsageFromExplicit) &&
		latestUsageUpdated.hasReliableSingleStepLast(runtimeType, latestUsageModel, contextWindow) {
		recovered := latestUsageUpdated.LastUsage
		latestUsage = &recovered
		overWindow = false
		legacyACPCumulative = false
	}
	if overWindow || legacyACPCumulative {
		latestUsage = nil
	}

	availability := httpapi.RoomContextTelemetryAvailabilityUnavailable
	if hasAnyUsageRun {
		stale := false
		if input.HasContext && !input.HasSession {
			stale = true
		}
		if !stale && input.SessionUpdatedAt.Valid && hasLatestUsageTime &&
			input.SessionUpdatedAt.Time.After(latestUsageRunTime.Add(sessionCheckpointTolerance)) {
			stale = true
		}
		if !stale && parsedCompaction != nil {
			if parsedCompaction.SucceededRuns == 0 && parsedCompaction.NoticePending {
				stale = true
			} else if parsedCompaction.SucceededRuns == 0 && parsedCompaction.PeriodStartedAtMs > 0 &&
				hasLatestUsageTime && parsedCompaction.PeriodStartedAtMs > latestUsageRunTime.Add(sessionCheckpointTolerance).UnixMilli() {
				stale = true
			}
		}
		switch {
		case stale:
			availability = httpapi.RoomContextTelemetryAvailabilityStalePostCompaction
		case latestUsage != nil:
			availability = httpapi.RoomContextTelemetryAvailabilityExact
		default:
			availability = httpapi.RoomContextTelemetryAvailabilityUnavailable
		}
	} else if isBYORRuntimeType(runtimeType) {
		availability = httpapi.RoomContextTelemetryAvailabilityUnavailable
	}

	entry := httpapi.RoomAgentContextTelemetry{
		AgentActorId:    input.AgentActorID,
		Availability:    availability,
		CompactionCount: compactionTotal,
		InstructionTier: InstructionTierForContextWindow(contextWindow),
		IsLocal:         isLocal,
	}
	if name := strings.TrimSpace(input.AgentDisplayName); name != "" {
		entry.AgentDisplayName = &name
	}
	if runtimeType != "" {
		rt := httpapi.LocalRuntimeType(runtimeType)
		if rt.Valid() {
			entry.RuntimeType = &rt
		}
	}
	if displayModel != "" {
		entry.Model = &displayModel
	}
	if link != "" && len(link) <= 32 {
		entry.Link = &link
	}
	if contextWindow > 0 {
		cw := contextWindow
		entry.ContextWindow = &cw
		if threshold := PiCompactionThresholdTokens(runtimeType, displayModel, contextWindow); threshold > 0 {
			entry.CompactionThresholdTokens = &threshold
		}
	}

	if latestUsage != nil {
		inTok := max(latestUsage.Input, 0)
		cacheRead := max(latestUsage.CacheRead, 0)
		cacheWrite := max(latestUsage.CacheWrite, 0)
		outTok := max(latestUsage.Output, 0)
		usedTokens := inTok + cacheRead + cacheWrite + outTok
		last := &httpapi.RoomContextLastUsage{
			Input:             inTok,
			CacheRead:         cacheRead,
			CacheWrite:        cacheWrite,
			Output:            outTok,
			ContextUsedTokens: usedTokens,
		}
		if latestUsage.Reasoning != nil && *latestUsage.Reasoning >= 0 {
			r := *latestUsage.Reasoning
			last.Reasoning = &r
		}
		if contextWindow > 0 {
			pct := roundOneDecimal(clampFloat64((float64(usedTokens)/float64(contextWindow))*100, 0, 100))
			last.OccupancyPct = &pct
		}
		promptTokens := inTok + cacheRead + cacheWrite
		if promptTokens > 0 {
			hitPct := roundOneDecimal(clampFloat64((float64(cacheRead)/float64(promptTokens))*100, 0, 100))
			last.CacheHitPct = &hitPct
		}
		applyPersistedUsageUpdatedKV(last, selectedUsageUpdatedPayload)
		entry.LastUsage = last
	}

	if sessionRunCount > 0 {
		total := sessionInput + sessionCacheRead + sessionCacheWrite + sessionOutput
		entry.SessionUsage = &httpapi.RoomContextSessionUsage{
			Input:       sessionInput,
			CacheRead:   sessionCacheRead,
			CacheWrite:  sessionCacheWrite,
			Output:      sessionOutput,
			Reasoning:   sessionReasoning,
			TotalTokens: total,
			RunCount:    sessionRunCount,
		}
	}

	if parsedCompaction != nil {
		cs := &httpapi.RoomContextCompactionState{}
		hasField := false
		if parsedCompaction.PeriodStartedAtMs > 0 {
			ms := parsedCompaction.PeriodStartedAtMs
			cs.PeriodStartedAtMs = &ms
			hasField = true
			if availability == httpapi.RoomContextTelemetryAvailabilityStalePostCompaction {
				t := time.UnixMilli(ms).UTC()
				cs.LastCompactedAt = &t
			}
		}
		if parsedCompaction.SucceededRuns >= 0 {
			sr := parsedCompaction.SucceededRuns
			cs.SucceededRuns = &sr
			hasField = true
		}
		if parsedCompaction.NoticePending {
			np := true
			cs.NoticePending = &np
			hasField = true
		}
		if availability == httpapi.RoomContextTelemetryAvailabilityStalePostCompaction && cs.LastCompactedAt == nil && input.SessionUpdatedAt.Valid {
			t := input.SessionUpdatedAt.Time.UTC()
			cs.LastCompactedAt = &t
			hasField = true
		}
		if hasField {
			entry.CompactionState = cs
		}
	} else if availability == httpapi.RoomContextTelemetryAvailabilityStalePostCompaction && input.SessionUpdatedAt.Valid {
		t := input.SessionUpdatedAt.Time.UTC()
		entry.CompactionState = &httpapi.RoomContextCompactionState{LastCompactedAt: &t}
	}

	if latestEstimated == nil {
		latestEstimated = extractEstimatedBreakdownFromUsageUpdated(selectedUsageUpdatedPayload)
	}
	if latestEstimated == nil && input.UsageUpdatedByRunID != nil && latestRunID != "" && latestRunID != latestUsageRunID {
		latestEstimated = extractEstimatedBreakdownFromUsageUpdated(input.UsageUpdatedByRunID[latestRunID])
	}
	if latestEstimated == nil && input.UsageUpdatedByRunID == nil && len(selectedUsageUpdatedPayload) == 0 {
		latestEstimated = extractEstimatedBreakdownFromUsageUpdated(input.LatestUsageUpdatedPayload)
	}
	if latestEstimated != nil {
		entry.EstimatedContextBreakdown = &httpapi.RoomContextEstimatedBreakdown{
			SystemInstructionsTokens: latestEstimated.SystemInstructionsTokens,
			MemoryTokens:             latestEstimated.MemoryTokens,
			SkillsTokens:             latestEstimated.SkillsTokens,
			McpToolsTokens:           latestEstimated.McpToolsTokens,
			HistoryAndInboxTokens:    latestEstimated.HistoryAndInboxTokens,
			TotalEstimatedTokens:     latestEstimated.TotalEstimatedTokens,
			Method:                   httpapi.RoomContextEstimatedBreakdownMethodCharEstimateV1,
			Estimated:                true,
		}
	}

	var updatedAt time.Time
	if hasLatestUsageTime {
		updatedAt = latestUsageRunTime
	}
	if input.SessionUpdatedAt.Valid && input.SessionUpdatedAt.Time.After(updatedAt) {
		updatedAt = input.SessionUpdatedAt.Time
	}
	if updatedAt.IsZero() && input.ContextUpdatedAt.Valid {
		updatedAt = input.ContextUpdatedAt.Time
	}
	if !updatedAt.IsZero() {
		utc := updatedAt.UTC()
		entry.UpdatedAt = &utc
	}

	return entry
}

func decodeRunUsageMap(raw []byte) map[string][]RunUsage {
	if len(raw) == 0 {
		return nil
	}
	var byOp map[string][]RunUsage
	if json.Unmarshal(raw, &byOp) != nil || len(byOp) == 0 {
		return nil
	}
	return byOp
}

func sortedUsageKeys(byOp map[string][]RunUsage) []string {
	keys := make([]string, 0, len(byOp))
	for key := range byOp {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

func tokenCountSum(c RunTokenCounts) int64 {
	return max(c.Input, 0) + max(c.CacheRead, 0) + max(c.CacheWrite, 0) + max(c.Output, 0)
}

func sameCoreTokenCounts(a, b RunTokenCounts) bool {
	return max(a.Input, 0) == max(b.Input, 0) &&
		max(a.CacheRead, 0) == max(b.CacheRead, 0) &&
		max(a.CacheWrite, 0) == max(b.CacheWrite, 0) &&
		max(a.Output, 0) == max(b.Output, 0)
}

func sameTelemetryModel(runtimeType, a, b string) bool {
	left := strings.TrimSpace(a)
	right := strings.TrimSpace(b)
	if left == "" || right == "" {
		return false
	}
	if runtimeType == "pi" {
		left = NormalizeLocalPiModel(left)
		right = NormalizeLocalPiModel(right)
	}
	return strings.EqualFold(left, right)
}

func isUsedOnlyTokenCounts(c RunTokenCounts) bool {
	return max(c.Input, 0) > 0 &&
		max(c.CacheRead, 0) <= 0 &&
		max(c.CacheWrite, 0) <= 0 &&
		max(c.Output, 0) <= 0
}

func shouldReplaceOpLastCandidate(
	runtimeType string,
	cur *RunTokenCounts,
	curExplicit bool,
	curModel string,
	next RunTokenCounts,
	nextExplicit bool,
	nextModel string,
	configuredModel string,
) bool {
	if cur == nil {
		return true
	}
	if nextExplicit != curExplicit {
		return nextExplicit
	}
	if configuredModel != "" && configuredModel != runtimeType+"-default" {
		curMatches := sameTelemetryModel(runtimeType, curModel, configuredModel)
		nextMatches := sameTelemetryModel(runtimeType, nextModel, configuredModel)
		if nextMatches != curMatches {
			return nextMatches
		}
	}
	if sameTelemetryModel(runtimeType, curModel, nextModel) || (curModel == "" && nextModel == "") {
		// Same model appearing later in the same operation slice is newer (e.g. post-compaction).
		return true
	}
	return tokenCountSum(next) >= tokenCountSum(*cur)
}

// IsOverWindowContextUsage reports whether a single-step context occupancy
// reading exceeds contextWindow beyond normal binary/decimal window and
// completion-output tolerances, indicating a persisted cumulative multi-step
// total rather than a single LLM request's window footprint.
func IsOverWindowContextUsage(counts RunTokenCounts, contextWindow int64) bool {
	if contextWindow <= 0 {
		return false
	}
	prompt := max(counts.Input, 0) + max(counts.CacheRead, 0) + max(counts.CacheWrite, 0)
	total := prompt + max(counts.Output, 0)
	promptLimit := contextWindow + max(contextWindow/20, 4096)
	totalLimit := contextWindow + max(contextWindow/5, 16384)
	return prompt > promptLimit || total > totalLimit
}

type persistedUsageUpdatedSnapshot struct {
	Model              string
	LastUsage          RunTokenCounts
	CumulativeUsage    RunTokenCounts
	HasLastUsage       bool
	HasCumulativeUsage bool
	RequestCount       int32
	ToolCount          int32
}

func (s persistedUsageUpdatedSnapshot) hasReliableSingleStepLast(
	runtimeType, expectedModel string,
	contextWindow int64,
) bool {
	if !s.HasLastUsage || s.RequestCount <= 1 || tokenCountSum(s.LastUsage) <= 0 {
		return false
	}
	if s.Model != "" && expectedModel != "" && !sameTelemetryModel(runtimeType, s.Model, expectedModel) {
		return false
	}
	if IsACPRuntimeType(runtimeType) && s.ToolCount > 0 && s.RequestCount <= s.ToolCount {
		return false
	}
	return !IsOverWindowContextUsage(s.LastUsage, contextWindow)
}

func parsePersistedUsageUpdatedSnapshot(raw []byte) persistedUsageUpdatedSnapshot {
	if len(raw) == 0 {
		return persistedUsageUpdatedSnapshot{}
	}
	var payload struct {
		Model           string          `json:"model"`
		LastUsage       *RunTokenCounts `json:"last_usage"`
		CumulativeUsage *RunTokenCounts `json:"cumulative_usage"`
		RequestCount    int32           `json:"request_count"`
		ToolCount       int32           `json:"tool_count"`
	}
	if json.Unmarshal(raw, &payload) != nil {
		return persistedUsageUpdatedSnapshot{}
	}
	out := persistedUsageUpdatedSnapshot{
		Model:        strings.TrimSpace(payload.Model),
		RequestCount: payload.RequestCount,
		ToolCount:    payload.ToolCount,
	}
	if payload.LastUsage != nil {
		out.LastUsage = *payload.LastUsage
		out.HasLastUsage = true
	}
	if payload.CumulativeUsage != nil {
		out.CumulativeUsage = *payload.CumulativeUsage
		out.HasCumulativeUsage = true
	}
	return out
}

// isLegacyACPCumulativeAsLast detects persisted historical Antigravity/BYOR
// multi-step runs where an older daemon copied turn-cumulative PromptResponse
// usage into both RunUsage.Last and a single usage.updated event even when the
// sum happened to remain below context_window.
func isLegacyACPCumulativeAsLast(
	runtimeType, runStatus, expectedModel string,
	lastCounts, runTotalCounts RunTokenCounts,
	updated persistedUsageUpdatedSnapshot,
) bool {
	if !IsACPRuntimeType(runtimeType) {
		return false
	}
	if runStatus != "succeeded" && runStatus != "completed" {
		return false
	}
	if isUsedOnlyTokenCounts(lastCounts) {
		return false
	}
	if !sameCoreTokenCounts(lastCounts, runTotalCounts) {
		return false
	}
	if updated.Model != "" && expectedModel != "" && !sameTelemetryModel(runtimeType, updated.Model, expectedModel) {
		return false
	}
	return updated.ToolCount >= 2 &&
		updated.RequestCount == 1 &&
		updated.HasLastUsage &&
		updated.HasCumulativeUsage &&
		sameCoreTokenCounts(updated.LastUsage, lastCounts) &&
		sameCoreTokenCounts(updated.LastUsage, updated.CumulativeUsage)
}

func runEffectiveTime(run RoomContextRunUsageRow) (time.Time, bool) {
	if run.FinishedAt.Valid {
		return run.FinishedAt.Time.UTC(), true
	}
	if run.UpdatedAt.Valid {
		return run.UpdatedAt.Time.UTC(), true
	}
	if run.CreatedAt.Valid {
		return run.CreatedAt.Time.UTC(), true
	}
	return time.Time{}, false
}

func isBYORRuntimeType(runtimeType string) bool {
	switch runtimeType {
	case "gemini", "cursor", "opencode", "hermes":
		return true
	default:
		return false
	}
}

func clampFloat64(value, minVal, maxVal float64) float64 {
	if math.IsNaN(value) || value < minVal {
		return minVal
	}
	if math.IsInf(value, 1) || value > maxVal {
		return maxVal
	}
	return value
}

func roundOneDecimal(value float64) float64 {
	return math.Round(value*10) / 10
}

func applyPersistedUsageUpdatedKV(last *httpapi.RoomContextLastUsage, raw []byte) {
	if last == nil || len(raw) == 0 {
		return
	}
	var payload struct {
		KVHitRatio           *float64 `json:"kv_hit_ratio"`
		CumulativeKVHitRatio *float64 `json:"cumulative_kv_hit_ratio"`
		KVDegradedReason     *string  `json:"kv_degraded_reason"`
	}
	if json.Unmarshal(raw, &payload) != nil {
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

func extractEstimatedBreakdownFromUsageUpdated(raw []byte) *EstimatedContextBreakdown {
	if len(raw) == 0 {
		return nil
	}
	var payload struct {
		EstimatedContextBreakdown json.RawMessage `json:"estimated_context_breakdown"`
	}
	if json.Unmarshal(raw, &payload) != nil || len(payload.EstimatedContextBreakdown) == 0 {
		return nil
	}
	parsed, ok := parseEstimatedContextBreakdown(payload.EstimatedContextBreakdown)
	if !ok {
		return nil
	}
	return parsed
}
