package agentruntimestate

import (
	"math"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const maxTenantUsageRecentRuns = 10

// modelPricingRates holds per-million-token USD rates for cloud cost estimation
// and local-inference counterfactual savings calculation.
type modelPricingRates struct {
	inputPerMillion      float64
	cacheReadPerMillion  float64
	cacheWritePerMillion float64
	outputPerMillion     float64
}

// Baseline counterfactual rate (Claude Sonnet class) used when estimating USD
// saved by local inference runs.
var defaultLocalCounterfactualPricing = modelPricingRates{
	inputPerMillion:      3.00,
	cacheReadPerMillion:  0.30,
	cacheWritePerMillion: 3.75,
	outputPerMillion:     15.00,
}

func pricingForUsageModel(provider, model string) modelPricingRates {
	lowerModel := strings.ToLower(strings.TrimSpace(model))
	lowerProvider := strings.ToLower(strings.TrimSpace(provider))
	switch {
	case strings.Contains(lowerModel, "opus"):
		return modelPricingRates{inputPerMillion: 15.0, cacheReadPerMillion: 1.5, cacheWritePerMillion: 18.75, outputPerMillion: 75.0}
	case strings.Contains(lowerModel, "haiku"):
		return modelPricingRates{inputPerMillion: 0.80, cacheReadPerMillion: 0.08, cacheWritePerMillion: 1.0, outputPerMillion: 4.0}
	case strings.Contains(lowerModel, "sonnet") || lowerProvider == "anthropic":
		return defaultLocalCounterfactualPricing
	case strings.Contains(lowerModel, "gpt-5-mini") || strings.Contains(lowerModel, "gpt-4.1-mini") || strings.Contains(lowerModel, "gpt-4o-mini"):
		return modelPricingRates{inputPerMillion: 0.40, cacheReadPerMillion: 0.10, cacheWritePerMillion: 0.40, outputPerMillion: 1.60}
	case strings.Contains(lowerModel, "gpt-5") || strings.Contains(lowerModel, "codex") || strings.Contains(lowerModel, "o3") || strings.Contains(lowerModel, "o4"):
		return modelPricingRates{inputPerMillion: 1.25, cacheReadPerMillion: 0.125, cacheWritePerMillion: 1.25, outputPerMillion: 10.0}
	case strings.Contains(lowerModel, "gpt-4.1") || strings.Contains(lowerModel, "gpt-4o") || lowerProvider == "openai":
		return modelPricingRates{inputPerMillion: 2.00, cacheReadPerMillion: 0.50, cacheWritePerMillion: 2.00, outputPerMillion: 8.00}
	case strings.Contains(lowerModel, "gemini") && strings.Contains(lowerModel, "flash"):
		return modelPricingRates{inputPerMillion: 0.30, cacheReadPerMillion: 0.075, cacheWritePerMillion: 0.30, outputPerMillion: 2.50}
	case strings.Contains(lowerModel, "gemini") || lowerProvider == "antigravity":
		return modelPricingRates{inputPerMillion: 1.25, cacheReadPerMillion: 0.31, cacheWritePerMillion: 1.25, outputPerMillion: 10.0}
	case strings.Contains(lowerModel, "deepseek"):
		return modelPricingRates{inputPerMillion: 0.55, cacheReadPerMillion: 0.14, cacheWritePerMillion: 0.55, outputPerMillion: 2.19}
	case strings.Contains(lowerModel, "qwen"):
		return modelPricingRates{inputPerMillion: 0.40, cacheReadPerMillion: 0.10, cacheWritePerMillion: 0.40, outputPerMillion: 1.60}
	default:
		return defaultLocalCounterfactualPricing
	}
}

func estimateTokenCostUSD(rates modelPricingRates, input, cacheRead, cacheWrite, output int64) float64 {
	const perMillion = 1_000_000.0
	cost := (float64(max(input, 0))*rates.inputPerMillion +
		float64(max(cacheRead, 0))*rates.cacheReadPerMillion +
		float64(max(cacheWrite, 0))*rates.cacheWritePerMillion +
		float64(max(output, 0))*rates.outputPerMillion) / perMillion
	if math.IsNaN(cost) || math.IsInf(cost, 0) || cost < 0 {
		return 0
	}
	return cost
}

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
	cloudCostUSD     float64
	localSavingsUSD  float64
}

type usageModelAcc struct {
	provider        string
	model           string
	isLocal         bool
	totalTokens     int64
	cacheReadTokens int64
	promptTokens    int64
	runs            int64
	cloudCostUSD    float64
	localSavingsUSD float64
}

// TenantUsageRangeDays converts a TenantUsageSummaryRange enum into calendar days.
func TenantUsageRangeDays(r httpapi.TenantUsageSummaryRange) int {
	if r == httpapi.TenantUsageSummaryRange30d {
		return 30
	}
	return 7
}

// StartOfUTCDay returns the UTC midnight boundary for the given timestamp.
func StartOfUTCDay(now time.Time) time.Time {
	return now.UTC().Truncate(24 * time.Hour)
}

// BuildTenantUsageSummary aggregates tenant-scoped run rows into KPI totals,
// continuous daily stacked buckets, per-agent and per-model breakdowns, failure
// code counts, and recent runs.
func BuildTenantUsageSummary(input TenantUsageSummaryInput) httpapi.TenantUsageSummary {
	now := input.Now.UTC()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	rangeVal := input.Range
	if rangeVal != httpapi.TenantUsageSummaryRange30d {
		rangeVal = httpapi.TenantUsageSummaryRange7d
	}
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

	var (
		kpi              httpapi.TenantUsageKpiSummary
		totalPrompt      int64
		totalCloudCost   float64
		totalLocalSaving float64
	)
	agentAccs := make(map[string]*usageAgentAcc)
	modelAccs := make(map[string]*usageModelAcc)
	failureCounts := make(map[string]int64)
	recentRuns := make([]httpapi.TenantUsageRecentRun, 0, maxTenantUsageRecentRuns)

	for _, run := range input.Runs {
		kpi.TotalRuns++
		switch run.Status {
		case "succeeded":
			kpi.SucceededRuns++
		case "failed":
			kpi.FailedRuns++
		case "canceled":
			kpi.CanceledRuns++
		}

		runTS := runRowTimestamp(run, now)
		dayIdx, inDailyWindow := dailyIndex[runTS.UTC().Format("2006-01-02")]
		if inDailyWindow {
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

		agentKey := run.AgentActorID
		agentAcc, ok := agentAccs[agentKey]
		if !ok {
			agentAcc = &usageAgentAcc{
				agentActorID:     run.AgentActorID,
				agentDisplayName: strings.TrimSpace(run.AgentDisplayName),
			}
			agentAccs[agentKey] = agentAcc
		}
		agentAcc.runs++
		if run.Status == "failed" {
			agentAcc.failedRuns++
		}
		if durationMs > 0 {
			agentAcc.durationSumMs += durationMs
			agentAcc.durationCount++
		}

		var runPromptTokens, runOutputTokens int64
		seenModelsInRun := make(map[string]struct{})
		byOp := decodeRunUsageMap(run.Usage)
		for _, opID := range sortedUsageKeys(byOp) {
			for _, entry := range byOp[opID] {
				inTok := max(entry.Input, 0)
				cacheRead := max(entry.CacheRead, 0)
				cacheWrite := max(entry.CacheWrite, 0)
				outTok := max(entry.Output, 0)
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

				var cloudCost, localSaving float64
				if isLocal {
					localSaving = estimateTokenCostUSD(defaultLocalCounterfactualPricing, inTok, cacheRead, cacheWrite, outTok)
				} else {
					cloudCost = estimateTokenCostUSD(pricingForUsageModel(providerName, modelName), inTok, cacheRead, cacheWrite, outTok)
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
						provider: providerName,
						model:    modelName,
						isLocal:  isLocal,
					}
					modelAccs[modelKey] = modelAcc
				}
				modelAcc.totalTokens += entryTotal
				modelAcc.cacheReadTokens += cacheRead
				modelAcc.promptTokens += promptTok
				modelAcc.cloudCostUSD += cloudCost
				modelAcc.localSavingsUSD += localSaving
				if _, counted := seenModelsInRun[modelKey]; !counted {
					seenModelsInRun[modelKey] = struct{}{}
					modelAcc.runs++
				}
			}
		}

		if len(recentRuns) < maxTenantUsageRecentRuns {
			recent := httpapi.TenantUsageRecentRun{
				RunId:        run.RunID,
				AgentActorId: run.AgentActorID,
				Status:       mapRecentRunStatus(run.Status),
				PromptTokens: runPromptTokens,
				OutputTokens: runOutputTokens,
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
			recentRuns = append(recentRuns, recent)
		}
	}

	if totalPrompt > 0 {
		kpi.CacheHitPct = roundOneDecimal(clampFloat64((float64(kpi.CacheReadTokens)/float64(totalPrompt))*100, 0, 100))
	}
	kpi.EstimatedCloudCostUsd = roundFourDecimals(totalCloudCost)
	kpi.LocalSavingsUsd = roundFourDecimals(totalLocalSaving)

	byAgent := make([]httpapi.TenantUsageAgentBreakdown, 0, len(agentAccs))
	for _, acc := range agentAccs {
		var cacheHitPct, localSharePct float64
		if acc.promptTokens > 0 {
			cacheHitPct = roundOneDecimal(clampFloat64((float64(acc.cacheReadTokens)/float64(acc.promptTokens))*100, 0, 100))
		}
		if acc.totalTokens > 0 {
			localSharePct = roundOneDecimal(clampFloat64((float64(acc.localTokens)/float64(acc.totalTokens))*100, 0, 100))
		}
		var avgDurationMs int64
		if acc.durationCount > 0 {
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
		byModel = append(byModel, httpapi.TenantUsageModelBreakdown{
			Provider:              acc.provider,
			Model:                 acc.model,
			IsLocal:               acc.isLocal,
			TotalTokens:           acc.totalTokens,
			CacheHitPct:           cacheHitPct,
			Runs:                  acc.runs,
			EstimatedCloudCostUsd: roundFourDecimals(acc.cloudCostUSD),
			LocalSavingsUsd:       roundFourDecimals(acc.localSavingsUSD),
		})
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

	summary := httpapi.TenantUsageSummary{
		TenantId:      input.TenantID,
		Range:         rangeVal,
		GeneratedAt:   now,
		Kpi:           kpi,
		Daily:         daily,
		ByAgent:       byAgent,
		ByModel:       byModel,
		ByFailureCode: byFailureCode,
	}
	if len(recentRuns) > 0 {
		summary.RecentRuns = &recentRuns
	}
	return summary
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
