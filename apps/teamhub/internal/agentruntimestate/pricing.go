package agentruntimestate

import (
	"math"
	"regexp"
	"strings"
)

// CloudPricingCatalogVersion identifies the versioned reference cloud pricing
// table shared across TeamHub usage rollups and Node Services savings estimates.
const CloudPricingCatalogVersion = "2026-12-v1"

// modelPricingRates holds per-million-token USD rates for cloud cost estimation
// and local-inference counterfactual savings calculation.
type modelPricingRates struct {
	inputPerMillion      float64
	cacheReadPerMillion  float64
	cacheWritePerMillion float64
	outputPerMillion     float64
}

// CloudPricingMatch records the resolved pricing rates for a model along with
// whether an explicit catalog rule matched (Matched == false means a safe
// fallback estimate was applied).
type CloudPricingMatch struct {
	CatalogModelID string
	Rates          modelPricingRates
	Matched        bool
}

// Baseline counterfactual rate (Claude Sonnet 4 class) used when estimating USD
// saved by local inference runs or when an unknown cloud model falls back.
var defaultLocalCounterfactualPricing = modelPricingRates{
	inputPerMillion:      3.00,
	cacheReadPerMillion:  0.30,
	cacheWritePerMillion: 3.75,
	outputPerMillion:     15.00,
}

type cloudPricingRule struct {
	catalogModelID string
	prefixes       []string
	rates          modelPricingRates
}

// Ordered from most-specific to broadest prefix so mini/flash/haiku variants
// always match before their flagship family prefixes. Keep rates aligned with
// DEFAULT_CLOUD_PRICING_TABLE in apps/node-services/src/hybrid-router/savings-ledger.ts.
var cloudPricingRules = []cloudPricingRule{
	// Anthropic Claude 4 family (explicit cache read & 1.25x cache write pricing).
	{
		catalogModelID: "claude-opus-4-1",
		prefixes:       []string{"claude-opus-4", "claude-4-opus", "claude-opus"},
		rates:          modelPricingRates{inputPerMillion: 15.0, cacheReadPerMillion: 1.5, cacheWritePerMillion: 18.75, outputPerMillion: 75.0},
	},
	{
		catalogModelID: "claude-sonnet-4-5",
		prefixes:       []string{"claude-sonnet-4", "claude-4-sonnet", "claude-sonnet"},
		rates:          modelPricingRates{inputPerMillion: 3.0, cacheReadPerMillion: 0.30, cacheWritePerMillion: 3.75, outputPerMillion: 15.0},
	},
	{
		catalogModelID: "claude-haiku-4-5",
		prefixes:       []string{"claude-haiku-4", "claude-4-haiku", "claude-haiku"},
		rates:          modelPricingRates{inputPerMillion: 0.80, cacheReadPerMillion: 0.08, cacheWritePerMillion: 1.00, outputPerMillion: 4.0},
	},
	// OpenAI GPT-5 / GPT-4.1 / GPT-4o / o3 / o4-mini families.
	{
		catalogModelID: "gpt-5-mini",
		prefixes:       []string{"gpt-5-mini", "gpt-5-nano"},
		rates:          modelPricingRates{inputPerMillion: 0.40, cacheReadPerMillion: 0.10, cacheWritePerMillion: 0.40, outputPerMillion: 1.60},
	},
	{
		catalogModelID: "gpt-5",
		prefixes:       []string{"gpt-5", "codex-"},
		rates:          modelPricingRates{inputPerMillion: 2.50, cacheReadPerMillion: 0.25, cacheWritePerMillion: 2.50, outputPerMillion: 10.0},
	},
	{
		catalogModelID: "gpt-4.1-mini",
		prefixes:       []string{"gpt-4-1-mini", "gpt-4-1-nano", "gpt-4.1-mini", "gpt-4.1-nano"},
		rates:          modelPricingRates{inputPerMillion: 0.40, cacheReadPerMillion: 0.10, cacheWritePerMillion: 0.40, outputPerMillion: 1.60},
	},
	{
		catalogModelID: "gpt-4.1",
		prefixes:       []string{"gpt-4-1", "gpt-4.1"},
		rates:          modelPricingRates{inputPerMillion: 2.00, cacheReadPerMillion: 0.50, cacheWritePerMillion: 2.00, outputPerMillion: 8.00},
	},
	{
		catalogModelID: "gpt-4o-mini",
		prefixes:       []string{"gpt-4o-mini"},
		rates:          modelPricingRates{inputPerMillion: 0.15, cacheReadPerMillion: 0.075, cacheWritePerMillion: 0.15, outputPerMillion: 0.60},
	},
	{
		catalogModelID: "gpt-4o",
		prefixes:       []string{"gpt-4o"},
		rates:          modelPricingRates{inputPerMillion: 2.50, cacheReadPerMillion: 1.25, cacheWritePerMillion: 2.50, outputPerMillion: 10.0},
	},
	{
		catalogModelID: "o4-mini",
		prefixes:       []string{"o4-mini", "o3-mini"},
		rates:          modelPricingRates{inputPerMillion: 1.10, cacheReadPerMillion: 0.275, cacheWritePerMillion: 1.10, outputPerMillion: 4.40},
	},
	{
		catalogModelID: "o3",
		prefixes:       []string{"o3"},
		rates:          modelPricingRates{inputPerMillion: 2.00, cacheReadPerMillion: 0.50, cacheWritePerMillion: 2.00, outputPerMillion: 8.00},
	},
	// Google Gemini 2.5 / 3 / 4 families.
	{
		catalogModelID: "gemini-2.5-flash",
		prefixes:       []string{"gemini-2-5-flash", "gemini-2.5-flash", "gemini-3-flash", "gemini-4-flash"},
		rates:          modelPricingRates{inputPerMillion: 0.30, cacheReadPerMillion: 0.075, cacheWritePerMillion: 0.30, outputPerMillion: 2.50},
	},
	{
		catalogModelID: "gemini-4-pro",
		prefixes:       []string{"gemini-4"},
		rates:          modelPricingRates{inputPerMillion: 2.50, cacheReadPerMillion: 0.625, cacheWritePerMillion: 2.50, outputPerMillion: 15.0},
	},
	{
		catalogModelID: "gemini-3-pro",
		prefixes:       []string{"gemini-3"},
		rates:          modelPricingRates{inputPerMillion: 2.00, cacheReadPerMillion: 0.50, cacheWritePerMillion: 2.00, outputPerMillion: 12.0},
	},
	{
		catalogModelID: "gemini-2.5-pro",
		prefixes:       []string{"gemini-2-5", "gemini-2.5"},
		rates:          modelPricingRates{inputPerMillion: 1.25, cacheReadPerMillion: 0.3125, cacheWritePerMillion: 1.25, outputPerMillion: 10.0},
	},
	// DeepSeek V3 / R1 / Chat / Reasoner families.
	{
		catalogModelID: "deepseek-reasoner",
		prefixes:       []string{"deepseek-reasoner", "deepseek-r1"},
		rates:          modelPricingRates{inputPerMillion: 0.55, cacheReadPerMillion: 0.14, cacheWritePerMillion: 0.55, outputPerMillion: 2.19},
	},
	{
		catalogModelID: "deepseek-chat",
		prefixes:       []string{"deepseek-chat", "deepseek-v3"},
		rates:          modelPricingRates{inputPerMillion: 0.27, cacheReadPerMillion: 0.07, cacheWritePerMillion: 0.27, outputPerMillion: 1.10},
	},
	// Qwen 3 / 4 / Max / Plus families.
	{
		catalogModelID: "qwen-max",
		prefixes:       []string{"qwen-max", "qwen4"},
		rates:          modelPricingRates{inputPerMillion: 1.60, cacheReadPerMillion: 0.40, cacheWritePerMillion: 1.60, outputPerMillion: 6.40},
	},
	{
		catalogModelID: "qwen-plus",
		prefixes:       []string{"qwen-plus", "qwen3"},
		rates:          modelPricingRates{inputPerMillion: 0.40, cacheReadPerMillion: 0.10, cacheWritePerMillion: 0.40, outputPerMillion: 1.20},
	},
}

var (
	pricingContextSuffixPattern = regexp.MustCompile(`\[[0-9]+[kmg]\]$`)
	pricingDateSuffixPattern    = regexp.MustCompile(`-(?:20\d{2}-?\d{2}-?\d{2}|latest)$`)
	pricingNamespacePrefixes    = map[string]struct{}{
		"anthropic":         {},
		"openai":            {},
		"google":            {},
		"gemini":            {},
		"deepseek":          {},
		"deepseek-official": {},
		"dsh":               {},
		"qwen":              {},
		"alibaba":           {},
		"dashscope":         {},
		"bedrock":           {},
		"vertex":            {},
		"openrouter":        {},
		"azure":             {},
		"cursor":            {},
		"opencode":          {},
		"hermes":            {},
		"pi":                {},
		"antigravity":       {},
		"models":            {},
	}
)

// NormalizePricingModelID canonicalizes a provider-qualified or versioned model
// identifier into a lowercase hyphenated stem suitable for prefix matching.
func NormalizePricingModelID(rawModel string) string {
	trimmed := strings.ToLower(strings.TrimSpace(rawModel))
	if trimmed == "" {
		return ""
	}
	// Strip gateway/provider namespace prefixes (e.g. extgw-magpie/anthropic/...).
	if idx := strings.LastIndex(trimmed, "/"); idx >= 0 && idx+1 < len(trimmed) {
		trimmed = trimmed[idx+1:]
	}
	if idx := strings.Index(trimmed, ":"); idx > 0 && idx+1 < len(trimmed) {
		if _, isNamespace := pricingNamespacePrefixes[trimmed[:idx]]; isNamespace {
			trimmed = trimmed[idx+1:]
		}
	}
	if idx := strings.Index(trimmed, ":"); idx > 0 {
		trimmed = trimmed[:idx]
	}
	trimmed = pricingContextSuffixPattern.ReplaceAllString(trimmed, "")
	trimmed = strings.ReplaceAll(trimmed, "_", "-")
	trimmed = pricingDateSuffixPattern.ReplaceAllString(trimmed, "")
	return strings.TrimSpace(trimmed)
}

func hyphenateVersionDots(model string) string {
	return strings.ReplaceAll(model, ".", "-")
}

// ResolveCloudPricing matches (provider, model) against the versioned reference
// cloud pricing catalog, returning Matched=false when a safe fallback rate was
// used because no explicit rule matched.
func ResolveCloudPricing(provider, model string) CloudPricingMatch {
	normalized := NormalizePricingModelID(model)
	hyphenated := hyphenateVersionDots(normalized)
	if normalized != "" {
		// Handle generic gemini flash variants (e.g. gemini-2.5-flash-lite).
		if strings.Contains(normalized, "gemini") && strings.Contains(normalized, "flash") {
			return CloudPricingMatch{
				CatalogModelID: "gemini-2.5-flash",
				Rates:          modelPricingRates{inputPerMillion: 0.30, cacheReadPerMillion: 0.075, cacheWritePerMillion: 0.30, outputPerMillion: 2.50},
				Matched:        true,
			}
		}
		for _, rule := range cloudPricingRules {
			for _, prefix := range rule.prefixes {
				if strings.HasPrefix(normalized, prefix) || strings.HasPrefix(hyphenated, prefix) {
					return CloudPricingMatch{
						CatalogModelID: rule.catalogModelID,
						Rates:          rule.rates,
						Matched:        true,
					}
				}
			}
		}
		// Secondary contains checks for provider-wrapped names like "anthropic-claude-sonnet-4".
		for _, rule := range cloudPricingRules {
			for _, prefix := range rule.prefixes {
				if len(prefix) >= 4 && (strings.Contains(normalized, prefix) || strings.Contains(hyphenated, prefix)) {
					return CloudPricingMatch{
						CatalogModelID: rule.catalogModelID,
						Rates:          rule.rates,
						Matched:        true,
					}
				}
			}
		}
	}

	// Provider-level fallback when model ID is unrecognized; explicitly marked
	// Matched=false so callers know the estimate used a fallback rate.
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "anthropic":
		return CloudPricingMatch{CatalogModelID: "claude-sonnet-4-5", Rates: defaultLocalCounterfactualPricing, Matched: false}
	case "openai":
		return CloudPricingMatch{
			CatalogModelID: "gpt-4.1",
			Rates:          modelPricingRates{inputPerMillion: 2.00, cacheReadPerMillion: 0.50, cacheWritePerMillion: 2.00, outputPerMillion: 8.00},
			Matched:        false,
		}
	case "gemini", "antigravity":
		return CloudPricingMatch{
			CatalogModelID: "gemini-2.5-pro",
			Rates:          modelPricingRates{inputPerMillion: 1.25, cacheReadPerMillion: 0.3125, cacheWritePerMillion: 1.25, outputPerMillion: 10.0},
			Matched:        false,
		}
	default:
		return CloudPricingMatch{CatalogModelID: "claude-sonnet-4-5", Rates: defaultLocalCounterfactualPricing, Matched: false}
	}
}

func pricingForUsageModel(provider, model string) modelPricingRates {
	return ResolveCloudPricing(provider, model).Rates
}

func estimateTokenCostBreakdownUSD(rates modelPricingRates, input, cacheRead, cacheWrite, output int64) (totalUSD, cachedUSD, uncachedUSD float64) {
	const perMillion = 1_000_000.0
	cached := (float64(max(cacheRead, 0))*rates.cacheReadPerMillion +
		float64(max(cacheWrite, 0))*rates.cacheWritePerMillion) / perMillion
	uncached := (float64(max(input, 0))*rates.inputPerMillion +
		float64(max(output, 0))*rates.outputPerMillion) / perMillion
	if math.IsNaN(cached) || math.IsInf(cached, 0) || cached < 0 {
		cached = 0
	}
	if math.IsNaN(uncached) || math.IsInf(uncached, 0) || uncached < 0 {
		uncached = 0
	}
	total := cached + uncached
	if math.IsNaN(total) || math.IsInf(total, 0) || total < 0 {
		return 0, 0, 0
	}
	return total, cached, uncached
}

func estimateTokenCostUSD(rates modelPricingRates, input, cacheRead, cacheWrite, output int64) float64 {
	total, _, _ := estimateTokenCostBreakdownUSD(rates, input, cacheRead, cacheWrite, output)
	return total
}

func estimateTokenCostMicroUSD(rates modelPricingRates, input, cacheRead, cacheWrite, output int64) int64 {
	usd := estimateTokenCostUSD(rates, input, cacheRead, cacheWrite, output)
	micro := math.Round(usd * 1_000_000.0)
	if math.IsNaN(micro) || math.IsInf(micro, 0) || micro <= 0 {
		return 0
	}
	return int64(micro)
}
