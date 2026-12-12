package api

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// --- Room Context Occupancy & Session Telemetry (GET /v0/rooms/:roomId/context-telemetry) ---

// RoomContextLastUsage describes latest-step context occupancy and prefix cache metrics.
type RoomContextLastUsage struct {
	Input                int64    `json:"input"`
	CacheRead            int64    `json:"cache_read"`
	CacheWrite           int64    `json:"cache_write"`
	Output               int64    `json:"output"`
	Reasoning            int64    `json:"reasoning,omitempty"`
	ContextUsedTokens    int64    `json:"context_used_tokens"`
	OccupancyPct         *float64 `json:"occupancy_pct,omitempty"`
	CacheHitPct          *float64 `json:"cache_hit_pct,omitempty"`
	KvHitRatio           *float64 `json:"kv_hit_ratio,omitempty"`
	CumulativeKvHitRatio *float64 `json:"cumulative_kv_hit_ratio,omitempty"`
	KvDegradedReason     *string  `json:"kv_degraded_reason,omitempty"`
}

// RoomContextSessionUsage summarizes cumulative token usage across runs in the current session.
type RoomContextSessionUsage struct {
	Input       int64 `json:"input"`
	CacheRead   int64 `json:"cache_read"`
	CacheWrite  int64 `json:"cache_write"`
	Output      int64 `json:"output"`
	Reasoning   int64 `json:"reasoning"`
	TotalTokens int64 `json:"total_tokens"`
	RunCount    int32 `json:"run_count"`
}

// RoomContextCompactionState tracks compaction lifecycle metadata for an Agent session.
type RoomContextCompactionState struct {
	PeriodStartedAtMs *int64     `json:"period_started_at_ms,omitempty"`
	LastCompactedAt   *time.Time `json:"last_compacted_at,omitempty"`
	SucceededRuns     *int32     `json:"succeeded_runs,omitempty"`
	NoticePending     *bool      `json:"notice_pending,omitempty"`
}

// RoomAgentContextTelemetry describes one Agent member's context window occupancy in a Room or Side Chat.
type RoomAgentContextTelemetry struct {
	AgentActorID              string                      `json:"agent_actor_id"`
	AgentDisplayName          *string                     `json:"agent_display_name,omitempty"`
	RuntimeType               *string                     `json:"runtime_type,omitempty"`
	Model                     *string                     `json:"model,omitempty"`
	Link                      *string                     `json:"link,omitempty"`
	Availability              string                      `json:"availability"` // "exact" | "stale_post_compaction" | "unavailable"
	ContextWindow             *int64                      `json:"context_window,omitempty"`
	CompactionThresholdTokens *int64                      `json:"compaction_threshold_tokens,omitempty"`
	LastUsage                 *RoomContextLastUsage       `json:"last_usage,omitempty"`
	SessionUsage              *RoomContextSessionUsage    `json:"session_usage,omitempty"`
	CompactionCount           int64                       `json:"compaction_count"`
	CompactionState           *RoomContextCompactionState `json:"compaction_state,omitempty"`
	InstructionTier           string                      `json:"instruction_tier"` // "full" | "compact" | "minimal"
	IsLocal                   bool                        `json:"is_local"`
	UpdatedAt                 *time.Time                  `json:"updated_at,omitempty"`
}

// RoomContextTelemetryList wraps GET /v0/rooms/:roomId/context-telemetry.
type RoomContextTelemetryList struct {
	RoomID string                      `json:"room_id"`
	Items  []RoomAgentContextTelemetry `json:"items"`
}

// GetRoomContextTelemetry fetches GET /v0/rooms/:roomId/context-telemetry with optional side_chat_id.
func (c *Client) GetRoomContextTelemetry(ctx context.Context, roomID, sideChatID string) (RoomContextTelemetryList, error) {
	q := url.Values{}
	if trimmed := strings.TrimSpace(sideChatID); trimmed != "" {
		q.Set("side_chat_id", trimmed)
	}
	var out RoomContextTelemetryList
	err := c.DoJSON(
		ctx,
		http.MethodGet,
		fmt.Sprintf("/v0/rooms/%s/context-telemetry%s", url.PathEscape(strings.TrimSpace(roomID)), BuildQuery(q)),
		nil,
		&out,
	)
	if out.Items == nil {
		out.Items = []RoomAgentContextTelemetry{}
	}
	return out, err
}

// --- Run Usage & Presentation Turn Metrics ---

// RoomRunUsageSummary carries compact token and compaction totals attached to RoomRunStatus.
type RoomRunUsageSummary struct {
	Input           int64   `json:"input"`
	CacheRead       int64   `json:"cache_read"`
	CacheWrite      int64   `json:"cache_write"`
	Output          int64   `json:"output"`
	Reasoning       int64   `json:"reasoning,omitempty"`
	TotalTokens     int64   `json:"total_tokens"`
	CompactionCount int64   `json:"compaction_count,omitempty"`
	Model           *string `json:"model,omitempty"`
	Provider        *string `json:"provider,omitempty"`
}

// AgentRuntimeUsageTokenCounts captures token counts for one step or cumulative turn usage.
type AgentRuntimeUsageTokenCounts struct {
	Input      int64 `json:"input"`
	CacheRead  int64 `json:"cache_read"`
	CacheWrite int64 `json:"cache_write"`
	Output     int64 `json:"output"`
	Reasoning  int64 `json:"reasoning,omitempty"`
}

// AgentRuntimeTurnMetricsStep records one model invocation's timing and usage inside a turn.
type AgentRuntimeTurnMetricsStep struct {
	Sequence             int32                        `json:"sequence"`
	Model                *string                      `json:"model,omitempty"`
	Granularity          string                       `json:"granularity"` // "delta" | "block" | "item"
	StartedAtUnixMs      int64                        `json:"started_at_unix_ms"`
	FirstItemAtUnixMs    *int64                       `json:"first_item_at_unix_ms,omitempty"`
	RespondedAtUnixMs    int64                        `json:"responded_at_unix_ms"`
	Usage                AgentRuntimeUsageTokenCounts `json:"usage"`
	KvHitRatio           *float64                     `json:"kv_hit_ratio,omitempty"`
	CumulativeKvHitRatio *float64                     `json:"cumulative_kv_hit_ratio,omitempty"`
	KvDegradedReason     *string                      `json:"kv_degraded_reason,omitempty"`
}

// AgentRuntimeUsageUpdated captures the payload of a usage.updated runtime presentation event.
type AgentRuntimeUsageUpdated struct {
	Model                *string                       `json:"model,omitempty"`
	Granularity          *string                       `json:"granularity,omitempty"` // "delta" | "block" | "item"
	StartedAtUnixMs      *int64                        `json:"started_at_unix_ms,omitempty"`
	FirstItemAtUnixMs    *int64                        `json:"first_item_at_unix_ms,omitempty"`
	RespondedAtUnixMs    *int64                        `json:"responded_at_unix_ms,omitempty"`
	LastUsage            AgentRuntimeUsageTokenCounts  `json:"last_usage"`
	CumulativeUsage      AgentRuntimeUsageTokenCounts  `json:"cumulative_usage"`
	RequestCount         int32                         `json:"request_count"`
	ToolCount            int32                         `json:"tool_count"`
	ToolErrorCount       int32                         `json:"tool_error_count"`
	ToolTotalMs          int64                         `json:"tool_total_ms"`
	KvHitRatio           *float64                      `json:"kv_hit_ratio,omitempty"`
	CumulativeKvHitRatio *float64                      `json:"cumulative_kv_hit_ratio,omitempty"`
	KvDegradedReason     *string                       `json:"kv_degraded_reason,omitempty"`
	Final                *bool                         `json:"final,omitempty"`
	Steps                []AgentRuntimeTurnMetricsStep `json:"steps,omitempty"`
}

// --- Tenant Usage Summary (GET /v0/tenants/:tenantId/usage-summary) ---

// TenantUsageKpiSummary aggregates headline KPIs over the selected range (7d or 30d).
type TenantUsageKpiSummary struct {
	TotalTokens           int64   `json:"total_tokens"`
	LocalTokens           int64   `json:"local_tokens"`
	CloudTokens           int64   `json:"cloud_tokens"`
	CacheReadTokens       int64   `json:"cache_read_tokens"`
	CacheHitPct           float64 `json:"cache_hit_pct"`
	CompactionCount       int64   `json:"compaction_count"`
	TotalRuns             int64   `json:"total_runs"`
	SucceededRuns         int64   `json:"succeeded_runs"`
	FailedRuns            int64   `json:"failed_runs"`
	CanceledRuns          int64   `json:"canceled_runs"`
	EstimatedCloudCostUsd float64 `json:"estimated_cloud_cost_usd"`
	LocalSavingsUsd       float64 `json:"local_savings_usd"`
}

// TenantUsageDailyBucket aggregates one UTC calendar day of token and run metrics.
type TenantUsageDailyBucket struct {
	Date                string `json:"date"`
	LocalTokens         int64  `json:"local_tokens"`
	CloudCachedTokens   int64  `json:"cloud_cached_tokens"`
	CloudUncachedTokens int64  `json:"cloud_uncached_tokens"`
	OutputTokens        int64  `json:"output_tokens"`
	Runs                int64  `json:"runs"`
	Compactions         int64  `json:"compactions"`
	Failures            int64  `json:"failures"`
}

// TenantUsageAgentBreakdown summarizes usage for one Agent across the selected range.
type TenantUsageAgentBreakdown struct {
	AgentActorID          string  `json:"agent_actor_id"`
	AgentDisplayName      string  `json:"agent_display_name"`
	TotalTokens           int64   `json:"total_tokens"`
	LocalTokens           int64   `json:"local_tokens"`
	CloudTokens           int64   `json:"cloud_tokens"`
	CacheHitPct           float64 `json:"cache_hit_pct"`
	Compactions           int64   `json:"compactions"`
	Runs                  int64   `json:"runs"`
	FailedRuns            int64   `json:"failed_runs"`
	AvgDurationMs         int64   `json:"avg_duration_ms"`
	LocalSharePct         float64 `json:"local_share_pct"`
	EstimatedCloudCostUsd float64 `json:"estimated_cloud_cost_usd"`
	LocalSavingsUsd       float64 `json:"local_savings_usd"`
}

// TenantUsageModelBreakdown summarizes usage for one provider/model pair.
type TenantUsageModelBreakdown struct {
	Provider              string  `json:"provider"`
	Model                 string  `json:"model"`
	IsLocal               bool    `json:"is_local"`
	TotalTokens           int64   `json:"total_tokens"`
	CacheHitPct           float64 `json:"cache_hit_pct"`
	Runs                  int64   `json:"runs"`
	EstimatedCloudCostUsd float64 `json:"estimated_cloud_cost_usd"`
	LocalSavingsUsd       float64 `json:"local_savings_usd"`
}

// TenantUsageFailureCodeCount counts failed runs by structured failure code.
type TenantUsageFailureCodeCount struct {
	Code  string `json:"code"`
	Count int64  `json:"count"`
}

// TenantUsageRecentRun describes one recent run entry in TenantUsageSummary.
type TenantUsageRecentRun struct {
	RunID        string    `json:"run_id"`
	AgentActorID string    `json:"agent_actor_id"`
	RoomID       *string   `json:"room_id,omitempty"`
	Status       string    `json:"status"`
	PromptTokens int64     `json:"prompt_tokens"`
	OutputTokens int64     `json:"output_tokens"`
	DurationMs   int64     `json:"duration_ms"`
	FailureCode  *string   `json:"failure_code,omitempty"`
	CreatedAt    time.Time `json:"created_at"`
}

// TenantUsageSummary is returned by GET /v0/tenants/:tenantId/usage-summary.
type TenantUsageSummary struct {
	TenantID      string                        `json:"tenant_id"`
	Range         string                        `json:"range"` // "7d" | "30d"
	GeneratedAt   time.Time                     `json:"generated_at"`
	Kpi           TenantUsageKpiSummary         `json:"kpi"`
	Daily         []TenantUsageDailyBucket      `json:"daily"`
	ByAgent       []TenantUsageAgentBreakdown   `json:"by_agent"`
	ByModel       []TenantUsageModelBreakdown   `json:"by_model"`
	ByFailureCode []TenantUsageFailureCodeCount `json:"by_failure_code"`
	RecentRuns    []TenantUsageRecentRun        `json:"recent_runs,omitempty"`
}

// GetTenantUsageSummary fetches GET /v0/tenants/:tenantId/usage-summary.
func (c *Client) GetTenantUsageSummary(
	ctx context.Context,
	tenantID, windowRange, agentActorID, roomID string,
) (TenantUsageSummary, error) {
	q := url.Values{}
	if r := strings.TrimSpace(windowRange); r != "" {
		q.Set("range", r)
	}
	if a := strings.TrimSpace(agentActorID); a != "" {
		q.Set("agent_actor_id", a)
	}
	if rm := strings.TrimSpace(roomID); rm != "" {
		q.Set("room_id", rm)
	}
	var out TenantUsageSummary
	err := c.DoJSON(
		ctx,
		http.MethodGet,
		fmt.Sprintf("/v0/tenants/%s/usage-summary%s", url.PathEscape(strings.TrimSpace(tenantID)), BuildQuery(q)),
		nil,
		&out,
	)
	if out.Daily == nil {
		out.Daily = []TenantUsageDailyBucket{}
	}
	if out.ByAgent == nil {
		out.ByAgent = []TenantUsageAgentBreakdown{}
	}
	if out.ByModel == nil {
		out.ByModel = []TenantUsageModelBreakdown{}
	}
	if out.ByFailureCode == nil {
		out.ByFailureCode = []TenantUsageFailureCodeCount{}
	}
	return out, err
}
