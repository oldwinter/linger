package agentruntimestate

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

var runUsageModelPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$`)

// RunTokenCounts holds non-negative token counters for a single step or run aggregate.
type RunTokenCounts struct {
	Input      int64  `json:"input"`
	CacheRead  int64  `json:"cache_read"`
	CacheWrite int64  `json:"cache_write"`
	Output     int64  `json:"output"`
	Reasoning  *int64 `json:"reasoning,omitempty"`
}

// RunUsage holds cumulative and optional last-turn token counts for one model in a Runner Operation.
type RunUsage struct {
	RunTokenCounts
	Model                   string          `json:"model"`
	Provider                string          `json:"provider"`
	Last                    *RunTokenCounts `json:"last,omitempty"`
	CompactionCount         *int64          `json:"compaction_count,omitempty"`
	CompactionPreTokens     *int64          `json:"compaction_pre_tokens,omitempty"`
	CompactionPostTokens    *int64          `json:"compaction_post_tokens,omitempty"`
	CompactionFallbackModel string          `json:"compaction_fallback_model,omitempty"`
	RecordedAtMs            int64           `json:"recorded_at_ms,omitempty"`
}

// wireRunUsage decodes external wire RunUsage payloads strictly so internal
// server-stamped fields (such as recorded_at_ms) are never accepted from callers.
type wireRunUsage struct {
	RunTokenCounts
	Model                   string          `json:"model"`
	Provider                string          `json:"provider"`
	Last                    *RunTokenCounts `json:"last,omitempty"`
	CompactionCount         *int64          `json:"compaction_count,omitempty"`
	CompactionPreTokens     *int64          `json:"compaction_pre_tokens,omitempty"`
	CompactionPostTokens    *int64          `json:"compaction_post_tokens,omitempty"`
	CompactionFallbackModel string          `json:"compaction_fallback_model,omitempty"`
}

// EstimatedContextBreakdown captures a pre-send byte/token estimate across
// semantic prompt sources, strictly separate from provider-reported billing counts.
type EstimatedContextBreakdown struct {
	SystemInstructionsTokens int64  `json:"system_instructions_tokens"`
	MemoryTokens             int64  `json:"memory_tokens"`
	SkillsTokens             int64  `json:"skills_tokens"`
	McpToolsTokens           int64  `json:"mcp_tools_tokens"`
	HistoryAndInboxTokens    int64  `json:"history_and_inbox_tokens"`
	TotalEstimatedTokens     int64  `json:"total_estimated_tokens"`
	Method                   string `json:"method"`
	Estimated                bool   `json:"estimated"`
}

func validEstimatedContextBreakdown(value EstimatedContextBreakdown) bool {
	if value.Method != "char_estimate_v1" || !value.Estimated {
		return false
	}
	for _, count := range []int64{
		value.SystemInstructionsTokens,
		value.MemoryTokens,
		value.SkillsTokens,
		value.McpToolsTokens,
		value.HistoryAndInboxTokens,
		value.TotalEstimatedTokens,
	} {
		if count < 0 || count > 9007199254740991 {
			return false
		}
	}
	sum := value.SystemInstructionsTokens +
		value.MemoryTokens +
		value.SkillsTokens +
		value.McpToolsTokens +
		value.HistoryAndInboxTokens
	return value.TotalEstimatedTokens == sum
}

func parseEstimatedContextBreakdown(raw []byte) (*EstimatedContextBreakdown, bool) {
	if len(raw) == 0 {
		return nil, false
	}
	var breakdown EstimatedContextBreakdown
	if strictJSON(raw, &breakdown) != nil || !validEstimatedContextBreakdown(breakdown) {
		return nil, false
	}
	return &breakdown, true
}

func validTokenCounts(value RunTokenCounts) bool {
	for _, number := range []int64{value.Input, value.CacheRead, value.CacheWrite, value.Output} {
		if number < 0 || number > 9007199254740991 {
			return false
		}
	}
	return value.Reasoning == nil || (*value.Reasoning >= 0 && *value.Reasoning <= value.Output)
}

func addUsageTotals(ctx context.Context, queries *store.Queries, usages []RunUsage) error {
	for _, usage := range usages {
		var reasoning, compactions int64
		if usage.Reasoning != nil {
			reasoning = *usage.Reasoning
		}
		if usage.CompactionCount != nil {
			compactions = *usage.CompactionCount
		}
		if err := queries.AddAgentUsageTotals(ctx, store.AddAgentUsageTotalsParams{
			Provider:         usage.Provider,
			Model:            usage.Model,
			InputTokens:      usage.Input,
			CacheReadTokens:  usage.CacheRead,
			CacheWriteTokens: usage.CacheWrite,
			OutputTokens:     usage.Output,
			ReasoningTokens:  reasoning,
			CompactionCount:  compactions,
		}); err != nil {
			return err
		}
	}
	return nil
}

func workloadKindFromContextKind(contextKind string) string {
	switch strings.TrimSpace(contextKind) {
	case "meta":
		return "chat"
	case "alter_ego":
		return "task"
	case "document":
		return "document"
	default:
		return "run"
	}
}

func normalizeBucketWorkloadKind(raw, fallback string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 64 {
		return fallback
	}
	return trimmed
}

func utcDatePG(ts time.Time) pgtype.Date {
	utc := ts.UTC()
	return pgtype.Date{
		Time:  time.Date(utc.Year(), utc.Month(), utc.Day(), 0, 0, 0, 0, time.UTC),
		Valid: true,
	}
}

func canonicalProviderForRuntime(runtimeType string) string {
	switch strings.TrimSpace(runtimeType) {
	case "codex":
		return "openai"
	case "claude":
		return "anthropic"
	case "antigravity", "pi", "gemini", "cursor", "opencode", "hermes", "dsh":
		return strings.TrimSpace(runtimeType)
	default:
		return "unknown"
	}
}

func addRunUsageBuckets(ctx context.Context, queries *store.Queries, runID string, usages []RunUsage) error {
	scope, err := queries.GetAgentLocalRunUsageBucketScope(ctx, runID)
	if isNoRows(err) {
		return nil
	}
	if err != nil {
		return err
	}
	bucketTS := time.Now().UTC()
	if scope.CreatedAt.Valid {
		bucketTS = scope.CreatedAt.Time.UTC()
	}
	bucketDay := utcDatePG(bucketTS)
	workloadKind := workloadKindFromContextKind(scope.ContextKind)
	for _, usage := range usages {
		inTok := max(usage.Input, 0)
		cacheRead := max(usage.CacheRead, 0)
		cacheWrite := max(usage.CacheWrite, 0)
		outTok := max(usage.Output, 0)
		var reasoning, compactions int64
		if usage.Reasoning != nil {
			reasoning = max(*usage.Reasoning, 0)
		}
		if usage.CompactionCount != nil {
			compactions = max(*usage.CompactionCount, 0)
		}
		totalTokens := inTok + cacheRead + cacheWrite + outTok
		isLocal := isUsageEntryLocal(usage.Provider, usage.Model, scope.RuntimeType, scope.RuntimeModel)
		var localTokens, cloudTokens, costMicroUSD int64
		if isLocal {
			localTokens = totalTokens
		} else {
			cloudTokens = totalTokens
			costMicroUSD = estimateTokenCostMicroUSD(pricingForUsageModel(usage.Provider, usage.Model), inTok, cacheRead, cacheWrite, outTok)
		}
		if err := queries.UpsertAgentUsageBucket(ctx, store.UpsertAgentUsageBucketParams{
			TenantID:              scope.TenantID,
			BucketDay:             bucketDay,
			AgentActorID:          scope.AgentActorID,
			RoomID:                scope.EffectiveRoomID,
			WorkloadKind:          workloadKind,
			Provider:              usage.Provider,
			Model:                 usage.Model,
			InputTokens:           inTok,
			CacheReadTokens:       cacheRead,
			CacheWriteTokens:      cacheWrite,
			OutputTokens:          outTok,
			ReasoningTokens:       reasoning,
			LocalTokens:           localTokens,
			CloudTokens:           cloudTokens,
			RunCount:              0,
			SucceededCount:        0,
			FailedCount:           0,
			CanceledCount:         0,
			CompactionCount:       compactions,
			EstimatedCostMicrousd: costMicroUSD,
		}); err != nil {
			return err
		}
	}
	return nil
}

func recordTerminalRunBucket(ctx context.Context, queries *store.Queries, runID, status string) error {
	scope, err := queries.GetAgentLocalRunUsageBucketScope(ctx, runID)
	if isNoRows(err) {
		return nil
	}
	if err != nil {
		return err
	}
	bucketTS := time.Now().UTC()
	if scope.CreatedAt.Valid {
		bucketTS = scope.CreatedAt.Time.UTC()
	}
	provider := canonicalProviderForRuntime(scope.RuntimeType)
	model := strings.TrimSpace(scope.RuntimeModel)
	if byOp := decodeRunUsageMap(scope.Usage); len(byOp) > 0 {
		for _, opID := range sortedUsageKeys(byOp) {
			if len(byOp[opID]) > 0 {
				first := byOp[opID][0]
				if trimmed := strings.TrimSpace(first.Provider); trimmed != "" {
					provider = trimmed
				}
				if trimmed := strings.TrimSpace(first.Model); trimmed != "" {
					model = trimmed
				}
				break
			}
		}
	}
	if provider == "" {
		provider = "unknown"
	}
	if model == "" {
		model = "unknown"
	}
	if len(provider) > 64 {
		provider = provider[:64]
	}
	if len(model) > 128 {
		model = model[:128]
	}
	var succeededCount, failedCount, canceledCount int64
	switch status {
	case "succeeded":
		succeededCount = 1
	case "failed":
		failedCount = 1
	case "canceled":
		canceledCount = 1
	}
	return queries.UpsertAgentUsageBucket(ctx, store.UpsertAgentUsageBucketParams{
		TenantID:              scope.TenantID,
		BucketDay:             utcDatePG(bucketTS),
		AgentActorID:          scope.AgentActorID,
		RoomID:                scope.EffectiveRoomID,
		WorkloadKind:          workloadKindFromContextKind(scope.ContextKind),
		Provider:              provider,
		Model:                 model,
		RunCount:              1,
		SucceededCount:        succeededCount,
		FailedCount:           failedCount,
		CanceledCount:         canceledCount,
		EstimatedCostMicrousd: 0,
	})
}

func addStandaloneUsageBuckets(ctx context.Context, queries *store.Queries, input RecordUsageTotalsInput, usages []RunUsage) error {
	bucketDay := utcDatePG(time.Now().UTC())
	tenantID := strings.TrimSpace(input.TenantID)
	if len(tenantID) > 256 {
		tenantID = tenantID[:256]
	}
	agentActorID := strings.TrimSpace(input.AgentActorID)
	if len(agentActorID) > 256 {
		agentActorID = agentActorID[:256]
	}
	roomID := strings.TrimSpace(input.RoomID)
	if len(roomID) > 256 {
		roomID = roomID[:256]
	}
	workloadKind := normalizeBucketWorkloadKind(input.WorkloadKind, "standalone")
	for index, usage := range usages {
		inTok := max(usage.Input, 0)
		cacheRead := max(usage.CacheRead, 0)
		cacheWrite := max(usage.CacheWrite, 0)
		outTok := max(usage.Output, 0)
		var reasoning, compactions int64
		if usage.Reasoning != nil {
			reasoning = max(*usage.Reasoning, 0)
		}
		if usage.CompactionCount != nil {
			compactions = max(*usage.CompactionCount, 0)
		}
		totalTokens := inTok + cacheRead + cacheWrite + outTok
		isLocal := isUsageEntryLocal(usage.Provider, usage.Model, input.RuntimeType, usage.Model)
		var localTokens, cloudTokens, costMicroUSD int64
		if isLocal {
			localTokens = totalTokens
		} else {
			cloudTokens = totalTokens
			costMicroUSD = estimateTokenCostMicroUSD(pricingForUsageModel(usage.Provider, usage.Model), inTok, cacheRead, cacheWrite, outTok)
		}
		var runCount, succeededCount int64
		if index == 0 {
			runCount = 1
			succeededCount = 1
		}
		if err := queries.UpsertAgentUsageBucket(ctx, store.UpsertAgentUsageBucketParams{
			TenantID:              tenantID,
			BucketDay:             bucketDay,
			AgentActorID:          agentActorID,
			RoomID:                roomID,
			WorkloadKind:          workloadKind,
			Provider:              usage.Provider,
			Model:                 usage.Model,
			InputTokens:           inTok,
			CacheReadTokens:       cacheRead,
			CacheWriteTokens:      cacheWrite,
			OutputTokens:          outTok,
			ReasoningTokens:       reasoning,
			LocalTokens:           localTokens,
			CloudTokens:           cloudTokens,
			RunCount:              runCount,
			SucceededCount:        succeededCount,
			FailedCount:           0,
			CanceledCount:         0,
			CompactionCount:       compactions,
			EstimatedCostMicrousd: costMicroUSD,
		}); err != nil {
			return err
		}
	}
	return nil
}

// recordRunUsage writes one Runner Operation's usage onto its Run and adds it
// to both agent_usage_totals and daily agent_usage_buckets once; the caller
// owns the transaction, so the Run's usage and rollups always commit together.
func recordRunUsage(ctx context.Context, queries *store.Queries, runID, operationID string, usages []RunUsage) (bool, error) {
	raw, err := canonicalJSON(usages)
	if err != nil {
		return false, err
	}
	recorded, err := queries.RecordAgentLocalRunUsage(ctx, store.RecordAgentLocalRunUsageParams{
		OperationID: operationID, Usage: raw, RunID: runID,
	})
	if err != nil || recorded == 0 {
		return false, err
	}
	if err := addUsageTotals(ctx, queries, usages); err != nil {
		return false, err
	}
	if err := addRunUsageBuckets(ctx, queries, runID, usages); err != nil {
		return false, err
	}
	return true, nil
}

const (
	runUsageRejectedMalformed    = "malformed"
	runUsageRejectedInvalidEntry = "invalid_entry"
)

type runUsageRejection struct {
	reason string
	model  string
}

func validRunUsageProvider(runtimeType, provider string) bool {
	switch runtimeType {
	case "codex":
		return provider == "openai"
	case "claude":
		return provider == "anthropic"
	case "antigravity":
		return provider == "antigravity" || provider == "unknown"
	case "acp":
		return provider == "acp" || provider == "unknown"
	case "pi":
		return provider == "pi" || provider == "unknown"
	case "gemini", "cursor", "opencode", "hermes", "dsh":
		return provider == runtimeType || provider == "unknown"
	default:
		return provider == "unknown"
	}
}

// filterLocalRunUsage keeps valid entries from a terminal's usage array. Structural
// problems reject the whole array; malformed or invalid entries are skipped individually.
// The result depends only on the reported bytes, so a replay keeps the same subset.
func filterLocalRunUsage(raw json.RawMessage, runtimeType string) ([]RunUsage, []runUsageRejection) {
	malformed := []runUsageRejection{{reason: runUsageRejectedMalformed}}
	var rawItems []json.RawMessage
	if json.Unmarshal(raw, &rawItems) != nil || len(rawItems) == 0 || len(rawItems) > 32 {
		return nil, malformed
	}
	var decoded []RunUsage
	var rejected []runUsageRejection
	for _, rawItem := range rawItems {
		var wire wireRunUsage
		elemDecoder := json.NewDecoder(bytes.NewReader(rawItem))
		elemDecoder.DisallowUnknownFields()
		if elemDecoder.Decode(&wire) != nil {
			rejected = append(rejected, runUsageRejection{reason: runUsageRejectedMalformed})
			continue
		}
		var trailing any
		if elemDecoder.Decode(&trailing) != io.EOF {
			rejected = append(rejected, runUsageRejection{reason: runUsageRejectedMalformed})
			continue
		}
		decoded = append(decoded, RunUsage{
			RunTokenCounts:          wire.RunTokenCounts,
			Model:                   wire.Model,
			Provider:                wire.Provider,
			Last:                    wire.Last,
			CompactionCount:         wire.CompactionCount,
			CompactionPreTokens:     wire.CompactionPreTokens,
			CompactionPostTokens:    wire.CompactionPostTokens,
			CompactionFallbackModel: strings.TrimSpace(wire.CompactionFallbackModel),
		})
	}
	sort.Slice(decoded, func(i, j int) bool { return decoded[i].Model < decoded[j].Model })
	for index := 1; index < len(decoded); index++ {
		if decoded[index-1].Model == decoded[index].Model {
			return nil, malformed
		}
	}
	var valid []RunUsage
	for _, usage := range decoded {
		if !validRunUsageProvider(runtimeType, usage.Provider) || !runUsageModelPattern.MatchString(usage.Model) || !validTokenCounts(usage.RunTokenCounts) ||
			(usage.Last != nil && !validTokenCounts(*usage.Last)) ||
			(usage.CompactionCount != nil && (*usage.CompactionCount < 0 || *usage.CompactionCount > 9007199254740991)) ||
			(usage.CompactionPreTokens != nil && (*usage.CompactionPreTokens < 0 || *usage.CompactionPreTokens > 9007199254740991)) ||
			(usage.CompactionPostTokens != nil && (*usage.CompactionPostTokens < 0 || *usage.CompactionPostTokens > 9007199254740991)) ||
			(usage.CompactionFallbackModel != "" && !runUsageModelPattern.MatchString(usage.CompactionFallbackModel)) {
			rejected = append(rejected, runUsageRejection{reason: runUsageRejectedInvalidEntry, model: usage.Model})
			continue
		}
		if usage.CompactionPreTokens != nil && *usage.CompactionPreTokens == 0 {
			usage.CompactionPreTokens = nil
		}
		if usage.CompactionPostTokens != nil && *usage.CompactionPostTokens == 0 {
			usage.CompactionPostTokens = nil
		}
		valid = append(valid, usage)
	}
	return valid, rejected
}

// RecordRunOperationInput names a Runner Operation of a Run. TurnID is the
// Runtime turn it started, empty until the Runtime reports one. Usage is the
// array its terminal reported; nil records the Operation as it starts.
type RecordRunOperationInput struct {
	ContextKey                string
	Epoch                     string
	RunID                     string
	OperationID               string
	RuntimeType               string
	TurnID                    string
	Usage                     json.RawMessage
	EstimatedContextBreakdown json.RawMessage
}

func filterAndWarnRunUsage(ctx context.Context, raw json.RawMessage, runtimeType string, extraAttrs ...any) []RunUsage {
	usages, rejected := filterLocalRunUsage(raw, runtimeType)
	for _, rejection := range rejected {
		attrs := []any{"event", "agent_run_usage_rejected", "reason", rejection.reason}
		attrs = append(attrs, extraAttrs...)
		if rejection.model != "" {
			attrs = append(attrs, "model", rejection.model)
		}
		slog.WarnContext(ctx, "agent run usage rejected", attrs...)
	}
	return usages
}

// runHasRecordedOperation reports whether operationID was already registered on
// the Run's usage map when the Operation started, allowing a late terminal
// usage write to land idempotently after a requeue cleared run.Epoch while the
// caller's Context epoch is still active.
func runHasRecordedOperation(rawUsage []byte, operationID string) bool {
	if len(rawUsage) == 0 || operationID == "" {
		return false
	}
	var byOperation map[string]json.RawMessage
	if json.Unmarshal(rawUsage, &byOperation) != nil {
		return false
	}
	_, ok := byOperation[operationID]
	return ok
}

type lockedAgentLocalRunUsageRow struct {
	Status string
	Epoch  pgtype.Text
	Usage  []byte
}

type runUsageRowLocker interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// Serialize usage writers before reading usage and stamping recorded_at_ms.
// A compaction notice later needs the Room row. Presentation inserts can
// already hold that Room and need KEY SHARE on this Run for their foreign
// key. NO KEY UPDATE lets that check finish while excluding other writers.
func lockAgentLocalRunForUsage(
	ctx context.Context,
	db runUsageRowLocker,
	contextKey, runID string,
) (lockedAgentLocalRunUsageRow, error) {
	var run lockedAgentLocalRunUsageRow
	err := db.QueryRow(
		ctx,
		`SELECT status, epoch, usage
FROM agent_local_runs
WHERE context_key = $1
  AND run_id = $2
FOR NO KEY UPDATE`,
		contextKey,
		runID,
	).Scan(&run.Status, &run.Epoch, &run.Usage)
	return run, err
}

// stampLockedRunUsage acquires the row lock, reads the committed usage JSON,
// and only then samples the clock so concurrent writers cannot collide on
// recorded_at_ms.
func stampLockedRunUsage(
	ctx context.Context,
	db runUsageRowLocker,
	contextKey, runID string,
	usages []RunUsage,
	nowUnixMilli func() int64,
) (lockedAgentLocalRunUsageRow, []RunUsage, error) {
	run, err := lockAgentLocalRunForUsage(ctx, db, contextKey, runID)
	if err != nil {
		return lockedAgentLocalRunUsageRow{}, nil, err
	}
	if len(usages) == 0 {
		return run, nil, nil
	}
	return run, stampRunUsageRecordedAtMs(run.Usage, usages, nowUnixMilli()), nil
}

// RecordRunOperation keeps one entry per Runner Operation on its Run, and
// lands a terminal's usage once. Invalid usage entries are logged and
// skipped; they never fail the write.
func (s *Service) RecordRunOperation(ctx context.Context, input RecordRunOperationInput) error {
	if !validText(input.RunID, 1, 256) || !validText(input.OperationID, 1, 256) || !IsSupportedLocalRuntimeType(input.RuntimeType) ||
		(input.TurnID != "" && !validText(input.TurnID, 1, 256)) {
		return ErrInvalid
	}
	_, err := executeEpochTx(ctx, s, input.Epoch, func(ctx context.Context, tx pgx.Tx, queries *store.Queries) (bool, error) {
		run, err := lockAgentLocalRunForUsage(ctx, tx, input.ContextKey, input.RunID)
		if isNoRows(err) {
			return false, ErrNotFound
		}
		if err != nil {
			return false, err
		}
		lateRequeuedUsage := len(input.Usage) > 0 &&
			run.Status == "queued" &&
			!run.Epoch.Valid &&
			runHasRecordedOperation(run.Usage, input.OperationID)
		if run.Epoch.String != input.Epoch && !lateRequeuedUsage {
			return false, ErrFenced
		}
		if err := queries.RecordAgentLocalRunOperation(ctx, store.RecordAgentLocalRunOperationParams{
			OperationID: input.OperationID, RunID: input.RunID,
		}); err != nil {
			return false, err
		}
		if input.TurnID != "" {
			if err := queries.RecordAgentLocalRunTurn(ctx, store.RecordAgentLocalRunTurnParams{
				TurnID: input.TurnID, RunID: input.RunID,
			}); err != nil {
				return false, err
			}
		}
		if len(input.EstimatedContextBreakdown) > 0 {
			if parsed, ok := parseEstimatedContextBreakdown(input.EstimatedContextBreakdown); ok {
				if canonical, encErr := canonicalJSON(parsed); encErr == nil {
					if _, err := queries.RecordAgentLocalRunEstimatedContextBreakdown(ctx, store.RecordAgentLocalRunEstimatedContextBreakdownParams{
						EstimatedContextBreakdown: canonical,
						RunID:                     input.RunID,
					}); err != nil {
						return false, err
					}
				}
			} else {
				slog.WarnContext(ctx, "agent run estimated context breakdown rejected",
					"event", "agent_run_estimated_breakdown_rejected",
					"operation_id", input.OperationID,
					"run_id", input.RunID,
				)
			}
		}
		if len(input.Usage) == 0 {
			return true, nil
		}
		usages := filterAndWarnRunUsage(ctx, input.Usage, input.RuntimeType, "operation_id", input.OperationID, "run_id", input.RunID)
		if len(usages) == 0 {
			return true, nil
		}
		// Sample wall-clock time strictly after acquiring the Run row lock.
		usages = stampRunUsageRecordedAtMs(run.Usage, usages, time.Now().UTC().UnixMilli())
		recorded, err := recordRunUsage(ctx, queries, input.RunID, input.OperationID, usages)
		if err != nil {
			return false, err
		}
		if recorded {
			if err := maybePostInRunCompactionNoticeTx(ctx, queries, input, usages); err != nil {
				return false, err
			}
		}
		return true, nil
	})
	return err
}

// RecordUsageTotalsInput carries standalone Runtime usage (background model
// calls, failed invocations, or idle compactions) to add to agent_usage_totals
// and daily agent_usage_buckets rollups.
type RecordUsageTotalsInput struct {
	RuntimeType       string
	Usage             json.RawMessage
	TenantID          string
	AgentActorID      string
	RoomID            string
	WorkloadKind      string
	CompactID         string
	CompactionTrigger string
}

func (input RecordUsageTotalsInput) noticeTrigger() string {
	// Legacy standalone receipts only came from periodic maintenance.
	if input.CompactionTrigger == "" {
		return "periodic"
	}
	return input.CompactionTrigger
}

// RecordUsageTotals adds validated usage entries directly to agent_usage_totals
// and agent_usage_buckets in the same transaction without requiring a Local Run.
func (s *Service) RecordUsageTotals(ctx context.Context, input RecordUsageTotalsInput) error {
	if !IsSupportedLocalRuntimeType(input.RuntimeType) || len(input.Usage) == 0 {
		return ErrInvalid
	}
	usages := filterAndWarnRunUsage(ctx, input.Usage, input.RuntimeType, "runtime_type", input.RuntimeType)
	if len(usages) == 0 {
		return nil
	}
	_, err := executeTx(ctx, s, func(ctx context.Context, _ pgx.Tx, queries *store.Queries) (bool, error) {
		if err := addUsageTotals(ctx, queries, usages); err != nil {
			return false, err
		}
		if err := addStandaloneUsageBuckets(ctx, queries, input, usages); err != nil {
			return false, err
		}
		if err := maybePostStandaloneCompactionNoticeTx(ctx, queries, input, usages); err != nil {
			return false, err
		}
		return true, nil
	})
	return err
}

func extractCompactionNoticeStats(usages []RunUsage, allowLastFallback bool) (compactions int64, model, fallbackModel string, preTokens, postTokens *int64) {
	var fallbackLast *int64
	for _, entry := range usages {
		if entry.CompactionCount != nil && *entry.CompactionCount > 0 {
			compactions += *entry.CompactionCount
			if model == "" {
				model = strings.TrimSpace(entry.Model)
			}
			if fallbackModel == "" {
				candidate := strings.TrimSpace(entry.CompactionFallbackModel)
				if candidate != "" && candidate != model {
					fallbackModel = candidate
				}
			}
		}
		if preTokens == nil && entry.CompactionPreTokens != nil && *entry.CompactionPreTokens > 0 {
			v := *entry.CompactionPreTokens
			preTokens = &v
		}
		if postTokens == nil && entry.CompactionPostTokens != nil && *entry.CompactionPostTokens > 0 {
			v := *entry.CompactionPostTokens
			postTokens = &v
		}
		if allowLastFallback && fallbackLast == nil && entry.Last != nil {
			if total := entry.Last.Input + entry.Last.CacheRead + entry.Last.CacheWrite + entry.Last.Output; total > 0 {
				v := total
				fallbackLast = &v
			}
		}
	}
	if compactions > 0 && model == "" && len(usages) > 0 {
		model = strings.TrimSpace(usages[0].Model)
	}
	if compactions > 0 && postTokens == nil && fallbackLast != nil {
		postTokens = fallbackLast
	}
	return compactions, model, fallbackModel, preTokens, postTokens
}

func deterministicCompactionNoticeID(key string) string {
	sum := sha256.Sum256([]byte("context_compacted|" + key))
	return "msg_cmp_" + hex.EncodeToString(sum[:16])
}

func postContextCompactedNoticeTx(
	ctx context.Context,
	queries *store.Queries,
	messageID, expectedTenantID, roomID, agentActorID, runtimeType, model, fallbackModel string,
	tokensBefore, tokensAfter *int64, trigger string,
) error {
	room, err := queries.GetRoomByID(ctx, roomID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if expectedTenantID != "" && room.TenantID != expectedTenantID {
		return nil
	}
	if room.DeletionStartedAt.Valid || room.DeletedAt.Valid || room.ArchivedAt.Valid {
		return nil
	}
	agentActor, err := queries.GetActor(ctx, store.GetActorParams{ID: agentActorID, TenantID: room.TenantID})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	notice := messagecreation.ContextCompactedWithFallbackModel(agentActor, runtimeType, model, fallbackModel, tokensBefore, tokensAfter, trigger)
	_, err = messagecreation.CreateNoticeWithID(ctx, queries, messageID, room.TenantID, roomID, agentActor, notice)
	return err
}

func maybePostInRunCompactionNoticeTx(ctx context.Context, queries *store.Queries, input RecordRunOperationInput, usages []RunUsage) error {
	compactions, model, fallbackModel, preTokens, postTokens := extractCompactionNoticeStats(usages, true)
	if compactions <= 0 {
		return nil
	}
	scope, err := queries.GetAgentLocalRunUsageBucketScope(ctx, input.RunID)
	if isNoRows(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if strings.TrimSpace(scope.ContextKind) != "meta" ||
		strings.TrimSpace(scope.EffectiveRoomID) == "" ||
		strings.TrimSpace(scope.AgentActorID) == "" {
		return nil
	}
	messageID := deterministicCompactionNoticeID("run_op:" + input.RunID + ":" + input.OperationID)
	return postContextCompactedNoticeTx(
		ctx,
		queries,
		messageID,
		strings.TrimSpace(scope.TenantID),
		strings.TrimSpace(scope.EffectiveRoomID),
		strings.TrimSpace(scope.AgentActorID),
		input.RuntimeType,
		model,
		fallbackModel,
		preTokens,
		postTokens,
		"auto",
	)
}

func maybePostStandaloneCompactionNoticeTx(ctx context.Context, queries *store.Queries, input RecordUsageTotalsInput, usages []RunUsage) error {
	if strings.TrimSpace(input.WorkloadKind) != "compaction" ||
		strings.TrimSpace(input.TenantID) == "" ||
		strings.TrimSpace(input.AgentActorID) == "" ||
		strings.TrimSpace(input.RoomID) == "" {
		return nil
	}
	compactions, model, fallbackModel, preTokens, postTokens := extractCompactionNoticeStats(usages, false)
	if compactions <= 0 {
		return nil
	}
	var messageID string
	if compactID := strings.TrimSpace(input.CompactID); compactID != "" {
		messageID = deterministicCompactionNoticeID("compact:" + compactID)
	}
	return postContextCompactedNoticeTx(
		ctx,
		queries,
		messageID,
		strings.TrimSpace(input.TenantID),
		strings.TrimSpace(input.RoomID),
		strings.TrimSpace(input.AgentActorID),
		input.RuntimeType,
		model,
		fallbackModel,
		preTokens,
		postTokens,
		input.noticeTrigger(),
	)
}
