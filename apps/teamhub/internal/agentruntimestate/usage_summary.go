package agentruntimestate

import (
	"math"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	maxTenantUsageRecentRuns = 10
	// TenantUsageHeatmapDays is the bounded 53-week (371-day) calendar window
	// rendered by the daily activity heatmap.
	TenantUsageHeatmapDays = 371
)

func roundFourDecimals(value float64) float64 {
	if math.IsNaN(value) || math.IsInf(value, 0) || value <= 0 {
		return 0
	}
	return math.Round(value*10000) / 10000
}

// TenantUsageRunRow carries one authorized Agent Local Run row for Tenant usage
// summary aggregation.
type TenantUsageRunRow struct {
	RunID            string
	AgentActorID     string
	AgentDisplayName string
	EffectiveRoomID  string
	RuntimeType      string
	RuntimeModel     string
	Status           string
	Usage            []byte
	Terminal         []byte
	CreatedAt        pgtype.Timestamptz
	StartedAt        pgtype.Timestamptz
	FinishedAt       pgtype.Timestamptz
	UpdatedAt        pgtype.Timestamptz
}

// TenantUsageSummaryInput holds the inputs for BuildTenantUsageSummary.
type TenantUsageSummaryInput struct {
	TenantID string
	Range    httpapi.TenantUsageSummaryRange
	Now      time.Time
	Runs     []TenantUsageRunRow
}

// TenantUsageBucketRow carries one daily agent_usage_buckets rollup row visible
// to the requesting Account.
type TenantUsageBucketRow struct {
	BucketDay             pgtype.Date
	AgentActorID          string
	AgentDisplayName      string
	RoomID                string
	WorkloadKind          string
	Provider              string
	Model                 string
	RuntimeType           string
	RuntimeModel          string
	InputTokens           int64
	CacheReadTokens       int64
	CacheWriteTokens      int64
	OutputTokens          int64
	ReasoningTokens       int64
	LocalTokens           int64
	CloudTokens           int64
	RunCount              int64
	SucceededCount        int64
	FailedCount           int64
	CanceledCount         int64
	CompactionCount       int64
	EstimatedCostMicrousd int64
}

// TenantUsageFailureCodeRow carries one aggregated failure-code count for a window.
type TenantUsageFailureCodeRow struct {
	Code  string
	Count int64
}

// TenantUsageAgentDurationRow carries one per-agent average run duration in ms.
type TenantUsageAgentDurationRow struct {
	AgentActorID  string
	AvgDurationMs int64
}

// TenantUsageBucketSummaryInput holds durable rollup inputs for
// BuildTenantUsageSummaryFromBuckets.
type TenantUsageBucketSummaryInput struct {
	TenantID       string
	Range          httpapi.TenantUsageSummaryRange
	Now            time.Time
	Buckets        []TenantUsageBucketRow
	RecentRuns     []TenantUsageRunRow
	FailureCodes   []TenantUsageFailureCodeRow
	AgentDurations []TenantUsageAgentDurationRow
}

type usageAgentAcc struct {
	agentActorID     string
	agentDisplayName string
	totalTokens      int64
	localTokens      int64
	cloudTokens      int64
	cacheReadTokens  int64
	promptTokens     int64
	compactions      int64
	runs             int64
	failedRuns       int64
	durationSumMs    int64
	durationCount    int64
	avgDurationMs    int64
	cloudCostUSD     float64
	localSavingsUSD  float64
}

type usageModelAcc struct {
	provider             string
	model                string
	isLocal              bool
	totalTokens          int64
	cachedInputTokens    int64
	uncachedInputTokens  int64
	outputTokens         int64
	cacheReadTokens      int64
	promptTokens         int64
	runs                 int64
	cloudCostUSD         float64
	cloudCachedCostUSD   float64
	cloudUncachedCostUSD float64
	localSavingsUSD      float64
	pricingEstimated     bool
}

// NormalizeTenantUsageRange normalizes a TenantUsageSummaryRange value,
// defaulting unrecognized inputs to 7d.
func NormalizeTenantUsageRange(r httpapi.TenantUsageSummaryRange) httpapi.TenantUsageSummaryRange {
	switch r {
	case httpapi.TenantUsageSummaryRange30d, httpapi.TenantUsageSummaryRange90d:
		return r
	default:
		return httpapi.TenantUsageSummaryRange7d
	}
}

// TenantUsageRangeDays converts a TenantUsageSummaryRange enum into calendar days.
func TenantUsageRangeDays(r httpapi.TenantUsageSummaryRange) int {
	switch r {
	case httpapi.TenantUsageSummaryRange90d:
		return 90
	case httpapi.TenantUsageSummaryRange30d:
		return 30
	default:
		return 7
	}
}

// StartOfUTCDay returns the UTC midnight boundary for the given timestamp.
func StartOfUTCDay(now time.Time) time.Time {
	return now.UTC().Truncate(24 * time.Hour)
}

func initDailyBuckets(now time.Time, rangeVal httpapi.TenantUsageSummaryRange) ([]httpapi.TenantUsageDailyBucket, map[string]int) {
	days := TenantUsageRangeDays(rangeVal)
	todayStart := StartOfUTCDay(now)
	firstDay := todayStart.AddDate(0, 0, -(days - 1))
	daily := make([]httpapi.TenantUsageDailyBucket, days)
	dailyIndex := make(map[string]int, days)
	for i := 0; i < days; i++ {
		dayKey := firstDay.AddDate(0, 0, i).Format("2006-01-02")
		daily[i] = httpapi.TenantUsageDailyBucket{Date: dayKey}
		dailyIndex[dayKey] = i
	}
	return daily, dailyIndex
}

func initHeatmapDays(now time.Time) ([]httpapi.TenantUsageHeatmapDay, map[string]int) {
	todayStart := StartOfUTCDay(now)
	firstDay := todayStart.AddDate(0, 0, -(TenantUsageHeatmapDays - 1))
	heatmap := make([]httpapi.TenantUsageHeatmapDay, TenantUsageHeatmapDays)
	heatmapIndex := make(map[string]int, TenantUsageHeatmapDays)
	for i := 0; i < TenantUsageHeatmapDays; i++ {
		dayKey := firstDay.AddDate(0, 0, i).Format("2006-01-02")
		heatmap[i] = httpapi.TenantUsageHeatmapDay{Date: dayKey}
		heatmapIndex[dayKey] = i
	}
	return heatmap, heatmapIndex
}

func assignHeatmapLevels(heatmap []httpapi.TenantUsageHeatmapDay) {
	activeTokens := make([]int64, 0, len(heatmap))
	activeRuns := make([]int64, 0, len(heatmap))
	for _, day := range heatmap {
		if day.Tokens > 0 {
			activeTokens = append(activeTokens, day.Tokens)
		} else if day.Runs > 0 {
			activeRuns = append(activeRuns, day.Runs)
		}
	}
	useTokens := len(activeTokens) > 0
	samples := activeTokens
	if !useTokens {
		samples = activeRuns
	}
	if len(samples) == 0 {
		return
	}
	sort.Slice(samples, func(i, j int) bool { return samples[i] < samples[j] })
	n := len(samples)
	maxVal := samples[n-1]
	q1 := samples[(n-1)/4]
	q2 := samples[(n-1)/2]
	q3 := samples[(3*(n-1))/4]

	for i := range heatmap {
		val := heatmap[i].Tokens
		if !useTokens {
			val = heatmap[i].Runs
		}
		if val <= 0 {
			if heatmap[i].Runs > 0 {
				heatmap[i].Level = 1
			} else {
				heatmap[i].Level = 0
			}
			continue
		}
		if n < 4 || q1 == maxVal {
			ratio := float64(val) / float64(maxVal)
			switch {
			case ratio > 0.75:
				heatmap[i].Level = 4
			case ratio > 0.50:
				heatmap[i].Level = 3
			case ratio > 0.25:
				heatmap[i].Level = 2
			default:
				heatmap[i].Level = 1
			}
			continue
		}
		switch {
		case val > q3:
			heatmap[i].Level = 4
		case val > q2:
			heatmap[i].Level = 3
		case val > q1:
			heatmap[i].Level = 2
		default:
			heatmap[i].Level = 1
		}
	}
}

func estimateCatalogCacheSavingsUSD(match CloudPricingMatch, cacheRead int64) (float64, bool) {
	if !match.Matched || cacheRead <= 0 {
		return 0, false
	}
	deltaPerMillion := match.Rates.inputPerMillion - match.Rates.cacheReadPerMillion
	if deltaPerMillion <= 0 || math.IsNaN(deltaPerMillion) || math.IsInf(deltaPerMillion, 0) {
		return 0, false
	}
	savings := (float64(cacheRead) / 1_000_000.0) * deltaPerMillion
	if math.IsNaN(savings) || math.IsInf(savings, 0) || savings < 0 {
		return 0, false
	}
	return savings, true
}

// BuildTenantUsageSummaryFromBuckets projects daily agent_usage_buckets rows
// plus lightweight recent-run, failure-code, and duration metadata into a
// TenantUsageSummary across 7d, 30d, or 90d.
func BuildTenantUsageSummaryFromBuckets(input TenantUsageBucketSummaryInput) httpapi.TenantUsageSummary {
	now := input.Now.UTC()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	rangeVal := NormalizeTenantUsageRange(input.Range)
	daily, dailyIndex := initDailyBuckets(now, rangeVal)
	heatmap, heatmapIndex := initHeatmapDays(now)
	heatmapCosts := make([]float64, len(heatmap))
	rangeSinceDay := StartOfUTCDay(now).AddDate(0, 0, -(TenantUsageRangeDays(rangeVal) - 1))

	avgDurationByAgent := make(map[string]int64, len(input.AgentDurations))
	for _, row := range input.AgentDurations {
		if row.AgentActorID != "" && row.AvgDurationMs > 0 {
			avgDurationByAgent[row.AgentActorID] = row.AvgDurationMs
		}
	}

	var (
		kpi                    httpapi.TenantUsageKpiSummary
		composition            httpapi.TenantUsageTokenComposition
		totalPrompt            int64
		totalCloudCost         float64
		totalLocalSaving       float64
		totalCacheSavingsUSD   float64
		hasCatalogCacheSavings bool
	)
	agentAccs := make(map[string]*usageAgentAcc)
	modelAccs := make(map[string]*usageModelAcc)

	for _, b := range input.Buckets {
		inTok := max(b.InputTokens, 0)
		cacheRead := max(b.CacheReadTokens, 0)
		cacheWrite := max(b.CacheWriteTokens, 0)
		outTok := max(b.OutputTokens, 0)
		reasoningTok := min(max(b.ReasoningTokens, 0), outTok)
		promptTok := inTok + cacheRead + cacheWrite
		entryTotal := promptTok + outTok
		compactions := max(b.CompactionCount, 0)
		runs := max(b.RunCount, 0)
		succeeded := max(b.SucceededCount, 0)
		failed := max(b.FailedCount, 0)
		canceled := max(b.CanceledCount, 0)

		providerName := strings.TrimSpace(b.Provider)
		if providerName == "" {
			providerName = "unknown"
		}
		modelName := strings.TrimSpace(b.Model)
		if modelName == "" {
			modelName = "unknown"
		}
		isLocal := (b.LocalTokens > 0 && b.CloudTokens == 0) ||
			isUsageEntryLocal(providerName, modelName, b.RuntimeType, b.RuntimeModel)

		var cloudCost, cloudCachedCost, cloudUncachedCost, localSaving float64
		var pricingMatch CloudPricingMatch
		pricingEstimated := false
		if isLocal {
			localSaving = estimateTokenCostUSD(defaultLocalCounterfactualPricing, inTok, cacheRead, cacheWrite, outTok)
		} else {
			pricingMatch = ResolveCloudPricing(providerName, modelName)
			pricingEstimated = !pricingMatch.Matched
			cloudCost, cloudCachedCost, cloudUncachedCost = estimateTokenCostBreakdownUSD(pricingMatch.Rates, inTok, cacheRead, cacheWrite, outTok)
			if b.EstimatedCostMicrousd > 0 && cloudCost == 0 {
				cloudCost = float64(b.EstimatedCostMicrousd) / 1_000_000.0
				cloudUncachedCost = cloudCost
			}
		}

		inSelectedRange := true
		if b.BucketDay.Valid {
			bucketDayUTC := b.BucketDay.Time.UTC()
			dayKey := bucketDayUTC.Format("2006-01-02")
			if hIdx, ok := heatmapIndex[dayKey]; ok {
				heatmap[hIdx].Tokens += entryTotal
				heatmap[hIdx].Runs += runs
				heatmapCosts[hIdx] += cloudCost
			}
			inSelectedRange = !bucketDayUTC.Before(rangeSinceDay)
		}
		if !inSelectedRange {
			continue
		}

		composition.InputTokens += inTok
		composition.OutputTokens += outTok
		composition.ReasoningTokens += reasoningTok
		composition.CacheReadTokens += cacheRead
		composition.CacheWriteTokens += cacheWrite
		if !isLocal {
			if saving, ok := estimateCatalogCacheSavingsUSD(pricingMatch, cacheRead); ok {
				totalCacheSavingsUSD += saving
				hasCatalogCacheSavings = true
			}
		}

		kpi.TotalRuns += runs
		kpi.SucceededRuns += succeeded
		kpi.FailedRuns += failed
		kpi.CanceledRuns += canceled
		kpi.TotalTokens += entryTotal
		kpi.CacheReadTokens += cacheRead
		kpi.CompactionCount += compactions
		totalPrompt += promptTok
		if isLocal {
			kpi.LocalTokens += entryTotal
			totalLocalSaving += localSaving
		} else {
			kpi.CloudTokens += entryTotal
			totalCloudCost += cloudCost
		}

		if b.BucketDay.Valid {
			dayKey := b.BucketDay.Time.UTC().Format("2006-01-02")
			if dayIdx, ok := dailyIndex[dayKey]; ok {
				daily[dayIdx].Runs += runs
				daily[dayIdx].Failures += failed
				daily[dayIdx].Compactions += compactions
				daily[dayIdx].OutputTokens += outTok
				if isLocal {
					daily[dayIdx].LocalTokens += promptTok
				} else {
					daily[dayIdx].CloudCachedTokens += cacheRead
					daily[dayIdx].CloudUncachedTokens += inTok + cacheWrite
				}
			}
		}

		if agentID := strings.TrimSpace(b.AgentActorID); agentID != "" {
			agentAcc, ok := agentAccs[agentID]
			if !ok {
				agentAcc = &usageAgentAcc{
					agentActorID:     agentID,
					agentDisplayName: strings.TrimSpace(b.AgentDisplayName),
					avgDurationMs:    avgDurationByAgent[agentID],
				}
				agentAccs[agentID] = agentAcc
			}
			agentAcc.runs += runs
			agentAcc.failedRuns += failed
			agentAcc.totalTokens += entryTotal
			agentAcc.cacheReadTokens += cacheRead
			agentAcc.promptTokens += promptTok
			agentAcc.compactions += compactions
			if isLocal {
				agentAcc.localTokens += entryTotal
				agentAcc.localSavingsUSD += localSaving
			} else {
				agentAcc.cloudTokens += entryTotal
				agentAcc.cloudCostUSD += cloudCost
			}
		}

		modelKey := providerName + "\x00" + modelName
		modelAcc, exists := modelAccs[modelKey]
		if !exists {
			modelAcc = &usageModelAcc{
				provider:         providerName,
				model:            modelName,
				isLocal:          isLocal,
				pricingEstimated: pricingEstimated,
			}
			modelAccs[modelKey] = modelAcc
		}
		modelAcc.totalTokens += entryTotal
		modelAcc.cachedInputTokens += cacheRead
		modelAcc.uncachedInputTokens += inTok + cacheWrite
		modelAcc.outputTokens += outTok
		modelAcc.cacheReadTokens += cacheRead
		modelAcc.promptTokens += promptTok
		modelAcc.runs += runs
		modelAcc.cloudCostUSD += cloudCost
		modelAcc.cloudCachedCostUSD += cloudCachedCost
		modelAcc.cloudUncachedCostUSD += cloudUncachedCost
		modelAcc.localSavingsUSD += localSaving
		modelAcc.pricingEstimated = modelAcc.pricingEstimated || pricingEstimated
	}

	if totalPrompt > 0 {
		kpi.CacheHitPct = roundOneDecimal(clampFloat64((float64(kpi.CacheReadTokens)/float64(totalPrompt))*100, 0, 100))
	}
	kpi.EstimatedCloudCostUsd = roundFourDecimals(totalCloudCost)
	kpi.LocalSavingsUsd = roundFourDecimals(totalLocalSaving)

	byFailureCode := make([]httpapi.TenantUsageFailureCodeCount, 0, len(input.FailureCodes))
	for _, row := range input.FailureCodes {
		code := strings.TrimSpace(row.Code)
		if code == "" || row.Count <= 0 {
			continue
		}
		byFailureCode = append(byFailureCode, httpapi.TenantUsageFailureCodeCount{
			Code:  code,
			Count: row.Count,
		})
	}
	sort.Slice(byFailureCode, func(i, j int) bool {
		if byFailureCode[i].Count != byFailureCode[j].Count {
			return byFailureCode[i].Count > byFailureCode[j].Count
		}
		return byFailureCode[i].Code < byFailureCode[j].Code
	})

	if hasCatalogCacheSavings {
		rounded := roundFourDecimals(totalCacheSavingsUSD)
		composition.CacheSavingsUsd = &rounded
	}
	for i := range heatmap {
		heatmap[i].EstimatedCostUsd = roundFourDecimals(heatmapCosts[i])
	}
	assignHeatmapLevels(heatmap)

	recentRuns := buildRecentRuns(input.RecentRuns, now)
	return finalizeTenantUsageSummary(input.TenantID, rangeVal, now, kpi, daily, heatmap, composition, agentAccs, modelAccs, byFailureCode, recentRuns)
}

// BuildTenantUsageSummary aggregates tenant-scoped run rows into KPI totals,
// continuous daily stacked buckets, per-agent and per-model breakdowns, failure
// code counts, and recent runs.
func BuildTenantUsageSummary(input TenantUsageSummaryInput) httpapi.TenantUsageSummary {
	now := input.Now.UTC()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	rangeVal := NormalizeTenantUsageRange(input.Range)
	rangeSinceDay := StartOfUTCDay(now).AddDate(0, 0, -(TenantUsageRangeDays(rangeVal) - 1))
	daily, dailyIndex := initDailyBuckets(now, rangeVal)
	heatmap, heatmapIndex := initHeatmapDays(now)
	heatmapCosts := make([]float64, len(heatmap))

	var (
		kpi                    httpapi.TenantUsageKpiSummary
		composition            httpapi.TenantUsageTokenComposition
		totalPrompt            int64
		totalCloudCost         float64
		totalLocalSaving       float64
		totalCacheSavingsUSD   float64
		hasCatalogCacheSavings bool
	)
	agentAccs := make(map[string]*usageAgentAcc)
	modelAccs := make(map[string]*usageModelAcc)
	failureCounts := make(map[string]int64)
	recentRuns := make([]httpapi.TenantUsageRecentRun, 0, maxTenantUsageRecentRuns)

	for _, run := range input.Runs {
		runTS := runRowTimestamp(run, now)
		runDayUTC := StartOfUTCDay(runTS.UTC())
		runDayKey := runDayUTC.Format("2006-01-02")
		heatmapIdx, inHeatmapWindow := heatmapIndex[runDayKey]
		inSelectedRange := !runDayUTC.Before(rangeSinceDay)
		if !inHeatmapWindow && !inSelectedRange {
			continue
		}

		completedRun := isCompletedUsageRunStatus(run.Status)
		if inHeatmapWindow && completedRun {
			heatmap[heatmapIdx].Runs++
		}

		byOp := decodeRunUsageMap(run.Usage)
		if !inSelectedRange {
			if inHeatmapWindow {
				for _, opID := range sortedUsageKeys(byOp) {
					for _, entry := range byOp[opID] {
						inTok := max(entry.Input, 0)
						cacheRead := max(entry.CacheRead, 0)
						cacheWrite := max(entry.CacheWrite, 0)
						outTok := max(entry.Output, 0)
						entryTotal := inTok + cacheRead + cacheWrite + outTok

						modelName := strings.TrimSpace(entry.Model)
						if modelName == "" {
							modelName = strings.TrimSpace(run.RuntimeModel)
						}
						if modelName == "" {
							modelName = "unknown"
						}
						providerName := strings.TrimSpace(entry.Provider)
						if providerName == "" {
							providerName = strings.TrimSpace(run.RuntimeType)
						}
						if providerName == "" {
							providerName = "unknown"
						}
						isLocal := isUsageEntryLocal(providerName, modelName, run.RuntimeType, run.RuntimeModel)

						var cloudCost float64
						if !isLocal {
							pricingMatch := ResolveCloudPricing(providerName, modelName)
							cloudCost, _, _ = estimateTokenCostBreakdownUSD(pricingMatch.Rates, inTok, cacheRead, cacheWrite, outTok)
						}
						heatmap[heatmapIdx].Tokens += entryTotal
						heatmapCosts[heatmapIdx] += cloudCost
					}
				}
			}
			continue
		}

		if completedRun {
			kpi.TotalRuns++
		}
		switch run.Status {
		case "succeeded":
			kpi.SucceededRuns++
		case "failed":
			kpi.FailedRuns++
		case "canceled":
			kpi.CanceledRuns++
		}

		dayIdx, inDailyWindow := dailyIndex[runDayKey]
		if inDailyWindow && completedRun {
			daily[dayIdx].Runs++
			if run.Status == "failed" {
				daily[dayIdx].Failures++
			}
		}

		var failureCode string
		if run.Status == "failed" {
			if failure := ExtractPublicRuntimeFailure(run.Terminal); failure != nil && strings.TrimSpace(failure.Code) != "" {
				failureCode = strings.TrimSpace(failure.Code)
			} else {
				failureCode = "unknown_error"
			}
			failureCounts[failureCode]++
		}

		durationMs := runRowDurationMs(run)

		if !completedRun && len(byOp) == 0 {
			if len(recentRuns) < maxTenantUsageRecentRuns {
				recentRuns = append(recentRuns, toRecentRun(run, runTS, durationMs, 0, 0, failureCode))
			}
			continue
		}

		agentKey := run.AgentActorID
		agentAcc, ok := agentAccs[agentKey]
		if !ok {
			agentAcc = &usageAgentAcc{
				agentActorID:     run.AgentActorID,
				agentDisplayName: strings.TrimSpace(run.AgentDisplayName),
			}
			agentAccs[agentKey] = agentAcc
		}
		if completedRun {
			agentAcc.runs++
		}
		if run.Status == "failed" {
			agentAcc.failedRuns++
		}
		if durationMs > 0 {
			agentAcc.durationSumMs += durationMs
			agentAcc.durationCount++
		}

		var runPromptTokens, runOutputTokens int64
		seenModelsInRun := make(map[string]struct{})
		for _, opID := range sortedUsageKeys(byOp) {
			for _, entry := range byOp[opID] {
				inTok := max(entry.Input, 0)
				cacheRead := max(entry.CacheRead, 0)
				cacheWrite := max(entry.CacheWrite, 0)
				outTok := max(entry.Output, 0)
				var reasoningTok int64
				if entry.Reasoning != nil {
					reasoningTok = min(max(*entry.Reasoning, 0), outTok)
				}
				promptTok := inTok + cacheRead + cacheWrite
				entryTotal := promptTok + outTok
				runPromptTokens += promptTok
				runOutputTokens += outTok

				var compactions int64
				if entry.CompactionCount != nil && *entry.CompactionCount > 0 {
					compactions = *entry.CompactionCount
				}

				modelName := strings.TrimSpace(entry.Model)
				if modelName == "" {
					modelName = strings.TrimSpace(run.RuntimeModel)
				}
				if modelName == "" {
					modelName = "unknown"
				}
				providerName := strings.TrimSpace(entry.Provider)
				if providerName == "" {
					providerName = strings.TrimSpace(run.RuntimeType)
				}
				if providerName == "" {
					providerName = "unknown"
				}
				isLocal := isUsageEntryLocal(providerName, modelName, run.RuntimeType, run.RuntimeModel)

				var cloudCost, cloudCachedCost, cloudUncachedCost, localSaving float64
				var pricingMatch CloudPricingMatch
				pricingEstimated := false
				if isLocal {
					localSaving = estimateTokenCostUSD(defaultLocalCounterfactualPricing, inTok, cacheRead, cacheWrite, outTok)
				} else {
					pricingMatch = ResolveCloudPricing(providerName, modelName)
					pricingEstimated = !pricingMatch.Matched
					cloudCost, cloudCachedCost, cloudUncachedCost = estimateTokenCostBreakdownUSD(pricingMatch.Rates, inTok, cacheRead, cacheWrite, outTok)
				}

				composition.InputTokens += inTok
				composition.OutputTokens += outTok
				composition.ReasoningTokens += reasoningTok
				composition.CacheReadTokens += cacheRead
				composition.CacheWriteTokens += cacheWrite
				if !isLocal {
					if saving, ok := estimateCatalogCacheSavingsUSD(pricingMatch, cacheRead); ok {
						totalCacheSavingsUSD += saving
						hasCatalogCacheSavings = true
					}
				}
				if inHeatmapWindow {
					heatmap[heatmapIdx].Tokens += entryTotal
					heatmapCosts[heatmapIdx] += cloudCost
				}

				kpi.TotalTokens += entryTotal
				kpi.CacheReadTokens += cacheRead
				kpi.CompactionCount += compactions
				totalPrompt += promptTok
				if isLocal {
					kpi.LocalTokens += entryTotal
					totalLocalSaving += localSaving
				} else {
					kpi.CloudTokens += entryTotal
					totalCloudCost += cloudCost
				}

				if inDailyWindow {
					daily[dayIdx].Compactions += compactions
					daily[dayIdx].OutputTokens += outTok
					if isLocal {
						daily[dayIdx].LocalTokens += promptTok
					} else {
						daily[dayIdx].CloudCachedTokens += cacheRead
						daily[dayIdx].CloudUncachedTokens += inTok + cacheWrite
					}
				}

				agentAcc.totalTokens += entryTotal
				agentAcc.cacheReadTokens += cacheRead
				agentAcc.promptTokens += promptTok
				agentAcc.compactions += compactions
				if isLocal {
					agentAcc.localTokens += entryTotal
					agentAcc.localSavingsUSD += localSaving
				} else {
					agentAcc.cloudTokens += entryTotal
					agentAcc.cloudCostUSD += cloudCost
				}

				modelKey := providerName + "\x00" + modelName
				modelAcc, exists := modelAccs[modelKey]
				if !exists {
					modelAcc = &usageModelAcc{
						provider:         providerName,
						model:            modelName,
						isLocal:          isLocal,
						pricingEstimated: pricingEstimated,
					}
					modelAccs[modelKey] = modelAcc
				}
				modelAcc.totalTokens += entryTotal
				modelAcc.cachedInputTokens += cacheRead
				modelAcc.uncachedInputTokens += inTok + cacheWrite
				modelAcc.outputTokens += outTok
				modelAcc.cacheReadTokens += cacheRead
				modelAcc.promptTokens += promptTok
				modelAcc.cloudCostUSD += cloudCost
				modelAcc.cloudCachedCostUSD += cloudCachedCost
				modelAcc.cloudUncachedCostUSD += cloudUncachedCost
				modelAcc.localSavingsUSD += localSaving
				modelAcc.pricingEstimated = modelAcc.pricingEstimated || pricingEstimated
				if completedRun {
					if _, counted := seenModelsInRun[modelKey]; !counted {
						seenModelsInRun[modelKey] = struct{}{}
						modelAcc.runs++
					}
				}
			}
		}

		if len(recentRuns) < maxTenantUsageRecentRuns {
			recentRuns = append(recentRuns, toRecentRun(run, runTS, durationMs, runPromptTokens, runOutputTokens, failureCode))
		}
	}

	if totalPrompt > 0 {
		kpi.CacheHitPct = roundOneDecimal(clampFloat64((float64(kpi.CacheReadTokens)/float64(totalPrompt))*100, 0, 100))
	}
	kpi.EstimatedCloudCostUsd = roundFourDecimals(totalCloudCost)
	kpi.LocalSavingsUsd = roundFourDecimals(totalLocalSaving)

	byFailureCode := make([]httpapi.TenantUsageFailureCodeCount, 0, len(failureCounts))
	for code, count := range failureCounts {
		byFailureCode = append(byFailureCode, httpapi.TenantUsageFailureCodeCount{
			Code:  code,
			Count: count,
		})
	}
	sort.Slice(byFailureCode, func(i, j int) bool {
		if byFailureCode[i].Count != byFailureCode[j].Count {
			return byFailureCode[i].Count > byFailureCode[j].Count
		}
		return byFailureCode[i].Code < byFailureCode[j].Code
	})

	if hasCatalogCacheSavings {
		rounded := roundFourDecimals(totalCacheSavingsUSD)
		composition.CacheSavingsUsd = &rounded
	}
	for i := range heatmap {
		heatmap[i].EstimatedCostUsd = roundFourDecimals(heatmapCosts[i])
	}
	assignHeatmapLevels(heatmap)

	return finalizeTenantUsageSummary(input.TenantID, rangeVal, now, kpi, daily, heatmap, composition, agentAccs, modelAccs, byFailureCode, recentRuns)
}

func buildRecentRuns(rows []TenantUsageRunRow, now time.Time) []httpapi.TenantUsageRecentRun {
	limit := min(len(rows), maxTenantUsageRecentRuns)
	recentRuns := make([]httpapi.TenantUsageRecentRun, 0, limit)
	for i := 0; i < limit; i++ {
		run := rows[i]
		runTS := runRowTimestamp(run, now)
		durationMs := runRowDurationMs(run)
		var failureCode string
		if run.Status == "failed" {
			if failure := ExtractPublicRuntimeFailure(run.Terminal); failure != nil && strings.TrimSpace(failure.Code) != "" {
				failureCode = strings.TrimSpace(failure.Code)
			} else {
				failureCode = "unknown_error"
			}
		}
		var promptTokens, outputTokens int64
		byOp := decodeRunUsageMap(run.Usage)
		for _, opID := range sortedUsageKeys(byOp) {
			for _, entry := range byOp[opID] {
				promptTokens += max(entry.Input, 0) + max(entry.CacheRead, 0) + max(entry.CacheWrite, 0)
				outputTokens += max(entry.Output, 0)
			}
		}
		recentRuns = append(recentRuns, toRecentRun(run, runTS, durationMs, promptTokens, outputTokens, failureCode))
	}
	return recentRuns
}

func toRecentRun(
	run TenantUsageRunRow,
	runTS time.Time,
	durationMs, promptTokens, outputTokens int64,
	failureCode string,
) httpapi.TenantUsageRecentRun {
	recent := httpapi.TenantUsageRecentRun{
		RunId:        run.RunID,
		AgentActorId: run.AgentActorID,
		Status:       mapRecentRunStatus(run.Status),
		PromptTokens: promptTokens,
		OutputTokens: outputTokens,
		DurationMs:   durationMs,
		CreatedAt:    runTS,
	}
	if roomID := strings.TrimSpace(run.EffectiveRoomID); roomID != "" {
		recent.RoomId = &roomID
	}
	if failureCode != "" {
		fc := failureCode
		recent.FailureCode = &fc
	}
	return recent
}

func finalizeTenantUsageSummary(
	tenantID string,
	rangeVal httpapi.TenantUsageSummaryRange,
	now time.Time,
	kpi httpapi.TenantUsageKpiSummary,
	daily []httpapi.TenantUsageDailyBucket,
	heatmap []httpapi.TenantUsageHeatmapDay,
	composition httpapi.TenantUsageTokenComposition,
	agentAccs map[string]*usageAgentAcc,
	modelAccs map[string]*usageModelAcc,
	byFailureCode []httpapi.TenantUsageFailureCodeCount,
	recentRuns []httpapi.TenantUsageRecentRun,
) httpapi.TenantUsageSummary {
	byAgent := make([]httpapi.TenantUsageAgentBreakdown, 0, len(agentAccs))
	for _, acc := range agentAccs {
		var cacheHitPct, localSharePct float64
		if acc.promptTokens > 0 {
			cacheHitPct = roundOneDecimal(clampFloat64((float64(acc.cacheReadTokens)/float64(acc.promptTokens))*100, 0, 100))
		}
		if acc.totalTokens > 0 {
			localSharePct = roundOneDecimal(clampFloat64((float64(acc.localTokens)/float64(acc.totalTokens))*100, 0, 100))
		}
		avgDurationMs := acc.avgDurationMs
		if avgDurationMs == 0 && acc.durationCount > 0 {
			avgDurationMs = acc.durationSumMs / acc.durationCount
		}
		name := acc.agentDisplayName
		if name == "" {
			name = acc.agentActorID
		}
		byAgent = append(byAgent, httpapi.TenantUsageAgentBreakdown{
			AgentActorId:          acc.agentActorID,
			AgentDisplayName:      name,
			TotalTokens:           acc.totalTokens,
			LocalTokens:           acc.localTokens,
			CloudTokens:           acc.cloudTokens,
			CacheHitPct:           cacheHitPct,
			Compactions:           acc.compactions,
			Runs:                  acc.runs,
			FailedRuns:            acc.failedRuns,
			AvgDurationMs:         avgDurationMs,
			LocalSharePct:         localSharePct,
			EstimatedCloudCostUsd: roundFourDecimals(acc.cloudCostUSD),
			LocalSavingsUsd:       roundFourDecimals(acc.localSavingsUSD),
		})
	}
	sort.Slice(byAgent, func(i, j int) bool {
		if byAgent[i].TotalTokens != byAgent[j].TotalTokens {
			return byAgent[i].TotalTokens > byAgent[j].TotalTokens
		}
		if byAgent[i].Runs != byAgent[j].Runs {
			return byAgent[i].Runs > byAgent[j].Runs
		}
		return byAgent[i].AgentActorId < byAgent[j].AgentActorId
	})

	byModel := make([]httpapi.TenantUsageModelBreakdown, 0, len(modelAccs))
	for _, acc := range modelAccs {
		var cacheHitPct float64
		if acc.promptTokens > 0 {
			cacheHitPct = roundOneDecimal(clampFloat64((float64(acc.cacheReadTokens)/float64(acc.promptTokens))*100, 0, 100))
		}
		cachedIn := acc.cachedInputTokens
		uncachedIn := acc.uncachedInputTokens
		outTok := acc.outputTokens
		cachedCost := roundFourDecimals(acc.cloudCachedCostUSD)
		uncachedCost := roundFourDecimals(acc.cloudUncachedCostUSD)
		row := httpapi.TenantUsageModelBreakdown{
			Provider:                 acc.provider,
			Model:                    acc.model,
			IsLocal:                  acc.isLocal,
			TotalTokens:              acc.totalTokens,
			CacheHitPct:              cacheHitPct,
			Runs:                     acc.runs,
			EstimatedCloudCostUsd:    roundFourDecimals(acc.cloudCostUSD),
			LocalSavingsUsd:          roundFourDecimals(acc.localSavingsUSD),
			CachedInputTokens:        &cachedIn,
			UncachedInputTokens:      &uncachedIn,
			OutputTokens:             &outTok,
			EstimatedCachedCostUsd:   &cachedCost,
			EstimatedUncachedCostUsd: &uncachedCost,
		}
		if !acc.isLocal && acc.pricingEstimated {
			estimated := true
			row.PricingEstimated = &estimated
		}
		byModel = append(byModel, row)
	}
	sort.Slice(byModel, func(i, j int) bool {
		if byModel[i].TotalTokens != byModel[j].TotalTokens {
			return byModel[i].TotalTokens > byModel[j].TotalTokens
		}
		if byModel[i].Runs != byModel[j].Runs {
			return byModel[i].Runs > byModel[j].Runs
		}
		if byModel[i].Provider != byModel[j].Provider {
			return byModel[i].Provider < byModel[j].Provider
		}
		return byModel[i].Model < byModel[j].Model
	})

	catalogVersion := CloudPricingCatalogVersion
	if heatmap == nil {
		heatmap = []httpapi.TenantUsageHeatmapDay{}
	}
	summary := httpapi.TenantUsageSummary{
		TenantId:              tenantID,
		Range:                 rangeVal,
		GeneratedAt:           now,
		Kpi:                   kpi,
		Daily:                 daily,
		ByAgent:               byAgent,
		ByModel:               byModel,
		ByFailureCode:         byFailureCode,
		ActivityHeatmap:       &heatmap,
		TokenComposition:      &composition,
		PricingCatalogVersion: &catalogVersion,
	}
	if len(recentRuns) > 0 {
		summary.RecentRuns = &recentRuns
	}
	return summary
}

func isCompletedUsageRunStatus(status string) bool {
	switch status {
	case "succeeded", "failed", "canceled":
		return true
	default:
		return false
	}
}

func isUsageEntryLocal(provider, model, runtimeType, runtimeModel string) bool {
	if IsLocalPiModel(model) {
		return true
	}
	if strings.EqualFold(strings.TrimSpace(provider), "pi") && IsLocalPiModel(runtimeModel) {
		return true
	}
	return strings.EqualFold(strings.TrimSpace(runtimeType), "pi") && IsLocalPiModel(runtimeModel) && strings.EqualFold(strings.TrimSpace(provider), "unknown")
}

func runRowTimestamp(run TenantUsageRunRow, fallback time.Time) time.Time {
	if run.CreatedAt.Valid {
		return run.CreatedAt.Time.UTC()
	}
	if run.StartedAt.Valid {
		return run.StartedAt.Time.UTC()
	}
	if run.FinishedAt.Valid {
		return run.FinishedAt.Time.UTC()
	}
	if run.UpdatedAt.Valid {
		return run.UpdatedAt.Time.UTC()
	}
	return fallback.UTC()
}

func runRowDurationMs(run TenantUsageRunRow) int64 {
	if !run.FinishedAt.Valid {
		return 0
	}
	start := run.CreatedAt
	if run.StartedAt.Valid {
		start = run.StartedAt
	}
	if !start.Valid {
		return 0
	}
	ms := run.FinishedAt.Time.Sub(start.Time).Milliseconds()
	if ms < 0 {
		return 0
	}
	return ms
}

func mapRecentRunStatus(status string) httpapi.TenantUsageRecentRunStatus {
	switch status {
	case "succeeded":
		return httpapi.TenantUsageRecentRunStatusSucceeded
	case "failed":
		return httpapi.TenantUsageRecentRunStatusFailed
	case "canceled":
		return httpapi.TenantUsageRecentRunStatusCanceled
	case "running":
		return httpapi.TenantUsageRecentRunStatusRunning
	default:
		return httpapi.TenantUsageRecentRunStatusQueued
	}
}
