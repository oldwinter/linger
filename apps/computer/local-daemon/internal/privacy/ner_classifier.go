package privacy

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	// DefaultNERTimeout bounds how long the dedicated local ONNX NER sidecar may take.
	DefaultNERTimeout = 800 * time.Millisecond
	// DefaultNERThreshold is the minimum confidence score accepted from the NER model.
	DefaultNERThreshold = 0.45
	defaultMaxNERBody   = 256 * 1024
)

// NERHealthInfo describes the live state of the dedicated loopback ONNX NER sidecar.
type NERHealthInfo struct {
	Ready      bool    `json:"ready"`
	ModelID    string  `json:"model_id,omitempty"`
	Backend    string  `json:"backend,omitempty"`
	RSSMB      float64 `json:"rss_mb,omitempty"`
	Endpoint   string  `json:"endpoint,omitempty"`
	Detail     string  `json:"detail,omitempty"`
	Configured bool    `json:"configured"`
}

// DedicatedNERConfig configures DedicatedNERClient against a loopback Python/ONNX NER sidecar.
type DedicatedNERConfig struct {
	// BaseURL must resolve to a loopback host (127.0.0.1, localhost, or ::1).
	BaseURL string
	// Threshold filters low-confidence spans; defaults to DefaultNERThreshold.
	Threshold float64
	// Timeout bounds each detection call; defaults to DefaultNERTimeout.
	Timeout time.Duration
	// HTTPClient optionally overrides the HTTP client (primarily for tests).
	HTTPClient *http.Client
}

// DedicatedNERClient invokes a lightweight local loopback PII/NER sidecar
// (e.g. GLiNER-Multi-PII or Piiranha ONNX) and maps returned spans safely into
// exact byte offsets of the input string.
type DedicatedNERClient struct {
	detectURL string
	healthURL string
	threshold float64
	timeout   time.Duration
	client    *http.Client
}

// NewDedicatedNERClient validates that cfg.BaseURL is loopback-only and constructs a client.
func NewDedicatedNERClient(cfg DedicatedNERConfig) (*DedicatedNERClient, error) {
	rawURL := strings.TrimSpace(cfg.BaseURL)
	if rawURL == "" {
		return nil, fmt.Errorf("%w: empty NER endpoint URL", ErrNonLoopbackClassifier)
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return nil, fmt.Errorf("%w: invalid NER endpoint URL", ErrNonLoopbackClassifier)
	}
	if !isLoopbackHost(parsed.Hostname()) {
		return nil, fmt.Errorf("%w: %q is not loopback", ErrNonLoopbackClassifier, parsed.Hostname())
	}

	base := strings.TrimRight(rawURL, "/")
	detectURL := base
	if !strings.HasSuffix(detectURL, "/v1/detect") {
		detectURL = base + "/v1/detect"
	}
	healthURL := strings.TrimSuffix(detectURL, "/v1/detect") + "/health"

	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = DefaultNERTimeout
	}
	threshold := cfg.Threshold
	if threshold <= 0 || threshold > 1 {
		threshold = DefaultNERThreshold
	}
	client := cfg.HTTPClient
	if client == nil {
		baseTransport, ok := http.DefaultTransport.(*http.Transport)
		var transport *http.Transport
		if ok && baseTransport != nil {
			transport = baseTransport.Clone()
		} else {
			transport = &http.Transport{}
		}
		transport.Proxy = nil
		transport.DialContext = newLoopbackOnlyDialContext(nil, nil)
		client = &http.Client{
			Timeout:   timeout,
			Transport: transport,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	return &DedicatedNERClient{
		detectURL: detectURL,
		healthURL: healthURL,
		threshold: threshold,
		timeout:   timeout,
		client:    client,
	}, nil
}

type nerDetectRequest struct {
	Text      string  `json:"text"`
	Threshold float64 `json:"threshold"`
}

type nerEntity struct {
	Text       string  `json:"text"`
	Category   string  `json:"category"`
	Label      string  `json:"label"`
	Risk       string  `json:"risk"`
	Confidence float64 `json:"confidence"`
	StartRune  int     `json:"start_rune,omitempty"`
	EndRune    int     `json:"end_rune,omitempty"`
}

type nerDetectResponse struct {
	Entities  []nerEntity `json:"entities"`
	ModelID   string      `json:"model_id,omitempty"`
	RuntimeMs float64     `json:"runtime_ms,omitempty"`
}

// Health probes the loopback NER sidecar health endpoint without leaking any user data.
func (c *DedicatedNERClient) Health(ctx context.Context) (NERHealthInfo, error) {
	if c == nil {
		return NERHealthInfo{Configured: false}, nil
	}
	reqCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, c.healthURL, nil)
	if err != nil {
		return NERHealthInfo{Configured: true, Endpoint: c.healthURL}, err
	}
	resp, err := c.client.Do(req)
	if err != nil {
		return NERHealthInfo{Configured: true, Endpoint: c.healthURL, Detail: err.Error()}, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return NERHealthInfo{
			Configured: true,
			Endpoint:   c.healthURL,
			Detail:     fmt.Sprintf("HTTP %d", resp.StatusCode),
		}, fmt.Errorf("NER sidecar health returned HTTP %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 32*1024))
	if err != nil {
		return NERHealthInfo{Configured: true, Endpoint: c.healthURL}, err
	}
	var payload struct {
		Ready   bool    `json:"ready"`
		ModelID string  `json:"model_id"`
		Backend string  `json:"backend"`
		RSSMB   float64 `json:"rss_mb"`
		Detail  string  `json:"detail"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return NERHealthInfo{Configured: true, Endpoint: c.healthURL}, err
	}
	return NERHealthInfo{
		Ready:      payload.Ready,
		ModelID:    strings.TrimSpace(payload.ModelID),
		Backend:    strings.TrimSpace(payload.Backend),
		RSSMB:      payload.RSSMB,
		Endpoint:   c.healthURL,
		Detail:     strings.TrimSpace(payload.Detail),
		Configured: true,
	}, nil
}

// Classify implements LocalClassifier using the loopback dedicated ONNX NER sidecar.
func (c *DedicatedNERClient) Classify(ctx context.Context, text string) ([]Finding, error) {
	if c == nil || strings.TrimSpace(text) == "" {
		return nil, nil
	}
	reqCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()

	bodyBytes, err := json.Marshal(nerDetectRequest{
		Text:      text,
		Threshold: c.threshold,
	})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, c.detectURL, bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("dedicated NER sidecar returned HTTP %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, defaultMaxNERBody+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > defaultMaxNERBody {
		return nil, fmt.Errorf("dedicated NER response exceeds %d byte limit", defaultMaxNERBody)
	}
	var parsed nerDetectResponse
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("invalid dedicated NER JSON: %w", err)
	}
	if len(parsed.Entities) == 0 {
		return nil, nil
	}

	runeToByte := buildRuneByteOffsets(text)
	findings := make([]Finding, 0, len(parsed.Entities))
	for _, ent := range parsed.Entities {
		if ent.Confidence > 0 && ent.Confidence < c.threshold {
			continue
		}
		category := parseNERCategory(ent.Category)
		if category == "" {
			continue
		}
		risk := parseRiskLevel(ent.Risk, category)
		conf := ent.Confidence
		if conf <= 0 {
			conf = 0.75
		}
		label := strings.TrimSpace(ent.Label)
		if label == "" {
			label = "DEDICATED_NER_" + string(category)
		}

		// Prefer verified rune offsets when exact substring matches; fall back to verbatim search.
		if ent.StartRune >= 0 && ent.EndRune > ent.StartRune && ent.EndRune < len(runeToByte) {
			bStart := runeToByte[ent.StartRune]
			bEnd := runeToByte[ent.EndRune]
			if bStart >= 0 && bEnd > bStart && bEnd <= len(text) {
				slice := text[bStart:bEnd]
				if ent.Text == "" || slice == ent.Text {
					findings = append(findings, Finding{
						Start:      bStart,
						End:        bEnd,
						Category:   category,
						Label:      label,
						Value:      slice,
						Risk:       risk,
						Confidence: conf,
						Source:     SourceDedicatedNER,
					})
					continue
				}
			}
		}

		needle := strings.TrimSpace(ent.Text)
		if len(needle) < 2 {
			continue
		}
		searchFrom := 0
		for searchFrom < len(text) {
			idx := strings.Index(text[searchFrom:], needle)
			if idx < 0 {
				break
			}
			absStart := searchFrom + idx
			absEnd := absStart + len(needle)
			findings = append(findings, Finding{
				Start:      absStart,
				End:        absEnd,
				Category:   category,
				Label:      label,
				Value:      needle,
				Risk:       risk,
				Confidence: conf,
				Source:     SourceDedicatedNER,
			})
			searchFrom = absEnd
		}
	}
	return findings, nil
}

func buildRuneByteOffsets(s string) []int {
	offsets := make([]int, 0, len(s)+1)
	for byteIdx := range s {
		offsets = append(offsets, byteIdx)
	}
	offsets = append(offsets, len(s))
	return offsets
}

func parseNERCategory(raw string) EntityCategory {
	norm := strings.ToUpper(strings.TrimSpace(raw))
	switch norm {
	case "PERSON", "PER", "NAME", "FULL_NAME":
		return CategoryPerson
	case "COMPANY", "ORG", "ORGANIZATION", "CORP":
		return CategoryCompany
	case "EMAIL", "EMAIL_ADDRESS":
		return CategoryEmail
	case "PHONE", "PHONE_NUMBER", "MOBILE", "TELEPHONE":
		return CategoryPhone
	case "INTERNAL_IP", "IP_ADDRESS", "IP":
		return CategoryInternalIP
	case "SSN", "ID_CARD", "NATIONAL_ID", "RESIDENT_ID", "PASSPORT", "DRIVER_LICENSE":
		return CategorySSN
	case "CREDIT_CARD", "BANK_CARD", "IBAN", "BANK_ACCOUNT":
		return CategoryCreditCard
	case "API_KEY":
		return CategoryAPIKey
	case "PRIVATE_KEY":
		return CategoryPrivateKey
	case "JWT":
		return CategoryJWT
	case "BEARER_TOKEN":
		return CategoryBearerToken
	case "SECRET", "PASSWORD", "CREDENTIAL", "ACCESS_TOKEN":
		return CategorySecret
	case "CONTRACT":
		return CategoryContract
	case "SOURCE_CODE":
		return CategorySourceCode
	case "CUSTOM_TERM", "ADDRESS", "LOCATION", "PROJECT":
		return CategoryCustomTerm
	default:
		return ""
	}
}
