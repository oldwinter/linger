package api

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// --- Local Computer Live System Telemetry (/system-telemetry & /system-telemetry/stream) ---

// SystemTelemetryCpuCluster describes one CPU cluster (e.g. P-cores / E-cores).
type SystemTelemetryCpuCluster struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Kind    string   `json:"kind"`
	Cores   int      `json:"cores"`
	LoadPct *float32 `json:"load_pct,omitempty"`
	FreqGhz *float32 `json:"freq_ghz,omitempty"`
}

// SystemTelemetryCpu describes host CPU load and core topology.
type SystemTelemetryCpu struct {
	TotalCores     int                         `json:"total_cores"`
	LogicalThreads *int                        `json:"logical_threads,omitempty"`
	LoadPct        *float32                    `json:"load_pct,omitempty"`
	LoadAvg        *[]float32                  `json:"load_avg,omitempty"`
	Clusters       []SystemTelemetryCpuCluster `json:"clusters,omitempty"`
}

// SystemTelemetryGpu describes host GPU / ANE utilization and frequency.
type SystemTelemetryGpu struct {
	UtilPct          *float32 `json:"util_pct,omitempty"`
	RendererPct      *float32 `json:"renderer_pct,omitempty"`
	TilerPct         *float32 `json:"tiler_pct,omitempty"`
	AneUtilPct       *float32 `json:"ane_util_pct,omitempty"`
	FreqMhz          *float32 `json:"freq_mhz,omitempty"`
	MaxFreqMhz       *float32 `json:"max_freq_mhz,omitempty"`
	AllocSystemBytes *int64   `json:"alloc_system_bytes,omitempty"`
	InUseSystemBytes *int64   `json:"in_use_system_bytes,omitempty"`
}

// SystemTelemetryMemory describes RAM, UMA/VRAM, reconciled AI workloads, model weights, and KV cache footprint.
type SystemTelemetryMemory struct {
	TotalBytes                 int64    `json:"total_bytes"`
	UsedBytes                  int64    `json:"used_bytes"`
	RecommendedWorkingSetBytes *int64   `json:"recommended_working_set_bytes,omitempty"`
	FreeHeadroomBytes          int64    `json:"free_headroom_bytes"`
	ActiveAppsBytes            int64    `json:"active_apps_bytes"`
	ModelWeightsBytes          int64    `json:"model_weights_bytes"`
	KvCacheBytes               int64    `json:"kv_cache_bytes"`
	ComputeBufferBytes         int64    `json:"compute_buffer_bytes"`
	PinnedRetrievalBytes       *int64   `json:"pinned_retrieval_bytes,omitempty"`
	MultimodalBytes            *int64   `json:"multimodal_bytes,omitempty"`
	VoiceBytes                 *int64   `json:"voice_bytes,omitempty"`
	OsWiredBytes               *int64   `json:"os_wired_bytes,omitempty"`
	CompressedBytes            *int64   `json:"compressed_bytes,omitempty"`
	SystemRamTotalBytes        int64    `json:"system_ram_total_bytes"`
	SystemRamUsedBytes         int64    `json:"system_ram_used_bytes"`
	SystemRamAvailableBytes    int64    `json:"system_ram_available_bytes"`
	VramTotalBytes             *int64   `json:"vram_total_bytes,omitempty"`
	VramUsedBytes              *int64   `json:"vram_used_bytes,omitempty"`
	VramFreeBytes              *int64   `json:"vram_free_bytes,omitempty"`
	SwapTotalBytes             *int64   `json:"swap_total_bytes,omitempty"`
	SwapUsedBytes              *int64   `json:"swap_used_bytes,omitempty"`
	MemoryPressure             *string  `json:"memory_pressure,omitempty"`
	SwapIoMbS                  *float32 `json:"swap_io_mb_s,omitempty"`
}

// SystemTelemetryThermal describes thermal headroom, temperatures, and fan speed.
type SystemTelemetryThermal struct {
	State            *string  `json:"state,omitempty"`
	Throttling       bool     `json:"throttling"`
	ThrottleReason   *string  `json:"throttle_reason,omitempty"`
	SocTempC         *float32 `json:"soc_temp_c,omitempty"`
	GpuTempC         *float32 `json:"gpu_temp_c,omitempty"`
	FanRpm           *float32 `json:"fan_rpm,omitempty"`
	FanPct           *float32 `json:"fan_pct,omitempty"`
	CpuSpeedLimitPct *float32 `json:"cpu_speed_limit_pct,omitempty"`
}

// SystemTelemetryPower describes component power draw in watts.
type SystemTelemetryPower struct {
	CpuW     *float32 `json:"cpu_w,omitempty"`
	GpuW     *float32 `json:"gpu_w,omitempty"`
	AneW     *float32 `json:"ane_w,omitempty"`
	PackageW *float32 `json:"package_w,omitempty"`
	LimitW   *float32 `json:"limit_w,omitempty"`
}

// SystemTelemetryDisk describes disk capacity and model cache storage.
type SystemTelemetryDisk struct {
	TotalBytes      *int64   `json:"total_bytes,omitempty"`
	FreeBytes       *int64   `json:"free_bytes,omitempty"`
	ModelCacheBytes *int64   `json:"model_cache_bytes,omitempty"`
	ReadMbS         *float32 `json:"read_mb_s,omitempty"`
	WriteMbS        *float32 `json:"write_mb_s,omitempty"`
}

// SystemTelemetryBandwidth describes memory bandwidth saturation.
type SystemTelemetryBandwidth struct {
	EffectiveDecodeGbS *float32 `json:"effective_decode_gb_s,omitempty"`
	EffectiveGbS       *float32 `json:"effective_gb_s,omitempty"`
	TheoreticalGbS     *float32 `json:"theoretical_gb_s,omitempty"`
	UtilizationPct     *float32 `json:"utilization_pct,omitempty"`
	Source             string   `json:"source,omitempty"`
}

// SystemTelemetryHardware aggregates host hardware telemetry.
type SystemTelemetryHardware struct {
	Hostname     string                   `json:"hostname"`
	Platform     string                   `json:"platform"`
	Arch         string                   `json:"arch"`
	Architecture string                   `json:"architecture"`
	OsLabel      string                   `json:"os_label"`
	ChipName     string                   `json:"chip_name"`
	GpuName      *string                  `json:"gpu_name,omitempty"`
	GpuCoreCount *int                     `json:"gpu_core_count,omitempty"`
	AneCores     *int                     `json:"ane_cores,omitempty"`
	Cpu          SystemTelemetryCpu       `json:"cpu"`
	Gpu          SystemTelemetryGpu       `json:"gpu"`
	Memory       SystemTelemetryMemory    `json:"memory"`
	Thermal      SystemTelemetryThermal   `json:"thermal"`
	Power        SystemTelemetryPower     `json:"power"`
	Disk         SystemTelemetryDisk      `json:"disk"`
	Bandwidth    SystemTelemetryBandwidth `json:"bandwidth"`
}

// SystemTelemetryBottleneck explains the dominant local LLM performance limiter.
type SystemTelemetryBottleneck struct {
	Kind              string   `json:"kind"`
	Severity          string   `json:"severity"`
	ReasonCode        string   `json:"reason_code"`
	DominantFactorPct *float32 `json:"dominant_factor_pct,omitempty"`
}

// SystemTelemetryLoadedModel summarizes one loaded local LLM inside telemetry.
type SystemTelemetryLoadedModel struct {
	ID                     string   `json:"id"`
	Name                   string   `json:"name"`
	Quant                  string   `json:"quant"`
	Engine                 string   `json:"engine"`
	Status                 string   `json:"status"`
	Slots                  int      `json:"slots"`
	ActiveSlots            int      `json:"active_slots"`
	ContextWindow          int64    `json:"context_window"`
	VramBytes              int64    `json:"vram_bytes"`
	RamBytes               *int64   `json:"ram_bytes,omitempty"`
	KvBytes                *int64   `json:"kv_bytes,omitempty"`
	WarmDecodeTokS         *float32 `json:"warm_decode_tok_s,omitempty"`
	WarmPrefillTokS        *float32 `json:"warm_prefill_tok_s,omitempty"`
	KeepAliveRemainingSec  *int64   `json:"keep_alive_remaining_sec,omitempty"`
	TrainedContextTokens   *int64   `json:"trained_context_tokens,omitempty"`
	KvCacheUsageRatio      *float64 `json:"kv_cache_usage_ratio,omitempty"`
	RequestsDeferred       *int     `json:"requests_deferred,omitempty"`
	HotCacheUsedBytes      *int64   `json:"hot_cache_used_bytes,omitempty"`
	HotCacheMaxBytes       *int64   `json:"hot_cache_max_bytes,omitempty"`
	PagedSsdCacheUsedBytes *int64   `json:"paged_ssd_cache_used_bytes,omitempty"`
	PagedSsdCacheMaxBytes  *int64   `json:"paged_ssd_cache_max_bytes,omitempty"`
	CacheEfficiency        *float64 `json:"cache_efficiency,omitempty"`
	AvgPrefillTps          *float64 `json:"avg_prefill_tps,omitempty"`
	AvgGenerationTps       *float64 `json:"avg_generation_tps,omitempty"`
	AnePrefillAvailable    *bool    `json:"ane_prefill_available,omitempty"`
	NativeKernelActive     *bool    `json:"native_kernel_active,omitempty"`
	CustomKernelsAvailable *int     `json:"custom_kernels_available,omitempty"`
	CustomKernelsTotal     *int     `json:"custom_kernels_total,omitempty"`
	WaitingRequests        *int     `json:"waiting_requests,omitempty"`
	PrefillingRequests     *int     `json:"prefilling_requests,omitempty"`
	GeneratingRequests     *int     `json:"generating_requests,omitempty"`
	PreflightRejections    *int64   `json:"preflight_rejections,omitempty"`
	OldestActiveSeconds    *float64 `json:"oldest_active_seconds,omitempty"`
	Stalled                *bool    `json:"stalled,omitempty"`
	MemoryGuardMode        *string  `json:"memory_guard_mode,omitempty"`
	MemoryGuardGb          *int     `json:"memory_guard_gb,omitempty"`
	MemoryPressureLevel    *string  `json:"memory_pressure_level,omitempty"`
}

// SystemTelemetryRequest describes one in-flight or recent inference request's timings.
type SystemTelemetryRequest struct {
	ID             string   `json:"id"`
	ModelID        string   `json:"model_id"`
	ModelName      string   `json:"model_name"`
	Client         string   `json:"client"`
	Stage          string   `json:"stage"`
	PromptTokens   int64    `json:"prompt_tokens"`
	DecodedTokens  int64    `json:"decoded_tokens"`
	LiveDecodeTokS *float32 `json:"live_decode_tok_s,omitempty"`
	TtftMs         *float32 `json:"ttft_ms,omitempty"`
}

// SystemTelemetryInference aggregates local LLM runtime throughput and slot occupancy.
type SystemTelemetryInference struct {
	ActiveRequestsCount          int                          `json:"active_requests_count"`
	QueuedRequestsCount          int                          `json:"queued_requests_count"`
	RequestsDeferred             *int                         `json:"requests_deferred,omitempty"`
	ActiveSlots                  int                          `json:"active_slots"`
	TotalSlots                   int                          `json:"total_slots"`
	DecodeTokS                   float32                      `json:"decode_tok_s"`
	PrefillTokS                  float32                      `json:"prefill_tok_s"`
	TheoreticalDecodeCeilingTokS *float64                     `json:"theoretical_decode_ceiling_tok_s,omitempty"`
	BandwidthEfficiencyPct       *float64                     `json:"bandwidth_efficiency_pct,omitempty"`
	KvCacheTokensUsed            int64                        `json:"kv_cache_tokens_used"`
	KvCacheTokensCapacity        int64                        `json:"kv_cache_tokens_capacity"`
	KvCacheUsedPct               *float32                     `json:"kv_cache_used_pct,omitempty"`
	KvCacheUsageRatio            *float64                     `json:"kv_cache_usage_ratio,omitempty"`
	PrefixCacheHitRatePct        *float32                     `json:"prefix_cache_hit_rate_pct,omitempty"`
	TtftLiveMs                   *float32                     `json:"ttft_live_ms,omitempty"`
	TtftP50Ms                    *float32                     `json:"ttft_p50_ms,omitempty"`
	TtftP95Ms                    *float32                     `json:"ttft_p95_ms,omitempty"`
	TotalTokensSession           int64                        `json:"total_tokens_session"`
	Bottleneck                   SystemTelemetryBottleneck    `json:"bottleneck"`
	LoadedModels                 []SystemTelemetryLoadedModel `json:"loaded_models,omitempty"`
	Requests                     []SystemTelemetryRequest     `json:"requests,omitempty"`
}

// SystemTelemetrySnapshot is one point-in-time hardware + inference telemetry sample.
type SystemTelemetrySnapshot struct {
	Hardware         SystemTelemetryHardware  `json:"hardware"`
	Inference        SystemTelemetryInference `json:"inference"`
	ObservedAt       time.Time                `json:"observed_at"`
	SampleIntervalMs *int64                   `json:"sample_interval_ms,omitempty"`
}

// SystemTelemetryView is returned by GET /v0/tenants/:t/local-computers/:c/system-telemetry
// and streamed on GET .../system-telemetry/stream.
type SystemTelemetryView struct {
	ComputerID    string                   `json:"computer_id"`
	DisplayName   string                   `json:"display_name"`
	Online        bool                     `json:"online"`
	Supported     bool                     `json:"supported"`
	ViewerIsOwner bool                     `json:"viewer_is_owner"`
	Telemetry     *SystemTelemetrySnapshot `json:"telemetry,omitempty"`
}

// GetLocalComputerSystemTelemetry fetches GET /v0/tenants/:tenantId/local-computers/:computerId/system-telemetry.
func (c *Client) GetLocalComputerSystemTelemetry(ctx context.Context, tenantID, computerID string) (SystemTelemetryView, error) {
	var out SystemTelemetryView
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/local-computers/%s/system-telemetry", url.PathEscape(tenantID), url.PathEscape(computerID)), nil, &out)
	return out, err
}

// StreamLocalComputerSystemTelemetry subscribes to GET .../system-telemetry/stream
// and invokes onView for every decoded telemetry frame until ctx is canceled,
// onView returns false, or the server closes the stream.
func (c *Client) StreamLocalComputerSystemTelemetry(ctx context.Context, tenantID, computerID string, onView func(SystemTelemetryView) bool) error {
	streamCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	path := fmt.Sprintf("/v0/tenants/%s/local-computers/%s/system-telemetry/stream", url.PathEscape(tenantID), url.PathEscape(computerID))
	resp, err := c.OpenSSE(streamCtx, path)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	// Ensure context cancellation unblocks an idle scanner immediately.
	stopClose := context.AfterFunc(streamCtx, func() {
		_ = resp.Body.Close()
	})
	defer stopClose()

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 32*1024), 1<<20)

	const maxTelemetryEventBytes = 2 << 20
	var (
		eventType string
		dataLines []string
		dataBytes int
	)
	flush := func() bool {
		if len(dataLines) == 0 {
			eventType = ""
			dataBytes = 0
			return true
		}
		payload := strings.Join(dataLines, "\n")
		ev := eventType
		eventType = ""
		dataLines = dataLines[:0]
		dataBytes = 0
		if ev != "" && ev != "telemetry" {
			return true
		}
		var view SystemTelemetryView
		if json.Unmarshal([]byte(payload), &view) == nil {
			if onView != nil && !onView(view) {
				return false
			}
		}
		return true
	}

	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r")
		if line == "" {
			if !flush() {
				return nil
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		field, val, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		val = strings.TrimPrefix(val, " ")
		switch field {
		case "event":
			eventType = val
		case "data":
			dataBytes += len(val) + 1
			if dataBytes > maxTelemetryEventBytes {
				return fmt.Errorf("api: telemetry SSE event exceeds safety limit (%d bytes)", maxTelemetryEventBytes)
			}
			dataLines = append(dataLines, val)
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	flush()
	return nil
}

// --- Local Speech Management (/local-speech & /local-speech/actions) ---

// LocalSpeechConfig describes the persisted speech runtime settings on a Local Computer.
type LocalSpeechConfig struct {
	KeepLoadedSeconds int     `json:"keep_loaded_seconds"`
	Language          string  `json:"language"`
	ModelID           *string `json:"model_id,omitempty"`
	UseGPU            bool    `json:"use_gpu"`
}

// LocalSpeechRuntime describes live local speech sidecar state.
type LocalSpeechRuntime struct {
	ActiveModel          *string `json:"active_model,omitempty"`
	ActiveSessions       int     `json:"active_sessions"`
	EffectiveDevice      *string `json:"effective_device,omitempty"`
	Engine               *string `json:"engine,omitempty"`
	FallbackDetail       *string `json:"fallback_detail,omitempty"`
	FallbackReason       *string `json:"fallback_reason,omitempty"`
	IdleRemainingSeconds *int    `json:"idle_remaining_seconds,omitempty"`
	KeepLoadedSeconds    int     `json:"keep_loaded_seconds"`
	RamUsedBytes         int64   `json:"ram_used_bytes"`
	RequestedDevice      string  `json:"requested_device"`
	Running              bool    `json:"running"`
	State                string  `json:"state"`
	VramUsedBytes        int64   `json:"vram_used_bytes"`
}

// LocalSpeechDownloadProgress reports active download bytes for a speech model.
type LocalSpeechDownloadProgress struct {
	BytesPerSecond int64   `json:"bytes_per_second"`
	DoneBytes      int64   `json:"done_bytes"`
	TotalBytes     int64   `json:"total_bytes"`
	Step           string  `json:"step"`
	Source         *string `json:"source,omitempty"`
}

// LocalSpeechModelError holds structured error info for a speech model.
type LocalSpeechModelError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// LocalSpeechModel describes one speech model in the local speech catalog.
type LocalSpeechModel struct {
	ID                string                       `json:"id"`
	Name              string                       `json:"name"`
	Engine            string                       `json:"engine"`
	State             string                       `json:"state"`
	Active            bool                         `json:"active"`
	GPUSupported      bool                         `json:"gpu_supported"`
	QualityRating     string                       `json:"quality_rating"`
	DiskSizeBytes     int64                        `json:"disk_size_bytes"`
	RamEstimateBytes  int64                        `json:"ram_estimate_bytes"`
	VramEstimateBytes int64                        `json:"vram_estimate_bytes"`
	LanguageCount     int                          `json:"language_count"`
	Languages         []string                     `json:"languages,omitempty"`
	Download          *LocalSpeechDownloadProgress `json:"download,omitempty"`
	Error             *LocalSpeechModelError       `json:"error,omitempty"`
}

// LocalSpeechUnavailableReason explains why local speech is unavailable on a Computer.
type LocalSpeechUnavailableReason struct {
	Code   string  `json:"code"`
	Detail *string `json:"detail,omitempty"`
}

// LocalSpeechView is returned by GET /v0/tenants/:t/local-computers/:c/local-speech.
type LocalSpeechView struct {
	Available     bool                          `json:"available"`
	Computer      LocalModelsComputer           `json:"computer"`
	Config        *LocalSpeechConfig            `json:"config,omitempty"`
	Runtime       *LocalSpeechRuntime           `json:"runtime,omitempty"`
	Models        []LocalSpeechModel            `json:"models"`
	ObservedAt    *time.Time                    `json:"observed_at,omitempty"`
	Reason        *LocalSpeechUnavailableReason `json:"reason,omitempty"`
	ToolVersion   *string                       `json:"tool_version,omitempty"`
	ViewerIsOwner bool                          `json:"viewer_is_owner"`
}

// LocalSpeechActionRequest is posted to POST /v0/tenants/:t/local-computers/:c/local-speech/actions.
type LocalSpeechActionRequest struct {
	Action            string  `json:"action"` // download | cancel | load | unload | remove | configure
	ModelID           *string `json:"model_id,omitempty"`
	UseGPU            *bool   `json:"use_gpu,omitempty"`
	KeepLoadedSeconds *int    `json:"keep_loaded_seconds,omitempty"`
	Language          *string `json:"language,omitempty"`
	IncludeGPUEngine  *bool   `json:"include_gpu_engine,omitempty"`
}

// GetLocalComputerSpeech fetches GET /v0/tenants/:tenantId/local-computers/:computerId/local-speech.
func (c *Client) GetLocalComputerSpeech(ctx context.Context, tenantID, computerID string) (LocalSpeechView, error) {
	var out LocalSpeechView
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/local-computers/%s/local-speech", url.PathEscape(tenantID), url.PathEscape(computerID)), nil, &out)
	return out, err
}

// RefreshLocalComputerSpeech triggers POST /v0/tenants/:tenantId/local-computers/:computerId/local-speech.
func (c *Client) RefreshLocalComputerSpeech(ctx context.Context, tenantID, computerID string) error {
	return c.DoJSON(ctx, http.MethodPost, fmt.Sprintf("/v0/tenants/%s/local-computers/%s/local-speech", url.PathEscape(tenantID), url.PathEscape(computerID)), struct{}{}, nil)
}

// ActOnLocalComputerSpeech triggers POST /v0/tenants/:tenantId/local-computers/:computerId/local-speech/actions.
func (c *Client) ActOnLocalComputerSpeech(ctx context.Context, tenantID, computerID string, req LocalSpeechActionRequest) error {
	return c.DoJSON(ctx, http.MethodPost, fmt.Sprintf("/v0/tenants/%s/local-computers/%s/local-speech/actions", url.PathEscape(tenantID), url.PathEscape(computerID)), req, nil)
}
