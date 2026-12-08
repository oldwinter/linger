package provider

import (
	"regexp"
	"strings"
)

// Antigravity quota model buckets aligned with Orca's quota isolation rules.
const (
	AntigravityQuotaBucketGemini = "gemini"
	AntigravityQuotaBucket3P     = "3p"
	AntigravityQuotaBucketAll    = "all"
)

var (
	antigravityGeminiBucketPattern = regexp.MustCompile(`(?i)^(?:(?:google/)?(?:gemini|gemma)-|tab_)`)
	antigravity3PBucketPattern     = regexp.MustCompile(`(?i)^(?:anthropic/|openai/)?(?:claude-|gpt-|o[134](?:-|$))`)
)

// AntigravityModelBucket classifies an Antigravity model ID into its quota
// bucket (`gemini`, `3p`, or `all`). First-party Gemini/Gemma/tab models map to
// `gemini`, third-party Claude/GPT/o1/o3/o4 models map to `3p`, and empty,
// default, or unrecognized models fall back to `all`.
func AntigravityModelBucket(model string) string {
	trimmed := strings.TrimSpace(model)
	if trimmed == "" || strings.EqualFold(trimmed, "default") || strings.EqualFold(trimmed, antigravityDefaultModelID) {
		return AntigravityQuotaBucketAll
	}
	if antigravityGeminiBucketPattern.MatchString(trimmed) {
		return AntigravityQuotaBucketGemini
	}
	if antigravity3PBucketPattern.MatchString(trimmed) {
		return AntigravityQuotaBucket3P
	}
	return AntigravityQuotaBucketAll
}

// QuotaModelBucket returns the quota bucket for (runtime, model). Only
// Antigravity currently isolates quotas by model bucket; other runtimes return
// an empty string to represent whole-account cooldowns.
func QuotaModelBucket(runtime, model string) string {
	if !strings.EqualFold(strings.TrimSpace(runtime), "antigravity") {
		return ""
	}
	return AntigravityModelBucket(model)
}

func normalizeQuotaBucket(runtime, bucket string) string {
	if !strings.EqualFold(strings.TrimSpace(runtime), "antigravity") {
		return ""
	}
	switch strings.ToLower(strings.TrimSpace(bucket)) {
	case AntigravityQuotaBucketGemini:
		return AntigravityQuotaBucketGemini
	case AntigravityQuotaBucket3P:
		return AntigravityQuotaBucket3P
	default:
		return AntigravityQuotaBucketAll
	}
}
