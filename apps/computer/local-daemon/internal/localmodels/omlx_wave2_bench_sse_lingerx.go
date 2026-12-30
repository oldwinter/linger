package localmodels

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

func wrapOneShotDirectLoopbackStreamClient(base *http.Client, headerTimeout time.Duration) *http.Client {
	if headerTimeout <= 0 {
		headerTimeout = defaultOMLXBenchHeaderWait
	}
	client := wrapOneShotDirectLoopbackHTTPClient(base, headerTimeout)
	// Overall stream lifetime is bounded by reqCtx deadline; do not let
	// http.Client.Timeout cut off a healthy multi-second SSE stream.
	client.Timeout = 0
	return client
}

func (b *OMLXBackend) probeUpstreamActiveRequests(ctx context.Context, baseURL string) (active bool, err error) {
	normalized := validatedLoopbackURL(baseURL)
	if normalized == "" {
		return false, errors.New("refusing non-loopback omlx activity probe")
	}
	normalized = strings.TrimSuffix(normalized, "/v1")
	body, statusCode, reqErr := doOMLXWave2LoopbackRequest(
		ctx,
		http.MethodGet,
		normalized+"/admin/api/activity",
		b.apiKey,
		nil,
		b.client,
		1500*time.Millisecond,
		maxOMLXCacheOpResponseBytes,
	)
	if reqErr != nil {
		if errors.Is(reqErr, ErrOMLXRedirectBlocked) {
			return false, reqErr
		}
		return false, reqErr
	}
	if isOMLXWave2UnsupportedStatus(statusCode) || statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden {
		// Older oMLX builds without /admin/api/activity fall back to daemon
		// foreground lease tracking and let /admin/api/bench/start degrade cleanly.
		return false, nil
	}
	if statusCode != http.StatusOK {
		return false, &omlxHTTPStatusError{op: "activity", statusCode: statusCode}
	}
	if snap, decErr := decodeOMLXActivity(body, time.Now().UTC()); decErr == nil {
		if snap.ActiveRequests > 0 || snap.WaitingRequests > 0 || snap.PrefillingRequests > 0 || snap.GeneratingRequests > 0 {
			return true, nil
		}
	}
	return false, nil
}

func sendOMLXBenchCancelLoopback(
	baseURL string,
	apiKey string,
	benchID string,
	servedModelID string,
	httpClient *http.Client,
	timeout time.Duration,
) {
	normalized := validatedLoopbackURL(baseURL)
	if normalized == "" {
		return
	}
	normalized = strings.TrimSuffix(normalized, "/v1")
	if timeout <= 0 || timeout > defaultOMLXBenchCancelWait {
		timeout = defaultOMLXBenchCancelWait
	}
	payload := map[string]any{}
	if benchID != "" {
		payload["bench_id"] = benchID
	}
	if servedModelID != "" {
		payload["model_id"] = servedModelID
		payload["model"] = servedModelID
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return
	}
	cancelCtx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	_, _, _ = doOMLXWave2LoopbackRequest(
		cancelCtx,
		http.MethodPost,
		normalized+"/admin/api/bench/cancel",
		apiKey,
		encoded,
		httpClient,
		timeout,
		maxOMLXCacheOpResponseBytes,
	)
}

func readOMLXBenchSSEStream(
	r io.Reader,
	benchID string,
	req OMLXBenchStartRequest,
	emit func(OMLXBenchEvent) error,
) error {
	reader := bufio.NewReaderSize(r, 8192)
	var (
		dataLines  []string
		eventBytes int
		eventCount int
	)

	flushEvent := func() error {
		if len(dataLines) == 0 {
			return nil
		}
		joined := strings.TrimSpace(strings.Join(dataLines, "\n"))
		dataLines = dataLines[:0]
		eventBytes = 0
		if joined == "" || joined == "[DONE]" {
			return nil
		}
		eventCount++
		if eventCount > maxOMLXBenchSSEEvents {
			return ErrOMLXBenchStreamOverflow
		}
		ev, err := ParseOMLXBenchEventPayload([]byte(joined), benchID, req, time.Now().UTC())
		if err != nil {
			return err
		}
		return emit(ev)
	}

	for {
		line, err := readBoundedSSELine(reader, maxOMLXBenchSSEEventBytes)
		if err != nil {
			if errors.Is(err, io.EOF) {
				if len(line) > 0 {
					trimmed := strings.TrimRight(line, "\r\n")
					if strings.HasPrefix(trimmed, "data:") {
						payload := strings.TrimSpace(strings.TrimPrefix(trimmed, "data:"))
						eventBytes += len(payload)
						if eventBytes > maxOMLXBenchSSEEventBytes {
							return ErrOMLXBenchStreamOverflow
						}
						dataLines = append(dataLines, payload)
					}
				}
				return flushEvent()
			}
			return err
		}
		trimmed := strings.TrimRight(line, "\r\n")
		if trimmed == "" {
			if flushErr := flushEvent(); flushErr != nil {
				return flushErr
			}
			continue
		}
		if strings.HasPrefix(trimmed, ":") {
			// SSE comment / heartbeat.
			continue
		}
		if strings.HasPrefix(trimmed, "data:") {
			payload := strings.TrimSpace(strings.TrimPrefix(trimmed, "data:"))
			eventBytes += len(payload)
			if eventBytes > maxOMLXBenchSSEEventBytes {
				return ErrOMLXBenchStreamOverflow
			}
			dataLines = append(dataLines, payload)
		}
	}
}

func readBoundedSSELine(r *bufio.Reader, maxBytes int) (string, error) {
	var buf []byte
	for {
		fragment, isPrefix, err := r.ReadLine()
		if len(fragment) > 0 {
			if len(buf)+len(fragment) > maxBytes {
				return "", ErrOMLXBenchStreamOverflow
			}
			buf = append(buf, fragment...)
		}
		if err != nil {
			return string(buf), err
		}
		if !isPrefix {
			return string(buf), nil
		}
	}
}

// ParseOMLXBenchEventPayload decodes and sanitizes one upstream benchmark JSON
// frame into a bounded OMLXBenchEvent without ever forwarding raw prompt text.
func ParseOMLXBenchEventPayload(
	body []byte,
	fallbackBenchID string,
	req OMLXBenchStartRequest,
	now time.Time,
) (OMLXBenchEvent, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return OMLXBenchEvent{}, errors.New("invalid omlx bench event payload")
	}
	var doc struct {
		BenchID      string  `json:"bench_id"`
		ID           string  `json:"id"`
		ModelID      string  `json:"model_id"`
		Model        string  `json:"model"`
		Phase        string  `json:"phase"`
		Stage        string  `json:"stage"`
		Event        string  `json:"event"`
		Progress     float64 `json:"progress"`
		Percent      float64 `json:"percent"`
		Run          int     `json:"run"`
		CurrentRun   int     `json:"current_run"`
		TotalRuns    *int    `json:"total_runs"`
		Runs         *int    `json:"runs"`
		PrefillTokS  float64 `json:"prefill_tok_s"`
		PrefillTPS   float64 `json:"prefill_tps"`
		PromptTPS    float64 `json:"prompt_tps"`
		DecodeTokS   float64 `json:"decode_tok_s"`
		DecodeTPS    float64 `json:"decode_tps"`
		GenTPS       float64 `json:"generation_tps"`
		TTFTMs       float64 `json:"ttft_ms"`
		TTFTSeconds  float64 `json:"ttft_s"`
		PromptTokens int     `json:"prompt_tokens"`
		OutputTokens int     `json:"output_tokens"`
		Status       string  `json:"status"`
		ErrorCode    string  `json:"error_code"`
		Error        string  `json:"error"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return OMLXBenchEvent{}, errors.New("invalid omlx bench event payload")
	}
	firstPositiveRounded2 := func(vals ...float64) float64 {
		for _, v := range vals {
			if clean := round2(v); clean > 0 {
				return clean
			}
		}
		return 0
	}
	benchID := sanitizeOMLXDisplayString(doc.BenchID, 64)
	if benchID == "" {
		benchID = sanitizeOMLXDisplayString(doc.ID, 64)
	}
	if benchID == "" {
		benchID = fallbackBenchID
	}
	modelID := sanitizeOMLXDisplayString(doc.ModelID, 256)
	if modelID == "" {
		modelID = sanitizeOMLXDisplayString(doc.Model, 256)
	}
	if modelID == "" {
		modelID = req.ModelID
	}
	phase := normalizeOMLXBenchPhase(doc.Phase, doc.Stage, doc.Event)
	status := normalizeOMLXBenchStatus(doc.Status, phase)
	progress := clampRatio01(doc.Progress)
	if progress == 0 && sanitizeFiniteNonNegative(doc.Percent) > 0 {
		progress = clampRatio01(sanitizeFiniteNonNegative(doc.Percent) / 100.0)
	}
	if status == "completed" && progress == 0 {
		progress = 1
	}
	run := max(0, doc.Run, doc.CurrentRun)
	var totalRuns int
	if doc.TotalRuns != nil || doc.Runs != nil {
		if doc.TotalRuns != nil && *doc.TotalRuns > totalRuns {
			totalRuns = *doc.TotalRuns
		}
		if doc.Runs != nil && *doc.Runs > totalRuns {
			totalRuns = *doc.Runs
		}
	} else if req.Runs > 0 {
		totalRuns = req.Runs
	}
	promptToks := doc.PromptTokens
	if promptToks <= 0 {
		promptToks = req.PromptTokens
	}
	promptToks = max(0, promptToks)
	outputToks := doc.OutputTokens
	if outputToks <= 0 {
		outputToks = req.OutputTokens
	}
	outputToks = max(0, outputToks)
	ttftMs := firstPositiveRounded2(doc.TTFTMs)
	if ttftMs == 0 {
		if sec := sanitizeFiniteNonNegative(doc.TTFTSeconds); sec > 0 {
			ttftMs = round2(sanitizeFiniteNonNegative(sec * 1000.0))
		}
	}
	errorCode := sanitizeOMLXDisplayString(doc.ErrorCode, 64)
	if errorCode == "" && status == "failed" && strings.TrimSpace(doc.Error) != "" {
		errorCode = "bench_failed"
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	return OMLXBenchEvent{
		BenchID:      benchID,
		ModelID:      modelID,
		Phase:        phase,
		Progress:     progress,
		Run:          run,
		TotalRuns:    totalRuns,
		PrefillTokS:  firstPositiveRounded2(doc.PrefillTokS, doc.PrefillTPS, doc.PromptTPS),
		DecodeTokS:   firstPositiveRounded2(doc.DecodeTokS, doc.DecodeTPS, doc.GenTPS),
		TTFTMs:       ttftMs,
		PromptTokens: promptToks,
		OutputTokens: outputToks,
		Status:       status,
		ErrorCode:    errorCode,
		ObservedAt:   now.UTC().Format(time.RFC3339),
	}, nil
}

func normalizeOMLXBenchPhase(candidates ...string) string {
	for _, raw := range candidates {
		switch strings.ToLower(strings.TrimSpace(raw)) {
		case "starting", "init", "prepare", "preparing":
			return "starting"
		case "warmup", "warming_up":
			return "warmup"
		case "prefill", "prefilling":
			return "prefill"
		case "decode", "decoding", "generate", "generating":
			return "decode"
		case "done", "complete", "completed", "finished", "result":
			return "completed"
		case "cancel", "cancelled", "canceled":
			return "cancelled"
		case "error", "failed", "failure":
			return "failed"
		}
	}
	return "running"
}

func normalizeOMLXBenchStatus(rawStatus, phase string) string {
	switch strings.ToLower(strings.TrimSpace(rawStatus)) {
	case "running", "in_progress", "started", "progress":
		return "running"
	case "done", "complete", "completed", "ok", "success":
		return "completed"
	case "cancel", "cancelled", "canceled":
		return "cancelled"
	case "error", "failed", "failure":
		return "failed"
	}
	switch phase {
	case "completed":
		return "completed"
	case "cancelled":
		return "cancelled"
	case "failed":
		return "failed"
	default:
		return "running"
	}
}
