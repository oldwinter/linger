package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strings"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// OMLXHFRecommendationItem is one sanitized hardware-matched model entry
// returned by GET /admin/api/hf/recommendations.
type OMLXHFRecommendationItem struct {
	ID                  string   `json:"id"`
	RepoID              string   `json:"repo_id,omitempty"`
	CatalogModelID      string   `json:"catalog_model_id,omitempty"`
	Name                string   `json:"name,omitempty"`
	Category            string   `json:"category,omitempty"`
	Quantization        string   `json:"quantization,omitempty"`
	EstimatedTokS       float64  `json:"estimated_tok_s,omitempty"`
	EstimatedMemoryGB   float64  `json:"estimated_memory_gb,omitempty"`
	EstimatedDiskGB     float64  `json:"estimated_disk_gb,omitempty"`
	FitTier             string   `json:"fit_tier,omitempty"`
	MoEOffloadSupported bool     `json:"moe_offload_supported,omitempty"`
	SelectedFiles       []string `json:"selected_files,omitempty"`
	Reason              string   `json:"reason,omitempty"`
}

// OMLXHFRecommendationsResult is the bounded, sanitized response for Apple
// Silicon smart model recommendations (GET /admin/api/hf/recommendations).
type OMLXHFRecommendationsResult struct {
	Supported           bool                       `json:"supported"`
	Reason              string                     `json:"reason,omitempty"`
	ChipGeneration      string                     `json:"chip_generation,omitempty"`
	TotalMemoryGB       float64                    `json:"total_memory_gb,omitempty"`
	MemoryBandwidthGBps float64                    `json:"memory_bandwidth_gbps,omitempty"`
	MetalBudgetGB       float64                    `json:"metal_budget_gb,omitempty"`
	HardwareTier        string                     `json:"hardware_tier,omitempty"`
	Recommendations     []OMLXHFRecommendationItem `json:"recommendations"`
	Truncated           bool                       `json:"truncated,omitempty"`
	ObservedAt          string                     `json:"observed_at,omitempty"`
}

// OMLXMoEOffloadFitResult is the bounded, sanitized response for MoE expert
// offload sizing and SSD streaming feasibility (GET /admin/api/models/{id}/moe-offload-fit).
type OMLXMoEOffloadFitResult struct {
	Supported              bool    `json:"supported"`
	Reason                 string  `json:"reason,omitempty"`
	ModelID                string  `json:"model_id,omitempty"`
	IsMoE                  bool    `json:"is_moe"`
	FitsInMemory           bool    `json:"fits_in_memory"`
	SSDOffloadFeasible     bool    `json:"ssd_offload_feasible"`
	OffloadRecommended     bool    `json:"offload_recommended"`
	ExpertResidentRatio    float64 `json:"expert_resident_ratio"`
	ActiveMemoryGB         float64 `json:"active_memory_gb,omitempty"`
	TotalModelSizeGB       float64 `json:"total_model_size_gb,omitempty"`
	ResidentMemoryGB       float64 `json:"resident_memory_gb,omitempty"`
	OffloadedMemoryGB      float64 `json:"offloaded_memory_gb,omitempty"`
	AvailableMemoryGB      float64 `json:"available_memory_gb,omitempty"`
	EstimatedDecodeTokS    float64 `json:"estimated_decode_tok_s,omitempty"`
	RecommendedCacheSizeGB float64 `json:"recommended_cache_size_gb,omitempty"`
	Summary                string  `json:"summary,omitempty"`
	ObservedAt             string  `json:"observed_at,omitempty"`
}

// OMLXCacheClearResult reports the outcome of a controlled non-disruptive
// hot-RAM or paged-SSD prefix cache clear.
type OMLXCacheClearResult struct {
	Supported      bool   `json:"supported"`
	Cleared        bool   `json:"cleared"`
	Scope          string `json:"scope"`
	Reason         string `json:"reason,omitempty"`
	FreedBytes     uint64 `json:"freed_bytes"`
	ClearedEntries int64  `json:"cleared_entries"`
	Message        string `json:"message,omitempty"`
	ObservedAt     string `json:"observed_at,omitempty"`
}

func doOMLXWave2LoopbackRequest(
	ctx context.Context,
	method string,
	rawURL string,
	apiKey string,
	bodyBytes []byte,
	httpClient *http.Client,
	timeout time.Duration,
	maxRespBytes int64,
) ([]byte, int, error) {
	validatedURL := validatedLoopbackURL(rawURL)
	if validatedURL == "" {
		return nil, 0, errors.New("refusing non-loopback omlx request")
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

	var bodyReader io.Reader
	if bodyBytes != nil {
		bodyReader = bytes.NewReader(bodyBytes)
	}
	req, err := http.NewRequestWithContext(reqCtx, method, validatedURL, bodyReader)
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
		// Static message prevents echoing any request headers, credentials, or prompt payload.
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

// FetchOMLXHFRecommendations proxies read-only GET /admin/api/hf/recommendations
// on a validated loopback oMLX server with owned-transport cleanup, disabled
// redirects, bounded JSON decoding, and graceful unsupported degradation.
func FetchOMLXHFRecommendations(
	ctx context.Context,
	baseURL string,
	apiKey string,
	httpClient *http.Client,
	timeout time.Duration,
) (OMLXHFRecommendationsResult, error) {
	normalized := validatedLoopbackURL(baseURL)
	if normalized == "" {
		return OMLXHFRecommendationsResult{Recommendations: []OMLXHFRecommendationItem{}},
			errors.New("omlx hf/recommendations requires a loopback HTTP URL with an explicit port")
	}
	normalized = strings.TrimSuffix(normalized, "/v1")
	body, statusCode, err := doOMLXWave2LoopbackRequest(
		ctx,
		http.MethodGet,
		normalized+"/admin/api/hf/recommendations",
		apiKey,
		nil,
		httpClient,
		timeout,
		maxOMLXWave2ResponseBytes,
	)
	if err != nil {
		return OMLXHFRecommendationsResult{Recommendations: []OMLXHFRecommendationItem{}}, err
	}
	if isOMLXWave2UnsupportedStatus(statusCode) {
		return OMLXHFRecommendationsResult{
			Supported:       false,
			Reason:          OMLXDegradeReasonEndpointUnsupported,
			Recommendations: []OMLXHFRecommendationItem{},
		}, nil
	}
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden {
		return OMLXHFRecommendationsResult{
			Supported:       false,
			Reason:          OMLXDegradeReasonAdminAuthRequired,
			Recommendations: []OMLXHFRecommendationItem{},
		}, nil
	}
	if statusCode != http.StatusOK {
		return OMLXHFRecommendationsResult{Recommendations: []OMLXHFRecommendationItem{}},
			&omlxHTTPStatusError{op: "hf/recommendations", statusCode: statusCode}
	}
	return ParseOMLXHFRecommendations(body, time.Now().UTC())
}

// ParseOMLXHFRecommendations parses and bounds an upstream oMLX
// GET /admin/api/hf/recommendations JSON response.
func ParseOMLXHFRecommendations(body []byte, now time.Time) (OMLXHFRecommendationsResult, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return OMLXHFRecommendationsResult{Recommendations: []OMLXHFRecommendationItem{}},
			errors.New("invalid omlx hf/recommendations payload")
	}
	type rawRecItem struct {
		ID                  string   `json:"id"`
		ModelID             string   `json:"model_id"`
		RepoID              string   `json:"repo_id"`
		Name                string   `json:"name"`
		DisplayName         string   `json:"display_name"`
		Category            string   `json:"category"`
		UseCase             string   `json:"use_case"`
		Role                string   `json:"role"`
		Quantization        string   `json:"quantization"`
		QuantTier           string   `json:"quant_tier"`
		Quant               string   `json:"quant"`
		EstimatedTokS       float64  `json:"estimated_tok_s"`
		EstimatedTPS        float64  `json:"estimated_tps"`
		EstimatedTokensPerS float64  `json:"estimated_tokens_per_second"`
		EstimatedMemoryGB   float64  `json:"estimated_memory_gb"`
		MemoryGB            float64  `json:"memory_gb"`
		MemoryRequiredGB    float64  `json:"memory_required_gb"`
		EstimatedDiskGB     float64  `json:"estimated_disk_gb"`
		DiskGB              float64  `json:"disk_gb"`
		SizeGB              float64  `json:"size_gb"`
		FitTier             string   `json:"fit_tier"`
		Fit                 string   `json:"fit"`
		Tier                string   `json:"tier"`
		MoEOffloadSupported bool     `json:"moe_offload_supported"`
		SupportsMoEOffload  bool     `json:"supports_moe_offload"`
		SelectedFiles       []string `json:"selected_files"`
		Files               []string `json:"files"`
		Reason              string   `json:"reason"`
		Summary             string   `json:"summary"`
	}
	var doc struct {
		Chip                string  `json:"chip"`
		ChipGeneration      string  `json:"chip_generation"`
		AppleSilicon        string  `json:"apple_silicon"`
		TotalMemoryGB       float64 `json:"total_memory_gb"`
		MemoryGB            float64 `json:"memory_gb"`
		UnifiedMemoryGB     float64 `json:"unified_memory_gb"`
		MemoryBandwidthGBps float64 `json:"memory_bandwidth_gbps"`
		BandwidthGBps       float64 `json:"bandwidth_gbps"`
		MetalBudgetGB       float64 `json:"metal_budget_gb"`
		AvailableMemoryGB   float64 `json:"available_memory_gb"`
		RecommendedBudgetGB float64 `json:"recommended_budget_gb"`
		HardwareTier        string  `json:"hardware_tier"`
		MemoryTier          string  `json:"memory_tier"`
		Tier                string  `json:"tier"`
		Hardware            *struct {
			Chip                string  `json:"chip"`
			ChipGeneration      string  `json:"chip_generation"`
			TotalMemoryGB       float64 `json:"total_memory_gb"`
			MemoryGB            float64 `json:"memory_gb"`
			MemoryBandwidthGBps float64 `json:"memory_bandwidth_gbps"`
			BandwidthGBps       float64 `json:"bandwidth_gbps"`
			MetalBudgetGB       float64 `json:"metal_budget_gb"`
			Tier                string  `json:"tier"`
		} `json:"hardware"`
		Recommendations []rawRecItem `json:"recommendations"`
		Models          []rawRecItem `json:"models"`
		Items           []rawRecItem `json:"items"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return OMLXHFRecommendationsResult{Recommendations: []OMLXHFRecommendationItem{}},
			errors.New("invalid omlx hf/recommendations payload")
	}

	firstNonEmpty := func(vals ...string) string {
		for _, v := range vals {
			if s := strings.TrimSpace(v); s != "" {
				return s
			}
		}
		return ""
	}
	firstPositive := func(vals ...float64) float64 {
		for _, v := range vals {
			if clean := sanitizeFiniteNonNegative(v); clean > 0 {
				return clean
			}
		}
		return 0
	}

	chip := firstNonEmpty(doc.ChipGeneration, doc.Chip, doc.AppleSilicon)
	totalMem := firstPositive(doc.TotalMemoryGB, doc.UnifiedMemoryGB, doc.MemoryGB)
	bw := firstPositive(doc.MemoryBandwidthGBps, doc.BandwidthGBps)
	metalBudget := firstPositive(doc.MetalBudgetGB, doc.RecommendedBudgetGB, doc.AvailableMemoryGB)
	tier := firstNonEmpty(doc.HardwareTier, doc.MemoryTier, doc.Tier)
	if doc.Hardware != nil {
		if chip == "" {
			chip = firstNonEmpty(doc.Hardware.ChipGeneration, doc.Hardware.Chip)
		}
		if totalMem == 0 {
			totalMem = firstPositive(doc.Hardware.TotalMemoryGB, doc.Hardware.MemoryGB)
		}
		if bw == 0 {
			bw = firstPositive(doc.Hardware.MemoryBandwidthGBps, doc.Hardware.BandwidthGBps)
		}
		if metalBudget == 0 {
			metalBudget = firstPositive(doc.Hardware.MetalBudgetGB)
		}
		if tier == "" {
			tier = strings.TrimSpace(doc.Hardware.Tier)
		}
	}

	rawItems := doc.Recommendations
	if len(rawItems) == 0 {
		rawItems = doc.Models
	}
	if len(rawItems) == 0 {
		rawItems = doc.Items
	}

	truncated := false
	if len(rawItems) > maxOMLXHFRecommendations {
		rawItems = rawItems[:maxOMLXHFRecommendations]
		truncated = true
	}

	items := make([]OMLXHFRecommendationItem, 0, len(rawItems))
	for _, r := range rawItems {
		id := sanitizeOMLXDisplayString(firstNonEmpty(r.ID, r.ModelID, r.RepoID), 256)
		if id == "" {
			continue
		}
		repoID := normalizeHFRepoSlug(firstNonEmpty(r.RepoID, r.ID, r.ModelID))
		rawFiles := r.SelectedFiles
		if len(rawFiles) == 0 {
			rawFiles = r.Files
		}
		var validFiles []string
		if len(rawFiles) > 0 {
			if cleaned, fErr := ValidateSelectedDownloadFiles(rawFiles); fErr == nil {
				validFiles = cleaned
			}
		}
		items = append(items, OMLXHFRecommendationItem{
			ID:                  id,
			RepoID:              repoID,
			Name:                sanitizeOMLXDisplayString(firstNonEmpty(r.Name, r.DisplayName), 160),
			Category:            sanitizeOMLXDisplayString(firstNonEmpty(r.Category, r.UseCase, r.Role), 64),
			Quantization:        sanitizeOMLXDisplayString(firstNonEmpty(r.Quantization, r.QuantTier, r.Quant), 64),
			EstimatedTokS:       round2(firstPositive(r.EstimatedTokS, r.EstimatedTPS, r.EstimatedTokensPerS)),
			EstimatedMemoryGB:   round2(firstPositive(r.EstimatedMemoryGB, r.MemoryRequiredGB, r.MemoryGB)),
			EstimatedDiskGB:     round2(firstPositive(r.EstimatedDiskGB, r.DiskGB, r.SizeGB)),
			FitTier:             sanitizeOMLXDisplayString(firstNonEmpty(r.FitTier, r.Fit, r.Tier), 64),
			MoEOffloadSupported: r.MoEOffloadSupported || r.SupportsMoEOffload,
			SelectedFiles:       validFiles,
			Reason:              sanitizeOMLXDisplayString(firstNonEmpty(r.Reason, r.Summary), 256),
		})
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	return OMLXHFRecommendationsResult{
		Supported:           true,
		ChipGeneration:      sanitizeOMLXDisplayString(chip, 64),
		TotalMemoryGB:       round2(totalMem),
		MemoryBandwidthGBps: round2(bw),
		MetalBudgetGB:       round2(metalBudget),
		HardwareTier:        sanitizeOMLXDisplayString(tier, 64),
		Recommendations:     items,
		Truncated:           truncated,
		ObservedAt:          now.UTC().Format(time.RFC3339),
	}, nil
}

func normalizeHFRepoSlug(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || len(s) > 256 {
		return ""
	}
	if strings.Contains(s, "://") {
		parsed, err := url.Parse(s)
		if err != nil {
			return ""
		}
		host := strings.ToLower(parsed.Hostname())
		switch host {
		case "huggingface.co", "www.huggingface.co", "hf.co", "www.hf.co", "hf-mirror.com", "www.hf-mirror.com":
		default:
			return ""
		}
		parts := strings.Split(strings.Trim(parsed.Path, "/"), "/")
		if len(parts) < 2 {
			return ""
		}
		s = parts[0] + "/" + parts[1]
	}
	parts := strings.Split(s, "/")
	if len(parts) != 2 {
		return ""
	}
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." || strings.Contains(seg, "..") {
			return ""
		}
		for i := 0; i < len(seg); i++ {
			b := seg[i]
			if b <= 0x20 || b >= 0x7f || b == '\\' || b == '?' || b == '#' || b == '%' {
				return ""
			}
		}
	}
	return parts[0] + "/" + parts[1]
}

// ResolveOMLXRecommendationCatalogModelIDs maps each HF recommendation item to
// its canonical local catalog model ID (satisfying ValidModelID) using only
// strictly oMLX-owned catalog rows while preserving repo_id intact.
func ResolveOMLXRecommendationCatalogModelIDs(res OMLXHFRecommendationsResult, snap *wire.LocalModelsSnapshot) OMLXHFRecommendationsResult {
	return ResolveOMLXRecommendationCatalogModelIDsWithFilter(res, snap, func(m wire.LocalModel) bool {
		return isStrictOMLXEngine(m.Engine)
	})
}

// ResolveOMLXRecommendationCatalogModelIDsWithFilter maps each HF recommendation
// item to its canonical local catalog model ID using only rows that satisfy
// eligible (which enforces fresh, non-carried, unique, exclusive oMLX ownership
// matching POST /v1/local-models/omlx/download pre-dispatch validation).
// Non-oMLX, carried, ambiguous, mixed-owner, or unmapped recommendations leave
// CatalogModelID empty.
func ResolveOMLXRecommendationCatalogModelIDsWithFilter(
	res OMLXHFRecommendationsResult,
	snap *wire.LocalModelsSnapshot,
	eligible func(wire.LocalModel) bool,
) OMLXHFRecommendationsResult {
	if !res.Supported || len(res.Recommendations) == 0 {
		return res
	}
	resolved := make([]OMLXHFRecommendationItem, len(res.Recommendations))
	copy(resolved, res.Recommendations)
	for i := range resolved {
		resolved[i].CatalogModelID = ""
	}
	if snap == nil || !snap.Available || len(snap.Models) == 0 {
		res.Recommendations = resolved
		return res
	}
	if eligible == nil {
		eligible = func(m wire.LocalModel) bool { return isStrictOMLXEngine(m.Engine) }
	}
	idCounts := make(map[string]int, len(snap.Models))
	for _, m := range snap.Models {
		if id := strings.TrimSpace(m.ID); id != "" {
			idCounts[id]++
		}
	}
	byExactID := make(map[string][]wire.LocalModel, len(snap.Models))
	byRepo := make(map[string][]wire.LocalModel, len(snap.Models))
	for _, m := range snap.Models {
		id := strings.TrimSpace(m.ID)
		if !ValidModelID(id) || idCounts[id] != 1 {
			continue
		}
		if !eligible(m) {
			continue
		}
		byExactID[id] = append(byExactID[id], m)
		if slug := normalizeHFRepoSlug(m.SourceURL); slug != "" {
			key := strings.ToLower(slug)
			byRepo[key] = append(byRepo[key], m)
		}
	}

	for i := range resolved {
		item := &resolved[i]
		if ValidModelID(item.ID) {
			if exact := byExactID[item.ID]; len(exact) == 1 {
				item.CatalogModelID = exact[0].ID
				continue
			}
		}
		slug := item.RepoID
		if slug == "" {
			slug = normalizeHFRepoSlug(item.ID)
		}
		if slug == "" {
			continue
		}
		candidates := byRepo[strings.ToLower(slug)]
		if len(candidates) == 0 {
			continue
		}
		if len(candidates) == 1 {
			item.CatalogModelID = candidates[0].ID
			continue
		}
		if quant := strings.TrimSpace(item.Quantization); quant != "" {
			var quantMatched []wire.LocalModel
			for _, c := range candidates {
				if strings.EqualFold(strings.TrimSpace(c.Quant), quant) {
					quantMatched = append(quantMatched, c)
				}
			}
			if len(quantMatched) == 1 {
				item.CatalogModelID = quantMatched[0].ID
			}
		}
	}
	res.Recommendations = resolved
	return res
}

// FetchOMLXMoEOffloadFit proxies read-only GET /admin/api/models/{id}/moe-offload-fit
// with strict URL path-segment validation, escaping, loopback-only enforcement,
// owned-transport cleanup, and graceful unsupported degradation.
func FetchOMLXMoEOffloadFit(
	ctx context.Context,
	baseURL string,
	apiKey string,
	modelID string,
	httpClient *http.Client,
	timeout time.Duration,
) (OMLXMoEOffloadFitResult, error) {
	if !ValidOMLXServedModelPathSegment(modelID) {
		return OMLXMoEOffloadFitResult{}, ErrInvalidOMLXModelPathSegment
	}
	normalized := validatedLoopbackURL(baseURL)
	if normalized == "" {
		return OMLXMoEOffloadFitResult{}, errors.New("omlx moe-offload-fit requires a loopback HTTP URL with an explicit port")
	}
	normalized = strings.TrimSuffix(normalized, "/v1")
	endpoint := normalized + "/admin/api/models/" + url.PathEscape(modelID) + "/moe-offload-fit"
	if validatedLoopbackURL(endpoint) == "" {
		return OMLXMoEOffloadFitResult{}, errors.New("refusing non-loopback omlx moe-offload-fit request")
	}
	body, statusCode, err := doOMLXWave2LoopbackRequest(
		ctx,
		http.MethodGet,
		endpoint,
		apiKey,
		nil,
		httpClient,
		timeout,
		maxOMLXMoEFitResponseBytes,
	)
	if err != nil {
		return OMLXMoEOffloadFitResult{}, err
	}
	if isOMLXWave2UnsupportedStatus(statusCode) {
		return OMLXMoEOffloadFitResult{
			Supported: false,
			Reason:    OMLXDegradeReasonEndpointUnsupported,
			ModelID:   modelID,
		}, nil
	}
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden {
		return OMLXMoEOffloadFitResult{
			Supported: false,
			Reason:    OMLXDegradeReasonAdminAuthRequired,
			ModelID:   modelID,
		}, nil
	}
	if statusCode != http.StatusOK {
		return OMLXMoEOffloadFitResult{}, &omlxHTTPStatusError{op: "moe-offload-fit", statusCode: statusCode}
	}
	return ParseOMLXMoEOffloadFit(body, modelID, time.Now().UTC())
}

// ParseOMLXMoEOffloadFit parses and bounds an upstream oMLX
// GET /admin/api/models/{id}/moe-offload-fit response.
func ParseOMLXMoEOffloadFit(body []byte, fallbackModelID string, now time.Time) (OMLXMoEOffloadFitResult, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return OMLXMoEOffloadFitResult{}, errors.New("invalid omlx moe-offload-fit payload")
	}
	var doc struct {
		ModelID                string   `json:"model_id"`
		IsMoE                  *bool    `json:"is_moe"`
		FitsInMemory           *bool    `json:"fits_in_memory"`
		Fits                   *bool    `json:"fits"`
		SSDOffloadFeasible     *bool    `json:"ssd_offload_feasible"`
		SSDStreamingFeasible   *bool    `json:"ssd_streaming_feasible"`
		CanOffload             *bool    `json:"can_offload"`
		Feasible               *bool    `json:"feasible"`
		OffloadRecommended     *bool    `json:"offload_recommended"`
		Recommended            *bool    `json:"recommended"`
		ExpertResidentRatio    *float64 `json:"expert_resident_ratio"`
		ResidentRatio          *float64 `json:"resident_ratio"`
		ResidentExpertRatio    *float64 `json:"resident_expert_ratio"`
		ResidentPct            *float64 `json:"resident_pct"`
		ActiveMemoryGB         float64  `json:"active_memory_gb"`
		ActiveGB               float64  `json:"active_gb"`
		TotalModelSizeGB       float64  `json:"total_model_size_gb"`
		TotalSizeGB            float64  `json:"total_size_gb"`
		TotalMemoryGB          float64  `json:"total_memory_gb"`
		ResidentMemoryGB       float64  `json:"resident_memory_gb"`
		ResidentGB             float64  `json:"resident_gb"`
		OffloadedMemoryGB      float64  `json:"offloaded_memory_gb"`
		OffloadedGB            float64  `json:"offloaded_gb"`
		AvailableMemoryGB      float64  `json:"available_memory_gb"`
		MetalBudgetGB          float64  `json:"metal_budget_gb"`
		EstimatedDecodeTokS    float64  `json:"estimated_decode_tok_s"`
		EstimatedTPS           float64  `json:"estimated_tps"`
		RecommendedCacheSizeGB float64  `json:"recommended_cache_size_gb"`
		Summary                string   `json:"summary"`
		Note                   string   `json:"note"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return OMLXMoEOffloadFitResult{}, errors.New("invalid omlx moe-offload-fit payload")
	}
	firstBool := func(vals ...*bool) bool {
		for _, v := range vals {
			if v != nil {
				return *v
			}
		}
		return false
	}
	firstPositive := func(vals ...float64) float64 {
		for _, v := range vals {
			if clean := sanitizeFiniteNonNegative(v); clean > 0 {
				return clean
			}
		}
		return 0
	}
	var ratio float64
	switch {
	case doc.ExpertResidentRatio != nil:
		ratio = clampRatio01(*doc.ExpertResidentRatio)
	case doc.ResidentRatio != nil:
		ratio = clampRatio01(*doc.ResidentRatio)
	case doc.ResidentExpertRatio != nil:
		ratio = clampRatio01(*doc.ResidentExpertRatio)
	case doc.ResidentPct != nil:
		ratio = clampRatio01(*doc.ResidentPct / 100.0)
	}
	modelID := sanitizeOMLXDisplayString(doc.ModelID, 256)
	if modelID == "" {
		modelID = sanitizeOMLXDisplayString(fallbackModelID, 256)
	}
	summary := sanitizeOMLXDisplayString(doc.Summary, 256)
	if summary == "" {
		summary = sanitizeOMLXDisplayString(doc.Note, 256)
	}
	if now.IsZero() {
		now = time.Now().UTC()
	}
	return OMLXMoEOffloadFitResult{
		Supported:              true,
		ModelID:                modelID,
		IsMoE:                  firstBool(doc.IsMoE),
		FitsInMemory:           firstBool(doc.FitsInMemory, doc.Fits),
		SSDOffloadFeasible:     firstBool(doc.SSDOffloadFeasible, doc.SSDStreamingFeasible, doc.CanOffload, doc.Feasible),
		OffloadRecommended:     firstBool(doc.OffloadRecommended, doc.Recommended),
		ExpertResidentRatio:    ratio,
		ActiveMemoryGB:         round2(firstPositive(doc.ActiveMemoryGB, doc.ActiveGB)),
		TotalModelSizeGB:       round2(firstPositive(doc.TotalModelSizeGB, doc.TotalSizeGB, doc.TotalMemoryGB)),
		ResidentMemoryGB:       round2(firstPositive(doc.ResidentMemoryGB, doc.ResidentGB)),
		OffloadedMemoryGB:      round2(firstPositive(doc.OffloadedMemoryGB, doc.OffloadedGB)),
		AvailableMemoryGB:      round2(firstPositive(doc.AvailableMemoryGB, doc.MetalBudgetGB)),
		EstimatedDecodeTokS:    round2(firstPositive(doc.EstimatedDecodeTokS, doc.EstimatedTPS)),
		RecommendedCacheSizeGB: round2(firstPositive(doc.RecommendedCacheSizeGB)),
		Summary:                summary,
		ObservedAt:             now.UTC().Format(time.RFC3339),
	}, nil
}

// ClearOMLXCache invokes POST /admin/api/hot-cache/clear or
// POST /admin/api/ssd-cache/clear on a managed or explicitly write-authorized
// local loopback oMLX server without unloading models or interrupting service.
// External read-only engines (writeAuthorized == false) are strictly refused
// before any HTTP request is constructed.
func ClearOMLXCache(
	ctx context.Context,
	baseURL string,
	apiKey string,
	scope string,
	writeAuthorized bool,
	httpClient *http.Client,
	timeout time.Duration,
) (OMLXCacheClearResult, error) {
	normScope := strings.ToLower(strings.TrimSpace(scope))
	var pathSuffix string
	switch normScope {
	case OMLXCacheScopeHot:
		pathSuffix = "/admin/api/hot-cache/clear"
	case OMLXCacheScopeSSD:
		pathSuffix = "/admin/api/ssd-cache/clear"
	default:
		return OMLXCacheClearResult{}, fmt.Errorf("invalid omlx cache clear scope %q", scope)
	}
	if !writeAuthorized {
		return OMLXCacheClearResult{
			Supported: false,
			Cleared:   false,
			Scope:     normScope,
			Reason:    OMLXDegradeReasonReadOnlyExternalEngine,
		}, ErrReadOnlyExternalEngine
	}
	normalized := validatedLoopbackURL(baseURL)
	if normalized == "" {
		return OMLXCacheClearResult{Scope: normScope},
			errors.New("omlx cache clear requires a loopback HTTP URL with an explicit port")
	}
	normalized = strings.TrimSuffix(normalized, "/v1")
	body, statusCode, err := doOMLXWave2LoopbackRequest(
		ctx,
		http.MethodPost,
		normalized+pathSuffix,
		apiKey,
		[]byte("{}"),
		httpClient,
		timeout,
		maxOMLXCacheOpResponseBytes,
	)
	if err != nil {
		return OMLXCacheClearResult{Scope: normScope}, err
	}
	if isOMLXWave2UnsupportedStatus(statusCode) {
		return OMLXCacheClearResult{
			Supported: false,
			Cleared:   false,
			Scope:     normScope,
			Reason:    OMLXDegradeReasonEndpointUnsupported,
		}, nil
	}
	if statusCode < 200 || statusCode >= 300 {
		return OMLXCacheClearResult{Scope: normScope},
			&omlxHTTPStatusError{op: normScope + "-cache/clear", statusCode: statusCode}
	}
	return ParseOMLXCacheClear(body, normScope, time.Now().UTC())
}

// ClearOMLXHotCache clears the managed loopback oMLX RAM hot prefix cache.
func ClearOMLXHotCache(
	ctx context.Context,
	baseURL string,
	apiKey string,
	writeAuthorized bool,
	httpClient *http.Client,
	timeout time.Duration,
) (OMLXCacheClearResult, error) {
	return ClearOMLXCache(ctx, baseURL, apiKey, OMLXCacheScopeHot, writeAuthorized, httpClient, timeout)
}

// ClearOMLXSSDCache clears the managed loopback oMLX paged SSD prefix cache.
func ClearOMLXSSDCache(
	ctx context.Context,
	baseURL string,
	apiKey string,
	writeAuthorized bool,
	httpClient *http.Client,
	timeout time.Duration,
) (OMLXCacheClearResult, error) {
	return ClearOMLXCache(ctx, baseURL, apiKey, OMLXCacheScopeSSD, writeAuthorized, httpClient, timeout)
}

// ParseOMLXCacheClear decodes a bounded JSON response from
// POST /admin/api/hot-cache/clear or POST /admin/api/ssd-cache/clear.
func ParseOMLXCacheClear(body []byte, scope string, now time.Time) (OMLXCacheClearResult, error) {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return OMLXCacheClearResult{
			Supported:  true,
			Cleared:    true,
			Scope:      scope,
			ObservedAt: now.UTC().Format(time.RFC3339),
		}, nil
	}
	if trimmed[0] != '{' {
		return OMLXCacheClearResult{Scope: scope}, errors.New("invalid omlx cache clear payload")
	}
	var doc struct {
		Cleared        *bool   `json:"cleared"`
		Success        *bool   `json:"success"`
		OK             *bool   `json:"ok"`
		Status         string  `json:"status"`
		FreedBytes     uint64  `json:"freed_bytes"`
		FreedMB        float64 `json:"freed_mb"`
		FreedGB        float64 `json:"freed_gb"`
		ClearedEntries int64   `json:"cleared_entries"`
		EntriesCleared int64   `json:"entries_cleared"`
		ClearedBlocks  int64   `json:"cleared_blocks"`
		BlocksCleared  int64   `json:"blocks_cleared"`
		Message        string  `json:"message"`
	}
	if err := json.Unmarshal(trimmed, &doc); err != nil {
		return OMLXCacheClearResult{Scope: scope}, errors.New("invalid omlx cache clear payload")
	}
	cleared := true
	switch {
	case doc.Cleared != nil:
		cleared = *doc.Cleared
	case doc.Success != nil:
		cleared = *doc.Success
	case doc.OK != nil:
		cleared = *doc.OK
	case strings.TrimSpace(doc.Status) != "":
		st := strings.ToLower(strings.TrimSpace(doc.Status))
		cleared = st == "ok" || st == "cleared" || st == "success"
	}
	freedBytes := doc.FreedBytes
	if freedBytes == 0 && doc.FreedMB > 0 && !math.IsNaN(doc.FreedMB) && !math.IsInf(doc.FreedMB, 0) {
		freedBytes = uint64(math.Round(doc.FreedMB * float64(1<<20)))
	} else if freedBytes == 0 && doc.FreedGB > 0 && !math.IsNaN(doc.FreedGB) && !math.IsInf(doc.FreedGB, 0) {
		freedBytes = uint64(math.Round(doc.FreedGB * float64(1<<30)))
	}
	entries := doc.ClearedEntries
	if entries == 0 {
		entries = doc.EntriesCleared
	}
	if entries == 0 {
		entries = doc.ClearedBlocks
	}
	if entries == 0 {
		entries = doc.BlocksCleared
	}
	if entries < 0 {
		entries = 0
	}
	return OMLXCacheClearResult{
		Supported:      true,
		Cleared:        cleared,
		Scope:          scope,
		FreedBytes:     freedBytes,
		ClearedEntries: entries,
		Message:        sanitizeOMLXDisplayString(doc.Message, 256),
		ObservedAt:     now.UTC().Format(time.RFC3339),
	}, nil
}

// FetchHFRecommendations queries read-only GET /admin/api/hf/recommendations
// on the telemetry client's loopback oMLX server.
func (c *OMLXTelemetryClient) FetchHFRecommendations(ctx context.Context) (OMLXHFRecommendationsResult, error) {
	if c == nil {
		return OMLXHFRecommendationsResult{Recommendations: []OMLXHFRecommendationItem{}}, errors.New("omlx telemetry client is nil")
	}
	return FetchOMLXHFRecommendations(ctx, omlxPublishedOpenAIBaseURL(c.baseURL), c.apiKey, c.client, c.timeout)
}

// FetchMoEOffloadFit queries read-only GET /admin/api/models/{id}/moe-offload-fit
// on the telemetry client's loopback oMLX server.
func (c *OMLXTelemetryClient) FetchMoEOffloadFit(ctx context.Context, modelID string) (OMLXMoEOffloadFitResult, error) {
	if c == nil {
		return OMLXMoEOffloadFitResult{}, errors.New("omlx telemetry client is nil")
	}
	return FetchOMLXMoEOffloadFit(ctx, omlxPublishedOpenAIBaseURL(c.baseURL), c.apiKey, modelID, c.client, c.timeout)
}

// FetchHFRecommendations queries GET /admin/api/hf/recommendations on this
// oMLX backend with graceful stopped/unsupported degradation.
func (b *OMLXBackend) FetchHFRecommendations(ctx context.Context) (OMLXHFRecommendationsResult, error) {
	if b == nil || b.IsExplicitlyStoppedOrClosed() {
		return OMLXHFRecommendationsResult{
			Supported:       false,
			Reason:          OMLXDegradeReasonNotRunning,
			Recommendations: []OMLXHFRecommendationItem{},
		}, nil
	}
	return FetchOMLXHFRecommendations(ctx, omlxPublishedOpenAIBaseURL(b.currentBaseURL()), b.apiKey, b.client, defaultOMLXWave2Timeout)
}

// FetchMoEOffloadFit queries GET /admin/api/models/{id}/moe-offload-fit on
// this oMLX backend after strictly validating modelID.
func (b *OMLXBackend) FetchMoEOffloadFit(ctx context.Context, modelID string) (OMLXMoEOffloadFitResult, error) {
	if !ValidOMLXServedModelPathSegment(modelID) {
		return OMLXMoEOffloadFitResult{}, ErrInvalidOMLXModelPathSegment
	}
	if b == nil || b.IsExplicitlyStoppedOrClosed() {
		return OMLXMoEOffloadFitResult{
			Supported: false,
			Reason:    OMLXDegradeReasonNotRunning,
			ModelID:   modelID,
		}, nil
	}
	served := b.resolveServedModelID(modelID)
	if !ValidOMLXServedModelPathSegment(served) {
		served = modelID
	}
	res, err := FetchOMLXMoEOffloadFit(ctx, omlxPublishedOpenAIBaseURL(b.currentBaseURL()), b.apiKey, served, b.client, defaultOMLXWave2Timeout)
	if res.ModelID == "" {
		res.ModelID = modelID
	}
	return res, err
}

func (b *OMLXBackend) clearCacheGenerationBound(ctx context.Context, scope string) (OMLXCacheClearResult, error) {
	if b == nil {
		return OMLXCacheClearResult{
			Supported: false,
			Scope:     scope,
			Reason:    OMLXDegradeReasonNotRunning,
		}, nil
	}
	if !b.CanAdminWrite() {
		return OMLXCacheClearResult{
			Supported: false,
			Scope:     scope,
			Reason:    OMLXDegradeReasonReadOnlyExternalEngine,
		}, ErrReadOnlyExternalEngine
	}
	if b.IsExplicitlyStoppedOrClosed() {
		return OMLXCacheClearResult{
			Supported: false,
			Scope:     scope,
			Reason:    OMLXDegradeReasonNotRunning,
		}, nil
	}
	reqCtx, expectGen, exited, baseURL, done, err := b.beginCurrentManagedRequest(ctx)
	if err != nil {
		if errors.Is(err, errOMLXBackendClosed) || errors.Is(err, errOMLXDeliberateStop) || errors.Is(err, errOMLXProcessExited) {
			return OMLXCacheClearResult{
				Supported: false,
				Scope:     scope,
				Reason:    OMLXDegradeReasonNotRunning,
			}, err
		}
		return OMLXCacheClearResult{Scope: scope}, err
	}
	defer done()

	res, clearErr := ClearOMLXCache(reqCtx, omlxPublishedOpenAIBaseURL(baseURL), b.apiKey, scope, true, b.client, defaultOMLXWave2Timeout)
	if cause := b.terminationCauseForBaseURL(expectGen, exited, baseURL); cause != nil {
		return OMLXCacheClearResult{Scope: scope}, cause
	}
	if clearErr != nil {
		return OMLXCacheClearResult{Scope: scope}, clearErr
	}
	return res, nil
}

// ClearHotCache clears this backend's RAM hot prefix cache when write-authorized,
// bound to the active managed process generation so a same-port restart
// cancels or rejects stale in-flight clears.
func (b *OMLXBackend) ClearHotCache(ctx context.Context) (OMLXCacheClearResult, error) {
	return b.clearCacheGenerationBound(ctx, OMLXCacheScopeHot)
}

// ClearSSDCache clears this backend's paged SSD prefix cache when write-authorized,
// bound to the active managed process generation so a same-port restart
// cancels or rejects stale in-flight clears.
func (b *OMLXBackend) ClearSSDCache(ctx context.Context) (OMLXCacheClearResult, error) {
	return b.clearCacheGenerationBound(ctx, OMLXCacheScopeSSD)
}
