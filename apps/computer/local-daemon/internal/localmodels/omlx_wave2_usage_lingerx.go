package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// OMLXUsageQuery holds validated, allowlisted query parameters for read-only
// GET /admin/api/usage history inspection.
type OMLXUsageQuery struct {
	Window  string
	Limit   int
	ModelID string
}

// OMLXUsageModelSummary holds privacy-safe aggregate token and throughput
// metrics for one model returned by GET /admin/api/usage.
type OMLXUsageModelSummary struct {
	ModelID          string  `json:"model_id"`
	Requests         int64   `json:"requests"`
	PromptTokens     int64   `json:"prompt_tokens"`
	CompletionTokens int64   `json:"completion_tokens"`
	CachedTokens     int64   `json:"cached_tokens,omitempty"`
	AvgPrefillTokS   float64 `json:"avg_prefill_tok_s,omitempty"`
	AvgDecodeTokS    float64 `json:"avg_decode_tok_s,omitempty"`
	AvgTTFTMs        float64 `json:"avg_ttft_ms,omitempty"`
}

// OMLXUsageBucket holds one privacy-safe time-bucket aggregate row returned by
// GET /admin/api/usage. Raw prompt or completion text is NEVER decoded or forwarded.
type OMLXUsageBucket struct {
	Timestamp        string  `json:"timestamp,omitempty"`
	ModelID          string  `json:"model_id,omitempty"`
	Requests         int64   `json:"requests"`
	PromptTokens     int64   `json:"prompt_tokens"`
	CompletionTokens int64   `json:"completion_tokens"`
	CachedTokens     int64   `json:"cached_tokens,omitempty"`
	AvgPrefillTokS   float64 `json:"avg_prefill_tok_s,omitempty"`
	AvgDecodeTokS    float64 `json:"avg_decode_tok_s,omitempty"`
	AvgTTFTMs        float64 `json:"avg_ttft_ms,omitempty"`
}

// OMLXUsageResult is the bounded, privacy-safe read-only response for
// GET /v1/local-models/omlx/usage.
type OMLXUsageResult struct {
	Supported             bool                    `json:"supported"`
	Reason                string                  `json:"reason,omitempty"`
	Window                string                  `json:"window,omitempty"`
	TotalRequests         int64                   `json:"total_requests"`
	TotalPromptTokens     int64                   `json:"total_prompt_tokens"`
	TotalCompletionTokens int64                   `json:"total_completion_tokens"`
	TotalCachedTokens     int64                   `json:"total_cached_tokens,omitempty"`
	AvgPrefillTokS        float64                 `json:"avg_prefill_tok_s,omitempty"`
	AvgDecodeTokS         float64                 `json:"avg_decode_tok_s,omitempty"`
	AvgTTFTMs             float64                 `json:"avg_ttft_ms,omitempty"`
	Models                []OMLXUsageModelSummary `json:"models"`
	Buckets               []OMLXUsageBucket       `json:"buckets"`
	Truncated             bool                    `json:"truncated,omitempty"`
	ObservedAt            string                  `json:"observed_at,omitempty"`
}

// ValidateOMLXUsageQuery strictly validates query parameters for
// GET /admin/api/usage against closed allowlists to prevent query injection
// and unbounded history scans.
func ValidateOMLXUsageQuery(q OMLXUsageQuery) (OMLXUsageQuery, error) {
	window := strings.TrimSpace(q.Window)
	if window == "" {
		window = DefaultOMLXUsageWindow
	}
	switch window {
	case "1h", "6h", "24h", "7d", "30d", "all":
	default:
		return OMLXUsageQuery{}, ErrInvalidOMLXUsageQuery
	}
	limit := q.Limit
	if limit == 0 {
		limit = DefaultOMLXUsageLimit
	}
	if limit < MinOMLXUsageLimit || limit > MaxOMLXUsageLimit {
		return OMLXUsageQuery{}, ErrInvalidOMLXUsageQuery
	}
	modelID := strings.TrimSpace(q.ModelID)
	if modelID != "" && !ValidOMLXServedModelPathSegment(modelID) {
		return OMLXUsageQuery{}, ErrInvalidOMLXModelPathSegment
	}
	return OMLXUsageQuery{
		Window:  window,
		Limit:   limit,
		ModelID: modelID,
	}, nil
}

func hasDisallowedURLChars(s, extra string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c <= 0x20 || c >= 0x7f || strings.IndexByte(extra, c) >= 0 {
			return true
		}
	}
	return false
}

// doOMLXWave2LoopbackRequestParts executes a bounded loopback HTTP request
// against a validated baseURL, preserving caller-escaped path segments (such as
// url.PathEscape for aliases containing "/") and allowlisted query strings.
func doOMLXWave2LoopbackRequestParts(
	ctx context.Context,
	method string,
	baseURL string,
	escapedPath string,
	rawQuery string,
	apiKey string,
	bodyBytes []byte,
	httpClient *http.Client,
	timeout time.Duration,
	maxRespBytes int64,
) ([]byte, int, error) {
	normalizedBase := validatedLoopbackURL(baseURL)
	if normalizedBase == "" {
		return nil, 0, errors.New("refusing non-loopback omlx request")
	}
	normalizedBase = strings.TrimSuffix(normalizedBase, "/v1")
	if !strings.HasPrefix(escapedPath, "/") || strings.Contains(escapedPath, "..") || hasDisallowedURLChars(escapedPath, "?#\\") {
		return nil, 0, errors.New("invalid omlx loopback request path")
	}
	if hasDisallowedURLChars(rawQuery, "#\\") {
		return nil, 0, errors.New("invalid omlx loopback request query")
	}

	targetURL := normalizedBase + escapedPath
	if rawQuery != "" {
		targetURL += "?" + rawQuery
	}

	effectiveTimeout := clampOMLXWave2Timeout(timeout)
	client := wrapOneShotDirectLoopbackHTTPClient(httpClient, effectiveTimeout)
	defer closeOwnedHTTPTransport(client)

	parent := ctx
	if parent == nil {
		parent = context.Background()
	}
	reqCtx, cancel := context.WithTimeout(parent, effectiveTimeout)
	defer cancel()

	var bodyReader *bytes.Reader
	var req *http.Request
	var err error
	if bodyBytes != nil {
		bodyReader = bytes.NewReader(bodyBytes)
		req, err = http.NewRequestWithContext(reqCtx, method, targetURL, bodyReader)
	} else {
		req, err = http.NewRequestWithContext(reqCtx, method, targetURL, nil)
	}
	if err != nil {
		return nil, 0, errors.New("failed to construct omlx loopback request")
	}
	if bodyBytes != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if key := strings.TrimSpace(apiKey); key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)

	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, errors.New("omlx loopback endpoint unreachable")
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, resp.StatusCode, ErrOMLXRedirectBlocked
	}
	respBody, readErr := io.ReadAll(io.LimitReader(resp.Body, maxRespBytes+1))
	if readErr != nil {
		return nil, resp.StatusCode, errors.New("failed reading omlx response")
	}
	if int64(len(respBody)) > maxRespBytes {
		return nil, resp.StatusCode, errors.New("omlx response exceeded size cap")
	}
	return respBody, resp.StatusCode, nil
}

// FetchOMLXUsage queries read-only GET /admin/api/usage on a validated
// loopback oMLX instance with owned-transport cleanup, disabled 3xx redirects,
// bounded JSON parsing, strict privacy stripping, and graceful degradation.
func FetchOMLXUsage(
	ctx context.Context,
	baseURL string,
	apiKey string,
	query OMLXUsageQuery,
	httpClient *http.Client,
	timeout time.Duration,
) (OMLXUsageResult, error) {
	validQuery, err := ValidateOMLXUsageQuery(query)
	if err != nil {
		return OMLXUsageResult{
			Models:  []OMLXUsageModelSummary{},
			Buckets: []OMLXUsageBucket{},
		}, err
	}
	if validatedLoopbackURL(baseURL) == "" {
		return OMLXUsageResult{
			Models:  []OMLXUsageModelSummary{},
			Buckets: []OMLXUsageBucket{},
		}, errors.New("omlx usage requires a loopback HTTP URL with an explicit port")
	}

	params := url.Values{}
	params.Set("window", validQuery.Window)
	params.Set("limit", strconv.Itoa(validQuery.Limit))
	if validQuery.ModelID != "" {
		params.Set("model_id", validQuery.ModelID)
	}

	body, statusCode, reqErr := doOMLXWave2LoopbackRequestParts(
		ctx,
		http.MethodGet,
		baseURL,
		"/admin/api/usage",
		params.Encode(),
		apiKey,
		nil,
		httpClient,
		timeout,
		maxOMLXUsageResponseBytes,
	)
	if reqErr != nil {
		return OMLXUsageResult{
			Models:  []OMLXUsageModelSummary{},
			Buckets: []OMLXUsageBucket{},
		}, reqErr
	}
	if isOMLXWave2UnsupportedStatus(statusCode) {
		return OMLXUsageResult{
			Supported: false,
			Reason:    OMLXDegradeReasonEndpointUnsupported,
			Window:    validQuery.Window,
			Models:    []OMLXUsageModelSummary{},
			Buckets:   []OMLXUsageBucket{},
		}, nil
	}
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden {
		return OMLXUsageResult{
			Supported: false,
			Reason:    OMLXDegradeReasonAdminAuthRequired,
			Window:    validQuery.Window,
			Models:    []OMLXUsageModelSummary{},
			Buckets:   []OMLXUsageBucket{},
		}, nil
	}
	if statusCode != http.StatusOK {
		return OMLXUsageResult{
			Models:  []OMLXUsageModelSummary{},
			Buckets: []OMLXUsageBucket{},
		}, &omlxHTTPStatusError{op: "usage", statusCode: statusCode}
	}
	return ParseOMLXUsage(body, validQuery, time.Now().UTC())
}

// ParseOMLXUsage decodes and bounds a read-only GET /admin/api/usage response.
// Privacy hard invariant: ONLY aggregate numeric counters, latency/throughput
// metrics, timestamps, and sanitized model IDs are decoded; any raw prompt,
// completion, message, or response text present in upstream JSON is ignored.
func ParseOMLXUsage(body []byte, query OMLXUsageQuery, now time.Time) (OMLXUsageResult, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return OMLXUsageResult{
			Models:  []OMLXUsageModelSummary{},
			Buckets: []OMLXUsageBucket{},
		}, errors.New("invalid omlx usage payload")
	}

	type rawUsageRow struct {
		Timestamp        string  `json:"timestamp"`
		BucketStart      string  `json:"bucket_start"`
		Bucket           string  `json:"bucket"`
		Date             string  `json:"date"`
		ModelID          string  `json:"model_id"`
		Model            string  `json:"model"`
		Requests         int64   `json:"requests"`
		RequestCount     int64   `json:"request_count"`
		Count            int64   `json:"count"`
		PromptTokens     int64   `json:"prompt_tokens"`
		InputTokens      int64   `json:"input_tokens"`
		CompletionTokens int64   `json:"completion_tokens"`
		OutputTokens     int64   `json:"output_tokens"`
		CachedTokens     int64   `json:"cached_tokens"`
		CacheReadTokens  int64   `json:"cache_read_tokens"`
		AvgPrefillTokS   float64 `json:"avg_prefill_tok_s"`
		AvgPrefillTPS    float64 `json:"avg_prefill_tps"`
		PrefillTPS       float64 `json:"prefill_tps"`
		AvgDecodeTokS    float64 `json:"avg_decode_tok_s"`
		AvgDecodeTPS     float64 `json:"avg_decode_tps"`
		AvgGenTPS        float64 `json:"avg_generation_tps"`
		DecodeTPS        float64 `json:"decode_tps"`
		AvgTTFTMs        float64 `json:"avg_ttft_ms"`
		TTFTMs           float64 `json:"ttft_ms"`
	}

	var doc struct {
		Window                string        `json:"window"`
		TotalRequests         int64         `json:"total_requests"`
		Requests              int64         `json:"requests"`
		TotalPromptTokens     int64         `json:"total_prompt_tokens"`
		PromptTokens          int64         `json:"prompt_tokens"`
		TotalInputTokens      int64         `json:"total_input_tokens"`
		TotalCompletionTokens int64         `json:"total_completion_tokens"`
		CompletionTokens      int64         `json:"completion_tokens"`
		TotalOutputTokens     int64         `json:"total_output_tokens"`
		TotalCachedTokens     int64         `json:"total_cached_tokens"`
		CachedTokens          int64         `json:"cached_tokens"`
		AvgPrefillTokS        float64       `json:"avg_prefill_tok_s"`
		AvgPrefillTPS         float64       `json:"avg_prefill_tps"`
		AvgDecodeTokS         float64       `json:"avg_decode_tok_s"`
		AvgDecodeTPS          float64       `json:"avg_decode_tps"`
		AvgGenTPS             float64       `json:"avg_generation_tps"`
		AvgTTFTMs             float64       `json:"avg_ttft_ms"`
		Summary               *rawUsageRow  `json:"summary"`
		Models                []rawUsageRow `json:"models"`
		ByModel               []rawUsageRow `json:"by_model"`
		Buckets               []rawUsageRow `json:"buckets"`
		History               []rawUsageRow `json:"history"`
		Series                []rawUsageRow `json:"series"`
		Entries               []rawUsageRow `json:"entries"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return OMLXUsageResult{
			Models:  []OMLXUsageModelSummary{},
			Buckets: []OMLXUsageBucket{},
		}, errors.New("invalid omlx usage payload")
	}

	firstPosInt := func(vals ...int64) int64 {
		for _, v := range vals {
			if v > 0 {
				return v
			}
		}
		return 0
	}
	firstPosFloat := func(vals ...float64) float64 {
		for _, v := range vals {
			if clean := sanitizeFiniteNonNegative(v); clean > 0 {
				return clean
			}
		}
		return 0
	}
	firstStr := func(vals ...string) string {
		for _, v := range vals {
			if s := sanitizeOMLXDisplayString(v, 160); s != "" {
				return s
			}
		}
		return ""
	}

	rawModels := doc.Models
	if len(rawModels) == 0 {
		rawModels = doc.ByModel
	}
	truncated := false
	if len(rawModels) > maxOMLXUsageModels {
		rawModels = rawModels[:maxOMLXUsageModels]
		truncated = true
	}
	models := make([]OMLXUsageModelSummary, 0, len(rawModels))
	var aggModelReq, aggModelPrompt, aggModelComp, aggModelCached int64
	for _, r := range rawModels {
		mid := firstStr(r.ModelID, r.Model)
		if mid == "" {
			continue
		}
		reqs := firstPosInt(r.Requests, r.RequestCount, r.Count)
		pt := firstPosInt(r.PromptTokens, r.InputTokens)
		ct := firstPosInt(r.CompletionTokens, r.OutputTokens)
		cached := firstPosInt(r.CachedTokens, r.CacheReadTokens)
		aggModelReq = saturatingAddInt64(aggModelReq, reqs)
		aggModelPrompt = saturatingAddInt64(aggModelPrompt, pt)
		aggModelComp = saturatingAddInt64(aggModelComp, ct)
		aggModelCached = saturatingAddInt64(aggModelCached, cached)
		models = append(models, OMLXUsageModelSummary{
			ModelID:          mid,
			Requests:         reqs,
			PromptTokens:     pt,
			CompletionTokens: ct,
			CachedTokens:     cached,
			AvgPrefillTokS:   round2(firstPosFloat(r.AvgPrefillTokS, r.AvgPrefillTPS, r.PrefillTPS)),
			AvgDecodeTokS:    round2(firstPosFloat(r.AvgDecodeTokS, r.AvgDecodeTPS, r.AvgGenTPS, r.DecodeTPS)),
			AvgTTFTMs:        round2(firstPosFloat(r.AvgTTFTMs, r.TTFTMs)),
		})
	}

	rawBuckets := doc.Buckets
	if len(rawBuckets) == 0 {
		rawBuckets = doc.History
	}
	if len(rawBuckets) == 0 {
		rawBuckets = doc.Series
	}
	if len(rawBuckets) == 0 {
		rawBuckets = doc.Entries
	}
	limit := query.Limit
	if limit <= 0 || limit > MaxOMLXUsageLimit {
		limit = DefaultOMLXUsageLimit
	}
	if len(rawBuckets) > limit {
		rawBuckets = rawBuckets[:limit]
		truncated = true
	}
	buckets := make([]OMLXUsageBucket, 0, len(rawBuckets))
	var aggBktReq, aggBktPrompt, aggBktComp, aggBktCached int64
	for _, r := range rawBuckets {
		reqs := firstPosInt(r.Requests, r.RequestCount, r.Count)
		pt := firstPosInt(r.PromptTokens, r.InputTokens)
		ct := firstPosInt(r.CompletionTokens, r.OutputTokens)
		cached := firstPosInt(r.CachedTokens, r.CacheReadTokens)
		aggBktReq = saturatingAddInt64(aggBktReq, reqs)
		aggBktPrompt = saturatingAddInt64(aggBktPrompt, pt)
		aggBktComp = saturatingAddInt64(aggBktComp, ct)
		aggBktCached = saturatingAddInt64(aggBktCached, cached)
		buckets = append(buckets, OMLXUsageBucket{
			Timestamp:        firstStr(r.Timestamp, r.BucketStart, r.Bucket, r.Date),
			ModelID:          firstStr(r.ModelID, r.Model),
			Requests:         reqs,
			PromptTokens:     pt,
			CompletionTokens: ct,
			CachedTokens:     cached,
			AvgPrefillTokS:   round2(firstPosFloat(r.AvgPrefillTokS, r.AvgPrefillTPS, r.PrefillTPS)),
			AvgDecodeTokS:    round2(firstPosFloat(r.AvgDecodeTokS, r.AvgDecodeTPS, r.AvgGenTPS, r.DecodeTPS)),
			AvgTTFTMs:        round2(firstPosFloat(r.AvgTTFTMs, r.TTFTMs)),
		})
	}

	var sumReq, sumPrompt, sumComp, sumCached int64
	var sumPrefill, sumDecode, sumTTFT float64
	if doc.Summary != nil {
		sumReq = firstPosInt(doc.Summary.Requests, doc.Summary.RequestCount, doc.Summary.Count)
		sumPrompt = firstPosInt(doc.Summary.PromptTokens, doc.Summary.InputTokens)
		sumComp = firstPosInt(doc.Summary.CompletionTokens, doc.Summary.OutputTokens)
		sumCached = firstPosInt(doc.Summary.CachedTokens, doc.Summary.CacheReadTokens)
		sumPrefill = firstPosFloat(doc.Summary.AvgPrefillTokS, doc.Summary.AvgPrefillTPS, doc.Summary.PrefillTPS)
		sumDecode = firstPosFloat(doc.Summary.AvgDecodeTokS, doc.Summary.AvgDecodeTPS, doc.Summary.AvgGenTPS, doc.Summary.DecodeTPS)
		sumTTFT = firstPosFloat(doc.Summary.AvgTTFTMs, doc.Summary.TTFTMs)
	}

	totalReq := firstPosInt(doc.TotalRequests, doc.Requests, sumReq, aggModelReq, aggBktReq)
	totalPrompt := firstPosInt(doc.TotalPromptTokens, doc.PromptTokens, doc.TotalInputTokens, sumPrompt, aggModelPrompt, aggBktPrompt)
	totalComp := firstPosInt(doc.TotalCompletionTokens, doc.CompletionTokens, doc.TotalOutputTokens, sumComp, aggModelComp, aggBktComp)
	totalCached := firstPosInt(doc.TotalCachedTokens, doc.CachedTokens, sumCached, aggModelCached, aggBktCached)
	avgPrefill := round2(firstPosFloat(doc.AvgPrefillTokS, doc.AvgPrefillTPS, sumPrefill))
	avgDecode := round2(firstPosFloat(doc.AvgDecodeTokS, doc.AvgDecodeTPS, doc.AvgGenTPS, sumDecode))
	avgTTFT := round2(firstPosFloat(doc.AvgTTFTMs, sumTTFT))

	window := query.Window
	if window == "" {
		window = firstStr(doc.Window)
	}
	if window == "" {
		window = DefaultOMLXUsageWindow
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}

	return OMLXUsageResult{
		Supported:             true,
		Window:                window,
		TotalRequests:         totalReq,
		TotalPromptTokens:     totalPrompt,
		TotalCompletionTokens: totalComp,
		TotalCachedTokens:     totalCached,
		AvgPrefillTokS:        avgPrefill,
		AvgDecodeTokS:         avgDecode,
		AvgTTFTMs:             avgTTFT,
		Models:                models,
		Buckets:               buckets,
		Truncated:             truncated,
		ObservedAt:            now.UTC().Format(time.RFC3339),
	}, nil
}

// FetchUsage queries read-only GET /admin/api/usage on the telemetry client's
// loopback oMLX server.
func (c *OMLXTelemetryClient) FetchUsage(ctx context.Context, query OMLXUsageQuery) (OMLXUsageResult, error) {
	if c == nil {
		return OMLXUsageResult{Models: []OMLXUsageModelSummary{}, Buckets: []OMLXUsageBucket{}}, errors.New("omlx telemetry client is nil")
	}
	return FetchOMLXUsage(ctx, omlxPublishedOpenAIBaseURL(c.baseURL), c.apiKey, query, c.client, c.timeout)
}

// FetchUsage queries read-only GET /admin/api/usage on this oMLX backend with
// graceful stopped/unsupported degradation.
func (b *OMLXBackend) FetchUsage(ctx context.Context, query OMLXUsageQuery) (OMLXUsageResult, error) {
	validQuery, err := ValidateOMLXUsageQuery(query)
	if err != nil {
		return OMLXUsageResult{Models: []OMLXUsageModelSummary{}, Buckets: []OMLXUsageBucket{}}, err
	}
	if b == nil || b.IsExplicitlyStoppedOrClosed() || strings.TrimSpace(b.currentBaseURL()) == "" {
		return OMLXUsageResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			Window:    validQuery.Window,
			Models:    []OMLXUsageModelSummary{},
			Buckets:   []OMLXUsageBucket{},
		}, nil
	}
	servedQuery := validQuery
	if validQuery.ModelID != "" {
		if resolved := b.resolveServedModelID(validQuery.ModelID); ValidOMLXServedModelPathSegment(resolved) {
			servedQuery.ModelID = resolved
		}
	}
	return FetchOMLXUsage(ctx, omlxPublishedOpenAIBaseURL(b.currentBaseURL()), b.apiKey, servedQuery, b.client, defaultOMLXWave2Timeout)
}
