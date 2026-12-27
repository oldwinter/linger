package benchmark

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
	"net/url"
	"strings"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
)

const (
	// ReportSchemaVersion tags local benchmark reports for forward compatibility.
	ReportSchemaVersion = "linger.local-benchmark/v1"

	defaultSpeedPromptWords        = 160
	defaultSpeedMaxTokens          = 96
	defaultEnduranceWindows        = 3
	defaultLongContextPaddingWords = 1200
	defaultRequestTimeout          = 45 * time.Second
	maxHTTPResponseBytes           = 4 << 20
)

// RunnerOptions configures a Runner instance.
type RunnerOptions struct {
	// Telemetry samples live hardware power, thermals, memory, and bandwidth.
	Telemetry TelemetrySampler
	// HTTPClient overrides the loopback HTTP client in tests.
	HTTPClient *http.Client
	// Now overrides the clock in tests.
	Now func() time.Time
}

// Runner executes the 4-axis local LLM benchmark against a loopback OpenAI-compatible server.
type Runner struct {
	telemetry  TelemetrySampler
	httpClient *http.Client
	now        func() time.Time
}

// NewRunner creates a Runner with safe loopback-only HTTP defaults.
func NewRunner(options RunnerOptions) *Runner {
	now := options.Now
	if now == nil {
		now = time.Now
	}
	client := options.HTTPClient
	if client == nil {
		client = &http.Client{
			Transport: &http.Transport{
				Proxy:             nil,
				DisableKeepAlives: true,
			},
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	return &Runner{
		telemetry:  options.Telemetry,
		httpClient: client,
		now:        now,
	}
}

// ParseLoopbackEndpoint validates that rawURL is a direct HTTP loopback endpoint.
// Non-loopback hosts, userinfo, and non-HTTP schemes are rejected so benchmarks
// never send requests off-host or through ambient proxies.
func ParseLoopbackEndpoint(rawURL string) (string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return "", ErrInvalidLoopbackURL
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("%w: %w", ErrInvalidLoopbackURL, err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", ErrInvalidLoopbackURL
	}
	if parsed.User != nil || parsed.Host == "" {
		return "", ErrInvalidLoopbackURL
	}
	host := strings.ToLower(strings.TrimSpace(parsed.Hostname()))
	if host != "localhost" {
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			return "", ErrInvalidLoopbackURL
		}
	}
	parsed.Scheme = scheme
	parsed.Path = strings.TrimRight(parsed.Path, "/")
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed.String(), nil
}

// Run executes all four benchmark axes (Speed, Efficiency, Endurance, Real Agent Probe)
// and returns a privacy-sanitized Report.
func (r *Runner) Run(ctx context.Context, cfg RunConfig) (Report, error) {
	baseURL, err := ParseLoopbackEndpoint(cfg.EndpointURL)
	if err != nil {
		return Report{}, err
	}
	modelID := strings.TrimSpace(cfg.ModelID)
	if modelID == "" {
		return Report{}, fmt.Errorf("%w: model_id is required", ErrInvalidConfig)
	}
	requestModel := strings.TrimSpace(cfg.RequestModel)
	if requestModel == "" {
		requestModel = modelID
	}
	quant := strings.TrimSpace(cfg.Quant)
	if quant == "" {
		quant = "unknown"
	}
	engine := strings.TrimSpace(cfg.Engine)
	if engine == "" {
		engine = "llama.cpp"
	}
	speedWords := cfg.SpeedPromptWords
	if speedWords <= 0 {
		speedWords = defaultSpeedPromptWords
	}
	speedMaxTokens := cfg.SpeedMaxTokens
	if speedMaxTokens <= 0 {
		speedMaxTokens = defaultSpeedMaxTokens
	}
	enduranceWindows := cfg.EnduranceWindows
	if enduranceWindows <= 0 {
		enduranceWindows = defaultEnduranceWindows
	}
	longPaddingWords := cfg.LongContextPaddingWords
	if longPaddingWords <= 0 {
		longPaddingWords = defaultLongContextPaddingWords
	}
	reqTimeout := cfg.RequestTimeout
	if reqTimeout <= 0 {
		reqTimeout = defaultRequestTimeout
	}
	slots := cfg.Slots
	if slots == 0 {
		slots = 1
	}
	contextWindow := cfg.ContextWindow
	if contextWindow == 0 {
		contextWindow = 8192
	}

	reportProgress := func(phase string, pct int) {
		if cfg.OnProgress != nil {
			cfg.OnProgress(phase, pct)
		}
	}
	reportProgress("starting", 5)

	baselineSnap := r.sampleTelemetry(ctx)
	hwProfile := BuildHardwareProfile(baselineSnap.Hardware)

	var powerSamples []powerSample
	if ps, ok := extractPowerSample(baselineSnap.Hardware.Power); ok {
		powerSamples = append(powerSamples, ps)
	}

	// Axis 1: Pure Speed
	reportProgress("speed", 20)
	speedPrompt := buildSpeedPrompt(speedWords)
	speedCall, err := r.callChatCompletion(ctx, reqTimeout, baseURL, cfg.APIKey, chatCompletionRequest{
		Model:       requestModel,
		Messages:    []chatMessage{{Role: "user", Content: speedPrompt}},
		MaxTokens:   speedMaxTokens,
		Temperature: 0,
		Stream:      false,
	})
	if err != nil {
		return Report{}, fmt.Errorf("speed benchmark failed: %w", err)
	}
	postSpeedSnap := r.sampleTelemetry(ctx)
	if ps, ok := extractPowerSample(postSpeedSnap.Hardware.Power); ok {
		powerSamples = append(powerSamples, ps)
	}

	activeWeights := cfg.ModelWeightsBytes
	if activeWeights == 0 {
		activeWeights = postSpeedSnap.Hardware.Memory.ModelWeightsBytes
		if activeWeights == 0 {
			activeWeights = baselineSnap.Hardware.Memory.ModelWeightsBytes
		}
	}
	speedRes := buildSpeedResult(speedCall, hwProfile, activeWeights)

	// Axis 3: Thermal Endurance (also feeds power samples into Axis 2 Efficiency)
	reportProgress("endurance", 45)
	enduranceRes, endPowerSamples, lastSnap, err := r.runEndurance(
		ctx,
		reqTimeout,
		baseURL,
		cfg.APIKey,
		requestModel,
		enduranceWindows,
		cfg.EndurancePauseBetweenWindows,
		speedWords,
		speedMaxTokens,
	)
	if err != nil {
		return Report{}, fmt.Errorf("endurance benchmark failed: %w", err)
	}
	powerSamples = append(powerSamples, endPowerSamples...)

	// Axis 2: Efficiency (tok/s per Watt)
	reportProgress("efficiency", 72)
	effRes := buildEfficiencyResult(speedRes.DecodeTokS, powerSamples)

	// Axis 4: Real Linger Agent Probe
	reportProgress("agent_probe", 85)
	agentRes, err := r.runAgentProbe(ctx, reqTimeout, baseURL, cfg.APIKey, requestModel, longPaddingWords)
	if err != nil {
		return Report{}, fmt.Errorf("agent probe failed: %w", err)
	}

	// Synthesize bottleneck diagnosis from last observed telemetry + measured speed/endurance.
	diagHW := lastSnap.Hardware
	if diagHW.ChipName == "" && diagHW.GpuName == "" {
		diagHW = postSpeedSnap.Hardware
	}
	if enduranceRes.ThermalThrottled {
		diagHW.Thermal.Throttling = true
	}
	if speedRes.BandwidthEfficiencyPct != nil {
		eff := *speedRes.BandwidthEfficiencyPct
		diagHW.Bandwidth.UtilizationPct = &eff
	}
	diagInf := lastSnap.Inference
	diagInf.DecodeTokS = speedRes.DecodeTokS
	diagInf.PrefillTokS = speedRes.PrefillTokS
	if diagInf.ActiveRequestsCount == 0 {
		diagInf.ActiveRequestsCount = 1
	}
	bottleneck := telemetry.DiagnoseBottleneck(diagHW, diagInf)

	report := Report{
		SchemaVersion: ReportSchemaVersion,
		MeasuredAt:    r.now().UTC().Format(time.RFC3339Nano),
		ModelID:       modelID,
		Quant:         quant,
		Engine:        engine,
		ContextWindow: contextWindow,
		Slots:         slots,
		KVQuant:       strings.TrimSpace(cfg.KVQuant),
		Hardware:      hwProfile,
		Speed:         speedRes,
		Efficiency:    effRes,
		Endurance:     enduranceRes,
		AgentProbe:    agentRes,
		Bottleneck:    bottleneck,
	}
	report.Badges = EvaluateBadges(report)
	reportProgress("completed", 100)
	return report, nil
}

func (r *Runner) runEndurance(
	ctx context.Context,
	reqTimeout time.Duration,
	baseURL, apiKey, requestModel string,
	windows int,
	pause time.Duration,
	promptWords, maxTokens int,
) (EnduranceResult, []powerSample, wire.SystemTelemetrySnapshot, error) {
	results := make([]EnduranceWindow, 0, windows)
	var powerSamples []powerSample
	var peakTemp *float64
	var throttled bool
	var throttleReason string
	var lastSnap wire.SystemTelemetrySnapshot

	for i := range windows {
		if i > 0 && pause > 0 {
			timer := time.NewTimer(pause)
			select {
			case <-ctx.Done():
				timer.Stop()
				return EnduranceResult{}, nil, lastSnap, ctx.Err()
			case <-timer.C:
			}
		}
		prompt := buildEndurancePrompt(i, promptWords)
		call, err := r.callChatCompletion(ctx, reqTimeout, baseURL, apiKey, chatCompletionRequest{
			Model:       requestModel,
			Messages:    []chatMessage{{Role: "user", Content: prompt}},
			MaxTokens:   maxTokens,
			Temperature: 0,
			Stream:      false,
		})
		if err != nil {
			return EnduranceResult{}, nil, lastSnap, err
		}
		snap := r.sampleTelemetry(ctx)
		lastSnap = snap

		var powerW *float64
		if ps, ok := extractPowerSample(snap.Hardware.Power); ok {
			powerSamples = append(powerSamples, ps)
			v := round1(ps.watts)
			powerW = &v
		}
		tempC := extractTempC(snap.Hardware.Thermal)
		if tempC != nil && (peakTemp == nil || *tempC > *peakTemp) {
			v := round1(*tempC)
			peakTemp = &v
		}
		winThrottled, reason := detectThermalThrottle(snap)
		if winThrottled {
			throttled = true
			if throttleReason == "" {
				throttleReason = reason
			}
		}
		results = append(results, EnduranceWindow{
			WindowIndex:      i + 1,
			DecodeTokS:       round1(call.decodeTokS),
			PrefillTokS:      round1(call.prefillTokS),
			TempC:            tempC,
			PowerW:           powerW,
			ThermalThrottled: winThrottled,
		})
	}

	retentionPct, stabilityScore := computeEnduranceScores(results, throttled)
	return EnduranceResult{
		Windows:                results,
		StabilityScore:         stabilityScore,
		ThroughputRetentionPct: retentionPct,
		PeakTempC:              peakTemp,
		ThermalThrottled:       throttled,
		ThrottleReason:         throttleReason,
	}, powerSamples, lastSnap, nil
}

func computeEnduranceScores(windows []EnduranceWindow, throttled bool) (retentionPct, stabilityScore float64) {
	if len(windows) == 0 {
		return 0, 0
	}
	baseline := windows[0].DecodeTokS
	if baseline <= 0 {
		return 0, 0
	}
	minDecode := baseline
	sum := 0.0
	for _, w := range windows {
		if w.DecodeTokS < minDecode {
			minDecode = w.DecodeTokS
		}
		sum += w.DecodeTokS
	}
	mean := sum / float64(len(windows))
	var varianceSum float64
	for _, w := range windows {
		diff := w.DecodeTokS - mean
		varianceSum += diff * diff
	}
	stddev := math.Sqrt(varianceSum / float64(len(windows)))
	cv := 0.0
	if mean > 0 {
		cv = stddev / mean
	}

	retentionPct = round1(clampFloat((minDecode/baseline)*100, 0, 100))
	// Stability rewards sustained retention and low variance, penalizing thermal throttling.
	score := retentionPct - (cv * 25.0)
	if throttled {
		score -= 20.0
	}
	stabilityScore = round1(clampFloat(score, 0, 100))
	return retentionPct, stabilityScore
}

func buildSpeedResult(call completionMetrics, hw HardwareProfile, activeWeights uint64) SpeedResult {
	res := SpeedResult{
		PrefillTokS:        round1(call.prefillTokS),
		DecodeTokS:         round1(call.decodeTokS),
		TTFTMs:             round1(call.ttftMs),
		PromptTokens:       call.promptTokens,
		CompletionTokens:   call.completionTokens,
		ActiveWeightsBytes: activeWeights,
	}
	if hw.TheoreticalBWGbS != nil && *hw.TheoreticalBWGbS > 0 {
		peak := round1(*hw.TheoreticalBWGbS)
		res.TheoreticalBandwidthGBs = &peak
		if activeWeights > 0 {
			weightsGB := float64(activeWeights) / 1e9
			if weightsGB > 0 {
				ceiling := round1(peak / weightsGB)
				res.TheoreticalDecodeCeilingTokS = &ceiling
				if call.decodeTokS > 0 {
					effBW := round1(weightsGB * call.decodeTokS)
					res.EffectiveDecodeBandwidthGBs = &effBW
					effPct := round1(clampFloat((effBW/peak)*100, 0, 100))
					res.BandwidthEfficiencyPct = &effPct
				}
			}
		}
	}
	return res
}

type powerSample struct {
	watts  float64
	source string
}

func extractPowerSample(p wire.SystemTelemetryPower) (powerSample, bool) {
	if p.PackageW != nil && *p.PackageW > 0 && !math.IsNaN(*p.PackageW) && !math.IsInf(*p.PackageW, 0) {
		return powerSample{watts: *p.PackageW, source: "package"}, true
	}
	if p.GpuW != nil && *p.GpuW > 0 && !math.IsNaN(*p.GpuW) && !math.IsInf(*p.GpuW, 0) {
		return powerSample{watts: *p.GpuW, source: "gpu"}, true
	}
	return powerSample{}, false
}

func buildEfficiencyResult(decodeTokS float64, samples []powerSample) EfficiencyResult {
	if len(samples) == 0 {
		return EfficiencyResult{
			PowerSource:      "unavailable",
			PowerSampleCount: 0,
		}
	}
	var sumW, peakW float64
	source := samples[0].source
	for _, s := range samples {
		sumW += s.watts
		if s.watts > peakW {
			peakW = s.watts
		}
		if s.source == "package" {
			source = "package"
		}
	}
	avgW := round1(sumW / float64(len(samples)))
	peakRounded := round1(peakW)
	res := EfficiencyResult{
		AveragePowerW:    &avgW,
		PeakPowerW:       &peakRounded,
		PowerSource:      source,
		PowerSampleCount: len(samples),
	}
	if avgW > 0 && decodeTokS > 0 {
		tpw := round2(decodeTokS / avgW)
		res.ToksPerWatt = &tpw
	}
	return res
}

func extractTempC(th wire.SystemTelemetryThermal) *float64 {
	if th.GpuTempC != nil && *th.GpuTempC > 0 {
		v := round1(*th.GpuTempC)
		return &v
	}
	if th.SocTempC != nil && *th.SocTempC > 0 {
		v := round1(*th.SocTempC)
		return &v
	}
	return nil
}

func detectThermalThrottle(snap wire.SystemTelemetrySnapshot) (bool, string) {
	th := snap.Hardware.Thermal
	if th.Throttling {
		if th.ThrottleReason != "" {
			return true, th.ThrottleReason
		}
		return true, "thermal_flag_active"
	}
	if th.CpuSpeedLimitPct != nil && *th.CpuSpeedLimitPct < 90 {
		return true, "cpu_speed_limit_reduced"
	}
	if th.GpuTempC != nil && th.ThrottleTempC != nil && *th.GpuTempC >= *th.ThrottleTempC-4 {
		return true, "gpu_near_throttle_temp"
	}
	diag := telemetry.DiagnoseBottleneck(snap.Hardware, snap.Inference)
	if diag.Kind == "thermal_throttled" {
		return true, diag.ReasonCode
	}
	return false, ""
}

// BuildHardwareProfile converts raw telemetry hardware metrics into a sanitized
// HardwareProfile stripped of hostnames and machine-identifying fields.
func BuildHardwareProfile(hw wire.SystemTelemetryHardware) HardwareProfile {
	arch := strings.ToLower(strings.TrimSpace(hw.Architecture))
	if arch == "" {
		if strings.EqualFold(hw.Platform, "darwin") {
			arch = "uma"
		} else {
			arch = "discrete"
		}
	}
	chipName := sanitizeLabel(hw.ChipName)
	gpuRaw := strings.TrimSpace(hw.GpuName)
	if gpuRaw == "" {
		gpuRaw = chipName
	}
	gpuModel := sanitizeLabel(gpuRaw)
	if gpuModel == "" {
		gpuModel = "Unknown Silicon"
	}

	hwClass := ClassifyHardware(arch, hw.Platform, chipName, gpuModel)

	memTotalBytes := hw.Memory.SystemRamTotalBytes
	if memTotalBytes == 0 {
		memTotalBytes = hw.Memory.TotalBytes
	}
	memGB := bytesToRoundedGB(memTotalBytes)

	var vramGB uint64
	if hw.Memory.VramTotalBytes != nil && *hw.Memory.VramTotalBytes > 0 {
		vramGB = bytesToRoundedGB(*hw.Memory.VramTotalBytes)
	} else if hwClass == HardwareClassAppleSiliconUMA {
		vramGB = memGB
	}

	var peakBW *float64
	if hw.Bandwidth.TheoreticalGbS != nil && *hw.Bandwidth.TheoreticalGbS > 0 {
		v := round1(*hw.Bandwidth.TheoreticalGbS)
		peakBW = &v
	} else if bw, ok := telemetry.TheoreticalBandwidthGBs(chipName, gpuModel); ok {
		v := round1(bw)
		peakBW = &v
	}

	profile := HardwareProfile{
		HardwareClass:    hwClass,
		Architecture:     arch,
		Platform:         strings.ToLower(strings.TrimSpace(hw.Platform)),
		Arch:             strings.ToLower(strings.TrimSpace(hw.Arch)),
		ChipName:         chipName,
		GPUModel:         gpuModel,
		MemoryTotalGB:    memGB,
		VRAMTotalGB:      vramGB,
		TheoreticalBWGbS: peakBW,
	}
	profile.HardwareFingerprint = ComputeHardwareFingerprint(profile)
	return profile
}

// ClassifyHardware maps platform and GPU/chip descriptors into a canonical HardwareClass.
func ClassifyHardware(architecture, platform, chipName, gpuModel string) HardwareClass {
	combined := strings.ToLower(chipName + " " + gpuModel)
	if strings.Contains(combined, "apple m") || (strings.EqualFold(platform, "darwin") && architecture == "uma") {
		return HardwareClassAppleSiliconUMA
	}
	normGPU := telemetry.NormalizeGPUName(gpuModel)
	if strings.Contains(combined, "nvidia") || strings.Contains(combined, "geforce") ||
		strings.Contains(combined, "rtx") || strings.Contains(combined, "a100") ||
		strings.Contains(combined, "h100") || strings.Contains(combined, "h200") ||
		strings.Contains(normGPU, "rtx") {
		return HardwareClassNVIDIADiscrete
	}
	if strings.Contains(combined, "amd") || strings.Contains(combined, "radeon") ||
		strings.Contains(combined, "rx ") || strings.Contains(combined, "instinct") {
		return HardwareClassAMDDiscrete
	}
	return HardwareClassCPUOnly
}

// EvaluateBadges assigns deterministic silicon achievement badges from a completed Report.
func EvaluateBadges(report Report) []Badge {
	badges := make([]Badge, 0, 4)
	if report.Speed.BandwidthEfficiencyPct != nil && *report.Speed.BandwidthEfficiencyPct >= 75.0 {
		badges = append(badges, BadgeBandwidthMaximizer)
	}
	if report.Efficiency.ToksPerWatt != nil && *report.Efficiency.ToksPerWatt >= 1.5 {
		badges = append(badges, BadgeEfficiencyKing)
	}
	if !report.Endurance.ThermalThrottled && report.Endurance.StabilityScore >= 90.0 && len(report.Endurance.Windows) >= 2 {
		badges = append(badges, BadgeThermalIronman)
	}
	if report.AgentProbe.JSONSchemaCompliancePct >= 95.0 && report.AgentProbe.ToolCallFidelityPct >= 95.0 {
		badges = append(badges, BadgeToolPrecisionAce)
	}
	return badges
}

func (r *Runner) sampleTelemetry(ctx context.Context) wire.SystemTelemetrySnapshot {
	if r.telemetry == nil {
		return wire.SystemTelemetrySnapshot{}
	}
	snap, err := r.telemetry.Sample(ctx)
	if err != nil {
		return wire.SystemTelemetrySnapshot{}
	}
	return snap
}

type chatCompletionRequest struct {
	Model          string           `json:"model"`
	Messages       []chatMessage    `json:"messages"`
	Tools          []chatToolSpec   `json:"tools,omitempty"`
	ToolChoice     any              `json:"tool_choice,omitempty"`
	ResponseFormat *responseFmtSpec `json:"response_format,omitempty"`
	MaxTokens      int              `json:"max_tokens"`
	Temperature    float64          `json:"temperature"`
	Stream         bool             `json:"stream"`
}

type chatMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type chatToolSpec struct {
	Type     string           `json:"type"`
	Function chatToolFunction `json:"function"`
}

type chatToolFunction struct {
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	Parameters  map[string]any `json:"parameters"`
}

type responseFmtSpec struct {
	Type string `json:"type"`
}

type chatToolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

type chatCompletionResponse struct {
	Choices []struct {
		Message struct {
			Role      string         `json:"role"`
			Content   string         `json:"content"`
			ToolCalls []chatToolCall `json:"tool_calls,omitempty"`
		} `json:"message"`
		FinishReason string `json:"finish_reason"`
	} `json:"choices"`
	Usage *struct {
		PromptTokens     uint64 `json:"prompt_tokens"`
		CompletionTokens uint64 `json:"completion_tokens"`
		TotalTokens      uint64 `json:"total_tokens"`
	} `json:"usage,omitempty"`
	Timings *struct {
		PromptN            uint64  `json:"prompt_n"`
		PromptMs           float64 `json:"prompt_ms"`
		PromptPerSecond    float64 `json:"prompt_per_second"`
		PredictedN         uint64  `json:"predicted_n"`
		PredictedMs        float64 `json:"predicted_ms"`
		PredictedPerSecond float64 `json:"predicted_per_second"`
	} `json:"timings,omitempty"`
}

type completionMetrics struct {
	content          string
	toolCalls        []chatToolCall
	promptTokens     uint64
	completionTokens uint64
	prefillTokS      float64
	decodeTokS       float64
	ttftMs           float64
	wallMs           float64
}

func (r *Runner) callChatCompletion(
	ctx context.Context,
	timeout time.Duration,
	baseURL, apiKey string,
	payload chatCompletionRequest,
) (completionMetrics, error) {
	body, err := json.Marshal(payload)
	if err != nil {
		return completionMetrics{}, err
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	endpoint := baseURL + "/chat/completions"
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return completionMetrics{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	// Prevent synthetic speed, endurance, and long-context benchmark prompts from
	// reading or polluting the user's hot oMLX prefix KV cache on unified memory hosts
	// so pure latency probes remain cold-cache deterministic.
	req.Header.Set("X-oMLX-Cache", "off")
	req.Header.Set("X-oMLX-Cache-Store", "off")
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}

	started := time.Now()
	resp, err := r.httpClient.Do(req)
	if err != nil {
		return completionMetrics{}, err
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxHTTPResponseBytes))
	elapsed := time.Since(started)
	if err != nil {
		return completionMetrics{}, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return completionMetrics{}, fmt.Errorf("loopback endpoint returned HTTP %d", resp.StatusCode)
	}

	var decoded chatCompletionResponse
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return completionMetrics{}, fmt.Errorf("decode completion response: %w", err)
	}
	if len(decoded.Choices) == 0 {
		return completionMetrics{}, errors.New("completion response contained no choices")
	}

	wallMs := float64(elapsed.Microseconds()) / 1000.0
	if wallMs < 0.1 {
		wallMs = 0.1
	}

	metrics := completionMetrics{
		content:   decoded.Choices[0].Message.Content,
		toolCalls: decoded.Choices[0].Message.ToolCalls,
		wallMs:    wallMs,
	}

	if decoded.Usage != nil {
		metrics.promptTokens = decoded.Usage.PromptTokens
		metrics.completionTokens = decoded.Usage.CompletionTokens
	}
	if decoded.Timings != nil {
		if decoded.Timings.PromptN > 0 {
			metrics.promptTokens = decoded.Timings.PromptN
		}
		if decoded.Timings.PredictedN > 0 {
			metrics.completionTokens = decoded.Timings.PredictedN
		}
		if decoded.Timings.PromptPerSecond > 0 {
			metrics.prefillTokS = decoded.Timings.PromptPerSecond
		} else if decoded.Timings.PromptMs > 0 && metrics.promptTokens > 0 {
			metrics.prefillTokS = float64(metrics.promptTokens) / (decoded.Timings.PromptMs / 1000.0)
		}
		if decoded.Timings.PredictedPerSecond > 0 {
			metrics.decodeTokS = decoded.Timings.PredictedPerSecond
		} else if decoded.Timings.PredictedMs > 0 && metrics.completionTokens > 0 {
			metrics.decodeTokS = float64(metrics.completionTokens) / (decoded.Timings.PredictedMs / 1000.0)
		}
		if decoded.Timings.PromptMs > 0 {
			metrics.ttftMs = decoded.Timings.PromptMs
		}
	}

	// Fallback estimation from token usage + wall clock when server omits llama.cpp timings.
	if metrics.promptTokens == 0 {
		for _, m := range payload.Messages {
			metrics.promptTokens += uint64(max(1, len(strings.Fields(m.Content))))
		}
	}
	if metrics.completionTokens == 0 {
		metrics.completionTokens = uint64(max(1, len(strings.Fields(metrics.content))))
	}
	wallSec := wallMs / 1000.0
	if metrics.decodeTokS <= 0 && wallSec > 0 {
		metrics.decodeTokS = float64(metrics.completionTokens) / wallSec
	}
	if metrics.prefillTokS <= 0 && wallSec > 0 {
		// Assume prefill accounts for ~25% of wall time when not explicitly timed.
		metrics.prefillTokS = float64(metrics.promptTokens) / max(0.001, wallSec*0.25)
	}
	if metrics.ttftMs <= 0 {
		metrics.ttftMs = min(wallMs, max(1.0, wallMs*0.25))
	}

	return metrics, nil
}

func buildSpeedPrompt(wordCount int) string {
	var b strings.Builder
	b.Grow(wordCount*6 + 128)
	b.WriteString("Benchmark sequence. Summarize the key pattern concisely in plain prose.\nSequence:")
	for i := range wordCount {
		fmt.Fprintf(&b, " token_%03d", i)
	}
	return b.String()
}

func buildEndurancePrompt(windowIdx, wordCount int) string {
	var b strings.Builder
	b.Grow(wordCount*6 + 128)
	fmt.Fprintf(&b, "Sustained benchmark window %d. Provide a steady deterministic summary.\nData:", windowIdx+1)
	for i := range wordCount {
		fmt.Fprintf(&b, " w%d_%03d", windowIdx+1, (i*7+windowIdx)%max(1, wordCount))
	}
	return b.String()
}

func bytesToRoundedGB(b uint64) uint64 {
	if b == 0 {
		return 0
	}
	const gib = float64(1 << 30)
	return uint64(math.Round(float64(b) / gib))
}

func clampFloat(v, low, high float64) float64 {
	if math.IsNaN(v) {
		return low
	}
	if v < low {
		return low
	}
	if v > high {
		return high
	}
	return v
}

func round1(v float64) float64 {
	return math.Round(v*10) / 10
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

func sanitizeLabel(raw string) string {
	fields := strings.Fields(strings.TrimSpace(raw))
	return strings.Join(fields, " ")
}
