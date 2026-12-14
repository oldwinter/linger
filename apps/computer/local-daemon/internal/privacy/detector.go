package privacy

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
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultClassifierTimeout bounds how long the local small privacy-classifier LLM may take.
	DefaultClassifierTimeout = 1500 * time.Millisecond
	defaultMaxClassifierBody = 256 * 1024
	// HeaderOMLXCacheStore controls whether oMLX persists KV cache blocks for a request.
	HeaderOMLXCacheStore = "X-oMLX-Cache-Store"
)

var (
	placeholderPattern  = regexp.MustCompile(`\{\{[A-Z][A-Z0-9_]{0,31}_[0-9]{1,8}\}\}`)
	emailPattern        = regexp.MustCompile(`\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,24}\b`)
	ipv4Pattern         = regexp.MustCompile(`(?:\d{1,3}\.){3}\d{1,3}`)
	ssnPattern          = regexp.MustCompile(`\b(\d{3})-(\d{2})-(\d{4})\b`)
	cnResidentIDPattern = regexp.MustCompile(`[1-8]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]`)
	creditCardPattern   = regexp.MustCompile(`(?:\d[ \-]?){12,18}\d`)
	phonePattern        = regexp.MustCompile(`(?:\+\d{1,3}[\s.\-]?)?(?:\(\d{2,4}\)[\s.\-]?|\d{2,4}[\s.\-])\d{3,4}[\s.\-]\d{4}`)
	cnMobilePattern     = regexp.MustCompile(`(?:\+?86[\s.\-]?)?1[3-9]\d[\s.\-]?\d{4}[\s.\-]?\d{4}`)
	// ErrNonLoopbackClassifier is returned if a local classifier endpoint is not loopback.
	ErrNonLoopbackClassifier = errors.New("privacy classifier endpoint must be a loopback address")
)

// DetectResult contains all normalized findings plus classifier execution status.
type DetectResult struct {
	Findings           []Finding
	ClassifierUsed     bool
	ClassifierDegraded bool
}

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

// DetectorConfig configures the HybridDetector.
type DetectorConfig struct {
	Glossary             []GlossaryEntry
	Classifier           LocalClassifier
	EnableHighEntropy    bool
	MinHighEntropyLength int
	MinShannonEntropy    float64
}

// HybridDetector combines deterministic scanners, user-defined glossaries, and an
// optional loopback local privacy classifier with graceful degradation.
type HybridDetector struct {
	mu                   sync.RWMutex
	glossary             []GlossaryEntry
	regexMatcher         *OrgRegexMatcher
	classifier           LocalClassifier
	enableHighEntropy    bool
	minHighEntropyLength int
	minShannonEntropy    float64
}

// NewHybridDetector constructs a HybridDetector with sensible defaults.
func NewHybridDetector(cfg DetectorConfig) *HybridDetector {
	minLen := cfg.MinHighEntropyLength
	if minLen <= 0 {
		minLen = 24
	}
	minEntropy := cfg.MinShannonEntropy
	if minEntropy <= 0 {
		minEntropy = 3.8
	}
	return &HybridDetector{
		glossary:             append([]GlossaryEntry(nil), cfg.Glossary...),
		classifier:           cfg.Classifier,
		enableHighEntropy:    cfg.EnableHighEntropy,
		minHighEntropyLength: minLen,
		minShannonEntropy:    minEntropy,
	}
}

// SetGlossary replaces the custom user-defined secret/codename glossary safely.
func (d *HybridDetector) SetGlossary(entries []GlossaryEntry) {
	d.mu.Lock()
	d.glossary = append([]GlossaryEntry(nil), entries...)
	d.mu.Unlock()
}

// Glossary returns a defensive copy of the active custom glossary.
func (d *HybridDetector) Glossary() []GlossaryEntry {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return append([]GlossaryEntry(nil), d.glossary...)
}

// SetRegexRules validates, compiles, and installs custom linear-time RE2 rules
// on the detector. Passing an empty slice clears custom regex matching.
// Invalid rules return an error without mutating the active matcher.
func (d *HybridDetector) SetRegexRules(rules []OrgRegexRule) error {
	if len(rules) == 0 {
		d.mu.Lock()
		d.regexMatcher = nil
		d.mu.Unlock()
		return nil
	}
	matcher, err := CompileOrgRegexRules(rules)
	if err != nil {
		return err
	}
	d.mu.Lock()
	if matcher.RuleCount() == 0 {
		d.regexMatcher = nil
	} else {
		d.regexMatcher = matcher
	}
	d.mu.Unlock()
	return nil
}

// SetLocalClassifier updates the optional loopback L2 privacy classifier safely.
func (d *HybridDetector) SetLocalClassifier(classifier LocalClassifier) {
	d.mu.Lock()
	d.classifier = classifier
	d.mu.Unlock()
}

// LocalClassifier returns the currently configured L2 privacy classifier, or nil.
func (d *HybridDetector) LocalClassifier() LocalClassifier {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.classifier
}

// Detect scans text using deterministic detectors, custom glossary entries, and
// (when configured) the optional local classifier. Local classifier errors never
// fail detection; instead DetectResult.ClassifierDegraded is set to true.
func (d *HybridDetector) Detect(ctx context.Context, text string) DetectResult {
	if text == "" {
		return DetectResult{}
	}
	excluded := placeholderRanges(text)

	d.mu.RLock()
	glossary := append([]GlossaryEntry(nil), d.glossary...)
	regexMatcher := d.regexMatcher
	classifier := d.classifier
	enableHighEntropy := d.enableHighEntropy
	minLen := d.minHighEntropyLength
	minEntropy := d.minShannonEntropy
	d.mu.RUnlock()

	var raw []Finding
	raw = append(raw, detectPEMPrivateKeys(text)...)
	raw = append(raw, detectTokenAndAssignmentSecrets(text, enableHighEntropy, minLen, minEntropy)...)
	raw = append(raw, detectInternalIPs(text)...)
	raw = append(raw, detectEmails(text)...)
	raw = append(raw, detectCreditCards(text)...)
	raw = append(raw, detectSSNs(text)...)
	raw = append(raw, detectCNResidentIDs(text)...)
	raw = append(raw, detectPhones(text)...)
	raw = append(raw, detectGlossary(text, glossary)...)
	if regexMatcher != nil {
		raw = append(raw, regexMatcher.Detect(text)...)
	}

	result := DetectResult{}
	if classifier != nil {
		result.ClassifierUsed = true
		classified, err := classifier.Classify(ctx, text)
		if err != nil {
			result.ClassifierDegraded = true
		} else {
			raw = append(raw, classified...)
		}
	}

	filtered := make([]Finding, 0, len(raw))
	for _, f := range raw {
		if overlapsRange(f.Start, f.End, excluded) {
			continue
		}
		filtered = append(filtered, f)
	}
	result.Findings = normalizeSpans(filtered, len(text))
	return result
}

type byteRange struct {
	start, end int
}

func placeholderRanges(text string) []byteRange {
	matches := placeholderPattern.FindAllStringIndex(text, -1)
	if len(matches) == 0 {
		return nil
	}
	out := make([]byteRange, len(matches))
	for i, m := range matches {
		out[i] = byteRange{start: m[0], end: m[1]}
	}
	return out
}

func overlapsRange(start, end int, ranges []byteRange) bool {
	for _, r := range ranges {
		if start < r.end && end > r.start {
			return true
		}
	}
	return false
}

func detectPEMPrivateKeys(input string) []Finding {
	var findings []Finding
	for i := 0; i < len(input); {
		idx := strings.Index(input[i:], "-----BEGIN ")
		if idx < 0 {
			break
		}
		start := i + idx
		headerEnd := strings.Index(input[start+11:], "-----")
		if headerEnd < 0 {
			break
		}
		kind := input[start+11 : start+11+headerEnd]
		if !strings.HasSuffix(kind, "PRIVATE KEY") {
			i = start + 11 + headerEnd + 5
			continue
		}
		end := len(input)
		terminator := "-----END " + kind + "-----"
		bodyStart := start + 11 + headerEnd + 5
		if at := strings.Index(input[bodyStart:], terminator); at >= 0 {
			end = bodyStart + at + len(terminator)
		}
		findings = append(findings, Finding{
			Start:      start,
			End:        end,
			Category:   CategoryPrivateKey,
			Label:      "PEM_PRIVATE_KEY",
			Value:      input[start:end],
			Risk:       RiskCritical,
			Confidence: 1.0,
			Source:     SourceDeterministic,
		})
		i = end
	}
	return findings
}

func detectTokenAndAssignmentSecrets(input string, enableHighEntropy bool, minEntropyLen int, minEntropy float64) []Finding {
	var findings []Finding
	for i := 0; i < len(input); {
		if !isTokenWordByte(input[i]) {
			i++
			continue
		}
		start := i
		for i < len(input) && isTokenWordByte(input[i]) {
			i++
		}
		atom := input[start:i]

		// 1. Known API key prefixes & JWTs (matching internal/provider/redact/sanitize.go).
		if cat, label, risk := classifyKnownToken(atom); cat != "" {
			trimmed := strings.TrimRight(atom, ".")
			findings = append(findings, Finding{
				Start:      start,
				End:        start + len(trimmed),
				Category:   cat,
				Label:      label,
				Value:      trimmed,
				Risk:       risk,
				Confidence: 1.0,
				Source:     SourceDeterministic,
			})
		} else if enableHighEntropy && isHighEntropyCandidate(input, start, i, minEntropyLen, minEntropy) {
			trimmed := strings.TrimRight(atom, ".")
			findings = append(findings, Finding{
				Start:      start,
				End:        start + len(trimmed),
				Category:   CategorySecret,
				Label:      "HIGH_ENTROPY_SECRET",
				Value:      trimmed,
				Risk:       RiskHigh,
				Confidence: 0.85,
				Source:     SourceDeterministic,
			})
		}

		// 2. Bearer / Basic auth tokens (capture only the credential value).
		if strings.EqualFold(atom, "Bearer") || strings.EqualFold(atom, "Basic") {
			at := skipHorizontalSpace(input, i)
			end := scanValueEnd(input, at)
			if at > i && end-at >= 8 && !strings.HasPrefix(input[at:end], "{{") {
				findings = append(findings, Finding{
					Start:      at,
					End:        end,
					Category:   CategoryBearerToken,
					Label:      strings.ToUpper(atom) + "_TOKEN",
					Value:      input[at:end],
					Risk:       RiskHigh,
					Confidence: 0.98,
					Source:     SourceDeterministic,
				})
			}
		}

		// 3. Named credential assignments (JSON, env, shell, headers).
		if isCredentialFieldName(atom) {
			at := i
			if start > 0 && (input[start-1] == '"' || input[start-1] == '\'') && at < len(input) && input[at] == input[start-1] {
				at++
			}
			at = skipHorizontalSpace(input, at)
			if at < len(input) && (input[at] == ':' || input[at] == '=') {
				at = skipHorizontalSpace(input, at+1)
				valStart, valEnd := extractAssignedValue(input, at)
				if valEnd-valStart >= 6 {
					val := input[valStart:valEnd]
					if !strings.HasPrefix(val, "{{") && !strings.HasPrefix(val, "[REDACTED") && !isBenignPlaceholderWord(val) {
						findings = append(findings, Finding{
							Start:      valStart,
							End:        valEnd,
							Category:   CategorySecret,
							Label:      "CREDENTIAL_ASSIGNMENT",
							Value:      val,
							Risk:       RiskHigh,
							Confidence: 0.92,
							Source:     SourceDeterministic,
						})
					}
				}
			}
		}

		// 4. URL userinfo credentials (scheme://user:pass@host).
		if strings.HasPrefix(input[i:], "://") {
			at := i + 3
			end := at
			for end < len(input) && !strings.ContainsRune("/\r\n\t ?#\"'<>}", rune(input[end])) {
				end++
			}
			if sep := strings.LastIndexByte(input[at:end], '@'); sep >= 0 && strings.Contains(input[at:at+sep], ":") {
				findings = append(findings, Finding{
					Start:      at,
					End:        at + sep,
					Category:   CategorySecret,
					Label:      "URL_USERINFO_SECRET",
					Value:      input[at : at+sep],
					Risk:       RiskHigh,
					Confidence: 0.98,
					Source:     SourceDeterministic,
				})
			}
		}
	}
	return findings
}

func classifyKnownToken(token string) (EntityCategory, string, RiskLevel) {
	token = strings.TrimRight(token, ".")
	if (strings.HasPrefix(token, "sk-") || strings.HasPrefix(token, "pk-") || strings.HasPrefix(token, "rk-")) && len(token) >= 19 {
		return CategoryAPIKey, "API_KEY", RiskHigh
	}
	if strings.HasPrefix(token, "AKIA") && len(token) == 20 && isUpperAlphaNum(token) {
		return CategoryAPIKey, "AWS_ACCESS_KEY", RiskHigh
	}
	if strings.HasPrefix(token, "LTAI") && len(token) >= 16 && len(token) <= 28 && isAlphaNumStr(token) {
		return CategoryAPIKey, "ALIBABA_ACCESS_KEY", RiskHigh
	}
	if strings.HasPrefix(token, "AKID") && len(token) == 36 && isAlphaNumStr(token) {
		return CategoryAPIKey, "TENCENT_SECRET_ID", RiskHigh
	}
	if strings.HasPrefix(token, "AIza") && len(token) == 39 {
		return CategoryAPIKey, "GOOGLE_API_KEY", RiskHigh
	}
	if strings.HasPrefix(token, "github_pat_") && len(token) >= 24 {
		return CategoryAPIKey, "GITHUB_PAT", RiskHigh
	}
	for _, prefix := range []string{"ghp_", "gho_", "ghu_", "ghs_", "ghr_"} {
		if strings.HasPrefix(token, prefix) && len(token) >= 24 {
			return CategoryAPIKey, "GITHUB_TOKEN", RiskHigh
		}
	}
	if strings.HasPrefix(token, "glpat-") && len(token) >= 26 {
		return CategoryAPIKey, "GITLAB_TOKEN", RiskHigh
	}
	for _, prefix := range []string{"xoxb-", "xoxp-", "xoxo-", "xoxr-", "xoxa-", "xoxs-", "xoxe-", "xapp-"} {
		if strings.HasPrefix(token, prefix) && len(token) >= 15 {
			return CategoryAPIKey, "SLACK_TOKEN", RiskHigh
		}
	}
	if (strings.HasPrefix(token, "sk_live_") || strings.HasPrefix(token, "rk_live_")) && len(token) >= 24 {
		return CategoryAPIKey, "STRIPE_LIVE_KEY", RiskHigh
	}
	if parts := strings.Split(token, "."); len(parts) == 3 && strings.HasPrefix(parts[0], "ey") && len(parts[0]) >= 12 && len(parts[1]) >= 10 && len(parts[2]) >= 10 {
		return CategoryJWT, "JWT_TOKEN", RiskHigh
	}
	return "", "", ""
}

func isHighEntropyCandidate(input string, start, end int, minLen int, minEntropy float64) bool {
	token := strings.TrimRight(input[start:end], ".")
	if len(token) < minLen || len(token) > 256 {
		return false
	}
	// Skip URLs, file paths, UUIDs, and domain-like dotted names.
	if start > 0 && input[start-1] == '/' {
		return false
	}
	if end < len(input) && input[end] == '/' {
		return false
	}
	if strings.Count(token, ".") >= 2 {
		return false
	}
	if isUUIDShape(token) {
		return false
	}
	// Require at least 3 character classes (upper, lower, digit, symbol) or dense hex >= 32 chars.
	var hasUpper, hasLower, hasDigit, hasSym bool
	allHex := true
	for i := 0; i < len(token); i++ {
		c := token[i]
		switch {
		case c >= 'A' && c <= 'Z':
			hasUpper = true
			if c > 'F' {
				allHex = false
			}
		case c >= 'a' && c <= 'z':
			hasLower = true
			if c > 'f' {
				allHex = false
			}
		case c >= '0' && c <= '9':
			hasDigit = true
		default:
			hasSym = true
			allHex = false
		}
	}
	classes := 0
	if hasUpper {
		classes++
	}
	if hasLower {
		classes++
	}
	if hasDigit {
		classes++
	}
	if hasSym {
		classes++
	}
	if allHex && len(token) >= 32 && hasDigit && (hasLower || hasUpper) {
		return shannonEntropy(token) >= 3.3
	}
	if classes < 3 || !hasDigit {
		return false
	}
	return shannonEntropy(token) >= minEntropy
}

func shannonEntropy(s string) float64 {
	if len(s) == 0 {
		return 0
	}
	var counts [256]int
	for i := 0; i < len(s); i++ {
		counts[s[i]]++
	}
	n := float64(len(s))
	entropy := 0.0
	for _, c := range counts {
		if c == 0 {
			continue
		}
		p := float64(c) / n
		entropy -= p * math.Log2(p)
	}
	return entropy
}

func isUUIDShape(s string) bool {
	if len(s) != 36 {
		return false
	}
	return s[8] == '-' && s[13] == '-' && s[18] == '-' && s[23] == '-'
}

func detectInternalIPs(input string) []Finding {
	matches := ipv4Pattern.FindAllStringIndex(input, -1)
	if len(matches) == 0 {
		return nil
	}
	var findings []Finding
	for _, m := range matches {
		start, end := m[0], m[1]
		// Ensure it is not embedded inside a longer dotted version or identifier (e.g. v10.0.0.1 or 10.0.1.2.3),
		// while still matching an IP followed by a sentence-ending period ("reach 172.20.4.18.").
		if start > 0 && (isAlphaNum(input[start-1]) || input[start-1] == '.') {
			continue
		}
		if end < len(input) && (isAlphaNum(input[end]) || (input[end] == '.' && end+1 < len(input) && isAlphaNum(input[end+1]))) {
			continue
		}
		raw := input[start:end]
		ip := net.ParseIP(raw)
		if ip == nil {
			continue
		}
		v4 := ip.To4()
		if v4 == nil || !isPrivateOrCGNATIPv4(v4) {
			continue
		}
		findings = append(findings, Finding{
			Start:      start,
			End:        end,
			Category:   CategoryInternalIP,
			Label:      "RFC1918_INTERNAL_IP",
			Value:      raw,
			Risk:       RiskMedium,
			Confidence: 0.99,
			Source:     SourceDeterministic,
		})
	}
	return findings
}

func isPrivateOrCGNATIPv4(v4 net.IP) bool {
	if v4[0] == 10 {
		return true
	}
	if v4[0] == 172 && v4[1] >= 16 && v4[1] <= 31 {
		return true
	}
	if v4[0] == 192 && v4[1] == 168 {
		return true
	}
	// RFC 6598 / Tailscale CGNAT space (100.64.0.0/10).
	if v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127 {
		return true
	}
	return false
}

func detectEmails(input string) []Finding {
	matches := emailPattern.FindAllStringIndex(input, -1)
	if len(matches) == 0 {
		return nil
	}
	findings := make([]Finding, 0, len(matches))
	for _, m := range matches {
		raw := input[m[0]:m[1]]
		findings = append(findings, Finding{
			Start:      m[0],
			End:        m[1],
			Category:   CategoryEmail,
			Label:      "EMAIL_ADDRESS",
			Value:      raw,
			Risk:       RiskMedium,
			Confidence: 0.97,
			Source:     SourceDeterministic,
		})
	}
	return findings
}

func detectCreditCards(input string) []Finding {
	matches := creditCardPattern.FindAllStringIndex(input, -1)
	if len(matches) == 0 {
		return nil
	}
	var findings []Finding
	for _, m := range matches {
		start, end := m[0], m[1]
		if start > 0 && isDigit(input[start-1]) {
			continue
		}
		if end < len(input) && isDigit(input[end]) {
			continue
		}
		raw := input[start:end]
		digits := extractDigits(raw)
		if len(digits) < 13 || len(digits) > 19 {
			continue
		}
		if !passesLuhn(digits) {
			continue
		}
		findings = append(findings, Finding{
			Start:      start,
			End:        end,
			Category:   CategoryCreditCard,
			Label:      "CREDIT_CARD_NUMBER",
			Value:      raw,
			Risk:       RiskHigh,
			Confidence: 0.99,
			Source:     SourceDeterministic,
		})
	}
	return findings
}

func passesLuhn(digits string) bool {
	if len(digits) < 13 {
		return false
	}
	allSame := true
	for i := 1; i < len(digits); i++ {
		if digits[i] != digits[0] {
			allSame = false
			break
		}
	}
	if allSame {
		return false
	}
	sum := 0
	double := false
	for i := len(digits) - 1; i >= 0; i-- {
		d := int(digits[i] - '0')
		if double {
			d *= 2
			if d > 9 {
				d -= 9
			}
		}
		sum += d
		double = !double
	}
	return sum%10 == 0
}

func detectSSNs(input string) []Finding {
	matches := ssnPattern.FindAllStringSubmatchIndex(input, -1)
	if len(matches) == 0 {
		return nil
	}
	var findings []Finding
	for _, m := range matches {
		start, end := m[0], m[1]
		if start > 0 && (input[start-1] == '-' || isAlphaNum(input[start-1])) {
			continue
		}
		if end < len(input) && (input[end] == '-' || isAlphaNum(input[end])) {
			continue
		}
		area := input[m[2]:m[3]]
		group := input[m[4]:m[5]]
		serial := input[m[6]:m[7]]
		if area == "000" || area == "666" || area[0] == '9' || group == "00" || serial == "0000" {
			continue
		}
		findings = append(findings, Finding{
			Start:      start,
			End:        end,
			Category:   CategorySSN,
			Label:      "US_SSN",
			Value:      input[start:end],
			Risk:       RiskHigh,
			Confidence: 0.96,
			Source:     SourceDeterministic,
		})
	}
	return findings
}

func detectCNResidentIDs(input string) []Finding {
	matches := cnResidentIDPattern.FindAllStringIndex(input, -1)
	if len(matches) == 0 {
		return nil
	}
	var findings []Finding
	for _, m := range matches {
		start, end := m[0], m[1]
		if start > 0 && (isAlphaNum(input[start-1]) || input[start-1] == '-') {
			continue
		}
		if end < len(input) && (isAlphaNum(input[end]) || input[end] == '-') {
			continue
		}
		raw := input[start:end]
		if !isValidCNResidentID(raw) {
			continue
		}
		findings = append(findings, Finding{
			Start:      start,
			End:        end,
			Category:   CategorySSN,
			Label:      "CN_RESIDENT_ID",
			Value:      raw,
			Risk:       RiskHigh,
			Confidence: 0.98,
			Source:     SourceDeterministic,
		})
	}
	return findings
}

var cnIDWeights = [17]int{7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2}

const cnIDCheckChars = "10X98765432"

func isValidCNResidentID(id string) bool {
	if len(id) != 18 {
		return false
	}
	sum := 0
	for i := 0; i < 17; i++ {
		if !isDigit(id[i]) {
			return false
		}
		sum += int(id[i]-'0') * cnIDWeights[i]
	}
	year := int(id[6]-'0')*1000 + int(id[7]-'0')*100 + int(id[8]-'0')*10 + int(id[9]-'0')
	month := int(id[10]-'0')*10 + int(id[11]-'0')
	day := int(id[12]-'0')*10 + int(id[13]-'0')
	dt := time.Date(year, time.Month(month), day, 0, 0, 0, 0, time.UTC)
	if dt.Year() != year || int(dt.Month()) != month || dt.Day() != day {
		return false
	}
	last := id[17]
	if last == 'x' {
		last = 'X'
	}
	return last == cnIDCheckChars[sum%11]
}

func detectPhones(input string) []Finding {
	var findings []Finding
	appendMatches := func(matches [][]int, minDigits, maxDigits int, label string) {
		for _, m := range matches {
			start, end := m[0], m[1]
			if start > 0 && (isAlphaNum(input[start-1]) || input[start-1] == '-') {
				continue
			}
			if start > 0 && input[start-1] == '.' && (start >= 2 && isAlphaNum(input[start-2])) {
				continue
			}
			if start > 0 && input[start-1] == '+' && input[start] != '+' {
				continue
			}
			if end < len(input) && (isAlphaNum(input[end]) || input[end] == '-') {
				continue
			}
			if end < len(input) && input[end] == '.' && (end+1 < len(input) && isAlphaNum(input[end+1])) {
				continue
			}
			raw := input[start:end]
			digits := extractDigits(raw)
			if len(digits) < minDigits || len(digits) > maxDigits {
				continue
			}
			// Reject dotted IPv4 lookalikes.
			if strings.Count(raw, ".") >= 3 {
				continue
			}
			findings = append(findings, Finding{
				Start:      start,
				End:        end,
				Category:   CategoryPhone,
				Label:      label,
				Value:      raw,
				Risk:       RiskMedium,
				Confidence: 0.90,
				Source:     SourceDeterministic,
			})
		}
	}
	appendMatches(phonePattern.FindAllStringIndex(input, -1), 10, 15, "PHONE_NUMBER")
	appendMatches(cnMobilePattern.FindAllStringIndex(input, -1), 11, 13, "CN_MOBILE_NUMBER")
	return findings
}

func detectGlossary(input string, entries []GlossaryEntry) []Finding {
	if len(entries) == 0 {
		return nil
	}
	lowerInput := strings.ToLower(input)
	// Byte offsets from strings.ToLower only align 1:1 when byte lengths match.
	lowerSafe := len(lowerInput) == len(input)
	var findings []Finding
	for _, entry := range entries {
		term := strings.TrimSpace(entry.Term)
		if len(term) < 2 {
			continue
		}
		haystack := input
		needle := term
		if !entry.CaseSensitive && lowerSafe {
			lowerTerm := strings.ToLower(term)
			if len(lowerTerm) == len(term) {
				haystack = lowerInput
				needle = lowerTerm
			}
		}
		cat := entry.Category
		if cat == "" {
			cat = CategoryCustomTerm
		}
		risk := entry.Risk
		if risk == "" {
			risk = RiskMedium
		}

		offset := 0
		for offset < len(haystack) {
			idx := strings.Index(haystack[offset:], needle)
			if idx < 0 {
				break
			}
			start := offset + idx
			end := start + len(needle)
			offset = end
			if entry.WholeWord {
				if start > 0 && isAlphaNum(input[start-1]) {
					continue
				}
				if end < len(input) && isAlphaNum(input[end]) {
					continue
				}
			}
			findings = append(findings, Finding{
				Start:      start,
				End:        end,
				Category:   cat,
				Label:      "GLOSSARY_" + string(cat),
				Value:      input[start:end],
				Risk:       risk,
				Confidence: 1.0,
				Source:     SourceGlossary,
			})
		}
	}
	return findings
}

func isTokenWordByte(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.'
}

func isAlphaNum(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
}

func isDigit(c byte) bool {
	return c >= '0' && c <= '9'
}

func isAlphaNumStr(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !isAlphaNum(s[i]) {
			return false
		}
	}
	return true
}

func isUpperAlphaNum(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) {
			return false
		}
	}
	return true
}

func extractDigits(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if isDigit(s[i]) {
			b.WriteByte(s[i])
		}
	}
	return b.String()
}

func skipHorizontalSpace(s string, at int) int {
	for at < len(s) && (s[at] == ' ' || s[at] == '\t') {
		at++
	}
	return at
}

func scanValueEnd(s string, at int) int {
	for at < len(s) && !strings.ContainsRune(" \t\r\n,;\"'<>)}]", rune(s[at])) {
		at++
	}
	return at
}

func extractAssignedValue(input string, at int) (int, int) {
	if at >= len(input) {
		return at, at
	}
	if input[at] == '"' || input[at] == '\'' {
		quote := input[at]
		start := at + 1
		end := start
		for end < len(input) && input[end] != quote {
			if input[end] == '\\' && end+1 < len(input) {
				end++
			}
			end++
		}
		return start, end
	}
	return at, scanValueEnd(input, at)
}

func isCredentialFieldName(name string) bool {
	norm := strings.ToLower(strings.NewReplacer("-", "_", ".", "_").Replace(name))
	switch norm {
	case "password", "passwd", "secret", "api_key", "apikey", "access_token", "auth_token", "refresh_token", "client_secret", "private_key", "database_url", "db_url", "redis_url":
		return true
	}
	for _, suffix := range []string{"_api_key", "_apikey", "_secret", "_secret_key", "_secret_access_key", "_access_key", "_access_token", "_auth_token", "_refresh_token", "_password", "_private_key"} {
		if strings.HasSuffix("_"+norm, suffix) {
			return true
		}
	}
	return false
}

func isBenignPlaceholderWord(val string) bool {
	lower := strings.ToLower(strings.TrimSpace(val))
	switch lower {
	case "true", "false", "null", "none", "undefined", "empty", "required", "optional":
		return true
	}
	return false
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
