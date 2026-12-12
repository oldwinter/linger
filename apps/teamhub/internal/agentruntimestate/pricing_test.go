package agentruntimestate

import (
	"math"
	"testing"
)

func TestResolveCloudPricingExpandedCatalog(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name        string
		provider    string
		model       string
		wantCatalog string
		wantMatched bool
		wantInput   float64
		wantCacheRd float64
		wantCacheWr float64
		wantOutput  float64
	}{
		{
			name:        "anthropic claude sonnet 4.6 with 1m suffix",
			provider:    "anthropic",
			model:       "anthropic/claude-sonnet-4-6[1m]",
			wantCatalog: "claude-sonnet-4-5",
			wantMatched: true,
			wantInput:   3.0,
			wantCacheRd: 0.30,
			wantCacheWr: 3.75,
			wantOutput:  15.0,
		},
		{
			name:        "anthropic claude opus 4.5 dated",
			provider:    "anthropic",
			model:       "claude-opus-4-5-20251101",
			wantCatalog: "claude-opus-4-1",
			wantMatched: true,
			wantInput:   15.0,
			wantCacheRd: 1.5,
			wantCacheWr: 18.75,
			wantOutput:  75.0,
		},
		{
			name:        "anthropic claude haiku 4.5",
			provider:    "anthropic",
			model:       "claude-haiku-4.5",
			wantCatalog: "claude-haiku-4-5",
			wantMatched: true,
			wantInput:   0.80,
			wantCacheRd: 0.08,
			wantCacheWr: 1.0,
			wantOutput:  4.0,
		},
		{
			name:        "openai gpt-5",
			provider:    "openai",
			model:       "openai/gpt-5-2026-01-15",
			wantCatalog: "gpt-5",
			wantMatched: true,
			wantInput:   2.50,
			wantCacheRd: 0.25,
			wantCacheWr: 2.50,
			wantOutput:  10.0,
		},
		{
			name:        "openai o4-mini",
			provider:    "openai",
			model:       "o4-mini",
			wantCatalog: "o4-mini",
			wantMatched: true,
			wantInput:   1.10,
			wantCacheRd: 0.275,
			wantCacheWr: 1.10,
			wantOutput:  4.40,
		},
		{
			name:        "google gemini 2.5 pro",
			provider:    "gemini",
			model:       "gemini-2.5-pro",
			wantCatalog: "gemini-2.5-pro",
			wantMatched: true,
			wantInput:   1.25,
			wantCacheRd: 0.3125,
			wantCacheWr: 1.25,
			wantOutput:  10.0,
		},
		{
			name:        "google gemini 3 flash",
			provider:    "gemini",
			model:       "gemini-3-flash-preview",
			wantCatalog: "gemini-2.5-flash",
			wantMatched: true,
			wantInput:   0.30,
			wantCacheRd: 0.075,
			wantCacheWr: 0.30,
			wantOutput:  2.50,
		},
		{
			name:        "google gemini 4 pro",
			provider:    "antigravity",
			model:       "gemini-4-pro",
			wantCatalog: "gemini-4-pro",
			wantMatched: true,
			wantInput:   2.50,
			wantCacheRd: 0.625,
			wantCacheWr: 2.50,
			wantOutput:  15.0,
		},
		{
			name:        "deepseek reasoner r1",
			provider:    "deepseek",
			model:       "deepseek/deepseek-r1-0528",
			wantCatalog: "deepseek-reasoner",
			wantMatched: true,
			wantInput:   0.55,
			wantCacheRd: 0.14,
			wantCacheWr: 0.55,
			wantOutput:  2.19,
		},
		{
			name:        "deepseek v3 chat",
			provider:    "deepseek",
			model:       "deepseek-v3.2",
			wantCatalog: "deepseek-chat",
			wantMatched: true,
			wantInput:   0.27,
			wantCacheRd: 0.07,
			wantCacheWr: 0.27,
			wantOutput:  1.10,
		},
		{
			name:        "qwen3 plus",
			provider:    "qwen",
			model:       "extgw-magpie/qwen/qwen3-coder-plus",
			wantCatalog: "qwen-plus",
			wantMatched: true,
			wantInput:   0.40,
			wantCacheRd: 0.10,
			wantCacheWr: 0.40,
			wantOutput:  1.20,
		},
		{
			name:        "qwen4 max",
			provider:    "qwen",
			model:       "qwen4-max",
			wantCatalog: "qwen-max",
			wantMatched: true,
			wantInput:   1.60,
			wantCacheRd: 0.40,
			wantCacheWr: 1.60,
			wantOutput:  6.40,
		},
		{
			name:        "unknown model falls back safely and flags unmatched",
			provider:    "custom",
			model:       "mystery-model-9000",
			wantCatalog: "claude-sonnet-4-5",
			wantMatched: false,
			wantInput:   3.0,
			wantCacheRd: 0.30,
			wantCacheWr: 3.75,
			wantOutput:  15.0,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := ResolveCloudPricing(tc.provider, tc.model)
			if got.CatalogModelID != tc.wantCatalog || got.Matched != tc.wantMatched {
				t.Fatalf("ResolveCloudPricing(%q,%q) = (%q, matched=%v), want (%q, matched=%v)",
					tc.provider, tc.model, got.CatalogModelID, got.Matched, tc.wantCatalog, tc.wantMatched)
			}
			if got.Rates.inputPerMillion != tc.wantInput ||
				got.Rates.cacheReadPerMillion != tc.wantCacheRd ||
				got.Rates.cacheWritePerMillion != tc.wantCacheWr ||
				got.Rates.outputPerMillion != tc.wantOutput {
				t.Fatalf("unexpected rates %+v", got.Rates)
			}
		})
	}
}

func TestEstimateTokenCostBreakdownAndMicroUSD(t *testing.T) {
	t.Parallel()

	sonnet := ResolveCloudPricing("anthropic", "claude-sonnet-4-6").Rates
	// 1M uncached input ($3) + 1M cache read ($0.30) + 1M cache write ($3.75) + 1M output ($15) = $22.05
	total, cached, uncached := estimateTokenCostBreakdownUSD(sonnet, 1_000_000, 1_000_000, 1_000_000, 1_000_000)
	if math.Abs(cached-4.05) > 1e-9 || math.Abs(uncached-18.0) > 1e-9 || math.Abs(total-22.05) > 1e-9 {
		t.Fatalf("breakdown = (total=%.6f cached=%.6f uncached=%.6f), want (22.05, 4.05, 18.00)", total, cached, uncached)
	}
	if micro := estimateTokenCostMicroUSD(sonnet, 1_000_000, 1_000_000, 1_000_000, 1_000_000); micro != 22_050_000 {
		t.Fatalf("microUSD = %d, want 22050000", micro)
	}
}
