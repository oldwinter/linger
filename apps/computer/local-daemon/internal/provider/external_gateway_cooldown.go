package provider

import (
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"log/slog"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

const (
	// MaxExternalGatewayQuotaBackoff caps local cooldown duration when an
	// Operation runs through an ExternalGateway (such as Magpie) so an
	// exhausted upstream route/pool does not lock out a multi-account gateway
	// for multi-day upstream windows while still stopping immediate retry
	// storms.
	MaxExternalGatewayQuotaBackoff = 15 * time.Minute

	externalGatewayScopeSegment = ":extgw:"
)

var externalGatewayTier1Runtimes = []string{"claude", "codex", "gemini", "opencode", "dsh", "pi"}

func clampExternalGatewayQuotaReset(candidate, now time.Time) time.Time {
	candidate = candidate.UTC()
	nowUTC := now.UTC()
	minReset := nowUTC.Add(MinQuotaBackoff)
	maxReset := nowUTC.Add(MaxExternalGatewayQuotaBackoff)
	if candidate.Before(minReset) {
		return minReset
	}
	if candidate.After(maxReset) {
		return maxReset
	}
	return candidate
}

func externalGatewayQuotaCooldownScopeKey(spec OperationSpec) string {
	if spec.ExternalGateway == nil {
		return ""
	}
	runtime := strings.ToLower(strings.TrimSpace(spec.Provider))
	if runtime == "" {
		return ""
	}
	gwID := strings.ToLower(strings.TrimSpace(cmp.Or(
		spec.ExternalGateway.ProviderID,
		spec.ExternalGateway.CodexProviderKey,
		"extgw",
	)))
	model := strings.ToLower(strings.TrimSpace(effectiveQuotaModel(spec)))
	modelTag := "default"
	if model != "" {
		sum := sha256.Sum256([]byte(model))
		modelTag = hex.EncodeToString(sum[:6])
	}
	return runtime + externalGatewayScopeSegment + gwID + ":model:" + modelTag
}

func effectiveQuotaDiagnostics(result Result) native.RuntimeFailureDiagnostics {
	diagnostics := result.Diagnostics
	if diagnostics.Code == "" && strings.EqualFold(strings.TrimSpace(result.FailureCode), "rate_limited") {
		diagnostics.Code = "rate_limited"
	}
	return diagnostics
}

// ClearExternalGatewayCooldowns removes all active external-gateway-scoped
// cooldown entries and advances non-Antigravity Tier 1 runtime generations so
// in-flight operations started before a gateway takeover/restore change cannot
// re-populate stale cooldowns.
func (t *QuotaCooldownTracker) ClearExternalGatewayCooldowns() int {
	if t == nil {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.generations == nil {
		t.generations = make(map[string]uint64)
	}
	bumped := make(map[string]struct{}, len(externalGatewayTier1Runtimes))
	for _, rt := range externalGatewayTier1Runtimes {
		t.generations[rt]++
		bumped[rt] = struct{}{}
	}
	removed := 0
	for key, entry := range t.entries {
		if !strings.Contains(key, externalGatewayScopeSegment) {
			continue
		}
		if rt := strings.ToLower(strings.TrimSpace(entry.runtime)); rt != "" && rt != "antigravity" {
			if _, ok := bumped[rt]; !ok {
				t.generations[rt]++
				bumped[rt] = struct{}{}
			}
		}
		delete(t.entries, key)
		removed++
	}
	return removed
}

func checkExternalGatewayQuotaCooldown(e Executor, spec OperationSpec) *Execution {
	if spec.ExternalGateway == nil || e.QuotaCooldown == nil {
		return nil
	}
	scopeKey := externalGatewayQuotaCooldownScopeKey(spec)
	if active, cooling := e.QuotaCooldown.Active(scopeKey); cooling {
		return buildQuotaCooldownBlockedExecution(e, spec, scopeKey, active)
	}
	return nil
}

func clearExternalGatewayQuotaCooldown(e Executor, spec OperationSpec, pinned pinnedOperationIdentity) {
	if spec.ExternalGateway == nil || e.QuotaCooldown == nil {
		return
	}
	scopeKey := externalGatewayQuotaCooldownScopeKey(spec)
	e.QuotaCooldown.ClearIfGeneration(scopeKey, spec.Provider, pinned.quotaGeneration)
}

func recordExternalGatewayQuotaCooldown(e Executor, spec OperationSpec, pinned pinnedOperationIdentity, result Result, event QuotaLimitEvent) {
	if spec.ExternalGateway == nil || e.QuotaCooldown == nil {
		return
	}
	scopeKey := externalGatewayQuotaCooldownScopeKey(spec)
	now := e.currentTime()
	boundedEvent := event
	boundedEvent.ResetsAt = clampExternalGatewayQuotaReset(event.ResetsAt, now)
	entered, active, applied := e.QuotaCooldown.RecordIfGeneration(scopeKey, boundedEvent, spec.Provider, pinned.quotaGeneration)
	if !applied || !entered {
		return
	}
	logger := e.Logger
	if logger == nil {
		logger = slog.Default()
	}
	attrs := []any{
		"provider", spec.Provider,
		"model_bucket", active.ModelBucket,
		"cooldown_until", active.ResetsAt.UTC().Format(time.RFC3339),
		"retry_after_seconds", cooldownRetryAfterSeconds(active.ResetsAt, now),
		"parsed_reset_time", active.ParsedResetTime,
		"external_gateway", true,
		"external_gateway_provider", strings.TrimSpace(spec.ExternalGateway.ProviderID),
	}
	if event.ResetsAt.After(active.ResetsAt) {
		attrs = append(attrs, "upstream_reset_at", event.ResetsAt.UTC().Format(time.RFC3339))
	}
	logger.Warn("runner.quota_cooldown.entered", appendOperationIdentityLogAttrs(attrs, result.AccountEmail, result.ExecutableOverride)...)
}
