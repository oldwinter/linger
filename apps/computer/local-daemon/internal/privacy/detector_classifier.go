package privacy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	// DefaultClassifierTimeout bounds how long the local small privacy-classifier LLM may take.
	DefaultClassifierTimeout = 1500 * time.Millisecond
	defaultMaxClassifierBody = 256 * 1024
	// HeaderOMLXCacheStore controls whether oMLX persists KV cache blocks for a request.
	HeaderOMLXCacheStore = "X-oMLX-Cache-Store"
)

// ErrNonLoopbackClassifier is returned if a local classifier endpoint is not loopback.
var ErrNonLoopbackClassifier = errors.New("privacy classifier endpoint must be a loopback address")

// LocalClassifier defines the optional loopback small-LLM privacy entity classifier.
type LocalClassifier interface {
	Classify(ctx context.Context, text string) ([]Finding, error)
}

// LocalClassifierConfig configures the loopback OpenAI-compatible small classifier client.
type LocalClassifierConfig struct {
	// BaseURL must resolve to a loopback host (127.0.0.1, localhost, or ::1).
	// Example: "http://127.0.0.1:11434/v1" or "http://127.0.0.1:8080/v1/chat/completions".
	BaseURL string
	// Model names the local small classifier model (e.g. "qwen2.5-1.5b-instruct").
	Model string
	// APIKey optionally supplies a bearer token for authenticated loopback
	// runtimes such as managed headless oMLX (--api-key).
	APIKey string
	// Timeout limits each classification request; defaults to DefaultClassifierTimeout.
	Timeout time.Duration
	// HTTPClient optionally overrides the HTTP client (primarily for testing).
	HTTPClient *http.Client
}

// LocalClassifierClient calls a loopback OpenAI-compatible chat completions endpoint
// using a strict JSON schema to detect contextual entities such as person names,
// company names, or confidential contract/source excerpts.
type LocalClassifierClient struct {
	endpointURL string
	model       string
	apiKey      string
	timeout     time.Duration
	client      *http.Client
}

// NewLocalClassifierClient validates that cfg.BaseURL is loopback-only and constructs a client.
func NewLocalClassifierClient(cfg LocalClassifierConfig) (*LocalClassifierClient, error) {
	rawURL := strings.TrimSpace(cfg.BaseURL)
	if rawURL == "" {
		return nil, fmt.Errorf("%w: empty endpoint URL", ErrNonLoopbackClassifier)
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return nil, fmt.Errorf("%w: invalid endpoint URL", ErrNonLoopbackClassifier)
	}
	if !isLoopbackHost(parsed.Hostname()) {
		return nil, fmt.Errorf("%w: %q is not loopback", ErrNonLoopbackClassifier, parsed.Hostname())
	}

	endpointURL := strings.TrimRight(rawURL, "/")
	if !strings.HasSuffix(endpointURL, "/chat/completions") {
		if strings.HasSuffix(endpointURL, "/v1") {
			endpointURL += "/chat/completions"
		} else {
			endpointURL += "/v1/chat/completions"
		}
	}

	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = DefaultClassifierTimeout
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
		// Never inherit ambient HTTP(S)_PROXY variables and re-verify every resolved IP
		// is loopback right before dialing to prevent DNS-rebinding SSRF.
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
	model := strings.TrimSpace(cfg.Model)
	if model == "" {
		model = "privacy-classifier"
	}
	apiKey := strings.TrimSpace(cfg.APIKey)
	if strings.ContainsAny(apiKey, "\r\n\x00") {
		return nil, errors.New("privacy classifier API key contains control characters")
	}
	return &LocalClassifierClient{
		endpointURL: endpointURL,
		model:       model,
		apiKey:      apiKey,
		timeout:     timeout,
		client:      client,
	}, nil
}

type classifierEntity struct {
	Text       string  `json:"text"`
	Category   string  `json:"category"`
	Risk       string  `json:"risk"`
	Confidence float64 `json:"confidence"`
}

type classifierPayload struct {
	Entities []classifierEntity `json:"entities"`
}

// Classify sends text to the loopback local LLM with strict JSON schema output
// and maps returned entities back to exact byte offsets in text.
func (c *LocalClassifierClient) Classify(ctx context.Context, text string) ([]Finding, error) {
	if c == nil || strings.TrimSpace(text) == "" {
		return nil, nil
	}
	reqCtx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()

	bodyObj := map[string]any{
		"model":       c.model,
		"temperature": 0,
		"messages": []map[string]string{
			{
				"role":    "system",
				"content": "You are a strict bilingual (English and Chinese) privacy entity classifier. Extract exact verbatim substrings that represent private PERSON names, private COMPANY/organization names, SECRET credentials, confidential CONTRACT clauses, or proprietary SOURCE_CODE. Do NOT flag public open-source software, tools, cloud providers, or technical terms (such as React, Tailscale, Docker, PostgreSQL, Linux, GitHub, AWS). Return only JSON matching the schema.",
			},
			{
				"role":    "user",
				"content": text,
			},
		},
		"response_format": map[string]any{
			"type": "json_schema",
			"json_schema": map[string]any{
				"name":   "privacy_entities",
				"strict": true,
				"schema": map[string]any{
					"type":                 "object",
					"additionalProperties": false,
					"required":             []string{"entities"},
					"properties": map[string]any{
						"entities": map[string]any{
							"type": "array",
							"items": map[string]any{
								"type":                 "object",
								"additionalProperties": false,
								"required":             []string{"text", "category", "risk", "confidence"},
								"properties": map[string]any{
									"text":       map[string]any{"type": "string"},
									"category":   map[string]any{"type": "string", "enum": []string{"PERSON", "COMPANY", "EMAIL", "PHONE", "INTERNAL_IP", "SECRET", "CONTRACT", "SOURCE_CODE", "CUSTOM_TERM"}},
									"risk":       map[string]any{"type": "string", "enum": []string{"low", "medium", "high", "critical"}},
									"confidence": map[string]any{"type": "number"},
								},
							},
						},
					},
				},
			},
		},
	}

	reqBytes, err := json.Marshal(bodyObj)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, c.endpointURL, bytes.NewReader(reqBytes))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(HeaderOMLXCacheStore, "off")
	if c.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.apiKey)
	}

	resp, err := c.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("local classifier returned HTTP %d", resp.StatusCode)
	}
	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, defaultMaxClassifierBody+1))
	if err != nil {
		return nil, err
	}
	if len(rawBody) > defaultMaxClassifierBody {
		return nil, fmt.Errorf("local classifier response exceeds %d byte limit", defaultMaxClassifierBody)
	}

	var completion struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(rawBody, &completion); err != nil {
		return nil, fmt.Errorf("invalid classifier envelope: %w", err)
	}
	if len(completion.Choices) == 0 {
		return nil, nil
	}

	content := strings.TrimSpace(completion.Choices[0].Message.Content)
	if content == "" {
		return nil, nil
	}
	var payload classifierPayload
	if err := json.Unmarshal([]byte(content), &payload); err != nil {
		return nil, fmt.Errorf("invalid classifier entity JSON: %w", err)
	}

	findings := make([]Finding, 0, len(payload.Entities))
	for _, ent := range payload.Entities {
		needle := ent.Text
		if len(strings.TrimSpace(needle)) < 2 {
			continue
		}
		if ent.Confidence > 0 && ent.Confidence < 0.5 {
			continue
		}
		category := parseClassifierCategory(ent.Category)
		risk := parseRiskLevel(ent.Risk, category)
		conf := ent.Confidence
		if conf <= 0 {
			conf = 0.75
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
				Label:      "LOCAL_CLASSIFIER_" + string(category),
				Value:      needle,
				Risk:       risk,
				Confidence: conf,
				Source:     SourceLocalClassifier,
			})
			searchFrom = absEnd
		}
	}
	return findings, nil
}

func newLoopbackOnlyDialContext(
	lookup func(ctx context.Context, host string) ([]net.IPAddr, error),
	dial func(ctx context.Context, network, address string) (net.Conn, error),
) func(ctx context.Context, network, addr string) (net.Conn, error) {
	if lookup == nil {
		lookup = net.DefaultResolver.LookupIPAddr
	}
	if dial == nil {
		dialer := &net.Dialer{
			Timeout:   5 * time.Second,
			KeepAlive: 30 * time.Second,
		}
		dial = dialer.DialContext
	}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid address %q", ErrNonLoopbackClassifier, addr)
		}
		if ip := net.ParseIP(host); ip != nil {
			if !ip.IsLoopback() {
				return nil, fmt.Errorf("%w: resolved IP %s is not loopback", ErrNonLoopbackClassifier, ip.String())
			}
			return dial(ctx, network, net.JoinHostPort(ip.String(), port))
		}
		addrs, err := lookup(ctx, host)
		if err != nil {
			return nil, fmt.Errorf("resolve loopback classifier host %q: %w", host, err)
		}
		if len(addrs) == 0 {
			return nil, fmt.Errorf("%w: host %q resolved to no addresses", ErrNonLoopbackClassifier, host)
		}
		for _, ipAddr := range addrs {
			if ipAddr.IP == nil || !ipAddr.IP.IsLoopback() {
				return nil, fmt.Errorf("%w: host %q resolved to non-loopback address", ErrNonLoopbackClassifier, host)
			}
		}
		var lastErr error
		for _, ipAddr := range addrs {
			conn, dialErr := dial(ctx, network, net.JoinHostPort(ipAddr.IP.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}
}

func isLoopbackHost(host string) bool {
	h := strings.TrimRight(strings.ToLower(strings.TrimSpace(host)), ".")
	if h == "localhost" || h == "127.0.0.1" || h == "::1" {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

func parseClassifierCategory(raw string) EntityCategory {
	switch EntityCategory(strings.ToUpper(strings.TrimSpace(raw))) {
	case CategoryPerson:
		return CategoryPerson
	case CategoryCompany:
		return CategoryCompany
	case CategoryEmail:
		return CategoryEmail
	case CategoryPhone:
		return CategoryPhone
	case CategoryInternalIP:
		return CategoryInternalIP
	case CategoryContract:
		return CategoryContract
	case CategorySourceCode:
		return CategorySourceCode
	case CategoryCustomTerm:
		return CategoryCustomTerm
	default:
		return CategorySecret
	}
}

func parseRiskLevel(raw string, cat EntityCategory) RiskLevel {
	switch RiskLevel(strings.ToLower(strings.TrimSpace(raw))) {
	case RiskLow, RiskMedium, RiskHigh, RiskCritical:
		return RiskLevel(strings.ToLower(strings.TrimSpace(raw)))
	default:
		if cat == CategoryContract || cat == CategorySourceCode || cat == CategoryPrivateKey {
			return RiskCritical
		}
		if cat == CategorySecret {
			return RiskHigh
		}
		return RiskMedium
	}
}
